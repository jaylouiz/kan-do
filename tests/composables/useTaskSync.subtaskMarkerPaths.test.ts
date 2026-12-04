/**
 * #1072: every path that writes a task to a source with sub tasks and then clears its marker sends the checklist changes
 * the marker holds first (`pushSubtasks`), as the normal push does: the archive-status push, the create of a task made
 * while the source was unreachable, the create of a moved task, and the restore of a deleted task. A fetch that lands
 * before the push settled never replaces the pending rows with the source's older list.
 * Sequences through the real `useTaskSync`, store and `NotionSource`; only the `NotionIntegration` instance is replaced.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { flushPromises } from '@vue/test-utils'
import { TaskStatus } from '~/types/taskStatus'
import type { Subtask, Task } from '~/types/task'
import type { TrashEntry } from '~/types/trash'
import { setSourceSubtasks } from '~/lib/taskSources'

const handleErrorMock = vi.fn()
vi.mock('~/composables/useErrorHandler', () => ({
  useErrorHandler: () => ({ handleError: handleErrorMock, handleSuccess: vi.fn() }),
}))
vi.mock('~/store/taskStatistics', () => ({
  useTaskStatisticsStore: () => ({
    recordTaskCompletion: vi.fn(), removeTaskRecord: vi.fn(), updateTaskRecord: vi.fn(), syncExistingDoneTasks: vi.fn(),
    removeDiscardedTime: vi.fn(),
  }),
}))
vi.mock('~/composables/useNotionDataSource', () => ({
  useNotionDataSource: () => ({ ensureDataSourceConfigured: vi.fn().mockResolvedValue(true) }),
}))

const notion = {
  createTask: vi.fn<(task: Partial<Task>) => Promise<Task>>(),
  updateTask: vi.fn<(task: Task) => Promise<Task>>(),
  unarchiveTask: vi.fn<(externalId: string) => Promise<void>>(),
  archiveTask: vi.fn<(externalId: string) => Promise<void>>(),
  createSubItem: vi.fn<(parentId: string, title: string) => Promise<string>>(),
  findLandedSubItem: vi.fn<(parentId: string, title: string, since: number, claimed?: ReadonlySet<string>) => Promise<string | null>>(),
  updateSubItem: vi.fn<(pageId: string, change: { title?: string; done?: boolean }) => Promise<void>>(),
  orderSubItems: vi.fn<(parentId: string, pageIds: readonly string[]) => Promise<void>>(),
}
const notionConfig = { isConfigured: true, hasDataSourceSelected: true, config: { token: 't', statusMapping: { archive: 'Archiviert' as string | null } } }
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
  id: 'p1', source: 'notion', externalId: 'page-p1', title: 'Umzug', notes: null, status: TaskStatus.Done, priority: 1,
  timeBoxSeconds: 0, timeSpentSeconds: 0, topicColorCode: null, topic: null, timerId: null, activity: null, ...overrides,
})
const row = (id: string, title: string, externalId?: string, done = false): Subtask => ({ id, title, done, ...(externalId === undefined ? {} : { externalId }) })
const stored = (id = 'p1') => useTasksStore().task(id)!
const rowsOf = (id = 'p1') => (stored(id).subtasks ?? []).map((entry) => [entry.title, entry.externalId ?? null])

/** A write that answers only when the test says so. */
function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

/** A fetch of `task` as Notion lists it now. */
const fetchFromNotion = (task: Task, fetchStartedAt = Date.now()) =>
  useTasksStore().mergeTasks('notion', [task], { fetchStartedAt, pushing: useTaskSync().isPushing })

/** The next push of the waiting changes, as the sync loop runs it. */
async function retry(): Promise<void> {
  useIntegrationHealthStore().markHealthy('notion')
  await useTaskSync().syncPendingChanges('notion')
}

