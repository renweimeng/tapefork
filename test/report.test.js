import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { cli } from './cli.js'
import { readTape, writeTape } from '../src/tape.js'
import { render } from '../src/report.js'
import { compare } from '../src/diff.js'
const source = 'examples/base.tape.json',
  branch = 'examples/branch.tape.json'
async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'review-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  return dir
}
test('demo replays two real traces offline and creates a new private file once', async (t) => {
  const output = join(await workspace(t), 'report.html')
  const a = await cli(['demo', output])
  assert.equal(a.code, 0, a.stderr)
  assert.equal(a.stdout.match(/3\/3 replayed · 0 upstream/g)?.length, 2)
  assert.equal((await stat(output)).mode & 0o777, 0o600)
  const s = await readFile(output, 'utf8')
  assert(s.includes('@anthropic-ai/sdk'))
  assert(s.includes("connect-src 'none'"))
  assert(!s.includes('Look up the installed'))
  assert(!s.includes('Apache-2.0'))
  const b = await cli(['diff', source, branch, '--html', output, '--redact'])
  assert.match(b.stderr, /OUTPUT_EXISTS/)
  assert.equal(s, await readFile(output, 'utf8'))
})
test('custom tool, argument, prompt and answer markers cannot escape through redaction', async (t) => {
  const dir = await workspace(t),
    changed = join(dir, 'edited.tape.json'),
    report = join(dir, 'review.html'),
    share = join(dir, 'share.html')
  const tape = await readTape(branch)
  const s = tape.steps[1],
    raw = JSON.parse(s.raw)
  const inject = '</script><script>globalThis.injection=true</script>'
  s.request.messages[4].content = inject
  const name = 'internal_tool_19437'
  const key = 'customer_field_19437'
  const args = { [key]: 'value_19437' }
  s.calls[0].name = name
  s.calls[0].args = args
  const fn = raw.choices[0].message.tool_calls[0].function
  fn.name = name
  fn.arguments = JSON.stringify(args)
  s.raw = JSON.stringify(raw)
  const answer = JSON.parse(tape.steps[2].raw)
  answer.choices[0].message.content = 'answer_19437'
  tape.steps[2].raw = JSON.stringify(answer)
  await writeTape(changed, tape)
  for (const output of [report, share]) {
    const args = ['diff', source, changed, '--html', output]
    if (output === share) args.push('--redact')
    const result = await cli(args)
    assert.equal(result.code, 0, result.stderr)
    const html = await readFile(output, 'utf8')
    for (const x of [inject, 'answer_19437', 'value_19437', '@anthropic-ai/sdk', 'openai', changed])
      assert(!html.includes(x))
    assert.equal(html.includes(name), output === report)
    assert.equal(html.includes(key), output === report)
  }
  const json = await cli(['diff', source, changed, '--redact', '--json'])
  assert.equal(json.code, 0)
  assert(!json.stdout.includes('19437'))
  assert.equal(JSON.parse(json.stdout).reusedSteps, 1)
})
test('no names, paths, snippets or trace rows are serialized into aggregate-only HTML', async () => {
  const d = compare(await readTape(source), await readTape(branch))
  const html = render(d, { redact: true })
  for (const marker of [
    '$.arguments.pkg',
    'package_license',
    'package_version',
    '@anthropic-ai/sdk',
    'chatcmpl-public',
    '"rows":',
    'Apache-2.0',
  ])
    assert(!html.includes(marker))
  assert(html.includes('"reusedTokens":313'))
  assert(html.includes('"firstChange":2'))
  assert(html.includes('"tokens":589'))
})
test('interactive JSON payload cannot close a script tag', async () => {
  const d = compare(await readTape(source), await readTape(branch))
  d.rows[0].calls[0].before = '</script><img src=bad>'
  const html = render(d)
  assert.equal(html.match(/<\/script>/g)?.length, 1)
  assert(!html.includes('<img src=bad>'))
})
