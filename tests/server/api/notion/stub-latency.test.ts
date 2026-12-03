// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, toNodeListener } from 'h3'
import supertest from 'supertest'
import { STUB_LATENCY_PRESETS, stubLatencyMs } from '~/server/utils/notionStub'

// #982: a stub token with `latency=<preset|ms>` (or NOTION_STUB_LATENCY server-wide) makes the stub answer slowly, so
// loading and sync states can be designed, screenshotted and tested without real Notion.

describe('stubLatencyMs', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('is 0 without an option, for a real token and for an unknown value', () => {
    vi.stubEnv('NOTION_STUB_LATENCY', '')
    expect(stubLatencyMs('notion_test_stub')).toBe(0)
    expect(stubLatencyMs('notion_test_stub:session')).toBe(0)
    expect(stubLatencyMs('secret_real:latency=slow')).toBe(0)
    expect(stubLatencyMs('notion_test_stub:latency=sloow:s')).toBe(0)
    expect(stubLatencyMs(null)).toBe(0)
  })

  it('reads a preset name or a number of ms next to the other options', () => {
    expect(stubLatencyMs('notion_test_stub:latency=slow:s')).toBe(STUB_LATENCY_PRESETS.slow)
    expect(stubLatencyMs('notion_test_stub:latency=fast')).toBe(0)
    expect(stubLatencyMs('notion_test_stub:pages=130:latency=250:s')).toBe(250)
    expect(stubLatencyMs('notion_test_stub:latency=999999:s')).toBe(10_000)
  })

  it('falls back to NOTION_STUB_LATENCY, and the token option wins', () => {
    vi.stubEnv('NOTION_STUB_LATENCY', 'typical')
    expect(stubLatencyMs('notion_test_stub:s')).toBe(STUB_LATENCY_PRESETS.typical)
    expect(stubLatencyMs('notion_test_stub:latency=fast:s')).toBe(0)
    expect(stubLatencyMs('real_token')).toBe(0)
  })
})

describe('the stub middleware delays the answer', () => {
  afterEach(() => {
    vi.resetModules()
    vi.unstubAllEnvs()
  })

  const buildApp = async () => {
    const stub = (await import('~/server/middleware/notion-stub-failure')).default
    const ping = (await import('~/server/api/notion/ping.get')).default
    const app = createApp()
    app.use(stub)
    app.use('/api/notion/ping', ping)
    return supertest(toNodeListener(app))
  }

  const timed = async (token: string) => {
    vi.stubEnv('NODE_ENV', 'development')
    const request = await buildApp()
    const start = Date.now()
    const res = await request.get('/api/notion/ping').set('Authorization', `Bearer ${token}`)
    return { res, ms: Date.now() - start }
  }

  it('waits the asked time, then answers normally', async () => {
    const { res, ms } = await timed('notion_test_stub:latency=300:lat-a')
    expect(res.status).toBe(200)
    expect(ms).toBeGreaterThanOrEqual(280)
  })

  it('does not wait without the option', async () => {
    const { res, ms } = await timed('notion_test_stub:lat-b')
    expect(res.status).toBe(200)
    expect(ms).toBeLessThan(250)
  })

  it('a failing token fails after the delay', async () => {
    const { res, ms } = await timed('notion_test_stub:latency=300:fail=429:lat-c')
    expect(res.status).toBe(429)
    expect(ms).toBeGreaterThanOrEqual(280)
  })
})
