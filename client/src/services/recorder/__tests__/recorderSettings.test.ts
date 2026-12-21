import { beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  failKey: null as string | null,
  promptPresets: [] as Array<{ id: string; name: string; systemPrompt: string; builtin?: boolean }>,
  appPromptRules: [] as unknown[],
  userStats: { totalWords: 0, totalSessions: 0, domainWords: {}, appUsageCount: {} },
  hotwords: [] as string[],
  hotwordsError: false,
  runtimeInfo: { userId: 'u' } as unknown,
  runtimeError: false,
  runtimeCalls: 0,
  runtimeEvents: vi.fn(),
}))

vi.mock('@/services/store', async () => {
  const { getDefault } = await import('@/services/defaults')
  const getSetting = async (key: string, fallback?: unknown) => {
    if (harness.failKey === key) throw new Error(`${key} unavailable`)
    return harness.values.has(key) ? harness.values.get(key) : fallback
  }
  return {
    getSetting,
    // Like the real one: a failed read resolves to the key's default instead of rejecting.
    getSettingOrDefault: async (key: string, fallback?: unknown) => {
      try {
        return await getSetting(key, getDefault(key, fallback))
      } catch {
        return getDefault(key, fallback)
      }
    },
    getPromptPresets: async () => harness.promptPresets,
    getActivePresetId: async () => 'intent',
  }
})
vi.mock('@/services/personalization/store', () => ({
  getAppPromptRules: async () => harness.appPromptRules,
  getUserStats: async () => harness.userStats,
}))
vi.mock('@/services/hotwords/settings', () => ({
  loadActiveHotwords: async () => {
    if (harness.hotwordsError) throw new Error('hotwords unavailable')
    return harness.hotwords
  },
}))
vi.mock('@/services/bridge', () => ({
  getClientRuntimeInfo: async () => {
    harness.runtimeCalls++
    if (harness.runtimeError) throw new Error('runtime unavailable')
    return harness.runtimeInfo
  },
}))
vi.mock('@/services/debugLog', () => ({
  addRuntimeEvent: (...args: unknown[]) => harness.runtimeEvents(...args),
}))

import { CONTEXT_SELECTION_EDIT_PROMPT } from '@/services/contextAware'
import { DEFAULT_MIC_BOOST } from '@/services/defaults'
import { createDefaultUserStats } from '@/services/personalization/defaults'
import { RecorderSettings } from '../recorderSettings'

beforeEach(() => {
  harness.values.clear()
  harness.values.set('suppressLateFinalInsertion', false)
  harness.values.set('selectedMic', 'mic-1')
  harness.values.set('muteSystemAudioWhileRecording', false)
  harness.values.set('protectClipboard', true)
  harness.values.set('aiEnabled', true)
  harness.values.set('aiMinDurationSec', 0)
  harness.values.set('contextAwareWritingEnabled', false)
  harness.values.set('streamingDisplayEnabled', false)
  harness.values.set('injectHotwordsToPrompt', false)
  harness.values.set('micNoiseSuppression', true)
  harness.values.set('micKeepReady', false)
  harness.failKey = null
  harness.promptPresets = [{ id: 'intent', name: 'Intent', systemPrompt: 'Base', builtin: true }]
  harness.appPromptRules = []
  harness.userStats = { totalWords: 0, totalSessions: 0, domainWords: {}, appUsageCount: {} }
  harness.hotwords = []
  harness.hotwordsError = false
  harness.runtimeInfo = { userId: 'u' }
  harness.runtimeError = false
  harness.runtimeCalls = 0
  harness.runtimeEvents.mockReset()
})

