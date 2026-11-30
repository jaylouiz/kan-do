/**
 * Cloudflare Access check of the dev instance (#946, ADR 021 "Dev instance"): `vars.GATE = "access"`. Access sits in
 * front of the Worker and adds a signed JWT to every request it lets through; the Worker verifies it itself, so a missing
 * or misconfigured Access application leaves the instance closed instead of open (fail closed).
 *
 * Verified: RS256 signature against the team's published keys (`https://<team>/cdn-cgi/access/certs`), `iss` = the team,
 * `aud` contains the application's AUD tag, `exp` in the future, `nbf` not in the future. `ACCESS_TEAM_DOMAIN` and
 * `ACCESS_AUD` are plain vars (neither is a secret); a missing one denies every request.
 */
import { logWorkerError } from './log'

export const ACCESS_HEADER = 'Cf-Access-Jwt-Assertion'
/** Keys are refetched after this, and for an unknown `kid` (Access rotates its keys) at most once per FORCED_REFETCH_SECONDS. */
const CERTS_TTL_SECONDS = 60 * 60
const FORCED_REFETCH_SECONDS = 60
const CLOCK_SKEW_SECONDS = 60

export interface AccessEnv {
  ACCESS_TEAM_DOMAIN?: string
  ACCESS_AUD?: string
}

interface Jwk extends JsonWebKey { kid?: string }
export type CertsFetcher = (url: string) => Promise<{ keys?: Jwk[] }>
interface CachedCerts { keys: Jwk[], fetchedAt: number }

export interface AccessDeps {
  fetchCerts?: CertsFetcher
  now?: () => number
  /** Per isolate; tests pass their own. */
  cache?: Map<string, CachedCerts>
}

const isolateCache = new Map<string, CachedCerts>()

const defaultFetchCerts: CertsFetcher = async (url) => {
  const response = await fetch(url, { headers: { Accept: 'application/json' } })
  if (!response.ok) throw new Error(`certs ${response.status}`)
  return await response.json() as { keys?: Jwk[] }
}

function decodeSegment(segment: string): unknown {
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4))
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0))))
}

function decodeBytes(segment: string): Uint8Array<ArrayBuffer> {
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4))
  return Uint8Array.from(binary, c => c.charCodeAt(0))
}

export function teamHost(domain: string): string {
  return domain.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '')
}

async function keysFor(team: string, kid: string, deps: Required<AccessDeps>): Promise<Jwk | undefined> {
  const url = `https://${team}/cdn-cgi/access/certs`
  const cached = deps.cache.get(url)
  const fresh = cached && deps.now() - cached.fetchedAt < CERTS_TTL_SECONDS
  if (fresh) {
    const hit = cached.keys.find(key => key.kid === kid)
    // A burst of tokens with made-up `kid`s must not turn into as many fetches of the certs.
    if (hit || deps.now() - cached.fetchedAt < FORCED_REFETCH_SECONDS) return hit
  }
  const body = await deps.fetchCerts(url)
  const keys = Array.isArray(body.keys) ? body.keys : []
  deps.cache.set(url, { keys, fetchedAt: deps.now() })
  return keys.find(key => key.kid === kid)
}

/** Whether the request carries a valid Access token for this application. Never throws. */
export async function verifyAccessJwt(request: Request, env: AccessEnv, deps: AccessDeps = {}): Promise<boolean> {
  const team = env.ACCESS_TEAM_DOMAIN ? teamHost(env.ACCESS_TEAM_DOMAIN) : ''
  const aud = env.ACCESS_AUD?.trim()
  if (!team || !aud) {
    logWorkerError('access: ACCESS_TEAM_DOMAIN or ACCESS_AUD is not set, denying every request')
    return false
  }
  const token = request.headers.get(ACCESS_HEADER)
  if (!token) return false
  const resolved: Required<AccessDeps> = {
    fetchCerts: deps.fetchCerts ?? defaultFetchCerts,
    now: deps.now ?? (() => Math.floor(Date.now() / 1000)),
    cache: deps.cache ?? isolateCache,
  }
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return false
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string]
    const header = decodeSegment(headerPart) as { alg?: unknown, kid?: unknown }
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') return false
    const payload = decodeSegment(payloadPart) as { aud?: unknown, iss?: unknown, exp?: unknown, nbf?: unknown }
    const now = resolved.now()
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
    if (!audiences.includes(aud)) return false
    if (payload.iss !== `https://${team}`) return false
    if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_SECONDS <= now) return false
    if (typeof payload.nbf === 'number' && payload.nbf - CLOCK_SKEW_SECONDS > now) return false

    const jwk = await keysFor(team, header.kid, resolved)
    if (!jwk) return false
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decodeBytes(signaturePart), new TextEncoder().encode(`${headerPart}.${payloadPart}`))
  }
  catch (error) {
    logWorkerError('access: token check failed', error)
    return false
  }
}
