'use strict'
const $ = (sel) => document.querySelector(sel),
  all = (sel) => [...document.querySelectorAll(sel)]
const { summary: d, rows = [], publicExample } = trace
const fmt = (n) => (n == null ? '—' : n.toLocaleString('en-US'))
const pad = (n) => (n == null ? '—' : String(n).padStart(2, '0'))
const ms = (n) =>
  n == null
    ? '—'
    : n >= 1000
      ? (n / 1000).toFixed(n >= 10000 ? 1 : 2) + 's'
      : (n < 1 ? n.toFixed(2) : n.toFixed(1)) + 'ms'
const steps = (n) => n + ' ' + (n === 1 ? 'step' : 'steps')
const esc = (x) =>
  String(x).replace(
    /[<>&'"]/g,
    (t) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&#39;', '"': '&quot;' })[t],
  )
const sv = (inside, size = 18, view = 24) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 ${view} ${view}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inside}</svg>`
const paths = {
  replay: '<path d="M3 5v6h6M4 10a8 8 0 1 1 1.2 7.2"/><path d="m11 9 5 3-5 3Z"/>',
  run: '<path d="m13.5 2-10 12H11l-.5 8L21 9h-8Z"/>',
  branch:
    '<circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="7" r="2.5"/><path d="M6 8v8m0-1c2-5 10 1 12-5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M5 16H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v1"/>',
  share: '<path d="M5 10v10h14V10M12 15V3m-4 4 4-4 4 4"/>',
  left: '<path d="m14 6-6 6 6 6"/>',
  right: '<path d="m10 6 6 6-6 6"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  save: '<path d="M4 15v5h16v-5M12 3v12m-4-4 4 4 4-4"/>',
  tick: '<path d="m5 12 4 4 10-10"/>',
  terminal: '<path d="m4 6 6 6-6 6m9 0h7"/>',
  file: '<path d="M6 2h8l5 5v15H6ZM13 3v6h6M9 13h7m-7 4h5"/>',
  shield: '<path d="M12 2 4 5v6q0 7 8 11 8-4 8-11V5Z"/><path d="m8.8 11.4 2.2 2.3 4.5-5"/>',
  swap: '<path d="M3 8h16l-3-3m5 11H5l3 3"/>',
}
const icon = (k, s) => sv(paths[k], s)
const mark = `<svg width="36" height="34" viewBox="0 0 36 34" aria-hidden="true"><rect width="36" height="34" rx="9" fill="#ee5937"/><path d="M9 11h17M9 11c10 0 7 12 17 12" fill="none" stroke="#fff7e7" stroke-width="3"/><g fill="#fff7e7"><circle cx="9" cy="11" r="4"/><circle cx="26" cy="11" r="4"/><circle cx="26" cy="23" r="4"/></g></svg>`
const app = $('#app')
let selected = d.firstChange ?? d.forkFrom ?? 1,
  filter = 'all',
  tab = 'calls',
  timer
function toast(s) {
  const box = $('#notice')
  box.textContent = s
  box.classList.add('on')
  clearTimeout(timer)
  timer = setTimeout(() => box.classList.remove('on'), 2400)
}
function card() {
  const w = 1200,
    h = 630
  const green = '#a1eecc',
    coral = '#ff825f',
    cream = '#fff8e7',
    grey = '#a0bab2',
    faint = '#35534c'
  const text = (x, y, s, size, fill = cream, weight = 750, mono = false, anchor = 'start') =>
    `<text x="${x}" y="${y}" fill="${fill}" font-size="${size}" font-family="${mono ? 'Plex, monospace' : 'Manrope, sans-serif'}" font-weight="${mono ? 500 : weight}" text-anchor="${anchor}">${esc(s)}</text>`
  const line = (path, color, width = 2) =>
    `<path d="${path}" stroke="${color}" stroke-width="${width}" stroke-linecap="round" fill="none"/>`
  const dot = (x, y, c, r = 11) =>
    `<circle cx="${x}" cy="${y}" r="${r}" fill="#102f28" stroke="${c}" stroke-width="5"/>`
  const stat = (x, label, val, unit, color) => {
    const size = Math.min(62, 310 / (String(val).length * 0.65))
    return (
      text(x, 477, label, 16, grey, 500, true) +
      text(x, 545, val, size, color) +
      text(x, 580, unit, 18, cream, 600)
    )
  }
  const n = d.reusedSteps,
    t = d.reusedTokens,
    f = d.forkFrom
  const split = f != null
  const headline = n ? `${steps(n)} reused.` : split ? 'Forked from scratch.' : 'Two traces compared.'
  const tags = `${d.before.steps} BASE   /   ${d.after.steps} FORK`
  const markers = (count, from, to, y, c) => {
    // Aggregate long runs to avoid implying equal elapsed times.
    const visible = Math.min(8, count)
    return Array.from({ length: visible }, (_, i) =>
      dot(
        visible === 1 ? (from + to) / 2 : from + ((to - from) * i) / (visible - 1),
        y,
        c,
        visible === 1 ? 13 : 11,
      ),
    ).join('')
  }
  const rail = n
    ? line('M78 316 H417', green, 8) +
      line('M417 316 C540 316 512 254 637 254 H1110', green, 8) +
      line('M417 316 C540 316 512 378 637 378 H1110', coral, 8) +
      markers(n, 92, 416, 316, green) +
      text(254, 283, 'REPLAYED', 15, green, 500, true, 'middle')
    : line('M92 254 H1110', green, 8) + line('M92 378 H1110', coral, 8)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="1260" viewBox="0 0 1200 630" role="img" aria-label="tapefork trace summary">
 <defs><style><![CDATA[${$('#fonts').textContent}]]></style><pattern id="grid" width="21" height="21" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="#39564c"/></pattern></defs>
 <rect width="1200" height="630" fill="#102f28"/>
 <rect x="0" y="200" width="1200" height="227" fill="url(#grid)"/>
 <g transform="translate(64 46) scale(1.15)">${mark.slice(mark.indexOf('>') + 1, -6)}</g>
 ${text(119, 79, 'tapefork', 34, cream, 800)}${text(1136, 73, tags, 17, grey, 500, true, 'end')}
 ${text(60, 172, headline, 70, cream, 800)}
 ${text(1136, 162, split ? 'FORK @ ' + pad(f) : 'DIFF', 27, coral, 500, true, 'end')}
 ${line('M0 200 H1200 M0 427 H1200', faint, 1)}
 ${rail}${markers(d.before.steps - n, n ? 685 : 92, 1107, 254, green)}${markers(d.after.steps - n, n ? 685 : 92, 1107, 378, coral)}
 ${text(656, 232, 'BASE', 16, green, 500, true)}${text(656, 353, 'FORK', 16, coral, 500, true)}
 ${text(1114, 232, fmt(d.before.tokens) + ' TOK', 16, cream, 500, true, 'end')}
 ${text(1114, 353, fmt(d.after.tokens) + ' TOK', 16, cream, 500, true, 'end')}
 ${stat(65, 'REPLAYED TOKENS', fmt(t), 'from the shared prefix', green)}
 ${stat(466, 'NEW INFERENCE', steps(d.live.steps), fmt(d.live.tokens) + ' live tokens', coral)}
 ${stat(864, 'FIRST CHANGE', d.firstChange ? '#' + pad(d.firstChange) : '—', 'in the step diff', cream)}
 ${line('M419 461 V584 M816 461 V584', faint, 1)}
 </svg>`
}
function download(data, name) {
  const url = URL.createObjectURL(data),
    a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 8000)
}
async function exportCard(type) {
  const svg = new Blob([card()], { type: 'image/svg+xml;charset=utf-8' })
  if (type === 'svg') return download(svg, 'tapefork-card.svg')
  const url = URL.createObjectURL(svg)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    const c = document.createElement('canvas')
    c.width = 2400
    c.height = 1260
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
    const file = await new Promise((resolve) => c.toBlob(resolve, 'image/png'))
    if (!file) throw Error()
    download(file, 'tapefork-card.png')
  } finally {
    URL.revokeObjectURL(url)
  }
}
function share(target) {
  target.innerHTML = `<section class="shareBox"><div class="bar"><h2>Share card</h2>${trace.redact ? '' : '<button class="round" aria-label="Close" id="close">' + icon('close') + '</button>'}</div>
 <div id="art">${card()}</div>
 <div class="shareFoot"><span>${icon('shield', 17)}Aggregates only · 2400 × 1260</span><button class="button" data-save="svg">${icon('save', 16)}SVG</button><button class="button dark" data-save="png">${icon('save', 16)}PNG</button></div></section>`
}
