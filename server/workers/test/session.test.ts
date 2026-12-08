import { describe, expect, it, vi } from 'vitest'
import { AsrProviderError } from '../src/asr'
import * as audio from '../src/audio'
import { TranscribeSession, type SessionDependencies } from '../src/session'
import { jsonMessage, pcm, deferred, TestSocket, testConfig } from './helpers'

function makeSession(overrides: Partial<SessionDependencies> = {}): {
  session: TranscribeSession
  socket: TestSocket
  transcribe: SessionDependencies['transcribe']
  charge: SessionDependencies['charge']
  hash: SessionDependencies['hash']
} {
  const socket = new TestSocket()
  const transcribe = overrides.transcribe ?? (async () => ({ transcript: 'recognized', asrMs: 12 }))
  const charge = overrides.charge ?? (async () => ({ status: 'ok' as const }))
  const hash = overrides.hash ?? (async (kind) => `${kind}-hash`)
  const session = new TranscribeSession({
    socket,
    connectionId: '0123abcd',
    clientIp: '2001:db8::1',
    config: testConfig(),
    transcribe,
    charge,
    hash,
    waitUntil: (promise) => void promise,
    ...overrides,
  })
  return { session, socket, transcribe, charge, hash }
}

function start(session: TranscribeSession, extra: Record<string, unknown> = {}): void {
  session.handleMessage(jsonMessage({
    cmd: 'start',
    language: 'de',
    hotwords: ['SayIt'],
    client_meta: { device_id: 'device-1' },
    ...extra,
  }))
}

