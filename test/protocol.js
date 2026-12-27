// Deliberately controlled transport fixtures. No rows in this file are model
// measurements. The client uses the official SDK and reads installed manifests.
import http from 'node:http'
import { once } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { randomBytes } from 'node:crypto'
import { routes } from '../src/match.js'

const stats = { input_tokens: 12, output_tokens: 9, total_tokens: 21 }
const answer = '完成 ✓'
const pieces = (s) => [s.slice(0, 4), s.slice(4)]
function chat(model, calls) {
  const id = 'chatcmpl-control'
  const base = { id, model, created: 1, object: 'chat.completion' }
  const usage = { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 }
  const finish_reason = calls.length ? 'tool_calls' : 'stop'
  const tool_calls = calls.map((c) => ({
    id: c.id,
    type: 'function',
    function: { name: c.name, arguments: c.args },
  }))
  const msg = {
    role: 'assistant',
    content: calls.length ? null : answer,
    ...(calls.length ? { tool_calls } : {}),
  }
  const body = { ...base, choices: [{ index: 0, message: msg, finish_reason }], usage }
  const chunk = (delta, finish_reason = null) => ({
    ...base,
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason }],
  })
  const rows = [chunk({ role: 'assistant' })]
  if (calls.length) {
    rows.push(
      chunk({
        tool_calls: tool_calls.map((t, index) => ({
          ...t,
          index,
          function: { ...t.function, arguments: pieces(t.function.arguments)[0] },
        })),
      }),
    )
    rows.push(
      chunk({
        tool_calls: tool_calls.map((t, index) => ({
          index,
          function: { arguments: pieces(t.function.arguments)[1] },
        })),
      }),
    )
  } else rows.push(chunk({ content: answer }))
  rows.push(
    chunk({}, finish_reason),
    { ...base, object: 'chat.completion.chunk', choices: [], usage },
    '[DONE]',
  )
  return { body, rows }
}
function responses(model, calls) {
  const base = {
    id: 'resp_control',
    object: 'response',
    model,
    created_at: 1,
    parallel_tool_calls: true,
    error: null,
    incomplete_details: null,
    tools: [],
    tool_choice: 'auto',
  }
  const output = calls.map((c) => ({
    type: 'function_call',
    id: 'fc_' + c.id,
    call_id: c.id,
    name: c.name,
    arguments: c.args,
    status: 'completed',
  }))
  if (!calls.length)
    output.push({
      type: 'message',
      id: 'msg_control',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: answer, annotations: [] }],
    })
  const body = { ...base, output, status: 'completed', usage: stats }
  const rows = []
  const emit = (type, payload) => rows.push({ type, sequence_number: rows.length, ...payload })
  emit('response.created', { response: { ...base, output: [], status: 'in_progress', usage: null } })
  for (const [output_index, item] of output.entries()) {
    const location = { output_index, item_id: item.id }
    const partial = {
      ...item,
      status: 'in_progress',
      ...(item.type === 'function_call' ? { arguments: '' } : { content: [] }),
    }
    emit('response.output_item.added', { output_index, item: partial })
    if (item.type === 'function_call') {
      for (const delta of pieces(item.arguments))
        emit('response.function_call_arguments.delta', { ...location, delta })
      emit('response.function_call_arguments.done', {
        ...location,
        name: item.name,
        arguments: item.arguments,
      })
    } else {
      const p = { ...location, content_index: 0 }
      emit('response.content_part.added', { ...p, part: { ...item.content[0], text: '' } })
      emit('response.output_text.delta', { ...p, delta: answer })
      emit('response.output_text.done', { ...p, text: answer })
      emit('response.content_part.done', { ...p, part: item.content[0] })
    }
    emit('response.output_item.done', { output_index, item })
  }
  emit('response.completed', { response: body })
  return { body, rows }
}
function messages(model, calls) {
  const start = {
    id: 'msg_control',
    type: 'message',
    role: 'assistant',
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 0 },
  }
  const content = calls.map((c) => ({
    type: 'tool_use',
    id: c.id,
    name: c.name,
    input: JSON.parse(c.args),
  }))
  if (!calls.length) content.push({ type: 'text', text: answer })
  const stop_reason = calls.length ? 'tool_use' : 'end_turn'
  const body = { ...start, content, stop_reason, usage: { input_tokens: 12, output_tokens: 9 } }
  const rows = [{ type: 'message_start', message: start }, { type: 'ping' }]
  content.forEach((b, index) => {
    const tool = b.type === 'tool_use'
    rows.push({
      type: 'content_block_start',
      index,
      content_block: tool ? { ...b, input: {} } : { ...b, text: '' },
    })
    const deltas = tool
      ? pieces(JSON.stringify(b.input)).map((partial_json) => ({
          type: 'input_json_delta',
          partial_json,
        }))
      : [{ type: 'text_delta', text: answer }]
    for (const delta of deltas) rows.push({ type: 'content_block_delta', index, delta })
    rows.push({ type: 'content_block_stop', index })
  })
  rows.push(
    { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  )
  return { body, rows }
}
export function fixture(api, step = 1, branch = false) {
  const model = branch ? 'branch-model' : 'control-model'
  const tasks =
    step === 1
      ? [
          ['package_version', 'openai'],
          ['package_license', '@anthropic-ai/sdk'],
        ]
      : step === 2
        ? [[branch ? 'package_license' : 'package_version', branch ? 'openai' : '@anthropic-ai/sdk']]
        : []
  const calls = tasks.map(([name, pkg]) => ({
    id: 'call_' + randomBytes(6).toString('hex'),
    name,
    args: JSON.stringify({ pkg }),
  }))
  const { body, rows } = { chat, responses, messages }[api](model, calls)
  const sse = rows
    .map(
      (r) =>
        (api === 'chat' ? '' : 'event: ' + r.type + '\r\n') +
        'data: ' +
        (typeof r === 'string' ? r : JSON.stringify(r)) +
        '\r\n\r\n',
    )
    .join('')
  return { body, rows, sse }
}
export async function listen(fn) {
  const server = http.createServer(fn)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    close: async () => {
      const p = new Promise((res) => server.close(res))
      server.closeAllConnections()
      await p
    },
  }
}
export async function control() {
  const requests = []
  const server = await listen(async (req, res) => {
    const buf = []
    for await (const c of req) buf.push(c)
    const request = JSON.parse(Buffer.concat(buf))
    const api = routes.get(req.url)
    const history = request.input ?? request.messages
    const replies = history.filter(
      (o) =>
        o.role === 'tool' || o.type === 'function_call_output' || o.content?.[0]?.type === 'tool_result',
    )
    const step = replies.length ? (api === 'messages' ? 1 + replies.length : replies.length) : 1
    requests.push({
      api,
      step,
      auth: !!(req.headers.authorization || req.headers['x-api-key']),
      request,
    })
    if (!api || step < 1 || step > 3) {
      res.writeHead(400)
      res.end()
      return
    }
    const { body, sse } = fixture(api, step, request.model === 'branch-model')
    res.writeHead(200, { 'content-type': request.stream ? 'text/event-stream' : 'application/json' })
    const data = Buffer.from(request.stream ? sse : JSON.stringify(body))
    const character = data.indexOf(Buffer.from('完'))
    const cut = character >= 0 ? character + 1 : Math.floor(data.length / 2)
    res.write(data.subarray(0, cut))
    await tick()
    if (!res.destroyed) res.end(data.subarray(cut))
  })
  return { ...server, requests }
}
