import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UsageEventInput } from '@/types/usage'

const bridge = vi.hoisted(() => ({
  historyList: vi.fn(),
  historyCount: vi.fn(),
  historyDelete: vi.fn(),
  deleteAudioFile: vi.fn(),
  usageRecord: vi.fn(),
  usageSummary: vi.fn(),
  usageClear: vi.fn(),
  storeGet: vi.fn(),
  storeSet: vi.fn(),
}))

const nativeInvoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke: nativeInvoke }))

vi.mock('../bridge', () => bridge)

import { clearStats, countHistory, deleteHistoryWithRecording, EMPTY_USAGE_SUMMARY, estimateTypingTimeSec, getSetting, getSettingOrDefault, getStats, listHistory, recordUsage, setSetting } from '../store'
import { getDefault } from '../defaults'

describe('native app settings batch', () => {
  it('uses the registered transaction command and propagates a failed commit', async () => {
    const actual = await vi.importActual<typeof import('../bridge')>('../bridge')
    const settings = { 'cloudAi.model': 'saved-model', 'cloudAi.apiKey': 'saved-key' }
    const failure = new Error('transaction failed')
    nativeInvoke.mockRejectedValueOnce(failure)

    await expect(actual.storeSetAppSettings(settings)).rejects.toBe(failure)

    expect(nativeInvoke).toHaveBeenCalledExactlyOnceWith('store_set_app_settings', { settings })
  })
})

describe('native usage commands', () => {
  beforeEach(() => {
    nativeInvoke.mockReset()
  })

  it('sends the dictation metadata to the registered usage command', async () => {
    const actual = await vi.importActual<typeof import('../bridge')>('../bridge')
    const event = {
      charCount: 40,
      durationSec: 2.5,
      appId: 'Code.exe',
      workMode: 'local',
      promptPresetId: 'intent',
    } satisfies UsageEventInput
    nativeInvoke.mockResolvedValue(undefined)

    await actual.usageRecord(event)

    expect(nativeInvoke).toHaveBeenCalledExactlyOnceWith('usage_record', { event })
  })

  it('propagates a failed native usage write', async () => {
    const actual = await vi.importActual<typeof import('../bridge')>('../bridge')
    const failure = new Error('database is locked')
    nativeInvoke.mockRejectedValue(failure)

    await expect(actual.usageRecord({ charCount: 8, durationSec: 1.5, workMode: 'local' }))
      .rejects.toBe(failure)
  })

  it.each([null, 1_000])('passes the cutoff %s to the native summary command', async (sinceMs) => {
    const actual = await vi.importActual<typeof import('../bridge')>('../bridge')
    const summary = { ...EMPTY_USAGE_SUMMARY, totalChars: 40, totalDurationSec: 2.5 }
    nativeInvoke.mockResolvedValue(summary)

    await expect(actual.usageSummary(sinceMs)).resolves.toEqual(summary)

    expect(nativeInvoke).toHaveBeenCalledExactlyOnceWith('usage_summary', { sinceMs })
  })

  it('clears statistics through the registered native usage command', async () => {
    const actual = await vi.importActual<typeof import('../bridge')>('../bridge')
    nativeInvoke.mockResolvedValue(undefined)

    await actual.usageClear()

    expect(nativeInvoke).toHaveBeenCalledExactlyOnceWith('usage_clear')
  })
})

describe('history reads', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('propagates a failed history list read', async () => {
    const failure = new Error('history list failed')
    bridge.historyList.mockRejectedValueOnce(failure)

    await expect(listHistory()).rejects.toBe(failure)
  })

  it('propagates a failed history count read', async () => {
    const failure = new Error('history count failed')
    bridge.historyCount.mockRejectedValueOnce(failure)

    await expect(countHistory()).rejects.toBe(failure)
  })

  it('propagates a failed statistics read instead of returning zero totals', async () => {
    vi.resetModules()
    const store = await import('../store')
    const failure = new Error('statistics read failed')
    bridge.usageSummary.mockRejectedValueOnce(failure)

    await expect(store.getStats()).rejects.toBe(failure)
  })
})

