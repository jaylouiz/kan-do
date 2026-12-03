import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NEXT_NOTES_TOAST_ID, resetNextNotesState, useNextNotes } from '~/composables/useNextNotes'
import { parseBuildInfo, SEEN_PRS_KEY, splitNotes, type NextBuildInfo } from '~/lib/kandoNextNotes'
import { toastAddMock } from '../mocks/nuxt-imports'
import { PERSISTED_KEYS } from '~/lib/dataStorage'
import { clearWebviewCopy } from '~/utils/dataFile/resetApp'

const note = (number: number) => ({ number, title: `PR ${number}`, tries: [`try ${number}`] })
const info = (build: number, numbers: number[]): NextBuildInfo => ({ build, sha: 'a'.repeat(40), builtAt: '2026-12-03T12:00:00.000Z', prs: numbers.map(note) })
const numbers = (notes: { number: number }[]) => notes.map(n => n.number)

describe('the build info of a Kan-do Next build (#1037)', () => {
  it('reads valid info and drops malformed PR entries', () => {
    const parsed = parseBuildInfo(JSON.stringify({ build: 3, sha: 'x', builtAt: 'y', prs: [note(1), { number: 'x' }, { number: 2, title: 't', tries: ['a', 4] }] }))
    expect(parsed).toEqual({ build: 3, sha: 'x', builtAt: 'y', prs: [note(1), { number: 2, title: 't', tries: ['a'] }] })
  })

  it('reads a missing, unreadable or foreign file as no info', () => {
    expect(parseBuildInfo(null)).toBeNull()
    expect(parseBuildInfo('{nope')).toBeNull()
    expect(parseBuildInfo(JSON.stringify({ prs: [] }))).toBeNull()
  })

  it('a scenario load or an app reset keeps the seen state: the key is outside the data file and the webview wipe', () => {
    expect(PERSISTED_KEYS).not.toContain(SEEN_PRS_KEY)
    localStorage.setItem(SEEN_PRS_KEY, JSON.stringify({ build: 3, prs: [1] }))
    clearWebviewCopy(localStorage)
    expect(localStorage.getItem(SEEN_PRS_KEY)).toBe(JSON.stringify({ build: 3, prs: [1] }))
    localStorage.removeItem(SEEN_PRS_KEY)
  })

  it('splits new and earlier PRs, newest first; no record makes every PR new', () => {
    const build = info(5, [10, 11, 12])
    expect(numbers(splitNotes(build, null).fresh)).toEqual([12, 11, 10])
    const split = splitNotes(build, new Set([10, 11, 99]))
    expect(numbers(split.fresh)).toEqual([12])
    expect(numbers(split.earlier)).toEqual([11, 10])
  })
})

describe('useNextNotes: "Neu in diesem Build" on start (#1037)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetNextNotesState()
    toastAddMock.mockClear()
    localStorage.clear()
  })
  afterEach(() => vi.useRealTimers())

  it('first open: every PR is new; the toast names build and count and its button opens the dialog', async () => {
    const notes = useNextNotes(info(3, [1, 2]))
    await notes.checkOnStart()
    expect(toastAddMock).toHaveBeenCalledTimes(1)
    const toast = toastAddMock.mock.calls[0]![0]
    expect(toast.id).toBe(NEXT_NOTES_TOAST_ID)
    expect(toast.title).toBe('Build 3: 2 neue Änderungen')
    toast.actions[0].onClick()
    expect(notes.state.open).toBe(true)
    expect(numbers(notes.state.fresh)).toEqual([2, 1])
    expect(JSON.parse(localStorage.getItem(SEEN_PRS_KEY)!)).toEqual({ build: 3, prs: [1, 2] })
  })

  it('a newer build shows only what came since the last open; the re-open keeps that split', async () => {
    localStorage.setItem(SEEN_PRS_KEY, JSON.stringify({ build: 3, prs: [1, 2] }))
    const notes = useNextNotes(info(4, [1, 2, 3]))
    await notes.checkOnStart()
    expect(toastAddMock.mock.calls[0]![0].title).toBe('Build 4: eine neue Änderung')
    notes.openNotes()
    expect(numbers(notes.state.fresh)).toEqual([3])
    expect(numbers(notes.state.earlier)).toEqual([2, 1])
  })

  it('a build whose PRs were all shown: no toast; the palette still opens the list', async () => {
    localStorage.setItem(SEEN_PRS_KEY, JSON.stringify({ build: 3, prs: [1, 2] }))
    const notes = useNextNotes(info(4, [1, 2]))
    await notes.checkOnStart()
    expect(toastAddMock).not.toHaveBeenCalled()
    notes.openNotes()
    expect(notes.state.open).toBe(true)
    expect(numbers(notes.state.earlier)).toEqual([2, 1])
  })

  it('runs once per start: a second check shows nothing', async () => {
    const notes = useNextNotes(info(3, [1]))
    await notes.checkOnStart()
    await notes.checkOnStart()
    expect(toastAddMock).toHaveBeenCalledTimes(1)
  })

  it('waits for the end of onboarding before it shows', async () => {
    let onboarding = true
    const notes = useNextNotes(info(3, [1]))
    const done = notes.checkOnStart(() => onboarding)
    await vi.advanceTimersByTimeAsync(1000)
    expect(toastAddMock).not.toHaveBeenCalled()
    expect(localStorage.getItem(SEEN_PRS_KEY)).toBeNull()
    onboarding = false
    await vi.advanceTimersByTimeAsync(500)
    await done
    expect(toastAddMock).toHaveBeenCalledTimes(1)
  })

  it('a build without info shows no toast; the palette opens the dialog with no notes', async () => {
    const notes = useNextNotes(null)
    await notes.checkOnStart()
    expect(toastAddMock).not.toHaveBeenCalled()
    notes.openNotes()
    expect(notes.state.open).toBe(true)
    expect(notes.state.info).toBeNull()
  })

  it('unreadable storage: no toast, no crash', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    try {
      const notes = useNextNotes(info(3, [1, 2]))
      await notes.checkOnStart()
      expect(toastAddMock).not.toHaveBeenCalled()
      // the palette still lists the build's PRs, not "Keine Änderungen gegenüber main."
      notes.openNotes()
      expect(numbers(notes.state.fresh)).toEqual([2, 1])
    } finally {
      getItem.mockRestore()
    }
  })
})
