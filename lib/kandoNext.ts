/**
 * @module kandoNext
 * @description Kan-do Next (#953): the internal sprint test app, a desktop build made with `KANDO_NEXT=1` and
 * `src-tauri/tauri.next.conf.json` (own identifier, data folder and Keychain service). It starts on the Local seed board
 * (`lib/seedBoard.ts`) and the menu item "Testdaten neu laden" puts that board back. Its data is disposable: no migration.
 * Every caller checks `__KANDO_NEXT__` itself (a literal at build time, so the check and this module drop out of every
 * other build; Vitest defines it `false`).
 * @responsibility
 * - First start: the seed goes into the data file while it is still empty, before Pinia hydrates (no reload)
 * - Load a scenario (#1036, "Szenario laden" in the palette; "Testdaten neu laden" is the Local one): the scenario's
 *   stores replace the data file through `importApply` (Rust keeps a `pre-restore` backup), writes freeze, the window
 *   reloads onto the board. A Notion scenario starts the in-app Notion stub (`lib/kandoNextNotionStub.ts`); any other
 *   scenario ends it. The data file never holds a token, and the Keychain is never read over, written or deleted
 */
import { applyDataStatus, dataState, freezeWrites, getDataBackend, PERSISTED_KEYS, seedDesktopStores, unfreezeWrites } from '~/lib/dataStorage'
import { localSeedStores } from '~/lib/seedBoard'
import { buildSeedPlan, isNotionStubToken } from '~/lib/seedScenarios'
import type { NextScenario } from '~/lib/nextScenarios'
import { endNotionStub, nextStubTokenFor, startNotionStub } from '~/lib/kandoNextNotionStub'
import { CURRENT_SCHEMA_VERSION, type DataEnvelope } from '~/utils/dataFile/envelope'
import { clearWebviewCopy } from '~/utils/dataFile/resetApp'
import { restoreBlockedBy } from '~/utils/dataFile/restoreAvailability'
import { reloadApp } from '~/utils/reloadApp'

/** Data file content: an envelope holding `stores` (default: the Local seed board of `localSeedStores`). */
export function seedEnvelopeText(deviceId: string, appVersion: string, now: Date = new Date(), stores: Record<string, unknown> = localSeedStores(now)): string {
  const envelope: DataEnvelope = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    writtenAt: now.toISOString(),
    writtenBy: deviceId,
    appVersion,
    stores,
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

export type ReloadTestDataResult = 'reloading' | 'blocked' | 'failed' | 'busy'

/** What a scenario puts into the data file, and whether it runs on the Notion stub. */
export interface ScenarioStores {
  stores: Record<string, unknown>
  notionStub: boolean
  /** The in-app stub's token (`nextStubTokenFor`: the seed token's flags, e.g. `subitems`), null without Notion */
  stubToken: string | null
}

/**
 * The data file stores of `scenario`: its seed plan's persisted stores only (a fresh file: every other store starts
 * empty). The stub token of a Notion scenario is taken out of `notionConfig` (no token in the data file, ADR 007); the
 * app puts it back in memory at start while the stub runs (`plugins/kando-next-tools.client.ts`).
 */
export function scenarioStores(scenario: Pick<NextScenario, 'mode' | 'options'>, now: Date = new Date()): ScenarioStores {
  const { set } = buildSeedPlan(scenario.mode, scenario.options, now)
  const stores: Record<string, unknown> = {}
  let stubToken: string | null = null
  for (const key of PERSISTED_KEYS) {
    if (!(key in set)) continue
    const blob = set[key]
    if (key === 'notionConfig') {
      const config = (blob as { config?: Record<string, unknown> | null }).config
      if (config) {
        const { token, ...rest } = config
        if (isNotionStubToken(token)) stubToken = nextStubTokenFor(token)
        stores[key] = { config: rest }
        continue
      }
    }
    stores[key] = blob
  }
  return { stores, notionStub: stubToken !== null, stubToken }
}

/** A load is running in this page life: a second pick must not take a second `pre-restore` backup. */
let reloading = false

/** Test seam: a fresh page life. */
export function resetReloadState(): void {
  reloading = false
}

/**
 * "Szenario laden" (#1036): replaces the data file with the scenario's stores and reloads onto the board. Refused while
 * the data state blocks replacing the file (conflict, newer schema, folder unavailable), like a restore; runs once per
 * page life. The Notion stub starts (a Notion scenario) or ends (any other) only once the file is replaced.
 */
export async function loadScenario(scenario: Pick<NextScenario, 'mode' | 'options'>, appVersion: string, now: Date = new Date()): Promise<ReloadTestDataResult> {
  if (reloading) return 'busy'
  const backend = getDataBackend()
  if (!backend || restoreBlockedBy(dataState.status) !== null) return 'blocked'
  reloading = true
  const { stores, stubToken } = scenarioStores(scenario, now)
  await backend.flush().catch(() => undefined)
  // Frozen before the replace: a store write landing while Rust swaps the file (a running Jetzt timer, a debounced
  // save) would otherwise put old state into the seed
  freezeWrites()
  try {
    applyDataStatus(await backend.importApply(seedEnvelopeText(dataState.deviceId, appVersion, now, stores)))
  } catch {
    unfreezeWrites()
    reloading = false
    return 'failed'
  }
  if (stubToken) startNotionStub(stubToken)
  else endNotionStub()
  if (typeof localStorage !== 'undefined') clearWebviewCopy(localStorage)
  reloadApp('/tasks')
  return 'reloading'
}

/** "Testdaten neu laden" (#953): the Local seed board, as the scenario of the same name. */
export function reloadTestData(appVersion: string, now: Date = new Date()): Promise<ReloadTestDataResult> {
  return loadScenario({ mode: 'local' }, appVersion, now)
}
