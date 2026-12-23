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
  deleteHistory: vi.fn(),
  recordUsage: vi.fn(),
  provider: {
    mode: 'cloud_api' as 'cloud_api' | 'local',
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
  appPromptRules: [] as unknown[],
  recordingContext: {
    appContext: {
      processName: 'Editor.exe',
      textContext: {
        source: 'uia',
        textBefore: '',
        selectedText: 'Hallo Welt',
        textAfter: '',
        selectionTruncated: false,
      },
    },
    probe: { editable: true, hwnd: '0x1', process: 'Editor.exe', detail: 'editable' },
  },
}))

vi.mock('@/services/store', () => {
  const getSetting = vi.fn(async (key: string, fallback: unknown) => (
    harness.settings.has(key) ? harness.settings.get(key) : getDefault(key, fallback)
  ))
  return {
    addHistory: (...args: unknown[]) => harness.addHistory(...args),
    deleteHistory: (...args: unknown[]) => harness.deleteHistory(...args),
    updateHistoryRecord: (...args: unknown[]) => harness.updateHistoryRecord(...args),
    getActivePresetId: vi.fn(async () => 'intent'),
    getPromptPresets: vi.fn(async () => [{ id: 'intent', name: 'Intent', systemPrompt: 'Base', builtin: true }]),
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
  loadSelectionAiConfig: vi.fn(async () => null),
  loadDedicatedSelectionAiConfig: vi.fn(async () => null),
}))

import { getDefault } from '@/services/defaults'
import { setLocale, t } from '@/i18n'
import { RecorderOrchestrator } from '../RecorderOrchestrator'
import { SelectionTranslation } from '../selectionTranslation'
import { testSeam } from './recorderTestSeam'
import { recordingWindowAnswer } from './recordingWindowAnswer'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const recorders: RecorderOrchestrator[] = []

async function createRecorder() {
  const recorder = new RecorderOrchestrator()
  recorders.push(recorder)
  recorder.admission.setFileTranscriptionAdmissionReady(true)
  await recorder.init()
  return recorder
}

function send(event: string, payload: unknown = { source: 'globalShortcut' }) {
  harness.events.get(event)!({ payload })
}

/** Makes the AI request wait until the test answers it. */
function holdAnswer() {
  const answer = deferred<{ text: string; elapsed_ms: number }>()
  const originalInvoke = harness.invoke.getMockImplementation()!
  harness.invoke.mockImplementation((command: string, args?: unknown) => (
    command === 'cloud_polish' ? answer.promise : originalInvoke(command, args)
  ))
  return () => answer.resolve({ text: 'Hello world', elapsed_ms: 10 })
}

function calls(command: string) {
  return harness.invoke.mock.calls.filter(([name]) => name === command)
}

function overlayPayloads(command: 'present_overlay' | 'update_overlay_state') {
  return calls(command).map(([, args]) => (args as { data: Record<string, unknown> }).data)
}

function logged(message: string) {
  return harness.addRuntimeEvent.mock.calls.filter(([, , text]) => text === message)
}

async function startTranslation(recorder: RecorderOrchestrator) {
  send('translate-selection')
  await vi.waitFor(() => expect(calls('cloud_polish')).toHaveLength(1))
  expect(recorder.getState()).toBe('processing')
}

