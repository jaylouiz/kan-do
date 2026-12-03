#!/usr/bin/env node
/**
 * Runs the desktop app briefly the way `npm run tauri:dev` does (own Nuxt dev server, then `cargo tauri dev`) and fails
 * when the combined terminal output holds a problem: a Rust compiler warning or error, a `[WARN]` / `[ERROR]` log line,
 * a panic, a browser error the dev server forwards (`TypeError: Importing a module script failed.`, #933), a dev server
 * `WARN` / `ERROR`, or Vite discovering dependencies at runtime (the reload behind that TypeError). Known-harmless
 * lines are in `ALLOWED`, each with its reason; a new one is fixed, or added there with a reason.
 *
 *   npm run desktop:check -- --port 3101          # PORT works too; a free port, it also names the sandbox identifier
 *
 * Sandboxed like docs/testing/tauri-dev-sandbox.md: throwaway HOME, identifier `io.github.jaylouiz.kan-do.sandbox-<port>`,
 * invisible unfocused windows (`KANDO_SANDBOX_BACKGROUND=1`), a Local board with a Jetzt task (`scripts/sandbox-data.mjs`)
 * so the floating Now window is created too. It stops only the process groups it started and names any real data
 * file that changed meanwhile (the installed app saves there; the sandbox cannot). The run ends when the pill reports it would show, plus a settle time for late lines.
 */
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Lines that are known and harmless, with the reason. Matched against the line without colour codes.
 * @type {Array<[RegExp, string]>}
 */
