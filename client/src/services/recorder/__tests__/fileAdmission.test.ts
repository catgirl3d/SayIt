// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FileTranscriptionService, type FileTranscriptionBridge } from '../../fileTranscription'

const state = vi.hoisted(() => ({
  provider: {
    mode: 'local' as 'local' | 'cloud_api',
    isReady: vi.fn(() => true),
    connect: vi.fn(async () => undefined),
    start: vi.fn(() => true),
    cancel: vi.fn(),
    disconnect: vi.fn(),
    sendAudio: vi.fn(),
  },
  invoke: vi.fn(async (command: string, _args?: Record<string, unknown>): Promise<unknown> => {
    if (command === 'present_overlay') return 1
    if (command === 'get_mic_mute_state') return { matched: false, muted: false }
    if (command === 'get_recording_context') return {
      appContext: null,
      probe: { probeId: 1, editable: false, verdict: 'not_editable' },
    }
    if (command === 'get_recording_window') return {
      appContext: null,
      probe: { probeId: 1, editable: false, verdict: 'not_editable', decisive: false },
    }
    return undefined
  }),
  startCapture: vi.fn(async () => ({ label: 'Test microphone' })),
  stopCapture: vi.fn(async () => undefined),
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: (command: string, args?: Record<string, unknown>) => state.invoke(command, args) }))
vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(),
  listen: vi.fn(async () => () => undefined),
}))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: vi.fn() }))
vi.mock('../../audio', () => ({
  startCapture: () => state.startCapture(),
  stopCapture: () => state.stopCapture(),
}))
vi.mock('@/services/transcription', () => ({ getProvider: () => state.provider }))

import { RecorderOrchestrator } from '../RecorderOrchestrator'
import { testSeam, type RecorderTestSeam } from './recorderTestSeam'
import { t } from '@/i18n'

describe('file transcription recorder admission', () => {
  beforeEach(() => {
    state.provider.mode = 'local'
    state.provider.isReady.mockReset().mockReturnValue(true)
    state.provider.connect.mockReset().mockResolvedValue(undefined)
    state.provider.start.mockReset().mockReturnValue(true)
    state.provider.cancel.mockReset()
    state.provider.disconnect.mockReset()
    state.invoke.mockClear()
    state.startCapture.mockReset().mockResolvedValue({ label: 'Test microphone' })
    state.stopCapture.mockReset().mockResolvedValue(undefined)
  })

  it('rejects a local hotkey start before provider readiness or microphone capture', async () => {
    const recorder = new RecorderOrchestrator()
    recorder.admission.setFileTranscriptionAdmissionReady(true)
    recorder.admission.reserveFileTranscription()

    await recorder.startRecording()

    expect(state.provider.isReady).not.toHaveBeenCalled()
    expect(state.startCapture).not.toHaveBeenCalled()
  })

  it('rejects file admission while local dictation startup still owns the start lock', async () => {
    let resolveContext!: (value: unknown) => void
    const contextPromise = new Promise((resolve) => { resolveContext = resolve })
    state.invoke.mockImplementation(async (command: string) => {
      if (command === 'get_recording_context') return contextPromise
      if (command === 'get_recording_window') return {
        appContext: null,
        probe: { probeId: 1, editable: false, verdict: 'not_editable', decisive: false },
      }
      if (command === 'present_overlay') return 1
      if (command === 'get_mic_mute_state') return { matched: false, muted: false }
      return undefined
    })
    const recorder = new RecorderOrchestrator()
    recorder.admission.setFileTranscriptionAdmissionReady(true)
    const starting = recorder.startRecording()
    await Promise.resolve()

    expect(() => recorder.admission.reserveFileTranscription()).toThrow()
    // Nothing on the microphone path waits for a native answer, so it is already open while the
    // start context is pending.
    expect(state.startCapture).toHaveBeenCalledTimes(1)

    const ipc = {
      listen: vi.fn(async <T>(_event: string, _handler: (event: { payload: T }) => void) => () => undefined),
      invoke: vi.fn(async <T>(command: string, _args?: Record<string, unknown>) => (command === 'get_file_transcription_state' ? null : undefined) as T),
    } as unknown as FileTranscriptionBridge
    const service = new FileTranscriptionService(ipc, recorder.admission)
    await expect(service.startWithCurrentSettings({
      filePath: 'C:/recording.mp4',
      outputDirectory: 'C:/output',
      ffmpegDirectory: null,
      audioStreamIndex: 0,
    })).rejects.toThrow()
    expect(ipc.invoke).not.toHaveBeenCalledWith('start_file_transcription', expect.anything())

    resolveContext({
      appContext: null,
      probe: { probeId: 1, editable: false, verdict: 'not_editable' },
    })
    await starting
    recorder.cleanup()
  })

  it.each([
    {
      name: 'finalizingLateRunId',
      busy: (seam: RecorderTestSeam) => {
        seam.finalizingLateRunId = 82
      },
    },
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
  ])('rejects file admission while an idle recorder still owns $name', ({ busy }) => {
    const recorder = new RecorderOrchestrator()
    busy(testSeam(recorder))

    expect(() => recorder.admission.reserveFileTranscription()).toThrow(t('filesBusy'))
  })

  it('allows cloud dictation to continue while a file owns local admission', async () => {
    state.provider.mode = 'cloud_api'
    const recorder = new RecorderOrchestrator()
    recorder.admission.reserveFileTranscription()

    await recorder.startRecording()

    expect(state.startCapture).toHaveBeenCalledTimes(1)
    recorder.cleanup()
  })

  it('refuses a second file until the first one is released', () => {
    const recorder = new RecorderOrchestrator()
    recorder.admission.reserveFileTranscription()
    expect(() => recorder.admission.reserveFileTranscription()).toThrow(t('filesBusy'))

    recorder.admission.releaseFileTranscription()
    expect(() => recorder.admission.reserveFileTranscription()).not.toThrow()
  })

  it('lets a file use the local engine while a cloud recorder waits for a late result', () => {
    state.provider.mode = 'cloud_api'
    const recorder = new RecorderOrchestrator()
    testSeam(recorder).finalizingLateRunId = 84

    expect(() => recorder.admission.reserveFileTranscription()).not.toThrow()
  })

  it.each([
    { name: 'files are still restoring', ready: false, message: 'filesUnavailable' },
    { name: 'a file uses the local engine', ready: true, message: 'filesBusy' },
  ] as const)('tells the user why a local press is refused while $name', async ({ ready, message }) => {
    const recorder = new RecorderOrchestrator()
    recorder.admission.setFileTranscriptionAdmissionReady(ready)
    if (ready) recorder.admission.reserveFileTranscription()

    await recorder.startRecording()

    const errors = state.invoke.mock.calls
      .filter(([command]) => command === 'present_overlay')
      .map(([, args]) => (args as { data: { errorMessage?: string } }).data.errorMessage)
    expect(errors).toEqual([t(message)])
    expect(recorder.getState()).toBe('idle')
  })
})

