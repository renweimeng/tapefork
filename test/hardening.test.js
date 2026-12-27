import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, rm, readdir, stat, writeFile, readFile, symlink, open, access } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { cli } from './cli.js'
import { listen, fixture } from './protocol.js'
import { readTape, validate } from '../src/tape.js'
import { createProxy } from '../src/proxy.js'
import { events, interpret } from '../src/events.js'
import { makeMatcher } from '../src/match.js'
import { limits } from '../src/guard.js'
const route = '/v1/chat/completions'
const base = { model: 'control-model', messages: [{ role: 'user', content: 'read' }] }
const body = JSON.stringify(base)
const json = { 'content-type': 'application/json' },
  sse = { 'content-type': 'text/event-stream' }
const sample = () => readTape('examples/base.tape.json')
async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tapefork-fault-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  return dir
}
function send(url, data = body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url + route,
      { method: 'POST', headers: { ...json, ...headers }, agent: false, timeout: 3500 },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('aborted', () => resolve({ status: 'abort' }))
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode, data: Buffer.concat(chunks) }))
      },
    )
    req.on('error', reject)
    req.on('timeout', () => req.destroy(Error('test timeout')))
    req.end(data)
  })
}
async function withProxy(t, fn, timeout) {
  const upstream = await listen(fn)
  t.after(() => upstream.close())
  const proxy = await createProxy({ mode: 'record', origin: upstream.origin, timeout })
  t.after(() => proxy.close())
  return proxy
}
async function reclaimed(port) {
  const sock = net.connect({ host: '127.0.0.1', port })
  const result = await new Promise((resolve) => {
    sock.once('connect', () => resolve('open'))
    sock.once('error', (e) => resolve(e.code))
  })
  sock.destroy()
  assert.equal(result, 'ECONNREFUSED')
}
test('wrong Host, empty or cross-site Origin, absolute proxy URLs and extra routes do not consume a step', async (t) => {
  const parent = await sample()
  const proxy = await createProxy({ mode: 'replay', parent })
  t.after(() => proxy.close())
  for (const headers of [
    { host: 'example.invalid' },
    { origin: '' },
    { origin: 'https://example.invalid' },
  ]) {
    assert.equal((await send(proxy.base, body, headers)).status, 404)
  }
  const url = new URL(proxy.base)
  const socket = net.connect(Number(url.port), '127.0.0.1')
  await once(socket, 'connect')
  const reply = once(socket, 'data')
  socket.write(
    'POST https://example.invalid' +
      url.pathname +
      route +
      ' HTTP/1.1\r\nHost: ' +
      url.host +
      '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
  )
  const [response] = await reply
  assert.match(response.toString(), /HTTP\/1.1 404/)
  socket.destroy()
  const ok = await send(proxy.base, JSON.stringify(parent.steps[0].request))
  assert.equal(ok.status, 200)
  assert.equal(ok.data.toString(), parent.steps[0].raw)
})
test('plaintext HTTP credentials rejected before any command or upstream call', async (t) => {
  const dir = await temporary(t)
  let seen = 0
  const up = await listen((req, res) => {
    seen++
    res.end()
  })
  t.after(() => up.close())
  const r = await cli(
    [
      'record',
      join(dir, 'x'),
      '--upstream',
      up.origin,
      '--auth-env',
      'TEST_TOOL_TOKEN',
      '--',
      process.execPath,
      'test/probe.js',
      'crash',
      join(dir, 'probe'),
    ],
    { TEST_TOOL_TOKEN: 'sensitive-marker-4432' },
  )
  assert.equal(r.code, 2)
  assert.match(r.stderr, /UNSAFE_UPSTREAM/)
  assert(!r.stderr.includes('sensitive-marker'))
  assert.deepEqual(await readdir(dir), [])
  assert.equal(seen, 0)
})
test('incoming auth headers are never forwarded or included in tape, non-semantic metadata tolerates noise', async (t) => {
  const received = []
  const proxy = await withProxy(t, (req, res) => {
    received.push(req.headers)
    res.writeHead(200, json)
    res.end(JSON.stringify(fixture('chat', 3).body))
  })
  assert.equal(
    (
      await send(proxy.base, body, {
        authorization: 'not-for-upstream',
        'x-api-key': 'not-for-upstream',
        cookie: 'forbidden',
      })
    ).status,
    200,
  )
  for (const k of ['authorization', 'x-api-key', 'cookie']) assert(!received[0][k])
  assert(!JSON.stringify(proxy.finish()).includes('not-for-upstream'))
  const match = makeMatcher(),
    expected = {
      api: 'chat',
      request: { ...base, metadata: { timestamp: 1, request_id: 'r1', tenant: 'a' } },
    }
  match(expected, 'chat', { ...base, metadata: { timestamp: 2, request_id: 'r2', tenant: 'a' } }, 1)
  assert.throws(
    () => match(expected, 'chat', { ...base, metadata: { tenant: 'b' } }, 2),
    /metadata.tenant/,
  )
})
for (const status of [301, 307, 400, 429, 500, 503])
  test('fail closed for upstream ' + status, async (t) => {
    let attempts = 0
    const proxy = await withProxy(t, (req, res) => {
      attempts++
      res.writeHead(status, { location: '/redirect' })
      res.end('not visible in logs')
    })
    const r = await send(proxy.base)
    assert.equal(r.status, 409)
    assert(!r.data.toString().includes('not visible'))
    const error = status < 400 ? 'UPSTREAM_REDIRECT' : 'UPSTREAM_STATUS_' + status
    assert.throws(() => proxy.finish(), new RegExp(error + ' at step 1'))
    assert.equal((await send(proxy.base)).status, 409)
    assert.equal(attempts, 1)
  })
