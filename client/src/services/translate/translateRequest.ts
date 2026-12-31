import { describeProviderError, hasErrorCode } from '@/lib/errorMessages'
import { assessAiConfig, buildAiProviderConfig, modelToSend } from '@/services/settings/aiProviderCatalog'
import type { TextContext } from '@/types/appContext'
import type { RuntimeAiConfig } from '../aiRuntimeConfig'
import { addRuntimeEvent } from '../debugLog'
import { loadFeatureAiConfig, TRANSLATE_AI_PROFILE_KEY } from '../featureAiConfig'
import {
  CLOUD_POLISH_MAX_WAIT_MS,
  CloudPolishTimeoutError,
  invokeCloudPolish,
  withCloudPolishTimeout,
  type CloudPolishRequest,
  type CloudPolishResult,
} from '../transcription/cloudPolishCommand'
import type { AiFailureReason } from '../transcription/types'
import type { TranslateLanguages } from './translateLanguages'
import { buildTranslatePrompt } from './translatePrompt'

export type TranslateOutcome =
  | { kind: 'translation'; text: string; provider: string; model: string; elapsedMs: number }
  | { kind: 'failed'; reason: AiFailureReason }

export interface TranslateRequestDeps {
  invokeCloudPolish: (request: CloudPolishRequest) => Promise<CloudPolishResult>
  loadConfig: () => Promise<RuntimeAiConfig>
  addRuntimeEvent: (level: 'info' | 'warn' | 'error', source: string, message: string, detail?: unknown) => void
  now: () => number
}

const defaultDeps: TranslateRequestDeps = {
  invokeCloudPolish,
  loadConfig: () => loadFeatureAiConfig(TRANSLATE_AI_PROFILE_KEY),
  addRuntimeEvent,
  now: () => Date.now(),
}

/** Translates the selected text with the AI provider. Never rejects and never logs the text. */
export async function requestTranslation(
  input: { text: string; languages: TranslateLanguages; textContext: TextContext | null },
  deps: Partial<TranslateRequestDeps> = {},
): Promise<TranslateOutcome> {
  const { invokeCloudPolish: invoke, loadConfig, addRuntimeEvent: log, now } = { ...defaultDeps, ...deps }
  let startedAt: number | null = null

  const failed = (reason: AiFailureReason, code: string | null): TranslateOutcome => {
    log('warn', 'translate', 'Translate request failed', {
      reason,
      code,
      elapsedMs: startedAt === null ? 0 : Math.max(0, now() - startedAt),
    })
    return { kind: 'failed', reason }
  }

  try {
    const config = await loadConfig()
    if (!assessAiConfig(config).complete) return failed('incomplete_profile', null)

    const model = modelToSend(config)
    startedAt = now()
    log('info', 'translate', 'Translate request started', {
      provider: config.provider,
      model,
      textLen: input.text.length,
      main: input.languages.main,
      alt: input.languages.alt,
    })
    const request = invoke({
      text: input.text,
      ai_config: buildAiProviderConfig({ ...config, model }),
      system_prompt: buildTranslatePrompt(input.languages),
      text_context: input.textContext,
      stream: false,
      request_id: null,
    })
    const result = await withCloudPolishTimeout(request, CLOUD_POLISH_MAX_WAIT_MS, 'Translate')
    const text = typeof result?.text === 'string' ? result.text.trim() : ''
    if (!text) return failed('empty_result', 'empty_completion')
    const elapsedMs = Math.max(0, now() - startedAt)
    log('info', 'translate', 'Translation received', { translationLen: text.length, elapsedMs })
    return { kind: 'translation', text, provider: config.provider, model, elapsedMs }
  } catch (error) {
    const reason = error instanceof CloudPolishTimeoutError
      ? 'timeout'
      : hasErrorCode(error, 'empty_completion') ? 'empty_result' : 'provider_error'
    return failed(reason, describeProviderError(error).code)
  }
}
