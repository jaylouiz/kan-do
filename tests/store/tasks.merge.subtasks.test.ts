/**
 * #940: sub tasks in `mergeTasks`. A source with sub tasks of its own (Todoist) says what the list is when nothing of
 * the task waits; a task with an unpushed change, one being pushed or one written since the fetch began keeps its own
 * list; a source without sub tasks never touches a list; and the marker's record (`holdSubtasks`, `noteSubtaskWrite`).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useTasksStore } from '~/store/tasks'
import type { Subtask, Task } from '~/types/task'
import type { SourceId } from '~/types/taskSource'
import { TaskStatus } from '~/types/taskStatus'

vi.mock('~/store/taskStatistics', () => ({
  useTaskStatisticsStore: () => ({ syncExistingDoneTasks: vi.fn(), updateTaskRecord: vi.fn() }),
}))

const row = (id: string, done = false, externalId?: string, title = `Schritt ${id}`): Subtask =>
  ({ id, title, done, ...(externalId === undefined ? {} : { externalId }) })

function makeTask(id: string, source: SourceId, overrides: Partial<Task> = {}): Task {
  return {
    id, source, externalId: source === 'local' ? null : id, title: `Task ${id}`, status: TaskStatus.Open, activity: null,
    topic: null, topicColorCode: null, priority: 1, notes: null, timeBoxSeconds: null, timeSpentSeconds: 0, timerId: null,
    ...overrides,
  }
}

const T0 = new Date('2026-11-30T09:00:00Z').getTime()
/** What Todoist lists: each row under its own id */
const listed = (...rows: Subtask[]) => rows.map((entry) => ({ ...entry, id: entry.externalId! }))

