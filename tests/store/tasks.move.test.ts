import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useTasksStore } from '~/store/tasks'
import { useBoardStore } from '~/store/board'
import type { Task } from '~/types/task'
import { TaskStatus } from '~/types/taskStatus'
import { mapHelpers } from '~/utils/mapHelpers'
import { setSourceSubtasks } from '~/lib/taskSources'

vi.mock('~/store/taskStatistics', () => ({
  useTaskStatisticsStore: () => ({ syncExistingDoneTasks: vi.fn(), updateTaskRecord: vi.fn() }),
}))

function makeTask(overrides: Partial<Task> & Pick<Task, 'id'>): Task {
  const source = overrides.source ?? 'local'
  return {
    title: overrides.id, notes: null, status: TaskStatus.Open, priority: 1, activity: null, timeBoxSeconds: null,
    timeSpentSeconds: 0, topic: null, topicColorCode: null, timerId: null, source,
    externalId: source === 'local' ? null : overrides.id, ...overrides,
  }
}

describe('tasks store: moving a task between sources (#322)', () => {
  let store: ReturnType<typeof useTasksStore>

  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    store = useTasksStore()
  })

  describe('reassignSource', () => {
    it('re-assigns source and externalId in one mutation and keeps everything keyed by id', () => {
      const timerId = 77
      store.setTasks([makeTask({
        id: 'a', status: TaskStatus.Progress, timerId, timeSpentSeconds: 90, topic: 'Home', priority: 2,
        createdAt: new Date('2026-01-01'), notes: 'n', isUnplanned: true,
      })])
      const version = store.getTaskOperationVersion('a')

      const previous = store.reassignSource('a', 'notion')

      expect(previous).toEqual({ pendingSync: undefined })
      expect(store.task('a')).toMatchObject({
        id: 'a', source: 'notion', externalId: null, status: TaskStatus.Progress, timerId, timeSpentSeconds: 90,
        topic: 'Home', priority: 2, notes: 'n', isUnplanned: true,
        pendingMove: { fromSource: 'local', fromExternalId: null, toSource: 'notion' },
      })
      expect(store.task('a')?.createdAt).toEqual(new Date('2026-01-01'))
      expect(store.task('a')?.pendingSync).toMatchObject({ attempts: 0, lastError: null })
      expect(store.getTaskOperationVersion('a')).toBeGreaterThan(version)
    })

    it('a task with sub tasks: the target marker notes that the target holds none of the rows (#1072)', () => {
      const rows = [{ id: 's1', title: 'Kartons', done: false, externalId: 'td-1' }, { id: 's2', title: 'Klebeband', done: true }]
      const held = [{ id: 's1', title: 'Kartons', done: false, externalId: 'td-1' }]
      const originMarker = { since: 1, attempts: 0, lastError: null, upstreamDone: false, subtasksHeld: held }
      store.setTasks([makeTask({ id: 't', source: 'todoist', externalId: 'td-p', subtasks: rows, pendingSync: originMarker })])
      setSourceSubtasks('notion', true)

      let previous: ReturnType<typeof store.reassignSource>
      try {
        previous = store.reassignSource('t', 'notion')!
      } finally {
        setSourceSubtasks('notion', false)
      }

      expect(store.task('t')?.pendingSync?.subtasksHeld).toEqual([])
      expect(store.task('t')?.subtasks).toEqual(rows) // the rows keep their ids until the target made its own
      // Undo: the origin's marker and its record come back unchanged
      store.restoreMoveOrigin('t', previous!)
      expect(store.task('t')?.pendingSync?.subtasksHeld).toEqual(held)
      expect(store.task('t')?.externalId).toBe('td-p')
    })

    it('a task without sub tasks gets no record on the target marker (#1072)', () => {
      store.setTasks([makeTask({ id: 'a' })])

      store.reassignSource('a', 'notion')

      expect(store.task('a')?.pendingSync?.subtasksHeld).toBeUndefined()
    })

    it('a target without sub tasks (Notion sub-items off) gets no record: nothing is sent there (#1072)', () => {
      store.setTasks([makeTask({ id: 'a', subtasks: [{ id: 's1', title: 'Kartons', done: false }] })])

      store.reassignSource('a', 'notion')

      expect(store.task('a')?.pendingSync?.subtasksHeld).toBeUndefined()
    })

    describe('the origin\'s checklist record for the way back (#1074)', () => {
      const rows = [{ id: 's1', title: 'Kartons', done: false, externalId: 'td-1' }, { id: 's2', title: 'Klebeband', done: true }]

      it('is the rows the origin holds (those with an id) when the origin had no record', () => {
        store.setTasks([makeTask({ id: 't', source: 'todoist', externalId: 'td-p', subtasks: rows })])
        store.reassignSource('t', 'local')
        expect(store.task('t')?.pendingMove?.fromSubtasksHeld).toEqual([rows[0]])
      })

      it('is the origin marker\'s record when it had one, as a copy', () => {
        const held = [{ id: 's1', title: 'Kisten', done: false, externalId: 'td-1' }]
        store.setTasks([makeTask({ id: 't', source: 'todoist', externalId: 'td-p', subtasks: rows, pendingSync: { since: 1, attempts: 0, lastError: null, subtasksHeld: held } })])
        store.reassignSource('t', 'local')
        expect(store.task('t')?.pendingMove?.fromSubtasksHeld).toEqual(held)
        expect(store.task('t')?.pendingMove?.fromSubtasksHeld).not.toBe(held)
      })

      it('is an empty record for an origin with sub tasks and no rows (a row added meanwhile is then created)', () => {
        store.setTasks([makeTask({ id: 't', source: 'todoist', externalId: 'td-p' })])
        store.reassignSource('t', 'local')
        expect(store.task('t')?.pendingMove?.fromSubtasksHeld).toEqual([])
      })

      it('is absent for a Local origin and an origin without sub tasks', () => {
        store.setTasks([makeTask({ id: 'a', subtasks: rows }), makeTask({ id: 'n', source: 'notion', externalId: 'page-1' })])
        store.reassignSource('a', 'todoist')
        store.reassignSource('n', 'local')
        expect(store.task('a')?.pendingMove).not.toHaveProperty('fromSubtasksHeld')
        expect(store.task('n')?.pendingMove).not.toHaveProperty('fromSubtasksHeld')
      })
    })

    it('to Local carries a pendingMove from the integration and no marker', () => {
      store.setTasks([makeTask({ id: 'n', source: 'notion', externalId: 'page-1' })])

      store.reassignSource('n', 'local')

      const moved = store.task('n')!
      expect(moved).toMatchObject({ source: 'local', externalId: null, pendingMove: { fromSource: 'notion', fromExternalId: 'page-1', toSource: 'local' } })
      expect(moved.pendingSync).toBeUndefined()
    })

    it('drops time queued for the origin', () => {
      store.setTasks([makeTask({ id: 'n', source: 'notion', status: TaskStatus.Progress })])
      store.addPendingTimeUpdate('n', 30)

      store.reassignSource('n', 'local')

      expect(mapHelpers.has(store.pendingTimeUpdates, 'n')).toBe(false)
    })

    it('refuses a task that is not there, is already in the target, or has an outstanding move', () => {
      store.setTasks([makeTask({ id: 'a' }), makeTask({ id: 'n', source: 'notion' })])
      expect(store.reassignSource('missing', 'notion')).toBeNull()
      expect(store.reassignSource('a', 'local')).toBeNull()
      expect(store.reassignSource('a', 'notion')).not.toBeNull()
      expect(store.reassignSource('a', 'local')).toBeNull()
    })
  })

  describe('restoreMoveOrigin (undo and a rejected create)', () => {
    it('puts source and externalId back exactly and removes marker and move', () => {
      store.setTasks([makeTask({ id: 'n', source: 'notion', externalId: 'page-1' })])
      const previous = store.reassignSource('n', 'local')!

      store.restoreMoveOrigin('n', previous)

      const task = store.task('n')!
      expect(task).toMatchObject({ source: 'notion', externalId: 'page-1' })
      expect(task.pendingMove).toBeUndefined()
      expect(task.pendingSync).toBeUndefined()
    })

    it('restores the marker the task carried before the move', () => {
      const marker = { since: 5, attempts: 2, lastError: 'boom' }
      store.setTasks([makeTask({ id: 'n', source: 'notion', externalId: 'page-1', pendingSync: marker })])
      const previous = store.reassignSource('n', 'local')!
      expect(store.task('n')?.pendingSync).toBeUndefined()

      store.restoreMoveOrigin('n', previous)

      expect(store.task('n')?.pendingSync).toEqual(marker)
    })

    it('after a rejected create (no snapshot) an integration origin gets a fresh marker for what changed since', () => {
      store.setTasks([makeTask({ id: 'n', source: 'notion', externalId: 'page-1' })])
      store.reassignSource('n', 'local')

      store.restoreMoveOrigin('n')

      expect(store.task('n')?.pendingSync).toMatchObject({ attempts: 0 })
    })

    describe('a sub task edit since the move (#1074)', () => {
      const rows = [{ id: 's1', title: 'Kartons', done: false, externalId: 'td-1' }]
      const edited = [{ id: 's1', title: 'Kisten', done: false, externalId: 'td-1' }, { id: 's2', title: 'Klebeband', done: false }]

      it('Undo: the marker of the way back takes the origin\'s record, not the target\'s', () => {
        store.setTasks([makeTask({ id: 't', source: 'todoist', externalId: 'td-p', subtasks: rows })])
        const previous = store.reassignSource('t', 'local')!
        store.holdMove('t')
        store.holdSubtasks('t')
        store.updateTask('t', { subtasks: edited })
        store.releaseMove('t')

        store.restoreMoveOrigin('t', previous)

        expect(store.task('t')?.pendingSync?.subtasksHeld).toEqual(rows)
        expect(store.task('t')?.pendingMove).toBeUndefined()
      })

      it('a rejected create: the fresh marker takes the origin\'s record (the target\'s empty one goes)', () => {
        setSourceSubtasks('notion', true)
        try {
          store.setTasks([makeTask({ id: 't', source: 'todoist', externalId: 'td-p', subtasks: rows })])
          store.reassignSource('t', 'notion')
          expect(store.task('t')?.pendingSync?.subtasksHeld).toEqual([])
          store.holdSubtasks('t')
          store.updateTask('t', { subtasks: edited })

          store.restoreMoveOrigin('t')
        } finally {
          setSourceSubtasks('notion', false)
        }

        expect(store.task('t')?.pendingSync?.subtasksHeld).toEqual(rows)
      })

      it('a rejected create: the fresh marker takes the origin\'s unresolved row creates back (request ids, doubts)', () => {
        const doubt = { since: 10, at: 20, title: 'Folie' }
        const withPending = [...rows, { id: 's2', title: 'Klebeband', done: false }, { id: 's3', title: 'Folie', done: false }]
        store.setTasks([makeTask({ id: 't', source: 'todoist', externalId: 'td-p', subtasks: withPending, pendingSync: {
          since: 1, attempts: 0, lastError: null, subtasksHeld: rows, subtaskRequests: { s2: 'req-2' }, subtaskCreatesUncertain: { s3: doubt },
        } })])
        store.reassignSource('t', 'local')
        expect(store.task('t')?.pendingMove).toMatchObject({ fromSubtaskRequests: { s2: 'req-2' }, fromSubtaskCreatesUncertain: { s3: doubt } })

        store.restoreMoveOrigin('t')

        expect(store.task('t')?.pendingSync).toMatchObject({ subtasksHeld: rows, subtaskRequests: { s2: 'req-2' }, subtaskCreatesUncertain: { s3: doubt } })
      })

      it('a restored marker with a record of its own keeps it', () => {
        const held = [{ id: 's1', title: 'Karton', done: true, externalId: 'td-1' }]
        store.setTasks([makeTask({ id: 't', source: 'todoist', externalId: 'td-p', subtasks: rows, pendingSync: { since: 1, attempts: 0, lastError: null, subtasksHeld: held } })])
        const previous = store.reassignSource('t', 'local')!
        store.holdMove('t')
        store.updateTask('t', { subtasks: edited })

        store.restoreMoveOrigin('t', previous)

        expect(store.task('t')?.pendingSync?.subtasksHeld).toEqual(held)
      })

      it('an Undo without a change leaves no marker; a move stored without the record comes back without one', () => {
        store.setTasks([makeTask({ id: 't', source: 'todoist', externalId: 'td-p', subtasks: rows })])
        const previous = store.reassignSource('t', 'local')!
        store.restoreMoveOrigin('t', previous)
        expect(store.task('t')?.pendingSync).toBeUndefined()

        store.reassignSource('t', 'local')
        delete store.task('t')!.pendingMove!.fromSubtasksHeld
        store.restoreMoveOrigin('t')
        expect(store.task('t')?.pendingSync).toBeDefined()
        expect(store.task('t')?.pendingSync?.subtasksHeld).toBeUndefined()
      })
    })

    // #781 review: the marker the way back makes records what the origin holds, never the local status
    it('a Todoist task ticked Done inside the undo window comes back held open, so the next push closes it', () => {
      store.setTasks([makeTask({ id: 't', source: 'todoist', externalId: 'td-1' })])
      const previous = store.reassignSource('t', 'local')!
      store.holdMove('t')
      store.updateTask('t', { status: TaskStatus.Done })

      store.restoreMoveOrigin('t', previous!)

      expect(store.task('t')?.pendingSync).toMatchObject({ upstreamDone: false })
    })

    it('a done Todoist task reopened inside the undo window comes back held done, so the next push reopens it', () => {
      store.setTasks([makeTask({ id: 't', source: 'todoist', externalId: 'td-1', status: TaskStatus.Done })])
      const previous = store.reassignSource('t', 'local')!
      store.holdMove('t')
      store.updateTask('t', { status: TaskStatus.Open })

      store.restoreMoveOrigin('t', previous!)

      expect(store.task('t')?.pendingSync).toMatchObject({ upstreamDone: true })
    })

    it('a rejected create puts back what the origin held, also when the task was ticked Done meanwhile', () => {
      store.setTasks([makeTask({ id: 't', source: 'todoist', externalId: 'td-1' })])
      store.reassignSource('t', 'notion')
      store.updateTask('t', { status: TaskStatus.Done })

      store.restoreMoveOrigin('t')

      expect(store.task('t')?.pendingSync).toMatchObject({ upstreamDone: false })
    })

    it('the origin\'s held state comes from its marker when the task had one', () => {
      store.setTasks([makeTask({
        id: 't', source: 'todoist', externalId: 'td-1', status: TaskStatus.Done,
        pendingSync: { since: 5, attempts: 1, lastError: 'boom', upstreamDone: false },
      })])
      store.reassignSource('t', 'notion')

      store.restoreMoveOrigin('t')

      expect(store.task('t')?.pendingMove).toBeUndefined()
      expect(store.task('t')?.pendingSync).toMatchObject({ upstreamDone: false })
    })

    it('a move stored without the origin\'s held state reads it as "not completed", as a legacy marker does', () => {
      store.setTasks([makeTask({
        id: 't', source: 'notion', externalId: null, status: TaskStatus.Done,
        pendingSync: { since: 5, attempts: 0, lastError: null, upstreamDone: false },
        pendingMove: { fromSource: 'todoist', fromExternalId: 'td-1', toSource: 'notion' },
      })])

      store.restoreMoveOrigin('t')

      expect(store.task('t')).toMatchObject({ source: 'todoist', externalId: 'td-1', pendingSync: { upstreamDone: false } })
    })

    it('does nothing for a task without an outstanding move', () => {
      store.setTasks([makeTask({ id: 'a' })])
      store.restoreMoveOrigin('a')
      expect(store.task('a')).toMatchObject({ source: 'local', externalId: null })
    })
  })

  describe('completeMoveCreate', () => {
    it('stores the externalId, keeps the move and the marker, and drops a racing duplicate of the new page', () => {
      store.setTasks([makeTask({ id: 'a', createdAt: new Date('2026-01-01') })])
      store.reassignSource('a', 'notion')
      // A fetch returned the new page before the create response was stored: it became its own card
      store.mergeTasks('notion', [makeTask({ id: 'page-9', source: 'notion', title: 'a' })])
      expect(store.tasks.map(t => t.id).sort()).toEqual(['a', 'page-9'])

      const dropped = store.completeMoveCreate('a', 'page-9')

      expect(dropped).toEqual(['page-9'])
      expect(store.tasks.map(t => t.id)).toEqual(['a'])
      expect(store.task('a')).toMatchObject({ source: 'notion', externalId: 'page-9' })
      expect(store.task('a')?.pendingMove).toBeDefined()
      expect(store.task('a')?.pendingSync).toBeDefined()
    })

    it('does not drop a task that has a different source or externalId', () => {
      store.setTasks([makeTask({ id: 'a' }), makeTask({ id: 'other', source: 'notion' })])
      store.reassignSource('a', 'notion')
      expect(store.completeMoveCreate('a', 'page-9')).toEqual([])
      expect(store.task('other')).not.toBeNull()
    })
  })

  describe('clearPendingMove', () => {
    it('removes the move and keeps the marker; clearPendingSync keeps the move', () => {
      store.setTasks([makeTask({ id: 'a' })])
      store.reassignSource('a', 'notion')
      store.completeMoveCreate('a', 'page-9')

      store.clearPendingSync('a')
      expect(store.task('a')?.pendingSync).toBeUndefined()
      expect(store.task('a')?.pendingMove).toBeDefined()

      store.clearPendingMove('a')
      expect(store.task('a')?.pendingMove).toBeUndefined()
    })
  })

  describe('undo window hold', () => {
    it('tracks which moves are inside their undo window', () => {
      store.holdMove('a')
      expect(store.isMoveHeld('a')).toBe(true)
      store.releaseMove('a')
      expect(store.isMoveHeld('a')).toBe(false)
    })
  })

  describe('mergeTasks while a move is outstanding', () => {
    it('does not show the origin page a second time (origin still fetched)', () => {
      store.setTasks([makeTask({ id: 'page-1', source: 'notion', externalId: 'page-1', title: 'Moved' })])
      store.reassignSource('page-1', 'local')

      store.mergeTasks('notion', [makeTask({ id: 'page-1', source: 'notion', title: 'Moved' }), makeTask({ id: 'page-2', source: 'notion' })])

      expect(store.tasks.map(t => t.id).sort()).toEqual(['page-1', 'page-2'])
      expect(store.task('page-1')).toMatchObject({ source: 'local', externalId: null })
    })

    it('the guard is gone once the move is cleared', () => {
      store.setTasks([makeTask({ id: 'page-1', source: 'notion', externalId: 'page-1' })])
      store.reassignSource('page-1', 'local')
      store.clearPendingMove('page-1')

      store.mergeTasks('notion', [makeTask({ id: 'page-1', source: 'notion' })])

      expect(store.tasks.length).toBe(2)
    })

    it('keeps the moved task through a fetch of the target that does not know it yet', () => {
      store.setTasks([makeTask({ id: 'a' })])
      store.reassignSource('a', 'notion')

      store.mergeTasks('notion', [])

      expect(store.task('a')).toMatchObject({ source: 'notion', externalId: null })
    })

    it('keeps the earlier local createdAt when the target reports its own creation time', () => {
      store.setTasks([makeTask({ id: 'a', createdAt: new Date('2026-01-01T00:00:00Z') })])
      store.reassignSource('a', 'notion')
      store.completeMoveCreate('a', 'page-9')
      store.clearPendingSync('a')
      store.clearPendingMove('a')

      store.mergeTasks('notion', [makeTask({ id: 'page-9', source: 'notion', createdAt: new Date('2026-10-28T00:00:00Z') })])

      expect(store.task('a')?.createdAt).toEqual(new Date('2026-01-01T00:00:00Z'))
    })

    it('keeps the earlier createdAt when the stored value is a string (hydrated from JSON)', () => {
      store.setTasks([makeTask({ id: 'n', source: 'notion', externalId: 'page-9', createdAt: '2026-01-01T00:00:00.000Z' as unknown as Date })])

      store.mergeTasks('notion', [makeTask({ id: 'page-9', source: 'notion', createdAt: new Date('2026-10-28T00:00:00Z') })])

      expect(new Date(store.task('n')!.createdAt as Date).toISOString()).toBe('2026-01-01T00:00:00.000Z')
    })

    it('takes the fetched createdAt when it is earlier or the local one is missing', () => {
      store.setTasks([makeTask({ id: 'n', source: 'notion', externalId: 'page-9' }), makeTask({ id: 'm', source: 'notion', externalId: 'page-8', createdAt: new Date('2026-05-01') })])

      store.mergeTasks('notion', [
        makeTask({ id: 'page-9', source: 'notion', createdAt: new Date('2026-02-01') }),
        makeTask({ id: 'page-8', source: 'notion', createdAt: new Date('2026-03-01') }),
      ])

      expect(store.task('n')?.createdAt).toEqual(new Date('2026-02-01'))
      expect(store.task('m')?.createdAt).toEqual(new Date('2026-03-01'))
    })
  })

  describe('column position survives the move', () => {
    it('the board keeps the task in its column order', () => {
      const board = useBoardStore()
      store.setTasks([makeTask({ id: 'a' }), makeTask({ id: 'b' })])
      board.reconcileColumnsWithTasks(store.tasks)
      const before = board.columnByTaskStatus(TaskStatus.Open)?.taskOrder.slice()

      store.reassignSource('b', 'notion')
      store.mergeTasks('notion', [])

      expect(board.columnByTaskStatus(TaskStatus.Open)?.taskOrder).toEqual(before)
    })
  })
})