describe('the marker paths keep and send pending sub task writes (#1072)', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    handleErrorMock.mockReset()
    Object.values(notion).forEach((fn) => fn.mockReset())
    notion.updateTask.mockImplementation(async (task) => ({ ...task }))
    notion.createTask.mockImplementation(async (draft) => ({ ...(draft as Task), id: 'page-new', source: 'notion', externalId: 'page-new' }))
    notion.unarchiveTask.mockResolvedValue(undefined)
    notion.archiveTask.mockResolvedValue(undefined)
    let created = 0
    notion.createSubItem.mockImplementation(async () => `sub-new-${++created}`)
    notion.findLandedSubItem.mockResolvedValue(null)
    notion.updateSubItem.mockResolvedValue(undefined)
    notion.orderSubItems.mockResolvedValue(undefined)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    notionConfig.config.statusMapping.archive = 'Archiviert'
    setSourceSubtasks('notion', true)
    useBoardStore().setSources({ connected: ['notion'], default: 'notion' })
    useIntegrationHealthStore().recordSuccessfulSync('notion')
  })
  afterEach(() => {
    setSourceSubtasks('notion', false)
    vi.restoreAllMocks()
  })

  describe('the archive-status push (syncArchiveStatusForTasks)', () => {
    /** A done task whose rename of `sub-1` and new row "Klebeband" did not reach Notion (the rename failed). */
    async function unsentChecklist(): Promise<void> {
      useTasksStore().setTasks([parent({ subtasks: [row('s1', 'Kartons', 'sub-1')] })])
      notion.updateSubItem.mockRejectedValueOnce(statusError(502))
      await useTaskSync().editSubtasks('p1', [row('s1', 'Kisten', 'sub-1'), row('s2', 'Klebeband')])
      expect(stored().pendingSync?.subtasksHeld).toEqual([row('s1', 'Kartons', 'sub-1')])
      notion.updateSubItem.mockClear()
      notion.updateTask.mockClear()
    }

    it('sends the rename and the new row before the marker clears', async () => {
      await unsentChecklist()

      await useTaskSync().syncArchiveStatusForTasks(['p1'])

      expect(notion.updateTask).toHaveBeenCalledTimes(1)
      expect(notion.updateSubItem).toHaveBeenCalledWith('sub-1', { title: 'Kisten' })
      expect(notion.createSubItem).toHaveBeenCalledWith('page-p1', 'Klebeband')
      expect(rowsOf()).toEqual([['Kisten', 'sub-1'], ['Klebeband', 'sub-new-1']])
      expect(stored().pendingSync).toBeUndefined()
    })

    it('a failure of the sub task step keeps the marker with what is still to send', async () => {
      await unsentChecklist()
      notion.updateSubItem.mockRejectedValueOnce(statusError(502))

      await useTaskSync().syncArchiveStatusForTasks(['p1'])

      expect(notion.updateTask).toHaveBeenCalledTimes(1)
      expect(stored().pendingSync?.subtasksHeld).toEqual([row('s1', 'Kartons', 'sub-1')])
      expect(stored().pendingSync?.lastError).toBe('HTTP 502')

      await retry()
      expect(notion.updateSubItem).toHaveBeenLastCalledWith('sub-1', { title: 'Kisten' })
      expect(stored().pendingSync).toBeUndefined()
    })

    it('settles the create of a row deleted while in doubt (#1065) before the marker clears', async () => {
      useTasksStore().setTasks([parent()])
      notion.createSubItem.mockRejectedValueOnce(statusError(0))
      await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])
      // The delete's push cannot settle the create yet (the lookup fails): the marker keeps the doubt
      notion.findLandedSubItem.mockRejectedValueOnce(statusError(0))
      await useTaskSync().editSubtasks('p1', [])
      expect(stored().pendingSync?.subtaskCreatesUncertain?.s1).toBeDefined()

      notion.findLandedSubItem.mockResolvedValueOnce('sub-landed')
      await useTaskSync().syncArchiveStatusForTasks(['p1'])

      expect(notion.archiveTask).toHaveBeenCalledWith('sub-landed')
      expect(stored().pendingSync).toBeUndefined()
    })

    it('a fetch that lands before the push settled keeps the pending rows; the source\'s list wins only after', async () => {
      await unsentChecklist()
      const rename = deferred()
      notion.updateSubItem.mockReturnValueOnce(rename.promise)
      const startedBefore = Date.now() - 1

      const archive = useTaskSync().syncArchiveStatusForTasks(['p1'])
      await vi.waitFor(() => expect(notion.updateSubItem).toHaveBeenCalled())
      fetchFromNotion(parent({ subtasks: [row('notion-s1', 'Kartons', 'sub-1')] }))
      expect(rowsOf()).toEqual([['Kisten', 'sub-1'], ['Klebeband', null]])

      rename.resolve()
      await archive
      expect(stored().pendingSync).toBeUndefined()
      // Read before the writes: the older list does not win either
      fetchFromNotion(parent({ subtasks: [row('notion-s1', 'Kartons', 'sub-1')] }), startedBefore)
      expect(rowsOf()).toEqual([['Kisten', 'sub-1'], ['Klebeband', 'sub-new-1']])
    })

    it('waits for a push of the task in flight: the sub-item is created once', async () => {
      useTasksStore().setTasks([parent()])
      const create = deferred<string>()
      notion.createSubItem.mockReturnValueOnce(create.promise)

      const edit = useTaskSync().editSubtasks('p1', [row('s1', 'Kartons')])
      await vi.waitFor(() => expect(notion.createSubItem).toHaveBeenCalledTimes(1))
      const archive = useTaskSync().syncArchiveStatusForTasks(['p1'])
      await flushPromises()
      create.resolve('sub-1')
      await Promise.all([edit, archive])

      expect(notion.createSubItem).toHaveBeenCalledTimes(1)
      expect(rowsOf()).toEqual([['Kartons', 'sub-1']])
      expect(stored().pendingSync).toBeUndefined()
    })

    it('a source fault stops the loop and leaves the other tasks with their marker (regression)', async () => {
      useTasksStore().setTasks([parent(), parent({ id: 'p2', externalId: 'page-p2' })])
      notion.updateTask.mockRejectedValueOnce(Object.assign(new Error('Failed to fetch'), { statusCode: 0 }))

      await useTaskSync().syncArchiveStatusForTasks(['p1', 'p2'])

      expect(notion.updateTask).toHaveBeenCalledTimes(1)
      expect(stored('p1').pendingSync).toBeDefined()
      expect(stored('p2').pendingSync).toBeDefined()
    })
  })

  describe('the create of a task made while Notion was unreachable (pushTask)', () => {
    /** A task whose create was refused for now (a 403: nothing made), with a row added before the create went through. */
    async function uncreatedWithRow(): Promise<void> {
      useTasksStore().setTasks([parent({ id: 'n1', externalId: null, status: TaskStatus.Open })])
      notion.createTask.mockRejectedValueOnce(statusError(403))
      await useTaskSync().editSubtasks('n1', [row('s1', 'Kartons')])
      expect(stored('n1').externalId).toBeNull()
      expect(stored('n1').pendingSync?.subtasksHeld).toEqual([])
    }

    it('creates the rows under the new page before the marker clears', async () => {
      await uncreatedWithRow()

      await retry()

      expect(notion.createTask).toHaveBeenCalledTimes(2)
      expect(notion.createSubItem).toHaveBeenCalledWith('page-new', 'Kartons')
      expect(rowsOf('n1')).toEqual([['Kartons', 'sub-new-1']])
      expect(stored('n1').pendingSync).toBeUndefined()
    })

    it('a failed row create keeps the marker; the next push updates the page and sends the row, no second page', async () => {
      await uncreatedWithRow()
      notion.createSubItem.mockRejectedValueOnce(statusError(400))

      await retry()
      expect(stored('n1').externalId).toBe('page-new')
      expect(stored('n1').pendingSync?.subtasksHeld).toEqual([])
      expect(stored('n1').pendingSync?.createUncertain).toBeUndefined()

      await retry()
      expect(notion.createTask).toHaveBeenCalledTimes(2)
      expect(notion.updateTask).toHaveBeenCalled()
      expect(rowsOf('n1')).toEqual([['Kartons', 'sub-new-1']])
      expect(stored('n1').pendingSync).toBeUndefined()
    })

    it('a fetch that lands between the create and the row create keeps the row', async () => {
      await uncreatedWithRow()
      const create = deferred<string>()
      notion.createSubItem.mockReturnValueOnce(create.promise)

      const push = retry()
      await vi.waitFor(() => expect(notion.createSubItem).toHaveBeenCalled())
      fetchFromNotion(parent({ id: 'page-new', externalId: 'page-new', status: TaskStatus.Open }))
      expect(useTasksStore().tasks.filter((task) => task.externalId === 'page-new')).toHaveLength(1)
      expect(rowsOf('n1')).toEqual([['Kartons', null]])

      create.resolve('sub-1')
      await push
      expect(rowsOf('n1')).toEqual([['Kartons', 'sub-1']])
      expect(stored('n1').pendingSync).toBeUndefined()
    })
  })

  describe('the create of a moved task (createMovedTask)', () => {
    beforeEach(() => {
      useTasksStore().setTasks([{ ...parent({ id: 'a', source: 'local', externalId: null, status: TaskStatus.Open }), subtasks: [row('s1', 'Kartons'), row('s2', 'Klebeband', undefined, true)] }])
      expect(useTasksStore().reassignSource('a', 'notion')).not.toBeNull()
    })

    it('creates every row as a sub-item of the new page before the marker clears', async () => {
      expect(stored('a').pendingSync?.subtasksHeld).toEqual([])

      expect(await useTaskSync().commitTaskMove('a')).toBe('committed')

      expect(notion.createTask).toHaveBeenCalledTimes(1)
      expect(notion.createSubItem.mock.calls).toEqual([['page-new', 'Kartons'], ['page-new', 'Klebeband']])
      expect(notion.updateSubItem).toHaveBeenCalledWith('sub-new-2', { done: true })
      expect(rowsOf('a')).toEqual([['Kartons', 'sub-new-1'], ['Klebeband', 'sub-new-2']])
      expect(stored('a').pendingSync).toBeUndefined()
      expect(stored('a').pendingMove).toBeUndefined()
    })

    it('a failed row create keeps the marker; the next push sends the rest', async () => {
      notion.createSubItem.mockRejectedValueOnce(statusError(400))

      await useTaskSync().commitTaskMove('a')
      expect(stored('a').externalId).toBe('page-new')
      expect(stored('a').pendingSync?.subtasksHeld).toEqual([])

      await retry()
      expect(notion.createTask).toHaveBeenCalledTimes(1)
      expect(rowsOf('a')).toEqual([['Kartons', 'sub-new-1'], ['Klebeband', 'sub-new-2']])
      expect(stored('a').pendingSync).toBeUndefined()
    })

    it.each([
      ['a sub task tick (editSubtasks)', () => useTaskSync().editSubtasks('a', [row('s1', 'Kartons', undefined, true), row('s2', 'Klebeband', undefined, true)])],
      ['a flush of the waiting changes (syncPendingChanges)', () => retry()],
      ['the archive push (syncArchiveStatusForTasks)', () => useTaskSync().syncArchiveStatusForTasks(['a'])],
    ])('%s while the move sends its rows waits for the move: each sub-item is created once', async (_name, concurrent) => {
      const create = deferred<string>()
      notion.createSubItem.mockReturnValueOnce(create.promise)

      const move = useTaskSync().commitTaskMove('a')
      await vi.waitFor(() => expect(notion.createSubItem).toHaveBeenCalledTimes(1))
      const other = concurrent()
      await flushPromises()
      expect(notion.createSubItem).toHaveBeenCalledTimes(1)

      create.resolve('sub-1')
      await Promise.all([move, other])
      expect(notion.createSubItem).toHaveBeenCalledTimes(2) // Kartons and Klebeband, once each
      expect(rowsOf('a')).toEqual([['Kartons', 'sub-1'], ['Klebeband', 'sub-new-1']])
      expect(stored('a').pendingSync).toBeUndefined()
    })

    it('a fetch that lands between the page create and the row creates keeps the rows', async () => {
      const create = deferred<string>()
      notion.createSubItem.mockReturnValueOnce(create.promise)

      const move = useTaskSync().commitTaskMove('a')
      await vi.waitFor(() => expect(notion.createSubItem).toHaveBeenCalled())
      fetchFromNotion(parent({ id: 'page-new', externalId: 'page-new', status: TaskStatus.Open }))
      expect(rowsOf('a')).toEqual([['Kartons', null], ['Klebeband', null]])

      create.resolve('sub-1')
      await move
      expect(rowsOf('a')).toEqual([['Kartons', 'sub-1'], ['Klebeband', 'sub-new-1']])
      expect(stored('a').pendingSync).toBeUndefined()
    })
  })

  describe('the way back of a move (#1074)', () => {
    /** Phase 1 of a move to `target` and its open undo window, as `useTaskMove` does them; returns the Undo. */
    function moveWithUndo(target: 'local' | 'todoist'): () => void {
      const previous = useTasksStore().reassignSource('p1', target)
      expect(previous).not.toBeNull()
      useTasksStore().holdMove('p1')
      return () => {
        useTasksStore().releaseMove('p1')
        useTasksStore().restoreMoveOrigin('p1', previous!)
      }
    }
    const edit = () => useTaskSync().editSubtasks('p1', [row('s1', 'Kisten', 'sub-1'), row('s2', 'Klebeband'), row('s3', 'Folie', 'sub-3', true)])

    beforeEach(() => {
      useTasksStore().setTasks([parent({ status: TaskStatus.Open, subtasks: [row('s1', 'Kartons', 'sub-1'), row('s3', 'Folie', 'sub-3'), row('s4', 'Schnur', 'sub-4')] })])
    })

    it.each(['local', 'todoist'] as const)('a sub task edit inside the undo window of a move to %s reaches the origin after Undo', async (target) => {
      const undo = moveWithUndo(target)
      await edit()
      undo()
      expect(stored()).toMatchObject({ source: 'notion', externalId: 'page-p1' })
      expect(stored().pendingSync?.subtasksHeld).toEqual([row('s1', 'Kartons', 'sub-1'), row('s3', 'Folie', 'sub-3'), row('s4', 'Schnur', 'sub-4')])

      await retry()
      expect(notion.updateSubItem).toHaveBeenCalledWith('sub-1', { title: 'Kisten' })
      expect(notion.updateSubItem).toHaveBeenCalledWith('sub-3', { done: true })
      expect(notion.archiveTask).toHaveBeenCalledWith('sub-4')
      expect(notion.createSubItem).toHaveBeenCalledWith('page-p1', 'Klebeband')
      expect(rowsOf()).toEqual([['Kisten', 'sub-1'], ['Klebeband', 'sub-new-1'], ['Folie', 'sub-3']])
      expect(stored().pendingSync).toBeUndefined()
    })

    it('a record the origin marker held before the move stays: what was unsent then and the window\'s edit both go', async () => {
      notion.archiveTask.mockRejectedValueOnce(statusError(502))
      await useTaskSync().editSubtasks('p1', [row('s1', 'Kartons', 'sub-1'), row('s3', 'Folie', 'sub-3')])
      expect(stored().pendingSync?.subtasksHeld).toEqual([row('s1', 'Kartons', 'sub-1'), row('s3', 'Folie', 'sub-3'), row('s4', 'Schnur', 'sub-4')])
      notion.archiveTask.mockClear()

      const undo = moveWithUndo('local')
      await useTaskSync().editSubtasks('p1', [row('s1', 'Kisten', 'sub-1'), row('s3', 'Folie', 'sub-3')])
      undo()

      await retry()
      expect(notion.archiveTask).toHaveBeenCalledWith('sub-4')
      expect(notion.updateSubItem).toHaveBeenCalledWith('sub-1', { title: 'Kisten' })
      expect(rowsOf()).toEqual([['Kisten', 'sub-1'], ['Folie', 'sub-3']])
      expect(stored().pendingSync).toBeUndefined()
    })

    it('an Undo without a sub task edit sends no sub task write (regression)', async () => {
      const undo = moveWithUndo('local')
      await useTaskSync().editTask('p1', { title: 'Umzug planen' })
      undo()

      await retry()
      expect(notion.updateTask).toHaveBeenCalled()
      expect(notion.updateSubItem).not.toHaveBeenCalled()
      expect(notion.createSubItem).not.toHaveBeenCalled()
      expect(stored().pendingSync).toBeUndefined()
    })
  })

  describe('the restore of a deleted task (restoreTask)', () => {
    const entryOf = (task: Task): TrashEntry => ({ taskId: task.id, task, deletedAt: Date.now() - 1000, fromStatus: task.status, carryOver: null })
    /** A task deleted at Notion while its rename of `sub-1` and its new row had not gone out. */
    const deletedWithUnsent = (): Task => parent({
      status: TaskStatus.Open,
      subtasks: [row('s1', 'Kisten', 'sub-1'), row('s2', 'Klebeband')],
      pendingSync: { since: 1, attempts: 1, lastError: 'HTTP 502', upstreamDone: false, subtasksHeld: [row('s1', 'Kartons', 'sub-1')] },
    })

    it('un-archives the page and sends the checklist changes that were still unsent', async () => {
      await useTaskSync().restoreTask(entryOf(deletedWithUnsent()))
      await vi.waitFor(() => expect(stored().pendingSync).toBeUndefined())

      expect(notion.unarchiveTask).toHaveBeenCalledWith('page-p1')
      expect(notion.updateSubItem).toHaveBeenCalledWith('sub-1', { title: 'Kisten' })
      expect(notion.createSubItem).toHaveBeenCalledWith('page-p1', 'Klebeband')
      expect(rowsOf()).toEqual([['Kisten', 'sub-1'], ['Klebeband', 'sub-new-1']])
    })

    it('keeps the request ids and doubts of the snapshot: a lost create of a deleted row is settled', async () => {
      const task = parent({
        status: TaskStatus.Open,
        pendingSync: { since: 1, attempts: 1, lastError: 'x', upstreamDone: false, subtasksHeld: [], subtaskCreatesUncertain: { s9: { since: 5, at: 5, title: 'Kartons' } } },
      })
      notion.findLandedSubItem.mockResolvedValueOnce('sub-landed')

      await useTaskSync().restoreTask(entryOf(task))
      await vi.waitFor(() => expect(stored().pendingSync).toBeUndefined())

      expect(notion.findLandedSubItem).toHaveBeenCalledWith('page-p1', 'Kartons', 5, expect.any(Set))
      expect(notion.archiveTask).toHaveBeenCalledWith('sub-landed')
    })

    it('a page Notion makes anew holds none of the rows: every row is created under it', async () => {
      notion.unarchiveTask.mockRejectedValueOnce(statusError(404))
      const task = parent({ status: TaskStatus.Open, subtasks: [row('s1', 'Kartons', 'sub-1')] })

      await useTaskSync().restoreTask(entryOf(task))
      await vi.waitFor(() => expect(stored().pendingSync).toBeUndefined())

      expect(stored().externalId).toBe('page-new')
      expect(notion.createSubItem).toHaveBeenCalledWith('page-new', 'Kartons')
      expect(rowsOf()).toEqual([['Kartons', 'sub-new-1']])
    })

    it('a snapshot without a sub task record on the same page gets no marker and no sub task write (regression)', async () => {
      const task = parent({ status: TaskStatus.Open, subtasks: [row('s1', 'Kartons', 'sub-1')] })

      await useTaskSync().restoreTask(entryOf(task))
      await flushPromises()

      expect(stored().pendingSync).toBeUndefined()
      expect(notion.createSubItem).not.toHaveBeenCalled()
      expect(notion.updateSubItem).not.toHaveBeenCalled()
    })

    it('a fetch that lands before the follow-up push settled keeps the pending rows', async () => {
      const rename = deferred()
      notion.updateSubItem.mockReturnValueOnce(rename.promise)

      await useTaskSync().restoreTask(entryOf(deletedWithUnsent()))
      await vi.waitFor(() => expect(notion.updateSubItem).toHaveBeenCalled())
      fetchFromNotion(parent({ status: TaskStatus.Open, subtasks: [row('notion-s1', 'Kartons', 'sub-1')] }))
      expect(rowsOf()).toEqual([['Kisten', 'sub-1'], ['Klebeband', null]])

      rename.resolve()
      await vi.waitFor(() => expect(stored().pendingSync).toBeUndefined())
      expect(rowsOf()).toEqual([['Kisten', 'sub-1'], ['Klebeband', 'sub-new-1']])
    })
  })
})
