// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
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
  listCaptureEndpoints: vi.fn(),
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
import type { StartMark } from '../startTimeline'
import type { StartTrigger } from '../types'
import { RecorderOrchestrator } from '../RecorderOrchestrator'
import { testSeam } from './recorderTestSeam'
import { recordingWindowAnswer } from './recordingWindowAnswer'

interface StartTimingDetail {
  trigger: string
  keyToJsMs: number | null
  firstStartInSession: boolean
  providerMode: string
  needsUiaBeforeStart: boolean
  micKeepReady: boolean
  marks: Partial<Record<StartMark, number>>
}

const TRIGGER: StartTrigger = {
  source: 'ptt',
  keyTimestampMs: 1_700_000_000_000,
  receivedAtPerf: 1_000,
  receivedAtMs: 1_700_000_000_012,
}

/** What the real startCapture reports before it returns, in its own order. */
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

/** Keeps get_recording_context pending, modeling a busy foreground app. */
function holdRecordingContext() {
  const pending = deferred<unknown>()
  const originalInvoke = harness.invoke.getMockImplementation()!
  harness.invoke.mockImplementation((command: string, args?: unknown) => (
    command === 'get_recording_context' ? pending.promise : originalInvoke(command, args)
  ))
  return pending
}

/** Text context needs UI Automation, so provider.start waits for the full capture. */
function requireUiaBeforeStart() {
  harness.settings.set('aiEnabled', true)
  harness.settings.set('contextAwareWritingEnabled', true)
}

function timingRecords() {
  return harness.addRuntimeEvent.mock.calls
    .filter(([level, source, message]) => (
      level === 'info' && source === 'recorder' && message === 'Recording start timing'
    ))
    .map(([, , , detail]) => detail as StartTimingDetail)
}

/** Delivers one audio buffer the way audio.ts does: the PCM frame first, then its buffer. */
function feedAudio() {
  const calls = harness.startCapture.mock.calls
  const [, onData, , onFrame] = calls[calls.length - 1] as [
    unknown, (buffer: ArrayBuffer) => void, unknown, (frame: Int16Array) => void,
  ]
  onFrame(new Int16Array(1600).fill(100))
  onData(new ArrayBuffer(2))
}

function nonNegativeIntegers(marks: Record<string, number>) {
  return Object.values(marks).every((value) => Number.isInteger(value) && value >= 0)
}

/** An increasing clock, so a mark placed at the wrong step breaks the causal order checks. */
let clock = 0

