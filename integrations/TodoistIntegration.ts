import { TodoistApi } from "@todoist/sdk";
import type { CustomFetch } from "@todoist/sdk";
import { TaskStatus } from "~/types/taskStatus";
import type { Subtask, Task } from "~/types/task";
import type { ITodoistTask } from "~/types/todoistTask";
import type { ITodoistLabel } from "~/types/todoistLabel";
import type { ITodoistProject } from "~/types/todoistProject";
import { useErrorHandler } from '~/composables/useErrorHandler';
import { priorityToTodoist, todoistToPriority } from '~/lib/priority';

/** Same limit as `NotionClientAPI`'s `DEFAULT_TIMEOUT_MS`. */
export const TODOIST_TIMEOUT_MS = 10000;

const COMPLETED_PAGE_SIZE = 200;
const COMPLETED_PAGE_CAP = 10;

/** How many tasks a restore retry creates at most when each one it finds was deleted meanwhile (`createTask`, #1029). */
const RESTORE_CREATE_CAP = 5;

/** Page size of the open-tasks read (the API's maximum). */
const OPEN_PAGE_SIZE = 200;
/** Guard against a cursor that never ends: 100 pages are 20 000 open tasks. Reaching it fails the fetch, a part is never shown. */
const OPEN_PAGE_CAP = 100;

type SdkTask = Awaited<ReturnType<TodoistApi['getTask']>>;

const TIMEOUT_MESSAGE_PREFIX = 'Todoist request timeout after';

/**
 * Thrown when a Todoist request exceeds its timeout and was aborted.
 *
 * Deliberately not named `TimeoutError`: the SDK retries those (3x) and a hung write must fail fast.
 * The message contains "timeout" so `isNetworkError` (offline path, delete queueing) recognises it.
 */
export class TodoistTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`${TIMEOUT_MESSAGE_PREFIX} ${timeoutMs}ms`);
    this.name = 'TodoistTimeoutError';
  }
}

/**
 * Whether `error` is our request timeout. The SDK rewraps every failure as `TodoistRequestError(error.message)`,
 * which drops the class and name, so the message is the only thing that survives.
 */
export const isTodoistTimeoutError = (error: unknown): boolean =>
  error instanceof TodoistTimeoutError ||
  (error instanceof Error && error.message.startsWith(TIMEOUT_MESSAGE_PREFIX));

/**
 * Builds the `customFetch` handed to `TodoistApi`: every request (headers and body) is aborted via a
 * real `AbortController` after `timeoutMs`, so a request that never settles cannot block the per-task
 * status-write chain in `useTaskSync` (#159). The SDK passes its own 30s timeout and signal; the
 * shorter of the two wins and the SDK signal is forwarded. The body is read inside the timeout.
 *
 * @param timeoutMs Upper bound for one request
 * @param fetchImpl Underlying fetch, resolved lazily from the global when omitted
 */
export function createTimeoutFetch(timeoutMs: number = TODOIST_TIMEOUT_MS, fetchImpl?: typeof fetch): CustomFetch {
  return async (url, options) => {
    const { timeout, signal: callerSignal, ...init } = options ?? {};
    const effectiveMs = timeout !== undefined && timeout > 0 ? Math.min(timeout, timeoutMs) : timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new TodoistTimeoutError(effectiveMs)), effectiveMs);
    const forwardCallerAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) forwardCallerAbort();
    else callerSignal?.addEventListener('abort', forwardCallerAbort, { once: true });

    try {
      const response = await (fetchImpl ?? fetch)(url, { ...init, signal: controller.signal });
      const text = await response.text();
      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        headers: Object.fromEntries(response.headers.entries()),
        text: async () => text,
        json: async () => JSON.parse(text) as unknown,
      };
    } catch (error) {
      // Engines that reject an aborted fetch with a generic AbortError (older WebKit) lose our reason
      if (controller.signal.reason instanceof TodoistTimeoutError) throw controller.signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', forwardCallerAbort);
    }
  };
}

