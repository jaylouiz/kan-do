/**
 * @module seedScenarios
 * @description The prepared app states behind `?seed=<mode>` (`plugins/e2e-seed.client.ts`) and the "Szenario laden"
 * commands of Kan-do Next (#1036, `lib/kandoNext.ts`): one builder, so the dev seeds and the test app share one fixture
 * set. Pure: it returns what to write and what to remove, keyed like `PERSISTED_KEYS` (plus `kando-locale` and the legacy
 * `linearConfig` for `clear`); the caller writes it to `localStorage` (dev, E2E) or into the data file (Kan-do Next).
 * The Local board itself lives in `lib/seedBoard.ts`.
 * @responsibility
 * - One `SeedPlan` per mode and option, stamped relative to `now`
 * - Every mode but `clear` writes `settings-store` with the Fokus overlay off (`focus: true` turns it on) and removes
 *   the trash and the topic styles, so a seed starts clean
 */
import { LOCALE_STORAGE_KEY } from '~/utils/localeResolution'
import { dayKey } from '~/utils/recapDay'
import { buildDemoBoard } from '~/lib/demo-board'
import { buildDemoDayEndHistory, buildDemoStatisticsHistory, buildDemoWorkSessions } from '~/lib/demo-statistics-history'
import { freshIntroHints } from '~/lib/introHints'
import { isStubToken, NOTION_STUB_API_KEY } from '~/lib/notionStubCore'
import { carriedFor, localSeedTasks, seedBoardStore, seedTasksStore, type SeedTask } from '~/lib/seedBoard'

/** The modes the builder knows; `notion-sandbox` stays in the plugin (it fetches its config from the dev server). */
export const SEED_MODES = ['local', 'demo', 'dayclose', 'newday', 'newday-all', 'newday-back', 'newday-notice', 'notion', 'mixed', 'clear'] as const
export type SeedMode = (typeof SEED_MODES)[number]

export const isSeedMode = (value: string): value is SeedMode => (SEED_MODES as readonly string[]).includes(value)

/** The query options of `?seed=`, parsed. Each applies only to the modes its plugin doc names. */
export interface SeedOptions {
  /** `&focus=1`: the Fokus overlay on (the app default) */
  focus?: boolean
  /** `&hints=1` the welcome intro hints, `&hints=steps` the step hints of a returning user */
  hints?: 'welcome' | 'steps' | null
  /** local: `&subtasks=1` checklists on three cards (#940) */
  subtasks?: boolean
  /** dayclose: `&alldone=1` nothing left open */
  allDone?: boolean
  /** newday*: `&daysago=n` (default 1) */
  daysAgo?: number
  /** newday*: `&nomarker=1` no `lastNewDay` */
  noMarker?: boolean
  /** demo: `&backlog=1` ten not-planned tasks */
  backlog?: boolean
  /** mixed: `&default=local` makes Local the default source */
  defaultLocal?: boolean
  /** notion: `&subitems=1` the stub's sub-item relation and a parent with sub-items (#949) */
  subItems?: boolean
}

/** What a seed writes (`set`, JSON-serialisable blobs) and removes. */
export interface SeedPlan {
  set: Record<string, unknown>
  remove: string[]
}

/** True for the stub token and its session variants (`notion_test_stub:<flags/session>`). */
export const isNotionStubToken = (token: unknown): token is string => typeof token === 'string' && isStubToken(token)

/** `notionConfig` of the stub's database (`tests/fixtures/notion/databases.json`). */
export function stubNotionConfig(token: string = NOTION_STUB_API_KEY) {
  return {
    config: {
      token,
      databaseId: 'db-123',
      dataSourceId: 'ds-123',
      propertyMapping: {
        title: 'Name',
        status: 'Status',
        dueDate: null,
        priority: null,
        timeBox: 'Timebox',
        timeSpent: 'Aufwand',
        timeSpentUnit: 'minutes',
        customProperties: [],
      },
      statusMapping: { today: 'Today', doing: 'Doing', done: 'Done', waiting: 'Waiting' },
    },
  }
}

/** Every key `clear` removes: the integration state, the trash, the topic styles and the UI locale. */
const CLEAR_KEYS = ['board-store', 'tasks-store', 'notionConfig', 'settings-store', 'linearConfig', 'day-recap-store', 'trash-store', 'topic-styles', LOCALE_STORAGE_KEY]