beforeEach(() => {
  setLocale('en')
  harness.settings.clear()
  harness.settings.set('cloudAi.provider', 'ollama')
  harness.settings.set('cloudAi.apiUrl', 'http://127.0.0.1:11434')
  harness.settings.set('cloudAi.apiKey', '')
  harness.settings.set('cloudAi.model', '')
  harness.events.clear()
  harness.addRuntimeEvent.mockReset()
  harness.addHistory.mockReset().mockResolvedValue(undefined)
  harness.deleteHistory.mockReset().mockResolvedValue(undefined)
  harness.recordUsage.mockReset().mockResolvedValue(undefined)
  harness.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'get_recording_context') return harness.recordingContext
    if (command === 'get_recording_window') return recordingWindowAnswer(harness.recordingContext)
    if (command === 'get_mic_mute_state') return { matched: false, muted: false }
    if (command === 'list_capture_endpoints') return []
    if (command === 'cloud_polish') return { text: 'Hello world', elapsed_ms: 10 }
    if (command === 'paste_text') return { ok: true, strategy: 'send_input' }
    return 1
  })
  harness.provider.mode = 'cloud_api'
  harness.provider.isReady.mockReset().mockReturnValue(true)
  harness.provider.connect.mockReset().mockResolvedValue(undefined)
  harness.provider.start.mockReset().mockReturnValue(true)
  harness.provider.stop.mockReset().mockReturnValue(true)
  harness.provider.cancel.mockReset()
  harness.provider.disconnect.mockReset()
  harness.provider.sendAudio.mockReset()
  harness.startCapture.mockReset().mockResolvedValue({ label: 'Microphone', deviceId: 'd1', groupId: 'g1' })
  harness.stopCapture.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  for (const recorder of recorders.splice(0)) recorder.cleanup()
  vi.restoreAllMocks()
})

