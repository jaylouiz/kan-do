// @vitest-environment node
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, toNodeListener } from 'h3'
import supertest from 'supertest'
import {
  RECORDED_EXCHANGES,
  RECORDING_PLACEHOLDER_PATTERN,
  RECORDING_VARIANTS,
} from '~/server/utils/notionRecording'
import type { RecordedExchange, RecordedExchangeName, RecordingVariant } from '~/server/utils/notionRecording'
import { loadRecording, RECORDING_ROOT } from '~/server/utils/notionStubRecorded'
import {
  archiveStubPage,
  assertStubStatusShape,
  createStubPage,
  getStubPage,
  getStubbedDataSource,
  getStubbedDatabases,
  queryStubPages,
  resetNotionStubState,
  stubTokenFailureError,
  unarchiveStubPage,
  updateStubPage,
} from '~/server/utils/notionStub'

/**
 * The stub's recorded mode (#995): replays real Notion responses recorded from the sandbox
 * (`tests/fixtures/notion/recorded/`, re-record with `npm run notion:sandbox -- record`). The replay check sends each
 * recorded request to the stub and expects the recorded answer, apart from what changes on every call.
 */

type Obj = Record<string, unknown>

const tokenFor = (variant: RecordingVariant, session: string = crypto.randomUUID()) =>
  `notion_test_stub:data=recorded:${variant === 'status' ? 'status=native:' : ''}${session}`

const recording = (variant: RecordingVariant, name: RecordedExchangeName): RecordedExchange => loadRecording(variant, name)

/** What Notion changes on every call: timestamps, the request id, and the id and URL of a page the call created. */
const stable = (page: Obj, { created = false } = {}): Obj => {
  const { created_time: _c, last_edited_time: _e, request_id: _r, url: _u, ...rest } = page
  if (created) delete rest.id
  return rest
}

const errorOf = (fn: () => unknown): { status?: number; code?: string; message?: string } => {
  try {
    fn()
  } catch (error) {
    return error as { status?: number; code?: string; message?: string }
  }
  throw new Error('expected a throw')
}

beforeEach(() => resetNotionStubState())

