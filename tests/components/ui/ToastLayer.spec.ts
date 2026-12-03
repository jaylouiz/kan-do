import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import ToastLayer from '~/components/ui/ToastLayer.vue'
import { resetToastLayers, toastTarget } from '~/composables/useToastLayer'

/** #991: the anchor a modal shell renders so the toaster moves into it while the modal is open. */
describe('ToastLayer', () => {
  afterEach(() => resetToastLayers())

  it('is the toaster target while mounted and open, as an element without a box', () => {
    const w = mount(ToastLayer, { attachTo: document.body })
    expect(toastTarget.value).toBe(w.element)
    expect(w.classes()).toContain('contents')
    // A drag on a toast must not drag a vaul drawer around it
    expect(w.attributes('data-vaul-no-drag')).toBeDefined()
    w.unmount()
  })

  it('hands the toasts back as soon as open turns false, before it unmounts, and takes them again on reopen', async () => {
    const w = mount(ToastLayer, { props: { open: true }, attachTo: document.body })
    await w.setProps({ open: false })
    expect(toastTarget.value).toBe(true)
    await w.setProps({ open: true })
    expect(toastTarget.value).toBe(w.element)
    w.unmount()
  })

  it('does not register while mounted closed', () => {
    const w = mount(ToastLayer, { props: { open: false }, attachTo: document.body })
    expect(toastTarget.value).toBe(true)
    w.unmount()
  })

  it('unregisters when it unmounts while open (a host that drops it mid-toast)', () => {
    const w = mount(ToastLayer, { attachTo: document.body })
    w.unmount()
    expect(toastTarget.value).toBe(true)
  })

  it('a layer mounted later is on top; unmounting it hands the toasts to the one below', () => {
    const sheet = mount(ToastLayer, { attachTo: document.body })
    const editor = mount(ToastLayer, { attachTo: document.body })
    expect(toastTarget.value).toBe(editor.element)
    editor.unmount()
    expect(toastTarget.value).toBe(sheet.element)
    sheet.unmount()
    expect(toastTarget.value).toBe(true)
  })

  it('lifts the aria-hidden a modal set on the toast region while it was still in <body>, once the region lands in the layer', async () => {
    const w = mount(ToastLayer, { attachTo: document.body })
    // reka's hideOthers (aria-hidden) marks every <body> child when the modal mounts, the toast region included
    const region = document.createElement('div')
    region.setAttribute('role', 'region')
    region.setAttribute('aria-hidden', 'true')
    region.setAttribute('data-aria-hidden', 'true')
    w.element.appendChild(region)
    await vi.waitFor(() => expect(region.hasAttribute('aria-hidden')).toBe(false))
    w.unmount()
  })

  it('leaves an aria-hidden alone that no modal set (no data-aria-hidden marker)', async () => {
    const w = mount(ToastLayer, { attachTo: document.body })
    const own = document.createElement('div')
    own.setAttribute('aria-hidden', 'true')
    w.element.appendChild(own)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(own.getAttribute('aria-hidden')).toBe('true')
    w.unmount()
  })

  /** A toast as Nuxt UI renders it: an item of the viewport list with its action and close button, inside the layer. */
  const toastIn = (layer: Element) => {
    const viewport = document.createElement('ol')
    viewport.setAttribute('data-slot', 'viewport')
    const item = document.createElement('li')
    item.setAttribute('data-slot', 'base')
    const action = document.createElement('button')
    action.textContent = 'Rückgängig'
    const close = document.createElement('button')
    close.setAttribute('data-slot', 'close')
    item.append(action, close)
    viewport.appendChild(item)
    layer.appendChild(viewport)
    return { action, close }
  }

  it('Escape on a toast in the top layer closes that toast through its close button and nothing else hears it', () => {
    const w = mount(ToastLayer, { attachTo: document.body })
    const { action, close } = toastIn(w.element)
    const closed = vi.fn()
    close.addEventListener('click', closed)
    const modal = vi.fn()
    window.addEventListener('keydown', modal)
    action.focus()
    action.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closed).toHaveBeenCalledOnce()
    expect(modal).not.toHaveBeenCalled()
    window.removeEventListener('keydown', modal)
    w.unmount()
  })

  it('leaves Escape alone outside a toast, in a layer that is not on top, and other keys', () => {
    const sheet = mount(ToastLayer, { attachTo: document.body })
    const { action, close } = toastIn(sheet.element)
    const closed = vi.fn()
    close.addEventListener('click', closed)
    const heard = vi.fn()
    window.addEventListener('keydown', heard)
    action.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    const editor = mount(ToastLayer, { attachTo: document.body })
    action.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closed).not.toHaveBeenCalled()
    expect(heard).toHaveBeenCalledTimes(3)
    window.removeEventListener('keydown', heard)
    editor.unmount()
    sheet.unmount()
  })
})

