import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { describeProviderError } from '@/lib/errorMessages'
import type { RuntimeAiConfig } from '@/services/aiRuntimeConfig'
import { getDefault } from '@/services/defaults'
import { buildAiProviderConfig } from '@/services/settings/aiProviderCatalog'
import { CLOUD_POLISH_MAX_WAIT_MS } from '@/services/transcription/cloudPolishCommand'
import { requestAskAnswer, type AskRequestDeps } from '../askRequest'
import { buildAskSystemPrompt, localDateString } from '../askPrompt'

const stored = vi.hoisted(() => new Map<string, unknown>())

vi.mock('@/services/store', () => ({
  getSetting: async (key: string, fallback?: unknown) => stored.get(key) ?? getDefault(key, fallback),
}))

const QUESTION = 'What is the capital of France?'

function makeConfig(overrides: Partial<RuntimeAiConfig> = {}): RuntimeAiConfig {
  return {
    provider: 'openai',
    apiUrl: 'https://example.test/v1',
    apiKey: 'sk-test',
    model: 'gpt-test',
    reasoningEffort: 'low',
    serviceTier: 'fast',
    ...overrides,
  }
}

function makeDeps(overrides: Partial<AskRequestDeps> = {}) {
  const events = vi.fn()
  const clock = { value: 1_700_000_000_000 }
  const deps: AskRequestDeps = {
    invokeCloudPolish: vi.fn().mockResolvedValue({ text: '  Paris.  ', elapsed_ms: 1200 }),
    loadConfig: vi.fn().mockResolvedValue(makeConfig()),
    addRuntimeEvent: events,
    now: () => clock.value,
    ...overrides,
  }
  return {
    deps,
    events,
    clock,
  }
}

