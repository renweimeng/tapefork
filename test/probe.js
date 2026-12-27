import { writeFileSync } from 'node:fs'
const [mode, marker] = process.argv.slice(2)
const url = new URL(process.env.OPENAI_BASE_URL + '/chat/completions')
writeFileSync(marker, JSON.stringify({ pid: process.pid, port: Number(url.port) }), {
  flag: 'wx',
  mode: 0o600,
})
if (mode === 'timeout') {
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 500)
} else if (mode === 'crash') {
  process.exitCode = 17
} else if (mode === 'signal') {
  setInterval(() => {}, 500)
} else {
  const request = {
    model: 'test',
    messages: [{ role: 'user', content: 'read the two manifests' }],
    stream: true,
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  })
  if (mode === 'abort') {
    const reader = response.body.getReader()
    await reader.read()
    await reader.cancel()
    await new Promise((resolve) => setTimeout(resolve, 120))
  } else {
    try {
      await response.arrayBuffer()
    } catch {}
  }
}
