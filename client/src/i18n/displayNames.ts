import type { HistoryFailReasonCode, HistoryRecord, PromptPreset } from '@/services/store'
import type { AppPromptRule } from '@/services/personalization/types'
import { LOCAL_MODEL_CATALOG_BY_ID } from '@/lib/localModelCatalog'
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

const HISTORY_FAILURE_KEYS: Record<HistoryFailReasonCode, TranslationKey> = {
  no_transcript: 'recorder.noTranscript',
  empty_after_processing: 'recorder.emptyAfterProcessing',
  processing_timeout: 'recorder.processingTimeoutTitle',
  provider_timeout: 'err.provider.timeout',
  provider_unreachable: 'err.provider.unreachable',
  provider_bad_key: 'err.provider.badKey',
  provider_insufficient_balance: 'err.provider.insufficientBalance',
  provider_invalid_audio: 'err.provider.invalidAudio',
  provider_bad_request: 'err.provider.badRequest',
  provider_forbidden: 'err.provider.forbidden',
  provider_rate_limit: 'err.provider.rateLimit',
  provider_no_model: 'err.provider.noModel',
  server_quota_exceeded: 'err.server.quotaExceeded',
  server_busy: 'err.server.busy',
  server_asr_unavailable: 'err.server.asrUnavailable',
  server_timeout: 'err.server.timeout',
  server_recognition_failed: 'err.server.recognitionFailed',
  local_asr_failed: 'err.local.asrFailed',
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

function localModelDisplayKeys(modelId: string) {
  return LOCAL_MODEL_CATALOG_BY_ID.get(modelId)?.display
}

function localModelNameKey(modelId: string): TranslationKey | undefined {
  return localModelDisplayKeys(modelId)?.name
}

/** Localized name for a mapped model id, or null when the id is not in the built-in registry. */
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
  const key = localModelDisplayKeys(model.id)?.description
  return key ? (locale ? tForLocale(key, locale) : t(key)) : model.description || ''
}

export function localModelDisplayLanguages(model: LocalModelDisplaySource, locale?: string): string {
  const key = localModelDisplayKeys(model.id)?.languages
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
