// @vitest-environment node
/** Argument, port and worktree-ownership handling of `scripts/screenshot-server.mjs` (#932). */
import { describe, expect, it } from 'vitest'
// @ts-expect-error plain .mjs without types
import { isInside, parseArgs } from '../../scripts/screenshot-server.mjs'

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