/**
 * Splits a Todoist list into the tasks kan-do shows as cards and the sub tasks of each (#940). A task whose parent is
 * in the list is a row of the furthest ancestor the list holds (children of children too, depth first, each level in
 * Todoist's `childOrder`); a task without a parent, or whose parent the list lacks, stays a task as before. A task
 * named twice (completed today and still listed as open) counts once, the first one.
 * @returns `tasks` in the order of the list, and the rows of each task that has some, keyed by the task's Todoist id
 */
export function groupSubtasks(items: readonly ITodoistTask[]): { tasks: ITodoistTask[]; rowsByTask: Map<string, Subtask[]> } {
  const byId = new Map<string, ITodoistTask>();
  for (const item of items) if (!byId.has(item.id)) byId.set(item.id, item);
  const childrenOf = new Map<string, ITodoistTask[]>();
  const tasks: ITodoistTask[] = [];
  for (const item of byId.values()) {
    const parent = item.parentId !== null && item.parentId !== item.id ? byId.get(item.parentId) : undefined;
    if (!parent) tasks.push(item);
    else childrenOf.set(parent.id, [...(childrenOf.get(parent.id) ?? []), item]);
  }
  const rowsByTask = new Map<string, Subtask[]>();
  const seen = new Set<string>();
  const collect = (task: ITodoistTask): void => {
    const rows: Subtask[] = [];
    seen.add(task.id);
    const walk = (parentId: string): void => {
      const children = [...(childrenOf.get(parentId) ?? [])].sort((a, b) => (a.childOrder ?? 0) - (b.childOrder ?? 0));
      for (const child of children) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        rows.push({ id: child.id, title: child.content ?? 'Ohne Titel', done: child.isCompleted !== false, externalId: child.id });
        walk(child.id);
      }
    };
    walk(task.id);
    if (rows.length > 0) rowsByTask.set(task.id, rows);
  };
  for (const task of [...tasks]) collect(task);
  // Items that name each other as parent (no root reaches them): the first is a task, so nothing is lost
  for (const item of byId.values()) {
    if (seen.has(item.id)) continue;
    tasks.push(item);
    collect(item);
  }
  return { tasks, rowsByTask };
}

export class TodoistIntegration {
  private apiToken: string;
  private todoistApi: TodoistApi;
  private timeoutFetch: CustomFetch = createTimeoutFetch();
  private todoistLabels: Array<ITodoistLabel> = [];
  private todoistProjects: Array<ITodoistProject> = [];

  constructor(apiToken: string) {
    this.apiToken = apiToken;
    this.todoistApi = new TodoistApi(apiToken, { customFetch: this.timeoutFetch });
  }

  /**
   * Retrieves the tasks kan-do holds for Todoist: every open task of the account, whatever its due date (#357:
   * one kan-do sees for the first time starts under "Alle Aufgaben", `TodoistSource.startsNotPlanned`), and the
   * tasks completed today.
   * Completed tasks from previous days are not included.
   *
   * @returns The open tasks and the ones completed today
   */
  async getActiveBoardTasks(): Promise<Array<Task>> {
    if (!this.apiToken) {
      const { handleError } = useErrorHandler();
      handleError('No Todoist API token configured', 'task_sync');
      return [];
    }

    try {
      return await this.fetchActiveBoardTasks();
    } catch (error) {
      this.handleError(error, 'Error in getActiveBoardTasks');
      return [];
    }
  }

  /**
   * Same as `getActiveBoardTasks`, but a failure rejects instead of being reported and turned into an
   * empty list, so a caller that syncs several sources (the task source adapter, #318) can tell a failed
   * fetch from an empty one and mark the source's health without a toast. The labels, projects and active
   * tasks requests decide the fetch: any of them failing rejects it. The tasks completed today are optional
   * enrichment (`getCompletedBoardTasks`) and never fail the fetch.
   * @throws On a missing token and when the labels, projects or active tasks request fails
   */
  async fetchActiveBoardTasks(): Promise<Array<Task>> {
    return (await this.fetchActiveBoardList()).tasks;
  }

