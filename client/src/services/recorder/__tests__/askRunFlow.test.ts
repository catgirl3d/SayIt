// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  events: new Map<string, (event: { payload: unknown }) => void>(),
  invoke: vi.fn(),
  emitter: vi.fn(),
  addRuntimeEvent: vi.fn(),
  addHistory: vi.fn(),
  updateHistoryRecord: vi.fn(),
  provider: {
    mode: 'cloud_api' as const,
    isReady: vi.fn(() => true),
    connect: vi.fn(async (_callbacks: unknown): Promise<void> => undefined),
    start: vi.fn((_options: unknown) => true),
    stop: vi.fn((_options: unknown) => true),
    cancel: vi.fn(),
    disconnect: vi.fn(),
    sendAudio: vi.fn(),
  },
  startCapture: vi.fn(),
  stopCapture: vi.fn(),
  listCaptureEndpoints: vi.fn(),
  loadSelectionAiConfig: vi.fn(async (..._args: unknown[]) => null),
  appPromptRules: [] as unknown[],
  recordingContext: {
    appContext: {
      processName: 'Code.exe',
      windowTitle: 'SayIt.ts - Code',
      windowClass: 'Editor',
    },
    probe: { editable: true, hwnd: '0x1', process: 'Code.exe', detail: 'editable' },
  },
}))

