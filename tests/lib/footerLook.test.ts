import { beforeEach, describe, expect, it } from 'vitest'
import {
  FOOTER_LOOK_KEY, cycleFooterLook, footerLook, initFooterLook, parseFooterLook, setFooterLook, stepFooterLook,
} from '~/lib/footerLook'

describe('footer look switch (#1055)', () => {
  beforeEach(() => {
    localStorage.clear()
    delete document.documentElement.dataset.footerLook
  })

  it('reads an unknown or missing value as the default, plain', () => {
    expect(parseFooterLook(null)).toBe('plain')
    expect(parseFooterLook('d')).toBe('plain')
    expect(parseFooterLook('grey')).toBe('grey')
  })

  it('cycles plain, grey, today and wraps in both directions', () => {
    expect(stepFooterLook('plain')).toBe('grey')
    expect(stepFooterLook('grey')).toBe('today')
    expect(stepFooterLook('today')).toBe('plain')
    expect(stepFooterLook('plain', -1)).toBe('today')
  })

  it('starts on plain with nothing stored and puts the look on <html>', () => {
    expect(initFooterLook()).toBe('plain')
    expect(document.documentElement.dataset.footerLook).toBe('plain')
  })

  it('keeps the choice across a restart', () => {
    setFooterLook('grey')
    expect(localStorage.getItem(FOOTER_LOOK_KEY)).toBe('grey')
    footerLook.value = 'plain'
    expect(initFooterLook()).toBe('grey')
    expect(document.documentElement.dataset.footerLook).toBe('grey')
  })

  it('switches without a reload', () => {
    initFooterLook()
    cycleFooterLook()
    expect(document.documentElement.dataset.footerLook).toBe('grey')
    cycleFooterLook(-1)
    expect(document.documentElement.dataset.footerLook).toBe('plain')
  })
})