describe('transcription session state machine', () => {
  it('accepts start immediately and emits ASR-only asr/final/done messages', async () => {
    const transcribe = vi.fn(async ({ pcm: audio, language, hotwords }: Parameters<SessionDependencies['transcribe']>[0]) => {
      expect(audio.type).toBe('audio/raw')
      expect(language).toBe('de')
      expect(hotwords).toEqual(['SayIt'])
      return { transcript: 'recognized', asrMs: 12 }
    })
    const charge = vi.fn(async (input: Parameters<SessionDependencies['charge']>[0]) => {
      expect(input.seconds).toBe(1)
      return { status: 'ok' as const }
    })
    const { session, socket } = makeSession({ transcribe, charge })

    start(session, {
      text_context: {
        source: 'editor',
        text_before: 'before',
        selected_text: 'selected',
        text_after: 'after',
      },
    })
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(socket.messages.slice(-3)).toEqual([
      { type: 'asr', text: 'recognized', asr_ms: 12, duration_sec: 0.5 },
      {
        type: 'final',
        asr_text: 'recognized',
        llm_text: 'selected',
        asr_ms: 12,
        llm_ms: 0,
        duration_sec: 0.5,
        asr_engine: 'deepgram',
        asr_model: 'nova-3',
        llm_debug: { skipped: true, selected_edit_skipped: true },
        context_applied: false,
      },
      { type: 'done' },
    ])
    expect(charge).toHaveBeenCalledOnce()
    expect(transcribe).toHaveBeenCalledOnce()
  })

  it('does not retain zero-byte frames between voiced PCM frames', async () => {
    const observedChunkLengths: number[] = []
    const firstAudio = pcm(0.2, 1000)
    const secondAudio = pcm(0.3, 2000)
    const expectedProviderBytes = new Uint8Array([
      ...new Uint8Array(firstAudio),
      ...new Uint8Array(secondAudio),
    ])
    let providerBytes: Uint8Array | undefined
    const transcribe = vi.fn(async ({ pcm: input }: Parameters<SessionDependencies['transcribe']>[0]) => {
      providerBytes = new Uint8Array(await input.arrayBuffer())
      return { transcript: 'recognized', asrMs: 12 }
    })
    const charge = vi.fn(async (input: Parameters<SessionDependencies['charge']>[0]) => {
      expect(input.seconds).toBe(1)
      return { status: 'ok' as const }
    })
    const { session, socket } = makeSession({ transcribe, charge })
    const originalPcmIsSilent = audio.pcmIsSilent
    const silenceSpy = vi.spyOn(audio, 'pcmIsSilent').mockImplementation((chunks) => {
      observedChunkLengths.push(...chunks.map((chunk) => chunk.byteLength))
      return originalPcmIsSilent(chunks)
    })

    try {
      start(session)
      session.handleMessage(new ArrayBuffer(0))
      session.handleMessage(firstAudio)
      session.handleMessage(new ArrayBuffer(0))
      session.handleMessage(secondAudio)
      session.handleMessage(new ArrayBuffer(0))
      session.handleMessage(jsonMessage({ cmd: 'stop' }))
      await session.waitForIdle()
    } finally {
      silenceSpy.mockRestore()
    }

    expect(observedChunkLengths).toEqual([6400, 9600])
    expect(providerBytes).toEqual(expectedProviderBytes)
    expect(charge).toHaveBeenCalledOnce()
    expect(transcribe).toHaveBeenCalledOnce()
    expect(socket.messages.map((message) => message.type)).toEqual(['ready', 'asr', 'final', 'done'])
  })

  it('does not charge or call the provider for empty, short, or silent clips', async () => {
    for (const audio of [null, new ArrayBuffer(0), pcm(0.2), pcm(0.5, 0)]) {
      const charge = vi.fn(async () => ({ status: 'ok' as const }))
      const transcribe = vi.fn(async () => ({ transcript: 'unexpected', asrMs: 1 }))
      const { session, socket } = makeSession({ charge, transcribe })
      start(session)
      if (audio) session.handleMessage(audio)
      session.handleMessage(jsonMessage({ cmd: 'stop' }))
      await session.waitForIdle()

      expect(charge).not.toHaveBeenCalled()
      expect(transcribe).not.toHaveBeenCalled()
      expect(socket.messages.at(-1)).toEqual({ type: 'done' })
      if (audio && audio.byteLength > 10_000) {
        expect(socket.messages.slice(-3)).toEqual([
          { type: 'asr', text: '', asr_ms: 0, duration_sec: 0.5 },
      expect.objectContaining({ type: 'final', llm_debug: {} }),
          { type: 'done' },
        ])
      }
    }
  })

  it('marks silent context as not applied while keeping the silent debug shape', async () => {
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const transcribe = vi.fn(async () => ({ transcript: 'unexpected', asrMs: 1 }))
    const { session, socket } = makeSession({ charge, transcribe })

    start(session, { text_context: { selected_text: 'selected', text_after: 'after' } })
    session.handleMessage(pcm(0.5, 0))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(socket.messages.at(-2)).toMatchObject({
      type: 'final',
      llm_debug: {},
      context_applied: null,
    })
  })

  it('emits the configured silent metadata even when the selected key is missing', async () => {
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const hash = vi.fn(async (kind: 'ip' | 'device') => `${kind}-hash`)
    const transcribe = vi.fn(async () => ({ transcript: 'unexpected', asrMs: 1 }))
    const { session, socket } = makeSession({
      config: testConfig({ asrApiKey: '', asrReady: false }),
      charge,
      hash,
      transcribe,
    })

    start(session)
    session.handleMessage(pcm(0.5, 0))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(socket.messages.slice(-3)).toEqual([
      { type: 'asr', text: '', asr_ms: 0, duration_sec: 0.5 },
      {
        type: 'final',
        asr_text: '',
        llm_text: '',
        asr_ms: 0,
        llm_ms: 0,
        duration_sec: 0.5,
        asr_engine: 'deepgram',
        asr_model: 'nova-3',
        llm_debug: {},
        context_applied: null,
      },
      { type: 'done' },
    ])
    expect(hash).not.toHaveBeenCalled()
    expect(charge).not.toHaveBeenCalled()
    expect(transcribe).not.toHaveBeenCalled()
  })

  it('uses the selected provider metadata for a silent Groq clip', async () => {
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const transcribe = vi.fn(async () => ({ transcript: 'unexpected', asrMs: 1 }))
    const { session, socket } = makeSession({
      config: testConfig({ asrProviderId: 'groq' }),
      charge,
      transcribe,
    })

    start(session)
    session.handleMessage(pcm(0.5, 0))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(socket.messages.at(-2)).toMatchObject({
      type: 'final',
      asr_engine: 'groq',
      asr_model: 'whisper-large-v3-turbo',
      llm_text: '',
      llm_debug: {},
      context_applied: null,
    })
    expect(charge).not.toHaveBeenCalled()
    expect(transcribe).not.toHaveBeenCalled()
  })

  it('fails a silent clip closed when the provider selector is unknown', async () => {
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const hash = vi.fn(async (kind: 'ip' | 'device') => `${kind}-hash`)
    const transcribe = vi.fn(async () => ({ transcript: 'unexpected', asrMs: 1 }))
    const { session, socket } = makeSession({
      config: testConfig({ asrProviderId: null }),
      charge,
      hash,
      transcribe,
    })

    start(session)
    session.handleMessage(pcm(0.5, 0))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(socket.messages.slice(-2)).toEqual([
      {
        type: 'error',
        code: 'server_disabled',
        message: 'Server recognition is temporarily unavailable.',
      },
      { type: 'done' },
    ])
    expect(socket.messages.filter((message) => message.type === 'final')).toHaveLength(0)
    expect(hash).not.toHaveBeenCalled()
    expect(charge).not.toHaveBeenCalled()
    expect(transcribe).not.toHaveBeenCalled()
  })

  it.each([
    ['server disabled', { serverDisabled: true }],
    ['missing quota salt', { quotaHashSalt: '', asrReady: false }],
  ])('keeps silent handling before readiness for %s', async (_label, configOverrides) => {
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const hash = vi.fn(async (kind: 'ip' | 'device') => `${kind}-hash`)
    const transcribe = vi.fn(async () => ({ transcript: 'unexpected', asrMs: 1 }))
    const { session, socket } = makeSession({
      config: testConfig(configOverrides),
      charge,
      hash,
      transcribe,
    })

    start(session)
    session.handleMessage(pcm(0.5, 0))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(socket.messages.slice(-3)).toEqual([
      { type: 'asr', text: '', asr_ms: 0, duration_sec: 0.5 },
      {
        type: 'final',
        asr_text: '',
        llm_text: '',
        asr_ms: 0,
        llm_ms: 0,
        duration_sec: 0.5,
        asr_engine: 'deepgram',
        asr_model: 'nova-3',
        llm_debug: {},
        context_applied: null,
      },
      { type: 'done' },
    ])
    expect(hash).not.toHaveBeenCalled()
    expect(charge).not.toHaveBeenCalled()
    expect(transcribe).not.toHaveBeenCalled()
  })

  it('checks the kill switch after silence checks and before charging', async () => {
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const transcribe = vi.fn(async () => ({ transcript: 'unexpected', asrMs: 1 }))
    const { session, socket } = makeSession({
      config: testConfig({ serverDisabled: true }),
      charge,
      transcribe,
    })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(socket.messages.slice(-2)).toEqual([
      {
        type: 'error',
        code: 'server_disabled',
        message: 'Server recognition is temporarily unavailable.',
      },
      { type: 'done' },
    ])
    expect(charge).not.toHaveBeenCalled()
    expect(transcribe).not.toHaveBeenCalled()
  })

  it('fails readiness at stop without hashing, charging, or calling Deepgram', async () => {
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const hash = vi.fn(async (kind: 'ip' | 'device') => `${kind}-hash`)
    const transcribe = vi.fn(async () => ({ transcript: 'unexpected', asrMs: 1 }))
    const { session, socket } = makeSession({
      config: testConfig({ asrReady: false, asrApiKey: '', quotaHashSalt: '' }),
      charge,
      hash,
      transcribe,
    })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(socket.messages.slice(-2)).toEqual([
      {
        type: 'error',
        code: 'server_disabled',
        message: 'Server recognition is temporarily unavailable.',
      },
      { type: 'done' },
    ])
    expect(hash).not.toHaveBeenCalled()
    expect(charge).not.toHaveBeenCalled()
    expect(transcribe).not.toHaveBeenCalled()
  })

  it('uses the normalized client IP as the device bucket when device_id is absent', async () => {
    const hash = vi.fn(async (kind: 'ip' | 'device', value: string) => `${kind}:${value}`)
    const { session } = makeSession({
      clientIp: '2001:db8:0:1:abcd::1',
      hash,
    })

    session.handleMessage(jsonMessage({ cmd: 'start', language: 'de' }))
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(hash).toHaveBeenCalledWith('device', 'ip:ipv6:2001:db8:0:1/64')
  })

  it.each([
    ['deepgram', 'Deepgram'],
    ['groq', 'Groq'],
  ] as const)('returns a quota error naming %s without calling the provider', async (providerId, label) => {
    const charge = vi.fn(async () => ({ status: 'quota_exceeded' as const, reason: 'device' as const }))
    const transcribe = vi.fn(async () => ({ transcript: 'unexpected', asrMs: 1 }))
    const { session, socket } = makeSession({
      config: testConfig({ asrProviderId: providerId }),
      charge,
      transcribe,
    })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(socket.messages.at(-2)).toEqual({
      type: 'error',
      code: 'quota_exceeded',
      message: `Free server quota is exhausted. Connect your own ${label} key in Cloud API for higher limits.`,
    })
    expect(String(socket.messages.at(-2)?.message)).toContain('quota')
    expect(transcribe).not.toHaveBeenCalled()
  })

  it('fails quota exhaustion closed when the provider label is missing', async () => {
    const charge = vi.fn(async () => ({ status: 'quota_exceeded' as const, reason: 'device' as const }))
    const transcribe = vi.fn(async () => ({ transcript: 'unexpected', asrMs: 1 }))
    const { session, socket } = makeSession({
      config: testConfig({ asrProviderId: 'deepgram', asrProviderLabel: null }),
      charge,
      transcribe,
    })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(socket.messages.slice(-2)).toEqual([
      {
        type: 'error',
        code: 'server_disabled',
        message: 'Server recognition is temporarily unavailable.',
      },
      { type: 'done' },
    ])
    expect(transcribe).not.toHaveBeenCalled()
  })

  it('fails closed when the charge call fails', async () => {
    const charge = vi.fn(async () => { throw new Error('guard unavailable') })
    const transcribe = vi.fn(async () => ({ transcript: 'unexpected', asrMs: 1 }))
    const { session, socket } = makeSession({ charge, transcribe })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(socket.messages.at(-2)).toEqual({
      type: 'error',
      code: 'recognition_failed',
      message: 'Recognition is temporarily unavailable.',
    })
    expect(transcribe).not.toHaveBeenCalled()
  })

  it.each([
    [new AsrProviderError('rate_limit', 429), 'provider_busy', 'rate limit'],
    [new AsrProviderError('timeout'), 'timeout', 'timed out'],
  ] as const)('maps provider error %s to client code and generic UX text', async (error, code, phrase) => {
    const transcribe = vi.fn(async () => { throw error })
    const { session, socket } = makeSession({ transcribe })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(socket.messages.at(-2)).toMatchObject({ type: 'error', code })
    expect(String(socket.messages.at(-2)?.message)).toContain(phrase)
  })

  it('maps an unavailable provider to recognition_failed', async () => {
    const transcribe = vi.fn(async () => { throw new AsrProviderError('unavailable', 503) })
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const { session, socket } = makeSession({ transcribe, charge })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(charge).toHaveBeenCalledOnce()
    expect(transcribe).toHaveBeenCalledOnce()
    expect(socket.messages.slice(-2)).toEqual([
      {
        type: 'error',
        code: 'recognition_failed',
        message: 'Recognition is temporarily unavailable.',
      },
      { type: 'done' },
    ])
  })

  it('maps a provider config error to recognition_failed after charging', async () => {
    const transcribe = vi.fn(async () => { throw new AsrProviderError('config', 401) })
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const { session, socket } = makeSession({ transcribe, charge })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(charge).toHaveBeenCalledOnce()
    expect(transcribe).toHaveBeenCalledOnce()
    expect(socket.messages.slice(-2)).toEqual([
      {
        type: 'error',
        code: 'recognition_failed',
        message: 'Recognition is temporarily unavailable.',
      },
      { type: 'done' },
    ])
  })

  it('sends no terminal frame when the provider aborts after charging', async () => {
    const transcribe = vi.fn(async () => { throw new AsrProviderError('aborted') })
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const { session, socket } = makeSession({ transcribe, charge })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(charge).toHaveBeenCalledOnce()
    expect(transcribe).toHaveBeenCalledOnce()
    expect(socket.messages).toHaveLength(1)
    expect(socket.messages[0]?.type).toBe('ready')
  })

  it('emits the selected Groq engine and model in a successful final', async () => {
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const transcribe = vi.fn(async () => ({ transcript: 'groq text', asrMs: 7 }))
    const { session, socket } = makeSession({
      config: testConfig({ asrProviderId: 'groq' }),
      charge,
      transcribe,
    })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(socket.messages.slice(-3)).toEqual([
      { type: 'asr', text: 'groq text', asr_ms: 7, duration_sec: 0.5 },
      {
        type: 'final',
        asr_text: 'groq text',
        llm_text: 'groq text',
        asr_ms: 7,
        llm_ms: 0,
        duration_sec: 0.5,
        asr_engine: 'groq',
        asr_model: 'whisper-large-v3-turbo',
        llm_debug: { skipped: true },
        context_applied: null,
      },
      { type: 'done' },
    ])
    expect(charge).toHaveBeenCalledOnce()
    expect(transcribe).toHaveBeenCalledOnce()
  })

  it('answers ping while Deepgram processing is pending', async () => {
    const provider = deferred<{ transcript: string; asrMs: number }>()
    const transcribe = vi.fn(async () => provider.promise)
    const { session, socket } = makeSession({ transcribe })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce())
    session.handleMessage(jsonMessage({ cmd: 'ping' }))

    expect(socket.messages.at(-1)?.type).toBe('pong')
    provider.resolve({ transcript: 'done', asrMs: 2 })
    await session.waitForIdle()
  })

  it('supersedes processing and drops a late provider result by generation', async () => {
    const first = deferred<{ transcript: string; asrMs: number }>()
    const second = deferred<{ transcript: string; asrMs: number }>()
    const signals: AbortSignal[] = []
    let call = 0
    const transcribe = vi.fn(async ({ signal }: Parameters<SessionDependencies['transcribe']>[0]) => {
      signals.push(signal)
      call += 1
      return call === 1 ? first.promise : second.promise
    })
    const { session, socket } = makeSession({ transcribe })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce())

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(2))
    expect(signals[0]?.aborted).toBe(true)

    second.resolve({ transcript: 'new run', asrMs: 3 })
    await Promise.resolve()
    await Promise.resolve()
    const messagesAfterSecond = socket.messages.length
    first.resolve({ transcript: 'late old run', asrMs: 4 })
    await session.waitForIdle()

    expect(socket.messages.length).toBe(messagesAfterSecond)
    expect(socket.messages.filter((message) => message.type === 'final')).toHaveLength(1)
    expect(socket.messages.find((message) => message.type === 'asr')?.text).toBe('new run')
  })

  it('does not charge when a run is superseded during hashing', async () => {
    const hashed = deferred<string>()
    const hash = vi.fn(async () => hashed.promise)
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const transcribe = vi.fn(async () => ({ transcript: 'unexpected', asrMs: 1 }))
    const { session } = makeSession({ hash, charge, transcribe })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await vi.waitFor(() => expect(hash).toHaveBeenCalledOnce())

    start(session)
    hashed.resolve('ip-hash')
    await session.waitForIdle()

    expect(charge).not.toHaveBeenCalled()
    expect(transcribe).not.toHaveBeenCalled()
  })

  it('keeps the charge and skips the provider for a run superseded after its charge', async () => {
    const chargeResult = deferred<Awaited<ReturnType<SessionDependencies['charge']>>>()
    const transcribe = vi.fn(async () => ({ transcript: 'unexpected', asrMs: 1 }))
    const charge = vi.fn(async () => chargeResult.promise)
    const { session, socket } = makeSession({ charge, transcribe })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await vi.waitFor(() => expect(charge).toHaveBeenCalledOnce())
    start(session)
    chargeResult.resolve({ status: 'ok' })
    await session.waitForIdle()

    expect(charge).toHaveBeenCalledOnce()
    expect(transcribe).not.toHaveBeenCalled()
    expect(socket.messages.filter((message) => ['asr', 'final', 'done'].includes(String(message.type)))).toEqual([])
    expect(session.state).toBe('recording')

    session.handleMessage(pcm(0.5, 0))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(socket.messages.slice(-3)).toEqual([
      { type: 'asr', text: '', asr_ms: 0, duration_sec: 0.5 },
      expect.objectContaining({ type: 'final', llm_debug: {} }),
      { type: 'done' },
    ])
    expect(charge).toHaveBeenCalledOnce()
  })

  it('keeps the charge and skips the provider when the socket closes after its charge', async () => {
    const chargeResult = deferred<Awaited<ReturnType<SessionDependencies['charge']>>>()
    const transcribe = vi.fn(async () => ({ transcript: 'unexpected', asrMs: 1 }))
    const charge = vi.fn(async () => chargeResult.promise)
    const { session, socket } = makeSession({ charge, transcribe })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await vi.waitFor(() => expect(charge).toHaveBeenCalledOnce())
    const messagesBeforeClose = socket.messages.length
    session.handleClose()
    chargeResult.resolve({ status: 'ok' })
    await session.waitForIdle()

    expect(charge).toHaveBeenCalledOnce()
    expect(transcribe).not.toHaveBeenCalled()
    expect(socket.messages.length).toBe(messagesBeforeClose)
  })

  it('resets recording buffers when a new start supersedes an active recording', async () => {
    const observedBytes: number[] = []
    const transcribe = vi.fn(async ({ pcm: audio }: Parameters<SessionDependencies['transcribe']>[0]) => {
      observedBytes.push(audio.size)
      return { transcript: 'new recording', asrMs: 1 }
    })
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const { session } = makeSession({ transcribe, charge })

    start(session)
    session.handleMessage(pcm(0.5))
    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(observedBytes).toEqual([16_000])
    expect(charge).toHaveBeenCalledOnce()
  })

  it('invalidates an in-flight run when a later start is invalid', async () => {
    const provider = deferred<{ transcript: string; asrMs: number }>()
    const transcribe = vi.fn(async () => provider.promise)
    const { session, socket } = makeSession({ transcribe })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce())

    session.handleMessage(jsonMessage({ cmd: 'start', system_prompt: 'x'.repeat(32_001) }))
    provider.resolve({ transcript: 'late', asrMs: 1 })
    await session.waitForIdle()

    expect(socket.messages.at(-2)).toMatchObject({ type: 'error', code: 'system_prompt_too_long' })
    expect(socket.messages.at(-1)).toEqual({ type: 'done' })
    expect(socket.messages.filter((message) => message.type === 'final')).toHaveLength(0)
  })

  it('rejects a recording over the size or duration boundary without charging it', () => {
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const { session, socket } = makeSession({ charge })
    start(session)

    session.handleMessage(new ArrayBuffer(10 * 1024 * 1024 + 2))

    expect(session.state).toBe('idle')
    expect(socket.messages.slice(-2)).toEqual([
      {
        type: 'error',
        code: 'audio_too_long',
        message: 'Recording is too long: maximum 5 minutes per dictation.',
      },
      { type: 'done' },
    ])
    expect(charge).not.toHaveBeenCalled()
  })

  it('rejects a recording that exceeds 305 seconds even below the byte cap', () => {
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const { session, socket } = makeSession({ charge })
    start(session)

    session.handleMessage(new ArrayBuffer(16_000 * 2 * 305 + 2))

    expect(session.state).toBe('idle')
    expect(socket.messages.at(-2)).toMatchObject({ type: 'error', code: 'audio_too_long' })
    expect(charge).not.toHaveBeenCalled()
  })

  it('charges only complete PCM samples when a frame ends with one extra byte', async () => {
    let chargedSeconds = 0
    let providerBytes = 0
    const charge = vi.fn(async (input: Parameters<SessionDependencies['charge']>[0]) => {
      chargedSeconds = input.seconds
      return { status: 'ok' as const }
    })
    const transcribe = vi.fn(async ({ pcm: audio }: Parameters<SessionDependencies['transcribe']>[0]) => {
      providerBytes = audio.size
      return { transcript: 'one second', asrMs: 1 }
    })
    const { session } = makeSession({ charge, transcribe })
    start(session)
    const audio = new Uint8Array(32_001)
    audio.set(new Uint8Array(pcm(1)))
    session.handleMessage(audio.buffer)
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await session.waitForIdle()

    expect(chargedSeconds).toBe(1)
    expect(providerBytes).toBe(32_000)
  })

  it('drops a provider result after the WebSocket closes', async () => {
    const provider = deferred<{ transcript: string; asrMs: number }>()
    const transcribe = vi.fn(async () => provider.promise)
    const { session, socket } = makeSession({ transcribe })

    start(session)
    session.handleMessage(pcm(0.5))
    session.handleMessage(jsonMessage({ cmd: 'stop' }))
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce())
    const messagesBeforeClose = socket.messages.length

    session.handleClose()
    provider.resolve({ transcript: 'late', asrMs: 1 })
    await session.waitForIdle()

    expect(socket.messages.length).toBe(messagesBeforeClose)
    expect(session.state).toBe('idle')
  })

  it('supports two sequential runs on one persistent WebSocket', async () => {
    const charge = vi.fn(async () => ({ status: 'ok' as const }))
    const transcribe = vi.fn(async () => ({ transcript: 'run', asrMs: 1 }))
    const { session, socket } = makeSession({ charge, transcribe })

    for (let index = 0; index < 2; index += 1) {
      start(session)
      session.handleMessage(pcm(0.5))
      session.handleMessage(jsonMessage({ cmd: 'stop' }))
      await session.waitForIdle()
    }

    expect(charge).toHaveBeenCalledTimes(2)
    expect(transcribe).toHaveBeenCalledTimes(2)
    expect(socket.messages.filter((message) => message.type === 'done')).toHaveLength(2)
  })
})
