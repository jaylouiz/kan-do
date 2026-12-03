// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RECORDED_EXCHANGES, RECORDING_REQUEST_ID, RECORDING_TIMESTAMP } from '~/server/utils/notionRecording'
import type { RecordedExchange, RecordedExchangeName, RecordingVariant } from '~/server/utils/notionRecording'
import {
  isVariantComplete,
  recordVariant,
  RecordingScrubber,
  recordingFile,
  runRecord,
  withVariantDatabase,
} from '~/scripts/notion-recording.mts'
import type { RecordingRequest, RecordingResponse, VariantSession } from '~/scripts/notion-recording.mts'

const REAL_PAGE = '1f2e3d4c-5b6a-4789-8abc-def012345678'
const REAL_DS = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const REAL_USER = '99999999-8888-4777-8666-555555555555'

describe('RecordingScrubber', () => {
  it('maps every id to a placeholder in first-seen order, the same id to the same placeholder everywhere', () => {
    const scrubber = new RecordingScrubber()
    const out = scrubber.scrub({
      id: REAL_DS,
      results: [{ id: REAL_PAGE, parent: { data_source_id: REAL_DS } }],
      message: `Could not find page with ID: ${REAL_PAGE.replace(/-/g, '')}.`,
    }) as Record<string, unknown>
    expect(out).toEqual({
      id: '00000000-0000-4000-8000-000000000001',
      results: [{ id: '00000000-0000-4000-8000-000000000002', parent: { data_source_id: '00000000-0000-4000-8000-000000000001' } }],
      message: 'Could not find page with ID: 00000000-0000-4000-8000-000000000002.',
    })
    expect(scrubber.placeholderFor(REAL_PAGE.toUpperCase())).toBe('00000000-0000-4000-8000-000000000002')
    expect(scrubber.placeholderFor('00000000-0000-4000-8000-000000000002')).toBe('00000000-0000-4000-8000-000000000002')
  })

  it('rebuilds a URL without its title slug, cuts user objects to object and id, fixes request_id and timestamps', () => {
    const out = new RecordingScrubber().scrub({
      url: `https://www.notion.so/Wochenplanung-${REAL_PAGE.replace(/-/g, '')}`,
      public_url: null,
      created_by: { object: 'user', id: REAL_USER, name: 'Julia Beispiel', avatar_url: 'https://example.com/a.png', person: { email: 'j@example.com' } },
      created_time: '2026-12-03T09:12:00.000Z',
      last_edited_time: '2026-12-03T09:13:00.000Z',
      request_id: 'f0e1d2c3-b4a5-4697-8879-6a5b4c3d2e1f',
      properties: { 'Erledigt am': { date: { start: '2026-12-02' } } },
    })
    expect(out).toEqual({
      url: 'https://www.notion.so/00000000000040008000000000000001',
      public_url: null,
      created_by: { object: 'user', id: '00000000-0000-4000-8000-000000000002' },
      created_time: RECORDING_TIMESTAMP,
      last_edited_time: RECORDING_TIMESTAMP,
      request_id: RECORDING_REQUEST_ID,
      properties: { 'Erledigt am': { date: { start: '2026-12-02' } } },
    })
  })

  it('scrubs the request path and body too, and refuses an exchange with a token-like string', () => {
    const scrubber = new RecordingScrubber()
    const exchange: RecordedExchange = {
      name: 'page-retrieve',
      variant: 'select',
      notionVersion: '2025-09-03',
      request: { method: 'get', path: `pages/${REAL_PAGE}` },
      response: { status: 200, body: { id: REAL_PAGE } },
    }
    expect(scrubber.exchange(exchange).request.path).toBe('pages/00000000-0000-4000-8000-000000000001')
    expect(() => scrubber.exchange({ ...exchange, response: { status: 200, body: { note: 'ntn_abcdef1234567890' } } })).toThrow(/token-like/)
    expect(() => scrubber.exchange({ ...exchange, response: { status: 200, body: { note: 'secret_abcdef1234567890' } } })).toThrow(/token-like/)
  })
})

