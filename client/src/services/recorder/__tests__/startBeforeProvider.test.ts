// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  events: new Map<string, (event: { payload: unknown }) => void>(),
  invoke: vi.fn(),
  emitter: vi.fn(),
  addHistory: vi.fn(async () => undefined),
  addRuntimeEvent: vi.fn(),
  provider: {
    mode: 'server' as const,
    isReady: vi.fn(() => true),
    connect: vi.fn(async (): Promise<void> => undefined),
    start: vi.fn((_options: unknown) => true),
    stop: vi.fn(),
    cancel: vi.fn(),
    disconnect: vi.fn(),
    sendAudio: vi.fn(),
  },
  startCapture: vi.fn(),
  stopCapture: vi.fn(),
  listCaptureEndpoints: vi.fn(),
  loadSelectionAiConfig: vi.fn(),
  recordingContext: {
    appContext: null,
    probe: { editable: true, hwnd: '0x1', process: 'Editor', detail: 'editable' },
  },
}))

vi.mock('@/services/store', () => {
  const getSetting = vi.fn(async (key: string, fallback: unknown) => (
    harness.settings.has(key) ? harness.settings.get(key) : getDefault(key, fallback)
  ))
  return {
    addHistory: harness.addHistory,
    deleteHistory: vi.fn(async () => undefined),
    getActivePresetId: vi.fn(async () => 'intent'),
    getPromptPresets: vi.fn(async () => [{ id: 'intent', name: 'Intent', systemPrompt: 'Base', builtin: true }]),
    getSetting,
    getSettingOrDefault: (key: string, fallback?: unknown) =>
      Promise.resolve()
        .then(() => getSetting(key, fallback))
        .catch(() => getDefault(key, fallback)),
    recordUsage: vi.fn(async () => undefined),
    setActivePresetId: vi.fn(async () => undefined),
    setSetting: vi.fn(async (key: string, value: unknown) => harness.settings.set(key, value)),
  }
})
vi.mock('@/services/audio', () => ({
  startCapture: (...args: unknown[]) => harness.startCapture(...args),
  stopCapture: () => harness.stopCapture(),
}))
vi.mock('@/services/audioFileService', () => ({ saveRecordingAudio: vi.fn() }))
vi.mock('@/services/personalization/store', () => ({
  getAppPromptRules: vi.fn(async () => []),
  getUserStats: vi.fn(async () => ({ totalWords: 0, totalSessions: 0, domainWords: {}, appUsageCount: {} })),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => harness.invoke(...args) }))
vi.mock('@tauri-apps/api/event', () => ({
  emit: (...args: unknown[]) => harness.emitter(...args),
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    harness.events.set(name, handler)
    return () => harness.events.delete(name)
  },
}))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: vi.fn() }))
vi.mock('@/services/debugLog', () => ({ addRuntimeEvent: harness.addRuntimeEvent }))
vi.mock('@/services/transcription', () => ({ getProvider: () => harness.provider }))
vi.mock('@/services/transcription/selectionAi', () => ({
  CONTEXT_SELECTION_AI_PROFILE_KEY: 'contextSelectionAiProfileId',
  loadSelectionAiConfig: (...args: unknown[]) => harness.loadSelectionAiConfig(...args),
}))

import { getDefault } from '@/services/defaults'
import { RecorderOrchestrator } from '../RecorderOrchestrator'
import { OverlayService } from '../OverlayService'
import { testSeam } from './recorderTestSeam'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

async function createRecorder() {
  const recorder = new RecorderOrchestrator()
  recorder.admission.setFileTranscriptionAdmissionReady(true)
  await recorder.refreshRuntimeSettings()
  return recorder
}

/** Keeps get_recording_context pending, modeling a busy foreground app. */
function holdRecordingContext() {
  const pending = deferred<unknown>()
  const originalInvoke = harness.invoke.getMockImplementation()!
  harness.invoke.mockImplementation((command: string, args?: unknown) => (
    command === 'get_recording_context' ? pending.promise : originalInvoke(command, args)
  ))
  return pending
}

function listeningSpy() {
  return vi.spyOn(OverlayService.prototype, 'startListeningTicker')
}

