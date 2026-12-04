/**
 * @module integrations/sources/TodoistSource
 * @description Thin adapter over `TodoistIntegration`. Not wired to any UI as a second source yet (#320).
 * Every call rejects on failure, a fetch included (`fetchActiveBoardTasks`), so a failed Todoist fetch is
 * distinguishable from an empty one.
 *
 * The integration (and with it the Todoist SDK, 321 kB) is imported on the first call, never statically (#275):
 * `useTaskSources` imports this adapter on every board, and a board without Todoist must not download the SDK.
 * `tests/config/lazy-sdk.test.ts` fails on a static import.
 */
import type { CreateUncertain, Subtask, Task } from '~/types/task'
import type { IntegrationHealth } from '~/types/integration'
import { TaskStatus } from '~/types/taskStatus'
import type { TodoistIntegration } from '~/integrations/TodoistIntegration'
import { SOURCE_CAPABILITIES, externalIdOf } from '~/lib/taskSources'
import { SourceNotConfiguredError, type FetchedTasks, type RestoreContext, type TaskSourceAdapter } from './types'

export interface TodoistSourceDeps {
  apiToken: () => string | null | undefined
  health: () => IntegrationHealth
}

const NO_TOKEN = 'Todoist API token is not set'

/**
 * One load for every call and every adapter (adapters are built per call, `useTaskSources`). A load that fails (the
 * browser went offline before the chunk was fetched) is forgotten, so the next call tries again; the failure itself is a
 * `TypeError`, which `isNetworkError` already treats as "offline".
 */
let integrationModule: Promise<typeof import('~/integrations/TodoistIntegration')> | null = null
function loadIntegration() {
  integrationModule ??= import('~/integrations/TodoistIntegration').catch((error: unknown) => {
    integrationModule = null
    throw error
  })
  return integrationModule
}

export class TodoistSource implements TaskSourceAdapter {
  readonly id = 'todoist' as const
  readonly syncsTime = false
  /** Todoist knows open and completed only: Jetzt and Wartet are kan-do's (#357). */
  readonly holdsOnlyOpenDone = true
  /** A Todoist task kan-do sees for the first time starts under "Alle Aufgaben" (#357); a card it already holds stays where it is (#387). */
  readonly startsNotPlanned = true
  /** No create yet; sub tasks are Todoist's child tasks (#940). */
  readonly capabilities = SOURCE_CAPABILITIES.todoist!
  /** Closing a task closes its open child tasks; reopening a child reopens its parent (#940). */
  readonly closesSubtasksWithTask = true

  constructor(private readonly deps: TodoistSourceDeps) {}

  isConfigured(): boolean {
    return !!this.deps.apiToken()
  }

  /** The token, read when the call is made; throws `SourceNotConfiguredError` without one, before anything is loaded. */
  private token(): string {
    const token = this.deps.apiToken()
    if (!token) throw new SourceNotConfiguredError('todoist', NO_TOKEN)
    return token
  }

  /** Loads the integration (once per page) and builds an instance for `token`. */
  private async load(token: string): Promise<TodoistIntegration> {
    const { TodoistIntegration } = await loadIntegration()
    return new TodoistIntegration(token)
  }

  // Every method reads the token and what it needs from `task` before its first `await`: `task` is the live store
  // object and loading the integration yields, so a second status change made meanwhile must not rewrite this call's
  // write (two quick moves of one card: `useTaskSync.todoistFailure.test.ts`).

  async fetchActive(): Promise<Task[]> {
    return (await this.load(this.token())).fetchActiveBoardTasks()
  }

  /** The same list, with whether its completed tasks and sub tasks may be incomplete (#952, #994: the completed-today read failed). */
  async fetchActiveList(): Promise<FetchedTasks> {
    const { tasks, doneTasksPartial } = await (await this.load(this.token())).fetchActiveBoardList()
    return { tasks, partialNotPlanned: [], doneTasksPartial }
  }

  /** The plan lives in kan-do only (the user's decision of 2026-11-16): nothing about it is written to Todoist. */
  notPlannedHold(): null {
    return null
  }

  create(): Promise<Task> {
    return Promise.reject(new Error('Creating tasks in Todoist is not supported'))
  }

  async update(task: Task, change: { previousStatus?: TaskStatus } = {}): Promise<Task | null> {
    // Read first: a missing token fails the push as before, so the source stays marked broken
    const token = this.token()
    // Todoist stores only the done state: only a change of it writes (#781). A done task pushed for another reason (a
    // priority, time box, done day or time edit, a retry after the completion landed) arrives with `previousStatus`
    // Done and is not closed again, since a recurring task would skip an occurrence; an unknown held state writes nothing
    const held = change.previousStatus
    const write = task.status === TaskStatus.Done
      ? (held !== undefined && held !== TaskStatus.Done ? 'complete' : null)
      : held === TaskStatus.Done ? 'reopen' : null
    if (!write) return null // nothing to write: do not load the SDK chunk (offline it would reject and strand a pendingSync)
    const externalId = externalIdOf(task)
    const todoist = await this.load(token)
    // One request, never more: a close of the parent also closes its open children in Todoist (#940); kan-do keeps the
    // rows as they are and reopens the open ones after a reopen of the parent (`closesSubtasksWithTask`)
    if (write === 'complete' && externalId) await todoist.completeTask(externalId)
    else if (write === 'reopen' && externalId) await todoist.reopenTask(externalId)
    return null
  }

