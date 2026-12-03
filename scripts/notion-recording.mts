/**
 * Recorder of real Notion responses for the stub's recorded mode (#995). `npm run notion:sandbox -- record` runs it
 * (`scripts/notion-sandbox.mts`); the live freshness check (`tests/contract/notion-recording-fresh.contract.test.ts`)
 * reuses it. Format, names and placeholders: `server/utils/notionRecording.ts`. Modes after the reference
 * `ki_band.py`: the stub never calls Notion, `reuse` (default) records a variant only when one of its files is
 * missing, `save` re-records every variant. A variant is always recorded whole, from one fresh sandbox database, so
 * the ids across its files match.
 *
 * Runs under plain Node 24 (type stripping): no Nuxt imports.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { APIResponseError } from '@notionhq/client'
import type { Client } from '@notionhq/client'
import {
  RECORDED_EXCHANGES,
  RECORDING_NOTION_VERSION,
  RECORDING_QUERY_PAGE_SIZE,
  RECORDING_QUERY_SORTS,
  RECORDING_REQUEST_ID,
  RECORDING_TIMESTAMP,
  recordingPlaceholder,
} from '../server/utils/notionRecording.ts'
import type { RecordedExchange, RecordedExchangeName, RecordingVariant } from '../server/utils/notionRecording.ts'

// ---------------------------------------------------------------------------
// Scrubber
// ---------------------------------------------------------------------------

/** A Notion id, dashed or as 32 hex digits (inside a URL, a path or a message too). */
const NOTION_ID = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi
const UNDASHED_PLACEHOLDER = /^00000000000040008000\d{12}$/
/** A Notion integration token (`ntn_…`, the older `secret_…`). */
export const TOKEN_LIKE = /\b(?:ntn|secret)_[A-Za-z0-9]{6,}/

const TIMESTAMP_KEYS = new Set(['created_time', 'last_edited_time'])
const URL_KEYS = new Set(['url', 'public_url'])

/**
 * Replaces everything in a recording that names the sandbox or its people: every Notion id becomes a placeholder
 * (first-seen order, the same real id the same placeholder in every exchange it scrubs), `url` is rebuilt from the
 * placeholder without the title slug, user objects keep only `object` and `id`, `request_id` and the timestamps get
 * fixed values. One scrubber per variant, fed the exchanges in `RECORDED_EXCHANGES` order.
 */
export class RecordingScrubber {
  private readonly ids = new Map<string, string>()

  placeholderFor(id: string): string {
    const key = id.replace(/-/g, '').toLowerCase()
    if (UNDASHED_PLACEHOLDER.test(key)) return id
    let placeholder = this.ids.get(key)
    if (!placeholder) {
      placeholder = recordingPlaceholder(this.ids.size + 1)
      this.ids.set(key, placeholder)
    }
    return placeholder
  }

  private text(value: string): string {
    return value.replace(NOTION_ID, (id) => this.placeholderFor(id))
  }

  private url(value: string): string | null {
    const ids = value.match(NOTION_ID)
    const id = ids?.[ids.length - 1]
    return id ? `https://www.notion.so/${this.placeholderFor(id).replace(/-/g, '')}` : null
  }

  scrub(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => this.scrub(item))
    if (typeof value === 'string') return this.text(value)
    if (typeof value !== 'object' || value === null) return value
    const node = value as Record<string, unknown>
    if (node.object === 'user') return { object: 'user', id: typeof node.id === 'string' ? this.text(node.id) : node.id }
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(node)) {
      if (key === 'request_id') out[key] = RECORDING_REQUEST_ID
      else if (TIMESTAMP_KEYS.has(key) && typeof child === 'string') out[key] = RECORDING_TIMESTAMP
      else if (URL_KEYS.has(key) && typeof child === 'string') out[key] = this.url(child)
      else out[key] = this.scrub(child)
    }
    return out
  }

  /** The scrubbed exchange; throws (nothing gets written) when a token-like string is left in it. */
  exchange(exchange: RecordedExchange): RecordedExchange {
    const scrubbed: RecordedExchange = {
      ...exchange,
      request: {
        method: exchange.request.method,
        path: this.text(exchange.request.path),
        ...(exchange.request.body ? { body: this.scrub(exchange.request.body) as Record<string, unknown> } : {}),
      },
      response: { status: exchange.response.status, body: this.scrub(exchange.response.body) as Record<string, unknown> },
    }
    if (TOKEN_LIKE.test(JSON.stringify(scrubbed))) {
      throw new Error(`Recording "${exchange.variant}/${exchange.name}" still holds a token-like string; nothing was written.`)
    }
    return scrubbed
  }
}

