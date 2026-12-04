/**
 * #1080: moving a Notion task that has sub tasks to Local. Notion leaves a trashed page's sub-item pages open, and while
 * the page is in the trash their parent relation reads empty, so each would come back as a card. The move's origin
 * removal therefore trashes them after the origin page, as a delete does (#1076): doubtful row creates are settled first,
 * while the origin page is live, the row pages are kept off the board from the moment the origin archive goes out, and a
 * retry finds the pages already in the trash done. Sequences through the real `useTaskSync`, store and `NotionSource`;
 * only the `NotionIntegration` instance is replaced.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { TaskStatus } from '~/types/taskStatus'
import type { Subtask, Task } from '~/types/task'
import { setSourceSubtasks } from '~/lib/taskSources'

const handleErrorMock = vi.fn()
vi.mock('~/composables/useErrorHandler', () => ({
  useErrorHandler: () => ({ handleError: handleErrorMock, handleSuccess: vi.fn() }),
}))
const statistics = { recordTaskCompletion: vi.fn(), removeTaskRecord: vi.fn(), updateTaskRecord: vi.fn(), syncExistingDoneTasks: vi.fn(), removeDiscardedTime: vi.fn() }
vi.mock('~/store/taskStatistics', () => ({ useTaskStatisticsStore: () => statistics }))
vi.mock('~/composables/useNotionDataSource', () => ({
  useNotionDataSource: () => ({ ensureDataSourceConfigured: vi.fn().mockResolvedValue(true) }),
}))

const notion = {
  updateTask: vi.fn<(task: Task) => Promise<Task>>(),
  findLandedSubItem: vi.fn<(parentId: string, title: string, since: number, claimed?: ReadonlySet<string>) => Promise<string | null>>(),
  archiveTask: vi.fn<(externalId: string) => Promise<void>>(),
  unarchiveTask: vi.fn<(externalId: string) => Promise<void>>(),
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
import { useTrashStore } from '~/store/trash'
/* eslint-enable import/first */

const T0 = Date.parse('2026-12-04T10:00:00.000Z')
const statusError = (statusCode: number) => Object.assign(new Error(`HTTP ${statusCode}`), { statusCode })
const row = (id: string, title: string, externalId?: string, done = false): Subtask => ({ id, title, done, ...(externalId === undefined ? {} : { externalId }) })

const parent = (overrides: Partial<Task> = {}): Task => ({
  id: 'p1', source: 'notion', externalId: 'page-p1', title: 'Umzug', notes: null, status: TaskStatus.Open, priority: 1,
  timeBoxSeconds: 0, timeSpentSeconds: 0, topicColorCode: null, topic: null, timerId: null, activity: null,
  subtasks: [row('s1', 'Kartons', 'sub-1'), row('s2', 'Ummelden', 'sub-2', true)],
  ...overrides,
})
const page = (id: string, title: string): Task => ({ ...parent({ id, externalId: id, title }), subtasks: undefined })
const archived = () => notion.archiveTask.mock.calls.map(([id]) => id)

