// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadNotionSandboxCredentials } from '~/server/utils/notionSandbox'
import { RECORDED_EXCHANGES, RECORDING_VARIANTS } from '~/server/utils/notionRecording'
import type { RecordedExchange, RecordingVariant } from '~/server/utils/notionRecording'
import { loadRecording } from '~/server/utils/notionStubRecorded'
import { recordingFile, recordVariant, runRecord, sdkRequest, withVariantDatabase } from '~/scripts/notion-recording.mts'
import { sandboxClient, teardownSandbox } from '~/scripts/notion-sandbox.mts'
import { createSeededSandbox } from './helpers/seededSandbox'
import { keyPaths } from './helpers/shapeDrift'

/**
 * Freshness of the committed Notion recordings (#995) that the stub's recorded mode replays and the offline drift
 * check (`tests/server/api/notion/notion-stub-drift.test.ts`) holds the hand-written stub to: a fresh recording of
 * both Status types from new sandbox databases must match the committed one in key paths (both directions),
 * statuses and error codes. A mismatch means Notion changed: re-record with `npm run notion:sandbox -- record --save`.
 * Opt-in like the rest of the contract suite: NOTION_SANDBOX=1 npx vitest run tests/contract/notion-recording-fresh.contract.test.ts.
 */
vi.setConfig({ testTimeout: 120_000, hookTimeout: 600_000 })

const creds = loadNotionSandboxCredentials()
const enabled = process.env.NOTION_SANDBOX === '1' && creds !== null

const STALE = 'the committed recording is stale: run `npm run notion:sandbox -- record --save`'

describe.skipIf(!enabled)('the committed Notion recordings against a fresh recording (#995)', () => {
  const notion = sandboxClient(creds?.token ?? '')
  const invalid = sandboxClient('invalid-recording-token')
  const label = `fresh-${Date.now().toString(36)}`
  const outDir = mkdtempSync(join(tmpdir(), 'kd-recording-fresh-'))

  beforeAll(async () => {
    await runRecord({
      outDir,
      mode: 'save',
      variants: RECORDING_VARIANTS,
      record: (variant) =>
        withVariantDatabase(
          async () => {
            const db = await createSeededSandbox(notion, creds!.parentPageId, `${label}-${variant}`, variant, 'board')
            return { dataSourceId: db.dataSourceId, request: sdkRequest(notion), unauthorizedRequest: sdkRequest(invalid) }
          },
          () => teardownSandbox(notion, creds!.parentPageId, `${label}-${variant}`),
          (session) => recordVariant(variant, session),
        ),
    })
  })

  afterAll(async () => {
    rmSync(outDir, { recursive: true, force: true })
    // `withVariantDatabase` tears down after each variant; this catches a run stopped between setup and teardown
    if (creds) for (const variant of RECORDING_VARIANTS) await teardownSandbox(notion, creds.parentPageId, `${label}-${variant}`)
  })

  const fresh = (variant: RecordingVariant, name: (typeof RECORDED_EXCHANGES)[number]): RecordedExchange =>
    JSON.parse(readFileSync(recordingFile(outDir, variant, name), 'utf-8')) as RecordedExchange

  it.each(RECORDING_VARIANTS.flatMap((variant) => RECORDED_EXCHANGES.map((name) => [variant, name] as const)))(
    '%s/%s: same status, error code and key paths',
    (variant, name) => {
      const committed = loadRecording(variant, name)
      const now = fresh(variant, name)
      expect(now.response.status, STALE).toBe(committed.response.status)
      expect(now.response.body.code, STALE).toBe(committed.response.body.code)
      const committedPaths = keyPaths(committed.response.body)
      const freshPaths = keyPaths(now.response.body)
      expect([...freshPaths].filter((path) => !committedPaths.has(path)).sort(), `${STALE} (Notion sends new keys)`).toEqual([])
      expect([...committedPaths].filter((path) => !freshPaths.has(path)).sort(), `${STALE} (Notion no longer sends these keys)`).toEqual([])
    },
  )
})
