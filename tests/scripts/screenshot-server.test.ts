// @vitest-environment node
/** Argument, port and worktree-ownership handling of `scripts/screenshot-server.mjs` (#932). */
import { mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { acquireLock, isInside, parseArgs } from '../../scripts/screenshot-server.mjs'

describe('parseArgs', () => {
  it('accepts a mode and a port', () => {
    expect(parseArgs(['prod', '--port', '3102'])).toEqual({ mode: 'prod', port: 3102 })
    expect(parseArgs(['dev', '--port', '65535'])).toEqual({ mode: 'dev', port: 65535 })
  })
  it.each([
    [[]],
    [['preview', '--port', '3102']],
    [['prod']],
    [['prod', '--port']],
    [['prod', '--port', 'abc']],
    [['prod', '--port', '80']],
    [['prod', '--port', '65536']],
    [['prod', '--port', '3102', 'extra']],
    [['prod', '--port', '31.2']],
  ])('rejects %j with the usage line', (argv) => {
    expect(() => parseArgs(argv)).toThrow(/usage: shots:server/)
  })
})

describe('isInside', () => {
  it('matches the root and below, never a sibling with the same prefix', () => {
    expect(isInside('/w/a', '/w/a')).toBe(true)
    expect(isInside('/w/a/sub', '/w/a')).toBe(true)
    expect(isInside('/w/a-2', '/w/a')).toBe(false)
    expect(isInside('', '/w/a')).toBe(false)
  })
})

describe('acquireLock', () => {
  const made: string[] = []
  const dir = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'shots-lock-'))
    made.push(d)
    return d
  }
  afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })))
  it.each([[''], ['abc']])('treats a lock with content %j as held, not stale', (text) => {
    const d = dir()
    writeFileSync(join(d, '.shots-3102.lock'), text)
    expect(() => acquireLock(d, 3102)).toThrow(/already running/)
    expect(existsSync(join(d, '.shots-3102.lock'))).toBe(true)
  })
  it('refuses a second start on the same port while the first is alive, names its PID', () => {
    const d = dir()
    const release = acquireLock(d, 3102)
    expect(() => acquireLock(d, 3102)).toThrow(new RegExp(`already running.*${process.pid}`))
    release()
    expect(existsSync(join(d, '.shots-3102.lock'))).toBe(false)
    acquireLock(d, 3102)()
  })
  it('is per port', () => {
    const d = dir()
    const a = acquireLock(d, 3102)
    acquireLock(d, 3103)()
    a()
  })
  it('takes over a lock whose process is gone', () => {
    const d = dir()
    writeFileSync(join(d, '.shots-3102.lock'), '999999999')
    acquireLock(d, 3102)()
  })
})
