import { afterEach, describe, expect, it } from 'vitest'
import { registerToastLayer, resetToastLayers, toasterPortal, toastTarget, unregisterToastLayer } from '~/composables/useToastLayer'

/** #991: toasts render inside the topmost open modal, so its focus trap and aria-hidden do not shut them out. */
describe('useToastLayer', () => {
  afterEach(() => resetToastLayers())

  const layer = () => document.createElement('div')

  it('targets the body (the toaster default) while no modal is open', () => {
    expect(toastTarget.value).toBe(true)
  })

  it('targets the topmost open layer, in open order', () => {
    const sheet = layer()
    const editor = layer()
    registerToastLayer(sheet)
    expect(toastTarget.value).toBe(sheet)
    registerToastLayer(editor)
    expect(toastTarget.value).toBe(editor)
  })

  it('falls back to the layer below when the top one closes, and to the body when the last one does', () => {
    const sheet = layer()
    const editor = layer()
    registerToastLayer(sheet)
    registerToastLayer(editor)
    unregisterToastLayer(editor)
    expect(toastTarget.value).toBe(sheet)
    unregisterToastLayer(sheet)
    expect(toastTarget.value).toBe(true)
  })

  it('keeps the top when a lower layer closes first', () => {
    const sheet = layer()
    const editor = layer()
    registerToastLayer(sheet)
    registerToastLayer(editor)
    unregisterToastLayer(sheet)
    expect(toastTarget.value).toBe(editor)
  })

  it('treats a repeated register as a no-op that keeps the order', () => {
    const sheet = layer()
    const editor = layer()
    registerToastLayer(sheet)
    registerToastLayer(editor)
    registerToastLayer(sheet)
    expect(toastTarget.value).toBe(editor)
    unregisterToastLayer(editor)
    expect(toastTarget.value).toBe(sheet)
  })

  it('treats an unregister of an unknown or already removed layer as a no-op', () => {
    const sheet = layer()
    registerToastLayer(sheet)
    unregisterToastLayer(layer())
    unregisterToastLayer(sheet)
    unregisterToastLayer(sheet)
    expect(toastTarget.value).toBe(true)
  })

  it('moves the toaster into the top layer only while a toast stands; an empty toast list stays in the body', () => {
    const sheet = layer()
    registerToastLayer(sheet)
    expect(toasterPortal(false)).toBe(true)
    expect(toasterPortal(true)).toBe(sheet)
    unregisterToastLayer(sheet)
    expect(toasterPortal(true)).toBe(true)
  })
})