/** The plan of `mode` with `options`, stamped relative to `now`. */
export function buildSeedPlan(mode: SeedMode, options: SeedOptions = {}, now: Date = new Date()): SeedPlan {
  if (mode === 'clear') return { set: {}, remove: [...CLEAR_KEYS] }

  const nowIso = now.toISOString()
  const yesterday = new Date(now.getTime() - 86_400_000).toISOString()
  const introHints = options.hints === 'welcome'
    ? { introHints: freshIntroHints() }
    : options.hints === 'steps' ? { introHints: { on: true, quietDay: null, hints: {}, ownJetzt: true } } : {}
  // Seeds keep the Fokus overlay off unless asked for; the app default is on. A seeded board starts with an empty
  // trash (#422) and no topic colours or symbols left over from a previous seed (#431).
  const set: Record<string, unknown> = { 'settings-store': { focusEnabled: options.focus === true, ...introHints } }
  const remove = ['trash-store', 'topic-styles']
  const plan = (stores: Record<string, unknown>): SeedPlan => ({ set: { ...set, ...stores }, remove: remove.filter(key => !(key in stores)) })

  const tasksStoreFor = (source: 'local' | 'notion', list: readonly { id: string, status: number }[], overrides: Record<string, unknown> = {}) =>
    seedTasksStore(source, list, overrides, now)

  switch (mode) {
    case 'local': {
      const tasks = localSeedTasks(now)
      const list = options.subtasks ? withSeedSubtasks(tasks) : tasks
      return plan({ 'board-store': seedBoardStore('local', tasks), 'tasks-store': tasksStoreFor('local', list) })
    }
    case 'demo': {
      const demo = buildDemoBoard(now, undefined, { backlog: options.backlog === true })
      return plan({
        'board-store': seedBoardStore('local', demo.tasks.filter(task => !task.notPlanned)),
        'tasks-store': tasksStoreFor('local', demo.tasks, { carryOverByTaskId: demo.carryOverByTaskId }),
        'topic-styles': { styles: demo.topicStyles },
        // The statistics backfill skips demo tasks, so the seed writes their records itself, plus eight weeks of history (#469)
        'taskStatistics': { completionRecords: [...buildDemoStatisticsHistory(), ...demo.completionRecords], dayEndInFlight: buildDemoDayEndHistory(), workSessions: buildDemoWorkSessions() },
      })
    }
    case 'dayclose': {
      const all = dayCloseTasks(now, nowIso, yesterday)
      const list = options.allDone ? all.filter(task => task.status === 3) : all
      return plan({
        'board-store': seedBoardStore('local', list),
        'tasks-store': tasksStoreFor('local', list, { carryOverByTaskId: options.allDone ? {} : dayCloseCarryOver(now) }),
      })
    }
    case 'newday':
    case 'newday-all':
    case 'newday-back':
    case 'newday-notice': {
      const daysAgo = Math.max(1, Math.floor(options.daysAgo ?? 1) || 1)
      const { done, undone, allDone, back, carryOver } = newDayTasks(now, daysAgo, yesterday)
      const list = mode === 'newday-all'
        ? allDone
        : mode === 'newday'
          ? [...done, ...undone]
          : [...(mode === 'newday-notice' ? [] : done), ...back, ...undone]
      const lastShown = new Date(now); lastShown.setDate(lastShown.getDate() - daysAgo - 1)
      // The day was last started fresh on the day of the marker: today is a day the user has not planned yet (#387)
      return plan({
        'board-store': seedBoardStore('local', list.filter(task => !('notPlanned' in task))),
        'tasks-store': tasksStoreFor('local', list, { carryOverByTaskId: mode === 'newday-all' ? {} : carryOver }),
        'day-recap-store': { lastShownDay: dayKey(lastShown), ...(options.noMarker ? {} : { lastNewDay: dayKey(lastShown) }) },
      })
    }
    case 'notion': {
      const tasks = localSeedTasks(now)
      return plan({
        'board-store': seedBoardStore('notion', tasks),
        'tasks-store': tasksStoreFor('notion', tasks),
        // `subItems` (#949): the stub's database has Notion's sub-item relation and a parent with sub-items (a session of
        // its own, so the stub's writes stay apart); the board asks on the parent's "Teilaufgaben" tab after the first fetch
        'notionConfig': stubNotionConfig(options.subItems ? `${NOTION_STUB_API_KEY}:subitems:${now.getTime().toString(36)}` : undefined),
      })
    }
    case 'mixed': {
      // Local + Notion side by side (#326): the Notion tasks are the stub's pages (tests/fixtures/notion/tasks.json),
      // so the Notion fetch keeps them; the Local tasks must survive that fetch.
      const row = (source: 'local' | 'notion') => (t: { id: string, title: string, status: number }) => ({
        priority: 2, activity: null, topic: null, topicColorCode: null, timeSpentSeconds: 0, timeBoxSeconds: null, custom: {},
        createdAt: nowIso, updatedAt: nowIso, ...t, source, externalId: source === 'notion' ? t.id : null,
      })
      const mixedTasks = [
        ...[
          { id: 'page-1', title: 'Fokusaufgabe vorbereiten', status: 0 },
          { id: 'page-2', title: 'Review Team Updates', status: 1 },
          { id: 'page-3', title: 'Blocker klären', status: 2 },
          { id: 'page-4', title: 'Retrospektive nachbereiten', status: 3 },
        ].map(row('notion')),
        ...[
          { id: 'local-open-1', title: 'Lokal: Einkauf planen', status: 0 },
          { id: 'local-waiting-1', title: 'Lokal: Antwort abwarten', status: 2 },
          { id: 'local-done-1', title: 'Lokal: Wäsche erledigt', status: 3 },
        ].map(row('local')),
      ]
      return plan({
        'board-store': { ...seedBoardStore('notion', mixedTasks), boardConfig: { sources: { connected: ['notion'], default: options.defaultLocal ? 'local' : 'notion' } } },
        // The store fields without tasks; the mixed tasks are already stamped
        'tasks-store': { ...tasksStoreFor('local', []), tasks: mixedTasks, carryOverByTaskId: {} },
        'notionConfig': stubNotionConfig(),
      })
    }
  }
}