  /**
   * Same as `fetchActiveBoardTasks`, and says whether the read of today's completed tasks failed (#952):
   * `doneTasksPartial` is then true, since a task or sub task completed today is missing from the list and must not
   * read as deleted (`FetchedTasks.doneTasksPartial`, #994).
   * @throws Like `fetchActiveBoardTasks`
   */
  async fetchActiveBoardList(): Promise<{ tasks: Task[]; doneTasksPartial: boolean }> {
    if (!this.apiToken) {
      throw new Error('No Todoist API token configured');
    }

    this.todoistLabels = await this.getTodoistLabels();
    this.todoistProjects = await this.getTodoistProjects();

    // Step 1: Get Completed Tasks (from today), best effort
    const completed = await this.getCompletedBoardTasks();

    // Step 2: every open task (all pages), decides the fetch
    const open = await this.getOpenTodoistTasks();

    // Step 3 (#940): a task under another task of the list is a row of that task's checklist, never a card
    const { tasks, rowsByTask } = groupSubtasks([...(completed ?? []), ...open]);
    return {
      tasks: this.mapTodoistTaskArrayToTaskArray(tasks).map((task) => {
        const rows = rowsByTask.get(task.externalId ?? '');
        return rows ? { ...task, subtasks: rows } : task;
      }),
      doneTasksPartial: completed === null,
    };
  }

  /**
   * The tasks completed today. Optional enrichment, as before #318: a failing completed-tasks request
   * (#343) is skipped, so the active tasks still arrive and the source stays healthy. `null` when it failed.
   */
  private async getCompletedBoardTasks(): Promise<ITodoistTask[] | null> {
    try {
      return await this.getCompletedTodayTasks();
    } catch (error) {
      if (import.meta.dev) console.warn('Skipping the completed Todoist tasks of today:', error);
      return null;
    }
  }

  /**
   * Creates a sub task (#940): an open child task of `parentId` with `title` at the 1-based position `order` (none: where
   * Todoist puts it; the repeat of a create that only settles a deleted row, #1065).
   * One Sync API `item_add` whose `uuid` and `temp_id` are `requestId` (#1028): Todoist runs a command `uuid` once and
   * answers a repeat of the same command with the id it created first (`temp_id_mapping`, keyed by the `temp_id`), so a
   * repeat after an unknown outcome makes no second child (verified live 2026-12-03, `npm run todoist:sandbox -- probe`,
   * check 4; a REST create ignores `X-Request-Id`, check 2). Resolves to the new task's id. Throws on failure; a
   * command Todoist answered without creating anything (an error in `sync_status`, or `ok` without a mapping) throws
   * with `createRefused: true`, so the caller can make the next attempt a new one.
   */
  async addSubtask(parentId: string, row: { title: string; order?: number; requestId: string }): Promise<string> {
    const { requestId } = row;
    const answer = await this.written(
      () => this.todoistApi.sync({
        commands: [{ type: 'item_add', uuid: requestId, tempId: requestId, args: { content: row.title || 'Untitled', parentId, ...(row.order === undefined ? {} : { childOrder: row.order }) } }],
      }),
      { refused: (error) => typeof error === 'object' && error !== null && 'syncStatus' in error },
    );
    const id = answer.tempIdMapping?.[requestId];
    if (!id) throw Object.assign(new Error(`Todoist did not map sub task create ${requestId} to a task`), { createRefused: true });
    return String(id);
  }

  /** Writes the title or the 1-based position of a sub task (#940). Throws on failure. */
  async updateSubtask(id: string, change: { title?: string; order?: number }): Promise<void> {
    await this.written(() => this.todoistApi.updateTask(id, {
      ...(change.title !== undefined ? { content: change.title || 'Untitled' } : {}),
      ...(change.order !== undefined ? { order: change.order } : {}),
    }));
  }

  /**
   * This method will mark a Todoist task as completed with the Todoist api
   * @param id ID of the task within Todoist that should be marked as completed
   * @throws On every failure (#168, #159), so `useTaskSync` reports it once and does not record the write
   * as synced. The request timeout is rethrown as is; other errors are wrapped with a "Todoist:" prefix.
   */
  async completeTask(id: string): Promise<void> {
    await this.confirmed(() => this.todoistApi.closeTask(id), `Todoist did not confirm completing task ${id}`);
  }