test('upstream timeout aborts the socket and refuses partial output', async (t) => {
  let closed = false
  const proxy = await withProxy(
    t,
    (req, res) => {
      res.once('close', () => {
        closed = true
      })
    },
    140,
  )
  assert.equal((await send(proxy.base)).status, 409)
  await wait(60)
  assert(closed)
  assert.throws(() => proxy.finish(), /UPSTREAM_TIMEOUT at step 1/)
})
test('a second overlapping request is rejected and cancels the first one', async (t) => {
  let seen = 0,
    started
  const arrived = new Promise((resolve) => {
    started = resolve
  })
  const proxy = await withProxy(t, (req, res) => {
    seen++
    started()
  })
  const first = send(proxy.base)
  await arrived
  const second = await send(proxy.base)
  assert.equal(second.status, 409)
  assert.equal((await first).status, 409)
  assert.throws(() => proxy.finish(), /CONCURRENT_REQUEST/)
  assert.equal(seen, 1)
})
test('request body crossing 8 MiB never reaches the model', async (t) => {
  let hits = 0
  const proxy = await withProxy(t, (req, res) => {
    hits++
    res.end()
  })
  await send(proxy.base, Buffer.alloc(limits.request + 1, 0x20)).catch(() => {})
  assert.throws(() => proxy.finish(), /REQUEST_LIMIT/)
  assert.equal(hits, 0)
})
test('chunked response crossing 16 MiB is interrupted; no tape accepted', async (t) => {
  const proxy = await withProxy(t, (_req, res) => {
    res.writeHead(200, json)
    const buf = Buffer.alloc(1024 * 1024, 0x20)
    for (let n = 0; n < 16; n++) res.write(buf)
    res.end('1')
  })
  await send(proxy.base).catch(() => {})
  assert.throws(() => proxy.finish(), /RESPONSE_LIMIT/)
})
test('reject truncated, malformed, symlinked, structurally damaged and >64 MiB tapes', async (t) => {
  const dir = await temporary(t)
  const large = join(dir, 'large')
  const fh = await open(large, 'wx')
  await fh.truncate(limits.tape + 1)
  await fh.close()
  await assert.rejects(readTape(large), /TAPE_LIMIT/)
  const file = join(dir, 'bad')
  for (const content of [
    '{',
    '{"version":5}',
    Buffer.from([0xc0, 0x82]),
    '{"steps":[]}',
    JSON.stringify({ version: 'tapefork/v1', steps: [null], forkFrom: null }),
  ]) {
    await writeFile(file, content)
    await assert.rejects(readTape(file), /INVALID_TAPE|INVALID_UTF8/)
  }
  const link = join(dir, 'link')
  await symlink(file, link)
  await assert.rejects(readTape(link))
  const t0 = await sample()
  t0.steps[0].timing.firstMs = -1
  assert.throws(() => validate(t0), /BAD_TIMING at step 1/)
  const t1 = await sample()
  t1.steps[0].calls[0].id = 'corrupt'
  assert.throws(() => validate(t1), /INVALID_SUMMARY at step 1/)
})
test('SSE event flood and narrow finish markers are bounded', () => {
  assert.throws(() => {
    for (const row of events('data: {}\n\n'.repeat(limits.events + 1))) void row
  }, /EVENT_LIMIT/)
  for (const api of ['chat', 'responses', 'messages']) {
    const { sse } = fixture(api, 3)
    assert.throws(() => interpret(api, 'sse', sse.slice(0, -2)), /PARTIAL_STREAM/)
  }
})
test('newlines, UTF-8 text and long read-only results survive response backpressure', async (t) => {
  const value = fixture('chat', 3).body
  value.choices[0].message.content = '长行\n'.repeat(270000)
  const raw = JSON.stringify(value)
  const proxy = await withProxy(t, (_req, res) => {
    res.writeHead(200, json)
    res.end(raw)
  })
  const result = await send(proxy.base)
  assert.equal(result.data.toString(), raw)
  assert.equal(proxy.finish().steps[0].raw, raw)
})
for (const situation of [
  'disconnect',
  'partial',
  'abort',
  'secret',
  'invalid_utf8',
  'crash',
  'signal',
  'timeout',
]) {
  test(`${situation}: CLI fails, no tape, child PID gone, loopback port closed`, async (t) => {
    const dir = await temporary(t)
    const path = join(dir, 'out.tape.json'),
      marker = join(dir, 'marker')
    let upstreamClosed = 0
    const server = await listen(async (req, res) => {
      res.once('close', () => upstreamClosed++)
      res.writeHead(200, sse)
      if (situation === 'secret') {
        const { rows } = fixture('chat', 3)
        rows[1].choices[0].delta.content = 'sk-' + 'p'.repeat(4)
        rows.splice(2, 0, { choices: [{ index: 0, delta: { content: 'z'.repeat(11) } }] })
        for (const r of rows) {
          res.write('data: ' + (typeof r === 'string' ? r : JSON.stringify(r)) + '\r\n\r\n')
          await wait(4)
        }
        res.end()
        return
      }
      if (situation === 'invalid_utf8') {
        res.end(Buffer.from([0xf5, 0x80, 0x80]))
        return
      }
      res.write('data: {"choices":[]}\n\n')
      if (situation === 'partial') res.end()
      else if (situation === 'disconnect') {
        await wait(30)
        res.destroy()
      }
    })
    t.after(() => server.close())
    const args = [
      'record',
      path,
      '--upstream',
      server.origin,
      '--deadline-ms',
      situation === 'timeout' ? '1000' : '8000',
      '--',
      process.execPath,
      'test/probe.js',
      situation,
      marker,
    ]
    let result
    if (situation === 'signal') {
      const bin = process.env.TAPEFORK_TEST_BIN ?? 'bin/tapefork.js'
      const child = spawn(process.execPath, [bin, ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
      const exited = once(child, 'exit')
      let err = ''
      child.stderr.on('data', (d) => (err += d))
      for (let n = 0; n < 150; n++) {
        if (
          await access(marker).then(
            () => true,
            () => false,
          )
        )
          break
        await wait(20)
      }
      child.kill('SIGINT')
      const [code] = await exited
      result = { code, stderr: err }
    } else result = await cli(args)
    assert.equal(result.code, 2, result.stderr)
    const expect = {
      disconnect: 'UPSTREAM_INTERRUPTED',
      partial: 'PARTIAL_STREAM',
      abort: 'CLIENT_ABORTED',
      secret: 'SENSITIVE_CONTENT',
      invalid_utf8: 'INVALID_UTF8',
      crash: 'COMMAND_FAILED',
      signal: 'INTERRUPTED',
      timeout: 'COMMAND_TIMEOUT',
    }
    assert(result.stderr.includes(expect[situation]), result.stderr)
    assert(!result.stderr.includes('zzzz'))
    assert.deepEqual(await readdir(dir), ['marker'])
    const { pid, port } = JSON.parse(await readFile(marker, 'utf8'))
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    await reclaimed(port)
    if (situation === 'abort') assert.equal(upstreamClosed, 1)
  })
}
