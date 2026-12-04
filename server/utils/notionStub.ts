import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { RecordingVariant } from './notionRecording'
import {
  clone,
  initialStubPages,
  isStubToken,
  mergeStubPage,
  mirrorStubSubItems,
  newStubPage,
  queryPageSlice,
  stubDataSourceObject,
  stubFailureError,
  stubNativeStatus,
  stubPageCount,
  stubSchemaFor,
  stubSubItems,
  type StubDatabase,
  type StubPage,
} from '~/lib/notionStubCore'
import {
  RECORDED_FAILURES,
  recordedDataSource,
  recordedDatabases,
  recordedError,
  recordedNewPage,
  recordedPages,
  recordedQueryEnvelope,
  recordedReadShape,
} from './notionStubRecorded'

type _NotionFixtureName = 'databases' | 'database-schema' | 'tasks' | 'ping'

const FIXTURE_ROOT = join(process.cwd(), 'tests', 'fixtures', 'notion')

const fixtureCache = new Map<string, unknown>()

// The platform-free half (token flags, page shapes, paging, writes) is shared with Kan-do Next's in-app stub (#1036)
export { NOTION_STUB_API_KEY, stubNativeStatus, stubFailureStatus, stubCreateFailureStatus, stubFailureError, stubSubItems } from '~/lib/notionStubCore'
export type { StubPage } from '~/lib/notionStubCore'

/**
 * Returns true when the Notion stub should be used instead of the real API.
 * Activated by either:
 *  - E2E_NOTION_STUB=1 environment variable (server-wide, e.g. set in playwright.config.ts)
 *  - token === NOTION_STUB_API_KEY or `${NOTION_STUB_API_KEY}:<session>` (per-request sentinel, only in dev/preview)
 */
export const isNotionStubEnabled = (token?: string): boolean => {
  const flag = process.env.E2E_NOTION_STUB
  if (flag === '1' || flag === 'true') return true
  // Guard sentinel token to non-production environments (runtime equivalent of __NOTION_STUB_ALLOWED__)
  const tokenStubAllowed =
    process.env.NOTION_STUB_ENABLED === 'true' ||
    process.env.NODE_ENV !== 'production'
  return tokenStubAllowed && isStubToken(token)
}


/**
 * The recording a stub token replays (#995): `notion_test_stub:data=recorded:<session>` serves real Notion responses
 * recorded from the sandbox (`notionStubRecorded.ts`) instead of the hand-written fixtures; with `status=native` the
 * recording of a native Status database. Null without the flag.
 */
export const stubRecordedVariant = (token?: string | null): RecordingVariant | null => {
  if (!token || !isStubToken(token) || !/(?:^|:)data=recorded(?::|$)/.test(token)) return null
  return stubNativeStatus(token) ? 'status' : 'select'
}

/** Keeps the other side of the sub-item pair in step after `pageId` was written with `properties` (stub `subitems` only, #949). */
const mirrorSessionSubItems = (token: string | undefined, pageId: string, properties: Record<string, unknown>): void => {
  if (!stubSubItems(token)) return
  const session = sessionFor(token)
  for (const page of mirrorStubSubItems(token, [...session.values()], pageId, properties)) session.set(page.id, page)
}

const loadFixture = (name: string): unknown => {
  if (!fixtureCache.has(name)) {
    const filePath = join(FIXTURE_ROOT, `${name}.json`)
    const raw = readFileSync(filePath, 'utf-8')
    fixtureCache.set(name, JSON.parse(raw))
  }
  return fixtureCache.get(name)!
}


/** The databases the setup flow lists: `databases.json`, or the recorded database for a `data=recorded` token. */
export const getStubbedDatabases = <T>(token?: string | null): T => {
  const variant = stubRecordedVariant(token)
  return clone((variant ? recordedDatabases(variant) : loadFixture('databases')) as T)
}

export const getStubbedDatabaseSchema = <T>(variant?: string): T => {
  const fixtureName = variant ? `database-schema-${variant}` : 'database-schema'
  const filePath = join(FIXTURE_ROOT, `${fixtureName}.json`)
  
  if (existsSync(filePath)) {
    return clone(loadFixture(fixtureName) as T)
  }
  
  return clone(loadFixture('database-schema') as T)
}

export const getStubbedTasks = <T>(variant?: string): T => {
  const fixtureName = variant ? `tasks-${variant}` : 'tasks'
  const filePath = join(FIXTURE_ROOT, `${fixtureName}.json`)
  
  if (existsSync(filePath)) {
    return clone(loadFixture(fixtureName) as T)
  }
  
  return clone(loadFixture('tasks') as T)
}

export const getStubbedPing = <T>(): T => clone(loadFixture('ping') as T)

