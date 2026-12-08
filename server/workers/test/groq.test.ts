import { describe, expect, it, vi } from 'vitest'
import {
  MAX_PROVIDER_RESPONSE_BYTES,
  SUPPORTED_ASR_LANGUAGES,
  type AsrProviderError,
} from '../src/asr'
import { BYTES_PER_SAMPLE, CHANNELS, SAMPLE_RATE } from '../src/audio'
import {
  GROQ_CHINESE_PUNCTUATION_PROMPT,
  GROQ_MODEL,
  GROQ_URL,
  GroqClient,
  normalizeGroqLanguage,
  pcmToWav,
} from '../src/groq'

const signal = (): AbortSignal => new AbortController().signal

function tinyPcm(): Blob {
  return new Blob([new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7])], { type: 'audio/raw' })
}

function success(text: string): Response {
  return new Response(JSON.stringify({ text }), { status: 200 })
}

function capturedFetch(response: () => Response): {
  fetchImpl: typeof fetch
  url: () => string
  init: () => RequestInit | undefined
  calls: () => number
} {
  let requestUrl = ''
  let requestInit: RequestInit | undefined
  let callCount = 0
  const fetchImpl: typeof fetch = async (input, init) => {
    callCount += 1
    requestUrl = String(input)
    requestInit = init
    return response()
  }
  return {
    fetchImpl,
    url: () => requestUrl,
    init: () => requestInit,
    calls: () => callCount,
  }
}

async function formFromCaptured(captured: ReturnType<typeof capturedFetch>): Promise<FormData> {
  const init = captured.init()
  if (!init) throw new Error('Groq fetch was not called with an init')
  return new Request(captured.url(), init).formData()
}

async function formValues(form: FormData): Promise<string[]> {
  const values: string[] = []
  form.forEach((value) => {
    values.push(typeof value === 'string' ? value : value.name)
  })
  return values
}

function formKeys(form: FormData): string[] {
  const keys: string[] = []
  form.forEach((_value, key) => {
    keys.push(key)
  })
  return keys
}