/** `&subtasks=1` (#940): checklists on three cards: two of five done (Offen, with a topic), one of three (Jetzt), four of twelve (Wartet, no topic; the tab body scrolls). */
function withSeedSubtasks(tasks: SeedTask[]): SeedTask[] {
  const rows = (prefix: string, titles: string[], done: number) => titles.map((title, index) => ({ id: `${prefix}-${index + 1}`, title, done: index < done }))
  const subtasks: Record<string, { id: string, title: string, done: boolean }[]> = {
    'seed-open-1': rows('seed-sub-a', ['Ziele sammeln', 'Gliederung skizzieren', 'Erste Fassung schreiben', 'Feedback von Jana einholen', 'Überarbeiten'], 2),
    'seed-progress-1': rows('seed-sub-b', ['Änderungen durchlesen', 'Offene Fragen notieren', 'Kommentar abschicken'], 1),
    'seed-waiting-1': rows('seed-sub-c', ['Angebote einholen', 'Budget abstimmen', 'Termin mit Jana finden', 'Raum buchen', 'Agenda schreiben', 'Einladung verschicken',
      'Folien vorbereiten', 'Technik testen', 'Catering bestellen', 'Teilnehmerliste prüfen', 'Protokoll anlegen', 'Nachfassen'], 4),
  }
  return tasks.map(task => (subtasks[task.id] ? { ...task, subtasks: subtasks[task.id] } : task))
}

/**
 * Day-close review board (#98, #237). "Done today" at h hours ago, but never before this local midnight: shortly after
 * 00:00 `now - 4 h` is yesterday and the Done column would show only the "Gestern erledigt" note (#449). The clamp keeps
 * the order (h=1 newest) and stays at or before `now` from 00:00:40 on.
 */
function dayCloseTasks(now: Date, nowIso: string, yesterday: string): SeedTask[] {
  const startOfToday = new Date(now).setHours(0, 0, 0, 0)
  const hoursAgo = (h: number) => new Date(Math.max(now.getTime() - h * 3_600_000, startOfToday + (5 - h) * 10_000)).toISOString()
  return [
    { id: 'dc-done-1', title: 'Angebot an Kunden schicken', status: 3, priority: 2, activity: 'Planung', topic: 'Angebote', topicColorCode: null, timeSpentSeconds: 4500, timeBoxSeconds: 3600, completedAt: hoursAgo(1), custom: {}, createdAt: yesterday, updatedAt: nowIso },
    { id: 'dc-done-2', title: 'Steuerunterlagen sortieren', status: 3, priority: 3, activity: null, topic: 'Steuern', topicColorCode: null, timeSpentSeconds: 2700, timeBoxSeconds: 3600, completedAt: hoursAgo(2), custom: {}, createdAt: yesterday, updatedAt: nowIso },
    { id: 'dc-done-3', title: 'Kurze Rückfrage beantwortet (ohne erfasste Zeit)', status: 3, priority: 3, activity: null, topic: null, topicColorCode: null, timeSpentSeconds: 0, timeBoxSeconds: null, completedAt: hoursAgo(3), custom: {}, createdAt: nowIso, updatedAt: nowIso },
    { id: 'dc-done-4', title: 'Sehr langer Aufgabentitel, der in der Zusammenfassung sauber umbrechen muss, ohne die Zeile zu sprengen oder die Zeit zu verdrängen', status: 3, priority: 3, activity: null, topic: 'Angebote', topicColorCode: null, timeSpentSeconds: 1200, timeBoxSeconds: 1200, completedAt: hoursAgo(4), custom: {}, createdAt: yesterday, updatedAt: nowIso },
    { id: 'dc-done-old', title: 'Gestern erledigt (darf im Dialog nicht erscheinen)', status: 3, priority: 3, activity: null, topic: null, topicColorCode: null, timeSpentSeconds: 900, timeBoxSeconds: null, completedAt: yesterday, custom: {}, createdAt: yesterday, updatedAt: yesterday },
    { id: 'dc-progress-1', title: 'Präsentation vorbereiten', status: 1, priority: 1, activity: 'Entwicklung', topic: 'Backend', topicColorCode: '#10b981', timeSpentSeconds: 1800, timeBoxSeconds: 3600, custom: {}, createdAt: nowIso, updatedAt: nowIso },
    { id: 'dc-open-stale', title: 'Steuerberater anrufen', status: 0, priority: 2, activity: null, topic: null, topicColorCode: null, timeSpentSeconds: 0, timeBoxSeconds: null, custom: {}, createdAt: yesterday, updatedAt: yesterday },
    { id: 'dc-open-oldest', title: 'Altes Thema endlich klären', status: 0, priority: 3, activity: null, topic: null, topicColorCode: null, timeSpentSeconds: 0, timeBoxSeconds: null, custom: {}, createdAt: yesterday, updatedAt: yesterday },
    { id: 'dc-open-fresh', title: 'Neue Idee notieren', status: 0, priority: 3, activity: null, topic: null, topicColorCode: null, timeSpentSeconds: 0, timeBoxSeconds: null, custom: {}, createdAt: nowIso, updatedAt: nowIso },
    { id: 'dc-waiting-stale', title: 'Rückmeldung vom Vermieter', status: 2, priority: 2, activity: null, topic: null, topicColorCode: null, timeSpentSeconds: 0, timeBoxSeconds: null, custom: {}, createdAt: yesterday, updatedAt: yesterday },
  ]
}

