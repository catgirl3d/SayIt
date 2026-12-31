import { describe, expect, it, vi } from 'vitest'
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

const PROVIDER_NOTICE = {
  id: 'worker-free-quota-{provider}',
  title: 'Free {provider} recognition',
  level: 'info' as const,
  body: 'Audio is sent to {provider}. Connect your own {provider} key.',
  linkLabel: 'Connect {provider}',
  linkUrl: 'https://example.test/privacy',
  translations: {
    uk: {
      title: 'Безкоштовне {provider}',
      body: 'Аудіо надсилається до {provider}. Підключіть власний ключ {provider}.',
      linkLabel: 'Підключити {provider}',
    },
    fr: {
      title: 'Reconnaissance gratuite {provider}',
      body: 'L’audio est envoyé à {provider}. Connectez votre propre clé {provider}.',
      linkLabel: 'Connecter {provider}',
    },
  },
}

describe('worker configuration', () => {
  it('uses the locked quota defaults and rejects an invalid notice', () => {
    expect(parseConfig(configEnv({ NOTICE_JSON: '{bad' }))).toMatchObject({
      deviceSeconds: 1200,
      ipSeconds: 3600,
      globalSeconds: 14400,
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
      asrProviderLabel: 'Deepgram',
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
      asrProviderLabel: 'Groq',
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
        asrProviderLabel: null,
        asrEngine: null,
        asrModel: null,
        asrApiKey: '',
        asrReady: false,
      })
    }
  })

  it.each([
    ['absent', undefined, 'Deepgram'],
    ['deepgram', 'deepgram', 'Deepgram'],
    ['groq', 'groq', 'Groq'],
  ] as const)('fills the provider placeholder for the %s selector', (_case, selector, label) => {
    const environment = configEnv({
      ...BOTH_KEYS,
      ...(selector === undefined ? {} : { ASR_PROVIDER: selector }),
      NOTICE_JSON: PROVIDER_NOTICE,
    })
    const config = parseConfig(environment)

    expect(config.asrProviderId).toBe(label.toLowerCase())
    expect(config.asrProviderLabel).toBe(label)
    expect(config.notice).toEqual({
      id: `worker-free-quota-${label}`,
      title: `Free ${label} recognition`,
      level: 'info',
      body: `Audio is sent to ${label}. Connect your own ${label} key.`,
      linkLabel: `Connect ${label}`,
      linkUrl: 'https://example.test/privacy',
      translations: {
        uk: {
          title: `Безкоштовне ${label}`,
          body: `Аудіо надсилається до ${label}. Підключіть власний ключ ${label}.`,
          linkLabel: `Підключити ${label}`,
        },
        fr: {
          title: `Reconnaissance gratuite ${label}`,
          body: `L’audio est envoyé à ${label}. Connectez votre propre clé ${label}.`,
          linkLabel: `Connecter ${label}`,
        },
      },
    })
    expect(JSON.stringify(config.notice)).not.toContain('{provider}')
    expect(PROVIDER_NOTICE.id).toBe('worker-free-quota-{provider}')
  })

  it.each(['', '   ', 'unknown'])(
    'drops a placeholder notice and logs provider_unknown for selector %j',
    (selector) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const config = parseConfig(configEnv({
          ...BOTH_KEYS,
          ASR_PROVIDER: selector,
          NOTICE_JSON: PROVIDER_NOTICE,
        }))

        expect(config.asrProviderLabel).toBeNull()
        expect(config.notice).toBeNull()
        const noticeLogs = warn.mock.calls
          .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
          .filter((entry) => entry.event === 'notice_invalid')
        expect(noticeLogs).toContainEqual(
          expect.objectContaining({ event: 'notice_invalid', reason: 'provider_unknown' }),
        )
      } finally {
        warn.mockRestore()
      }
    },
  )

  it('serves a notice without the placeholder unchanged for an unknown provider', () => {
    const notice = {
      id: 'notice-1',
      title: 'Free ASR',
      level: 'warning' as const,
      body: 'Plain body.',
      linkUrl: 'https://example.test/privacy',
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const config = parseConfig(configEnv({ ASR_PROVIDER: 'unknown', NOTICE_JSON: notice }))
      expect(config.asrProviderLabel).toBeNull()
      expect(config.notice).toEqual(notice)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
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

  it('builds the Telegram alert only from both trimmed secrets without changing readiness', () => {
    expect(parseConfig(configEnv(BOTH_KEYS)).telegramAlert).toBeNull()

    const configured = parseConfig(configEnv({
      ...BOTH_KEYS,
      TELEGRAM_BOT_TOKEN: ' 123456:fake-token\t',
      TELEGRAM_CHAT_ID: ' 555000111 ',
    }))
    expect(configured.telegramAlert).toEqual({
      botToken: '123456:fake-token',
      chatId: '555000111',
    })
    expect(configured.asrReady).toBe(true)

    for (const partial of [
      { TELEGRAM_BOT_TOKEN: '123456:fake-token' },
      { TELEGRAM_CHAT_ID: '555000111' },
      { TELEGRAM_BOT_TOKEN: '   ', TELEGRAM_CHAT_ID: '555000111' },
      { TELEGRAM_BOT_TOKEN: '123456:fake-token', TELEGRAM_CHAT_ID: '' },
    ]) {
      const config = parseConfig(configEnv({ ...BOTH_KEYS, ...partial }))
      expect(config.telegramAlert).toBeNull()
      expect(config.asrReady).toBe(true)
    }
  })

  it('trims the alert time zone and treats a missing or blank value as UTC only', () => {
    expect(parseConfig(configEnv({ ALERT_TIME_ZONE: ' Europe/Kyiv ' })).alertTimeZone).toBe('Europe/Kyiv')
    expect(parseConfig(configEnv({})).alertTimeZone).toBeNull()
    expect(parseConfig(configEnv({ ALERT_TIME_ZONE: '  ' })).alertTimeZone).toBeNull()
  })

  it('drops an unknown alert time zone and logs alert_time_zone_invalid', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const config = parseConfig(configEnv({ ALERT_TIME_ZONE: 'Mars/Olympus' }))

      expect(config.alertTimeZone).toBeNull()
      const warnings = warn.mock.calls
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      expect(warnings).toContainEqual(
        expect.objectContaining({ level: 'warn', event: 'alert_time_zone_invalid' }),
      )
    } finally {
      warn.mockRestore()
    }
  })
})