function listeningPayloads() {
  return harness.invoke.mock.calls
    .filter(([command]) => command === 'update_overlay_state')
    .map(([, args]) => (args as { data: Record<string, unknown> }).data)
    .filter((data) => data.state === 'listening')
}

function overlayPayloads(command: 'present_overlay' | 'update_overlay_state') {
  return harness.invoke.mock.calls
    .filter(([name]) => name === command)
    .map(([, args]) => (args as { data: Record<string, unknown> }).data)
}

beforeEach(() => {
  harness.settings.clear()
  harness.events.clear()
  harness.addRuntimeEvent.mockClear()
  harness.addHistory.mockClear()
  harness.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'get_recording_context') return harness.recordingContext
    if (command === 'get_mic_mute_state') return { matched: false, muted: false }
    if (command === 'list_capture_endpoints') return harness.listCaptureEndpoints()
    return 1
  })
  harness.provider.isReady.mockReset().mockReturnValue(true)
  harness.provider.connect.mockReset().mockResolvedValue(undefined)
  harness.provider.start.mockReset().mockReturnValue(true)
  harness.provider.stop.mockReset()
  harness.provider.cancel.mockReset()
  harness.provider.sendAudio.mockReset()
  harness.startCapture.mockReset().mockResolvedValue({ label: 'Microphone', deviceId: 'd1', groupId: 'g1' })
  harness.stopCapture.mockReset().mockResolvedValue(undefined)
  harness.listCaptureEndpoints.mockReset().mockResolvedValue([])
  harness.loadSelectionAiConfig.mockReset().mockResolvedValue(null)
})

