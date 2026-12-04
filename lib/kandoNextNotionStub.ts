/**
 * @module kandoNextNotionStub
 * @description Kan-do Next's in-app Notion stub (#1036): the desktop client sends Notion requests straight to
 * api.notion.com, and the test build has no server for the dev stub, so a Notion scenario is answered here, in Notion's
 * raw REST shapes. `NotionClientAPI` routes a stub token to `stubResponse` in a Kan-do Next build only; nothing leaves
 * the app. The page logic is the server stub's (`lib/notionStubCore.ts`), on the same fixtures
 * (`tests/fixtures/notion/`), so the mixed scenario finds its pages `page-1…4` here as on a dev server.
 * @responsibility
 * - The active stub: `localStorage` key `STUB_STATE_KEY` (outside `PERSISTED_KEYS`, never in the data file) holds the stub
 *   token and the pages, so a write survives a restart. A scenario load replaces or ends it; the Keychain is never touched
 * - Answer search, database, data source, data-source query (paged), page get, create, update, archive and unarchive;
 *   anything else is Notion's 404. A `fail=<status>` token fails every request like the server stub
 */
import databasesFixture from '~/tests/fixtures/notion/databases.json'
import schemaFixture from '~/tests/fixtures/notion/database-schema.json'
import schemaStatusFixture from '~/tests/fixtures/notion/database-schema-status.json'
import tasksFixture from '~/tests/fixtures/notion/tasks.json'
import subItemsFixture from '~/tests/fixtures/notion/tasks-subitems.json'
import {
  FAILURE_CODES,
  initialStubPages,
  isStubToken,
  mergeStubPage,
  mirrorStubSubItems,
  newStubPage,
  queryPageSlice,
  stubDataSourceObject,
  stubFailureStatus,
  stubNativeStatus,
  stubSchemaFor,
  stubSubItems,
  type StubDatabase,
  type StubPage,
} from '~/lib/notionStubCore'

/** The active stub: its token and pages. Outside `PERSISTED_KEYS`, so neither the data file nor a scenario load's webview clear-out holds it. */
export const STUB_STATE_KEY = 'kando-next-notion-stub'

/** The token a Notion scenario runs with (a session of its own, so its pages are apart from any other stub state). */
export const NEXT_STUB_TOKEN = 'notion_test_stub:kando-next'

/** The token of the Notion scenario with sub-items (#949): the stub's `subitems` flag on a session of its own. */
export const NEXT_SUBITEMS_STUB_TOKEN = 'notion_test_stub:subitems:kando-next'

/** The token Kan-do Next runs a Notion scenario on, from the stub token its seed plan wrote (only the flags carry over). */
export const nextStubTokenFor = (seedToken: string): string => (stubSubItems(seedToken) ? NEXT_SUBITEMS_STUB_TOKEN : NEXT_STUB_TOKEN)

interface StubState {
  token: string
  /** null until the first request: the session then starts from the fixtures */
  pages: StubPage[] | null
}

function readState(): StubState | null {
  try {
    const raw = JSON.parse(localStorage.getItem(STUB_STATE_KEY) ?? 'null') as Partial<StubState> | null
    if (!raw || !isStubToken(raw.token)) return null
    return { token: raw.token, pages: Array.isArray(raw.pages) ? raw.pages as StubPage[] : null }
  } catch {
    return null
  }
}

function writeState(state: StubState): void {
  try {
    localStorage.setItem(STUB_STATE_KEY, JSON.stringify(state))
  } catch {
    // The pages stay as the fixtures on the next start: a test app's stub, nothing is lost that matters
  }
}

/** Starts a fresh stub for `token` (a scenario load): the next request starts from the fixtures. */
export function startNotionStub(token: string = NEXT_STUB_TOKEN): void {
  writeState({ token, pages: null })
}

/** Ends the stub (a scenario without Notion, or a disconnect): the next start uses the Keychain token again. */
export function endNotionStub(): void {
  try {
    localStorage.removeItem(STUB_STATE_KEY)
  } catch {
    // Nothing to end
  }
}

/** The token of the active stub, or null. */
export function activeStubToken(): string | null {
  return readState()?.token ?? null
}

const databases = databasesFixture as StubDatabase[]
/** The schema of data source `dataSourceId`: native or select Status, plus the sub-item pair for a `subitems` token (#949). */
const schemaFor = (token: string, dataSourceId: string) =>
  stubSchemaFor(token, (stubNativeStatus(token) ? schemaStatusFixture : schemaFixture) as Record<string, unknown>, dataSourceId)
const subItemPages = subItemsFixture as StubPage[]

/** Pages of stub tokens that are not the running scenario's (typed in by hand, or a request still in flight after the stub ended): memory only. */
const otherSessions = new Map<string, StubPage[]>()

/**
 * The session's pages, archived ones included; started from the fixtures on first use. Only the running scenario's
 * token reads and writes the stored state: any other stub token never replaces its pages, and a late request after
 * `endNotionStub` never brings the stub back.
 */
function sessionPages(token: string): StubPage[] {
  const state = readState()
  if (state?.token === token) {
    if (state.pages) return state.pages
    const pages = initialStubPages(token, tasksFixture as StubPage[], subItemPages)
    writeState({ token, pages })
    return pages
  }
  let pages = otherSessions.get(token)
  if (!pages) {
    pages = initialStubPages(token, tasksFixture as StubPage[], subItemPages)
    otherSessions.set(token, pages)
  }
  return pages
}