describe('deleteHistoryWithRecording', () => {
  beforeEach(() => {
    bridge.deleteAudioFile.mockReset()
    bridge.historyDelete.mockReset()
  })

  it('deletes the recording file before the history record', async () => {
    const order: string[] = []
    bridge.deleteAudioFile.mockImplementation(async (path: string) => {
      order.push(`audio:${path}`)
    })
    bridge.historyDelete.mockImplementation(async (id: string) => {
      order.push(`record:${id}`)
    })

    await deleteHistoryWithRecording({ id: 'rec-1', audioFilePath: 'C:\\recordings\\one.wav' })

    expect(order).toEqual(['audio:C:\\recordings\\one.wav', 'record:rec-1'])
  })

  it('deletes the record even when deleting the recording file fails', async () => {
    bridge.deleteAudioFile.mockRejectedValueOnce(new Error('file locked'))
    bridge.historyDelete.mockResolvedValueOnce(undefined)

    await expect(
      deleteHistoryWithRecording({ id: 'rec-1', audioFilePath: 'C:\\recordings\\one.wav' }),
    ).resolves.toBeUndefined()

    expect(bridge.deleteAudioFile).toHaveBeenCalledExactlyOnceWith('C:\\recordings\\one.wav')
    expect(bridge.historyDelete).toHaveBeenCalledExactlyOnceWith('rec-1')
  })

  it('does not touch the audio file when the record has no path', async () => {
    bridge.historyDelete.mockResolvedValueOnce(undefined)

    await deleteHistoryWithRecording({ id: 'rec-1' })

    expect(bridge.deleteAudioFile).not.toHaveBeenCalled()
    expect(bridge.historyDelete).toHaveBeenCalledExactlyOnceWith('rec-1')
  })

  it('propagates a failed history delete', async () => {
    const failure = new Error('database locked')
    bridge.deleteAudioFile.mockResolvedValueOnce(undefined)
    bridge.historyDelete.mockRejectedValueOnce(failure)

    await expect(
      deleteHistoryWithRecording({ id: 'rec-1', audioFilePath: 'C:\\recordings\\one.wav' }),
    ).rejects.toBe(failure)
  })
})

describe('usage statistics', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('records a dictation through the native usage log only', async () => {
    const event = { charCount: 40, durationSec: 2.5, appId: 'Code.exe', workMode: 'local', promptPresetId: 'intent' }
    bridge.usageRecord.mockResolvedValue(undefined)

    await recordUsage(event)

    expect(bridge.usageRecord).toHaveBeenCalledExactlyOnceWith(event)
    expect(bridge.storeGet).not.toHaveBeenCalled()
    expect(bridge.storeSet).not.toHaveBeenCalled()
  })

  it('reads the home totals from the all-time usage summary', async () => {
    bridge.usageSummary.mockResolvedValue({ ...EMPTY_USAGE_SUMMARY, totalChars: 320, totalDurationSec: 12.5 })

    await expect(getStats()).resolves.toEqual({ totalDurationSec: 12.5, totalChars: 320 })

    expect(bridge.usageSummary).toHaveBeenCalledExactlyOnceWith(null)
    expect(bridge.storeGet).not.toHaveBeenCalled()
  })

  it('clears statistics by clearing the usage log', async () => {
    bridge.usageClear.mockResolvedValue(undefined)

    await clearStats()

    expect(bridge.usageClear).toHaveBeenCalledTimes(1)
    expect(bridge.storeSet).not.toHaveBeenCalled()
  })
})

