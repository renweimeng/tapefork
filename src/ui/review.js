async function copy(cmd, el) {
  const fallback = () => {
    const a = document.createElement('textarea')
    a.value = cmd
    a.style.position = 'fixed'
    a.style.left = '-100vw'
    document.body.append(a)
    a.select()
    let done = false
    try {
      done = document.execCommand('copy')
    } catch {}
    a.remove()
    return done
  }
  try {
    await navigator.clipboard.writeText(cmd)
  } catch {
    if (!fallback()) {
      const text = $('#manual')
      text.hidden = false
      text.value = cmd
      text.focus()
      text.select()
      toast('Select and copy the command below')
      return
    }
  }
  el.focus()
  toast('Command copied')
}
function command(mode) {
  const root = trace.installedHere ? 'node_modules/tapefork/' : ''
  const base = publicExample ? root + 'examples/base.tape.json' : 'base.tape.json'
  const agent = publicExample ? 'node ' + root + 'examples/manifest-agent.js ' : 'node agent.js'
  const prefix = publicExample ? 'node ' + root + 'bin/tapefork.js' : 'tapefork'
  return mode === 'replay'
    ? `${prefix} replay ${base} -- ${agent}${publicExample ? 'base' : ''}`
    : `${prefix} fork ${base} --from-step ${Math.min(selected, d.before.steps)} --out next.tape.json --upstream "$UPSTREAM" -- ${agent}${publicExample && selected <= 2 ? 'branch' : publicExample ? 'base' : ''}`
}
function metrics() {
  const mix = (side) => {
    let live = 0,
      replayed = 0
    for (const row of rows) {
      if (row[side]?.source === 'live') live++
      if (row[side]?.source === 'replay') replayed++
    }
    return (
      [replayed && fmt(replayed) + ' replayed', live && fmt(live) + ' live']
        .filter(Boolean)
        .join(' + ') || '0 steps'
    )
  }
  const change = rows.find((r) => r.step === d.firstChange)
  const call = change?.calls.find((c) => c.argument || c.nameChanged)
  const item = (
    id,
    label,
    num,
    unit,
    desc,
    color = '',
  ) => `<article class="metric ${color}"><div>${icon(id, 17)}${label}</div>
  <strong>${num} <small>${unit}</small></strong><p>${desc}</p></article>`
  return (
    item(
      'replay',
      'Reused prefix',
      fmt(d.reusedTokens),
      'tokens',
      steps(d.reusedSteps) + ' replayed from tape',
      'green',
    ) +
    item(
      'run',
      'New inference',
      fmt(d.live.tokens),
      'tokens',
      steps(d.live.steps) + ' sent upstream',
      'orange',
    ) +
    item(
      'branch',
      'First change',
      d.firstChange ? 'Step ' + pad(d.firstChange) : 'None',
      '',
      esc(call?.argument ?? change?.request ?? (change ? 'Response changed' : 'Same trace')),
      '',
    ) +
    item(
      'clock',
      'Total step time',
      ms(d.before.ms) + ' <span class="arrow">→</span> ' + ms(d.after.ms),
      '',
      mix('before') + ' vs. ' + mix('after'),
      'time',
    )
  )
}
function studio() {
  app.innerHTML = `<header><div class="wrap top"><div class="brand">${mark}tapefork</div><div class="crumb">Trace review</div><span class="offline">${icon('shield', 16)} Local file</span><button class="button dark" id="openShare">${icon('share', 17)}Share card</button></div></header>
 <div class="wrap workspace">
 <div class="intro"><h1>Trace comparison</h1><div class="tags">${publicExample ? '<strong>Qwen3-4B</strong><i></i>' : ''}${fmt(d.before.steps)} base / ${fmt(d.after.steps)} fork steps</div></div>
 <section class="metrics">${metrics()}</section>
 <section class="panel railPanel" aria-label="Interactive fork rail">
 <div class="bar"><h2>Fork rail</h2><span class="muted">${d.forkFrom ? 'Split at step ' + pad(d.forkFrom) : 'Independent traces'} · Select a step to inspect</span><div class="switch" id="filter">
 ${[
   ['all', 'All steps'],
   ['changed', 'Changes'],
   ['reused', 'Reused'],
 ]
   .map(([key, label]) => `<button data-filter="${key}">${label}</button>`)
   .join('')}</div></div>
 <div id="track"></div></section>
 <section class="panel details" aria-label="Step inspector">
 <div class="bar" id="focusBar"></div><div id="panes"></div>
 <div class="detailBottom"><div id="evidence"></div><div class="commands"><button data-copy="replay">${icon('replay', 15)}Copy replay</button><button data-copy="fork">${icon('branch', 15)}Copy fork</button></div></div></section>
 <textarea hidden id="manual" readonly aria-label="Command to copy"></textarea>
 <footer>${icon('shield', 14)}${publicExample ? 'Public package manifests · Recorded with Qwen3-4B Q4' : 'Local structure · Source text excluded'}<span>Tokens reflect reported usage. Tools can still run.</span></footer>
 </div>`
  render()
}
const eligible = () =>
  rows.filter((r) => filter === 'all' || (filter === 'changed' ? r.changed : r.step <= d.reusedSteps))
