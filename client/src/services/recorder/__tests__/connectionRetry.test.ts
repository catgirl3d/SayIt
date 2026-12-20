// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkMode } from '@/services/transcription'

const harness = vi.hoisted(() => ({
  provider: {
    mode: 'server' as WorkMode,
    isReady: vi.fn(() => false),
    connect: vi.fn(),
    disconnect: vi.fn(),
    start: vi.fn(() => true),
    cancel: vi.fn(),
    sendAudio: vi.fn(),
  },
  runtimeEvents: vi.fn(),
  invoke: vi.fn(async (..._args: unknown[]) => 1),
}))

vi.mock('@/services/transcription', () => ({ getProvider: () => harness.provider }))
vi.mock('@/services/debugLog', () => ({
  addRuntimeEvent: (...args: unknown[]) => harness.runtimeEvents(...args),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => harness.invoke(...args) }))

import { t } from '@/i18n'
import { ServerNotConfiguredError, WebSocketConnectError } from '@/services/runtimeConfig'
import { RecorderOrchestrator } from '../RecorderOrchestrator'
import { testSeam } from './recorderTestSeam'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  vi.useFakeTimers()
  harness.provider.mode = 'server'
  harness.provider.connect.mockReset().mockResolvedValue(undefined)
  harness.provider.disconnect.mockReset()
  harness.provider.isReady.mockReset().mockReturnValue(false)
  harness.runtimeEvents.mockReset()
  harness.invoke.mockClear()
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('recorder preconnection retry policy', () => {
  it('does not schedule another connection when no server address is configured', async () => {
    harness.provider.connect.mockRejectedValue(new ServerNotConfiguredError())
    const recorder = new RecorderOrchestrator()

    recorder.reconnectProvider()
    await vi.advanceTimersByTimeAsync(0)

    expect(harness.provider.connect).toHaveBeenCalledTimes(1)
    expect(harness.runtimeEvents).toHaveBeenCalledWith(
      'warn',
      'websocket',
      'No server address is configured; not reconnecting',
    )

    await vi.advanceTimersByTimeAsync(5000)
    expect(harness.provider.connect).toHaveBeenCalledTimes(1)
  })

  it('connects again when a later reconnect is requested after an address is configured', async () => {
    harness.provider.connect
      .mockRejectedValueOnce(new ServerNotConfiguredError())
      .mockResolvedValueOnce(undefined)
    const recorder = new RecorderOrchestrator()

    recorder.reconnectProvider()
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.provider.connect).toHaveBeenCalledTimes(1)

    recorder.reconnectProvider()
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.provider.connect).toHaveBeenCalledTimes(2)
  })

  it('keeps retrying other connection failures after five seconds', async () => {
    harness.provider.connect.mockRejectedValue(new Error('server unreachable'))
    const recorder = new RecorderOrchestrator()

    recorder.reconnectProvider()
    await vi.advanceTimersByTimeAsync(0)

    expect(harness.provider.connect).toHaveBeenCalledTimes(1)
    expect(harness.runtimeEvents).toHaveBeenCalledWith(
      'warn',
      'websocket',
      'Preconnection failed; retrying in 5s',
      { error: 'Error: server unreachable' },
    )

    await vi.advanceTimersByTimeAsync(5000)
    expect(harness.provider.connect).toHaveBeenCalledTimes(2)
  })

  it('leaves a socket-level failure to the websocket auto-reconnect', async () => {
    harness.provider.connect.mockRejectedValue(new WebSocketConnectError('closed before open'))
    const recorder = new RecorderOrchestrator()

    recorder.reconnectProvider()
    await vi.advanceTimersByTimeAsync(0)

    expect(harness.provider.connect).toHaveBeenCalledTimes(1)
    expect(harness.runtimeEvents).toHaveBeenCalledWith(
      'warn',
      'websocket',
      'Preconnection failed; websocket auto-reconnect will retry',
      { error: 'WebSocketConnectError: closed before open' },
    )

    await vi.advanceTimersByTimeAsync(5000)
    expect(harness.provider.connect).toHaveBeenCalledTimes(1)
  })

  it('keeps one retry loop when several reconnects fail', async () => {
    harness.provider.connect.mockRejectedValue(new Error('bad url'))
    const recorder = new RecorderOrchestrator()
    recorder.reconnectProvider()
    await vi.advanceTimersByTimeAsync(1000)
    recorder.reconnectProvider()
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.provider.connect).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(5000)
    expect(harness.provider.connect).toHaveBeenCalledTimes(3)
  })

  it('stops retrying after cleanup', async () => {
    harness.provider.connect.mockRejectedValue(new Error('bad url'))
    const recorder = new RecorderOrchestrator()
    recorder.reconnectProvider()
    await vi.advanceTimersByTimeAsync(0)
    recorder.cleanup()

    await vi.advanceTimersByTimeAsync(5000)
    expect(harness.provider.connect).toHaveBeenCalledTimes(1)
  })
})

