// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The microphone path of a recording start, driven through the real orchestrator, runCapture and
// micRouting. Only the native edge is replaced: IPC, the settings store, WebView devices, the
// provider and the audio module, which is modeled by a small engine that keeps the invariant of
// the real one: a stop supersedes every start still in flight, and a start that was superseded
// opens nothing.
const harness = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  /** Settings whose read never answers. */
  held: new Set<string>(),
  settingReads: [] as string[],
  events: new Map<string, (event: { payload: unknown }) => void>(),
  invoke: vi.fn(),
  emitter: vi.fn(),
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
  listEndpoints: vi.fn(),
  enumerateDevices: vi.fn(),
  recordingContext: {
    appContext: null,
    probe: { editable: true, hwnd: '0x1', process: 'Editor', detail: 'editable' },
  },
}))

vi.mock('@/services/store', () => {
  const getSetting = vi.fn(async (key: string, fallback: unknown) => {
    harness.settingReads.push(key)
    if (harness.held.has(key)) return new Promise(() => undefined)
    return harness.settings.has(key) ? harness.settings.get(key) : getDefault(key, fallback)
  })
  return {
    addHistory: vi.fn(async () => undefined),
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
  loadSelectionAiConfig: vi.fn(async () => null),
}))

import { getDefault } from '@/services/defaults'
import { RecorderOrchestrator } from '../RecorderOrchestrator'
import { testSeam } from './recorderTestSeam'
import { recordingWindowAnswer } from './recordingWindowAnswer'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const CABLE = 'CABLE Output'
const USB = 'USB Microphone'
const endpoint = (name: string, extra: object = {}) => ({
  name,
  enumerator: 'USB',
  isVirtual: false,
  isDefault: false,
  isDefaultCommunications: false,
  ...extra,
})
const virtualDefault = endpoint(CABLE, { enumerator: 'ROOT', isVirtual: true, isDefault: true })
const usb = endpoint(USB, { isDefaultCommunications: true })
const input = (deviceId: string, label: string, groupId = deviceId) => ({ deviceId, groupId, label, kind: 'audioinput' })
const virtualWithUsb = {
  endpoints: [virtualDefault, usb],
  inputs: [input('default', `Default - ${CABLE}`, 'cable'), input('usb-mic', USB, 'usb')],
}

/** Models the audio module: one capture at a time, and a stop supersedes any start in flight. */
const engine = {
  generation: 0,
  open: 0,
  calls: [] as Array<{
    deviceId: string | undefined
    onData: (buffer: ArrayBuffer) => void
    onFrame: (frame: Int16Array) => void
  }>,
  startGates: [] as Array<Promise<void>>,
  stopGates: [] as Array<Promise<void>>,
}

function settle() {
  return new Promise<void>((done) => setTimeout(done, 0))
}

async function createRecorder(options: { init?: boolean } = {}) {
  const recorder = new RecorderOrchestrator()
  recorder.admission.setFileTranscriptionAdmissionReady(true)
  // init() also registers the PTT listeners and refreshes the settings itself.
  if (options.init) await recorder.init()
  else await recorder.refreshRuntimeSettings()
  return recorder
}

/** The WebView lists its inputs only after a stream was opened, like a profile without a saved grant. */
function inputsAfterFirstCapture(inputs: ReturnType<typeof input>[]) {
  harness.enumerateDevices.mockImplementation(async () => (engine.calls.length === 0 ? [] : inputs))
}

function stubMediaDevices() {
  const devices = Object.assign(new EventTarget(), {
    enumerateDevices: (...args: unknown[]) => harness.enumerateDevices(...args),
  })
  vi.stubGlobal('navigator', { mediaDevices: devices })
  return devices
}

