import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeAiConfig } from '@/services/aiRuntimeConfig'
import { getDefault } from '@/services/defaults'
import { buildAiProviderConfig } from '@/services/settings/aiProviderCatalog'
import { CLOUD_POLISH_MAX_WAIT_MS } from '@/services/transcription/cloudPolishCommand'
import { buildTranslatePrompt } from '../translatePrompt'
import { requestTranslation, type TranslateRequestDeps } from '../translateRequest'

const stored = vi.hoisted(() => new Map<string, unknown>())

vi.mock('@/services/store', () => ({
  getSetting: async (key: string, fallback?: unknown) => stored.get(key) ?? getDefault(key, fallback),
}))

const TEXT = 'secret source text'
const TRANSLATION = 'secret translated text'
const LANGUAGES = { main: 'uk', alt: 'en' } as const

function makeConfig(overrides: Partial<RuntimeAiConfig> = {}): RuntimeAiConfig {
  return {
    provider: 'openai',
    apiUrl: 'https://api.openai.com/v1',
    apiKey: 'key',
    model: 'gpt',
    reasoningEffort: '',
    serviceTier: '',
    ...overrides,
  }
}

function makeDeps(overrides: Partial<TranslateRequestDeps> = {}) {
  return {
    invokeCloudPolish: vi.fn(async () => ({ text: `  ${TRANSLATION}\n`, elapsed_ms: 5 })),
    loadConfig: vi.fn(async () => makeConfig()),
    addRuntimeEvent: vi.fn(),
    now: () => 1_000,
    ...overrides,
  }
}

const INPUT = { text: TEXT, languages: LANGUAGES, textContext: null }

function loggedText(deps: ReturnType<typeof makeDeps>) {
  return JSON.stringify(vi.mocked(deps.addRuntimeEvent).mock.calls)
}

afterEach(() => {
  vi.useRealTimers()
})

describe('requestTranslation', () => {
  it('sends the text with the translate prompt and returns the trimmed translation', async () => {
    const deps = makeDeps()
    const textContext = {
      source: 'uia', textBefore: 'before', selectedText: '', textAfter: 'after', selectionTruncated: false,
    }
    await expect(requestTranslation({ ...INPUT, textContext }, deps)).resolves.toEqual({
      kind: 'translation', text: TRANSLATION, provider: 'openai', model: 'gpt', elapsedMs: 0,
    })
    expect(deps.invokeCloudPolish).toHaveBeenCalledWith({
      text: TEXT,
      ai_config: buildAiProviderConfig(makeConfig()),
      system_prompt: buildTranslatePrompt(LANGUAGES),
      text_context: textContext,
      stream: false,
      request_id: null,
    })
    expect(deps.addRuntimeEvent).toHaveBeenCalledWith('info', 'translate', 'Translate request started', {
      provider: 'openai', model: 'gpt', textLen: TEXT.length, main: 'uk', alt: 'en',
    })
    expect(deps.addRuntimeEvent).toHaveBeenCalledWith('info', 'translate', 'Translation received', {
      translationLen: TRANSLATION.length, elapsedMs: 0,
    })
    expect(loggedText(deps)).not.toContain('secret')
  })

  it('uses the service chosen for translation, not the active one or the one chosen for selection edits', async () => {
    stored.clear()
    stored.set('cloudAi.profilesMigrated', true)
    stored.set('cloudAi.activeProfileId', 'p-active')
    stored.set('cloudAi.profiles', ['active', 'selection', 'translate'].map((name) => ({
      id: `p-${name}`, provider: 'openai', apiUrl: 'https://example.test/v1', apiKey: 'key', model: `gpt-${name}`,
    })))
    stored.set('contextSelectionAiProfileId', 'p-selection')
    stored.set('translate.aiProfileId', 'p-translate')
    const { invokeCloudPolish, addRuntimeEvent } = makeDeps()

    await expect(requestTranslation(INPUT, { invokeCloudPolish, addRuntimeEvent })).resolves.toMatchObject({ model: 'gpt-translate' })
  })

  it('says how long the service took', async () => {
    const now = vi.fn().mockReturnValueOnce(1_000).mockReturnValue(1_250)
    await expect(requestTranslation(INPUT, makeDeps({ now }))).resolves.toMatchObject({ elapsedMs: 250 })
  })

  it('reports an incomplete service without calling it', async () => {
    const deps = makeDeps({ loadConfig: vi.fn(async () => makeConfig({ apiKey: '' })) })
    await expect(requestTranslation(INPUT, deps)).resolves.toEqual({ kind: 'failed', reason: 'incomplete_profile' })
    expect(deps.invokeCloudPolish).not.toHaveBeenCalled()
    expect(loggedText(deps)).not.toContain('secret')
  })

  it.each([
    { name: 'a blank answer', answer: async () => ({ text: ' \n ', elapsed_ms: 1 }), reason: 'empty_result' },
    {
      name: 'an empty completion error',
      answer: async () => { throw 'sayit_error:empty_completion:secret' },
      reason: 'empty_result',
    },
    { name: 'a provider error', answer: async () => { throw new Error('secret failure') }, reason: 'provider_error' },
  ])('maps $name to $reason', async ({ answer, reason }) => {
    const deps = makeDeps({ invokeCloudPolish: vi.fn(answer) })
    await expect(requestTranslation(INPUT, deps)).resolves.toEqual({ kind: 'failed', reason })
    expect(deps.addRuntimeEvent).toHaveBeenCalledWith('warn', 'translate', 'Translate request failed', {
      reason, code: expect.anything(), elapsedMs: 0,
    })
    expect(loggedText(deps)).not.toContain('secret')
  })

  it('maps a configuration that cannot be read to provider_error', async () => {
    const deps = makeDeps({ loadConfig: vi.fn(async () => { throw new Error('store') }) })
    await expect(requestTranslation(INPUT, deps)).resolves.toEqual({ kind: 'failed', reason: 'provider_error' })
  })

  it('gives up after the wait limit', async () => {
    vi.useFakeTimers()
    const deps = makeDeps({ invokeCloudPolish: vi.fn(() => new Promise<never>(() => {})) })
    const outcome = requestTranslation(INPUT, deps)
    await vi.advanceTimersByTimeAsync(CLOUD_POLISH_MAX_WAIT_MS)
    await expect(outcome).resolves.toEqual({ kind: 'failed', reason: 'timeout' })
  })
})
