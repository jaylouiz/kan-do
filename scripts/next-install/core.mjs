/**
 * Build and install Kan-do Next (#954), the internal sprint test app of #953. The CLI is `scripts/next-install.mjs`
 * (`npm run next:install`); this module holds the logic with every side effect injected (`deps`), so the order, the
 * safety checks and the persisted state are unit tested (`tests/scripts/nextInstall.test.ts`).
 *
 * Release rules (`docs/release.md`): the build gets the neutral environment of the release script (no updater key, no
 * Apple credential, no token), the overlay signs ad hoc, and nothing is tagged, pushed or released. The install only ever
 * quits the app with the Next bundle id and only replaces `~/Applications/Kan-do Next.app`.
 *
 * Persisted state, all under the cache folder (`~/Library/Caches/kan-do-next`):
 * - `state.json`: `{ build, lastSha }`: the number of the last installed build and the `next` commit it was built from.
 *   Written only after a successful install; unreadable reads as "no build yet".
 * - `deps-lock-hash`: the hash of the `package-lock.json` the cached `node_modules` was installed from. Removed before
 *   `npm ci`, written as soon as it succeeds, whatever the build does after (a failed build must not leave a stale hash).
 * - `lock`: `<pid> <start ms>` of the running build; a lock whose PID is gone, or that is older than any build can be
 *   (`MAX_LOCK_AGE_MS`: a reboot or a kill mid-build, then PID reuse), is stale and taken over (moved aside atomically).
 * - `pending`: a call during a build asks for one more build; the running build builds again at its end, also when the
 *   request lands between its last look and the unlock.
 * - `build-info.json`: what the build contains (#1037): `{ build, sha, ref, builtAt, prs: [{ number, title, tries }] }`,
 *   every PR on the ref since `main`. Written before each build and handed to it as `KANDO_NEXT_BUILD_INFO`; `nuxt.config.ts`
 *   bakes it into the app, which shows what is new since the user last had it open ("Neu in diesem Build").
 * - `worktree/` (a detached worktree of this repository), `target/` (Cargo), `builds/<N>.md` (reports), `logs/`.
 */
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { neutralEnv } from '../release/signing.mjs'

export const NEXT_IDENTIFIER = 'io.github.jaylouiz.kan-do.next'
export const APP_BUNDLE = 'Kan-do Next.app'
export const DEFAULT_REF = 'origin/next'
/** What the first build compares against: the sprint's work is what `next` has and `main` has not. */
export const BASE_REF = 'origin/main'
/** The npm the repo pins (`packageManager` in package.json, CLAUDE.md "Commands"); used when the built ref has no such field. */
export const NPM_FALLBACK_VERSION = '11.19.0'
/** How many PR titles the notification names; the report lists all. */
const NOTIFY_TITLES = 3
/** No build runs this long (a cold build takes about 10 minutes): an older lock is stale whatever its PID says. */
export const MAX_LOCK_AGE_MS = 3 * 60 * 60 * 1000
/** Bounded wait for a quitting Kan-do Next (polls of `QUIT_POLL_MS`). */
const QUIT_POLLS = 40
const QUIT_POLL_MS = 250

export class NextInstallError extends Error {
  constructor(message) {
    super(message)
    this.name = 'NextInstallError'
  }
}

/**
 * @param {string[]} argv the arguments after the script name
 * @returns {{ foreground: boolean, dryRun: boolean, worker: boolean, ref: string }}
 */
export function parseArgs(argv) {
  const opts = { foreground: false, dryRun: false, worker: false, ref: DEFAULT_REF }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--foreground') opts.foreground = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--worker') opts.worker = true
    else if (arg === '--ref') {
      const ref = argv[++i]
      if (!ref || ref.startsWith('-')) throw new NextInstallError('--ref needs a ref, e.g. --ref origin/next')
      opts.ref = ref
    } else if (arg.startsWith('--ref=')) opts.ref = arg.slice('--ref='.length)
    else throw new NextInstallError(`unknown argument ${arg} (known: --foreground, --dry-run, --ref <ref>)`)
  }
  if (!opts.ref) throw new NextInstallError('--ref needs a ref')
  return opts
}

