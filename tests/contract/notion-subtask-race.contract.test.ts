// @vitest-environment node
/**
 * #1083 against real Notion: the real `useTaskSync`, tasks store and `NotionSource` on a sandbox database with a sub-item
 * relation. A sub task create is sent to Notion, and while that request is on its way (the real request, started) the
 * task is moved to Local, deleted or archived; then the move or the delete commits. The rows of
 * `tests/composables/useTaskSync.subtaskPairs.test.ts` that the in-memory Notion stands in for, checked once on the API:
 * after a fetch neither the parent nor the new sub-item is a card, and the sub-item is in Notion's trash (move, delete) or
 * under the archived parent (archive).
 * Opt-in (network): NOTION_SANDBOX=1 npx vitest run tests/contract (`npm run test:contract`). Setup: docs/testing/notion-sandbox.md.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, toNodeListener } from 'h3'
import supertest from 'supertest'
import { setActivePinia, createPinia } from 'pinia'
import { loadNotionSandboxCredentials, notionSandboxConfig } from '~/server/utils/notionSandbox'
import type { SandboxDatabase } from '~/server/utils/notionSandbox'
import { NotionIntegration, resetStatusTypeCache } from '~/integrations/NotionIntegration'
import { TaskStatus } from '~/types/taskStatus'
import type { Task } from '~/types/task'
import { setSourceSubtasks } from '~/lib/taskSources'
import { proxyFetch } from './helpers/proxyFetch'
import { sandboxClient, teardownSandbox } from '~/scripts/notion-sandbox.mts'
import { createSeededSandbox } from './helpers/seededSandbox'

vi.setConfig({ testTimeout: 180_000, hookTimeout: 300_000 })

vi.mock('~/composables/useErrorHandler', () => ({
  useErrorHandler: () => ({ handleError: (error: unknown) => { throw error }, handleSuccess: () => {} }),
}))
vi.mock('~/store/taskStatistics', () => ({
  useTaskStatisticsStore: () => ({ recordTaskCompletion: vi.fn(), removeTaskRecord: vi.fn(), updateTaskRecord: vi.fn(), syncExistingDoneTasks: vi.fn(), removeDiscardedTime: vi.fn() }),
}))
vi.mock('~/composables/useNotionDataSource', () => ({
  useNotionDataSource: () => ({ ensureDataSourceConfigured: async () => true }),
}))

/** What the app's Notion composables hand out: the sandbox integration, its `createSubItem` signalling once it is sent. */
const live = { instance: null as NotionIntegration | null, archive: null as string | null }
let sent: (() => void) | null = null
/** The page the last create of a sub-item made (the answer the app may route elsewhere). */
let made: string | null = null
vi.mock('~/composables/useNotionIntegration', () => ({
  useNotionIntegration: () => ({ isConfigured: { value: true }, createInstance: () => live.instance }),
}))
vi.mock('~/store/notionConfig', () => ({
  useNotionConfigStore: () => ({ hasDataSourceSelected: true, config: { statusMapping: { archive: live.archive } }, setNotPlannedLimited: () => {}, setSubItemRelation: () => {}, setSubItemRows: () => {} }),
}))

/* eslint-disable import/first -- order-sensitive: mocks must be registered before the SUT is imported */
import { useTaskSync } from '~/composables/useTaskSync'
import { useTasksStore } from '~/store/tasks'
import { useBoardStore } from '~/store/board'
import { useTrashStore } from '~/store/trash'
import { mapHelpers } from '~/utils/mapHelpers'
/* eslint-enable import/first */

const creds = loadNotionSandboxCredentials()
const enabled = process.env.NOTION_SANDBOX === '1' && creds !== null

const buildProxyApp = async (): Promise<ReturnType<typeof supertest>> => {
  const app = createApp()
  for (const route of ['database.get', 'data-sources.get', 'query-data-source.post', 'create-task.post', 'update-task', 'pages', 'archive-page.post', 'unarchive-page.post']) {
    app.use(`/api/notion/${route.replace(/\.(post|get)$/, '')}`, (await import(`~/server/api/notion/${route}.ts`)).default)
  }
  return supertest(toNodeListener(app))
}

