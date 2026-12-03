// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest'
import { RECORDING_VARIANTS } from '~/server/utils/notionRecording'
import { loadRecording, recordedDataSource } from '~/server/utils/notionStubRecorded'
import {
  getStubbedDatabaseSchema,
  getStubbedDataSource,
  getStubbedTasks,
  getStubPages,
  resetNotionStubState,
} from '~/server/utils/notionStub'
import { splitMissing, stubPropertyType } from '~/tests/contract/helpers/shapeDrift'

/**
 * Drift of the hand-written Notion stub (`server/utils/notionStub.ts`, `tests/fixtures/notion/`) from real Notion
 * (#982, offline since #995): the stub answers with a subset of what Notion sends, never with a key Notion does not
 * send. The real side is the committed recordings of both Status types (`tests/fixtures/notion/recorded/`); the live
 * contract test `notion-recording-fresh` keeps them current. Compared are the key paths of a page, of a data source
 * and of every property value or schema entry, per property type.
 */

type Obj = Record<string, unknown>
type RealProps = Map<string, Obj[]>

const PAGE_EXCHANGES = ['page-retrieve', 'page-create', 'page-update', 'page-archive', 'page-unarchive'] as const

const realPages: Obj[] = RECORDING_VARIANTS.flatMap((variant) => [
  ...(['query-page-1', 'query-page-2'] as const).flatMap((name) => loadRecording(variant, name).response.body.results as Obj[]),
  ...PAGE_EXCHANGES.map((name) => loadRecording(variant, name).response.body),
])
const realDataSources: Obj[] = RECORDING_VARIANTS.map((variant) => recordedDataSource(variant))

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

/** Stub properties whose type no real property has, or whose paths the real data cannot confirm, are uncovered. */
const drift = (stubProps: Obj, real: RealProps): { uncovered: string[]; invented: string[] } => {
  const uncovered: string[] = []
  const invented: string[] = []
  for (const [name, value] of Object.entries(stubProps) as [string, Obj][]) {
    const type = stubPropertyType(value)
    const samples = real.get(type)
    if (!samples) {
      uncovered.push(`${name} (${type})`)
      continue
    }
    const split = splitMissing(value, samples)
    uncovered.push(...split.uncovered.map((path) => `${name}: ${path}`))
    invented.push(...split.invented.map((path) => `${name}: ${path}`))
  }
  return { uncovered, invented }
}

const withoutProperties = ({ properties: _p, ...rest }: Obj): Obj => rest

beforeEach(() => resetNotionStubState())

describe('the hand-written Notion stub against recorded Notion responses', () => {
  const realProps = byType(realPages.map((page) => page.properties as Obj))

  const stubPageSets: Record<string, () => Obj[]> = {
    'tasks.json': () => getStubbedTasks<Obj[]>(),
    'tasks-archive-ready.json': () => getStubbedTasks<Obj[]>('archive-ready'),
    // `toNativeStatus` pages of a `status=native` token
    'native Status pages': () => getStubPages('notion_test_stub:status=native:drift') as unknown as Obj[],
    // `fillerPage` of a `pages=<n>` token
    'filler pages': () => (getStubPages('notion_test_stub:pages=6:drift') as unknown as Obj[]).filter((page) => String(page.id).startsWith('stub-filler-')),
  }

  it.each(Object.keys(stubPageSets))('%s: no page key and no property path that real pages lack', (set) => {
    const pages = stubPageSets[set]!()
    expect(pages.length).toBeGreaterThan(0)
    for (const page of pages) {
      expect(splitMissing(withoutProperties(page), realPages.map(withoutProperties))).toEqual({ uncovered: [], invented: [] })
      expect(drift(page.properties as Obj, realProps)).toEqual({ uncovered: [], invented: [] })
    }
  })

  it('the native Status pages really carry the status shape the check covered', () => {
    const page = getStubPages('notion_test_stub:status=native:drift')[0]!
    expect(stubPropertyType(page.properties.Status as Obj)).toBe('status')
  })

  it('the stub data source and both schemas have no key and no schema path that real ones lack', () => {
    const stubSource = getStubbedDataSource<Obj>('ds-123')
    expect(splitMissing(withoutProperties(stubSource), realDataSources.map(withoutProperties))).toEqual({ uncovered: [], invented: [] })
    const real = byType(realDataSources.map((source) => source.properties as Obj))
    for (const variant of [undefined, 'status']) {
      expect(drift(getStubbedDatabaseSchema<Obj>(variant), real)).toEqual({ uncovered: [], invented: [] })
    }
  })

  it('every array property type of the recordings has at least one non-empty sample, so item paths are checked', () => {
    for (const type of ['title', 'multi_select']) {
      const samples = realProps.get(type) ?? []
      expect(samples.some((sample) => Array.isArray(sample[type]) && (sample[type] as unknown[]).length > 0), type).toBe(true)
    }
  })
})
