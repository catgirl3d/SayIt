import { describe, expect, it, vi } from 'vitest'
import { AsrProviderError } from '../src/asr'
import { BYTES_PER_SAMPLE, CHANNELS, SAMPLE_RATE } from '../src/audio'
import {
  buildListenUrl,
  DEEPGRAM_TIMEOUT_MS,
  DeepgramClient,
  estimateHotwordTokens,
} from '../src/deepgram'

function successResponse(transcript = ' hello '): Response {
  return new Response(JSON.stringify({
    results: {
      channels: [{ alternatives: [{ transcript }] }],
    },
  }), { status: 200 })
}

function inputPcm(): Blob {
  return new Blob([new Uint8Array([0, 1, 2, 3])], { type: 'audio/raw' })
}

describe('Deepgram adapter', () => {
  it('uses the 20-second server deadline', () => {
    expect(DEEPGRAM_TIMEOUT_MS).toBe(20_000)
  })

  it('sends raw PCM with Nova-3 options and parses the transcript', async () => {
    let requestUrl = ''
    let requestInit: RequestInit | undefined
    const fetchImpl: typeof fetch = async (input, init) => {
      requestUrl = String(input)
      requestInit = init
      return successResponse()
    }
    const client = new DeepgramClient({ apiKey: '[redacted]', mipOptOut: true, fetchImpl })

    const result = await client.transcribe({ pcm: inputPcm(), language: 'de', hotwords: [] })
    const body = await (requestInit?.body as Blob).arrayBuffer()
    const url = new URL(requestUrl)

    expect(result.transcript).toBe('hello')
    expect(result.asrMs).toBeGreaterThanOrEqual(0)
    expect(requestInit?.method).toBe('POST')
    expect(requestInit?.redirect).toBe('manual')
    const requestHeaders = new Headers(requestInit?.headers)
    expect(requestHeaders.get('Authorization')).toBe('Token [redacted]')
    expect(requestHeaders.get('Content-Type')).toBe('audio/raw')
    expect(Array.from(new Uint8Array(body))).toEqual([0, 1, 2, 3])
    expect(url.searchParams.get('model')).toBe('nova-3')
    expect(url.searchParams.get('language')).toBe('de')
    expect(url.searchParams.get('encoding')).toBe(`linear${BYTES_PER_SAMPLE * 8}`)
    expect(url.searchParams.get('sample_rate')).toBe(String(SAMPLE_RATE))
    expect(url.searchParams.get('channels')).toBe(String(CHANNELS))
    expect(url.searchParams.get('redact_usage')).toBe('true')
    expect(url.searchParams.get('mip_opt_out')).toBe('true')
  })

  it('maps unsupported language values to multi and applies the keyterm budget', () => {
    const manyTerms = Array.from({ length: 600 }, (_, index) => `term-${index}`)
    const request = buildListenUrl('unknown', manyTerms, false)
    const url = new URL(request.url)

    expect(url.searchParams.get('language')).toBe('multi')
    expect(request.url.length).toBeLessThanOrEqual(8 * 1024)
    expect(estimateHotwordTokens(request.keyterms)).toBeLessThanOrEqual(500)
    expect(request.keyterms.length).toBeGreaterThan(0)
  })

  it('retries once without keyterms only for the explicit keyterm limit error', async () => {
    const calls: string[] = []
    const fetchImpl: typeof fetch = async (input) => {
      calls.push(String(input))
      if (calls.length === 1) {
        return new Response(JSON.stringify({ err_msg: 'Keyterm limit exceeded for this request' }), { status: 400 })
      }
      return successResponse('retried')
    }
    const client = new DeepgramClient({ apiKey: 'test-key', mipOptOut: false, fetchImpl })

    const result = await client.transcribe({
      pcm: inputPcm(),
      language: 'en',
      hotwords: ['SayIt', 'Deepgram'],
    })

    expect(result.transcript).toBe('retried')
    expect(calls).toHaveLength(2)
    expect(new URL(calls[0]).searchParams.getAll('keyterm')).toEqual(['SayIt', 'Deepgram'])
    expect(new URL(calls[1]).searchParams.getAll('keyterm')).toEqual([])
  })

  it('keeps the keyterm retry error mapping when the retry receives a 429', async () => {
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls += 1
      if (calls === 1) {
        return new Response(JSON.stringify({ err_msg: 'keyterm limit exceeded' }), { status: 400 })
      }
      return new Response('', { status: 429 })
    }
    const client = new DeepgramClient({ apiKey: 'test-key', mipOptOut: false, fetchImpl })

    await expect(client.transcribe({ pcm: inputPcm(), language: 'en', hotwords: ['term'] }))
      .rejects.toMatchObject({ kind: 'rate_limit', status: 429 })
    expect(calls).toBe(2)
  })

  it('retries when a keyterm error body is exactly 16 KiB', async () => {
    let calls = 0
    const base = JSON.stringify({ err_msg: 'keyterm limit exceeded' })
    const body = base + ' '.repeat(16 * 1024 - new TextEncoder().encode(base).byteLength)
    expect(new TextEncoder().encode(body).byteLength).toBe(16 * 1024)
    const fetchImpl: typeof fetch = async () => {
      calls += 1
      return calls === 1
        ? new Response(body, { status: 400 })
        : successResponse('boundary retry')
    }
    const client = new DeepgramClient({ apiKey: 'test-key', mipOptOut: false, fetchImpl })

    await expect(client.transcribe({ pcm: inputPcm(), language: 'en', hotwords: ['term'] }))
      .resolves.toMatchObject({ transcript: 'boundary retry' })
    expect(calls).toBe(2)
  })

  it('maps a timeout while reading a response body to the timeout error', async () => {
    const fetchImpl: typeof fetch = async () => new Response(
      new ReadableStream<Uint8Array>({}),
      { status: 200 },
    )
    const client = new DeepgramClient({ apiKey: 'test-key', mipOptOut: false, fetchImpl, timeoutMs: 5 })

    await expect(client.transcribe({ pcm: inputPcm(), language: 'en', hotwords: [] }))
      .rejects.toMatchObject({ kind: 'timeout' })
  })

  it('maps a parent abort while reading a response body to the aborted error', async () => {
    const controller = new AbortController()
    const fetchImpl: typeof fetch = async () => new Response(
      new ReadableStream<Uint8Array>({}),
      { status: 200 },
    )
    const client = new DeepgramClient({ apiKey: 'test-key', mipOptOut: false, fetchImpl })

    const promise = client.transcribe({
      pcm: inputPcm(),
      language: 'en',
      hotwords: [],
      signal: controller.signal,
    })
    controller.abort()

    await expect(promise).rejects.toMatchObject({ kind: 'aborted' })
  })

  it('does not retry a truncated keyterm error body', async () => {
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls += 1
      return new Response(JSON.stringify({ err_msg: `keyterm limit exceeded ${'x'.repeat(20_000)}` }), { status: 400 })
    }
    const client = new DeepgramClient({ apiKey: 'test-key', mipOptOut: false, fetchImpl })

    await expect(client.transcribe({ pcm: inputPcm(), language: 'en', hotwords: ['term'] }))
      .rejects.toMatchObject({ kind: 'unavailable', status: 400 })
    expect(calls).toBe(1)
  })

  it('does not wait for a stuck stream cancel after an oversized error body', async () => {
    const base = JSON.stringify({ err_msg: 'keyterm limit exceeded' })
    const body = base + ' '.repeat(16 * 1024 - new TextEncoder().encode(base).byteLength) + 'x'
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls += 1
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body))
        },
        cancel() {
          return new Promise<void>(() => undefined)
        },
      }), { status: 400 })
    }
    const client = new DeepgramClient({ apiKey: 'test-key', mipOptOut: false, fetchImpl })

    await expect(client.transcribe({ pcm: inputPcm(), language: 'en', hotwords: ['term'] }))
      .rejects.toMatchObject({ kind: 'unavailable', status: 400 })
    expect(calls).toBe(1)
  })

  it.each([
    [429, 'rate_limit'],
    [503, 'unavailable'],
    [301, 'unavailable'],
    [302, 'unavailable'],
    [307, 'unavailable'],
    [308, 'unavailable'],
  ] as const)('maps provider status %s without retry or redirect following', async (status, kind) => {
    let calls = 0
    let redirect: RequestInit['redirect']
    const fetchImpl: typeof fetch = async (_input, init) => {
      calls += 1
      redirect = init?.redirect
      return new Response('', { status })
    }
    const client = new DeepgramClient({ apiKey: 'test-key', mipOptOut: false, fetchImpl })

    await expect(client.transcribe({ pcm: inputPcm(), language: 'en', hotwords: ['term'] }))
      .rejects.toMatchObject({ kind, status })
    expect(calls).toBe(1)
    expect(redirect).toBe('manual')
  })

  it.each([401, 403])('maps provider status %s to config without retry', async (status) => {
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls += 1
      return new Response('', { status })
    }
    const client = new DeepgramClient({ apiKey: 'test-key', mipOptOut: false, fetchImpl })

    await expect(client.transcribe({ pcm: inputPcm(), language: 'en', hotwords: ['term'] }))
      .rejects.toMatchObject({ kind: 'config', status })
    expect(calls).toBe(1)
  })

  it('maps a regular 400 with hotwords to unavailable without retry', async () => {
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls += 1
      return new Response(JSON.stringify({ err_msg: 'invalid audio options' }), { status: 400 })
    }
    const client = new DeepgramClient({ apiKey: 'test-key', mipOptOut: false, fetchImpl })

    await expect(client.transcribe({ pcm: inputPcm(), language: 'en', hotwords: ['term'] }))
      .rejects.toMatchObject({ kind: 'unavailable', status: 400 })
    expect(calls).toBe(1)
  })

  it('maps malformed success JSON to parse without retry', async () => {
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls += 1
      return new Response('{not-json', { status: 200 })
    }
    const client = new DeepgramClient({ apiKey: 'test-key', mipOptOut: false, fetchImpl })

    await expect(client.transcribe({ pcm: inputPcm(), language: 'en', hotwords: [] }))
      .rejects.toMatchObject({ kind: 'parse' })
    expect(calls).toBe(1)
  })

  it('maps a success response without a transcript to parse', async () => {
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls += 1
      return new Response(JSON.stringify({ results: { channels: [{ alternatives: [{}] }] } }), { status: 200 })
    }
    const client = new DeepgramClient({ apiKey: 'test-key', mipOptOut: false, fetchImpl })

    await expect(client.transcribe({ pcm: inputPcm(), language: 'en', hotwords: [] }))
      .rejects.toMatchObject({ kind: 'parse' })
    expect(calls).toBe(1)
  })

  it('maps a timed-out provider fetch and rejects missing credentials', async () => {
    const timeoutClient = new DeepgramClient({
      apiKey: 'test-key',
      mipOptOut: false,
      fetchImpl: async () => { throw new Error('request timed out') },
    })
    await expect(timeoutClient.transcribe({ pcm: inputPcm(), language: 'en', hotwords: [] }))
      .rejects.toMatchObject({ kind: 'timeout' })

    const missingKeyClient = new DeepgramClient({ apiKey: ' ', mipOptOut: false })
    await expect(missingKeyClient.transcribe({ pcm: inputPcm(), language: 'en', hotwords: [] }))
      .rejects.toBeInstanceOf(AsrProviderError)
  })

  it('calls the environment fetch with its global receiver', async () => {
    let calls = 0
    vi.stubGlobal('fetch', function (this: typeof globalThis) {
      if (this !== globalThis) throw new TypeError('Illegal invocation')
      calls += 1
      return Promise.resolve(successResponse())
    })

    try {
      const client = new DeepgramClient({ apiKey: 'test-key', mipOptOut: false })
      await expect(client.transcribe({ pcm: inputPcm(), language: 'en', hotwords: [] }))
        .resolves.toMatchObject({ transcript: 'hello' })
      expect(calls).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
