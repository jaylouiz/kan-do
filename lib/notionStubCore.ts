/**
 * @module notionStubCore
 * @description The platform-free half of the Notion stub (#1036): token flags, page shapes, paging and write merging.
 * Two stubs run on it: the server stub (`server/utils/notionStub.ts`, behind the `/api/notion/*` routes in dev and E2E;
 * it adds fixture loading from disk and the recorded responses) and Kan-do Next's in-app stub
 * (`lib/kandoNextNotionStub.ts`, the desktop test build, which has no server). A change to how the stub answers lands
 * here once, so both stubs stay alike. No Node or browser API in this file.
 */

/** Sentinel API token that activates the Notion stub */
export const NOTION_STUB_API_KEY = 'notion_test_stub'

/**
 * True for the sentinel token and its session variants (`notion_test_stub:<session>`).
 * The session suffix only scopes the page state.
 */
export const isStubToken = (token?: string | null): token is string =>
  token === NOTION_STUB_API_KEY || (token?.startsWith(`${NOTION_STUB_API_KEY}:`) ?? false)

/**
 * True for a stub token carrying `status=native` (`notion_test_stub:status=native:<session>`):
 * the stub then behaves like a database whose `Status` property is Notion's native Status type
 * (#312) instead of a `select`.
 */
export const stubNativeStatus = (token?: string | null): boolean =>
  !!token && isStubToken(token) && /(?:^|:)status=native(?::|$)/.test(token)

export const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))

export interface StubPage {
  id: string
  object?: string
  properties: Record<string, unknown>
  [key: string]: unknown
}

/** One database of the stub (`tests/fixtures/notion/databases.json`), in the shape the setup routes answer with. */
export interface StubDatabase {
  id: string
  title: string
  dataSources: Array<{ id: string; name: string | null; databaseId?: string; databaseTitle?: string }>
}

/** Upper bound for the `pages=<n>` flag, so a typo cannot allocate an endless session. */
const MAX_STUB_PAGES = 2000

/** The total page count a stub token asks for (`notion_test_stub:pages=250:<session>`), or null. */
export const stubPageCount = (token?: string | null): number | null => {
  if (!token || !isStubToken(token)) return null
  const match = /(?:^|:)pages=(\d+)(?::|$)/.exec(token)
  return match ? Math.min(Number(match[1]), MAX_STUB_PAGES) : null
}

/** Synthetic Today task `stub-filler-NNN` that pads a session past the fixture pages. */
export const fillerPage = (index: number): StubPage => {
  const number = String(index).padStart(3, '0')
  return {
    object: 'page',
    id: `stub-filler-${number}`,
    properties: {
      Name: { title: [{ plain_text: `Füllaufgabe ${number}` }] },
      Status: { select: { name: 'Today', color: 'blue' } },
    },
  }
}

/** Rewrites a page's `Status` from the fixture's select shape to Notion's native Status shape. */
export const toNativeStatus = (page: StubPage): void => {
  const current = page.properties['Status'] as { select?: { name?: string; color?: string } | null } | undefined
  if (!current || !('select' in current)) return
  page.properties['Status'] = { type: 'status', status: current.select ?? null }
}

/**
 * The pages a new (hand-written fixture) session starts with: the fixture pages, fillers up to `pages=`, the
 * `subItemPages` (the `tasks-subitems` fixture) for a `subitems` token, native Status.
 */
export const initialStubPages = (token: string | null | undefined, fixturePages: StubPage[], subItemPages: StubPage[] = []): StubPage[] => {
  const pages = clone(fixturePages)
  const total = stubPageCount(token) ?? 0
  for (let index = 1; pages.length < total; index++) pages.push(fillerPage(index))
  if (stubSubItems(token)) pages.push(...clone(subItemPages))
  if (stubNativeStatus(token)) pages.forEach(toNativeStatus)
  return pages
}

// ---------------------------------------------------------------------------
// Sub-items (#949)
// ---------------------------------------------------------------------------

/**
 * True for a stub token carrying `subitems` (`notion_test_stub:subitems:<session>`, #949): the data source then has
 * Notion's sub-item relation pair (`Sub-item` / `Parent item`), the session adds the `tasks-subitems` fixture pages
 * (a parent with three sub-items, one with a sub-item of its own), and a write of either side updates the other, as
 * Notion keeps a dual relation in step.
 */
export const stubSubItems = (token?: string | null): boolean =>
  !!token && isStubToken(token) && /(?:^|:)subitems(?::|$)/.test(token)

const STUB_SUB_ITEM = 'Sub-item'
const STUB_PARENT_ITEM = 'Parent item'

