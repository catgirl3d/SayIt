import { describeProviderError } from '@/lib/errorMessages'
import { loadRuntimeAiConfig, type RuntimeAiConfig } from '../aiRuntimeConfig'
import { addRuntimeEvent } from '../debugLog'
import { assessAiConfig, buildAiProviderConfig, modelToSend } from '@/services/settings/aiProviderCatalog'
import {
  invokeCloudPolish,
  withCloudPolishTimeout,
  type CloudPolishRequest,
  type CloudPolishResult,
} from '../transcription/cloudPolishCommand'
import { buildAskSystemPrompt, localDateString } from './askPrompt'

// Each native attempt is capped at 60 s by ai_openai_compat.rs, and Ollama at 90 s. The
// token-cap fallback retries only after an immediate HTTP 400 about the token budget; a
// timed-out attempt is not retried. 100 s therefore covers the realistic worst case.
export const ASK_ANSWER_TIMEOUT_MS = 100_000

export type AskRequestOutcome =
  | { kind: 'answer'; text: string }
  | { kind: 'config_incomplete' }
  | { kind: 'empty' }
  | { kind: 'failed'; error: unknown }

export interface AskRequestDeps {
  invokeCloudPolish: (request: CloudPolishRequest) => Promise<CloudPolishResult>
  loadConfig: () => Promise<RuntimeAiConfig>
  addRuntimeEvent: (level: 'info' | 'warn' | 'error', source: string, message: string, detail?: unknown) => void
  now: () => number
}

const defaultDeps: AskRequestDeps = {
  invokeCloudPolish,
  loadConfig: loadRuntimeAiConfig,
  addRuntimeEvent,
  now: () => Date.now(),
}

export async function requestAskAnswer(
  question: string,
  deps: Partial<AskRequestDeps> = {},
): Promise<AskRequestOutcome> {
  const invokeAsk = deps.invokeCloudPolish ?? defaultDeps.invokeCloudPolish
  const loadConfig = deps.loadConfig ?? defaultDeps.loadConfig
  const log = deps.addRuntimeEvent ?? defaultDeps.addRuntimeEvent
  const now = deps.now ?? defaultDeps.now

  let config: RuntimeAiConfig
  try {
    config = await loadConfig()
  } catch (error) {
    log('warn', 'ask', 'Ask request failed', {
      provider: '',
      model: '',
      code: describeProviderError(error).code,
      elapsedMs: 0,
    })
    return { kind: 'failed', error }
  }

  const model = modelToSend(config)
  const { complete, hasUrl, hasKey, hasModel } = assessAiConfig(config)
  if (!complete) {
    log('warn', 'ask', 'Ask service incomplete', {
      provider: config.provider,
      hasUrl,
      hasKey,
      hasModel,
    })
    return { kind: 'config_incomplete' }
  }

  const startedAt = now()
  log('info', 'ask', 'Ask request started', {
    provider: config.provider,
    model,
    questionLen: question.length,
  })

  try {
    const request = invokeAsk({
      text: question,
      ai_config: buildAiProviderConfig({ ...config, model }),
      system_prompt: buildAskSystemPrompt(localDateString(new Date(startedAt))),
      text_context: null,
      stream: false,
      request_id: null,
    })
    const result = await withCloudPolishTimeout(request, ASK_ANSWER_TIMEOUT_MS, 'Ask AI')
    const elapsedMs = Math.max(0, now() - startedAt)
    const text = typeof result?.text === 'string' ? result.text.trim() : ''
    if (!text) {
      log('warn', 'ask', 'Ask request failed', {
        provider: config.provider,
        model,
        code: 'empty_completion',
        elapsedMs,
      })
      return { kind: 'empty' }
    }
    log('info', 'ask', 'Ask answer received', {
      provider: config.provider,
      model,
      questionLen: question.length,
      answerLen: text.length,
      elapsedMs,
    })
    return { kind: 'answer', text }
  } catch (error) {
    const elapsedMs = Math.max(0, now() - startedAt)
    log('warn', 'ask', 'Ask request failed', {
      provider: config.provider,
      model,
      code: describeProviderError(error).code,
      elapsedMs,
    })
    return { kind: 'failed', error }
  }
}