// ---------------------------------------------------------------------------
// Exchanges
// ---------------------------------------------------------------------------

export type RecordingRequest = RecordedExchange['request']
export type RecordingResponse = RecordedExchange['response']

/** One variant's sandbox: its data source and two ways to send a request (the sandbox token and an invalid one). */
export interface VariantSession {
  dataSourceId: string
  /** Sends a request; an API error comes back as its status and body, it is never thrown. */
  request: (request: RecordingRequest) => Promise<RecordingResponse>
  unauthorizedRequest: (request: RecordingRequest) => Promise<RecordingResponse>
}

const EXPECTED_STATUS: Record<RecordedExchangeName, number> = {
  'data-source': 200,
  'query-page-1': 200,
  'query-page-2': 200,
  'page-retrieve': 200,
  'page-create': 200,
  'page-update': 200,
  'page-archive': 200,
  'page-unarchive': 200,
  'error-status-filter': 400,
  'error-status-write': 400,
  'error-page-not-found': 404,
  'error-unauthorized': 401,
}

/**
 * Runs the named exchanges against one variant's sandbox database (seeded with the `board` scenario) and returns
 * them scrubbed, in `RECORDED_EXCHANGES` order. An answer with another status than expected (a transient 5xx, a write
 * Notion took that it should refuse) fails the whole variant.
 */
export async function recordVariant(variant: RecordingVariant, session: VariantSession): Promise<RecordedExchange[]> {
  const other = variant === 'select' ? 'status' : 'select'
  const raw: RecordedExchange[] = []
  const send = async (name: RecordedExchangeName, request: RecordingRequest, via = session.request) => {
    const response = await via(request)
    if (response.status !== EXPECTED_STATUS[name]) {
      throw new Error(`Recording "${variant}/${name}": Notion answered ${response.status}, expected ${EXPECTED_STATUS[name]} (${JSON.stringify(response.body).slice(0, 300)})`)
    }
    raw.push({ name, variant, notionVersion: RECORDING_NOTION_VERSION, request, response })
    return response.body
  }
  const ds = session.dataSourceId
  const query = { page_size: RECORDING_QUERY_PAGE_SIZE, sorts: RECORDING_QUERY_SORTS.map((sort) => ({ ...sort })) }

  await send('data-source', { method: 'get', path: `data_sources/${ds}` })
  const first = await send('query-page-1', { method: 'post', path: `data_sources/${ds}/query`, body: query })
  const cursor = first.next_cursor
  if (typeof cursor !== 'string') throw new Error(`Recording "${variant}/query-page-1": no next_cursor; the board scenario must hold more than ${RECORDING_QUERY_PAGE_SIZE} pages`)
  await send('query-page-2', { method: 'post', path: `data_sources/${ds}/query`, body: { ...query, start_cursor: cursor } })
  const firstPage = (first.results as Array<{ id: string }>)[0]!
  await send('page-retrieve', { method: 'get', path: `pages/${firstPage.id}` })
  const created = await send('page-create', {
    method: 'post',
    path: 'pages',
    body: {
      parent: { type: 'data_source_id', data_source_id: ds },
      properties: {
        Name: { title: [{ text: { content: 'Aufnahme anlegen' } }] },
        Status: { [variant]: { name: 'Today' } },
        Timebox: { number: 30 },
      },
    },
  })
  const pageId = String(created.id)
  await send('page-update', {
    method: 'patch',
    path: `pages/${pageId}`,
    body: {
      properties: {
        Name: { title: [{ text: { content: 'Aufnahme geändert' } }] },
        Status: { [variant]: { name: 'Waiting' } },
        Aufwand: { number: 5 },
      },
    },
  })
  await send('page-archive', { method: 'patch', path: `pages/${pageId}`, body: { archived: true } })
  await send('page-unarchive', { method: 'patch', path: `pages/${pageId}`, body: { archived: false } })
  await send('error-status-filter', {
    method: 'post',
    path: `data_sources/${ds}/query`,
    body: { page_size: RECORDING_QUERY_PAGE_SIZE, filter: { property: 'Status', [other]: { equals: 'Today' } } },
  })
  await send('error-status-write', { method: 'patch', path: `pages/${pageId}`, body: { properties: { Status: { [other]: { name: 'Done' } } } } })
  await send('error-page-not-found', { method: 'get', path: `pages/${crypto.randomUUID()}` })
  await send('error-unauthorized', { method: 'get', path: 'users/me' }, session.unauthorizedRequest)

  const scrubber = new RecordingScrubber()
  return raw.map((exchange) => scrubber.exchange(exchange))
}