export interface StubDataSource {
  object: 'data_source'
  id: string
  title: Array<{ plain_text: string }>
  parent: { type: 'database_id'; database_id: string }
  properties: Record<string, unknown>
}

export const getStubbedDataSources = <T extends { id: string; name: string | null; location: { type?: string; database_id?: string; page_id?: string } | null }[]>(token?: string | null): T => {
  const databases = getStubbedDatabases<Array<{ id: string; dataSources: Array<{ id: string; name: string | null; databaseId: string }> }>>(token)
  const flattened = databases.flatMap((database) =>
    database.dataSources.map((source) => ({
      id: source.id,
      name: source.name ?? null,
      location: {
        type: 'database_id',
        database_id: source.databaseId ?? database.id,
      },
    })),
  )
  return clone(flattened) as T
}

/**
 * One data source as `GET data_sources/<id>` returns it (Notion-Version 2025-09-03):
 * `title` array, `parent.database_id` and `properties` (the database-schema fixture).
 * The name and database come from `databases.json`; an unknown id fails with 404. A `status=native`
 * token gets the schema with a native Status property (`database-schema-status` fixture). A `data=recorded` token gets
 * the recorded data source as Notion sent it.
 */
export const getStubbedDataSource = <T = StubDataSource>(id: string, token?: string | null): T => {
  const variant = stubRecordedVariant(token)
  if (variant) {
    const source = recordedDataSource(variant)
    if (source.id !== id) throw stubFailureError(404)
    return source as unknown as T
  }
  const schema = getStubbedDatabaseSchema<Record<string, unknown>>(stubNativeStatus(token) ? 'status' : undefined)
  const source = stubDataSourceObject(getStubbedDatabases<StubDatabase[]>(), id, stubSchemaFor(token, schema, id))
  if (!source) throw stubFailureError(404)
  return source as T
}

// ---------------------------------------------------------------------------
// In-memory page state
// ---------------------------------------------------------------------------
//
// Writes (update-task, tasks PATCH) are applied to an in-memory copy of the
// tasks fixture so that a later page retrieve or data-source query reflects them.
// State lives per server process and is keyed by the request token: E2E seed
// helpers use a unique `notion_test_stub:<session>` token per test, so parallel
// specs never share state. The first access for a token starts from the fixture.

/** Upper bound on remembered sessions; the oldest is dropped beyond it. */
const MAX_STUB_SESSIONS = 200

const stubSessions = new Map<string, Map<string, StubPage>>()

/** A filler page in a recorded session: a recorded page's keys, every property empty but the title and Status Today. */
const recordedFillerPage = (variant: RecordingVariant, index: number): StubPage => {
  const number = String(index).padStart(3, '0')
  return recordedNewPage(variant, `stub-filler-${number}`, {
    Name: { title: [{ text: { content: `Füllaufgabe ${number}` } }] },
    Status: { [variant]: { name: 'Today' } },
  }) as StubPage
}

const sessionFor = (token?: string): Map<string, StubPage> => {
  const key = token ?? ''
  let session = stubSessions.get(key)
  if (!session) {
    const variant = stubRecordedVariant(token)
    if (variant) {
      session = new Map((recordedPages(variant) as StubPage[]).map((page) => [page.id, page]))
      const total = stubPageCount(token) ?? 0
      for (let index = 1; session.size < total; index++) {
        const page = recordedFillerPage(variant, index)
        session.set(page.id, page)
      }
    } else {
      const subItemPages = stubSubItems(token) ? (loadFixture('tasks-subitems') as StubPage[]) : []
      session = new Map(initialStubPages(token, getStubbedTasks<StubPage[]>(), subItemPages).map((page) => [page.id, page]))
    }
    stubSessions.set(key, session)
    if (stubSessions.size > MAX_STUB_SESSIONS) {
      const oldest = stubSessions.keys().next().value
      if (oldest !== undefined) stubSessions.delete(oldest)
    }
  }
  return session
}

/** All stub pages for this token, with any writes applied. Archived pages are not part of the database any more. */
export const getStubPages = (token?: string): StubPage[] => clone([...sessionFor(token).values()].filter((page) => page.archived !== true))

/** The trash flags of a page: `archived`, plus Notion's `in_trash` and a new `last_edited_time` in a recorded session. */
const trashed = (token: string | undefined, page: StubPage, archived: boolean): StubPage =>
  stubRecordedVariant(token)
    ? { ...page, archived, in_trash: archived, last_edited_time: new Date().toISOString() }
    : { ...page, archived }

/** A recorded session answers a page it does not hold like Notion: the recorded 404 (#995). */
const assertRecordedPage = (token: string | undefined, page: StubPage | undefined, pageId: string): void => {
  const variant = stubRecordedVariant(token)
  if (!page && variant) throw recordedFailureError(variant, 'error-page-not-found', pageId)
}

