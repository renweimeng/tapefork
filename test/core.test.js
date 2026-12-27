import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, access } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fixture, listen } from './protocol.js'
import { events, interpret } from '../src/events.js'
import { endpoint, createProxy } from '../src/proxy.js'
import { guardTree, guardText, mismatch, safeError, checked, decode, limits } from '../src/guard.js'
import { makeMatcher, projectRequest } from '../src/match.js'
import { readTape, saveNew, makeStep, validate, version } from '../src/tape.js'
import { cli } from './cli.js'

const base = { model: 'test', messages: [{ role: 'user', content: 'version' }] }
const route = '/v1/chat/completions'
const send = (url, request = base) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(2000),
  })
const history = (a = 'L', b = 'R') => ({
  ...base,
  messages: [
    ...base.messages,
    {
      role: 'assistant',
      tool_calls: [a, b].map((id) => ({ id, function: { name: 'read', arguments: '{"x":1,"y":2}' } })),
    },
    { role: 'tool', tool_call_id: a, content: 'one' },
    { role: 'tool', tool_call_id: b, content: 'two' },
  ],
})
function tape() {
  const raw = JSON.stringify(fixture('chat', 1).body)
  return {
    version,
    forkFrom: null,
    steps: [makeStep('chat', base, 'json', raw, { firstMs: 1, totalMs: 2 })],
  }
}
test('dynamic IDs bind both directions across steps, including JSON argument key order', () => {
  const match = makeMatcher(),
    expected = { api: 'chat', request: history() }
  const renamed = history('one', 'two')
  renamed.messages[1].tool_calls[0].function.arguments = ' {"y":2, "x":1}'
  match(expected, 'chat', renamed, 2)
  assert.throws(() => match(expected, 'chat', history('one', 'new'), 3), /ID_DRIFT at step 3/)
  assert.throws(
    () => match({ api: 'chat', request: history('new', 'R') }, 'chat', renamed, 3),
    /ID_DRIFT/,
  )
})
test('swapped parallel results fail at the exact reference', () => {
  const req = history()
  req.messages[2].tool_call_id = 'R'
  req.messages[3].tool_call_id = 'L'
  assert.throws(
    () => makeMatcher()({ api: 'chat', request: history() }, 'chat', req, 2),
    /REQUEST_DRIFT at step 2.*messages\[2\].tool_call_id/,
  )
})
test('orphan, repeated, and missing calls/results are not erased by normalization', () => {
  const req = history()
  req.messages[2].tool_call_id = 'R'
  assert.throws(() => projectRequest('chat', req), /DUPLICATE_RESULT/)
  req.messages.pop()
  assert.throws(() => projectRequest('chat', req), /MISSING_RESULT/)
  req.messages[2].tool_call_id = 'foreign'
  assert.throws(() => projectRequest('chat', req), /ORPHAN_RESULT/)
  assert.throws(() => projectRequest('chat', history('x', 'x')), /DUPLICATE_CALL/)
})
test('stateful Responses cannot silently cross a fork', () => {
  for (const fields of [
    { previous_response_id: 'nonportable' },
    { conversation: 'sticky' },
    { input: [{ type: 'item_reference', id: 'remote' }] },
  ]) {
    assert.throws(
      () => projectRequest('responses', { model: 'demo', input: 'here', ...fields }),
      /SERVER_STATE_UNSUPPORTED/,
    )
  }
})
test('decode rejects damaged UTF-8 and dangerous nesting; drift prints no private keys or values', () => {
  assert.throws(() => decode(Buffer.from([0xfe])), /INVALID_UTF8/)
  const n = limits.depth + 4
  assert.throws(() => checked('['.repeat(n) + ']'.repeat(n)), /JSON_LIMIT/)
  assert.equal(mismatch({ 'user email@example.org': true }, {}), '$.[field]')
  assert(!safeError(new Error('hidden content')).message.includes('hidden'))
})
test('known credential and home-path patterns fail closed on nested and assembled deltas', () => {
  const candidate = 'sk-' + 'x'.repeat(22)
  for (const value of [
    { token: candidate },
    { nested: { authorization: 'test' } },
    'Bearer ' + 'A'.repeat(18),
    '/ho' + 'me/' + 'person/file',
  ])
    assert.throws(() => guardTree(value), /SENSITIVE_CONTENT/)
  assert.throws(() => guardText('route', 'route'.split(' ')), /SENSITIVE_CONTENT/)
  const { rows } = fixture('chat', 3)
  rows[1].choices[0].delta.content = candidate.slice(0, 5)
  rows.splice(2, 0, { choices: [{ index: 0, delta: { content: candidate.slice(5) } }] })
  const sse = rows
    .map((r) => 'data: ' + (typeof r === 'string' ? r : JSON.stringify(r)) + '\n\n')
    .join('')
  assert.throws(() => interpret('chat', 'sse', sse), /SENSITIVE_CONTENT/)
})
test('comments, CRLF and split data lines decode without treating packet boundaries as events', () => {
  const multi = ': ping\r\nevent: message\r\ndata: {"ok":\r\ndata: true}\r\n\r\n'
  assert.deepEqual([...events(multi)], [{ ok: true }])
  assert.throws(() => [...events('data: {}\n')], /PARTIAL_STREAM/)
  assert.throws(() => [...events('event: error\ndata: {}\n\n')], /STREAM_ERROR/)
})
for (const api of ['chat', 'messages', 'responses'])
  test(api + ' JSON and SSE have identical tool, text and usage summaries; truncation fails', () => {
    for (const i of [1, 2, 3]) {
      const { body, sse } = fixture(api, i)
      assert.deepEqual(interpret(api, 'sse', sse), interpret(api, 'json', JSON.stringify(body)))
      const partial = sse.trimEnd().split('\r\n\r\n').slice(0, -1).join('\r\n\r\n') + '\r\n\r\n'
      assert.throws(() => interpret(api, 'sse', partial), /PARTIAL_STREAM/)
    }
  })