describe.each(RECORDING_VARIANTS)('recorded %s database: the stub answers recorded requests as Notion did', (variant) => {
  it('query pages 1 and 2: the recorded rows, has_more and envelope, through the stub cursor', () => {
    const token = tokenFor(variant)
    const first = recording(variant, 'query-page-1')
    const second = recording(variant, 'query-page-2')
    const page1 = queryStubPages(token, { pageSize: first.request.body!.page_size as number })
    const { next_cursor: _n1, ...recorded1 } = first.response.body
    const { next_cursor: cursor, ...rest1 } = page1
    expect(rest1).toEqual(recorded1)
    expect(typeof cursor).toBe('string')

    const page2 = queryStubPages(token, { pageSize: second.request.body!.page_size as number, startCursor: cursor! })
    expect(page2.results).toEqual(second.response.body.results)
    expect(page2.has_more).toBe(false)
    expect(page2.next_cursor).toBeNull()
  })

  it('page-retrieve: the recorded page', () => {
    const exchange = recording(variant, 'page-retrieve')
    const id = exchange.request.path.replace('pages/', '')
    expect(stable(getStubPage(tokenFor(variant), id))).toEqual(stable(exchange.response.body))
  })

  it('page-create, then page-update, page-archive and page-unarchive on the created page', () => {
    const token = tokenFor(variant)
    const create = recording(variant, 'page-create')
    const created = createStubPage(token, create.request.body!.properties as Obj)
    expect(stable(created, { created: true })).toEqual(stable(create.response.body, { created: true }))
    expect(created.url).toBe(`https://www.notion.so/${created.id.replace(/-/g, '')}`)

    const update = recording(variant, 'page-update')
    const updated = updateStubPage(token, created.id, update.request.body!.properties as Obj)
    expect(stable(updated, { created: true })).toEqual(stable(update.response.body, { created: true }))

    archiveStubPage(token, created.id)
    const archive = recording(variant, 'page-archive')
    expect(stable(getStubPage(token, created.id), { created: true })).toEqual(stable(archive.response.body, { created: true }))
    expect(queryStubPages(token).results.map((page) => page.id)).not.toContain(created.id)

    expect(unarchiveStubPage(token, created.id)).toBe(true)
    const unarchive = recording(variant, 'page-unarchive')
    expect(stable(getStubPage(token, created.id), { created: true })).toEqual(stable(unarchive.response.body, { created: true }))
  })

  it('error-status-filter and error-status-write: the recorded 400, code and message', () => {
    const token = tokenFor(variant)
    for (const name of ['error-status-filter', 'error-status-write'] as const) {
      const exchange = recording(variant, name)
      const body = exchange.request.body!
      const error = errorOf(() => assertStubStatusShape(token, { filter: body.filter, properties: body.properties as Obj | undefined }))
      expect({ status: error.status, code: error.code, message: error.message }).toEqual({
        status: exchange.response.status,
        code: exchange.response.body.code,
        message: exchange.response.body.message,
      })
    }
  })

  it('error-page-not-found: the recorded 404 for an unknown page, naming the id asked for', () => {
    const exchange = recording(variant, 'error-page-not-found')
    const recordedId = exchange.request.path.replace('pages/', '')
    expect(errorOf(() => getStubPage(tokenFor(variant), recordedId))).toMatchObject({
      status: 404,
      code: exchange.response.body.code,
      message: exchange.response.body.message,
    })
    const other = errorOf(() => getStubPage(tokenFor(variant), 'not-a-page'))
    expect(other.message).toContain('Could not find page with ID: not-a-page.')
  })

  it('a write, archive or unarchive of a page the stub does not hold is the recorded 404 and stores nothing', () => {
    const token = tokenFor(variant)
    const before = queryStubPages(token).results.map((page) => page.id)
    const notFound = recording(variant, 'error-page-not-found').response.body
    for (const act of [
      () => updateStubPage(token, 'gone-page', { Aufwand: { number: 5 } }),
      () => archiveStubPage(token, 'gone-page'),
      () => unarchiveStubPage(token, 'gone-page'),
    ]) {
      expect(errorOf(act)).toMatchObject({ status: 404, code: notFound.code, message: expect.stringContaining('Could not find page with ID: gone-page.') })
    }
    expect(queryStubPages(token).results.map((page) => page.id)).toEqual(before)
    expect(() => getStubPage(token, 'gone-page')).toThrow(/Could not find page/)
  })

  it('fail=401 answers with the recorded unauthorized code and message; an unrecorded status stays synthetic', () => {
    const exchange = recording(variant, 'error-unauthorized')
    expect(stubTokenFailureError(tokenFor(variant), 401)).toMatchObject({
      status: 401,
      code: exchange.response.body.code,
      message: exchange.response.body.message,
    })
    expect(stubTokenFailureError(tokenFor(variant), 503)).toMatchObject({ status: 503, code: 'service_unavailable', message: 'Simulated Notion failure (503)' })
  })

  it('serves the recorded data source for its id and 404s another; lists the recorded database', () => {
    const token = tokenFor(variant)
    const source = recording(variant, 'data-source').response.body
    expect(getStubbedDataSource(String(source.id), token)).toEqual(source)
    expect(errorOf(() => getStubbedDataSource('ds-123', token)).status).toBe(404)
    const [database] = getStubbedDatabases<Array<{ id: string; dataSources: Array<{ id: string; databaseId: string }> }>>(token)
    expect(database!.id).toBe((source.parent as { database_id: string }).database_id)
    expect(database!.dataSources[0]).toMatchObject({ id: source.id, databaseId: database!.id })
  })

  it('pages=<n> pads the session with filler pages in the recorded page shape', () => {
    const token = `notion_test_stub:data=recorded:pages=12:${variant === 'status' ? 'status=native:' : ''}${crypto.randomUUID()}`
    const pages = queryStubPages(token).results
    expect(pages).toHaveLength(12)
    const filler = pages.find((page) => page.id === 'stub-filler-001')!
    const real = recording(variant, 'page-retrieve').response.body
    expect(Object.keys(filler).sort()).toEqual(Object.keys(stable(real)).concat('created_time', 'last_edited_time', 'url').sort())
    expect((filler.properties.Status as Obj)[variant]).toMatchObject({ name: 'Today', color: 'blue' })
  })
})

