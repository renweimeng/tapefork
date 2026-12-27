// Only for the two public package-manifest runs produced by verify-model.py.
// This allowlisted transformation is not a scrubber for users' private tapes.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readTape, writeTape } from '../src/tape.js'
const [dir, target] = process.argv.slice(2)
assert(dir && target)
const names = ['openai', '@anthropic-ai/sdk']
for (const kind of ['base', 'branch']) {
  const tape = await readTape(join(dir, kind + '.tape.json'))
  assert.equal(tape.steps.length, 3)
  const ids = new Map()
  for (const [i, step] of tape.steps.entries()) {
    assert.equal(step.format, 'json')
    assert.equal(step.api, 'chat')
    assert.equal(step.request.model, 'Qwen3-4B-Q4_K_M')
    for (const msg of step.request.messages) {
      for (const c of msg.tool_calls ?? []) {
        assert(ids.has(c.id))
        c.id = ids.get(c.id)
      }
      if (msg.role === 'tool') {
        assert(ids.has(msg.tool_call_id))
        msg.tool_call_id = ids.get(msg.tool_call_id)
      }
    }
    const body = JSON.parse(step.raw)
    const result = body.choices[0].message
    body.id = 'chatcmpl-public-' + (i + 1)
    delete body.created
    delete body.system_fingerprint
    delete body.timings
    for (const [j, c] of (result.tool_calls ?? []).entries()) {
      const id = 'call_public_' + (i + 1) + '_' + (j + 1)
      assert(names.includes(JSON.parse(c.function.arguments).pkg))
      ids.set(c.id, id)
      c.id = id
      step.calls[j].id = id
    }
    step.raw = JSON.stringify(body)
  }
  await writeTape(join(target, kind + '.tape.json'), tape)
}