test('tampered summaries and source metadata are rejected before replay', () => {
  const t = tape()
  validate(t)
  t.steps[0].usage.total = 23
  assert.throws(() => validate(t), /INVALID_SUMMARY/)
  const other = tape()
  other.steps[0].source = 'replay'
  assert.throws(() => validate(other), /BAD_SOURCE/)
})
test('origin is not an open proxy, a redirect target, or a place for credentials', () => {
  for (const url of [
    'http://example.invalid',
    'https://user@example.invalid',
    'https://example.invalid/x',
    'http://127.0.0.1?next=x',
    'file:///test',
    'https://example.invalid/#x',
  ]) {
    assert.throws(() => endpoint(url), /UNSAFE_UPSTREAM/)
  }
  assert.throws(() => endpoint('http://localhost:8000', 'auth'), /UNSAFE_UPSTREAM/)
  assert.equal(endpoint('https://example.invalid').origin, 'https://example.invalid')
})
test('offline proxy ignores wrong prefixes, extra paths, query strings and unrelated origins', async (t) => {
  const proxy = await createProxy({ mode: 'replay', parent: tape() })
  t.after(() => proxy.close())
  for (const url of [
    new URL(proxy.base).origin + route,
    proxy.base + route + '?action=extra',
    proxy.base + '/v1/models',
  ]) {
    assert.equal((await send(url)).status, 404)
  }
  assert.equal((await send(proxy.base + route)).status, 200)
  assert.equal(proxy.finish().steps[0].source, 'replay')
})
test('upstream redirects are not followed or recorded', async (t) => {
  let n = 0
  const source = await listen((_q, res) => {
    n++
    res.writeHead(302, { location: '/other' })
    res.end()
  })
  t.after(() => source.close())
  const proxy = await createProxy({ mode: 'record', origin: source.origin })
  t.after(() => proxy.close())
  assert.equal((await send(proxy.base + route)).status, 409)
  assert.throws(() => proxy.finish(), /UPSTREAM_REDIRECT/)
  assert.equal(n, 1)
})
test('malformed HTTP success cannot publish a tape', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tapefork-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const target = join(dir, 'bad.tape.json')
  const source = await listen((_q, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {"choices":[]}\n\n')
  })
  t.after(() => source.close())
  const result = await cli([
    'record',
    target,
    '--upstream',
    source.origin,
    '--',
    process.execPath,
    'test/agent.js',
    'chat',
    'sse',
    'base',
  ])
  assert.match(result.stderr, /PARTIAL_STREAM at step 1/)
  assert.equal(result.code, 2)
  await assert.rejects(access(target), { code: 'ENOENT' })
})
test('atomic private output is exclusive and read back from a regular file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tapefork-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'test.tape.json')
  const text = JSON.stringify(tape())
  await saveNew(path, text)
  await assert.rejects(saveNew(path, 'other'), /OUTPUT_EXISTS/)
  assert.equal(await readFile(path, 'utf8'), text)
  const x = await readTape(path)
  assert.equal(x.steps[0].calls.length, 2)
  const attempt = await cli([
    'fork',
    path,
    '--from-step',
    '1',
    '--out',
    path,
    '--upstream',
    'http://127.0.0.1',
    '--',
    'never',
  ])
  assert.match(attempt.stderr, /OUTPUT_EXISTS/)
})
