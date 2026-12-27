import { checked, fail, guardTree, guardText, limits, mismatch, obj } from './guard.js'
import { asArgs } from './match.js'

// A raw UTF-8 body is kept for replay. Walk logical events separately so network
// chunk boundaries never become part of matching or split a multibyte character.
function* lines(s) {
  let pos = s.charCodeAt(0) === 0xfeff ? 1 : 0,
    count = 0
  for (const hit of s.matchAll(/\r\n|\r|\n/g)) {
    if (++count > limits.events * 12) fail('LINE_LIMIT')
    yield s.slice(pos, hit.index)
    pos = hit.index + hit[0].length
  }
  if (pos !== s.length) fail('PARTIAL_STREAM')
}
export function* events(s, forbidden = []) {
  let data = [],
    name = '',
    count = 0
  for (const line of lines(s)) {
    if (line === '') {
      if (data.length) {
        if (++count > limits.events) fail('EVENT_LIMIT')
        const text = data.join('\n')
        const value = text === '[DONE]' ? text : checked(text, 'BAD_EVENT')
        if (value !== '[DONE]' && !obj(value)) fail('BAD_EVENT')
        guardTree(value, forbidden)
        if (value !== '[DONE]' && name && name !== 'message' && value.type && name !== value.type)
          fail('EVENT_TYPE_MISMATCH')
        if (name === 'error' || value?.error || value?.type === 'error') fail('STREAM_ERROR')
        yield value
      }
      name = ''
      data = []
    } else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    else if (line.startsWith('event:')) name = line.slice(6).trim()
  }
  if (data.length || name || !count || !/(?:\r\n\r\n|\n\n|\r\r|\r\n\n)$/.test(s)) fail('PARTIAL_STREAM')
}
function count(n) {
  if (n == null) return null
  if (!Number.isSafeInteger(n) || n < 0) fail('INVALID_USAGE')
  return n
}
function usage(u = {}, api) {
  const input = count(api === 'chat' ? u?.prompt_tokens : u?.input_tokens)
  const output = count(api === 'chat' ? u?.completion_tokens : u?.output_tokens)
  const cached = api === 'messages' ? (count(u?.cache_read_input_tokens) ?? 0) : 0
  const written = api === 'messages' ? (count(u?.cache_creation_input_tokens) ?? 0) : 0
  const total =
    count(u?.total_tokens) ??
    (input == null || output == null ? null : count(input + output + cached + written))
  return { input, output, total, ...(api === 'messages' ? { cached, written } : {}) }
}
function ordered(map, code) {
  const list = []
  for (let i = 0; i < map.size; i++) {
    if (!map.has(i)) fail(code)
    list.push(map.get(i))
  }
  return list
}
function index(n) {
  if (!Number.isSafeInteger(n) || n < 0 || n > limits.events) fail('INVALID_INDEX')
  return n
}
function add(value) {
  if (value == null) return ''
  if (typeof value !== 'string') fail('INVALID_DELTA')
  return value
}
function chatStream(rows) {
  const calls = new Map()
  let finish = null,
    text = '',
    done = false,
    counts,
    reasoning = ''
  for (const row of rows) {
    if (done) fail('EVENT_AFTER_END')
    if (row === '[DONE]') {
      done = true
      continue
    }
    if (row.usage) counts = row.usage
    if (!Array.isArray(row.choices) || row.choices.length > 1) fail('SINGLE_CHOICE_REQUIRED')
    for (const c of row.choices) {
      if (c.index !== 0 || finish) fail('INVALID_CHOICE')
      const d = c.delta ?? {}
      text += add(d.content)
      reasoning += add(d.reasoning_content ?? d.reasoning)
      if (d.tool_calls != null && !Array.isArray(d.tool_calls)) fail('INVALID_CALL')
      for (const part of d.tool_calls ?? []) {
        const i = index(part.index)
        const tool = calls.get(i) ?? { id: '', function: { name: '', arguments: '' } }
        tool.id += add(part.id)
        tool.function.name += add(part.function?.name)
        tool.function.arguments += add(part.function?.arguments)
        calls.set(i, tool)
      }
      if (c.finish_reason) finish = c.finish_reason
    }
  }
  if (!finish || !done) fail('PARTIAL_STREAM')
  return {
    choices: [
      {
        finish_reason: finish,
        message: { content: text, tool_calls: ordered(calls, 'CALL_GAP'), reasoning_content: reasoning },
      },
    ],
    usage: counts,
  }
}
function responsesStream(rows) {
  let completed = null,
    started = false
  const active = new Map(),
    done = new Map()
  for (const row of rows) {
    if (row === '[DONE]') fail('UNEXPECTED_END')
    if (completed) fail('EVENT_AFTER_END')
    if (['response.failed', 'response.incomplete', 'response.cancelled'].includes(row.type))
      fail('INCOMPLETE_RESPONSE')
    if (row.type === 'response.created') {
      if (started) fail('DUPLICATE_START')
      started = true
    }
    if (!started) fail('MISSING_START')
    if (row.type === 'response.output_item.added') {
      const i = index(row.output_index)
      if (!obj(row.item) || active.has(i) || done.has(i)) fail('INVALID_ITEM')
      active.set(i, { item: row.item, parts: [], texts: new Map() })
    }
    if (
      row.type === 'response.function_call_arguments.delta' ||
      row.type === 'response.function_call_arguments.done' ||
      row.type === 'response.output_text.delta'
    ) {
      const item = active.get(index(row.output_index))
      if (!item || !row.item_id || item.item.id !== row.item_id) fail('ITEM_ID_MISMATCH')
      if (row.type === 'response.output_text.delta') {
        const k = index(row.content_index)
        item.texts.set(k, (item.texts.get(k) ?? '') + add(row.delta))
      } else {
        if (item.item.type !== 'function_call' || item.argsDone) fail('INVALID_ARGUMENT_EVENT')
        if (row.type.endsWith('.delta')) item.parts.push(add(row.delta))
        else {
          if (item.parts.length && item.parts.join('') !== row.arguments) fail('ARGUMENT_MISMATCH')
          item.argsDone = true
          item.args = row.arguments
        }
      }
    }
    if (row.type === 'response.output_item.done') {
      const i = index(row.output_index)
      const entry = active.get(i)
      if (!entry || !obj(row.item) || row.item.id !== entry.item.id || row.item.type !== entry.item.type)
        fail('ITEM_ID_MISMATCH')
      if (
        entry.item.type === 'function_call' &&
        (entry.item.call_id !== row.item.call_id ||
          entry.item.name !== row.item.name ||
          (entry.parts.length && !entry.argsDone) ||
          (entry.argsDone && entry.args !== row.item.arguments))
      )
        fail('ARGUMENT_MISMATCH')
      for (const [k, v] of entry.texts) if (row.item.content?.[k]?.text !== v) fail('TEXT_MISMATCH')
      active.delete(i)
      done.set(i, row.item)
    }
    if (row.type === 'response.completed') {
      if (active.size || !obj(row.response) || mismatch(ordered(done, 'ITEM_GAP'), row.response.output))
        fail('PARTIAL_STREAM')
      completed = row.response
    }
  }
  if (!completed) fail('PARTIAL_STREAM')
  return completed
}
function messagesStream(rows) {
  let first = null,
    stop_reason = null,
    counts = {},
    stopped = false
  const active = new Map(),
    content = new Map()
  for (const row of rows) {
    if (stopped) fail('EVENT_AFTER_END')
    if (row.type === 'ping') continue
    if (row.type === 'message_start') {
      if (first || !obj(row.message)) fail('BAD_START')
      first = row.message
      counts = { ...first.usage }
      continue
    }
    if (!first) fail('MISSING_START')
    if (row.type === 'message_stop') {
      if (active.size || !stop_reason) fail('PARTIAL_STREAM')
      stopped = true
      continue
    }
    if (stop_reason) fail('EVENT_AFTER_END')
    if (row.type === 'content_block_start') {
      const i = index(row.index)
      if (!obj(row.content_block) || active.has(i) || content.has(i)) fail('BAD_BLOCK')
      active.set(i, { block: row.content_block, parts: [] })
    }
    if (row.type === 'content_block_delta') {
      const item = active.get(index(row.index))
      if (!item || !obj(row.delta)) fail('BAD_BLOCK')
      const { block, parts } = item,
        d = row.delta
      if (d.type === 'input_json_delta') {
        if (block.type !== 'tool_use') fail('BAD_BLOCK')
        parts.push(add(d.partial_json))
      } else if (d.type === 'text_delta') block.text = add(block.text) + add(d.text)
      else if (d.type === 'thinking_delta') block.thinking = add(block.thinking) + add(d.thinking)
      else if (d.type === 'signature_delta') block.signature = add(block.signature) + add(d.signature)
    }
    if (row.type === 'content_block_stop') {
      const i = index(row.index),
        entry = active.get(i)
      if (!entry) fail('BAD_BLOCK')
      if (entry.parts.length) entry.block.input = asArgs(entry.parts.join(''))
      active.delete(i)
      content.set(i, entry.block)
    }
    if (row.type === 'message_delta') {
      if (active.size) fail('PARTIAL_STREAM')
      stop_reason = row.delta?.stop_reason
      Object.assign(counts, row.usage)
    }
  }
  if (!stopped) fail('PARTIAL_STREAM')
  return { ...first, content: ordered(content, 'BLOCK_GAP'), stop_reason, usage: counts }
}
export function interpret(api, format, raw, forbidden = []) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > limits.response) fail('RESPONSE_LIMIT')
  guardText(raw, forbidden)
  let body
  if (format === 'sse') {
    const rows = events(raw, forbidden)
    if (api === 'chat') body = chatStream(rows)
    else if (api === 'responses') body = responsesStream(rows)
    else if (api === 'messages') body = messagesStream(rows)
  } else if (format === 'json') body = checked(raw.replace(/^\ufeff/, ''), 'BAD_RESPONSE')
  if (!obj(body) || body.error) fail('BAD_RESPONSE')
  guardTree(body, forbidden)
  const calls = [],
    texts = [],
    ids = new Set()
  function tool(id, name, args) {
    if (typeof id !== 'string' || !id || ids.has(id) || typeof name !== 'string' || !name)
      fail('BAD_TOOL')
    ids.add(id)
    calls.push({ id, name, args: asArgs(args) })
  }
  let finish
  if (api === 'chat') {
    if (body.choices?.length !== 1) fail('SINGLE_CHOICE_REQUIRED')
    const { message, finish_reason } = body.choices[0]
    if (!obj(message) || !['tool_calls', 'stop'].includes(finish_reason)) fail('INCOMPLETE_RESPONSE')
    finish = finish_reason
    if (message.content != null) texts.push(add(message.content))
    for (const c of message.tool_calls ?? []) tool(c.id, c.function?.name, c.function?.arguments)
    if (finish === 'tool_calls' && !calls.length) fail('BAD_TOOL')
  } else if (api === 'responses') {
    if (body.status !== 'completed' || !Array.isArray(body.output)) fail('INCOMPLETE_RESPONSE')
    finish = body.status
    for (const o of body.output) {
      if (o.type === 'function_call') tool(o.call_id, o.name, o.arguments)
      if (o.type === 'message') for (const c of o.content ?? []) texts.push(add(c.text ?? c.refusal))
    }
  } else if (api === 'messages') {
    if (
      !['tool_use', 'end_turn', 'stop_sequence'].includes(body.stop_reason) ||
      !Array.isArray(body.content)
    )
      fail('INCOMPLETE_RESPONSE')
    finish = body.stop_reason
    for (const o of body.content) {
      if (o.type === 'tool_use') tool(o.id, o.name, o.input)
      if (o.type === 'text') texts.push(add(o.text))
    }
    if (finish === 'tool_use' && !calls.length) fail('BAD_TOOL')
  } else fail('UNKNOWN_ENDPOINT')
  const view = { calls, text: texts.join(''), usage: usage(body.usage, api), finish }
  guardTree(view, forbidden)
  return view
}