function dayCloseCarryOver(now: Date) {
  return {
    'dc-open-stale': carriedFor(5, now), // past threshold: triage block
    'dc-open-oldest': carriedFor(9, now), // dots at cap + triage block
    'dc-waiting-stale': carriedFor(6, now), // Wartet: never gets the block
  }
}

/** New-day recap board (#385, #356): tasks done `daysAgo` days back, not archived; the open work carries over. */
function newDayTasks(now: Date, daysAgo: number, yesterday: string) {
  const doneAt = (hour: number, minute = 0) => { const d = new Date(now); d.setDate(d.getDate() - daysAgo); d.setHours(hour, minute, 0, 0); return d.toISOString() }
  const task = (t: { id: string, status: number } & Record<string, unknown>): SeedTask => ({ priority: 3, activity: null, topic: null, topicColorCode: null, timeSpentSeconds: 0, timeBoxSeconds: null, custom: {}, createdAt: yesterday, updatedAt: yesterday, ...t })
  const done = [
    task({ id: 'nd-done-1', title: 'Angebot an Kunden schicken', status: 3, priority: 2, activity: 'Planung', timeSpentSeconds: 4500, timeBoxSeconds: 3600, completedAt: doneAt(11, 15) }),
    task({ id: 'nd-done-2', title: 'Kurze Rückfrage beantwortet', status: 3, priority: 3, completedAt: doneAt(13) }),
    task({ id: 'nd-done-3', title: 'Steuerunterlagen sortieren', status: 3, timeSpentSeconds: 2700, completedAt: doneAt(14, 30) }),
    task({ id: 'nd-done-4', title: 'Sehr langer Aufgabentitel, der sauber umbrechen muss, ohne die Zeile zu sprengen', status: 3, timeSpentSeconds: 1200, completedAt: doneAt(15, 45) }),
  ]
  const undone = [
    task({ id: 'nd-open-1', title: 'Konzept ausarbeiten', status: 0, priority: 2, activity: 'Planung', topic: 'Design', topicColorCode: '#6366f1', timeBoxSeconds: 2700 }),
    task({ id: 'nd-waiting-1', title: 'Rückmeldung vom Vermieter', status: 2, priority: 2 }),
  ]
  const allDone = [...done, task({ id: 'nd-done-5', title: 'Retrospektive nachbereiten', status: 3, activity: 'Planung', timeSpentSeconds: 3600, timeBoxSeconds: 3600, completedAt: doneAt(17, 10) })]
  // #356: what the new day finds on a full board, and one task that was put aside before
  const back = [
    task({ id: 'nd-now-1', title: 'Präsentation vorbereiten', status: 1, priority: 1, activity: 'Entwicklung', topic: 'Backend', topicColorCode: '#10b981', timeSpentSeconds: 1800, timeBoxSeconds: 3600 }),
    task({ id: 'nd-open-2', title: 'Steuerberater anrufen', status: 0 }),
    task({ id: 'nd-held-1', title: 'Regal für den Keller aussuchen', status: 0, notPlanned: true }),
  ]
  return { done, undone, allDone, back, carryOver: { 'nd-open-1': carriedFor(2, now), 'nd-waiting-1': carriedFor(3, now) } }
}