describe('usage summary sharing', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('shares one all-time read between home totals and the personalization profile', async () => {
    vi.resetModules()
    const store = await import('../store')
    const { getUserStats } = await import('../personalization/store')
    bridge.usageSummary.mockResolvedValue({
      ...store.EMPTY_USAGE_SUMMARY,
      takes: 9,
      totalChars: 1_000,
      totalDurationSec: 6,
      apps: [{ key: 'Code.exe', takes: 8, chars: 600 }],
      firstUsedAt: 1_000,
    })

    const [stats, profile] = await Promise.all([store.getStats(), getUserStats()])

    expect(stats).toEqual({ totalDurationSec: 6, totalChars: 1_000 })
    expect(profile).toEqual({
      totalWords: 600,
      totalSessions: 9,
      domainWords: { 'Code.exe': 600 },
      appUsageCount: { 'Code.exe': 8 },
      firstUsedAt: 1_000,
      lastUsedAt: undefined,
    })
    expect(bridge.usageSummary).toHaveBeenCalledExactlyOnceWith(null)
  })

  it('retries a rejected shared summary so home and personalization can recover', async () => {
    vi.resetModules()
    const store = await import('../store')
    const { getUserStats } = await import('../personalization/store')
    const failure = new Error('database is locked')
    bridge.usageSummary.mockRejectedValueOnce(failure).mockResolvedValue({
      ...store.EMPTY_USAGE_SUMMARY,
      takes: 1,
      totalChars: 40,
      totalDurationSec: 2,
      apps: [{ key: 'Code.exe', takes: 1, chars: 40 }],
    })

    await expect(Promise.all([store.getUsageSummary(null), getUserStats()])).rejects.toBe(failure)
    expect(bridge.usageSummary).toHaveBeenCalledExactlyOnceWith(null)

    await expect(Promise.all([store.getStats(), getUserStats()])).resolves.toEqual([
      { totalDurationSec: 2, totalChars: 40 },
      {
        totalWords: 40,
        totalSessions: 1,
        domainWords: { 'Code.exe': 40 },
        appUsageCount: { 'Code.exe': 1 },
        firstUsedAt: undefined,
        lastUsedAt: undefined,
      },
    ])
    expect(bridge.usageSummary).toHaveBeenCalledTimes(2)
  })

  it('refreshes home and the real profile after a dictation and clears both without losing the first-use date', async () => {
    vi.resetModules()
    const store = await import('../store')
    const { getUserStats } = await import('../personalization/store')
    const lastUsedAt = new Date(2026, 9, 13, 15).getTime()
    const hourBuckets = new Array(24).fill(0)
    hourBuckets[15] = 1
    bridge.usageSummary
      .mockResolvedValueOnce({
        ...store.EMPTY_USAGE_SUMMARY,
        takes: 1,
        totalChars: 10,
        totalDurationSec: 1,
        apps: [{ key: 'Code.exe', takes: 1, chars: 10 }],
        firstUsedAt: 1_000,
      })
      .mockResolvedValueOnce({
        ...store.EMPTY_USAGE_SUMMARY,
        takes: 2,
        totalChars: 18,
        totalDurationSec: 2.5,
        datedTakes: 1,
        datedChars: 8,
        maxDurationSec: 1.5,
        activeDays: 1,
        hourBuckets,
        apps: [{ key: 'Code.exe', takes: 2, chars: 18 }],
        workModes: [{ key: 'local', takes: 1, chars: 8 }],
        promptPresets: [{ key: 'intent', takes: 1, chars: 8 }],
        firstUsedAt: 1_000,
        lastUsedAt,
      })
      .mockResolvedValueOnce({ ...store.EMPTY_USAGE_SUMMARY, firstUsedAt: 1_000 })
    bridge.usageRecord.mockResolvedValue(undefined)
    bridge.usageClear.mockResolvedValue(undefined)

    const [initialStats, initialProfile] = await Promise.all([store.getStats(), getUserStats()])
    expect(initialStats).toEqual({ totalDurationSec: 1, totalChars: 10 })
    expect(initialProfile.totalWords).toBe(10)
    expect(bridge.usageSummary).toHaveBeenCalledTimes(1)

    await store.recordUsage({ charCount: 8, durationSec: 1.5, appId: 'Code.exe', workMode: 'local', promptPresetId: 'intent' })
    const [updatedStats, updatedProfile] = await Promise.all([store.getStats(), getUserStats()])
    expect(updatedStats).toEqual({ totalDurationSec: 2.5, totalChars: 18 })
    expect(updatedProfile).toEqual({
      totalWords: 18,
      totalSessions: 2,
      domainWords: { 'Code.exe': 18 },
      appUsageCount: { 'Code.exe': 2 },
      firstUsedAt: 1_000,
      lastUsedAt,
    })
    expect(bridge.usageSummary).toHaveBeenCalledTimes(2)

    await store.clearStats()
    const [clearedStats, clearedProfile] = await Promise.all([store.getStats(), getUserStats()])
    expect(clearedStats).toEqual({ totalDurationSec: 0, totalChars: 0 })
    expect(clearedProfile).toEqual({
      totalWords: 0,
      totalSessions: 0,
      domainWords: {},
      appUsageCount: {},
      firstUsedAt: 1_000,
      lastUsedAt: undefined,
    })
    expect(bridge.usageSummary).toHaveBeenCalledTimes(3)
  })

  it('keeps range reads live instead of caching them', async () => {
    vi.resetModules()
    const store = await import('../store')
    bridge.usageSummary.mockResolvedValue(store.EMPTY_USAGE_SUMMARY)

    await store.getUsageSummary(1_000)
    await store.getUsageSummary(2_000)

    expect(bridge.usageSummary).toHaveBeenCalledTimes(2)
  })
})

