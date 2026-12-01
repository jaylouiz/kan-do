/**
 * @module seedBoard
 * @description The Local seed board (`?seed=local`): six tasks across Offen, Jetzt, Wartet and Erledigt with carry-over
 * cues, and the store blobs that hold it. Shared by the dev/E2E seed plugin (`plugins/e2e-seed.client.ts`, which also
 * builds its other modes on `seedTasksStore` and `seedBoardStore`) and Kan-do Next (#953, `plugins/01.kando-next.client.ts`),
 * which starts on this board and resets to it from the menu.
 */
import { localDateKey } from '~/utils/carryOver'
import { MARKER_MODEL } from '~/lib/taskPlanning'

/** A seeded task: the persisted task shape, loosely typed like the stored blob. */
export type SeedTask = { id: string, status: number } & Record<string, unknown>

type SeedSource = 'local' | 'notion'

/** The six tasks of the Local seed board, stamped relative to `now` (one task in Jetzt, the WIP limit). */
export function localSeedTasks(now: Date = new Date()): SeedTask[] {
  const at = now.toISOString()
  const yesterday = new Date(now.getTime() - 86_400_000).toISOString()
  return [
    // Rich task: activity + topic set, no timebox
    { id: 'seed-open-1', title: 'Konzept ausarbeiten', status: 0, priority: 2, activity: 'Planung', topic: 'Design', topicColorCode: '#6366f1', notes: 'Entwurf bis Ende der Woche fertigstellen.', timeSpentSeconds: 0, timeBoxSeconds: null, custom: {}, createdAt: at, updatedAt: at },
    // Timebox set, no time used yet
    { id: 'seed-open-2', title: 'Dokumentation lesen', status: 0, priority: 3, activity: null, topic: null, topicColorCode: null, timeSpentSeconds: 0, timeBoxSeconds: 2700, custom: {}, createdAt: at, updatedAt: at },
    // In progress: timebox with partial time already used (only 1 task in status 1)
    { id: 'seed-progress-1', title: 'Review schreiben', status: 1, priority: 1, activity: 'Entwicklung', topic: 'Backend', topicColorCode: '#10b981', timeSpentSeconds: 1800, timeBoxSeconds: 3600, custom: {}, createdAt: at, updatedAt: at },
    { id: 'seed-waiting-1', title: 'Blocker klären', status: 2, priority: 2, activity: null, topic: null, topicColorCode: null, notes: 'Warte auf Rückmeldung vom Team.', timeSpentSeconds: 0, timeBoxSeconds: null, custom: {}, createdAt: at, updatedAt: at },
    { id: 'seed-done-1', title: 'Retrospektive nachbereiten', status: 3, priority: 3, activity: 'Planung', topic: null, topicColorCode: null, timeSpentSeconds: 3600, timeBoxSeconds: 3600, completedAt: at, custom: {}, createdAt: yesterday, updatedAt: at },
    { id: 'seed-done-2', title: 'CI Pipeline optimieren', status: 3, priority: 3, activity: null, topic: null, topicColorCode: null, timeSpentSeconds: 1800, timeBoxSeconds: 1800, completedAt: yesterday, custom: {}, createdAt: yesterday, updatedAt: yesterday },
  ]
}

/** A carry-over cue counted through today (#99), so reloading the same day keeps the numbers. */
export function carriedFor(days: number, now: Date = new Date()) {
  return { firstOn: localDateKey(new Date(now.getTime() - days * 86_400_000)), days, lastOn: localDateKey(now), keptAtDays: null }
}

/** `tasks-store` for `list` in `source` (#326: Local tasks have no externalId, Notion tasks use their id). */
export function seedTasksStore(source: SeedSource, list: readonly { id: string, status: number }[], overrides: Record<string, unknown> = {}, now: Date = new Date()) {
  return {
    isLoading: false,
    lastSyncTimestamp: null,
    archivedTaskIds: [],
    deletedTaskIds: [],
    pendingTimeUpdates: {},
    customPropertyIndexes: {},
    taskOperationVersions: {},
    batchOperationInProgress: false,
    // The stamp of the marker model (#793): without it the first load reads the seed as data from before and drops
    // `notPlanned` from a seeded waiting task
    markerModel: MARKER_MODEL,
    carryOverByTaskId: {
      'seed-open-1': carriedFor(5, now),
      'seed-open-2': carriedFor(2, now),
      'seed-waiting-1': carriedFor(3, now),
    },
    pendingDeletes: {},
    tasks: list.map(task => ({ ...task, source, externalId: source === 'local' ? null : task.id })),
    ...overrides,
  }
}

/** `board-store` with the four columns ordered as `list`; Local is the default source, or Notion alone. */
export function seedBoardStore(source: SeedSource, list: readonly { id: string, status: number }[]) {
  const byStatus = (status: number) => list.filter(task => task.status === status).map(task => task.id)
  return {
    boardConfig: { sources: source === 'local' ? { connected: [], default: 'local' } : { connected: ['notion'], default: 'notion' } },
    columns: [
      { idClassSuffix: 'open', taskStatus: 0, taskOrder: byStatus(0), taskPositions: {} },
      { idClassSuffix: 'progress', taskStatus: 1, taskOrder: byStatus(1), taskPositions: {} },
      { idClassSuffix: 'waiting', taskStatus: 2, taskOrder: byStatus(2), taskPositions: {} },
      { idClassSuffix: 'done', taskStatus: 3, taskOrder: byStatus(3), taskPositions: {} },
    ],
    grouping: { enabled: false, key: null },
  }
}

/**
 * Every store of the Local seed board, keyed like `PERSISTED_KEYS`: board, tasks, and settings with the Fokus overlay
 * off (#394) and no intro hints. Keys it leaves out (trash, topic styles, statistics) start empty.
 */
export function localSeedStores(now: Date = new Date()): Record<string, unknown> {
  const tasks = localSeedTasks(now)
  return {
    'board-store': seedBoardStore('local', tasks),
    'tasks-store': seedTasksStore('local', tasks, {}, now),
    'settings-store': { focusEnabled: false },
  }
}