beforeEach(() => {
  clock = 1_010
  vi.spyOn(performance, 'now').mockImplementation(() => clock++)
  harness.settings.clear()
  harness.events.clear()
  harness.addRuntimeEvent.mockClear()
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
  harness.provider.stop.mockReset()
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

describe('when the record is written', () => {
  it('writes one record at the first audio buffer after provider.start, not at provider.start', async () => {
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(TRIGGER)
      expect(harness.provider.start).toHaveBeenCalledTimes(1)
      expect(timingRecords()).toHaveLength(0)

      feedAudio()

      const [record] = timingRecords()
      expect(timingRecords()).toHaveLength(1)
      expect(Object.keys(record.marks)).toContain('firstAudio')
      expect(Object.keys(record.marks)).toContain('providerStarted')
    } finally {
      recorder.cleanup()
    }
  })

  it('writes it at provider.start when audio arrived before it', async () => {
    requireUiaBeforeStart()
    const pending = holdRecordingContext()
    const recorder = await createRecorder()
    const starting = recorder.startRecording(TRIGGER)
    try {
      await vi.waitFor(() => expect(recorder.getState()).toBe('recording'))
      feedAudio()
      expect(harness.provider.start).not.toHaveBeenCalled()
      expect(timingRecords()).toHaveLength(0)

      pending.resolve(harness.recordingContext)
      await starting

      const [record] = timingRecords()
      expect(timingRecords()).toHaveLength(1)
      expect(record.needsUiaBeforeStart).toBe(true)
      expect(Object.keys(record.marks)).toEqual(expect.arrayContaining(['firstAudio', 'providerStarted']))
      expect(record.marks.firstAudio!).toBeLessThanOrEqual(record.marks.providerStarted!)
    } finally {
      pending.resolve(harness.recordingContext)
      await starting
      recorder.cleanup()
    }
  })

  it('writes it at the stop when the run is stopped before any buffer', async () => {
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(TRIGGER)
      expect(timingRecords()).toHaveLength(0)

      await testSeam(recorder).stopRecording()

      const [record] = timingRecords()
      expect(timingRecords()).toHaveLength(1)
      expect(record.marks).toHaveProperty('providerStarted')
      expect(record.marks).not.toHaveProperty('firstAudio')
    } finally {
      recorder.cleanup()
    }
  })

  it('writes it at the stop that follows a release latched before provider.start', async () => {
    requireUiaBeforeStart()
    const pending = holdRecordingContext()
    const recorder = await createRecorder()
    const starting = recorder.startRecording(TRIGGER)
    try {
      await vi.waitFor(() => expect(recorder.getState()).toBe('recording'))
      await testSeam(recorder).stopRecording()
      expect(harness.provider.start).not.toHaveBeenCalled()
      expect(timingRecords()).toHaveLength(0)

      pending.resolve(harness.recordingContext)
      await starting

      const [record] = timingRecords()
      expect(timingRecords()).toHaveLength(1)
      expect(record.marks).toHaveProperty('providerStarted')
      expect(record.marks).not.toHaveProperty('firstAudio')
      expect(harness.provider.start.mock.invocationCallOrder[0])
        .toBeLessThan(harness.addRuntimeEvent.mock.invocationCallOrder[
          harness.addRuntimeEvent.mock.calls.findIndex(([, , message]) => message === 'Recording start timing')
        ])
    } finally {
      pending.resolve(harness.recordingContext)
      await starting
      recorder.cleanup()
    }
  })

  it('writes it at the cancel when the run is canceled before any buffer', async () => {
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(TRIGGER)

      await testSeam(recorder).cancelRecording(testSeam(recorder).activeRunId)

      const [record] = timingRecords()
      expect(timingRecords()).toHaveLength(1)
      expect(record.marks).toHaveProperty('providerStarted')
      expect(record.marks).not.toHaveProperty('firstAudio')
    } finally {
      recorder.cleanup()
    }
  })

  it('does not let a cancel that targets another run write the record of the live one', async () => {
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(TRIGGER)

      await testSeam(recorder).cancelRecording(testSeam(recorder).activeRunId + 1)

      expect(timingRecords()).toHaveLength(0)
    } finally {
      recorder.cleanup()
    }
  })

  it('writes no second record for a later buffer or stop of the same run', async () => {
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(TRIGGER)
      feedAudio()
      expect(timingRecords()).toHaveLength(1)

      feedAudio()
      await testSeam(recorder).stopRecording()

      expect(timingRecords()).toHaveLength(1)
    } finally {
      recorder.cleanup()
    }
  })

  it('writes no record for a run canceled before provider.start', async () => {
    requireUiaBeforeStart()
    const pending = holdRecordingContext()
    const recorder = await createRecorder()
    const starting = recorder.startRecording(TRIGGER)
    try {
      await vi.waitFor(() => expect(recorder.getState()).toBe('recording'))
      feedAudio()

      await testSeam(recorder).cancelRecording(testSeam(recorder).activeRunId)
      pending.resolve(harness.recordingContext)
      await starting

      expect(harness.provider.start).not.toHaveBeenCalled()
      expect(timingRecords()).toHaveLength(0)
    } finally {
      pending.resolve(harness.recordingContext)
      await starting
      recorder.cleanup()
    }
  })

  it('writes no record for a start whose provider connection fails, and keeps the first-start flag', async () => {
    harness.provider.connect.mockRejectedValueOnce(new Error('offline'))
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(TRIGGER)
      expect(recorder.getState()).toBe('idle')
      expect(harness.provider.start).not.toHaveBeenCalled()
      expect(timingRecords()).toHaveLength(0)

      await recorder.startRecording(TRIGGER)
      feedAudio()

      expect(timingRecords().map((record) => record.firstStartInSession)).toEqual([true])
    } finally {
      recorder.cleanup()
    }
  })

  it('does not put a mark that is reached after the record into it', async () => {
    const full = holdRecordingContext()
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(TRIGGER)
      feedAudio()
      const [record] = timingRecords()
      expect(record.marks).not.toHaveProperty('fullContextReady')

      full.resolve(harness.recordingContext)
      await vi.waitFor(() => expect(testSeam(recorder).startTiming!.timeline.marks()).toHaveProperty('fullContextReady'))

      expect(record.marks).not.toHaveProperty('fullContextReady')
    } finally {
      full.resolve(harness.recordingContext)
      recorder.cleanup()
    }
  })
})