/** Notion's answer to an archive of a page that is in the trash already (sandbox probe 2026-12-04, #1076). */
export const STUB_PAGE_IN_TRASH_MESSAGE = "Can't edit block that is archived. You must unarchive the block before editing."

/**
 * Archives a page like Notion's trash: a data-source query no longer returns it, a retrieve still does. A recorded session
 * 404s an unknown page; a page already in the trash answers Notion's 400 (#1076).
 */
export const archiveStubPage = (token: string | undefined, pageId: string): void => {
  const session = sessionFor(token)
  const current = session.get(pageId)
  assertRecordedPage(token, current, pageId)
  if (current?.archived === true) throw stubFailureError(400, STUB_PAGE_IN_TRASH_MESSAGE, 'validation_error')
  if (current) session.set(pageId, trashed(token, current, true))
}

/** Takes an archived page out of the trash again. False when the stub has no such page (Notion: 404). */
export const unarchiveStubPage = (token: string | undefined, pageId: string): boolean => {
  const session = sessionFor(token)
  const current = session.get(pageId)
  assertRecordedPage(token, current, pageId)
  if (!current) return false
  session.set(pageId, trashed(token, current, false))
  return true
}

/**
 * One page of a data-source query, shaped like Notion's response: `page_size` (default and
 * maximum 100) rows from the offset in `startCursor`, plus `has_more` / `next_cursor`.
 * The cursor (`stub-cursor:<offset>`) is opaque to clients. Like the old unpaged stub,
 * the query `filter` is ignored. An unknown cursor fails like Notion's 400.
 */
export const queryStubPages = (
  token: string | undefined,
  options: { pageSize?: number; startCursor?: string } = {},
): { results: StubPage[]; has_more: boolean; next_cursor: string | null; [key: string]: unknown } => {
  const variant = stubRecordedVariant(token)
  return {
    // A recorded session answers in the recorded envelope (`type`, `page_or_data_source`, `request_id`)
    ...(variant ? recordedQueryEnvelope(variant) : {}),
    ...queryPageSlice(getStubPages(token), options),
  }
}

/** One stub page; an unknown id yields an empty page rather than an error, in a recorded session Notion's 404. */
export const getStubPage = (token: string | undefined, pageId: string): StubPage => {
  const page = sessionFor(token).get(pageId)
  assertRecordedPage(token, page, pageId)
  return clone(page ?? { object: 'page', id: pageId, properties: {} })
}

/** Merges written properties (Notion write shape) into the stored page and returns it. */
export const updateStubPage = (
  token: string | undefined,
  pageId: string,
  properties: Record<string, unknown>,
): StubPage => {
  const session = sessionFor(token)
  assertRecordedPage(token, session.get(pageId), pageId)
  const current = session.get(pageId) ?? { object: 'page', id: pageId, properties: {} }
  const variant = stubRecordedVariant(token)
  const next: StubPage = variant
    ? { ...current, last_edited_time: new Date().toISOString(), properties: { ...current.properties, ...recordedReadShape(variant, properties) } }
    : mergeStubPage(current, pageId, properties)
  session.set(pageId, next)
  mirrorSessionSubItems(token, pageId, properties)
  return clone(session.get(pageId) ?? next)
}

/** Adds a page built from written properties (Notion write shape) and returns it. */
export const createStubPage = (
  token: string | undefined,
  properties: Record<string, unknown>,
): StubPage => {
  const variant = stubRecordedVariant(token)
  if (variant) {
    const recorded = recordedNewPage(variant, crypto.randomUUID(), properties) as StubPage
    sessionFor(token).set(recorded.id, recorded)
    return clone(recorded)
  }
  const page = newStubPage(`stub-page-${crypto.randomUUID()}`, properties)
  sessionFor(token).set(page.id, page)
  mirrorSessionSubItems(token, page.id, properties)
  return clone(page)
}

// ---------------------------------------------------------------------------
// Failure injection
// ---------------------------------------------------------------------------
//
// A stub token carrying `fail=<status>` (e.g. `notion_test_stub:fail=401:<session>`)
// makes every Notion route answer as if Notion had returned that status, through
// the same `handleNotionError` mapping real errors take.

/** Named latency presets of the stub (#982): `typical` is what real Notion answers in (0.3-0.5 s per call), `slow` a bad day. */
export const STUB_LATENCY_PRESETS = { fast: 0, typical: 400, slow: 2500 } as const

/** Upper bound for `latency=<ms>`, so a typo cannot hang a request for minutes. */
const MAX_STUB_LATENCY_MS = 10_000

