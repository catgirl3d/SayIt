// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefault } from '@/services/defaults'

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  listMicrophones: vi.fn(),
  refreshRecorderSettings: vi.fn(),
}))

const cable = 'CABLE Output'
const microphone = 'USB Microphone'
const endpoints = [
  { name: cable, enumerator: 'ROOT', isVirtual: true, isDefault: true, isDefaultCommunications: false },
  { name: microphone, enumerator: 'USB', isVirtual: false, isDefault: false, isDefaultCommunications: true },
]

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (command: string) => command === 'list_capture_endpoints' ? endpoints : undefined,
}))
vi.mock('@/services/store', () => ({
  getSetting: (...args: unknown[]) => mocks.getSetting(...args),
  getSettingOrDefault: (key: string, fallback?: unknown) =>
    Promise.resolve()
      .then(() => mocks.getSetting(key, fallback))
      .catch(() => getDefault(key, fallback)),
  setSetting: (...args: unknown[]) => mocks.setSetting(...args),
}))
vi.mock('@/services/audio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/audio')>()
  return {
    ...actual,
    listMicrophones: (...args: unknown[]) => mocks.listMicrophones(...args),
  }
})
vi.mock('@/services/recorder', () => ({
  refreshRecorderSettings: (...args: unknown[]) => mocks.refreshRecorderSettings(...args),
}))
vi.mock('@/services/waveform', () => ({
  drawBars: vi.fn(),
  resetWaveform: vi.fn(),
}))

import AudioSettingsPage from '../AudioSettingsPage'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const input = (deviceId: string, label: string): MediaDeviceInfo => ({
  deviceId, groupId: `group-${deviceId}`, kind: 'audioinput', label, toJSON: () => ({}),
})
const visibleInputs = (microphoneId: string) => [input('default', `Default - ${cable}`), input(microphoneId, microphone)]

