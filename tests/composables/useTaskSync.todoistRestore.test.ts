/**
 * #1029: a Todoist restore whose create reached Todoist but whose answer was lost. Sequences through the real
 * `useTaskSync`, `TodoistSource` and `TodoistIntegration`; only the SDK is replaced, by a model of what Todoist holds
 * that runs a Sync command `uuid` once (a repeat answers with the task it created first and creates nothing, verified
 * live in #1028). The retry sends the request id the trash entry kept, so Todoist ends with one task: after a reload,
 * after a fetch that already showed the task, and after the user deleted that copy meanwhile.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createPersistedState } from 'pinia-plugin-persistedstate'
import { createApp } from 'vue'

vi.mock('~/composables/useErrorHandler', () => ({
  useErrorHandler: () => ({ handleError: vi.fn(), handleSuccess: vi.fn() }),
}))
vi.mock('~/store/taskStatistics', () => ({
  useTaskStatisticsStore: () => ({
    recordTaskCompletion: vi.fn(), removeTaskRecord: vi.fn(), updateTaskRecord: vi.fn(), setCompletionDate: vi.fn(() => true),
    syncExistingDoneTasks: vi.fn(), removeDiscardedTime: vi.fn(),
  }),
}))

// What Todoist holds, by id; `commandsRun`: the Sync command uuids Todoist has run and the task each one made
interface Held { content: string; checked: boolean; deleted: boolean }
const todoist = new Map<string, Held>()
const commandsRun = new Map<string, string>()
const sentUuids: string[] = []
const sdkCalls: string[] = []
let created = 0
// `lostAnswers`: how many of the next creates that make a task reach Todoist with their answer lost
let lostAnswers = 0
vi.mock('@todoist/sdk', () => ({
  TodoistApi: vi.fn().mockImplementation(function () {
    return {
      getProjects: async () => ({ results: [] }),
      sync: async (request: { commands: { type: string; uuid: string; tempId: string; args: { content: string; parentId?: string } }[] }) => {
        const [command] = request.commands
        if (request.commands.length !== 1 || command?.type !== 'item_add' || command.args.parentId !== undefined) throw new Error('unexpected sync request')
        sentUuids.push(command.uuid)
        let id = commandsRun.get(command.uuid)
        if (id === undefined) {
          id = `td-${++created}`
          commandsRun.set(command.uuid, id)
          todoist.set(id, { content: command.args.content, checked: false, deleted: false })
          if (lostAnswers > 0) {
            lostAnswers -= 1
            throw new Error('Failed to fetch')
          }
        }
        return { syncStatus: { [command.uuid]: 'ok' }, tempIdMapping: { [command.tempId]: id } }
      },
      getTask: async (id: string) => {
        sdkCalls.push(`get:${id}`)
        const held = todoist.get(id)
        if (!held || held.deleted) throw Object.assign(new Error('Task not found'), { httpStatusCode: 404 })
        return { id, isDeleted: false }
      },
      closeTask: async (id: string) => { sdkCalls.push(`close:${id}`); todoist.get(id)!.checked = true; return true },
      deleteTask: async (id: string) => { sdkCalls.push(`delete:${id}`); todoist.get(id)!.deleted = true; return true },
    }
  }),
}))

/* eslint-disable import/first -- order-sensitive: mocks must be registered before the SUT is imported */
import { useTaskSync } from '~/composables/useTaskSync'
import { useTasksStore } from '~/store/tasks'
import { useBoardStore } from '~/store/board'
import { useTrashStore } from '~/store/trash'
import { TaskStatus } from '~/types/taskStatus'
import type { Task } from '~/types/task'
/* eslint-enable import/first */

const T = 1_700_000_000_000

function freshPinia(): void {
  const pinia = createPinia()
  pinia.use(createPersistedState({ storage: localStorage }))
  createApp({}).use(pinia)
  setActivePinia(pinia)
  useBoardStore().setSources({ connected: ['todoist'], default: 'local' })
  useBoardStore().boardConfig.todoistApiToken = 'token'
}

const todoistTask = (id: string, overrides: Partial<Task> = {}): Task => ({
  id, source: 'todoist', externalId: id, title: 'Anruf', notes: null, status: TaskStatus.Open, priority: 2, timeBoxSeconds: null,
  timeSpentSeconds: 0, topic: null, topicColorCode: null, timerId: null, activity: null, createdAt: new Date('2026-01-01T00:00:00Z'), ...overrides,
})

/** The task as a Todoist fetch delivers it (`mapTodoistTaskArrayToTaskArray`: no creation time). */
const fetched = (id: string): Task => {
  const { createdAt: _none, ...task } = todoistTask(id)
  return task
}

/** The delete flow's end state: the task is in the trash and Todoist deleted it for good. */
function trashed(task: Task): void {
  useTasksStore().setTasks([task])
  useTasksStore().removeTask(task.id)
  useTrashStore().add({ taskId: task.id, task, deletedAt: T - 1000, fromStatus: task.status, carryOver: null })
}

const live = () => [...todoist].filter(([, held]) => !held.deleted).map(([id, held]) => [id, held.content, held.checked])
const cards = () => useTasksStore().tasks.map((task) => [task.id, task.externalId])

