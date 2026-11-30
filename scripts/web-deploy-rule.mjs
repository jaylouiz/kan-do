#!/usr/bin/env node
/**
 * Which published release goes to the production web instance (#946, ADR 021 "Pipeline"; Julius, 2026-11-30):
 * - below 1.0.0, every `beta` and `stable` release; an `alpha` stays desktop-only;
 * - from 1.0.0, only `stable`; an alpha or beta goes live only by a manual run (`workflow_dispatch` of deploy-web.yml).
 * The stage is the `Stage:` line of `release-notes/<version>.md` (scripts/release/notes.mjs); a notes file without one
 * counts as `alpha`, the release script's default.
 *
 *   node scripts/web-deploy-rule.mjs <version> <notes file> [--manual]
 *   prints `deploy=true|false` and `reason=<text>` (GITHUB_OUTPUT lines), exit 0; a malformed version exits 1.
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { notesStage } from './release/notes.mjs'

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
    : { deploy: false, reason: `v${version} is ${effective}: from 1.0 only stable releases go live (a manual run deploys it)` }
}

function main() {
  const [version, notesFile, ...flags] = process.argv.slice(2)
  if (!version || !notesFile) {
    console.error('usage: web-deploy-rule.mjs <version> <notes file> [--manual]')
    process.exit(64)
  }
  let stage = null
  try {
    stage = notesStage(readFileSync(notesFile, 'utf8'))
  }
  catch {
    console.log(`web-deploy-rule: no notes at ${notesFile}, stage counts as alpha`)
  }
  const { deploy, reason } = webDeployDecision({ version, stage, manual: flags.includes('--manual') })
  const lines = `deploy=${deploy}\nreason=${reason}\n`
  process.stdout.write(lines)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
