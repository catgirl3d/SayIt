// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setHotwordsCache } from '@/services/recorder'
import {
  BUILTIN_SETS,
  BUILTIN_SET_ACTIVE_KEY,
  BUILTIN_SET_EXTRA_WORDS_KEY,
  BUILTIN_SET_WORDS_KEY,
  CUSTOM_THEME_ACTIVE_KEY,
  CUSTOM_THEMES_KEY,
  LEGACY_MANUAL_WORDS_KEY,
  type CustomTheme,
  MAX_HOTWORDS,
} from '../model'
import { useHotwordsManager } from '../useHotwordsManager'

const storeMocks = vi.hoisted(() => {
  const stored = new Map<string, unknown>()
  return {
    stored,
    setSetting: vi.fn(async (key: string, value: unknown) => {
      stored.set(key, value)
    }),
  }
})

vi.mock('@/services/recorder', () => ({ setHotwordsCache: vi.fn() }))

vi.mock('@/services/store', async () => {
  const { getDefault } = await import('@/services/defaults')
  return {
    getSetting: vi.fn(async (key: string, fallback: unknown) => (
      storeMocks.stored.has(key) ? storeMocks.stored.get(key) : getDefault(key, fallback)
    )),
    setSetting: storeMocks.setSetting,
  }
})

const setSetting = storeMocks.setSetting

interface FixtureOptions {
  themes?: CustomTheme[]
  themeActive?: Record<string, boolean>
  builtinActive?: Record<string, boolean>
}

function makeFlags(keys: string[], overrides: Record<string, boolean> = {}): Record<string, boolean> {
  return Object.fromEntries(keys.map((key) => [key, overrides[key] ?? false]))
}

function seedSettings(options: FixtureOptions = {}) {
  const themes = [...(options.themes ?? [
    { id: 't1', name: 'Theme 1', words: [] },
    { id: 't2', name: 'Theme 2', words: [] },
  ])]
  const builtinWords = Object.fromEntries(
    Object.entries(BUILTIN_SETS).map(([key, set]) => [key, [...set.words]]),
  )
  const themeActive = makeFlags(themes.map((theme) => theme.id), options.themeActive)

  storeMocks.stored.set(BUILTIN_SET_WORDS_KEY, builtinWords)
  storeMocks.stored.set(BUILTIN_SET_EXTRA_WORDS_KEY, {})
  storeMocks.stored.set(
    BUILTIN_SET_ACTIVE_KEY,
    makeFlags(Object.keys(BUILTIN_SETS), options.builtinActive),
  )
  storeMocks.stored.set(CUSTOM_THEMES_KEY, themes)
  storeMocks.stored.set(CUSTOM_THEME_ACTIVE_KEY, themeActive)
  storeMocks.stored.set(LEGACY_MANUAL_WORDS_KEY, [])
}

function clearActionEffects() {
  vi.mocked(setSetting).mockClear()
  vi.mocked(setHotwordsCache).mockClear()
}

function expectWrites(keys: string[]) {
  expect(setSetting.mock.calls.map(([key]) => key)).toEqual(keys)
}

function expectSingleCacheRefresh(words: string[]) {
  expect(setHotwordsCache).toHaveBeenCalledTimes(1)
  expect(setHotwordsCache).toHaveBeenCalledWith(words)
}