describe('recording start without waiting for the recording context', () => {
  it('opens the microphone and connects while the context is still pending', async () => {
    const pending = holdRecordingContext()
    const recorder = await createRecorder()
    const starting = recorder.startRecording()
    try {
      await vi.waitFor(() => expect(harness.startCapture).toHaveBeenCalledTimes(1))
      expect(harness.provider.connect).toHaveBeenCalled()
      expect(harness.provider.start).not.toHaveBeenCalled()
    } finally {
      pending.resolve(harness.recordingContext)
      await starting
      recorder.cleanup()
    }
  })

  it('shows listening and plays the ready tone while the context is pending', async () => {
    const pending = holdRecordingContext()
    const listening = listeningSpy()
    const recorder = await createRecorder()
    const starting = recorder.startRecording()
    try {
      await vi.waitFor(() => expect(listening).toHaveBeenCalledTimes(1))
      expect(recorder.getState()).toBe('recording')
      expect(listeningPayloads().length).toBeGreaterThan(0)
      expect(harness.provider.start).not.toHaveBeenCalled()
    } finally {
      pending.resolve(harness.recordingContext)
      await starting
      listening.mockRestore()
      recorder.cleanup()
    }
  })

  it('sends audio buffered before start to the provider first, in arrival order', async () => {
    const pending = holdRecordingContext()
    const listening = listeningSpy()
    const recorder = await createRecorder()
    const starting = recorder.startRecording()
    try {
      await vi.waitFor(() => expect(listening).toHaveBeenCalledTimes(1))
      const onData = harness.startCapture.mock.calls[0][1] as (buffer: ArrayBuffer) => void
      const onFrame = harness.startCapture.mock.calls[0][3] as (frame: Int16Array) => void
      const first = new ArrayBuffer(2)
      const second = new ArrayBuffer(4)
      onFrame(new Int16Array(1600).fill(100))
      onData(first)
      onFrame(new Int16Array(1600).fill(100))
      onData(second)
      expect(harness.provider.sendAudio).not.toHaveBeenCalled()

      pending.resolve(harness.recordingContext)
      await starting
      await vi.waitFor(() => expect(harness.provider.start).toHaveBeenCalledTimes(1))

      const live = new ArrayBuffer(6)
      onFrame(new Int16Array(1600).fill(100))
      onData(live)

      const sent = harness.provider.sendAudio.mock.calls.map(([buffer]) => buffer as ArrayBuffer)
      expect(sent).toHaveLength(3)
      expect(sent[0]).toBe(first)
      expect(sent[1]).toBe(second)
      expect(sent[2]).toBe(live)
      expect(testSeam(recorder).recordedChunks).toHaveLength(3)
      expect(testSeam(recorder).audioSentSamples).toBe(1600 * 3)
    } finally {
      pending.resolve(harness.recordingContext)
      await starting
      listening.mockRestore()
      recorder.cleanup()
    }
  })

  it('drops audio captured after an early release and stops after the start', async () => {
    const pending = holdRecordingContext()
    const listening = listeningSpy()
    const recorder = await createRecorder()
    const starting = recorder.startRecording()
    try {
      await vi.waitFor(() => expect(listening).toHaveBeenCalledTimes(1))
      const onData = harness.startCapture.mock.calls[0][1] as (buffer: ArrayBuffer) => void
      const onFrame = harness.startCapture.mock.calls[0][3] as (frame: Int16Array) => void
      const beforeRelease = new ArrayBuffer(2)
      onFrame(new Int16Array(9600).fill(100))
      onData(beforeRelease)

      await testSeam(recorder).stopRecording()

      const afterRelease = new ArrayBuffer(4)
      onData(afterRelease)
      onFrame(new Int16Array(9600).fill(100))

      pending.resolve(harness.recordingContext)
      await starting

      expect(harness.provider.start).toHaveBeenCalledTimes(1)
      const sent = harness.provider.sendAudio.mock.calls.map(([buffer]) => buffer as ArrayBuffer)
      expect(sent).toHaveLength(1)
      expect(sent[0]).toBe(beforeRelease)
      expect(testSeam(recorder).recordedChunks).toHaveLength(1)
      expect(testSeam(recorder).audioSentSamples).toBe(9600)
      expect(harness.provider.start.mock.invocationCallOrder[0])
        .toBeLessThan(harness.provider.stop.mock.invocationCallOrder[0])
      expect(harness.stopCapture).toHaveBeenCalledTimes(1)
    } finally {
      pending.resolve(harness.recordingContext)
      await starting
      listening.mockRestore()
      recorder.cleanup()
    }
  })

  it('cancels the run with Esc while the context is pending', async () => {
    const pending = holdRecordingContext()
    const listening = listeningSpy()
    const recorder = await createRecorder()
    const starting = recorder.startRecording()
    try {
      await vi.waitFor(() => expect(listening).toHaveBeenCalledTimes(1))

      await testSeam(recorder).cancelRecording(testSeam(recorder).activeRunId)

      expect(recorder.getState()).toBe('idle')
      pending.resolve(harness.recordingContext)
      await starting

      expect(harness.provider.start).not.toHaveBeenCalled()
      expect(harness.stopCapture).toHaveBeenCalledTimes(1)
      expect(harness.addHistory).not.toHaveBeenCalled()
      expect(harness.invoke.mock.calls.some(([command, args]) => (
        command === 'present_overlay'
        && (args as { data?: { state?: string } }).data?.state === 'toast'
      ))).toBe(true)
    } finally {
      pending.resolve(harness.recordingContext)
      await starting
      listening.mockRestore()
      recorder.cleanup()
    }
  })

  it('stops the opened microphone when setup throws and accepts the next start', async () => {
    harness.settings.set('aiEnabled', true)
    harness.loadSelectionAiConfig.mockRejectedValueOnce(new Error('settings unavailable'))
    const listening = listeningSpy()
    const recorder = await createRecorder()
    try {
      await recorder.startRecording()

      expect(listening).toHaveBeenCalledTimes(1)
      expect(harness.stopCapture).toHaveBeenCalledTimes(1)
      expect(harness.provider.start).not.toHaveBeenCalled()
      expect(recorder.getState()).toBe('idle')

      await recorder.startRecording()
      await vi.waitFor(() => expect(harness.provider.start).toHaveBeenCalledTimes(1))
      expect(recorder.getState()).toBe('recording')
    } finally {
      listening.mockRestore()
      recorder.cleanup()
    }
  })

  it('ignores a provider error that arrives before provider.start', async () => {
    const pending = holdRecordingContext()
    const listening = listeningSpy()
    const recorder = await createRecorder()
    const starting = recorder.startRecording()
    try {
      await vi.waitFor(() => expect(listening).toHaveBeenCalledTimes(1))
      const callbacks = (harness.provider.connect.mock.calls[0] as unknown as [
        { onError?: (msg: string) => void },
      ])[0]
      callbacks.onError?.('connection lost before start')

      expect(recorder.getState()).toBe('recording')
      expect(harness.stopCapture).not.toHaveBeenCalled()
      expect(overlayPayloads('present_overlay').some((data) => data.state === 'failure')).toBe(false)
      expect(overlayPayloads('update_overlay_state').some((data) => data.state === 'failure')).toBe(false)
      expect(harness.addHistory).not.toHaveBeenCalled()

      pending.resolve(harness.recordingContext)
      await starting
      await vi.waitFor(() => expect(harness.provider.start).toHaveBeenCalledTimes(1))
      expect(recorder.getState()).toBe('recording')
    } finally {
      pending.resolve(harness.recordingContext)
      await starting
      listening.mockRestore()
      recorder.cleanup()
    }
  })

  it('measures the hold time up to an early release, not up to provider.start', async () => {
    let now = 100
    const perf = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const pending = holdRecordingContext()
    const listening = listeningSpy()
    const tickerStopped = vi.spyOn(OverlayService.prototype, 'stopListeningTicker')
    const recorder = await createRecorder()
    const starting = recorder.startRecording()
    try {
      await vi.waitFor(() => expect(listening).toHaveBeenCalledTimes(1))
      const onData = harness.startCapture.mock.calls[0][1] as (buffer: ArrayBuffer) => void
      const onFrame = harness.startCapture.mock.calls[0][3] as (frame: Int16Array) => void
      onFrame(new Int16Array(16000).fill(100))
      onData(new ArrayBuffer(2))

      const tickerCallsAfterListening = tickerStopped.mock.calls.length
      now = 1100
      await testSeam(recorder).stopRecording()
      const tickerStoppedAtRelease = tickerStopped.mock.calls.length > tickerCallsAfterListening

      now = 5100
      pending.resolve(harness.recordingContext)
      await starting

      expect(testSeam(recorder).wallTimeAtStopSec).toBeCloseTo(1, 1)
      expect(harness.addRuntimeEvent.mock.calls.some(([, , message]) => (
        message === 'Unexpected audio byte count; sample rate may not match'
      ))).toBe(false)
      expect(tickerStoppedAtRelease).toBe(true)
    } finally {
      pending.resolve(harness.recordingContext)
      await starting
      tickerStopped.mockRestore()
      listening.mockRestore()
      perf.mockRestore()
      recorder.cleanup()
    }
  })

  it('passes no hold time when the release was latched before listening started', async () => {
    let now = 100
    const perf = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const pending = holdRecordingContext()
    const connection = deferred<void>()
    harness.provider.connect.mockReturnValueOnce(connection.promise)
    const listening = listeningSpy()
    const tickerStopped = vi.spyOn(OverlayService.prototype, 'stopListeningTicker')
    const recorder = await createRecorder()
    await recorder.init()
    const starting = recorder.startRecording()
    try {
      await vi.waitFor(() => expect(harness.startCapture).toHaveBeenCalledTimes(1))
      const onData = harness.startCapture.mock.calls[0][1] as (buffer: ArrayBuffer) => void
      const onFrame = harness.startCapture.mock.calls[0][3] as (frame: Int16Array) => void
      onFrame(new Int16Array(9600).fill(100))
      onData(new ArrayBuffer(2))

      harness.events.get('ptt-up')!({ payload: { source: 'test' } })
      connection.resolve(undefined)
      await vi.waitFor(() => expect(listening).toHaveBeenCalledTimes(1))

      // startListeningTicker stops the previous ticker itself; the latched release adds the
      // second stop that freezes the timer.
      const tickerStoppedAtRelease = tickerStopped.mock.calls.length > 1

      now = 7000
      pending.resolve(harness.recordingContext)
      await starting

      expect(testSeam(recorder).wallTimeAtStopSec).toBe(0)
      expect(tickerStoppedAtRelease).toBe(true)
    } finally {
      connection.resolve(undefined)
      pending.resolve(harness.recordingContext)
      await starting
      tickerStopped.mockRestore()
      listening.mockRestore()
      perf.mockRestore()
      recorder.cleanup()
    }
  })
})
