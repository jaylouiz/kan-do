/**
 * @module kando-next
 * @description Kan-do Next only (#953, `lib/kandoNext.ts`): the first start puts the Local seed board into the still
 * empty data file. The `01.` prefix and `enforce: 'pre'` run it after `00.data-storage` has loaded the file and before
 * Pinia hydrates, so the board shows without a reload. Every other build: `__KANDO_NEXT__` is false and this is empty.
 */
import { seedFirstStart } from '~/lib/kandoNext'
import { isOverlayWindow } from '~/lib/overlayWindow'
import { isTauri } from '~/utils/isTauri'

export default defineNuxtPlugin({
  name: 'kando-next',
  enforce: 'pre',
  async setup() {
    if (!__KANDO_NEXT__ || !isTauri() || isOverlayWindow()) return
    await seedFirstStart().catch(() => false)
  },
})