function tile(r, side, label) {
  const b = side === 'base',
    shared = side === 'shared',
    value = b ? r.before : r.after
  const name = b ? r.calls.find((q) => q.before)?.before : r.calls.find((q) => q.after)?.after
  const title = !value ? 'No request' : (name ?? 'Model response')
  const caption = shared ? 'Replayed' : value?.source === 'replay' ? 'Replayed' : b ? 'Base' : 'Fork'
  return `<button class="node ${side} ${value ? '' : 'missing'}" data-step="${r.step}" aria-label="${label} step ${r.step}${shared && value ? ', replayed in ' + ms(value.ms) : ''}" aria-pressed="${r.step === selected}">
 <span class="port"></span><span class="nodeContent"><span class="nodeHead"><span>${caption}</span>${!value ? '' : shared ? ' · ' + ms(value.ms) : !b && value.source === 'live' ? ' · LIVE' : ''}
 <small>${value ? fmt(value.tokens) + ' tok' : '—'}</small></span><b>${esc(title)}${value?.calls > 1 ? ' +' + (value.calls - 1) : ''}</b></span></button>`
}
function drawTrack() {
  const host = $('#track'),
    visible = eligible()
  for (const f of all('[data-filter]')) {
    f.setAttribute('aria-pressed', f.dataset.filter === filter)
    f.disabled =
      f.dataset.filter === 'changed'
        ? !d.firstChange
        : f.dataset.filter === 'reused'
          ? !d.reusedSteps
          : false
  }
  if (!visible.length) return
  const cap = matchMedia('(max-width:651px)').matches ? 3 : host.clientWidth >= 792 ? 3 : 2
  const i = visible.findIndex((r) => r.step === selected)
  const start = Math.max(0, Math.min(i - 1, visible.length - cap)),
    slice = visible.slice(start, start + cap)
  host.innerHTML = `<div class="graph"><svg id="wires" aria-hidden="true"></svg>${slice
    .map((r) => {
      const shared = r.step <= d.reusedSteps
      return `<div class="station ${r.step === selected ? 'active' : ''} ${shared ? 'unified' : ''}">
   <button class="index" data-step="${r.step}">${r.step === d.forkFrom ? icon('branch', 14) : ''}Step ${pad(r.step)}${r.step === d.forkFrom ? ' · split' : ''}</button>
   ${shared ? tile(r, 'shared', 'Shared') : tile(r, 'base', 'Base') + tile(r, 'fork', 'Fork')}
  </div>`
    })
    .join('')}</div>`
  connect()
}
function connect() {
  const svg = $('#wires')
  if (!svg) return
  const box = svg.getBoundingClientRect(),
    cols = all('.station')
  const point = (node, side) => {
    const p = node.querySelector('.port').getBoundingClientRect()
    const n = node.getBoundingClientRect()
    return [
      side === 'right' ? n.right - box.left - 5 : p.left + p.width / 2 - box.left,
      p.top + p.height / 2 - box.top,
    ]
  }
  const path = (a, b, col, split = false) => {
    const [x, y] = a,
      [xx, yy] = b,
      mid = x + (xx - x) * 0.48
    let line = `M ${x} ${y} C ${mid} ${y}, ${mid} ${yy}, ${xx} ${yy}`
    if (split) line = `M ${x} ${y} H ${x + 12} C ${mid + 9} ${y}, ${mid - 8} ${yy}, ${xx} ${yy}`
    if (xx < x) line = `M ${x} ${y} Q ${x} ${yy} ${xx} ${yy}`
    return `<path d="${line}" fill="none" stroke="${col}" stroke-width="3.2" stroke-linecap="round"/>`
  }
  const mobile = matchMedia('(max-width:651px)').matches
  let markup = ''
  for (let k = 0; k < cols.length; k++) {
    const curr = cols[k],
      prev = cols[k - 1]
    const nodes = [...curr.querySelectorAll('.node')]
    nodes.forEach((node, j) => {
      const prior = prev?.querySelectorAll('.node')
      const color = node.classList.contains('fork') ? '#e95a33' : '#137460'
      const p = point(node)
      if (!mobile) {
        const a = prev ? point(prior[Math.min(j, prior.length - 1)], 'right') : [12, p[1]]
        markup += path(a, p, color, prior?.length === 1 && nodes.length === 2)
        if (!prev) markup += `<circle cx="12" cy="${p[1]}" r="4" fill="${color}"/>`
        if (k === cols.length - 1) {
          const y = p[1]
          markup +=
            path(point(node, 'right'), [box.width - 14, y], color) +
            `<circle cx="${box.width - 14}" cy="${y}" r="4" fill="${color}"/>`
        }
      } else {
        const x = j === 0 ? 17 : 31,
          y = p[1]
        const last = prev ? point(prior[Math.min(j, prior.length - 1)]) : null
        const [px, py] = last ? [prior.length === 1 ? 17 : x, last[1]] : [x, y - 20]
        markup += `<path d="M${px} ${py} C${px} ${py + 22} ${x} ${py + 15} ${x} ${py + 40} V${y} H${p[0]}" fill="none" stroke="${color}" stroke-width="2.5"/>`
      }
    })
  }
  svg.innerHTML = markup
}

