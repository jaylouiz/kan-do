import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appStorage, initDataStorage, isWritesFrozen, resetDataStorage, PERSISTED_KEYS } from '~/lib/dataStorage'
import { loadScenario, reloadTestData, resetReloadState, scenarioStores, seedEnvelopeText, seedFirstStart } from '~/lib/kandoNext'
import { activeStubToken, NEXT_STUB_TOKEN, NEXT_SUBITEMS_STUB_TOKEN, startNotionStub } from '~/lib/kandoNextNotionStub'
import { NEXT_SCENARIOS, nextScenario, scenarioSeedQuery, scenarioToolsEnabled } from '~/lib/nextScenarios'
import de from '~/i18n/locales/de.json'
import en from '~/i18n/locales/en.json'
import { localSeedStores, localSeedTasks, seedBoardStore } from '~/lib/seedBoard'
import { CURRENT_SCHEMA_VERSION, isDataEnvelope } from '~/utils/dataFile/envelope'
import { createFakeDataBackend } from '../helpers/fakeDataBackend'

const events: string[] = []
vi.mock('~/utils/reloadApp', () => ({ reloadApp: (path?: string) => { events.push(`reload:${path ?? ''}`) } }))

const NOW = new Date('2026-12-01T10:00:00.000Z')
const envelope = (stores: Record<string, unknown>) => ({
  schemaVersion: CURRENT_SCHEMA_VERSION,
  writtenAt: '2026-11-30T00:00:00.000Z',
  writtenBy: 'device-1',
  appVersion: '0.24.0',
  stores,
})

beforeEach(() => {
  events.length = 0
  resetReloadState()
  localStorage.clear()
  resetDataStorage()
})
afterEach(() => resetDataStorage())

describe('the Local seed board (lib/seedBoard)', () => {
  it('fills all four columns with one task in Jetzt (the WIP limit) and stamps every task Local', () => {
    const stores = localSeedStores(NOW) as Record<string, { columns?: { taskOrder: string[] }[], tasks?: { source: string, externalId: unknown }[], boardConfig?: unknown }>
    const columns = stores['board-store']!.columns!
    expect(columns.map(column => column.taskOrder.length)).toEqual([2, 1, 1, 2])
    expect(stores['board-store']!.boardConfig).toEqual({ sources: { connected: [], default: 'local' } })
    expect(stores['tasks-store']!.tasks!.every(task => task.source === 'local' && task.externalId === null)).toBe(true)
    expect(stores['settings-store']).toEqual({ focusEnabled: false })
  })

  it('orders a column by the list it is given', () => {
    const tasks = localSeedTasks(NOW).reverse()
    expect(seedBoardStore('local', tasks).columns[3]!.taskOrder).toEqual(['seed-done-2', 'seed-done-1'])
  })
})

describe('seedEnvelopeText', () => {
  it('is a valid data file envelope that holds the seed stores', () => {
    const parsed = JSON.parse(seedEnvelopeText('device-9', '0.24.0', NOW)) as unknown
    expect(isDataEnvelope(parsed)).toBe(true)
    expect(parsed).toMatchObject({ writtenBy: 'device-9', appVersion: '0.24.0', writtenAt: NOW.toISOString() })
    expect((parsed as { stores: unknown }).stores).toEqual(localSeedStores(NOW))
  })
})

describe('seedFirstStart (#953: Kan-do Next opens on the seed board)', () => {
  it('seeds an empty data file before any store hydrates', async () => {
    const backend = createFakeDataBackend({ needsInit: true })
    await initDataStorage({ backend })
    expect(await seedFirstStart(NOW)).toBe(true)
    expect(backend.sets['board-store']).toEqual(localSeedStores(NOW)['board-store'])
    expect(JSON.parse(appStorage.getItem('tasks-store') as string).tasks).toHaveLength(6)
  })

  it('leaves a data file with data alone: a later start keeps what the user changed', async () => {
    const backend = createFakeDataBackend({ envelope: envelope({ 'tasks-store': { tasks: [{ id: 'mine' }] } }) })
    await initDataStorage({ backend })
    expect(await seedFirstStart(NOW)).toBe(false)
    expect(backend.calls).not.toContain('set:board-store')
    expect(JSON.parse(appStorage.getItem('tasks-store') as string)).toEqual({ tasks: [{ id: 'mine' }] })
  })

  it('does nothing without a desktop data file', async () => {
    expect(await seedFirstStart(NOW)).toBe(false)
  })
})

