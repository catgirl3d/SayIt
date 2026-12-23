import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Listener = (data?: unknown) => void
type KeyEvent = 'down' | 'up' | 'hands_free' | 'ask_down' | 'ask_up' | 'translate' | 'timeout_warning'

const harness = vi.hoisted(() => ({
  listeners: {} as Partial<Record<KeyEvent, Listener>>,
  runtimeEvents: vi.fn(),
}))
vi.mock('@/services/bridge', () => ({
  onPTTDown: (cb: Listener) => { harness.listeners.down = cb },
  onPTTUp: (cb: Listener) => { harness.listeners.up = cb },
  onToggleHandsFree: (cb: Listener) => { harness.listeners.hands_free = cb },
  onAskDown: (cb: Listener) => { harness.listeners.ask_down = cb },
  onAskUp: (cb: Listener) => { harness.listeners.ask_up = cb },
  onTranslateSelection: (cb: Listener) => { harness.listeners.translate = cb },
  onPTTTimeoutWarning: (cb: Listener) => { harness.listeners.timeout_warning = cb },
}))
vi.mock('@/services/debugLog', () => ({ addRuntimeEvent: harness.runtimeEvents }))

import { DictationHotkeys } from '../dictationHotkeys'
import { StartHandshake } from '../startHandshake'
import {
  MAX_RECORDING_SEC,
  RECORDING_COUNTDOWN_SEC,
  type PTTEventPayload,
  type RecorderState,
} from '../types'

const NOW = 1_700_000_000_000
const COUNTDOWN_MS = RECORDING_COUNTDOWN_SEC * 1000
const WARNING_AT_MS = MAX_RECORDING_SEC * 1000 - COUNTDOWN_MS

function createHotkeys() {
  const recorder = { state: 'idle' as RecorderState, subtitlesActive: false, refusesStart: false }
  const handshake = new StartHandshake()
  const startRecording = vi.fn(() => { if (!recorder.refusesStart) handshake.begin() })
  const stopRecording = vi.fn()
  const showTimeoutWarning = vi.fn()
  const translateSelection = vi.fn()
  const hotkeys = new DictationHotkeys(handshake, {
    recorderState: () => recorder.state,
    areSubtitlesActive: () => recorder.subtitlesActive,
    startRecording,
    stopRecording,
    showTimeoutWarning,
    translateSelection,
  })
  hotkeys.listen()
  return {
    recorder, handshake, hotkeys, startRecording, stopRecording, showTimeoutWarning, translateSelection,
    finishStart() {
      handshake.release()
      recorder.state = 'recording'
    },
  }
}

function startHandsFreeRecording() {
  const setup = createHotkeys()
  emit('hands_free')
  setup.finishStart()
  expect(setup.hotkeys.handsFree).toBe(true)
  setup.hotkeys.armLimit()
  return setup
}

function emit(event: KeyEvent, payload?: PTTEventPayload) {
  harness.listeners[event]?.(payload)
}

function messages() {
  return harness.runtimeEvents.mock.calls.map(([, , message]) => message)
}

