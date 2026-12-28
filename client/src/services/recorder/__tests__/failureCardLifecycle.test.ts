import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ActiveAppContext } from '@/types/appContext'
import type { AppPromptRule, PromptResolution, UserStats } from '@/services/personalization/types'
import type { PromptPreset } from '@/services/store'
import type { ProbeResult } from '../PasteService'
import { OVERLAY_EXIT_HIDE_DELAY_MS } from '../OverlayService'

type RecordingContextFixture = {
  appContext: ActiveAppContext | null
  probe: ProbeResult
}

const harness = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  /** A setting read waits for its gate, so a test can act while that read is in flight. */
  settingGates: new Map<string, Promise<void>>(),
  historyReadError: false,
  suppressLateSettingReadError: false,
  suppressLateSettingReadCount: 0,
  unrelatedSettingsReadError: false,
  invoke: vi.fn(),
  emit: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  runtimeEvents: vi.fn(),
  addHistory: vi.fn(),
  deleteHistory: vi.fn(),
  recordUsage: vi.fn(),
  getUserStats: vi.fn(),
  recordingContext: {
    appContext: null,
    probe: { editable: true, hwnd: '0x1', process: 'Editor', detail: 'editable' },
  } as RecordingContextFixture,
  promptPresets: [] as PromptPreset[],
  appPromptRules: [] as AppPromptRule[],
  startCapture: vi.fn(),
  saveRecordingAudio: vi.fn(),
  stopCapture: vi.fn(),
}))

// Only the bridge read is faked, so the production getSetting applies its defaults and type check.
vi.mock('@/services/store/client', () => ({
  api: () => ({ storeGet: async (key: string) => harness.settings.get(key) }),
}))
vi.mock('@/services/store', async () => {
  const { getSetting: readSetting } = await vi.importActual<typeof import('@/services/store/settings')>(
    '@/services/store/settings',
  )
  const getSetting = vi.fn(async (key: string, fallback: unknown) => {
    const gate = harness.settingGates.get(key)
    if (gate) await gate
    if (key === 'historyEnabled' && harness.historyReadError) throw new Error('history setting unavailable')
    if (key === 'suppressLateFinalInsertion') {
      harness.suppressLateSettingReadCount++
      if (harness.suppressLateSettingReadError) throw new Error('private late-insertion setting detail')
    }
    if (key === 'selectedMic' && harness.unrelatedSettingsReadError) throw new Error('microphone setting unavailable')
    return readSetting(key, fallback)
  })
  return {
    addHistory: (...args: unknown[]) => harness.addHistory(...args),
    BUILTIN_PRESETS: [{ id: 'intent', name: 'Intent', systemPrompt: 'Base', builtin: true }],
    deleteHistory: (...args: unknown[]) => harness.deleteHistory(...args),
    getActivePresetId: vi.fn(async () => 'intent'),
    getPromptPresets: vi.fn(async () => harness.promptPresets),
    getSetting,
    getSettingOrDefault: (key: string, fallback?: unknown) =>
      Promise.resolve()
        .then(() => getSetting(key, fallback))
        .catch(() => getDefault(key, fallback)),
    recordUsage: (...args: unknown[]) => harness.recordUsage(...args),
    setActivePresetId: vi.fn(async () => undefined),
    setSetting: vi.fn(async (key: string, value: unknown) => harness.settings.set(key, value)),
  }
})
vi.mock('@/services/audio', () => ({
  startCapture: (...args: unknown[]) => harness.startCapture(...args),
  stopCapture: () => harness.stopCapture(),
}))
vi.mock('@/services/audioFileService', () => ({
  saveRecordingAudio: (...args: unknown[]) => harness.saveRecordingAudio(...args),
}))
vi.mock('@/services/personalization/store', () => ({
  getAppPromptRules: vi.fn(async () => harness.appPromptRules),
  getUserStats: (...args: unknown[]) => harness.getUserStats(...args),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => harness.invoke(...args) }))
vi.mock('@tauri-apps/api/event', () => ({
  emit: (event: string, payload: unknown) => harness.emit(event, payload),
  listen: vi.fn(async (event: string, callback: (event: { payload: unknown }) => void) => {
    harness.listeners.set(event, callback)
    return () => harness.listeners.delete(event)
  }),
}))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: vi.fn() }))
vi.mock('@/services/debugLog', () => ({ addRuntimeEvent: (...args: unknown[]) => harness.runtimeEvents(...args) }))

import en from '@/i18n/locales/en.json'
import uk from '@/i18n/locales/uk.json'
import { DEFAULTS, getDefault } from '@/services/defaults'
import { setLocale, t } from '@/i18n'
import { historyFailureReasonDisplay } from '@/i18n/displayNames'
import { describeProviderError, TAGGED_SERVER_ERRORS } from '@/lib/errorMessages'
import * as textPostProcess from '@/services/textPostProcess'
import { RecorderOrchestrator } from '../RecorderOrchestrator'
import { testSeam, type RecorderTestSeam } from './recorderTestSeam'
import { recordingWindowAnswer } from './recordingWindowAnswer'
import { OverlayService } from '../OverlayService'
import { MAX_RECORDING_SEC, RECORDING_COUNTDOWN_SEC, type PTTEventPayload } from '../types'
import * as OverlayModule from '@/overlay/Overlay'
import { switchProvider, getProvider, type TranscriptionCallbacks, type FinalResult, type WorkMode } from '@/services/transcription'
import {
  getServerAiNoticeState,
  noteServerLlm,
  resetServerAiNoticeState,
} from '@/services/transcription/serverAiNotice'
import { DEEPGRAM_KEYTERM_LIMIT } from '@/services/transcription/types'
import { dismissOverlayCard, onOverlayCardDismissed } from '@/services/bridge'
import { flushMicrotasks } from '@/services/__tests__/flushMicrotasks'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function callbacksFor(recorder: RecorderOrchestrator): TranscriptionCallbacks {
  return testSeam(recorder).buildProviderCallbacks()
}

function prepareRun(
  recorder: RecorderOrchestrator,
  runId: number,
  audioDurationSec = 1,
  state: 'recording' | 'processing' = 'processing',
) {
  const seam = testSeam(recorder)
  seam.state = state
  seam.activeRunId = runId
  // A prepared run models a recording whose provider.start already succeeded.
  seam.runAcceptingAudio = true
  if (seam.activeRunAiConfig === null) seam.freezeRunAiConfig()
  seam.audioSentSamples = Math.round(audioDurationSec * 16_000)
  seam.wallTimeAtStopSec = audioDurationSec
  seam.recordedChunks = [new ArrayBuffer(Math.round(audioDurationSec * 32_000))]
}

function overlayPayloads(command: 'present_overlay' | 'update_overlay_state') {
  return harness.invoke.mock.calls
    .filter(([name]) => name === command)
    .map(([, args]) => (args as { data: Record<string, unknown> }).data)
}

function latestPayload(command: 'present_overlay' | 'update_overlay_state') {
  const payloads = overlayPayloads(command)
  return payloads[payloads.length - 1]
}

function makeFinal(overrides: Partial<FinalResult> = {}): FinalResult {
  return {
    asrText: 'recognized words',
    llmText: 'recognized words',
    asrMs: 12,
    llmMs: 0,
    durationSec: 1,
    ...overrides,
  }
}

const PROFILE_BEFORE_USAGE: UserStats = {
  totalWords: 1000,
  totalSessions: 30,
  domainWords: { 'Code.exe': 1000 },
  appUsageCount: { 'Code.exe': 30 },
}

const PROFILE_AFTER_USAGE: UserStats = {
  totalWords: 1016,
  totalSessions: 31,
  domainWords: { 'Code.exe': 1016 },
  appUsageCount: { 'Code.exe': 31 },
}

const CLEARED_PROFILE: UserStats = {
  totalWords: 0,
  totalSessions: 0,
  domainWords: {},
  appUsageCount: {},
}

const initializedRecorders: RecorderOrchestrator[] = []

function configureRealPromptFixture() {
  harness.settings.set('historyEnabled', false)
  harness.settings.set('aiEnabled', true)
  harness.promptPresets = [{ id: 'intent', name: 'Intent', systemPrompt: 'Base', builtin: true }]
  harness.recordingContext = {
    appContext: { processName: 'Code.exe', windowTitle: 'SayIt.ts - Code', windowClass: 'Editor' },
    probe: { editable: true, hwnd: '0x1', process: 'Code.exe', detail: 'editable' },
  }
}

async function createRecorderWithProfile(profile: UserStats) {
  configureRealPromptFixture()
  harness.getUserStats.mockReset().mockResolvedValue(profile)
  const recorder = new RecorderOrchestrator()
  await recorder.refreshRuntimeSettings()
  return recorder
}

async function startAndSeedFinal(recorder: RecorderOrchestrator) {
  const recording = await startRealRecording(recorder)
  prepareRun(recorder, recording.runId)
  testSeam(recorder).cachedProbeResult = { ...harness.recordingContext.probe }
  callbacksFor(recorder).onFinal?.(makeFinal())
}

async function waitForCompletedFinal(recorder: RecorderOrchestrator) {
  await vi.waitFor(() => expect(harness.recordUsage).toHaveBeenCalledTimes(1))
  await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledWith(
    'paste_text',
    expect.objectContaining({ text: 'recognized words' }),
  ))
  await flushMicrotasks()
  expect(recorder.getState()).toBe('idle')
}

async function acquireSubtitles(recorder: RecorderOrchestrator) {
  await recorder.acquireSystemAudio(getProvider().mode)
}

async function enterTimeoutGrace(recorder: RecorderOrchestrator, runId: number, refreshSettings = true) {
  const provider = await switchProvider('cloud_api')
  vi.spyOn(provider, 'stop').mockReturnValue(true)
  if (refreshSettings) await recorder.refreshRuntimeSettings()
  prepareRun(recorder, runId, 1, 'recording')
  const seam = testSeam(recorder)
  seam.recordStartPerf = performance.now() - 1_000
  seam.cachedProbeResult = {
    editable: true,
    hwnd: '0x1',
    process: 'Editor',
    detail: 'editable',
  }
  await seam.stopRecording()
  await vi.advanceTimersByTimeAsync(30_500)
  return callbacksFor(recorder)
}

async function startRealRecording(
  recorder: RecorderOrchestrator,
  mode: WorkMode = 'cloud_api',
  providerAiExpected?: boolean,
) {
  vi.stubGlobal('document', { activeElement: null, documentElement: { lang: '' } })
  vi.stubGlobal('HTMLElement', class { })
  const provider = await switchProvider(mode)
  vi.spyOn(provider, 'isReady').mockReturnValue(true)
  vi.spyOn(provider, 'connect').mockResolvedValue(undefined)
  const runAiExpected = mode === 'server'
    ? vi.spyOn(provider, 'runAiExpected').mockReturnValue(providerAiExpected)
    : undefined
  const start = vi.spyOn(provider, 'start').mockReturnValue(true)
  const seam = testSeam(recorder)
  await seam.startRecording()
  return { provider, start, runAiExpected, runId: seam.activeRunId }
}

/** A recorder whose bridge listeners (including Esc and card dismissal) are registered. */
async function createInitializedRecorder() {
  const provider = await switchProvider('cloud_api')
  vi.spyOn(provider, 'isReady').mockReturnValue(true)
  vi.spyOn(provider, 'connect').mockResolvedValue(undefined)
  const recorder = new RecorderOrchestrator()
  await recorder.init()
  initializedRecorders.push(recorder)
  return recorder
}

async function cancelRealRecording(recorder: RecorderOrchestrator, runId: number) {
  await testSeam(recorder).cancelRecording(runId)
}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', globalThis)
  harness.settings.clear()
  resetServerAiNoticeState()
  harness.settingGates.clear()
  harness.historyReadError = false
  harness.suppressLateSettingReadError = false
  harness.suppressLateSettingReadCount = 0
  harness.unrelatedSettingsReadError = false
  harness.recordingContext = {
    appContext: null,
    probe: { editable: true, hwnd: '0x1', process: 'Editor', detail: 'editable' },
  }
  harness.promptPresets = []
  harness.appPromptRules = []
  harness.settings.set('historyEnabled', true)
  harness.settings.set('audioRetentionEnabled', true)
  harness.listeners.clear()
  harness.emit.mockReset().mockImplementation(async (event: string, payload: unknown) => {
    harness.listeners.get(event)?.({ payload })
  })
  harness.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'paste_text') return { ok: true, strategy: 'sendinput' }
    if (command === 'get_recording_context') return harness.recordingContext
    if (command === 'get_recording_window') return recordingWindowAnswer(harness.recordingContext)
    if (command === 'get_probe_result') {
      return { editable: true, hwnd: '0x1', process: 'Editor', detail: 'editable' }
    }
    return 1
  })
  harness.addHistory.mockReset().mockResolvedValue(undefined)
  harness.deleteHistory.mockReset().mockResolvedValue(undefined)
  harness.runtimeEvents.mockReset()
  harness.recordUsage.mockReset().mockResolvedValue(undefined)
  harness.getUserStats.mockReset().mockResolvedValue({ totalWords: 0, totalSessions: 0, domainWords: {}, appUsageCount: {} })
  harness.startCapture.mockReset().mockResolvedValue({ label: 'Microphone', deviceId: 'device-1', groupId: 'group-1' })
  harness.saveRecordingAudio.mockReset().mockResolvedValue('history/recording.wav')
  harness.stopCapture.mockReset().mockResolvedValue(undefined)
  await switchProvider('cloud_api')
  setLocale('en')
})