/** A fake sandbox that answers each request the way Notion does for the recorder's script. */
const fakeSession = (overrides: Partial<Record<string, RecordingResponse>> = {}): VariantSession & { calls: RecordingRequest[] } => {
  const calls: RecordingRequest[] = []
  const page = (id: string) => ({ object: 'page', id, properties: {} })
  const answer = async (request: RecordingRequest): Promise<RecordingResponse> => {
    calls.push(request)
    const key = `${request.method} ${request.path}${request.body?.filter ? ' filter' : ''}${request.body?.start_cursor ? ' cursor' : ''}`
    if (overrides[key]) return overrides[key]!
    if (request.path === 'users/me') return { status: 401, body: { object: 'error', code: 'unauthorized', message: 'API token is invalid.' } }
    if (key.endsWith('filter')) return { status: 400, body: { object: 'error', code: 'validation_error', message: 'filter' } }
    if (request.method === 'post' && request.path.endsWith('/query')) {
      return request.body?.start_cursor
        ? { status: 200, body: { results: [page('p6')], has_more: false, next_cursor: null } }
        : { status: 200, body: { results: [page('p1')], has_more: true, next_cursor: 'c1' } }
    }
    if (request.method === 'post' && request.path === 'pages') return { status: 200, body: page('created') }
    if (request.method === 'patch' && JSON.stringify(request.body).includes(request.path.includes('created') ? '"Done"' : '__none__')) {
      return { status: 400, body: { object: 'error', code: 'validation_error', message: 'write' } }
    }
    if (request.method === 'get' && request.path.startsWith('pages/') && request.path !== 'pages/p1') {
      return { status: 404, body: { object: 'error', code: 'object_not_found', message: 'missing' } }
    }
    return { status: 200, body: { object: 'ok', path: request.path } }
  }
  return { dataSourceId: 'ds', request: answer, unauthorizedRequest: answer, calls }
}

describe('recordVariant', () => {
  it.each(['select', 'status'] as RecordingVariant[])('records every named exchange in order for the %s variant', async (variant) => {
    const session = fakeSession()
    const exchanges = await recordVariant(variant, session)
    expect(exchanges.map((exchange) => exchange.name)).toEqual([...RECORDED_EXCHANGES])
    const other = variant === 'select' ? 'status' : 'select'
    expect(session.calls.find((call) => call.body?.filter)?.body?.filter).toEqual({ property: 'Status', [other]: { equals: 'Today' } })
    expect(session.calls.find((call) => call.path === 'pages')?.body?.properties).toMatchObject({ Status: { [variant]: { name: 'Today' } } })
    expect(session.calls[2]!.body!.start_cursor).toBe('c1')
    expect(JSON.stringify(exchanges)).not.toMatch(/Bearer|Authorization/)
  })

  it('fails the whole variant when Notion answers another status than expected (a transient 5xx, an accepted bad write)', async () => {
    await expect(recordVariant('select', fakeSession({ 'get data_sources/ds': { status: 503, body: {} } }))).rejects.toThrow(/answered 503, expected 200/)
    await expect(recordVariant('select', fakeSession({ 'post data_sources/ds/query filter': { status: 200, body: {} } }))).rejects.toThrow(/error-status-filter.*answered 200, expected 400/)
  })

  it('fails when the first query page has no cursor (the scenario is too small)', async () => {
    await expect(
      recordVariant('select', fakeSession({ 'post data_sources/ds/query': { status: 200, body: { results: [{ id: 'p1' }], has_more: false, next_cursor: null } } })),
    ).rejects.toThrow(/no next_cursor/)
  })
})

