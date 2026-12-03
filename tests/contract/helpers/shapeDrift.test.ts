import { describe, expect, it } from 'vitest'
import { keyPaths, missingFrom, stubPropertyType } from './shapeDrift'

describe('shape drift helpers (#982)', () => {
  it('lists key paths, array items as []', () => {
    expect([...keyPaths({ a: { b: 1 }, c: [{ d: null }] })].sort()).toEqual(['a', 'a.b', 'c', 'c[].d'])
  })

  it('names the stub paths no real sample has, and accepts extra real keys', () => {
    const real = [{ id: 1, select: { name: 'x', color: 'red', id: 'i' } }, { id: 2, select: null }]
    expect(missingFrom({ id: 1, select: { name: 'x' } }, real)).toEqual([])
    expect(missingFrom({ id: 1, select: { nane: 'x', color: 'red' } }, real)).toEqual(['select.nane'])
  })

  it('reads the property type from `type` or from the value key', () => {
    expect(stubPropertyType({ id: 'p', type: 'status', status: {} })).toBe('status')
    expect(stubPropertyType({ select: { name: 'Today' } })).toBe('select')
  })
})
