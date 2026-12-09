import type { HistoryFailReasonCode, HistoryRecord, PromptPreset } from '@/services/store'
import type { AppPromptRule } from '@/services/personalization/types'
import { t, tForLocale, type TranslationKey } from '.'

const BUILTIN_PRESET_NAME_KEYS: Record<string, TranslationKey> = {
  intent: 'builtinPreset.intent',
  faithful: 'builtinPreset.faithful',
  translate_uk: 'builtinPreset.translate_uk',
  translate_ru: 'builtinPreset.translate_ru',
  translate_en: 'builtinPreset.translate_en',
  casual: 'builtinPreset.casual',
}

const BUILTIN_APP_NAME_KEYS: Record<string, TranslationKey> = {
  teams: 'builtinApp.teams',
  outlook: 'builtinApp.outlook',
  kiro: 'builtinApp.kiro',
  vscode: 'builtinApp.vscode',
  cursor: 'builtinApp.cursor',
  notepad: 'builtinApp.notepad',
  codex: 'builtinApp.codex',
  weixin: 'builtinApp.weixin',
  qq: 'builtinApp.qq',
}

const LOCAL_MODEL_KEYS: Record<
  string,
  {
    name: TranslationKey
    description: TranslationKey
    languages: TranslationKey
  }
> = {
  'parakeet-unified-en-0.6b-gguf': {
    name: 'localModel.parakeetEn.name',
    description: 'localModel.parakeetEn.description',
    languages: 'localModel.parakeetEn.languages',
  },
  'parakeet-tdt-0.6b-v3-gguf': {
    name: 'localModel.parakeetV3.name',
    description: 'localModel.parakeetV3.description',
    languages: 'localModel.parakeetV3.languages',
  },
  'funasr-mlt-nano-2512-gguf': {
    name: 'localModel.funasrMlt.name',
    description: 'localModel.funasrMlt.description',
    languages: 'localModel.funasrMlt.languages',
  },
  'parakeet-tdt-1.1b-gguf': {
    name: 'localModel.parakeet11.name',
    description: 'localModel.parakeet11.description',
    languages: 'localModel.parakeet11.languages',
  },
  'gigaam-v3-e2e-ctc-gguf': {
    name: 'localModel.gigaamCtc.name',
    description: 'localModel.gigaamCtc.description',
    languages: 'localModel.gigaamCtc.languages',
  },
  'whisper-large-v3-gguf': {
    name: 'localModel.whisperLargeV3.name',
    description: 'localModel.whisperLargeV3.description',
    languages: 'localModel.whisperLargeV3.languages',
  },
  'sensevoice-small-gguf': {
    name: 'localModel.sensevoice.name',
    description: 'localModel.sensevoice.description',
    languages: 'localModel.sensevoice.languages',
  },
  'nemotron-asr-streaming-0.6b-gguf': {
    name: 'localModel.nemotron.name',
    description: 'localModel.nemotron.description',
    languages: 'localModel.nemotron.languages',
  },
  'gigaam-v3-e2e-rnnt-gguf': {
    name: 'localModel.gigaam.name',
    description: 'localModel.gigaam.description',
    languages: 'localModel.gigaam.languages',
  },
  'funasr-nano-2512-gguf': {
    name: 'localModel.funasr.name',
    description: 'localModel.funasr.description',
    languages: 'localModel.funasr.languages',
  },
  'qwen3-asr-0.6b-gguf': {
    name: 'localModel.qwen06.name',
    description: 'localModel.qwen06.description',
    languages: 'localModel.qwen06.languages',
  },
  'qwen3-asr-1.7b-q4-gguf': {
    name: 'localModel.qwen17Fast.name',
    description: 'localModel.qwen17Fast.description',
    languages: 'localModel.qwen17Fast.languages',
  },
  'qwen3-asr-1.7b-gguf': {
    name: 'localModel.qwen17Accurate.name',
    description: 'localModel.qwen17Accurate.description',
    languages: 'localModel.qwen17Accurate.languages',
  },
  'whisper-small-gguf': {
    name: 'localModel.whisperSmall.name',
    description: 'localModel.whisperSmall.description',
    languages: 'localModel.whisperSmall.languages',
  },
  'whisper-large-v3-turbo-gguf': {
    name: 'localModel.whisperTurbo.name',
    description: 'localModel.whisperTurbo.description',
    languages: 'localModel.whisperTurbo.languages',
  },
  'gigaam-v4-e2e-rnnt-gguf': {
    name: 'localModel.gigaamV4.name',
    description: 'localModel.gigaamV4.description',
    languages: 'localModel.gigaamV4.languages',
  },
  'parakeet-ultra-gguf': {
    name: 'localModel.parakeetUltra.name',
    description: 'localModel.parakeetUltra.description',
    languages: 'localModel.parakeetUltra.languages',
  },
  'nemotron-labs-unified-asr-0.6b-gguf': {
    name: 'localModel.nemotronLabs.name',
    description: 'localModel.nemotronLabs.description',
    languages: 'localModel.nemotronLabs.languages',
  },
  'canary-1b-v2-gguf': {
    name: 'localModel.canaryV2.name',
    description: 'localModel.canaryV2.description',
    languages: 'localModel.canaryV2.languages',
  },
  'cohere-transcribe-2-nano-gguf': {
    name: 'localModel.cohereNano.name',
    description: 'localModel.cohereNano.description',
    languages: 'localModel.cohereNano.languages',
  },
}