afterEach(() => {
  for (const recorder of initializedRecorders.splice(0)) recorder.cleanup()
  setLocale('en')
  vi.restoreAllMocks()
  vi.clearAllTimers()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('recorder failure cards', () => {
  it('defaults late-result insertion suppression to off', () => {
    expect(DEFAULTS.suppressLateFinalInsertion).toBe(false)
  })

  it('schedules the ready-sound prewarm after a runtime settings refresh', async () => {
    const prewarm = vi.spyOn(OverlayService.prototype, 'scheduleReadySoundPrewarm')
    const recorder = new RecorderOrchestrator()

    await recorder.refreshRuntimeSettings()

    expect(prewarm).toHaveBeenCalledTimes(1)
  })

  it('presents a localized provider failure before archival finishes and uses only the canonical safe cause', async () => {
    setLocale('uk')
    const archive = deferred<void>()
    const historyStarted = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyStarted.resolve(record)
      return archive.promise
    })

    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 41)
    const message = 'sayit_error:provider_insufficient_balance:HTTP 402 {"message":"private vendor response"}'
    callbacksFor(recorder).onError?.(message)

    const card = latestPayload('present_overlay')
    expect(card).toMatchObject({
      state: 'failure',
      failureTitle: uk['recorder.recognitionFailedTitle'],
      failureDetail: describeProviderError(message).message,
      failureRecovery: 'unknown',
      cardToken: 41,
    })
    expect(card?.failureDetail).not.toContain('private vendor response')
    expect(recorder.getState()).toBe('idle')

    const archived = await historyStarted.promise
    expect(archived).toMatchObject({
      audioFilePath: 'history/recording.wav',
      failReasonCode: 'provider_insufficient_balance',
    })
    expect(overlayPayloads('update_overlay_state')).toEqual([])

    archive.resolve()
    await flushMicrotasks()
  })

  it('reports a local recognition failure with its own message and history code', async () => {
    const historyStarted = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyStarted.resolve(record)
      return Promise.resolve()
    })

    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 47)
    const detail = 'The model has not been downloaded'
    callbacksFor(recorder).onError?.(`sayit_error:local_asr_failed:${detail}`)

    const card = latestPayload('present_overlay')
    expect(card).toMatchObject({
      state: 'failure',
      failureTitle: en['recorder.recognitionFailedTitle'],
      failureDetail: en['err.local.asrFailed'],
      cardToken: 47,
    })
    expect(card?.failureDetail).not.toBe(en['err.connectFailed'])

    const archived = await historyStarted.promise
    expect(archived).toMatchObject({
      failReasonCode: 'local_asr_failed',
      failReason: detail,
    })
    await flushMicrotasks()
  })

  it.each(TAGGED_SERVER_ERRORS)('reports $code with its own message and history code', async ({ code, messageKey }) => {
    const historyStarted = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyStarted.resolve(record)
      return Promise.resolve()
    })

    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 43)
    const detail = `Server error for ${code}.`
    callbacksFor(recorder).onError?.(`sayit_error:${code}:${detail}`)

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'failure',
      failureTitle: en['recorder.recognitionFailedTitle'],
      failureDetail: en[messageKey],
      cardToken: 43,
    })

    const archived = await historyStarted.promise
    expect(archived).toMatchObject({
      failReasonCode: code,
      failReason: detail,
    })
    await flushMicrotasks()
  })

  it('adds the History retry hint only after persistence succeeds with a saved audio path', async () => {
    const archive = deferred<void>()
    const historyStarted = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyStarted.resolve(record)
      return archive.promise
    })

    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 42)
    callbacksFor(recorder).onError?.('HTTP 429 rate limit')

    expect(latestPayload('present_overlay')).toMatchObject({ failureRecovery: 'unknown' })
    const record = await historyStarted.promise
    expect(record.audioFilePath).toBe('history/recording.wav')
    expect(overlayPayloads('update_overlay_state')).toEqual([])

    archive.resolve()
    await flushMicrotasks()
    expect(latestPayload('update_overlay_state')).toMatchObject({
      state: 'failure',
      failureTitle: en['recorder.recognitionFailedTitle'],
      failureDetail: describeProviderError('HTTP 429 rate limit').message,
      failureRecovery: 'history',
      cardToken: 42,
    })
  })

  it.each([
    { name: 'history disabled', historyEnabled: false, retentionEnabled: true, savePath: 'history/file.wav', historyFails: false },
    { name: 'audio retention disabled', historyEnabled: true, retentionEnabled: false, savePath: 'history/file.wav', historyFails: false },
    { name: 'audio save returns no path', historyEnabled: true, retentionEnabled: true, savePath: null, historyFails: false },
    { name: 'audio save fails', historyEnabled: true, retentionEnabled: true, savePath: 'reject', historyFails: false },
    { name: 'history persistence fails', historyEnabled: true, retentionEnabled: true, savePath: 'history/file.wav', historyFails: true },
  ])('does not promise History retry when $name', async ({ historyEnabled, retentionEnabled, savePath, historyFails }) => {
    harness.settings.set('historyEnabled', historyEnabled)
    harness.settings.set('audioRetentionEnabled', retentionEnabled)
    if (savePath === 'reject') {
      harness.saveRecordingAudio.mockRejectedValue(new Error('disk unavailable'))
    } else {
      harness.saveRecordingAudio.mockResolvedValue(savePath)
    }
    if (historyFails) harness.addHistory.mockRejectedValue(new Error('history unavailable'))

    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 50)
    callbacksFor(recorder).onError?.('HTTP 500 provider failure')
    await flushMicrotasks()

    expect(latestPayload('update_overlay_state')?.failureRecovery).toBe('none')
    expect(overlayPayloads('update_overlay_state').every((payload) => payload.state === 'failure')).toBe(true)
    if (!historyEnabled) {
      expect(harness.addHistory).not.toHaveBeenCalled()
      expect(harness.saveRecordingAudio).not.toHaveBeenCalled()
    } else if (!retentionEnabled) {
      expect(harness.addHistory).toHaveBeenCalledTimes(1)
      expect(harness.saveRecordingAudio).not.toHaveBeenCalled()
    } else {
      expect(harness.saveRecordingAudio).toHaveBeenCalledTimes(1)
    }
  })

  it('expires five seconds after presentation even when recovery arrives late', async () => {
    const archive = deferred<void>()
    const historyStarted = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyStarted.resolve(record)
      return archive.promise
    })

    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 60)
    callbacksFor(recorder).onError?.('HTTP 500 provider failure')
    await historyStarted.promise

    await vi.advanceTimersByTimeAsync(4_900)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(0)
    archive.resolve()
    await flushMicrotasks()
    expect(latestPayload('update_overlay_state')?.failureRecovery).toBe('history')

    await vi.advanceTimersByTimeAsync(99)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(1)
  })

  it('dismisses only the owned failure card and rejects its stale recovery update', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showFailure({
      failureTitle: 'Recognition failed',
      failureDetail: 'Try again.',
      failureRecovery: 'unknown',
      cardToken: 65,
    })
    overlay.dismissCard(65)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(1)
    overlay.updateFailureRecovery('history', 65)
    expect(overlayPayloads('update_overlay_state')).toEqual([])

    overlay.showFallback('replacement text', 'not_editable', 66)
    overlay.dismissCard(65)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(1)
    vi.advanceTimersByTime(9_999)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(2)
  })

  it('notifies the controller with the exact card token when the failure close button is used', async () => {
    const dismissedTokens: number[] = []
    const unlisten = onOverlayCardDismissed(({ token }) => dismissedTokens.push(token))

    await dismissOverlayCard(67)

    expect(dismissedTokens).toEqual([67])
    unlisten()
  })

  it('keeps a newer fallback card and its ten-second lifetime when an older failure archive completes', async () => {
    const archive = deferred<void>()
    const historyStarted = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyStarted.resolve(record)
      return archive.promise
    })

    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 70)
    callbacksFor(recorder).onError?.('HTTP 500 provider failure')
    await historyStarted.promise

    const overlay = testSeam(recorder).overlayService
    overlay.showFallback('new run transcript', 'not_editable', 71)
    await vi.advanceTimersByTimeAsync(5_000)
    archive.resolve()
    await flushMicrotasks()

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'fallback',
      fallbackText: 'new run transcript',
      fallbackReason: 'not_editable',
    })
    expect(overlayPayloads('update_overlay_state').some((payload) => payload.state === 'failure')).toBe(false)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(4_999)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(1)
  })

  it('shows an incomplete-protocol card only when onDone has no ASR or final result', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 80)
    callbacksFor(recorder).onDone?.()

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'failure',
      failureTitle: en['recorder.protocolIncompleteTitle'],
      failureDetail: en['recorder.protocolIncompleteDetail'],
      cardToken: 80,
    })

    harness.invoke.mockClear()
    const partialRecorder = new RecorderOrchestrator()
    prepareRun(partialRecorder, 81)
    const callbacks = callbacksFor(partialRecorder)
    callbacks.onASR?.({ text: 'partial transcript', asrMs: 8, durationSec: 1 })
    callbacks.onDone?.()
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    expect(partialRecorder.getState()).toBe('idle')
  })

  it('keeps successful empty ASR and final results on the no-speech toast path', async () => {
    const asrRecorder = new RecorderOrchestrator()
    prepareRun(asrRecorder, 90)
    callbacksFor(asrRecorder).onASR?.({ text: '', asrMs: 10, durationSec: 1 })
    await flushMicrotasks()
    expect(overlayPayloads('present_overlay').map((payload) => payload.state)).toContain('toast')
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)

    harness.invoke.mockClear()
    const finalRecorder = new RecorderOrchestrator()
    prepareRun(finalRecorder, 91)
    callbacksFor(finalRecorder).onFinal?.(makeFinal({ asrText: '', llmText: '' }))
    await vi.waitFor(() => expect(
      overlayPayloads('present_overlay').map((payload) => payload.state),
    ).toContain('toast'))
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
  })

  it('keeps the Gemini Live model in history for an empty ASR result', async () => {
    const historyStarted = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyStarted.resolve(record)
      return Promise.resolve()
    })
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 93)
    callbacksFor(recorder).onASR?.({
      text: '',
      asrMs: 10,
      durationSec: 1,
      asrEngine: 'gemini_live',
      asrModel: 'gemini-3.5-transcribe-live',
    })

    const record = await historyStarted.promise
    await flushMicrotasks()
    expect(harness.addHistory).toHaveBeenCalledTimes(1)
    expect(record).toMatchObject({
      asrProvider: 'gemini-3.5-transcribe-live',
      asrText: '',
      isEmpty: true,
    })
    expect(overlayPayloads('present_overlay').map((payload) => payload.state)).toContain('toast')
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
  })

  it('keeps the Deepgram keyterm warning on the no-speech toast when the retry returns no speech', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 92)
    const callbacks = callbacksFor(recorder)
    callbacks.onWarning?.('deepgram_keyterm_limit')
    callbacks.onASR?.({ text: '', asrMs: 10, durationSec: 1, asrWarning: 'deepgram_keyterm_limit' })
    await flushMicrotasks()

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      toastText: `${t('overlay.toastNoSpeech')} · ${t('asr.deepgramKeytermLimitToast')}`,
      toastTone: 'warn',
    })
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    expect(recorder.getState()).toBe('idle')
  })

  it('shows a failure card when nonempty ASR text is removed by post-processing', async () => {
    harness.settings.set('textReplacements', [
      { id: 'remove-recognized-text', from: 'recognized words', to: '', enabled: true },
    ])
    const historyStarted = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyStarted.resolve(record)
      return Promise.resolve()
    })
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 100)
    callbacksFor(recorder).onFinal?.(makeFinal())
    await historyStarted.promise
    await flushMicrotasks()

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'failure',
      failureTitle: en['recorder.emptyAfterProcessingTitle'],
      failureDetail: en['recorder.emptyAfterProcessingDetail'],
      failureRecovery: 'unknown',
      cardToken: 100,
    })
    expect(latestPayload('update_overlay_state')).toMatchObject({
      state: 'failure',
      failureTitle: en['recorder.emptyAfterProcessingTitle'],
      failureDetail: en['recorder.emptyAfterProcessingDetail'],
      failureRecovery: 'history',
      cardToken: 100,
    })
    expect(harness.addHistory).toHaveBeenCalledWith(expect.objectContaining({
      failReasonCode: 'empty_after_processing',
      audioFilePath: 'history/recording.wav',
    }))
  })

  it('keeps short provider errors transient and user cancellation non-card', async () => {
    const shortErrorRecorder = new RecorderOrchestrator()
    prepareRun(shortErrorRecorder, 110, 0.4)
    callbacksFor(shortErrorRecorder).onError?.('HTTP 500 provider failure')
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    await flushMicrotasks()
    expect(harness.addHistory).not.toHaveBeenCalled()

    harness.invoke.mockClear()
    const canceledRecorder = new RecorderOrchestrator()
    prepareRun(canceledRecorder, 111, 1, 'recording')
    await testSeam(canceledRecorder).cancelRecording(111)
    expect(overlayPayloads('present_overlay').map((payload) => payload.state)).toContain('toast')
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
  })

  it('characterizes current behavior: Esc during capture stop does not send provider.stop and shows no failure card', async () => {
    const runId = 125
    const provider = await switchProvider('cloud_api')
    vi.spyOn(provider, 'isReady').mockReturnValue(true)
    vi.spyOn(provider, 'connect').mockResolvedValue(undefined)
    const recorder = new RecorderOrchestrator()
    await recorder.init()
    prepareRun(recorder, runId, 1, 'recording')
    testSeam(recorder).recordStartPerf = performance.now() - 1_000

    const stop = vi.spyOn(provider, 'stop')
    const cancel = vi.spyOn(provider, 'cancel')

    const firstStopCapture = deferred<void>()
    let stopCaptureCalls = 0
    harness.stopCapture.mockImplementation(() => {
      stopCaptureCalls += 1
      return stopCaptureCalls === 1 ? firstStopCapture.promise : Promise.resolve()
    })

    const stopping = testSeam(recorder).stopRecording()
    await vi.waitFor(() => expect(harness.stopCapture).toHaveBeenCalledTimes(1))

    pressEscapeWhileRecording(runId)
    await vi.waitFor(() => {
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(recorder.getState()).toBe('idle')
    })
    firstStopCapture.resolve()
    await stopping
    await flushMicrotasks()

    expect(stop).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(recorder.getState()).toBe('idle')
    expect(testSeam(recorder).activeRunId).toBe(0)
    expect(harness.addHistory).not.toHaveBeenCalled()
    expect(harness.recordUsage).not.toHaveBeenCalled()
    expect(harness.invoke.mock.calls.some(([command]) => command === 'paste_text')).toBe(false)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    expect(overlayPayloads('update_overlay_state').some((payload) => payload.state === 'failure')).toBe(false)
    recorder.cleanup()
  })

  it('ignores a provider done while a canceled recording is stopping capture', async () => {
    const stopGate = deferred<void>()
    harness.stopCapture.mockReturnValueOnce(stopGate.promise)
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 62, 1, 'recording')
    const callbacks = callbacksFor(recorder)

    const canceling = testSeam(recorder).cancelRecording(62)
    await vi.waitFor(() => expect(harness.stopCapture).toHaveBeenCalledTimes(1))
    expect(recorder.getState()).toBe('processing')

    const payloadsBeforeDone = overlayPayloads('present_overlay').length
    callbacks.onDone?.()
    await flushMicrotasks()

    expect(recorder.getState()).toBe('processing')
    expect(overlayPayloads('present_overlay').slice(payloadsBeforeDone)
      .some((payload) => payload.state === 'failure')).toBe(false)

    stopGate.resolve()
    await canceling
    expect(recorder.getState()).toBe('idle')
  })

  it('clears the previous run context when a failure returns the recorder to idle', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 63)
    const seam = testSeam(recorder)
    const appContext = { processName: 'Editor.exe' }
    const promptResolution = {
      appId: 'editor',
      appName: 'Editor',
      preset: { id: 'intent', name: 'Intent', systemPrompt: 'Base', builtin: true },
      summary: 'Base preset id: intent',
      systemPrompt: 'Base',
    }
    const probeResult = { editable: true, hwnd: '0x1', process: 'Editor.exe', detail: 'editable' }
    seam.currentActiveAppContext = appContext
    seam.currentPromptResolution = promptResolution
    seam.cachedProbeResult = probeResult
    seam.recordStartPerf = 123

    expect(seam.currentActiveAppContext).toBe(appContext)
    expect(seam.currentPromptResolution).toBe(promptResolution)
    expect(seam.cachedProbeResult).toBe(probeResult)
    expect(seam.recordStartPerf).toBe(123)

    callbacksFor(recorder).onError?.(PROVIDER_FAILURE_MESSAGE)
    await flushMicrotasks()

    expect(recorder.getState()).toBe('idle')
    expect(seam.currentActiveAppContext).toBeNull()
    expect(seam.currentPromptResolution).toBeNull()
    expect(seam.cachedProbeResult).toBeNull()
    expect(seam.recordStartPerf).toBe(0)
    expect(seam.finalHandledInCurrentRun).toBe(false)
  })

  it('keeps short recordings out of the failure-card path', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 120, 0.4, 'recording')
    await testSeam(recorder).stopRecording()
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
  })

  it('accepts an eligible late final during the existing fifteen-second grace period', async () => {
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 130)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    await vi.advanceTimersByTimeAsync(14_999)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)

    const historyWritten = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyWritten.resolve(record)
      return Promise.resolve()
    })
    callbacks.onFinal?.(makeFinal())
    await historyWritten.promise
    await flushMicrotasks()
    expect(harness.invoke).toHaveBeenCalledWith('paste_text', expect.objectContaining({ text: 'recognized words' }))
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
  })

  it('blocks a new recording while a late final is still being finalized', async () => {
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 150)
    const historyGate = deferred<void>()
    harness.addHistory.mockImplementation(() => historyGate.promise)

    callbacks.onFinal?.(makeFinal())
    await vi.waitFor(() => expect(testSeam(recorder).finalizingLateRunId).toBe(150))

    testSeam(recorder).cachedPresets = [{ id: 'intent', name: 'Intent', systemPrompt: '', builtin: true }]
    const blocked = await startRealRecording(recorder)
    expect(blocked.start).not.toHaveBeenCalled()
    expect(blocked.runId).toBe(150)
    expect(recorder.getState()).toBe('idle')

    historyGate.resolve()
    await settleHistoryWrites()
    await vi.waitFor(() => expect(testSeam(recorder).finalizingLateRunId).toBe(0))

    const next = await startRealRecording(recorder)
    expect(next.runId).not.toBe(150)
    expect(recorder.getState()).toBe('recording')
    await cancelRealRecording(recorder, next.runId)
  })

  it('does not carry a keyterm warning that arrived during the previous grace into a new run', async () => {
    const recorder = new RecorderOrchestrator()
    const graceCallbacks = await enterTimeoutGrace(recorder, 151)
    graceCallbacks.onWarning?.(DEEPGRAM_KEYTERM_LIMIT)

    testSeam(recorder).cachedPresets = [{ id: 'intent', name: 'Intent', systemPrompt: '', builtin: true }]
    const next = await startRealRecording(recorder)
    expect(recorder.getState()).toBe('recording')
    prepareRun(recorder, next.runId, 1, 'processing')
    harness.invoke.mockClear()
    callbacksFor(recorder).onASR?.({ text: '', asrMs: 4, durationSec: 1 })

    await vi.waitFor(() => expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'toast')).toBe(true))
    expect(JSON.stringify(harness.invoke.mock.calls)).not.toContain(t('asr.deepgramKeytermLimitToast'))
  })

  it('renders a warning inside the failure card without replacing its recovery controls', () => {
    const FailureCard = (OverlayModule as unknown as {
      OverlayFailureCard?: ComponentType<{
        title: string
        detail: string
        recovery: 'unknown' | 'history' | 'none'
        warning?: string
        onDismiss: () => void
      }>
    }).OverlayFailureCard
    const warning = t('asr.deepgramKeytermLimitWarning')
    const markup = FailureCard
      ? renderToStaticMarkup(createElement(FailureCard, {
        title: 'Recognition failed',
        detail: 'Retry recognition from History.',
        recovery: 'history',
        warning,
        onDismiss: () => undefined,
      }))
      : ''

    expect(markup).toContain('Recognition failed')
    expect(markup).toContain('Retry recognition from History.')
    expect(markup).toContain(en['overlay.failureRecoveryHistory'])
    expect(markup).toContain(warning)
    expect(markup).toContain('aria-label="Dismiss recognition error"')
  })

  it('defers the Deepgram keyterm warning until recognized text is pasted', async () => {
    const recorder = new RecorderOrchestrator()
    const historyWritten = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyWritten.resolve(record)
      return Promise.resolve()
    })
    prepareRun(recorder, 43, 1, 'recording')
    testSeam(recorder).cachedProbeResult = {
      editable: true,
      hwnd: '0x1',
      process: 'Editor',
      detail: 'editable',
    }
    const callbacks = callbacksFor(recorder)

    callbacks.onWarning?.('deepgram_keyterm_limit')

    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'toast')).toBe(false)
    testSeam(recorder).state = 'processing'
    callbacks.onFinal?.(makeFinal())
    await historyWritten.promise
    await flushMicrotasks()

    expect(harness.invoke).toHaveBeenCalledWith('paste_text', expect.objectContaining({ text: 'recognized words' }))
    expect(harness.addHistory).toHaveBeenCalledWith(expect.objectContaining({
      asrText: 'recognized words',
      llmText: 'recognized words',
      isEmpty: false,
    }))
    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      toastText: t('asr.deepgramKeytermLimitToast'),
      toastTone: 'warn',
    })
    expect(latestPayload('present_overlay')).not.toHaveProperty('warning')
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)

    await vi.advanceTimersByTimeAsync(4_999)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(OVERLAY_EXIT_HIDE_DELAY_MS)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(1)
  })

  it('reports a failed AI cleanup after the recognized text is pasted', async () => {
    const recorder = new RecorderOrchestrator()
    const historyWritten = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyWritten.resolve(record)
      return Promise.resolve()
    })
    prepareRun(recorder, 45, 1, 'recording')
    testSeam(recorder).cachedProbeResult = {
      editable: true,
      hwnd: '0x1',
      process: 'Editor',
      detail: 'editable',
    }
    const callbacks = callbacksFor(recorder)
    testSeam(recorder).state = 'processing'
    callbacks.onFinal?.(makeFinal({
      aiSource: 'custom',
      aiStatus: 'failed',
      aiFailureReason: 'timeout',
      aiProvider: 'ollama',
    }))
    await historyWritten.promise
    await flushMicrotasks()

    expect(harness.invoke).toHaveBeenCalledWith('paste_text', expect.objectContaining({ text: 'recognized words' }))
    expect(harness.addHistory).toHaveBeenCalledWith(expect.objectContaining({
      aiSource: 'custom',
      aiStatus: 'failed',
    }))
    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      toastText: t('overlay.toastAiCleanupTimeout'),
      toastTone: 'warn',
    })
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)

    await vi.advanceTimersByTimeAsync(3_999)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(OVERLAY_EXIT_HIDE_DELAY_MS)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(1)
  })

  it('does not report an AI cleanup failure when the AI stage applied', async () => {
    const recorder = new RecorderOrchestrator()
    const historyWritten = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyWritten.resolve(record)
      return Promise.resolve()
    })
    prepareRun(recorder, 46, 1, 'recording')
    testSeam(recorder).cachedProbeResult = {
      editable: true,
      hwnd: '0x1',
      process: 'Editor',
      detail: 'editable',
    }
    const callbacks = callbacksFor(recorder)
    testSeam(recorder).state = 'processing'
    callbacks.onFinal?.(makeFinal({
      llmText: 'polished words',
      llmMs: 25,
      aiSource: 'custom',
      aiStatus: 'applied',
      aiProvider: 'ollama',
    }))
    await historyWritten.promise
    await flushMicrotasks()

    expect(harness.invoke).toHaveBeenCalledWith('paste_text', expect.objectContaining({ text: 'polished words' }))
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'toast')).toBe(false)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(1)
  })

  it('keeps the Deepgram warning alongside recognized text on the fallback card', async () => {
    const recorder = new RecorderOrchestrator()
    const historyWritten = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyWritten.resolve(record)
      return Promise.resolve()
    })
    prepareRun(recorder, 44)
    testSeam(recorder).cachedProbeResult = {
      editable: false,
      hwnd: '0x1',
      process: 'Editor',
      detail: 'not editable',
    }
    const callbacks = callbacksFor(recorder)
    callbacks.onFinal?.(makeFinal({ asrWarning: 'deepgram_keyterm_limit' }))
    await historyWritten.promise
    await flushMicrotasks()

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'fallback',
      fallbackText: 'recognized words',
      fallbackReason: 'not_editable',
      warning: t('asr.deepgramKeytermLimitWarning'),
    })
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'toast')).toBe(false)
  })

  it('saves an opted-in late final once without inserting it', async () => {
    harness.settings.set('suppressLateFinalInsertion', true)
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 131)
    const historyWritten = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyWritten.resolve(record)
      return Promise.resolve()
    })

    callbacks.onFinal?.(makeFinal())
    const savedHistory = await historyWritten.promise
    expect(savedHistory).toMatchObject({
      asrText: 'recognized words',
      llmText: 'recognized words',
      isEmpty: false,
    })
    expect(savedHistory.charCount).toBe('recognized words'.length)
    expect(savedHistory.durationSec).toBeGreaterThan(0)
    await flushMicrotasks()

    expect(harness.addHistory).toHaveBeenCalledTimes(1)
    expect(harness.recordUsage).not.toHaveBeenCalled()
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(0)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'fallback')).toBe(false)
    expect(testSeam(recorder).activeRunId).toBe(0)
    expect(testSeam(recorder).finalizingLateRunId).toBe(0)
  })

  it('continues initialization and fails closed only for late insertion when its setting read fails', async () => {
    harness.suppressLateSettingReadError = true
    harness.settings.set('selectedMic', 'saved-mic')
    const recorder = new RecorderOrchestrator()
    const provider = await switchProvider('cloud_api')
    provider.disconnect()
    const connect = vi.spyOn(provider, 'connect').mockResolvedValue(undefined)
    vi.spyOn(provider, 'isReady').mockReturnValue(false)
    vi.spyOn(provider, 'stop').mockReturnValue(true)

    await expect(recorder.init()).resolves.toBeUndefined()

    expect(testSeam(recorder).cachedMicId).toBe('saved-mic')
    expect(connect).toHaveBeenCalledTimes(1)
    const callbacks = connect.mock.calls[0]?.[0]
    expect(callbacks?.onFinal).toBeTypeOf('function')
    expect(harness.runtimeEvents).toHaveBeenCalledWith(
      'warn',
      'recorder',
      'Late-insertion setting unavailable; suppressing late result insertion',
    )
    expect(JSON.stringify(harness.runtimeEvents.mock.calls)).not.toContain('private late-insertion setting detail')

    prepareRun(recorder, 190, 1, 'recording')
    testSeam(recorder).recordStartPerf = performance.now() - 1_000
    testSeam(recorder).cachedProbeResult = { editable: true, hwnd: '0x1', process: 'Editor', detail: 'editable' }
    await testSeam(recorder).stopRecording()
    await vi.advanceTimersByTimeAsync(30_500)
    expect(testSeam(recorder).timedOutProcessingContext).toMatchObject({
      runId: 190,
      suppressLateFinalInsertion: true,
    })
    await vi.advanceTimersByTimeAsync(14_999)

    harness.addHistory.mockClear()
    harness.invoke.mockClear()
    const lateHistory = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      lateHistory.resolve(record)
      return Promise.resolve()
    })
    callbacks?.onFinal?.(makeFinal())
    await flushMicrotasks()
    expect(harness.runtimeEvents.mock.calls.some(([, , message]) => message === 'Final result received')).toBe(true)
    await expect(lateHistory.promise).resolves.toMatchObject({
      asrText: 'recognized words',
      llmText: 'recognized words',
      isEmpty: false,
    })
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(0)

    harness.invoke.mockClear()
    prepareRun(recorder, 191, 1, 'processing')
    testSeam(recorder).cachedProbeResult = { editable: true, hwnd: '0x1', process: 'Editor', detail: 'editable' }
    const onTimeHistory = deferred<Record<string, unknown>>()
    harness.addHistory.mockClear()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      onTimeHistory.resolve(record)
      return Promise.resolve()
    })
    callbacks?.onFinal?.(makeFinal({ asrText: 'on-time words', llmText: 'on-time words' }))
    await expect(onTimeHistory.promise).resolves.toMatchObject({ llmText: 'on-time words' })
    await flushMicrotasks()
    expect(harness.invoke).toHaveBeenCalledWith('paste_text', expect.objectContaining({ text: 'on-time words' }))
  })

  it('applies explicit late-insertion cache changes in both directions without rereading the setting', async () => {
    const recorder = new RecorderOrchestrator()

    recorder.settings.setSuppressLateFinalInsertion(true)
    const suppressedCallbacks = await enterTimeoutGrace(recorder, 192, false)
    expect(testSeam(recorder).timedOutProcessingContext).toMatchObject({
      runId: 192,
      suppressLateFinalInsertion: true,
    })
    await vi.advanceTimersByTimeAsync(14_999)
    harness.addHistory.mockClear()
    const suppressedHistory = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      suppressedHistory.resolve(record)
      return Promise.resolve()
    })
    harness.invoke.mockClear()
    suppressedCallbacks.onFinal?.(makeFinal())
    await expect(suppressedHistory.promise).resolves.toMatchObject({ llmText: 'recognized words' })
    await flushMicrotasks()
    expect(harness.runtimeEvents.mock.calls.some(([, , message]) => message === 'Final result received')).toBe(true)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(0)
    expect(harness.addHistory).toHaveBeenCalledTimes(1)

    recorder.settings.setSuppressLateFinalInsertion(false)
    const insertionCallbacks = await enterTimeoutGrace(recorder, 193, false)
    harness.addHistory.mockClear()
    const insertionHistory = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      insertionHistory.resolve(record)
      return Promise.resolve()
    })
    harness.invoke.mockClear()
    insertionCallbacks.onFinal?.(makeFinal())
    await expect(insertionHistory.promise).resolves.toMatchObject({ llmText: 'recognized words' })
    await flushMicrotasks()
    expect(harness.invoke).toHaveBeenCalledWith('paste_text', expect.objectContaining({ text: 'recognized words' }))
    expect(harness.suppressLateSettingReadCount).toBe(0)
  })

  it('refreshes the cached derived profile from the usage log after statistics are cleared', async () => {
    harness.getUserStats.mockResolvedValue(CLEARED_PROFILE)
    const recorder = new RecorderOrchestrator()
    testSeam(recorder).cachedUserStats = PROFILE_AFTER_USAGE

    await recorder.refreshRuntimeSettings()

    expect(harness.getUserStats).toHaveBeenCalledTimes(1)
    expect(testSeam(recorder).cachedUserStats).toBe(CLEARED_PROFILE)
  })

  it('applies a cleared profile before returning an unrelated refresh error', async () => {
    const recorder = await createRecorderWithProfile(PROFILE_AFTER_USAGE)
    const clearedProfileRead = deferred<UserStats>()
    harness.settings.set('aiEnabled', false)
    harness.unrelatedSettingsReadError = true
    harness.getUserStats.mockReset().mockImplementation(() => clearedProfileRead.promise)

    let refreshSettled = false
    const refreshResult = recorder.refreshRuntimeSettings().then(
      () => {
        refreshSettled = true
        return { status: 'fulfilled' as const }
      },
      (error: unknown) => {
        refreshSettled = true
        return { status: 'rejected' as const, error }
      },
    )
    await flushMicrotasks()

    expect(refreshSettled).toBe(false)
    expect(harness.getUserStats).toHaveBeenCalledTimes(1)

    clearedProfileRead.resolve(CLEARED_PROFILE)
    const result = await refreshResult
    expect(result.status).toBe('rejected')
    if (result.status === 'rejected') {
      expect(result.error).toMatchObject({ message: 'microphone setting unavailable' })
    }

    harness.unrelatedSettingsReadError = false
    const next = await startRealRecording(recorder)
    const prompt = next.start.mock.calls[next.start.mock.calls.length - 1]?.[0] as { systemPrompt?: string }
    await cancelRealRecording(recorder, next.runId)

    expect(prompt.systemPrompt).toBe('Base')
    expect(testSeam(recorder).cachedAiEnabled).toBe(true)
    expect(harness.getUserStats).toHaveBeenCalledTimes(1)
  })

  it('preserves the previous profile and does not wait for other reads when its refresh read fails', async () => {
    const recorder = await createRecorderWithProfile(PROFILE_AFTER_USAGE)
    const profileError = new Error('profile unavailable')
    const settingRead = deferred<string>()
    const profileRead = deferred<UserStats>()
    harness.settings.set('aiEnabled', false)
    harness.settings.set('selectedMic', settingRead.promise)
    harness.getUserStats.mockReset().mockImplementation(() => profileRead.promise)

    const refreshResult = recorder.refreshRuntimeSettings().then(
      () => ({ status: 'fulfilled' as const }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    )
    profileRead.reject(profileError)
    const result = await refreshResult
    settingRead.resolve('device')
    await flushMicrotasks()

    expect(result.status).toBe('rejected')
    if (result.status === 'rejected') expect(result.error).toBe(profileError)
    const next = await startRealRecording(recorder)
    const prompt = next.start.mock.calls[next.start.mock.calls.length - 1]?.[0] as { systemPrompt?: string }
    await cancelRealRecording(recorder, next.runId)

    expect(prompt.systemPrompt).toContain('Base')
    expect(prompt.systemPrompt).toContain('software development background')
  })

  it.each([
    { name: 'the profile read rejects first', profileFirst: true },
    { name: 'another setting rejects first', profileFirst: false },
  ])('preserves Promise.all rejection order when $name', async ({ profileFirst }) => {
    configureRealPromptFixture()
    const settingRead = deferred<string>()
    const profileRead = deferred<UserStats>()
    const settingError = new Error('selected mic unavailable')
    const profileError = new Error('profile unavailable')
    harness.settings.set('selectedMic', settingRead.promise)
    harness.getUserStats.mockReset().mockImplementation(() => profileRead.promise)
    const recorder = new RecorderOrchestrator()
    const refreshResult = recorder.refreshRuntimeSettings().then(
      () => ({ status: 'fulfilled' as const }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    )

    if (profileFirst) {
      profileRead.reject(profileError)
      await flushMicrotasks()
      settingRead.reject(settingError)
    } else {
      settingRead.reject(settingError)
      await flushMicrotasks()
      profileRead.reject(profileError)
    }
    const result = await refreshResult

    expect(result.status).toBe('rejected')
    if (result.status === 'rejected') {
      expect(result.error).toBe(profileFirst ? profileError : settingError)
    }
  })

  it.each([
    { name: 'normal runtime refresh', slowSettingRead: false },
    { name: 'slow suppress-late-final setting read', slowSettingRead: true },
  ])('does not resurrect an older usage profile after a clear refresh starts ($name)', async ({ slowSettingRead }) => {
    const recorder = await createRecorderWithProfile(PROFILE_BEFORE_USAGE)
    const oldUsageRead = deferred<UserStats>()
    harness.getUserStats.mockReset()
    harness.getUserStats.mockImplementationOnce(() => oldUsageRead.promise).mockResolvedValueOnce(CLEARED_PROFILE)

    await startAndSeedFinal(recorder)
    await waitForCompletedFinal(recorder)
    await vi.waitFor(() => expect(harness.getUserStats).toHaveBeenCalledTimes(1))

    if (slowSettingRead) {
      const settingRead = deferred<boolean>()
      harness.settings.set('suppressLateFinalInsertion', settingRead.promise)
      const clearRefresh = recorder.refreshRuntimeSettings()
      await flushMicrotasks()
      expect(harness.getUserStats).toHaveBeenCalledTimes(1)

      oldUsageRead.resolve(PROFILE_AFTER_USAGE)
      await flushMicrotasks()
      const duringRefresh = await startRealRecording(recorder)
      const duringPrompt = duringRefresh.start.mock.calls[duringRefresh.start.mock.calls.length - 1]?.[0] as { systemPrompt?: string }
      expect(duringPrompt.systemPrompt).not.toContain('software development background')
      await cancelRealRecording(recorder, duringRefresh.runId)

      settingRead.resolve(false)
      await clearRefresh
      const afterRefresh = await startRealRecording(recorder)
      const afterPrompt = afterRefresh.start.mock.calls[afterRefresh.start.mock.calls.length - 1]?.[0] as { systemPrompt?: string }
      expect(afterPrompt.systemPrompt).not.toContain('software development background')
      await cancelRealRecording(recorder, afterRefresh.runId)
    } else {
      await recorder.refreshRuntimeSettings()
      oldUsageRead.resolve(PROFILE_AFTER_USAGE)
      await flushMicrotasks()
      const afterRefresh = await startRealRecording(recorder)
      const afterPrompt = afterRefresh.start.mock.calls[afterRefresh.start.mock.calls.length - 1]?.[0] as { systemPrompt?: string }
      expect(afterPrompt.systemPrompt).not.toContain('software development background')
      await cancelRealRecording(recorder, afterRefresh.runId)
    }

    expect(harness.recordUsage).toHaveBeenCalledTimes(1)
  })

  it('keeps a newer usage profile when an older runtime refresh finishes later', async () => {
    const recorder = await createRecorderWithProfile(PROFILE_BEFORE_USAGE)
    const oldRuntimeRead = deferred<UserStats>()
    harness.getUserStats.mockReset()
    harness.getUserStats.mockImplementationOnce(() => oldRuntimeRead.promise).mockResolvedValueOnce(PROFILE_AFTER_USAGE)

    const oldRefresh = recorder.refreshRuntimeSettings()
    await vi.waitFor(() => expect(harness.getUserStats).toHaveBeenCalledTimes(1))
    await startAndSeedFinal(recorder)
    await waitForCompletedFinal(recorder)
    await vi.waitFor(() => expect(harness.getUserStats).toHaveBeenCalledTimes(2))

    oldRuntimeRead.resolve(PROFILE_BEFORE_USAGE)
    await oldRefresh
    const next = await startRealRecording(recorder)
    const prompt = next.start.mock.calls[next.start.mock.calls.length - 1]?.[0] as { systemPrompt?: string }
    await cancelRealRecording(recorder, next.runId)

    expect(prompt.systemPrompt).toContain('software development background')
  })

  it.each([
    { name: 'without an intervening recording', intervene: false },
    { name: 'with an intervening canceled recording', intervene: true },
  ])('applies a completed dictation profile to the next prompt $name', async ({ intervene }) => {
    const recorder = await createRecorderWithProfile(PROFILE_BEFORE_USAGE)
    const usageWrite = deferred<void>()
    harness.getUserStats.mockReset().mockResolvedValue(PROFILE_AFTER_USAGE)
    harness.recordUsage.mockImplementation(() => usageWrite.promise)

    await startAndSeedFinal(recorder)
    await waitForCompletedFinal(recorder)

    if (intervene) {
      const intervening = await startRealRecording(recorder)
      const interveningPrompt = intervening.start.mock.calls[intervening.start.mock.calls.length - 1]?.[0] as { systemPrompt?: string }
      const startsBeforeUsageRefresh = intervening.start.mock.calls.length
      expect(interveningPrompt.systemPrompt).not.toContain('software development background')

      usageWrite.resolve()
      await vi.waitFor(() => expect(harness.getUserStats).toHaveBeenCalledTimes(1))
      await flushMicrotasks()
      expect(interveningPrompt.systemPrompt).toBe('Base')
      expect(intervening.start).toHaveBeenCalledTimes(startsBeforeUsageRefresh)
      await cancelRealRecording(recorder, intervening.runId)
    } else {
      usageWrite.resolve()
      await vi.waitFor(() => expect(harness.getUserStats).toHaveBeenCalledTimes(1))
      await flushMicrotasks()
    }

    const next = await startRealRecording(recorder)
    const prompt = next.start.mock.calls[next.start.mock.calls.length - 1]?.[0] as { systemPrompt?: string }
    await cancelRealRecording(recorder, next.runId)

    expect(prompt.systemPrompt).toContain('software development background')
    expect(harness.recordUsage).toHaveBeenCalledTimes(1)
  })

  it('does not count a History-only late result and permits the next recording', async () => {
    harness.settings.set('suppressLateFinalInsertion', true)
    const historyWritten = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyWritten.resolve(record)
      return Promise.resolve()
    })
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 141)

    callbacks.onFinal?.(makeFinal())
    await expect(historyWritten.promise).resolves.toMatchObject({ llmText: 'recognized words' })
    await flushMicrotasks()

    expect(harness.addHistory).toHaveBeenCalledTimes(1)
    expect(harness.recordUsage).not.toHaveBeenCalled()
    expect(testSeam(recorder).finalizingLateRunId).toBe(0)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(0)

    testSeam(recorder).cachedPresets = [{ id: 'intent', name: 'Intent', systemPrompt: '', builtin: true }]
    vi.stubGlobal('document', { activeElement: null, documentElement: { lang: '' } })
    vi.stubGlobal('HTMLElement', class { })
    const provider = await switchProvider('cloud_api')
    vi.spyOn(provider, 'isReady').mockReturnValue(true)
    vi.spyOn(provider, 'connect').mockResolvedValue(undefined)
    vi.spyOn(provider, 'start').mockReturnValue(true)
    await testSeam(recorder).startRecording()
    const newRunId = testSeam(recorder).activeRunId
    expect(recorder.getState()).toBe('recording')
    expect(newRunId).not.toBe(141)
    expect(testSeam(recorder).activeRunId).toBe(newRunId)
    expect(harness.recordUsage).not.toHaveBeenCalled()
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(0)
  })

  it('keeps the empty-after-processing History failure path for an opted-in late final', async () => {
    harness.settings.set('suppressLateFinalInsertion', true)
    harness.settings.set('textReplacements', [
      { id: 'remove-recognized-text', from: 'recognized words', to: '', enabled: true },
    ])
    const historyWritten = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyWritten.resolve(record)
      return Promise.resolve()
    })
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 138)

    callbacks.onFinal?.(makeFinal())
    await expect(historyWritten.promise).resolves.toMatchObject({
      isEmpty: true,
      failReasonCode: 'empty_after_processing',
    })
    await flushMicrotasks()

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'failure',
      failureTitle: en['recorder.emptyAfterProcessingTitle'],
      failureDetail: en['recorder.emptyAfterProcessingDetail'],
      cardToken: 138,
    })
    expect(harness.recordUsage).not.toHaveBeenCalled()
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(0)
  })

  it.each([
    { name: 'History is disabled', historyEnabled: false, historyReadError: false },
    { name: 'the History setting cannot be read', historyEnabled: true, historyReadError: true },
  ])('drops an opted-in late final when $name', async ({ historyEnabled, historyReadError }) => {
    harness.settings.set('suppressLateFinalInsertion', true)
    harness.settings.set('historyEnabled', historyEnabled)
    const transformSpy = vi.spyOn(textPostProcess, 'applyTextTransforms')
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, historyReadError ? 133 : 132)
    harness.historyReadError = historyReadError

    callbacks.onFinal?.(makeFinal())
    await flushMicrotasks()

    expect(transformSpy).not.toHaveBeenCalled()
    expect(harness.addHistory).not.toHaveBeenCalled()
    expect(harness.recordUsage).not.toHaveBeenCalled()
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(0)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'fallback')).toBe(false)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    expect(testSeam(recorder).activeRunId).toBe(0)
    expect(testSeam(recorder).finalizingLateRunId).toBe(0)
  })

  it('does not insert or retain stats when saving an opted-in late final to History fails', async () => {
    harness.settings.set('suppressLateFinalInsertion', true)
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 134)
    const historyAttempted = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyAttempted.resolve(record)
      return Promise.reject(new Error('history unavailable'))
    })

    callbacks.onFinal?.(makeFinal())
    await expect(historyAttempted.promise).resolves.toMatchObject({ llmText: 'recognized words' })
    await flushMicrotasks()

    expect(harness.addHistory).toHaveBeenCalledTimes(1)
    expect(harness.recordUsage).not.toHaveBeenCalled()
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(0)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'fallback')).toBe(false)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    expect(testSeam(recorder).activeRunId).toBe(0)
    expect(testSeam(recorder).finalizingLateRunId).toBe(0)
  })

  it('records usage and inserts a normal final when History cannot be read', async () => {
    harness.settings.set('historyEnabled', true)
    harness.historyReadError = true
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 136, false)

    callbacks.onFinal?.(makeFinal())
    await vi.waitFor(() => expect(harness.recordUsage).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledWith(
      'paste_text',
      expect.objectContaining({ text: 'recognized words' }),
    ))

    expect(harness.recordUsage).toHaveBeenCalledTimes(1)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(1)
  })

  it('does not show a fallback or insert when transforming an opted-in late final fails', async () => {
    harness.settings.set('suppressLateFinalInsertion', true)
    const transformSpy = vi.spyOn(textPostProcess, 'applyTextTransforms').mockRejectedValue(new Error('transform failed'))
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 135)

    callbacks.onFinal?.(makeFinal())
    await flushMicrotasks()

    expect(transformSpy).toHaveBeenCalledTimes(1)
    expect(harness.addHistory).not.toHaveBeenCalled()
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(0)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'fallback')).toBe(false)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    expect(testSeam(recorder).activeRunId).toBe(0)
    expect(testSeam(recorder).finalizingLateRunId).toBe(0)
  })

  it.each([
    { name: 'enabled at timeout', timeoutSetting: true, graceSetting: false, expectedPasteCount: 0 },
    { name: 'disabled at timeout', timeoutSetting: false, graceSetting: true, expectedPasteCount: 1 },
  ])('freezes insertion suppression when it was $name', async ({ timeoutSetting, graceSetting, expectedPasteCount }) => {
    harness.settings.set('suppressLateFinalInsertion', timeoutSetting)
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 136)
    harness.settings.set('suppressLateFinalInsertion', graceSetting)
    await recorder.refreshRuntimeSettings()
    const historyStarted = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyStarted.resolve(record)
      return Promise.resolve()
    })

    callbacks.onFinal?.(makeFinal())
    await expect(historyStarted.promise).resolves.toMatchObject({ llmText: 'recognized words' })
    await flushMicrotasks()

    expect(harness.addHistory).toHaveBeenCalledTimes(1)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(expectedPasteCount)
    expect(testSeam(recorder).activeRunId).toBe(0)
    expect(testSeam(recorder).finalizingLateRunId).toBe(0)
  })

  it.each([
    { savedSetting: true, expectedPasteCount: 0 },
    { savedSetting: false, expectedPasteCount: 1 },
  ])('honors saved late-insertion setting $savedSetting after an unrelated refresh failure', async ({ savedSetting, expectedPasteCount }) => {
    const recorder = new RecorderOrchestrator()
    harness.settings.set('suppressLateFinalInsertion', !savedSetting)
    await recorder.refreshRuntimeSettings()

    harness.settings.set('suppressLateFinalInsertion', savedSetting)
    harness.unrelatedSettingsReadError = true
    await expect(recorder.refreshRuntimeSettings()).rejects.toThrow('microphone setting unavailable')
    harness.unrelatedSettingsReadError = false

    const callbacks = await enterTimeoutGrace(recorder, savedSetting ? 142 : 143, false)
    const historyWritten = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyWritten.resolve(record)
      return Promise.resolve()
    })

    callbacks.onFinal?.(makeFinal())
    await expect(historyWritten.promise).resolves.toMatchObject({ llmText: 'recognized words' })
    await flushMicrotasks()

    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(expectedPasteCount)
    expect(testSeam(recorder).finalizingLateRunId).toBe(0)
  })

  it('ignores a timed-out result after a new recording invalidates its grace context', async () => {
    harness.settings.set('suppressLateFinalInsertion', true)
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 137)
    testSeam(recorder).cachedPresets = [{ id: 'intent', name: 'Intent', systemPrompt: '', builtin: true }]
    vi.stubGlobal('document', { activeElement: null, documentElement: { lang: '' } })
    vi.stubGlobal('HTMLElement', class { })
    const provider = await switchProvider('cloud_api')
    vi.spyOn(provider, 'isReady').mockReturnValue(true)
    vi.spyOn(provider, 'connect').mockResolvedValue(undefined)
    vi.spyOn(provider, 'start').mockReturnValue(true)
    await testSeam(recorder).startRecording()
    const newRunId = testSeam(recorder).activeRunId
    expect(recorder.getState()).toBe('recording')
    expect(newRunId).not.toBe(137)

    callbacks.onFinal?.(makeFinal())
    await settleHistoryWrites()

    expect(recorder.getState()).toBe('recording')
    expect(testSeam(recorder).activeRunId).toBe(newRunId)
    expect(harness.addHistory).toHaveBeenCalledTimes(1)
    expect(harness.addHistory).toHaveBeenCalledWith(expect.objectContaining({
      isEmpty: true,
      failReasonCode: 'processing_timeout',
    }))
    expect(harness.addHistory).not.toHaveBeenCalledWith(expect.objectContaining({ asrText: 'recognized words' }))
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(0)
  })

  it('shows timeout failure only after the existing fifteen-second grace expires', async () => {
    const provider = await switchProvider('cloud_api')
    vi.spyOn(provider, 'stop').mockReturnValue(true)
    const historyStarted = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyStarted.resolve(record)
      return Promise.resolve()
    })
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 140, 1, 'recording')
    testSeam(recorder).recordStartPerf = performance.now() - 1_000
    await testSeam(recorder).stopRecording()

    await vi.advanceTimersByTimeAsync(30_500)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    await vi.advanceTimersByTimeAsync(14_999)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'failure',
      failureTitle: en['recorder.processingTimeoutTitle'],
      failureDetail: en['recorder.processingTimeoutDetail'],
      cardToken: 140,
    })
    await expect(historyStarted.promise).resolves.toMatchObject({
      audioFilePath: 'history/recording.wav',
      isEmpty: true,
    })
  })
})

