/**
 * @module kandoNextNotes
 * @description "Neu in diesem Build" (#1037), the pure half: what a Kan-do Next build contains (the build info that
 * `npm run next:install` writes, `scripts/next-install/core.mjs` `buildInfo`, baked in as `__KANDO_NEXT_BUILD__` by
 * `nuxt.config.ts`) and which of its PRs the app has not shown yet. The notes stay as the PRs wrote them (title and try
 * steps, English); only the frame around them is translated.
 * @responsibility
 * - `parseBuildInfo`: tolerant reader (a missing, unreadable or malformed file is no info; a bad PR entry is dropped)
 * - Seen state: `localStorage` key `SEEN_PRS_KEY` (outside `PERSISTED_KEYS`, like `kando-last-seen-version`), so a scenario
 *   load, "Testdaten neu laden" and "App zurücksetzen" keep it. It holds the PR numbers of the build last shown
 * - `splitNotes`: the new PRs and the rest, each newest first; no seen record means every PR is new
 */

export interface BuildNote {
  number: number
  title: string
  tries: string[]
}

export interface NextBuildInfo {
  build: number
  sha: string
  builtAt: string
  prs: BuildNote[]
}

/** The PR numbers of the build last shown (`{ build, prs }`). */
export const SEEN_PRS_KEY = 'kando-next-seen-prs'

const isNote = (value: unknown): value is BuildNote => {
  const note = value as Partial<BuildNote> | null
  return !!note && Number.isInteger(note.number) && typeof note.title === 'string' && Array.isArray(note.tries)
}

/** The build info from its JSON text, or null when it is missing or not build info. */
export function parseBuildInfo(text: string | null | undefined): NextBuildInfo | null {
  if (!text) return null
  try {
    const raw = JSON.parse(text) as Partial<NextBuildInfo> | null
    if (!raw || !Number.isInteger(raw.build) || !Array.isArray(raw.prs)) return null
    return {
      build: raw.build as number,
      sha: typeof raw.sha === 'string' ? raw.sha : '',
      builtAt: typeof raw.builtAt === 'string' ? raw.builtAt : '',
      prs: raw.prs.filter(isNote).map(note => ({ number: note.number, title: note.title, tries: note.tries.filter(line => typeof line === 'string') })),
    }
  } catch {
    return null
  }
}

/** The PR numbers already shown, or null when there is no record (a first open) or storage cannot be read. */
export function readSeenPrs(storage: Pick<Storage, 'getItem'>): Set<number> | null {
  try {
    const raw = JSON.parse(storage.getItem(SEEN_PRS_KEY) ?? 'null') as { prs?: unknown } | null
    if (!raw || !Array.isArray(raw.prs)) return null
    return new Set(raw.prs.filter((n): n is number => Number.isInteger(n)))
  } catch {
    return null
  }
}

/** Records the build's PRs as shown; false when storage refuses (the toast then comes again next start). */
export function writeSeenPrs(storage: Pick<Storage, 'setItem'>, info: NextBuildInfo): boolean {
  try {
    storage.setItem(SEEN_PRS_KEY, JSON.stringify({ build: info.build, prs: info.prs.map(note => note.number) }))
    return true
  } catch {
    return false
  }
}

/** The build's PRs not shown yet (`fresh`) and the rest (`earlier`), each newest first. */
export function splitNotes(info: NextBuildInfo, seen: ReadonlySet<number> | null): { fresh: BuildNote[], earlier: BuildNote[] } {
  const newestFirst = [...info.prs].reverse()
  if (!seen) return { fresh: newestFirst, earlier: [] }
  return {
    fresh: newestFirst.filter(note => !seen.has(note.number)),
    earlier: newestFirst.filter(note => seen.has(note.number)),
  }
}