/** The reasons logged since the last call. */
function takeIgnoreReasons() {
  const reasons = harness.runtimeEvents.mock.calls
    .filter(([, , message]) => /ignored/i.test(message))
    .map(([, , , detail]) => detail.ignoreReason)
  harness.runtimeEvents.mockClear()
  return reasons
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  harness.listeners = {}
  harness.runtimeEvents.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('key events', () => {
  it('records from the press of the hold key to its release', () => {
    const { finishStart, startRecording, stopRecording } = createHotkeys()
    emit('down')
    expect(startRecording).toHaveBeenCalledTimes(1)
    finishStart()
    expect(stopRecording).not.toHaveBeenCalled()
    emit('up')
    expect(stopRecording).toHaveBeenCalledTimes(1)
    expect(messages()).toEqual([
      'event:down',
      'event:down accepted -> startRecording',
      'event:up',
      'event:up accepted -> stopRecording',
    ])
  })

  it('logs the key details, the recorder state and the ignore reason', () => {
    const { recorder, hotkeys } = createHotkeys()
    recorder.state = 'processing'
    hotkeys.setSuppressed(true)
    const details = {
      source: 'keyboard',
      keycode: 65,
      rawcode: 30,
      reason: 'hold',
      pttSetting: 'Alt+Space',
      timestamp: 12_345,
    }
    emit('up', { ...details, altKey: true, ctrlKey: false, shiftKey: true })
    const context = {
      ...details,
      modifiers: { alt: true, ctrl: false, shift: true },
      recorderState: 'processing',
      handsFreeMode: false,
      pttSuppressed: true,
    }
    expect(harness.runtimeEvents.mock.calls).toEqual([
      ['info', 'ptt', 'event:up', context],
      ['info', 'ptt', 'event:up ignored', { ...context, ignoreReason: 'ptt_suppressed' }],
    ])
  })

  it('logs a key event without details with an unknown source', () => {
    createHotkeys()
    emit('up')
    expect(harness.runtimeEvents).toHaveBeenCalledWith('info', 'ptt', 'event:up', {
      source: 'unknown',
      modifiers: {},
      recorderState: 'idle',
      handsFreeMode: false,
      pttSuppressed: false,
    })
  })

  it('does and logs nothing while computer subtitles are active', () => {
    const { recorder, startRecording, stopRecording } = createHotkeys()
    recorder.subtitlesActive = true
    emit('down')
    emit('hands_free')
    recorder.state = 'recording'
    emit('up')
    expect(startRecording).not.toHaveBeenCalled()
    expect(stopRecording).not.toHaveBeenCalled()
    expect(harness.runtimeEvents).not.toHaveBeenCalled()

    recorder.subtitlesActive = false
    emit('up')
    expect(stopRecording).toHaveBeenCalledTimes(1)
  })

  it('defers a release that arrives while the recording is starting', () => {
    const { handshake, stopRecording } = createHotkeys()
    emit('down')
    emit('up')
    expect(stopRecording).not.toHaveBeenCalled()
    expect(messages()).toContain('event:up deferred — startRecording in progress')
    expect(handshake.release()).toBe(true)
  })

  it('logs why a key does nothing in the current state', () => {
    const { recorder, startRecording, stopRecording } = createHotkeys()
    emit('up')
    recorder.state = 'processing'
    emit('down')
    emit('hands_free')
    expect(takeIgnoreReasons()).toEqual(['state_not_recording', 'state_not_idle', 'state_not_toggleable'])
    expect(startRecording).not.toHaveBeenCalled()
    expect(stopRecording).not.toHaveBeenCalled()
  })

  it('ignores the keys while they are suppressed', () => {
    const { hotkeys, startRecording } = createHotkeys()
    hotkeys.setSuppressed(true)
    emit('down')
    emit('hands_free')
    expect(takeIgnoreReasons()).toEqual(['ptt_suppressed', 'ptt_suppressed'])
    expect(startRecording).not.toHaveBeenCalled()

    hotkeys.setSuppressed(false)
    emit('down')
    expect(startRecording).toHaveBeenCalledTimes(1)
  })
})

describe('translate shortcut', () => {
  it('asks for a translation while the recorder is idle', () => {
    const { translateSelection } = createHotkeys()
    emit('translate')
    expect(translateSelection).toHaveBeenCalledTimes(1)
    expect(messages()).toEqual(['event:translate', 'event:translate accepted -> translateSelection'])
  })

  it.each(['recording', 'processing'] as const)('does nothing while the recorder is %s', (state) => {
    const { recorder, translateSelection } = createHotkeys()
    recorder.state = state
    emit('translate')
    expect(translateSelection).not.toHaveBeenCalled()
    expect(takeIgnoreReasons()).toEqual(['state_not_idle'])
  })

  it('does nothing while a recording is starting', () => {
    const { handshake, translateSelection } = createHotkeys()
    handshake.begin()
    emit('translate')
    expect(translateSelection).not.toHaveBeenCalled()
    expect(takeIgnoreReasons()).toEqual(['state_not_idle'])
  })

  it('does nothing while the dictation keys are suppressed or subtitles are active', () => {
    const { recorder, hotkeys, translateSelection } = createHotkeys()
    hotkeys.setSuppressed(true)
    emit('translate')
    expect(takeIgnoreReasons()).toEqual(['ptt_suppressed'])

    hotkeys.setSuppressed(false)
    recorder.subtitlesActive = true
    emit('translate')
    expect(translateSelection).not.toHaveBeenCalled()
    expect(harness.runtimeEvents).not.toHaveBeenCalled()
  })
})

describe('start trigger', () => {
  const clocks = { perf: 0, ms: 0 }

  beforeEach(() => {
    clocks.perf = 5_000
    clocks.ms = NOW
    vi.spyOn(performance, 'now').mockImplementation(() => clocks.perf)
    vi.spyOn(Date, 'now').mockImplementation(() => clocks.ms)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('hands the press of the hold key to the start with the moment it arrived', () => {
    const { startRecording } = createHotkeys()
    emit('down', { timestamp: NOW - 12 })
    expect(startRecording).toHaveBeenCalledTimes(1)
    expect(startRecording).toHaveBeenCalledWith({
      source: 'ptt',
      keyTimestampMs: NOW - 12,
      receivedAtPerf: 5_000,
      receivedAtMs: NOW,
    })
  })

  it('marks a hands-free start as such', () => {
    const { startRecording } = createHotkeys()
    emit('hands_free', { timestamp: NOW - 7 })
    expect(startRecording).toHaveBeenCalledWith({
      source: 'hands_free',
      keyTimestampMs: NOW - 7,
      receivedAtPerf: 5_000,
      receivedAtMs: NOW,
    })
  })

  it('marks an Ask AI start as ask', () => {
    const { startRecording } = createHotkeys()
    emit('ask_down', { timestamp: NOW - 9 })
    expect(startRecording).toHaveBeenCalledWith({
      source: 'ask',
      keyTimestampMs: NOW - 9,
      receivedAtPerf: 5_000,
      receivedAtMs: NOW,
    })
  })

  it.each([
    { name: 'no timestamp', payload: {} },
    { name: 'a timestamp that is not a number', payload: { timestamp: Number.NaN } },
    { name: 'an infinite timestamp', payload: { timestamp: Number.POSITIVE_INFINITY } },
  ])('leaves the key timestamp out for $name', ({ payload }) => {
    const { startRecording } = createHotkeys()
    emit('down', payload)
    expect(startRecording).toHaveBeenCalledTimes(1)
    const [trigger] = startRecording.mock.calls[0] as unknown as [Record<string, unknown>]
    expect(trigger).toEqual({ source: 'ptt', receivedAtPerf: 5_000, receivedAtMs: NOW })
    expect(trigger).not.toHaveProperty('keyTimestampMs')
  })

  it('takes the arrival moment before the subtitle check and the logging', () => {
    const { recorder, startRecording } = createHotkeys()
    Object.defineProperty(recorder, 'subtitlesActive', {
      get() {
        clocks.perf += 40
        clocks.ms += 40
        return false
      },
    })
    harness.runtimeEvents.mockImplementation(() => {
      clocks.perf += 40
      clocks.ms += 40
    })

    emit('down', { timestamp: NOW - 3 })

    expect(startRecording).toHaveBeenCalledWith(
      expect.objectContaining({ receivedAtPerf: 5_000, receivedAtMs: NOW }),
    )
  })
})

describe('hands-free mode', () => {
  it('ignores the hold key until the next hands-free press stops the recording', () => {
    const { hotkeys, startRecording, stopRecording } = startHandsFreeRecording()
    vi.advanceTimersByTime(500)
    harness.runtimeEvents.mockClear()
    emit('down')
    emit('up')
    expect(takeIgnoreReasons()).toEqual(['hands_free_mode', 'hands_free_mode'])
    expect(startRecording).toHaveBeenCalledTimes(1)
    expect(stopRecording).not.toHaveBeenCalled()

    emit('hands_free')
    expect(stopRecording).toHaveBeenCalledTimes(1)
    expect(hotkeys.handsFree).toBe(false)
  })

  it('suppresses both keys for 500 ms after a start', () => {
    startHandsFreeRecording()
    vi.advanceTimersByTime(499)
    emit('down')
    emit('hands_free')
    expect(takeIgnoreReasons()).toEqual(['ptt_suppressed', 'ptt_suppressed'])
    vi.advanceTimersByTime(1)
    emit('down')
    expect(takeIgnoreReasons()).toEqual(['hands_free_mode'])
  })

  it('ignores a second press within 500 ms of the first', () => {
    const { recorder, startRecording, stopRecording } = createHotkeys()
    recorder.state = 'recording'
    emit('hands_free')
    expect(stopRecording).toHaveBeenCalledTimes(1)
    recorder.state = 'idle'
    vi.advanceTimersByTime(499)
    emit('hands_free')
    expect(takeIgnoreReasons()).toEqual(['cooldown'])
    expect(startRecording).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    emit('hands_free')
    expect(startRecording).toHaveBeenCalledTimes(1)
  })

  it('ends when the start is refused, so the hold key works again', () => {
    const { recorder, hotkeys, startRecording } = createHotkeys()
    recorder.refusesStart = true
    emit('hands_free')
    expect(startRecording).toHaveBeenCalledTimes(1)
    expect(hotkeys.handsFree).toBe(false)

    vi.advanceTimersByTime(500)
    emit('down')
    expect(startRecording).toHaveBeenCalledTimes(2)
  })
})

describe('ask AI key', () => {
  function startAskRecording() {
    const setup = createHotkeys()
    emit('ask_down')
    setup.finishStart()
    setup.hotkeys.armLimit()
    return setup
  }

  it('records an ask run from the press of the key to its release', () => {
    const { finishStart, hotkeys, startRecording, stopRecording } = createHotkeys()
    emit('ask_down')
    expect(startRecording).toHaveBeenCalledTimes(1)
    expect(startRecording).toHaveBeenCalledWith(expect.objectContaining({ source: 'ask' }))
    expect(hotkeys.handsFree).toBe(false)
    finishStart()
    expect(stopRecording).not.toHaveBeenCalled()
    emit('ask_up')
    expect(stopRecording).toHaveBeenCalledTimes(1)
    expect(messages()).toEqual([
      'event:ask_down',
      'event:ask_down accepted -> startRecording',
      'event:ask_up',
      'event:ask_up accepted -> stopRecording',
    ])
  })

  it('defers a release that arrives while the recording is starting', () => {
    const { handshake, stopRecording } = createHotkeys()
    emit('ask_down')
    emit('ask_up')
    expect(stopRecording).not.toHaveBeenCalled()
    expect(messages()).toContain('event:ask_up deferred — startRecording in progress')
    expect(handshake.release()).toBe(true)
  })

  it('can ask again right after a release', () => {
    const { recorder, startRecording } = startAskRecording()
    emit('ask_up')
    recorder.state = 'idle'
    emit('ask_down')
    expect(startRecording).toHaveBeenCalledTimes(2)
  })

  it('keeps recording when the push-to-talk key is pressed and released meanwhile', () => {
    const { startRecording, stopRecording } = startAskRecording()
    harness.runtimeEvents.mockClear()
    emit('down')
    emit('up')
    expect(takeIgnoreReasons()).toEqual(['ask_key_held', 'ask_key_held'])
    expect(startRecording).toHaveBeenCalledTimes(1)
    expect(stopRecording).not.toHaveBeenCalled()

    emit('ask_up')
    expect(stopRecording).toHaveBeenCalledTimes(1)
  })

  it('does not touch a push-to-talk recording', () => {
    const { finishStart, startRecording, stopRecording } = createHotkeys()
    emit('down')
    emit('ask_down')
    emit('ask_up')
    finishStart()
    emit('ask_down')
    emit('ask_up')
    expect(takeIgnoreReasons()).toEqual([
      'state_not_idle', 'ask_key_not_held', 'state_not_idle', 'ask_key_not_held',
    ])
    expect(startRecording).toHaveBeenCalledTimes(1)
    expect(stopRecording).not.toHaveBeenCalled()

    emit('up')
    expect(stopRecording).toHaveBeenCalledTimes(1)
  })

  it('does not touch a hands-free recording', () => {
    const { hotkeys, stopRecording } = startHandsFreeRecording()
    vi.advanceTimersByTime(500)
    harness.runtimeEvents.mockClear()
    emit('ask_down')
    emit('ask_up')
    expect(takeIgnoreReasons()).toEqual(['hands_free_mode', 'ask_key_not_held'])
    expect(stopRecording).not.toHaveBeenCalled()
    expect(hotkeys.handsFree).toBe(true)
  })

  it('leaves the release without effect after the hands-free key stopped the recording', () => {
    const { recorder, stopRecording } = startAskRecording()
    emit('hands_free')
    expect(stopRecording).toHaveBeenCalledTimes(1)
    recorder.state = 'processing'
    harness.runtimeEvents.mockClear()
    emit('ask_up')
    expect(takeIgnoreReasons()).toEqual(['ask_key_not_held'])
    expect(stopRecording).toHaveBeenCalledTimes(1)
  })

  it('does not stop the next recording with the late release of a canceled one', () => {
    const { recorder, hotkeys, finishStart, stopRecording } = startAskRecording()
    // Esc cancels the run while the key is still held.
    hotkeys.endMode()
    recorder.state = 'idle'
    emit('down')
    finishStart()
    emit('ask_up')
    expect(stopRecording).not.toHaveBeenCalled()
    emit('up')
    expect(stopRecording).toHaveBeenCalledTimes(1)
  })

  it('gives the push-to-talk key back when the start is refused', () => {
    const { recorder, startRecording } = createHotkeys()
    recorder.refusesStart = true
    emit('ask_down')
    expect(startRecording).toHaveBeenCalledTimes(1)
    emit('down')
    expect(startRecording).toHaveBeenCalledTimes(2)
  })

  it('is ignored in processing, while suppressed and while computer subtitles are active', () => {
    const { recorder, hotkeys, startRecording, stopRecording } = createHotkeys()
    recorder.state = 'processing'
    emit('ask_down')
    expect(takeIgnoreReasons()).toEqual(['state_not_idle'])

    recorder.state = 'idle'
    hotkeys.setSuppressed(true)
    emit('ask_down')
    expect(takeIgnoreReasons()).toEqual(['ptt_suppressed'])

    hotkeys.setSuppressed(false)
    recorder.subtitlesActive = true
    emit('ask_down')
    emit('ask_up')
    expect(startRecording).not.toHaveBeenCalled()
    expect(stopRecording).not.toHaveBeenCalled()
    expect(harness.runtimeEvents).not.toHaveBeenCalled()
  })
})

describe('recording limit', () => {
  it('warns before the hands-free limit and stops at it', () => {
    const { showTimeoutWarning, stopRecording } = startHandsFreeRecording()
    vi.advanceTimersByTime(WARNING_AT_MS - 1)
    expect(showTimeoutWarning).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(showTimeoutWarning).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(COUNTDOWN_MS - 1)
    expect(stopRecording).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(stopRecording).toHaveBeenCalledTimes(1)
    expect(messages().slice(-2)).toEqual([
      'Recording is approaching the five-minute limit',
      'Recording reached five minutes and stopped automatically',
    ])
  })

  it('warns before the limit of a held Ask AI key and stops at it', () => {
    const { finishStart, hotkeys, showTimeoutWarning, stopRecording } = createHotkeys()
    emit('ask_down')
    finishStart()
    hotkeys.armLimit()
    vi.advanceTimersByTime(WARNING_AT_MS)
    expect(showTimeoutWarning).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(COUNTDOWN_MS)
    expect(stopRecording).toHaveBeenCalledTimes(1)
  })

  it('cancels the limit when the Ask AI key is released', () => {
    const { finishStart, hotkeys, showTimeoutWarning, stopRecording } = createHotkeys()
    emit('ask_down')
    finishStart()
    hotkeys.armLimit()
    emit('ask_up')
    expect(stopRecording).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(MAX_RECORDING_SEC * 1000)
    expect(showTimeoutWarning).not.toHaveBeenCalled()
    expect(stopRecording).toHaveBeenCalledTimes(1)
  })

  it('leaves the limit of the hold key to the keyboard hook', () => {
    const { finishStart, hotkeys, showTimeoutWarning } = createHotkeys()
    emit('timeout_warning')
    expect(showTimeoutWarning).not.toHaveBeenCalled()

    emit('down')
    finishStart()
    hotkeys.armLimit()
    vi.advanceTimersByTime(MAX_RECORDING_SEC * 1000)
    expect(showTimeoutWarning).not.toHaveBeenCalled()

    emit('timeout_warning')
    expect(showTimeoutWarning).toHaveBeenCalledTimes(1)
    expect(messages()).toContain('Recording is approaching the five-minute limit')
  })

  it.each([
    { phase: 'warning', at: WARNING_AT_MS, warnings: 0 },
    { phase: 'stop', at: MAX_RECORDING_SEC * 1000, warnings: 1 },
  ])('skips the $phase when nothing is being recorded any more', ({ at, warnings }) => {
    const { recorder, showTimeoutWarning, stopRecording } = startHandsFreeRecording()
    vi.advanceTimersByTime(at - 1)
    recorder.state = 'idle'
    vi.advanceTimersByTime(1)
    expect(showTimeoutWarning).toHaveBeenCalledTimes(warnings)
    expect(stopRecording).not.toHaveBeenCalled()
  })

  it.each([
    { phase: 'warning', at: WARNING_AT_MS, warnings: 0 },
    { phase: 'stop', at: MAX_RECORDING_SEC * 1000, warnings: 1 },
  ])('cancels the $phase when the hands-free mode ends', ({ at, warnings }) => {
    const { hotkeys, showTimeoutWarning, stopRecording } = startHandsFreeRecording()
    vi.advanceTimersByTime(at - 1)
    hotkeys.endMode()
    vi.advanceTimersByTime(MAX_RECORDING_SEC * 1000)
    expect(showTimeoutWarning).toHaveBeenCalledTimes(warnings)
    expect(stopRecording).not.toHaveBeenCalled()
  })
})

describe('waitForModifierRelease', () => {
  it.each<{ name: string; payload: PTTEventPayload; msAgo: number; waitMs: number }>([
    { name: 'Alt', payload: { altKey: true }, msAgo: 150, waitMs: 50 },
    { name: 'Ctrl', payload: { ctrlKey: true }, msAgo: 150, waitMs: 50 },
    { name: 'Shift', payload: { shiftKey: true }, msAgo: 150, waitMs: 50 },
    { name: 'a bound modifier', payload: { pttSetting: 'ControlLeft' }, msAgo: 150, waitMs: 50 },
    { name: 'Alt', payload: { altKey: true }, msAgo: 200, waitMs: 0 },
    { name: 'F4', payload: { pttSetting: 'F4' }, msAgo: 150, waitMs: 0 },
  ])('waits $waitMs ms when $name was released $msAgo ms ago', async ({ payload, msAgo, waitMs }) => {
    const { hotkeys } = createHotkeys()
    // The release counts even when the key itself is ignored.
    hotkeys.setSuppressed(true)
    emit('up', payload)
    expect(takeIgnoreReasons()).toEqual(['ptt_suppressed'])
    vi.advanceTimersByTime(msAgo)

    const waited = hotkeys.waitForModifierRelease().then(() => Date.now() - NOW - msAgo)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await waited).toBe(waitMs)
    expect(harness.runtimeEvents.mock.calls).toEqual(waitMs === 0 ? [] : [[
      'info', 'recorder', 'Waiting for modifier keys to settle before inserting text',
      { waitMs, lastPTTUpAt: NOW },
    ]])
  })
})