describe('mergeTasks with sub tasks (#940)', () => {
  let store: ReturnType<typeof useTasksStore>
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T0)
    store = useTasksStore()
  })
  afterEach(() => vi.useRealTimers())

  const held = [row('s1', false, 'c1'), row('s2', true, 'c2'), row('s3', false, 'c3')]

  it('a task seen for the first time takes the fetched rows', () => {
    store.mergeTasks('todoist', [makeTask('p', 'todoist', { subtasks: listed(...held) })])
    expect(store.task('p')!.subtasks?.map((entry) => entry.externalId)).toEqual(['c1', 'c2', 'c3'])
  })

  it('nothing waits: title, done state and order come from the source, kan-do\'s row ids stay', () => {
    store.setTasks([makeTask('p', 'todoist', { subtasks: held })])
    store.mergeTasks('todoist', [makeTask('p', 'todoist', { subtasks: listed(row('x', true, 'c3', 'Neu'), row('x', false, 'c1', 'Schritt s1')) })], { fetchStartedAt: T0 })
    // `c2` is ticked and no longer listed: it stays after the row it followed; an open row the list lacks would go
    expect(store.task('p')!.subtasks).toEqual([row('s3', true, 'c3', 'Neu'), row('s1', false, 'c1'), row('s2', true, 'c2')])
  })

  it('an open row the source no longer lists goes; the last one leaves no list', () => {
    store.setTasks([makeTask('p', 'todoist', { subtasks: [row('s1', false, 'c1')] })])
    store.mergeTasks('todoist', [makeTask('p', 'todoist')], { fetchStartedAt: T0 })
    expect(store.task('p')!.subtasks).toBeUndefined()
  })

  it('an unpushed change: the task keeps its own list, and the record of what the source holds stays', () => {
    store.setTasks([makeTask('p', 'todoist', { subtasks: held })])
    store.holdSubtasks('p')
    store.task('p')!.subtasks = [...held, row('new')]
    store.mergeTasks('todoist', [makeTask('p', 'todoist', { subtasks: listed(row('x', true, 'c1')) })], { fetchStartedAt: T0 })
    expect(store.task('p')!.subtasks).toEqual([...held, row('new')])
    expect(store.task('p')!.pendingSync?.subtasksHeld).toEqual(held)
  })

  it('a list read before the push went through does not take the pushed rows away', () => {
    store.setTasks([makeTask('p', 'todoist', { subtasks: held })])
    vi.setSystemTime(T0 + 200)
    const revision = store.holdSubtasks('p')
    const added = row('new')
    store.task('p')!.subtasks = [...held, added]
    store.noteSubtaskWrite('p', { kind: 'add', row: added, order: 4 }, { externalId: 'c4' })
    vi.setSystemTime(T0 + 500)
    store.clearPendingSync('p', revision)
    // The fetch began at T0, before the create: its list lacks `c4`
    store.mergeTasks('todoist', [makeTask('p', 'todoist', { subtasks: listed(...held) })], { fetchStartedAt: T0 })
    expect(store.task('p')!.subtasks?.map((entry) => entry.externalId)).toEqual(['c1', 'c2', 'c3', 'c4'])
    // The next list has it: the same four rows, none twice
    vi.setSystemTime(T0 + 5000)
    store.mergeTasks('todoist', [makeTask('p', 'todoist', { subtasks: listed(...held, row('x', false, 'c4', 'Schritt new')) })], { fetchStartedAt: T0 + 4000 })
    expect(store.task('p')!.subtasks).toEqual([...held, row('new', false, 'c4')])
  })

  it('a task being pushed keeps its list', () => {
    store.setTasks([makeTask('p', 'todoist', { subtasks: [...held, row('new')] })])
    store.mergeTasks('todoist', [makeTask('p', 'todoist', { subtasks: listed(...held) })], { fetchStartedAt: T0, pushing: (id) => id === 'p' })
    expect(store.task('p')!.subtasks?.map((entry) => entry.id)).toEqual(['s1', 's2', 's3', 'new'])
  })

  it('a source without sub tasks never carries or drops a list (a Local task keeps its own)', () => {
    store.setTasks([makeTask('l', 'local', { subtasks: [row('a'), row('b', true)] })])
    store.mergeTasks('local', [makeTask('l', 'local')])
    expect(store.task('l')!.subtasks).toEqual([row('a'), row('b', true)])
  })

  describe('the marker\'s record', () => {
    it('holdSubtasks notes the rows the source holds once; a later call keeps the first record', () => {
      store.setTasks([makeTask('p', 'todoist', { subtasks: [...held, row('typed')] })])
      store.holdSubtasks('p')
      expect(store.task('p')!.pendingSync?.subtasksHeld).toEqual(held)
      store.task('p')!.subtasks = [row('s1', true, 'c1')]
      store.holdSubtasks('p')
      expect(store.task('p')!.pendingSync?.subtasksHeld).toEqual(held)
    })

    it('holdSubtasks does nothing for a Local task', () => {
      store.setTasks([makeTask('l', 'local', { subtasks: [row('a')] })])
      expect(store.holdSubtasks('l')).toBe(0)
      expect(store.task('l')!.pendingSync).toBeUndefined()
    })

    it('a create stamps the row and joins the record; a row deleted meanwhile is still recorded, so it is removed next', () => {
      store.setTasks([makeTask('p', 'todoist')])
      store.holdSubtasks('p')
      const kept = row('k')
      const gone = row('g')
      store.task('p')!.subtasks = [kept]
      store.noteSubtaskWrite('p', { kind: 'add', row: kept, order: 1 }, { externalId: 'c1' })
      store.noteSubtaskWrite('p', { kind: 'add', row: gone, order: 2 }, { externalId: 'c2' })
      expect(store.task('p')!.subtasks).toEqual([row('k', false, 'c1')])
      expect(store.task('p')!.pendingSync?.subtasksHeld?.map((entry) => entry.externalId)).toEqual(['c1', 'c2'])
    })

    it('`gone` drops a row from the record without touching the list', () => {
      store.setTasks([makeTask('p', 'todoist', { subtasks: held })])
      store.holdSubtasks('p')
      store.noteSubtaskWrite('p', { kind: 'done', externalId: 'c1', done: true }, { gone: 'c1' })
      expect(store.task('p')!.pendingSync?.subtasksHeld?.map((entry) => entry.externalId)).toEqual(['c2', 'c3'])
      expect(store.task('p')!.subtasks).toEqual(held)
    })
  })
})
