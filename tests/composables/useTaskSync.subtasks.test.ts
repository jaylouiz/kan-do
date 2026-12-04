/**
 * #940: sub tasks through `useTaskSync.editSubtasks`, the one writer. A Local list lives in the store only; a source
 * without the capability has none; a Todoist list is written as child tasks, one write at a time, resumable after a
 * failure (the marker's `subtasksHeld` is the record of what Todoist holds). Sequences through the real adapter and
 * integration; only the SDK is replaced and records the requests that went through.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { sourceOf } from '../helpers/taskSource'

vi.mock('~/composables/useErrorHandler', () => ({
  useErrorHandler: () => ({ handleError: vi.fn(), handleSuccess: vi.fn() }),
}))
vi.mock('~/store/taskStatistics', () => ({
  useTaskStatisticsStore: () => ({
    recordTaskCompletion: vi.fn(), removeTaskRecord: vi.fn(), updateTaskRecord: vi.fn(), setCompletionDate: vi.fn(() => true),
    syncExistingDoneTasks: vi.fn(), removeDiscardedTime: vi.fn(),
  }),
}))

// While `unreachable`, every request fails like a lost connection; `failing` makes one named request fail once
// (the name up to its second colon, e.g. `add:Zwei`), `gone` makes every request for an id answer "not found".
const sdkCalls: string[] = []
const requestIds: string[] = []
let unreachable = false
let created = 0
const failing = new Set<string>()
const gone = new Set<string>()
// `lost` makes one create reach Todoist (it creates the child) and the answer get lost; `refused` makes Todoist refuse
// one create (an error in `sync_status`, nothing created). `commandsRun`: the Sync command uuids Todoist has run
const lost = new Set<string>()
const refused = new Set<string>()
const commandsRun = new Map<string, { tempId: string; id: string }>()
// What Todoist holds of the tasks a test registers (`todoistHolds`): a close closes the task and every open child (a
// recurring task stays open with its next date and its children are reset), a reopen reopens the task and its
// ancestors. Ids not registered are not modelled
interface Held { parentId?: string; checked: boolean; recurring?: boolean }
const todoistState = new Map<string, Held>()
const childrenOf = (id: string) => [...todoistState].filter(([, entry]) => entry.parentId === id).map(([childId]) => childId)
function modelClose(id: string): void {
  const entry = todoistState.get(id)
  if (!entry) return
  const descendants = (of: string): string[] => childrenOf(of).flatMap((child) => [child, ...descendants(child)])
  if (entry.recurring) {
    for (const child of descendants(id)) todoistState.get(child)!.checked = false
    return
  }
  entry.checked = true
  for (const child of descendants(id)) todoistState.get(child)!.checked = true
}
function modelReopen(id: string): void {
  let current = todoistState.get(id)
  while (current) {
    current.checked = false
    current = current.parentId !== undefined ? todoistState.get(current.parentId) : undefined
  }
}
vi.mock('@todoist/sdk', () => ({
  TodoistApi: vi.fn().mockImplementation(function () {
    const guard = (call: string, id?: string) => {
      if (unreachable) throw new Error('Failed to fetch')
      if (failing.delete(call)) throw new Error('HTTP 500')
      if (id !== undefined && gone.has(id)) throw Object.assign(new Error('Not found'), { httpStatusCode: 404 })
      sdkCalls.push(call)
    }
    return {
      closeTask: async (id: string) => { guard(`close:${id}`, id); modelClose(id); return true },
      reopenTask: async (id: string) => { guard(`reopen:${id}`, id); modelReopen(id); return true },
      deleteTask: async (id: string) => { guard(`delete:${id}`, id); return true },
      updateTask: async (id: string, args: { content?: string; order?: number }) => {
        guard(`update:${id}:${args.content !== undefined ? `title=${args.content}` : `order=${args.order}`}`, id)
        return { id }
      },
      getProjects: async () => ({ results: [] }),
      // A sub task create is one Sync API `item_add` (#1028). Todoist runs a command `uuid` once: a repeat answers with
      // the id it created first (keyed by the same `tempId`) and creates nothing
      sync: async (request: { commands: { type: string; uuid: string; tempId: string; args: { content: string; parentId?: string; childOrder?: number } }[] }) => {
        const [command] = request.commands
        if (request.commands.length !== 1 || command?.type !== 'item_add') throw new Error('unexpected sync request')
        const { args, uuid, tempId } = command
        guard(`add:${args.content}:parent=${args.parentId}:order=${args.childOrder}`)
        requestIds.push(uuid)
        if (refused.delete(`add:${args.content}`)) {
          const status = { error: 'Item not found', error_code: 22, http_code: 404 }
          throw Object.assign(new Error('Item not found'), { httpStatusCode: 404, syncStatus: { [uuid]: status }, tempIdMapping: {} })
        }
        const seen = commandsRun.get(uuid)
        if (seen) return { syncStatus: { [uuid]: 'ok' }, tempIdMapping: seen.tempId === tempId ? { [tempId]: seen.id } : {} }
        const id = `td-${++created}`
        commandsRun.set(uuid, { tempId, id })
        if (args.parentId !== undefined && todoistState.has(args.parentId)) todoistState.set(id, { parentId: args.parentId, checked: false })
        // The create went through; only its answer is lost
        if (lost.delete(`add:${args.content}`)) throw new Error('Failed to fetch')
        return { syncStatus: { [uuid]: 'ok' }, tempIdMapping: { [tempId]: id } }
      },
    }
  }),
}))

/* eslint-disable import/first -- order-sensitive: mocks must be registered before the SUT is imported */
import { useTaskSync } from '~/composables/useTaskSync'
import { useSubtasks } from '~/composables/useSubtasks'
import { useTasksStore } from '~/store/tasks'
import { useBoardStore } from '~/store/board'
import { TaskStatus } from '~/types/taskStatus'
import type { Subtask, Task } from '~/types/task'
import type { SourceId } from '~/types/taskSource'
/* eslint-enable import/first */