describe('ask request', () => {
  beforeEach(() => {
    vi.useRealTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('sends the question, ask prompt and runtime config as a non-streaming cloud_polish request', async () => {
    const { deps, events, clock } = makeDeps({
      invokeCloudPolish: vi.fn().mockImplementation(async () => {
        clock.value += 1250
        return { text: '  Paris.  ', elapsed_ms: 1200 }
      }),
    })
    const config = makeConfig()

    const outcome = await requestAskAnswer(QUESTION, deps)

    expect(outcome).toEqual({ kind: 'answer', text: 'Paris.' })
    expect(deps.invokeCloudPolish).toHaveBeenCalledTimes(1)
    expect(deps.invokeCloudPolish).toHaveBeenCalledWith({
      text: QUESTION,
      ai_config: buildAiProviderConfig(config),
      system_prompt: buildAskSystemPrompt(localDateString(new Date(1_700_000_000_000))),
      text_context: null,
      stream: false,
      request_id: null,
    })
    expect(events).toHaveBeenCalledWith('info', 'ask', 'Ask request started', {
      provider: 'openai',
      model: 'gpt-test',
      questionLen: QUESTION.length,
    })
    expect(events).toHaveBeenCalledWith('info', 'ask', 'Ask answer received', {
      provider: 'openai',
      model: 'gpt-test',
      questionLen: QUESTION.length,
      answerLen: 6,
      elapsedMs: 1250,
    })
  })

  it('reports an incomplete config without invoking cloud_polish', async () => {
    const { deps, events } = makeDeps({
      loadConfig: vi.fn().mockResolvedValue(makeConfig({ apiUrl: '', apiKey: '' })),
    })

    const outcome = await requestAskAnswer(QUESTION, deps)

    expect(outcome).toEqual({ kind: 'config_incomplete' })
    expect(deps.invokeCloudPolish).not.toHaveBeenCalled()
    expect(events).toHaveBeenCalledWith('warn', 'ask', 'Ask service incomplete', {
      provider: 'openai',
      hasUrl: false,
      hasKey: false,
      hasModel: true,
    })
    expect(JSON.stringify(events.mock.calls)).not.toContain(QUESTION)
  })

  it('normalizes a blank keyless model before sending and reporting it', async () => {
    const config = makeConfig({ provider: 'ollama', apiUrl: 'http://127.0.0.1:11434', apiKey: '', model: '  ' })
    const { deps, events } = makeDeps({
      loadConfig: vi.fn().mockResolvedValue(config),
      invokeCloudPolish: vi.fn().mockResolvedValue({ text: 'Paris.', elapsed_ms: 10 }),
    })

    const outcome = await requestAskAnswer(QUESTION, deps)

    expect(deps.invokeCloudPolish).toHaveBeenCalledWith(expect.objectContaining({
      ai_config: buildAiProviderConfig({ ...config, model: '' }),
    }))
    expect(outcome).toEqual({ kind: 'answer', text: 'Paris.' })
    expect(events).toHaveBeenCalledWith('info', 'ask', 'Ask answer received', expect.objectContaining({
      provider: 'ollama',
      model: '',
    }))
  })

  it('reports a whitespace-only answer as empty and logs empty_completion', async () => {
    const { deps, events } = makeDeps({
      invokeCloudPolish: vi.fn().mockResolvedValue({ text: ' \n\t ', elapsed_ms: 20 }),
    })

    const outcome = await requestAskAnswer(QUESTION, deps)

    expect(outcome).toEqual({ kind: 'empty' })
    expect(events).toHaveBeenCalledWith('warn', 'ask', 'Ask request failed', {
      provider: 'openai',
      model: 'gpt-test',
      code: 'empty_completion',
      elapsedMs: 0,
    })
    expect(JSON.stringify(events.mock.calls)).not.toContain(QUESTION)
  })

  it('preserves an invoke rejection and logs its stable code without the raw message', async () => {
    const error = new Error('sayit_error:provider_bad_key:secret raw provider detail')
    const { deps, events } = makeDeps({
      invokeCloudPolish: vi.fn().mockRejectedValue(error),
    })

    const outcome = await requestAskAnswer(QUESTION, deps)

    expect(outcome).toEqual({ kind: 'failed', error })
    expect(events).toHaveBeenCalledWith('warn', 'ask', 'Ask request failed', {
      provider: 'openai',
      model: 'gpt-test',
      code: 'provider_bad_key',
      elapsedMs: 0,
    })
    expect(JSON.stringify(events.mock.calls)).not.toContain('secret raw provider detail')
  })

  it('times out as provider_timeout and ignores a late resolution', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)
    let resolveLate: ((value: { text: string; elapsed_ms: number }) => void) | undefined
    const late = new Promise<{ text: string; elapsed_ms: number }>((resolve) => {
      resolveLate = resolve
    })
    const { deps, events } = makeDeps({
      invokeCloudPolish: vi.fn(() => late),
      now: () => Date.now(),
    })

    const pending = requestAskAnswer(QUESTION, deps)
    await vi.advanceTimersByTimeAsync(CLOUD_POLISH_MAX_WAIT_MS)
    const outcome = await pending

    expect(outcome.kind).toBe('failed')
    if (outcome.kind !== 'failed') throw new Error('expected a failed outcome')
    expect(describeProviderError(outcome.error).code).toBe('provider_timeout')
    const eventCount = events.mock.calls.length
    resolveLate?.({ text: 'Late answer', elapsed_ms: 30 })
    await Promise.resolve()
    await Promise.resolve()
    expect(events.mock.calls).toHaveLength(eventCount)
    expect(JSON.stringify(events.mock.calls)).not.toContain('Late answer')
  })

  it('asks the service chosen for Ask AI, not the active one or the one chosen for translation', async () => {
    stored.clear()
    stored.set('cloudAi.profilesMigrated', true)
    stored.set('cloudAi.activeProfileId', 'p-active')
    stored.set('cloudAi.profiles', ['active', 'ask', 'translate'].map((name) => ({
      id: `p-${name}`, provider: 'openai', apiUrl: 'https://example.test/v1', apiKey: 'sk-test', model: `gpt-${name}`,
    })))
    stored.set('translate.aiProfileId', 'p-translate')
    stored.set('ask.aiProfileId', 'p-ask')
    const { invokeCloudPolish, addRuntimeEvent } = makeDeps().deps

    await requestAskAnswer(QUESTION, { invokeCloudPolish, addRuntimeEvent })

    expect(invokeCloudPolish).toHaveBeenCalledWith(expect.objectContaining({
      ai_config: expect.objectContaining({ model: 'gpt-ask' }),
    }))
  })

  it('never logs the question, answer, prompt or raw error message', async () => {
    const { deps, events } = makeDeps({
      invokeCloudPolish: vi.fn().mockResolvedValue({ text: 'Secret answer', elapsed_ms: 5 }),
    })

    await requestAskAnswer('Secret question', deps)
    await requestAskAnswer('Secret question', makeDeps({
      invokeCloudPolish: vi.fn().mockRejectedValue(new Error('raw error detail that must not be logged')),
      addRuntimeEvent: events,
    }).deps)

    expect(events).toHaveBeenCalledWith('warn', 'ask', 'Ask request failed', expect.anything())
    const serialized = JSON.stringify(events.mock.calls)
    expect(serialized).not.toContain('Secret question')
    expect(serialized).not.toContain('Secret answer')
    expect(serialized).not.toContain('Today is')
    expect(serialized).not.toContain('raw error detail')
  })
})
