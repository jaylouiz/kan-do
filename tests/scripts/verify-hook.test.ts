import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hookRepo, LIGHT_CHECKS } from '../helpers/hookRepo'

// #955: the Stop hook (.claude/hooks/verify.sh) runs the light sprint tier on a branch that targets `next` and exactly
// the checks it ran before on every other branch. The real hook runs in a throwaway repo with stubbed npm/npx.

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))

function runVerify(options: Parameters<typeof hookRepo>[0]) {
  const repo = hookRepo(options)
  cleanups.push(repo.cleanup)
  const result = spawnSync('bash', [join(repo.root, '.claude/hooks/verify.sh')], { env: { ...repo.env, CLAUDE_PROJECT_DIR: repo.repo }, input: '{"session_id":"verify-hook-test"}', encoding: 'utf8' })
  const rows = readFileSync(join(repo.repo, '.git/agent-ledgers/checks.tsv'), 'utf8').trim().split('\n').map(line => line.split('\t'))
  return { status: result.status, calls: repo.calls(), row: rows.at(-1)! }
}

describe('verify.sh sprint tier (#955)', () => {
  it('main-based branch, quality: every check and the rendered design scan, as before', () => {
    const { status, calls, row } = runVerify({ mode: 'quality', sprint: false })
    expect(status).toBe(0)
    expect(calls).toEqual([...LIGHT_CHECKS, 'npx vitest run', 'design-scan'])
    expect(row.slice(1, 4)).toEqual(['verify', 'feat/1-x', '-'])
    expect(row[6]).toBe('pass')
  })

  it('main-based branch, fast: the changed unit tests against origin/main, no rendered scan, as before', () => {
    const { calls, row } = runVerify({ mode: 'fast', sprint: false })
    expect(calls).toEqual([...LIGHT_CHECKS, 'npx vitest run --changed origin/main --passWithNoTests'])
    expect(row[3]).toBe('fast')
  })

  // review of PR #960: once origin/next is gone, a branch configured for next is checked in full, not skipped
  it('branch configured for next after origin/next is gone: every check as on main', () => {
    const repo = hookRepo({ mode: 'quality', sprint: true })
    cleanups.push(repo.cleanup)
    repo.git('config', 'branch.feat/1-x.gh-merge-base', 'next')
    repo.git('update-ref', '-d', 'refs/remotes/origin/next')
    const result = spawnSync('bash', [join(repo.root, '.claude/hooks/verify.sh')], { env: { ...repo.env, CLAUDE_PROJECT_DIR: repo.repo }, input: '{"session_id":"verify-hook-test"}', encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(repo.calls()).toEqual([...LIGHT_CHECKS, 'npx vitest run', 'design-scan'])
  })

  it.each(['quality', 'fast'] as const)('next-based branch, %s: the light set against origin/next, no rendered scan', (mode) => {
    const { status, calls, row } = runVerify({ mode, sprint: true })
    expect(status).toBe(0)
    expect(calls).toEqual([...LIGHT_CHECKS, 'npx vitest run --changed origin/next --passWithNoTests'])
    expect(row.slice(1, 4)).toEqual(['verify', 'feat/1-x', 'sprint'])
  })
})
