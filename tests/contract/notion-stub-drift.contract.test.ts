// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadNotionSandboxCredentials } from '~/server/utils/notionSandbox'
import type { SandboxDatabase, SandboxStatusType } from '~/server/utils/notionSandbox'
import { getStubbedDatabaseSchema, getStubbedDataSource, getStubbedDatabases, getStubbedTasks } from '~/server/utils/notionStub'
import { sandboxClient, teardownSandbox } from '~/scripts/notion-sandbox.mts'
import { createSeededSandbox } from './helpers/seededSandbox'
import { missingFrom, stubPropertyType } from './helpers/shapeDrift'

/**
 * Drift of the hand-written Notion stub (`server/utils/notionStub.ts`, `tests/fixtures/notion/`) from the real API (#982):
 * the stub answers with a subset of what Notion sends, never with a key Notion does not send. Compared are the key
 * paths of a page, of a data source and of every property value or schema entry, per property type, against a fresh
 * sandbox database (select and native Status). Opt-in like the rest of the contract suite:
 * NOTION_SANDBOX=1 npx vitest run tests/contract/notion-stub-drift.contract.test.ts. Setup: docs/testing/notion-sandbox.md.
 */
vi.setConfig({ testTimeout: 120_000, hookTimeout: 300_000 })

const creds = loadNotionSandboxCredentials()
const enabled = process.env.NOTION_SANDBOX === '1' && creds !== null

type Obj = Record<string, unknown>
type RealProps = Map<string, Obj[]>

/** Real property values (or schema entries) by Notion type, `id` and `type` kept: the stub may carry them too. */
const byType = (propertySets: Obj[]): RealProps => {
  const map: RealProps = new Map()
  for (const props of propertySets) {
    for (const value of Object.values(props) as Obj[]) {
      const type = String(value.type)
      map.set(type, [...(map.get(type) ?? []), value])
    }
  }
  return map
}

/** Stub properties whose type no real property has cannot be checked: reported, so the check cannot shrink unseen. */
const drift = (stubProps: Obj, real: RealProps): { uncovered: string[]; invented: string[] } => {
  const uncovered: string[] = []
  const invented: string[] = []
  for (const [name, value] of Object.entries(stubProps) as [string, Obj][]) {
    const type = stubPropertyType(value)
    const samples = real.get(type)
    if (!samples) uncovered.push(`${name} (${type})`)
    else invented.push(...missingFrom(value, samples).map((path) => `${name}: ${path}`))
  }
  return { uncovered, invented }
}

describe.skipIf(!enabled)('the Notion stub against real Notion (#982)', () => {
  const notion = sandboxClient(creds?.token ?? '')
  const label = `drift-${Date.now().toString(36)}`
  const dbs: Partial<Record<SandboxStatusType, SandboxDatabase>> = {}
  const realPages: Obj[] = []
  const realDataSources: Obj[] = []

  beforeAll(async () => {
    for (const type of ['select', 'status'] as const) {
      const db = await createSeededSandbox(notion, creds!.parentPageId, `${label}-${type}`, type, 'board')
      dbs[type] = db
      realDataSources.push((await notion.dataSources.retrieve({ data_source_id: db.dataSourceId })) as unknown as Obj)
      realPages.push(...((await notion.dataSources.query({ data_source_id: db.dataSourceId })).results as unknown as Obj[]))
    }
  })

  afterAll(async () => {
    if (creds) for (const type of ['select', 'status']) await teardownSandbox(notion, creds.parentPageId, `${label}-${type}`)
  })

  it('a stub page has no key a real page lacks, and its property values match the real ones per type', () => {
    const real = byType(realPages.map((page) => page.properties as Obj))
    const pages = [...getStubbedTasks<Obj[]>(), ...getStubbedTasks<Obj[]>('archive-ready')]
    for (const page of pages) {
      const { properties, ...rest } = page
      expect(missingFrom(rest, realPages.map(({ properties: _p, ...r }) => r))).toEqual([])
      expect(drift(properties as Obj, real)).toEqual({ uncovered: [], invented: [] })
    }
  })

  it('the stub data source has no key a real one lacks, and its schema entries match the real ones per type', () => {
    const stubSource = getStubbedDataSource<Obj>(getStubbedDatabases<{ dataSources: { id: string }[] }[]>()[0]!.dataSources[0]!.id)
    const { properties: _p, ...rest } = stubSource
    expect(missingFrom(rest, realDataSources.map(({ properties: _q, ...r }) => r))).toEqual([])
    const real = byType(realDataSources.map((source) => source.properties as Obj))
    for (const variant of [undefined, 'status']) {
      expect(drift(getStubbedDatabaseSchema<Obj>(variant), real)).toEqual({ uncovered: [], invented: [] })
    }
  })
})