describe('reloadTestData (menu "Testdaten neu laden")', () => {
  it('replaces the data file with the seed, freezes writes and reloads onto the board', async () => {
    const backend = createFakeDataBackend({ envelope: envelope({ 'tasks-store': { tasks: [{ id: 'mine' }] } }) })
    await initDataStorage({ backend })
    expect(await reloadTestData('0.24.0', NOW)).toBe('reloading')
    expect(backend.calls).toContain('importApply')
    expect(JSON.parse(backend.imported as string).stores).toEqual(localSeedStores(NOW))
    expect(isWritesFrozen()).toBe(true)
    expect(events).toEqual(['reload:/tasks'])
  })

  it('a second run after the reload puts the seed back again', async () => {
    const backend = createFakeDataBackend({ envelope: envelope({}) })
    await initDataStorage({ backend })
    await reloadTestData('0.24.0', NOW)
    resetDataStorage() // the reload: a fresh page life
    resetReloadState()
    await initDataStorage({ backend })
    expect(await reloadTestData('0.24.0', NOW)).toBe('reloading')
    expect(backend.calls.filter(call => call === 'importApply')).toHaveLength(2)
  })

  it('drops a store write that lands while the file is being replaced (writes are frozen before the replace)', async () => {
    const backend = createFakeDataBackend({ envelope: envelope({ 'tasks-store': { tasks: [{ id: 'mine' }] } }) })
    await initDataStorage({ backend })
    const importApply = backend.importApply.bind(backend)
    backend.importApply = async (contents: string) => {
      appStorage.setItem('tasks-store', JSON.stringify({ tasks: [{ id: 'late timer write' }] }))
      return importApply(contents)
    }
    expect(await reloadTestData('0.24.0', NOW)).toBe('reloading')
    expect(JSON.stringify(backend.sets)).not.toContain('late timer write')
  })

  it('runs once for a double click', async () => {
    const backend = createFakeDataBackend({ envelope: envelope({}) })
    await initDataStorage({ backend })
    const [first, second] = await Promise.all([reloadTestData('0.24.0', NOW), reloadTestData('0.24.0', NOW)])
    expect([first, second]).toEqual(['reloading', 'busy'])
    expect(backend.calls.filter(call => call === 'importApply')).toHaveLength(1)
  })

  it('keeps everything when the mandatory backup fails', async () => {
    const backend = createFakeDataBackend({ envelope: envelope({ 'tasks-store': { tasks: [{ id: 'mine' }] } }), failBackup: true })
    await initDataStorage({ backend })
    expect(await reloadTestData('0.24.0', NOW)).toBe('failed')
    expect(isWritesFrozen()).toBe(false) // unfrozen again: the old state stays and keeps saving
    expect(events).toEqual([])
  })

  it('is refused while the data state blocks a replace (conflict)', async () => {
    const backend = createFakeDataBackend({ status: 'conflict', envelope: envelope({}) })
    await initDataStorage({ backend })
    expect(await reloadTestData('0.24.0', NOW)).toBe('blocked')
    expect(backend.calls).not.toContain('importApply')
  })

  it('is refused without a desktop data file', async () => {
    expect(await reloadTestData('0.24.0', NOW)).toBe('blocked')
  })
})