describe('Groq adapter', () => {
  it('sends a fixed multipart transcription request without a manual content type', async () => {
    const captured = capturedFetch(() => success(' hello '))
    const client = new GroqClient({ apiKey: 'groq-test-key', fetchImpl: captured.fetchImpl })

    const result = await client.transcribe({
      pcm: tinyPcm(),
      language: 'zh',
      hotwords: ['sentinel-hotword-must-not-leak'],
      signal: signal(),
    })

    expect(result).toMatchObject({ transcript: 'hello' })
    expect(result.asrMs).toBeGreaterThanOrEqual(0)
    expect(captured.url()).toBe(GROQ_URL)
    expect(captured.calls()).toBe(1)

    const init = captured.init()
    if (!init) throw new Error('Groq fetch was not called with an init')
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('manual')
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer groq-test-key')
    expect(new Headers(init.headers).get('Content-Type')).toBeNull()
    expect(init.body).toBeInstanceOf(FormData)

    const request = new Request(captured.url(), init)
    expect(request.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=.+/)

    const serializedBytes = await new Request(captured.url(), init).arrayBuffer()
    const serialized = new TextDecoder().decode(serializedBytes)
    expect(serialized).toContain('Content-Disposition: form-data; name="file"; filename="audio.wav"')
    expect(serialized).toContain('Content-Type: audio/wav')

    const form = await request.formData()
    expect(form.get('model')).toBe(GROQ_MODEL)
    expect(form.get('response_format')).toBe('json')
    expect(form.get('language')).toBe('zh')
    expect(form.get('prompt')).toBe(GROQ_CHINESE_PUNCTUATION_PROMPT)

    const file = form.get('file')
    if (!(file instanceof File)) throw new Error('Groq form file part is missing')
    expect(file.name).toBe('audio.wav')
    expect(file.type).toBe('audio/wav')

    const keys = formKeys(form)
    expect(keys.sort()).toEqual(['file', 'language', 'model', 'prompt', 'response_format'])
    expect(keys).not.toContain('hotwords')
    expect(keys).not.toContain('keyterm')
    expect(await formValues(form)).not.toContain('sentinel-hotword-must-not-leak')
  })

  it('sends the file as a canonical WAV containing the unchanged PCM bytes', async () => {
    const payload = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7])
    const captured = capturedFetch(() => success('wav'))
    const client = new GroqClient({ apiKey: 'groq-test-key', fetchImpl: captured.fetchImpl })

    await client.transcribe({
      pcm: new Blob([payload], { type: 'audio/raw' }),
      language: null,
      hotwords: [],
      signal: signal(),
    })

    const form = await formFromCaptured(captured)
    const file = form.get('file')
    if (!(file instanceof File)) throw new Error('Groq form file part is missing')
    const bytes = new Uint8Array(await file.arrayBuffer())

    expect(bytes).toHaveLength(44 + payload.byteLength)
    expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe('RIFF')
    const view = new DataView(bytes.buffer)
    expect(view.getUint32(4, true)).toBe(36 + payload.byteLength)
    expect(new TextDecoder().decode(bytes.slice(8, 12))).toBe('WAVE')
    expect(new TextDecoder().decode(bytes.slice(12, 16))).toBe('fmt ')
    expect(view.getUint32(16, true)).toBe(16)
    expect(view.getUint16(20, true)).toBe(1)
    expect(view.getUint16(22, true)).toBe(CHANNELS)
    expect(view.getUint32(24, true)).toBe(SAMPLE_RATE)
    expect(view.getUint32(28, true)).toBe(SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE)
    expect(view.getUint16(32, true)).toBe(CHANNELS * BYTES_PER_SAMPLE)
    expect(view.getUint16(34, true)).toBe(BYTES_PER_SAMPLE * 8)
    expect(new TextDecoder().decode(bytes.slice(36, 40))).toBe('data')
    expect(view.getUint32(40, true)).toBe(payload.byteLength)
    expect(bytes.slice(44)).toEqual(payload)
  })

  it('builds the WAV header directly from the PCM Blob size', async () => {
    const payload = new Uint8Array([10, 20, 30, 40])
    const wav = pcmToWav(new Blob([payload], { type: 'audio/raw' }))
    const bytes = new Uint8Array(await wav.arrayBuffer())
    const view = new DataView(bytes.buffer)

    expect(wav.type).toBe('audio/wav')
    expect(bytes).toHaveLength(48)
    expect(view.getUint32(4, true)).toBe(36 + payload.byteLength)
    expect(view.getUint16(20, true)).toBe(1)
    expect(view.getUint16(22, true)).toBe(CHANNELS)
    expect(view.getUint32(24, true)).toBe(SAMPLE_RATE)
    expect(view.getUint32(28, true)).toBe(SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE)
    expect(view.getUint16(32, true)).toBe(CHANNELS * BYTES_PER_SAMPLE)
    expect(view.getUint16(34, true)).toBe(BYTES_PER_SAMPLE * 8)
    expect(view.getUint32(40, true)).toBe(payload.byteLength)
    expect(bytes.slice(44)).toEqual(payload)
  })

  it.each(SUPPORTED_ASR_LANGUAGES)('sends explicit supported language %s', async (language) => {
    const captured = capturedFetch(() => success('language'))
    const client = new GroqClient({ apiKey: 'groq-test-key', fetchImpl: captured.fetchImpl })

    await client.transcribe({ pcm: tinyPcm(), language, hotwords: [], signal: signal() })

    const form = await formFromCaptured(captured)
    expect(form.get('language')).toBe(language)
    expect(form.has('prompt')).toBe(language === 'zh')
  })

  it.each(['auto', 'multi', 'fr', '', null])('omits unsupported or automatic language %s', async (language) => {
    const captured = capturedFetch(() => success('language'))
    const client = new GroqClient({ apiKey: 'groq-test-key', fetchImpl: captured.fetchImpl })

    await client.transcribe({ pcm: tinyPcm(), language, hotwords: [], signal: signal() })

    const form = await formFromCaptured(captured)
    expect(form.has('language')).toBe(false)
    expect(form.has('prompt')).toBe(false)
    expect(normalizeGroqLanguage(language)).toBeNull()
  })

  it('normalizes language casing and whitespace without inventing unsupported codes', () => {
    expect(normalizeGroqLanguage(' RU ')).toBe('ru')
    expect(normalizeGroqLanguage('zh')).toBe('zh')
    expect(normalizeGroqLanguage('multi')).toBeNull()
    expect(normalizeGroqLanguage(undefined)).toBeNull()
  })

  it('accepts a successful empty text as a valid result', async () => {
    for (const text of ['', '   ']) {
      const captured = capturedFetch(() => success(text))
      const client = new GroqClient({ apiKey: 'groq-test-key', fetchImpl: captured.fetchImpl })

      await expect(client.transcribe({ pcm: tinyPcm(), language: 'en', hotwords: [], signal: signal() }))
        .resolves.toMatchObject({ transcript: '' })
      expect(captured.calls()).toBe(1)
    }
  })

  it.each([
    ['{not-json', 'parse'],
    [JSON.stringify({}), 'parse'],
    [JSON.stringify({ text: 5 }), 'parse'],
    [JSON.stringify({ text: null }), 'parse'],
    [JSON.stringify(['text']), 'parse'],
  ] as const)('maps malformed success payload %s to %s', async (body, kind) => {
    const captured = capturedFetch(() => new Response(body, { status: 200 }))
    const client = new GroqClient({ apiKey: 'groq-test-key', fetchImpl: captured.fetchImpl })

    await expect(client.transcribe({ pcm: tinyPcm(), language: 'en', hotwords: [], signal: signal() }))
      .rejects.toMatchObject({ kind })
    expect(captured.calls()).toBe(1)
  })

  it.each([
    [401, 'config'],
    [403, 'config'],
    [429, 'rate_limit'],
    [400, 'unavailable'],
    [500, 'unavailable'],
    [503, 'unavailable'],
    [301, 'unavailable'],
    [302, 'unavailable'],
  ] as const)('maps provider status %s to %s without retry or redirect following', async (status, kind) => {
    const captured = capturedFetch(() => new Response('sentinel-provider-body', { status }))
    const client = new GroqClient({ apiKey: 'groq-test-key', fetchImpl: captured.fetchImpl })

    await expect(client.transcribe({
      pcm: tinyPcm(),
      language: 'en',
      hotwords: ['sentinel-hotword'],
      signal: signal(),
    })).rejects.toMatchObject({ kind, status })
    expect(captured.calls()).toBe(1)
    expect(captured.init()?.redirect).toBe('manual')
  })

  it('does not read or expose the provider error body or hotwords', async () => {
    const sentinelBody = 'SENTINEL-PROVIDER-BODY'
    const sentinelHotword = 'SENTINEL-HOTWORD'
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    try {
      const captured = capturedFetch(() => new Response(sentinelBody, { status: 400 }))
      const client = new GroqClient({ apiKey: 'groq-test-key', fetchImpl: captured.fetchImpl })

      let thrown: AsrProviderError | null = null
      try {
        await client.transcribe({
          pcm: tinyPcm(),
          language: 'en',
          hotwords: [sentinelHotword],
          signal: signal(),
        })
      } catch (error) {
        thrown = error as AsrProviderError
      }

      expect(thrown).toMatchObject({ kind: 'unavailable', status: 400 })
      expect(String(thrown?.message)).not.toContain(sentinelBody)
      expect(String(thrown?.message)).not.toContain(sentinelHotword)
      expect(JSON.stringify(thrown)).not.toContain(sentinelBody)
      expect(JSON.stringify(thrown)).not.toContain(sentinelHotword)

      for (const spy of [logSpy, warnSpy, errorSpy]) {
        for (const call of spy.mock.calls) {
          expect(JSON.stringify(call)).not.toContain(sentinelBody)
          expect(JSON.stringify(call)).not.toContain(sentinelHotword)
        }
      }
      expect(logSpy).not.toHaveBeenCalled()
      expect(warnSpy).not.toHaveBeenCalled()
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      logSpy.mockRestore()
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it.each([
    [401, 'config'],
    [403, 'config'],
    [429, 'rate_limit'],
  ] as const)(
    'does not read or log a sentinel provider body for status %s',
    async (status, kind) => {
      const sentinelBody = `SENTINEL-BODY-${status}`
      const sentinelHotword = `SENTINEL-HOTWORD-${status}`
      const response = new Response(sentinelBody, { status })
      const captured = capturedFetch(() => response)
      const client = new GroqClient({ apiKey: 'groq-test-key', fetchImpl: captured.fetchImpl })
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

      try {
        let thrown: AsrProviderError | null = null
        try {
          await client.transcribe({
            pcm: tinyPcm(),
            language: 'en',
            hotwords: [sentinelHotword],
            signal: signal(),
          })
        } catch (error) {
          thrown = error as AsrProviderError
        }

        expect(thrown).toMatchObject({ kind, status })
        expect(response.bodyUsed).toBe(false)
        expect(String(thrown?.message)).not.toContain(sentinelBody)
        expect(String(thrown?.message)).not.toContain(sentinelHotword)
        expect(JSON.stringify(thrown)).not.toContain(sentinelBody)
        expect(JSON.stringify(thrown)).not.toContain(sentinelHotword)

        for (const spy of [logSpy, warnSpy, errorSpy]) {
          for (const call of spy.mock.calls) {
            expect(JSON.stringify(call)).not.toContain(sentinelBody)
            expect(JSON.stringify(call)).not.toContain(sentinelHotword)
          }
        }
        expect(logSpy).not.toHaveBeenCalled()
        expect(warnSpy).not.toHaveBeenCalled()
        expect(errorSpy).not.toHaveBeenCalled()
      } finally {
        logSpy.mockRestore()
        warnSpy.mockRestore()
        errorSpy.mockRestore()
      }
    },
  )

  it('rejects an oversized success body as parse', async () => {
    const captured = capturedFetch(() => new Response(
      'x'.repeat(MAX_PROVIDER_RESPONSE_BYTES + 1),
      { status: 200 },
    ))
    const client = new GroqClient({ apiKey: 'groq-test-key', fetchImpl: captured.fetchImpl })

    await expect(client.transcribe({ pcm: tinyPcm(), language: 'en', hotwords: [], signal: signal() }))
      .rejects.toMatchObject({ kind: 'parse' })
    expect(captured.calls()).toBe(1)
  })

  it('maps a stalled success body to the shared deadline', async () => {
    const captured = capturedFetch(() => new Response(
      new ReadableStream<Uint8Array>({}),
      { status: 200 },
    ))
    const client = new GroqClient({ apiKey: 'groq-test-key', fetchImpl: captured.fetchImpl, timeoutMs: 5 })

    await expect(client.transcribe({ pcm: tinyPcm(), language: 'en', hotwords: [], signal: signal() }))
      .rejects.toMatchObject({ kind: 'timeout' })
    expect(captured.calls()).toBe(1)
  })

  it('reports parent aborts as aborted without a provider terminal error', async () => {
    const controller = new AbortController()
    const fetchImpl: typeof fetch = async () => new Response(
      new ReadableStream<Uint8Array>({}),
      { status: 200 },
    )
    const client = new GroqClient({ apiKey: 'groq-test-key', fetchImpl })

    const promise = client.transcribe({
      pcm: tinyPcm(),
      language: 'en',
      hotwords: [],
      signal: controller.signal,
    })
    controller.abort()

    await expect(promise).rejects.toMatchObject({ kind: 'aborted' })
  })

  it('maps an abort during fetch before headers to aborted, not unavailable', async () => {
    const controller = new AbortController()
    const fetchImpl: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      const onAbort = (): void => reject(init?.signal?.reason ?? new DOMException('aborted', 'AbortError'))
      if (init?.signal?.aborted) {
        onAbort()
      } else {
        init?.signal?.addEventListener('abort', onAbort, { once: true })
      }
    })
    const client = new GroqClient({ apiKey: 'groq-test-key', fetchImpl })

    const promise = client.transcribe({
      pcm: tinyPcm(),
      language: 'en',
      hotwords: [],
      signal: controller.signal,
    })
    controller.abort()

    await expect(promise).rejects.toMatchObject({ kind: 'aborted' })
  })

  it('maps a deadline during fetch before headers to timeout, not unavailable', async () => {
    const fetchImpl: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      const onAbort = (): void => reject(init?.signal?.reason ?? new DOMException('timed out', 'TimeoutError'))
      if (init?.signal?.aborted) {
        onAbort()
      } else {
        init?.signal?.addEventListener('abort', onAbort, { once: true })
      }
    })
    const client = new GroqClient({ apiKey: 'groq-test-key', fetchImpl, timeoutMs: 5 })

    await expect(client.transcribe({
      pcm: tinyPcm(),
      language: 'en',
      hotwords: [],
      signal: signal(),
    })).rejects.toMatchObject({ kind: 'timeout' })
  })

  it('rejects a missing key as config before calling fetch', async () => {
    const captured = capturedFetch(() => success('unexpected'))
    const client = new GroqClient({ apiKey: '   ', fetchImpl: captured.fetchImpl })

    await expect(client.transcribe({ pcm: tinyPcm(), language: 'en', hotwords: [], signal: signal() }))
      .rejects.toMatchObject({ kind: 'config' })
    expect(captured.calls()).toBe(0)
  })

  it('calls the environment fetch with its global receiver and no redirect following', async () => {
    let calls = 0
    vi.stubGlobal('fetch', function (this: typeof globalThis, _input: RequestInfo | URL, init?: RequestInit) {
      if (this !== globalThis) throw new TypeError('Illegal invocation')
      calls += 1
      expect(init?.redirect).toBe('manual')
      return Promise.resolve(success('hello'))
    })

    try {
      const client = new GroqClient({ apiKey: 'groq-test-key' })
      await expect(client.transcribe({ pcm: tinyPcm(), language: 'en', hotwords: [], signal: signal() }))
        .resolves.toMatchObject({ transcript: 'hello' })
      expect(calls).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
