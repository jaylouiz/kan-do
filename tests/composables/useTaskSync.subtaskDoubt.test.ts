/**
 * #1058: a Notion sub task row whose create ended with an unknown outcome (a timeout, a dropped connection, a 5xx) may
 * have made the sub-item. Notion takes no request id, so the task's marker notes the row's doubt
 * (`pendingSync.subtaskCreatesUncertain`) and the next create of that row looks the sub-item up first: found = adopted,
 * never a second one; not found = created once the create can no longer land; a failed lookup = still queued.
 * Sequences through the real `useTaskSync`, store and `NotionSource`; only the `NotionIntegration` instance is replaced.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { TaskStatus } from '~/types/taskStatus'
import type { Subtask, Task } from '~/types/task'
import { setSourceSubtasks } from '~/lib/taskSources'
import { afterTheLandingWait } from '../helpers/landingWait'

const handleErrorMock = vi.fn()
vi.mock('~/composables/useErrorHandler', () => ({
  useErrorHandler: () => ({ handleError: handleErrorMock, handleSuccess: vi.fn() }),
}))
vi.mock('~/store/taskStatistics', () => ({
  useTaskStatisticsStore: () => ({
    recordTaskCompletion: vi.fn(), removeTaskRecord: vi.fn(), updateTaskRecord: vi.fn(), syncExistingDoneTasks: vi.fn(),
  }),
}))
vi.mock('~/composables/useNotionDataSource', () => ({
  useNotionDataSource: () => ({ ensureDataSourceConfigured: vi.fn().mockResolvedValue(true) }),
}))

const notion = {
  updateTask: vi.fn<(task: Task) => Promise<Task>>(),
  createSubItem: vi.fn<(parentId: string, title: string) => Promise<string>>(),
  findLandedSubItem: vi.fn<(parentId: string, title: string, since: number, claimed?: ReadonlySet<string>) => Promise<string | null>>(),
  updateSubItem: vi.fn<(pageId: string, change: { title?: string; done?: boolean }) => Promise<void>>(),
  orderSubItems: vi.fn<(parentId: string, pageIds: readonly string[]) => Promise<void>>(),
  archiveTask: vi.fn<(externalId: string) => Promise<void>>(),
}
const notionConfig = { isConfigured: true, hasDataSourceSelected: true, config: { token: 't', statusMapping: { archive: null as string | null } } }
vi.mock('~/composables/useNotionIntegration', () => ({
  useNotionIntegration: () => ({ isConfigured: { value: true }, createInstance: () => notion }),
}))
vi.mock('~/store/notionConfig', () => ({ useNotionConfigStore: () => notionConfig }))

/* eslint-disable import/first -- order-sensitive: mocks must be registered before the SUT is imported */
import { useTaskSync } from '~/composables/useTaskSync'
import { useTasksStore } from '~/store/tasks'
import { useBoardStore } from '~/store/board'
import { useIntegrationHealthStore } from '~/store/integrationHealth'
/* eslint-enable import/first */

const statusError = (statusCode: number) => Object.assign(new Error(`HTTP ${statusCode}`), { statusCode })

const parent = (overrides: Partial<Task> = {}): Task => ({
  id: 'p1', source: 'notion', externalId: 'page-p1', title: 'Umzug', notes: null, status: TaskStatus.Open, priority: 1,
  timeBoxSeconds: 0, timeSpentSeconds: 0, topicColorCode: null, topic: null, timerId: null, activity: null, ...overrides,
})
const row = (id: string, title: string, externalId?: string): Subtask => ({ id, title, done: false, ...(externalId === undefined ? {} : { externalId }) })
const stored = () => useTasksStore().task('p1')!
const rowsOf = () => (stored().subtasks ?? []).map((entry) => [entry.title, entry.externalId])

/** The next push of the waiting changes, as the sync loop runs it. */
async function retry(): Promise<void> {
  useIntegrationHealthStore().markHealthy('notion')
  await useTaskSync().syncPendingChanges('notion')
}