/** A second self relation pair not named like Notion's sub-items (#1061): the settings offer it to pick by hand. */
const STUB_STEPS = 'Schritte'
const STUB_STEP_OF = 'Übergeordneter Schritt'

/**
 * The sub-item relation pair of a data source, in Notion's schema shape (a dual relation on itself), and a second self
 * pair (`Schritte`, #1061: the fixture's grandchild lists the parent under it). Only the first pair is kept in step.
 */
const stubSubItemSchema = (dataSourceId: string): Record<string, unknown> => ({
  [STUB_SUB_ITEM]: { id: 'prop-sub-item', name: STUB_SUB_ITEM, type: 'relation', relation: { data_source_id: dataSourceId, type: 'dual_property', dual_property: { synced_property_name: STUB_PARENT_ITEM } } },
  [STUB_PARENT_ITEM]: { id: 'prop-parent-item', name: STUB_PARENT_ITEM, type: 'relation', relation: { data_source_id: dataSourceId, type: 'dual_property', dual_property: { synced_property_name: STUB_SUB_ITEM } } },
  [STUB_STEPS]: { id: 'prop-steps', name: STUB_STEPS, type: 'relation', relation: { data_source_id: dataSourceId, type: 'dual_property', dual_property: { synced_property_name: STUB_STEP_OF } } },
  [STUB_STEP_OF]: { id: 'prop-step-of', name: STUB_STEP_OF, type: 'relation', relation: { data_source_id: dataSourceId, type: 'dual_property', dual_property: { synced_property_name: STUB_STEPS } } },
})

/** The schema of data source `dataSourceId` for `token`: `schema`, plus the sub-item pair for a `subitems` token. */
export const stubSchemaFor = (token: string | null | undefined, schema: Record<string, unknown>, dataSourceId: string): Record<string, unknown> =>
  stubSubItems(token) ? { ...schema, ...stubSubItemSchema(dataSourceId) } : schema

const relationOf = (page: StubPage | undefined, name: string): string[] => {
  const list = (page?.properties[name] as { relation?: Array<{ id?: string }> } | undefined)?.relation
  return Array.isArray(list) ? list.flatMap((entry) => (typeof entry?.id === 'string' ? [entry.id] : [])) : []
}

const withRelation = (page: StubPage, name: string, ids: string[]): StubPage =>
  ({ ...page, properties: { ...page.properties, [name]: { type: 'relation', relation: ids.map((id) => ({ id })), has_more: false } } })

/**
 * `pages` with the other side of the sub-item pair kept in step after `pageId` was written with `properties`
 * (a `subitems` token only; any other token gets `pages` back unchanged).
 */
export const mirrorStubSubItems = (token: string | null | undefined, pages: StubPage[], pageId: string, properties: Record<string, unknown>): StubPage[] => {
  if (!stubSubItems(token)) return pages
  const next = [...pages]
  const written = () => next.find((page) => page.id === pageId)
  if (STUB_PARENT_ITEM in properties) {
    const parents = relationOf(written(), STUB_PARENT_ITEM)
    next.forEach((page, index) => {
      const children = relationOf(page, STUB_SUB_ITEM)
      const listed = children.includes(pageId)
      const wanted = parents.includes(page.id)
      if (listed && !wanted) next[index] = withRelation(page, STUB_SUB_ITEM, children.filter((id) => id !== pageId))
      if (!listed && wanted) next[index] = withRelation(page, STUB_SUB_ITEM, [...children, pageId])
    })
  }
  if (STUB_SUB_ITEM in properties) {
    const children = relationOf(written(), STUB_SUB_ITEM)
    next.forEach((page, index) => {
      const parents = relationOf(page, STUB_PARENT_ITEM)
      if (children.includes(page.id) && !parents.includes(pageId)) next[index] = withRelation(page, STUB_PARENT_ITEM, [pageId])
      if (!children.includes(page.id) && parents.includes(pageId)) next[index] = withRelation(page, STUB_PARENT_ITEM, parents.filter((id) => id !== pageId))
    })
  }
  return next
}

/** Notion's maximum (and default) `page_size` for a data-source query. */
const STUB_MAX_PAGE_SIZE = 100
const STUB_CURSOR_PREFIX = 'stub-cursor:'

/**
 * One page of a data-source query over `pages`, shaped like Notion's response: `page_size` (default and maximum 100)
 * rows from the offset in `startCursor`, plus `has_more` / `next_cursor`. The cursor (`stub-cursor:<offset>`) is
 * opaque to clients. The query `filter` is ignored. An unknown cursor fails like Notion's 400.
 */
