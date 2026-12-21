// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/services/store', () => ({
  getSettingOrDefault: async () => { throw new Error('startCapture must not read the settings store') },
}))
vi.mock('@/services/debugLog', () => ({ addRuntimeEvent: vi.fn() }))

import { startCapture, stopCapture, type CaptureStartStep } from '@/services/audio'

const harness = vi.hoisted(() => ({
  /** Steps and the native calls they bracket, in the order they happened. */
  trace: [] as string[],
  contextState: 'running' as string,
}))

const track = {
  label: 'Test Microphone',
  enabled: true,
  muted: false,
  readyState: 'live',
  getSettings: () => ({ deviceId: 'mic-1', groupId: 'group-1' }),
  stop: vi.fn(),
}
const stream = { getAudioTracks: () => [track], getTracks: () => [track] }

function fakeNode() {
  return { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } }
}

class FakeAudioContext {
  state = harness.contextState
  sampleRate = 16000
  destination = {}
  audioWorklet = {
    addModule: vi.fn(async () => { harness.trace.push('addModule') }),
  }

  constructor() {
    harness.trace.push('new AudioContext')
  }

  createMediaStreamSource() { return fakeNode() }
  createGain() { return fakeNode() }
  resume = vi.fn(async () => {
    harness.trace.push('resume')
    this.state = 'running'
  })

  close = vi.fn(async () => { this.state = 'closed' })
}

class FakeAudioWorkletNode {
  port: { onmessage: unknown } = { onmessage: null }
  connect = vi.fn()
  disconnect = vi.fn()
  addEventListener = vi.fn()
}

const CAPTURE_STEPS: CaptureStartStep[] = [
  'captureTeardownDone',
  'gumRequested',
  'gumResolved',
  'audioContextCreated',
  'workletLoaded',
  'audioContextResumed',
]

beforeEach(() => {
  vi.useFakeTimers()
  harness.trace.length = 0
  harness.contextState = 'running'
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode)
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: vi.fn(async () => {
        harness.trace.push('getUserMedia')
        return stream
      }),
    },
  })
})

afterEach(async () => {
  // The module keeps the capture and its fallback timers between calls.
  await stopCapture()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('startCapture step reports', () => {
  it('reports every step in order, each next to the call it measures', async () => {
    harness.contextState = 'suspended'

    await startCapture('mic-1', vi.fn(), undefined, undefined, { micBoost: 'auto', onStep: (step) => harness.trace.push(step) })

    expect(harness.trace).toEqual([
      'captureTeardownDone',
      'gumRequested',
      'getUserMedia',
      'gumResolved',
      'new AudioContext',
      'audioContextCreated',
      'addModule',
      'workletLoaded',
      'resume',
      'audioContextResumed',
    ])
  })

  it('reports the resume only when the context starts suspended', async () => {
    const steps: CaptureStartStep[] = []

    await startCapture('mic-1', vi.fn(), undefined, undefined, { micBoost: 'auto', onStep: (step) => steps.push(step) })

    expect(steps).toEqual(CAPTURE_STEPS.filter((step) => step !== 'audioContextResumed'))
  })

  it('still reports the worklet step when the worklet fails to load', async () => {
    const steps: CaptureStartStep[] = []
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.stubGlobal('AudioContext', class extends FakeAudioContext {
      audioWorklet = { addModule: vi.fn(async () => { throw new Error('no worklet') }) }
      createScriptProcessor() { return { connect: vi.fn(), disconnect: vi.fn() } }
    })

    await startCapture('mic-1', vi.fn(), undefined, undefined, { micBoost: 'auto', onStep: (step) => steps.push(step) })

    expect(steps).toContain('workletLoaded')
  })

  it('opens the same capture without a step callback', async () => {
    const opened = await startCapture('mic-1', vi.fn(), undefined, undefined, { micBoost: 'auto' })

    expect(opened).toEqual({ deviceId: 'mic-1', groupId: 'group-1', label: 'Test Microphone' })
    expect(harness.trace).toEqual(['getUserMedia', 'new AudioContext', 'addModule'])
  })
})