describe('Kan-do Next scenarios (#1036, "Szenario laden")', () => {
  it('a scenario puts only persisted stores into the data file, and never a token', () => {
    for (const scenario of NEXT_SCENARIOS) {
      const { stores } = scenarioStores(scenario, NOW)
      expect(Object.keys(stores).every(key => (PERSISTED_KEYS as readonly string[]).includes(key))).toBe(true)
      expect(JSON.stringify(stores)).not.toContain('notion_test_stub')
    }
  })

  it('a Notion scenario runs on the stub; its config keeps the database and mapping', () => {
    const { stores, notionStub } = scenarioStores(nextScenario('notion')!, NOW)
    expect(notionStub).toBe(true)
    expect((stores.notionConfig as { config: Record<string, unknown> }).config).toMatchObject({ databaseId: 'db-123', dataSourceId: 'ds-123' })
    expect((stores.notionConfig as { config: Record<string, unknown> }).config).not.toHaveProperty('token')
    expect(scenarioStores(nextScenario('local')!, NOW).notionStub).toBe(false)
  })

  it('the Notion scenario with sub-items (#949) runs on the sub-items stub; the plain one on the plain stub', async () => {
    expect(scenarioStores(nextScenario('notion')!, NOW).stubToken).toBe(NEXT_STUB_TOKEN)
    expect(scenarioStores(nextScenario('notionSubItems')!, NOW).stubToken).toBe(NEXT_SUBITEMS_STUB_TOKEN)
    expect(scenarioStores(nextScenario('local')!, NOW).stubToken).toBeNull()
    const backend = createFakeDataBackend({ envelope: envelope({}) })
    await initDataStorage({ backend })
    expect(await loadScenario(nextScenario('notionSubItems')!, '0.24.0', NOW)).toBe('reloading')
    expect(activeStubToken()).toBe(NEXT_SUBITEMS_STUB_TOKEN)
  })

  it('loading the Notion scenario replaces the file, then starts the stub and reloads onto the board', async () => {
    const backend = createFakeDataBackend({ envelope: envelope({ 'tasks-store': { tasks: [{ id: 'mine' }] } }) })
    await initDataStorage({ backend })
    expect(await loadScenario(nextScenario('mixed')!, '0.24.0', NOW)).toBe('reloading')
    const written = JSON.parse(backend.imported as string).stores
    expect(written['tasks-store'].tasks.map((task: { id: string }) => task.id)).toContain('page-1')
    expect(activeStubToken()).toBe(NEXT_STUB_TOKEN)
    expect(events).toEqual(['reload:/tasks'])
  })

  it('loading a scenario without Notion ends a running stub (the next start uses the Keychain token)', async () => {
    startNotionStub()
    const backend = createFakeDataBackend({ envelope: envelope({}) })
    await initDataStorage({ backend })
    expect(await loadScenario(nextScenario('dayClose')!, '0.24.0', NOW)).toBe('reloading')
    expect(activeStubToken()).toBeNull()
  })

  it('a failed or refused load leaves the stub as it was', async () => {
    startNotionStub()
    const failing = createFakeDataBackend({ envelope: envelope({}), failBackup: true })
    await initDataStorage({ backend: failing })
    expect(await loadScenario(nextScenario('local')!, '0.24.0', NOW)).toBe('failed')
    expect(activeStubToken()).toBe(NEXT_STUB_TOKEN)
    resetDataStorage()
    const blocked = createFakeDataBackend({ status: 'conflict', envelope: envelope({}) })
    await initDataStorage({ backend: blocked })
    expect(await loadScenario(nextScenario('local')!, '0.24.0', NOW)).toBe('blocked')
    expect(activeStubToken()).toBe(NEXT_STUB_TOKEN)
  })

  it('a pick repeated while loading (Enter held on the confirm row) loads once', async () => {
    const backend = createFakeDataBackend({ envelope: envelope({}) })
    await initDataStorage({ backend })
    const results = await Promise.all([loadScenario(nextScenario('demo')!, '0.24.0', NOW), loadScenario(nextScenario('demo')!, '0.24.0', NOW)])
    expect(results).toEqual(['reloading', 'busy'])
    expect(backend.calls.filter(call => call === 'importApply')).toHaveLength(1)
  })

  it('the gate: the Next build, and nuxt dev in a browser; never tauri dev, production or the web instance', () => {
    expect(scenarioToolsEnabled({ kandoNext: true, dev: false, tauri: true })).toBe(true)
    expect(scenarioToolsEnabled({ kandoNext: false, dev: true, tauri: false })).toBe(true)
    expect(scenarioToolsEnabled({ kandoNext: false, dev: true, tauri: true })).toBe(false)
    expect(scenarioToolsEnabled({ kandoNext: false, dev: false, tauri: true })).toBe(false)
    expect(scenarioToolsEnabled({ kandoNext: false, dev: false, tauri: false })).toBe(false)
  })

  it('a scenario on nuxt dev is its ?seed= URL', () => {
    expect(scenarioSeedQuery(nextScenario('localSubtasks')!)).toBe('seed=local&subtasks=1')
    expect(scenarioSeedQuery(nextScenario('dayCloseAllDone')!)).toBe('seed=dayclose&alldone=1')
    expect(scenarioSeedQuery(nextScenario('notion')!)).toBe('seed=notion')
    expect(scenarioSeedQuery(nextScenario('notionSubItems')!)).toBe('seed=notion&subitems=1')
  })

  it('every scenario has a label and a description in German and English', () => {
    for (const locale of [de, en] as Array<{ kandoNext: { scenarios: Record<string, { label?: string, description?: string }> } }>) {
      for (const scenario of NEXT_SCENARIOS) {
        expect(locale.kandoNext.scenarios[scenario.id]?.label).toBeTruthy()
        expect(locale.kandoNext.scenarios[scenario.id]?.description).toBeTruthy()
      }
    }
  })
})
