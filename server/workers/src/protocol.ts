export interface TextContext {
  source: string
  text_before: string
  selected_text: string
  text_after: string
}

export interface AsrMetadata {
  engine: string
  model: string
}

export interface StartOptions {
  source: string
  language: string | null
  hotwords: string[]
  textContext: TextContext | null
  disableAi: boolean
  deviceId: string
}

export interface StartValidationSuccess {
  ok: true
  options: StartOptions
}

export interface StartValidationFailure {
  ok: false
  code: string
  message: string
}

export type StartValidation = StartValidationSuccess | StartValidationFailure

const MAX_LANGUAGE_CHARS = 64
export const MAX_CONTROL_FRAME_BYTES = 256 * 1024
const MAX_SYSTEM_PROMPT_CHARS = 32_000
const MAX_HOTWORDS = 2_000
const MAX_HOTWORD_CHARS = 128
const MAX_HOTWORDS_TOTAL_CHARS = 32_000
const MAX_SOURCE_CHARS = 64
const MAX_TEXT_BEFORE_CHARS = 500
const MAX_SELECTED_TEXT_CHARS = 6_000
const MAX_TEXT_AFTER_CHARS = 300
const MAX_DEVICE_ID_CHARS = 256

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function codePointLength(value: string): number {
  return Array.from(value).length
}

function sliceCodePoints(value: string, limit: number, tail = false): string {
  const points = Array.from(value)
  return (tail ? points.slice(-limit) : points.slice(0, limit)).join('')
}

function readText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\x00/g, '') : ''
}

function readTextField(data: Record<string, unknown>, key: string, limit: number, tail = false): string {
  return sliceCodePoints(readText(data[key]), limit, tail)
}

export function normalizeTextContext(value: unknown): TextContext | null {
  if (!isRecord(value)) return null
  if (Boolean(value.selection_truncated ?? value.selectionTruncated)) return null

  const normalized: TextContext = {
    source: readTextField(value, 'source', MAX_SOURCE_CHARS),
    text_before: readTextField(value, 'text_before', MAX_TEXT_BEFORE_CHARS, true),
    selected_text: readTextField(value, 'selected_text', MAX_SELECTED_TEXT_CHARS),
    text_after: readTextField(value, 'text_after', MAX_TEXT_AFTER_CHARS),
  }

  if (!normalized.text_before && !normalized.selected_text && !normalized.text_after) {
    return null
  }

  return normalized
}

function validateSystemPrompt(value: unknown): StartValidationFailure | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    return { ok: false, code: 'invalid_system_prompt', message: 'system_prompt must be a string' }
  }
  if (codePointLength(value) > MAX_SYSTEM_PROMPT_CHARS) {
    return {
      ok: false,
      code: 'system_prompt_too_long',
      message: `system_prompt is too long (max ${MAX_SYSTEM_PROMPT_CHARS} characters)`,
    }
  }
  return null
}

function validateHotwords(value: unknown): StartValidationFailure | null {
  if (value === undefined || value === null || !Array.isArray(value)) return null
  if (value.length > MAX_HOTWORDS) {
    return {
      ok: false,
      code: 'too_many_hotwords',
      message: `too many hotwords (max ${MAX_HOTWORDS})`,
    }
  }

  let totalChars = 0
  for (const hotword of value) {
    if (typeof hotword !== 'string') {
      return { ok: false, code: 'invalid_hotwords', message: 'hotwords must contain only strings' }
    }
    try {
      encodeURIComponent(hotword)
    } catch {
      return { ok: false, code: 'invalid_hotword', message: 'hotword contains invalid Unicode' }
    }
    const length = codePointLength(hotword)
    if (length > MAX_HOTWORD_CHARS) {
      return {
        ok: false,
        code: 'hotword_too_long',
        message: `hotword is too long (max ${MAX_HOTWORD_CHARS} characters)`,
      }
    }
    totalChars += length
    if (totalChars > MAX_HOTWORDS_TOTAL_CHARS) {
      return {
        ok: false,
        code: 'hotwords_too_long',
        message: `hotwords are too long (max ${MAX_HOTWORDS_TOTAL_CHARS} characters total)`,
      }
    }
  }

  return null
}

function validateLanguage(value: unknown): StartValidationFailure | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    return { ok: false, code: 'invalid_language', message: 'language must be a string' }
  }
  if (codePointLength(value) > MAX_LANGUAGE_CHARS) {
    return {
      ok: false,
      code: 'language_too_long',
      message: `language is too long (max ${MAX_LANGUAGE_CHARS} characters)`,
    }
  }
  return null
}

function readDeviceId(value: unknown): string {
  if (!isRecord(value)) return ''
  const raw = value.device_id ?? value.deviceId
  return typeof raw === 'string' ? sliceCodePoints(raw.trim(), MAX_DEVICE_ID_CHARS) : ''
}

export function validateStart(payload: unknown): StartValidation {
  const fields = isRecord(payload) ? payload : {}

  const systemPromptError = validateSystemPrompt(fields.system_prompt)
  if (systemPromptError) return systemPromptError

  const hotwordsError = validateHotwords(fields.hotwords)
  if (hotwordsError) return hotwordsError

  const languageError = validateLanguage(fields.language)
  if (languageError) return languageError

  const rawLanguage = typeof fields.language === 'string' ? fields.language.trim() : ''
  const source = typeof fields.source === 'string'
    ? sliceCodePoints(fields.source.trim(), MAX_SOURCE_CHARS)
    : 'live'

  return {
    ok: true,
    options: {
      source: source || 'live',
      language: rawLanguage || null,
      hotwords: Array.isArray(fields.hotwords)
        ? fields.hotwords.filter((item): item is string => typeof item === 'string')
        : [],
      textContext: normalizeTextContext(fields.text_context),
      disableAi: Boolean(fields.disable_ai),
      deviceId: readDeviceId(fields.client_meta),
    },
  }
}

export function commandName(payload: unknown): string | null {
  if (!isRecord(payload)) return null
  const command = payload.cmd ?? payload.event
  return typeof command === 'string' ? command : null
}

export function buildFinal(
  asrText: string,
  asrMs: number,
  durationSec: number,
  textContext: TextContext | null,
  asr: AsrMetadata,
): Record<string, unknown> {
  const selectedText = textContext?.selected_text || ''
  const llmText = selectedText || asrText
  const llmDebug: Record<string, unknown> = { skipped: true }
  if (selectedText) llmDebug.selected_edit_skipped = true

  return {
    type: 'final',
    asr_text: asrText,
    llm_text: llmText,
    asr_ms: asrMs,
    llm_ms: 0,
    duration_sec: durationSec,
    asr_engine: asr.engine,
    asr_model: asr.model,
    llm_debug: llmDebug,
    context_applied: textContext ? false : null,
  }
}

export function buildSilentFinal(durationSec: number, asr: AsrMetadata): Record<string, unknown> {
  return {
    type: 'final',
    asr_text: '',
    llm_text: '',
    asr_ms: 0,
    llm_ms: 0,
    duration_sec: durationSec,
    asr_engine: asr.engine,
    asr_model: asr.model,
    llm_debug: {},
    context_applied: null,
  }
}
