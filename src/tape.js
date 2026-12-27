import { constants, promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import {
  checked,
  checkTree,
  decode,
  fail,
  guardTree,
  limits,
  mismatch,
  obj,
  safeError,
} from './guard.js'
import { interpret } from './events.js'
import { projectRequest } from './match.js'

export const version = 'tapefork/v1'
function exactKeys(o, keys) {
  if (!obj(o) || Object.keys(o).some((k) => !keys.includes(k))) fail('INVALID_TAPE')
}
export function makeStep(api, request, format, raw, timing, forbidden = []) {
  const { calls, usage } = interpret(api, format, raw, forbidden)
  return { api, request, format, raw, timing, usage, calls, source: 'live' }
}
export function validate(tape) {
  exactKeys(tape, ['version', 'forkFrom', 'steps'])
  if (
    tape.version !== version ||
    !Array.isArray(tape.steps) ||
    !tape.steps.length ||
    tape.steps.length > limits.steps
  )
    fail('INVALID_TAPE')
  const { steps, forkFrom } = tape
  if (forkFrom !== null && (!Number.isSafeInteger(forkFrom) || forkFrom < 1 || forkFrom > steps.length))
    fail('INVALID_FORK')
  steps.forEach((s, i) => {
    try {
      exactKeys(s, ['api', 'request', 'format', 'raw', 'timing', 'usage', 'calls', 'source'])
      const replay = forkFrom !== null && i + 1 < forkFrom
      if (s.source !== (replay ? 'replay' : 'live')) fail('BAD_SOURCE')
      exactKeys(s.timing, replay ? ['firstMs', 'totalMs', 'replayMs'] : ['firstMs', 'totalMs'])
      const { firstMs, totalMs, replayMs } = s.timing
      if (
        [firstMs, totalMs, ...(replay ? [replayMs] : [])].some((x) => !Number.isFinite(x) || x < 0) ||
        firstMs > totalMs
      )
        fail('BAD_TIMING')
      if (Buffer.byteLength(JSON.stringify(s.request) ?? '') > limits.request) fail('REQUEST_LIMIT')
      const projection = projectRequest(s.api, s.request)
      guardTree(s.request)
      guardTree(projection.body)
      if (s.format !== (s.request.stream ? 'sse' : 'json')) fail('FORMAT_MISMATCH')
      const actual = interpret(s.api, s.format, s.raw)
      if (mismatch(actual.usage, s.usage) || mismatch(actual.calls, s.calls)) fail('INVALID_SUMMARY')
    } catch (e) {
      throw safeError(e, i + 1)
    }
  })
  return tape
}
export async function readTape(path) {
  let fh
  try {
    fh = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await fh.stat()
    if (!stat.isFile() || !stat.size || stat.size > limits.tape) fail('TAPE_LIMIT')
    const buf = Buffer.alloc(stat.size + 1)
    let n = 0
    while (n < buf.length) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n)
      if (!bytesRead) break
      n += bytesRead
    }
    if (n !== stat.size) fail('TAPE_CHANGED')
    return validate(checked(decode(buf.subarray(0, n)), 'INVALID_TAPE'))
  } catch (e) {
    if (e?.code === 'ENOENT') fail('TAPE_NOT_FOUND')
    throw safeError(e)
  } finally {
    await fh?.close()
  }
}
export async function checkNew(path) {
  if (!path) fail('OUTPUT_REQUIRED')
  try {
    await fs.lstat(path)
    fail('OUTPUT_EXISTS')
  } catch (e) {
    if (e.code !== 'ENOENT') throw safeError(e)
  }
  try {
    await fs.access(dirname(path), constants.W_OK)
  } catch {
    fail('OUTPUT_NOT_WRITABLE')
  }
}
// A no-clobber link publishes only a complete, closed, fsynced file.
export async function saveNew(path, text) {
  const tmp = join(dirname(path), '.tapefork-' + randomUUID() + '.tmp')
  let created = false,
    fh
  try {
    fh = await fs.open(tmp, 'wx', 0o600)
    created = true
    await fh.writeFile(text)
    await fh.sync()
    await fh.close()
    fh = null
    await fs.link(tmp, path)
  } catch (e) {
    if (e.code === 'EEXIST') fail('OUTPUT_EXISTS')
    fail('OUTPUT_FAILED')
  } finally {
    await fh?.close()
    if (created) await fs.unlink(tmp)
  }
}
export async function writeTape(path, tape, forbidden = []) {
  checkTree(tape)
  validate(tape)
  guardTree(tape, forbidden)
  const compact = JSON.stringify(tape)
  const data = (compact.length < 1024 * 1024 ? JSON.stringify(tape, null, 2) : compact) + '\n'
  if (Buffer.byteLength(data) > limits.tape) fail('TAPE_LIMIT')
  await saveNew(path, data)
}
