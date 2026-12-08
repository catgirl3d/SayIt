import { describe, expect, it } from 'vitest'
import { SUPPORTED_ASR_LANGUAGES } from '../src/asr'
import { parseConfig, type WorkerEnv } from '../src/config'
import { mapLanguage } from '../src/deepgram'
import { normalizeGroqLanguage } from '../src/groq'
import {
  ASR_PROVIDER_IDS,
  DEFAULT_ASR_PROVIDER,
  getAsrProviderDefinition,
  resolveAsrProviderId,
} from '../src/providers'

function configEnv(values: Record<string, unknown> = {}): WorkerEnv {
  return {
    ...values,
    USAGE_GUARD: {} as DurableObjectNamespace,
  } as unknown as WorkerEnv
}

const BOTH_KEYS = {
  DEEPGRAM_API_KEY: 'deepgram-key',
  GROQ_API_KEY: 'groq-key',
  QUOTA_HASH_SALT: 'hash-salt',
}

function deepgramSuccess(transcript = 'deepgram result'): Response {
  return new Response(JSON.stringify({
    results: { channels: [{ alternatives: [{ transcript }] }] },
  }), { status: 200 })
}

function groqSuccess(text = 'groq result'): Response {
  return new Response(JSON.stringify({ text }), { status: 200 })
}

describe('ASR provider registry', () => {
  it('defines the fixed deploy-time mapping in one place', () => {
    expect(DEFAULT_ASR_PROVIDER).toBe('deepgram')
    expect(ASR_PROVIDER_IDS).toEqual(['deepgram', 'groq'])
    expect(getAsrProviderDefinition('deepgram')).toMatchObject({
      id: 'deepgram',
      label: 'Deepgram',
      engine: 'deepgram',
      model: 'nova-3',
      keyBinding: 'DEEPGRAM_API_KEY',
    })
    expect(getAsrProviderDefinition('groq')).toMatchObject({
      id: 'groq',
      label: 'Groq',
      engine: 'groq',
      model: 'whisper-large-v3-turbo',
      keyBinding: 'GROQ_API_KEY',
    })
  })

  it('returns null for unknown selectors and only defaults when the variable is absent', () => {
    expect(resolveAsrProviderId(undefined)).toBe('deepgram')
    expect(resolveAsrProviderId('deepgram')).toBe('deepgram')
    expect(resolveAsrProviderId('groq')).toBe('groq')
    for (const value of ['', '  ', 'unknown', 'DEEPGRAM', 42, null]) {
      expect(resolveAsrProviderId(value)).toBeNull()
    }
    expect(getAsrProviderDefinition('unknown')).toBeNull()
    expect(getAsrProviderDefinition(null)).toBeNull()
  })

  it('does not resolve inherited object properties as provider definitions', () => {
    for (const selector of ['constructor', 'toString', '__proto__']) {
      expect(resolveAsrProviderId(selector)).toBeNull()
      expect(getAsrProviderDefinition(selector)).toBeNull()
    }
  })

  it('keeps one supported-language set shared by both adapters', () => {
    expect(SUPPORTED_ASR_LANGUAGES).toEqual(['ru', 'uk', 'en', 'de', 'zh'])
    for (const language of SUPPORTED_ASR_LANGUAGES) {
      expect(mapLanguage(language)).toBe(language)
      expect(normalizeGroqLanguage(language)).toBe(language)
    }
    expect(mapLanguage('fr')).toBe('multi')
    expect(normalizeGroqLanguage('fr')).toBeNull()
  })

  it('creates Deepgram from the production factory with the selected Deepgram key', async () => {
    const config = parseConfig(configEnv(BOTH_KEYS))
    const definition = getAsrProviderDefinition(config.asrProviderId)
    if (!definition) throw new Error('Deepgram definition is missing')

    let requestUrl = ''
    let requestInit: RequestInit | undefined
    const fetchImpl: typeof fetch = async (input, init) => {
      requestUrl = String(input)
      requestInit = init
      return deepgramSuccess()
    }
    const provider = definition.create({
      apiKey: config.asrApiKey,
      mipOptOut: config.deepgramMipOptOut,
      fetchImpl,
    })

    await expect(provider.transcribe({
      pcm: new Blob([new Uint8Array([0, 1])]),
      language: 'en',
      hotwords: [],
      signal: new AbortController().signal,
    })).resolves.toMatchObject({ transcript: 'deepgram result' })

    expect(new URL(requestUrl).searchParams.get('model')).toBe(definition.model)
    expect(new Headers(requestInit?.headers).get('Authorization')).toBe('Token deepgram-key')
  })

  it('creates Groq from the production factory with the selected Groq key', async () => {
    const config = parseConfig(configEnv({ ...BOTH_KEYS, ASR_PROVIDER: 'groq' }))
    const definition = getAsrProviderDefinition(config.asrProviderId)
    if (!definition) throw new Error('Groq definition is missing')

    let requestUrl = ''
    let requestInit: RequestInit | undefined
    const fetchImpl: typeof fetch = async (input, init) => {
      requestUrl = String(input)
      requestInit = init
      return groqSuccess()
    }
    const provider = definition.create({
      apiKey: config.asrApiKey,
      mipOptOut: config.deepgramMipOptOut,
      fetchImpl,
    })

    await expect(provider.transcribe({
      pcm: new Blob([new Uint8Array([0, 1])]),
      language: 'ru',
      hotwords: [],
      signal: new AbortController().signal,
    })).resolves.toMatchObject({ transcript: 'groq result' })

    expect(requestUrl).toBe('https://api.groq.com/openai/v1/audio/transcriptions')
    expect(new Headers(requestInit?.headers).get('Authorization')).toBe('Bearer groq-key')

    const init = requestInit
    if (!init) throw new Error('Groq fetch was not called with an init')
    const form = await new Request(requestUrl, init).formData()
    expect(form.get('model')).toBe(definition.model)
  })

  it('flips back to Deepgram with the same installed secrets', async () => {
    const groqConfig = parseConfig(configEnv({ ...BOTH_KEYS, ASR_PROVIDER: 'groq' }))
    expect(groqConfig.asrApiKey).toBe('groq-key')

    const deepgramConfig = parseConfig(configEnv({ ...BOTH_KEYS, ASR_PROVIDER: 'deepgram' }))
    const definition = getAsrProviderDefinition(deepgramConfig.asrProviderId)
    if (!definition) throw new Error('Deepgram definition is missing')

    let authorization = ''
    const provider = definition.create({
      apiKey: deepgramConfig.asrApiKey,
      mipOptOut: false,
      fetchImpl: async (_input, init) => {
        authorization = new Headers(init?.headers).get('Authorization') ?? ''
        return deepgramSuccess()
      },
    })

    await provider.transcribe({
      pcm: new Blob([new Uint8Array([0, 1])]),
      language: 'en',
      hotwords: [],
      signal: new AbortController().signal,
    })
    expect(authorization).toBe('Token deepgram-key')
  })
})