describe('overlay card token lifetime', () => {
  it('keeps a live failure card dismissible and updatable after returning to idle', async () => {
    const archive = deferred<void>()
    const historyStarted = deferred<Record<string, unknown>>()
    harness.addHistory.mockImplementation((record: Record<string, unknown>) => {
      historyStarted.resolve(record)
      return archive.promise
    })
    const recorder = await createInitializedRecorder()
    prepareRun(recorder, 60)
    callbacksFor(recorder).onError?.(PROVIDER_FAILURE_MESSAGE)
    await historyStarted.promise

    const seam = testSeam(recorder)
    expect(recorder.getState()).toBe('idle')
    expect(seam.activeFallbackToken).toBe(60)

    archive.resolve()
    await vi.waitFor(() => expect(latestPayload('update_overlay_state')).toMatchObject({
      state: 'failure',
      failureRecovery: 'history',
      cardToken: 60,
    }))

    harness.invoke.mockClear()
    await dismissOverlayCard(60)
    expect(seam.activeFallbackToken).toBe(0)
    expect(harness.invoke).toHaveBeenCalledWith('hide_overlay')
  })

  it('invalidates the previous card token when a new recording starts', async () => {
    const recorder = await createInitializedRecorder()
    prepareRun(recorder, 61)
    callbacksFor(recorder).onError?.(PROVIDER_FAILURE_MESSAGE)
    await flushMicrotasks()
    const seam = testSeam(recorder)
    expect(seam.activeFallbackToken).toBe(61)

    seam.cachedPresets = [{ id: 'intent', name: 'Intent', systemPrompt: '', builtin: true }]
    const next = await startRealRecording(recorder)
    expect(next.runId).not.toBe(61)
    expect(seam.activeFallbackToken).toBe(0)

    harness.runtimeEvents.mockClear()
    await dismissOverlayCard(61)
    expect(harness.runtimeEvents).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Ignored stale overlay card dismissal',
      { token: 61, activeFallbackToken: 0 },
    )
    await cancelRealRecording(recorder, next.runId)
  })
})

describe('recorder settings cache', () => {
  it('applies trimmed and deduplicated hotwords to the next recording without a full refresh', async () => {
    configureRealPromptFixture()
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()

    recorder.settings.setHotwords(['  alpha ', 'alpha', '', 'beta'])
    const { start } = await startRealRecording(recorder)

    expect(start.mock.calls[0]?.[0]).toMatchObject({ hotwords: ['alpha', 'beta'] })
    await cancelRealRecording(recorder, testSeam(recorder).activeRunId)
  })

  it('keeps the previous microphone, AI, presets, and app rules when a refresh fails', async () => {
    configureRealPromptFixture()
    harness.settings.set('selectedMic', 'old-mic')
    harness.settings.set('aiEnabled', true)
    harness.promptPresets = [{ id: 'intent', name: 'Intent', systemPrompt: 'Old base', builtin: true }]
    harness.appPromptRules = [{
      id: 'old-rule',
      appId: 'Code.exe',
      name: 'Old rule',
      enabled: true,
      presetId: 'intent',
      promptAppend: '',
      matcher: { processNames: ['Code.exe'] },
    }]
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    const previousRules = recorder.settings.current.appPromptRules

    harness.settings.set('selectedMic', 'new-mic')
    harness.settings.set('aiEnabled', false)
    harness.settings.set('suppressLateFinalInsertion', true)
    harness.promptPresets = [
      { id: 'intent', name: 'Intent', systemPrompt: 'New base', builtin: true },
      { id: 'new', name: 'New', systemPrompt: 'New preset', builtin: true },
    ]
    harness.appPromptRules = [{
      id: 'new-rule',
      appId: 'Code.exe',
      name: 'New rule',
      enabled: true,
      presetId: 'new',
      promptAppend: '',
      matcher: { processNames: ['Code.exe'] },
    }]
    harness.unrelatedSettingsReadError = true
    harness.getUserStats.mockResolvedValue(PROFILE_AFTER_USAGE)

    await expect(recorder.refreshRuntimeSettings()).rejects.toThrow('microphone setting unavailable')
    harness.unrelatedSettingsReadError = false

    const seam = testSeam(recorder)
    expect(seam.cachedMicId).toBe('old-mic')
    expect(seam.cachedAiEnabled).toBe(true)
    expect(seam.cachedPresets).toEqual([{ id: 'intent', name: 'Intent', systemPrompt: 'Old base', builtin: true }])
    expect(seam.cachedUserStats).toBe(PROFILE_AFTER_USAGE)
    expect(recorder.settings.current.appPromptRules).toBe(previousRules)

    const { start } = await startRealRecording(recorder)
    const options = start.mock.calls[0]?.[0] as { systemPrompt?: string }
    expect(options.systemPrompt).toContain('Old base')
    expect(options.systemPrompt).not.toContain('New preset')
    await cancelRealRecording(recorder, seam.activeRunId)
  })

  it('falls back to no hotwords and auto language when their reads fail', async () => {
    configureRealPromptFixture()
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    recorder.settings.setHotwords(['stale'])
    recorder.settings.setSpeechLanguage('ru')

    harness.settingGates.set('builtinSetWords', Promise.reject(new Error('hotwords unavailable')))
    harness.settingGates.set('speechInput.language', Promise.reject(new Error('language unavailable')))
    await expect(recorder.refreshRuntimeSettings()).resolves.toBeUndefined()

    const { start } = await startRealRecording(recorder)
    const options = start.mock.calls[0]?.[0] as { hotwords?: string[]; language?: string }
    expect(options.hotwords).toBeUndefined()
    expect(options.language).toBe('auto')
    await cancelRealRecording(recorder, testSeam(recorder).activeRunId)
  })

  it('passes client runtime info to the next recording after init', async () => {
    configureRealPromptFixture()
    const clientMeta = {
      userId: 'user-1',
      userName: 'Alina',
      deviceId: 'device-1',
      hostname: 'desktop',
      clientVersion: '1.0.0',
      platform: 'windows',
      osVersion: '11',
      localIp: '127.0.0.1',
      systemLocale: 'en-US',
      cpuCores: 8,
      memoryMb: 16384,
    }
    const defaultInvoke = harness.invoke.getMockImplementation()
    harness.invoke.mockImplementation(async (command: string, args?: unknown) => (
      command === 'get_client_runtime_info' ? clientMeta : defaultInvoke?.(command, args)
    ))
    const recorder = new RecorderOrchestrator()
    await recorder.init()
    await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledWith('get_client_runtime_info'))
    await flushMicrotasks()

    const { start } = await startRealRecording(recorder)
    expect(start.mock.calls[0]?.[0]).toMatchObject({ clientMeta })
    await cancelRealRecording(recorder, testSeam(recorder).activeRunId)
  })

  it('starts with null client metadata when its collection fails', async () => {
    configureRealPromptFixture()
    const defaultInvoke = harness.invoke.getMockImplementation()
    harness.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'get_client_runtime_info') throw new Error('runtime info unavailable')
      return defaultInvoke?.(command, args)
    })
    const recorder = new RecorderOrchestrator()
    await recorder.init()
    await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledWith('get_client_runtime_info'))
    await flushMicrotasks()

    const { start } = await startRealRecording(recorder)
    expect(start.mock.calls[0]?.[0]).toMatchObject({ clientMeta: null })
    await cancelRealRecording(recorder, testSeam(recorder).activeRunId)
  })

  it('rereads presets for a shortcut switch when the target is not cached', async () => {
    configureRealPromptFixture()
    harness.promptPresets = [{ id: 'intent', name: 'Intent', systemPrompt: 'Base', builtin: true }]
    const recorder = new RecorderOrchestrator()
    await recorder.init()
    harness.promptPresets = [
      { id: 'intent', name: 'Intent', systemPrompt: 'Base', builtin: true },
      { id: 'new', name: 'New', systemPrompt: 'New preset', builtin: true },
    ]

    harness.listeners.get('switch-preset')?.({ payload: { presetId: 'new' } })
    await vi.waitFor(() => expect(harness.runtimeEvents).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Cleanup preset switched',
      expect.objectContaining({ presetId: 'new', name: 'New' }),
    ))

    const { start } = await startRealRecording(recorder)
    await vi.waitFor(() => {
      const options = start.mock.calls[0]?.[0] as { systemPrompt?: string }
      expect(options.systemPrompt).toContain('New preset')
    })
    await cancelRealRecording(recorder, testSeam(recorder).activeRunId)
  })

  it.each([
    { aiEnabled: true, key: 'overlay.toastPresetSwitched' as const },
    { aiEnabled: false, key: 'overlay.toastPresetSwitchedAiOff' as const },
  ])('shows a built-in preset under its translated name when aiEnabled is $aiEnabled', async ({ aiEnabled, key }) => {
    configureRealPromptFixture()
    setLocale('uk')
    harness.settings.set('aiEnabled', aiEnabled)
    harness.promptPresets = [{ id: 'faithful', name: 'Faithful cleanup', systemPrompt: 'Base', builtin: true }]
    const recorder = new RecorderOrchestrator()
    await recorder.init()
    harness.invoke.mockClear()

    harness.listeners.get('switch-preset')?.({ payload: { presetId: 'faithful' } })

    await vi.waitFor(() => expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      toastText: uk[key].replace('{name}', uk['builtinPreset.faithful']),
    }))
    expect(harness.runtimeEvents).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Cleanup preset switched',
      { presetId: 'faithful', name: 'Faithful cleanup' },
    )
  })

  it('keeps the active preset and warns when a shortcut target does not exist', async () => {
    configureRealPromptFixture()
    harness.promptPresets = [{ id: 'intent', name: 'Intent', systemPrompt: 'Base', builtin: true }]
    const recorder = new RecorderOrchestrator()
    await recorder.init()

    harness.listeners.get('switch-preset')?.({ payload: { presetId: 'missing' } })
    await vi.waitFor(() => expect(harness.runtimeEvents).toHaveBeenCalledWith(
      'warn',
      'recorder',
      'Failed to switch cleanup preset: preset not found',
      { presetId: 'missing' },
    ))

    const { start } = await startRealRecording(recorder)
    const options = start.mock.calls[0]?.[0] as { systemPrompt?: string }
    expect(options.systemPrompt).toContain('Base')
    expect(recorder.settings.current.activePresetId).toBe('intent')
    await cancelRealRecording(recorder, testSeam(recorder).activeRunId)
  })

  it.each([
    { name: 'clamps a value above the maximum', raw: 999_999, expected: MAX_RECORDING_SEC },
    { name: 'turns non-numeric input into zero', raw: 'not-a-number', expected: 0 },
    { name: 'clamps a negative value to zero', raw: -5, expected: 0 },
  ])('$name for aiMinDurationSec', async ({ raw, expected }) => {
    configureRealPromptFixture()
    harness.settings.set('aiEnabled', true)
    harness.settings.set('aiMinDurationSec', raw)
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()

    const { start } = await startRealRecording(recorder)
    expect(start.mock.calls[0]?.[0]).toMatchObject({ aiMinDurationSec: expected })
    await cancelRealRecording(recorder, testSeam(recorder).activeRunId)
  })
})

describe('overlay AI processing gate', () => {
  async function prepareStopPath(recorder: RecorderOrchestrator, runId: number, durationSec: number) {
    const provider = await switchProvider('cloud_api')
    const stop = vi.spyOn(provider, 'stop').mockReturnValue(true)
    prepareRun(recorder, runId, durationSec, 'recording')
    const seam = testSeam(recorder)
    seam.recordStartPerf = performance.now() - durationSec * 1_000
    seam.cachedProbeResult = { editable: true, hwnd: '0x1', process: 'Editor', detail: 'editable' }
    return stop
  }

  function prepareRealStopPath(recorder: RecorderOrchestrator, runId: number, durationSec = 1) {
    const seam = testSeam(recorder)
    seam.state = 'recording'
    seam.activeRunId = runId
    seam.audioSentSamples = Math.round(durationSec * 16_000)
    seam.wallTimeAtStopSec = durationSec
    seam.recordedChunks = [new ArrayBuffer(Math.round(durationSec * 32_000))]
    seam.recordStartPerf = performance.now() - durationSec * 1_000
    seam.cachedProbeResult = { editable: true, hwnd: '0x1', process: 'Editor', detail: 'editable' }
  }

  it.each([
    { name: 'AI is off', aiEnabled: false, minDurationSec: 3, durationSec: 4, aiProcessed: false, stopDisableAi: false },
    { name: 'the recording is below the minimum', aiEnabled: true, minDurationSec: 3, durationSec: 1, aiProcessed: false, stopDisableAi: true },
    { name: 'the recording is at the minimum', aiEnabled: true, minDurationSec: 3, durationSec: 3, aiProcessed: true, stopDisableAi: false },
    { name: 'the configured minimum exceeds the recording limit', aiEnabled: true, minDurationSec: MAX_RECORDING_SEC + 1, durationSec: MAX_RECORDING_SEC, aiProcessed: true, stopDisableAi: false },
    { name: 'the stored minimum is not a number', aiEnabled: true, minDurationSec: '10', durationSec: 1, aiProcessed: true, stopDisableAi: false },
  ])('$name: the thinking payload reflects whether this run is AI-processed', async ({
    aiEnabled,
    minDurationSec,
    durationSec,
    aiProcessed,
    stopDisableAi,
  }) => {
    harness.settings.set('aiEnabled', aiEnabled)
    harness.settings.set('aiMinDurationSec', minDurationSec)
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    const stop = await prepareStopPath(recorder, 401, durationSec)
    await testSeam(recorder).stopRecording()

    expect(stop).toHaveBeenCalledTimes(1)
    expect(stop.mock.calls[0]?.[0]?.disableAi).toBe(stopDisableAi ? true : undefined)
    expect(stop.mock.calls[0]?.[0]?.disableAiCause).toBe(stopDisableAi ? 'below_min_duration' : undefined)
    const payload = latestPayload('update_overlay_state')
    expect(payload?.state).toBe('thinking')
    if (aiProcessed) {
      expect(payload?.thinkingAi).toBe(true)
    } else {
      expect(payload).not.toHaveProperty('thinkingAi')
    }
  })

  it('keeps the start-frozen AI setting when the toggle changes mid-recording', async () => {
    harness.settings.set('aiEnabled', true)
    harness.settings.set('aiMinDurationSec', 0)
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    const stop = await prepareStopPath(recorder, 402, 3)

    harness.settings.set('aiEnabled', false)
    await recorder.refreshRuntimeSettings()
    await testSeam(recorder).stopRecording()

    expect(stop).toHaveBeenCalledTimes(1)
    expect(stop.mock.calls[0]?.[0]?.disableAi).toBeUndefined()
    const payload = latestPayload('update_overlay_state')
    expect(payload?.state).toBe('thinking')
    expect(payload?.thinkingAi).toBe(true)
  })

  it('freezes AI settings at the real start and keeps them through a mid-run change', async () => {
    configureRealPromptFixture()
    harness.settings.set('aiMinDurationSec', 0)
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    const { start } = await startRealRecording(recorder)

    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      disableAi: false,
      aiMinDurationSec: 0,
    }))

    harness.settings.set('aiEnabled', false)
    harness.settings.set('aiMinDurationSec', 10)
    await recorder.refreshRuntimeSettings()

    const provider = await switchProvider('cloud_api')
    const stop = vi.spyOn(provider, 'stop').mockReturnValue(true)
    const seam = testSeam(recorder)
    seam.audioSentSamples = 3 * 16_000
    seam.wallTimeAtStopSec = 3
    seam.recordedChunks = [new ArrayBuffer(3 * 32_000)]
    seam.recordStartPerf = performance.now() - 3_000
    seam.cachedProbeResult = { editable: true, hwnd: '0x1', process: 'Editor', detail: 'editable' }
    await seam.stopRecording()

    expect(stop).toHaveBeenCalledTimes(1)
    expect(stop.mock.calls[0]?.[0]?.disableAi).toBeUndefined()
    const payload = latestPayload('update_overlay_state')
    expect(payload?.state).toBe('thinking')
    expect(payload?.thinkingAi).toBe(true)
  })

  it('clamps the AI minimum duration to the recording limit at the real start', async () => {
    configureRealPromptFixture()
    harness.settings.set('aiMinDurationSec', MAX_RECORDING_SEC + 1)
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()

    const { start, runId } = await startRealRecording(recorder)

    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      aiMinDurationSec: MAX_RECORDING_SEC,
    }))
    await cancelRealRecording(recorder, runId)
  })

  it.each([
    { durationSec: 1, disableAi: true },
    { durationSec: 10, disableAi: undefined },
  ])('applies the start-frozen minimum on stop to a $durationSec s Server recording', async ({ durationSec, disableAi }) => {
    configureRealPromptFixture()
    harness.settings.set('aiMinDurationSec', 10)
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    const { provider, runId } = await startRealRecording(recorder, 'server', true)
    const stop = vi.spyOn(provider, 'stop').mockReturnValue(true)
    prepareRealStopPath(recorder, runId, durationSec)

    await testSeam(recorder).stopRecording()

    expect(stop).toHaveBeenCalledTimes(1)
    expect(stop.mock.calls[0]?.[0]?.disableAi).toBe(disableAi)
  })

  it.each([
    { name: 'server reports AI unavailable', providerAiExpected: false, aiProcessed: false },
    { name: 'server reports AI available', providerAiExpected: true, aiProcessed: true },
    { name: 'server capability is unknown', providerAiExpected: undefined, aiProcessed: true },
  ])('$name: the server run keeps the overlay gate consistent', async ({ providerAiExpected, aiProcessed }) => {
    configureRealPromptFixture()
    harness.settings.set('aiMinDurationSec', 0)
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    const recording = await startRealRecording(recorder, 'server', providerAiExpected)
    const stop = vi.spyOn(recording.provider, 'stop').mockReturnValue(true)
    prepareRealStopPath(recorder, recording.runId)

    await testSeam(recorder).stopRecording()

    expect(stop).toHaveBeenCalledTimes(1)
    expect(stop.mock.calls[0]?.[0]?.disableAi).toBeUndefined()
    const payload = latestPayload('update_overlay_state')
    expect(payload?.state).toBe('thinking')
    if (aiProcessed) {
      expect(payload?.thinkingAi).toBe(true)
    } else {
      expect(payload).not.toHaveProperty('thinkingAi')
    }
  })

  it.each([
    { name: 'server reports no AI', providerAiExpected: false, expectedToasts: [t('overlay.toastServerAiUnavailable')] },
    { name: 'AI is expected', providerAiExpected: true, expectedToasts: [] },
    { name: 'AI expectation is unknown', providerAiExpected: undefined, expectedToasts: [] },
  ])('$name: the server run shows the unavailable toast only for an affected run', async ({
    providerAiExpected,
    expectedToasts,
  }) => {
    configureRealPromptFixture()
    harness.settings.set('aiMinDurationSec', 0)
    harness.settings.set('dismissedNoticeIds', [])
    noteServerLlm(false)
    await flushMicrotasks()
    expect(getServerAiNoticeState()).toEqual({ serverLlm: false, dismissed: false })

    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    const recording = await startRealRecording(recorder, 'server', providerAiExpected)
    prepareRun(recorder, recording.runId)
    testSeam(recorder).cachedProbeResult = {
      editable: true,
      hwnd: '0x1',
      process: 'Editor',
      detail: 'editable',
    }
    callbacksFor(recorder).onFinal?.(makeFinal({ aiSource: 'server', aiStatus: 'unavailable' }))
    await waitForCompletedFinal(recorder)

    const toastTexts = overlayPayloads('present_overlay')
      .filter((payload) => payload.state === 'toast')
      .map((payload) => payload.toastText)
    expect(toastTexts).toEqual(expectedToasts)
  })

  it('keeps a local run blocking file admission after the provider switches to cloud until the run is canceled', async () => {
    const recorder = new RecorderOrchestrator()
    recorder.admission.setFileTranscriptionAdmissionReady(true)
    const { runId } = await startRealRecording(recorder, 'local')
    expect(recorder.getState()).toBe('recording')

    await switchProvider('cloud_api')
    expect(() => recorder.admission.reserveFileTranscription()).toThrow()

    await cancelRealRecording(recorder, runId)
    expect(recorder.getState()).toBe('idle')
    expect(() => recorder.admission.reserveFileTranscription()).not.toThrow()
  })

  it('lets a file use the local engine while a cloud run goes on after a switch to local', async () => {
    const recorder = new RecorderOrchestrator()
    await startRealRecording(recorder, 'cloud_api')
    expect(recorder.getState()).toBe('recording')

    await switchProvider('local')

    expect(() => recorder.admission.reserveFileTranscription()).not.toThrow()
  })

  it('freezes the provider AI expectation after server start', async () => {
    configureRealPromptFixture()
    harness.settings.set('aiMinDurationSec', 0)
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    const recording = await startRealRecording(recorder, 'server', false)
    const stop = vi.spyOn(recording.provider, 'stop').mockReturnValue(true)
    recording.runAiExpected?.mockReturnValue(true)
    prepareRealStopPath(recorder, recording.runId)

    await testSeam(recorder).stopRecording()

    expect(recording.runAiExpected).toHaveBeenCalledTimes(1)
    expect(recording.runAiExpected!.mock.invocationCallOrder[0]).toBeGreaterThan(recording.start.mock.invocationCallOrder[0])
    const firstPayload = latestPayload('update_overlay_state')
    expect(firstPayload?.state).toBe('thinking')
    expect(firstPayload).not.toHaveProperty('thinkingAi')

    const callbacks = callbacksFor(recorder)
    callbacks.onASR?.({ text: 'recognized words', asrMs: 12, durationSec: 1 })
    callbacks.onDone?.()
    expect(recorder.getState()).toBe('idle')

    const secondRecording = await startRealRecording(recorder, 'server', true)
    expect(secondRecording.provider).toBe(recording.provider)
    expect(secondRecording.runId).not.toBe(recording.runId)
    prepareRealStopPath(recorder, secondRecording.runId)
    stop.mockClear()

    await testSeam(recorder).stopRecording()

    expect(stop).toHaveBeenCalledTimes(1)
    const secondPayload = latestPayload('update_overlay_state')
    expect(secondPayload?.state).toBe('thinking')
    expect(secondPayload?.thinkingAi).toBe(true)
  })
})