beforeEach(() => {
  harness.settings.clear()
  harness.held.clear()
  harness.settingReads.length = 0
  harness.events.clear()
  harness.addRuntimeEvent.mockClear()
  harness.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'get_recording_context') return harness.recordingContext
    if (command === 'get_recording_window') return recordingWindowAnswer(harness.recordingContext)
    if (command === 'get_mic_mute_state') return { matched: false, muted: false }
    if (command === 'list_capture_endpoints') return harness.listEndpoints()
    return 1
  })
  harness.provider.isReady.mockReset().mockReturnValue(true)
  harness.provider.connect.mockReset().mockResolvedValue(undefined)
  harness.provider.start.mockReset().mockReturnValue(true)
  harness.provider.stop.mockReset()
  harness.provider.cancel.mockReset()
  harness.provider.sendAudio.mockReset()
  harness.listEndpoints.mockReset().mockResolvedValue([])
  harness.enumerateDevices.mockReset().mockResolvedValue([])

  engine.generation = 0
  engine.open = 0
  engine.calls.length = 0
  engine.startGates.length = 0
  engine.stopGates.length = 0
  harness.startCapture.mockReset().mockImplementation(async (
    deviceId: string | undefined,
    onData: (buffer: ArrayBuffer) => void,
    _onVolume: unknown,
    onFrame: (frame: Int16Array) => void,
  ) => {
    const generation = ++engine.generation
    engine.calls.push({ deviceId, onData, onFrame })
    const gate = engine.startGates.shift()
    if (gate) await gate
    if (generation !== engine.generation) throw new Error('Microphone capture start superseded')
    engine.open++
    return { label: deviceId === 'usb-mic' ? USB : CABLE, deviceId: deviceId ?? 'default', groupId: 'group' }
  })
  harness.stopCapture.mockReset().mockImplementation(async () => {
    engine.generation++
    const gate = engine.stopGates.shift()
    if (gate) await gate
    engine.open = 0
  })
  stubMediaDevices()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('opening the microphone', () => {
  it('requests the capture while the endpoint list and the boost read are still pending', async () => {
    harness.settings.set('micBoost', '7.5')
    const endpoints = deferred<unknown[]>()
    harness.listEndpoints.mockReturnValue(endpoints.promise)
    const recorder = await createRecorder()
    harness.held.add('micBoost')
    const boostReads = () => harness.settingReads.filter((key) => key === 'micBoost').length
    const readsBeforeStart = boostReads()

    const starting = recorder.startRecording()
    try {
      await vi.waitFor(() => expect(harness.startCapture).toHaveBeenCalledTimes(1))
      expect(harness.startCapture.mock.calls[0][4]).toMatchObject({ micBoost: '7.5' })
      expect(boostReads(), 'the start must use the cached boost').toBe(readsBeforeStart)
      expect(recorder.getState(), 'listening waits for the verified capture').toBe('idle')

      endpoints.resolve([])
      await starting
      expect(recorder.getState()).toBe('recording')
    } finally {
      endpoints.resolve([])
      await starting
      recorder.cleanup()
    }
  })

  it('uses a boost changed in settings from the next start on', async () => {
    harness.settings.set('micBoost', '3')
    const recorder = await createRecorder()
    harness.settings.set('micBoost', '10')
    await recorder.refreshRuntimeSettings()
    try {
      await recorder.startRecording()

      expect(harness.startCapture.mock.calls[0][4]).toMatchObject({ micBoost: '10' })
    } finally {
      recorder.cleanup()
    }
  })

  it('drops the audio of a replaced capture and sends only the final capture', async () => {
    harness.listEndpoints.mockResolvedValue(virtualWithUsb.endpoints)
    const verification = deferred<ReturnType<typeof input>[]>()
    const recorder = await createRecorder()
    harness.enumerateDevices.mockImplementation(() => verification.promise)
    const starting = recorder.startRecording()
    try {
      await vi.waitFor(() => expect(harness.enumerateDevices).toHaveBeenCalled())
      // The first capture is open and its route is still being verified: this audio is the
      // virtual cable's and belongs to no recording.
      const [replaced] = engine.calls
      replaced.onFrame(new Int16Array(1600).fill(100))
      replaced.onData(new ArrayBuffer(2))
      expect(harness.provider.sendAudio).not.toHaveBeenCalled()
      expect(testSeam(recorder).recordedChunks).toHaveLength(0)
      expect(testSeam(recorder).audioSentSamples).toBe(0)

      verification.resolve(virtualWithUsb.inputs)
      await starting
      await vi.waitFor(() => expect(harness.provider.start).toHaveBeenCalledTimes(1))
      expect(engine.calls.map((call) => call.deviceId)).toEqual([undefined, 'usb-mic'])
      expect(harness.provider.sendAudio, 'the pre-start buffer holds nothing of the replaced capture').not.toHaveBeenCalled()

      const live = new ArrayBuffer(4)
      engine.calls[1].onFrame(new Int16Array(1600).fill(100))
      engine.calls[1].onData(live)

      expect(harness.provider.sendAudio.mock.calls.map(([buffer]) => buffer)).toEqual([live])
      expect(testSeam(recorder).recordedChunks).toHaveLength(1)
      expect(testSeam(recorder).audioSentSamples).toBe(1600)
    } finally {
      verification.resolve(virtualWithUsb.inputs)
      await starting
      recorder.cleanup()
    }
  })
})

