import assert from 'node:assert/strict'
import { inspectPackage, specs } from '../examples/packages.js'
const [api, format, variant = 'base'] = process.argv.slice(2)
const stream = format === 'sse'
const options = { maxRetries: 0, timeout: 5000 }
const client =
  api === 'messages'
    ? new (await import('@anthropic-ai/sdk')).default(options)
    : new (await import('openai')).default(options)
const start =
  variant === 'drift'
    ? 'changed confidential prompt'
    : 'Check both public SDK manifests in parallel. Then check the second package.'
const prompt = { role: 'user', content: start }
const idFor = (id, i, j) => (variant === 'rename' ? `dynamic-${i}-${j}` : id)
const defs = Object.entries(specs).map(([name, parameters]) => ({ name, parameters }))
const messages = [prompt]
for (let i = 1; i <= 3; i++) {
  const model = i >= 2 && variant === 'fork' ? 'branch-model' : 'control-model'
  let count = 0
  if (api === 'chat') {
    const body = {
      model,
      messages,
      tools: defs.map((d) => ({ type: 'function', function: d })),
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
    }
    const result = stream
      ? await client.chat.completions.stream(body).finalChatCompletion()
      : await client.chat.completions.create(body)
    const answer = result.choices[0].message
    messages.push(answer)
    for (const call of answer.tool_calls ?? []) {
      call.id = idFor(call.id, i, count++)
      const content = inspectPackage(call.function.name, JSON.parse(call.function.arguments))
      messages.push({ role: 'tool', tool_call_id: call.id, content })
    }
    if (i === 3) assert.equal(answer.content, '完成 ✓')
  } else if (api === 'responses') {
    const body = {
      model,
      input: messages,
      tools: defs.map((d) => ({ type: 'function', ...d })),
      store: false,
    }
    const result = stream
      ? await client.responses.stream(body).finalResponse()
      : await client.responses.create(body)
    for (const item of result.output) {
      if (item.type !== 'function_call') continue
      item.call_id = idFor(item.call_id, i, count++)
      if (variant === 'rename') item.id = 'item-' + item.call_id
      messages.push(item)
      const output = inspectPackage(item.name, JSON.parse(item.arguments))
      messages.push({ type: 'function_call_output', call_id: item.call_id, output })
    }
    if (i === 3) assert.equal(result.output_text, '完成 ✓')
  } else {
    const body = {
      model,
      max_tokens: 256,
      messages,
      tools: defs.map(({ name, parameters }) => ({ name, input_schema: parameters })),
    }
    const result = stream
      ? await client.messages.stream(body).finalMessage()
      : await client.messages.create(body)
    messages.push({ role: 'assistant', content: result.content })
    const content = []
    for (const block of result.content) {
      if (block.type !== 'tool_use') continue
      block.id = idFor(block.id, i, count++)
      content.push({
        type: 'tool_result',
        tool_use_id: block.id,
        content: inspectPackage(block.name, block.input),
      })
    }
    if (content.length) messages.push({ role: 'user', content })
    if (i === 3) assert.equal(result.content[0].text, '完成 ✓')
  }
  assert.equal(count, 3 - i)
  if (variant === 'short') break
}
