import { createExecutionContext, waitOnExecutionContext, env } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { CHANNELS, SAMPLE_RATE } from '../src/audio'
import { handleRequest, type RouterOverrides } from '../src/index'
import type { WorkerConfig, WorkerEnv } from '../src/config'
import { pcm, testConfig } from './helpers'

function waitForMessage(
  messages: Record<string, unknown>[],
  predicate: (message: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  const existing = messages.find(predicate)
  if (existing) return Promise.resolve(existing)

  return new Promise((resolve) => {
    const timer = setInterval(() => {
      const message = messages.find(predicate)
      if (message) {
        clearInterval(timer)
        resolve(message)
      }
    }, 1)
  })
}

function makeWorkerEnv(values: Record<string, unknown>): WorkerEnv {
  return {
    USAGE_GUARD: {} as DurableObjectNamespace,
    ...values,
  } as unknown as WorkerEnv
}

async function healthPayloadFor(workerEnvValue: WorkerEnv): Promise<Record<string, unknown>> {
  const response = await handleRequest(
    new Request('https://worker.test/healthz'),
    workerEnvValue,
    createExecutionContext(),
  )
  expect(response.status).toBe(200)
  return await response.json() as Record<string, unknown>
}

async function openWebSocket(
  workerEnvValue: WorkerEnv,
  fetchImpl: typeof fetch,
  overrides: Partial<RouterOverrides> = {},
): Promise<{
  client: WebSocket
  messages: Record<string, unknown>[]
  context: ExecutionContext
}> {
  const context = createExecutionContext()
  const response = await handleRequest(
    new Request('https://worker.test/ws/transcribe?c=sayit&v=1', { headers: { Upgrade: 'websocket' } }),
    workerEnvValue,
    context,
    {
      fetchImpl,
      hash: async (kind) => `${kind}-hash`,
      charge: async () => ({ status: 'ok' as const }),
      limiter: { limit: async () => ({ success: true }) },
      ...overrides,
    },
  )
  expect(response.status).toBe(101)
  const client = response.webSocket
  if (client === null) throw new Error('WebSocket handshake did not return a client socket')

  const messages: Record<string, unknown>[] = []
  client.addEventListener('message', (event) => {
    messages.push(JSON.parse(String(event.data)) as Record<string, unknown>)
  })
  client.accept()
  return { client, messages, context }
}

function visibleMessages(messages: Record<string, unknown>[]): Record<string, unknown>[] {
  return messages
    .filter((message) => message.type !== undefined)
    .map(({ connection_id: _connectionId, ...rest }) => rest)
}

const BUDGET_EXHAUSTED = {
  day: '2026-12-08',
  usedSeconds: 14400,
  limitSeconds: 14400,
  devices: 3,
  ips: 2,
}

const TELEGRAM_TARGET = { botToken: '123456:fake-token', chatId: '555000111' }

async function runAlertDictation(
  config: WorkerConfig,
  charge: NonNullable<RouterOverrides['charge']>,
  alertFetch?: typeof fetch,
  transcribe: NonNullable<RouterOverrides['transcribe']> = async () => ({ transcript: 'alert-run', asrMs: 2 }),
): Promise<Record<string, unknown>[]> {
  const { client, messages, context } = await openWebSocket(
    env as WorkerEnv,
    async () => new Response(''),
    {
      config,
      charge,
      ...(alertFetch === undefined ? {} : { alertFetch }),
      transcribe,
    },
  )

  client.send(JSON.stringify({ cmd: 'start', language: 'de', client_meta: { device_id: 'device' } }))
  client.send(pcm(0.5))
  client.send(JSON.stringify({ cmd: 'stop' }))
  await waitForMessage(messages, (message) => message.type === 'ready')
  await waitForMessage(messages, (message) => message.type === 'done')
  await waitOnExecutionContext(context)
  client.close()
  return messages
}

describe('WebSocket transport integration', () => {
  it.each([
    ['without a client marker', 'https://worker.test/ws/transcribe'],
    ['with an invalid client marker', 'https://worker.test/ws/transcribe?c=other&v=1'],
    ['with an invalid marker version', 'https://worker.test/ws/transcribe?c=sayit&v=2'],
  ])('rejects a websocket upgrade %s before creating a pair', async (_label, url) => {
    let limiterCalls = 0
    const response = await handleRequest(
      new Request(url, { headers: { Upgrade: 'websocket' } }),
      makeWorkerEnv({}),
      createExecutionContext(),
      {
        config: testConfig(),
        limiter: {
          limit: async () => {
            limiterCalls += 1
            return { success: false }
          },
        },
      },
    )

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'client_marker_required' })
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(response.webSocket).toBeNull()
    expect(limiterCalls).toBe(0)
  })

  it('rejects a marked websocket when the rate limiter denies the IP', async () => {
    const keys: string[] = []
    const response = await handleRequest(
      new Request('https://worker.test/ws/transcribe?c=sayit&v=1', {
        headers: {
          Upgrade: 'websocket',
          'CF-Connecting-IP': '2001:0db8:0000:0001:0000:0000:0000:0001',
        },
      }),
      makeWorkerEnv({}),
      createExecutionContext(),
      {
        config: testConfig(),
        limiter: {
          limit: async ({ key }) => {
            keys.push(key)
            return { success: false }
          },
        },
      },
    )

    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({ error: 'rate_limited' })
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(response.webSocket).toBeNull()
    expect(keys).toEqual(['ipv6:2001:db8:0:1/64'])
  })

  it('uses the unknown limiter key when a marked websocket has no Cloudflare IP header', async () => {
    const keys: string[] = []
    const response = await handleRequest(
      new Request('https://worker.test/ws/transcribe?c=sayit&v=1', {
        headers: { Upgrade: 'websocket' },
      }),
      makeWorkerEnv({}),
      createExecutionContext(),
      {
        config: testConfig(),
        limiter: {
          limit: async ({ key }) => {
            keys.push(key)
            return { success: true }
          },
        },
      },
    )

    expect(response.status).toBe(101)
    expect(keys).toEqual(['unknown'])
    const client = response.webSocket
    expect(client).not.toBeNull()
    client?.accept()
    client?.close()
  })

  it('fails open and logs a warning when the rate limiter throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const response = await handleRequest(
        new Request('https://worker.test/ws/transcribe?c=sayit&v=1', {
          headers: { Upgrade: 'websocket', 'CF-Connecting-IP': '203.0.113.7' },
        }),
        makeWorkerEnv({}),
        createExecutionContext(),
        {
          config: testConfig(),
          limiter: {
            limit: async () => {
              throw new Error('limiter unavailable')
            },
          },
        },
      )

      expect(response.status).toBe(101)
      expect(response.webSocket).not.toBeNull()
      const logLine = warn.mock.calls
        .map(([line]) => String(line))
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((line) => line.event === 'rate_limiter_error')
      expect(logLine).toMatchObject({ level: 'warn', event: 'rate_limiter_error', error: 'exception' })
      expect(logLine).not.toHaveProperty('ip')
      response.webSocket?.accept()
      response.webSocket?.close()
    } finally {
      warn.mockRestore()
    }
  })

  it('fails open and logs a warning when the rate limiter binding is absent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const response = await handleRequest(
        new Request('https://worker.test/ws/transcribe?c=sayit&v=1', {
          headers: { Upgrade: 'websocket' },
        }),
        makeWorkerEnv({}),
        createExecutionContext(),
        { config: testConfig() },
      )

      expect(response.status).toBe(101)
      expect(response.webSocket).not.toBeNull()
      const logLine = warn.mock.calls
        .map(([line]) => String(line))
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((line) => line.event === 'rate_limiter_error')
      expect(logLine).toMatchObject({ level: 'warn', event: 'rate_limiter_error', error: 'missing_binding' })
      expect(logLine).not.toHaveProperty('ip')
      response.webSocket?.accept()
      response.webSocket?.close()
    } finally {
      warn.mockRestore()
    }
  })

  it('handshakes, accepts start before ready, and completes a fake-provider run', async () => {
    const context = createExecutionContext()
    let runs = 0
    const response = await handleRequest(
      new Request('https://worker.test/ws/transcribe?c=sayit&v=1', {
        headers: { Upgrade: 'websocket' },
      }),
      env as WorkerEnv,
      context,
      {
        config: testConfig(),
        hash: async (kind) => `${kind}-hash`,
        charge: async () => ({ status: 'ok' as const }),
        limiter: { limit: async () => ({ success: true }) },
        transcribe: async () => {
          runs += 1
          return { transcript: `integration-${runs}`, asrMs: 2 }
        },
      },
    )

    expect(response.status).toBe(101)
    const client = response.webSocket
    expect(client).not.toBeNull()
    if (client === null) throw new Error('WebSocket handshake did not return a client socket')

    const messages: Record<string, unknown>[] = []
    client.addEventListener('message', (event) => {
      messages.push(JSON.parse(String(event.data)) as Record<string, unknown>)
    })
    client.accept()

    client.send(JSON.stringify({ cmd: 'start', language: 'de', client_meta: { device_id: 'device' } }))
    client.send(pcm(0.5))
    client.send(JSON.stringify({ cmd: 'stop' }))

    await waitForMessage(messages, (message) => message.type === 'ready')
    await waitForMessage(messages, (message) => message.type === 'done')
    client.send(JSON.stringify({ cmd: 'start', language: 'de', client_meta: { device_id: 'device' } }))
    client.send(pcm(0.5))
    client.send(JSON.stringify({ cmd: 'stop' }))
    await waitForMessage(messages, (message) => messages.filter((item) => item.type === 'done').length === 2)
    await waitOnExecutionContext(context)

    expect(messages.filter((message) => message.type)).toEqual([
      expect.objectContaining({ type: 'ready' }),
      { type: 'asr', text: 'integration-1', asr_ms: 2, duration_sec: 0.5 },
      expect.objectContaining({ type: 'final', llm_text: 'integration-1' }),
      { type: 'done' },
      { type: 'asr', text: 'integration-2', asr_ms: 2, duration_sec: 0.5 },
      expect.objectContaining({ type: 'final', llm_text: 'integration-2' }),
      { type: 'done' },
    ])
    client.close()
  })

  it('answers ping while the fake provider is pending', async () => {
    const context = createExecutionContext()
    let resolveProvider: ((value: { transcript: string; asrMs: number }) => void) | undefined
    const provider = new Promise<{ transcript: string; asrMs: number }>((resolve) => {
      resolveProvider = resolve
    })
    const response = await handleRequest(
      new Request('https://worker.test/ws/transcribe?c=sayit&v=1', { headers: { Upgrade: 'websocket' } }),
      env as WorkerEnv,
      context,
      {
        config: testConfig(),
        hash: async (kind) => `${kind}-hash`,
        charge: async () => ({ status: 'ok' as const }),
        limiter: { limit: async () => ({ success: true }) },
        transcribe: async () => provider,
      },
    )
    const client = response.webSocket
    expect(response.status).toBe(101)
    expect(client).not.toBeNull()
    if (client === null) throw new Error('WebSocket handshake did not return a client socket')

    const messages: Record<string, unknown>[] = []
    client.addEventListener('message', (event) => {
      messages.push(JSON.parse(String(event.data)) as Record<string, unknown>)
    })
    client.accept()
    await waitForMessage(messages, (message) => message.type === 'ready')
    client.send(JSON.stringify({ cmd: 'start' }))
    client.send(pcm(0.5))
    client.send(JSON.stringify({ cmd: 'stop' }))
    client.send(JSON.stringify({ cmd: 'ping' }))
    await waitForMessage(messages, (message) => message.type === 'pong')
    expect(messages.at(-1)?.type).toBe('pong')

    resolveProvider?.({ transcript: 'pending', asrMs: 1 })
    await waitForMessage(messages, (message) => message.type === 'done')
    await waitOnExecutionContext(context)
    client.close()
  })

  it('runs the deploy-selected Groq adapter through the production WebSocket path', async () => {
    const context = createExecutionContext()
    let requestUrl = ''
    let requestInit: RequestInit | undefined
    const workerEnv = {
      ASR_PROVIDER: 'groq',
      DEEPGRAM_API_KEY: 'deepgram-key',
      GROQ_API_KEY: 'groq-key',
      QUOTA_HASH_SALT: 'hash-salt',
      USAGE_GUARD: {} as DurableObjectNamespace,
    } as unknown as WorkerEnv

    const response = await handleRequest(
      new Request('https://worker.test/ws/transcribe?c=sayit&v=1', { headers: { Upgrade: 'websocket' } }),
      workerEnv,
      context,
      {
        fetchImpl: async (input, init) => {
          requestUrl = String(input)
          requestInit = init
          return new Response(JSON.stringify({ text: 'groq integration' }), { status: 200 })
        },
        hash: async (kind) => `${kind}-hash`,
        charge: async () => ({ status: 'ok' as const }),
        limiter: { limit: async () => ({ success: true }) },
      },
    )

    expect(response.status).toBe(101)
    const client = response.webSocket
    if (client === null) throw new Error('WebSocket handshake did not return a client socket')

    const messages: Record<string, unknown>[] = []
    client.addEventListener('message', (event) => {
      messages.push(JSON.parse(String(event.data)) as Record<string, unknown>)
    })
    client.accept()

    client.send(JSON.stringify({ cmd: 'start', language: 'ru', client_meta: { device_id: 'device' } }))
    client.send(pcm(0.5))
    client.send(JSON.stringify({ cmd: 'stop' }))

    await waitForMessage(messages, (message) => message.type === 'ready')
    await waitForMessage(messages, (message) => message.type === 'done')
    await waitOnExecutionContext(context)

    expect(requestUrl).toBe('https://api.groq.com/openai/v1/audio/transcriptions')
    expect(new Headers(requestInit?.headers).get('Authorization')).toBe('Bearer groq-key')
    expect(requestInit?.redirect).toBe('manual')
    expect(messages.find((message) => message.type === 'final')).toMatchObject({
      asr_text: 'groq integration',
      asr_engine: 'groq',
      asr_model: 'whisper-large-v3-turbo',
    })
    client.close()
  })

  it('uses production Deepgram by default and flips to Groq with the same secrets', async () => {
    const secrets = {
      DEEPGRAM_API_KEY: 'deepgram-ws-key',
      GROQ_API_KEY: 'groq-ws-key',
      QUOTA_HASH_SALT: 'hash-salt',
    }
    const deepgramEnv = makeWorkerEnv(secrets)
    const deepgramHealth = await healthPayloadFor(deepgramEnv)
    expect(deepgramHealth).toEqual({
      status: 'ok',
      asr: true,
      asr_engine: 'deepgram',
      asr_model: 'nova-3',
      llm: false,
    })

    let deepgramUrl = ''
    let deepgramInit: RequestInit | undefined
    const deepgramRun = await openWebSocket(deepgramEnv, async (input, init) => {
      deepgramUrl = String(input)
      deepgramInit = init
      return new Response(JSON.stringify({
        results: { channels: [{ alternatives: [{ transcript: 'deepgram integration' }] }] },
      }), { status: 200 })
    })

    deepgramRun.client.send(JSON.stringify({ cmd: 'start', language: 'de' }))
    deepgramRun.client.send(pcm(0.5))
    deepgramRun.client.send(JSON.stringify({ cmd: 'stop' }))
    await waitForMessage(deepgramRun.messages, (message) => message.type === 'ready')
    await waitForMessage(deepgramRun.messages, (message) => message.type === 'done')
    await waitOnExecutionContext(deepgramRun.context)

    const deepgramEndpoint = new URL(deepgramUrl)
    expect(`${deepgramEndpoint.origin}${deepgramEndpoint.pathname}`)
      .toBe('https://api.deepgram.com/v1/listen')
    expect(deepgramEndpoint.searchParams.get('model')).toBe('nova-3')
    expect(deepgramEndpoint.searchParams.get('sample_rate')).toBe(String(SAMPLE_RATE))
    expect(deepgramEndpoint.searchParams.get('channels')).toBe(String(CHANNELS))
    expect(new Headers(deepgramInit?.headers).get('Authorization')).toBe('Token deepgram-ws-key')
    expect(deepgramRun.messages[0]).toMatchObject({ type: 'ready', asr: true })
    expect(deepgramRun.messages.find((message) => message.type === 'final')).toMatchObject({
      asr_text: 'deepgram integration',
      asr_engine: 'deepgram',
      asr_model: 'nova-3',
    })
    deepgramRun.client.close()

    const groqEnv = makeWorkerEnv({ ...secrets, ASR_PROVIDER: 'groq' })
    const groqHealth = await healthPayloadFor(groqEnv)
    expect(groqHealth).toEqual({
      status: 'ok',
      asr: true,
      asr_engine: 'groq',
      asr_model: 'whisper-large-v3-turbo',
      llm: false,
    })

    let groqUrl = ''
    let groqInit: RequestInit | undefined
    const groqRun = await openWebSocket(groqEnv, async (input, init) => {
      groqUrl = String(input)
      groqInit = init
      return new Response(JSON.stringify({ text: 'groq integration' }), { status: 200 })
    })

    groqRun.client.send(JSON.stringify({ cmd: 'start', language: 'ru' }))
    groqRun.client.send(pcm(0.5))
    groqRun.client.send(JSON.stringify({ cmd: 'stop' }))
    await waitForMessage(groqRun.messages, (message) => message.type === 'ready')
    await waitForMessage(groqRun.messages, (message) => message.type === 'done')
    await waitOnExecutionContext(groqRun.context)

    expect(groqUrl).toBe('https://api.groq.com/openai/v1/audio/transcriptions')
    expect(new Headers(groqInit?.headers).get('Authorization')).toBe('Bearer groq-ws-key')
    expect(groqRun.messages[0]).toMatchObject({ type: 'ready', asr: true })
    expect(groqRun.messages.find((message) => message.type === 'final')).toMatchObject({
      asr_text: 'groq integration',
      asr_engine: 'groq',
      asr_model: 'whisper-large-v3-turbo',
    })
    groqRun.client.close()
  })

  it('does not call a provider for /healthz or a bare websocket upgrade', async () => {
    let providerCalls = 0
    const fetchImpl: typeof fetch = async () => {
      providerCalls += 1
      return new Response('', { status: 200 })
    }
    const workerEnvValue = makeWorkerEnv({
      DEEPGRAM_API_KEY: 'deepgram-key',
      GROQ_API_KEY: 'groq-key',
      QUOTA_HASH_SALT: 'hash-salt',
    })

    const health = await handleRequest(
      new Request('https://worker.test/healthz'),
      workerEnvValue,
      createExecutionContext(),
      { fetchImpl },
    )
    expect(await health.json()).toMatchObject({ asr: true, asr_engine: 'deepgram' })

    const { client, messages, context } = await openWebSocket(workerEnvValue, fetchImpl)
    await waitForMessage(messages, (message) => message.type === 'ready')
    await waitOnExecutionContext(context)

    expect(messages[0]).toMatchObject({ type: 'ready', asr: true })
    expect(providerCalls).toBe(0)
    client.close()
  })

  it('does not call Groq upstream for a bare production websocket upgrade', async () => {
    let providerCalls = 0
    const fetchImpl: typeof fetch = async () => {
      providerCalls += 1
      return new Response('', { status: 200 })
    }
    const workerEnvValue = makeWorkerEnv({
      ASR_PROVIDER: 'groq',
      DEEPGRAM_API_KEY: 'deepgram-key',
      GROQ_API_KEY: 'groq-key',
      QUOTA_HASH_SALT: 'hash-salt',
    })

    expect(await healthPayloadFor(workerEnvValue)).toMatchObject({
      asr: true,
      asr_engine: 'groq',
      asr_model: 'whisper-large-v3-turbo',
    })

    const { client, messages, context } = await openWebSocket(workerEnvValue, fetchImpl)
    await waitForMessage(messages, (message) => message.type === 'ready')
    await waitOnExecutionContext(context)

    expect(messages[0]).toMatchObject({ type: 'ready', asr: true })
    expect(providerCalls).toBe(0)
    client.close()
  })

  it('fails a voiced Groq run closed when the quota salt is missing', async () => {
    let providerCalls = 0
    const fetchImpl: typeof fetch = async () => {
      providerCalls += 1
      return new Response('', { status: 200 })
    }
    const workerEnvValue = makeWorkerEnv({
      ASR_PROVIDER: 'groq',
      DEEPGRAM_API_KEY: 'deepgram-key',
      GROQ_API_KEY: 'groq-key',
    })

    expect(await healthPayloadFor(workerEnvValue)).toEqual({
      status: 'ok',
      asr: false,
      asr_engine: null,
      asr_model: null,
      llm: false,
    })

    const { client, messages, context } = await openWebSocket(workerEnvValue, fetchImpl)
    await waitForMessage(messages, (message) => message.type === 'ready')
    expect(messages[0]).toMatchObject({ type: 'ready', asr: false })

    client.send(JSON.stringify({ cmd: 'start', language: 'en' }))
    client.send(pcm(0.5))
    client.send(JSON.stringify({ cmd: 'stop' }))
    await waitForMessage(messages, (message) => message.type === 'done')
    await waitOnExecutionContext(context)

    expect(messages.slice(-2)).toEqual([
      {
        type: 'error',
        code: 'server_disabled',
        message: 'Server recognition is temporarily unavailable.',
      },
      { type: 'done' },
    ])
    expect(messages.filter((message) => message.type === 'final')).toHaveLength(0)
    expect(providerCalls).toBe(0)
    client.close()
  })

  it.each([
    ['blank selector', { ASR_PROVIDER: '   ' }],
    ['unknown selector', { ASR_PROVIDER: 'unknown' }],
    ['prototype constructor selector', { ASR_PROVIDER: 'constructor' }],
    ['prototype toString selector', { ASR_PROVIDER: 'toString' }],
    ['prototype __proto__ selector', { ASR_PROVIDER: '__proto__' }],
    ['missing selected key', { ASR_PROVIDER: 'groq' }],
    ['whitespace-only selected key', { ASR_PROVIDER: 'groq', GROQ_API_KEY: '   ' }],
    ['disabled server', { ASR_PROVIDER: 'groq', GROQ_API_KEY: 'groq-key', SERVER_DISABLED: 'true' }],
  ])('keeps ready and health closed for %s', async (_label, overrides) => {
    let providerCalls = 0
    const fetchImpl: typeof fetch = async () => {
      providerCalls += 1
      return new Response('', { status: 200 })
    }
    const workerEnvValue = makeWorkerEnv({
      DEEPGRAM_API_KEY: 'deepgram-key',
      GROQ_API_KEY: '',
      QUOTA_HASH_SALT: 'hash-salt',
      ...overrides,
    })

    expect(await healthPayloadFor(workerEnvValue)).toEqual({
      status: 'ok',
      asr: false,
      asr_engine: null,
      asr_model: null,
      llm: false,
    })

    const { client, messages, context } = await openWebSocket(workerEnvValue, fetchImpl)
    await waitForMessage(messages, (message) => message.type === 'ready')
    expect(messages[0]).toMatchObject({ type: 'ready', asr: false })

    client.send(JSON.stringify({ cmd: 'start', language: 'en' }))
    client.send(pcm(0.5))
    client.send(JSON.stringify({ cmd: 'stop' }))
    await waitForMessage(messages, (message) => message.type === 'done')
    await waitOnExecutionContext(context)

    expect(messages.slice(-2)).toEqual([
      {
        type: 'error',
        code: 'server_disabled',
        message: 'Server recognition is temporarily unavailable.',
      },
      { type: 'done' },
    ])
    expect(messages.filter((message) => message.type === 'final')).toHaveLength(0)
    expect(providerCalls).toBe(0)
    client.close()
  })

  it('keeps the dictation result unchanged when the background Telegram alert fails', async () => {
    let alertCalls = 0
    const alertFetch: typeof fetch = async () => {
      alertCalls += 1
      throw new Error('telegram down')
    }

    const control = await runAlertDictation(
      testConfig(),
      async () => ({ status: 'ok' as const }),
    )
    const alerted = await runAlertDictation(
      testConfig({ telegramAlert: TELEGRAM_TARGET }),
      async () => ({ status: 'ok' as const, budgetExhausted: BUDGET_EXHAUSTED }),
      alertFetch,
    )

    expect(visibleMessages(alerted)).toEqual(visibleMessages(control))
    expect(alertCalls).toBe(1)
  })

  it('sends final and done without waiting for a pending Telegram alert', async () => {
    const control = await runAlertDictation(
      testConfig(),
      async () => ({ status: 'ok' as const }),
    )

    let alertCalls = 0
    let release: (response: Response) => void = () => undefined
    const pending = new Promise<Response>((resolve) => {
      release = resolve
    })
    const alertFetch: typeof fetch = async () => {
      alertCalls += 1
      return pending
    }

    const { client, messages, context } = await openWebSocket(
      env as WorkerEnv,
      async () => new Response(''),
      {
        config: testConfig({ telegramAlert: TELEGRAM_TARGET }),
        charge: async () => ({ status: 'ok' as const, budgetExhausted: BUDGET_EXHAUSTED }),
        alertFetch,
        transcribe: async () => ({ transcript: 'alert-run', asrMs: 2 }),
      },
    )

    client.send(JSON.stringify({ cmd: 'start', language: 'de', client_meta: { device_id: 'device' } }))
    client.send(pcm(0.5))
    client.send(JSON.stringify({ cmd: 'stop' }))
    await waitForMessage(messages, (message) => message.type === 'done')

    expect(visibleMessages(messages)).toEqual(visibleMessages(control))
    expect(alertCalls).toBe(1)

    release(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    await waitOnExecutionContext(context)
    expect(alertCalls).toBe(1)
    client.close()
  })

  it('rejects a globally exhausted dictation, alerts once, and skips the provider', async () => {
    const charge = vi.fn()
      .mockImplementationOnce(async () => ({
        status: 'quota_exceeded' as const,
        reason: 'global' as const,
        budgetExhausted: BUDGET_EXHAUSTED,
      }))
      .mockImplementationOnce(async () => ({ status: 'ok' as const }))
    const transcribe = vi.fn(async () => ({ transcript: 'alert-run', asrMs: 2 }))
    const alertBodies: Array<{ chat_id: string; text: string }> = []
    let alertCalls = 0
    const alertFetch: typeof fetch = async (_input, init) => {
      alertCalls += 1
      alertBodies.push(JSON.parse(String(init?.body)) as { chat_id: string; text: string })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    const config = testConfig({ telegramAlert: TELEGRAM_TARGET })

    const rejected = await runAlertDictation(config, charge, alertFetch, transcribe)
    expect(visibleMessages(rejected)).toEqual([
      expect.objectContaining({ type: 'ready' }),
      {
        type: 'error',
        code: 'quota_exceeded',
        message: 'Free server quota is exhausted. Connect your own Deepgram key in Cloud API for higher limits.',
      },
      { type: 'done' },
    ])
    expect(transcribe).not.toHaveBeenCalled()
    expect(charge).toHaveBeenCalledTimes(1)
    expect(alertCalls).toBe(1)
    expect(alertBodies).toHaveLength(1)
    expect(alertBodies[0]?.text).toContain('Used: 240 min of 240 min')

    const accepted = await runAlertDictation(config, charge, alertFetch, transcribe)
    expect(visibleMessages(accepted)).toEqual([
      expect.objectContaining({ type: 'ready' }),
      expect.objectContaining({ type: 'asr', text: 'alert-run' }),
      expect.objectContaining({ type: 'final', llm_text: 'alert-run' }),
      { type: 'done' },
    ])
    expect(transcribe).toHaveBeenCalledTimes(1)
    expect(charge).toHaveBeenCalledTimes(2)
    expect(alertCalls).toBe(1)
    expect(alertBodies).toHaveLength(1)
  })

  it('does not call the alert fetch when both Telegram secrets are missing', async () => {
    let alertCalls = 0
    const alertFetch: typeof fetch = async () => {
      alertCalls += 1
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }

    const messages = await runAlertDictation(
      testConfig(),
      async () => ({ status: 'ok' as const, budgetExhausted: BUDGET_EXHAUSTED }),
      alertFetch,
    )

    expect(messages.find((message) => message.type === 'final')).toBeDefined()
    expect(alertCalls).toBe(0)
  })

  it('does not call the alert fetch when the budget is not exhausted', async () => {
    let alertCalls = 0
    const alertFetch: typeof fetch = async () => {
      alertCalls += 1
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }

    const messages = await runAlertDictation(
      testConfig({ telegramAlert: TELEGRAM_TARGET }),
      async () => ({ status: 'ok' as const }),
      alertFetch,
    )

    expect(messages.find((message) => message.type === 'final')).toBeDefined()
    expect(alertCalls).toBe(0)
  })
})