describe('exclusive system-audio ownership', () => {
  it.each([
    { name: 'startRecordingLock', busy: (seam: RecorderTestSeam) => { seam.startRecordingLock = true } },
    { name: 'activeRunId', busy: (seam: RecorderTestSeam) => { seam.activeRunId = 81 } },
    { name: 'finalizingLateRunId', busy: (seam: RecorderTestSeam) => { seam.finalizingLateRunId = 82 } },
    {
      name: 'timedOutProcessingContext',
      busy: (seam: RecorderTestSeam) => {
        seam.timedOutProcessingContext = {
          runId: 83,
          intent: 'dictate',
          timedOutAt: 0,
          workMode: 'cloud_api',
          audioDurationSec: 0,
          wallTimeSec: 0,
          suppressLateFinalInsertion: false,
          promptResolution: null,
          appContext: null,
          audioChunks: [],
          probeResult: null,
          probeReady: Promise.resolve(null),
        }
      },
    },
  ])('refuses subtitle acquisition while an idle recorder still owns $name', async ({ busy }) => {
    const recorder = new RecorderOrchestrator()
    busy(testSeam(recorder))
    await expect(acquireSubtitles(recorder)).rejects.toThrow(en['systemAudio.busy'])
    expect(harness.invoke.mock.calls.some(([command]) => command === 'hide_overlay')).toBe(false)
  })

  it('clears an idle card and blocks microphone start and cleanup toasts while subtitles own the overlay', async () => {
    vi.stubGlobal('document', { activeElement: null, documentElement: { lang: '' } })
    vi.stubGlobal('HTMLElement', class {})
    const recorder = new RecorderOrchestrator()
    testSeam(recorder).cachedPresets = [{ id: 'intent', name: 'Intent', systemPrompt: '', builtin: true }]
    const overlay = testSeam(recorder).overlayService
    overlay.showFailure({ cardToken: 84, failureTitle: 'Failed', failureDetail: 'Cause', failureRecovery: 'none' })
    await acquireSubtitles(recorder)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toEqual([['hide_overlay']])
    const provider = await switchProvider('cloud_api')
    await provider.connect({})
    harness.invoke.mockClear()
    recorder.showAiEnabledToast(true)
    await testSeam(recorder).startRecording()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(harness.startCapture).not.toHaveBeenCalled()
    expect(overlayPayloads('present_overlay')).toEqual([])
    expect(harness.invoke.mock.calls.some(([command]) => command === 'hide_overlay')).toBe(false)
    expect(testSeam(recorder).activeFallbackToken).toBe(0)
    recorder.cleanup()
  })

  it('switches the preset without a hint while subtitles own the overlay', async () => {
    const recorder = await createInitializedRecorder()
    testSeam(recorder).cachedPresets = [{ id: 'new', name: 'New', systemPrompt: '', builtin: false }]
    await acquireSubtitles(recorder)
    harness.invoke.mockClear()

    harness.listeners.get('switch-preset')?.({ payload: { presetId: 'new' } })
    await flushMicrotasks()

    expect(recorder.settings.current.activePresetId).toBe('new')
    expect(overlayPayloads('present_overlay')).toEqual([])
  })

  it('keeps the local engine busy while a canceled recording is still stopping its capture', async () => {
    const recorder = new RecorderOrchestrator()
    recorder.admission.setFileTranscriptionAdmissionReady(true)
    const { runId } = await startRealRecording(recorder, 'local')
    const captureStopped = deferred<void>()
    harness.stopCapture.mockReturnValueOnce(captureStopped.promise)
    const canceling = cancelRealRecording(recorder, runId)

    expect(() => recorder.admission.reserveFileTranscription()).toThrow(t('filesBusy'))
    await expect(acquireSubtitles(recorder)).rejects.toThrow(t('systemAudio.busy'))

    captureStopped.resolve()
    await canceling
    expect(() => recorder.admission.reserveFileTranscription()).not.toThrow()
  })

  it('owns the overlay before the native hide starts', async () => {
    const recorder = new RecorderOrchestrator()
    const hidden = deferred<number>()
    harness.invoke.mockImplementation((command: string) => (
      command === 'hide_overlay' ? hidden.promise : Promise.resolve(1)
    ))

    const acquiring = recorder.acquireSystemAudio(getProvider().mode)
    expect(testSeam(recorder).subtitleModeActive).toBe(true)

    hidden.resolve(1)
    await acquiring
  })

  it.each([
    { event: 'ptt-down', name: 'down' },
    { event: 'ptt-up', name: 'up' },
    { event: 'toggle-hands-free', name: 'hands_free' },
  ])('$event is delivered normally and ignored during subtitle ownership', async ({ event, name }) => {
    const recorder = new RecorderOrchestrator()
    const provider = await switchProvider('cloud_api')
    vi.spyOn(provider, 'isReady').mockReturnValue(true)
    vi.spyOn(provider, 'connect').mockResolvedValue(undefined)
    await recorder.init()
    recorder.hotkeys.setSuppressed(true)
    const payload = {
      source: 'test',
      keycode: 91,
      rawcode: 91,
      altKey: true,
      ctrlKey: false,
      shiftKey: true,
      reason: 'test event',
      pttSetting: 'alt+space',
      timestamp: 123,
    }
    const dispatch = () => harness.listeners.get(event)?.({ payload })

    expect(harness.listeners.has(event)).toBe(true)
    harness.runtimeEvents.mockClear()
    expect(dispatch()).toBeUndefined()
    expect(harness.runtimeEvents).toHaveBeenCalledWith(
      'info',
      'ptt',
      `event:${name}`,
      expect.objectContaining({
        source: payload.source,
        keycode: payload.keycode,
        rawcode: payload.rawcode,
        reason: payload.reason,
        pttSetting: payload.pttSetting,
        timestamp: payload.timestamp,
        modifiers: { alt: true, ctrl: false, shift: true },
        recorderState: 'idle',
      }),
    )

    await acquireSubtitles(recorder)
    harness.runtimeEvents.mockClear()
    expect(dispatch()).toBeUndefined()
    expect(harness.runtimeEvents).not.toHaveBeenCalled()

    await recorder.releaseSystemAudio()
    harness.runtimeEvents.mockClear()
    expect(dispatch()).toBeUndefined()
    expect(harness.runtimeEvents).toHaveBeenCalledWith(
      'info',
      'ptt',
      `event:${name}`,
      expect.objectContaining({ source: payload.source, keycode: payload.keycode }),
    )
    recorder.cleanup()
  })

  it('ends subtitle ownership even when the dictation provider cannot reconnect', async () => {
    const recorder = new RecorderOrchestrator()
    await acquireSubtitles(recorder)
    const provider = await switchProvider('cloud_api')
    vi.spyOn(provider, 'connect').mockRejectedValue(new Error('server unreachable'))

    await expect(recorder.releaseSystemAudio()).resolves.toBeUndefined()

    expect(testSeam(recorder).subtitleModeActive).toBe(false)
    expect(harness.runtimeEvents.mock.calls.some(([level, , message]) =>
      level === 'warn' && String(message).includes('reconnect after subtitles failed'))).toBe(true)
    recorder.cleanup()
  })

  it('keeps subtitle ownership until settings refresh and reconnect have completed', async () => {
    const recorder = new RecorderOrchestrator()
    const pendingRefresh = deferred<string>()
    harness.settings.set('selectedMic', pendingRefresh.promise)
    await recorder.acquireSystemAudio(getProvider().mode)
    const provider = await switchProvider('cloud_api')
    const connect = vi.spyOn(provider, 'connect').mockResolvedValue(undefined)

    const staleRelease = recorder.releaseSystemAudio()
    await flushMicrotasks()
    await expect(recorder.acquireSystemAudio(getProvider().mode)).rejects.toThrow(t('systemAudio.busy'))
    expect(connect).not.toHaveBeenCalled()

    pendingRefresh.resolve('previous-device')
    await staleRelease

    expect(connect).toHaveBeenCalledTimes(1)
    expect(testSeam(recorder).cachedMicId).toBe('previous-device')
    await recorder.acquireSystemAudio(getProvider().mode)
    harness.settings.set('selectedMic', 'device-1')
    await recorder.releaseSystemAudio()
    expect(testSeam(recorder).cachedMicId).toBe('device-1')
    recorder.cleanup()
  })

  it('blocks a new subtitle acquire while dictation reconnect is still pending', async () => {
    const recorder = new RecorderOrchestrator()
    await recorder.acquireSystemAudio(getProvider().mode)
    const provider = await switchProvider('cloud_api')
    const reconnect = deferred<void>()
    vi.spyOn(provider, 'connect').mockReturnValue(reconnect.promise)
    const releasing = recorder.releaseSystemAudio()
    await flushMicrotasks()
    try {
      await expect(recorder.acquireSystemAudio(getProvider().mode)).rejects.toThrow(t('systemAudio.busy'))
    } finally {
      reconnect.resolve()
      await releasing
      recorder.cleanup()
    }
  })

  it('releases ownership after a failed refresh and retries dictation without admitting overlap', async () => {
    const recorder = new RecorderOrchestrator()
    const pendingRefresh = deferred<string>()
    harness.settings.set('selectedMic', pendingRefresh.promise)
    await recorder.acquireSystemAudio(getProvider().mode)
    const provider = await switchProvider('cloud_api')
    const connect = vi.spyOn(provider, 'connect').mockResolvedValue(undefined)
    vi.spyOn(provider, 'isReady').mockReturnValue(false)

    const staleRelease = recorder.releaseSystemAudio()
    await flushMicrotasks()
    await expect(recorder.acquireSystemAudio(getProvider().mode)).rejects.toThrow(t('systemAudio.busy'))
    expect(connect).not.toHaveBeenCalled()

    harness.runtimeEvents.mockClear()
    pendingRefresh.reject(new Error('stale settings refresh failed'))
    await staleRelease
    await flushMicrotasks()

    expect(connect).toHaveBeenCalledTimes(1)
    expect(harness.runtimeEvents.mock.calls.some(([, , message]) =>
      String(message).includes('reconnect after subtitles failed'))).toBe(true)
    expect(testSeam(recorder).subtitleModeActive).toBe(false)
    recorder.cleanup()
  })

  it('reconnects dictation once after a normal subtitle release and ignores duplicate releases', async () => {
    const recorder = new RecorderOrchestrator()
    await recorder.acquireSystemAudio(getProvider().mode)
    const provider = await switchProvider('cloud_api')
    const connect = vi.spyOn(provider, 'connect').mockResolvedValue(undefined)

    await recorder.releaseSystemAudio()
    await recorder.releaseSystemAudio()

    expect(connect).toHaveBeenCalledTimes(1)
    recorder.cleanup()
  })
})

describe('recorder start lock recovery', () => {
  it('releases the start lock after a preparation error and starts on the next press', async () => {
    const recorder = await createRecorderWithProfile(CLEARED_PROFILE)

    harness.promptPresets = [{
      id: 'intent',
      name: 'Intent',
      builtin: true,
    } as unknown as PromptPreset]
    await recorder.refreshRuntimeSettings()

    await expect(startRealRecording(recorder)).resolves.toBeDefined()
    expect(recorder.getState()).toBe('idle')
    expect(testSeam(recorder).startRecordingLock).toBe(false)
    expect(testSeam(recorder).activeRunId).toBe(0)
    expect(latestPayload('present_overlay')).toMatchObject({ state: 'error' })

    configureRealPromptFixture()
    await recorder.refreshRuntimeSettings()
    await startRealRecording(recorder)
    expect(recorder.getState()).toBe('recording')
  })
})

const SAVED_AUDIO_PATH = 'history/recording.wav'
const PROVIDER_FAILURE_MESSAGE = 'sayit_error:provider_insufficient_balance:HTTP 402 {"message":"private vendor response"}'
const EMPTY_ASR_MS = 37

interface HistoryPath {
  name: string
  runId: number
  /** Revocable writes are removed when Esc cancels the processing run while they are in flight. */
  revocable: boolean
  /** Puts a fresh recorder into the state in which the path's terminal event can occur. */
  arm: (recorder: RecorderOrchestrator, runId: number) => Promise<void>
  /** Delivers the terminal event (or lets the timer run) that makes the path write its record. */
  fire: (recorder: RecorderOrchestrator) => Promise<void>
  expectedRecord: Record<string, unknown>
  writeFailedWarning: string
  audioSaveFailedWarning: string
}

async function enterProcessing(recorder: RecorderOrchestrator, runId: number) {
  const provider = await switchProvider('cloud_api')
  vi.spyOn(provider, 'stop').mockReturnValue(true)
  prepareRun(recorder, runId, 1, 'recording')
  const seam = testSeam(recorder)
  seam.recordStartPerf = performance.now() - 1_000
  seam.cachedProbeResult = { editable: true, hwnd: '0x1', process: 'Editor', detail: 'editable' }
  await seam.stopRecording()
  expect(recorder.getState()).toBe('processing')
}

const HISTORY_PATHS: HistoryPath[] = [
  {
    name: 'provider error',
    runId: 301,
    revocable: false,
    arm: enterProcessing,
    fire: async (recorder) => {
      callbacksFor(recorder).onError?.(PROVIDER_FAILURE_MESSAGE)
    },
    expectedRecord: {
      asrText: '',
      llmText: '',
      charCount: 0,
      isEmpty: true,
      audioDurationSec: 1,
      workMode: 'cloud_api',
      failReason: describeProviderError(PROVIDER_FAILURE_MESSAGE).detail,
      failReasonCode: 'provider_insufficient_balance',
      audioFilePath: SAVED_AUDIO_PATH,
    },
    writeFailedWarning: 'Failed to write recognition failure to history',
    audioSaveFailedWarning: 'Failed to save audio for recognition failure',
  },
  {
    name: 'empty ASR result',
    runId: 302,
    revocable: true,
    arm: enterProcessing,
    fire: async (recorder) => {
      callbacksFor(recorder).onASR?.({ text: '', asrMs: EMPTY_ASR_MS, durationSec: 1 })
    },
    expectedRecord: {
      asrText: '',
      llmText: '',
      asrMs: EMPTY_ASR_MS,
      llmMs: 0,
      charCount: 0,
      isEmpty: true,
      audioDurationSec: 1,
      asrDurationSec: 1,
      workMode: 'cloud_api',
      failReason: en['recorder.noTranscript'],
      failReasonCode: 'no_transcript',
      audioFilePath: SAVED_AUDIO_PATH,
    },
    writeFailedWarning: 'Failed to write empty result to history',
    audioSaveFailedWarning: 'Failed to save audio for empty result',
  },
  {
    name: 'processing timeout',
    runId: 303,
    revocable: false,
    arm: async (recorder, runId) => {
      await enterTimeoutGrace(recorder, runId)
    },
    fire: async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    },
    expectedRecord: {
      asrText: '',
      llmText: '',
      charCount: 0,
      isEmpty: true,
      audioDurationSec: 1,
      failReason: en['recorder.processingTimeoutTitle'],
      failReasonCode: 'processing_timeout',
      audioFilePath: SAVED_AUDIO_PATH,
    },
    writeFailedWarning: 'Failed to write timeout recovery history entry',
    audioSaveFailedWarning: 'Failed to save audio for timeout recovery',
  },
  {
    name: 'final result',
    runId: 304,
    revocable: true,
    arm: enterProcessing,
    fire: async (recorder) => {
      callbacksFor(recorder).onFinal?.(makeFinal())
    },
    expectedRecord: {
      asrText: 'recognized words',
      llmText: 'recognized words',
      charCount: 'recognized words'.length,
      isEmpty: false,
      audioDurationSec: 1,
      audioFilePath: SAVED_AUDIO_PATH,
    },
    writeFailedWarning: 'Failed to write history entry',
    audioSaveFailedWarning: 'Failed to save audio file',
  },
]

/** Lets the fire-and-forget History write chains run to completion under fake timers. */
async function settleHistoryWrites() {
  await flushMicrotasks()
}

async function runHistoryPath(path: HistoryPath, recorder = new RecorderOrchestrator()) {
  await path.arm(recorder, path.runId)
  await path.fire(recorder)
  await settleHistoryWrites()
  return recorder
}

function writtenRecords() {
  return harness.addHistory.mock.calls.map(([record]) => record as Record<string, unknown>)
}

function historyUpdatedEmits() {
  return harness.emit.mock.calls.filter(([event]) => event === 'history-updated').length
}

function deletedAudioFiles() {
  return harness.invoke.mock.calls
    .filter(([command]) => command === 'delete_audio_file')
    .map(([, args]) => (args as { filePath: string }).filePath)
}

/** In-memory History: a record exists from the moment its (optionally gated) write resolves. */
function installHistoryStorage(gates: { saveAudio?: Promise<void>; addHistory?: Promise<void> } = {}) {
  const records = new Map<string, Record<string, unknown>>()
  const audioFiles = new Set<string>()
  harness.saveRecordingAudio.mockImplementation(async () => {
    await gates.saveAudio
    audioFiles.add(SAVED_AUDIO_PATH)
    return SAVED_AUDIO_PATH
  })
  harness.addHistory.mockImplementation(async (record: Record<string, unknown>) => {
    await gates.addHistory
    records.set(record.id as string, record)
  })
  harness.deleteHistory.mockImplementation(async (id: string) => {
    records.delete(id)
  })
  const defaultInvoke = harness.invoke.getMockImplementation()
  harness.invoke.mockImplementation(async (command: string, args?: unknown) => {
    if (command === 'delete_audio_file') {
      audioFiles.delete((args as { filePath: string }).filePath)
      return undefined
    }
    return defaultInvoke?.(command, args)
  })
  return { records, audioFiles }
}

function pressEscapeDuringProcessing(token: number) {
  const listener = harness.listeners.get('escape-action')
  expect(listener).toBeTypeOf('function')
  listener?.({ payload: { mode: 'cancel_processing', token } })
}

function pressEscapeWhileRecording(token: number) {
  const listener = harness.listeners.get('escape-action')
  expect(listener).toBeTypeOf('function')
  listener?.({ payload: { mode: 'cancel_recording', token } })
}

describe('History writes', () => {
  describe.each(HISTORY_PATHS)('$name', (path) => {
    it('writes one record with the path fields and announces it', async () => {
      await runHistoryPath(path)

      const records = writtenRecords()
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject(path.expectedRecord)
      expect(records[0]?.id).toEqual(expect.any(String))
      expect(records[0]?.timestamp).toEqual(expect.any(Number))
      expect(harness.saveRecordingAudio).toHaveBeenCalledTimes(1)
      expect(historyUpdatedEmits()).toBe(1)
      expect(harness.deleteHistory).not.toHaveBeenCalled()
      expect(deletedAudioFiles()).toEqual([])
    })

    it('writes nothing and saves no audio when History is disabled', async () => {
      harness.settings.set('historyEnabled', false)

      await runHistoryPath(path)

      expect(harness.addHistory).not.toHaveBeenCalled()
      expect(harness.saveRecordingAudio).not.toHaveBeenCalled()
      expect(historyUpdatedEmits()).toBe(0)
    })

    it('writes the record without audio when audio retention is disabled', async () => {
      harness.settings.set('audioRetentionEnabled', false)

      await runHistoryPath(path)

      const records = writtenRecords()
      expect(records).toHaveLength(1)
      expect(records[0]?.audioFilePath).toBeUndefined()
      expect(harness.saveRecordingAudio).not.toHaveBeenCalled()
      expect(historyUpdatedEmits()).toBe(1)
    })

    it('writes the record without audio and logs when the audio save fails', async () => {
      harness.saveRecordingAudio.mockRejectedValue(new Error('disk unavailable'))

      await runHistoryPath(path)

      const records = writtenRecords()
      expect(records).toHaveLength(1)
      expect(records[0]?.audioFilePath).toBeUndefined()
      expect(harness.runtimeEvents).toHaveBeenCalledWith(
        'warn',
        'recorder',
        path.audioSaveFailedWarning,
        expect.objectContaining({ error: expect.stringContaining('disk unavailable') }),
      )
      expect(historyUpdatedEmits()).toBe(1)
    })

    it('removes the saved audio and the record id and logs when the write fails', async () => {
      harness.addHistory.mockRejectedValue(new Error('history unavailable'))

      await runHistoryPath(path)

      const records = writtenRecords()
      expect(records).toHaveLength(1)
      expect(deletedAudioFiles()).toContain(SAVED_AUDIO_PATH)
      expect(harness.deleteHistory).toHaveBeenCalledWith(records[0]?.id)
      expect(harness.runtimeEvents).toHaveBeenCalledWith(
        'warn',
        'recorder',
        path.writeFailedWarning,
        expect.objectContaining({ error: expect.stringContaining('history unavailable') }),
      )
      // Only the cleanup announces itself: its deleteHistory succeeded, the failed write did not.
      expect(historyUpdatedEmits()).toBe(1)
    })
  })

  describe('processing timeout record', () => {
    const timeoutPath = HISTORY_PATHS.find((path) => path.name === 'processing timeout') as HistoryPath

    it('shows the timeout title as its reason in History', async () => {
      await runHistoryPath(timeoutPath)

      const [record] = writtenRecords()
      expect(historyFailureReasonDisplay(record as Parameters<typeof historyFailureReasonDisplay>[0]))
        .toBe(en['recorder.processingTimeoutTitle'])
    })

    it('keeps the work mode of the timed-out run when the provider mode changes during the grace period', async () => {
      const recorder = new RecorderOrchestrator()
      await enterTimeoutGrace(recorder, timeoutPath.runId)
      try {
        expect((await switchProvider('local')).mode).toBe('local')

        await timeoutPath.fire(recorder)
        await settleHistoryWrites()

        expect(writtenRecords()).toHaveLength(1)
        expect(writtenRecords()[0]).toMatchObject({ workMode: 'cloud_api' })
      } finally {
        await switchProvider('cloud_api')
      }
    })

    it('still finishes the run without a recovery hint when the record metadata cannot be built', async () => {
      const recorder = new RecorderOrchestrator()
      await enterTimeoutGrace(recorder, timeoutPath.runId)
      const context = testSeam(recorder).timedOutProcessingContext
      expect(context).not.toBeNull()
      // Building the metadata reads promptResolution.preset.id, so this snapshot makes it throw.
      if (context) context.promptResolution = {} as PromptResolution

      await timeoutPath.fire(recorder)
      await settleHistoryWrites()

      expect(harness.addHistory).not.toHaveBeenCalled()
      expect(harness.saveRecordingAudio).not.toHaveBeenCalled()
      expect(harness.runtimeEvents).toHaveBeenCalledWith(
        'warn',
        'recorder',
        'Failed to write timeout recovery history entry',
        expect.objectContaining({ error: expect.any(String) }),
      )
      expect(latestPayload('update_overlay_state')).toMatchObject({
        state: 'failure',
        failureRecovery: 'none',
        cardToken: timeoutPath.runId,
      })
      expect(recorder.getState()).toBe('idle')
      expect(testSeam(recorder).activeRunId).toBe(0)
    })

    it('upgrades the failure card to History retry and logs the save', async () => {
      await runHistoryPath(timeoutPath)

      expect(latestPayload('update_overlay_state')).toMatchObject({
        state: 'failure',
        failureTitle: en['recorder.processingTimeoutTitle'],
        failureRecovery: 'history',
        cardToken: timeoutPath.runId,
      })
      expect(harness.runtimeEvents).toHaveBeenCalledWith(
        'info',
        'recorder',
        'Timed-out recording saved to history for retry',
        expect.objectContaining({ audioSec: 1, trigger: 'grace_expired' }),
      )
    })
  })

  describe('processing timeout record when a new recording starts during the grace period', () => {
    async function startNewRecording(recorder: RecorderOrchestrator) {
      testSeam(recorder).cachedPresets = [{ id: 'intent', name: 'Intent', systemPrompt: '', builtin: true }]
      return startRealRecording(recorder)
    }

    it('saves the timeout record once, when the new recording starts', async () => {
      const recorder = new RecorderOrchestrator()
      await enterTimeoutGrace(recorder, 320)

      const next = await startNewRecording(recorder)
      expect(testSeam(recorder).timedOutProcessingContext).toBeNull()
      await settleHistoryWrites()

      expect(next.runId).not.toBe(320)
      expect(recorder.getState()).toBe('recording')
      expect(writtenRecords()).toHaveLength(1)
      expect(writtenRecords()[0]).toMatchObject({
        isEmpty: true,
        failReasonCode: 'processing_timeout',
        audioFilePath: SAVED_AUDIO_PATH,
      })
      expect(historyUpdatedEmits()).toBe(1)
      expect(harness.runtimeEvents).toHaveBeenCalledWith(
        'info',
        'recorder',
        'Timed-out recording saved to history for retry',
        expect.objectContaining({ audioSec: 1, trigger: 'new_recording' }),
      )

      await vi.advanceTimersByTimeAsync(15_000)
      await settleHistoryWrites()

      expect(writtenRecords()).toHaveLength(1)
      expect(harness.saveRecordingAudio).toHaveBeenCalledTimes(1)
      expect(recorder.getState()).toBe('recording')
      expect(testSeam(recorder).activeRunId).toBe(next.runId)
      expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
      expect(overlayPayloads('update_overlay_state').some((payload) => payload.cardToken === 320)).toBe(false)
    })

    it('does not make the new recording wait for the timeout record to be saved', async () => {
      const saveAudio = deferred<void>()
      const storage = installHistoryStorage({ saveAudio: saveAudio.promise })
      const recorder = new RecorderOrchestrator()
      await enterTimeoutGrace(recorder, 321)

      const next = await startNewRecording(recorder)
      await settleHistoryWrites()
      const seam = testSeam(recorder)
      const nextRunAiConfig = seam.activeRunAiConfig
      const nextStartPerf = seam.recordStartPerf

      expect(recorder.getState()).toBe('recording')
      expect(nextRunAiConfig).not.toBeNull()
      expect(nextStartPerf).toBeGreaterThan(0)
      expect(harness.saveRecordingAudio).toHaveBeenCalledTimes(1)
      expect(storage.records.size).toBe(0)

      saveAudio.resolve()
      await settleHistoryWrites()

      expect(storage.records.size).toBe(1)
      expect(recorder.getState()).toBe('recording')
      expect(testSeam(recorder).activeRunId).toBe(next.runId)
      expect(testSeam(recorder).activeRunAiConfig).toBe(nextRunAiConfig)
      expect(testSeam(recorder).recordStartPerf).toBe(nextStartPerf)
    })

    it('cancels the old provider session before the new recording starts', async () => {
      const recorder = new RecorderOrchestrator()
      await enterTimeoutGrace(recorder, 323)
      const provider = await switchProvider('cloud_api')
      const cancel = vi.spyOn(provider, 'cancel')

      const next = await startNewRecording(recorder)
      await settleHistoryWrites()

      expect(cancel).toHaveBeenCalledTimes(1)
      expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(next.start.mock.invocationCallOrder[0])
    })
  })

  it('keeps the new run config when the old grace write finishes after a new start', async () => {
    const saveAudio = deferred<void>()
    const storage = installHistoryStorage({ saveAudio: saveAudio.promise })
    const recorder = new RecorderOrchestrator()
    await enterTimeoutGrace(recorder, 322)
    await vi.advanceTimersByTimeAsync(15_000)

    testSeam(recorder).cachedPresets = [{ id: 'intent', name: 'Intent', systemPrompt: '', builtin: true }]
    const next = await startRealRecording(recorder)
    await settleHistoryWrites()
    const seam = testSeam(recorder)
    const nextRunAiConfig = seam.activeRunAiConfig
    const nextStartPerf = seam.recordStartPerf
    expect(recorder.getState()).toBe('recording')
    expect(nextRunAiConfig).not.toBeNull()
    expect(nextStartPerf).toBeGreaterThan(0)
    expect(storage.records.size).toBe(0)

    saveAudio.resolve()
    await settleHistoryWrites()

    expect(storage.records.size).toBe(1)
    expect(recorder.getState()).toBe('recording')
    expect(testSeam(recorder).activeRunId).toBe(next.runId)
    expect(testSeam(recorder).activeRunAiConfig).toBe(nextRunAiConfig)
    expect(testSeam(recorder).recordStartPerf).toBe(nextStartPerf)
    await cancelRealRecording(recorder, next.runId)
  })

  describe('final result work mode', () => {
    async function lateFinalRecord(switchModeDuringGrace: boolean) {
      harness.addHistory.mockClear()
      const recorder = new RecorderOrchestrator()
      const callbacks = await enterTimeoutGrace(recorder, 340)
      try {
        if (switchModeDuringGrace) await switchProvider('local')
        callbacks.onFinal?.(makeFinal({ asrEngine: 'openai_transcribe', asrModel: 'gpt-4o-transcribe' }))
        await settleHistoryWrites()
      } finally {
        await switchProvider('cloud_api')
      }
      expect(writtenRecords()).toHaveLength(1)
      return writtenRecords()[0]
    }

    it('keeps the work mode and provider names of the run when a late final arrives after a mode switch', async () => {
      harness.settings.set('cloudAi.provider', 'openrouter')
      harness.settings.set('cloudAi.model', 'model-x')

      const control = await lateFinalRecord(false)
      const switched = await lateFinalRecord(true)

      expect(control).toMatchObject({
        workMode: 'cloud_api',
        asrProvider: 'gpt-4o-transcribe',
        aiProvider: 'openrouter',
        aiModel: 'model-x',
      })
      expect(switched).toMatchObject({
        workMode: 'cloud_api',
        asrProvider: control?.asrProvider,
        aiProvider: control?.aiProvider,
        aiModel: control?.aiModel,
      })
    })

    it('records usage under the run\'s own work mode after a mode switch', async () => {
      const recorder = new RecorderOrchestrator()
      const callbacks = await enterTimeoutGrace(recorder, 812)
      try {
        await switchProvider('local')
        callbacks.onFinal?.(makeFinal())
        await settleHistoryWrites()
      } finally {
        await switchProvider('cloud_api')
      }

      expect(harness.recordUsage).toHaveBeenCalledTimes(1)
      expect(harness.recordUsage).toHaveBeenCalledWith(expect.objectContaining({
        workMode: 'cloud_api',
      }))
    })
  })

  describe('failed recording guard', () => {
    it.each([
      { name: 'is shorter than 0.5 s', audioSec: 0.4, withChunks: true },
      { name: 'has no audio chunks', audioSec: 1, withChunks: false },
    ])('writes no record when the failed recording $name', async ({ audioSec, withChunks }) => {
      const recorder = new RecorderOrchestrator()
      prepareRun(recorder, 310, audioSec)
      if (!withChunks) testSeam(recorder).recordedChunks = []

      callbacksFor(recorder).onError?.(PROVIDER_FAILURE_MESSAGE)
      await settleHistoryWrites()

      expect(harness.addHistory).not.toHaveBeenCalled()
      expect(harness.saveRecordingAudio).not.toHaveBeenCalled()
      expect(historyUpdatedEmits()).toBe(0)
    })
  })

  it.each([
    {
      name: 'a provider error',
      runId: 330,
      fail: (callbacks: TranscriptionCallbacks) => callbacks.onError?.(PROVIDER_FAILURE_MESSAGE),
    },
    {
      name: 'a session that ended without a result',
      runId: 331,
      fail: (callbacks: TranscriptionCallbacks) => callbacks.onDone?.(),
    },
  ])('shows a card and writes a record after $name at exactly 0.5 s', async ({ runId, fail }) => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, runId, 0.5)

    fail(callbacksFor(recorder))
    await settleHistoryWrites()

    expect(overlayPayloads('present_overlay')).toContainEqual(
      expect.objectContaining({ state: 'failure', cardToken: runId }),
    )
    expect(writtenRecords()).toHaveLength(1)
    expect(writtenRecords()[0]).toMatchObject({ audioDurationSec: 0.5 })
  })

  it('records a session that ended without a result under its own reason and without a code', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 332)

    callbacksFor(recorder).onDone?.()
    await settleHistoryWrites()

    expect(writtenRecords()).toHaveLength(1)
    const [record] = writtenRecords()
    expect(record?.failReason).toBe(en['recorder.protocolIncompleteDetail'])
    expect(record?.failReasonCode).toBeUndefined()
  })

  it('offers no History retry for a session without a result when its audio is not kept', async () => {
    harness.settings.set('audioRetentionEnabled', false)
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 333)

    callbacksFor(recorder).onDone?.()
    await settleHistoryWrites()

    expect(writtenRecords()).toHaveLength(1)
    expect(latestPayload('update_overlay_state')).toMatchObject({
      state: 'failure',
      failureRecovery: 'none',
      cardToken: 333,
    })
  })

  it('logs the recording measurements with the no-speech warning', async () => {
    await switchProvider('cloud_api')
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 334, 1.26)
    testSeam(recorder).recordedChunks = [new ArrayBuffer(4), new ArrayBuffer(4)]

    callbacksFor(recorder).onASR?.({ text: '', asrMs: EMPTY_ASR_MS, durationSec: 1 })
    await settleHistoryWrites()

    expect(harness.runtimeEvents).toHaveBeenCalledWith('warn', 'recorder', 'Showing no-speech warning', {
      reason: 'asr_empty',
      mode: 'cloud_api',
      audioSec: 1.3,
      asrMs: EMPTY_ASR_MS,
      audioChunks: 2,
      runId: 334,
    })
  })

  it('logs the no-speech warning under the run\'s own work mode after a mode switch', async () => {
    const addHistory = deferred<void>()
    installHistoryStorage({ addHistory: addHistory.promise })
    await switchProvider('cloud_api')
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 335)
    const warnings = () => harness.runtimeEvents.mock.calls.filter(
      ([, , message]) => message === 'Showing no-speech warning',
    )
    try {
      callbacksFor(recorder).onASR?.({ text: '', asrMs: EMPTY_ASR_MS, durationSec: 1 })
      await settleHistoryWrites()
      expect(warnings()).toHaveLength(0)
      expect((await switchProvider('local')).mode).toBe('local')
      addHistory.resolve()
      await settleHistoryWrites()

      expect(warnings()).toHaveLength(1)
      expect(harness.runtimeEvents).toHaveBeenCalledWith(
        'warn',
        'recorder',
        'Showing no-speech warning',
        expect.objectContaining({ mode: 'cloud_api' }),
      )
    } finally {
      await switchProvider('cloud_api')
    }
  })

  describe.each(HISTORY_PATHS.filter((path) => path.revocable))('$name canceled with Esc', (path) => {
    it('leaves no record and no audio file when Esc arrives while the audio is being saved', async () => {
      const saveAudio = deferred<void>()
      const storage = installHistoryStorage({ saveAudio: saveAudio.promise })
      const recorder = await createInitializedRecorder()
      await path.arm(recorder, path.runId)
      await path.fire(recorder)
      await settleHistoryWrites()
      expect(harness.saveRecordingAudio).toHaveBeenCalledTimes(1)

      pressEscapeDuringProcessing(path.runId)
      expect(recorder.getState()).toBe('idle')
      saveAudio.resolve()
      await settleHistoryWrites()

      // The canceled run's record is never written, not written and then removed.
      expect(harness.addHistory).not.toHaveBeenCalled()
      expect(deletedAudioFiles()).toContain(SAVED_AUDIO_PATH)
      expect(storage.audioFiles.size).toBe(0)
      expect(storage.records.size).toBe(0)
      expect(harness.invoke.mock.calls.some(([command]) => command === 'paste_text')).toBe(false)
    })

    it('removes the record and the audio file when Esc arrives while the record is being written', async () => {
      const addHistory = deferred<void>()
      const storage = installHistoryStorage({ addHistory: addHistory.promise })
      const recorder = await createInitializedRecorder()
      await path.arm(recorder, path.runId)
      await path.fire(recorder)
      await settleHistoryWrites()
      expect(harness.addHistory).toHaveBeenCalledTimes(1)
      const recordId = writtenRecords()[0]?.id

      pressEscapeDuringProcessing(path.runId)
      expect(recorder.getState()).toBe('idle')
      addHistory.resolve()
      await settleHistoryWrites()

      expect(harness.deleteHistory).toHaveBeenCalledWith(recordId)
      expect(deletedAudioFiles()).toContain(SAVED_AUDIO_PATH)
      expect(storage.audioFiles.size).toBe(0)
      expect(storage.records.size).toBe(0)
      expect(harness.invoke.mock.calls.some(([command]) => command === 'paste_text')).toBe(false)
    })
  })

  describe('final result canceled with Esc while its record fields are being resolved', () => {
    const finalPath = HISTORY_PATHS.find((path) => path.name === 'final result') as HistoryPath

    it('writes no record and removes the audio file', async () => {
      const providerRead = deferred<void>()
      const storage = installHistoryStorage()
      const recorder = await createInitializedRecorder()
      await finalPath.arm(recorder, finalPath.runId)
      // The provider metadata of a cloud final reads this setting after the audio is saved.
      harness.settingGates.set('cloudAi.provider', providerRead.promise)
      await finalPath.fire(recorder)
      await settleHistoryWrites()
      expect(harness.saveRecordingAudio).toHaveBeenCalledTimes(1)
      expect(harness.addHistory).not.toHaveBeenCalled()

      pressEscapeDuringProcessing(finalPath.runId)
      expect(recorder.getState()).toBe('idle')
      providerRead.resolve()
      await settleHistoryWrites()

      expect(harness.addHistory).not.toHaveBeenCalled()
      expect(deletedAudioFiles()).toContain(SAVED_AUDIO_PATH)
      expect(storage.audioFiles.size).toBe(0)
      expect(storage.records.size).toBe(0)
      expect(harness.invoke.mock.calls.some(([command]) => command === 'paste_text')).toBe(false)
    })
  })

  describe('final result canceled with Esc after the History write and usage dispatch', () => {
    it('characterizes current behavior: Esc after the History write deletes the record, keeps one usage write, and never pastes', async () => {
      const runId = 350
      const storage = installHistoryStorage()
      const recorder = await createInitializedRecorder()
      await enterProcessing(recorder, runId)
      testSeam(recorder).cachedProbeResult = null

      const probeGate = deferred<void>()
      const probePayload = { ...harness.recordingContext.probe }
      const invokeWithoutProbeGate = harness.invoke.getMockImplementation()
      harness.invoke.mockImplementation(async (command: string, args?: unknown) => {
        if (command === 'get_probe_result') {
          await probeGate.promise
          return probePayload
        }
        return invokeWithoutProbeGate?.(command, args)
      })

      callbacksFor(recorder).onFinal?.(makeFinal())

      await vi.waitFor(() => {
        expect(harness.addHistory).toHaveBeenCalledTimes(1)
        expect(harness.recordUsage).toHaveBeenCalledTimes(1)
        expect(harness.invoke.mock.calls.some(([command]) => command === 'get_probe_result')).toBe(true)
      })
      expect(recorder.getState()).toBe('processing')
      expect(harness.invoke.mock.calls.some(([command]) => command === 'paste_text')).toBe(false)
      const recordId = (harness.addHistory.mock.calls[0]?.[0] as { id: string }).id

      pressEscapeDuringProcessing(runId)
      expect(recorder.getState()).toBe('idle')

      probeGate.resolve()
      await settleHistoryWrites()

      expect(harness.deleteHistory).toHaveBeenCalledWith(recordId)
      expect(storage.records.size).toBe(0)
      expect(harness.recordUsage).toHaveBeenCalledTimes(1)
      expect(harness.invoke.mock.calls.some(([command]) => command === 'paste_text')).toBe(false)
      expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
      expect(overlayPayloads('update_overlay_state').some((payload) => payload.state === 'failure')).toBe(false)
    })
  })

  it('keeps a finished run\'s failure record when the next run is canceled with Esc', async () => {
    const addHistory = deferred<void>()
    const storage = installHistoryStorage({ addHistory: addHistory.promise })
    const recorder = await createInitializedRecorder()

    const first = await startRealRecording(recorder)
    prepareRun(recorder, first.runId, 1, 'recording')
    callbacksFor(recorder).onError?.(PROVIDER_FAILURE_MESSAGE)
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    const firstRecordId = (harness.addHistory.mock.calls[0]?.[0] as { id: string }).id
    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))

    const second = await startRealRecording(recorder)
    await enterProcessing(recorder, second.runId)
    pressEscapeDuringProcessing(second.runId)
    expect(recorder.getState()).toBe('idle')

    addHistory.resolve()
    await settleHistoryWrites()

    expect(storage.records.get(firstRecordId)).toBeDefined()
    expect(harness.deleteHistory).not.toHaveBeenCalledWith(firstRecordId)
    expect(deletedAudioFiles()).not.toContain(SAVED_AUDIO_PATH)
    expect(historyUpdatedEmits()).toBe(1)
  })
})

