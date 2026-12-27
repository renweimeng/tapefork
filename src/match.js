import { checked, fail, mismatch, obj } from './guard.js'

export const routes = new Map([
  ['/v1/chat/completions', 'chat'],
  ['/v1/responses', 'responses'],
  ['/v1/messages', 'messages'],
])
function id(value, path) {
  if (typeof value !== 'string' || !value || value.length > 512) fail('BAD_CALL_ID', undefined, path)
  return value
}
export function asArgs(s, path = '$.arguments') {
  if (obj(s)) return s
  if (typeof s !== 'string') fail('INVALID_ARGUMENTS', undefined, path)
  const out = checked(s, 'INVALID_ARGUMENTS')
  if (!obj(out)) fail('INVALID_ARGUMENTS', undefined, path)
  return out
}
// Build a canonical declaration/reference graph per request. The two independent
// maps below also bind each canonical pair across a whole replay, not just one turn.
export function projectRequest(api, request) {
  if (!obj(request) || typeof request.model !== 'string' || !request.model) fail('INVALID_REQUEST')
  if (request.stream != null && typeof request.stream !== 'boolean') fail('INVALID_STREAM')
  if (request.previous_response_id != null || request.conversation != null)
    fail(
      'SERVER_STATE_UNSUPPORTED',
      undefined,
      request.previous_response_id != null ? '$.previous_response_id' : '$.conversation',
    )
  if (request.background === true) fail('BACKGROUND_UNSUPPORTED')
  const body = structuredClone(request)
  // Ignore transport-like metadata only in its dedicated namespace. Keep
  // identical key names inside prompts and tool arguments semantically strict.
  if (obj(body.metadata)) {
    for (const key of ['request_id', 'timestamp', 'trace_id']) {
      if (['number', 'string'].includes(typeof body.metadata[key])) delete body.metadata[key]
    }
    if (!Object.keys(body.metadata).length) delete body.metadata
  }
  const seen = new Map(),
    answered = new Set(),
    labels = [],
    paths = []
  function declare(o, key, p) {
    const v = id(o[key], p)
    if (seen.has(v)) fail('DUPLICATE_CALL', undefined, p)
    o[key] = `@call:${seen.size}`
    seen.set(v, o[key])
    labels.push(v)
    paths.push(p)
  }
  function result(o, key, p) {
    const v = id(o[key], p)
    if (!seen.has(v)) fail('ORPHAN_RESULT', undefined, p)
    if (answered.has(v)) fail('DUPLICATE_RESULT', undefined, p)
    o[key] = seen.get(v)
    answered.add(v)
  }
  if (api === 'responses') {
    if (typeof body.input !== 'string' && !Array.isArray(body.input)) fail('INVALID_INPUT')
    if (Array.isArray(body.input))
      body.input.forEach((o, i) => {
        const p = `$.input[${i}]`
        if (!obj(o)) fail('INVALID_INPUT', undefined, p)
        if (o.type === 'item_reference') fail('SERVER_STATE_UNSUPPORTED', undefined, p)
        if (o.type === 'function_call') {
          declare(o, 'call_id', p + '.call_id')
          if (o.id != null) o.id = `@item:${i}`
          o.arguments = asArgs(o.arguments, p + '.arguments')
        }
        if (o.type === 'function_call_output') result(o, 'call_id', p + '.call_id')
      })
  } else if (api === 'chat' || api === 'messages') {
    if (!Array.isArray(body.messages)) fail('INVALID_MESSAGES')
    body.messages.forEach((m, i) => {
      const p = `$.messages[${i}]`
      if (!obj(m)) fail('INVALID_MESSAGES', undefined, p)
      if (api === 'chat') {
        if (m.tool_calls != null) {
          if (!Array.isArray(m.tool_calls) || m.role !== 'assistant') fail('INVALID_CALL', undefined, p)
          m.tool_calls.forEach((c, j) => {
            const q = `${p}.tool_calls[${j}]`
            if (!obj(c?.function)) fail('INVALID_CALL', undefined, q)
            declare(c, 'id', q + '.id')
            c.function.arguments = asArgs(c.function.arguments, q + '.function.arguments')
          })
        }
        if (m.role === 'tool') result(m, 'tool_call_id', p + '.tool_call_id')
      } else if (Array.isArray(m.content)) {
        m.content.forEach((c, j) => {
          const q = `${p}.content[${j}]`
          if (c?.type === 'tool_use') {
            if (m.role !== 'assistant' || !obj(c.input)) fail('INVALID_CALL', undefined, q)
            declare(c, 'id', q + '.id')
          }
          if (c?.type === 'tool_result') {
            if (m.role !== 'user') fail('INVALID_RESULT', undefined, q)
            result(c, 'tool_use_id', q + '.tool_use_id')
          }
        })
      }
    })
  } else fail('UNKNOWN_ENDPOINT')
  if (seen.size !== answered.size)
    fail('MISSING_RESULT', undefined, paths[labels.findIndex((k) => !answered.has(k))])
  return { body, labels, paths }
}
export function makeMatcher() {
  const left = new Map(),
    right = new Map()
  return (expected, api, request, step) => {
    if (expected.api !== api) fail('REQUEST_DRIFT', step, '$.endpoint')
    const a = projectRequest(api, expected.request)
    const b = projectRequest(api, request)
    const path = mismatch(a.body, b.body)
    if (path) fail('REQUEST_DRIFT', step, path)
    for (let i = 0; i < a.labels.length; i++) {
      const x = a.labels[i],
        y = b.labels[i]
      if ((left.has(x) && left.get(x) !== y) || (right.has(y) && right.get(y) !== x))
        fail('ID_DRIFT', step, b.paths[i])
      left.set(x, y)
      right.set(y, x)
    }
  }
}
