import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { INTEGRATION_BRANCH } from '../../scripts/sprint-base.mjs'
import { branchKind } from '../../scripts/workers-preview.mjs'

// #955: the sprint integration branch is named in prose (the profile) and in code (the detector, the PR-body check, the
// cleanup hook); these stay in step, and the branch never deploys.

const root = resolve(__dirname, '../..')
const read = (rel: string) => readFileSync(join(root, rel), 'utf8')

describe('sprint integration branch (#955)', () => {
  it('the profile section names the detector\'s branch on the lines the agent-workflow shape asks for', () => {
    const section = /^## Sprint\n([\s\S]*?)(?=^## )/m.exec(read('.claude/issue-workflow.md'))?.[1] ?? ''
    for (const line of ['integration branch', 'light checks', 'deferred', 'test build', 'hardening checklist']) {
      expect(section, line).toMatch(new RegExp(`^- ${line}: `, 'm'))
    }
    expect(/^- integration branch: `([^`]+)`/m.exec(section)?.[1]).toBe(INTEGRATION_BRANCH)
    expect(section).toContain('.claude/issue-workflow/sprint.md')
  })

  it('the PR-body check and the cleanup hook use the same name', () => {
    expect(read('.claude/issue-workflow.sh')).toContain(`'^Sprint:[[:space:]]*${INTEGRATION_BRANCH}[[:space:]]*$'`)
    expect(read('.claude/hooks/cleanup-merged.sh')).toContain(`refs/remotes/origin/${INTEGRATION_BRANCH}`)
  })

  it('never deploys: CI pushes run on main only, releases on tags, Workers Builds skips the branch', () => {
    expect(read('.github/workflows/ci.yml')).toMatch(/^ {2}push:\n {4}branches: \[main\]\n/m)
    expect(read('.github/workflows/release.yml')).toMatch(/^ {2}push:\n {4}tags: \['v\*\.\*\.\*'\]\n/m)
    expect(branchKind(INTEGRATION_BRANCH)).toBe('skip')
  })
})
