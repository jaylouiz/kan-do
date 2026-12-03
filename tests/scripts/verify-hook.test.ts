import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hookRepo, LIGHT_CHECKS } from '../helpers/hookRepo'

// #955: the Stop hook (.claude/hooks/verify.sh) runs the light sprint tier on a branch that targets `next` and the full
// checks on every other branch. The real hook runs in a throwaway repo with stubbed npm/npx.

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))

function runVerify(options: Parameters<typeof hookRepo>[0]) {
  const repo = hookRepo(options)
  cleanups.push(repo.cleanup)
  const result = spawnSync('bash', [join(repo.root, '.claude/hooks/verify.sh')], { env: { ...repo.env, CLAUDE_PROJECT_DIR: repo.repo }, input: '{"session_id":"verify-hook-test"}', encoding: 'utf8' })
  const rows = readFileSync(join(repo.repo, '.git/agent-ledgers/checks.tsv'), 'utf8').trim().split('\n').map(line => line.split('\t'))
  return { status: result.status, calls: repo.calls(), row: rows.at(-1)! }
}

// #973: the sprint tier adds the config and ratchet tests (`--changed` does not select them, PR #964 went red in CI) and
// the rendered design scan of the branch's own change (#968 surfaced only in hardening).
const SPRINT_CHECKS = [...LIGHT_CHECKS, 'npx vitest run --changed origin/next --passWithNoTests', 'npx vitest run tests/config tests/scripts/e2e-gate.test.ts', 'design-scan']

describe('verify.sh tiers (#955, #962, #973)', () => {
  it('main-based branch: every check and the rendered design scan', () => {
    const { status, calls, row } = runVerify({ sprint: false })
    expect(status).toBe(0)
    expect(calls).toEqual([...LIGHT_CHECKS, 'npx vitest run', 'design-scan'])
    expect(row.slice(1, 4)).toEqual(['verify', 'feat/1-x', '-'])
    expect(row[6]).toBe('pass')
  })

  // #962: the fast testing mode is gone; a checkout that still holds `fast` in the retired file runs the full set
  it('main-based branch with a retired `fast` mode file: still every check', () => {
    const { calls, row } = runVerify({ sprint: false, modeFile: 'fast' })
    expect(calls).toEqual([...LIGHT_CHECKS, 'npx vitest run', 'design-scan'])
    expect(row[3]).toBe('-')
  })

  // review of PR #960: once origin/next is gone, a branch configured for next is checked in full, not skipped
  it('branch configured for next after origin/next is gone: every check as on main', () => {
    const repo = hookRepo({ sprint: true })
    cleanups.push(repo.cleanup)
    repo.git('config', 'branch.feat/1-x.gh-merge-base', 'next')
    repo.git('update-ref', '-d', 'refs/remotes/origin/next')
    const result = spawnSync('bash', [join(repo.root, '.claude/hooks/verify.sh')], { env: { ...repo.env, CLAUDE_PROJECT_DIR: repo.repo }, input: '{"session_id":"verify-hook-test"}', encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(repo.calls()).toEqual([...LIGHT_CHECKS, 'npx vitest run', 'design-scan'])
  })

  it.each([undefined, 'fast'])('next-based branch (mode file %s): the light set against origin/next, tests/config and the rendered scan', (modeFile) => {
    const { status, calls, row } = runVerify({ sprint: true, modeFile })
    expect(status).toBe(0)
    expect(calls).toEqual(SPRINT_CHECKS)
    expect(row.slice(1, 4)).toEqual(['verify', 'feat/1-x', 'sprint'])
  })
})
