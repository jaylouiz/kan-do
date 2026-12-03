/** Switches `__KANDO_NEXT__` (#953, #1036) for a test: Vitest defines it as a global (`vitest.config.ts`). Reset it in `afterEach`. */
export function setKandoNext(on: boolean): void {
  (globalThis as { __KANDO_NEXT__?: boolean }).__KANDO_NEXT__ = on
}