/**
 * The main checkout from `git rev-parse --git-common-dir`: git and `gh` run there, never in the worktree that started
 * the command, which `cleanup-merged.sh` may remove while a build or a queued rebuild still runs.
 */
export function repoRoot(commonDir) {
  return dirname(commonDir.replace(/\/+$/, ''))
}

/** Every path the command uses, from the home folder. */
export function paths(home) {
  const cache = join(home, 'Library', 'Caches', 'kan-do-next')
  return {
    cache,
    worktree: join(cache, 'worktree'),
    target: join(cache, 'target'),
    state: join(cache, 'state.json'),
    buildInfo: join(cache, 'build-info.json'),
    deps: join(cache, 'deps-lock-hash'),
    lock: join(cache, 'lock'),
    pending: join(cache, 'pending'),
    builds: join(cache, 'builds'),
    logs: join(cache, 'logs'),
    built: join(cache, 'target', 'release', 'bundle', 'macos', APP_BUNDLE),
    applications: join(home, 'Applications'),
    app: join(home, 'Applications', APP_BUNDLE),
  }
}

/**
 * The environment of every build child: the release script's neutral one (no updater key, no Apple credential, no
 * token), plus the Next flag for `nuxt generate`, the cached Cargo target and, when given, the path of the build info.
 */
export function buildEnv(base, targetDir, buildInfoPath = null) {
  return { ...neutralEnv(base), KANDO_NEXT: '1', CARGO_TARGET_DIR: targetDir, ...(buildInfoPath ? { KANDO_NEXT_BUILD_INFO: buildInfoPath } : {}) }
}

/**
 * The npm that installs the built ref: the one it pins (`packageManager`), else the repo's current pin. The machine's own
 * npm is no choice (#1041): npm 11.6 plans optional-peer conflicts into the lock (`@unhead/bundler` wants
 * `@vitejs/devtools-kit@^0.7.6`, the tree has 0.8.3) that the pinned npm, which wrote the lock, and CI's npm do not.
 */
export function pinnedNpm(packageJsonText) {
  try {
    const pin = /^npm@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(JSON.parse(packageJsonText ?? '{}').packageManager ?? '')
    return `npm@${pin ? pin[1] : NPM_FALLBACK_VERSION}`
  } catch {
    return `npm@${NPM_FALLBACK_VERSION}`
  }
}

/** The bundle build: the Next overlay, the `.app` only (no DMG, no updater artifacts, ad-hoc signature). */
export const BUILD_ARGS = ['tauri', 'build', '--config', 'src-tauri/tauri.next.conf.json', '--bundles', 'app']

/** A state that is missing or unreadable is "no build yet"; a field of the wrong type reads as absent. */
export function parseState(text) {
  const empty = { build: 0, lastSha: null }
  if (text == null) return empty
  try {
    const raw = JSON.parse(text)
    if (!raw || typeof raw !== 'object') return empty
    return {
      build: Number.isInteger(raw.build) && raw.build > 0 ? raw.build : 0,
      lastSha: typeof raw.lastSha === 'string' && /^[0-9a-f]{40}$/.test(raw.lastSha) ? raw.lastSha : null,
    }
  } catch {
    return empty
  }
}

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * PRs in a first-parent log (`<sha>\t<subject>` lines, newest first), oldest first: merge commits
 * (`Merge pull request #N from …`) and squash merges (`title (#N)`). Other commits are skipped.
 * @returns {{ number: number, subject: string }[]}
 */
export function prsFromLog(log) {
  const seen = new Set()
  const prs = []
  for (const line of log.split('\n').reverse()) {
    const subject = line.split('\t').slice(1).join('\t').trim()
    if (!subject) continue
    const match = /^Merge pull request #(\d+)\b/.exec(subject) ?? /\(#(\d+)\)\s*$/.exec(subject)
    if (!match) continue
    const number = Number(match[1])
    if (seen.has(number)) continue
    seen.add(number)
    prs.push({ number, subject })
  }
  return prs
}

/** The `Try in Next:` lines of a PR body (the sprint PR convention, #955), without the marker. */
export function tryLines(body) {
  if (!body) return []
  return body.split('\n')
    .map(line => /^\s*(?:[-*]\s*)?(?:\*\*)?Try in Next:(?:\*\*)?\s*(.+?)\s*$/i.exec(line)?.[1])
    .filter(Boolean)
}

