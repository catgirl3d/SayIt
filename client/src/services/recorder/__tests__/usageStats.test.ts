import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TranscriptionCallbacks, WorkMode } from '../../transcription'

const bridge = vi.hoisted(() => ({
  appendDebugLog: vi.fn(),
  emit: vi.fn().mockResolvedValue(undefined),
  hideOverlay: vi.fn().mockResolvedValue(undefined),
  pasteText: vi.fn().mockResolvedValue({ ok: true, strategy: 'sendinput' }),
  presentOverlay: vi.fn().mockResolvedValue(0),
  setEscapeActionMode: vi.fn().mockResolvedValue(undefined),
  updateOverlay: vi.fn().mockResolvedValue(undefined),
}))

const provider = vi.hoisted(() => ({
  cancel: vi.fn(),
  mode: 'server' as WorkMode,
  stop: vi.fn(),
}))

const audio = vi.hoisted(() => ({
  startCapture: vi.fn(),
  stopCapture: vi.fn().mockResolvedValue(undefined),
}))

const store = vi.hoisted(() => ({
  addHistory: vi.fn(),
  deleteHistory: vi.fn(),
  getActivePresetId: vi.fn(),
  getPromptPresets: vi.fn(),
  getSetting: vi.fn(),
  recordUsage: vi.fn(),
  setActivePresetId: vi.fn(),
}))

const personalization = vi.hoisted(() => ({ getUserStats: vi.fn() }))

const textPostProcess = vi.hoisted(() => ({
  applyTextTransforms: vi.fn(),
}))

vi.mock('../../bridge', () => bridge)
vi.mock('../../audio', () => audio)
vi.mock('../../store', () => store)
vi.mock('../../personalization/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../personalization/store')>()),
  getUserStats: personalization.getUserStats,
}))
vi.mock('../../textPostProcess', () => textPostProcess)
vi.mock('../../transcription', () => ({ getProvider: vi.fn(() => provider) }))

import { RecorderOrchestrator } from '../RecorderOrchestrator'
import { testSeam } from './recorderTestSeam'
import { getDefault } from '@/services/defaults'

function callbacksFor(recorder: RecorderOrchestrator): TranscriptionCallbacks {
  return testSeam(recorder).buildProviderCallbacks()
}

function createOrchestrator() {
  const orchestrator = new RecorderOrchestrator()
  const seam = testSeam(orchestrator)
  seam.activeRunId = 7
  seam.audioSentSamples = 32_000
  seam.cachedProbeResult = {
    editable: true,
    hwnd: '0x1',
    process: 'Code.exe',
    detail: 'editable',
  }
  seam.currentActiveAppContext = {
    processName: 'Code.exe',
    windowTitle: 'SayIt.ts - Code',
    windowClass: 'Chrome_WidgetWin_1',
  }
  seam.currentPromptResolution = {
    appId: 'code',
    appName: 'Code',
    preset: { id: 'faithful', name: 'Faithful cleanup', systemPrompt: 'Faithful', builtin: true },
    summary: 'Base preset id: faithful',
    systemPrompt: 'Faithful',
  }
  seam.finalHandledInCurrentRun = false
  seam.processingTimeoutId = null
  seam.recordedChunks = []
  seam.state = 'processing'
  seam.wallTimeAtStopSec = 3.5
  return orchestrator
}

const FINAL = { asrText: 'hello', llmText: 'hello', asrMs: 10, llmMs: 0, durationSec: 2 }
const EXPECTED_EVENT = {
  charCount: 5,
  durationSec: 3.5,
  appId: 'Code.exe',
  workMode: 'server',
  promptPresetId: 'faithful',
}

function mockSettings(historyEnabled: boolean) {
  store.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
    key === 'historyEnabled' ? historyEnabled : getDefault(key, fallback)
  ))
}

describe('usage recording', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    provider.mode = 'server'
    textPostProcess.applyTextTransforms.mockImplementation(async (text: string) => text)
    store.recordUsage.mockResolvedValue(undefined)
    store.addHistory.mockResolvedValue(undefined)
    personalization.getUserStats.mockResolvedValue({ totalWords: 5, totalSessions: 1, domainWords: {}, appUsageCount: {} })
  })

  it.each([{ historyEnabled: false }, { historyEnabled: true }])(
    'records exactly one usage event when history enabled is $historyEnabled',
    async ({ historyEnabled }) => {
      const orchestrator = createOrchestrator()
      mockSettings(historyEnabled)

      callbacksFor(orchestrator).onFinal?.(FINAL)

      await vi.waitFor(() => expect(store.recordUsage).toHaveBeenCalledWith(EXPECTED_EVENT))
      expect(store.recordUsage).toHaveBeenCalledTimes(1)
      expect(store.addHistory).toHaveBeenCalledTimes(historyEnabled ? 1 : 0)
      await vi.waitFor(() => expect(bridge.emit).toHaveBeenCalledWith('stats-updated'))
    },
  )

  it('records the known app, selected prompt preset, and hold duration from a real final callback', async () => {
    const orchestrator = createOrchestrator()
    provider.mode = 'cloud_api'
    mockSettings(false)

    callbacksFor(orchestrator).onFinal?.({
      asrText: 'hello',
      llmText: 'hello',
      asrMs: 10,
      llmMs: 0,
      durationSec: 0.75,
    })

    await vi.waitFor(() => expect(store.recordUsage).toHaveBeenCalledWith({
      charCount: 5,
      durationSec: 3.5,
      appId: 'Code.exe',
      workMode: 'cloud_api',
      promptPresetId: 'faithful',
    }))
    expect(store.recordUsage).toHaveBeenCalledTimes(1)
    expect(orchestrator.getState()).toBe('idle')
    expect(testSeam(orchestrator).activeRunId).toBe(0)
    expect(bridge.pasteText).toHaveBeenCalledWith('hello', '0x1', undefined, true)
  })

  it('does not record usage when the final result has no text', async () => {
    const orchestrator = createOrchestrator()
    mockSettings(false)

    callbacksFor(orchestrator).onFinal?.({ ...FINAL, asrText: '', llmText: '' })

    await vi.waitFor(() => expect(orchestrator.getState()).toBe('idle'))
    expect(store.recordUsage).not.toHaveBeenCalled()
  })

  it('keeps delivering text and skips the stats event when recording fails', async () => {
    const orchestrator = createOrchestrator()
    mockSettings(false)
    store.recordUsage.mockRejectedValue(new Error('db unavailable'))

    callbacksFor(orchestrator).onFinal?.(FINAL)

    await vi.waitFor(() => expect(orchestrator.getState()).toBe('idle'))
    expect(bridge.pasteText).toHaveBeenCalledWith('hello', '0x1', undefined, true)
    expect(store.recordUsage).toHaveBeenCalledTimes(1)
    expect(bridge.emit).not.toHaveBeenCalledWith('stats-updated')
  })
})