export const ALLOWED = [
  [/MODULE_TYPELESS_PACKAGE_JSON|To eliminate this warning, add "type": "module"|Use `node --trace-warnings/, 'Node notes that nuxt.config.ts is loaded as ESM without "type": "module"; Nuxt loads it fine'],
  [/Duplicated imports "TaskStatus"/, 'types/task.ts re-exports TaskStatus from types/taskStatus.ts: the same enum, the auto-import picks the source'],
  [/NUXT_E4007|fix: Add <NuxtLayout> to your app.vue/, 'AppShell renders <NuxtLayout> after its first mount; Nuxt warns before it is mounted, as its message says'],
  [/NUXT_B5040|fix: Add "type": "module"/, 'Nuxt 4.7 says the same as MODULE_TYPELESS above in its own words: nuxt.config.ts is parsed twice, Nuxt loads it fine'],
  [/css\.devSourcemap option is deprecated/, '@nuxt/vite-builder 4.7.1 itself sets css.devSourcemap, which Vite 8 deprecates; nothing in our config sets it'],
]

/** What counts as a problem in the combined output (colour codes stripped). */
export const PROBLEM = [
  /^warning[:[]/, // rustc / cargo
  /^error[:[]/,
  /\[(WARN|ERROR)\]/, // the app's own log (tauri-plugin-log)
  /panicked at/,
  /\b(TypeError|ReferenceError|SyntaxError|Uncaught)\b/, // browser errors forwarded by the dev server
  /^\s*(WARN|ERROR)\s/, // Nuxt dev server
  /web content process/i,
  /discovered new dependencies at runtime/,
]

export function problems(lines) {
  return lines.filter(line => PROBLEM.some(re => re.test(line)) && !ALLOWED.some(([re]) => re.test(line)))
}

const ESC = String.fromCharCode(27)
const COLOUR = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g')
/** The output as the terminal shows it: colour and cursor codes removed, carriage returns as line breaks. */
export const strip = text => text.replace(COLOUR, '').replace(/\r/g, '\n')

/**
 * Splits one stream's chunks into lines (colour codes stripped). Each stream gets its own splitter: a shared buffer
 * glued one process's unfinished line onto another's, so a `warning:` lost its match (review of #935).
 * @param {(line: string) => void} onLine
 */
export function lineSplitter(onLine) {
  let pending = ''
  return {
    /** @param {Buffer | string} chunk */
    take(chunk) {
      const parts = (pending + strip(String(chunk))).split('\n')
      pending = parts.pop() ?? ''
      for (const line of parts) if (line.trim()) onLine(line)
    },
    flush() {
      if (pending.trim()) onLine(pending)
      pending = ''
    },
  }
}

/**
 * Paths whose hash differs between two fingerprints (`path -> hash`), or that exist in only one; sorted.
 * @param {Map<string, string>} before
 * @param {Map<string, string>} after
 */
export function changedFiles(before, after) {
  const paths = new Set([...before.keys(), ...after.keys()])
  return [...paths].filter(path => before.get(path) !== after.get(path)).sort()
}

async function main() {
  const args = process.argv.slice(2)
  const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
  const port = Number(flag('--port') ?? process.env.PORT)
  const buildMinutes = Number(flag('--build-minutes') ?? 15)
  const settleSeconds = Number(flag('--settle') ?? 10)
  if (!Number.isInteger(port) || port <= 0 || port === 3000) {
    console.error('usage: npm run desktop:check -- --port <free port, not 3000> [--build-minutes 15] [--settle 10]')
    process.exit(2)
  }

  function fingerprint() {
    const out = new Map()
    for (const id of ['io.github.jaylouiz.kan-do', 'com.julius.kan-do']) {
      const walk = (dir) => {
        if (!existsSync(dir)) return
        for (const name of readdirSync(dir)) {
          const path = join(dir, name)
          const stat = statSync(path)
          if (stat.isDirectory()) walk(path)
          else out.set(path, createHash('sha1').update(readFileSync(path)).digest('hex'))
        }
      }
      walk(join(homedir(), 'Library/Application Support', id))
    }
    return out
  }

  function portBusy() {
    try { return execFileSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim() !== '' } catch { return false }
  }

  if (portBusy()) {
    console.error(`port ${port} is in use: pick a free one (this check starts its own dev server)`)
    process.exit(2)
  }

  const realHome = homedir()
  const sandbox = mkdtempSync(join(tmpdir(), 'kando-desktop-check-'))
  const identifier = `io.github.jaylouiz.kan-do.sandbox-${port}`
  const before = fingerprint()
  execFileSync(process.execPath, [join(root, 'scripts/sandbox-data.mjs'), join(sandbox, 'Library/Application Support', identifier)], { stdio: 'inherit' })
  const conf = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8'))
  writeFileSync(join(sandbox, 'window.json'), JSON.stringify({ app: { windows: conf.app.windows.map(w => ({ ...w, visible: false, focus: false })) } }))

  const logPath = join(sandbox, 'output.log')
  const lines = []
  const splitters = []
  const children = []
  function start(cmd, argv, env) {
    const child = spawn(cmd, argv, { cwd: root, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    for (const stream of [child.stdout, child.stderr]) {
      const splitter = lineSplitter((line) => { lines.push(line); onLine(line) })
      splitters.push(splitter)
      stream.on('data', chunk => splitter.take(chunk))
    }
    children.push(child)
    return child
  }

  let onLine = () => {}
  const waitFor = (re, ms, what) => new Promise((done, fail) => {
    if (lines.some(l => re.test(l))) return done()
    const timer = setTimeout(() => fail(new Error(`timed out waiting for ${what}`)), ms)
    const prev = onLine
    onLine = (line) => { prev(line); if (re.test(line)) { clearTimeout(timer); onLine = prev; done() } }
  })

  async function stopAll() {
    for (const child of children) { try { process.kill(-child.pid, 'SIGTERM') } catch { /* gone */ } }
    await new Promise(r => setTimeout(r, 3000))
    for (const child of children) { try { process.kill(-child.pid, 'SIGKILL') } catch { /* gone */ } }
  }

  let failure = null
  try {
    start('npm', ['run', 'dev'], { PORT: String(port) })
    await waitFor(/Ready in|Local:\s+http/, 180_000, 'the dev server')
    start(join(realHome, '.cargo/bin/cargo'), [
      'tauri', 'dev', '--no-dev-server-wait',
      '--config', JSON.stringify({ identifier, build: { devUrl: `http://localhost:${port}`, beforeDevCommand: '' } }),
      '--config', join(sandbox, 'window.json'),
      '--', '--', '-AppleShowScrollBars', 'WhenScrolling',
    ], { HOME: sandbox, CARGO_HOME: join(realHome, '.cargo'), RUSTUP_HOME: join(realHome, '.rustup'), KANDO_SANDBOX_BACKGROUND: '1', KANDO_SANDBOX_PILL_CAPTURE: '' })
    await waitFor(/Running `[^`]*target\/debug\/app/, buildMinutes * 60_000, 'the Rust build')
    await waitFor(/overlay: would show \(sandbox run, not shown\)/, 120_000, 'the floating Now window to get ready')
    await new Promise(r => setTimeout(r, settleSeconds * 1000))
  } catch (error) {
    failure = error.message
  } finally {
    await stopAll()
  }
  for (const splitter of splitters) splitter.flush()
  writeFileSync(logPath, lines.join('\n') + '\n')

  const found = problems(lines)
  // The sandbox HOME cannot reach the real folders; the installed app (running beside the check) saves there. A change
  // is reported for a look, not counted as a failure (review of #935: a save of the user's app read as a leak)
  const changed = changedFiles(before, fingerprint())
  if (changed.length) console.log(`note: real data files changed during the run (the installed app saves there; the sandbox HOME cannot reach them): ${changed.join(', ')}`)
  if (failure) console.error(`desktop check: ${failure}`)
  for (const line of found) console.error(`problem: ${line}`)
  console.log(`desktop check: ${lines.length} lines, ${found.length} problem(s)${failure ? ', run incomplete' : ''}; full output: ${logPath}`)
  process.exit(failure || found.length ? 1 : 0)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
