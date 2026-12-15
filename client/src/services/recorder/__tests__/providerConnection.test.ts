import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({ addRuntimeEvent: vi.fn() }))

vi.mock('@/services/debugLog', () => ({
  addRuntimeEvent: (...args: unknown[]) => harness.addRuntimeEvent(...args),
}))

import { ServerNotConfiguredError, WebSocketConnectError } from '@/services/runtimeConfig'
import type { TranscriptionCallbacks, TranscriptionProvider, WorkMode } from '@/services/transcription'
import { ProviderConnection } from '../providerConnection'

function deferred() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

/** Like ServerProvider: cancel closes the connection, and only connect opens a new one. */
function makeProvider(mode: WorkMode, ready = false) {
  let connected = ready
  const events: string[] = []
  const connect = vi.fn(async (_callbacks: TranscriptionCallbacks) => {
    events.push('connect')
    connected = true
  })
  const cancel = vi.fn(() => {
    events.push('cancel')
    connected = false
  })
  const provider: TranscriptionProvider = {
    mode,
    connect,
    cancel,
    disconnect: vi.fn(),
    isReady: () => connected,
    start: vi.fn(() => true),
    sendAudio: vi.fn(),
    stop: vi.fn(() => true),
  }
  return { provider, connect, cancel, events }
}

function connectTo(initial: ReturnType<typeof makeProvider>, options: { lent?: boolean } = {}) {
  let current = initial
  let lent = options.lent ?? false
  const callbacks: TranscriptionCallbacks = {}
  const connection = new ProviderConnection({
    currentProvider: () => current.provider,
    buildCallbacks: () => callbacks,
    isProviderLent: () => lent,
  })
  return {
    connection,
    callbacks,
    select(next: ReturnType<typeof makeProvider>) { current = next },
    setLent(value: boolean) { lent = value },
  }
}