describe('what the record holds', () => {
  it('has exactly the documented keys and keeps device and window details out', async () => {
    harness.settings.set('selectedMic', 'secret-device-id')
    harness.recordingContext = {
      appContext: { processName: 'Secret.exe', windowTitle: 'Secret title' } as never,
      probe: harness.recordingContext.probe,
    }
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(TRIGGER)
      feedAudio()

      const [record] = timingRecords()
      expect(Object.keys(record).sort()).toEqual([
        'firstStartInSession',
        'keyToJsMs',
        'marks',
        'micKeepReady',
        'needsUiaBeforeStart',
        'providerMode',
        'trigger',
      ])
      expect(nonNegativeIntegers(record.marks as Record<string, number>)).toBe(true)
      expect(JSON.stringify(record)).not.toMatch(/secret|Microphone|Editor/i)
    } finally {
      harness.recordingContext = { appContext: null, probe: harness.recordingContext.probe }
      recorder.cleanup()
    }
  })

  it('reports the mode and the settings the run started with', async () => {
    harness.settings.set('micKeepReady', true)
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(TRIGGER)
      feedAudio()

      expect(timingRecords()[0]).toMatchObject({
        providerMode: 'server',
        needsUiaBeforeStart: false,
        micKeepReady: true,
      })
    } finally {
      recorder.cleanup()
    }
  })

  it.each([
    { name: 'a hold key press', trigger: TRIGGER, expected: { trigger: 'ptt', keyToJsMs: 12 } },
    {
      name: 'a hands-free press',
      trigger: { ...TRIGGER, source: 'hands_free' as const },
      expected: { trigger: 'hands_free', keyToJsMs: 12 },
    },
    {
      name: 'a trigger without a key timestamp',
      trigger: { source: 'ptt' as const, receivedAtPerf: 1_000, receivedAtMs: 1_700_000_000_012 },
      expected: { trigger: 'ptt', keyToJsMs: null },
    },
    { name: 'no trigger', trigger: undefined, expected: { trigger: 'other', keyToJsMs: null } },
  ])('names the trigger and the key delay for $name', async ({ trigger, expected }) => {
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(trigger)
      feedAudio()

      expect(timingRecords()[0]).toMatchObject(expected)
    } finally {
      recorder.cleanup()
    }
  })

  it('counts the marks from the key event, or from the entry when there is no trigger', async () => {
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(TRIGGER)
      feedAudio()
      const withTrigger = timingRecords()[0].marks.startEntered!
      await testSeam(recorder).cancelRecording(testSeam(recorder).activeRunId)

      await recorder.startRecording()
      feedAudio()
      const withoutTrigger = timingRecords()[1].marks.startEntered!

      // The trigger arrived at clock 1000 and the start was entered after 1010; the start without
      // a trigger is measured from its own entry, a few ticks earlier than its first mark.
      expect(withTrigger).toBeGreaterThanOrEqual(10)
      expect(withoutTrigger).toBeLessThan(10)
    } finally {
      recorder.cleanup()
    }
  })

  it('flags only the first record of the recorder as the first start', async () => {
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(TRIGGER)
      feedAudio()
      await testSeam(recorder).cancelRecording(testSeam(recorder).activeRunId)
      expect(recorder.getState()).toBe('idle')

      await recorder.startRecording(TRIGGER)
      feedAudio()

      expect(timingRecords().map((record) => record.firstStartInSession)).toEqual([true, false])
    } finally {
      recorder.cleanup()
    }
  })
})

