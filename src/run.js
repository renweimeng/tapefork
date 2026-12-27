import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fail, TapeError } from './guard.js'
import { createProxy } from './proxy.js'
import { checkNew, readTape, writeTape } from './tape.js'
import { runSummary } from './diff.js'

function agentEnv(base, key) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (/^(OPENAI_|ANTHROPIC_)/i.test(k) || k === key) delete env[k]
  const local = [env.NO_PROXY, '127.0.0.1', 'localhost'].filter(Boolean).join(',')
  return {
    ...env,
    OPENAI_BASE_URL: base + '/v1',
    ANTHROPIC_BASE_URL: base,
    OPENAI_API_KEY: 'offline-local',
    ANTHROPIC_API_KEY: 'offline-local',
    NO_PROXY: local,
    no_proxy: local,
  }
}
async function runChild(command, env, show, deadline) {
  const child = spawn(command[0], command.slice(1), {
    env,
    shell: false,
    stdio: show ? 'inherit' : 'ignore',
    detached: process.platform !== 'win32',
  })
  let killTimer, reason
  function kill(signal) {
    try {
      if (child.pid && process.platform !== 'win32') process.kill(-child.pid, signal)
      else child.kill(signal)
    } catch {}
  }
  function stop(code) {
    if (reason) return
    reason = code
    kill('SIGTERM')
    killTimer = setTimeout(() => kill('SIGKILL'), 1000)
  }
  const interrupt = () => stop('INTERRUPTED')
  process.on('SIGTERM', interrupt)
  process.on('SIGINT', interrupt)
  process.on('SIGHUP', interrupt)
  const clock = setTimeout(() => stop('COMMAND_TIMEOUT'), deadline)
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', () => reject(new TapeError('COMMAND_FAILED')))
      child.once('exit', resolve)
    })
    if (reason) fail(reason)
    if (code !== 0) fail('COMMAND_FAILED')
  } finally {
    clearTimeout(clock)
    clearTimeout(killTimer)
    // Reap an inherited process group even when the direct child has crashed.
    if (process.platform !== 'win32' && child.pid) {
      try {
        process.kill(-child.pid, 0)
        kill('SIGTERM')
        await delay(150)
        kill('SIGKILL')
      } catch {}
    }
    process.removeListener('SIGHUP', interrupt)
    process.removeListener('SIGTERM', interrupt)
    process.removeListener('SIGINT', interrupt)
  }
}
export async function run({
  mode,
  path,
  out,
  from,
  origin,
  authKey,
  command,
  timeout,
  deadline = 600000,
  show = false,
}) {
  if (!['record', 'replay', 'fork'].includes(mode) || !path || !command?.length) fail('USAGE')
  if (mode === 'replay' && (authKey || origin)) fail('OFFLINE_ONLY')
  const parent = mode === 'record' ? null : await readTape(path)
  if (mode === 'fork' && (!Number.isSafeInteger(from) || from < 1 || from > parent.steps.length))
    fail('INVALID_FORK')
  if (mode !== 'replay') await checkNew(mode === 'fork' ? out : path)
  if (authKey && !/^[A-Z_][A-Z0-9_]{0,127}$/.test(authKey)) fail('AUTH_ENV_NAME')
  const secret = authKey ? process.env[authKey] : undefined
  if (authKey && !secret) fail('MISSING_AUTH')
  const proxy = await createProxy({ mode, parent, from, origin, secret, timeout })
  try {
    try {
      await runChild(command, agentEnv(proxy.base, authKey), show, deadline)
    } catch (e) {
      throw proxy.failure ?? e
    }
    const tape = proxy.finish()
    if (mode !== 'replay') await writeTape(mode === 'fork' ? out : path, tape, proxy.forbidden)
    return { mode, ...runSummary(tape) }
  } finally {
    await proxy.close()
  }
}
