#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { run } from '../src/run.js'
import { diffCommand, demo } from '../src/report.js'
import { fail, safeError } from '../src/guard.js'

const help = `tapefork   /   record once, rerun the suffix

  tapefork demo [out.html]    Replay two public Qwen traces locally
  tapefork record FILE --upstream ORIGIN -- COMMAND [args...]
  tapefork replay FILE [--speed instant] -- COMMAND [args...]
  tapefork fork BASE --from-step N --out FILE --upstream ORIGIN -- COMMAND [args...]
  tapefork diff BASE BRANCH [--json | --html [out.html]] [--redact] [--check]
  With --html, the default output is tapefork.html. --redact exports only aggregates.

Live routes take an HTTPS origin, or a local HTTP origin without a key.
--auth-env NAME reads an HTTPS credential in the parent process only.
--timeout-ms N bounds each upstream response. --deadline-ms N bounds the command.
--json emits a machine summary. --show-child connects child I/O to this terminal.
--check exits 3 if the traces differ. A step is one model request (1-based).
Only traffic sent to the injected SDK endpoints is replayed. Your command still
executes tools. Use read-only tools and protect tapes as private transcripts.`
const flags = {
  record: ['upstream', 'auth-env', 'timeout-ms', 'deadline-ms', 'json', 'show-child'],
  replay: ['speed', 'deadline-ms', 'show-child', 'json'],
  fork: ['from-step', 'out', 'upstream', 'auth-env', 'timeout-ms', 'deadline-ms', 'json', 'show-child'],
  diff: ['check', 'json', 'html', 'redact'],
}
function natural(x) {
  if (x === undefined) return
  if (!/^[1-9]\d*$/.test(x) || Number(x) > 2147483647) fail('INVALID_INTEGER')
  return Number(x)
}
function options(mode, args) {
  const choices = flags[mode].map((k) => [
    k,
    { type: ['json', 'show-child', 'check', 'redact'].includes(k) ? 'boolean' : 'string' },
  ])
  let parsed
  try {
    parsed = parseArgs({
      args,
      options: Object.fromEntries(choices),
      allowPositionals: true,
      tokens: true,
    })
  } catch {
    fail('USAGE')
  }
  const names = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name)
  if (names.length !== new Set(names).size) fail('DUPLICATE_OPTION')
  return parsed
}
async function main([mode, ...args]) {
  if (!mode || mode === '--help' || mode === '-h' || mode === 'help') {
    console.log(help)
    return
  }
  if (mode === '--version') {
    console.log('0.1.0')
    return
  }
  if (mode === 'demo') {
    if (args.length > 1 || args[0]?.startsWith('-')) fail('USAGE')
    return demo(args[0] ?? 'tapefork-demo.html')
  }
  if (!Object.hasOwn(flags, mode)) fail('USAGE')
  if (mode === 'diff')
    args = args.map((x, i) =>
      x === '--html' && (!args[i + 1] || args[i + 1].startsWith('-')) ? '--html=tapefork.html' : x,
    )
  const split = args.indexOf('--')
  if (mode === 'diff' && split !== -1) fail('USAGE')
  const { positionals, values: v } = options(mode, split === -1 ? args : args.slice(0, split))
  if (mode === 'diff') {
    if (positionals.length !== 2) fail('USAGE')
    return diffCommand(positionals, v)
  }
  if (
    split === -1 ||
    positionals.length !== 1 ||
    (v.speed && v.speed !== 'instant') ||
    (v.json && v['show-child'])
  )
    fail('USAGE')
  const result = await run({
    mode,
    path: positionals[0],
    out: v.out,
    from: natural(v['from-step']),
    origin: v.upstream,
    authKey: v['auth-env'],
    timeout: natural(v['timeout-ms']),
    deadline: natural(v['deadline-ms']),
    show: v['show-child'],
    command: args.slice(split + 1),
  })
  const { steps, live, reused } = result
  console.log(
    v.json
      ? JSON.stringify(result)
      : `tapefork   /   ${mode}   ${steps} steps · ${reused.steps} replayed · ${live.steps} upstream · ${live.tokens ?? 'unknown'} live tokens`,
  )
}
main(process.argv.slice(2)).catch((err) => {
  const e = safeError(err)
  console.error('tapefork   /   ' + e.message + (e.code === 'USAGE' ? '   See tapefork --help.' : ''))
  process.exitCode = ['REQUEST_DRIFT', 'ID_DRIFT', 'MISSING_STEP', 'EXTRA_STEP'].includes(e.code) ? 3 : 2
})
