/**
 * @module kandoNext
 * @description Kan-do Next (#953): the internal sprint test app, a desktop build made with `KANDO_NEXT=1` and
 * `src-tauri/tauri.next.conf.json` (own identifier, data folder and Keychain service). It starts on the Local seed board
 * (`lib/seedBoard.ts`) and the menu item "Testdaten neu laden" puts that board back. Its data is disposable: no migration.
 * Every caller checks `__KANDO_NEXT__` itself (a literal at build time, so the check and this module drop out of every
 * other build; Vitest defines it `false`).
 * @responsibility
 * - First start: the seed goes into the data file while it is still empty, before Pinia hydrates (no reload)
 * - Reload test data: the seed replaces the data file through `importApply` (Rust keeps a `pre-restore` backup), writes
 *   freeze, the window reloads onto the board
 */
import { applyDataStatus, dataState, freezeWrites, getDataBackend, seedDesktopStores } from '~/lib/dataStorage'
import { localSeedStores } from '~/lib/seedBoard'
import { CURRENT_SCHEMA_VERSION, type DataEnvelope } from '~/utils/dataFile/envelope'
import { clearWebviewCopy } from '~/utils/dataFile/resetApp'
import { restoreBlockedBy } from '~/utils/dataFile/restoreAvailability'
import { reloadApp } from '~/utils/reloadApp'

/** The seed board as data file content: an envelope holding the stores of `localSeedStores`. */
export function seedEnvelopeText(deviceId: string, appVersion: string, now: Date = new Date()): string {
  const envelope: DataEnvelope = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    writtenAt: now.toISOString(),
    writtenBy: deviceId,
    appVersion,
    stores: localSeedStores(now),
  }
  return `${JSON.stringify(envelope, null, 2)}\n`
}

/**
 * Puts the seed board into an empty data file (the first start). A file with data is never touched, so a later start
 * keeps what the user changed. True when it seeded.
 */
export function seedFirstStart(now: Date = new Date()): Promise<boolean> {
  const stores = localSeedStores(now)
  return seedDesktopStores({
    getItem: key => (key in stores ? JSON.stringify(stores[key]) : null),
  })
}

export type ReloadTestDataResult = 'reloading' | 'blocked' | 'failed'

/**
 * "Testdaten neu laden": replaces the data file with the seed board and reloads onto it. Refused while the data state
 * blocks replacing the file (conflict, newer schema, folder unavailable), like a restore.
 */
export async function reloadTestData(appVersion: string, now: Date = new Date()): Promise<ReloadTestDataResult> {
  const backend = getDataBackend()
  if (!backend || restoreBlockedBy(dataState.status) !== null) return 'blocked'
  await backend.flush().catch(() => undefined)
  try {
    applyDataStatus(await backend.importApply(seedEnvelopeText(dataState.deviceId, appVersion, now)))
  } catch {
    return 'failed'
  }
  // Replaced: nothing of the old state may be written again before the reload
  freezeWrites()
  if (typeof localStorage !== 'undefined') clearWebviewCopy(localStorage)
  reloadApp('/tasks')
  return 'reloading'
}