describe('microphone volume warnings', () => {
  function mockMicReports(
    report: (deviceLabel: string | null) => { matched: boolean; muted: boolean } | Promise<{ matched: boolean; muted: boolean }>,
    extra?: (command: string, args: unknown) => unknown,
  ) {
    harness.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'get_mic_mute_state') {
        const label = (args as { deviceLabel?: string | null } | undefined)?.deviceLabel ?? null
        return report(label)
      }
      if (extra) {
        const handled = extra(command, args)
        if (handled !== undefined) return handled
      }
      if (command === 'paste_text') return { ok: true, strategy: 'sendinput' }
      if (command === 'get_recording_context') return harness.recordingContext
      if (command === 'get_recording_window') return recordingWindowAnswer(harness.recordingContext)
      if (command === 'get_probe_result') {
        return { editable: true, hwnd: '0x1', process: 'Editor', detail: 'editable' }
      }
      return 1
    })
  }

  function mockMicMuteState(state: { matched: boolean; muted: boolean }) {
    mockMicReports(() => state)
  }

  async function startMutedRecorder() {
    configureRealPromptFixture()
    mockMicMuteState({ matched: true, muted: true })
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    await startRealRecording(recorder)
    await flushMicrotasks()
    const onFrame = harness.startCapture.mock.calls[0][3] as (frame: Int16Array) => void
    return { recorder, onFrame }
  }

  function silentFrame(samples = 1600) {
    return new Int16Array(samples)
  }

  function voicedFrame(samples = 1600) {
    return new Int16Array(samples).fill(1000)
  }

  it('confirms the system mute clue from all-zero audio and auto-cancels the recording', async () => {
    const { recorder, onFrame } = await startMutedRecorder()

    for (let index = 0; index < 3; index++) onFrame(silentFrame())

    expect(overlayPayloads('update_overlay_state').some((payload) => (
      payload.warning === t('overlay.warnMicMuted') && payload.warningTone === 'error'
    ))).toBe(true)

    await vi.advanceTimersByTimeAsync(3_000)
    await flushMicrotasks()
    expect(recorder.getState()).toBe('idle')
  })

  it('drops the system mute clue as soon as any non-zero audio arrives', async () => {
    const { recorder, onFrame } = await startMutedRecorder()

    onFrame(silentFrame())
    const quietButReal = silentFrame()
    quietButReal[0] = 1
    onFrame(quietButReal)
    for (let index = 0; index < 3; index++) onFrame(silentFrame())

    expect(overlayPayloads('update_overlay_state').some((payload) => (
      payload.warning === t('overlay.warnMicMuted')
    ))).toBe(false)

    await vi.advanceTimersByTimeAsync(3_000)
    await flushMicrotasks()
    expect(recorder.getState()).toBe('recording')
  })

  const VIRTUAL_MIC = 'CABLE Output (VB-Audio Virtual Cable)'
  const REAL_MIC = 'Microphone Array (Intel Smart Sound Technology)'

  it('drops the clue when the actual device reports it is not muted', async () => {
    configureRealPromptFixture()
    mockMicReports((label) => label === null
      ? { matched: true, muted: true }
      : { matched: true, muted: false })

    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    await startRealRecording(recorder)
    await flushMicrotasks()
    const onFrame = harness.startCapture.mock.calls[0][3] as (frame: Int16Array) => void

    for (let index = 0; index < 3; index++) onFrame(silentFrame())

    expect(overlayPayloads('update_overlay_state').some((payload) => (
      payload.warning === t('overlay.warnMicMuted')
    ))).toBe(false)

    await vi.advanceTimersByTimeAsync(3_000)
    await flushMicrotasks()
    expect(recorder.getState()).toBe('recording')
  })

  it('clears a confirmed mute when the actual device later reports not muted', async () => {
    configureRealPromptFixture()
    const actualCheck = deferred<{ matched: boolean; muted: boolean }>()
    mockMicReports((label) => label === null
      ? { matched: true, muted: true }
      : actualCheck.promise)

    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    await startRealRecording(recorder)
    await flushMicrotasks()
    const onFrame = harness.startCapture.mock.calls[0][3] as (frame: Int16Array) => void

    for (let index = 0; index < 3; index++) onFrame(silentFrame())
    expect(overlayPayloads('update_overlay_state').some((payload) => (
      payload.warning === t('overlay.warnMicMuted')
    ))).toBe(true)
    const timersWithMuteAlert = vi.getTimerCount()

    actualCheck.resolve({ matched: true, muted: false })
    await flushMicrotasks()

    expect(overlayPayloads('update_overlay_state').some((payload) => (
      payload.warning === '' && payload.warningTone === 'warn'
    ))).toBe(true)
    expect(vi.getTimerCount()).toBe(timersWithMuteAlert - 1)

    await vi.advanceTimersByTimeAsync(3_000)
    await flushMicrotasks()
    expect(recorder.getState()).toBe('recording')
  })

  it('drops the default-device mute clue when a virtual input is replaced', async () => {
    configureRealPromptFixture()
    const endpoints = [
      { name: VIRTUAL_MIC, enumerator: 'ROOT', isVirtual: true, isDefault: true, isDefaultCommunications: false },
      { name: REAL_MIC, enumerator: 'USB', isVirtual: false, isDefault: false, isDefaultCommunications: false },
    ]
    mockMicReports(
      (label) => label === null
        ? { matched: true, muted: true }
        : { matched: false, muted: false },
      (command) => command === 'list_capture_endpoints' ? endpoints : undefined,
    )
    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: async () => [
          { deviceId: 'default', groupId: 'virtual', kind: 'audioinput', label: `Default - ${VIRTUAL_MIC}` },
          { deviceId: 'virtual', groupId: 'virtual', kind: 'audioinput', label: VIRTUAL_MIC },
          { deviceId: 'real', groupId: 'real', kind: 'audioinput', label: REAL_MIC },
        ],
      },
    })
    harness.startCapture.mockResolvedValue({ deviceId: 'real', groupId: 'real', label: REAL_MIC })

    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    await startRealRecording(recorder)
    await flushMicrotasks()
    const onFrame = harness.startCapture.mock.calls[0][3] as (frame: Int16Array) => void

    for (let index = 0; index < 3; index++) onFrame(silentFrame())

    expect(overlayPayloads('update_overlay_state').some((payload) => (
      payload.warning === t('overlay.warnMicMuted')
    ))).toBe(false)

    await vi.advanceTimersByTimeAsync(3_000)
    await flushMicrotasks()
    expect(recorder.getState()).toBe('recording')
  })

  it('ignores a muted system report once speech was already heard', async () => {
    configureRealPromptFixture()
    const actualCheck = deferred<{ matched: boolean; muted: boolean }>()
    mockMicReports((label) => label === null
      ? { matched: true, muted: false }
      : actualCheck.promise)

    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    await startRealRecording(recorder)
    const onFrame = harness.startCapture.mock.calls[0][3] as (frame: Int16Array) => void

    for (let index = 0; index < 5; index++) onFrame(voicedFrame())
    actualCheck.resolve({ matched: true, muted: true })
    await flushMicrotasks()
    for (let index = 0; index < 3; index++) onFrame(silentFrame())

    expect(overlayPayloads('update_overlay_state').some((payload) => (
      payload.warning === t('overlay.warnMicMuted')
    ))).toBe(false)

    await vi.advanceTimersByTimeAsync(3_000)
    await flushMicrotasks()
    expect(recorder.getState()).toBe('recording')
  })

  it('clears a confirmed mute and its auto-cancel timer when voice returns', async () => {
    const { recorder, onFrame } = await startMutedRecorder()

    for (let index = 0; index < 3; index++) onFrame(silentFrame())
    const timersWithAutoCancel = vi.getTimerCount()
    for (let index = 0; index < 5; index++) onFrame(voicedFrame())

    expect(overlayPayloads('update_overlay_state').some((payload) => (
      payload.warning === '' && payload.warningTone === 'warn'
    ))).toBe(true)
    expect(vi.getTimerCount()).toBe(timersWithAutoCancel - 1)

    await vi.advanceTimersByTimeAsync(3_000)
    await flushMicrotasks()
    expect(recorder.getState()).toBe('recording')
  })

  type MuteReport = { matched: boolean; muted: boolean }
  const MUTED: MuteReport = { matched: true, muted: true }
  const NOT_MUTED: MuteReport = { matched: true, muted: false }
  const OPENED_MIC = 'Microphone'

  async function startWithReports(report: Parameters<typeof mockMicReports>[0], endpoints: unknown[] = []) {
    configureRealPromptFixture()
    mockMicReports(report, (command) => command === 'list_capture_endpoints' ? endpoints : undefined)
    const recorder = await createInitializedRecorder()
    const { provider, runId } = await startRealRecording(recorder)
    vi.spyOn(provider, 'stop').mockReturnValue(true)
    await flushMicrotasks()
    return { recorder, runId }
  }

  function feed(frame: Int16Array, count: number) {
    const calls = harness.startCapture.mock.calls
    const onFrame = calls[calls.length - 1][3] as (frame: Int16Array) => void
    for (let index = 0; index < count; index++) onFrame(frame)
  }

  /** The recording has ended, but the recorder still waits for the capture to stop. */
  function holdCaptureStop() {
    harness.stopCapture.mockReturnValue(new Promise<void>(() => undefined))
  }

  function quietFrame() {
    return new Int16Array(1600).fill(1)
  }

  function shownWarnings() {
    return overlayPayloads('update_overlay_state')
      .filter((payload) => payload.warningTone !== undefined)
      .map((payload) => payload.warning)
  }

  function queriedLabels() {
    return harness.invoke.mock.calls
      .filter(([command]) => command === 'get_mic_mute_state')
      .map(([, args]) => (args as { deviceLabel: string | null }).deviceLabel)
  }

  function recorderLogs() {
    return harness.runtimeEvents.mock.calls.map(([, , message]) => message)
  }

  it.each([
    {
      name: 'silent', frame: silentFrame(), warning: 'overlay.warnNoSignal',
      log: 'No microphone signal detected; device may be wrong or unavailable',
    },
    {
      name: 'quiet', frame: quietFrame(), warning: 'overlay.warnLowVolume', log: 'Microphone volume is low',
    },
  ] as const)('warns about a $name microphone every 5 s until speech', async ({ frame, warning, log }) => {
    await startWithReports(() => NOT_MUTED)
    feed(frame, 19)
    expect(shownWarnings()).toEqual([])
    feed(frame, 1)
    expect(shownWarnings()).toEqual([t(warning)])
    expect(recorderLogs()).toContain(log)

    await vi.advanceTimersByTimeAsync(4_999)
    feed(frame, 1)
    expect(shownWarnings()).toEqual([t(warning)])
    await vi.advanceTimersByTimeAsync(1)
    feed(frame, 1)
    expect(shownWarnings()).toEqual([t(warning), t(warning)])

    feed(voicedFrame(), 5)
    expect(shownWarnings()).toEqual([t(warning), t(warning), ''])
  })

  it('closes a muted recording after 3 s without the "Canceled" notice', async () => {
    const { recorder, runId } = await startWithReports(() => MUTED)
    feed(silentFrame(), 3)
    expect(shownWarnings()).toEqual([t('overlay.warnMicMuted')])
    expect(recorderLogs().filter((message) => /muted/.test(String(message)))).toEqual([
      'System reports the microphone endpoint is muted; waiting for audio to confirm',
      'Microphone is muted by the operating system (confirmed: audio is all-zero)',
    ])

    await vi.advanceTimersByTimeAsync(2_999)
    expect(recorder.getState()).toBe('recording')
    harness.invoke.mockClear()
    await vi.advanceTimersByTimeAsync(1)
    expect(recorder.getState()).toBe('idle')
    expect(harness.runtimeEvents).toHaveBeenCalledWith('info', 'recorder', 'Recording canceled', {
      runId, mode: 'cloud_api', reason: 'mic_muted_timeout',
    })
    expect(overlayPayloads('present_overlay')).toEqual([])
  })

  it.each([
    { before: 'a muted recording', report: MUTED, frame: silentFrame() },
    { before: 'a recording with speech', report: NOT_MUTED, frame: voicedFrame() },
  ])('warns about a muted microphone right after $before', async ({ report, frame }) => {
    let current = report
    const { recorder, runId } = await startWithReports(() => current)
    feed(frame, 5)
    await cancelRealRecording(recorder, runId)

    current = MUTED
    await testSeam(recorder).startRecording()
    harness.invoke.mockClear()
    feed(silentFrame(), 3)
    expect(shownWarnings()).toEqual([t('overlay.warnMicMuted')])
  })

  type Ending = { name: string; end: (recorder: RecorderOrchestrator, runId: number) => unknown }
  const CANCEL: Ending = {
    name: 'a cancel',
    end: (recorder, runId) => {
      holdCaptureStop()
      void cancelRealRecording(recorder, runId)
    },
  }
  const PROVIDER_FAILURE: Ending = {
    name: 'a provider failure',
    end: (recorder) => {
      holdCaptureStop()
      callbacksFor(recorder).onError?.(PROVIDER_FAILURE_MESSAGE)
    },
  }
  const CLEANUP: Ending = { name: 'a cleanup', end: (recorder) => recorder.cleanup() }

  it.each<Ending>([
    {
      name: 'a stop',
      end: (recorder) => {
        holdCaptureStop()
        void testSeam(recorder).stopRecording()
      },
    },
    CANCEL, PROVIDER_FAILURE, CLEANUP,
  ])('does not close a muted recording again after $name', async ({ end }) => {
    const { recorder, runId } = await startWithReports(() => MUTED)
    feed(silentFrame(), 3)
    end(recorder, runId)
    const state = recorder.getState()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(recorder.getState()).toBe(state)
    expect(recorderLogs()).not.toContain(
      'Muted microphone warning timed out; recording will close automatically',
    )
  })

  it.each<Ending>([
    {
      name: 'a stop',
      end: async (recorder) => {
        testSeam(recorder).audioSentSamples = 16_000
        await testSeam(recorder).stopRecording()
        expect(recorder.getState()).toBe('processing')
      },
    },
    CANCEL, PROVIDER_FAILURE, CLEANUP,
  ])('ignores a mute report that arrives after $name', async ({ end }) => {
    const openedCheck = deferred<MuteReport>()
    const { recorder, runId } = await startWithReports((label) => label ? openedCheck.promise : MUTED)
    feed(silentFrame(), 3)
    await end(recorder, runId)

    const warnings = shownWarnings()
    openedCheck.resolve(NOT_MUTED)
    await flushMicrotasks()
    expect(shownWarnings()).toEqual(warnings)
  })

  it('lets the report of the opened microphone replace a slower early one', async () => {
    const earlyCheck = deferred<MuteReport>()
    const { recorder } = await startWithReports((label) => label ? NOT_MUTED : earlyCheck.promise)
    earlyCheck.resolve(MUTED)
    await flushMicrotasks()
    feed(silentFrame(), 3)
    expect(shownWarnings()).toEqual([])
    expect(recorder.getState()).toBe('recording')
  })

  it.each([
    { name: 'a report for an unknown device', report: () => ({ matched: false, muted: true }) },
    { name: 'a failed query', report: () => Promise.reject(new Error('no endpoint')) },
  ])('shows no mute alert after $name', async ({ report }) => {
    await startWithReports(report)
    feed(silentFrame(), 3)
    expect(shownWarnings()).toEqual([])
    feed(silentFrame(), 17)
    expect(shownWarnings()).toEqual([t('overlay.warnNoSignal')])
  })

  it('logs a mute report that the audio disproves', async () => {
    await startWithReports(() => MUTED)
    feed(quietFrame(), 1)
    expect(recorderLogs()).toContain(
      'System reported the microphone as muted but audio is flowing; ignoring the flag',
    )
  })

  it.each([
    { micId: '', mode: 'auto' },
    { micId: 'usb', mode: 'fixed' },
  ])('names the recording microphone as $mode when "$micId" is selected', async ({ micId, mode }) => {
    harness.settings.set('selectedMic', micId)
    await startWithReports(() => NOT_MUTED)
    expect(harness.runtimeEvents).toHaveBeenCalledWith('info', 'recorder', 'Input source reminder shown', {
      mode, label: OPENED_MIC,
    })
  })

  describe('early mute check', () => {
    const DEVICES = [
      { deviceId: 'other', groupId: 'a', kind: 'audioinput', label: 'Other microphone' },
      { deviceId: 'usb', groupId: 'b', kind: 'audiooutput', label: 'USB headphones' },
      { deviceId: 'usb', groupId: 'b', kind: 'audioinput', label: ' USB microphone ' },
      { deviceId: 'unnamed', groupId: 'c', kind: 'audioinput', label: '' },
    ]

    it.each([
      { micId: '', labels: [null, OPENED_MIC] },
      { micId: 'default', labels: [null, OPENED_MIC] },
      { micId: 'usb', labels: ['USB microphone', OPENED_MIC] },
      { micId: 'unnamed', labels: [OPENED_MIC] },
      { micId: 'unplugged', labels: [OPENED_MIC] },
    ])('asks about $labels when "$micId" is selected', async ({ micId, labels }) => {
      harness.settings.set('selectedMic', micId)
      vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: async () => DEVICES } })
      await startWithReports(() => NOT_MUTED)
      expect(queriedLabels()).toEqual(labels)
    })

    it('gives up when the capture opens before the devices are listed', async () => {
      const listed = deferred<typeof DEVICES>()
      harness.settings.set('selectedMic', 'usb')
      vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: () => listed.promise } })
      await startWithReports(() => NOT_MUTED)
      listed.resolve(DEVICES)
      await flushMicrotasks()
      expect(queriedLabels()).toEqual([OPENED_MIC])
    })
  })

  describe('virtual microphone', () => {
    const virtualDefault = {
      name: VIRTUAL_MIC, enumerator: 'ROOT', isVirtual: true, isDefault: true, isDefaultCommunications: false,
    }
    const physical = {
      name: REAL_MIC, enumerator: 'USB', isVirtual: false, isDefault: false, isDefaultCommunications: false,
    }

    it('gets its own silence warning and is never remembered as a working microphone', async () => {
      harness.settings.set('selectedMic', 'virtual')
      harness.startCapture.mockResolvedValue({ deviceId: 'virtual', groupId: 'virtual', label: VIRTUAL_MIC })
      vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: async () => [] } })
      await startWithReports(() => NOT_MUTED, [virtualDefault, physical])
      feed(silentFrame(), 20)
      expect(shownWarnings()).toEqual([t('overlay.warnNoSignalVirtual')])

      feed(voicedFrame(), 5)
      await flushMicrotasks()
      expect(harness.settings.has('micLastGoodDevice')).toBe(false)
    })

    it('is announced again when SayIt replaces it, and an unnamed replacement is not checked', async () => {
      const hint = vi.spyOn(OverlayService.prototype, 'showMicSourceHint')
      harness.startCapture.mockResolvedValue({ deviceId: 'real', groupId: 'real', label: '' })
      vi.stubGlobal('navigator', {
        mediaDevices: {
          enumerateDevices: async () => [
            {
              deviceId: 'default', groupId: 'virtual', kind: 'audioinput', label: `Default - ${VIRTUAL_MIC}`,
            },
            { deviceId: 'real', groupId: 'real', kind: 'audioinput', label: REAL_MIC },
          ],
        },
      })
      const endpoints = [physical]
      const { recorder, runId } = await startWithReports(() => NOT_MUTED, endpoints)
      expect(hint).toHaveBeenCalledWith({ mode: 'auto', label: t('mic.title') })
      await cancelRealRecording(recorder, runId)

      endpoints.unshift(virtualDefault)
      harness.invoke.mockClear()
      hint.mockClear()
      await testSeam(recorder).startRecording()
      const replaced = { mode: 'auto', label: t('mic.avoidedVirtualHint', { name: t('mic.title') }) }
      expect(hint).toHaveBeenCalledWith(replaced)
      expect(harness.runtimeEvents).toHaveBeenCalledWith(
        'info', 'recorder', 'Input source reminder shown', replaced,
      )
      expect(queriedLabels()).toEqual([null])
    })
  })
})

