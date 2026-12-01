import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appStorage, initDataStorage, isWritesFrozen, resetDataStorage } from '~/lib/dataStorage'
import { reloadTestData, resetReloadState, seedEnvelopeText, seedFirstStart } from '~/lib/kandoNext'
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