  async remove(task: Task): Promise<void> {
    const token = this.token()
    const externalId = externalIdOf(task)
    await (await this.load(token)).deleteTask(externalId)
  }

  /**
   * Todoist deleted the task for good: restoring creates it anew (new `externalId`, the app `id` stays). A done task
   * whose completion failed after the create (Todoist holds it open) keeps its status and comes back with a marker that
   * says so, so the next push completes it once (#781). Its sub tasks went with it (#940): the rows come back without
   * their old ids and with a marker that says Todoist holds none, so the next push creates them under the new task.
   *
   * The create is sent under `ctx.requestId` (#1029), which the caller keeps across retries of the same restore, so a
   * retry after a lost answer is the same command and Todoist answers it with the task it created first. A retry after a
   * create in doubt (`ctx.createUncertain`) has that task confirmed: one the user deleted meanwhile is created anew.
   * Without a request id (a caller that keeps none) the create goes out under a new one.
   */
  async restore(task: Task, ctx?: RestoreContext): Promise<Task> {
    const token = this.token()
    const snapshot = { ...task }
    const requestId = ctx?.requestId ?? `restore_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`
    const confirmMapped = ctx?.createUncertain !== undefined
    const created = await (await this.load(token)).createTask(snapshot, requestId, { confirmMapped })
    const heldOpen = snapshot.status === TaskStatus.Done && created.status !== TaskStatus.Done
    const rows = (snapshot.subtasks ?? []).map(({ id, title, done }): Subtask => ({ id, title, done }))
    const pending = heldOpen || rows.length > 0
    return {
      ...snapshot,
      ...created,
      id: snapshot.id,
      source: 'todoist',
      externalId: created.externalId ?? created.id,
      status: snapshot.status,
      ...(rows.length > 0 ? { subtasks: rows } : {}),
      ...(pending
        ? {
          pendingSync: {
            since: Date.now(), attempts: 0, lastError: null,
            upstreamDone: heldOpen ? false : snapshot.status === TaskStatus.Done,
            ...(rows.length > 0 ? { subtasksHeld: [] } : {}),
          },
        }
        : {}),
    }
  }

  // Sub tasks (#940): one Todoist child task per row. Each call reads the token before its first `await`, as above.

  async addSubtask(parent: Task, row: Subtask, order: number, requestId: string): Promise<string> {
    const token = this.token()
    const parentId = externalIdOf(parent)
    const { title } = row
    return (await this.load(token)).addSubtask(parentId, { title, order, requestId })
  }

  async updateSubtask(externalId: string, change: { title?: string; done?: boolean; order?: number }): Promise<void> {
    const token = this.token()
    const { title, done, order } = change
    const todoist = await this.load(token)
    if (title !== undefined || order !== undefined) await todoist.updateSubtask(externalId, { ...(title !== undefined ? { title } : {}), ...(order !== undefined ? { order } : {}) })
    if (done === true) await todoist.completeTask(externalId)
    else if (done === false) await todoist.reopenTask(externalId)
  }

  async removeSubtask(externalId: string): Promise<void> {
    const token = this.token()
    await (await this.load(token)).deleteTask(externalId)
  }

  /**
   * A row deleted while its create had not resolved (#1065): the create is repeated under its request id, so Todoist
   * answers with the child it made (#1028) or makes it now, and that child is deleted. A repeat Todoist refuses made
   * nothing, and a delete answered 404 finds the child gone already: both are done. Without a request id there is nothing
   * to identify the child by.
   */
  async removeLandedSubtask(parent: Task, pending: { requestId?: string; createUncertain?: CreateUncertain }): Promise<void> {
    const token = this.token()
    const { requestId } = pending
    if (requestId === undefined) return
    const todoist = await this.load(token)
    let childId: string
    try {
      childId = await todoist.addSubtask(externalIdOf(parent), { title: pending.createUncertain?.title ?? '', requestId })
    } catch (error) {
      if ((error as { createRefused?: unknown } | null)?.createRefused === true) return
      throw error
    }
    try {
      await todoist.deleteTask(childId)
    } catch (error) {
      if ((error as { httpStatusCode?: number } | null)?.httpStatusCode === 404) return
      throw error
    }
  }

  archivesAsStatus(): boolean {
    return false
  }

  health(): IntegrationHealth {
    return this.deps.health()
  }
}
