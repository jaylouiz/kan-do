import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

const ai = await import('~/lib/appleIntelligence')

const setDesktop = (on: boolean) => {
  if (on) (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
  else delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
}

beforeEach(() => {
  invoke.mockReset()
  setDesktop(true)
})
afterEach(() => setDesktop(false))

describe('apple intelligence wrapper on the web', () => {
  it('is unsupported and never touches Tauri', async () => {
    setDesktop(false)
    await expect(ai.appleIntelligenceAvailability()).resolves.toBe('unsupported')
    await expect(ai.suggestSubtasks({ title: 'Steuer', locale: 'de' })).rejects.toMatchObject({ name: 'AppleIntelligenceError', kind: 'unavailable' })
    expect(invoke).not.toHaveBeenCalled()
  })
})

describe('apple intelligence wrapper on the desktop', () => {
  it('reads the availability, unknown names as unknown, a failed call as unsupported', async () => {
    invoke.mockResolvedValueOnce('available')
    await expect(ai.appleIntelligenceAvailability()).resolves.toBe('available')
    expect(invoke).toHaveBeenLastCalledWith('ai_subtasks_available')
    invoke.mockResolvedValueOnce('something-new')
    await expect(ai.appleIntelligenceAvailability()).resolves.toBe('unknown')
    invoke.mockRejectedValueOnce(new Error('no command'))
    await expect(ai.appleIntelligenceAvailability()).resolves.toBe('unsupported')
  })

  it('sends title, note and locale and answers the trimmed titles', async () => {
    invoke.mockResolvedValueOnce([' Unterlagen sammeln ', '', 'Formular öffnen'])
    await expect(ai.suggestSubtasks({ title: 'Steuer', note: 'bis Juli', locale: 'de' })).resolves.toEqual(['Unterlagen sammeln', 'Formular öffnen'])
    expect(invoke).toHaveBeenLastCalledWith('ai_subtasks_suggest', { title: 'Steuer', note: 'bis Juli', locale: 'de' })
    invoke.mockResolvedValueOnce(['Step'])
    await ai.suggestSubtasks({ title: 'Tax', locale: 'en' })
    expect(invoke).toHaveBeenLastCalledWith('ai_subtasks_suggest', { title: 'Tax', note: null, locale: 'en' })
  })

  it('maps every failure to one typed error', async () => {
    invoke.mockRejectedValueOnce('guardrail')
    await expect(ai.suggestSubtasks({ title: 'x', locale: 'de' })).rejects.toMatchObject({ kind: 'guardrail' })
    invoke.mockRejectedValueOnce('something-else')
    await expect(ai.suggestSubtasks({ title: 'x', locale: 'de' })).rejects.toMatchObject({ kind: 'failed' })
    invoke.mockResolvedValueOnce('not a list')
    await expect(ai.suggestSubtasks({ title: 'x', locale: 'de' })).rejects.toMatchObject({ kind: 'failed' })
    invoke.mockResolvedValueOnce(['  ', ''])
    await expect(ai.suggestSubtasks({ title: 'x', locale: 'de' })).rejects.toMatchObject({ kind: 'empty' })
  })
})
