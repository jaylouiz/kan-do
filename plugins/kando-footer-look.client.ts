/**
 * @module kando-footer-look
 * @description Kan-do Next only, temporary (#1055): the switch between the card-footer looks while the sprint test
 * compares them. It applies the stored look, loads the two looks' CSS, binds Alt+F to cycle (plain, grey, today) and adds
 * the palette row "Footer-Look wechseln". The floating pill is mounted by AppShell. Every other build: `__KANDO_NEXT__` is
 * a false literal, so this body, `lib/footerLook.ts`, the CSS and the pill are dropped at build time. Hardening deletes
 * the plugin, the pill, the CSS of the losing look and `lib/footerLook.ts`.
 * @responsibility
 * - Start: the stored look on <html> (`data-footer-look`) before the board paints where it can, the CSS loaded
 * - Alt+F (the physical F key, since Alt+F types a character on macOS) cycles the look, not inside a text field
 * - Palette: one row that cycles the look and closes the palette
 */
import { closeCommandPalette } from '~/composables/useCommandPalette'
import { isOverlayWindow } from '~/lib/overlayWindow'
import { registerPaletteExtension } from '~/lib/paletteExtensions'

export default defineNuxtPlugin({
  name: 'kando-footer-look',
  async setup() {
    if (!__KANDO_NEXT__) return
    if (isOverlayWindow()) return

    const { cycleFooterLook, footerLook, FOOTER_LOOK_LABELS, initFooterLook } = await import('~/lib/footerLook')
    await import('~/assets/css/footer-look.css')
    initFooterLook()

    window.addEventListener('keydown', (event) => {
      if (!event.altKey || event.metaKey || event.ctrlKey || event.code !== 'KeyF' || event.repeat) return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return
      event.preventDefault()
      cycleFooterLook(event.shiftKey ? -1 : 1)
    })

    registerPaletteExtension(() => [{
      id: 'kando-next-footer-look',
      label: 'Footer-Look',
      items: [{
        id: 'kando-next-footer-look-cycle',
        label: 'Footer-Look wechseln',
        description: `Jetzt: ${FOOTER_LOOK_LABELS[footerLook.value]} (Alt+F)`,
        icon: 'i-ph-swatches',
        onSelect: () => {
          closeCommandPalette()
          cycleFooterLook()
        },
      }],
    }])
  },
})
