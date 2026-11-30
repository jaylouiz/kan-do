// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { ACCESS_HEADER, verifyAccessJwt, type AccessEnv, type CertsFetcher } from './access'

const TEAM = 'kando-test.cloudflareaccess.com'
const AUD = 'aud-tag-123'
const ENV: AccessEnv = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }
const NOW = 1_800_000_000

const b64url = (bytes: Uint8Array | string) => Buffer.from(bytes).toString('base64url')

async function keyPair(kid: string) {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair
  const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey) as JsonWebKey), kid }
  return { privateKey: pair.privateKey, jwk }
}

async function sign(privateKey: CryptoKey, payload: Record<string, unknown>, header: Record<string, unknown> = { alg: 'RS256', kid: 'k1' }) {
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(input))
  return `${input}.${b64url(new Uint8Array(signature))}`
}

const claims = (over: Record<string, unknown> = {}) => ({
  aud: [AUD], iss: `https://${TEAM}`, exp: NOW + 600, nbf: NOW - 10, iat: NOW - 10, email: 'me@example.org', ...over,
})

async function setup() {
  const k1 = await keyPair('k1')
  const fetchCerts = vi.fn<CertsFetcher>(async () => ({ keys: [k1.jwk] }))
  const request = (token?: string) => new Request('https://kan-do-dev.example/ui', token ? { headers: { [ACCESS_HEADER]: token } } : {})
  const verify = (token: string | undefined, env: AccessEnv = ENV) => verifyAccessJwt(request(token), env, { fetchCerts, now: () => NOW, cache: new Map() })
  return { k1, fetchCerts, verify }
}

describe('verifyAccessJwt', () => {
  it('accepts a valid token from the team, for this application, and fetches the team certs', async () => {
    const { k1, fetchCerts, verify } = await setup()
    expect(await verify(await sign(k1.privateKey, claims()))).toBe(true)
    expect(fetchCerts).toHaveBeenCalledWith(`https://${TEAM}/cdn-cgi/access/certs`)
  })

  it('accepts a single-string aud too', async () => {
    const { k1, verify } = await setup()
    expect(await verify(await sign(k1.privateKey, claims({ aud: AUD })))).toBe(true)
  })

  it('normalises a team domain given with scheme and trailing slash', async () => {
    const { k1, verify } = await setup()
    expect(await verify(await sign(k1.privateKey, claims()), { ...ENV, ACCESS_TEAM_DOMAIN: `https://${TEAM}/` })).toBe(true)
  })

  it.each([
    ['expired (beyond the 60 s clock skew)', claims({ exp: NOW - 61 })],
    ['not yet valid', claims({ nbf: NOW + 600 })],
    ['another application', claims({ aud: ['other-aud'] })],
    ['another team', claims({ iss: 'https://evil.cloudflareaccess.com' })],
    ['no exp', claims({ exp: undefined })],
  ])('rejects a token that is %s', async (_, payload) => {
    const { k1, verify } = await setup()
    expect(await verify(await sign(k1.privateKey, payload))).toBe(false)
  })

  it('rejects a token signed by a key the team does not publish', async () => {
    const { verify } = await setup()
    const stranger = await keyPair('k1')
    expect(await verify(await sign(stranger.privateKey, claims()))).toBe(false)
  })

  it('rejects alg none, a tampered payload, garbage and a missing header', async () => {
    const { k1, verify } = await setup()
    const good = await sign(k1.privateKey, claims())
    const [h, , s] = good.split('.')
    const none = `${b64url(JSON.stringify({ alg: 'none', kid: 'k1' }))}.${b64url(JSON.stringify(claims()))}.`
    expect(await verify(none)).toBe(false)
    expect(await verify(`${h}.${b64url(JSON.stringify(claims({ email: 'x@y.z' })))}.${s}`)).toBe(false)
    expect(await verify('not.a.jwt')).toBe(false)
    expect(await verify(undefined)).toBe(false)
  })

  it('fails closed when the vars are missing (no certs fetched)', async () => {
    const { k1, fetchCerts, verify } = await setup()
    const token = await sign(k1.privateKey, claims())
    expect(await verify(token, { ACCESS_AUD: AUD })).toBe(false)
    expect(await verify(token, { ACCESS_TEAM_DOMAIN: TEAM })).toBe(false)
    expect(fetchCerts).not.toHaveBeenCalled()
  })

  it('fails closed when the certs cannot be fetched', async () => {
    const { k1, fetchCerts, verify } = await setup()
    fetchCerts.mockRejectedValueOnce(new Error('network'))
    expect(await verify(await sign(k1.privateKey, claims()))).toBe(false)
  })

  it('caches the certs; an unknown kid refetches at most once a minute (key rotation, no fetch burst)', async () => {
    const k1 = await keyPair('k1')
    const k2 = await keyPair('k2')
    let published = [k1.jwk]
    let now = NOW
    const fetchCerts = vi.fn<CertsFetcher>(async () => ({ keys: published }))
    const cache = new Map()
    const verify = (token: string) => verifyAccessJwt(new Request('https://x/', { headers: { [ACCESS_HEADER]: token } }), ENV, { fetchCerts, now: () => now, cache })
    expect(await verify(await sign(k1.privateKey, claims()))).toBe(true)
    expect(await verify(await sign(k1.privateKey, claims()))).toBe(true)
    expect(fetchCerts).toHaveBeenCalledTimes(1)
    // A burst of unknown kids inside the minute: no new fetch, all denied.
    for (const kid of ['x1', 'x2', 'x3']) expect(await verify(await sign(k1.privateKey, claims(), { alg: 'RS256', kid }))).toBe(false)
    expect(fetchCerts).toHaveBeenCalledTimes(1)
    // Access rotates: after the minute, the new kid triggers one refetch and verifies.
    published = [k1.jwk, k2.jwk]
    now = NOW + 61
    expect(await verify(await sign(k2.privateKey, claims({ exp: now + 600 }), { alg: 'RS256', kid: 'k2' }))).toBe(true)
    expect(fetchCerts).toHaveBeenCalledTimes(2)
  })
})
