#!/usr/bin/env node
/**
 * Puts a release on the production web instance (#946, ADR 021 "Pipeline"; Julius, 2026-11-30). Worker `kando`'s Workers
 * Builds trigger deploys the branch `production`; this script is the one thing that moves it, to a release tag's commit.
 *
 * Rule (`webDeployDecision`):
 * - below 1.0.0, every `beta` and `stable` release goes live; an `alpha` stays desktop-only;
 * - from 1.0.0, only `stable`; an alpha or beta goes live only by a manual run (`--manual`, "on my saying");
 * - the stage is the `Stage:` line of `release-notes/<version>.md` at the tag; none counts as `alpha` (the release default).
 * A run without `--manual` only moves `production` forward; `--manual` may move it back (a rollback). A tag from before
 * #946 cannot be deployed: its build script does not build the branch `production`.
 *
 * Runs on the Mac, with the user's git credentials: a GitHub Actions `GITHUB_TOKEN` may not push a ref whose new commits
 * change `.github/workflows/`, and a token or deploy key in the public repository's secrets is what this avoids.
 *
 *   node scripts/web-deploy.mjs <version> [--manual] [--dry-run]     (`npm run web:deploy -- <version> ...`)
 * `npm run release` runs it after publishing (scripts/release.mjs). Exit 0 also when the rule skips the release.
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { notesStage } from './release/notes.mjs'

export const PRODUCTION_REF = 'refs/heads/production'

/** @param {{ version: string, stage: string | null, manual?: boolean }} input */
export function webDeployDecision({ version, stage, manual = false }) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!match) throw new Error(`not a plain X.Y.Z version: "${version}"`)
  const effective = stage ?? 'alpha'
  if (manual) return { deploy: true, reason: `manual run: v${version} (${effective}) goes live on request` }
  const major = Number(match[1])
  if (major < 1) {
    return effective === 'alpha'
      ? { deploy: false, reason: `v${version} is an alpha: below 1.0 only beta and stable releases go live` }
      : { deploy: true, reason: `v${version} is ${effective}: below 1.0 beta and stable releases go live` }
  }
  return effective === 'stable'
    ? { deploy: true, reason: `v${version} is stable` }
    : { deploy: false, reason: `v${version} is ${effective}: from 1.0 only stable releases go live (--manual deploys it)` }
}

/** Whether a tag's `scripts/workers-preview.mjs` builds the branch `production` (#946); older tags build nothing there. */
export function buildsProductionBranch(workersPreviewSource) {
  return /PRODUCTION_BRANCH = 'production'/.test(workersPreviewSource ?? '')
}

function git(args, { allowFail = false } = {}) {
  const result = spawnSync('git', args, { encoding: 'utf8' })
  if (result.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim()}`)
  return { ok: result.status === 0, out: (result.stdout ?? '').trim() }
}

function main() {
  const args = process.argv.slice(2)
  const version = args.find(arg => !arg.startsWith('--'))
  const manual = args.includes('--manual')
  const dryRun = args.includes('--dry-run')
  const say = message => console.log(`web-deploy: ${message}`)
  if (!version) {
    console.error('usage: web-deploy.mjs <version> [--manual] [--dry-run]')
    process.exit(64)
  }
  const tag = `v${version}`
  git(['fetch', '-q', 'origin', `refs/tags/${tag}:refs/tags/${tag}`, `+${PRODUCTION_REF}:refs/remotes/origin/production`], { allowFail: true })
  const commit = git(['rev-parse', '--verify', '-q', `${tag}^{commit}`], { allowFail: true })
  if (!commit.ok) {
    console.error(`web-deploy: no tag ${tag} (publish the release first)`)
    process.exit(1)
  }
  const notes = git(['show', `${tag}:release-notes/${version}.md`], { allowFail: true })
  const decision = webDeployDecision({ version, stage: notes.ok ? notesStage(notes.out) : null, manual })
  if (!decision.deploy) return say(`not deployed to the web: ${decision.reason}`)
  if (!buildsProductionBranch(git(['show', `${tag}:scripts/workers-preview.mjs`], { allowFail: true }).out)) {
    console.error(`web-deploy: ${tag} is older than #946; its build skips the branch production, so it cannot go live this way`)
    process.exit(1)
  }
  const current = git(['rev-parse', '--verify', '-q', 'refs/remotes/origin/production'], { allowFail: true })
  if (current.ok && current.out === commit.out) return say(`production is already ${tag}`)
  if (!manual && current.ok && !git(['merge-base', '--is-ancestor', current.out, commit.out], { allowFail: true }).ok) {
    return say(`${tag} is not ahead of production (${current.out.slice(0, 7)}); left as it is (--manual moves it anyway)`)
  }
  const push = ['push', '--force', 'origin', `${commit.out}:${PRODUCTION_REF}`]
  if (dryRun) return say(`[dry run] ${decision.reason}; would run: git ${push.join(' ')}`)
  git(push)
  say(`${decision.reason}; production is now ${tag} (${commit.out.slice(0, 7)}), Workers Builds deploys it to kan-do.julius-wuestefeld.de`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