describe('the marks', () => {
  const VIRTUAL_DEFAULT = [{
    name: 'CABLE Output',
    enumerator: 'ROOT',
    isVirtual: true,
    isDefault: true,
    isDefaultCommunications: false,
  }]

  it.each([
    { name: 'a real default route', endpoints: [], webDevices: false },
    { name: 'a virtual default route', endpoints: VIRTUAL_DEFAULT, webDevices: true },
  ])('are reached in causal order on $name', async ({ endpoints, webDevices }) => {
    harness.listCaptureEndpoints.mockResolvedValue(endpoints)
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(TRIGGER)
      feedAudio()

      const { marks } = timingRecords()[0]
      // The route is verified after the capture opened, and the microphone opens without
      // waiting for the endpoint list: the route is resolved only once both are there.
      const chain: StartMark[] = [
        'startEntered',
        'overlayRequested',
        'gumRequested',
        'gumResolved',
        'micPlanResolved',
        'captureOpened',
        'listening',
        'providerStarted',
      ]
      expect(Object.keys(marks)).toEqual(expect.arrayContaining(chain))
      for (let i = 1; i < chain.length; i++) {
        expect(marks[chain[i - 1]], `${chain[i - 1]} before ${chain[i]}`).toBeLessThanOrEqual(marks[chain[i]]!)
      }
      expect(marks.endpointsListed!).toBeLessThanOrEqual(marks.micPlanResolved!)
      if (webDevices) {
        expect(marks.gumResolved!).toBeLessThanOrEqual(marks.webDevicesListed!)
        expect(marks.endpointsListed!).toBeLessThanOrEqual(marks.webDevicesListed!)
        expect(marks.webDevicesListed!).toBeLessThanOrEqual(marks.micPlanResolved!)
      } else {
        expect(marks).not.toHaveProperty('webDevicesListed')
      }
      expect(marks.providerConnected!).toBeLessThanOrEqual(marks.listening!)
      expect(marks.startContextReady!).toBeLessThanOrEqual(marks.providerStarted!)
      expect(Object.keys(marks)).toEqual(expect.arrayContaining([
        ...CAPTURE_STEPS,
        'windowContextReady',
      ]))
    } finally {
      recorder.cleanup()
    }
  })

  it('lists them in the order they were reached', async () => {
    const recorder = await createRecorder()
    try {
      await recorder.startRecording(TRIGGER)
      feedAudio()

      const values = Object.values(timingRecords()[0].marks)
      expect(values).toEqual([...values].sort((a, b) => a - b))
    } finally {
      recorder.cleanup()
    }
  })
})

describe('through the real key events', () => {
  it('reports the delay between the key and the listener', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    const recorder = await createRecorder()
    await recorder.init()
    try {
      harness.events.get('ptt-down')!({ payload: { source: 'test', timestamp: 1_800_000_000_000 - 25 } })
      await vi.waitFor(() => expect(harness.provider.start).toHaveBeenCalledTimes(1))
      feedAudio()

      expect(timingRecords()).toHaveLength(1)
      expect(timingRecords()[0]).toMatchObject({ trigger: 'ptt', keyToJsMs: 25 })
    } finally {
      recorder.cleanup()
    }
  })

  it('reports a hands-free start as hands-free', async () => {
    const recorder = await createRecorder()
    await recorder.init()
    try {
      harness.events.get('toggle-hands-free')!({ payload: {} })
      await vi.waitFor(() => expect(harness.provider.start).toHaveBeenCalledTimes(1))
      feedAudio()

      expect(timingRecords()[0]).toMatchObject({ trigger: 'hands_free', keyToJsMs: null })
    } finally {
      recorder.cleanup()
    }
  })
})
