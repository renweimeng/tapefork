import { createRequire } from 'node:module'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
const { chromium } = createRequire(import.meta.url)('playwright')
const dir = process.env.TAPEFORK_DOCS ?? 'docs'
const open = (name) => pathToFileURL(resolve(dir, name)).href
const shareBytes = readFileSync(join(dir, 'share.html'), 'utf8')
const denied = [
  '@anthropic-ai/sdk',
  'openai',
  'package_version',
  'package_license',
  '$.arguments.pkg',
  'Apache-2.0',
  'chatcmpl-public',
  'Qwen3-4B',
  'Look up the installed',
]
for (const value of denied) assert(!shareBytes.includes(value), 'detail in aggregate HTML')
const browser = await chromium.launch()
try {
  for (const width of [320, 390, 640, 768, 1024, 1440]) {
    const ctx = await browser.newContext({
      viewport: { width, height: 920 },
      deviceScaleFactor: width === 1440 ? 2 : 1,
      offline: true,
      permissions: ['clipboard-read', 'clipboard-write'],
    })
    const page = await ctx.newPage()
    const errors = [],
      network = []
    page.setDefaultTimeout(5000)
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text())
    })
    page.on('request', (r) => {
      if (!/^file:|^blob:|^data:/.test(r.url())) network.push(r.resourceType())
    })
    async function ready() {
      await page.evaluate(async () => {
        await document.fonts.ready
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      })
    }
    async function layout() {
      const bad = await page.evaluate(() => {
        const clipped = []
        if (document.documentElement.scrollWidth > innerWidth) clipped.push('document')
        for (const node of document.querySelectorAll(
          'button,.metric,.pane,.nodeHead,.nodeContent,.nodeContent b,.stats,.paneMeta,.intro,#art,.shareFoot',
        )) {
          if (!node.getClientRects().length) continue
          if (node.scrollWidth > node.clientWidth + 2) clipped.push(node.className || node.nodeName)
        }
        return clipped
      })
      assert.deepEqual(bad, [], `width ${width} layout ${bad.join(',')}`)
    }
    async function save(type) {
      const button = page.locator('[data-save="' + type + '"]').last()
      const [download] = await Promise.all([page.waitForEvent('download'), button.click()])
      const bytes = readFileSync(await download.path())
      if (type === 'png') {
        assert.equal(bytes.readUInt32BE(16), 2400)
        assert.equal(bytes.readUInt32BE(20), 1260)
        assert(bytes.length > 40000)
        if (width === 1440) writeFileSync(join(dir, 'preview-share-card.png'), bytes)
      } else {
        const svg = bytes.toString('utf8')
        assert(svg.includes('width="2400" height="1260"'))
        for (const val of denied) assert(!svg.includes(val), 'detail in SVG')
        assert(!svg.includes('<script'))
        assert.equal((svg.match(/cy="316"/g) ?? []).length, 1)
        assert.equal((svg.match(/cy="254"/g) ?? []).length, 2)
        assert.equal((svg.match(/cy="378"/g) ?? []).length, 2)
        assert.equal(
          await page.evaluate(
            (s) =>
              new DOMParser().parseFromString(s, 'image/svg+xml').querySelectorAll('parsererror').length,
            svg,
          ),
          0,
        )
        if (width === 1440) writeFileSync(join(dir, 'preview-share-card.svg'), bytes)
      }
    }
    await page.goto(open('preview.html'))
    await ready()
    await layout()
    assert.equal(await page.locator('#focusBar h2').textContent(), 'Step 02')
    assert.equal(await page.locator('.node.shared').count(), 1)
    assert.match(await page.locator('.node.shared').textContent(), /2\.9ms/)
    assert.equal(await page.locator('[data-copy="replay"]').count(), 1)
    assert.match(await page.locator('.metric.time').innerText(), /3 live vs. 1 replayed \+ 2 live/)
    assert((await page.locator('#panes').textContent()).includes('@anthropic-ai/sdk'))
    assert((await page.locator('#panes').textContent()).includes('package_license'))
    assert((await page.locator('#wires path').count()) >= 3)
    if (width === 1440 || width === 390)
      await page.screenshot({
        path: join(dir, width === 1440 ? 'preview-dashboard.png' : 'preview-mobile.png'),
        fullPage: true,
      })
    await page.locator('.node.shared').click()
    assert.match(await page.locator('#panes .fork').textContent(), /replayed/i)
    await page.keyboard.press('ArrowRight')
    await page.locator('[data-tab=usage]').click()
    assert.match(await page.locator('#panes').textContent(), /First byte/)
    await layout()
    await page.locator('[data-tab=request]').click()
    assert.match(await page.locator('#panes').textContent(), /messages\[4\]/)
    await layout()
    await page.locator('[data-tab=calls]').click()
    await page.locator('[data-filter=changed]').click()
    assert.equal(await page.locator('.node.shared').count(), 0)
    await page.locator('.node.fork[data-step="3"]').click()
    assert.match(await page.locator('#panes').textContent(), /Response text changed/)
    await page.locator('[data-filter=reused]').click()
    assert.equal(await page.locator('#focusBar h2').textContent(), 'Step 01')
    await page.locator('[data-filter=all]').click()
    await page.locator('.node.base[data-step="2"]').click()
    for (const name of ['fork', 'replay']) {
      await page.locator('.commands [data-copy=' + name + ']').click()
      const copied = await page.evaluate(() => navigator.clipboard.readText())
      assert(copied.startsWith('node bin/tapefork.js ' + name + ' examples/base.tape.json'))
      if (name === 'fork') assert(copied.includes('--from-step 2'))
    }
    await page.locator('#openShare').click()
    await layout()
    await save('svg')
    await save('png')
    await page.keyboard.press('Escape')
    assert(!(await page.locator('#share').isVisible()))
    await page.goto(open('share.html'))
    await ready()
    assert.equal(await page.locator('#panes').count(), 0)
    await layout()
    await save('svg')
    await save('png')
    assert.deepEqual(network, [])
    assert.deepEqual(errors, [])
    console.log(
      width,
      'px / rail, tabs, filter, clipboard, private & aggregate SVG + PNG, zero overflow, zero external requests, zero console errors: PASS',
    )
    await ctx.close()
  }
} finally {
  await browser.close()
}
