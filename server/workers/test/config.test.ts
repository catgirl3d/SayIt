import { describe, expect, it } from 'vitest'
import { getConfig, parseConfig, type WorkerEnv } from '../src/config'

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

describe('worker configuration', () => {
  it('uses the locked quota defaults and rejects an invalid notice', () => {
    expect(parseConfig(configEnv({ NOTICE_JSON: '{bad' }))).toMatchObject({
      deviceSeconds: 1200,
      ipSeconds: 3600,
      globalSeconds: 36000,
      serverDisabled: false,
      deepgramMipOptOut: false,
      asrProviderId: 'deepgram',
      asrEngine: 'deepgram',
      asrModel: 'nova-3',
      asrApiKey: '',
      asrReady: false,
      notice: null,
    })
  })

  it('parses string environment values and caches one config per environment object', () => {
    const environment = configEnv({
      DEEPGRAM_API_KEY: ' provider-key ',
      QUOTA_HASH_SALT: 'hash-salt',
      QUOTA_DEVICE_SECONDS: '10',
      QUOTA_IP_SECONDS: '20',
      QUOTA_GLOBAL_SECONDS: '30',
      SERVER_DISABLED: 'true',
      DEEPGRAM_MIP_OPT_OUT: '1',
      NOTICE_JSON: { id: 'notice', title: 'Title', level: 'warning' },
    })

    expect(parseConfig(environment)).toMatchObject({
      asrProviderId: 'deepgram',
      asrEngine: 'deepgram',
      asrModel: 'nova-3',
      asrApiKey: 'provider-key',
      quotaHashSalt: 'hash-salt',
      deviceSeconds: 10,
      ipSeconds: 20,
      globalSeconds: 30,
      serverDisabled: true,
      deepgramMipOptOut: true,
      asrReady: true,
    })

    const first = getConfig(environment)
    environment.SERVER_DISABLED = false
    expect(getConfig(environment)).toBe(first)
    expect(getConfig(environment).serverDisabled).toBe(true)
  })

  it('keeps Deepgram as the default when ASR_PROVIDER is absent', () => {
    const config = parseConfig(configEnv(BOTH_KEYS))
    expect(config).toMatchObject({
      asrProviderId: 'deepgram',
      asrEngine: 'deepgram',
      asrModel: 'nova-3',
      asrApiKey: 'deepgram-key',
      asrReady: true,
    })
  })

  it('selects Deepgram explicitly from the Deepgram key', () => {
    expect(parseConfig(configEnv({ ...BOTH_KEYS, ASR_PROVIDER: 'deepgram' }))).toMatchObject({
      asrProviderId: 'deepgram',
      asrEngine: 'deepgram',
      asrModel: 'nova-3',
      asrApiKey: 'deepgram-key',
      asrReady: true,
    })
  })

  it('selects Groq explicitly from the Groq key and fixed model', () => {
    expect(parseConfig(configEnv({ ...BOTH_KEYS, ASR_PROVIDER: 'groq' }))).toMatchObject({
      asrProviderId: 'groq',
      asrEngine: 'groq',
      asrModel: 'whisper-large-v3-turbo',
      asrApiKey: 'groq-key',
      asrReady: true,
    })
  })

  it('flips back to Deepgram with the same installed secrets', () => {
    const groq = parseConfig(configEnv({ ...BOTH_KEYS, ASR_PROVIDER: 'groq' }))
    const deepgram = parseConfig(configEnv({ ...BOTH_KEYS, ASR_PROVIDER: 'deepgram' }))
    expect(groq.asrApiKey).toBe('groq-key')
    expect(deepgram).toMatchObject({
      asrProviderId: 'deepgram',
      asrApiKey: 'deepgram-key',
      asrEngine: 'deepgram',
      asrModel: 'nova-3',
    })
  })

  it('trims surrounding selector whitespace while keeping exact-case matching', () => {
    expect(parseConfig(configEnv({ ...BOTH_KEYS, ASR_PROVIDER: ' groq ' }))).toMatchObject({
      asrProviderId: 'groq',
      asrEngine: 'groq',
      asrModel: 'whisper-large-v3-turbo',
      asrApiKey: 'groq-key',
      asrReady: true,
    })
    expect(parseConfig(configEnv({ ...BOTH_KEYS, ASR_PROVIDER: ' deepgram\t' }))).toMatchObject({
      asrProviderId: 'deepgram',
      asrApiKey: 'deepgram-key',
    })
  })

  it('fails closed for explicitly blank, unknown, or prototype selectors', () => {
    for (const selector of [
      '',
      '   ',
      'unknown',
      'Deepgram',
      'GROQ',
      'constructor',
      'toString',
      '__proto__',
    ]) {
      expect(parseConfig(configEnv({ ...BOTH_KEYS, ASR_PROVIDER: selector }))).toMatchObject({
        asrProviderId: null,
        asrEngine: null,
        asrModel: null,
        asrApiKey: '',
        asrReady: false,
      })
    }
  })

  it('fails readiness when the selected provider key is missing even if the other key exists', () => {
    const groqWithoutGroqKey = parseConfig(configEnv({
      ASR_PROVIDER: 'groq',
      DEEPGRAM_API_KEY: 'deepgram-key',
      QUOTA_HASH_SALT: 'hash-salt',
    }))
    expect(groqWithoutGroqKey).toMatchObject({
      asrProviderId: 'groq',
      asrEngine: 'groq',
      asrModel: 'whisper-large-v3-turbo',
      asrApiKey: '',
      asrReady: false,
    })

    const deepgramWithoutDeepgramKey = parseConfig(configEnv({
      ASR_PROVIDER: 'deepgram',
      GROQ_API_KEY: 'groq-key',
      QUOTA_HASH_SALT: 'hash-salt',
    }))
    expect(deepgramWithoutDeepgramKey).toMatchObject({
      asrProviderId: 'deepgram',
      asrApiKey: '',
      asrReady: false,
    })

    const whitespaceOnlyGroqKey = parseConfig(configEnv({
      ASR_PROVIDER: 'groq',
      DEEPGRAM_API_KEY: 'deepgram-key',
      GROQ_API_KEY: '   ',
      QUOTA_HASH_SALT: 'hash-salt',
    }))
    expect(whitespaceOnlyGroqKey).toMatchObject({
      asrProviderId: 'groq',
      asrEngine: 'groq',
      asrModel: 'whisper-large-v3-turbo',
      asrApiKey: '',
      asrReady: false,
    })
  })

  it('keeps the engine/model of a known provider when readiness fails but does not trim the salt', () => {
    const missingSalt = parseConfig(configEnv({
      ASR_PROVIDER: 'groq',
      ...BOTH_KEYS,
      QUOTA_HASH_SALT: '   ',
    }))
    expect(missingSalt).toMatchObject({
      asrProviderId: 'groq',
      asrEngine: 'groq',
      asrModel: 'whisper-large-v3-turbo',
      asrReady: false,
    })
    expect(missingSalt.quotaHashSalt).toBe('   ')
  })

  it('marks ASR unavailable when the selected secret is empty or whitespace-only', () => {
    expect(parseConfig(configEnv({ DEEPGRAM_API_KEY: '', QUOTA_HASH_SALT: 'salt' })).asrReady).toBe(false)
    expect(parseConfig(configEnv({ DEEPGRAM_API_KEY: 'key', QUOTA_HASH_SALT: '' })).asrReady).toBe(false)
    expect(parseConfig(configEnv({ DEEPGRAM_API_KEY: '  ', QUOTA_HASH_SALT: 'salt' })).asrReady).toBe(false)
    expect(parseConfig(configEnv({ DEEPGRAM_API_KEY: 'key', QUOTA_HASH_SALT: '  ' })).asrReady).toBe(false)
  })
})
