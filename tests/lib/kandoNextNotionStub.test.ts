/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activeStubToken, answerStubRequest, endNotionStub, NEXT_STUB_TOKEN, NEXT_SUBITEMS_STUB_TOKEN, startNotionStub, STUB_STATE_KEY } from '~/lib/kandoNextNotionStub'
import { NotionClientAPI } from '~/integrations/NotionClientAPI'
import { setKandoNext } from '../helpers/kandoNext'

const tauriFetch = vi.fn()
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: (...args: unknown[]) => tauriFetch(...args) }))

const T = NEXT_STUB_TOKEN
const titleOf = (page: any) => page.properties.Name.title.map((part: any) => part.plain_text).join('')
const query = (body: Record<string, unknown> = {}) => answerStubRequest(T, 'POST', '/data_sources/ds-123/query', body)

beforeEach(() => {
  localStorage.clear()
  startNotionStub(T)
})

describe("Kan-do Next's in-app Notion stub (#1036): Notion's raw REST shapes", () => {
  it('answers the data-source query with the fixture pages (the mixed scenario finds page-1…4)', () => {
    const answer = query()
    expect(answer.status).toBe(200)
    const body = answer.body as any
    expect(body.results.map((page: any) => page.id)).toEqual(expect.arrayContaining(['page-1', 'page-2', 'page-3', 'page-4']))
    expect(body.has_more).toBe(false)
  })

  it('pages a query like Notion (page_size, start_cursor) and refuses an unknown cursor', () => {
    const first = query({ page_size: 2 }).body as any
    expect(first.results).toHaveLength(2)
    expect(first.has_more).toBe(true)
    const second = query({ page_size: 2, start_cursor: first.next_cursor }).body as any
    expect(second.results[0].id).not.toBe(first.results[0].id)
    expect(query({ start_cursor: 'nope' }).status).toBe(400)
  })

  it('answers the data source and the database with the stub schema; an unknown id is 404', () => {
    const source = answerStubRequest(T, 'GET', '/data_sources/ds-123').body as any
    expect(source).toMatchObject({ object: 'data_source', id: 'ds-123', parent: { database_id: 'db-123' } })
    expect(source.properties.Status.type).toBe('select')
    expect(answerStubRequest(T, 'GET', '/databases/db-123').body).toMatchObject({ object: 'database', id: 'db-123', data_sources: [{ id: 'ds-123' }] })
    expect(answerStubRequest(T, 'GET', '/data_sources/ds-x').status).toBe(404)
    expect(answerStubRequest(T, 'GET', '/databases/db-x').status).toBe(404)
  })

  it('answers the setup searches for databases, data sources and pages', () => {
    const search = (value: string) => (answerStubRequest(T, 'POST', '/search', { filter: { property: 'object', value } }).body as any).results
    expect(search('database')[0]).toMatchObject({ object: 'database', id: 'db-123' })
    expect(search('data_source')[0]).toMatchObject({ object: 'data_source', id: 'ds-123' })
    expect(search('page').length).toBeGreaterThan(0)
  })

  it('keeps a write: an update shows in the next read and survives a restart (localStorage)', () => {
    const update = answerStubRequest(T, 'PATCH', '/pages/page-1', { properties: { Name: { title: [{ text: { content: 'Neu' } }] } } })
    expect(update.status).toBe(200)
    expect(titleOf(answerStubRequest(T, 'GET', '/pages/page-1').body)).toBe('Neu')
    expect(JSON.parse(localStorage.getItem(STUB_STATE_KEY)!).pages.some((page: any) => page.id === 'page-1' && titleOf(page) === 'Neu')).toBe(true)
  })

  it('creates a page that a later query returns', () => {
    const created = answerStubRequest(T, 'POST', '/pages', { parent: { database_id: 'db-123' }, properties: { Name: { title: [{ text: { content: 'Angelegt' } }] } } }).body as any
    expect(created.id).toMatch(/^stub-page-/)
    expect((query().body as any).results.some((page: any) => page.id === created.id && titleOf(page) === 'Angelegt')).toBe(true)
  })

  it('archives (the query no longer returns it, a retrieve still does) and unarchives a page', () => {
    answerStubRequest(T, 'PATCH', '/pages/page-2', { archived: true })
    expect((query().body as any).results.some((page: any) => page.id === 'page-2')).toBe(false)
    expect((answerStubRequest(T, 'GET', '/pages/page-2').body as any).archived).toBe(true)
    answerStubRequest(T, 'PATCH', '/pages/page-2', { archived: false })
    expect((query().body as any).results.some((page: any) => page.id === 'page-2')).toBe(true)
  })

  it('answers an unknown page and an unknown endpoint with 404', () => {
    expect(answerStubRequest(T, 'GET', '/pages/nope').status).toBe(404)
    expect(answerStubRequest(T, 'GET', '/users/me').status).toBe(404)
  })

  it('fails every request for a fail=<status> token, like the server stub', () => {
    expect(answerStubRequest('notion_test_stub:fail=401:x', 'GET', '/data_sources/ds-123')).toMatchObject({ status: 401, body: { code: 'unauthorized' } })
  })

  it('a new scenario load starts again from the fixtures; ending the stub forgets it', () => {
    answerStubRequest(T, 'PATCH', '/pages/page-1', { properties: { Name: { title: [{ text: { content: 'Neu' } }] } } })
    startNotionStub(T)
    expect(titleOf(answerStubRequest(T, 'GET', '/pages/page-1').body)).toBe('Fokusaufgabe vorbereiten')
    expect(activeStubToken()).toBe(T)
    endNotionStub()
    expect(activeStubToken()).toBeNull()
  })

  const rename = (token: string, title: string) =>
    answerStubRequest(token, 'PATCH', '/pages/page-1', { properties: { Name: { title: [{ text: { content: title } }] } } })

  it("a request with another stub token never takes over the scenario's pages, also after the scenario's own edit", () => {
    rename(T, 'Eigene Änderung')
    rename('notion_test_stub:other', 'Fremd')
    answerStubRequest('notion_test_stub:other', 'POST', '/search', { filter: { value: 'page' } })
    expect(titleOf(answerStubRequest(T, 'GET', '/pages/page-1').body)).toBe('Eigene Änderung')
    expect(activeStubToken()).toBe(T)
    // the other token keeps its own pages in memory
    expect(titleOf(answerStubRequest('notion_test_stub:other', 'GET', '/pages/page-1').body)).toBe('Fremd')
  })

  it('a request still in flight after the stub ended never brings it back (the next start keeps the real token)', () => {
    rename(T, 'Eigene Änderung')
    endNotionStub()
    rename(T, 'Spät')
    answerStubRequest(T, 'POST', '/data_sources/ds-123/query', {})
    expect(localStorage.getItem(STUB_STATE_KEY)).toBeNull()
    expect(activeStubToken()).toBeNull()
  })
})