/** A `VariantSession.request` over the SDK: the answer, or an API error's status and body. */
export const sdkRequest = (notion: Client) => async (request: RecordingRequest): Promise<RecordingResponse> => {
  try {
    const body = await notion.request<Record<string, unknown>>({ method: request.method, path: request.path, body: request.body })
    return { status: 200, body }
  } catch (error) {
    if (APIResponseError.isAPIResponseError(error)) return { status: error.status, body: JSON.parse(error.body) as Record<string, unknown> }
    throw error
  }
}

/** Runs `run` on a variant's sandbox; `teardown` always runs, also when the setup failed halfway. */
export async function withVariantDatabase<T>(
  setup: () => Promise<VariantSession>,
  teardown: () => Promise<unknown>,
  run: (session: VariantSession) => Promise<T>,
): Promise<T> {
  try {
    return await run(await setup())
  } finally {
    await teardown()
  }
}

// ---------------------------------------------------------------------------
// Modes and files
// ---------------------------------------------------------------------------

export type RecordMode = 'reuse' | 'save'

export const recordingFile = (outDir: string, variant: RecordingVariant, name: RecordedExchangeName): string =>
  join(outDir, variant, `${name}.json`)

/** True when every named exchange of the variant has its file. */
export const isVariantComplete = (outDir: string, variant: RecordingVariant): boolean =>
  RECORDED_EXCHANGES.every((name) => existsSync(recordingFile(outDir, variant, name)))

export interface RecordOptions {
  outDir: string
  mode: RecordMode
  variants: readonly RecordingVariant[]
  /** Records one variant whole; a throw leaves that variant's files as they were. */
  record: (variant: RecordingVariant) => Promise<RecordedExchange[]>
}

/**
 * `reuse` skips a variant whose files are all there (no Notion call) and records it whole when one is missing;
 * `save` records every variant. A variant's files are written only after all its exchanges succeeded.
 */
export async function runRecord(options: RecordOptions): Promise<{ recorded: RecordingVariant[]; skipped: RecordingVariant[] }> {
  const recorded: RecordingVariant[] = []
  const skipped: RecordingVariant[] = []
  for (const variant of options.variants) {
    if (options.mode === 'reuse' && isVariantComplete(options.outDir, variant)) {
      skipped.push(variant)
      continue
    }
    const exchanges = await options.record(variant)
    const names = exchanges.map((exchange) => exchange.name)
    if (RECORDED_EXCHANGES.some((name) => !names.includes(name))) {
      throw new Error(`Recording "${variant}" is incomplete (${names.join(', ')}); nothing was written.`)
    }
    mkdirSync(join(options.outDir, variant), { recursive: true })
    for (const exchange of exchanges) {
      writeFileSync(recordingFile(options.outDir, variant, exchange.name), `${JSON.stringify(exchange, null, 2)}\n`)
    }
    recorded.push(variant)
  }
  return { recorded, skipped }
}
