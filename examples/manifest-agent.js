// Only reads two installed package manifests, or their checked-in public
// projections for a dependency-free offline demonstration.
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const catalog = JSON.parse(readFileSync(new URL('./manifests.json', import.meta.url)))
const [variant = 'base', driver = 'native'] = process.argv.slice(2)
assert(['base', 'branch'].includes(variant))
assert(['native', 'sdk'].includes(driver))
const liveSdk = driver === 'sdk'
const url = process.env.OPENAI_BASE_URL
assert(url?.startsWith('http://127.0.0.1:') && url.endsWith('/v1'), 'Start this agent through tapefork.')
const client = liveSdk ? new (await import('openai')).default({ maxRetries: 0, timeout: 100000 }) : null
const tools = ['version', 'license'].map((field) => ({
  type: 'function',
  function: {
    name: 'package_' + field,
    description: 'Read the installed npm package ' + field + '.',
    parameters: {
      type: 'object',
      properties: { pkg: { type: 'string', enum: catalog.map((x) => x.name) } },
      required: ['pkg'],
      additionalProperties: false,
    },
  },
}))
async function tool(call) {
  const name = call.function.name
  const args = JSON.parse(call.function.arguments)
  const pkg = catalog.find((x) => x.name === args.pkg)
  assert(pkg && tools.some((t) => t.function.name === name) && Object.keys(args).length === 1)
  if (liveSdk) return (await import('./packages.js')).inspectPackage(name, args)
  return pkg[name.slice('package_'.length)]
}
const messages = [
  {
    role: 'system',
    content:
      'You are checking installed npm packages. Use exactly one requested tool per lookup. Do not guess. Answer briefly when asked to summarize. /no_think',
  },
  { role: 'user', content: 'Look up the installed version of openai. Call the matching tool now.' },
]
const answers = []
for (let i = 0; i < 3; i++) {
  const request = {
    model: 'Qwen3-4B-Q4_K_M',
    messages,
    temperature: 0,
    seed: 42,
    max_tokens: 192,
    chat_template_kwargs: { enable_thinking: false },
    ...(i < 2 ? { tools, tool_choice: 'auto' } : {}),
  }
  let data
  if (client) data = await client.chat.completions.create(request)
  else {
    const res = await fetch(url + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      redirect: 'error',
      signal: AbortSignal.timeout(100000),
    })
    assert(res.ok, 'Model request failed')
    data = await res.json()
  }
  const msg = data.choices[0].message
  if (i === 2) {
    assert(
      typeof msg.content === 'string' && answers.every((a) => msg.content.includes(a)),
      'Expected both results in final answer',
    )
    console.log('Verified both public package fields.')
    break
  }
  assert.equal(msg.tool_calls?.length, 1, 'Expected a single tool call')
  const call = msg.tool_calls[0]
  const value = await tool(call)
  const field = i === 0 ? 'version' : variant === 'branch' ? 'license' : 'version'
  const target = i === 0 || variant === 'branch' ? 'openai' : '@anthropic-ai/sdk'
  assert.equal(call.function.name, 'package_' + field)
  assert.equal(JSON.parse(call.function.arguments).pkg, target)
  answers.push(value)
  messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls })
  messages.push({ role: 'tool', tool_call_id: call.id, content: value })
  messages.push({
    role: 'user',
    content:
      i === 1
        ? 'Summarize both results in one sentence. Include both exact returned strings verbatim, including punctuation.'
        : variant === 'branch'
          ? 'Next, look up the license of openai. Call the matching tool now.'
          : 'Next, look up the installed version of @anthropic-ai/sdk. Call the matching tool now.',
  })
}
