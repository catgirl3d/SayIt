import { afterEach, describe, expect, it, vi } from 'vitest'

const saved = vi.hoisted(() => ({ micBoost: '' }))

vi.mock('@/services/store', () => ({ getSettingOrDefault: async () => saved.micBoost }))
vi.mock('@/services/debugLog', () => ({ addRuntimeEvent: vi.fn() }))

import { startCapture } from '@/services/audio'

// The microphone test in Audio settings asserts the same constraint shape, so these two
// suites together keep the test and real dictation on one browser input pipeline.
describe('dictation microphone constraints', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    {
      name: 'auto boost with noise suppression off and a picked device',
      micBoost: 'auto',
      noiseSuppression: false,
      deviceId: 'usb-mic',
      audio: {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: true,
        deviceId: { exact: 'usb-mic' },
      },
    },
    {
      name: 'fixed boost with noise suppression on and the default device',
      micBoost: '7.5',
      noiseSuppression: true,
      deviceId: undefined,
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: false },
    },
  ])('requests the saved input settings: $name', async ({ micBoost, noiseSuppression, deviceId, audio }) => {
    saved.micBoost = micBoost
    // Reject right away: the constraints are all this test needs, and no AudioContext is involved.
    const getUserMedia = vi.fn().mockRejectedValue(new Error('constraints captured'))
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })

    await expect(startCapture(deviceId, vi.fn(), undefined, undefined, noiseSuppression))
      .rejects.toThrow('constraints captured')

    expect(getUserMedia).toHaveBeenCalledWith({ audio })
  })
})
