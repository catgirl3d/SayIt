import { describe, expect, it } from 'vitest'
import { TranscribeSession } from '../src/session'
import { TestSocket, testConfig } from './helpers'

describe('control frame limit', () => {
  it('rejects a control frame larger than 256 KB before starting a run', () => {
    const socket = new TestSocket()
    const session = new TranscribeSession({
      socket,
      connectionId: '0123abcd',
      clientIp: '127.0.0.1',
      config: testConfig(),
      transcribe: async () => ({ transcript: 'unused', asrMs: 1 }),
      charge: async () => ({ status: 'ok' as const }),
      hash: async (kind) => `${kind}-hash`,
      waitUntil: (promise) => void promise,
    })

    const oversized = JSON.stringify({ cmd: 'start', padding: 'x'.repeat(256 * 1024) })
    session.handleMessage(oversized)

    expect(session.state).toBe('idle')
    expect(socket.messages.at(-2)).toMatchObject({ type: 'error', code: 'control_too_large' })
    expect(socket.messages.at(-1)).toEqual({ type: 'done' })
  })
})
