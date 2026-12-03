import type { Locator, Page } from '@playwright/test'

/**
 * The one focus ring (DESIGN.md "States", #1019): 3 px, no offset, `--focus-ring-color` (forest green at 70 %) on every
 * focused control. Its 3:1 is guarded from the tokens by `tests/config/focus-ring-contrast.test.ts`; these helpers check
 * that a rendered control really draws that ring.
 */

export interface Ring { style: string, width: string, offset: string, color: string }

/**
 * The computed outline of an element (read it while the element has keyboard focus), after its own transitions end:
 * `transition-colors` fades `outline-color` from the rest value over `--duration-fast`, so an early read sees the old one.
 */
export function ringOf(target: Locator): Promise<Ring> {
  return target.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => undefined)))
    const s = getComputedStyle(el)
    return { style: s.outlineStyle, width: s.outlineWidth, offset: s.outlineOffset, color: s.outlineColor }
  })
}

/** `--focus-ring-color` as the browser resolves it (a probe element), comparable with a computed `outline-color`. */
export function focusRingColor(page: Page): Promise<string> {
  return page.evaluate(() => {
    const probe = document.createElement('div')
    probe.style.outlineColor = 'var(--focus-ring-color)'
    document.body.append(probe)
    const color = getComputedStyle(probe).outlineColor
    probe.remove()
    return color
  })
}

/** The ring a focused control must draw. */
export async function expectedRing(page: Page): Promise<Ring> {
  return { style: 'solid', width: '3px', offset: '0px', color: await focusRingColor(page) }
}

/**
 * Tabs `presses` times from the current focus; `ringed` counts the stops that draw an outline, `off` lists those whose
 * outline has another colour than the ring (`<tag> <name or test id>: <colour>`). A stop without an outline is not this
 * helper's question.
 */
export async function offRingStops(page: Page, presses: number): Promise<{ ringed: number, off: string[] }> {
  const ring = await focusRingColor(page)
  const off: string[] = []
  let ringed = 0
  for (let i = 0; i < presses; i++) {
    await page.keyboard.press('Tab')
    const stop = await page.evaluate(async () => {
      const el = document.activeElement as HTMLElement | null
      if (!el || el === document.body) return null
      await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => undefined)))
      const s = getComputedStyle(el)
      if (s.outlineStyle === 'none' || parseFloat(s.outlineWidth) === 0) return null
      const name = el.getAttribute('aria-label') ?? el.dataset.testid ?? el.textContent?.trim().slice(0, 30) ?? ''
      return { label: `${el.tagName.toLowerCase()} ${name}`, color: s.outlineColor }
    })
    if (!stop) continue
    ringed++
    if (stop.color !== ring) off.push(`${stop.label}: ${stop.color}`)
  }
  return { ringed, off }
}