  /** Reopens a completed Todoist task. Throws on every failure like `completeTask`. */
  async reopenTask(id: string): Promise<void> {
    await this.confirmed(() => this.todoistApi.reopenTask(id), `Todoist did not confirm reopening task ${id}`);
  }

  /**
   * Deletes the task in Todoist. Not recoverable: callers commit it only after the undo window (#99).
   * Throws on failure so the caller can queue (offline) or restore the task.
   */
  async deleteTask(id: string): Promise<void> {
    const isSuccess = await this.todoistApi.deleteTask(id);
    if (!isSuccess) {
      throw new Error(`Todoist did not confirm deleting task ${id}`);
    }
  }

  /**
   * Creates the task in Todoist for a restore from kan-do's trash (#422): due today; the time box as `<n>min` label, the
   * project by the task's topic. One Sync API `item_add` whose `uuid` and `temp_id` are `requestId` (#1029, the same
   * mechanism as `addSubtask`, #1028): Todoist runs a command `uuid` once and answers a repeat with the id it created first,
   * so a retry of the restore after a lost answer makes no second task. A task that was done is completed right after;
   * if only that fails the created task is still returned with the status Todoist holds (Open), which the adapter turns
   * into a pending completion (`TodoistSource.restore`, #781).
   * Resolves to the new task (its Todoist id as `externalId`). Throws when the task could not be created; a command
   * Todoist answered without creating anything (an error in `sync_status`, or `ok` without a mapping) throws with
   * `createRefused: true`, so the caller can make the next attempt a new one.
   *
   * `options.confirmMapped` (a retry after a create in doubt): the task the id maps to may have been deleted since it
   * landed (the user deleted the copy a fetch showed). It is read (`holdsTask`); one Todoist no longer holds is created
   * once more under the next id of a series derived from `requestId` (`<id>_2`, `<id>_3`, …), so a lost answer on that
   * create is deduplicated by the next retry too, which walks the same series (a repeat answers with its first task).
   * After `RESTORE_CREATE_CAP` ids that all map to deleted tasks it gives up with `createRefused` (the caller starts over).
   */
  async createTask(task: Task, requestId: string, options: { confirmMapped?: boolean } = {}): Promise<Task> {
    if (!this.todoistProjects.length) this.todoistProjects = await this.getTodoistProjects();
    const project = task.topic ? this.todoistProjects.find((el) => el.name === task.topic) : undefined;
    let todoistId: string | null = null;
    for (let attempt = 1; attempt <= RESTORE_CREATE_CAP && todoistId === null; attempt++) {
      const id = await this.addRestoredTask(task, project, attempt === 1 ? requestId : `${requestId}_${attempt}`);
      if (!options.confirmMapped || await this.holdsTask(id)) todoistId = id;
    }
    if (todoistId === null) {
      throw Object.assign(new Error(`Todoist deleted every task restore create ${requestId} made`), { createRefused: true });
    }
    let heldOpen = false;
    if (task.status === TaskStatus.Done) {
      try {
        await this.completeTask(todoistId);
      } catch (error) {
        // The task exists now: rejecting would make a retry create a second one. The status says what Todoist holds
        // (open), so the caller can have the next push complete it (#781)
        heldOpen = true;
        if (import.meta.dev) console.warn('Todoist restore: the task was created but not completed', error);
      }
    }
    return { ...task, id: todoistId, externalId: todoistId, source: 'todoist', ...(heldOpen ? { status: TaskStatus.Open } : {}) };
  }

  /** The `item_add` of `createTask`: resolves to the id Todoist maps `requestId` to. */
  private async addRestoredTask(task: Task, project: ITodoistProject | undefined, requestId: string): Promise<string> {
    const answer = await this.written(
      () => this.todoistApi.sync({
        commands: [{
          type: 'item_add',
          uuid: requestId,
          tempId: requestId,
          args: {
            content: task.title,
            ...(task.notes ? { description: task.notes } : {}),
            priority: priorityToTodoist(task.priority),
            ...(task.timeBoxSeconds ? { labels: [`${Math.round(task.timeBoxSeconds / 60)}min`] } : {}),
            ...(project ? { projectId: project.id } : {}),
            due: { string: 'today' },
          },
        }],
      }),
      { refused: (error) => typeof error === 'object' && error !== null && 'syncStatus' in error },
    );
    const mapped = answer.tempIdMapping?.[requestId];
    if (!mapped) throw Object.assign(new Error(`Todoist did not map task create ${requestId} to a task`), { createRefused: true });
    return String(mapped);
  }

