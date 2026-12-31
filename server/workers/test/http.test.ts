import { env, createExecutionContext } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { handleRequest, healthzPayload } from '../src/index'
import { parseNotice, validateNotice } from '../src/notice'
import type { WorkerEnv } from '../src/config'
import { testConfig } from './helpers'

const workerEnv = env as unknown as WorkerEnv

async function request(path: string, init?: RequestInit, config = testConfig()) {
  return handleRequest(
    new Request(`https://worker.test${path}`, init),
    workerEnv,
    createExecutionContext(),
    { config },
  )
}

function configEnv(values: Record<string, unknown>): WorkerEnv {
  return {
    USAGE_GUARD: {} as DurableObjectNamespace,
    ...values,
  } as unknown as WorkerEnv
}

async function envRequest(path: string, values: Record<string, unknown>, init?: RequestInit) {
  return handleRequest(
    new Request(`https://worker.test${path}`, init),
    configEnv(values),
    createExecutionContext(),
  )
}

describe('HTTP router', () => {
  it('returns the normal health contract with CORS and no-store', async () => {
    const response = await request('/healthz')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      status: 'ok',
      asr: true,
      asr_engine: 'deepgram',
      asr_model: 'nova-3',
      llm: false,
    })
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })

  it('returns HTTP 200 with ASR disabled when the kill switch is active', async () => {
    const response = await request('/healthz', undefined, testConfig({ serverDisabled: true }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(healthzPayload(testConfig({ serverDisabled: true })))
  })

  it('returns HTTP 200 with ASR disabled when provider readiness is incomplete', async () => {
    const response = await request('/healthz', undefined, testConfig({
      asrApiKey: '',
      quotaHashSalt: '',
    }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      status: 'ok',
      asr: false,
      asr_engine: null,
      asr_model: null,
      llm: false,
    })
  })

  it('reports the selected provider engine and model from deploy configuration', async () => {
    const secrets = {
      DEEPGRAM_API_KEY: 'deepgram-key',
      GROQ_API_KEY: 'groq-key',
      QUOTA_HASH_SALT: 'hash-salt',
    }

    const defaultProvider = await envRequest('/healthz', secrets)
    expect(await defaultProvider.json()).toEqual({
      status: 'ok',
      asr: true,
      asr_engine: 'deepgram',
      asr_model: 'nova-3',
      llm: false,
    })

    const explicitDeepgram = await envRequest('/healthz', { ...secrets, ASR_PROVIDER: 'deepgram' })
    expect(await explicitDeepgram.json()).toMatchObject({ asr_engine: 'deepgram', asr_model: 'nova-3' })

    const groq = await envRequest('/healthz', { ...secrets, ASR_PROVIDER: 'groq' })
    expect(await groq.json()).toEqual({
      status: 'ok',
      asr: true,
      asr_engine: 'groq',
      asr_model: 'whisper-large-v3-turbo',
      llm: false,
    })

    const flippedBack = await envRequest('/healthz', { ...secrets, ASR_PROVIDER: 'deepgram' })
    expect(await flippedBack.json()).toMatchObject({ asr_engine: 'deepgram', asr_model: 'nova-3' })
  })

  it.each([
    ['blank selector', { ASR_PROVIDER: '   ' }],
    ['unknown selector', { ASR_PROVIDER: 'unknown' }],
    ['prototype constructor selector', { ASR_PROVIDER: 'constructor' }],
    ['prototype toString selector', { ASR_PROVIDER: 'toString' }],
    ['prototype __proto__ selector', { ASR_PROVIDER: '__proto__' }],
    ['missing selected key', { ASR_PROVIDER: 'groq' }],
    ['whitespace-only selected key', { ASR_PROVIDER: 'groq', GROQ_API_KEY: '   ' }],
    ['disabled server', { ASR_PROVIDER: 'groq', SERVER_DISABLED: 'true' }],
  ])('fails health closed for %s', async (_label, overrides) => {
    const response = await envRequest('/healthz', {
      DEEPGRAM_API_KEY: 'deepgram-key',
      GROQ_API_KEY: '',
      QUOTA_HASH_SALT: 'hash-salt',
      ...overrides,
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      status: 'ok',
      asr: false,
      asr_engine: null,
      asr_model: null,
      llm: false,
    })
  })

  it('fails health closed when the quota salt is missing', async () => {
    const response = await envRequest('/healthz', {
      ASR_PROVIDER: 'groq',
      GROQ_API_KEY: 'groq-key',
      QUOTA_HASH_SALT: '   ',
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      status: 'ok',
      asr: false,
      asr_engine: null,
      asr_model: null,
      llm: false,
    })
  })

  it('serves the configured notice and preserves its cache/CORS contract', async () => {
    const notice = {
      id: 'notice-1',
      title: 'Free ASR',
      level: 'info' as const,
      body: 'Audio is processed by Deepgram.',
      translations: { en: { title: 'Free ASR' } },
      linkUrl: 'https://example.test/privacy',
    }
    const response = await request('/api/notice', undefined, testConfig({ notice }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(notice)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })

  it('falls back to a CORS 404 for unsupported APIs including withdraw', async () => {
    for (const [path, method] of [
      ['/api/hotwords', 'GET'],
      ['/api/asr-corrections', 'POST'],
      ['/api/asr-corrections/abc/withdraw', 'POST'],
      ['/api/recordings', 'GET'],
      ['/', 'GET'],
    ] as const) {
      const response = await request(path, { method })
      expect(response.status).toBe(404)
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    }
  })

  it('answers OPTIONS for every path with the configured CORS methods', async () => {
    const response = await request('/api/anything', { method: 'OPTIONS' })
    expect(response.status).toBe(204)
    expect(response.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS')
    expect(response.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type, Authorization')
  })

  it('does not turn a non-upgrade websocket path into a method-specific 405', async () => {
    const response = await request('/ws/transcribe')
    expect(response.status).toBe(426)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
  })

  it('does not call the rate limiter outside the websocket route', async () => {
    let calls = 0
    const limiter = {
      limit: async () => {
        calls += 1
        return { success: false }
      },
    }

    for (const path of ['/healthz', '/api/notice', '/not-found']) {
      const response = await handleRequest(
        new Request(`https://worker.test${path}`),
        workerEnv,
        createExecutionContext(),
        { config: testConfig(), limiter },
      )
      expect(response.status).not.toBe(429)
    }

    expect(calls).toBe(0)
  })
})

describe('notice schema', () => {
  it('accepts the wrangler object notice and rejects invalid strict fields', () => {
    const configuredNotice = (env as { NOTICE_JSON?: unknown }).NOTICE_JSON
    expect(validateNotice(configuredNotice)).toBe(true)
    expect(configuredNotice).toMatchObject({
      id: 'worker-free-quota-{provider}',
      translations: {
        uk: {
          title: 'Безкоштовне розпізнавання на сервері',
          body: 'Цей безкоштовний ASR-сервер надсилає аудіо до {provider} для розпізнавання й не зберігає транскрипти чи аудіо. Ліміт — 20 хвилин на пристрій на добу UTC, 60 хвилин на IP-адресу на добу UTC і спільний денний бюджет 240 хвилин. Кожна диктовка — до 5 хвилин. Щоб отримати вищі ліміти, підключіть власний ключ {provider} у Cloud API.',
        },
        fr: {
          title: 'Reconnaissance gratuite sur le serveur',
          body: 'Ce serveur ASR gratuit envoie l’audio à {provider} pour la reconnaissance et ne conserve ni les transcriptions ni l’audio. Le quota est de 20 minutes par appareil et par jour UTC, de 60 minutes par adresse IP et par jour UTC, plus un budget mondial partagé de 240 minutes par jour UTC. Chaque dictée est limitée à 5 minutes. Connectez votre propre clé {provider} dans API cloud pour bénéficier de limites plus élevées.',
        },
      },
    })
    expect(parseNotice(JSON.stringify(configuredNotice)).notice).toEqual(configuredNotice)

    expect(parseNotice('{bad json}')).toEqual({ notice: null, reason: 'invalid_json' })
    expect(parseNotice({ id: '', title: 'x', level: 'info' }).notice).toBeNull()
    expect(parseNotice({ id: 'x', title: 'x', level: 'info', body: null }).notice).toBeNull()
    expect(parseNotice({ id: 'x', title: 'x', level: 'info', linkUrl: 'http://example.test' }).notice).toBeNull()
    expect(parseNotice({
      id: 'x',
      title: 'x',
      level: 'info',
      translations: { ru: { title: 'x' } },
    }).notice).toBeNull()
  })

  it.each([
    ['deepgram', 'Deepgram', 'worker-free-quota-Deepgram'],
    ['groq', 'Groq', 'worker-free-quota-Groq'],
  ] as const)(
    'serves the wrangler notice with %s placeholders resolved',
    async (selector, label, expectedId) => {
      const response = await envRequest('/api/notice', {
        ASR_PROVIDER: selector,
        NOTICE_JSON: (env as { NOTICE_JSON?: unknown }).NOTICE_JSON,
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('no-store')

      const notice = await response.json() as {
        id: string
        body: string
        translations: { uk: { body: string }; fr: { body: string } }
      }
      expect(notice.id).toBe(expectedId)
      expect(notice.body).toContain(label)
      expect(notice.body).not.toContain('{provider}')
      expect(notice.translations.uk.body).toContain(label)
      expect(notice.translations.uk.body).not.toContain('{provider}')
      expect(notice.translations.fr.body).toContain(label)
      expect(notice.translations.fr.body).not.toContain('{provider}')
    },
  )

  it('serves no notice when the real wrangler notice has an unknown provider', async () => {
    const response = await envRequest('/api/notice', {
      ASR_PROVIDER: 'unknown',
      NOTICE_JSON: (env as { NOTICE_JSON?: unknown }).NOTICE_JSON,
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({})
  })
})
