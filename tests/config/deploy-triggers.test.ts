import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

// Guards for the deploy and CI triggers: no Vercel deployment any more (#747, the public instance is the Cloudflare Worker,
// ADR 021); GitHub Actions runs
// `quality` on pull requests and pushes to main with a read-only token and no secrets, and pins third-party
// actions by commit SHA. All of it only shows its faults on a real push, so the shape is pinned here.

const root = resolve(__dirname, '../..')
const read = (relative: string) => readFileSync(resolve(root, relative), 'utf8')

describe('Vercel (#747)', () => {
  it('is gone: no vercel.json and no Vercel preset or env in the build config', () => {
    expect(existsSync(resolve(root, 'vercel.json'))).toBe(false)
    const config = read('nuxt.config.ts')
    expect(config).not.toMatch(/process\.env\.VERCEL|'vercel'/)
    expect(JSON.parse(read('package.json')).scripts['deploy:dev']).toBeUndefined()
  })
})

describe('ci.yml triggers', () => {
  interface Job { needs?: string, if?: string, container?: { image: string } }
  const text = read('.github/workflows/ci.yml')
  const doc = parse(text) as {
    on: Record<string, unknown>
    permissions: unknown
    jobs: Record<string, Job>
  }

  it('runs on pull requests, on push to main and on dispatch, read-only and without secrets', () => {
    expect(Object.keys(doc.on).sort()).toEqual(['pull_request', 'push', 'workflow_dispatch'])
    expect(doc.on.push).toMatchObject({ branches: ['main'] })
    expect(doc.permissions).toEqual({ contents: 'read' })
    expect(text).not.toContain('${{ secrets.')
    expect(text).not.toContain('pull_request_target')
  })

  it('runs quality on every run; plan, and e2e behind it, on a push to main and by hand, never on a pull request (owner decision 2026-11-12)', () => {
    expect(doc.jobs.quality!.if).toBeUndefined()
    expect(doc.jobs.plan!.if).toBe("github.event_name != 'pull_request'")
    expect(doc.jobs.e2e!.needs).toBe('plan')
    expect(doc.jobs.e2e!.if).toBe("needs.plan.outputs.run == 'true'")
  })

  it('runs e2e in the Playwright image of the locked version, with no browser or system package install', () => {
    const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, { version: string }> }
    const locked = lock.packages['node_modules/playwright']!.version
    expect(doc.jobs.e2e!.container!.image).toBe(`mcr.microsoft.com/playwright:v${locked}-noble`)
    const e2e = text.slice(text.indexOf('\n  e2e:'))
    expect(e2e).not.toMatch(/playwright install/)
    expect(e2e).not.toMatch(/actions\/cache@/)
    expect(e2e).not.toMatch(/ms-playwright/)
  })
})

describe('deploy-web.yml (#946: the production web instance follows releases)', () => {
  const text = read('.github/workflows/deploy-web.yml')
  const doc = parse(text) as { on: Record<string, unknown>, permissions: unknown }

  it('runs only on a published release and by hand, may push and holds no secret', () => {
    expect(Object.keys(doc.on).sort()).toEqual(['release', 'workflow_dispatch'])
    expect(doc.on.release).toEqual({ types: ['published'] })
    expect(doc.permissions).toEqual({ contents: 'write' })
    expect(text).not.toContain('${{ secrets.')
    expect(text).not.toContain('pull_request')
  })

  it('applies the deploy rule and moves only the production branch', () => {
    expect(text).toContain('node scripts/web-deploy-rule.mjs')
    const pushes = text.split('\n').filter(line => /git push/.test(line))
    expect(pushes).toEqual([expect.stringContaining('"HEAD:refs/heads/production"')])
  })

  it('reads user-controlled text only through env, never inline in a run script', () => {
    for (const block of text.split(/\n\s+run: /).slice(1)) {
      const script = block.split(/\n\s{6}- /)[0]!
      expect(script).not.toMatch(/\$\{\{\s*(inputs|github\.event)/)
    }
  })
})

describe('third-party actions', () => {
  it.each(['.github/workflows/ci.yml', '.github/workflows/release.yml', '.github/workflows/deploy-web.yml'])('%s pins every action by commit SHA with the version as a comment', (file) => {
    const uses = read(file).split('\n').filter(line => /^\s*-?\s*uses:/.test(line))
    expect(uses.length).toBeGreaterThan(0)
    for (const line of uses) expect(line).toMatch(/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/)
  })
})
