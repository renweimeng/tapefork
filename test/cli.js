import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const bin =
  process.env.TAPEFORK_TEST_BIN || fileURLToPath(new URL('../bin/tapefork.js', import.meta.url))
export function cli(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '',
      stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.once('error', reject)
    child.once('close', (code) => resolve({ code, stdout, stderr }))
  })
}
