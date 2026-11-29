#!/usr/bin/env node
/**
 * A fresh server of THIS worktree for before/after screenshots (#932, retro W331): a worktree dev server serves stale
 * CSS/`app.config.ts` after a stash or revert and holds its port after it was "stopped".
 *
 *   npm run shots:server -- prod --port 3102   # stops the own stale listener, builds fresh, serves the production build
 *   npm run shots:server -- dev  --port 3102   # stops the own `nuxt dev` (listener and parent), starts a fresh one
 *
 * One start per port: a lock file `.e2e-build/.shots-<port>.lock` (PID) makes a second start exit 1 naming the first.
 * Runs in the foreground (start it with `run_in_background`); Ctrl-C / SIGTERM stops the server too. Prints
 * `[screenshot-server] ready http://localhost:<port>` once the port answers. A process is only killed when its cwd is
 * inside this worktree: a listener of another worktree or the coordinator exits 1 with its PID, nothing is killed.
 * `prod` is `scripts/e2e-server.mjs` (own build dir per port, Notion stub on, seed URLs work); `dev` runs like `npm run dev:e2e`
 * (Notion stub on). The nuxt binary is started directly, so stopping this script stops the dev server, not an `npx` wrapper.
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const USAGE = 'usage: shots:server -- <prod|dev> --port <1024-65535>'

/** `['prod', '--port', '3102']` -> `{ mode, port }`; throws a usage error on anything else. */
export function parseArgs(argv) {
  const [mode, flag, value, ...rest] = argv
  if (mode !== 'prod' && mode !== 'dev') throw new Error(`mode must be prod or dev. ${USAGE}`)
  if (flag !== '--port' || rest.length) throw new Error(`--port <n> is required. ${USAGE}`)
  if (!/^\d+$/.test(value ?? '') || Number(value) < 1024 || Number(value) > 65535) {
    throw new Error(`port must be a number from 1024 to 65535, got "${value}". ${USAGE}`)
  }
  return { mode, port: Number(value) }
}

/** True when `cwd` is the worktree root or below it (a path prefix on a separator, `/a/b-2` is not inside `/a/b`). */
export function isInside(cwd, dir = root) {
  return cwd === dir || cwd.startsWith(dir.endsWith(sep) ? dir : dir + sep)
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/**
 * One start per port: a second `prod` would find no listener yet (the first is still building) and share its build dir.
 * Writes `<dir>/.shots-<port>.lock` with this PID; a lock of a dead process is taken over. Returns the release function.
 */
export function acquireLock(dir, port) {
  const file = resolve(dir, `.shots-${port}.lock`)
  mkdirSync(dir, { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' })
      return () => rmSync(file, { force: true })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const text = readFileSync(file, 'utf8').trim()
      const pid = Number(text)
      // An empty or garbage file is a lock still being written (or not ours): held, never stale.
      const stale = /^\d+$/.test(text) && pid > 0 && !isAlive(pid)
      if (!stale) throw new Error(`a screenshot server for port ${port} is already running (PID ${text || 'unknown'}). Stop it first or pick another port; a leftover of a crashed run: delete ${file}.`, { cause: error })
      // Re-read right before removing: another start may have taken the stale lock over in between.
      if (readFileSync(file, 'utf8').trim() === text) rmSync(file, { force: true })
    }
  }
  throw new Error(`could not take the lock for port ${port} (another start won the race)`)
}

const out = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' }).stdout ?? ''
const pidsOf = (text) => text.split('\n').map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).map(Number)
const listeners = (port) => pidsOf(out('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']))
const cwdOf = (pid) => out('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).split('\n').find((l) => l.startsWith('n'))?.slice(1) ?? ''
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Stale processes to stop: the port's listeners, plus (dev) every `nuxt dev` parent whose cwd is this worktree. */
function targets(mode, port) {
  const pids = new Set(listeners(port))
  if (mode === 'dev') for (const pid of pidsOf(out('pgrep', ['-f', 'nuxt dev']))) if (pid !== process.pid && isInside(cwdOf(pid))) pids.add(pid)
  return [...pids]
}

async function freePort(mode, port) {
  const found = targets(mode, port)
  const foreign = found.filter((pid) => !isInside(cwdOf(pid)))
  if (foreign.length) {
    const list = foreign.map((pid) => `${pid} (cwd ${cwdOf(pid) || 'unknown'})`).join(', ')
    throw new Error(`port ${port} is held by a process outside this worktree: ${list}. Nothing was killed; pick another port.`)
  }
  for (const pid of found) process.kill(pid, 'SIGTERM')
  for (let i = 0; i < 40; i++) {
    if (!listeners(port).length) return
    if (i === 20) for (const pid of listeners(port)) process.kill(pid, 'SIGKILL')
    await sleep(250)
  }
  throw new Error(`port ${port} is still in use after 10 s`)
}

async function main() {
  const { mode, port } = parseArgs(process.argv.slice(2))
  const release = acquireLock(resolve(root, '.e2e-build'), port)
  process.on('exit', release)
  // Before freePort: a Ctrl-C while it waits must still release the lock (replaced by `stop` once the child runs).
  let stop = () => process.exit(130)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop())
  await freePort(mode, port)
  const child =
    mode === 'prod'
      ? spawn('node', ['scripts/e2e-server.mjs'], { cwd: root, stdio: 'inherit', env: { ...process.env, PORT: String(port) } })
      : spawn(resolve(root, 'node_modules/.bin/nuxt'), ['dev', '--port', String(port)], { cwd: root, stdio: 'inherit', env: { ...process.env, E2E_NOTION_STUB: '1' } })
  stop = () => child.kill('SIGTERM')
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
  for (let i = 0; i < 1200; i++) {
    try {
      await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(5000) })
      console.log(`[screenshot-server] ready http://localhost:${port}`)
      return
    } catch {
      await sleep(500)
    }
  }
  stop()
  throw new Error('no answer after 10 min')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[screenshot-server] ${error.message}`)
    process.exit(1)
  })
}
