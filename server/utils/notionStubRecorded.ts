import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { RECORD_COMMAND } from './notionRecording'
import type { RecordedExchange, RecordedExchangeName, RecordingVariant } from './notionRecording'

/**
 * The stub's recorded mode (#995, token flag `data=recorded`): the data and error bodies come from real Notion
 * responses recorded from the sandbox (`tests/fixtures/notion/recorded/`, format in `notionRecording.ts`), the
 * behaviour (in-memory writes, pagination, failure flags) stays the stub's. Read at runtime like the other
 * fixtures, so nothing of it is bundled. A missing file fails loudly: the stub never calls Notion.
 */

export const RECORDING_ROOT = join(process.cwd(), 'tests', 'fixtures', 'notion', 'recorded')

const recordingCache = new Map<string, RecordedExchange>()

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))

/** One recorded exchange; throws an error naming the recorder when its file is missing. */
export const loadRecording = (variant: RecordingVariant, name: RecordedExchangeName, root = RECORDING_ROOT): RecordedExchange => {
  const file = join(root, variant, `${name}.json`)
  if (!recordingCache.has(file)) {
    if (!existsSync(file)) throw new Error(`No recorded Notion exchange "${variant}/${name}" (${file}). Run: ${RECORD_COMMAND}`)
    recordingCache.set(file, JSON.parse(readFileSync(file, 'utf-8')) as RecordedExchange)
  }
  return clone(recordingCache.get(file)!)
}

type Obj = Record<string, unknown>

/** The recorded data source (`GET data_sources/<id>`), schema in `properties`. */
export const recordedDataSource = (variant: RecordingVariant): Obj & { id: string; properties: Obj } =>
  loadRecording(variant, 'data-source').response.body as Obj & { id: string; properties: Obj }

/** The database list the setup flow shows, in the stub's `databases.json` shape, built from the recorded data source. */
export const recordedDatabases = (variant: RecordingVariant) => {
  const source = recordedDataSource(variant)
  const title = ((source.title ?? []) as Array<{ plain_text?: string }>).map((part) => part.plain_text ?? '').join('')
  const databaseId = String((source.parent as { database_id?: string } | undefined)?.database_id ?? source.id)
  return [{ id: databaseId, title, dataSources: [{ id: source.id, name: title, databaseId, databaseTitle: title }] }]
}

/** The recorded pages a session starts from: both recorded query pages, in their order. */
export const recordedPages = (variant: RecordingVariant): Array<Obj & { id: string; properties: Obj }> =>
  (['query-page-1', 'query-page-2'] as const).flatMap(
    (name) => loadRecording(variant, name).response.body.results as Array<Obj & { id: string; properties: Obj }>,
  )

/** The keys of a recorded query answer besides the rows and the cursor (`type`, `page_or_data_source`, `request_id`, …). */
export const recordedQueryEnvelope = (variant: RecordingVariant): Obj => {
  const { results: _results, has_more: _more, next_cursor: _cursor, ...envelope } = loadRecording(variant, 'query-page-1').response.body
  return envelope
}

/**
 * The status, code and message of a recorded error. `subject` replaces the id the recorded request was about
 * (the unknown page of `error-page-not-found`), so the message names the id the stub was asked for.
 */
export const recordedError = (
  variant: RecordingVariant,
  name: RecordedExchangeName,
  subject?: string,
): { status: number; code: string; message: string } => {
  const exchange = loadRecording(variant, name)
  const body = exchange.response.body as { code?: string; message?: string }
  let message = String(body.message ?? '')
  const recordedSubject = /[0-9a-f-]{36}$/.exec(exchange.request.path)?.[0]
  if (subject && recordedSubject) message = message.split(recordedSubject).join(subject)
  return { status: exchange.response.status, code: String(body.code ?? ''), message }
}

/** The recorded error a `fail=<status>` flag answers with in recorded mode; other statuses keep the synthetic one. */
export const RECORDED_FAILURES: Partial<Record<number, RecordedExchangeName>> = {
  400: 'error-status-filter',
  401: 'error-unauthorized',
  404: 'error-page-not-found',
}