describe('start handshake', () => {
  async function createHandshakeRecorder() {
    vi.stubGlobal('document', {
      activeElement: null,
      documentElement: { lang: '' },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })
    vi.stubGlobal('HTMLElement', class { })
    const provider = await switchProvider('cloud_api')
    vi.spyOn(provider, 'isReady').mockReturnValue(true)
    const connect = vi.spyOn(provider, 'connect').mockResolvedValue(undefined)
    const start = vi.spyOn(provider, 'start').mockReturnValue(true)
    const stop = vi.spyOn(provider, 'stop').mockReturnValue(true)
    const cancel = vi.spyOn(provider, 'cancel').mockImplementation(() => undefined)
    const recorder = new RecorderOrchestrator()
    await recorder.init()
    return { recorder, provider, connect, start, stop, cancel }
  }

  function dispatchPTT(event: 'ptt-down' | 'ptt-up') {
    const listener = harness.listeners.get(event)
    expect(listener).toBeTypeOf('function')
    listener?.({ payload: undefined })
  }

  it('keeps a hands-free recording running when an ordinary PTT release arrives', async () => {
    const { recorder, stop } = await createHandshakeRecorder()
    const handsFree = harness.listeners.get('toggle-hands-free')
    expect(handsFree).toBeTypeOf('function')

    handsFree?.({ payload: undefined })
    await vi.waitFor(() => expect(recorder.getState()).toBe('recording'))
    await vi.advanceTimersByTimeAsync(500)

    dispatchPTT('ptt-up')
    await flushMicrotasks()

    expect(stop).not.toHaveBeenCalled()
    expect(recorder.getState()).toBe('recording')
    recorder.cleanup()
  })

  it('drops hands-free mode when the provider is not ready, so the next PTT recording stops on release', async () => {
    const { recorder, provider } = await createHandshakeRecorder()
    vi.mocked(provider.isReady).mockReturnValue(false)
    const handsFree = harness.listeners.get('toggle-hands-free')
    expect(handsFree).toBeTypeOf('function')

    handsFree?.({ payload: undefined })
    await flushMicrotasks()
    expect(recorder.getState()).toBe('idle')

    vi.mocked(provider.isReady).mockReturnValue(true)
    await vi.advanceTimersByTimeAsync(500)

    dispatchPTT('ptt-down')
    await vi.waitFor(() => expect(recorder.getState()).toBe('recording'))
    dispatchPTT('ptt-up')

    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
    expect(harness.stopCapture).toHaveBeenCalledTimes(1)
    recorder.cleanup()
  })

  it('warns and auto-stops a hands-free recording at the recording limit', async () => {
    const { recorder } = await createHandshakeRecorder()
    const warning = vi.spyOn(testSeam(recorder).overlayService, 'showTimeoutWarning')
    const handsFree = harness.listeners.get('toggle-hands-free')
    expect(handsFree).toBeTypeOf('function')

    handsFree?.({ payload: undefined })
    await vi.waitFor(() => expect(recorder.getState()).toBe('recording'))
    await vi.advanceTimersByTimeAsync((MAX_RECORDING_SEC - RECORDING_COUNTDOWN_SEC) * 1000)
    expect(warning).toHaveBeenCalledTimes(1)
    expect(recorder.getState()).toBe('recording')

    await vi.advanceTimersByTimeAsync(RECORDING_COUNTDOWN_SEC * 1000)
    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
    expect(harness.stopCapture).toHaveBeenCalledTimes(1)
    recorder.cleanup()
  })

  it('stops exactly once when PTT is released during initialization', async () => {
    const { recorder, connect, start, stop, cancel } = await createHandshakeRecorder()
    const connectGate = deferred<void>()
    connect.mockReturnValue(connectGate.promise)
    harness.runtimeEvents.mockClear()

    dispatchPTT('ptt-down')
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
    dispatchPTT('ptt-up')
    dispatchPTT('ptt-up')
    connectGate.resolve()

    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
    await flushMicrotasks()

    expect(harness.stopCapture).toHaveBeenCalledTimes(1)
    expect(harness.runtimeEvents.mock.calls.filter(([, , message]) => (
      message === 'Key released before the recording started; stopping after start'
    ))).toHaveLength(1)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(stop).not.toHaveBeenCalled()
    expect(testSeam(recorder).startRecordingLock).toBe(false)
    recorder.cleanup()
  })

  it('does not carry a deferred stop into the next recording', async () => {
    const { recorder, connect, start } = await createHandshakeRecorder()
    const connectGate = deferred<void>()
    connect.mockReturnValue(connectGate.promise)
    harness.runtimeEvents.mockClear()

    dispatchPTT('ptt-down')
    await vi.waitFor(() => expect(harness.startCapture).toHaveBeenCalledTimes(1))
    dispatchPTT('ptt-up')
    connectGate.reject(new Error('connect failed'))
    await vi.waitFor(() => expect(harness.runtimeEvents.mock.calls.some(([, , message]) => (
      message === 'Failed to start recording'
    ))).toBe(true))
    await flushMicrotasks()

    expect(harness.runtimeEvents.mock.calls.some(([, , message]) => (
      message === 'Key released before the recording started; stopping after start'
    ))).toBe(false)
    expect(recorder.getState()).toBe('idle')
    expect(testSeam(recorder).startRecordingLock).toBe(false)

    connect.mockResolvedValue(undefined)
    dispatchPTT('ptt-down')
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    expect(recorder.getState()).toBe('recording')
    recorder.cleanup()
  })

  it('holds the start lock through capture cleanup after a failed start', async () => {
    const { recorder, connect, stop } = await createHandshakeRecorder()
    const connectGate = deferred<void>()
    connect.mockReturnValue(connectGate.promise)
    const stopGate = deferred<void>()
    harness.stopCapture.mockReturnValueOnce(stopGate.promise)

    dispatchPTT('ptt-down')
    await vi.waitFor(() => expect(harness.startCapture).toHaveBeenCalledTimes(1))
    connectGate.reject(new Error('connect failed'))
    await vi.waitFor(() => expect(harness.stopCapture).toHaveBeenCalledTimes(1))
    expect(testSeam(recorder).startRecordingLock).toBe(true)

    dispatchPTT('ptt-down')
    expect(harness.startCapture).toHaveBeenCalledTimes(1)
    expect(testSeam(recorder).activeRunId).toBe(0)
    dispatchPTT('ptt-up')
    expect(stop).not.toHaveBeenCalled()

    stopGate.resolve()
    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
    expect(testSeam(recorder).startRecordingLock).toBe(false)

    connect.mockResolvedValue(undefined)
    dispatchPTT('ptt-down')
    await vi.waitFor(() => expect(recorder.getState()).toBe('recording'))
    expect(harness.startCapture).toHaveBeenCalledTimes(2)
    recorder.cleanup()
  })

  it('reports the system as busy while a failed start is still cleaning up', async () => {
    const { recorder, connect } = await createHandshakeRecorder()
    const connectGate = deferred<void>()
    connect.mockReturnValue(connectGate.promise)
    const stopGate = deferred<void>()
    harness.stopCapture.mockReturnValueOnce(stopGate.promise)

    dispatchPTT('ptt-down')
    await vi.waitFor(() => expect(harness.startCapture).toHaveBeenCalledTimes(1))
    connectGate.reject(new Error('connect failed'))
    await vi.waitFor(() => expect(harness.stopCapture).toHaveBeenCalledTimes(1))

    await expect(recorder.acquireSystemAudio(getProvider().mode)).rejects.toThrow(t('systemAudio.busy'))

    stopGate.resolve()
    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
    recorder.cleanup()
  })
})

describe('dictation hotkeys', () => {
  type HotkeyEvent = 'ptt-down' | 'ptt-up' | 'toggle-hands-free'

  async function createHotkeyRecorder() {
    vi.stubGlobal('document', {
      activeElement: null,
      documentElement: { lang: '' },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })
    vi.stubGlobal('HTMLElement', class { })
    const recorder = await createInitializedRecorder()
    const provider = await switchProvider('cloud_api')
    vi.spyOn(provider, 'start').mockReturnValue(true)
    vi.spyOn(provider, 'stop').mockReturnValue(true)
    vi.spyOn(provider, 'cancel').mockImplementation(() => undefined)
    harness.runtimeEvents.mockClear()
    return { recorder, provider }
  }

  async function press(event: HotkeyEvent, payload?: PTTEventPayload) {
    harness.listeners.get(event)?.({ payload })
    // No timer may move here: the tests below count milliseconds between the presses.
    await vi.advanceTimersByTimeAsync(0)
    await flushMicrotasks()
  }

  function ignoreReasons() {
    return harness.runtimeEvents.mock.calls
      .filter(([, source, message]) => source === 'ptt' && /ignored/i.test(String(message)))
      .map(([, , , detail]) => (detail as { ignoreReason: string }).ignoreReason)
  }

  it('logs the recorder state with a key event that has no details', async () => {
    await createHotkeyRecorder()
    await press('ptt-up')
    expect(harness.runtimeEvents).toHaveBeenCalledWith('info', 'ptt', 'event:up', {
      source: 'unknown',
      modifiers: {},
      recorderState: 'idle',
      handsFreeMode: false,
      pttSuppressed: false,
    })
  })

  it.each([
    { event: 'ptt-down' },
    { event: 'toggle-hands-free' },
  ] as const)('starts nothing on $event while the keys are suppressed', async ({ event }) => {
    const { recorder } = await createHotkeyRecorder()
    recorder.hotkeys.setSuppressed(true)
    await press(event)
    expect(recorder.getState()).toBe('idle')
    expect(ignoreReasons()).toEqual(['ptt_suppressed'])

    recorder.hotkeys.setSuppressed(false)
    await press(event)
    expect(recorder.getState()).toBe('recording')
  })

  it('keeps recording when the hold key is released while the keys are suppressed', async () => {
    const { recorder } = await createHotkeyRecorder()
    await press('ptt-down')
    recorder.hotkeys.setSuppressed(true)
    await press('ptt-up')
    expect(recorder.getState()).toBe('recording')

    recorder.hotkeys.setSuppressed(false)
    await press('ptt-up')
    expect(recorder.getState()).toBe('idle')
  })

  it('ignores the hold key during a hands-free recording and obeys it after a cancel', async () => {
    const { recorder } = await createHotkeyRecorder()
    await press('toggle-hands-free')
    await vi.advanceTimersByTimeAsync(500)
    await press('ptt-down')
    await press('ptt-up')
    expect(recorder.getState()).toBe('recording')
    expect(ignoreReasons()).toEqual(['hands_free_mode', 'hands_free_mode'])

    await cancelRealRecording(recorder, testSeam(recorder).activeRunId)
    expect(harness.runtimeEvents).toHaveBeenCalledWith(
      'info', 'recorder', 'Reset to idle', expect.objectContaining({ handsFreeMode: true }),
    )
    await press('ptt-down')
    expect(recorder.getState()).toBe('recording')
    await press('ptt-up')
    expect(recorder.getState()).toBe('idle')
  })

  it('ignores the keys that have nothing to do in the current state', async () => {
    const { recorder } = await createHotkeyRecorder()
    await press('ptt-up')
    expect(ignoreReasons()).toEqual(['state_not_recording'])

    await enterProcessing(recorder, 950)
    harness.runtimeEvents.mockClear()
    await press('ptt-down')
    await press('toggle-hands-free')
    expect(ignoreReasons()).toEqual(['state_not_idle', 'state_not_toggleable'])
    expect(recorder.getState()).toBe('processing')
  })

  it('stops a hands-free recording with the next press and ignores presses within 500 ms', async () => {
    const { recorder } = await createHotkeyRecorder()
    await press('toggle-hands-free')
    await vi.advanceTimersByTimeAsync(499)
    await press('toggle-hands-free')
    expect(recorder.getState()).toBe('recording')
    await vi.advanceTimersByTimeAsync(1)
    await press('toggle-hands-free')
    expect(recorder.getState()).toBe('idle')

    await vi.advanceTimersByTimeAsync(499)
    await press('toggle-hands-free')
    expect(recorder.getState()).toBe('idle')
    expect(ignoreReasons()).toEqual(['ptt_suppressed', 'cooldown'])
    await vi.advanceTimersByTimeAsync(1)
    await press('toggle-hands-free')
    expect(recorder.getState()).toBe('recording')
  })

  it('stops a recording of the hold key with a hands-free press', async () => {
    const { recorder } = await createHotkeyRecorder()
    await press('ptt-down')
    await press('toggle-hands-free')
    expect(recorder.getState()).toBe('idle')
  })

  it('ignores the hold key for 500 ms after a refused hands-free start', async () => {
    const { recorder, provider } = await createHotkeyRecorder()
    vi.mocked(provider.isReady).mockReturnValueOnce(false)
    await press('toggle-hands-free')
    await vi.advanceTimersByTimeAsync(499)
    await press('ptt-down')
    expect(recorder.getState()).toBe('idle')
    expect(ignoreReasons()).toEqual(['ptt_suppressed'])

    await vi.advanceTimersByTimeAsync(1)
    await press('ptt-down')
    expect(recorder.getState()).toBe('recording')
  })

  it.each([
    { name: 'a file uses the local engine', refusal: 'file' },
    { name: 'a late result is being delivered', refusal: 'late-result' },
  ] as const)('obeys the hold key after a hands-free start refused because $name', async ({ refusal }) => {
    const { recorder } = await createHotkeyRecorder()
    if (refusal === 'file') {
      const local = await switchProvider('local')
      vi.spyOn(local, 'isReady').mockReturnValue(true)
      vi.spyOn(local, 'connect').mockResolvedValue(undefined)
      vi.spyOn(local, 'start').mockReturnValue(true)
      vi.spyOn(local, 'cancel').mockImplementation(() => undefined)
      recorder.admission.setFileTranscriptionAdmissionReady(true)
      recorder.admission.reserveFileTranscription()
    } else {
      testSeam(recorder).finalizingLateRunId = 951
    }
    await press('toggle-hands-free')
    expect(recorder.getState()).toBe('idle')

    recorder.admission.releaseFileTranscription()
    testSeam(recorder).finalizingLateRunId = 0
    await vi.advanceTimersByTimeAsync(500)
    await press('ptt-down')
    expect(recorder.getState()).toBe('recording')
    await press('ptt-up')
    expect(recorder.getState()).toBe('idle')
  })

  it('goes on hands-free when the hands-free key is pressed while the hold key is starting', async () => {
    const { recorder, provider } = await createHotkeyRecorder()
    const connected = deferred()
    vi.mocked(provider.connect).mockReturnValueOnce(connected.promise)
    await press('ptt-down')
    await press('toggle-hands-free')
    await press('ptt-up')
    connected.resolve()
    await vi.advanceTimersByTimeAsync(500)

    expect(recorder.getState()).toBe('recording')
    await press('toggle-hands-free')
    expect(recorder.getState()).toBe('idle')
  })

  describe('recording limit', () => {
    const WARNING_AT_MS = (MAX_RECORDING_SEC - RECORDING_COUNTDOWN_SEC) * 1000

    function limitLogs() {
      return harness.runtimeEvents.mock.calls
        .map(([, , message]) => String(message))
        .filter((message) => /five.minute/i.test(message))
    }

    it('leaves the limit of the hold key to the keyboard hook', async () => {
      const { recorder } = await createHotkeyRecorder()
      const warning = vi.spyOn(testSeam(recorder).overlayService, 'showTimeoutWarning')
      harness.listeners.get('ptt-timeout-warning')?.({ payload: undefined })
      expect(warning).not.toHaveBeenCalled()

      await press('ptt-down')
      await vi.advanceTimersByTimeAsync(MAX_RECORDING_SEC * 1000)
      expect(recorder.getState()).toBe('recording')
      expect(warning).not.toHaveBeenCalled()

      harness.listeners.get('ptt-timeout-warning')?.({ payload: undefined })
      expect(warning).toHaveBeenCalledTimes(1)
    })

    it.each([
      { name: 'before its warning', canceledAt: WARNING_AT_MS - 1_000 },
      { name: 'after its warning', canceledAt: WARNING_AT_MS + 1_000 },
    ])('gives a new hands-free recording the full limit after one canceled $name', async ({ canceledAt }) => {
      const { recorder } = await createHotkeyRecorder()
      await press('toggle-hands-free')
      await vi.advanceTimersByTimeAsync(canceledAt)
      await cancelRealRecording(recorder, testSeam(recorder).activeRunId)
      harness.runtimeEvents.mockClear()

      await press('toggle-hands-free')
      await vi.advanceTimersByTimeAsync(WARNING_AT_MS - 1)
      expect(limitLogs()).toEqual([])
      expect(recorder.getState()).toBe('recording')
      await vi.advanceTimersByTimeAsync(1)
      expect(limitLogs()).toHaveLength(1)
    })

    it.each([
      { name: 'the warning after a stop', at: WARNING_AT_MS, end: 'stop', logs: 0 },
      { name: 'the warning after a cancel', at: WARNING_AT_MS, end: 'cancel', logs: 0 },
      { name: 'the second stop after a stop', at: MAX_RECORDING_SEC * 1000, end: 'stop', logs: 1 },
      { name: 'the stop after a cancel', at: MAX_RECORDING_SEC * 1000, end: 'cancel', logs: 1 },
    ] as const)('skips $name while the capture is still stopping', async ({ at, end, logs }) => {
      const { recorder } = await createHotkeyRecorder()
      const captureStopped = deferred()
      await press('toggle-hands-free')
      await vi.advanceTimersByTimeAsync(at - 10)
      harness.stopCapture.mockReturnValueOnce(captureStopped.promise)
      if (end === 'stop') await press('toggle-hands-free')
      else void cancelRealRecording(recorder, testSeam(recorder).activeRunId)

      await vi.advanceTimersByTimeAsync(10)
      expect(limitLogs()).toHaveLength(logs)

      captureStopped.resolve()
      await vi.advanceTimersByTimeAsync(0)
    })
  })

  it.each([
    { name: 'Alt', payload: { altKey: true }, releasedMsAgo: 150, waits: true },
    { name: 'Ctrl', payload: { ctrlKey: true }, releasedMsAgo: 150, waits: true },
    { name: 'Shift', payload: { shiftKey: true }, releasedMsAgo: 150, waits: true },
    { name: 'F4', payload: { pttSetting: 'F4' }, releasedMsAgo: 150, waits: false },
    { name: 'Alt', payload: { altKey: true }, releasedMsAgo: 200, waits: false },
  ])('inserts text $releasedMsAgo ms after the release of $name, waits: $waits', async (
    { payload, releasedMsAgo, waits },
  ) => {
    const { recorder } = await createHotkeyRecorder()
    await enterProcessing(recorder, 952)
    await press('ptt-up', payload)
    await vi.advanceTimersByTimeAsync(releasedMsAgo)
    callbacksFor(recorder).onFinal?.(makeFinal())
    await settleHistoryWrites()
    const pasted = () => harness.invoke.mock.calls.filter(([command]) => command === 'paste_text').length
    expect(pasted()).toBe(waits ? 0 : 1)

    await vi.advanceTimersByTimeAsync(50)
    await settleHistoryWrites()
    expect(pasted()).toBe(1)
  })
})

describe('run completion', () => {
  it('ignores a duplicate final result', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 301, 1, 'processing')
    const callbacks = callbacksFor(recorder)

    callbacks.onFinal?.(makeFinal())
    callbacks.onFinal?.(makeFinal())

    await waitForCompletedFinal(recorder)
    expect(harness.addHistory).toHaveBeenCalledTimes(1)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(1)
  })

  it('ignores late ASR and done callbacks while the final is being written', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 302, 1, 'processing')
    const historyGate = deferred<void>()
    harness.addHistory.mockReturnValueOnce(historyGate.promise)
    const callbacks = callbacksFor(recorder)

    callbacks.onFinal?.(makeFinal())
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    callbacks.onASR?.({ text: '', asrMs: 4, durationSec: 1 })
    callbacks.onDone?.()
    await flushMicrotasks()

    expect(overlayPayloads('present_overlay').some((payload) => (
      payload.state === 'toast' && String(payload.toastText).includes(t('overlay.toastNoSpeech'))
    ))).toBe(false)
    expect(overlayPayloads('present_overlay').some((payload) => (
      payload.state === 'failure' && payload.failureTitle === t('recorder.protocolIncompleteTitle')
    ))).toBe(false)
    expect(recorder.getState()).toBe('processing')

    historyGate.resolve()
    await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledWith(
      'paste_text',
      expect.objectContaining({ text: 'recognized words' }),
    ))
    await flushMicrotasks()
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(1)
  })

  it('ignores a warning that arrives after an empty ASR result', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 303, 1, 'processing')
    const callbacks = callbacksFor(recorder)

    callbacks.onASR?.({ text: '', asrMs: 4, durationSec: 1 })
    callbacks.onWarning?.(DEEPGRAM_KEYTERM_LIMIT)
    await vi.waitFor(() => expect(overlayPayloads('present_overlay').some((payload) => (
      payload.state === 'toast' && String(payload.toastText).includes(t('overlay.toastNoSpeech'))
    ))).toBe(true))
    expect(JSON.stringify(harness.invoke.mock.calls)).not.toContain(t('asr.deepgramKeytermLimitToast'))
  })

  it('accepts a warning after non-empty ASR while the final is still pending', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 307, 1, 'processing')
    testSeam(recorder).cachedProbeResult = {
      editable: true,
      hwnd: '0x1',
      process: 'Editor',
      detail: 'editable',
    }
    const callbacks = callbacksFor(recorder)

    callbacks.onASR?.({ text: 'partial transcript', asrMs: 4, durationSec: 1 })
    callbacks.onWarning?.(DEEPGRAM_KEYTERM_LIMIT)
    callbacks.onFinal?.(makeFinal())

    await vi.waitFor(() => expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      toastText: t('asr.deepgramKeytermLimitToast'),
      toastTone: 'warn',
    }))
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(1)
  })

  it('closes the run for late callbacks when Esc cancels the recording', async () => {
    const recorder = new RecorderOrchestrator()
    const provider = await switchProvider('cloud_api')
    vi.spyOn(provider, 'isReady').mockReturnValue(true)
    vi.spyOn(provider, 'connect').mockResolvedValue(undefined)
    await recorder.init()
    prepareRun(recorder, 304, 1, 'recording')
    const stopGate = deferred<void>()
    harness.stopCapture.mockReturnValueOnce(stopGate.promise)

    pressEscapeWhileRecording(304)
    callbacksFor(recorder).onDone?.()
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)

    stopGate.resolve()
    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
    expect(overlayPayloads('present_overlay').some((payload) => (
      payload.state === 'toast' && String(payload.toastText).includes(t('overlay.toastCanceled'))
    ))).toBe(true)
  })

  it('ignores an error after the final has settled the run', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 305, 1, 'processing')
    const historyGate = deferred<void>()
    harness.addHistory.mockReturnValueOnce(historyGate.promise)
    const callbacks = callbacksFor(recorder)

    callbacks.onFinal?.(makeFinal())
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    callbacks.onError?.('boom')

    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    expect(harness.runtimeEvents).toHaveBeenCalledWith(
      'warn',
      'backend',
      'Ignored error callback after the run settled',
      expect.objectContaining({ msg: 'boom', runId: 305 }),
    )

    historyGate.resolve()
    await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledWith(
      'paste_text',
      expect.objectContaining({ text: 'recognized words' }),
    ))
    await flushMicrotasks()
    expect(harness.addHistory).toHaveBeenCalledTimes(1)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(1)
    expect(harness.deleteHistory).not.toHaveBeenCalled()
  })

  it('ignores an error after an empty ASR result', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 308, 1, 'processing')
    const callbacks = callbacksFor(recorder)

    callbacks.onASR?.({ text: '', asrMs: 4, durationSec: 1 })
    callbacks.onError?.('boom')

    await vi.waitFor(() => expect(overlayPayloads('present_overlay').some((payload) => (
      payload.state === 'toast' && String(payload.toastText).includes(t('overlay.toastNoSpeech'))
    ))).toBe(true))
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    expect(harness.addHistory.mock.calls[0]?.[0]).toMatchObject({ failReasonCode: 'no_transcript' })
    expect(harness.deleteHistory).not.toHaveBeenCalled()
    expect(harness.runtimeEvents).toHaveBeenCalledWith(
      'warn',
      'backend',
      'Ignored error callback after the run settled',
      expect.objectContaining({ msg: 'boom', runId: 308 }),
    )
  })

  it('records a single failure when a second error arrives while capture is stopping', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 309, 1, 'recording')
    const stopGate = deferred<void>()
    harness.stopCapture.mockReturnValueOnce(stopGate.promise)
    const callbacks = callbacksFor(recorder)

    callbacks.onError?.('401 unauthorized invalid key')
    expect(harness.stopCapture).toHaveBeenCalledTimes(1)
    callbacks.onError?.('boom')
    stopGate.resolve()

    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    const failurePayloads = overlayPayloads('present_overlay').filter((payload) => payload.state === 'failure')
    expect(failurePayloads).toHaveLength(1)
    expect(failurePayloads[0]).toMatchObject({
      failureTitle: t('recorder.recognitionFailedTitle'),
      failureDetail: t('err.provider.badKey'),
    })
    expect(harness.addHistory.mock.calls[0]?.[0]).toMatchObject({ failReasonCode: 'provider_bad_key' })
    expect(harness.deleteHistory).not.toHaveBeenCalled()
    expect(harness.runtimeEvents).toHaveBeenCalledWith(
      'warn',
      'backend',
      'Ignored error callback after the run settled',
      expect.objectContaining({ msg: 'boom' }),
    )
  })

  it('starts a new run with an open completion state', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 306, 1, 'processing')
    const firstCallbacks = callbacksFor(recorder)
    firstCallbacks.onASR?.({ text: 'first transcript', asrMs: 4, durationSec: 1 })
    firstCallbacks.onDone?.()
    expect(recorder.getState()).toBe('idle')
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)

    testSeam(recorder).finalHandledInCurrentRun = true
    configureRealPromptFixture()
    const recording = await startRealRecording(recorder)
    expect(testSeam(recorder).finalHandledInCurrentRun).toBe(false)
    prepareRun(recorder, recording.runId, 1, 'processing')
    callbacksFor(recorder).onDone?.()

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'failure',
      failureTitle: t('recorder.protocolIncompleteTitle'),
      cardToken: recording.runId,
    })
  })
})