describe.skipIf(!enabled)('a sub task create on its way while its task leaves the page, against the sandbox (#1083)', () => {
  const label = `contract-race-${Date.now().toString(36)}`
  const notion = sandboxClient(creds?.token ?? '')
  let db: SandboxDatabase
  let config: ReturnType<typeof notionSandboxConfig>
  const integration = (): NotionIntegration => new NotionIntegration(
    config.token, config.databaseId, { ...config.propertyMapping, subtasks: 'Sub-item' }, config.statusMapping, config.priorityMapping, config.dataSourceId,
  )
  const tasks = () => useTasksStore()
  const sync = () => useTaskSync()
  const inTrash = async (pageId: string): Promise<boolean> => {
    const page = await notion.pages.retrieve({ page_id: pageId }) as unknown as { in_trash?: boolean; archived?: boolean }
    return page.in_trash === true || page.archived === true
  }
  const fetchBoard = async (): Promise<Task[]> => {
    resetStatusTypeCache()
    const fetched = await integration().fetchActiveBoardTasks()
    tasks().mergeTasks('notion', fetched, { fetchStartedAt: Date.now(), pushing: sync().isPushing })
    return fetched
  }

  beforeAll(async () => {
    db = await createSeededSandbox(notion, creds!.parentPageId, label, 'select', 'board')
    await notion.dataSources.update({
      data_source_id: db.dataSourceId,
      properties: { 'Sub-item': { relation: { data_source_id: db.dataSourceId, type: 'dual_property', dual_property: {} } } } as never,
    })
    const source = await notion.dataSources.retrieve({ data_source_id: db.dataSourceId }) as unknown as { properties: Record<string, { relation?: { dual_property?: { synced_property_name?: string } } }> }
    const other = source.properties['Sub-item']?.relation?.dual_property?.synced_property_name
    await notion.dataSources.update({ data_source_id: db.dataSourceId, properties: { [other!]: { name: 'Parent item' } } as never })
    vi.stubGlobal('fetch', proxyFetch(await buildProxyApp()))
    resetStatusTypeCache()
    config = notionSandboxConfig(creds!.token, db)
  })

  afterAll(async () => {
    vi.unstubAllGlobals()
    setSourceSubtasks('notion', false)
    if (creds) await teardownSandbox(notion, creds.parentPageId, label)
  })

  beforeEach(() => {
    setActivePinia(createPinia())
    setSourceSubtasks('notion', true)
    useBoardStore().setSources({ connected: ['notion'], default: 'notion' })
    live.archive = null
    const instance = integration()
    const createSubItem = instance.createSubItem.bind(instance)
    instance.createSubItem = (parentId: string, title: string) => {
      const request = createSubItem(parentId, title)
      sent?.()
      return request.then((pageId) => { made = pageId; return pageId })
    }
    live.instance = instance
    made = null
  })

  /** A parent with one sub-item in Notion, on the board as kan-do fetched it; then a row added, its create on its way. */
  const raceFrom = async (title: string): Promise<{ parentPage: string; taskId: string; push: Promise<boolean> }> => {
    const setup = integration()
    const parentPage = (await setup.createTask({ title, status: TaskStatus.Open })).id
    await setup.createSubItem(parentPage, 'Kartons')
    await fetchBoard()
    const taskId = tasks().tasks.find((task) => task.externalId === parentPage)!.id
    const onItsWay = new Promise<void>((resolve) => { sent = resolve })
    const rows = tasks().task(taskId)!.subtasks ?? []
    const push = sync().editSubtasks(taskId, [...rows, { id: 'row-neu', title: 'Neu', done: false }])
    await onItsWay
    sent = null
    return { parentPage, taskId, push }
  }

  /** The page Notion made for the row added in the race. */
  const newSubItem = async (): Promise<string | null> => made

  it('moved to Local while the create is on its way: the move commits, the new sub-item is in the trash and no card', async () => {
    const { parentPage, taskId, push } = await raceFrom('Umzug verschoben')
    expect(tasks().reassignSource(taskId, 'local')).not.toBeNull()
    await push
    // A late answer lands on the move's record, not on the Local task's row
    expect(tasks().task(taskId)?.subtasks?.find((row) => row.id === 'row-neu')?.externalId).toBeUndefined()
    await expect(sync().commitTaskMove(taskId)).resolves.toBe('committed')

    const neu = await newSubItem()
    expect(neu).not.toBeNull()
    expect(await inTrash(neu!)).toBe(true)
    expect(await inTrash(parentPage)).toBe(true)
    const fetched = (await fetchBoard()).map((task) => task.externalId)
    expect(fetched).not.toContain(neu)
    expect(tasks().tasks.filter((task) => task.title === 'Neu' || task.title === 'Kartons')).toEqual([])
    expect(tasks().task(taskId)?.subtasks?.map((row) => row.title)).toEqual(['Kartons', 'Neu'])
  })

  it('deleted while the create is on its way: the delete commits, parent and new sub-item are in the trash and no card', async () => {
    const { parentPage, taskId, push } = await raceFrom('Umzug gelöscht')
    const task = tasks().task(taskId)!
    tasks().addPendingDelete({ taskId, task: { ...task }, carryOver: null, state: 'waiting', requestedAt: Date.now(), fromStatus: task.status })
    tasks().removeTask(taskId)
    await push
    useTrashStore().add({ taskId, task: mapHelpers.get(tasks().pendingDeletes, taskId)!.task, deletedAt: Date.now(), fromStatus: task.status, carryOver: null })
    await expect(sync().commitTaskDelete(taskId)).resolves.toBe('committed')

    const neu = await newSubItem()
    expect(neu).not.toBeNull()
    expect(await inTrash(neu!)).toBe(true)
    expect(await inTrash(parentPage)).toBe(true)
    const fetched = (await fetchBoard()).map((entry) => entry.externalId)
    expect(fetched).not.toContain(neu)
    expect(tasks().tasks.filter((entry) => ['Neu', 'Kartons', 'Umzug gelöscht'].includes(entry.title))).toEqual([])
  })

  it('archived while the create is on its way: the new sub-item stays under the archived parent and is no card', async () => {
    live.archive = config.statusMapping.archive ?? null
    expect(live.archive).toBeTruthy()
    const { taskId, push } = await raceFrom('Umzug archiviert')
    tasks().archiveTasks([taskId])
    const archived = sync().syncArchiveStatusForTasks([taskId])
    await push
    await archived

    const neu = await newSubItem()
    expect(neu).not.toBeNull()
    expect(await inTrash(neu!)).toBe(false)
    const fetched = (await fetchBoard()).map((entry) => entry.externalId)
    expect(fetched).not.toContain(neu)
  })
})