  /**
   * Whether Todoist still holds the task `id` (#1029): false when it answers 404 or lists the task as deleted. Used by a
   * restore retry whose request id Todoist maps to a task it created earlier, which may have been deleted since.
   * Throws on any other failure (the outcome is unknown).
   */
  async holdsTask(id: string): Promise<boolean> {
    try {
      const task = await this.todoistApi.getTask(id);
      return !task.isDeleted;
    } catch (error) {
      const status = (error as { httpStatusCode?: unknown } | null)?.httpStatusCode;
      if (status === 404) return false;
      if (isTodoistTimeoutError(error)) throw error;
      const original = error instanceof Error ? error.message : String(error);
      throw new Error(`Todoist: ${original}`, { cause: error });
    }
  }

  /**
   * Every open task of the account. `getTasks` is paged by cursor (#357: one page was read, so a larger account
   * showed only its first page): follows `nextCursor` to the end. A failure on any page rejects the whole read, and
   * so does a cursor that repeats or does not end within `OPEN_PAGE_CAP` pages: a part of the list would make
   * `mergeTasks` drop the rest.
   */
  private async getOpenTodoistTasks(): Promise<ITodoistTask[]> {
    const tasks: ITodoistTask[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < OPEN_PAGE_CAP; page++) {
      const response: { results: SdkTask[]; nextCursor: string | null } =
        await this.todoistApi.getTasks({ cursor, limit: OPEN_PAGE_SIZE });
      tasks.push(...response.results.map((item) => this.toTodoistTask(item)));
      const next = response.nextCursor;
      if (!next) return tasks;
      if (next === cursor) throw new Error('Todoist: the task list did not advance (repeated cursor)');
      cursor = next;
    }
    throw new Error(`Todoist: the task list did not end after ${OPEN_PAGE_CAP} pages (${tasks.length} tasks read)`);
  }

  /**
   * The tasks completed during the user's local day (API v1 `tasks/completed/by_completion_date`, #343).
   * `since` is inclusive, `until` exclusive; the next day comes from the calendar constructor so a DST
   * change does not shift it. Follows `nextCursor`, capped at `COMPLETED_PAGE_CAP` pages.
   */
  private async getCompletedTodayTasks(): Promise<ITodoistTask[]> {
    const now = new Date();
    const since = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const until = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toISOString();

    const tasks: ITodoistTask[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < COMPLETED_PAGE_CAP; page++) {
      const response: { items: SdkTask[]; nextCursor: string | null } =
        await this.todoistApi.getCompletedTasksByCompletionDate({ since, until, cursor, limit: COMPLETED_PAGE_SIZE });
      tasks.push(...response.items.map((item) => this.toTodoistTask(item)));
      if (!response.nextCursor) break;
      cursor = response.nextCursor;
    }
    return tasks;
  }

  /** Maps an SDK task (open or completed) to the shape the board mapper reads. */
  private toTodoistTask(item: SdkTask): ITodoistTask {
    return {
      ...item,
      isCompleted: item.checked,
      // the SDK parses `addedAt` into a Date; the board mapper keeps ISO strings
      createdAt: item.addedAt ? new Date(item.addedAt).toISOString() : null,
      assignee: null,
      assigner: null,
      due: null,
      parentId: item.parentId ?? null,
      sectionId: item.sectionId ?? null,
      commentCount: 0,
    };
  }

  private async getTodoistLabels(): Promise<ITodoistLabel[]> {
    const response = await this.todoistApi.getLabels();
    return response.results as ITodoistLabel[];
  }