describe('final result processing', () => {
  it('keeps AI formatting when post-processing the final text', async () => {
    harness.settings.set('textPostProcess', { stripTrailingPunctuation: true })
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 701, 1, 'processing')

    callbacksFor(recorder).onFinal?.(makeFinal({ llmText: 'Polished words.' }))

    await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledWith(
      'paste_text',
      expect.objectContaining({ text: 'Polished words.' }),
    ))
    expect(recorder.getState()).toBe('idle')
  })

  it('stores the transformed final text in History', async () => {
    harness.settings.set('textReplacements', [
      { id: 'replace-words', from: 'recognized words', to: 'replaced words', enabled: true },
    ])
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 702, 1, 'processing')

    callbacksFor(recorder).onFinal?.(makeFinal())
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    await settleHistoryWrites()

    expect(writtenRecords()[0]).toMatchObject({ llmText: 'replaced words' })
  })

  it('writes an all-whitespace final as an empty no-transcript record', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 703, 1, 'processing')

    callbacksFor(recorder).onFinal?.(makeFinal({ asrText: '   ', llmText: '   ' }))
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))

    expect(writtenRecords()[0]).toMatchObject({
      charCount: 0,
      isEmpty: true,
      failReason: t('recorder.noTranscript'),
      failReasonCode: 'no_transcript',
    })
  })

  it('shows the dictionary warning on the empty-after-processing card and record', async () => {
    harness.settings.set('textReplacements', [
      { id: 'erase-words', from: 'recognized words', to: '', enabled: true },
    ])
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 704, 1, 'processing')

    callbacksFor(recorder).onFinal?.(makeFinal({ asrWarning: DEEPGRAM_KEYTERM_LIMIT }))
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    await settleHistoryWrites()

    expect(writtenRecords()[0]).toMatchObject({
      failReason: t('recorder.emptyAfterProcessing'),
      failReasonCode: 'empty_after_processing',
      isEmpty: true,
    })
    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'failure',
      failureTitle: t('recorder.emptyAfterProcessingTitle'),
      failureDetail: t('recorder.emptyAfterProcessingDetail'),
      warning: t('asr.deepgramKeytermLimitWarning'),
    })
  })

  it('updates the empty-after-processing card to no recovery when audio was not retained', async () => {
    harness.settings.set('textReplacements', [
      { id: 'erase-words', from: 'recognized words', to: '', enabled: true },
    ])
    harness.settings.set('audioRetentionEnabled', false)
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 705, 1, 'processing')

    callbacksFor(recorder).onFinal?.(makeFinal())
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    await settleHistoryWrites()

    expect(writtenRecords()).toHaveLength(1)
    expect(writtenRecords()[0]?.audioFilePath).toBeUndefined()
    await vi.waitFor(() => expect(latestPayload('update_overlay_state')).toMatchObject({
      state: 'failure',
      cardToken: 705,
      failureRecovery: 'none',
    }))
  })

  it('ignores an Esc queued before the empty-after-processing card while its record is written', async () => {
    harness.settings.set('textReplacements', [
      { id: 'erase-words', from: 'recognized words', to: '', enabled: true },
    ])
    const addHistory = deferred<void>()
    const storage = installHistoryStorage({ addHistory: addHistory.promise })
    const recorder = await createInitializedRecorder()
    await enterProcessing(recorder, 706)

    callbacksFor(recorder).onFinal?.(makeFinal())
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    expect(overlayPayloads('present_overlay').some((payload) => (
      payload.state === 'failure' && payload.cardToken === 706
    ))).toBe(true)

    pressEscapeDuringProcessing(706)
    expect(recorder.getState()).toBe('processing')

    addHistory.resolve()
    await settleHistoryWrites()

    expect(harness.deleteHistory).not.toHaveBeenCalled()
    expect(storage.records.size).toBe(1)
    expect(overlayPayloads('update_overlay_state').some((payload) => (
      payload.state === 'failure'
      && payload.cardToken === 706
      && payload.failureRecovery === 'history'
    ))).toBe(true)
    expect(recorder.getState()).toBe('idle')
  })

  it('shows the fallback card with the dictionary warning when text transforms throw', async () => {
    vi.spyOn(textPostProcess, 'applyTextTransforms').mockRejectedValue(new Error('transform failed'))
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 707, 1, 'processing')

    callbacksFor(recorder).onFinal?.(makeFinal({ asrWarning: DEEPGRAM_KEYTERM_LIMIT }))

    await vi.waitFor(() => expect(overlayPayloads('present_overlay').some((payload) => (
      payload.state === 'fallback'
    ))).toBe(true))
    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'fallback',
      fallbackText: 'recognized words',
      fallbackReason: 'text_transform_failed',
      warning: t('asr.deepgramKeytermLimitWarning'),
    })
    expect(harness.invoke.mock.calls.some(([command]) => command === 'paste_text')).toBe(false)
    expect(harness.addHistory).not.toHaveBeenCalled()
    expect(recorder.getState()).toBe('idle')
  })

  it.each([
    { name: 'processing', late: false },
    { name: 'late', late: true },
  ])('settles an empty final whose text transforms throw ($name)', async ({ late }) => {
    vi.spyOn(textPostProcess, 'applyTextTransforms').mockRejectedValue(new Error('transform failed'))
    const runId = late ? 709 : 708
    const recorder = new RecorderOrchestrator()
    let callbacks: TranscriptionCallbacks
    if (late) {
      callbacks = await enterTimeoutGrace(recorder, runId)
      harness.invoke.mockClear()
    } else {
      prepareRun(recorder, runId, 1, 'processing')
      callbacks = callbacksFor(recorder)
    }

    callbacks.onFinal?.(makeFinal({ asrText: '', llmText: '' }))
    if (late) {
      await vi.waitFor(() => expect(testSeam(recorder).finalizingLateRunId).toBe(0))
      expect(overlayPayloads('present_overlay')).toHaveLength(0)
    } else {
      await vi.waitFor(() => expect(latestPayload('present_overlay')).toMatchObject({
        state: 'toast',
        toastText: t('overlay.toastNoSpeech'),
        toastTone: 'warn',
      }))
    }

    expect(recorder.getState()).toBe('idle')
    expect(testSeam(recorder).activeRunId).toBe(0)
    expect(harness.addHistory).not.toHaveBeenCalled()
  })

  it('adds the dictionary toast to the no-speech notice for an empty final', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 710, 1, 'processing')

    callbacksFor(recorder).onFinal?.(makeFinal({
      asrText: '',
      llmText: '',
      asrWarning: DEEPGRAM_KEYTERM_LIMIT,
    }))

    await vi.waitFor(() => expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      toastText: `${t('overlay.toastNoSpeech')} · ${t('asr.deepgramKeytermLimitToast')}`,
      toastTone: 'warn',
    }))
    expect(harness.invoke.mock.calls.some(([command]) => command === 'paste_text')).toBe(false)
  })

  it.each([
    { name: 'suppression off and History on', suppress: false, historyEnabled: true },
    { name: 'suppression on and History off', suppress: true, historyEnabled: false },
  ])('shows the dictionary toast for an empty late final ($name)', async ({ suppress, historyEnabled }) => {
    harness.settings.set('suppressLateFinalInsertion', suppress)
    harness.settings.set('historyEnabled', historyEnabled)
    const runId = suppress ? 712 : 711
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, runId)
    harness.invoke.mockClear()

    callbacks.onFinal?.(makeFinal({
      asrText: '',
      llmText: '',
      asrWarning: DEEPGRAM_KEYTERM_LIMIT,
    }))

    await vi.waitFor(() => expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      toastText: t('asr.deepgramKeytermLimitToast'),
      toastTone: 'warn',
    }))
    await settleHistoryWrites()
    expect(harness.invoke.mock.calls.some(([command]) => command === 'paste_text')).toBe(false)
    expect(testSeam(recorder).activeRunId).toBe(0)
  })

  it.each([
    { name: 'History write succeeds', failHistory: false },
    { name: 'History write fails', failHistory: true },
  ])('shows the dictionary toast only for a saved suppressed late final ($name)', async ({ failHistory }) => {
    harness.settings.set('suppressLateFinalInsertion', true)
    const runId = failHistory ? 714 : 713
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, runId)
    if (failHistory) {
      harness.addHistory.mockRejectedValueOnce(new Error('history unavailable'))
    }
    harness.invoke.mockClear()

    callbacks.onFinal?.(makeFinal({ asrWarning: DEEPGRAM_KEYTERM_LIMIT }))

    if (failHistory) {
      await vi.waitFor(() => expect(testSeam(recorder).activeRunId).toBe(0))
      await settleHistoryWrites()
      await vi.waitFor(() => expect(testSeam(recorder).finalizingLateRunId).toBe(0))
      expect(overlayPayloads('present_overlay').some((payload) => (
        String(payload.toastText ?? '').includes(t('asr.deepgramKeytermLimitToast'))
      ))).toBe(false)
    } else {
      await vi.waitFor(() => expect(latestPayload('present_overlay')).toMatchObject({
        state: 'toast',
        toastText: t('asr.deepgramKeytermLimitToast'),
        toastTone: 'warn',
      }))
      await settleHistoryWrites()
    }
    expect(harness.invoke.mock.calls.some(([command]) => command === 'paste_text')).toBe(false)
    expect(testSeam(recorder).activeRunId).toBe(0)
  })

  it('writes late final History metadata from the timed-out snapshot', async () => {
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 715)
    const seam = testSeam(recorder)
    const context = seam.timedOutProcessingContext
    expect(context).not.toBeNull()
    if (!context) throw new Error('expected a timed-out processing context')
    expect(seam.currentPromptResolution).toBeNull()
    expect(seam.currentActiveAppContext).toBeNull()
    seam.timedOutProcessingContext = {
      ...context,
      appContext: {
        processName: 'snapshot-process',
        windowTitle: 'Snapshot Window',
        windowClass: 'SnapshotClass',
      },
      promptResolution: {
        appId: 'snapshot-app',
        appName: 'Snapshot App',
        preset: {
          id: 'snapshot-preset',
          name: 'Snapshot Preset',
          systemPrompt: 'Base',
          builtin: true,
        },
        matchedRule: {
          id: 'snapshot-rule',
          appId: 'snapshot-app',
          name: 'Snapshot Rule',
          enabled: true,
          promptAppend: '',
          matcher: { processNames: ['snapshot-process'] },
        },
        systemPrompt: 'Resolved snapshot prompt',
        summary: 'Snapshot summary',
      },
    }

    callbacks.onFinal?.(makeFinal())
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    await settleHistoryWrites()

    expect(writtenRecords()[0]).toMatchObject({
      processName: 'snapshot-process',
      windowTitle: 'Snapshot Window',
      windowClass: 'SnapshotClass',
      appId: 'snapshot-app',
      appName: 'Snapshot App',
      promptPresetId: 'snapshot-preset',
      promptPresetName: 'Snapshot Preset',
      promptRuleId: 'snapshot-rule',
      promptSummary: 'Snapshot summary',
    })
  })

  it('shows the fallback card when insertion throws after checking the target', async () => {
    // Fault injection: in production disableEscapeAction and PasteService swallow their errors.
    // This pins the defensive catch around the insertion.
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 716, 1, 'processing')
    testSeam(recorder).cachedProbeResult = {
      editable: true,
      hwnd: '0x1',
      process: 'Editor',
      detail: 'editable',
    }
    vi.spyOn(testSeam(recorder).overlayService, 'disableEscapeAction')
      .mockRejectedValue(new Error('escape action unavailable'))

    callbacksFor(recorder).onFinal?.(makeFinal({ asrWarning: DEEPGRAM_KEYTERM_LIMIT }))

    await vi.waitFor(() => expect(overlayPayloads('present_overlay').some((payload) => (
      payload.state === 'fallback'
    ))).toBe(true))
    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'fallback',
      fallbackText: 'recognized words',
      fallbackReason: 'paste_exception',
      warning: t('asr.deepgramKeytermLimitWarning'),
    })
    expect(harness.invoke.mock.calls.some(([command]) => command === 'paste_text')).toBe(false)
    expect(recorder.getState()).toBe('idle')
  })

  it('keeps a late final blocked from new recordings until its insertion finishes', async () => {
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 717)
    const pasteGate = deferred<void>()
    const defaultInvoke = harness.invoke.getMockImplementation()
    harness.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'paste_text') await pasteGate.promise
      return defaultInvoke?.(command, args)
    })

    callbacks.onFinal?.(makeFinal())
    await vi.waitFor(() => expect(
      harness.invoke.mock.calls.some(([command]) => command === 'paste_text'),
    ).toBe(true))
    expect(testSeam(recorder).finalizingLateRunId).toBe(717)

    testSeam(recorder).cachedPresets = [{ id: 'intent', name: 'Intent', systemPrompt: '', builtin: true }]
    const blocked = await startRealRecording(recorder)
    expect(blocked.start).not.toHaveBeenCalled()
    expect(blocked.runId).toBe(717)
    expect(recorder.getState()).toBe('idle')

    pasteGate.resolve()
    await settleHistoryWrites()
    await vi.waitFor(() => expect(testSeam(recorder).finalizingLateRunId).toBe(0))
  })

  it('discards the record and shows no dictionary toast when Esc cancels an empty final write', async () => {
    const runId = 718
    const addHistory = deferred<void>()
    const storage = installHistoryStorage({ addHistory: addHistory.promise })
    const recorder = await createInitializedRecorder()
    await enterProcessing(recorder, runId)

    callbacksFor(recorder).onFinal?.(makeFinal({
      asrText: '',
      llmText: '',
      asrWarning: DEEPGRAM_KEYTERM_LIMIT,
    }))
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    const presentCountBeforeEscape = overlayPayloads('present_overlay').length

    pressEscapeDuringProcessing(runId)
    expect(recorder.getState()).toBe('idle')

    addHistory.resolve()
    await settleHistoryWrites()

    expect(storage.records.size).toBe(0)
    const presentedAfterEscape = overlayPayloads('present_overlay').slice(presentCountBeforeEscape)
    expect(presentedAfterEscape.some((payload) => (
      String(payload.toastText ?? '').includes(t('asr.deepgramKeytermLimitToast'))
    ))).toBe(false)
  })
})

describe('final text delivery', () => {
  const EDITABLE: ProbeResult = {
    editable: true,
    hwnd: '0x1',
    process: 'Editor',
    detail: 'editable',
  }
  const logged = (message: string) =>
    harness.runtimeEvents.mock.calls.filter(([, , text]) => text === message)
  const pasted = () =>
    harness.invoke.mock.calls.filter(([command]) => command === 'paste_text').length
  const escapeModeCalls = () =>
    harness.invoke.mock.calls.filter(([command]) => command === 'set_escape_action_mode')
  const releaseModifier = () => harness.listeners.get('ptt-up')?.({ payload: {
    source: 'test',
    pttSetting: 'ControlRight',
  } })

  function mockPaste(result: unknown, gate?: Promise<void>) {
    const defaultInvoke = harness.invoke.getMockImplementation()
    harness.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command !== 'paste_text') return defaultInvoke?.(command, args)
      if (gate) await gate
      if (result instanceof Error) throw result
      return result
    })
  }

  it('waits for modifier keys to settle before inserting text', async () => {
    const recorder = await createInitializedRecorder()
    await enterProcessing(recorder, 801)
    releaseModifier()
    callbacksFor(recorder).onFinal?.(makeFinal())
    await settleHistoryWrites()

    expect(logged('Waiting for modifier keys to settle before inserting text')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(199)
    expect(pasted()).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    await settleHistoryWrites()

    expect(pasted()).toBe(1)
    expect(recorder.getState()).toBe('idle')
  })

  it('cancels insertion when Esc arrives during the modifier wait', async () => {
    const recorder = await createInitializedRecorder()
    await enterProcessing(recorder, 802)
    releaseModifier()
    callbacksFor(recorder).onFinal?.(makeFinal())
    await settleHistoryWrites()
    expect(logged('Waiting for modifier keys to settle before inserting text')).toHaveLength(1)

    pressEscapeDuringProcessing(802)
    expect(recorder.getState()).toBe('idle')
    const before = escapeModeCalls().length
    await vi.advanceTimersByTimeAsync(200)
    await settleHistoryWrites()

    expect(pasted()).toBe(0)
    expect(escapeModeCalls()).toHaveLength(before)
  })

  it('ignores Esc queued while the text insertion is running', async () => {
    const gate = deferred<void>()
    const recorder = await createInitializedRecorder()
    await enterProcessing(recorder, 803)
    mockPaste({ ok: true, strategy: 'sendinput' }, gate.promise)
    callbacksFor(recorder).onFinal?.(makeFinal())
    await vi.waitFor(() => expect(pasted()).toBe(1))

    pressEscapeDuringProcessing(803)
    expect(recorder.getState()).toBe('processing')
    gate.resolve()
    await settleHistoryWrites()

    expect(recorder.getState()).toBe('idle')
    expect(logged('External text insertion succeeded')).toHaveLength(1)
    expect(harness.deleteHistory).not.toHaveBeenCalled()
  })

  it('shows one combined toast when AI cleanup fails with a dictionary warning', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 804)
    testSeam(recorder).cachedProbeResult = EDITABLE
    callbacksFor(recorder).onFinal?.(makeFinal({
      aiSource: 'custom',
      aiStatus: 'failed',
      aiFailureReason: 'timeout',
      asrWarning: DEEPGRAM_KEYTERM_LIMIT,
    }))
    await settleHistoryWrites()

    expect(pasted()).toBe(1)
    const toasts = overlayPayloads('present_overlay').filter((payload) => payload.state === 'toast')
    expect(toasts.map((payload) => payload.toastText)).toEqual([
      `${t('overlay.toastAiCleanupTimeout')} · ${t('asr.deepgramKeytermLimitToast')}`,
    ])
  })

  it.each([
    {
      name: 'reason',
      result: { ok: false, reason: 'focus_changed' },
      reason: 'focus_changed',
      level: 'warn',
    },
    {
      name: 'no reason',
      result: { ok: false },
      reason: 'paste_failed',
      level: 'warn',
    },
    {
      name: 'command throws',
      result: new Error('ipc down'),
      reason: 'paste_exception',
      level: 'error',
    },
  ])('shows the fallback card when paste fails ($name)', async ({ result, reason, level }) => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 805)
    testSeam(recorder).cachedProbeResult = EDITABLE
    mockPaste(result)
    callbacksFor(recorder).onFinal?.(makeFinal({ asrWarning: DEEPGRAM_KEYTERM_LIMIT }))
    await settleHistoryWrites()

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'fallback',
      fallbackText: 'recognized words',
      fallbackReason: reason,
      warning: t('asr.deepgramKeytermLimitWarning'),
    })
    expect(logged('External text insertion failed; showing fallback card')
      .map(([loggedLevel]) => loggedLevel)).toEqual([level])
  })

  it.each([
    {
      name: 'Esc',
      dismiss: (token: number) => {
        harness.listeners.get('escape-action')?.({ payload: { mode: 'dismiss_fallback', token } })
      },
      stale: 'Ignored stale Esc fallback dismissal',
    },
    {
      name: 'close button',
      dismiss: (token: number) => dismissOverlayCard(token),
      stale: 'Ignored stale overlay card dismissal',
    },
  ])('closes the fallback card once with $name and ignores a second dismissal', async ({
    dismiss,
    stale,
  }) => {
    const recorder = await createInitializedRecorder()
    await enterProcessing(recorder, 806)
    testSeam(recorder).cachedProbeResult = { ...EDITABLE, editable: false }
    callbacksFor(recorder).onFinal?.(makeFinal())
    await settleHistoryWrites()
    const hidden = () => harness.invoke.mock.calls
      .filter(([command]) => command === 'hide_overlay').length

    expect(recorder.getState()).toBe('idle')
    expect(testSeam(recorder).activeRunId).toBe(0)
    expect(latestPayload('present_overlay')).toMatchObject({ state: 'fallback', cardToken: 806 })
    expect(hidden()).toBe(0)

    await dismiss(806)
    expect(hidden()).toBe(1)
    await dismiss(806)
    expect(hidden()).toBe(1)
    expect(logged(stale)).toEqual([
      ['info', 'recorder', stale, { token: 806, activeFallbackToken: 0 }],
    ])
  })

  it.each([
    { name: 'inserted', editable: true },
    { name: 'fallback', editable: false },
  ])('does not reset the idle recorder after a $name late final', async ({ editable }) => {
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 807)
    const seam = testSeam(recorder)
    if (!seam.timedOutProcessingContext) throw new Error('expected a timed-out run')
    seam.timedOutProcessingContext = {
      ...seam.timedOutProcessingContext,
      probeResult: { ...EDITABLE, editable },
    }
    harness.runtimeEvents.mockClear()
    callbacks.onFinal?.(makeFinal())
    await settleHistoryWrites()

    expect(pasted()).toBe(editable ? 1 : 0)
    expect(testSeam(recorder).activeRunId).toBe(0)
    expect(logged('Reset to idle')).toEqual([])
  })

  it.each<{
    name: string
    mode: WorkMode
    settings?: Record<string, unknown>
    result: Partial<FinalResult>
    expected: Record<string, unknown>
  }>([
    {
      name: 'server repository name',
      mode: 'server',
      result: {
        asrModel: 'Qwen/Qwen3-ASR-1.7B',
        asrEngine: 'qwen',
        aiSource: 'server',
        aiStatus: 'applied',
      },
      expected: {
        asrProvider: 'Qwen3-ASR-1.7B',
        aiProvider: 'server',
        aiModel: undefined,
        aiSource: 'server',
        aiStatus: 'applied',
      },
    },
    {
      name: 'server engine only',
      mode: 'server',
      result: { asrEngine: 'sensevoice', aiSource: 'none' },
      expected: { asrProvider: 'sensevoice', aiProvider: undefined },
    },
    {
      name: 'server custom AI',
      mode: 'server',
      result: {
        aiSource: 'custom',
        aiStatus: 'applied',
        aiProvider: 'ollama',
        aiModel: 'qwen3',
      },
      expected: {
        asrProvider: 'server',
        aiProvider: 'ollama',
        aiModel: 'qwen3',
        aiSource: 'custom',
        aiStatus: 'applied',
      },
    },
    {
      name: 'cloud result wins',
      mode: 'cloud_api',
      settings: { 'cloudAi.provider': 'openrouter', 'cloudAi.model': 'model-x' },
      result: {
        asrEngine: 'openai_transcribe',
        asrModel: 'gpt-4o-transcribe',
        aiProvider: 'gemini',
        aiModel: 'flash',
        aiSource: 'custom',
        aiStatus: 'applied',
      },
      expected: {
        asrProvider: 'gpt-4o-transcribe',
        aiProvider: 'gemini',
        aiModel: 'flash',
        aiSource: 'custom',
        aiStatus: 'applied',
      },
    },
    {
      name: 'cloud custom endpoint',
      mode: 'cloud_api',
      result: { asrEngine: 'openai_compat', asrModel: 'local-whisper' },
      expected: { asrProvider: 'openai_compat:local-whisper' },
    },
    {
      name: 'local without AI',
      mode: 'local',
      settings: {
        'localAsr.modelId': 'parakeet',
        aiEnabled: false,
        'cloudAi.provider': 'openrouter',
        'cloudAi.model': 'model-x',
      },
      result: {},
      expected: { asrProvider: 'parakeet', aiProvider: undefined, aiModel: undefined },
    },
    {
      name: 'local AI from settings',
      mode: 'local',
      settings: { aiEnabled: true, 'cloudAi.provider': 'openrouter', 'cloudAi.model': 'model-x' },
      result: {},
      expected: { aiProvider: 'openrouter', aiModel: 'model-x' },
    },
    {
      name: 'local result wins',
      mode: 'local',
      settings: { aiEnabled: true, 'cloudAi.provider': 'openrouter', 'cloudAi.model': 'model-x' },
      result: {
        aiProvider: 'gemini',
        aiModel: 'flash',
        aiSource: 'custom',
        aiStatus: 'failed',
      },
      expected: {
        aiProvider: 'gemini',
        aiModel: 'flash',
        aiSource: 'custom',
        aiStatus: 'failed',
      },
    },
  ])('records final provider metadata for $name', async ({ mode, settings, result, expected }) => {
    for (const [key, value] of Object.entries(settings ?? {})) harness.settings.set(key, value)
    const provider = await switchProvider(mode)
    vi.spyOn(provider, 'isReady').mockReturnValue(true)
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 811)
    callbacksFor(recorder).onFinal?.(makeFinal(result))
    await settleHistoryWrites()

    expect(writtenRecords()).toHaveLength(1)
    const record = writtenRecords()[0] ?? {}
    for (const [key, value] of Object.entries(expected)) {
      expect([key, record[key]]).toEqual([key, value])
    }
    expect(record.workMode).toBe(mode)
  })

  it('pastes the original selection unchanged when the server ignored the edit context', async () => {
    const transform = vi.spyOn(textPostProcess, 'applyTextTransforms')
      .mockResolvedValue('transformed')
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 831)
    testSeam(recorder).cachedProbeResult = EDITABLE
    testSeam(recorder).currentActiveAppContext = {
      processName: 'Editor',
      windowTitle: 'Notes',
      windowClass: 'Editor',
      textContext: {
        source: 'uia',
        textBefore: '',
        selectedText: 'original selection',
        textAfter: '',
        selectionTruncated: false,
      },
    }
    callbacksFor(recorder).onFinal?.(makeFinal({
      asrText: 'make it shorter',
      llmText: 'make it shorter',
    }))
    await settleHistoryWrites()

    expect(harness.invoke).toHaveBeenCalledWith('paste_text', expect.objectContaining({
      text: 'original selection',
    }))
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(1)
    expect(transform).not.toHaveBeenCalled()
  })

  it.each<{
    name: string
    final: Partial<FinalResult>
    transform: (text: string) => Promise<string>
    shown: Record<string, unknown>
  }>([
    {
      name: 'no-speech toast',
      final: { asrText: '', llmText: '' },
      transform: async (text: string) => text,
      shown: { state: 'toast', toastText: en['overlay.toastNoSpeech'] },
    },
    {
      name: 'no-speech toast after a transform failure',
      final: { asrText: '', llmText: '' },
      transform: async (): Promise<string> => {
        throw new Error('transform failed')
      },
      shown: { state: 'toast', toastText: en['overlay.toastNoSpeech'] },
    },
    {
      name: 'empty-after-processing card',
      final: {},
      transform: async () => '',
      shown: {
        state: 'failure',
        failureTitle: en['recorder.emptyAfterProcessingTitle'],
      },
    },
  ])('keeps the $name on screen when the recorder returns to idle', async ({
    final,
    transform,
    shown,
  }) => {
    vi.spyOn(textPostProcess, 'applyTextTransforms').mockImplementation(transform)
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 832)
    callbacksFor(recorder).onFinal?.(makeFinal(final))
    await settleHistoryWrites()

    expect(recorder.getState()).toBe('idle')
    expect(latestPayload('present_overlay')).toMatchObject(shown)
    // A toast leaves through the exit animation, so a wrong hide reaches the native side late.
    await vi.advanceTimersByTimeAsync(OVERLAY_EXIT_HIDE_DELAY_MS)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'hide_overlay')).toHaveLength(0)
  })

  it('shows a warning from the grace period after inserting a late final', async () => {
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 833)
    callbacks.onWarning?.(DEEPGRAM_KEYTERM_LIMIT)
    callbacks.onFinal?.(makeFinal())
    await settleHistoryWrites()

    expect(harness.invoke).toHaveBeenCalledWith('paste_text', expect.objectContaining({
      text: 'recognized words',
    }))
    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      toastText: t('asr.deepgramKeytermLimitToast'),
    })
  })
})

describe('stop and processing timeout', () => {
  it('stops the listening ticker when recording stops', async () => {
    configureRealPromptFixture()
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    const recording = await startRealRecording(recorder)
    vi.spyOn(recording.provider, 'stop').mockReturnValue(true)
    const seam = testSeam(recorder)
    seam.audioSentSamples = 16_000
    seam.recordedChunks = [new ArrayBuffer(32_000)]
    seam.recordStartPerf = performance.now() - 1_000

    await seam.stopRecording()
    expect(overlayPayloads('update_overlay_state').some((payload) => payload.state === 'thinking')).toBe(true)
    const overlayCount = overlayPayloads('update_overlay_state').length

    await vi.advanceTimersByTimeAsync(200)

    expect(overlayPayloads('update_overlay_state').slice(overlayCount).some((payload) => (
      payload.state === 'listening'
    ))).toBe(false)
    expect(latestPayload('update_overlay_state')).toMatchObject({ state: 'thinking' })
  })

  it('restores system output right after capture stops, before the final arrives', async () => {
    configureRealPromptFixture()
    harness.settings.set('muteSystemAudioWhileRecording', true)
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    const recording = await startRealRecording(recorder)
    vi.spyOn(recording.provider, 'stop').mockReturnValue(true)
    await vi.advanceTimersByTimeAsync(250)
    expect(harness.invoke).toHaveBeenCalledWith('mute_system_output')
    const seam = testSeam(recorder)
    seam.audioSentSamples = 16_000
    seam.recordedChunks = [new ArrayBuffer(32_000)]
    seam.recordStartPerf = performance.now() - 1_000

    await seam.stopRecording()

    expect(recorder.getState()).toBe('processing')
    expect(harness.invoke.mock.calls.filter(([command]) => (
      command === 'restore_system_output'
    ))).toHaveLength(1)
  })

  it('cancels a short server recording, finishes its run and reconnects', async () => {
    const provider = await switchProvider('server')
    vi.spyOn(provider, 'isReady').mockReturnValue(false)
    const connect = vi.spyOn(provider, 'connect').mockResolvedValue(undefined)
    const cancel = vi.spyOn(provider, 'cancel').mockImplementation(() => undefined)
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 804, 0.3, 'recording')

    await testSeam(recorder).stopRecording()

    expect(cancel).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledTimes(1)
    expect(testSeam(recorder).activeRunId).toBe(0)
    expect(recorder.getState()).toBe('idle')
  })

  it.each([
    { stage: 'recording', pressEscape: pressEscapeWhileRecording },
    { stage: 'processing', pressEscape: pressEscapeDuringProcessing },
  ] as const)('reopens the server connection after Esc during $stage', async ({ stage, pressEscape }) => {
    const provider = await switchProvider('server')
    let connected = true
    vi.spyOn(provider, 'isReady').mockImplementation(() => connected)
    vi.spyOn(provider, 'connect').mockImplementation(async () => { connected = true })
    vi.spyOn(provider, 'cancel').mockImplementation(() => { connected = false })
    vi.spyOn(provider, 'disconnect').mockImplementation(() => undefined)
    vi.spyOn(provider, 'stop').mockReturnValue(true)
    const recorder = new RecorderOrchestrator()
    await recorder.init()
    prepareRun(recorder, 805, 1, 'recording')
    if (stage === 'processing') await testSeam(recorder).stopRecording()
    expect(recorder.getState()).toBe(stage)

    pressEscape(805)

    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
    expect(provider.cancel).toHaveBeenCalledTimes(1)
    expect(provider.isReady()).toBe(true)
    recorder.cleanup()
  })

  it('shows processing duration and enables Esc for the stopped run', async () => {
    const provider = await switchProvider('cloud_api')
    vi.spyOn(provider, 'stop').mockReturnValue(true)
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 806, 1.25, 'recording')

    await testSeam(recorder).stopRecording()

    expect(latestPayload('update_overlay_state')).toMatchObject({
      state: 'thinking',
      elapsedSec: 1.25,
    })
    expect(harness.invoke).toHaveBeenCalledWith('set_escape_action_mode', {
      mode: 'cancel_processing',
      token: 806,
    })
  })

  it('stores the run metadata in the timeout record', async () => {
    const provider = await switchProvider('cloud_api')
    vi.spyOn(provider, 'stop').mockReturnValue(true)
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 807, 1, 'recording')
    const seam = testSeam(recorder)
    seam.currentActiveAppContext = {
      processName: 'snapshot-process',
      windowTitle: 'Snapshot Window',
      windowClass: 'SnapshotClass',
    }
    seam.currentPromptResolution = {
      appId: 'snapshot-app',
      appName: 'Snapshot App',
      preset: {
        id: 'snapshot-preset',
        name: 'Snapshot Preset',
        systemPrompt: 'Base',
        builtin: true,
      },
      systemPrompt: 'Resolved snapshot prompt',
      summary: 'Snapshot summary',
    }

    await seam.stopRecording()
    await vi.advanceTimersByTimeAsync(30_500)
    await vi.advanceTimersByTimeAsync(15_000)
    await settleHistoryWrites()

    expect(writtenRecords()).toHaveLength(1)
    expect(writtenRecords()[0]).toMatchObject({
      failReasonCode: 'processing_timeout',
      processName: 'snapshot-process',
      windowTitle: 'Snapshot Window',
      appId: 'snapshot-app',
      appName: 'Snapshot App',
      promptPresetId: 'snapshot-preset',
      promptPresetName: 'Snapshot Preset',
      promptSummary: 'Snapshot summary',
    })
  })

  it('inserts a late final using the probe captured at start', async () => {
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 808)
    const defaultInvoke = harness.invoke.getMockImplementation()
    harness.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'get_probe_result') {
        return { editable: false, hwnd: '0x1', process: 'Editor', detail: 'not_editable' }
      }
      return defaultInvoke?.(command, args)
    })

    callbacks.onFinal?.(makeFinal())
    await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledWith(
      'paste_text',
      expect.objectContaining({ text: 'recognized words' }),
    ))

    expect(harness.invoke.mock.calls.some(([command]) => command === 'get_probe_result')).toBe(false)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'fallback')).toBe(false)
    await settleHistoryWrites()
  })

  it('skips the timeout record when the grace timer fires while a late final is writing', async () => {
    const historyGate = deferred<void>()
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 809)
    try {
      await vi.advanceTimersByTimeAsync(14_000)
      harness.addHistory.mockImplementation(() => historyGate.promise)
      callbacks.onFinal?.(makeFinal())
      await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))

      await vi.advanceTimersByTimeAsync(1_000)
      expect(overlayPayloads('present_overlay').some((payload) => (
        payload.failureTitle === t('recorder.processingTimeoutTitle')
      ))).toBe(false)

      historyGate.resolve()
      await settleHistoryWrites()
      await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledWith(
        'paste_text',
        expect.objectContaining({ text: 'recognized words' }),
      ))

      expect(writtenRecords()).toHaveLength(1)
      expect(writtenRecords()[0]).toMatchObject({ asrText: 'recognized words' })
    } finally {
      historyGate.resolve()
      await settleHistoryWrites()
    }
  })

  it('retires the provider session when the grace period expires', async () => {
    const provider = await switchProvider('server')
    vi.spyOn(provider, 'isReady').mockReturnValue(false)
    const connect = vi.spyOn(provider, 'connect').mockResolvedValue(undefined)
    const cancel = vi.spyOn(provider, 'cancel').mockImplementation(() => undefined)
    vi.spyOn(provider, 'stop').mockReturnValue(true)
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 810, 1, 'recording')
    const seam = testSeam(recorder)
    seam.recordStartPerf = performance.now() - 1_000

    await seam.stopRecording()
    await vi.advanceTimersByTimeAsync(15_500)
    expect(recorder.getState()).toBe('idle')
    expect(seam.timedOutProcessingContext?.runId).toBe(810)

    cancel.mockClear()
    connect.mockClear()
    await vi.advanceTimersByTimeAsync(15_000)
    await settleHistoryWrites()

    expect(overlayPayloads('present_overlay').some((payload) => (
      payload.failureTitle === t('recorder.processingTimeoutTitle')
    ))).toBe(true)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('cancels the processing deadline on cleanup', async () => {
    const recorder = new RecorderOrchestrator()
    await enterProcessing(recorder, 811)

    recorder.cleanup()
    await vi.advanceTimersByTimeAsync(31_000)

    expect(recorder.getState()).toBe('processing')
    expect(testSeam(recorder).timedOutProcessingContext).toBeNull()
    expect(harness.runtimeEvents).not.toHaveBeenCalledWith(
      'warn',
      'recorder',
      'Processing timed out; returning to idle',
      expect.anything(),
    )
  })

  it('rejects a late final after the grace window and leaves the snapshot to the grace timer', async () => {
    const recorder = new RecorderOrchestrator()
    const runId = 812
    const callbacks = await enterTimeoutGrace(recorder, runId)
    const seam = testSeam(recorder)
    const context = seam.timedOutProcessingContext
    expect(context).not.toBeNull()
    if (!context) throw new Error('expected a timed-out processing context')
    vi.setSystemTime(context.timedOutAt + 15_001)

    callbacks.onFinal?.(makeFinal())
    await settleHistoryWrites()

    expect(harness.invoke.mock.calls.some(([command]) => command === 'paste_text')).toBe(false)
    expect(harness.addHistory).not.toHaveBeenCalled()
    expect(seam.timedOutProcessingContext?.runId).toBe(runId)

    await vi.advanceTimersByTimeAsync(15_000)
    await settleHistoryWrites()

    expect(overlayPayloads('present_overlay').some((payload) => (
      payload.failureTitle === t('recorder.processingTimeoutTitle')
    ))).toBe(true)
    expect(writtenRecords()).toHaveLength(1)
    expect(writtenRecords()[0]).toMatchObject({ failReasonCode: 'processing_timeout' })
  })

  it('accepts a late final exactly at the grace window boundary', async () => {
    const recorder = new RecorderOrchestrator()
    const runId = 813
    const callbacks = await enterTimeoutGrace(recorder, runId)
    const seam = testSeam(recorder)
    const context = seam.timedOutProcessingContext
    expect(context).not.toBeNull()
    if (!context) throw new Error('expected a timed-out processing context')
    vi.setSystemTime(context.timedOutAt + 15_000)

    callbacks.onFinal?.(makeFinal())
    await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledWith(
      'paste_text',
      expect.objectContaining({ text: 'recognized words' }),
    ))
    await settleHistoryWrites()
    expect(seam.timedOutProcessingContext).toBeNull()

    await vi.advanceTimersByTimeAsync(15_000)
    await settleHistoryWrites()

    expect(overlayPayloads('present_overlay').some((payload) => (
      payload.failureTitle === t('recorder.processingTimeoutTitle')
    ))).toBe(false)
    expect(writtenRecords()).toHaveLength(1)
    expect(writtenRecords()[0]).toMatchObject({ asrText: 'recognized words' })
  })
})