describe('computer subtitles and the local engine', () => {
  beforeEach(() => {
    state.provider.mode = 'local'
    state.invoke.mockClear()
  })

  it('refuses local subtitles until the file service has restored its state', async () => {
    const recorder = new RecorderOrchestrator()
    await expect(recorder.acquireSystemAudio('local')).rejects.toThrow(t('filesUnavailable'))

    recorder.admission.setFileTranscriptionAdmissionReady(true)
    await expect(recorder.acquireSystemAudio('local')).resolves.toBeUndefined()
  })

  it('refuses local subtitles while a file uses the local engine', async () => {
    const recorder = new RecorderOrchestrator()
    recorder.admission.setFileTranscriptionAdmissionReady(true)
    recorder.admission.reserveFileTranscription()
    await expect(recorder.acquireSystemAudio('local')).rejects.toThrow(t('filesBusy'))

    recorder.admission.releaseFileTranscription()
    await expect(recorder.acquireSystemAudio('local')).resolves.toBeUndefined()
  })

  it('lets cloud subtitles run whatever the file service does', async () => {
    state.provider.mode = 'cloud_api'
    const recorder = new RecorderOrchestrator()
    recorder.admission.reserveFileTranscription()

    await expect(recorder.acquireSystemAudio('cloud_api')).resolves.toBeUndefined()
  })

  it('judges local subtitles by their own engine under a cloud dictation mode', async () => {
    state.provider.mode = 'cloud_api'
    const recorder = new RecorderOrchestrator()
    recorder.admission.setFileTranscriptionAdmissionReady(true)
    await recorder.acquireSystemAudio('local')
    expect(() => recorder.admission.reserveFileTranscription()).toThrow(t('filesBusy'))
  })

  it('lets cloud subtitles keep the local dictation mode and a new file', async () => {
    const recorder = new RecorderOrchestrator()
    recorder.admission.setFileTranscriptionAdmissionReady(true)
    recorder.admission.reserveFileTranscription()

    await expect(recorder.acquireSystemAudio('cloud_api')).resolves.toBeUndefined()
    recorder.admission.releaseFileTranscription()
    expect(() => recorder.admission.reserveFileTranscription()).not.toThrow()
  })

  it('refuses a file during local subtitles and admits it after they end', async () => {
    const recorder = new RecorderOrchestrator()
    recorder.admission.setFileTranscriptionAdmissionReady(true)
    await recorder.acquireSystemAudio('local')
    expect(() => recorder.admission.reserveFileTranscription()).toThrow(t('filesBusy'))

    await recorder.releaseSystemAudio()
    expect(() => recorder.admission.reserveFileTranscription()).not.toThrow()
  })

  it.each([
    { name: 'a local provider was confirmed', subtitles: true, refused: true },
    { name: 'there is no subtitle session', subtitles: false, refused: false },
  ] as const)(
    'the local check decides whether a file is refused when $name: $refused',
    async ({ subtitles, refused }) => {
      state.provider.mode = 'cloud_api'
      const recorder = new RecorderOrchestrator()
      recorder.admission.setFileTranscriptionAdmissionReady(true)
      if (subtitles) await recorder.acquireSystemAudio('cloud_api')

      recorder.admission.assertLocalSystemAudioAdmission()

      const reserve = () => recorder.admission.reserveFileTranscription()
      if (refused) expect(reserve).toThrow(t('filesBusy'))
      else expect(reserve).not.toThrow()
    },
  )

  it('the local check refuses subtitles while files are restoring or use the engine', () => {
    const recorder = new RecorderOrchestrator()
    expect(() => recorder.admission.assertLocalSystemAudioAdmission()).toThrow(t('filesUnavailable'))

    recorder.admission.setFileTranscriptionAdmissionReady(true)
    recorder.admission.reserveFileTranscription()
    expect(() => recorder.admission.assertLocalSystemAudioAdmission()).toThrow(t('filesBusy'))
  })
})