/** How many try steps a note keeps (#1037: concise notes). */
const MAX_TRY_STEPS = 3

/** A step's first sentence: up to the first `.`, `!` or `?` before a space or the end (not inside `e.g.` / `i.e.`), else the whole line; markdown emphasis dropped. */
function firstSentence(text) {
  const plain = text.replace(/\*\*|__|`/g, '').trim()
  const match = /^(.+?(?<!\.\w)[.!?])(\s|$)/.exec(plain)
  return (match ? match[1] : plain).trim()
}

/**
 * The steps of a PR body's `## Try this` section (the sprint PR convention): its numbered or bulleted items, at most
 * `MAX_TRY_STEPS`, each cut to its first sentence. Empty without the section.
 */
export function trySteps(body) {
  if (!body) return []
  const lines = body.split('\n')
  const start = lines.findIndex(line => /^##\s+Try this\s*$/i.test(line.trim()))
  if (start < 0) return []
  const steps = []
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}\s/.test(line.trim())) break
    const item = /^\s{0,3}(?:\d+[.)]|[-*])\s+(.+)$/.exec(line)?.[1]
    if (item) steps.push(firstSentence(item))
    if (steps.length === MAX_TRY_STEPS) break
  }
  return steps.filter(Boolean)
}

/** What to try for a PR: its `Try in Next:` lines, else its `## Try this` steps. */
export function prTries(body) {
  const lines = tryLines(body)
  return lines.length ? lines : trySteps(body)
}

/** A PR title as a note: without the conventional `type(scope):` prefix and the trailing `(#N)`. */
export function noteTitle(title) {
  return title.replace(/^(feat|fix|polish|chore|docs|refactor|test|tests|perf|ci|build|style|revert)(\([^)]*\))?!?:\s*/i, '').replace(/\s*\(#\d+\)\s*$/, '').trim() || title
}

/** The build info the app bakes in (#1037): every PR on the ref since `main`, oldest first. */
export function buildInfo({ build, sha, ref, builtAt, prs }) {
  return { build, sha, ref, builtAt, prs: prs.map(pr => ({ number: pr.number, title: noteTitle(pr.title), tries: pr.tries })) }
}

/** The first line of a build log that names an error (Cargo, npm, git, Node), else its last non-empty line. */
export function firstErrorLine(log) {
  const lines = log.split('\n').map(line => line.trim()).filter(Boolean)
  const hit = lines.find(line => /^error(\[[A-Z0-9]+\])?:|^Error:|^ERROR\b|npm ERR!|^npm error\b|^fatal:|^\S*Error:/.test(line))
  return hit ?? lines.at(-1) ?? 'no output'
}

/** The build report: what came in since the last build and what to try. */
export function report({ build, sha, ref, since, prs }) {
  const head = [`# Kan-do Next build ${build}`, '', `\`${ref}\` at ${sha.slice(0, 12)}, ${prs.length} PR${prs.length === 1 ? '' : 's'} since ${since}.`, '']
  if (!prs.length) return [...head, 'No merged PR since the last build.', ''].join('\n')
  const lines = prs.flatMap(pr => [
    `## #${pr.number} ${pr.title}`,
    ...(pr.tries.length ? pr.tries.map(line => `- Try: ${line}`) : [`- Try: ${pr.title}`]),
    '',
  ])
  return [...head, ...lines].join('\n')
}

/** Title and text of the macOS notification. */
export function notification({ build, prs }) {
  const title = `Next build ${build} ready`
  if (!prs.length) return { title, message: 'No new PR since the last build.' }
  const names = prs.slice(0, NOTIFY_TITLES).map(pr => pr.title).join('; ')
  const more = prs.length > NOTIFY_TITLES ? ` and ${prs.length - NOTIFY_TITLES} more` : ''
  return { title, message: `${prs.length} PR${prs.length === 1 ? '' : 's'}: ${names}${more}` }
}

/**
 * The checks before anything is quit or replaced: the built bundle is Kan-do Next and the target is its one place.
 * Throws without touching anything.
 */
export function checkInstall({ identifier, target, home }) {
  if (identifier !== NEXT_IDENTIFIER) {
    throw new NextInstallError(`refusing to install: the built bundle is "${identifier}", not ${NEXT_IDENTIFIER}`)
  }
  if (target !== paths(home).app) throw new NextInstallError(`refusing to install outside ${paths(home).app}: ${target}`)
}

const holderAlive = (text, pid, isAlive, now) => {
  const [holder, started] = (text ?? '').trim().split(/\s+/).map(part => Number.parseInt(part, 10))
  if (!Number.isInteger(holder) || holder <= 0 || holder === pid) return false
  if (Number.isInteger(started) && now - started > MAX_LOCK_AGE_MS) return false
  return isAlive(holder)
}

/**
 * Takes the lock for `pid`: free, or stale (its PID is gone). `busy` while another live build holds it.
 * A stale lock is never deleted by name: two callers that both saw the dead PID could otherwise delete each other's fresh
 * lock. It is moved aside atomically (only one rename of that file succeeds), and when the moved file is not the one
 * that was read stale (another caller took the lock in between) and its holder lives, it goes back.
 * @param {{ readLock: () => string | null, writeLock: (text: string) => boolean, moveAside: () => string | null,
 *   restoreAside: () => void, dropAside: () => void, isAlive: (pid: number) => boolean }} io
 *   `writeLock` creates the file exclusively with `text` and returns false when it already exists; `moveAside` renames the lock to a
 *   name of this caller and returns its content (null when there was nothing to move); `restoreAside` puts it back
 *   unless a lock exists again
 */
export function acquireLock(pid, io, now = Date.now()) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (io.writeLock(`${pid} ${now}`)) return 'acquired'
    const seen = io.readLock()
    if (holderAlive(seen, pid, io.isAlive, now)) return 'busy'
    const moved = io.moveAside()
    if (moved === null) continue // gone already: try to create it again
    if (moved !== seen && holderAlive(moved, pid, io.isAlive, now)) {
      io.restoreAside()
      return 'busy'
    }
    io.dropAside()
  }
  return 'busy'
}

