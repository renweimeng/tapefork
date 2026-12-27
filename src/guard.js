import { TextDecoder } from 'node:util'

export const limits = {
  request: 8 * 1024 * 1024,
  response: 16 * 1024 * 1024,
  tape: 64 * 1024 * 1024,
  events: 100_000,
  steps: 1000,
  depth: 96,
  nodes: 500_000,
}
export class TapeError extends Error {
  constructor(code, step, path) {
    super(code + (step ? ` at step ${step}` : '') + (path ? ` (${path})` : ''))
    this.name = 'TapeError'
    this.code = code
    this.step = step
    this.path = path
  }
}
export function fail(code, step, path) {
  throw new TapeError(code, step, path)
}
export function safeError(err, step) {
  return err instanceof TapeError
    ? new TapeError(err.code, err.step || step, err.path)
    : new TapeError('IO_FAILURE', step)
}
export function decode(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    fail('INVALID_UTF8')
  }
}
export const obj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
export function parse(s, code = 'INVALID_JSON') {
  try {
    return JSON.parse(s)
  } catch {
    fail(code)
  }
}
export function checked(s, code) {
  const result = parse(s, code)
  checkTree(result)
  return result
}
export function checkTree(root) {
  let count = 0
  function visit(value, depth) {
    if (depth > limits.depth || ++count > limits.nodes) fail('JSON_LIMIT')
    if (typeof value === 'number' && !Number.isFinite(value)) fail('INVALID_NUMBER')
    if (value && typeof value === 'object')
      for (const item of Object.values(value)) visit(item, depth + 1)
  }
  visit(root, 0)
  return root
}
const keyPattern =
  /^(?:authorization|proxy-authorization|x-api-key|api[-_]?key|password|passwd|client[-_]?secret|secret[-_]?key|access[-_]?token|refresh[-_]?token|private[-_]?key|cookie|set-cookie|aws[-_]?secret[-_]?access[-_]?key)$/i
const opensshMagic = Buffer.from('openssh-key-v1\0').toString('base64').slice(0, 19)
const credential =
  /(?:-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY|(?:\bBearer|\bBasic)\s+[a-z0-9_./+=-]{6,}|(?:sk-(?:ant-|proj-|live-)?|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA)[\w-]{12,}|https?:\/\/[^\s/@]{1,128}:[^\s/@]{1,128}@|(?:[?&]|\b)(?:api[-_]?key|password|passwd|access[-_]?token|private[-_]?key|client[-_]?secret|x-amz-signature)\s*["']?\s*[:=]\s*["']?[^\s"']{3,})/i
const privatePath =
  /(?:\/(?:Users|home|data\/users|private\/var\/folders)\/[^\s/]+|[A-Z]:\\Users\\[^\s\\]+)/i
export function guardText(value, forbidden = []) {
  if (typeof value !== 'string') return
  if (
    value.includes(opensshMagic) ||
    credential.test(value) ||
    privatePath.test(value) ||
    forbidden.some((x) => x && value.includes(x))
  )
    fail('SENSITIVE_CONTENT')
}
export function guardTree(data, forbidden = []) {
  function visit(x) {
    if (typeof x === 'string') guardText(x, forbidden)
    else if (x && typeof x === 'object')
      for (const [k, v] of Object.entries(x)) {
        if (keyPattern.test(k) && v != null && v !== '') fail('SENSITIVE_CONTENT')
        guardText(k, forbidden)
        visit(v)
      }
  }
  visit(data)
}
export function safeName(k) {
  return typeof k === 'string' &&
    /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/.test(k) &&
    !keyPattern.test(k) &&
    !k.includes(opensshMagic) &&
    !credential.test(k)
    ? k
    : '[field]'
}
export function childPath(path, k, array = false) {
  return array ? `${path}[${k}]` : `${path}.${safeName(k)}`
}
export function mismatch(a, b, path = '$') {
  if (Object.is(a, b)) return null
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const p = mismatch(a[i], b[i], childPath(path, i, true))
      if (p) return p
    }
    return null
  }
  if (obj(a) && obj(b)) {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      const p = childPath(path, k)
      if (!Object.hasOwn(a, k) || !Object.hasOwn(b, k)) return p
      const diff = mismatch(a[k], b[k], p)
      if (diff) return diff
    }
    return null
  }
  return path
}
