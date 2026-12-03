import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isNotionStubEnabled, NOTION_STUB_API_KEY } from '../../server/utils/notionStub'

// Proof for #981 that the dev-only seed modes and the Notion stub stay out of a shipped build: a build made WITHOUT
// NOTION_STUB_ENABLED=true (`npm run generate` for the desktop app, `npm run build:cloudflare` for the web app) holds
// none of `plugins/e2e-seed.client.ts` and none of the stub's client-side hooks. A seed mode that shipped could wipe
// local state (`?seed=clear`) or replace it with test data, so this does not rest on the build flags alone.
// It reads the build output, so it needs a build first and skips without one (like copy-editor-build-output.test.ts):
//   npm run generate && npx vitest run tests/config/dev-only-build-output.test.ts
//   DEV_ONLY_BUILD_DIR=<dir> picks another output directory (e.g. the Cloudflare build).
// CI runs exactly this after `npm run generate`, with DEV_ONLY_REQUIRE_BUILD=1, and `npm run release` after its compile
// step. The E2E build and the dev instance carry the seed plugin on purpose (`__NOTION_STUB_ALLOWED__`, nuxt.config.ts).
//
// What the stub's server half guards at runtime (a node-server build keeps its routes, which pick the stub by token
// or environment) is the second block: no flag and `NODE_ENV=production` mean the sentinel token is a plain token.

const root = resolve(__dirname, '../..')
const outputDir = resolve(process.env.DEV_ONLY_BUILD_DIR ?? resolve(root, '.output'))

// A string literal each survives minification; `source` is where it lives, so a rename there fails the anchor test
// below instead of letting this list silently check for something that no longer exists.
const MARKERS: { marker: string; source: string }[] = [
  { marker: '__kandoE2E', source: 'plugins/e2e-seed.client.ts' }, // the window handle the specs drive
  { marker: 'newday-notice', source: 'plugins/e2e-seed.client.ts' }, // a seed mode name
  { marker: 'dayclose', source: 'plugins/e2e-seed.client.ts' }, // a seed mode name
  { marker: 'notion-sandbox', source: 'plugins/e2e-seed.client.ts' }, // the seed mode that reads real Notion credentials
  { marker: 'notion_test_stub', source: 'server/utils/notionStub.ts' }, // the stub's sentinel token (also in TokenStep.vue)
  { marker: 'stub-filler', source: 'server/utils/notionStub.ts' }, // the stub's synthetic pages
  { marker: 'Simulated Notion failure', source: 'server/utils/notionStub.ts' }, // the stub's failure mode
]

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : [path]
  })
}

// Where the build is required (the dedicated CI step) a missing build fails: the proof must not pass by checking nothing.
describe.skipIf(!existsSync(outputDir) && !process.env.DEV_ONLY_REQUIRE_BUILD)('a build without NOTION_STUB_ENABLED has no seed modes and no Notion stub (#981)', () => {
  const textFiles = existsSync(outputDir) ? files(outputDir).filter(path => /\.(m?js|css|html|json)$/.test(path)) : []

  it('has a build to look at', () => {
    expect(textFiles.length).toBeGreaterThan(5)
  })

  it.each(MARKERS)('contains no $marker', ({ marker }) => {
    const hits = textFiles.filter(path => readFileSync(path, 'utf8').includes(marker))
    expect(hits).toEqual([])
  })
})

describe('the markers of the build-output check', () => {
  it.each(MARKERS)('$marker still exists in $source', ({ marker, source }) => {
    expect(readFileSync(resolve(root, source), 'utf8')).toContain(marker)
  })
})

describe('the Notion stub in a production process (#981)', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('is off for the sentinel token and its session and option variants when no flag is set', () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('NOTION_STUB_ENABLED', '')
    vi.stubEnv('E2E_NOTION_STUB', '')
    for (const token of [NOTION_STUB_API_KEY, `${NOTION_STUB_API_KEY}:session`, `${NOTION_STUB_API_KEY}:fail=401:session`]) {
      expect(isNotionStubEnabled(token)).toBe(false)
    }
  })

  it('is on for the sentinel token only where the build allows it', () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('NOTION_STUB_ENABLED', 'true')
    expect(isNotionStubEnabled(NOTION_STUB_API_KEY)).toBe(true)
    expect(isNotionStubEnabled('secret_real_token')).toBe(false)
  })
})