describe('translation run', () => {
  it('translates the selection from the shortcut event to the paste', async () => {
    const recorder = await createRecorder()
    send('translate-selection')

    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
    await vi.waitFor(() => expect(calls('paste_text')).toHaveLength(1))
    expect(calls('get_recording_context')).toEqual([['get_recording_context', { includeTextContext: true }]])
    expect(calls('cloud_polish')[0][1]).toMatchObject({ request: { text: 'Hallo Welt', text_context: null } })
    expect(calls('paste_text')[0][1]).toMatchObject({ text: 'Hello world', hwnd: '0x1' })
    expect(overlayPayloads('present_overlay')[0]).toMatchObject({ state: 'thinking', thinkingAi: true })
    expect(harness.provider.start).not.toHaveBeenCalled()
    expect(harness.addHistory.mock.calls).toEqual([[
      expect.objectContaining({ intent: 'translate', asrText: 'Hallo Welt', llmText: 'Hello world' }),
    ]])
    expect(harness.recordUsage).not.toHaveBeenCalled()
  })

  it('pastes without a record when History is off', async () => {
    harness.settings.set('historyEnabled', false)
    const recorder = await createRecorder()
    send('translate-selection')

    await vi.waitFor(() => expect(calls('paste_text')).toHaveLength(1))
    expect(recorder.getState()).toBe('idle')
    expect(harness.addHistory).not.toHaveBeenCalled()
  })

  it('removes the record when Esc arrives while it is written', async () => {
    const write = deferred<void>()
    harness.addHistory.mockReturnValue(write.promise)
    const recorder = await createRecorder()
    send('translate-selection')
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    const escape = calls('set_escape_action_mode').slice(-1)[0][1]

    send('escape-action', escape)
    write.resolve()

    const { id } = harness.addHistory.mock.calls[0][0] as { id: string }
    await vi.waitFor(() => expect(harness.deleteHistory).toHaveBeenCalledWith(id))
    expect(recorder.getState()).toBe('idle')
    expect(calls('paste_text')).toHaveLength(0)
    expect(harness.recordUsage).not.toHaveBeenCalled()
  })

  it('is ignored while recording', async () => {
    const recorder = await createRecorder()
    await recorder.startRecording()
    await vi.waitFor(() => expect(recorder.getState()).toBe('recording'))
    send('translate-selection')

    expect(recorder.getState()).toBe('recording')
    expect(overlayPayloads('present_overlay').some((payload) => payload.thinkingAi === true)).toBe(false)
    expect(calls('cloud_polish')).toHaveLength(0)
  })

  it('is ignored while subtitles are active', async () => {
    const recorder = await createRecorder()
    await recorder.acquireSystemAudio('cloud_api')
    send('translate-selection')

    expect(recorder.getState()).toBe('idle')
    expect(calls('get_recording_context')).toHaveLength(0)
  })

  it('is ignored while a translation runs', async () => {
    const recorder = await createRecorder()
    const answer = holdAnswer()
    await startTranslation(recorder)
    send('translate-selection')
    answer()

    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
    expect(calls('cloud_polish')).toHaveLength(1)
  })

  it('is ignored while a timed-out dictation still waits for its late final', async () => {
    const recorder = await createRecorder()
    vi.spyOn(recorder['processingTimeout'], 'isBusy').mockReturnValue(true)
    send('translate-selection')

    expect(recorder.getState()).toBe('idle')
    expect(logged('Ignored translate request')).toHaveLength(1)
  })

  it('is canceled with Esc without dropping the provider connection, and ignores a late answer', async () => {
    const recorder = await createRecorder()
    const answer = holdAnswer()
    await startTranslation(recorder)
    const escape = calls('set_escape_action_mode').slice(-1)[0][1] as { mode: string; token: number }
    expect(escape.mode).toBe('cancel_processing')

    send('escape-action', escape)
    expect(recorder.getState()).toBe('idle')
    expect(overlayPayloads('present_overlay').slice(-1)[0]).toMatchObject({
      state: 'toast', toastText: t('overlay.toastCanceled'),
    })
    expect(harness.provider.disconnect).not.toHaveBeenCalled()

    answer()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls('paste_text')).toHaveLength(0)
    expect(overlayPayloads('present_overlay').some((payload) => payload.state === 'answer')).toBe(false)
  })

  it('is not ended by a provider error or final', async () => {
    const recorder = await createRecorder()
    const answer = holdAnswer()
    await startTranslation(recorder)
    const callbacks = testSeam(recorder).buildProviderCallbacks()
    callbacks.onError?.('connection lost')
    callbacks.onDone?.()
    callbacks.onFinal?.({
      asrText: 'x', llmText: 'x', asrMs: 1, llmMs: 0, durationSec: 1, aiSource: 'none', aiStatus: 'skipped',
    })
    expect(recorder.getState()).toBe('processing')

    answer()
    await vi.waitFor(() => expect(calls('paste_text')).toHaveLength(1))
    expect(recorder.getState()).toBe('idle')
  })

  it('lets dictation start afterwards', async () => {
    const recorder = await createRecorder()
    send('translate-selection')
    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
    await recorder.startRecording()

    await vi.waitFor(() => expect(recorder.getState()).toBe('recording'))
    expect(testSeam(recorder).activeRunId).toBe(2)
  })

  it('counts a dictation after a translation as busy again', async () => {
    harness.provider.mode = 'local'
    const recorder = await createRecorder()
    send('translate-selection')
    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
    await recorder.startRecording()
    await vi.waitFor(() => expect(recorder.getState()).toBe('recording'))

    expect(() => recorder.admission.reserveFileTranscription()).toThrow()
  })

  it('leaves the local engine to a file but keeps the overlay from subtitles', async () => {
    harness.provider.mode = 'local'
    const recorder = await createRecorder()
    const answer = holdAnswer()
    await startTranslation(recorder)

    expect(() => recorder.admission.claimForSubtitles('local')).toThrow(t('systemAudio.busy'))
    expect(() => recorder.admission.reserveFileTranscription()).not.toThrow()
    answer()
  })

  it('says that nothing changed when the flow fails, without logging the message', async () => {
    vi.spyOn(SelectionTranslation.prototype, 'run').mockRejectedValue(new Error('secret text'))
    const recorder = await createRecorder()
    send('translate-selection')

    await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))
    expect(overlayPayloads('present_overlay').slice(-1)[0]).toMatchObject({
      state: 'toast', toastText: t('overlay.toastSelectionUnchanged'),
    })
    expect(calls('hide_overlay')).toHaveLength(0)
    expect(logged('Translation failed')).toHaveLength(1)
    expect(JSON.stringify(harness.addRuntimeEvent.mock.calls)).not.toContain('secret')
  })
})