const HISTORY_FAILURE_KEYS: Record<HistoryFailReasonCode, TranslationKey> = {
  no_transcript: 'recorder.noTranscript',
  empty_after_processing: 'recorder.emptyAfterProcessing',
  processing_timeout: 'recorder.processingTimeoutTitle',
  provider_timeout: 'err.provider.timeout',
  provider_unreachable: 'err.provider.unreachable',
  provider_bad_key: 'err.provider.badKey',
  provider_insufficient_balance: 'err.provider.insufficientBalance',
  provider_invalid_audio: 'err.provider.invalidAudio',
  provider_forbidden: 'err.provider.forbidden',
  provider_rate_limit: 'err.provider.rateLimit',
  provider_no_model: 'err.provider.noModel',
  server_quota_exceeded: 'err.server.quotaExceeded',
  server_busy: 'err.server.busy',
  server_asr_unavailable: 'err.server.asrUnavailable',
  provider_failed: 'record.providerFailed',
}

/** 内置模式名由稳定 id 翻译；用户自建名称永远原样显示。 */
export function promptPresetDisplayName(preset: Pick<PromptPreset, 'id' | 'name' | 'builtin'>): string {
  const key = preset.builtin ? BUILTIN_PRESET_NAME_KEYS[preset.id] : undefined
  return key ? t(key) : preset.name
}

/** 内置应用规则名由稳定 id 翻译；用户自建名称永远原样显示。 */
export function appPromptRuleDisplayName(rule: Pick<AppPromptRule, 'id' | 'appId' | 'name' | 'builtin'>): string {
  const key = rule.builtin ? BUILTIN_APP_NAME_KEYS[rule.appId || rule.id] : undefined
  return key ? t(key) : rule.name
}

/** 历史统计只保存了 appId/appName，已知内置 appId 仍可按当前界面语言显示。 */
export function recordedAppDisplayName(appId: string | undefined, fallback: string): string {
  const key = appId ? BUILTIN_APP_NAME_KEYS[appId] : undefined
  return key ? t(key) : fallback
}

/** 历史记录同时保存 preset id/name；用 id 可让旧记录也跟随当前界面语言。 */
export function recordedPromptPresetDisplayName(presetId: string | undefined, fallback: string): string {
  const key = presetId ? BUILTIN_PRESET_NAME_KEYS[presetId] : undefined
  return key ? t(key) : fallback
}

interface LocalModelDisplaySource {
  id: string
  name: string
  description?: string
  languages_label?: string
}

function localModelNameKey(modelId: string): TranslationKey | undefined {
  return LOCAL_MODEL_KEYS[modelId]?.name
}

/** Localized name for a mapped model id, or null when the id is not in the built-in map. */
export function builtinLocalModelName(modelId: string): string | null {
  const key = localModelNameKey(modelId)
  return key ? t(key) : null
}

/**
 * Resolves localized model name. When locale is supplied, resolves strictly for
 * that locale without reading currentLocale; otherwise falls back to active UI locale.
 */
export function localModelDisplayName(model: LocalModelDisplaySource, locale?: string): string {
  const key = localModelNameKey(model.id)
  return key ? (locale ? tForLocale(key, locale) : t(key)) : model.name
}

export function localModelDisplayDescription(model: LocalModelDisplaySource, locale?: string): string {
  const key = LOCAL_MODEL_KEYS[model.id]?.description
  return key ? (locale ? tForLocale(key, locale) : t(key)) : model.description || ''
}

export function localModelDisplayLanguages(model: LocalModelDisplaySource, locale?: string): string {
  const key = LOCAL_MODEL_KEYS[model.id]?.languages
  return key ? (locale ? tForLocale(key, locale) : t(key)) : model.languages_label || ''
}

/** 新记录按稳定 code 翻译；老记录没有 code 时保留当时写入的原文。 */
export function historyFailureReasonDisplay(record: {
  failReasonCode?: HistoryFailReasonCode
  failReason?: string
}): string {
  const key = record.failReasonCode ? HISTORY_FAILURE_KEYS[record.failReasonCode] : undefined
  return key ? t(key) : record.failReason || ''
}

/**
 * AI stage was requested but did not apply (provider error, empty answer, incomplete
 * profile). History shows this mark instead of hiding the AI row, so a silent fallback
 * to raw text is visible after the fact. Applied/skipped/legacy records get no mark.
 */
export function historyAiNotAppliedDisplay(status?: HistoryRecord['aiStatus']): string {
  if (status === 'failed') return t('record.aiNotAppliedFailed')
  if (status === 'unavailable') return t('record.aiNotAppliedUnavailable')
  return ''
}