describe('withVariantDatabase', () => {
  it('tears down after a run, after a failing run, and after a setup that failed halfway', async () => {
    const teardown = vi.fn().mockResolvedValue(0)
    const session = fakeSession()
    expect(await withVariantDatabase(async () => session, teardown, async () => 'ok')).toBe('ok')
    await expect(withVariantDatabase(async () => session, teardown, async () => { throw new Error('run') })).rejects.toThrow('run')
    await expect(withVariantDatabase(async () => { throw new Error('seed') }, teardown, async () => 'never')).rejects.toThrow('seed')
    expect(teardown).toHaveBeenCalledTimes(3)
  })
})

describe('runRecord', () => {
  let outDir: string
  const exchangesFor = (variant: RecordingVariant, marker: string): RecordedExchange[] =>
    RECORDED_EXCHANGES.map((name) => ({
      name,
      variant,
      notionVersion: '2025-09-03',
      request: { method: 'get', path: name },
      response: { status: 200, body: { marker } },
    }))
  const markerOf = (variant: RecordingVariant, name: RecordedExchangeName = 'data-source') =>
    (JSON.parse(readFileSync(recordingFile(outDir, variant, name), 'utf-8')) as RecordedExchange).response.body.marker

  beforeEach(() => {
    outDir = mkdtempSync(join(tmpdir(), 'kd-recording-'))
  })
  afterEach(() => rmSync(outDir, { recursive: true, force: true }))

  it('reuse records missing variants, skips complete ones without a call, and re-records a variant with one file missing', async () => {
    const record = vi.fn(async (variant: RecordingVariant) => exchangesFor(variant, 'first'))
    expect(await runRecord({ outDir, mode: 'reuse', variants: ['select', 'status'], record })).toEqual({ recorded: ['select', 'status'], skipped: [] })
    expect(isVariantComplete(outDir, 'select')).toBe(true)

    record.mockClear()
    record.mockImplementation(async (variant) => exchangesFor(variant, 'second'))
    expect(await runRecord({ outDir, mode: 'reuse', variants: ['select', 'status'], record })).toEqual({ recorded: [], skipped: ['select', 'status'] })
    expect(record).not.toHaveBeenCalled()

    rmSync(recordingFile(outDir, 'status', 'page-update'))
    expect(await runRecord({ outDir, mode: 'reuse', variants: ['select', 'status'], record })).toEqual({ recorded: ['status'], skipped: ['select'] })
    expect(markerOf('status')).toBe('second')
    expect(markerOf('status', 'page-update')).toBe('second')
    expect(markerOf('select')).toBe('first')
  })

  it('save re-records every variant; a variant list limits it to one', async () => {
    await runRecord({ outDir, mode: 'save', variants: ['select', 'status'], record: async (variant) => exchangesFor(variant, 'first') })
    expect(await runRecord({ outDir, mode: 'save', variants: ['status'], record: async (variant) => exchangesFor(variant, 'again') })).toEqual({ recorded: ['status'], skipped: [] })
    expect(markerOf('status')).toBe('again')
    expect(markerOf('select')).toBe('first')
  })

  it('a failing or incomplete recording leaves the committed files as they were', async () => {
    await runRecord({ outDir, mode: 'save', variants: ['select'], record: async (variant) => exchangesFor(variant, 'kept') })
    await expect(runRecord({ outDir, mode: 'save', variants: ['select'], record: async () => { throw new Error('Notion 502') } })).rejects.toThrow('Notion 502')
    await expect(
      runRecord({ outDir, mode: 'save', variants: ['select'], record: async (variant) => exchangesFor(variant, 'partial').slice(0, 3) }),
    ).rejects.toThrow(/incomplete/)
    expect(markerOf('select')).toBe('kept')
    expect(markerOf('select', 'error-unauthorized')).toBe('kept')
  })

  it('treats a variant with only a stray directory as missing', async () => {
    mkdirSync(join(outDir, 'select'))
    writeFileSync(join(outDir, 'select', 'notes.txt'), 'x')
    expect(isVariantComplete(outDir, 'select')).toBe(false)
    expect(existsSync(recordingFile(outDir, 'select', 'data-source'))).toBe(false)
  })
})
