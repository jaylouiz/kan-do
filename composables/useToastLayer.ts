/**
 * @description Where the app's one toaster renders (#991): inside the topmost open modal layer, else in <body>.
 * @responsibility
 * - A modal (dialog, sheet, drawer) hides everything outside its content from assistive tech (reka's `hideOthers`) and
 *   traps focus inside it. A toast in <body> is then out of reach for the keyboard and a screen reader, so while a modal
 *   is open the toaster's viewport is teleported into it (DESIGN.md "Tell the user something", user, 2026-12-03, #991 D1)
 * - Holds the open layers as a module-level stack in open order: the last registered one is on top. `ToastLayer`
 *   (components/ui/ToastLayer.vue) registers its own element while its modal is open; AppShell passes `toastTarget` to
 *   `UApp`'s toaster as its portal target (`true` is Nuxt UI's default, <body>)
 * - The toaster moves only while a toast stands (`toasterPortal`); an empty list stays in <body>
 * - A repeated register keeps the layer's place; an unregister of a layer not on the stack is a no-op
 */
import { computed, shallowRef } from 'vue'

const layers = shallowRef<readonly HTMLElement[]>([])

/** The toaster's portal target: the topmost open layer, or `true` for the default (<body>). */
export const toastTarget = computed<HTMLElement | true>(() => layers.value.at(-1) ?? true)

/**
 * The portal AppShell hands the toaster: the top layer only while a toast stands (`hasToasts`), else <body>. An empty
 * toast list stays out of the modals, so no empty "Benachrichtigungen" region sits in a dialog and the list's box is
 * never laid out against an animating or transformed dialog (`tests/e2e/scrollbar-shift.spec.ts`).
 */
export function toasterPortal(hasToasts: boolean): HTMLElement | true {
  return hasToasts ? toastTarget.value : true
}

export function registerToastLayer(element: HTMLElement): void {
  if (layers.value.includes(element)) return
  layers.value = [...layers.value, element]
}

export function unregisterToastLayer(element: HTMLElement): void {
  if (!layers.value.includes(element)) return
  layers.value = layers.value.filter((layer) => layer !== element)
}

/** Tests only: an empty stack between cases. */
export function resetToastLayers(): void {
  layers.value = []
}
