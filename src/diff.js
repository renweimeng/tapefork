import { mismatch, safeName } from './guard.js'
import { projectRequest } from './match.js'
import { interpret } from './events.js'

export const round = (x) => Math.round(x * 1000) / 1000
export function totals(steps) {
  const n = steps.map((s) => s.usage.total)
  return {
    steps: steps.length,
    tokens: n.includes(null) ? null : n.reduce((a, b) => a + b, 0),
    ms: round(steps.reduce((a, s) => a + (s.timing.replayMs ?? s.timing.totalMs), 0)),
  }
}
export function runSummary(tape) {
  const reused = tape.steps.filter((s) => s.source === 'replay')
  const live = tape.steps.filter((s) => s.source === 'live')
  return { steps: tape.steps.length, reused: totals(reused), live: totals(live) }
}
function changes(oldCalls, newCalls) {
  const out = []
  for (let i = 0; i < Math.max(oldCalls.length, newCalls.length); i++) {
    const a = oldCalls[i],
      b = newCalls[i]
    const argument = mismatch(a?.args, b?.args, '$.arguments')
    out.push({
      before: a ? safeName(a.name) : null,
      after: b ? safeName(b.name) : null,
      nameChanged: a?.name !== b?.name,
      argument,
    })
  }
  return out
}
function brief(s) {
  if (!s) return null
  return {
    api: s.api,
    format: s.format,
    source: s.source,
    ms: s.timing.replayMs ?? s.timing.totalMs,
    firstMs: s.source === 'live' ? s.timing.firstMs : null,
    tokens: s.usage.total,
    inputs: s.usage.input,
    outputs: s.usage.output,
    calls: s.calls.length,
  }
}
export function compare(a, b) {
  const rows = []
  let prefix = 0
  for (let i = 0; i < Math.max(a.steps.length, b.steps.length); i++) {
    const x = a.steps[i],
      y = b.steps[i]
    const old = x && interpret(x.api, x.format, x.raw),
      next = y && interpret(y.api, y.format, y.raw)
    const request =
      !x || !y
        ? '$.step'
        : x.api !== y.api
          ? '$.endpoint'
          : mismatch(projectRequest(x.api, x.request).body, projectRequest(y.api, y.request).body)
    const calls = changes(x?.calls ?? [], y?.calls ?? [])
    const textChanged = old?.text !== next?.text
    const changed =
      !!request ||
      textChanged ||
      old?.finish !== next?.finish ||
      calls.some((c) => c.argument || c.nameChanged)
    if (i === prefix && y?.source === 'replay' && x && x.raw === y.raw && !request) prefix++
    rows.push({ step: i + 1, before: brief(x), after: brief(y), changed, request, textChanged, calls })
  }
  const reused = totals(b.steps.slice(0, prefix))
  return {
    before: totals(a.steps),
    after: totals(b.steps),
    live: runSummary(b).live,
    forkFrom: b.forkFrom,
    firstChange: rows.find((r) => r.changed)?.step ?? null,
    reusedSteps: prefix,
    reusedTokens: reused.tokens,
    rows,
  }
}
const number = (n) => (n == null ? 'unknown' : n.toLocaleString('en-US'))
export function formatDiff(summary) {
  const { rows, forkFrom, firstChange, reusedSteps, reusedTokens, before, after, live } = summary
  const lines = [
    'tapefork   /   TRACE DIFF',
    `Fork step ${forkFrom ?? '—'}   First semantic change ${firstChange ?? '—'}`,
    `Reused ${reusedSteps} steps · ${number(reusedTokens)} recorded tokens skipped`,
    `Trace ${before.steps} → ${after.steps} steps   ${number(before.tokens)} → ${number(after.tokens)} tokens   ${number(before.ms)} → ${number(after.ms)} ms`,
    `New upstream work   ${live.steps} steps · ${number(live.tokens)} tokens · ${number(live.ms)} ms`,
    '',
  ]
  for (const row of rows) {
    lines.push(
      `  ${row.step}  ${row.after?.source ?? 'removed'}   ${row.changed ? 'changed' : 'same'}${row.request ? '  ' + row.request : ''}${row.textChanged ? '  response text changed' : ''}`,
    )
    for (const call of row.calls) {
      lines.push(
        `     ${call.before ?? '—'}${call.nameChanged ? ' → ' + (call.after ?? '—') : ''}${call.argument ? '  ' + call.argument : ''}`,
      )
    }
  }
  return lines.join('\n')
}