describe('AudioSettingsPage microphone test', () => {
  let previousMediaDevices: PropertyDescriptor | undefined

  beforeEach(() => {
    previousMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    mocks.getSetting.mockReset().mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'selectedMic') return ''
      return getDefault(key, fallback)
    })
    mocks.setSetting.mockReset().mockResolvedValue(undefined)
    mocks.listMicrophones.mockReset().mockResolvedValue(visibleInputs('physical-device'))
    mocks.refreshRecorderSettings.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    if (previousMediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', previousMediaDevices)
    } else {
      delete (navigator as Omit<Navigator, 'mediaDevices'> & { mediaDevices?: MediaDevices }).mediaDevices
    }
  })

  it('opens a newly enumerated input instead of the unplugged device shown when settings opened', async () => {
    const pendingStream = deferred<MediaStream>()
    const getUserMedia = vi.fn(() => pendingStream.promise)
    const track = { stop: vi.fn() }
    const stream = { getTracks: () => [track] } as unknown as MediaStream
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia, enumerateDevices: async () => visibleInputs('replacement-device') },
    })

    const view = render(<AudioSettingsPage />)
    await screen.findByText(/SayIt is using USB Microphone for dictation/)

    fireEvent.click(screen.getByRole('button', { name: 'Test microphone' }))
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: true,
        autoGainControl: false,
        deviceId: { exact: 'replacement-device' },
      },
    }))

    await act(async () => {
      // Unmount while getUserMedia is still pending; the late result belongs to this attempt only.
      view.unmount()
      pendingStream.resolve(stream)
    })

    expect(track.stop).toHaveBeenCalledTimes(1)
  })

  it('uses the opened default to retry once when permission exposes the input labels', async () => {
    let probeOpen = false
    let probeOpenAtRetry: boolean | undefined
    const nextStream = deferred<MediaStream>()
    const probeTrack = { label: cable, stop: () => { probeOpen = false } }
    const probe = { getTracks: () => [probeTrack], getAudioTracks: () => [probeTrack] } as unknown as MediaStream
    const getUserMedia = vi.fn()
      .mockImplementationOnce(async () => {
        probeOpen = true
        return probe
      })
      .mockImplementationOnce(async () => {
        // Record only: an assertion thrown in here would be swallowed by the page's error handling.
        probeOpenAtRetry = probeOpen
        return nextStream.promise
      })
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'selectedMic') return ''
      if (key === 'micBoost') return 'auto'
      if (key === 'micNoiseSuppression') return false
      return getDefault(key, fallback)
    })
    mocks.listMicrophones.mockResolvedValue([])
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia,
        enumerateDevices: async () => probeOpen ? visibleInputs('replacement-device') : [input('default', '')],
      },
    })

    const view = render(<AudioSettingsPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Test microphone' }))

    const expectedAudio = {
      channelCount: 1,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: true,
    }
    await waitFor(() => expect(getUserMedia.mock.calls).toEqual([
      [{ audio: expectedAudio }],
      [{ audio: { ...expectedAudio, deviceId: { exact: 'replacement-device' } } }],
    ]))
    expect(probeOpenAtRetry).toBe(false)
    view.unmount()
  })

  it('uses the saved boost setting even before the page finishes loading it', async () => {
    const boostLoad = deferred<unknown>()
    let boostReads = 0
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'selectedMic') return ''
      if (key === 'micBoost') {
        boostReads++
        return boostReads === 1 ? boostLoad.promise : 'auto'
      }
      return getDefault(key, fallback)
    })
    const getUserMedia = vi.fn((_constraints: MediaStreamConstraints) => new Promise<MediaStream>(() => {}))
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia, enumerateDevices: async () => visibleInputs('physical-device') },
    })

    const view = render(<AudioSettingsPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Test microphone' }))

    await waitFor(() => expect(getUserMedia).toHaveBeenCalled())
    const constraints = getUserMedia.mock.calls[0][0].audio as MediaTrackConstraints
    expect(constraints.autoGainControl).toBe(true)
    expect(constraints.noiseSuppression).toBe(true)

    view.unmount()
    boostLoad.resolve('auto')
  })

  it('applies the saved manual gain even before the page finishes loading it', async () => {
    const boostLoad = deferred<unknown>()
    let boostReads = 0
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'selectedMic') return ''
      if (key === 'micBoost') {
        boostReads++
        // Differs from DEFAULT_MIC_BOOST, which is what the page state holds until the load ends.
        return boostReads === 1 ? boostLoad.promise : '7.5'
      }
      return getDefault(key, fallback)
    })
    const track = { label: microphone, stop: vi.fn() }
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream
    const gain = { value: 1 }
    // jsdom has no canvas; a null context just skips the waveform drawing.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const node = () => ({ connect: vi.fn(), disconnect: vi.fn() })
    vi.stubGlobal('AudioContext', class {
      createMediaStreamSource = node
      createGain = () => ({ ...node(), gain })
      createAnalyser = () => ({ ...node(), frequencyBinCount: 128, getFloatTimeDomainData: vi.fn() })
      close = async () => {}
    })
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: async () => stream, enumerateDevices: async () => visibleInputs('physical-device') },
    })

    const view = render(<AudioSettingsPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Test microphone' }))

    await waitFor(() => expect(gain.value).toBe(7.5))

    view.unmount()
    expect(track.stop).toHaveBeenCalledTimes(1)
    boostLoad.resolve('7.5')
  })

  it('opens no microphone if the page is left while the test is still reading settings', async () => {
    const noiseLoad = deferred<unknown>()
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'selectedMic') return ''
      if (key === 'micNoiseSuppression') return noiseLoad.promise
      return getDefault(key, fallback)
    })
    const getUserMedia = vi.fn(() => new Promise<MediaStream>(() => {}))
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia, enumerateDevices: async () => visibleInputs('physical-device') },
    })

    const view = render(<AudioSettingsPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Test microphone' }))
    view.unmount()
    await act(async () => {
      noiseLoad.resolve(true)
      await new Promise((done) => setTimeout(done, 0))
    })

    expect(getUserMedia).not.toHaveBeenCalled()
  })

  it('saves the faster recording start preference and refreshes the recorder', async () => {
    render(<AudioSettingsPage />)
    const toggle = await screen.findByRole('switch', { name: 'Faster recording start' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(toggle)

    await waitFor(() => expect(mocks.setSetting).toHaveBeenCalledWith('micKeepReady', true))
    expect(mocks.refreshRecorderSettings).toHaveBeenCalledTimes(1)
    expect(toggle.getAttribute('aria-checked')).toBe('true')
  })
})