vi.mock('@/services/store', () => {
  const getSetting = vi.fn(async (key: string, fallback: unknown) => (
    harness.settings.has(key) ? harness.settings.get(key) : getDefault(key, fallback)
  ))
  return {
    addHistory: (...args: unknown[]) => harness.addHistory(...args),
    deleteHistory: vi.fn(async () => undefined),
    updateHistoryRecord: (...args: unknown[]) => harness.updateHistoryRecord(...args),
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
  getAppPromptRules: vi.fn(async () => harness.appPromptRules),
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
import type { TranscriptionCallbacks } from '@/services/transcription'
import { RecorderOrchestrator } from '../RecorderOrchestrator'
import type { StartTrigger } from '../types'
import { testSeam } from './recorderTestSeam'
import { recordingWindowAnswer } from './recordingWindowAnswer'

const ASK_TRIGGER: StartTrigger = {
  source: 'ask',
  receivedAtPerf: 1_000,
  receivedAtMs: 1_700_000_000_000,
}

const AUTOMATION_RULE = {
  id: 'rule-auto',
  appId: 'app-auto',
  name: 'Automation rule',
  enabled: true,
  promptAppend: 'Use the field name.',
  matcher: { automationIds: ['field-1'] },
}

const CAPTURE_STEPS = [
  'captureTeardownDone',
  'gumRequested',
  'gumResolved',
  'audioContextCreated',
  'workletLoaded',
]

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

async function createRecorder() {
  const recorder = new RecorderOrchestrator()
  recorder.admission.setFileTranscriptionAdmissionReady(true)
  await recorder.refreshRuntimeSettings()
  return recorder
}

function feedAudio() {
  const calls = harness.startCapture.mock.calls
  const [, onData, , onFrame] = calls[calls.length - 1] as [
    unknown, (buffer: ArrayBuffer) => void, unknown, (frame: Int16Array) => void,
  ]
  onFrame(new Int16Array(1600).fill(100))
  onData(new ArrayBuffer(2))
}

function overlayPayloads(command: 'present_overlay' | 'update_overlay_state') {
  return harness.invoke.mock.calls
    .filter(([name]) => name === command)
    .map(([, args]) => (args as { data?: Record<string, unknown> }).data)
}

function eventDetail(message: string) {
  const call = [...harness.addRuntimeEvent.mock.calls].reverse()
    .find(([level, , eventMessage]) => level === 'info' && eventMessage === message)
  return call?.[3] as Record<string, unknown> | undefined
}

beforeEach(() => {
  harness.settings.clear()
  harness.events.clear()
  harness.appPromptRules = []
  harness.addRuntimeEvent.mockReset()
  harness.addHistory.mockReset().mockResolvedValue(undefined)
  harness.updateHistoryRecord.mockReset().mockResolvedValue(undefined)
  harness.loadSelectionAiConfig.mockReset().mockResolvedValue(null)
  harness.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'get_recording_context') return harness.recordingContext
    if (command === 'get_recording_window') return recordingWindowAnswer(harness.recordingContext)
    if (command === 'get_mic_mute_state') return { matched: false, muted: false }
    if (command === 'list_capture_endpoints') return harness.listCaptureEndpoints()
    return 1
  })
  harness.provider.isReady.mockReset().mockReturnValue(true)
  harness.provider.connect.mockReset().mockResolvedValue(undefined)
  harness.provider.start.mockReset().mockReturnValue(true)
  harness.provider.stop.mockReset().mockReturnValue(true)
  harness.provider.cancel.mockReset()
  harness.provider.sendAudio.mockReset()
  harness.startCapture.mockReset().mockImplementation(async (...args: unknown[]) => {
    const { onStep } = args[4] as { onStep?: (step: string) => void }
    for (const step of CAPTURE_STEPS) onStep?.(step)
    return { label: 'Microphone', deviceId: 'd1', groupId: 'g1' }
  })
  harness.stopCapture.mockReset().mockResolvedValue(undefined)
  harness.listCaptureEndpoints.mockReset().mockResolvedValue([])
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Ask AI recording start', () => {
  it('starts without AI, prompt routing or editor text and does not wait for the full capture', async () => {
    harness.settings.set('aiEnabled', true)
    harness.settings.set('aiMinDurationSec', 10)
    harness.settings.set('contextAwareWritingEnabled', true)
    harness.appPromptRules = [AUTOMATION_RULE]
    const fullCapture = deferred<unknown>()
    const originalInvoke = harness.invoke.getMockImplementation()!
    harness.invoke.mockImplementation((command: string, args?: unknown) => (
      command === 'get_recording_context' ? fullCapture.promise : originalInvoke(command, args)
    ))
    const recorder = await createRecorder()
    try {
      const starting = recorder.startRecording(ASK_TRIGGER)
      await vi.waitFor(() => expect(harness.provider.start).toHaveBeenCalledTimes(1))
      await starting

      const options = harness.provider.start.mock.calls[0][0] as Record<string, unknown>
      expect(options).toMatchObject({
        disableAi: true,
        disableAiCause: 'ask_question',
        aiMinDurationSec: 0,
        systemPrompt: undefined,
        textContext: null,
        selectionAiConfig: null,
        appContext: expect.objectContaining({ processName: 'Code.exe' }),
      })
      expect(harness.invoke).toHaveBeenCalledWith('get_recording_context', { includeTextContext: false })
      expect(harness.loadSelectionAiConfig).not.toHaveBeenCalled()
      expect(harness.addRuntimeEvent.mock.calls.some(([, , message]) => message === 'Prompt routing resolved')).toBe(false)
      expect(harness.addRuntimeEvent.mock.calls.some(([, , message]) => message === 'Failed to start recording')).toBe(false)

      const started = eventDetail('Recording started')
      expect(started).toMatchObject({ intent: 'ask' })
      expect(started).not.toHaveProperty('preset')
      expect(started).not.toHaveProperty('promptRouting')

      feedAudio()
      await vi.waitFor(() => expect(eventDetail('Recording start timing')).toBeDefined())
      expect(eventDetail('Recording start timing')).toMatchObject({
        trigger: 'ask',
        needsUiaBeforeStart: false,
      })
    } finally {
      fullCapture.resolve(harness.recordingContext)
      recorder.cleanup()
    }
  })

  it('ignores the AI minimum duration and shows the plain thinking pill when an ask run stops', async () => {
    harness.settings.set('aiEnabled', true)
    harness.settings.set('aiMinDurationSec', 10)
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(ASK_TRIGGER)
      await vi.waitFor(() => expect(harness.provider.start).toHaveBeenCalledTimes(1))
      const seam = testSeam(recorder)
      seam.audioSentSamples = 16000
      seam.wallTimeAtStopSec = 1

      await seam.stopRecording()

      const stopOptions = harness.provider.stop.mock.calls[0][0] as Record<string, unknown>
      expect(stopOptions.disableAiCause).not.toBe('below_min_duration')
      const stopSent = eventDetail('Stop sent')
      expect(stopSent?.skipAiForShortSpeech).toBeUndefined()
      const thinking = overlayPayloads('update_overlay_state')
        .find((payload) => payload?.state === 'thinking')
      expect(thinking).toMatchObject({ state: 'thinking', askRun: true })
      expect(thinking).not.toHaveProperty('thinkingAi')
    } finally {
      recorder.cleanup()
    }
  })

  it('ignores the AI minimum duration when a selection run stops', async () => {
    harness.settings.set('aiEnabled', true)
    harness.settings.set('aiMinDurationSec', 10)
    harness.settings.set('contextAwareWritingEnabled', true)
    Object.assign(harness.recordingContext.appContext, {
      textContext: {
        source: 'uia',
        textBefore: '',
        selectedText: 'Original selection',
        textAfter: '',
        selectionTruncated: false,
      },
    })
    const recorder = await createRecorder()
    try {
      await recorder.startRecording()
      await vi.waitFor(() => expect(harness.provider.start).toHaveBeenCalledTimes(1))
      const seam = testSeam(recorder)
      seam.audioSentSamples = 16000
      seam.wallTimeAtStopSec = 1

      await seam.stopRecording()

      const stopOptions = harness.provider.stop.mock.calls[0][0] as Record<string, unknown>
      expect(stopOptions.disableAiCause).not.toBe('below_min_duration')
      const stopSent = eventDetail('Stop sent')
      expect(stopSent?.skipAiForShortSpeech).toBeUndefined()
    } finally {
      delete (harness.recordingContext.appContext as { textContext?: unknown }).textContext
      recorder.cleanup()
    }
  })

  it('returns to idle with the pending answer card and drops the answer when dictation starts', async () => {
    harness.settings.set('historyEnabled', false)
    harness.settings.set('cloudAi.provider', 'ollama')
    harness.settings.set('cloudAi.apiUrl', 'http://127.0.0.1:11434')
    harness.settings.set('cloudAi.apiKey', '')
    harness.settings.set('cloudAi.model', '')
    const answer = deferred<{ text: string; elapsed_ms: number }>()
    const originalInvoke = harness.invoke.getMockImplementation()!
    harness.invoke.mockImplementation((command: string, args?: unknown) => (
      command === 'cloud_polish' ? answer.promise : originalInvoke(command, args)
    ))
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(ASK_TRIGGER)
      await vi.waitFor(() => expect(harness.provider.start).toHaveBeenCalledTimes(1))
      const seam = testSeam(recorder)
      seam.audioSentSamples = 16000
      seam.wallTimeAtStopSec = 1
      await seam.stopRecording()
      const callbacks = harness.provider.connect.mock.calls[0][0] as TranscriptionCallbacks
      callbacks.onFinal?.({
        asrText: 'What is the capital of France?',
        llmText: 'What is the capital of France?',
        asrMs: 5,
        llmMs: 0,
        durationSec: 1,
        aiSource: 'none',
        aiStatus: 'skipped',
      })

      await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
      await vi.waitFor(() => {
        expect(overlayPayloads('present_overlay').some((payload) => (
          payload?.state === 'answer'
          && payload.answerPhase === 'pending'
          && payload.answerQuestion === 'What is the capital of France?'
        ))).toBe(true)
      })
      const askCall = harness.invoke.mock.calls.find(([command]) => command === 'cloud_polish')
      expect(askCall?.[1]).toMatchObject({
        request: {
          text: 'What is the capital of France?',
          text_context: null,
          stream: false,
          request_id: null,
        },
      })
      expect(overlayPayloads('update_overlay_state').some((payload) => payload?.state === 'answer')).toBe(false)

      const secondStart = recorder.startRecording()
      await vi.waitFor(() => expect(harness.provider.start).toHaveBeenCalledTimes(2))
      await secondStart
      answer.resolve({ text: 'Paris.', elapsed_ms: 10 })

      await vi.waitFor(() => {
        expect(harness.addRuntimeEvent.mock.calls.some(([, , message, detail]) => (
          message === 'Ask outcome not shown'
          && (detail as { reason?: string }).reason === 'card_inactive'
        ))).toBe(true)
      })
      expect(overlayPayloads('update_overlay_state').some((payload) => (
        payload?.state === 'answer' && payload.answerPhase === 'ready'
      ))).toBe(false)
    } finally {
      answer.resolve({ text: 'Paris.', elapsed_ms: 10 })
      recorder.cleanup()
    }
  })

  it('saves the answer on the question record even when dictation starts while it is pending', async () => {
    harness.settings.set('cloudAi.provider', 'ollama')
    harness.settings.set('cloudAi.apiUrl', 'http://127.0.0.1:11434')
    harness.settings.set('cloudAi.apiKey', '')
    harness.settings.set('cloudAi.model', '')
    const answer = deferred<{ text: string; elapsed_ms: number }>()
    const originalInvoke = harness.invoke.getMockImplementation()!
    harness.invoke.mockImplementation((command: string, args?: unknown) => (
      command === 'cloud_polish' ? answer.promise : originalInvoke(command, args)
    ))
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(ASK_TRIGGER)
      await vi.waitFor(() => expect(harness.provider.start).toHaveBeenCalledTimes(1))
      const seam = testSeam(recorder)
      seam.audioSentSamples = 16000
      seam.wallTimeAtStopSec = 1
      await seam.stopRecording()
      const callbacks = harness.provider.connect.mock.calls[0][0] as TranscriptionCallbacks
      callbacks.onFinal?.({
        asrText: 'What is the capital of France?',
        llmText: 'What is the capital of France?',
        asrMs: 5,
        llmMs: 0,
        durationSec: 1,
        aiSource: 'none',
        aiStatus: 'skipped',
      })

      await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
      await vi.waitFor(() => {
        expect(overlayPayloads('present_overlay').some((payload) => (
          payload?.state === 'answer' && payload.answerPhase === 'pending'
        ))).toBe(true)
      })
      const questionRecord = harness.addHistory.mock.calls[0]?.[0] as { id: string; intent?: string }
      expect(questionRecord.intent).toBe('ask')

      const secondStart = recorder.startRecording()
      await vi.waitFor(() => expect(harness.provider.start).toHaveBeenCalledTimes(2))
      await secondStart
      answer.resolve({ text: 'Paris.', elapsed_ms: 10 })

      await vi.waitFor(() => expect(harness.updateHistoryRecord).toHaveBeenCalledWith(
        questionRecord.id,
        { answerText: 'Paris.' },
      ))
      expect(overlayPayloads('update_overlay_state').some((payload) => (
        payload?.state === 'answer' && payload.answerPhase === 'ready'
      ))).toBe(false)
    } finally {
      answer.resolve({ text: 'Paris.', elapsed_ms: 10 })
      recorder.cleanup()
    }
  })
})