describe('Todoist restore after a lost answer (#1029)', () => {
  beforeEach(() => {
    localStorage.clear()
    todoist.clear()
    commandsRun.clear()
    sentUuids.length = 0
    sdkCalls.length = 0
    created = 0
    lostAnswers = 0
    vi.spyOn(Date, 'now').mockReturnValue(T)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    freshPinia()
  })
  afterEach(() => vi.restoreAllMocks())

  it('the retry sends the same request id: Todoist holds one task, the board one card, the entry is gone', async () => {
    trashed(todoistTask('td-old'))
    lostAnswers = 1
    await expect(useTaskSync().restoreTask(useTrashStore().entry('td-old')!)).rejects.toThrow()
    expect(live()).toEqual([['td-1', 'Anruf', false]])
    expect(cards()).toEqual([])
    expect(useTrashStore().entry('td-old')?.restoreRequestId).toBe(sentUuids[0])

    await useTaskSync().restoreTask(useTrashStore().entry('td-old')!)

    expect(sentUuids).toEqual([sentUuids[0], sentUuids[0]])
    expect(live()).toEqual([['td-1', 'Anruf', false]])
    expect(cards()).toEqual([['td-old', 'td-1']])
    expect(useTrashStore().entry('td-old')).toBeUndefined()
    // The retry was in doubt: the task the id maps to was confirmed
    expect(sdkCalls).toEqual(['get:td-1'])
  })

  it('the same after a reload between the lost answer and the retry', async () => {
    trashed(todoistTask('td-old'))
    lostAnswers = 1
    await expect(useTaskSync().restoreTask(useTrashStore().entry('td-old')!)).rejects.toThrow()
    const first = sentUuids[0]
    await Promise.resolve()
    expect(JSON.parse(localStorage.getItem('trash-store')!).entries[0].restoreRequestId).toBe(first)

    freshPinia()
    expect(useTrashStore().entry('td-old')?.restoreRequestId).toBe(first)
    await useTaskSync().restoreTask(useTrashStore().entry('td-old')!)

    expect(sentUuids).toEqual([first, first])
    expect(live()).toEqual([['td-1', 'Anruf', false]])
    expect(cards()).toEqual([['td-old', 'td-1']])
  })

  it('a fetch between the lost answer and the retry shows the task; after the retry one card is left, the restored one', async () => {
    trashed(todoistTask('td-old'))
    lostAnswers = 1
    await expect(useTaskSync().restoreTask(useTrashStore().entry('td-old')!)).rejects.toThrow()
    useTasksStore().mergeTasks('todoist', [fetched('td-1')], { fetchStartedAt: T, pushing: useTaskSync().isPushing })
    expect(cards()).toEqual([['td-1', 'td-1']])

    await useTaskSync().restoreTask(useTrashStore().entry('td-old')!)

    expect(live()).toEqual([['td-1', 'Anruf', false]])
    expect(cards()).toEqual([['td-old', 'td-1']])
    // The next fetch lists the task once
    useTasksStore().mergeTasks('todoist', [fetched('td-1')], { fetchStartedAt: T + 1, pushing: useTaskSync().isPushing })
    expect(cards()).toEqual([['td-old', 'td-1']])
  })

  it('the copy that landed was deleted meanwhile: the retry creates the task once more and comes back on it', async () => {
    trashed(todoistTask('td-old'))
    lostAnswers = 1
    await expect(useTaskSync().restoreTask(useTrashStore().entry('td-old')!)).rejects.toThrow()
    todoist.get('td-1')!.deleted = true

    await useTaskSync().restoreTask(useTrashStore().entry('td-old')!)

    expect(live()).toEqual([['td-2', 'Anruf', false]])
    expect(cards()).toEqual([['td-old', 'td-2']])
    expect(sdkCalls).toEqual(['get:td-1', 'get:td-2'])
    expect(useTrashStore().entry('td-old')).toBeUndefined()
  })

  it('a lost answer on that second create too: the next retry walks the same ids and still makes no copy', async () => {
    trashed(todoistTask('td-old'))
    lostAnswers = 1
    await expect(useTaskSync().restoreTask(useTrashStore().entry('td-old')!)).rejects.toThrow()
    todoist.get('td-1')!.deleted = true
    lostAnswers = 1
    await expect(useTaskSync().restoreTask(useTrashStore().entry('td-old')!)).rejects.toThrow()
    expect(live()).toEqual([['td-2', 'Anruf', false]])

    await useTaskSync().restoreTask(useTrashStore().entry('td-old')!)

    expect(live()).toEqual([['td-2', 'Anruf', false]])
    expect(cards()).toEqual([['td-old', 'td-2']])
  })

  it('a done task comes back done: created once, closed once', async () => {
    trashed(todoistTask('td-old', { status: TaskStatus.Done }))
    lostAnswers = 1
    await expect(useTaskSync().restoreTask(useTrashStore().entry('td-old')!)).rejects.toThrow()

    await useTaskSync().restoreTask(useTrashStore().entry('td-old')!)

    expect(live()).toEqual([['td-1', 'Anruf', true]])
    expect(sdkCalls.filter((call) => call.startsWith('close:'))).toEqual(['close:td-1'])
    expect(useTasksStore().task('td-old')).toMatchObject({ externalId: 'td-1', status: TaskStatus.Done })
  })

  it('a restore that never reached Todoist (offline) changes nothing; the next one creates the task once', async () => {
    trashed(todoistTask('td-old'))
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true })
    try {
      await expect(useTaskSync().restoreTask(useTrashStore().entry('td-old')!)).rejects.toThrow('offline')
    } finally {
      Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
    }
    expect(sentUuids).toEqual([])
    await useTaskSync().restoreTask(useTrashStore().entry('td-old')!)
    expect(live()).toEqual([['td-1', 'Anruf', false]])
    expect(sdkCalls).toEqual([])
  })
})