describe('no capture is left open when a start ends while the route is being settled', () => {
  /**
   * A stage the start is held in, and what releases it. `stops` is how many times the capture is
   * stopped when the start fails there: the abandoned start's own cleanup, plus the stop of the
   * replaced capture once that was requested.
   */
  const stages = [
    {
      name: 'the first capture is opening',
      stops: 1,
      hold: () => {
        const gate = deferred()
        engine.startGates.push(gate.promise)
        return { reached: () => engine.calls.length === 1, release: () => gate.resolve() }
      },
    },
    {
      name: 'the endpoint list is pending',
      stops: 1,
      hold: () => {
        const endpoints = deferred<unknown[]>()
        harness.listEndpoints.mockReturnValue(endpoints.promise)
        return {
          reached: () => engine.open === 1,
          release: () => endpoints.resolve(virtualWithUsb.endpoints),
        }
      },
    },
    {
      name: 'the route is being verified',
      stops: 1,
      hold: () => {
        const verification = deferred<ReturnType<typeof input>[]>()
        const asked = harness.enumerateDevices.mock.calls.length
        harness.enumerateDevices.mockImplementation(() => verification.promise)
        return {
          reached: () => harness.enumerateDevices.mock.calls.length > asked && engine.open === 1,
          release: () => verification.resolve(virtualWithUsb.inputs),
        }
      },
    },
    {
      name: 'the replaced capture is stopping',
      stops: 2,
      hold: () => {
        const stop = deferred()
        engine.stopGates.push(stop.promise)
        return { reached: () => harness.stopCapture.mock.calls.length === 1, release: () => stop.resolve() }
      },
    },
    {
      name: 'the replacement is opening',
      stops: 2,
      hold: () => {
        const gate = deferred()
        engine.startGates.push(Promise.resolve(), gate.promise)
        return { reached: () => engine.calls.length === 2, release: () => gate.resolve() }
      },
    },
  ]

  async function prepare() {
    harness.listEndpoints.mockResolvedValue(virtualWithUsb.endpoints)
    inputsAfterFirstCapture(virtualWithUsb.inputs)
    return createRecorder({ init: true })
  }

  function pressRelease() {
    const listener = harness.events.get('ptt-up')
    expect(listener, 'the recorder listens for the PTT release').toBeTypeOf('function')
    listener?.({ payload: undefined })
  }

  it.each(stages)('a failed provider connection while $name', async ({ hold, stops }) => {
    const recorder = await prepare()
    let failConnection!: (error: Error) => void
    harness.provider.connect.mockReturnValue(new Promise<void>((_, reject) => { failConnection = reject }))
    const stage = hold()
    const starting = recorder.startRecording()
    try {
      await vi.waitFor(() => expect(stage.reached()).toBe(true))
      const requestedBefore = harness.startCapture.mock.calls.length

      failConnection(new Error('connection refused'))
      // The failed start invalidates its run before the stage is released.
      await settle()
      stage.release()
      await starting
      await settle()

      expect(harness.startCapture, 'the abandoned route must not open another microphone')
        .toHaveBeenCalledTimes(requestedBefore)
      expect(engine.open, 'the microphone must not stay open').toBe(0)
      expect(harness.stopCapture, 'an abandoned route must not stop the capture of a later start')
        .toHaveBeenCalledTimes(stops)
      expect(Math.max(...harness.stopCapture.mock.invocationCallOrder))
        .toBeGreaterThan(Math.max(...harness.startCapture.mock.invocationCallOrder))
      expect(harness.provider.start).not.toHaveBeenCalled()
      expect(harness.provider.sendAudio).not.toHaveBeenCalled()
      expect(recorder.getState()).toBe('idle')
    } finally {
      stage.release()
      recorder.cleanup()
    }
  })

  it.each(stages)('a PTT release while $name stops the recording after the start', async ({ hold }) => {
    const recorder = await prepare()
    const stage = hold()
    const starting = recorder.startRecording()
    try {
      await vi.waitFor(() => expect(stage.reached()).toBe(true))

      pressRelease()
      stage.release()
      await starting
      await vi.waitFor(() => expect(recorder.getState()).toBe('idle'))

      expect(engine.calls.map((call) => call.deviceId), 'the release does not change the route').toEqual([undefined, 'usb-mic'])
      expect(engine.open, 'the microphone must not stay open').toBe(0)
      expect(harness.provider.start, 'the start finishes before the release stops it').toHaveBeenCalledTimes(1)
      expect(harness.provider.sendAudio, 'no audio after the release, none from the replaced capture').not.toHaveBeenCalled()
    } finally {
      stage.release()
      recorder.cleanup()
    }
  })

  it('Esc while listening on the replacement stops that capture and opens nothing else', async () => {
    // Editor text is read before provider.start, so the start waits for the pending context.
    harness.settings.set('contextAwareWritingEnabled', true)
    harness.settings.set('aiEnabled', true)
    const recorder = await prepare()
    const originalInvoke = harness.invoke.getMockImplementation()!
    const context = deferred<unknown>()
    harness.invoke.mockImplementation((command: string, args?: unknown) => (
      command === 'get_recording_context' ? context.promise : originalInvoke(command, args)
    ))
    const starting = recorder.startRecording()
    try {
      await vi.waitFor(() => expect(recorder.getState()).toBe('recording'))
      expect(engine.calls.map((call) => call.deviceId)).toEqual([undefined, 'usb-mic'])

      await testSeam(recorder).cancelRecording(testSeam(recorder).activeRunId)
      context.resolve(harness.recordingContext)
      await starting

      expect(engine.open).toBe(0)
      expect(engine.calls).toHaveLength(2)
      expect(harness.provider.start).not.toHaveBeenCalled()
      expect(recorder.getState()).toBe('idle')
    } finally {
      context.resolve(harness.recordingContext)
      await starting
      recorder.cleanup()
    }
  })
})