const parseLatency = (value: string | undefined): number | null => {
  if (!value) return null
  if (Object.hasOwn(STUB_LATENCY_PRESETS, value)) return STUB_LATENCY_PRESETS[value as keyof typeof STUB_LATENCY_PRESETS]
  return /^\d+$/.test(value) ? Math.min(Number(value), MAX_STUB_LATENCY_MS) : null
}

/**
 * The answer delay in ms a stub token asks for: `notion_test_stub:latency=slow:<session>` (a preset name or a number
 * of ms, capped). Without the option the `NOTION_STUB_LATENCY` environment variable (same values, e.g.
 * `NOTION_STUB_LATENCY=typical npm run dev:e2e`) sets it server-wide; the default is 0, so specs stay as fast as before.
 */
export const stubLatencyMs = (token?: string | null): number => {
  if (!token || !isStubToken(token)) return 0
  const match = /(?:^|:)latency=([a-z0-9]+)(?::|$)/.exec(token)
  return parseLatency(match?.[1]) ?? parseLatency(process.env.NOTION_STUB_LATENCY) ?? 0
}

/** A recorded Notion error (status, code, message) as the client's `APIResponseError`. */
const recordedFailureError = (variant: RecordingVariant, name: Parameters<typeof recordedError>[1], subject?: string): Error => {
  const { status, code, message } = recordedError(variant, name, subject)
  return stubFailureError(status, message, code)
}

/**
 * The error a `fail=<status>` token answers with: in a recorded session the recorded code and message where the
 * sandbox could provoke that status (`RECORDED_FAILURES`), else the synthetic one.
 */
export const stubTokenFailureError = (token: string | undefined, status: number): Error => {
  const variant = stubRecordedVariant(token)
  const recorded = RECORDED_FAILURES[status]
  return variant && recorded ? recordedFailureError(variant, recorded) : stubFailureError(status)
}

// ---------------------------------------------------------------------------
// Status property shape validation
// ---------------------------------------------------------------------------
//
// Notion rejects a filter or write whose key does not match the property's type. The stub
// mirrors that for the property named `Status` only (other properties stay loosely checked so
// existing specs keep working): a `status=native` token holds a native Status property, every
// other stub token a select. Messages copy Notion's.

const STUB_STATUS_PROPERTY = 'Status'

/** Describes how `value` misses the expected key (`both`, `neither` or the `other` key), or null when it fits. */
const wrongStatusKey = (value: unknown, expected: 'select' | 'status'): string | null => {
  if (typeof value !== 'object' || value === null) return null
  const other = expected === 'status' ? 'select' : 'status'
  const hasExpected = expected in value
  const hasOther = other in value
  if (hasExpected && hasOther) return 'both'
  if (!hasExpected && !hasOther) return 'neither'
  return hasOther ? other : null
}

const assertStubStatusFilter = (filter: unknown, expected: 'select' | 'status', variant: RecordingVariant | null): void => {
  if (typeof filter !== 'object' || filter === null) return
  const node = filter as { property?: unknown; or?: unknown; and?: unknown }
  for (const group of [node.or, node.and]) {
    if (Array.isArray(group)) group.forEach((child) => assertStubStatusFilter(child, expected, variant))
  }
  if (node.property !== STUB_STATUS_PROPERTY) return
  const wrong = wrongStatusKey(node, expected)
  // The recorded refusal is the one for the other type's key; `both` / `neither` keep the synthetic message
  if (variant && wrong !== null && wrong !== 'both' && wrong !== 'neither') throw recordedFailureError(variant, 'error-status-filter')
  if (wrong) {
    throw stubFailureError(
      400,
      `The property type in the database does not match the property type of the filter provided: database property ${expected} does not match filter ${wrong}`,
    )
  }
}

/**
 * Throws a 400 `validation_error` (passed through as 400 `NOTION_API_ERROR` by the routes, as in
 * production) when a query filter condition or written value for `Status` uses the wrong key
 * for the token's mode. Walks `or` / `and` groups recursively.
 */
export const assertStubStatusShape = (
  token: string | undefined,
  input: { filter?: unknown; properties?: Record<string, unknown> | null },
): void => {
  const expected = stubNativeStatus(token) ? 'status' : 'select'
  const variant = stubRecordedVariant(token)
  assertStubStatusFilter(input.filter, expected, variant)
  const wrongWrite = wrongStatusKey(input.properties?.[STUB_STATUS_PROPERTY], expected)
  if (variant && wrongWrite !== null && wrongWrite !== 'both' && wrongWrite !== 'neither') throw recordedFailureError(variant, 'error-status-write')
  if (wrongWrite) {
    throw stubFailureError(400, `${STUB_STATUS_PROPERTY} is expected to be ${expected}.`)
  }
}

/** Drops all stub page state (unit tests). */
export const resetNotionStubState = (): void => {
  stubSessions.clear()
}