/**
 * One build and install. `deps`:
 * - `run(cmd, args, { cwd, env })` runs a child, resolves its stdout, rejects with an error carrying `output`
 * - `exists(path)`, `read(path)` (null when missing), `write(path, text)`, `mkdir(path)`, `remove(path)`, `rename(a, b)`
 * - `log(line)`, `notify(title, message)`, `sleep(ms)`, `env`, `home`, `repo` (this repository's root), `cargo`, `npm`
 * @returns {Promise<{ build: number, sha: string, prs: object[] } | { dryRun: true, plan: string[] }>}
 */
export async function buildOnce(opts, deps) {
  const p = paths(deps.home)
  const git = (args, cwd = deps.repo) => deps.run('git', args, { cwd, env: deps.env })
  const state = parseState(deps.read(p.state))

  if (!opts.dryRun && opts.ref.startsWith('origin/')) {
    deps.log(`fetching ${opts.ref}`)
    await git(['fetch', 'origin', opts.ref.slice('origin/'.length), BASE_REF.slice('origin/'.length)])
  }
  let sha
  try {
    sha = (await git(['rev-parse', '--verify', '--quiet', `${opts.ref}^{commit}`])).trim()
  } catch {
    throw new NextInstallError(`${opts.ref} does not exist (is the next branch pushed?)`)
  }
  const since = state.lastSha && await isAncestor(git, state.lastSha, sha) ? `build ${state.build}` : BASE_REF
  const range = since === BASE_REF ? `${BASE_REF}..${sha}` : `${state.lastSha}..${sha}`
  const described = new Map()
  const prs = await describePrs(prsFromLog(await git(['log', '--first-parent', '--format=%H%x09%s', range]).catch(() => '')), deps, described)
  // The app shows what is new since it was last open (#1037): it gets every PR of the sprint, not only the ones since the last build
  const sprintPrs = since === BASE_REF
    ? prs
    : await describePrs(prsFromLog(await git(['log', '--first-parent', '--format=%H%x09%s', `${BASE_REF}..${sha}`]).catch(() => '')), deps, described)

  if (opts.dryRun) {
    const plan = [
      `ref ${opts.ref} at ${sha}`,
      `worktree ${p.worktree} (${deps.exists(p.worktree) ? 'checkout' : 'git worktree add --detach'})`,
      `npm ci: ${deps.exists(join(p.worktree, 'node_modules')) ? 'when package-lock.json changed' : 'yes'}`,
      `build info: ${p.buildInfo} (${sprintPrs.length} PR(s) since ${BASE_REF})`,
      `build: KANDO_NEXT=1 CARGO_TARGET_DIR=${p.target} KANDO_NEXT_BUILD_INFO=${p.buildInfo} cargo ${BUILD_ARGS.join(' ')} (neutral env, ad-hoc signature)`,
      `check: ${p.built} is ${NEXT_IDENTIFIER}`,
      `quit: the app with bundle id ${NEXT_IDENTIFIER}, if it runs`,
      `replace: ${p.app}`,
      `notify: Next build ${state.build + 1}, ${prs.length} PR(s) since ${since}`,
    ]
    for (const line of plan) deps.log(`[dry-run] ${line}`)
    return { dryRun: true, plan }
  }

  // The worktree is this command's own: local changes and untracked files go, ignored caches (node_modules) stay
  if (!deps.exists(p.worktree)) {
    deps.mkdir(p.cache)
    // A purged cache folder leaves the worktree registered, and `worktree add` refuses a registered path
    await git(['worktree', 'prune'])
    await git(['worktree', 'add', '--detach', p.worktree, sha])
  } else {
    await git(['checkout', '--detach', '--force', sha], p.worktree)
    await git(['clean', '-fd'], p.worktree)
  }

  const build = state.build + 1
  deps.write(p.buildInfo, `${JSON.stringify(buildInfo({ build, sha, ref: opts.ref, builtAt: (deps.now?.() ?? new Date()).toISOString(), prs: sprintPrs }), null, 2)}\n`)
  const env = buildEnv(deps.env, p.target, p.buildInfo)
  const lockHash = sha256(deps.read(join(p.worktree, 'package-lock.json')) ?? '')
  if (lockHash !== deps.read(p.deps)?.trim() || !deps.exists(join(p.worktree, 'node_modules'))) {
    const npm = pinnedNpm(deps.read(join(p.worktree, 'package.json')))
    deps.log(`npm ci (${npm})`)
    deps.remove(p.deps)
    await deps.run(deps.npx, ['--yes', npm, 'ci', '--no-audit', '--no-fund'], { cwd: p.worktree, env })
    deps.write(p.deps, `${lockHash}\n`)
  }
  deps.log(`building Kan-do Next from ${sha.slice(0, 12)}`)
  await deps.run(deps.cargo, BUILD_ARGS, { cwd: p.worktree, env })

  const identifier = (await deps.run('plutil', ['-extract', 'CFBundleIdentifier', 'raw', join(p.built, 'Contents', 'Info.plist')], { cwd: p.cache, env })).trim()
  checkInstall({ identifier, target: p.app, home: deps.home })

  await quitNext(deps)
  await replaceApp(p, deps)

  deps.mkdir(p.builds)
  const text = report({ build, sha, ref: opts.ref, since, prs })
  deps.write(join(p.builds, `${build}.md`), text)
  deps.write(p.state, `${JSON.stringify({ build, lastSha: sha }, null, 2)}\n`)
  deps.log(text)
  deps.log(`report: ${join(p.builds, `${build}.md`)}`)
  const note = notification({ build, prs })
  await deps.notify(note.title, note.message)
  return { build, sha, prs }
}

