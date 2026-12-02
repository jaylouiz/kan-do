import { watch, onBeforeUnmount, type Ref } from 'vue'

/**
 * Marks `<html data-stage>` while a full-window stage (day recap, day close) is shown (#965): `assets/css/utilities.css`
 * drops the reserved scroll-bar gutter then, so the stage's photo reaches the window's right edge. A data attribute on
 * <html>, not a `:has()` selector (a page-level `:has()` is held out by `performance-guards.test.ts`, #275).
 */
export function useStageMarker(shown: Ref<boolean>): void {
  if (!import.meta.client) return
  const root = document.documentElement
  const apply = (on: boolean) => {
    if (on) root.dataset.stage = ''
    else delete root.dataset.stage
  }
  watch(shown, apply, { immediate: true })
  onBeforeUnmount(() => apply(false))
}
