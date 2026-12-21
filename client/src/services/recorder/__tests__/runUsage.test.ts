import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UserStats } from '@/services/personalization/types'
import { RecorderSettings } from '../recorderSettings'
import type { RunSnapshot } from '../runContext'

const harness = vi.hoisted(() => ({
  emit: vi.fn(),
  recordUsage: vi.fn(),
  getUserStats: vi.fn(),
  addRuntimeEvent: vi.fn(),
}))

vi.mock('@/services/bridge', () => ({
  emit: (...args: unknown[]) => harness.emit(...args),
}))
vi.mock('@/services/debugLog', () => ({
  addRuntimeEvent: (...args: unknown[]) => harness.addRuntimeEvent(...args),
}))
vi.mock('@/services/store', () => ({
  getActivePresetId: vi.fn(),
  getPromptPresets: vi.fn(),
  getSetting: vi.fn(),
  recordUsage: (...args: unknown[]) => harness.recordUsage(...args),
  setSetting: vi.fn(),
}))
vi.mock('@/services/personalization/store', () => ({
  getAppPromptRules: vi.fn(),
  getUserStats: (...args: unknown[]) => harness.getUserStats(...args),
}))

import { recordRunUsage } from '../runUsage'

const NEXT_PROFILE: UserStats = {
  totalWords: 5,
  totalSessions: 1,
  domainWords: { 'Snapshot.exe': 5 },
  appUsageCount: { 'Snapshot.exe': 1 },
}

const RUN: RunSnapshot = {
  runId: 7,
  intent: 'dictate',
  workMode: 'cloud_api',
  audioDurationSec: 1.5,
  wallTimeSec: 2,
  promptResolution: {
    appId: 'prompt-app',
    appName: 'Snapshot App',
    preset: {
      id: 'preset-1',
      name: 'Preset',
      systemPrompt: 'Base',
      builtin: true,
    },
    summary: 'Summary',
    systemPrompt: 'Resolved prompt',
  },
  appContext: { processName: 'Snapshot.exe', windowTitle: 'Notes' },
  audioChunks: [],
  probeResult: null,
  probeReady: Promise.resolve(null),
}

async function flushMicrotasks() {
  for (let round = 0; round < 20; round++) await Promise.resolve()
}

beforeEach(() => {
  harness.emit.mockReset().mockResolvedValue(undefined)
  harness.recordUsage.mockReset().mockResolvedValue(undefined)
  harness.getUserStats.mockReset().mockResolvedValue(NEXT_PROFILE)
  harness.addRuntimeEvent.mockReset()
})

describe('recordRunUsage', () => {
  it('records usage from the run snapshot and refreshes the personalization profile', async () => {
    const settings = new RecorderSettings()

    await recordRunUsage(RUN, { text: 'hello', durationSec: 1.5 }, settings)

    expect(harness.recordUsage).toHaveBeenCalledWith({
      charCount: 5,
      durationSec: 1.5,
      appId: 'Snapshot.exe',
      workMode: 'cloud_api',
      promptPresetId: 'preset-1',
    })
    expect(harness.emit).toHaveBeenCalledWith('stats-updated')
    expect(settings.current.userStats).toEqual(NEXT_PROFILE)
    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'personalization',
      'usage recorded',
      expect.objectContaining({
        appId: 'Snapshot.exe',
        appName: 'Snapshot App',
        charCount: 5,
        totalWords: 5,
        totalSessions: 1,
      }),
    )
  })

  it('logs a usage write failure without rejecting or reading the profile', async () => {
    harness.recordUsage.mockRejectedValue(new Error('db unavailable'))
    const settings = new RecorderSettings()

    await expect(recordRunUsage(RUN, { text: 'hello', durationSec: 1.5 }, settings))
      .resolves.toBeUndefined()

    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'warn',
      'personalization',
      'failed to record usage',
      { error: 'Error: db unavailable', runId: 7 },
    )
    expect(harness.emit).not.toHaveBeenCalled()
    expect(harness.getUserStats).not.toHaveBeenCalled()
  })

  it('does not apply or log a profile that became stale while it was read', async () => {
    let resolveProfile: (stats: UserStats) => void = () => {}
    const profile = new Promise<UserStats>((resolve) => { resolveProfile = resolve })
    harness.getUserStats.mockReturnValue(profile)
    const settings = new RecorderSettings()

    const pending = recordRunUsage(RUN, { text: 'hello', durationSec: 1.5 }, settings)
    await flushMicrotasks()
    expect(harness.getUserStats).toHaveBeenCalledTimes(1)

    settings.beginUserStatsRefresh()
    resolveProfile(NEXT_PROFILE)
    await pending

    expect(settings.current.userStats).not.toEqual(NEXT_PROFILE)
    expect(harness.addRuntimeEvent).not.toHaveBeenCalledWith(
      'info',
      'personalization',
      'usage recorded',
      expect.anything(),
    )
  })

  it('logs a profile read failure and still emits the stats event', async () => {
    harness.getUserStats.mockRejectedValue(new Error('profile unavailable'))
    const settings = new RecorderSettings()

    await recordRunUsage(RUN, { text: 'hello', durationSec: 1.5 }, settings)

    expect(harness.emit).toHaveBeenCalledWith('stats-updated')
    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'warn',
      'personalization',
      'failed to refresh usage profile',
      { error: 'Error: profile unavailable' },
    )
  })

  it('does not log a profile read failure once the refresh is stale', async () => {
    let rejectProfile: (error: unknown) => void = () => {}
    const profile = new Promise<UserStats>((_, reject) => { rejectProfile = reject })
    harness.getUserStats.mockReturnValue(profile)
    const settings = new RecorderSettings()

    const pending = recordRunUsage(RUN, { text: 'hello', durationSec: 1.5 }, settings)
    await flushMicrotasks()
    expect(harness.getUserStats).toHaveBeenCalledTimes(1)

    settings.beginUserStatsRefresh()
    rejectProfile(new Error('stale profile failure'))
    await pending

    expect(harness.addRuntimeEvent).not.toHaveBeenCalledWith(
      'warn',
      'personalization',
      'failed to refresh usage profile',
      expect.anything(),
    )
  })
})