  private async getTodoistProjects(): Promise<ITodoistProject[]> {
    const response = await this.todoistApi.getProjects();
    return response.results.map((p) => ({
      id: p.id,
      name: p.name,
      color: p.color,
      order: p.childOrder,
      commentCount: 0,
      isShared: p.isShared ?? false,
      isFavorite: p.isFavorite,
      isInboxProject: ('inboxProject' in p && Boolean(p.inboxProject)),
      url: p.url,
    }));
  }

  /* HELPER METHODS */

  private mapTodoistTaskArrayToTaskArray(
    todoistArray: Array<ITodoistTask>,
  ): Array<Task> {
    return todoistArray.map((todoistTask) => {
      let timeBoxSeconds: null | number = null;
      // HANDLE TIMEBOX LABELS
      // look for timebox label and set timebox value accordingly:
      todoistTask.labels?.forEach((label) => {
        const minutes = this.parseTimeLabelToMinutes(label);
        if (minutes !== null) {
          timeBoxSeconds = minutes * 60;
        }
      });
      // GET PROJECT INFORMATION
      const project = this.todoistProjects.find(
        (el) => el.id === todoistTask.projectId,
      );
      // FINALLY ADD TASK TO STORE
      const todoistId = todoistTask.id?.toString() ?? null;
      return {
        id: todoistId,
        externalId: todoistId,
        title: todoistTask.content ?? "Ohne Titel",
        notes: todoistTask.description,
        status:
          todoistTask.isCompleted === false ? TaskStatus.Open : TaskStatus.Done,
        priority: todoistToPriority(todoistTask.priority),
        timeBoxSeconds,
        timeSpentSeconds: 0,
        topic: project?.name ?? null,
        topicColorCode: project?.color ?? null,
        activity: null, // Todoist doesn't have activity concept
        timerId: null,
        isUnplanned: false, // TODO: Implement unplanned detection via labels or custom fields
        source: "todoist" as const,
      };
    });
  }

  /**
   * Checks a Todoist label for being a time box label and returns the corresponding number of minutes.
   * @param label - The time label to parse.
   * @returns The number of minutes parsed from the label, or null if no valid time label is found.
   */
  private parseTimeLabelToMinutes(label: string): number | null {
    const matchArray = /([0-9]+)min/gi.exec(label);
    if (matchArray !== null && matchArray[1]) {
      return Number.parseInt(matchArray[1]);
    }
    return null;
  }

  /**
   * Runs a status write and turns every failure into a rejection. The timeout error keeps its identity
   * (`isTodoistTimeoutError` matches the message prefix); anything else mentions Todoist so
   * `getErrorMessageKey` maps it to `errors.todoistSyncFailed` and keeps the original text for `isNetworkError`.
   */
  private async confirmed(write: () => Promise<boolean>, unconfirmedMessage: string): Promise<void> {
    let isSuccess: boolean;
    try {
      isSuccess = await write();
    } catch (error) {
      if (isTodoistTimeoutError(error)) throw error;
      const original = error instanceof Error ? error.message : String(error);
      throw new Error(`Todoist: ${original}`, { cause: error });
    }
    if (!isSuccess) {
      throw new Error(unconfirmedMessage);
    }
  }

  /**
   * Runs a write that resolves to a value; failures are turned into rejections like `confirmed` does. An error
   * `options.refused` accepts (Todoist answered and wrote nothing) is rethrown with `createRefused: true`.
   */
  private async written<T>(write: () => Promise<T>, options: { refused?: (error: unknown) => boolean } = {}): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (isTodoistTimeoutError(error)) throw error;
      const original = error instanceof Error ? error.message : String(error);
      const wrapped = new Error(`Todoist: ${original}`, { cause: error });
      throw options.refused?.(error) ? Object.assign(wrapped, { createRefused: true }) : wrapped;
    }
  }

  /**
   * Standardized error handling for Todoist integration
   */
  private handleError(error: unknown, errContext: string): void {
    const { handleError } = useErrorHandler();
    handleError(error as Error, 'todoist_setup');
    // Still log to console for debugging
    console.error(`[TodoistIntegration] ${errContext}:`, error);
  }
}