function savePages(token: string, pages: StubPage[]): void {
  if (readState()?.token === token) writeState({ token, pages })
  else otherSessions.set(token, pages)
}

const live = (pages: StubPage[]) => pages.filter(page => page.archived !== true)

const rawDatabase = (database: StubDatabase, token: string) => ({
  object: 'database',
  id: database.id,
  title: [{ type: 'text', text: { content: database.title }, plain_text: database.title }],
  data_sources: database.dataSources.map(source => ({ id: source.id, name: source.name })),
  properties: schemaFor(token, database.dataSources[0]?.id ?? database.id),
})

interface StubAnswer {
  status: number
  body: unknown
}

const notFound = (what: string): StubAnswer => ({
  status: 404,
  body: { object: 'error', status: 404, code: FAILURE_CODES[404], message: `Could not find ${what}.` },
})

const failure = (status: number, message = `Simulated Notion failure (${status})`): StubAnswer => ({
  status,
  body: { object: 'error', status, code: FAILURE_CODES[status] ?? 'internal_server_error', message },
})

/** The stub's answer to one Notion REST request (`endpoint` without the `/v1` base). */
export function answerStubRequest(token: string, method: string, endpoint: string, body?: unknown): StubAnswer {
  const failStatus = stubFailureStatus(token)
  if (failStatus !== null) return failure(failStatus)
  const input = (body ?? {}) as Record<string, unknown>
  const [path = ''] = endpoint.split('?')
  const parts = path.split('/').filter(Boolean)

  if (method === 'POST' && path === '/search') {
    const value = (input.filter as { value?: string } | undefined)?.value
    if (value === 'database') return { status: 200, body: { object: 'list', results: databases.map(db => rawDatabase(db, token)), has_more: false, next_cursor: null } }
    if (value === 'data_source') {
      const results = databases.flatMap(db => db.dataSources.map(source => stubDataSourceObject(databases, source.id, schemaFor(token, source.id))))
      return { status: 200, body: { object: 'list', results, has_more: false, next_cursor: null } }
    }
    if (value === 'page') return { status: 200, body: { object: 'list', results: live(sessionPages(token)), has_more: false, next_cursor: null } }
    return { status: 200, body: { object: 'list', results: [], has_more: false, next_cursor: null } }
  }

  if (method === 'GET' && parts[0] === 'databases' && parts.length === 2) {
    const database = databases.find(db => db.id === parts[1])
    return database ? { status: 200, body: rawDatabase(database, token) } : notFound(`database with ID: ${parts[1]}`)
  }

  if (parts[0] === 'data_sources' && parts.length === 2 && method === 'GET') {
    const source = stubDataSourceObject(databases, parts[1]!, schemaFor(token, parts[1]!))
    return source ? { status: 200, body: source } : notFound(`data source with ID: ${parts[1]}`)
  }

  if (parts[0] === 'data_sources' && parts.length === 3 && parts[2] === 'query' && method === 'POST') {
    if (!stubDataSourceObject(databases, parts[1]!, {})) return notFound(`data source with ID: ${parts[1]}`)
    try {
      const slice = queryPageSlice(live(sessionPages(token)), {
        pageSize: typeof input.page_size === 'number' ? input.page_size : undefined,
        startCursor: typeof input.start_cursor === 'string' ? input.start_cursor : undefined,
      })
      return { status: 200, body: { object: 'list', type: 'page_or_data_source', ...slice } }
    } catch {
      return failure(400, 'start_cursor provided is invalid.')
    }
  }

  if (method === 'POST' && path === '/pages') {
    const pages = sessionPages(token)
    const properties = (input.properties ?? {}) as Record<string, unknown>
    const page = newStubPage(`stub-page-${crypto.randomUUID()}`, properties)
    savePages(token, mirrorStubSubItems(token, [...pages, page], page.id, properties))
    return { status: 200, body: page }
  }

  if (parts[0] === 'pages' && parts.length === 2) {
    const pages = sessionPages(token)
    const index = pages.findIndex(page => page.id === parts[1])
    if (index < 0) return notFound(`page with ID: ${parts[1]}`)
    if (method === 'GET') return { status: 200, body: pages[index] }
    if (method === 'PATCH') {
      let page = pages[index]!
      if (input.properties && typeof input.properties === 'object') page = mergeStubPage(page, page.id, input.properties as Record<string, unknown>)
      if (typeof input.archived === 'boolean') page = { ...page, archived: input.archived, in_trash: input.archived }
      page = { ...page, last_edited_time: new Date().toISOString() }
      const next = [...pages]
      next[index] = page
      const mirrored = input.properties && typeof input.properties === 'object' ? mirrorStubSubItems(token, next, page.id, input.properties as Record<string, unknown>) : next
      savePages(token, mirrored)
      return { status: 200, body: mirrored[index] }
    }
  }

  return notFound(`the endpoint ${method} ${path}`)
}

/** `answerStubRequest` as a `Response`, the form `NotionClientAPI` reads. */
export function stubResponse(token: string, method: string, endpoint: string, body?: unknown): Response {
  const answer = answerStubRequest(token, method, endpoint, body)
  return new Response(JSON.stringify(answer.body), {
    status: answer.status,
    statusText: answer.status === 200 ? 'OK' : String((answer.body as { code?: string }).code ?? ''),
    headers: { 'Content-Type': 'application/json' },
  })
}