describe('moving a Notion task with sub tasks to Local (#1080)', () => {
  let now = T0
  const tasks = () => useTasksStore()
  const trash = () => useTrashStore()

  /** The task on the board, moved to Local (phase 1, nothing sent), its undo window over. */
  const moved = (task: Task = parent()): void => {
    tasks().setTasks([...tasks().tasks, task])
    expect(tasks().reassignSource(task.id, 'local')).not.toBeNull()
  }

  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    handleErrorMock.mockReset()
    Object.values(notion).forEach((fn) => fn.mockReset())
    notion.archiveTask.mockResolvedValue(undefined)
    notion.unarchiveTask.mockResolvedValue(undefined)
    notion.findLandedSubItem.mockResolvedValue(null)
    notion.updateTask.mockImplementation(async (task) => ({ ...task }))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    now = T0
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    setSourceSubtasks('notion', true)
    useBoardStore().setSources({ connected: ['notion'], default: 'notion' })
  })
  afterEach(() => {
    setSourceSubtasks('notion', false)
    vi.restoreAllMocks()
  })

  it('trashes the origin page first, then every sub-item page, open and done; the move commits and the checklist stays', async () => {
    moved()

    await expect(useTaskSync().commitTaskMove('p1')).resolves.toBe('committed')

    expect(archived()).toEqual(['page-p1', 'sub-1', 'sub-2'])
    const task = tasks().task('p1')!
    expect(task.source).toBe('local')
    expect(task.pendingMove).toBeUndefined()
    expect(task.subtasks?.map((entry) => [entry.title, entry.done])).toEqual([['Kartons', false], ['Ummelden', true]])
    expect(handleErrorMock).not.toHaveBeenCalled()
  })

  it('a row removal not yet pushed still holds its page at Notion: that page goes to the trash too', async () => {
    moved(parent({
      subtasks: [row('s1', 'Kartons', 'sub-1')],
      pendingSync: { since: T0, attempts: 0, lastError: null, subtasksHeld: [row('s1', 'Kartons', 'sub-1'), row('s3', 'Weg', 'sub-3')] },
    }))

    await useTaskSync().commitTaskMove('p1')

    expect(archived()).toEqual(['page-p1', 'sub-1', 'sub-3'])
  })

  it('a fetch between the origin archive and the rows, and one after the commit, makes no card of a sub-item page', async () => {
    moved()
    notion.archiveTask.mockImplementation(async (id) => {
      // Notion trashed the origin page: its sub-items read as top pages now
      if (id === 'page-p1') tasks().mergeTasks('notion', [page('sub-1', 'Kartons'), page('sub-2', 'Ummelden'), page('other', 'Andere Karte')])
    })

    await useTaskSync().commitTaskMove('p1')
    expect(tasks().tasks.map((task) => task.externalId ?? task.id)).toEqual(['p1', 'other'])

    // A row Notion refused would still read as a top page later
    tasks().mergeTasks('notion', [page('sub-1', 'Kartons'), page('other', 'Andere Karte')])
    expect(tasks().tasks.map((task) => task.externalId ?? task.id)).toEqual(['p1', 'other'])
  })

  it('undo inside the window sends nothing, the task is back with its rows, and no row page is blocked', async () => {
    tasks().setTasks([parent()])
    const previous = tasks().reassignSource('p1', 'local')!
    tasks().restoreMoveOrigin('p1', previous)

    await useTaskSync().commitPendingMoves()

    expect(notion.archiveTask).not.toHaveBeenCalled()
    expect(tasks().task('p1')).toMatchObject({ source: 'notion', externalId: 'page-p1' })
    expect(tasks().task('p1')?.subtasks?.map((entry) => entry.externalId)).toEqual(['sub-1', 'sub-2'])
    expect(tasks().deletedTaskIds).not.toContain('sub-1')
  })

  it('a task without sub tasks sends one archive, as before', async () => {
    moved(parent({ subtasks: undefined }))
    await useTaskSync().commitTaskMove('p1')
    expect(archived()).toEqual(['page-p1'])
  })

  it('a connection with sub-items off sends one archive, as before', async () => {
    setSourceSubtasks('notion', false)
    moved(parent({ subtasks: undefined, sourceSubItems: [{ externalId: 'sub-1', title: 'Kartons', done: false }] } as Partial<Task>))
    await useTaskSync().commitTaskMove('p1')
    expect(archived()).toEqual(['page-p1'])
  })

  it('a row page a live card holds is not archived and is not blocked (#578)', async () => {
    tasks().setTasks([page('sub-2', 'Ummelden')])
    moved()

    await useTaskSync().commitTaskMove('p1')

    expect(archived()).toEqual(['page-p1', 'sub-1'])
    expect(tasks().deletedTaskIds).not.toContain('sub-2')
    expect(tasks().task('sub-2')).not.toBeNull()
  })

  it('an origin page a live card holds is skipped and keeps its rows', async () => {
    tasks().setTasks([page('page-p1', 'Umzug')])
    moved(parent({ id: 'p1' }))

    await expect(useTaskSync().commitTaskMove('p1')).resolves.toBe('committed')

    expect(notion.archiveTask).not.toHaveBeenCalled()
    expect(tasks().deletedTaskIds).not.toContain('sub-1')
  })

  describe('a commit that stops half-way', () => {
    it.each([
      ['offline (status 0)', 0],
      ['a 429', 429],
      ['a fault of the source (502)', 502],
    ])('a row that fails with %s after the origin is trashed keeps the move queued; the retry finishes the rows', async (_name, status) => {
      moved()
      notion.archiveTask.mockImplementation(async (id) => {
        if (id === 'sub-1') throw statusError(status)
      })

      await expect(useTaskSync().commitTaskMove('p1')).resolves.toBe('queued')
      expect(tasks().task('p1')?.pendingMove).toBeDefined()
      expect(tasks().task('p1')?.source).toBe('local')
      expect(handleErrorMock).not.toHaveBeenCalled()

      // The origin is in the trash already: the adapter takes Notion's second-archive 400 as done (NotionIntegration test)
      notion.archiveTask.mockReset()
      notion.archiveTask.mockResolvedValue(undefined)
      now = T0 + 10 * 60_000
      await useTaskSync().commitPendingMoves()
      expect(archived()).toEqual(['page-p1', 'sub-1', 'sub-2'])
      expect(tasks().task('p1')?.pendingMove).toBeUndefined()
    })

    it('a row Notion refuses for good (403) is left; the other rows go and the move commits', async () => {
      moved()
      notion.archiveTask.mockImplementation(async (id) => {
        if (id === 'sub-1') throw statusError(403)
      })

      await expect(useTaskSync().commitTaskMove('p1')).resolves.toBe('committed')
      expect(archived()).toEqual(['page-p1', 'sub-1', 'sub-2'])
      // Left at Notion as a top page: still no card
      tasks().mergeTasks('notion', [page('sub-1', 'Kartons')])
      expect(tasks().tasks.map((task) => task.id)).toEqual(['p1'])
    })

    it('a row Notion no longer has (404) is done', async () => {
      moved()
      notion.archiveTask.mockImplementation(async (id) => {
        if (id === 'sub-1') throw statusError(404)
      })
      await expect(useTaskSync().commitTaskMove('p1')).resolves.toBe('committed')
      expect(archived()).toEqual(['page-p1', 'sub-1', 'sub-2'])
    })

    it('an origin page Notion refuses archives no row; the move stays queued', async () => {
      moved()
      notion.archiveTask.mockRejectedValueOnce(statusError(403))

      await expect(useTaskSync().commitTaskMove('p1')).resolves.toBe('queued')
      expect(archived()).toEqual(['page-p1'])
      expect(tasks().task('p1')?.pendingMove).toBeDefined()
    })
  })

  describe('an origin row whose create was in doubt when the task moved', () => {
    const withDoubt = () => parent({
      subtasks: [row('s1', 'Kartons', 'sub-1'), row('s9', 'Neu')],
      pendingSync: { since: T0, attempts: 0, lastError: null, subtasksHeld: [row('s1', 'Kartons', 'sub-1')], subtaskCreatesUncertain: { s9: { since: T0 - 60_000, title: 'Neu' } } },
    })

    it('is looked up while the origin is still live, and the sub-item it finds goes before the origin', async () => {
      moved(withDoubt())
      notion.findLandedSubItem.mockResolvedValue('sub-9')

      await expect(useTaskSync().commitTaskMove('p1')).resolves.toBe('committed')

      expect(notion.findLandedSubItem.mock.calls[0]?.[0]).toBe('page-p1')
      expect(archived()).toEqual(['sub-9', 'page-p1', 'sub-1'])
    })

    it('nothing found while the create may still land: the move waits with nothing trashed; after the wait it goes', async () => {
      moved(withDoubt())
      now = T0

      await expect(useTaskSync().commitTaskMove('p1')).resolves.toBe('queued')
      expect(notion.archiveTask).not.toHaveBeenCalled()

      now = T0 + 60 * 60_000
      await expect(useTaskSync().commitTaskMove('p1')).resolves.toBe('committed')
      expect(archived()).toEqual(['page-p1', 'sub-1'])
    })

    it('a failed lookup keeps the move queued with nothing trashed', async () => {
      moved(withDoubt())
      notion.findLandedSubItem.mockRejectedValue(statusError(502))

      await expect(useTaskSync().commitTaskMove('p1')).resolves.toBe('queued')
      expect(notion.archiveTask).not.toHaveBeenCalled()
      expect(tasks().deletedTaskIds).not.toContain('sub-1')
    })

    it('a settled doubt leaves the move and is not looked up again when the commit is retried', async () => {
      moved(withDoubt())
      notion.findLandedSubItem.mockResolvedValue('sub-9')
      notion.archiveTask.mockImplementation(async (id) => {
        if (id === 'sub-1') throw statusError(0)
      })

      await expect(useTaskSync().commitTaskMove('p1')).resolves.toBe('queued')
      expect(tasks().task('p1')?.pendingMove?.fromSubtaskCreatesUncertain).toBeUndefined()

      notion.archiveTask.mockReset()
      notion.archiveTask.mockResolvedValue(undefined)
      await expect(useTaskSync().commitTaskMove('p1')).resolves.toBe('committed')
      expect(notion.findLandedSubItem).toHaveBeenCalledTimes(1)
    })
  })

  describe('deleted while the move was outstanding', () => {
    /** The moved task deleted, its delete window over (the move's origin removal has not run). */
    const deletedAfterMove = (task: Task = parent()): void => {
      moved(task)
      const live = tasks().task(task.id)!
      tasks().addPendingDelete({ taskId: live.id, task: live, carryOver: null, state: 'waiting', requestedAt: now, fromStatus: live.status })
      tasks().removeTask(live.id)
      trash().add({ taskId: live.id, task: live, deletedAt: now, fromStatus: live.status, carryOver: null })
    }

    it('the origin page and its sub-item pages go to the trash; no card on a fetch between them', async () => {
      deletedAfterMove()
      notion.archiveTask.mockImplementation(async (id) => {
        if (id === 'page-p1') tasks().mergeTasks('notion', [page('sub-1', 'Kartons'), page('sub-2', 'Ummelden')])
      })

      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('committed')

      expect(archived()).toEqual(['page-p1', 'sub-1', 'sub-2'])
      expect(tasks().tasks).toEqual([])
    })

    it('a doubtful origin row create is settled before the origin page goes, and leaves the pending delete', async () => {
      deletedAfterMove(parent({
        subtasks: [row('s1', 'Kartons', 'sub-1'), row('s9', 'Neu')],
        pendingSync: { since: T0, attempts: 0, lastError: null, subtasksHeld: [row('s1', 'Kartons', 'sub-1')], subtaskCreatesUncertain: { s9: { since: T0 - 60_000, title: 'Neu' } } },
      }))
      notion.findLandedSubItem.mockResolvedValue('sub-9')

      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('committed')
      expect(archived()).toEqual(['sub-9', 'page-p1', 'sub-1'])
    })

    it('a row that fails for now keeps the delete queued; the restore cancels it locally with the move, whose commit finishes the rows; no card meanwhile', async () => {
      deletedAfterMove()
      notion.archiveTask.mockImplementation(async (id) => {
        if (id === 'sub-1') throw statusError(0)
      })

      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('queued')
      expect(tasks().pendingDeletes['p1']?.sent).not.toBe(true)

      await useTaskSync().restoreTask(trash().entry('p1')!)
      expect(tasks().task('p1')?.pendingMove?.fromExternalId).toBe('page-p1')
      expect(notion.unarchiveTask).not.toHaveBeenCalled()

      // The origin page is in the trash: its rows read as top pages until the move's commit trashes them
      tasks().mergeTasks('notion', [page('sub-1', 'Kartons'), page('sub-2', 'Ummelden')])
      expect(tasks().tasks.map((task) => task.id)).toEqual(['p1'])

      notion.archiveTask.mockReset()
      notion.archiveTask.mockResolvedValue(undefined)
      await expect(useTaskSync().commitTaskMove('p1')).resolves.toBe('committed')
      expect(archived()).toEqual(['page-p1', 'sub-1', 'sub-2'])
      expect(tasks().task('p1')).toMatchObject({ source: 'local' })
    })
  })

  it('a task taken back to its origin after its rows were blocked gets them back as rows (no page stays blocked)', async () => {
    moved()
    tasks().blockDeletedPages(['sub-1', 'sub-2'])

    tasks().restoreMoveOrigin('p1')

    expect(tasks().task('p1')).toMatchObject({ source: 'notion', externalId: 'page-p1' })
    expect(tasks().deletedTaskIds).not.toContain('sub-1')
    expect(tasks().deletedTaskIds).not.toContain('sub-2')
  })
})
