/**
 * Recorded real Notion responses (#995): the format the recorder (`scripts/notion-recording.mts`, run by
 * `npm run notion:sandbox -- record`) writes and the stub's recorded mode (`data=recorded`, `notionStubRecorded.ts`) reads.
 * One JSON file per named exchange in `tests/fixtures/notion/recorded/<variant>/<name>.json`, one variant per type of
 * the `Status` property. Every Notion id in a recording is a placeholder (`RECORDING_PLACEHOLDER_PATTERN`).
 *
 * Kept free of Nuxt imports: the recorder runs it under plain Node.
 */

/** The type of the recorded database's `Status` property: a `select` or Notion's native Status. */
export const RECORDING_VARIANTS = ['select', 'status'] as const
export type RecordingVariant = (typeof RECORDING_VARIANTS)[number]

/** The named exchanges of one variant, in the order the recorder runs them (placeholders are numbered in this order). */
export const RECORDED_EXCHANGES = [
  'data-source',
  'query-page-1',
  'query-page-2',
  'page-retrieve',
  'page-create',
  'page-update',
  'page-archive',
  'page-unarchive',
  'error-status-filter',
  'error-status-write',
  'error-page-not-found',
  'error-unauthorized',
] as const
export type RecordedExchangeName = (typeof RECORDED_EXCHANGES)[number]

/** The Notion-Version every exchange is recorded with (the routes' version). */
export const RECORDING_NOTION_VERSION = '2025-09-03'

/** Page size of the two recorded query pages: the `board` scenario's 8 pages give a full first page and a short second one. */
export const RECORDING_QUERY_PAGE_SIZE = 5

/** Sort of the recorded queries, so the page order (and with it the placeholder numbering) is the same on every recording. */
export const RECORDING_QUERY_SORTS = [{ property: 'Name', direction: 'ascending' }] as const

export interface RecordedExchange {
  name: RecordedExchangeName
  variant: RecordingVariant
  notionVersion: string
  request: { method: 'get' | 'post' | 'patch'; path: string; body?: Record<string, unknown> }
  response: { status: number; body: Record<string, unknown> }
}

/** A recorded id: `00000000-0000-4000-8000-<12 digits>`, numbered in first-seen order over a variant's exchanges. */
export const RECORDING_PLACEHOLDER_PATTERN = /^00000000-0000-4000-8000-\d{12}$/

export const recordingPlaceholder = (index: number): string => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`

/** The fixed value of every `created_time` / `last_edited_time` in a recording. */
export const RECORDING_TIMESTAMP = '2026-01-01T00:00:00.000Z'

/** The fixed `request_id` of every recorded body. */
export const RECORDING_REQUEST_ID = recordingPlaceholder(0)

/** The recorder's command, named by every error about a missing or stale recording. */
export const RECORD_COMMAND = 'npm run notion:sandbox -- record'