describe('a Notion sub task create with an unknown outcome (#1058)', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    handleErrorMock.mockReset()
    Object.values(notion).forEach((fn) => fn.mockReset())
    notion.updateTask.mockImplementation(async (task) => ({ ...task }))
    let created = 0
    notion.createSubItem.mockImplementation(async () => `sub-${++created}`)
    notion.findLandedSubItem.mockResolvedValue(null)
    notion.updateSubItem.mockResolvedValue(undefined)
    notion.orderSubItems.mockResolvedValue(undefined)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    setSourceSubtasks('notion', true)
    useBoardStore().setSources({ connected: ['notion'], default: 'notion' })
    useTasksStore().setTasks([parent()])
    useIntegrationHealthStore().recordSuccessfulSync('notion')
  })
  afterEach(() => {
    setSourceSubtasks('notion', false)
    vi.restoreAllMocks()
  })

  it('a row create that answers sends no lookup and leaves no doubt (regression)', async () => {
    await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])
    expect(notion.findLandedSubItem).not.toHaveBeenCalled()
    expect(notion.createSubItem).toHaveBeenCalledTimes(1)
    expect(rowsOf()).toEqual([['Kartons', 'sub-1']])
    expect(stored().pendingSync).toBeUndefined()
  })

  it.each([
    ['a timeout or network error (status 0)', 0],
    ['a gateway error (502)', 502],
  ])('%s notes the row\'s doubt; the sub-item that landed is adopted: one sub-item, one row', async (_name, status) => {
    const before = Date.now()
    notion.createSubItem.mockRejectedValueOnce(statusError(status))
    await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])
    const doubt = stored().pendingSync?.subtaskCreatesUncertain?.s1
    expect(doubt).toEqual({ since: expect.any(Number), at: expect.any(Number), title: 'Kartons' })
    expect(doubt!.since).toBeGreaterThanOrEqual(before)

    notion.findLandedSubItem.mockResolvedValueOnce('sub-landed')
    await retry()

    expect(notion.findLandedSubItem).toHaveBeenCalledWith('page-p1', 'Kartons', doubt!.since, expect.any(Set))
    expect(notion.createSubItem).toHaveBeenCalledTimes(1) // the doubtful first try only
    expect(notion.updateSubItem).not.toHaveBeenCalled() // the title it was sent under is the row's
    expect(rowsOf()).toEqual([['Kartons', 'sub-landed']])
    expect(stored().pendingSync).toBeUndefined()
  })

  it('a refused create (4xx) notes no doubt: the next push creates without a lookup', async () => {
    notion.createSubItem.mockRejectedValueOnce(statusError(400))
    await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])
    expect(stored().pendingSync?.subtaskCreatesUncertain).toBeUndefined()
    await retry()
    expect(notion.findLandedSubItem).not.toHaveBeenCalled()
    expect(rowsOf()).toEqual([['Kartons', 'sub-1']])
  })

  it('a fetch between the lost answer and the push lists the landed sub-item: the list stays, the push adopts it, the next fetch shows it once', async () => {
    const tasksStore = useTasksStore()
    notion.createSubItem.mockRejectedValueOnce(statusError(0))
    await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])

    // Notion made the sub-item; the fetch reads the parent with it as its row and the page as a sub-item, not a card
    tasksStore.mergeTasks('notion', [parent({ subtasks: [row('sub-landed', 'Kartons', 'sub-landed')] })], { fetchStartedAt: Date.now(), pushing: useTaskSync().isPushing })
    expect(rowsOf()).toEqual([['Kartons', undefined]])
    expect(tasksStore.tasks.map((task) => task.id)).toEqual(['p1'])
    expect(stored().pendingSync?.subtaskCreatesUncertain?.s1?.title).toBe('Kartons')

    notion.findLandedSubItem.mockResolvedValueOnce('sub-landed')
    await retry()
    expect(notion.createSubItem).toHaveBeenCalledTimes(1)
    expect(rowsOf()).toEqual([['Kartons', 'sub-landed']])
    expect(stored().pendingSync).toBeUndefined()

    tasksStore.mergeTasks('notion', [parent({ subtasks: [row('sub-landed', 'Kartons', 'sub-landed')] })], { fetchStartedAt: Date.now(), pushing: useTaskSync().isPushing })
    expect(rowsOf()).toEqual([['Kartons', 'sub-landed']])
    expect(stored().subtasks?.[0]?.id).toBe('s1')
  })

  it('nothing found while the create may still land: the push waits quietly; after the wait it creates once', async () => {
    notion.createSubItem.mockRejectedValueOnce(statusError(0))
    await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])
    handleErrorMock.mockReset()

    await retry()
    expect(notion.findLandedSubItem).toHaveBeenCalledTimes(1)
    expect(notion.createSubItem).toHaveBeenCalledTimes(1)
    expect(handleErrorMock).not.toHaveBeenCalled()
    expect(stored().pendingSync?.subtaskCreatesUncertain?.s1).toBeDefined()

    afterTheLandingWait()
    await retry()
    expect(notion.createSubItem).toHaveBeenCalledTimes(2)
    expect(rowsOf()).toEqual([['Kartons', 'sub-1']])
    expect(stored().pendingSync).toBeUndefined()
  })

  it('a second doubtful create keeps the first attempt\'s time and takes the last one\'s time and title', async () => {
    notion.createSubItem.mockRejectedValueOnce(statusError(0))
    await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])
    const first = stored().pendingSync!.subtaskCreatesUncertain!.s1!

    await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons packen')])
    afterTheLandingWait()
    notion.createSubItem.mockRejectedValueOnce(statusError(504))
    await retry()
    const second = stored().pendingSync!.subtaskCreatesUncertain!.s1!
    expect(second.since).toBe(first.since)
    expect(second.at).toBeGreaterThan(first.at!)
    expect(second.title).toBe('Kartons packen')
    // The lookup before the second create asked for the first title
    expect(notion.findLandedSubItem).toHaveBeenLastCalledWith('page-p1', 'Kartons', first.since, expect.any(Set))
  })

  it('a row renamed while its create was in doubt: the landed sub-item is adopted and renamed', async () => {
    notion.createSubItem.mockRejectedValueOnce(statusError(0))
    await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])
    await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons packen')])
    expect(notion.findLandedSubItem).toHaveBeenLastCalledWith('page-p1', 'Kartons', expect.any(Number), expect.any(Set))

    notion.findLandedSubItem.mockResolvedValueOnce('sub-landed')
    await retry()
    expect(notion.updateSubItem).toHaveBeenCalledWith('sub-landed', { title: 'Kartons packen' })
    expect(notion.createSubItem).toHaveBeenCalledTimes(1)
    expect(rowsOf()).toEqual([['Kartons packen', 'sub-landed']])
    expect(stored().pendingSync).toBeUndefined()
  })

  it('a failed lookup creates nothing and keeps the doubt as it was', async () => {
    notion.createSubItem.mockRejectedValueOnce(statusError(0))
    await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])
    const doubt = { ...stored().pendingSync!.subtaskCreatesUncertain!.s1! }

    notion.findLandedSubItem.mockRejectedValueOnce(statusError(0))
    afterTheLandingWait()
    await retry()
    expect(notion.createSubItem).toHaveBeenCalledTimes(1)
    expect(stored().pendingSync?.subtaskCreatesUncertain?.s1).toEqual(doubt)
    expect(rowsOf()).toEqual([['Kartons', undefined]])
  })

  it('a failed rename of the adopted sub-item creates nothing and keeps the doubt', async () => {
    notion.createSubItem.mockRejectedValueOnce(statusError(0))
    await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])
    await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons packen')])
    notion.findLandedSubItem.mockResolvedValue('sub-landed')
    notion.updateSubItem.mockRejectedValueOnce(statusError(502))
    await retry()
    expect(notion.createSubItem).toHaveBeenCalledTimes(1)
    expect(stored().pendingSync?.subtaskCreatesUncertain?.s1?.title).toBe('Kartons')
    expect(rowsOf()).toEqual([['Kartons packen', undefined]])

    await retry()
    expect(rowsOf()).toEqual([['Kartons packen', 'sub-landed']])
    expect(stored().pendingSync).toBeUndefined()
  })

  it('two rows with the same title, both in doubt: each adopts its own sub-item, never the one the other row holds', async () => {
    // Notion holds what each lost create made; the lookup answers the oldest one not claimed, as the query does
    const landed: string[] = []
    notion.createSubItem.mockImplementation(async () => {
      landed.push(`sub-${landed.length + 1}`)
      throw statusError(0)
    })
    notion.findLandedSubItem.mockImplementation(async (_parent, _title, _since, claimed) => landed.find((id) => !claimed?.has(id)) ?? null)
    await useTaskSync().editSubtasks('p1', [row('s1', 'Anrufen'), row('s2', 'Anrufen')])
    // The push stops at the first failure: s1 is in doubt, s2 not sent yet
    expect(Object.keys(stored().pendingSync?.subtaskCreatesUncertain ?? {})).toEqual(['s1'])

    // s1 adopts sub-1; s2's create is lost as well
    await retry()
    expect(rowsOf()).toEqual([['Anrufen', 'sub-1'], ['Anrufen', undefined]])
    expect(Object.keys(stored().pendingSync?.subtaskCreatesUncertain ?? {})).toEqual(['s2'])

    // s2 adopts its own sub-item, never s1's
    await retry()
    expect(notion.findLandedSubItem.mock.calls.at(-1)![3]?.has('sub-1')).toBe(true)
    expect(rowsOf()).toEqual([['Anrufen', 'sub-1'], ['Anrufen', 'sub-2']])
    expect(notion.createSubItem).toHaveBeenCalledTimes(2)
    expect(stored().pendingSync).toBeUndefined()
  })

  it('a sub-item a card already holds is never adopted', async () => {
    useTasksStore().setTasks([parent(), parent({ id: 'c1', externalId: 'page-card', title: 'Kartons', subtasks: undefined })])
    notion.createSubItem.mockRejectedValueOnce(statusError(0))
    await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])
    notion.findLandedSubItem.mockResolvedValueOnce('sub-landed')
    await retry()
    expect(notion.findLandedSubItem.mock.calls[0]![3]?.has('page-card')).toBe(true)
  })

  describe('a row deleted while its create is in doubt (#1065)', () => {
    /** A fetch of the parent as Notion lists it now. */
    const fetchParent = (subtasks?: Subtask[], fetchStartedAt = Date.now()) =>
      useTasksStore().mergeTasks('notion', [parent(subtasks ? { subtasks } : {})], { fetchStartedAt, pushing: useTaskSync().isPushing })

    /** `s1` "Kartons": its create's answer got lost, then the user deleted the row. */
    async function deleteInDoubt(): Promise<void> {
      notion.createSubItem.mockRejectedValueOnce(statusError(0))
      await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])
      expect(stored().pendingSync?.subtaskCreatesUncertain?.s1).toBeDefined()
      handleErrorMock.mockReset()
      await useTaskSync().editSubtasks('p1', [])
    }

    it('the sub-item the lost create made is archived: the row stays gone after the next fetch', async () => {
      notion.findLandedSubItem.mockResolvedValue('sub-landed')
      await deleteInDoubt()

      expect(notion.findLandedSubItem).toHaveBeenCalledWith('page-p1', 'Kartons', expect.any(Number), expect.any(Set))
      expect(notion.archiveTask).toHaveBeenCalledWith('sub-landed')
      expect(notion.createSubItem).toHaveBeenCalledTimes(1)
      expect(stored().pendingSync).toBeUndefined()

      fetchParent()
      expect(stored().subtasks).toBeUndefined()
    })

    it('a fetch landing before the push lists the landed sub-item: the row does not come back, the push archives it', async () => {
      // The push of the delete cannot settle it yet (the lookup fails): the marker stays
      notion.findLandedSubItem.mockRejectedValueOnce(statusError(0))
      await deleteInDoubt()
      expect(notion.archiveTask).not.toHaveBeenCalled()
      expect(stored().pendingSync?.subtaskCreatesUncertain?.s1).toBeDefined()

      fetchParent([row('sub-landed', 'Kartons', 'sub-landed')])
      expect(stored().subtasks).toBeUndefined()

      // A fetch that started before the settle and lands after the marker cleared does not bring it back either
      const startedBefore = Date.now() - 1
      notion.findLandedSubItem.mockResolvedValueOnce('sub-landed')
      await retry()
      expect(notion.archiveTask).toHaveBeenCalledWith('sub-landed')
      expect(stored().pendingSync).toBeUndefined()
      fetchParent([row('sub-landed', 'Kartons', 'sub-landed')], startedBefore)
      expect(stored().subtasks).toBeUndefined()

      fetchParent()
      expect(stored().subtasks).toBeUndefined()
    })

    it('nothing found while the create may still land: the push waits quietly; after the wait the doubt goes, nothing archived', async () => {
      await deleteInDoubt()
      expect(notion.findLandedSubItem).toHaveBeenCalledTimes(1)
      expect(handleErrorMock).not.toHaveBeenCalled()
      expect(stored().pendingSync?.subtaskCreatesUncertain?.s1).toBeDefined()

      afterTheLandingWait()
      await retry()
      expect(notion.archiveTask).not.toHaveBeenCalled()
      expect(stored().pendingSync).toBeUndefined()
    })

    it('a failed archive keeps the doubt and the marker; the next push archives', async () => {
      notion.findLandedSubItem.mockResolvedValue('sub-landed')
      notion.archiveTask.mockRejectedValueOnce(statusError(502))
      await deleteInDoubt()
      expect(stored().pendingSync?.subtaskCreatesUncertain?.s1).toBeDefined()
      expect(stored().pendingSync?.subtaskRequests?.s1).toBeDefined()

      await retry()
      expect(notion.archiveTask).toHaveBeenCalledTimes(2)
      expect(stored().pendingSync).toBeUndefined()
    })

    it('an archive answered 404 (the sub-item is gone already) settles the doubt', async () => {
      notion.findLandedSubItem.mockResolvedValue('sub-landed')
      notion.archiveTask.mockRejectedValueOnce(statusError(404))
      await deleteInDoubt()
      expect(stored().pendingSync).toBeUndefined()
    })

    it('the lookup never hands over a sub-item another row or a card holds', async () => {
      useTasksStore().setTasks([parent({ subtasks: [row('s0', 'Kartons', 'sub-kept')] }), parent({ id: 'c1', externalId: 'page-card', title: 'Kartons', subtasks: undefined })])
      notion.createSubItem.mockRejectedValueOnce(statusError(0))
      await useTaskSync().editSubtasks('p1', [row('s0', 'Kartons', 'sub-kept'), row('s1', 'Kartons')])
      await useTaskSync().editSubtasks('p1', [row('s0', 'Kartons', 'sub-kept')])
      const claimed = notion.findLandedSubItem.mock.calls.at(-1)![3]
      expect(claimed?.has('sub-kept')).toBe(true)
      expect(claimed?.has('page-card')).toBe(true)
    })

    it('a row deleted and brought back before the push is created once: the landed sub-item is adopted, never archived', async () => {
      notion.findLandedSubItem.mockRejectedValueOnce(statusError(0))
      await deleteInDoubt()
      notion.findLandedSubItem.mockResolvedValueOnce('sub-landed')
      await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])
      expect(notion.archiveTask).not.toHaveBeenCalled()
      expect(notion.createSubItem).toHaveBeenCalledTimes(1)
      expect(rowsOf()).toEqual([['Kartons', 'sub-landed']])
      expect(stored().pendingSync).toBeUndefined()
    })

    it('a request id without a doubt (no answer was lost) has nothing to look up: the entry goes', async () => {
      useTasksStore().updateTask('p1', { pendingSync: { since: 1, attempts: 1, lastError: 'x', subtasksHeld: [], subtaskRequests: { s9: 'sub_9_a' } } })
      await retry()
      expect(notion.findLandedSubItem).not.toHaveBeenCalled()
      expect(notion.archiveTask).not.toHaveBeenCalled()
      expect(stored().pendingSync).toBeUndefined()
    })

    it('a row whose create answered is deleted by the normal remove write: no lookup (regression)', async () => {
      await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])
      await useTaskSync().editSubtasks('p1', [])
      expect(notion.findLandedSubItem).not.toHaveBeenCalled()
      expect(notion.archiveTask).toHaveBeenCalledWith('sub-1')
      expect(stored().pendingSync).toBeUndefined()
    })
  })
})
