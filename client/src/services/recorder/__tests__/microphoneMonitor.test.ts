import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({
  invoke: vi.fn(),
  runtimeEvents: vi.fn(),
  isVirtual: null as boolean | null,
  rememberWorkingMic: vi.fn(),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: harness.invoke }))
vi.mock('@/services/debugLog', () => ({ addRuntimeEvent: harness.runtimeEvents }))
vi.mock('@/services/micRouting', () => ({
  classifyActiveMic: () => harness.isVirtual,
  rememberWorkingMic: harness.rememberWorkingMic,
}))

import { setLocale, t } from '@/i18n'
import { MicrophoneMonitor } from '../microphoneMonitor'
import type { OverlayService } from '../OverlayService'
import type { OpenedRunCapture } from '../runCapture'

type MuteReport = { matched: boolean; muted: boolean }
const MUTED: MuteReport = { matched: true, muted: true }
const NOT_MUTED: MuteReport = { matched: true, muted: false }
const FRAME = 1600
const RUN = 7

function setup() {
  const warnings: string[] = []
  const overlay = {
    showMicMutedAlert: () => warnings.push('muted'),
    showNoSignalWarning: ({ virtualMic }: { virtualMic: boolean }) => {
      warnings.push(virtualMic ? 'no signal, virtual' : 'no signal')
    },
    showLowVolumeWarning: () => warnings.push('low'),
    clearWarning: () => warnings.push('cleared'),
    showMicSourceHint: vi.fn(),
  }
  const cancelMutedRecording = vi.fn()
  const monitor = new MicrophoneMonitor(overlay as unknown as OverlayService, cancelMutedRecording)
  const feed = (level: 'muted' | 'low' | 'voiced', frames: number) => {
    for (let index = 0; index < frames; index++) monitor.feed(level, FRAME)
  }
  return { monitor, warnings, cancelMutedRecording, feed, hint: overlay.showMicSourceHint }
}

function opened(label = 'USB microphone', avoided = false): OpenedRunCapture {
  return {
    captureResult: { label, deviceId: label || 'unnamed', groupId: 'group' },
    plan: { deviceId: '', reason: avoided ? 'virtual_avoided' : 'default', avoidedName: '', chosenName: '' },
    endpoints: [],
  }
}

const settle = () => vi.advanceTimersByTimeAsync(0)
const queried = () => harness.invoke.mock.calls.map(([, args]) => args.deviceLabel)
const logs = () => harness.runtimeEvents.mock.calls.map(([, , message]) => message)

