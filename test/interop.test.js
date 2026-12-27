import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, access } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as pause } from 'node:timers/promises'
import { fixture, listen } from './protocol.js'
import { readTape } from '../src/tape.js'
import { routes } from '../src/match.js'
import { cli } from './cli.js'
const python = process.env.PYTHON || 'python3'
const client = (api, fmt, mode) => ['--', python, '-B', 'test/foreign.py', api, fmt, mode]
async function upstream() {
  const requests = [],
    raw = []
  const server = await listen(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks)),
      n = Number(body.metadata.turn)
    const api = routes.get(req.url),
      branch = body.model === 'branch-model'
    requests.push(n)
    const p = fixture(api, n === 12 ? 3 : branch && n === 8 ? 2 : 1, branch)
    // A real socket: boundaries inside CRLF, JSON and a three-byte character.
    const value = body.stream
      ? ': 分包\r\n\r\n' +
        p.rows
          .map(
            (r) =>
              (api === 'chat' ? '' : 'event: ' + r.type + '\r\n') +
              (typeof r === 'string' ? r : JSON.stringify(r, null, 1))
                .split('\n')
                .map((x) => 'data: ' + x)
                .join('\r\n') +
              '\r\n\r\n',
          )
          .join('')
      : JSON.stringify(p.body)
    raw.push(value)
    const bytes = Buffer.from(value)
    res.socket.setNoDelay(true)
    res.writeHead(200, {
      'content-type': body.stream ? 'text/event-stream; charset=utf-8' : 'application/json',
    })
    let start = 0
    const cuts = body.stream
      ? [bytes.indexOf(Buffer.from('分')) + 1, bytes.indexOf(13) + 1, 80, 170]
      : n === 12
        ? [bytes.indexOf(Buffer.from('完')) + 1]
        : [9]
    for (const end of cuts) {
      if (end <= start || end >= bytes.length) continue
      res.write(bytes.subarray(start, end))
      start = end
      await pause(2)
    }
    res.end(bytes.subarray(start))
  })
  return { ...server, requests, raw }
}
async function ok(args) {
  const r = await cli(args)
  assert.equal(r.code, 0, r.stderr)
  return JSON.parse(r.stdout)
}
for (const api of ['chat', 'responses', 'messages'])
  for (const fmt of ['json', 'sse']) {
    test(`Python stdlib · ${api} / ${fmt} · 12 steps, 22 calls, fork at 8, offline and drift`, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'tape-python-'))
      t.after(() => rm(dir, { recursive: true, force: true }))
      const a = join(dir, 'base.json'),
        b = join(dir, 'branch.json'),
        c = join(dir, 'never.json')
      const source = await upstream()
      const drive = (mode) => client(api, fmt, mode)
      try {
        const run = await ok(['record', a, '--json', '--upstream', source.origin, ...drive('base')])
        assert.equal(run.live.steps, 12)
        assert.deepEqual(
          source.requests,
          Array.from({ length: 12 }, (_, i) => i + 1),
        )
      } finally {
        await source.close()
      }
      const tape = await readTape(a)
      assert.equal(
        tape.steps.reduce((n, s) => n + s.calls.length, 0),
        22,
      )
      assert.deepEqual(
        tape.steps.map((s) => s.raw),
        source.raw,
      )
      const bytes = await readFile(a)
      const replay = await ok(['replay', a, '--json', ...drive('rename')])
      assert.equal(replay.reused.steps, 12)
      assert.equal(replay.live.steps, 0)
      const second = await upstream()
      try {
        const bad = await cli([
          'fork',
          a,
          '--from-step',
          '8',
          '--out',
          c,
          '--upstream',
          second.origin,
          ...drive('field'),
        ])
        assert.equal(bad.code, 3)
        assert.match(bad.stderr, /REQUEST_DRIFT at step 6 \(\$\.metadata.turn\)/)
        assert(!bad.stderr.includes('private-field-change'))
        assert.equal(second.requests.length, 0)
        await assert.rejects(access(c), { code: 'ENOENT' })
        const fork = await ok([
          'fork',
          a,
          '--json',
          '--from-step',
          '8',
          '--out',
          b,
          '--upstream',
          second.origin,
          ...drive('branch'),
        ])
        assert.equal(fork.live.steps, 5)
        assert.equal(fork.reused.steps, 7)
        assert.deepEqual(second.requests, [8, 9, 10, 11, 12])
      } finally {
        await second.close()
      }
      const childReplay = await ok(['replay', b, '--json', ...drive('rebranch')])
      assert.equal(childReplay.reused.steps, 12)
      assert.deepEqual(await readFile(a), bytes)
      const diff = await ok(['diff', a, b, '--json'])
      assert.equal(diff.firstChange, 8)
      assert.equal(diff.reusedSteps, 7)
      const path = {
        chat: '$.messages[1].tool_calls[0].id',
        responses: '$.input[1].call_id',
        messages: '$.messages[1].content[0].id',
      }[api]
      for (const [mode, error] of [
        ['short', 'MISSING_STEP at step 10 ($.steps[9])'],
        ['extra', 'EXTRA_STEP at step 13 ($.steps[12])'],
        ['conflict', 'ID_DRIFT at step 5 (' + path + ')'],
        ['swap', 'DUPLICATE_CALL at step 7'],
      ]) {
        const r = await cli(['replay', a, ...drive(mode)])
        assert.notEqual(r.code, 0)
        assert(r.stderr.includes(error), r.stderr)
      }
    })
  }

test('Qwen3-4B tapes recorded by official Node SDK replay in an independent Python agent', async () => {
  for (const which of ['base', 'branch']) {
    const result = await ok([
      'replay',
      'examples/' + which + '.tape.json',
      '--json',
      '--',
      python,
      '-B',
      'test/manifest_replay.py',
      which,
    ])
    assert.equal(result.reused.steps, 3)
    assert.equal(result.live.steps, 0)
    assert.equal(result.reused.tokens, which === 'base' ? 922 : 902)
  }
})