describe('recorded mode is opt-in', () => {
  it('a stub token without data=recorded keeps the hand-written fixtures', () => {
    expect(getStubPage('notion_test_stub:plain', 'page-1').id).toBe('page-1')
    expect(getStubbedDatabases<Array<{ id: string }>>('notion_test_stub:plain')[0]!.id).toBe('db-123')
    expect(stubTokenFailureError('notion_test_stub:fail=401:plain', 401).message).toBe('Simulated Notion failure (401)')
  })

  it('recorded and hand-written sessions of the same suffix never share state', () => {
    updateStubPage('notion_test_stub:s1', 'page-1', { Status: { select: { name: 'Done' } } })
    expect(() => getStubPage(tokenFor('select', 's1'), 'page-1')).toThrow(/Could not find page/)
  })
})

describe('the committed recordings', () => {
  it('hold every named exchange for both variants, each in the recorded format', () => {
    for (const variant of RECORDING_VARIANTS) {
      for (const name of RECORDED_EXCHANGES) {
        const file = join(RECORDING_ROOT, variant, `${name}.json`)
        expect(existsSync(file), `${variant}/${name}`).toBe(true)
        const exchange = JSON.parse(readFileSync(file, 'utf-8')) as RecordedExchange
        expect(exchange).toMatchObject({ name, variant, notionVersion: '2025-09-03' })
        expect(typeof exchange.request.path).toBe('string')
        expect(typeof exchange.response.status).toBe('number')
      }
      expect(readdirSync(join(RECORDING_ROOT, variant)).sort()).toEqual(RECORDED_EXCHANGES.map((name) => `${name}.json`).sort())
    }
  })

  it('a missing recording fails loudly and names the recorder', () => {
    expect(() => loadRecording('select', 'data-source', '/nonexistent')).toThrow(/npm run notion:sandbox -- record/)
  })

  describe('leak guard', () => {
    const files = RECORDING_VARIANTS.flatMap((variant) => RECORDED_EXCHANGES.map((name) => join(RECORDING_ROOT, variant, `${name}.json`)))

    it.each(files)('%s holds no token, no real id, no real URL and no user detail', (file) => {
      const text = readFileSync(file, 'utf-8')
      expect(text).not.toMatch(/\b(?:ntn|secret)_[A-Za-z0-9]{6,}/)
      for (const id of text.match(/[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi) ?? []) {
        const dashed = id.includes('-') ? id : id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
        expect(dashed, `id ${id}`).toMatch(RECORDING_PLACEHOLDER_PATTERN)
      }
      for (const url of text.match(/https?:\/\/[^"\s]*notion\.so[^"\s]*/g) ?? []) {
        expect(url).toMatch(/^https:\/\/www\.notion\.so\/00000000000040008000\d{12}$/)
      }
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) return node.forEach(walk)
        if (typeof node !== 'object' || node === null) return
        if ((node as Obj).object === 'user') expect(Object.keys(node).sort()).toEqual(['id', 'object'])
        Object.values(node).forEach(walk)
      }
      walk(JSON.parse(text))
    })
  })
})

describe('recorded mode through the proxy routes', () => {
  const buildApp = async () => {
    const pages = (await import('~/server/api/notion/pages')).default
    const query = (await import('~/server/api/notion/query-data-source.post')).default
    const stubFailure = (await import('~/server/middleware/notion-stub-failure')).default
    const app = createApp()
    app.use(stubFailure)
    app.use('/api/notion/pages', pages)
    app.use('/api/notion/query-data-source', query)
    return supertest(toNodeListener(app))
  }

  afterEach(() => {
    vi.resetModules()
  })

  it('a query answers in the recorded envelope; an unknown page is a 404; fail=401 carries the recorded message', async () => {
    const request = await buildApp()
    const token = tokenFor('select')
    const source = recording('select', 'data-source').response.body
    const res = await request.post('/api/notion/query-data-source').set('Authorization', `Bearer ${token}`).send({ dataSourceId: source.id })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ object: 'list', type: 'page_or_data_source', has_more: false })
    expect(res.body.results).toHaveLength(8)

    const missing = await request.get('/api/notion/pages?pageId=gone').set('Authorization', `Bearer ${token}`)
    expect(missing.status).toBe(404)

    const failing = await request
      .post('/api/notion/query-data-source')
      .set('Authorization', `Bearer notion_test_stub:data=recorded:fail=401:${crypto.randomUUID()}`)
      .send({ dataSourceId: source.id })
    expect(failing.status).toBe(401)
    expect(failing.body.data.message).toBe(recording('select', 'error-unauthorized').response.body.message)
  })
})