describe('microphone keep-ready', () => {
  it('holds the active endpoint after a successful start when the setting is enabled', async () => {
    configureRealPromptFixture()
    harness.settings.set('micKeepReady', true)
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()

    await startRealRecording(recorder)

    expect(harness.invoke).toHaveBeenCalledWith('mic_keeper_hold', { label: 'Microphone' })
  })

  it('does not hold the endpoint when the setting is disabled', async () => {
    configureRealPromptFixture()
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()

    await startRealRecording(recorder)

    expect(harness.invoke.mock.calls.some(([command]) => command === 'mic_keeper_hold')).toBe(false)
  })

  it('releases the held endpoint when a refresh turns the setting off', async () => {
    harness.settings.set('micKeepReady', true)
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    harness.invoke.mockClear()

    harness.settings.set('micKeepReady', false)
    await recorder.refreshRuntimeSettings()

    expect(harness.invoke).toHaveBeenCalledWith('mic_keeper_release')
  })
})

describe('provider callback guards and outcomes', () => {
  it('pushes partial ASR only while recording', () => {
    const recorder = new RecorderOrchestrator()
    const callbacks = callbacksFor(recorder)
    const setStreamingText = vi.spyOn(testSeam(recorder).overlayService, 'setStreamingText')
    prepareRun(recorder, 501, 1, 'recording')

    callbacks.onPartialASR?.('live partial')
    expect(setStreamingText).toHaveBeenCalledWith('live partial')

    setStreamingText.mockClear()
    testSeam(recorder).state = 'processing'
    callbacks.onPartialASR?.('late partial')
    testSeam(recorder).state = 'idle'
    callbacks.onPartialASR?.('idle partial')
    expect(setStreamingText).not.toHaveBeenCalled()
  })

  it('treats whitespace-only ASR as an empty result', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 502, 1, 'processing')

    callbacksFor(recorder).onASR?.({ text: ' \n\t ', asrMs: 7, durationSec: 1 })

    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(overlayPayloads('present_overlay').some((payload) => (
      payload.state === 'toast' && String(payload.toastText).includes(t('overlay.toastNoSpeech'))
    ))).toBe(true))
    expect(harness.addHistory.mock.calls[0]?.[0]).toMatchObject({
      asrText: '',
      llmText: '',
      isEmpty: true,
      failReasonCode: 'no_transcript',
    })
    expect(recorder.getState()).toBe('idle')
  })

  it('stops the processing timeout once an empty ASR result is terminal', async () => {
    const historyGate = deferred<void>()
    const recorder = new RecorderOrchestrator()
    try {
      await enterProcessing(recorder, 503)
      harness.addHistory.mockReturnValueOnce(historyGate.promise)

      callbacksFor(recorder).onASR?.({ text: '', asrMs: 5, durationSec: 1 })
      expect(testSeam(recorder).processingTimeoutId).toBeNull()
      await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
      await vi.advanceTimersByTimeAsync(31_000)

      expect(recorder.getState()).toBe('processing')
      expect(testSeam(recorder).timedOutProcessingContext).toBeNull()
      expect(testSeam(recorder).processingTimeoutId).toBeNull()
      expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    } finally {
      historyGate.resolve()
      await settleHistoryWrites()
    }
  })

  it('keeps the canceled toast when Esc cancels while the empty history write is pending', async () => {
    const historyGate = deferred<void>()
    const recorder = await createInitializedRecorder()
    try {
      await enterProcessing(recorder, 504)
      const showNoSpeech = vi.spyOn(testSeam(recorder).overlayService, 'showNoSpeech')
      harness.addHistory.mockReturnValueOnce(historyGate.promise)

      callbacksFor(recorder).onASR?.({ text: '', asrMs: 4, durationSec: 1 })
      await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
      expect(recorder.getState()).toBe('processing')

      pressEscapeDuringProcessing(504)
      expect(recorder.getState()).toBe('idle')
      expect(testSeam(recorder).activeRunId).toBe(0)

      historyGate.resolve()
      await settleHistoryWrites()

      expect(showNoSpeech).not.toHaveBeenCalled()
      expect(overlayPayloads('present_overlay').some((payload) => (
        String(payload.toastText).includes(t('overlay.toastNoSpeech'))
      ))).toBe(false)
      expect(overlayPayloads('present_overlay').filter((payload) => (
        String(payload.toastText).includes(t('overlay.toastCanceled'))
      ))).toHaveLength(1)
    } finally {
      historyGate.resolve()
      await settleHistoryWrites()
    }
  })

  it('omits the empty record audio duration when there is no local audio and formats a custom ASR provider', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 505, 0, 'processing')
    testSeam(recorder).recordedChunks = []

    callbacksFor(recorder).onASR?.({
      text: '',
      asrMs: 3,
      durationSec: 1,
      asrEngine: 'openai_compat',
      asrModel: 'custom-model-x',
    })

    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    const record = harness.addHistory.mock.calls[0]?.[0] as Record<string, unknown>
    expect(record.audioDurationSec).toBeUndefined()
    expect(record.asrProvider).toBe('openai_compat:custom-model-x')
    await settleHistoryWrites()
  })

  it('retires the timed-out provider session and reconnects a server socket on a late final', async () => {
    const provider = await switchProvider('server')
    vi.spyOn(provider, 'isReady').mockReturnValue(false)
    const connect = vi.spyOn(provider, 'connect').mockResolvedValue(undefined)
    const cancel = vi.spyOn(provider, 'cancel').mockImplementation(() => undefined)
    vi.spyOn(provider, 'stop').mockReturnValue(true)
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 506, 1, 'recording')
    const seam = testSeam(recorder)
    seam.recordStartPerf = performance.now() - 1_000
    seam.cachedProbeResult = { editable: true, hwnd: '0x1', process: 'Editor', detail: 'editable' }

    await seam.stopRecording()
    await vi.advanceTimersByTimeAsync(15_500)
    expect(recorder.getState()).toBe('idle')
    expect(seam.timedOutProcessingContext?.runId).toBe(506)

    cancel.mockClear()
    connect.mockClear()
    callbacksFor(recorder).onFinal?.(makeFinal())

    expect(cancel).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledTimes(1)
    expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(connect.mock.invocationCallOrder[0])
    expect(seam.timedOutProcessingContext).toBeNull()
    await settleHistoryWrites()
  })

  it('stops the processing timeout as soon as the first final arrives', async () => {
    const historyGate = deferred<void>()
    const recorder = new RecorderOrchestrator()
    try {
      await enterProcessing(recorder, 507)
      harness.addHistory.mockReturnValueOnce(historyGate.promise)
      harness.invoke.mockClear()

      callbacksFor(recorder).onFinal?.(makeFinal())
      expect(testSeam(recorder).processingTimeoutId).toBeNull()
      await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
      await vi.advanceTimersByTimeAsync(31_000)

      expect(recorder.getState()).toBe('processing')
      expect(testSeam(recorder).timedOutProcessingContext).toBeNull()
      expect(testSeam(recorder).processingTimeoutId).toBeNull()
      expect(harness.invoke.mock.calls.some(([command]) => command === 'paste_text')).toBe(false)

      historyGate.resolve()
      await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledWith(
        'paste_text',
        expect.objectContaining({ text: 'recognized words' }),
      ))
    } finally {
      historyGate.resolve()
      await settleHistoryWrites()
    }
  })

  it('resets quietly when onDone arrives without results for a short recording', () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 508, 0.4)

    callbacksFor(recorder).onDone?.()

    expect(recorder.getState()).toBe('idle')
    expect(testSeam(recorder).activeRunId).toBe(0)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    expect(overlayPayloads('update_overlay_state').some((payload) => payload.state === 'failure')).toBe(false)
  })

  it('disables Esc before a short recording finishes stopping after a provider error', async () => {
    const stopGate = deferred<void>()
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 509, 0.4, 'recording')
    harness.stopCapture.mockReturnValueOnce(stopGate.promise)
    harness.invoke.mockClear()

    try {
      callbacksFor(recorder).onError?.('HTTP 500 provider failure')

      expect(harness.stopCapture).toHaveBeenCalledTimes(1)
      expect(recorder.getState()).toBe('processing')
      expect(harness.invoke).toHaveBeenCalledWith('set_escape_action_mode', { mode: 'off', token: 0 })
      expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    } finally {
      stopGate.resolve()
      await flushMicrotasks()
    }
  })

  it.each([
    {
      name: 'an idle recorder with an active run id',
      state: 'idle' as const,
      runId: 510,
      activeRunId: 510,
    },
    {
      name: 'a recording with an invalidated run id',
      state: 'recording' as const,
      runId: 510,
      activeRunId: 0,
    },
  ])('ignores a provider error for $name', async ({ state, runId, activeRunId }) => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, runId, 1, 'recording')
    testSeam(recorder).state = state
    testSeam(recorder).activeRunId = activeRunId

    callbacksFor(recorder).onError?.('HTTP 500 provider failure')
    await settleHistoryWrites()

    expect(recorder.getState()).toBe(state)
    expect(testSeam(recorder).activeRunId).toBe(activeRunId)
    expect(harness.stopCapture).not.toHaveBeenCalled()
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    expect(harness.addHistory).not.toHaveBeenCalled()
  })

  it('ignores an empty ASR result outside processing', async () => {
    const recorder = new RecorderOrchestrator()
    const callbacks = await enterTimeoutGrace(recorder, 511)
    expect(recorder.getState()).toBe('idle')
    expect(testSeam(recorder).timedOutProcessingContext?.runId).toBe(511)

    callbacks.onASR?.({ text: '', asrMs: 4, durationSec: 1 })
    await settleHistoryWrites()

    expect(recorder.getState()).toBe('idle')
    expect(testSeam(recorder).activeRunId).toBe(511)
    expect(testSeam(recorder).timedOutProcessingContext?.runId).toBe(511)
    expect(harness.addHistory).not.toHaveBeenCalled()
    expect(overlayPayloads('present_overlay').some((payload) => (
      payload.state === 'toast' && String(payload.toastText).includes(t('overlay.toastNoSpeech'))
    ))).toBe(false)
  })

  it('updates the onDone failure card recovery after history is saved', async () => {
    const historyGate = deferred<void>()
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 512, 1)
    harness.addHistory.mockReturnValueOnce(historyGate.promise)

    try {
      callbacksFor(recorder).onDone?.()
      expect(overlayPayloads('present_overlay').some((payload) => (
        payload.state === 'failure' && payload.cardToken === 512
      ))).toBe(true)
      await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
      expect(overlayPayloads('update_overlay_state').some((payload) => (
        payload.state === 'failure' && payload.cardToken === 512 && payload.failureRecovery === 'history'
      ))).toBe(false)

      historyGate.resolve()
      await vi.waitFor(() => expect(overlayPayloads('update_overlay_state').some((payload) => (
        payload.state === 'failure' && payload.cardToken === 512 && payload.failureRecovery === 'history'
      ))).toBe(true))
    } finally {
      historyGate.resolve()
      await settleHistoryWrites()
    }
  })

  it('shows the Deepgram keyterm toast when the empty ASR result carries the warning', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 513, 1, 'processing')

    callbacksFor(recorder).onASR?.({
      text: '',
      asrMs: 10,
      durationSec: 1,
      asrWarning: DEEPGRAM_KEYTERM_LIMIT,
    })
    await vi.waitFor(() => expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'toast')).toBe(true))

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      toastText: `${t('overlay.toastNoSpeech')} · ${t('asr.deepgramKeytermLimitToast')}`,
      toastTone: 'warn',
    })
  })

  it('ignores onDone while recording', async () => {
    const recorder = new RecorderOrchestrator()
    prepareRun(recorder, 514, 1, 'recording')

    callbacksFor(recorder).onDone?.()
    await flushMicrotasks()

    expect(recorder.getState()).toBe('recording')
    expect(testSeam(recorder).activeRunId).toBe(514)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'failure')).toBe(false)
    expect(harness.addHistory).not.toHaveBeenCalled()
  })

  it('restores system output immediately when a provider error stops a muted recording', async () => {
    configureRealPromptFixture()
    harness.settings.set('muteSystemAudioWhileRecording', true)
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    await startRealRecording(recorder)
    const stopGate = deferred<void>()
    harness.stopCapture.mockReturnValueOnce(stopGate.promise)

    try {
      await vi.advanceTimersByTimeAsync(250)
      expect(harness.invoke).toHaveBeenCalledWith('mute_system_output')
      const restoresBefore = harness.invoke.mock.calls.filter(([command]) => command === 'restore_system_output').length
      expect(restoresBefore).toBe(0)

      callbacksFor(recorder).onError?.('provider failure')

      expect(recorder.getState()).toBe('processing')
      expect(harness.stopCapture).toHaveBeenCalledTimes(1)
      expect(harness.invoke.mock.calls.filter(([command]) => command === 'restore_system_output')).toHaveLength(1)
    } finally {
      stopGate.resolve()
      await flushMicrotasks()
      recorder.cleanup()
    }
  })
})

describe('system output mute during a recording', () => {
  async function startMutedRecording(enabled = true) {
    configureRealPromptFixture()
    harness.settings.set('muteSystemAudioWhileRecording', enabled)
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    const { runId } = await startRealRecording(recorder)
    expect(recorder.getState()).toBe('recording')
    return { recorder, runId }
  }

  function muteCommands() {
    return harness.invoke.mock.calls.map(([command]) => command)
      .filter((command) => command === 'mute_system_output' || command === 'restore_system_output')
  }

  it('mutes 250 ms into the recording, after the ready tone', async () => {
    await startMutedRecording()
    await vi.advanceTimersByTimeAsync(249)
    expect(muteCommands()).toEqual([])

    await vi.advanceTimersByTimeAsync(1)
    expect(muteCommands()).toEqual(['mute_system_output'])
  })

  it('leaves the output alone when the setting is off', async () => {
    await startMutedRecording(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(muteCommands()).toEqual([])
  })

  it('never mutes when the recording is canceled before the delay has passed', async () => {
    const { recorder, runId } = await startMutedRecording()
    await cancelRealRecording(recorder, runId)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(muteCommands()).toEqual([])
  })

  it('restores the output at the cancel, before the capture has stopped', async () => {
    const { recorder, runId } = await startMutedRecording()
    await vi.advanceTimersByTimeAsync(250)
    const captureStopped = deferred<void>()
    harness.stopCapture.mockReturnValueOnce(captureStopped.promise)

    const canceling = cancelRealRecording(recorder, runId)
    expect(muteCommands()).toEqual(['mute_system_output', 'restore_system_output'])

    captureStopped.resolve()
    await canceling
    expect(muteCommands()).toHaveLength(2)
  })

  it('restores the output when the recorder is cleaned up during a recording', async () => {
    const { recorder } = await startMutedRecording()
    await vi.advanceTimersByTimeAsync(250)

    recorder.cleanup()

    expect(muteCommands()).toEqual(['mute_system_output', 'restore_system_output'])
  })

  it('asks for the restore even after a failed mute', async () => {
    const defaultInvoke = harness.invoke.getMockImplementation()
    harness.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'mute_system_output') throw new Error('no output device')
      return defaultInvoke?.(command, args)
    })
    const { recorder, runId } = await startMutedRecording()
    await vi.advanceTimersByTimeAsync(250)

    await cancelRealRecording(recorder, runId)

    expect(muteCommands()).toEqual(['mute_system_output', 'restore_system_output'])
  })
})

describe('recording accumulator', () => {
  function zerosFrame() {
    return new Int16Array(4_000)
  }

  function positiveFrame() {
    return new Int16Array(4_000).fill(1_000)
  }

  function alternatingPeakFrame() {
    const frame = new Int16Array(4_000)
    for (let index = 0; index < frame.length; index += 2) frame[index] = -16_384
    return frame
  }

  function captureAt(index: number) {
    const call = harness.startCapture.mock.calls[index]
    if (!call) throw new Error(`Expected capture call ${index}`)
    return {
      onData: call[1] as (buffer: ArrayBuffer) => void,
      onFrame: call[3] as (frame: Int16Array) => void,
    }
  }

  async function startRecorderWithHistory() {
    configureRealPromptFixture()
    harness.settings.set('historyEnabled', true)
    harness.settings.set('audioRetentionEnabled', true)
    const storage = installHistoryStorage()
    // The fake clock starts at 0, and elapsedSecFromPerf treats a zero start as "not
    // started", which would make the hold time 0.
    await vi.advanceTimersByTimeAsync(2_000)
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    return { recorder, storage }
  }

  async function finishFirstRecording(recorder: RecorderOrchestrator) {
    await testSeam(recorder).stopRecording()
    callbacksFor(recorder).onASR?.({ text: '', asrMs: 5, durationSec: 0.5 })
    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
    await settleHistoryWrites()
  }

  it('records real PCM statistics, history duration, and copied audio for an empty ASR result', async () => {
    const { recorder } = await startRecorderWithHistory()
    const recording = await startRealRecording(recorder)
    const stop = vi.spyOn(recording.provider, 'stop').mockReturnValue(true)
    const { onData, onFrame } = captureAt(0)
    const audioBytes = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])
    const audio = audioBytes.buffer as ArrayBuffer

    onData(audio)
    audioBytes.fill(0)
    onFrame(zerosFrame())
    onFrame(positiveFrame())
    onFrame(alternatingPeakFrame())
    await vi.advanceTimersByTimeAsync(1_500)
    await testSeam(recorder).stopRecording()

    expect(stop).toHaveBeenCalledWith(expect.objectContaining({
      pttHoldMs: 1_500,
      audioStats: {
        avgRms: 0.128,
        peakRms: 0.3536,
        peakAmplitude: 0.5,
        silenceRatio: 0.333,
        totalFrames: 3,
      },
    }))

    callbacksFor(recorder).onASR?.({ text: '', asrMs: 5, durationSec: 0.5 })
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    await settleHistoryWrites()

    expect(harness.addHistory.mock.calls[0]?.[0]).toMatchObject({
      durationSec: 1.5,
      audioDurationSec: 0.75,
      isEmpty: true,
    })
    expect(harness.saveRecordingAudio).toHaveBeenCalledTimes(1)
    const savedChunks = harness.saveRecordingAudio.mock.calls[0]?.[1] as ArrayBuffer[]
    expect(savedChunks).toHaveLength(1)
    expect(Array.from(new Uint8Array(savedChunks[0]!))).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(recorder.getState()).toBe('idle')
  })

  it('saves every audio chunk of a recording in arrival order', async () => {
    const { recorder } = await startRecorderWithHistory()
    const recording = await startRealRecording(recorder)
    vi.spyOn(recording.provider, 'stop').mockReturnValue(true)
    const { onData, onFrame } = captureAt(0)
    const firstBytes = Uint8Array.from([1, 2, 3])
    const secondBytes = Uint8Array.from([4, 5])

    onData(firstBytes.buffer as ArrayBuffer)
    onData(secondBytes.buffer as ArrayBuffer)
    firstBytes.fill(0)
    secondBytes.fill(0)
    onFrame(zerosFrame())
    onFrame(positiveFrame())
    onFrame(alternatingPeakFrame())
    await vi.advanceTimersByTimeAsync(1_500)
    await testSeam(recorder).stopRecording()

    callbacksFor(recorder).onASR?.({ text: '', asrMs: 5, durationSec: 0.5 })
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    await settleHistoryWrites()

    expect(harness.saveRecordingAudio).toHaveBeenCalledTimes(1)
    const savedChunks = harness.saveRecordingAudio.mock.calls[0]?.[1] as ArrayBuffer[]
    expect(savedChunks).toHaveLength(2)
    expect(Array.from(new Uint8Array(savedChunks[0]!))).toEqual([1, 2, 3])
    expect(Array.from(new Uint8Array(savedChunks[1]!))).toEqual([4, 5])
  })

  it('reports only the second recording frame statistics after an earlier run', async () => {
    const { recorder } = await startRecorderWithHistory()
    const first = await startRealRecording(recorder)
    const stop = vi.spyOn(first.provider, 'stop').mockReturnValue(true)
    const firstCapture = captureAt(0)
    firstCapture.onFrame(zerosFrame())
    firstCapture.onFrame(positiveFrame())
    firstCapture.onFrame(alternatingPeakFrame())
    await vi.advanceTimersByTimeAsync(1_500)
    await finishFirstRecording(recorder)
    stop.mockClear()

    await startRealRecording(recorder)
    const seam = testSeam(recorder)
    firstCapture.onData(Uint8Array.from([7, 7]).buffer as ArrayBuffer)
    firstCapture.onFrame(new Int16Array(4_000).fill(30_000))
    expect(seam.audioSentSamples).toBe(0)
    expect(seam.recordedChunks).toEqual([])
    const secondCapture = captureAt(1)
    secondCapture.onFrame(new Int16Array(6_000).fill(2_000))
    secondCapture.onFrame(new Int16Array(6_000).fill(-4_000))
    await testSeam(recorder).stopRecording()

    expect(stop).toHaveBeenCalledTimes(1)
    expect(seam.audioSentSamples).toBe(12_000)
    expect(stop).toHaveBeenCalledWith(expect.objectContaining({
      audioStats: {
        avgRms: 0.0916,
        peakRms: 0.1221,
        peakAmplitude: 0.1221,
        silenceRatio: 0,
        totalFrames: 2,
      },
    }))
  })

  it('writes only the second recording audio when a provider error arrives before stop', async () => {
    const { recorder } = await startRecorderWithHistory()
    const first = await startRealRecording(recorder)
    const stop = vi.spyOn(first.provider, 'stop').mockReturnValue(true)
    const firstCapture = captureAt(0)
    firstCapture.onData(Uint8Array.from([1, 1, 1, 1]).buffer as ArrayBuffer)
    firstCapture.onFrame(zerosFrame())
    firstCapture.onFrame(positiveFrame())
    firstCapture.onFrame(alternatingPeakFrame())
    await vi.advanceTimersByTimeAsync(1_500)
    await finishFirstRecording(recorder)
    stop.mockClear()

    await startRealRecording(recorder)
    const secondCapture = captureAt(1)
    secondCapture.onData(Uint8Array.from([9, 8, 7, 6]).buffer as ArrayBuffer)
    secondCapture.onFrame(new Int16Array(6_000).fill(2_000))
    secondCapture.onFrame(new Int16Array(6_000).fill(-4_000))
    callbacksFor(recorder).onError?.('HTTP 500 provider failure')

    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(2))
    await settleHistoryWrites()

    expect(harness.addHistory.mock.calls[1]?.[0]).toMatchObject({
      durationSec: 0.75,
      audioDurationSec: 0.75,
      isEmpty: true,
    })
    expect(harness.saveRecordingAudio).toHaveBeenCalledTimes(2)
    const savedChunks = harness.saveRecordingAudio.mock.calls[1]?.[1] as ArrayBuffer[]
    expect(savedChunks).toHaveLength(1)
    expect(Array.from(new Uint8Array(savedChunks[0]!))).toEqual([9, 8, 7, 6])
  })

  it('uses recorded audio duration when the microphone source hint expires during processing', async () => {
    configureRealPromptFixture()
    const recorder = new RecorderOrchestrator()
    await recorder.refreshRuntimeSettings()
    await startRealRecording(recorder)
    const { onFrame } = captureAt(0)
    expect(overlayPayloads('update_overlay_state').some((payload) => (
      payload.micSourceLabel === 'Microphone'
    ))).toBe(true)

    onFrame(zerosFrame())
    onFrame(positiveFrame())
    onFrame(alternatingPeakFrame())
    await testSeam(recorder).stopRecording()
    expect(recorder.getState()).toBe('processing')

    harness.invoke.mockClear()
    await vi.advanceTimersByTimeAsync(2_999)
    expect(overlayPayloads('update_overlay_state').some((payload) => (
      payload.micSourceLabel === ''
    ))).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(overlayPayloads('update_overlay_state').some((payload) => (
      payload.state === 'thinking' && payload.elapsedSec === 0.75 && payload.micSourceLabel === ''
    ))).toBe(true)
  })

  it('keeps the stop snapshot through a real timeout and late final', async () => {
    harness.settings.set('suppressLateFinalInsertion', true)
    const { recorder } = await startRecorderWithHistory()
    const recording = await startRealRecording(recorder)
    const stop = vi.spyOn(recording.provider, 'stop').mockReturnValue(true)
    const { onData, onFrame } = captureAt(0)
    onData(Uint8Array.from([5, 6, 7, 8]).buffer as ArrayBuffer)
    onFrame(zerosFrame())
    onFrame(positiveFrame())
    onFrame(alternatingPeakFrame())
    await vi.advanceTimersByTimeAsync(1_500)
    await testSeam(recorder).stopRecording()
    expect(recorder.getState()).toBe('processing')

    await vi.advanceTimersByTimeAsync(30_500)

    expect(recorder.getState()).toBe('idle')
    expect(testSeam(recorder).timedOutProcessingContext).toMatchObject({
      runId: recording.runId,
      audioDurationSec: 0.75,
      wallTimeSec: 1.5,
    })
    callbacksFor(recorder).onFinal?.(makeFinal())
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(testSeam(recorder).finalizingLateRunId).toBe(0))
    await settleHistoryWrites()

    expect(harness.addHistory.mock.calls[0]?.[0]).toMatchObject({
      asrText: 'recognized words',
      llmText: 'recognized words',
      durationSec: 1.5,
      audioDurationSec: 0.75,
    })
    expect(harness.saveRecordingAudio).toHaveBeenCalledTimes(1)
    const savedChunks = harness.saveRecordingAudio.mock.calls[0]?.[1] as ArrayBuffer[]
    expect(savedChunks).toHaveLength(1)
    expect(Array.from(new Uint8Array(savedChunks[0]!))).toEqual([5, 6, 7, 8])
    expect(stop).toHaveBeenCalledTimes(1)
    expect(harness.invoke.mock.calls.filter(([command]) => command === 'paste_text')).toHaveLength(0)
  })
})