describe('RecorderSettings', () => {
  it('starts with the previous recorder defaults', () => {
    const settings = new RecorderSettings()

    expect(settings.current).toEqual({
      micId: '',
      micBoost: DEFAULT_MIC_BOOST,
      noiseSuppression: true,
      muteSystemAudio: false,
      micKeepReady: false,
      protectClipboard: true,
      suppressLateFinalInsertion: false,
      presets: [],
      activePresetId: 'intent',
      aiEnabled: true,
      aiMinDurationSec: 0,
      contextAwareWriting: false,
      contextSelectionEditPrompt: CONTEXT_SELECTION_EDIT_PROMPT,
      appPromptRules: [],
      userStats: createDefaultUserStats(),
      hotwords: [],
      injectHotwords: false,
      language: 'auto',
      streamingDisplay: false,
      clientRuntimeInfo: null,
    })
  })

  it('normalizes hotwords, copies presets, and normalizes the speech language', () => {
    const settings = new RecorderSettings()
    const preset = { id: 'intent', name: 'Intent', systemPrompt: 'Base', builtin: true }

    settings.setHotwords(['  alpha ', 'alpha', '', 'beta'])
    settings.setPromptPresets([preset])
    settings.setSpeechLanguage('ru')

    expect(settings.current.hotwords).toEqual(['alpha', 'beta'])
    expect(settings.current.presets).toEqual([preset])
    expect(settings.current.presets[0]).not.toBe(preset)
    expect(settings.current.language).toBe('ru')
  })

  it('keeps the previous values when a refresh fails but applies the profile', async () => {
    const settings = new RecorderSettings()
    await settings.refresh()
    const previousPresets = settings.current.presets
    const previousRules = settings.current.appPromptRules

    harness.values.set('selectedMic', 'mic-2')
    harness.values.set('aiEnabled', false)
    harness.promptPresets = [{ id: 'intent', name: 'Intent', systemPrompt: 'New', builtin: true }]
    harness.appPromptRules = [{ id: 'new-rule' }]
    harness.userStats = { totalWords: 5, totalSessions: 1, domainWords: {}, appUsageCount: {} }
    harness.failKey = 'selectedMic'

    await expect(settings.refresh()).rejects.toThrow('selectedMic unavailable')

    expect(settings.current.micId).toBe('mic-1')
    expect(settings.current.aiEnabled).toBe(true)
    expect(settings.current.presets).toBe(previousPresets)
    expect(settings.current.appPromptRules).toBe(previousRules)
    expect(settings.current.userStats).toBe(harness.userStats)
  })

  it('caches the stored microphone boost as it is, for the recorder to hand to the capture', async () => {
    const settings = new RecorderSettings()
    harness.values.set('micBoost', '7.5')

    await settings.refresh()

    expect(settings.current.micBoost).toBe('7.5')
  })

  it('keeps an unrecognized boost raw: resolveMicBoost decides what it means at the point of use', async () => {
    const settings = new RecorderSettings()
    harness.values.set('micBoost', '0x10')

    await settings.refresh()

    expect(settings.current.micBoost).toBe('0x10')
  })

  it('reads the boost with the default as the answer to a failed read, so the refresh still succeeds', async () => {
    const settings = new RecorderSettings()
    harness.values.set('micBoost', '7.5')
    await settings.refresh()
    harness.failKey = 'micBoost'

    await expect(settings.refresh()).resolves.toEqual({ micKeepReadyTurnedOff: false })

    expect(settings.current.micBoost).toBe(DEFAULT_MIC_BOOST)
  })

  it('reports micKeepReadyTurnedOff only on a true-to-false transition', async () => {
    const settings = new RecorderSettings()
    harness.values.set('micKeepReady', true)

    await expect(settings.refresh()).resolves.toEqual({ micKeepReadyTurnedOff: false })
    harness.values.set('micKeepReady', false)
    await expect(settings.refresh()).resolves.toEqual({ micKeepReadyTurnedOff: true })
    await expect(settings.refresh()).resolves.toEqual({ micKeepReadyTurnedOff: false })
  })

  it('ignores an older profile version and keeps the current profile', () => {
    const settings = new RecorderSettings()
    const original = settings.current.userStats
    const newer = { totalWords: 10, totalSessions: 2, domainWords: {}, appUsageCount: {} }
    const version = settings.beginUserStatsRefresh()

    expect(settings.applyUserStats(newer, version - 1)).toBe(false)
    expect(settings.current.userStats).toBe(original)
    expect(settings.applyUserStats(newer, version)).toBe(true)
    expect(settings.current.userStats).toBe(newer)
    expect(settings.isLatestUserStatsRefresh(version - 1)).toBe(false)
    expect(settings.isLatestUserStatsRefresh(version)).toBe(true)
  })

  it('loads hotwords and the speech language in the second refresh phase', async () => {
    harness.hotwords = ['alpha', 'beta']
    harness.values.set('speechInput.language', 'ru')
    const settings = new RecorderSettings()

    await settings.refreshHotwordsAndLanguage()

    expect(settings.current.hotwords).toEqual(['alpha', 'beta'])
    expect(settings.current.language).toBe('ru')
  })

  it('resets hotwords and language when their reads fail', async () => {
    const settings = new RecorderSettings()
    settings.setHotwords(['stale'])
    settings.setSpeechLanguage('ru')
    harness.hotwordsError = true
    harness.failKey = 'speechInput.language'

    await expect(settings.refreshHotwordsAndLanguage()).resolves.toBeUndefined()

    expect(settings.current.hotwords).toEqual([])
    expect(settings.current.language).toBe('auto')
  })

  it('retries client runtime info after a failure and stops calling after success', async () => {
    const settings = new RecorderSettings()
    harness.runtimeError = true

    await settings.ensureClientRuntimeInfo()
    expect(settings.current.clientRuntimeInfo).toBeNull()
    expect(harness.runtimeCalls).toBe(1)

    harness.runtimeError = false
    await settings.ensureClientRuntimeInfo()
    expect(settings.current.clientRuntimeInfo).toBe(harness.runtimeInfo)
    expect(harness.runtimeCalls).toBe(2)

    await settings.ensureClientRuntimeInfo()
    expect(harness.runtimeCalls).toBe(2)
  })
})