function inspector() {
  const row = rows[selected - 1],
    visible = eligible(),
    i = visible.indexOf(row)
  if (!row) return
  const change = row.calls.find((q) => q.argument || q.nameChanged)
  const status = change
    ? change.nameChanged
      ? 'Tool changed'
      : 'Arguments changed'
    : row.textChanged
      ? 'Output changed'
      : row.changed
        ? 'Request changed'
        : selected <= d.reusedSteps
          ? 'Replayed'
          : 'Unchanged'
  const slide = (dir, off) =>
    `<button class="round" data-nav="${dir}" aria-label="${dir < 0 ? 'Previous' : 'Next'} step" ${off ? 'disabled' : ''}>${icon(dir < 0 ? 'left' : 'right', 16)}</button>`
  $('#focusBar').innerHTML =
    `<div class="paging">${slide(-1, i === 0)}${slide(1, i >= visible.length - 1)}</div><h2>Step ${pad(row.step)}</h2>
 <span class="badge ${row.changed ? 'change' : ''}">${status}</span><div class="switch">${[
   ['calls', 'Tool diff'],
   ['usage', 'Usage'],
   ['request', 'Request'],
 ]
   .map(([id, label]) => `<button data-tab="${id}" aria-pressed="${tab === id}">${label}</button>`)
   .join('')}</div>`
  const apiName = { chat: 'Chat Completions', messages: 'Messages', responses: 'Responses' }
  const panel = (side) => {
    const first = side === 'before',
      value = row[side],
      source = !value ? 'absent' : value.source === 'replay' ? 'replayed' : first ? 'recorded' : 'live'

    const toolDiff = row.calls
      .map((c) => {
        const name = c[side]
        if (!name) return '<div class="empty">No matching call</div>'
        const field = c.argument ?? (publicExample ? '$.arguments.pkg' : null)
        const val = c.publicFields?.[side]
        const sign = !c.nameChanged && !c.argument ? '·' : first ? '−' : '+'
        return `<div class="code ${c.nameChanged || c.argument ? 'edited' : ''}"><span>${sign}</span><div><strong>${esc(name)}<span class="dim">()</span></strong>
    <div class="arg">${field ? esc(field) : 'Arguments unchanged'}${val ? ' <b>“' + esc(val) + '”</b>' : ''}</div></div></div>`
      })
      .join('')
    const stat = (k, v) => `<div><small>${k}</small><strong>${v}</strong></div>`
    let body = ''
    if (!value) body = '<div class="empty">No corresponding step</div>'
    else if (tab === 'calls')
      body =
        toolDiff ||
        `<div class="empty">${row.textChanged ? 'Response text changed' : 'No function calls'} · Body excluded</div>`
    else if (tab === 'usage')
      body = `<div class="stats">${stat('Input', fmt(value.inputs))}${stat('Output', fmt(value.outputs))}${stat('First byte', ms(value.firstMs))}</div>`
    else
      body = `<div class="code"><span>${icon('file', 17)}</span><div><strong>${apiName[value.api]} · ${value.format.toUpperCase()}</strong><div class="arg">${row.request ? esc(row.request) + ' differs' : 'Matching request structure'}</div></div></div>`
    return `<article class="pane ${first ? 'base' : 'fork'}"><div class="paneMeta"><b><i></i>${first ? 'Base' : 'Fork'}</b><span>${source}</span>${value ? `<small>${fmt(value.tokens)} tok <em>·</em> ${ms(value.ms)}</small>` : ''}</div>${body}</article>`
  }
  $('#panes').innerHTML = panel('before') + panel('after')
  $('#evidence').innerHTML =
    icon('swap', 16) +
    `<code>${esc(change?.argument ?? row.request ?? (row.textChanged ? 'response.text' : 'No semantic drift'))}</code>${row.changed ? ' changed' : ''}`
  for (const b of all('[data-copy]')) b.title = command(b.dataset.copy)
}
function render() {
  drawTrack()
  inspector()
}
function pick(n) {
  if (!rows[n - 1]) return
  selected = n
  render()
}
{
  studio()
  new ResizeObserver(() => drawTrack()).observe($('#track'))
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('button')
  if (!b) return
  const k = b.dataset
  if (k.step) pick(+k.step)
  if (k.tab) {
    tab = k.tab
    inspector()
    $('[data-tab="' + tab + '"]').focus()
  }
  if (k.filter) {
    filter = k.filter
    if (!eligible().some((r) => r.step === selected)) selected = eligible()[0]?.step ?? 1
    render()
  }
  if (k.nav) {
    const vis = eligible(),
      next = vis[vis.findIndex((r) => r.step === selected) + Number(k.nav)]
    if (next) pick(next.step)
  }
  if (k.copy) copy(command(k.copy), b)
  if (b.id === 'openShare') {
    const modal = $('#share')
    share(modal)
    modal.showModal()
  }
  if (b.id === 'close') $('#share').close()
  if (k.save) exportCard(k.save).catch(() => toast('Export failed. Try SVG.'))
})
document.addEventListener('keydown', (e) => {
  if (
    e.altKey ||
    e.ctrlKey ||
    e.metaKey ||
    trace.redact ||
    $('#share').open ||
    e.target.tagName === 'TEXTAREA'
  )
    return
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault()
    $('[data-nav="' + (e.key === 'ArrowLeft' ? '-1' : '1') + '"]')?.click()
  }
})