async function isAncestor(git, ancestor, sha) {
  try {
    await git(['merge-base', '--is-ancestor', ancestor, sha])
    return true
  } catch {
    return false // not an ancestor (next was reset), or the commit is gone
  }
}

/**
 * Title and try steps per PR from `gh` (`prTries`); without `gh` (or for a PR it cannot read) the commit subject stands in.
 * `cache` (number -> description) asks `gh` once per PR across the two lists of a build.
 */
async function describePrs(prs, deps, cache = new Map()) {
  const out = []
  for (const pr of prs) {
    if (!cache.has(pr.number)) {
      try {
        const raw = JSON.parse(await deps.run('gh', ['pr', 'view', String(pr.number), '--json', 'title,body'], { cwd: deps.repo, env: deps.env }))
        cache.set(pr.number, { number: pr.number, title: raw.title || pr.subject, tries: prTries(raw.body) })
      } catch {
        cache.set(pr.number, { number: pr.number, title: pr.subject, tries: [] })
      }
    }
    out.push(cache.get(pr.number))
  }
  return out
}

/** Quits Kan-do Next by its bundle id when it runs and waits until it is gone. Never names another app. */
async function quitNext(deps) {
  const running = async () => (await deps.run('lsappinfo', ['find', `bundleid=${NEXT_IDENTIFIER}`], { cwd: deps.home, env: deps.env }).catch(() => '')).trim() !== ''
  if (!(await running())) return
  deps.log('quitting Kan-do Next')
  await deps.run('osascript', ['-e', `tell application id "${NEXT_IDENTIFIER}" to quit`], { cwd: deps.home, env: deps.env })
  for (let poll = 0; poll < QUIT_POLLS; poll++) {
    if (!(await running())) return
    await deps.sleep(QUIT_POLL_MS)
  }
  throw new NextInstallError('Kan-do Next did not quit (unsaved dialog?); the installed build is unchanged')
}