beforeEach(() => {
  vi.useFakeTimers()
  setLocale('en')
  harness.isVirtual = false
  harness.invoke.mockReset().mockResolvedValue(NOT_MUTED)
  harness.runtimeEvents.mockReset()
  harness.rememberWorkingMic.mockReset()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function startMuted(env: ReturnType<typeof setup>, silentFrames = 3) {
  harness.invoke.mockResolvedValueOnce(MUTED)
  env.monitor.begin(RUN, '')
  await settle()
  env.feed('muted', silentFrames)
}

describe('muted microphone', () => {
  it('alerts after 0.3 s of silence and closes the recording 3 s later', async () => {
    const env = setup()
    await startMuted(env, 2)
    expect(env.warnings).toEqual([])
    env.feed('muted', 1)
    expect(env.warnings).toEqual(['muted'])
    vi.advanceTimersByTime(2_999)
    expect(env.cancelMutedRecording).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(env.cancelMutedRecording.mock.calls).toEqual([[RUN]])
    expect(logs()).toEqual([
      'System reports the microphone endpoint is muted; waiting for audio to confirm',
      'Microphone is muted by the operating system (confirmed: audio is all-zero)',
      'Muted microphone warning timed out; recording will close automatically',
    ])
    expect(harness.runtimeEvents).toHaveBeenLastCalledWith('info', 'recorder', expect.any(String), {
      runId: RUN, timeoutMs: 3_000,
    })
  })

  it.each([
    { name: 'speech returns', act: async (env: ReturnType<typeof setup>) => { env.feed('voiced', 5) } },
    {
      name: 'the opened device reports that it is not muted',
      act: async (env: ReturnType<typeof setup>) => {
        env.monitor.captureOpened(opened(), '')
        await settle()
      },
    },
  ])('withdraws the alert when $name', async ({ act }) => {
    const env = setup()
    await startMuted(env)
    await act(env)
    expect(env.warnings).toEqual(['muted', 'cleared'])
    vi.advanceTimersByTime(3_000)
    expect(env.cancelMutedRecording).not.toHaveBeenCalled()
  })

  it.each(['end', 'begin'] as const)('forgets the mute on %s()', async (method) => {
    const env = setup()
    await startMuted(env)
    if (method === 'end') env.monitor.end()
    env.monitor.begin(RUN + 1, '')
    await settle()
    vi.advanceTimersByTime(3_000)
    expect(env.cancelMutedRecording).not.toHaveBeenCalled()
    env.feed('muted', 20)
    expect(env.warnings).toEqual(['muted', 'no signal'])
  })

  it('does not believe the system once there is audio or speech', async () => {
    const env = setup()
    harness.invoke.mockResolvedValueOnce(MUTED)
    env.monitor.begin(RUN, '')
    await settle()
    env.feed('low', 1)
    expect(logs()).toContain(
      'System reported the microphone as muted but audio is flowing; ignoring the flag',
    )
    env.feed('voiced', 5)
    harness.invoke.mockResolvedValueOnce(MUTED)
    env.monitor.captureOpened(opened(), '')
    await settle()
    env.feed('muted', 3)
    expect(env.warnings).toEqual([])
  })

  it.each([
    { name: 'an unknown device', report: () => Promise.resolve({ matched: false, muted: true }) },
    { name: 'a failed query', report: () => Promise.reject(new Error('no endpoint')) },
  ])('ignores $name', async ({ report }) => {
    const env = setup()
    harness.invoke.mockImplementation(report)
    env.monitor.begin(RUN, '')
    await settle()
    env.feed('muted', 3)
    expect(env.warnings).toEqual([])
    expect(logs()).toEqual([])
    env.feed('muted', 17)
    expect(env.warnings).toEqual(['no signal'])
  })

  it('logs a repeated mute report once', async () => {
    const env = setup()
    harness.invoke.mockResolvedValue(MUTED)
    env.monitor.begin(RUN, '')
    env.monitor.captureOpened(opened(), '')
    await settle()
    env.monitor.captureOpened(opened(), '')
    await settle()
    expect(logs().filter((message) => /waiting for audio/.test(message))).toHaveLength(1)
  })
})

describe('system mute checks', () => {
  const devices = [
    { deviceId: 'other', kind: 'audioinput', label: 'Other' },
    { deviceId: 'usb', kind: 'audiooutput', label: 'Headphones' },
    { deviceId: 'usb', kind: 'audioinput', label: ' USB microphone ' },
    { deviceId: 'unnamed', kind: 'audioinput', label: '' },
  ]

  it.each([
    { selected: '', labels: [null] },
    { selected: 'default', labels: [null] },
    { selected: 'usb', labels: ['USB microphone'] },
    { selected: 'unnamed', labels: [] },
    { selected: 'unplugged', labels: [] },
  ])('first asks about $labels when "$selected" is selected', async ({ selected, labels }) => {
    vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: async () => devices } })
    const { monitor } = setup()
    monitor.begin(RUN, selected)
    await settle()
    expect(queried()).toEqual(labels)
  })

  it('survives a failed device list', async () => {
    const enumerateDevices = () => Promise.reject(new Error('denied'))
    vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices } })
    const { monitor } = setup()
    monitor.begin(RUN, 'usb')
    await settle()
    expect(queried()).toEqual([])
    monitor.captureOpened(opened('Opened'), 'usb')
    expect(queried()).toEqual(['Opened'])
  })

  it.each(['opened', 'ended'])('drops the early check once the capture is %s', async (what) => {
    vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: async () => devices } })
    const { monitor } = setup()
    monitor.begin(RUN, 'usb')
    if (what === 'ended') monitor.end()
    else monitor.captureOpened(opened('Opened'), 'usb')
    await settle()
    expect(queried()).toEqual(what === 'ended' ? [] : ['Opened'])
  })

  it('lets the opened device replace a slower early report', async () => {
    const env = setup()
    let resolveEarly!: (report: MuteReport) => void
    harness.invoke.mockReturnValueOnce(new Promise((resolve) => { resolveEarly = resolve }))
    env.monitor.begin(RUN, '')
    env.monitor.captureOpened(opened(), '')
    await settle()
    resolveEarly(MUTED)
    await settle()
    env.feed('muted', 20)
    expect(env.warnings).toEqual(['no signal'])
  })

  it.each([
    { label: '', avoided: false, labels: [null] },
    { label: 'Real', avoided: true, labels: ['Real'] },
    { label: '', avoided: true, labels: [] },
  ])(
    'asks about $labels when "$label" opens (virtual avoided: $avoided)',
    async ({ label, avoided, labels }) => {
      const env = setup()
      harness.invoke.mockResolvedValueOnce(MUTED)
      env.monitor.begin(RUN, '')
      await settle()
      harness.invoke.mockClear().mockResolvedValue({ matched: false, muted: false })
      env.monitor.captureOpened(opened(label, avoided), '')
      await settle()
      expect(queried()).toEqual(labels)
      env.feed('muted', 3)
      expect(env.warnings).toEqual(avoided ? [] : ['muted'])
    },
  )
})