async function renderManager(options: FixtureOptions = {}) {
  seedSettings(options)
  const { result } = renderHook(() => useHotwordsManager())
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(setSetting).not.toHaveBeenCalled()
  vi.mocked(setHotwordsCache).mockClear()
  return { result }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe('useHotwordsManager', () => {
  beforeEach(() => {
    storeMocks.stored.clear()
    storeMocks.setSetting.mockReset()
    storeMocks.setSetting.mockImplementation(async (key: string, value: unknown) => {
      storeMocks.stored.set(key, value)
    })
    vi.mocked(setHotwordsCache).mockClear()
  })

  it('moves a category ahead of the hotword limit', async () => {
    const firstWords = Array.from({ length: MAX_HOTWORDS }, (_, index) => `w${index}`)
    const t1 = { id: 't1', name: 'Theme 1', words: firstWords }
    const t2 = { id: 't2', name: 'Theme 2', words: ['zeta'] }
    const { result } = await renderManager({
      themes: [t1, t2],
      themeActive: { t1: true, t2: true },
    })

    expect(result.current.hotwords).toHaveLength(MAX_HOTWORDS)
    expect(result.current.hotwords).not.toContain('zeta')

    clearActionEffects()
    await act(async () => {
      await result.current.moveTheme(1, 0)
    })

    expect(result.current.hotwords).toHaveLength(MAX_HOTWORDS)
    expect(result.current.hotwords[0]).toBe('zeta')
    expect(result.current.hotwords[MAX_HOTWORDS - 1]).toBe(firstWords[MAX_HOTWORDS - 2])
    expect(result.current.hotwords).not.toContain(firstWords[MAX_HOTWORDS - 1])
    expectWrites([CUSTOM_THEMES_KEY, CUSTOM_THEME_ACTIVE_KEY])
    expect(setSetting.mock.calls[0][1]).toEqual([t2, t1])
    expectSingleCacheRefresh(result.current.hotwords)
  })

  it('removes a category word unless another active source still contains it', async () => {
    const { result } = await renderManager({
      themes: [
        { id: 't1', name: 'Theme 1', words: ['only-t1', 'shared'] },
        { id: 't2', name: 'Theme 2', words: ['shared'] },
      ],
      themeActive: { t1: true, t2: true },
    })

    clearActionEffects()
    await act(async () => {
      await result.current.removeWordFromTheme('t1', 'only-t1')
    })

    expect(result.current.hotwords).toEqual(['shared'])
    expectWrites([CUSTOM_THEMES_KEY])
    expectSingleCacheRefresh(result.current.hotwords)

    clearActionEffects()
    await act(async () => {
      await result.current.removeWordFromTheme('t1', 'shared')
    })

    expect(result.current.hotwords).toEqual(['shared'])
    expectWrites([CUSTOM_THEMES_KEY])
    expectSingleCacheRefresh(result.current.hotwords)
  })

  it('removes a category, its active flag, and its pending input', async () => {
    const { result } = await renderManager({
      themes: [
        { id: 't1', name: 'Theme 1', words: ['only-t1', 'shared'] },
        { id: 't2', name: 'Theme 2', words: ['shared'] },
      ],
      themeActive: { t1: true, t2: true },
    })

    act(() => {
      result.current.setThemeInput('t1', 'pending input')
    })

    clearActionEffects()
    await act(async () => {
      await result.current.removeTheme('t1')
    })

    expect(result.current.hotwords).toEqual(['shared'])
    expect(result.current.customThemeActive).not.toHaveProperty('t1')
    expect(result.current.themeInputs).not.toHaveProperty('t1')
    expectWrites([CUSTOM_THEMES_KEY, CUSTOM_THEME_ACTIVE_KEY])
    expect(setSetting.mock.calls[0][1]).toEqual([
      { id: 't2', name: 'Theme 2', words: ['shared'] },
    ])
    expectSingleCacheRefresh(result.current.hotwords)
  })

  it('toggles a category and refuses an activation over the token budget', async () => {
    const oversizedWords = Array.from(
      { length: 251 },
      (_, index) => `b${String(index).padStart(5, '0')}`,
    )
    const { result } = await renderManager({
      themes: [
        { id: 't1', name: 'Theme 1', words: ['theme-one', 'theme-two'] },
        { id: 'too-big', name: 'Too Big', words: oversizedWords },
      ],
      themeActive: { t1: true, 'too-big': false },
    })

    clearActionEffects()
    await act(async () => {
      await result.current.toggleCustomTheme('t1')
    })

    expect(result.current.hotwords).toEqual([])
    expectWrites([CUSTOM_THEME_ACTIVE_KEY])
    expectSingleCacheRefresh(result.current.hotwords)

    clearActionEffects()
    await act(async () => {
      await result.current.toggleCustomTheme('t1')
    })

    expect(result.current.hotwords).toEqual(['theme-one', 'theme-two'])
    expectWrites([CUSTOM_THEME_ACTIVE_KEY])
    expectSingleCacheRefresh(result.current.hotwords)

    const beforeRejectedToggle = result.current.hotwords
    expect(result.current.customThemeBlocked['too-big']).toBe(true)
    clearActionEffects()
    await act(async () => {
      await result.current.toggleCustomTheme('too-big')
    })

    expect(result.current.hotwords).toBe(beforeRejectedToggle)
    expect(setSetting).not.toHaveBeenCalled()
    expect(setHotwordsCache).not.toHaveBeenCalled()
  })

  it('places an enabled built-in set before active custom categories', async () => {
    const themeWords = ['theme-term']
    const { result } = await renderManager({
      themes: [{ id: 't1', name: 'Theme 1', words: themeWords }],
      themeActive: { t1: true },
    })
    const key = Object.keys(BUILTIN_SETS).find(
      (candidate) => result.current.builtinSetBlocked[candidate] === false,
    )
    if (key === undefined) throw new Error('Expected a built-in set to fit the token budget')

    clearActionEffects()
    await act(async () => {
      await result.current.toggleBuiltinSet(key)
    })

    expect(result.current.hotwords).toEqual([...BUILTIN_SETS[key].words, ...themeWords])
    expect(result.current.builtinSetActive[key]).toBe(true)
    expectWrites([BUILTIN_SET_ACTIVE_KEY])
    expectSingleCacheRefresh(result.current.hotwords)
  })

  it('removes a built-in word after persisting extras before defaults', async () => {
    const key = 'ai'
    const removedWord = BUILTIN_SETS[key].words[0]
    const { result } = await renderManager({ builtinActive: { [key]: true } })

    clearActionEffects()
    await act(async () => {
      await result.current.removeWordFromBuiltinSet(key, removedWord)
    })

    const expectedWords = BUILTIN_SETS[key].words.filter((word) => word !== removedWord)
    expect(result.current.builtinSetWords[key]).toEqual(expectedWords)
    expect(result.current.hotwords).toEqual(expectedWords)
    expectWrites([BUILTIN_SET_EXTRA_WORDS_KEY, BUILTIN_SET_WORDS_KEY])
    expect(setSetting.mock.calls[0][1]).toEqual({})
    expect(setSetting.mock.calls[1][1]).toEqual(expect.objectContaining({ [key]: expectedWords }))
    expectSingleCacheRefresh(result.current.hotwords)
  })

  it('adds built-in words to extras and clears duplicate-only input without writing', async () => {
    const key = 'ai'
    const addedWord = 'NewBuiltinTerm'
    const { result } = await renderManager({ builtinActive: { [key]: true } })

    act(() => {
      result.current.setBuiltinSetInput(key, addedWord)
    })
    clearActionEffects()
    await act(async () => {
      await result.current.addWordsToBuiltinSet(key)
    })

    expect(result.current.builtinSetWords[key]).toEqual([...BUILTIN_SETS[key].words, addedWord])
    expect(result.current.hotwords).toEqual([...BUILTIN_SETS[key].words, addedWord])
    expect(result.current.builtinSetInputs[key]).toBe('')
    expectWrites([BUILTIN_SET_EXTRA_WORDS_KEY, BUILTIN_SET_WORDS_KEY])
    expect(setSetting.mock.calls[0][1]).toEqual({ [key]: [addedWord] })
    expect(setSetting.mock.calls[1][1]).toEqual(
      expect.objectContaining({ [key]: BUILTIN_SETS[key].words }),
    )
    expectSingleCacheRefresh(result.current.hotwords)

    const unchangedHotwords = result.current.hotwords
    act(() => {
      result.current.setBuiltinSetInput(key, BUILTIN_SETS[key].words[0])
    })
    clearActionEffects()
    await act(async () => {
      await result.current.addWordsToBuiltinSet(key)
    })

    expect(result.current.hotwords).toBe(unchangedHotwords)
    expect(result.current.builtinSetInputs[key]).toBe('')
    expect(setSetting).not.toHaveBeenCalled()
    expect(setHotwordsCache).not.toHaveBeenCalled()
  })

  it('restores built-in defaults and removes extras on reset', async () => {
    const key = 'ai'
    const { result } = await renderManager({ builtinActive: { [key]: true } })

    clearActionEffects()
    await act(async () => {
      await result.current.removeWordFromBuiltinSet(key, BUILTIN_SETS[key].words[0])
    })
    expectSingleCacheRefresh(result.current.hotwords)

    act(() => {
      result.current.setBuiltinSetInput(key, 'UserAddedTerm')
    })
    clearActionEffects()
    await act(async () => {
      await result.current.addWordsToBuiltinSet(key)
    })
    expectSingleCacheRefresh(result.current.hotwords)

    clearActionEffects()
    await act(async () => {
      await result.current.resetBuiltinSet(key)
    })

    expect(result.current.builtinSetWords[key]).toEqual(BUILTIN_SETS[key].words)
    expect(result.current.hotwords).toEqual(BUILTIN_SETS[key].words)
    expect(storeMocks.stored.get(BUILTIN_SET_EXTRA_WORDS_KEY)).toEqual({})
    expectWrites([BUILTIN_SET_EXTRA_WORDS_KEY, BUILTIN_SET_WORDS_KEY])
    expectSingleCacheRefresh(result.current.hotwords)
  })

  it('adds a typed word to an active category and clears its input', async () => {
    const addedWord = 'theme-added'
    const { result } = await renderManager({ themeActive: { t1: true } })

    act(() => {
      result.current.setThemeInput('t1', addedWord)
    })
    clearActionEffects()
    await act(async () => {
      await result.current.addWordsToTheme('t1')
    })

    expect(result.current.customThemes[0].words).toEqual([addedWord])
    expect(result.current.hotwords).toEqual([addedWord])
    expect(result.current.themeInputs.t1).toBe('')
    expectWrites([CUSTOM_THEMES_KEY, CUSTOM_THEME_ACTIVE_KEY])
    expectSingleCacheRefresh(result.current.hotwords)
  })

  it('copies an active built-in set into a new active category', async () => {
    const key = 'ai'
    const { result } = await renderManager({ builtinActive: { [key]: true } })
    const currentWords = result.current.builtinSetWords[key]
    expect(result.current.builtinSetCopyable[key]).toBe(true)

    clearActionEffects()
    await act(async () => {
      await result.current.copyBuiltinSetToTheme(key)
    })

    const newTheme = result.current.customThemes[0]
    expect(newTheme.words).toEqual(currentWords)
    expect(result.current.customThemeActive[newTheme.id]).toBe(true)
    expect(result.current.builtinSetActive[key]).toBe(false)
    expect(result.current.hotwords).toEqual(currentWords)
    for (const word of currentWords) {
      expect(result.current.hotwords.filter((item) => item === word)).toHaveLength(1)
    }
    expectWrites([CUSTOM_THEMES_KEY, CUSTOM_THEME_ACTIVE_KEY, BUILTIN_SET_ACTIVE_KEY])
    expect(setSetting.mock.calls[0][1]).toEqual(result.current.customThemes)
    expect(setSetting.mock.calls[1][1]).toEqual(
      expect.objectContaining({ [newTheme.id]: true }),
    )
    expect(setSetting.mock.calls[2][1]).toEqual(
      expect.objectContaining({ [key]: false }),
    )
    expectSingleCacheRefresh(result.current.hotwords)
  })

  it('adds and removes a suggested term from an active category', async () => {
    const suggestedWord = 'suggested-term'
    const { result } = await renderManager({ themeActive: { t1: true } })

    clearActionEffects()
    await act(async () => {
      await result.current.toggleSuggestedTerm('t1', suggestedWord)
    })

    expect(result.current.hotwords).toEqual([suggestedWord])
    expectWrites([CUSTOM_THEMES_KEY])
    expectSingleCacheRefresh(result.current.hotwords)

    clearActionEffects()
    await act(async () => {
      await result.current.toggleSuggestedTerm('t1', suggestedWord)
    })

    expect(result.current.hotwords).toEqual([])
    expectWrites([CUSTOM_THEMES_KEY])
    expectSingleCacheRefresh(result.current.hotwords)
  })

  it('uses the latest category flags when two edits run in separate acts', async () => {
    const themes = [
      { id: 't1', name: 'Theme 1', words: ['t1-only'] },
      { id: 't2', name: 'Theme 2', words: ['t2-unique'] },
    ]
    const { result } = await renderManager({
      themes,
      themeActive: { t1: true, t2: true },
    })
    const themesBeforeToggle = result.current.customThemes

    clearActionEffects()
    await act(async () => {
      await result.current.toggleCustomTheme('t2')
    })

    expect(result.current.hotwords).toEqual(['t1-only'])
    expect(result.current.customThemes).toBe(themesBeforeToggle)
    expectWrites([CUSTOM_THEME_ACTIVE_KEY])
    expectSingleCacheRefresh(result.current.hotwords)

    clearActionEffects()
    await act(async () => {
      await result.current.removeWordFromTheme('t1', 't1-only')
    })

    expect(result.current.hotwords).not.toContain('t2-unique')
    expect(result.current.hotwords).not.toContain('t1-only')
    expectWrites([CUSTOM_THEMES_KEY])
    expectSingleCacheRefresh(result.current.hotwords)
  })

  it('waits for built-in extras before writing the default word list', async () => {
    const key = 'ai'
    const { result } = await renderManager({ builtinActive: { [key]: true } })
    const gate = deferred()
    const removedWord = BUILTIN_SETS[key].words[0]
    storeMocks.setSetting.mockImplementationOnce(async (settingKey, value) => {
      await gate.promise
      storeMocks.stored.set(settingKey, value)
    })

    clearActionEffects()
    let action!: Promise<void>
    await act(async () => {
      action = result.current.removeWordFromBuiltinSet(key, removedWord)
    })

    expectWrites([BUILTIN_SET_EXTRA_WORDS_KEY])
    expect(setSetting.mock.calls.some(([settingKey]) => settingKey === BUILTIN_SET_WORDS_KEY)).toBe(false)

    gate.resolve()
    await act(async () => {
      await action
    })

    expectWrites([BUILTIN_SET_EXTRA_WORDS_KEY, BUILTIN_SET_WORDS_KEY])
    expectSingleCacheRefresh(result.current.hotwords)
  })
})