async function flush() {
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  harness.addRuntimeEvent.mockReset()
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('ProviderConnection', () => {
  describe('ensure', () => {
    it('connects an unready provider with the callbacks built by the port', async () => {
      const provider = makeProvider('server')
      const { connection, callbacks } = connectTo(provider)
      connection.ensure()
      await flush()

      expect(provider.connect).toHaveBeenCalledTimes(1)
      expect(provider.connect.mock.calls[0][0]).toBe(callbacks)
      expect(provider.provider.isReady()).toBe(true)
    })

    it('leaves a ready provider alone until it becomes unready', async () => {
      const provider = makeProvider('server', true)
      const { connection } = connectTo(provider)
      connection.ensure()

      expect(provider.connect).not.toHaveBeenCalled()

      provider.provider.cancel()
      connection.ensure()
      await flush()
      expect(provider.connect).toHaveBeenCalledTimes(1)
    })

    it('leaves a provider lent to subtitles alone until ownership returns', async () => {
      const provider = makeProvider('server')
      const { connection, setLent } = connectTo(provider, { lent: true })
      connection.ensure()

      expect(provider.connect).not.toHaveBeenCalled()

      setLent(false)
      connection.ensure()
      await flush()
      expect(provider.connect).toHaveBeenCalledTimes(1)
    })

    it('schedules one retry five seconds after the last failed attempt', async () => {
      const provider = makeProvider('server')
      const first = deferred()
      const second = deferred()
      provider.connect.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      const { connection } = connectTo(provider)

      connection.ensure()
      connection.ensure()
      expect(provider.connect).toHaveBeenCalledTimes(2)

      first.reject(new Error('bad url'))
      await flush()
      await vi.advanceTimersByTimeAsync(1000)
      second.reject(new Error('bad url'))
      await flush()
      expect(harness.addRuntimeEvent).toHaveBeenLastCalledWith(
        'warn',
        'websocket',
        'Preconnection failed; retrying in 5s',
        { error: 'Error: bad url' },
      )

      await vi.advanceTimersByTimeAsync(4999)
      expect(provider.connect).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(provider.connect).toHaveBeenCalledTimes(3)
    })

    it('cancels a pending retry when a new attempt starts', async () => {
      const provider = makeProvider('server')
      provider.connect
        .mockRejectedValueOnce(new Error('bad url'))
        .mockReturnValueOnce(deferred().promise)
      const { connection } = connectTo(provider)

      connection.ensure()
      await flush()
      expect(provider.connect).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1000)
      connection.ensure()
      await flush()
      expect(provider.connect).toHaveBeenCalledTimes(2)

      await vi.advanceTimersByTimeAsync(4000)
      expect(provider.connect).toHaveBeenCalledTimes(2)
    })

    it('does not retry after cancelRetry, even when several attempts failed', async () => {
      const provider = makeProvider('server')
      provider.connect.mockRejectedValue(new Error('bad url'))
      const { connection } = connectTo(provider)

      connection.ensure()
      connection.ensure()
      await flush()
      expect(provider.connect).toHaveBeenCalledTimes(2)

      connection.cancelRetry()
      await vi.advanceTimersByTimeAsync(5000)
      expect(provider.connect).toHaveBeenCalledTimes(2)
    })

    it('logs and does not retry when no server address is configured', async () => {
      const provider = makeProvider('server')
      provider.connect.mockRejectedValueOnce(new ServerNotConfiguredError())
      const { connection } = connectTo(provider)

      connection.ensure()
      await flush()
      expect(provider.connect).toHaveBeenCalledTimes(1)
      expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
        'warn',
        'websocket',
        'No server address is configured; not reconnecting',
      )

      await vi.advanceTimersByTimeAsync(5000)
      expect(provider.connect).toHaveBeenCalledTimes(1)
    })

    it('leaves a socket-level failure to the websocket auto-reconnect', async () => {
      const provider = makeProvider('server')
      const error = new WebSocketConnectError('closed before open')
      provider.connect.mockRejectedValueOnce(error)
      const { connection } = connectTo(provider)

      connection.ensure()
      await flush()
      expect(provider.connect).toHaveBeenCalledTimes(1)
      expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
        'warn',
        'websocket',
        'Preconnection failed; websocket auto-reconnect will retry',
        { error: String(error) },
      )

      await vi.advanceTimersByTimeAsync(5000)
      expect(provider.connect).toHaveBeenCalledTimes(1)
    })
  })

  describe('settled', () => {
    it('resolves at once without an attempt and otherwise waits for the latest one', async () => {
      const provider = makeProvider('server')
      const first = deferred()
      const second = deferred()
      provider.connect.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      const { connection } = connectTo(provider)

      await connection.settled()

      connection.ensure()
      connection.ensure()
      expect(provider.connect).toHaveBeenCalledTimes(2)
      first.resolve()
      await flush()

      let settled = false
      void connection.settled().then(() => { settled = true })
      await flush()
      expect(settled).toBe(false)

      second.resolve()
      await flush()
      expect(settled).toBe(true)
    })
  })

  describe('retireSession', () => {
    it('cancels the server session before connecting it again', async () => {
      const provider = makeProvider('server', true)
      const { connection } = connectTo(provider)

      connection.retireSession()
      await connection.settled()

      expect(provider.events).toEqual(['cancel', 'connect'])
      expect(provider.provider.isReady()).toBe(true)
    })

    it('does not connect an unready cloud provider after canceling its session', () => {
      const provider = makeProvider('cloud_api')
      const { connection } = connectTo(provider)

      connection.retireSession()

      expect(provider.events).toEqual(['cancel'])
    })

    it.each([
      { from: 'server', to: 'cloud_api', selectedEvents: [] },
      { from: 'cloud_api', to: 'server', selectedEvents: ['connect'] },
    ] as const)('ends the $from session of the run after a switch to $to', ({ from, to, selectedEvents }) => {
      const runProvider = makeProvider(from, true)
      const selectedProvider = makeProvider(to)
      const { connection, select } = connectTo(runProvider)
      select(selectedProvider)

      connection.retireSession(runProvider.provider)

      expect(runProvider.events).toEqual(['cancel'])
      expect(selectedProvider.events).toEqual(selectedEvents)
    })
  })
})