describe('volume warnings', () => {
  const NO_SIGNAL_LOG = 'No microphone signal detected; device may be wrong or unavailable'

  it.each([
    { level: 'muted', isVirtual: false, warning: 'no signal', log: NO_SIGNAL_LOG },
    { level: 'muted', isVirtual: true, warning: 'no signal, virtual', log: NO_SIGNAL_LOG },
    { level: 'low', isVirtual: null, warning: 'low', log: 'Microphone volume is low' },
  ] as const)('shows "$warning" every 5 s until speech', async ({ level, isVirtual, warning, log }) => {
    const { monitor, warnings, feed } = setup()
    harness.isVirtual = isVirtual
    monitor.begin(RUN, '')
    monitor.captureOpened(opened(), '')
    await settle()
    feed(level, 20)
    vi.advanceTimersByTime(4_999)
    feed(level, 1)
    expect(warnings).toEqual([warning])
    vi.advanceTimersByTime(1)
    feed(level, 1)
    expect(warnings).toEqual([warning, warning])
    expect(logs()).toContain(log)
    feed('voiced', 5)
    expect(warnings).toEqual([warning, warning, 'cleared'])
  })

  it.each([
    { isVirtual: false, remembered: [['USB microphone']] },
    { isVirtual: true, remembered: [] },
    { isVirtual: null, remembered: [] },
  ])('remembers only a physical microphone as working (virtual: $isVirtual)', ({ isVirtual, remembered }) => {
    const { monitor, feed } = setup()
    harness.isVirtual = isVirtual
    monitor.begin(RUN, '')
    monitor.captureOpened(opened(), '')
    feed('voiced', 5)
    expect(harness.rememberWorkingMic.mock.calls).toEqual(remembered)
  })

  it('ignores frames after the recording has ended', () => {
    const { monitor, warnings, feed } = setup()
    monitor.begin(RUN, '')
    monitor.captureOpened(opened(), '')
    monitor.end()
    feed('muted', 20)
    feed('voiced', 5)
    expect(warnings).toEqual([])
    expect(harness.rememberWorkingMic).not.toHaveBeenCalled()
    monitor.begin(RUN + 1, '')
    feed('muted', 19)
    expect(warnings).toEqual([])
    feed('muted', 1)
    feed('voiced', 5)
    expect(warnings).toEqual(['no signal', 'cleared'])
    expect(harness.rememberWorkingMic).not.toHaveBeenCalled()
  })
})

describe('microphone name', () => {
  it('is shown when the microphone, its mode or the reason for it changes', () => {
    const { monitor, hint } = setup()
    const open = (capture: OpenedRunCapture, selected = '') => {
      hint.mockClear()
      monitor.begin(RUN, 'default')
      monitor.captureOpened(capture, selected)
      return hint.mock.calls.map(([shown]) => shown)
    }
    expect(open(opened('Mic'))).toEqual([{ mode: 'auto', label: 'Mic' }])
    expect(harness.runtimeEvents).toHaveBeenLastCalledWith(
      'info', 'recorder', 'Input source reminder shown', { mode: 'auto', label: 'Mic' },
    )
    expect(open(opened('Mic'))).toEqual([])
    expect(open(opened('Mic'), 'Mic')).toEqual([{ mode: 'fixed', label: 'Mic' }])
    expect(open(opened('Mic'))).toEqual([{ mode: 'auto', label: 'Mic' }])
    expect(open(opened('Mic', true))).toEqual([
      { mode: 'auto', label: t('mic.avoidedVirtualHint', { name: 'Mic' }) },
    ])
    expect(open(opened(''))).toEqual([{ mode: 'auto', label: t('mic.title') }])
  })
})