const task = (id: string, source: SourceId, overrides: Partial<Task> = {}): Task => ({
  id, ...sourceOf(id, source), title: id, notes: null, status: TaskStatus.Open, priority: 1, timeBoxSeconds: 0, timeSpentSeconds: 0,
  topicColorCode: null, topic: null, timerId: null, activity: null, createdAt: new Date('2026-01-01T00:00:00Z'), ...overrides,
})
const row = (id: string, title: string, done = false, externalId?: string): Subtask =>
  ({ id, title, done, ...(externalId === undefined ? {} : { externalId }) })
const stored = (id: string) => useTasksStore().task(id)!
const rowsOf = (id: string) => (stored(id).subtasks ?? []).map((entry) => [entry.title, entry.done, entry.externalId])

/** Waits until the pushes of the task have settled (`void`-started pushes are not awaited by their caller). */
async function settled(taskId: string): Promise<void> {
  await vi.waitFor(() => expect(useTaskSync().isPushing(taskId)).toBe(false))
}

describe('sub tasks through useTaskSync (#940)', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    sdkCalls.length = 0
    requestIds.length = 0
    created = 0
    unreachable = false
    failing.clear()
    gone.clear()
    lost.clear()
    refused.clear()
    commandsRun.clear()
    todoistState.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    useBoardStore().setSources({ connected: ['todoist', 'notion'], default: 'local' })
    useBoardStore().boardConfig.todoistApiToken = 'token'
  })
  afterEach(() => vi.restoreAllMocks())

  describe('Local', () => {
    it('stores the list on the task: no marker, no request', async () => {
      useTasksStore().addTask(task('a', 'local'))
      expect(await useTaskSync().editSubtasks('a', [row('s1', 'Eins'), row('s2', 'Zwei', true)])).toBe(true)
      expect(rowsOf('a')).toEqual([['Eins', false, undefined], ['Zwei', true, undefined]])
      expect(stored('a').pendingSync).toBeUndefined()
      expect(sdkCalls).toEqual([])
    })

    it('an emptied list leaves no list behind (nothing is stored for it)', async () => {
      useTasksStore().addTask(task('a', 'local', { subtasks: [row('s1', 'Eins')] }))
      await useTaskSync().editSubtasks('a', [])
      expect(stored('a').subtasks).toBeUndefined()
      expect(JSON.parse(JSON.stringify(stored('a')))).not.toHaveProperty('subtasks')
    })
  })

  describe('a source without sub tasks (Notion)', () => {
    it('refuses the list: false, nothing stored, no marker', async () => {
      useTasksStore().addTask(task('n', 'notion'))
      expect(await useTaskSync().editSubtasks('n', [row('s1', 'Eins')])).toBe(false)
      expect(stored('n').subtasks).toBeUndefined()
      expect(stored('n').pendingSync).toBeUndefined()
    })

    it('the UI composable is off and its actions do nothing', () => {
      useTasksStore().addTask(task('n', 'notion'))
      const subtasks = useSubtasks('n')
      subtasks.add(['Eins'])
      expect(subtasks.enabled.value).toBe(false)
      expect(subtasks.rows.value).toEqual([])
      expect(stored('n').subtasks).toBeUndefined()
    })
  })

  describe('Todoist', () => {
    const held = [row('s1', 'Eins', false, 'c1'), row('s2', 'Zwei', false, 'c2'), row('s3', 'Drei', true, 'c3')]
    const addParent = (subtasks?: Subtask[]) => useTasksStore().addTask(task('p1', 'todoist', subtasks ? { subtasks: subtasks.map((entry) => ({ ...entry })) } : {}))

    it('new rows are created under the parent, in order, each with a request id of its own; the marker goes', async () => {
      addParent()
      expect(await useTaskSync().editSubtasks('p1', [row('s1', 'Eins'), row('s2', 'Zwei')])).toBe(true)
      expect(sdkCalls).toEqual(['add:Eins:parent=p1:order=1', 'add:Zwei:parent=p1:order=2'])
      expect(requestIds).toHaveLength(2)
      expect(new Set(requestIds).size).toBe(2)
      expect(requestIds).not.toContain('s1')
      expect(requestIds).not.toContain('s2')
      expect(rowsOf('p1')).toEqual([['Eins', false, 'td-1'], ['Zwei', false, 'td-2']])
      expect(stored('p1').pendingSync).toBeUndefined()
    })

    it('a tick completes the child, an untick reopens it', async () => {
      addParent(held)
      const subtasks = useSubtasks('p1')
      subtasks.toggle('s1', true)
      await settled('p1')
      subtasks.toggle('s3', false)
      await settled('p1')
      expect(sdkCalls).toEqual(['close:c1', 'reopen:c3'])
      expect(stored('p1').pendingSync).toBeUndefined()
    })

    it('a rename updates the content; an empty title is refused and sends nothing', async () => {
      addParent(held)
      const subtasks = useSubtasks('p1')
      subtasks.rename('s2', '  Zwei neu ')
      await settled('p1')
      subtasks.rename('s2', '   ')
      await settled('p1')
      expect(sdkCalls).toEqual(['update:c2:title=Zwei neu'])
      expect(rowsOf('p1')[1]).toEqual(['Zwei neu', false, 'c2'])
    })

    it('a delete deletes the child and only that one', async () => {
      addParent(held)
      useSubtasks('p1').remove('s2')
      await settled('p1')
      expect(sdkCalls).toEqual(['delete:c2'])
      expect(rowsOf('p1').map(([title]) => title)).toEqual(['Eins', 'Drei'])
    })

    it('a new order is written as the position of every child', async () => {
      addParent(held)
      expect(useSubtasks('p1').move('s3', 0)).toBe(0)
      await settled('p1')
      expect(sdkCalls).toEqual(['update:c3:order=1', 'update:c1:order=2', 'update:c2:order=3'])
      expect(stored('p1').pendingSync).toBeUndefined()
    })

    it('the same list again sends nothing and sets no marker', async () => {
      addParent(held)
      expect(await useTaskSync().editSubtasks('p1', held)).toBe(true)
      expect(sdkCalls).toEqual([])
      expect(stored('p1').pendingSync).toBeUndefined()
    })

    it('a push that fails after the first create keeps it; the retry creates only the rest: one create per row', async () => {
      addParent()
      failing.add('add:Zwei:parent=p1:order=2')
      expect(await useTaskSync().editSubtasks('p1', [row('s1', 'Eins'), row('s2', 'Zwei'), row('s3', 'Drei')])).toBe(false)
      expect(sdkCalls).toEqual(['add:Eins:parent=p1:order=1'])
      expect(stored('p1').pendingSync?.subtasksHeld).toEqual([row('s1', 'Eins', false, 'td-1')])
      expect(rowsOf('p1')).toEqual([['Eins', false, 'td-1'], ['Zwei', false, undefined], ['Drei', false, undefined]])

      await useTaskSync().syncPendingChanges()
      await settled('p1')
      expect(sdkCalls).toEqual(['add:Eins:parent=p1:order=1', 'add:Zwei:parent=p1:order=2', 'add:Drei:parent=p1:order=3'])
      expect(rowsOf('p1')).toEqual([['Eins', false, 'td-1'], ['Zwei', false, 'td-2'], ['Drei', false, 'td-3']])
      expect(stored('p1').pendingSync).toBeUndefined()
    })

    it('changes made while Todoist is unreachable wait on the marker and go out together afterwards', async () => {
      addParent(held)
      unreachable = true
      const subtasks = useSubtasks('p1')
      subtasks.toggle('s1', true)
      await settled('p1')
      subtasks.add(['Vier'])
      await settled('p1')
      expect(sdkCalls).toEqual([])
      // The record is what Todoist held before the first change, not the list as it is now
      expect(stored('p1').pendingSync?.subtasksHeld).toEqual(held)

      unreachable = false
      await useTaskSync().syncPendingChanges()
      await settled('p1')
      expect(sdkCalls).toEqual(['close:c1', 'add:Vier:parent=p1:order=4'])
      expect(stored('p1').pendingSync).toBeUndefined()
    })

    it('a delete of a child Todoist no longer holds counts as done', async () => {
      addParent(held)
      gone.add('c2')
      useSubtasks('p1').remove('s2')
      await settled('p1')
      expect(sdkCalls).toEqual([])
      expect(stored('p1').pendingSync).toBeUndefined()
      expect(rowsOf('p1').map(([title]) => title)).toEqual(['Eins', 'Drei'])
    })

    it('a rename of a child Todoist no longer holds creates the row again under its new title', async () => {
      addParent(held)
      gone.add('c1')
      useSubtasks('p1').rename('s1', 'Eins neu')
      await settled('p1')
      expect(sdkCalls).toEqual(['add:Eins neu:parent=p1:order=1', 'update:td-1:order=1', 'update:c2:order=2', 'update:c3:order=3'])
      expect(rowsOf('p1')[0]).toEqual(['Eins neu', false, 'td-1'])
      expect(stored('p1').pendingSync).toBeUndefined()
    })

    it('undo of a delete that was not sent yet: the row comes back as it was and no delete ever goes out', async () => {
      addParent(held)
      unreachable = true
      const restore = useSubtasks('p1').remove('s2')!
      await settled('p1')
      restore()
      await settled('p1')
      unreachable = false
      await useTaskSync().syncPendingChanges()
      await settled('p1')
      expect(sdkCalls).toEqual([])
      expect(rowsOf('p1')).toEqual([['Eins', false, 'c1'], ['Zwei', false, 'c2'], ['Drei', true, 'c3']])
      expect(stored('p1').pendingSync).toBeUndefined()
    })

    it('undo of a delete that was sent: the row is created anew at its old place', async () => {
      addParent(held)
      const restore = useSubtasks('p1').remove('s2')!
      await settled('p1')
      restore()
      await settled('p1')
      expect(sdkCalls).toEqual(['delete:c2', 'add:Zwei:parent=p1:order=2', 'update:c1:order=1', 'update:td-1:order=2', 'update:c3:order=3'])
      expect(rowsOf('p1')).toEqual([['Eins', false, 'c1'], ['Zwei', false, 'td-1'], ['Drei', true, 'c3']])
    })

    it('undo of a pushed delete creates the row under a new request id, never the one of its first create', async () => {
      addParent()
      await useTaskSync().editSubtasks('p1', [row('s1', 'Eins')])
      const first = requestIds[0]
      const subtasks = useSubtasks('p1')
      const restore = subtasks.remove('s1')!
      await settled('p1')
      restore()
      await settled('p1')
      expect(requestIds).toHaveLength(2)
      expect(requestIds[1]).not.toBe(first)
    })

    it('the create after a 404 uses a new request id', async () => {
      addParent(held)
      gone.add('c1')
      useSubtasks('p1').rename('s1', 'Eins neu')
      await settled('p1')
      expect(requestIds).toHaveLength(1)
      expect(requestIds[0]).not.toBe('s1')
    })

    it('a create whose answer was lost is retried with the same request id; the next create of that row gets a new one', async () => {
      addParent()
      lost.add('add:Eins')
      expect(await useTaskSync().editSubtasks('p1', [row('s1', 'Eins')])).toBe(false)
      await useTaskSync().syncPendingChanges()
      await settled('p1')
      expect(requestIds).toHaveLength(2)
      expect(requestIds[1]).toBe(requestIds[0])
      // #1028: one child in Todoist, not two
      expect(created).toBe(1)
      expect(rowsOf('p1')).toEqual([['Eins', false, 'td-1']])

      // After the create resolved, deleting and undoing is a new attempt
      const restore = useSubtasks('p1').remove('s1')!
      await settled('p1')
      restore()
      await settled('p1')
      expect(requestIds).toHaveLength(3)
      expect(requestIds[2]).not.toBe(requestIds[0])
    })

    describe('the request id of a create is kept on the marker (#952)', () => {
      /** An app restart: a fresh Pinia app whose store holds what was persisted (a JSON copy of the tasks). */
      const restart = () => {
        const persisted = JSON.parse(JSON.stringify(useTasksStore().tasks)) as Task[]
        setActivePinia(createPinia())
        useBoardStore().setSources({ connected: ['todoist', 'notion'], default: 'local' })
        useBoardStore().boardConfig.todoistApiToken = 'token'
        for (const entry of persisted) useTasksStore().addTask(entry)
      }

      it('a create whose answer was lost is retried after a restart with the same request id; the entry goes once it resolved', async () => {
        addParent()
        lost.add('add:Eins')
        expect(await useTaskSync().editSubtasks('p1', [row('s1', 'Eins')])).toBe(false)
        expect(stored('p1').pendingSync?.subtaskRequests).toEqual({ s1: requestIds[0] })

        restart()
        await useTaskSync().syncPendingChanges()
        await settled('p1')
        expect(requestIds).toHaveLength(2)
        expect(requestIds[1]).toBe(requestIds[0])
        // #1028: the retry is the same Sync command, so Todoist holds one child and the row takes its id
        expect(created).toBe(1)
        expect(rowsOf('p1')).toEqual([['Eins', false, 'td-1']])
        expect(stored('p1').pendingSync).toBeUndefined()
      })

      it('a create Todoist refused drops its request id: the push fails, the next one is a new attempt (#1028)', async () => {
        addParent()
        refused.add('add:Eins')
        expect(await useTaskSync().editSubtasks('p1', [row('s1', 'Eins')])).toBe(false)
        expect(stored('p1').pendingSync?.subtaskRequests).toBeUndefined()
        expect(rowsOf('p1')).toEqual([['Eins', false, undefined]])

        await useTaskSync().syncPendingChanges()
        await settled('p1')
        expect(requestIds).toHaveLength(2)
        expect(requestIds[1]).not.toBe(requestIds[0])
        expect(created).toBe(1)
        expect(rowsOf('p1')).toEqual([['Eins', false, 'td-1']])
        expect(stored('p1').pendingSync).toBeUndefined()
      })

      it('a create that failed without an answer keeps its request id (the outcome is unknown)', async () => {
        addParent()
        unreachable = true
        expect(await useTaskSync().editSubtasks('p1', [row('s1', 'Eins')])).toBe(false)
        unreachable = false
        failing.add('add:Eins:parent=p1:order=1')
        await useTaskSync().syncPendingChanges()
        await settled('p1')
        const kept = stored('p1').pendingSync?.subtaskRequests?.s1
        expect(kept).toMatch(/^sub_/)
        expect(requestIds).toEqual([])
      })

      it('a failed create keeps its entry while a later row resolves; each row has its own id', async () => {
        addParent()
        failing.add('add:Zwei:parent=p1:order=2')
        expect(await useTaskSync().editSubtasks('p1', [row('s1', 'Eins'), row('s2', 'Zwei')])).toBe(false)
        const marker = stored('p1').pendingSync!
        // `s1` resolved (entry gone), `s2` failed (entry kept with the id it went out with)
        expect(Object.keys(marker.subtaskRequests ?? {})).toEqual(['s2'])
        expect(marker.subtaskRequests?.s2).not.toBe(requestIds[0])

        restart()
        await useTaskSync().syncPendingChanges()
        await settled('p1')
        expect(requestIds).toHaveLength(2)
        expect(requestIds[1]).toBe(marker.subtaskRequests?.s2)
        expect(rowsOf('p1')).toEqual([['Eins', false, 'td-1'], ['Zwei', false, 'td-2']])
        expect(stored('p1').pendingSync).toBeUndefined()
      })

      it('a fetch that lands between a lost create and its retry keeps the row once and the request id', async () => {
        addParent()
        lost.add('add:Eins')
        await useTaskSync().editSubtasks('p1', [row('s1', 'Eins')])
        const first = requestIds[0]
        // Todoist made the child, but kan-do has no answer: the list it fetches now already carries it
        useTasksStore().mergeTasks('todoist', [task('p1', 'todoist', { subtasks: [row('td-1', 'Eins', false, 'td-1')] })])
        expect(rowsOf('p1')).toEqual([['Eins', false, undefined]])
        expect(stored('p1').pendingSync?.subtaskRequests).toEqual({ s1: first })

        await useTaskSync().syncPendingChanges()
        await settled('p1')
        expect(requestIds).toEqual([first, first])
        // #1028: Todoist ran the create once and answered the retry with that child; the next fetch lists it once
        expect(created).toBe(1)
        expect(rowsOf('p1')).toEqual([['Eins', false, 'td-1']])
        useTasksStore().mergeTasks('todoist', [task('p1', 'todoist', { subtasks: [row('td-1', 'Eins', false, 'td-1')] })])
        expect(rowsOf('p1')).toEqual([['Eins', false, 'td-1']])
      })

      it('a restored task (new marker) creates its rows under new request ids', async () => {
        addParent()
        lost.add('add:Eins')
        await useTaskSync().editSubtasks('p1', [row('s1', 'Eins')])
        const first = requestIds[0]
        // The restore writes a fresh marker that holds nothing (`TodoistSource.restore`): the old attempt is gone
        useTasksStore().updateTask('p1', { pendingSync: { since: 1, attempts: 0, lastError: null, upstreamDone: false, subtasksHeld: [] } })
        await useTaskSync().syncPendingChanges()
        await settled('p1')
        expect(requestIds).toHaveLength(2)
        expect(requestIds[1]).not.toBe(first)
      })

      describe('a row deleted while its create is in doubt (#1065)', () => {
        const fetchParent = (subtasks?: Subtask[]) => useTasksStore().mergeTasks('todoist', [task('p1', 'todoist', subtasks ? { subtasks } : {})])

        it('a fetch landing before the push lists the child: the row does not come back, the push replays the create and deletes the child', async () => {
          addParent()
          lost.add('add:Eins')
          await useTaskSync().editSubtasks('p1', [row('s1', 'Eins')])
          const first = requestIds[0]
          // Deleted while offline: the push cannot settle it, the marker stays with the request id
          unreachable = true
          expect(await useTaskSync().editSubtasks('p1', [])).toBe(false)
          unreachable = false
          expect(stored('p1').pendingSync?.subtaskRequests).toEqual({ s1: first })

          fetchParent([row('td-1', 'Eins', false, 'td-1')])
          expect(stored('p1').subtasks).toBeUndefined()

          restart()
          await useTaskSync().syncPendingChanges()
          await settled('p1')
          // The replay is the same Sync command: Todoist answers with the child it made, which is deleted
          expect(requestIds).toEqual([first, first])
          expect(created).toBe(1)
          expect(sdkCalls).toContain('delete:td-1')
          expect(stored('p1').pendingSync).toBeUndefined()

          fetchParent()
          expect(stored('p1').subtasks).toBeUndefined()
        })

        it('a create that never reached Todoist: the replay makes the child and the delete removes it (net nothing)', async () => {
          addParent()
          unreachable = true
          await useTaskSync().editSubtasks('p1', [row('s1', 'Eins')])
          const kept = stored('p1').pendingSync?.subtaskRequests?.s1
          expect(kept).toBeDefined()
          await useTaskSync().editSubtasks('p1', [])
          unreachable = false

          await useTaskSync().syncPendingChanges()
          await settled('p1')
          expect(requestIds).toEqual([kept])
          expect(sdkCalls.at(-1)).toBe('delete:td-1')
          expect(stored('p1').pendingSync).toBeUndefined()
        })

        it('a delete answered 404 (the child is gone already) settles it', async () => {
          addParent()
          lost.add('add:Eins')
          await useTaskSync().editSubtasks('p1', [row('s1', 'Eins')])
          gone.add('td-1')
          await useTaskSync().editSubtasks('p1', [])
          await settled('p1')
          expect(stored('p1').pendingSync).toBeUndefined()
        })

        it('a replay Todoist refuses made nothing: settled without a delete', async () => {
          addParent()
          unreachable = true
          await useTaskSync().editSubtasks('p1', [row('s1', 'Eins')])
          unreachable = false
          refused.add('add:Eins')
          await useTaskSync().editSubtasks('p1', [])
          await settled('p1')
          expect(sdkCalls.some((call) => call.startsWith('delete:'))).toBe(false)
          expect(stored('p1').pendingSync).toBeUndefined()
        })

        it('a failed delete keeps the request id and the marker; the next push replays the same id and deletes', async () => {
          addParent()
          lost.add('add:Eins')
          await useTaskSync().editSubtasks('p1', [row('s1', 'Eins')])
          const first = requestIds[0]
          failing.add('delete:td-1')
          expect(await useTaskSync().editSubtasks('p1', [])).toBe(false)
          expect(stored('p1').pendingSync?.subtaskRequests).toEqual({ s1: first })

          await useTaskSync().syncPendingChanges()
          await settled('p1')
          expect(requestIds).toEqual([first, first, first])
          expect(created).toBe(1)
          expect(sdkCalls.filter((call) => call === 'delete:td-1')).toHaveLength(1)
          expect(stored('p1').pendingSync).toBeUndefined()
        })

        it('a row deleted and brought back while offline is created once: the delete keeps the request id', async () => {
          addParent()
          lost.add('add:Eins')
          await useTaskSync().editSubtasks('p1', [row('s1', 'Eins')])
          unreachable = true
          await useTaskSync().editSubtasks('p1', [])
          await useTaskSync().editSubtasks('p1', [row('s1', 'Eins')])
          unreachable = false
          await useTaskSync().syncPendingChanges()
          await settled('p1')
          expect(created).toBe(1)
          expect(sdkCalls.some((call) => call.startsWith('delete:'))).toBe(false)
          expect(rowsOf('p1')).toEqual([['Eins', false, 'td-1']])
          expect(stored('p1').pendingSync).toBeUndefined()
        })
      })
    })

    it('a tick answered 404 (Todoist holds the child closed or no longer) counts as done: no new child, the row stays ticked', async () => {
      addParent(held)
      gone.add('c1')
      useSubtasks('p1').toggle('s1', true)
      await settled('p1')
      expect(sdkCalls).toEqual([])
      expect(requestIds).toEqual([])
      expect(rowsOf('p1')).toEqual([['Eins', true, 'c1'], ['Zwei', false, 'c2'], ['Drei', true, 'c3']])
      expect(stored('p1').pendingSync).toBeUndefined()
    })

    it('an untick answered 404 still creates the row again (the user has it open)', async () => {
      addParent(held)
      gone.add('c3')
      useSubtasks('p1').toggle('s3', false)
      await settled('p1')
      expect(sdkCalls[0]).toBe('add:Drei:parent=p1:order=3')
      expect(rowsOf('p1')[2]).toEqual(['Drei', false, 'td-1'])
      expect(stored('p1').pendingSync).toBeUndefined()
    })

    describe('the parent marked done: Todoist closes the children with it, the checklist stays (#940)', () => {
      /** Registers `p1` and its children in the Todoist model as `rows` hold them. */
      const todoistHolds = (rows: readonly Subtask[], options: { recurring?: boolean } = {}) => {
        todoistState.set('p1', { checked: false, ...(options.recurring ? { recurring: true } : {}) })
        for (const entry of rows) todoistState.set(entry.externalId!, { parentId: 'p1', checked: entry.done })
      }
      /** A fetch of the board as the model holds it: the parent with every child (closed ones listed as done) */
      const fetchFromTodoist = () => {
        const parent = todoistState.get('p1')!
        const subtasks = childrenOf('p1').map((id) => row(id, held.find((entry) => entry.externalId === id)?.title ?? id, todoistState.get(id)!.checked, id))
        useTasksStore().mergeTasks('todoist', [task('p1', 'todoist', { status: parent.checked ? TaskStatus.Done : TaskStatus.Open, subtasks })])
      }
      const closes = () => sdkCalls.filter((call) => call === 'close:p1').length
      const asBefore = [['Eins', false, 'c1'], ['Zwei', false, 'c2'], ['Drei', true, 'c3']]

      it('one close, no more; a fetch afterwards leaves the rows as they were and the task done', async () => {
        addParent(held)
        todoistHolds(held)
        await useTaskSync().updateTaskStatus({ taskId: 'p1', status: TaskStatus.Done })
        await settled('p1')
        expect(sdkCalls).toEqual(['close:p1'])
        expect(todoistState.get('c1')!.checked).toBe(true)
        fetchFromTodoist()
        expect(stored('p1').status).toBe(TaskStatus.Done)
        expect(rowsOf('p1')).toEqual(asBefore)
        expect(stored('p1').pendingSync).toBeUndefined()
      })

      it('a reopen reopens the task and then only the rows that are open in kan-do; Todoist holds what kan-do shows', async () => {
        addParent(held)
        todoistHolds(held)
        await useTaskSync().updateTaskStatus({ taskId: 'p1', status: TaskStatus.Done })
        await settled('p1')
        fetchFromTodoist()
        await useTaskSync().updateTaskStatus({ taskId: 'p1', status: TaskStatus.Open })
        await settled('p1')
        expect(sdkCalls).toEqual(['close:p1', 'reopen:p1', 'reopen:c1', 'reopen:c2'])
        expect([...todoistState].map(([id, entry]) => [id, entry.checked])).toEqual([['p1', false], ['c1', false], ['c2', false], ['c3', true]])
        fetchFromTodoist()
        expect(stored('p1').status).toBe(TaskStatus.Open)
        expect(rowsOf('p1')).toEqual(asBefore)
        expect(stored('p1').pendingSync).toBeUndefined()
      })

      it('while the task is done a tick goes out and an untick waits; the reopen reopens the rows open by then', async () => {
        addParent(held)
        todoistHolds(held)
        await useTaskSync().updateTaskStatus({ taskId: 'p1', status: TaskStatus.Done })
        await settled('p1')
        useSubtasks('p1').toggle('s1', true)
        await settled('p1')
        useSubtasks('p1').toggle('s3', false)
        await settled('p1')
        // The close of a child Todoist closed with the task is harmless; the untick would reopen the task
        expect(sdkCalls).toEqual(['close:p1', 'close:c1'])
        expect(todoistState.get('p1')!.checked).toBe(true)
        fetchFromTodoist()
        expect(rowsOf('p1')).toEqual([['Eins', true, 'c1'], ['Zwei', false, 'c2'], ['Drei', false, 'c3']])

        await useTaskSync().updateTaskStatus({ taskId: 'p1', status: TaskStatus.Open })
        await settled('p1')
        expect(sdkCalls).toEqual(['close:p1', 'close:c1', 'reopen:p1', 'reopen:c2', 'reopen:c3'])
        expect([...todoistState].map(([id, entry]) => [id, entry.checked])).toEqual([['p1', false], ['c1', true], ['c2', false], ['c3', false]])
      })

      it('a row added while the task is done and then ticked is closed in Todoist; the reopen leaves it closed', async () => {
        addParent(held)
        todoistHolds(held)
        await useTaskSync().updateTaskStatus({ taskId: 'p1', status: TaskStatus.Done })
        await settled('p1')
        useSubtasks('p1').add(['Vier'])
        await settled('p1')
        // Todoist makes the child open under the closed task
        expect(todoistState.get('td-1')).toEqual({ parentId: 'p1', checked: false })
        const vier = stored('p1').subtasks!.find((entry) => entry.title === 'Vier')!
        useSubtasks('p1').toggle(vier.id, true)
        await settled('p1')
        expect(sdkCalls).toEqual(['close:p1', 'add:Vier:parent=p1:order=4', 'close:td-1'])
        expect(todoistState.get('td-1')!.checked).toBe(true)

        await useTaskSync().updateTaskStatus({ taskId: 'p1', status: TaskStatus.Open })
        await settled('p1')
        expect(sdkCalls.slice(3)).toEqual(['reopen:p1', 'reopen:c1', 'reopen:c2'])
        expect([...todoistState].map(([id, entry]) => [id, entry.checked]))
          .toEqual([['p1', false], ['c1', false], ['c2', false], ['c3', true], ['td-1', true]])
        expect(stored('p1').pendingSync).toBeUndefined()
        // The fetch helper titles a child it does not know by its id: compare the state of each row
        fetchFromTodoist()
        expect(rowsOf('p1').map(([, done, id]) => [done, id])).toEqual([[false, 'c1'], [false, 'c2'], [true, 'c3'], [true, 'td-1']])
      })

      it('a restored done task: its ticked rows are closed in Todoist, and after a reopen Todoist holds what kan-do shows', async () => {
        // What `TodoistSource.restore` hands back for a done task: made anew and closed, the rows without their old ids
        todoistState.set('p-new', { checked: true })
        useTasksStore().addTask(task('p1', 'todoist', {
          externalId: 'p-new', status: TaskStatus.Done, subtasks: [row('s1', 'Eins'), row('s2', 'Zwei', true)],
          pendingSync: { since: Date.now(), attempts: 0, lastError: null, upstreamDone: true, subtasksHeld: [] },
        }))
        await useTaskSync().syncPendingChanges()
        await settled('p1')
        expect(sdkCalls).toEqual(['add:Eins:parent=p-new:order=1', 'add:Zwei:parent=p-new:order=2', 'close:td-2'])
        expect(stored('p1').pendingSync).toBeUndefined()

        await useTaskSync().updateTaskStatus({ taskId: 'p1', status: TaskStatus.Open })
        await settled('p1')
        expect(sdkCalls.slice(3)).toEqual(['reopen:p-new', 'reopen:td-1'])
        expect([...todoistState].map(([id, entry]) => [id, entry.checked])).toEqual([['p-new', false], ['td-1', false], ['td-2', true]])
        expect(rowsOf('p1')).toEqual([['Eins', false, 'td-1'], ['Zwei', true, 'td-2']])
        expect(stored('p1').pendingSync).toBeUndefined()
      })

      it('a recurring task marked done: a tick of a row reaches Todoist (its children were reset with the close)', async () => {
        addParent(held)
        todoistHolds(held, { recurring: true })
        await useTaskSync().updateTaskStatus({ taskId: 'p1', status: TaskStatus.Done })
        await settled('p1')
        expect(todoistState.get('c1')!.checked).toBe(false)
        useSubtasks('p1').toggle('s1', true)
        await settled('p1')
        expect(sdkCalls).toEqual(['close:p1', 'close:c1'])
        expect(todoistState.get('c1')!.checked).toBe(true)
        expect(stored('p1').pendingSync).toBeUndefined()
      })

      it('a child reopen that fails after the task reopened is retried alone: no second close, no second reopen of the task', async () => {
        addParent(held)
        todoistHolds(held)
        await useTaskSync().updateTaskStatus({ taskId: 'p1', status: TaskStatus.Done })
        await settled('p1')
        failing.add('reopen:c2')
        await useTaskSync().updateTaskStatus({ taskId: 'p1', status: TaskStatus.Open })
        await settled('p1')
        expect(sdkCalls).toEqual(['close:p1', 'reopen:p1', 'reopen:c1'])
        expect(stored('p1').pendingSync?.upstreamDone).toBe(false)
        // A fetch meanwhile (Todoist holds the task open, c2 closed) keeps the list: the change still waits
        fetchFromTodoist()
        expect(rowsOf('p1')).toEqual(asBefore)

        await useTaskSync().syncPendingChanges()
        await settled('p1')
        expect(sdkCalls).toEqual(['close:p1', 'reopen:p1', 'reopen:c1', 'reopen:c2'])
        expect(stored('p1').pendingSync).toBeUndefined()
        fetchFromTodoist()
        expect(rowsOf('p1')).toEqual(asBefore)
      })

      it('a recurring task is closed once, also when a sub task write of the same push fails and is retried', async () => {
        addParent(held)
        todoistHolds(held, { recurring: true })
        unreachable = true
        useSubtasks('p1').rename('s3', 'Drei neu')
        await settled('p1')
        await useTaskSync().updateTaskStatus({ taskId: 'p1', status: TaskStatus.Done })
        await settled('p1')
        unreachable = false
        failing.add('update:c3:title=Drei neu')
        await useTaskSync().syncPendingChanges()
        await settled('p1')
        expect(closes()).toBe(1)
        expect(stored('p1').pendingSync?.upstreamDone).toBe(true)

        await useTaskSync().syncPendingChanges()
        await settled('p1')
        expect(sdkCalls).toEqual(['close:p1', 'update:c3:title=Drei neu'])
        expect(stored('p1').pendingSync).toBeUndefined()
      })

      it('undo of done: Todoist ends with the task and the rows open as kan-do shows them', async () => {
        addParent(held)
        todoistHolds(held)
        const done = useTaskSync().updateTaskStatus({ taskId: 'p1', status: TaskStatus.Done })
        const undo = useTaskSync().updateTaskStatus({ taskId: 'p1', status: TaskStatus.Open })
        await Promise.all([done, undo])
        await settled('p1')
        expect(closes()).toBeLessThanOrEqual(1)
        expect([...todoistState].map(([id, entry]) => [id, entry.checked])).toEqual([['p1', false], ['c1', false], ['c2', false], ['c3', true]])
        fetchFromTodoist()
        expect(stored('p1').status).toBe(TaskStatus.Open)
        expect(rowsOf('p1')).toEqual(asBefore)
      })
    })

    it('a task made anew (restore from the trash) gets every row created under the new task, ticked rows ticked', async () => {
      // What `TodoistSource.restore` hands back: the rows without their old ids and a record that says Todoist holds none
      useTasksStore().addTask(task('p1', 'todoist', {
        externalId: 'p-new', subtasks: [row('s1', 'Eins'), row('s2', 'Zwei', true)],
        pendingSync: { since: Date.now(), attempts: 0, lastError: null, subtasksHeld: [] },
      }))
      await useTaskSync().syncPendingChanges()
      await settled('p1')
      expect(sdkCalls).toEqual(['add:Eins:parent=p-new:order=1', 'add:Zwei:parent=p-new:order=2', 'close:td-2'])
      expect(stored('p1').pendingSync).toBeUndefined()
    })

    it('rows added while a push is under way do not end in a "did not settle" failure', async () => {
      addParent()
      const many = Array.from({ length: 12 }, (_, index) => row(`n${index}`, `Zeile ${index}`))
      void useTaskSync().editSubtasks('p1', many.slice(0, 1))
      useSubtasks('p1').add(many.slice(1).map((entry) => entry.title))
      await settled('p1')
      expect(stored('p1').pendingSync).toBeUndefined()
      expect(sdkCalls.filter((call) => call.startsWith('add:'))).toHaveLength(12)
    })

    it('a write that never settles ends at the cap with a failure, the marker kept', async () => {
      // Every id Todoist hands out is "not found" straight away: the rename creates the row again at the end, and the
      // position write that puts it first finds it gone, again and again
      for (let index = 1; index <= 100; index++) gone.add(`td-${index}`)
      addParent([row('s1', 'Eins', false, 'c1'), row('s2', 'Zwei', false, 'c2')])
      gone.add('c1')
      expect(await useTaskSync().editSubtasks('p1', [row('s1', 'Eins neu', false, 'c1'), row('s2', 'Zwei', false, 'c2')])).toBe(false)
      expect(stored('p1').pendingSync?.lastError).toMatch(/did not settle/)
      expect(created).toBeLessThan(15)
    })

    it('a fetch that lands while a change waits neither overwrites nor duplicates the list', async () => {
      addParent(held)
      unreachable = true
      useSubtasks('p1').add(['Vier'])
      await settled('p1')
      const fetched = task('p1', 'todoist', { subtasks: held.map((entry) => ({ ...entry, id: entry.externalId! })) })
      useTasksStore().mergeTasks('todoist', [fetched])
      expect(rowsOf('p1').map(([title]) => title)).toEqual(['Eins', 'Zwei', 'Drei', 'Vier'])

      unreachable = false
      await useTaskSync().syncPendingChanges()
      await settled('p1')
      // The next list carries the new child: same rows, kan-do's own row ids kept
      const next = task('p1', 'todoist', { subtasks: [...fetched.subtasks!, row('td-1', 'Vier', false, 'td-1')] })
      useTasksStore().mergeTasks('todoist', [next])
      expect(sdkCalls).toEqual(['add:Vier:parent=p1:order=4'])
      expect(stored('p1').subtasks?.map((entry) => entry.id.startsWith('sub_') || entry.id)).toEqual(['s1', 's2', 's3', true])
    })
  })
})