export const queryPageSlice = (
  pages: StubPage[],
  options: { pageSize?: number; startCursor?: string } = {},
): { results: StubPage[]; has_more: boolean; next_cursor: string | null } => {
  const pageSize = Math.min(Math.max(Math.trunc(options.pageSize ?? STUB_MAX_PAGE_SIZE) || STUB_MAX_PAGE_SIZE, 1), STUB_MAX_PAGE_SIZE)
  let offset = 0
  if (options.startCursor !== undefined) {
    const raw = options.startCursor.startsWith(STUB_CURSOR_PREFIX) ? options.startCursor.slice(STUB_CURSOR_PREFIX.length) : ''
    offset = /^\d+$/.test(raw) ? Number(raw) : -1
    if (offset < 0 || offset > pages.length) throw stubFailureError(400)
  }
  const end = offset + pageSize
  const hasMore = end < pages.length
  return {
    results: pages.slice(offset, end),
    has_more: hasMore,
    next_cursor: hasMore ? `${STUB_CURSOR_PREFIX}${end}` : null,
  }
}

/**
 * Notion answers a written `title` / `rich_text` with `plain_text` on each part; the stub stores the write
 * shape, so a later read (a refresh) would see an empty title. Adds the `plain_text` Notion would return.
 */
export const withPlainText = (properties: Record<string, unknown>): Record<string, unknown> => {
  const next = clone(properties)
  for (const value of Object.values(next)) {
    if (typeof value !== 'object' || value === null) continue
    for (const key of ['title', 'rich_text'] as const) {
      const parts = (value as Record<string, unknown>)[key]
      if (!Array.isArray(parts)) continue
      for (const part of parts as Array<{ text?: { content?: string }; plain_text?: string }>) {
        if (part.plain_text === undefined && typeof part.text?.content === 'string') part.plain_text = part.text.content
      }
    }
  }
  return next
}

/** A written page (`properties` merged in Notion's read shape). */
export const mergeStubPage = (current: StubPage | undefined, pageId: string, properties: Record<string, unknown>): StubPage => {
  const base = current ?? { object: 'page', id: pageId, properties: {} }
  return { ...base, properties: { ...base.properties, ...withPlainText(properties) } }
}

/** A new page built from written properties (Notion write shape). */
export const newStubPage = (id: string, properties: Record<string, unknown>, now: Date = new Date()): StubPage => ({
  object: 'page',
  id,
  created_time: now.toISOString(),
  last_edited_time: now.toISOString(),
  properties: withPlainText(properties),
})

/** One data source of `databases` with `properties` as its schema, as Notion's `data_sources/{id}` answers; null when unknown. */
export const stubDataSourceObject = (databases: StubDatabase[], id: string, properties: Record<string, unknown>) => {
  for (const database of databases) {
    const source = database.dataSources.find((candidate) => candidate.id === id)
    if (!source) continue
    return {
      object: 'data_source' as const,
      id: source.id,
      title: [{ plain_text: source.name ?? '' }],
      parent: { type: 'database_id' as const, database_id: source.databaseId ?? database.id },
      properties,
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Failure injection
// ---------------------------------------------------------------------------
//
// A stub token carrying `fail=<status>` (e.g. `notion_test_stub:fail=401:<session>`)
// makes every Notion route answer as if Notion had returned that status, through
// the same `handleNotionError` mapping real errors take.

export const FAILURE_CODES: Record<number, string> = {
  400: 'validation_error',
  401: 'unauthorized',
  403: 'restricted_resource',
  404: 'object_not_found',
  409: 'conflict_error',
  429: 'rate_limited',
  500: 'internal_server_error',
  502: 'bad_gateway',
  503: 'service_unavailable',
}

/** The status a stub token asks to fail with, or null for a normal stub token. */
export const stubFailureStatus = (token?: string | null): number | null => {
  if (!token || !isStubToken(token)) return null
  const match = /(?:^|:)fail=(\d{3})(?::|$)/.exec(token)
  return match ? Number(match[1]) : null
}

/**
 * The status a stub token asks only `create-task` to fail with (`notion_test_stub:create-fail=400:<session>`),
 * or null. Reads and updates stay healthy, so a board loads and syncs while a create is refused (#321).
 */
export const stubCreateFailureStatus = (token?: string | null): number | null => {
  if (!token || !isStubToken(token)) return null
  const match = /(?:^|:)create-fail=(\d{3})(?::|$)/.exec(token)
  return match ? Number(match[1]) : null
}

/** An error shaped like the client's `APIResponseError` for the given status. */
export const stubFailureError = (status: number, message?: string, code?: string): Error =>
  Object.assign(new Error(message ?? `Simulated Notion failure (${status})`), {
    name: 'APIResponseError',
    status,
    code: code ?? FAILURE_CODES[status] ?? 'internal_server_error',
  })
