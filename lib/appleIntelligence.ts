/**
 * @module appleIntelligence
 * @description Typed wrapper over the Rust `ai_subtasks_*` commands (`src-tauri/src/apple_intelligence.rs`, #948): the
 * on-device model (Apple Intelligence, Foundation Models) that suggests small steps for "Unterteilen". Desktop only: on
 * the web (no Tauri) the model is `unsupported` and a suggestion fails with `unavailable`, without touching
 * `@tauri-apps/api`, which is imported lazily so the web build never loads it.
 *
 * Nothing here writes a task: the caller adds the steps through its one sub task writer (`useSubtasks.add`).
 */
import { isTauri } from '~/utils/isTauri'

/** The model's state on this Mac. Mirrors Rust's `Availability`. */
export const APPLE_INTELLIGENCE_AVAILABILITY = [
  'available',
  'device-not-eligible',
  'not-enabled',
  'model-not-ready',
  'unsupported',
  'unknown',
] as const
export type AppleIntelligenceAvailability = (typeof APPLE_INTELLIGENCE_AVAILABILITY)[number]

/** The error names Rust's `SuggestError` serializes to. */
export const APPLE_INTELLIGENCE_ERROR_NAMES = ['unavailable', 'guardrail', 'timeout', 'empty', 'invalid-request', 'failed'] as const
export type AppleIntelligenceErrorName = (typeof APPLE_INTELLIGENCE_ERROR_NAMES)[number]

export class AppleIntelligenceError extends Error {
  readonly kind: AppleIntelligenceErrorName

  constructor(kind: AppleIntelligenceErrorName) {
    super(`apple-intelligence: ${kind}`)
    this.name = 'AppleIntelligenceError'
    this.kind = kind
  }
}

/** Maps whatever `invoke` rejected with (Rust sends the bare kebab string) to an `AppleIntelligenceError`. */
export function toAppleIntelligenceError(error: unknown): AppleIntelligenceError {
  if (error instanceof AppleIntelligenceError) return error
  const name = typeof error === 'string' ? error : (error as { kind?: unknown } | null)?.kind
  return new AppleIntelligenceError(APPLE_INTELLIGENCE_ERROR_NAMES.find((known) => known === name) ?? 'failed')
}

/** The model's state; `unsupported` on the web, and when the call itself fails. Never prompts. */
export async function appleIntelligenceAvailability(): Promise<AppleIntelligenceAvailability> {
  if (!isTauri()) return 'unsupported'
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const state = await invoke<unknown>('ai_subtasks_available')
    return APPLE_INTELLIGENCE_AVAILABILITY.find((known) => known === state) ?? 'unknown'
  } catch {
    return 'unsupported'
  }
}

export interface SuggestSubtasksRequest {
  title: string
  note?: string
  /** The app's language (`de` or `en`): the steps come in it. */
  locale: string
}

/**
 * Small steps for a task, suggested by the on-device model: 1 to 7 titles, never empty. Rejects with an
 * {@link AppleIntelligenceError}; an answer that is not a list of titles is `failed`, an empty one `empty`.
 */
export async function suggestSubtasks(request: SuggestSubtasksRequest): Promise<string[]> {
  if (!isTauri()) throw new AppleIntelligenceError('unavailable')
  let answer: unknown
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    answer = await invoke<unknown>('ai_subtasks_suggest', { title: request.title, note: request.note ?? null, locale: request.locale })
  } catch (error) {
    throw toAppleIntelligenceError(error)
  }
  if (!Array.isArray(answer) || !answer.every((entry) => typeof entry === 'string')) throw new AppleIntelligenceError('failed')
  const titles = answer.map((entry) => entry.trim()).filter((entry) => entry !== '')
  if (titles.length === 0) throw new AppleIntelligenceError('empty')
  return titles
}