describe('NotionClientAPI in Kan-do Next: a stub token never reaches api.notion.com (#1036)', () => {
  beforeEach(() => {
    ;(window as any).__TAURI_INTERNALS__ = {}
    tauriFetch.mockReset()
  })
  afterEach(() => {
    delete (window as any).__TAURI_INTERNALS__
    setKandoNext(false)
  })

  it('answers a stub token in the app and never calls the Tauri HTTP plugin', async () => {
    setKandoNext(true)
    const api = new NotionClientAPI(T)
    const source = await api.getDataSource('ds-123')
    expect(source.id).toBe('ds-123')
    const { results } = await api.queryDataSource('ds-123')
    expect(results.length).toBeGreaterThan(0)
    const created = await api.createPage('db-123', { Name: { title: [{ text: { content: 'X' } }] } })
    expect(created.id).toMatch(/^stub-page-/)
    await expect(api.getPage('nope')).rejects.toMatchObject({ name: 'NotionAPIError', statusCode: 404 })
    expect(tauriFetch).not.toHaveBeenCalled()
  })

  it('sends a real token to Notion as before', async () => {
    setKandoNext(true)
    tauriFetch.mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ id: 'ds-1' }) })
    await new NotionClientAPI('ntn_real').getDataSource('ds-1')
    expect(tauriFetch).toHaveBeenCalledWith('https://api.notion.com/v1/data_sources/ds-1', expect.anything())
  })

  it('outside Kan-do Next a stub token takes the normal path (no in-app stub there)', async () => {
    tauriFetch.mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ id: 'ds-1' }) })
    await new NotionClientAPI(T).getDataSource('ds-1')
    expect(tauriFetch).toHaveBeenCalledTimes(1)
  })
})

describe('the in-app stub with sub-items (#949, scenario "Notion mit Unterelementen")', () => {
  const S = NEXT_SUBITEMS_STUB_TOKEN
  const relation = (page: any, name: string) => page.properties[name].relation.map((entry: any) => entry.id)
  const page = (id: string) => answerStubRequest(S, 'GET', `/pages/${id}`).body as any

  beforeEach(() => startNotionStub(S))

  it('has the sub-item relation pair and the parent with its sub-items; the plain stub has neither', () => {
    const source = answerStubRequest(S, 'GET', '/data_sources/ds-123').body as any
    expect(source.properties['Sub-item']).toMatchObject({ type: 'relation', relation: { data_source_id: 'ds-123', type: 'dual_property' } })
    expect((answerStubRequest(S, 'GET', '/databases/db-123').body as any).properties['Parent item']).toBeTruthy()
    const ids = (answerStubRequest(S, 'POST', '/data_sources/ds-123/query', {}).body as any).results.map((p: any) => p.id)
    expect(ids).toEqual(expect.arrayContaining(['page-1', 'sub-parent-1', 'sub-child-1']))
    expect(relation(page('sub-parent-1'), 'Sub-item')).toEqual(['sub-child-1', 'sub-child-2', 'sub-child-3'])
    expect((answerStubRequest(T, 'GET', '/data_sources/ds-123').body as any).properties['Sub-item']).toBeUndefined()
    expect(answerStubRequest(T, 'GET', '/pages/sub-parent-1').status).toBe(404)
  })

  it('keeps both sides of the pair in step, like Notion: a written parent, a written sub-item list, a created sub-item', () => {
    answerStubRequest(S, 'PATCH', '/pages/sub-child-2', { properties: { 'Parent item': { relation: [] } } })
    expect(relation(page('sub-parent-1'), 'Sub-item')).toEqual(['sub-child-1', 'sub-child-3'])
    answerStubRequest(S, 'PATCH', '/pages/sub-parent-1', { properties: { 'Sub-item': { relation: [{ id: 'sub-child-3' }, { id: 'sub-child-2' }] } } })
    expect(relation(page('sub-child-2'), 'Parent item')).toEqual(['sub-parent-1'])
    expect(relation(page('sub-child-1'), 'Parent item')).toEqual([])
    const created = answerStubRequest(S, 'POST', '/pages', { properties: { Name: { title: [{ text: { content: 'Neu' } }] }, 'Parent item': { relation: [{ id: 'sub-parent-1' }] } } }).body as any
    expect(relation(page('sub-parent-1'), 'Sub-item')).toEqual(['sub-child-3', 'sub-child-2', created.id])
  })
})
