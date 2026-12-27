import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { readTape, checkNew, saveNew } from './tape.js'
import { compare, formatDiff } from './diff.js'
import { run } from './run.js'
import { fail } from './guard.js'
const file = (path) => fileURLToPath(new URL(path, import.meta.url))
const asset = (path, encoding = 'utf8') => readFileSync(file('./ui/' + path), encoding)
const example = (name) => file('../examples/' + name + '.tape.json')
const sheet = () =>
  ['manrope', 'plex']
    .map(
      (name, i) => `/* ${asset('fonts/' + name + '-OFL.txt')} */
@font-face{font-family:${i ? 'Plex' : 'Manrope'};font-weight:${i ? '500' : '200 800'};font-display:swap;src:url(data:font/woff2;base64,${asset('fonts/' + name + '.woff2', 'base64')}) format('woff2')}`,
    )
    .join('\n')
function scriptData(data) {
  return JSON.stringify(data).replace(
    /[<>&\u2028\u2029]/g,
    (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
  )
}
// No strings originating in the model, tools, paths or fields enter a shared
// report. The two enums in brief() are validated against endpoint and media type.
export function redacted(diff) {
  const names = new Map()
  function alias(name) {
    if (!name) return null
    if (!names.has(name)) names.set(name, 'tool_' + (names.size + 1))
    return names.get(name)
  }
  return {
    ...diff,
    rows: diff.rows.map((r) => ({
      ...r,
      request: r.request ? '$.request' : null,
      calls: r.calls.map((c) => ({
        before: alias(c.before),
        after: alias(c.after),
        nameChanged: c.nameChanged,
        argument: c.argument ? '$.arguments' : null,
      })),
    })),
  }
}
export function aggregate(d) {
  return {
    before: d.before,
    after: d.after,
    live: d.live,
    forkFrom: d.forkFrom,
    firstChange: d.firstChange,
    reusedSteps: d.reusedSteps,
    reusedTokens: d.reusedTokens,
  }
}
async function isExample(a, b) {
  const [base, branch] = await Promise.all([readTape(example('base')), readTape(example('branch'))])
  return isDeepStrictEqual(a, base) && isDeepStrictEqual(b, branch)
}
export function render(diff, { redact = false, publicExample = false } = {}) {
  const summary = aggregate(diff)
  const data = redact
    ? { summary, redact: true }
    : {
        summary,
        redact: false,
        rows: diff.rows,
        publicExample,
        installedHere:
          publicExample &&
          resolve('node_modules/tapefork/bin/tapefork.js') === file('../bin/tapefork.js'),
      }
  const nonce = randomBytes(18).toString('base64')
  const code = asset('card.js') + '\n' + asset(redact ? 'share.js' : 'review.js')
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'">
<title>tapefork · ${redact ? 'Share card' : 'Trace comparison'}</title>
<style id="fonts">${sheet()}</style>
<style>${asset('review.css')}</style></head><body><main id="app"></main>
<dialog id="share" aria-label="Aggregate share card"></dialog><div id="notice" role="status"></div>
<script nonce="${nonce}">const trace=${scriptData(data)};\n${code}</script></body></html>`
}
export async function diffCommand([aPath, bPath], flags) {
  const { html, redact, json, check } = flags
  if (html !== undefined) {
    if (!html || json) fail('USAGE')
    await checkNew(html)
  }
  const [a, b] = await Promise.all([readTape(aPath), readTape(bPath)])
  const full = compare(a, b)
  const diff = redact ? redacted(full) : full
  if (html) {
    const publicExample = !redact && (await isExample(a, b))
    if (publicExample) {
      diff.rows.forEach((row, i) =>
        row.calls.forEach((call, j) => {
          call.publicFields = {
            before: a.steps[i].calls[j]?.args.pkg,
            after: b.steps[i].calls[j]?.args.pkg,
          }
        }),
      )
    }
    await saveNew(html, render(diff, { redact, publicExample }))
    console.log(
      `tapefork   /   ${redact ? 'Aggregate share card' : 'Offline trace review'} saved to a new HTML file.`,
    )
  } else console.log(json ? JSON.stringify(diff) : formatDiff(diff))
  if (check && diff.firstChange !== null) process.exitCode = 3
}
export async function demo(output) {
  await checkNew(output)
  for (const which of ['base', 'branch']) {
    const result = await run({
      mode: 'replay',
      path: example(which),
      command: [process.execPath, file('../examples/manifest-agent.js'), which],
    })
    console.log(
      `${which}   ${result.reused.steps}/${result.steps} replayed · ${result.live.steps} upstream`,
    )
  }
  await diffCommand([example('base'), example('branch')], { html: output })
  if (output === 'tapefork-demo.html') console.log('Open tapefork-demo.html in your browser.')
}