describe('system-audio live recognition setting storage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('loads the saved opt-in and defaults missing values to off', async () => {
    bridge.storeGet.mockResolvedValueOnce(true).mockResolvedValueOnce(null)

    await expect(getSetting<boolean>('systemAudio.liveRecognitionEnabled')).resolves.toBe(true)
    await expect(getSetting<boolean>('systemAudio.liveRecognitionEnabled')).resolves.toBe(false)

    expect(bridge.storeGet).toHaveBeenNthCalledWith(1, 'systemAudio.liveRecognitionEnabled')
    expect(bridge.storeGet).toHaveBeenNthCalledWith(2, 'systemAudio.liveRecognitionEnabled')
  })

  it('persists only the dedicated system-audio opt-in key', async () => {
    await setSetting('systemAudio.liveRecognitionEnabled', true)

    expect(bridge.storeSet).toHaveBeenCalledTimes(1)
    expect(bridge.storeSet).toHaveBeenCalledWith('systemAudio.liveRecognitionEnabled', true)
  })
})

describe('WebDAV setting defaults', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('resolves missing WebDAV settings to the DEFAULTS values', async () => {
    bridge.storeGet.mockResolvedValue(null)

    await expect(getSetting<boolean>('webdav.enabled')).resolves.toBe(false)
    await expect(getSetting<string>('webdav.url')).resolves.toBe('')
    await expect(getSetting<number>('webdav.intervalHours')).resolves.toBe(24)
    await expect(getSetting<number>('webdav.keepCount')).resolves.toBe(5)
    await expect(getSetting<boolean>('webdav.includeHistory')).resolves.toBe(false)
  })
})

describe('local ASR model default', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('resolves a missing local model to the DEFAULTS value regardless of an inline fallback', async () => {
    bridge.storeGet.mockResolvedValue(null)

    const expected = getDefault<string>('localAsr.modelId')

    expect(expected).not.toBe('')
    await expect(getSetting<string>('localAsr.modelId')).resolves.toBe(expected)
    await expect(getSetting<string>('localAsr.modelId', '')).resolves.toBe(expected)
  })
})

describe('getSettingOrDefault', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('resolves a failed read of a DEFAULTS key to the DEFAULTS value even when another fallback is passed', async () => {
    const failure = new Error('store unavailable')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    bridge.storeGet.mockRejectedValue(failure)

    await expect(getSettingOrDefault<boolean>('protectClipboard', false)).resolves.toBe(true)

    expect(warn).toHaveBeenCalledWith('[store] reading a setting failed, using its default:', 'protectClipboard', failure)
  })

  it('resolves a failed read of a key without a DEFAULTS entry to the provided fallback', async () => {
    const failure = new Error('store unavailable')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    bridge.storeGet.mockRejectedValue(failure)

    await expect(getSettingOrDefault<string>('test.missingKey', 'fallback')).resolves.toBe('fallback')

    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('returns the stored value when the read succeeds', async () => {
    bridge.storeGet.mockResolvedValue('saved-value')

    await expect(getSettingOrDefault<string>('test.savedKey', 'fallback')).resolves.toBe('saved-value')
  })
})

describe('estimateTypingTimeSec', () => {
  it('estimates equivalent typing duration at 50 words per minute', () => {
    expect(estimateTypingTimeSec(370)).toBe(89)
    expect(estimateTypingTimeSec(115)).toBe(28)
  })
})
