import http from 'node:http'
import https from 'node:https'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { checked, decode, fail, guardTree, limits, safeError, TapeError } from './guard.js'
import { makeMatcher, projectRequest, routes } from './match.js'
import { makeStep, version } from './tape.js'
import { round } from './diff.js'

const elapsed = (start) => round(performance.now() - start)
export function endpoint(raw, key) {
  let u
  try {
    u = new URL(raw)
  } catch {
    fail('UPSTREAM_REQUIRED')
  }
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname)
  if (
    u.username ||
    u.password ||
    u.pathname !== '/' ||
    u.search ||
    u.hash ||
    u.href !== u.origin + '/' ||
    !['https:', 'http:'].includes(u.protocol) ||
    (u.protocol === 'http:' && (!local || key))
  )
    fail('UNSAFE_UPSTREAM')
  return u
}
function headers(api, data, req, secret) {
  const out = {
    'content-type': 'application/json',
    'content-length': data.length,
    'accept-encoding': 'identity',
    accept: 'application/json, text/event-stream',
  }
  if (api === 'messages') {
    const v = req.headers['anthropic-version']
    out['anthropic-version'] = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '2023-06-01'
    if (secret) out['x-api-key'] = secret
  } else if (secret) out.authorization = 'Bearer ' + secret
  return out
}
async function bodyOf(req) {
  if (
    !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '') ||
    req.headers['content-encoding']
  )
    fail('CONTENT_TYPE')
  if (Number(req.headers['content-length']) > limits.request) fail('REQUEST_LIMIT')
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > limits.request) fail('REQUEST_LIMIT')
    chunks.push(c)
  }
  const data = Buffer.concat(chunks)
  const request = checked(decode(data), 'INVALID_REQUEST')
  return { data, request }
}
function writeHead(res, format) {
  res.writeHead(200, {
    'content-type':
      format === 'sse' ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
}
function fetchOrigin(url, path, data, head, signal) {
  const transport = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = transport.request(
      url,
      { method: 'POST', path, headers: head, agent: false, signal },
      resolve,
    )
    req.on('error', reject)
    req.end(data)
  })
}
async function online({
  api,
  request,
  path,
  req,
  res,
  data,
  upstream,
  secret,
  timeout,
  forbidden,
  controller,
}) {
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)])
  const t0 = performance.now()
  let firstMs = null
  try {
    const stream = await fetchOrigin(upstream, path, data, headers(api, data, req, secret), signal)
    if (stream.statusCode !== 200) {
      stream.destroy()
      fail(
        stream.statusCode >= 300 && stream.statusCode < 400
          ? 'UPSTREAM_REDIRECT'
          : 'UPSTREAM_STATUS_' + stream.statusCode,
      )
    }
    const format = request.stream ? 'sse' : 'json'
    const content = stream.headers['content-type']?.split(';')[0]?.trim().toLowerCase()
    if (
      content !== (request.stream ? 'text/event-stream' : 'application/json') ||
      !['identity', undefined].includes(stream.headers['content-encoding'])
    ) {
      stream.destroy()
      fail('FORMAT_MISMATCH')
    }
    if (Number(stream.headers['content-length']) > limits.response) {
      stream.destroy()
      fail('RESPONSE_LIMIT')
    }
    const chunks = []
    let size = 0
    for await (const chunk of stream) {
      firstMs ??= elapsed(t0)
      size += chunk.length
      if (size > limits.response) fail('RESPONSE_LIMIT')
      chunks.push(chunk)
      if (!res.headersSent) writeHead(res, format)
      if (!res.write(chunk)) await once(res, 'drain', { signal })
    }
    if (!stream.complete || firstMs === null) fail('UPSTREAM_INTERRUPTED')
    const timing = { firstMs, totalMs: elapsed(t0) }
    return makeStep(api, request, format, decode(Buffer.concat(chunks)), timing, forbidden)
  } catch (e) {
    if (e instanceof TapeError) throw e
    if (signal.aborted) fail(controller.signal.aborted ? 'CLIENT_ABORTED' : 'UPSTREAM_TIMEOUT')
    fail(firstMs == null ? 'UPSTREAM_UNAVAILABLE' : 'UPSTREAM_INTERRUPTED')
  }
}
function deny(res, status, code) {
  if (res.destroyed) return
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
  res.end(JSON.stringify({ error: { type: 'tapefork', message: code } }))
}
export async function createProxy({ mode, parent, from, origin, secret, timeout = 120000 }) {
  const upstream = mode === 'replay' ? null : endpoint(origin, secret)
  if (mode === 'replay' && (origin || secret)) fail('OFFLINE_ONLY')
  const token = '/' + randomBytes(20).toString('hex')
  const forbidden = [secret, upstream?.origin, token]
  const steps = [],
    match = makeMatcher()
  let failure,
    active,
    closed = false,
    size = 0
  const tape = { version, forkFrom: mode === 'fork' ? from : null, steps }
  const server = http.createServer(
    { maxHeaderSize: 16 * 1024, requestTimeout: timeout, headersTimeout: Math.min(timeout, 15000) },
    async (req, res) => {
      const path = req.url.startsWith(token + '/') ? req.url.slice(token.length) : ''
      const api = routes.get(path)
      if (
        !api ||
        req.method !== 'POST' ||
        req.headers.host !== '127.0.0.1:' + server.address()?.port ||
        Object.hasOwn(req.headers, 'origin') ||
        req.headersDistinct.host?.length !== 1
      ) {
        deny(res, 404, 'UNAVAILABLE')
        return
      }
      if (failure || closed) {
        deny(res, 409, 'STOPPED')
        return
      }
      const n = steps.length + 1
      if (active) {
        failure = new TapeError('CONCURRENT_REQUEST', n)
        active.abort()
        deny(res, 409, failure.code)
        return
      }
      const controller = new AbortController()
      active = controller
      const clear = () => {
        if (!res.writableFinished) controller.abort()
      }
      res.on('close', clear)
      try {
        if (n > limits.steps) fail('STEP_LIMIT')
        const { data, request } = await bodyOf(req)
        const cache = mode === 'replay' || (mode === 'fork' && n < from)
        let step
        if (cache) {
          const expected = parent.steps[n - 1]
          if (!expected) fail('EXTRA_STEP', n, `$.steps[${n - 1}]`)
          const start = performance.now()
          match(expected, api, request, n)
          if (mode === 'fork') guardTree(request, forbidden)
          writeHead(res, expected.format)
          if (!res.write(expected.raw)) await once(res, 'drain', { signal: controller.signal })
          step = {
            ...expected,
            request: mode === 'fork' ? request : expected.request,
            source: 'replay',
            timing: { ...expected.timing, replayMs: elapsed(start) },
          }
        } else {
          guardTree(request, forbidden)
          guardTree(projectRequest(api, request).body, forbidden)
          step = await online({
            api,
            request,
            path,
            req,
            res,
            data,
            upstream,
            secret,
            timeout,
            forbidden,
            controller,
          })
        }
        if (controller.signal.aborted || closed) fail('CLIENT_ABORTED')
        size += Buffer.byteLength(JSON.stringify(step))
        if (size > limits.tape) fail('TAPE_LIMIT')
        steps.push(step)
        res.end()
      } catch (err) {
        failure ??= safeError(err, n)
        deny(res, 409, failure.code)
      } finally {
        active = null
      }
    },
  )
  server.on('clientError', (_err, socket) => socket.destroy())
  server.keepAliveTimeout = 1500
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}${token}`
  return {
    base,
    forbidden,
    get failure() {
      return failure
    },
    finish() {
      if (failure) throw failure
      if (active) fail('UNFINISHED_STEP', steps.length + 1)
      if (!steps.length) fail('NO_REQUESTS')
      if (mode === 'replay' && steps.length !== parent.steps.length)
        fail('MISSING_STEP', steps.length + 1, `$.steps[${steps.length}]`)
      if (mode === 'fork' && steps.length < from)
        fail('FORK_NOT_REACHED', steps.length + 1, `$.steps[${steps.length}]`)
      return tape
    },
    async close() {
      if (closed) return
      closed = true
      active?.abort()
      const done = new Promise((resolve) => server.close(resolve))
      server.closeAllConnections()
      await done
    },
  }
}