describe('the prepared route', () => {
  const listCalls = () => harness.listEndpoints.mock.calls.length

  it('is refreshed in the background by init and by every settings refresh', async () => {
    const recorder = new RecorderOrchestrator()
    recorder.admission.setFileTranscriptionAdmissionReady(true)

    await recorder.init()
    expect(listCalls()).toBe(1)

    await recorder.refreshRuntimeSettings()
    expect(listCalls()).toBe(2)
    recorder.cleanup()
  })

  it('is refreshed when the microphones change, and no longer after cleanup', async () => {
    const devices = stubMediaDevices()
    const recorder = new RecorderOrchestrator()
    await recorder.init()
    const afterInit = listCalls()

    devices.dispatchEvent(new Event('devicechange'))
    await vi.waitFor(() => expect(listCalls()).toBe(afterInit + 1))

    recorder.cleanup()
    devices.dispatchEvent(new Event('devicechange'))
    await settle()
    expect(listCalls()).toBe(afterInit + 1)
  })

  it('opens the alternative at once on the first start after a refresh that avoided the virtual default', async () => {
    harness.listEndpoints.mockResolvedValue(virtualWithUsb.endpoints)
    harness.enumerateDevices.mockResolvedValue(virtualWithUsb.inputs)
    const recorder = await createRecorder()
    try {
      await recorder.startRecording()

      expect(engine.calls.map((call) => call.deviceId)).toEqual(['usb-mic'])
      expect(harness.stopCapture).not.toHaveBeenCalled()
    } finally {
      recorder.cleanup()
    }
  })

  it('remembers the route a start verified, so the next start opens it at once', async () => {
    const recorder = await createRecorder()
    await settle()
    harness.listEndpoints.mockResolvedValue(virtualWithUsb.endpoints)
    inputsAfterFirstCapture(virtualWithUsb.inputs)
    try {
      await recorder.startRecording()
      expect(engine.calls.map((call) => call.deviceId)).toEqual([undefined, 'usb-mic'])
      await testSeam(recorder).cancelRecording(testSeam(recorder).activeRunId)
      const stopsAfterFirst = harness.stopCapture.mock.calls.length
      engine.calls.length = 0

      await recorder.startRecording()

      expect(engine.calls.map((call) => call.deviceId)).toEqual(['usb-mic'])
      expect(harness.stopCapture).toHaveBeenCalledTimes(stopsAfterFirst)
    } finally {
      recorder.cleanup()
    }
  })

  it('keeps the route of a start in flight when a refresh lands, and uses the result for the next start', async () => {
    const devices = stubMediaDevices()
    const recorder = await createRecorder({ init: true })
    let failConnection!: (error: Error) => void
    harness.provider.connect.mockReturnValueOnce(new Promise<void>((_, reject) => { failConnection = reject }))
    const firstOpen = deferred()
    engine.startGates.push(firstOpen.promise)
    const starting = recorder.startRecording()
    try {
      await vi.waitFor(() => expect(engine.calls).toHaveLength(1))
      // The system changes while the first capture is still opening, and the refresh finds it.
      harness.listEndpoints.mockResolvedValue(virtualWithUsb.endpoints)
      harness.enumerateDevices.mockResolvedValue(virtualWithUsb.inputs)
      devices.dispatchEvent(new Event('devicechange'))
      await settle()
      failConnection(new Error('connection refused'))
      firstOpen.resolve()
      await starting

      expect(engine.calls.map((call) => call.deviceId), 'the start in flight keeps the route it began with').toEqual([undefined])

      await recorder.startRecording()
      expect(engine.calls.map((call) => call.deviceId)).toEqual([undefined, 'usb-mic'])
    } finally {
      firstOpen.resolve()
      await starting
      recorder.cleanup()
    }
  })

  it('does not hold the start for a refresh that never answers', async () => {
    harness.listEndpoints.mockReturnValue(new Promise(() => undefined))
    const recorder = new RecorderOrchestrator()
    recorder.admission.setFileTranscriptionAdmissionReady(true)
    void recorder.refreshRuntimeSettings()
    await settle()

    void recorder.startRecording()

    await vi.waitFor(() => expect(harness.startCapture).toHaveBeenCalledTimes(1))
    recorder.cleanup()
  })
})
