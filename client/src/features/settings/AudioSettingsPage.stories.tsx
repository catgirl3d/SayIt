import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, waitFor, within } from 'storybook/test'
import { getTauriJournal } from '@/storybook/tauriMock'
import AudioSettingsPage from './AudioSettingsPage'

function storeSetCalled(key: string, value: unknown): boolean {
  return getTauriJournal().calls.some(({ command, args }) => {
    if (command !== 'store_set' || typeof args !== 'object' || args === null || !('key' in args)) return false
    return args.key === key && args.value === value
  })
}

const virtualDefaultEndpoints = [
  {
    name: 'CABLE Output (VB-Audio Virtual Cable)',
    enumerator: 'ROOT',
    isVirtual: true,
    isDefault: true,
    isDefaultCommunications: false,
  },
  {
    name: 'USB Studio Microphone',
    enumerator: 'USB',
    isVirtual: false,
    isDefault: false,
    isDefaultCommunications: true,
  },
]

const meta = {
  title: 'settings/AudioSettingsPage',
  component: AudioSettingsPage,
  parameters: {
    tauri: {
      commands: {
        list_capture_endpoints: () => virtualDefaultEndpoints,
      },
      settings: {
        selectedMic: 'studio-mic',
        micBoost: 'auto',
        muteSystemAudioWhileRecording: true,
        readySoundEnabled: false,
        micKeepReady: false,
      },
    },
  },
  beforeEach: () => {
    const previousDescriptor = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    const devices: MediaDeviceInfo[] = [
      {
        deviceId: 'default',
        groupId: 'virtual-group',
        kind: 'audioinput',
        label: 'Default - CABLE Output (VB-Audio Virtual Cable)',
        toJSON: () => ({}),
      } as MediaDeviceInfo,
      {
        deviceId: 'virtual-cable',
        groupId: 'virtual-group',
        kind: 'audioinput',
        label: 'CABLE Output (VB-Audio Virtual Cable)',
        toJSON: () => ({}),
      } as MediaDeviceInfo,
      {
        deviceId: 'studio-mic',
        groupId: 'studio-group',
        kind: 'audioinput',
        label: 'USB Studio Microphone',
        toJSON: () => ({}),
      } as MediaDeviceInfo,
    ]

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: async () => devices,
      } as unknown as MediaDevices,
    })

    return () => {
      if (previousDescriptor) {
        Object.defineProperty(navigator, 'mediaDevices', previousDescriptor)
      } else {
        delete (navigator as Omit<Navigator, 'mediaDevices'> & { mediaDevices?: MediaDevices }).mediaDevices
      }
    }
  },
} satisfies Meta<typeof AudioSettingsPage>

export default meta
type Story = StoryObj<typeof meta>

export const Configured: Story = {}

export const VirtualDefaultAuto: Story = {
  parameters: {
    tauri: {
      commands: {
        list_capture_endpoints: () => virtualDefaultEndpoints,
      },
      settings: {
        selectedMic: '',
        micBoost: 'auto',
        muteSystemAudioWhileRecording: false,
        readySoundEnabled: true,
        micKeepReady: false,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(/Windows default is the virtual endpoint/i)).toBeVisible()
    await expect(canvas.getByText(/using USB Studio Microphone for dictation/i)).toBeVisible()
  },
}

export const MicTestBoostChange: Story = {
  parameters: {
    tauri: {
      commands: {
        list_capture_endpoints: () => virtualDefaultEndpoints,
      },
      settings: {
        selectedMic: 'studio-mic',
        micBoost: '1',
        muteSystemAudioWhileRecording: false,
        readySoundEnabled: true,
        micKeepReady: false,
      },
    },
  },
  beforeEach: () => {
    // A fake input whose level follows the gain node, so a boost change shows in the running test.
    const gain = { value: 1 }
    const track = { label: 'USB Studio Microphone', stop: () => {} }
    // meta.beforeEach has already replaced navigator.mediaDevices and restores it afterwards.
    Object.assign(navigator.mediaDevices, {
      getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
    })
    const node = () => ({ connect: () => {}, disconnect: () => {} })
    const sample = (index: number) => 0.012 * gain.value * Math.sin(index / 3)
    const previousAudioContext = window.AudioContext
    window.AudioContext = class {
      createMediaStreamSource = node
      createGain = () => ({ ...node(), gain })
      createAnalyser = () => ({
        ...node(),
        fftSize: 256,
        frequencyBinCount: 128,
        getByteTimeDomainData: (data: Uint8Array) => {
          data.forEach((_, i) => { data[i] = 128 + Math.round(sample(i) * 128) })
        },
        getFloatTimeDomainData: (data: Float32Array) => {
          data.forEach((_, i) => { data[i] = sample(i) })
        },
      })
      close = async () => {}
    } as unknown as typeof AudioContext

    return () => { window.AudioContext = previousAudioContext }
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    // The boost control appears once the saved settings are loaded.
    await canvas.findByRole('radio', { name: 'Auto' })

    await userEvent.click(canvas.getByRole('button', { name: 'Test microphone' }))
    await expect(await canvas.findByText('Quiet', {}, { timeout: 3000 })).toBeVisible()

    await userEvent.click(canvas.getByRole('button', { name: '10×' }))
    await expect(await canvas.findByText('Good', {}, { timeout: 3000 })).toBeVisible()
  },
}

export const MicKeepReadyEnabled: Story = {
  parameters: {
    tauri: {
      commands: {
        list_capture_endpoints: () => virtualDefaultEndpoints,
      },
      settings: {
        selectedMic: 'studio-mic',
        micBoost: 'auto',
        muteSystemAudioWhileRecording: false,
        readySoundEnabled: true,
        micKeepReady: true,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const toggle = await canvas.findByRole('switch', { name: 'Faster recording start' })
    await waitFor(() => expect(toggle).toBeVisible())
    await expect(toggle).toHaveAttribute('aria-checked', 'true')

    await userEvent.click(toggle)

    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'))
    expect(storeSetCalled('micKeepReady', false)).toBe(true)
  },
}
