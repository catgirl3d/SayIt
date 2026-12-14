import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, waitFor, within } from 'storybook/test'
import { t } from '@/i18n'
import { resetBackendBaseUrl, setBackendBaseUrl } from '@/services/runtimeConfig'
import AsrTestSection from './AsrTestSection'

function createTestWavBase64(): string {
  const sampleRate = 16_000
  const sampleCount = sampleRate
  const pcmBytes = sampleCount * 2
  const wav = new Uint8Array(44 + pcmBytes)
  const view = new DataView(wav.buffer)

  const writeAscii = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) wav[offset + index] = value.charCodeAt(index)
  }

  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + pcmBytes, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(36, 'data')
  view.setUint32(40, pcmBytes, true)

  for (let sample = 0; sample < sampleCount; sample += 1) {
    const value = Math.round(Math.sin((2 * Math.PI * 440 * sample) / sampleRate) * 0x2000)
    view.setInt16(44 + sample * 2, value, true)
  }

  let binary = ''
  for (const byte of wav) binary += String.fromCharCode(byte)
  return btoa(binary)
}

const testAudioBase64 = createTestWavBase64()

const runLocalBenchmark = fn(() => ({
  text: 'The local recognition test completed successfully.',
  elapsed_ms: 280,
  model_id: 'sensevoice-small-gguf',
}))

const meta = {
  title: 'settings/AsrTestSection',
  component: AsrTestSection,
} satisfies Meta<typeof AsrTestSection>

export default meta
type Story = StoryObj<typeof meta>

export const LocalSuccess: Story = {
  args: { workMode: 'local', speechLanguage: 'en' },
  parameters: {
    tauri: {
      commands: {
        get_test_audio_b64: () => testAudioBase64,
        run_asr_benchmark: runLocalBenchmark,
      },
      settings: { 'localAsr.modelId': 'sensevoice-small-gguf', 'localAsr.accelerator': 'cpu' },
    },
  },
  play: async ({ canvasElement }) => {
    runLocalBenchmark.mockClear()
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: /run test/i }))
    await waitFor(() => {
      expect(canvas.getByText('The local recognition test completed successfully.')).toBeInTheDocument()
    })
    await waitFor(() => {
      expect(runLocalBenchmark).toHaveBeenCalledWith(expect.objectContaining({ accelerator: 'cpu' }))
    })
  },
}

export const LocalFailure: Story = {
  args: { workMode: 'local', speechLanguage: 'uk' },
  parameters: {
    tauri: {
      commands: {
        get_test_audio_b64: () => testAudioBase64,
        run_asr_benchmark: () => Promise.reject('sayit_error:local_asr_failed:The model has not been downloaded'),
      },
      settings: { 'localAsr.modelId': 'nemotron-asr-streaming-0.6b-gguf' },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: /run test/i }))
    await waitFor(() => {
      const alert = canvas.getByRole('alert')
      expect(alert).toHaveTextContent('Local recognition failed.')
      expect(alert).not.toHaveTextContent('Connection failed.')
    })
  },
}

/** Rejects with the Worker's stable quota code, as the free server does when the day's limit is used up. */
class ServerQuotaErrorWebSocket {
  binaryType = ''
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor(_url: string) {
    queueMicrotask(() => {
      this.onopen?.()
      this.onmessage?.({
        data: JSON.stringify({
          type: 'error',
          code: 'quota_exceeded',
          message: 'Free server quota is exhausted. Connect your own Deepgram key in Cloud API for higher limits.',
        }),
      })
    })
  }

  send(): void {}
  close(): void {}
}

function setGlobalWebSocket(value: unknown): void {
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value })
}

let originalWebSocket: typeof WebSocket | undefined

export const ServerQuotaFailure: Story = {
  args: { workMode: 'server', speechLanguage: 'en' },
  parameters: {
    tauri: {
      commands: {
        get_test_audio_b64: () => testAudioBase64,
      },
    },
  },
  beforeEach: async () => {
    originalWebSocket = globalThis.WebSocket
    setGlobalWebSocket(ServerQuotaErrorWebSocket)
    await setBackendBaseUrl('https://storybook.invalid')
  },
  afterEach: async () => {
    setGlobalWebSocket(originalWebSocket)
    await resetBackendBaseUrl()
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: /run test/i }))
    await waitFor(() => {
      expect(canvas.getByText(t('asrTest.failed', { message: t('err.server.quotaExceeded') })))
        .toBeInTheDocument()
    })
  },
}

/** Fails the connection before the server answers, as an unreachable server does. */
class ServerErrorWebSocket {
  binaryType = ''
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor(_url: string) {
    queueMicrotask(() => {
      this.onerror?.()
    })
  }

  send(): void {}
  close(): void {}
}

export const ServerUnreachable: Story = {
  args: { workMode: 'server', speechLanguage: 'en' },
  parameters: {
    tauri: {
      commands: {
        get_test_audio_b64: () => testAudioBase64,
      },
    },
  },
  beforeEach: async () => {
    originalWebSocket = globalThis.WebSocket
    setGlobalWebSocket(ServerErrorWebSocket)
    await setBackendBaseUrl('https://storybook.invalid')
  },
  afterEach: async () => {
    setGlobalWebSocket(originalWebSocket)
    await resetBackendBaseUrl()
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: /run test/i }))
    await waitFor(() => {
      expect(canvas.getByText(t('asrTest.failed', { message: t('err.server.unreachable') })))
        .toBeInTheDocument()
    })
  },
}

/** Rejects with the Worker's `timeout` code, as the server does when its provider times out. */
class ServerTimeoutErrorWebSocket {
  binaryType = ''
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor(_url: string) {
    queueMicrotask(() => {
      this.onopen?.()
      this.onmessage?.({
        data: JSON.stringify({
          type: 'error',
          code: 'timeout',
          message: 'Recognition timed out. Please try again.',
        }),
      })
    })
  }

  send(): void {}
  close(): void {}
}

export const ServerTimeout: Story = {
  args: { workMode: 'server', speechLanguage: 'en' },
  parameters: {
    tauri: {
      commands: {
        get_test_audio_b64: () => testAudioBase64,
      },
    },
  },
  beforeEach: async () => {
    originalWebSocket = globalThis.WebSocket
    setGlobalWebSocket(ServerTimeoutErrorWebSocket)
    await setBackendBaseUrl('https://storybook.invalid')
  },
  afterEach: async () => {
    setGlobalWebSocket(originalWebSocket)
    await resetBackendBaseUrl()
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: /run test/i }))
    await waitFor(() => {
      expect(canvas.getByText(t('asrTest.failed', { message: t('err.server.timeout') })))
        .toBeInTheDocument()
    })
  },
}
