/**
 * #1076: deleting a Notion task that has sub tasks. Notion leaves a trashed parent's sub-item pages open, and while the
 * parent is in the trash their parent relation reads empty, so each would come back as a card. The delete therefore
 * trashes them after the parent (rows whose create is in doubt are settled first, while the parent relation can still be
 * read), and the restore from the trash takes them back after the parent. Sequences through the real `useTaskSync`,
 * store and `NotionSource`; only the `NotionIntegration` instance is replaced.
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

describe('deleting a Notion task with sub tasks (#1076)', () => {
  let now = T0
  const tasks = () => useTasksStore()
  const trash = () => useTrashStore()

  /** What the delete window leaves behind: the task off the board, its pending delete and its trash entry. */
  const deleted = (task: Task, state: 'waiting' | 'queued' = 'waiting'): void => {
    tasks().setTasks([...tasks().tasks, task])
    tasks().addPendingDelete({ taskId: task.id, task, carryOver: null, state, requestedAt: now, fromStatus: task.status })
    tasks().removeTask(task.id)
    trash().add({ taskId: task.id, task, deletedAt: now, fromStatus: task.status, carryOver: null })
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

  it('trashes the parent page first, then every sub-item page, open and done; the delete commits', async () => {
    deleted(parent())

    await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('committed')

    expect(notion.archiveTask.mock.calls.map(([id]) => id)).toEqual(['page-p1', 'sub-1', 'sub-2'])
    expect(tasks().pendingDeletes['p1']).toBeUndefined()
    expect(handleErrorMock).not.toHaveBeenCalled()
  })

  it('a row removal not yet pushed still holds its page at Notion: that page goes to the trash too', async () => {
    const held = parent({
      subtasks: [row('s1', 'Kartons', 'sub-1')],
      pendingSync: { since: T0, attempts: 0, lastError: null, subtasksHeld: [row('s1', 'Kartons', 'sub-1'), row('s3', 'Weg', 'sub-3')] },
    })
    deleted(held)

    await useTaskSync().commitTaskDelete('p1')

    expect(notion.archiveTask.mock.calls.map(([id]) => id)).toEqual(['page-p1', 'sub-1', 'sub-3'])
  })

  it('a fetch while the delete runs and after it makes no card of a sub-item page (its parent relation reads empty)', async () => {
    deleted(parent())
    expect(tasks().deletedTaskIds).toEqual(expect.arrayContaining(['p1', 'page-p1', 'sub-1', 'sub-2']))

    tasks().mergeTasks('notion', [page('sub-1', 'Kartons'), page('sub-2', 'Ummelden'), page('other', 'Andere Karte')])
    expect(tasks().tasks.map((task) => task.externalId)).toEqual(['other'])

    await useTaskSync().commitTaskDelete('p1')
    tasks().mergeTasks('notion', [page('sub-1', 'Kartons'), page('other', 'Andere Karte')])
    expect(tasks().tasks.map((task) => task.externalId)).toEqual(['other'])
  })

  it('a task without sub tasks sends one archive, as before', async () => {
    deleted(parent({ subtasks: undefined }))
    await useTaskSync().commitTaskDelete('p1')
    expect(notion.archiveTask.mock.calls.map(([id]) => id)).toEqual(['page-p1'])
  })

  it('a Local task with sub tasks sends nothing', async () => {
    deleted(parent({ source: 'local', externalId: null }))
    await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('committed')
    expect(notion.archiveTask).not.toHaveBeenCalled()
  })

  it('a row page a live card holds is not archived and leaves the deleted pages (#578)', async () => {
    tasks().setTasks([page('sub-2', 'Ummelden')])
    deleted(parent())

    await useTaskSync().commitTaskDelete('p1')

    expect(notion.archiveTask.mock.calls.map(([id]) => id)).toEqual(['page-p1', 'sub-1'])
    expect(tasks().deletedTaskIds).not.toContain('sub-2')
  })

  describe('a delete that stops half-way', () => {
    it.each([
      ['offline (status 0)', 0],
      ['a 429', 429],
      ['a fault of the source (502)', 502],
    ])('a row that fails with %s after the parent is trashed keeps the delete queued; the task never comes back; the retry finishes the rows', async (_name, status) => {
      deleted(parent())
      notion.archiveTask.mockImplementation(async (id) => {
        if (id === 'sub-1') throw statusError(status)
      })

      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('queued')
      expect(tasks().task('p1')).toBeNull()
      expect(tasks().pendingDeletes['p1']).toMatchObject({ state: 'queued', sent: true })
      expect(trash().entry('p1')).toBeDefined()
      expect(handleErrorMock).not.toHaveBeenCalled()

      // The parent is in the trash already: the adapter takes Notion's second-archive 400 as done (see NotionIntegration test)
      notion.archiveTask.mockReset()
      notion.archiveTask.mockResolvedValue(undefined)
      now = T0 + 10 * 60_000
      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('committed')
      expect(notion.archiveTask.mock.calls.map(([id]) => id)).toEqual(['page-p1', 'sub-1', 'sub-2'])
      expect(tasks().task('p1')).toBeNull()
    })

    it('a row Notion refuses for good (403) is left; the other rows go and the delete commits', async () => {
      deleted(parent())
      notion.archiveTask.mockImplementation(async (id) => {
        if (id === 'sub-1') throw statusError(403)
      })

      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('committed')
      expect(notion.archiveTask.mock.calls.map(([id]) => id)).toEqual(['page-p1', 'sub-1', 'sub-2'])
      expect(tasks().task('p1')).toBeNull()
      expect(handleErrorMock).not.toHaveBeenCalled()
    })

    it('a row Notion no longer has (404) is done', async () => {
      deleted(parent())
      notion.archiveTask.mockImplementation(async (id) => {
        if (id === 'sub-1') throw statusError(404)
      })
      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('committed')
    })

    it('a parent Notion refuses (400) archives no row, brings the task back with its rows and frees their pages', async () => {
      deleted(parent())
      notion.archiveTask.mockRejectedValueOnce(statusError(400))

      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('restored')

      expect(notion.archiveTask.mock.calls.map(([id]) => id)).toEqual(['page-p1'])
      expect(tasks().task('p1')?.subtasks?.map((entry) => entry.externalId)).toEqual(['sub-1', 'sub-2'])
      expect(tasks().deletedTaskIds).not.toEqual(expect.arrayContaining(['sub-1']))
      expect(tasks().deletedTaskIds).not.toContain('sub-2')
    })
  })

  describe('a row whose create is in doubt (#1058, #1065)', () => {
    const withDoubt = () => parent({
      subtasks: [row('s1', 'Kartons', 'sub-1'), row('s4', 'Neu')],
      pendingSync: { since: T0, attempts: 1, lastError: 'timeout', subtaskCreatesUncertain: { s4: { since: T0, at: T0, title: 'Neu' } } },
    })

    it('is looked up while the parent is still live, and the sub-item it finds goes before the parent', async () => {
      deleted(withDoubt())
      notion.findLandedSubItem.mockResolvedValue('landed')

      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('committed')

      expect(notion.findLandedSubItem).toHaveBeenCalledWith('page-p1', 'Neu', T0, expect.any(Set))
      expect(notion.findLandedSubItem.mock.calls[0]![3]!.has('sub-1')).toBe(true)
      expect(notion.archiveTask.mock.calls.map(([id]) => id)).toEqual(['landed', 'page-p1', 'sub-1'])
    })

    it('nothing found while the create may still land: the delete waits with nothing trashed; after the wait it goes', async () => {
      deleted(withDoubt())

      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('queued')
      expect(notion.archiveTask).not.toHaveBeenCalled()
      expect(handleErrorMock).not.toHaveBeenCalled()

      now = T0 + 10 * 60_000
      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('committed')
      expect(notion.archiveTask.mock.calls.map(([id]) => id)).toEqual(['page-p1', 'sub-1'])
    })

    it('a settled doubt is not looked up again when the delete is retried', async () => {
      deleted(withDoubt())
      notion.findLandedSubItem.mockResolvedValue('landed')
      notion.archiveTask.mockImplementation(async (id) => {
        if (id === 'sub-1') throw statusError(0)
      })
      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('queued')
      expect(tasks().pendingDeletes['p1']?.task.pendingSync?.subtaskCreatesUncertain).toBeUndefined()

      notion.findLandedSubItem.mockClear()
      notion.archiveTask.mockReset()
      notion.archiveTask.mockResolvedValue(undefined)
      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('committed')
      expect(notion.findLandedSubItem).not.toHaveBeenCalled()
    })
  })

  describe('restore from the trash', () => {
    it('after the delete reached Notion: the parent comes out of the trash first, then its rows, then the snapshot is written', async () => {
      deleted(parent())
      await useTaskSync().commitTaskDelete('p1')
      const order: string[] = []
      notion.unarchiveTask.mockImplementation(async (id) => { order.push(`unarchive ${id}`) })
      notion.updateTask.mockImplementation(async (task) => { order.push(`write ${task.externalId}`); return { ...task } })

      await useTaskSync().restoreTask(trash().entry('p1')!)

      expect(order).toEqual(['unarchive page-p1', 'unarchive sub-1', 'unarchive sub-2', 'write page-p1'])
      expect(tasks().task('p1')?.subtasks?.map((entry) => [entry.title, entry.done, entry.externalId])).toEqual([
        ['Kartons', false, 'sub-1'], ['Ummelden', true, 'sub-2'],
      ])
      expect(trash().entry('p1')).toBeUndefined()
      expect(tasks().deletedTaskIds).not.toEqual(expect.arrayContaining(['sub-1']))
      // The rows are rows again: a fetch that lists them under the parent makes no card
      tasks().mergeTasks('notion', [parent()])
      expect(tasks().tasks.map((task) => task.externalId)).toEqual(['page-p1'])
    })

    it('a row page Notion no longer has (404) is skipped; the restore goes on', async () => {
      deleted(parent())
      await useTaskSync().commitTaskDelete('p1')
      notion.unarchiveTask.mockImplementation(async (id) => {
        if (id === 'sub-1') throw statusError(404)
      })

      await useTaskSync().restoreTask(trash().entry('p1')!)

      expect(notion.unarchiveTask.mock.calls.map(([id]) => id)).toEqual(['page-p1', 'sub-1', 'sub-2'])
      expect(tasks().task('p1')).not.toBeNull()
    })

    it('a row that fails otherwise rejects the restore: the entry stays in the trash, nothing is created, a retry un-archives again', async () => {
      deleted(parent())
      await useTaskSync().commitTaskDelete('p1')
      notion.unarchiveTask.mockImplementation(async (id) => {
        if (id === 'sub-2') throw statusError(502)
      })

      await expect(useTaskSync().restoreTask(trash().entry('p1')!)).rejects.toThrow()
      expect(trash().entry('p1')).toBeDefined()
      expect(tasks().task('p1')).toBeNull()

      notion.unarchiveTask.mockReset()
      notion.unarchiveTask.mockResolvedValue(undefined)
      await useTaskSync().restoreTask(trash().entry('p1')!)
      expect(notion.unarchiveTask.mock.calls.map(([id]) => id)).toEqual(['page-p1', 'sub-1', 'sub-2'])
      expect(tasks().task('p1')?.subtasks).toHaveLength(2)
    })

    it('the parent page is gone (404): no old row page comes back; the rows are created under the new page (#1072)', async () => {
      deleted(parent())
      await useTaskSync().commitTaskDelete('p1')
      notion.unarchiveTask.mockRejectedValueOnce(statusError(404))
      const createTask = vi.fn(async (draft: Partial<Task>) => ({ ...draft, id: 'page-new', externalId: 'page-new', source: 'notion' }) as Task)
      Object.assign(notion, { createTask })

      await useTaskSync().restoreTask(trash().entry('p1')!)

      expect(notion.unarchiveTask.mock.calls.map(([id]) => id)).toEqual(['page-p1'])
      expect(tasks().task('p1')?.pendingSync?.subtasksHeld).toEqual([])
      delete (notion as Record<string, unknown>).createTask
    })

    it('a queued delete that sent nothing is cancelled locally, as before (offline too)', async () => {
      deleted(parent(), 'queued')

      await useTaskSync().restoreTask(trash().entry('p1')!)

      expect(notion.unarchiveTask).not.toHaveBeenCalled()
      expect(tasks().task('p1')?.subtasks).toHaveLength(2)
      expect(tasks().pendingDeletes['p1']).toBeUndefined()
    })

    it('a queued, sent delete of a task with a move outstanding keeps the move on restore: its origin removal still runs (#1076 review)', async () => {
      const move = { fromSource: 'notion' as const, fromExternalId: 'page-origin', toSource: 'notion' as const }
      deleted(parent({ pendingMove: move }))
      notion.archiveTask.mockImplementation(async (id) => {
        if (id === 'page-origin') throw statusError(0)
      })
      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('queued')
      expect(tasks().pendingDeletes['p1']?.sent).toBe(true)

      await useTaskSync().restoreTask(trash().entry('p1')!)

      expect(notion.unarchiveTask.mock.calls.map(([id]) => id)).toEqual(['page-p1', 'sub-1', 'sub-2'])
      expect(tasks().task('p1')?.pendingMove).toEqual(move)
    })

    it('a removal of only the move origin does not mark the delete sent: its restore cancels locally, as before', async () => {
      const move = { fromSource: 'notion' as const, fromExternalId: 'page-origin', toSource: 'notion' as const }
      deleted(parent({ externalId: null, subtasks: undefined, pendingMove: move }))
      notion.archiveTask.mockRejectedValue(statusError(0))
      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('queued')
      expect(tasks().pendingDeletes['p1']?.sent).toBeUndefined()

      await useTaskSync().restoreTask(trash().entry('p1')!)
      expect(notion.unarchiveTask).not.toHaveBeenCalled()
      expect(tasks().task('p1')?.pendingMove).toEqual(move)
    })

    it('a malformed sent marker (stored data) reads as nothing sent: cancelled locally', async () => {
      deleted(parent(), 'queued')
      tasks().addPendingDelete({ ...tasks().pendingDeletes['p1']!, sent: 'yes' as unknown as true })

      await useTaskSync().restoreTask(trash().entry('p1')!)

      expect(notion.unarchiveTask).not.toHaveBeenCalled()
      expect(tasks().task('p1')).not.toBeNull()
    })

    it('disconnecting Notion while the delete waits frees the row pages with the task (#1076)', () => {
      deleted(parent(), 'queued')
      tasks().disconnectSource('notion')
      expect(tasks().deletedTaskIds).not.toContain('sub-1')
      expect(tasks().deletedTaskIds).not.toContain('sub-2')
    })

    it('a queued delete that already trashed the parent is restored at Notion: parent and rows come back', async () => {
      deleted(parent())
      notion.archiveTask.mockImplementation(async (id) => {
        if (id === 'sub-2') throw statusError(0)
      })
      await expect(useTaskSync().commitTaskDelete('p1')).resolves.toBe('queued')

      await useTaskSync().restoreTask(trash().entry('p1')!)

      expect(notion.unarchiveTask.mock.calls.map(([id]) => id)).toEqual(['page-p1', 'sub-1', 'sub-2'])
      expect(tasks().pendingDeletes['p1']).toBeUndefined()
      expect(tasks().task('p1')?.subtasks).toHaveLength(2)
      // The cancelled delete sends nothing more
      notion.archiveTask.mockClear()
      await useTaskSync().syncPendingChanges('notion')
      expect(notion.archiveTask).not.toHaveBeenCalled()
    })
  })
})