// ---------------------------------------------------------------------------
// Notion's read shape of a written value
// ---------------------------------------------------------------------------

interface SchemaEntry {
  id: string
  type: string
  [key: string]: unknown
}

type Option = { id: string; name: string; color: string }

const DEFAULT_ANNOTATIONS = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }

const richText = (parts: unknown): unknown[] =>
  (Array.isArray(parts) ? parts : []).map((part: { type?: string; text?: { content?: string; link?: { url?: string } | null }; annotations?: Obj }) => {
    if (part.type) return part
    const content = part.text?.content ?? ''
    const link = part.text?.link ?? null
    return {
      type: 'text',
      text: { content, link },
      annotations: { ...DEFAULT_ANNOTATIONS, ...part.annotations },
      plain_text: content,
      href: link?.url ?? null,
    }
  })

const optionsOf = (entry: SchemaEntry): Option[] => ((entry[entry.type] as { options?: Option[] } | undefined)?.options ?? [])

const toOption = (entry: SchemaEntry, written: { id?: string; name?: string } | null): Option | null => {
  if (!written) return null
  const found = optionsOf(entry).find((option) => option.id === written.id || option.name === written.name)
  return found ? { id: found.id, name: found.name, color: found.color } : { id: crypto.randomUUID(), name: String(written.name ?? ''), color: 'default' }
}

/** The value Notion keeps for a property nobody wrote: what a fresh page answers with. */
const emptyValue = (type: string): unknown => {
  if (type === 'title' || type === 'rich_text' || type === 'multi_select' || type === 'people' || type === 'files' || type === 'relation') return []
  if (type === 'checkbox') return false
  return null
}

/** A written property value (Notion's write shape) in the shape Notion answers with: property `id` and `type`, options with `id` and `color`, full rich text. */
export const toReadShape = (entry: SchemaEntry, written: unknown): unknown => {
  if (typeof written !== 'object' || written === null || !(entry.type in written)) return written
  const value = (written as Obj)[entry.type]
  const base = { id: entry.id, type: entry.type }
  switch (entry.type) {
    case 'title':
    case 'rich_text':
      return { ...base, [entry.type]: richText(value) }
    case 'select':
    case 'status':
      return { ...base, [entry.type]: toOption(entry, value as { id?: string; name?: string } | null) }
    case 'multi_select':
      return { ...base, multi_select: (Array.isArray(value) ? value : []).map((item) => toOption(entry, item)) }
    case 'date': {
      const date = value as { start?: string; end?: string | null; time_zone?: string | null } | null
      return { ...base, date: date ? { start: date.start, end: date.end ?? null, time_zone: date.time_zone ?? null } : null }
    }
    default:
      return { ...base, [entry.type]: value ?? emptyValue(entry.type) }
  }
}

/** Written properties in read shape, by the recorded schema; a property the schema lacks stays as written. */
export const recordedReadShape = (variant: RecordingVariant, properties: Obj): Obj => {
  const schema = recordedDataSource(variant).properties as Record<string, SchemaEntry>
  return Object.fromEntries(
    Object.entries(properties).map(([name, value]) => [name, schema[name] ? toReadShape(schema[name], value) : value]),
  )
}

/**
 * A new page as Notion answers a create: the keys of a recorded page, every schema property empty, then the written
 * properties in read shape.
 */
export const recordedNewPage = (variant: RecordingVariant, id: string, properties: Obj): Obj & { id: string; properties: Obj } => {
  const { request_id: _requestId, properties: _template, ...template } = loadRecording(variant, 'page-retrieve').response.body
  const schema = recordedDataSource(variant).properties as Record<string, SchemaEntry>
  const empty = Object.fromEntries(
    Object.entries(schema).map(([name, entry]) => [name, { id: entry.id, type: entry.type, [entry.type]: emptyValue(entry.type) }]),
  )
  const now = new Date().toISOString()
  return {
    ...template,
    id,
    created_time: now,
    last_edited_time: now,
    url: `https://www.notion.so/${id.replace(/-/g, '')}`,
    in_trash: false,
    archived: false,
    properties: { ...empty, ...recordedReadShape(variant, properties) },
  }
}