describe('recorder connection ownership', () => {
  it('keeps the connection of a recording in progress when a reconnect is requested', () => {
    harness.provider.isReady.mockReturnValue(true)
    const recorder = new RecorderOrchestrator()
    testSeam(recorder).state = 'recording'

    recorder.reconnectProvider()

    expect(harness.provider.disconnect).not.toHaveBeenCalled()
    expect(harness.provider.connect).not.toHaveBeenCalled()
  })

  it('drops the old connection before connecting again while idle', () => {
    const recorder = new RecorderOrchestrator()

    recorder.reconnectProvider()

    expect(harness.provider.disconnect).toHaveBeenCalledTimes(1)
    expect(harness.provider.disconnect.mock.invocationCallOrder[0])
      .toBeLessThan(harness.provider.connect.mock.invocationCallOrder[0])
  })

  it('neither retries nor reconnects while subtitles own the provider', async () => {
    harness.provider.connect.mockRejectedValueOnce(new Error('bad url'))
    const recorder = new RecorderOrchestrator()
    recorder.reconnectProvider()
    await vi.advanceTimersByTimeAsync(0)
    await recorder.acquireSystemAudio(harness.provider.mode)
    harness.provider.connect.mockClear()
    harness.provider.disconnect.mockClear()

    recorder.reconnectProvider()
    await vi.advanceTimersByTimeAsync(5000)

    expect(harness.provider.connect).not.toHaveBeenCalled()
    expect(harness.provider.disconnect).not.toHaveBeenCalled()
  })

  it('lets the latest connection attempt finish before subtitles take the provider', async () => {
    const replaced = deferred()
    const latest = deferred()
    harness.provider.connect.mockReturnValueOnce(replaced.promise).mockReturnValueOnce(latest.promise)
    const recorder = new RecorderOrchestrator()
    recorder.reconnectProvider()
    recorder.reconnectProvider()
    replaced.resolve()
    await vi.advanceTimersByTimeAsync(0)
    harness.provider.disconnect.mockClear()

    const acquiring = recorder.acquireSystemAudio(harness.provider.mode)
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.provider.disconnect).not.toHaveBeenCalled()

    latest.resolve()
    await acquiring
    expect(harness.provider.disconnect).toHaveBeenCalledTimes(1)
  })

  it.each([
    { mode: 'server', message: 'recorder.serverDisconnected' },
    { mode: 'local', message: 'recorder.modelNotDownloaded' },
    { mode: 'cloud_api', message: 'recorder.serviceNotReady' },
  ] as const)('explains a refused press while the $mode provider is not ready', async ({ mode, message }) => {
    harness.provider.mode = mode
    const recorder = new RecorderOrchestrator()
    recorder.admission.setFileTranscriptionAdmissionReady(true)

    await recorder.startRecording()

    const errors = harness.invoke.mock.calls
      .filter(([command]) => command === 'present_overlay')
      .map(([, args]) => (args as { data: { errorMessage?: string } }).data.errorMessage)
    expect(errors).toEqual([t(message)])
  })
})
