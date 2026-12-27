import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { control } from './protocol.js'
import { readTape } from '../src/tape.js'
import { cli } from './cli.js'
import { inspectPackage } from '../examples/packages.js'
const driver = (api, format, variant) => ['--', process.execPath, 'test/agent.js', api, format, variant]
async function ok(args) {
  const { code, stdout, stderr } = await cli(args)
  assert.equal(code, 0, stderr)
  return JSON.parse(stdout)
}
for (const api of ['chat', 'responses', 'messages'])
  for (const format of ['json', 'sse']) {
    test(`official SDK / ${api} · ${format} · two parallel calls → one → answer`, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'tapefork-'))
      t.after(() => rm(dir, { recursive: true, force: true }))
      const a = join(dir, 'a.tape.json'),
        b = join(dir, 'b.tape.json')
      const first = await control()
      try {
        const info = await ok([
          'record',
          a,
          '--json',
          '--upstream',
          first.origin,
          ...driver(api, format, 'base'),
        ])
        assert.equal(info.live.steps, 3)
        assert.equal(info.live.tokens, 63)
        assert.deepEqual(
          first.requests.map((q) => q.step),
          [1, 2, 3],
        )
        assert(first.requests.every((q) => !q.auth))
        const history = JSON.stringify(first.requests[2].request)
        assert(history.includes(inspectPackage('package_version', { pkg: 'openai' })))
        assert(history.includes(inspectPackage('package_license', { pkg: '@anthropic-ai/sdk' })))
      } finally {
        await first.close()
      }
      const content = await readFile(a, 'utf8')
      assert(!content.includes(first.origin))
      assert(!content.includes('offline-local'))
      assert.equal((await stat(a)).mode & 0o777, 0o600)
      const tape = await readTape(a)
      assert.deepEqual(
        tape.steps.map((s) => s.calls.length),
        [2, 1, 0],
      )
      assert(
        tape.steps.every(
          (s) => s.api === api && s.format === format && s.timing.totalMs >= s.timing.firstMs,
        ),
      )
      const replay = await ok([
        'replay',
        a,
        '--speed',
        'instant',
        '--json',
        ...driver(api, format, 'rename'),
      ])
      assert.equal(replay.live.steps, 0)
      assert.equal(replay.reused.steps, 3)
      const second = await control()
      try {
        const suffix = await ok([
          'fork',
          a,
          '--from-step',
          '2',
          '--out',
          b,
          '--upstream',
          second.origin,
          '--json',
          ...driver(api, format, 'fork'),
        ])
        assert.equal(suffix.reused.steps, 1)
        assert.equal(suffix.live.steps, 2)
        assert.deepEqual(
          second.requests.map((q) => q.step),
          [2, 3],
        )
        assert(second.requests.every((q) => q.request.model === 'branch-model'))
      } finally {
        await second.close()
      }
      assert.equal(await readFile(a, 'utf8'), content)
      const diff = await ok(['diff', a, b, '--json'])
      assert.equal(diff.firstChange, 2)
      assert.equal(diff.reusedSteps, 1)
      assert.equal(diff.reusedTokens, 21)
      assert.equal(diff.rows[1].request, '$.model')
      assert.equal(diff.rows[1].calls[0].argument, '$.arguments.pkg')
      assert.equal(diff.rows[1].calls[0].nameChanged, true)
      assert.equal((await cli(['diff', a, b, '--check'])).code, 3)
      assert.equal((await ok(['diff', a, a, '--json', '--check'])).firstChange, null)
      const branch = await ok(['replay', b, '--json', ...driver(api, format, 'fork')])
      assert.equal(branch.reused.steps, 3)
      if (format === 'sse') {
        const mismatch = await cli(['replay', a, ...driver(api, format, 'drift')])
        assert.equal(mismatch.code, 3)
        assert.match(mismatch.stderr, /REQUEST_DRIFT at step 1.*(?:messages|input)\[0\].content/)
        assert(!mismatch.stderr.includes('confidential'))
        const short = await cli(['replay', a, ...driver(api, format, 'short')])
        assert.equal(short.code, 3)
        assert.match(short.stderr, /MISSING_STEP at step 2/)
      }
    })
  }