/** Copy beside the target, then rename: the old app stays until the new one is complete. */
async function replaceApp(p, deps) {
  deps.mkdir(p.applications)
  const fresh = `${p.app}.new`
  const old = `${p.app}.old`
  deps.remove(fresh)
  deps.remove(old)
  try {
    await deps.run('ditto', [p.built, fresh], { cwd: p.cache, env: deps.env })
  } catch (error) {
    deps.remove(fresh)
    throw error
  }
  const hadApp = deps.exists(p.app)
  if (hadApp) deps.rename(p.app, old)
  try {
    deps.rename(fresh, p.app)
  } catch (error) {
    if (hadApp) deps.rename(old, p.app) // the installed build stays as it was
    deps.remove(fresh)
    throw error
  }
  deps.remove(old)
  deps.log(`installed ${p.app}`)
}

/**
 * The worker loop: takes the lock (or queues one rebuild for the build that holds it), builds until no rebuild is
 * pending, reports a failure with its first error line and leaves the installed app and the state as they were.
 * @returns {Promise<'built' | 'queued' | 'failed'>}
 */
export async function work(opts, deps) {
  const p = paths(deps.home)
  deps.mkdir(p.cache)
  const aside = `${p.lock}.stale-${deps.pid}`
  const lockIo = {
    readLock: () => deps.read(p.lock),
    writeLock: text => deps.createExclusive(p.lock, text),
    moveAside: () => {
      try {
        deps.rename(p.lock, aside)
      } catch {
        return null
      }
      return deps.read(aside) ?? ''
    },
    restoreAside: () => {
      const text = deps.read(aside)
      if (text !== null) deps.createExclusive(p.lock, text)
      deps.remove(aside)
    },
    dropAside: () => deps.remove(aside),
    isAlive: deps.isAlive,
  }
  if (acquireLock(deps.pid, lockIo) === 'busy') {
    deps.write(p.pending, `${new Date().toISOString()}\n`)
    deps.log('a Kan-do Next build is running: it builds once more when it is done')
    return 'queued'
  }
  let result
  for (;;) {
    try {
      do {
        deps.remove(p.pending)
        try {
          await buildOnce(opts, deps)
          result = 'built'
        } catch (error) {
          const line = firstErrorLine(`${error?.output ?? ''}\n${error?.message ?? error}`)
          deps.log(`FAILED: ${line}`)
          await deps.notify('Next build failed', `${line} (log: ${deps.logPath ?? p.logs})`)
          result = 'failed'
        }
      } while (deps.exists(p.pending))
    } finally {
      deps.remove(p.lock)
    }
    // A request that landed after the last look but before the unlock found the lock held and left: build it here,
    // unless another worker has taken the lock meanwhile (it sees the flag itself)
    if (!deps.exists(p.pending) || acquireLock(deps.pid, lockIo) === 'busy') return result
  }
}
