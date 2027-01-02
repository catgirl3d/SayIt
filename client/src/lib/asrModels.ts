import type { SpeechInputLanguage } from '@/services/speechInputLanguage'

// Pinned to v1.5: the bare flux-general-multi alias still serves v1.0, which rejects uk and zh-CN.
// ⚠️ Keep this a single-line declaration: ts_flux_model_matches_rust_default in
// client/src-tauri/src/providers/asr_deepgram_flux_protocol.rs reconciles it with Rust FLUX_DEFAULT_MODEL.
export const DEEPGRAM_FLUX_MODEL = 'flux-general-multi-v1.5'

// SayIt speech language -> Deepgram Flux language_hint code. Every explicit SayIt
// language must be listed, so adding a UI language fails this type check until
// Flux support is decided. Deepgram rejects the bare `zh` code.
// ⚠️ Keep one `language: 'code'` entry per line: ts_flux_language_hints_match_rust_resolution
// in client/src-tauri/src/providers/asr_deepgram_flux_protocol.rs parses this block and checks
// each code against the Rust resolver.
const DEEPGRAM_FLUX_LANGUAGE_HINTS = {
  ru: 'ru',
  uk: 'uk',
  en: 'en',
  de: 'de',
  zh: 'zh-CN',
} as const satisfies Record<Exclude<SpeechInputLanguage, 'auto'>, string>

export const DEEPGRAM_FLUX_LANGUAGES = Object.keys(
  DEEPGRAM_FLUX_LANGUAGE_HINTS,
) as readonly (keyof typeof DEEPGRAM_FLUX_LANGUAGE_HINTS)[]

export type HotwordDelivery =
  | 'vocabulary'
  | 'context'
  | 'instruction'
  | 'protocol_has_no_slot'
  | 'not_wired_up'
  | 'unknown_provider'

export type FoldedHotwordDelivery = 'sent' | 'not_sent' | 'undecided'

export interface AsrHotwordCapability {
  delivery: HotwordDelivery
  clientCap: number | null
}

export type HotwordCapabilityNoteKey =
  | 'dict.note.doubao'
  | 'dict.note.qwenRealtime'
  | 'dict.note.deepgram'
  | 'dict.note.groq'
  | 'dict.note.openai'
  | 'dict.note.openrouter'
  | 'dict.note.server'

const HOTWORD_CAPABILITY_NOTE_KEYS: Record<string, HotwordCapabilityNoteKey> = {
  doubao: 'dict.note.doubao',
  doubao_v2: 'dict.note.doubao',
  qwen_realtime: 'dict.note.qwenRealtime',
  deepgram: 'dict.note.deepgram',
  groq_whisper: 'dict.note.groq',
  openai_transcribe: 'dict.note.openai',
  openrouter_transcribe: 'dict.note.openrouter',
  server: 'dict.note.server',
}

export function hotwordCapabilityNoteKey(provider: string): HotwordCapabilityNoteKey | null {
  return HOTWORD_CAPABILITY_NOTE_KEYS[provider] ?? null
}

export function foldHotwordDelivery(delivery: HotwordDelivery): FoldedHotwordDelivery {
  const folded: Record<HotwordDelivery, FoldedHotwordDelivery> = {
    vocabulary: 'sent',
    context: 'sent',
    instruction: 'sent',
    not_wired_up: 'not_sent',
    protocol_has_no_slot: 'not_sent',
    unknown_provider: 'undecided',
  }
  return folded[delivery]
}

// These model allowlists mirror the Rust request gates.
const MODEL_GATED_HOTWORD_MODELS: Record<string, readonly string[]> = {
  openai_transcribe: ['gpt-transcribe'],
  openrouter_transcribe: [
    'openai/gpt-transcribe',
    'deepgram/nova-3',
    'x-ai/grok-stt-2.0',
    'nvidia/nemotron-3.5-transcribe',
    'google/gemini-3.5-transcribe',
  ],
}

export function hotwordDeliveryForModel(
  provider: string,
  model: string | null | undefined,
  delivery: HotwordDelivery,
): HotwordDelivery {
  const supportedModels = Object.prototype.hasOwnProperty.call(MODEL_GATED_HOTWORD_MODELS, provider)
    ? MODEL_GATED_HOTWORD_MODELS[provider]
    : undefined
  if (supportedModels === undefined || model === null || model === undefined) return delivery
  return supportedModels.includes(model) ? delivery : 'protocol_has_no_slot'
}

export function hotwordSupportDependsOnModel(provider: string): boolean {
  return Object.prototype.hasOwnProperty.call(MODEL_GATED_HOTWORD_MODELS, provider)
}

/** Mirrors the model-specific hotword request caps enforced by the Rust ASR transports. */
export function hotwordClientCapForModel(
  provider: string,
  model: string | null | undefined,
  cap: number | null,
): number | null {
  if (cap === null || model === null || model === undefined) return cap
  if (provider === 'openrouter_transcribe' && model === 'deepgram/nova-3') return Math.min(cap, 100)
  return cap
}

export const CUSTOM_ASR_PROVIDER = 'openai_compat' as const

export function formatCustomAsrHistoryProvider(model: string): string {
  return `${CUSTOM_ASR_PROVIDER}:${model}`
}

/**
 * Persisted ASR label for a result. Custom endpoints keep their model prefix;
 * every other provider records the model the request actually used, falling back
 * to the engine key and then to the generic cloud marker.
 */
export function formatAsrHistoryProvider(engine?: string, model?: string): string {
  if (engine === CUSTOM_ASR_PROVIDER && model) return formatCustomAsrHistoryProvider(model)
  return model || engine || 'cloud'
}

export const QWEN_OMNI_35_PLUS_MODEL = 'qwen3.5-omni-plus-realtime'
export const QWEN_OMNI_35_FLASH_MODEL = 'qwen3.5-omni-flash-realtime'
export const QWEN_OMNI_38_REALTIME_MODEL = 'qwen3.8-omni-flash-realtime'

/** ASR provider key → the Qwen Omni model ID that requests send. */
const QWEN_OMNI_MODEL_MAP: Record<string, string> = {
  qwen_omni_plus: QWEN_OMNI_35_PLUS_MODEL,
  qwen_omni_35_plus: QWEN_OMNI_35_PLUS_MODEL,
  qwen_omni_35_flash: QWEN_OMNI_35_FLASH_MODEL,
  qwen_omni_38_realtime: QWEN_OMNI_38_REALTIME_MODEL,
  qwen_omni_flash: 'qwen3-omni-flash-realtime',
  qwen_omni_turbo: 'qwen-omni-turbo-realtime',
}

/** 判断是否为 Qwen Omni 系列模型 */
export function isQwenOmniProvider(provider: string): boolean {
  return provider.startsWith('qwen_omni')
}

/** 根据供应商 key 解析 Qwen Omni 模型 ID，非 Omni 返回 undefined */
export function resolveQwenOmniModel(provider: string): string | undefined {
  return QWEN_OMNI_MODEL_MAP[provider]
}

export const ELEVENLABS_ASR_MODEL = 'scribe_v3'
export const SONIOX_ASR_MODEL = 'stt-async-v6'
export const GEMINI_BATCH_MODEL = 'gemini-transcribe-1'
export const GEMINI_LIVE_MODEL = 'gemini-transcribe-live-1'

/** ASR provider key → model ID shown to the user */
const ASR_DISPLAY_MODEL_MAP: Record<string, string> = {
  doubao_v2: 'Doubao-Seed-ASR-2.0',
  doubao: 'Doubao-Seed-ASR',
  qwen: 'qwen3-asr-flash',
  qwen_realtime: 'qwen3-asr-flash-realtime',
  qwen_audio_stream: 'qwen-audio-3.1-asr-flash-streaming',
  mimo: 'mimo-v2.5-asr',
  groq_whisper: 'whisper-large-v3-turbo',
  openai_transcribe: 'gpt-transcribe',
  gemini_transcribe: GEMINI_BATCH_MODEL,
  gemini_live: GEMINI_LIVE_MODEL,
  openrouter_transcribe: 'openai/gpt-transcribe',
  deepgram: 'nova-3',
  deepgram_flux: DEEPGRAM_FLUX_MODEL,
  elevenlabs: ELEVENLABS_ASR_MODEL,
  soniox: SONIOX_ASR_MODEL,
  ...QWEN_OMNI_MODEL_MAP,
}

/** Resolve an internal provider key to the model name shown in the UI. */
export function resolveAsrDisplayModel(providerKey: string): string {
  return ASR_DISPLAY_MODEL_MAP[providerKey] || providerKey || 'unknown'
}

/** Whether an ASR provider may support live transcription, ignoring runtime prerequisites.
 * qwen3-asr-flash (qwen) is a non-streaming HTTP model; only qwen3-asr-flash-realtime
 * and Qwen Audio 3.1 support streaming among the Qwen providers. Gemini Live uses the
 * native Live API WebSocket transport. */
export function isStreamingDisplayCapable(provider: string): boolean {
  return provider === 'doubao_v2' || provider === 'qwen_realtime' || provider === 'qwen_audio_stream'
    || provider === 'deepgram' || provider === 'gemini_live'
}

/**
 * Whether live transcription is ready for the current configuration, including runtime prerequisites.
 * - doubao_v2 is enabled directly; the server checks whether streaming ASR 2.0 is available.
 * - qwen_audio_stream (qwen-audio-3.1-asr-flash-streaming) does not require a workspace ID
 *   in this existing UI flow. The historical generic-host probe covered 3.0 only and is not
 *   a live check of 3.1.
 * - qwen_realtime (qwen3-asr-flash-realtime) requires a Beijing workspace ID for its regional endpoint.
 * - qwen (qwen3-asr-flash) is non-streaming and does not support live captions.
 * - Deepgram Nova-3 profiles provide the normal-dictation live-display path and need nothing
 *   beyond the API key; Flux is live-only and intentionally excluded from this gate.
 * - gemini_live streams over the native Gemini Live API and needs nothing beyond the API key.
 */
export function isStreamingDisplayReady(provider: string, qwenWorkspaceId?: string): boolean {
  if (provider === 'doubao_v2') return true
  if (provider === 'deepgram') return true
  if (provider === 'gemini_live') return true
  if (provider === 'qwen_audio_stream') return true
  if (provider === 'qwen_realtime') {
    return Boolean(qwenWorkspaceId && qwenWorkspaceId.trim())
  }
  return false
}

/** Whether a cloud ASR provider can run live computer-audio recognition. Deepgram profiles open a
 * live stream today; every other provider keeps batch recognition. Shared by the runtime gate in
 * CloudAPIProvider.openLive and by the Computer subtitles page so both stay in sync. */
export function isLiveRecognitionProvider(provider: string): boolean {
  return provider === 'deepgram' || provider === 'deepgram_flux'
}

/** Flux can only be used by the Computer subtitles live-recognition path. */
export function isLiveOnlyAsrProvider(provider: string): boolean {
  return provider === 'deepgram_flux'
}

export function resolveCloudAsrLanguageRequest(provider: string, language: SpeechInputLanguage): string | undefined {
  if (provider === 'groq_whisper') return language === 'auto' ? undefined : language
  if (provider === 'mimo') return language === 'zh' || language === 'en' ? language : undefined
  // Nova-3 recognizes every SayIt language explicitly (ru, uk, en, de, zh); only
  // "auto" falls through to its multilingual code-switching mode.
  if (provider === 'deepgram') return language === 'auto' ? undefined : language
  if (provider === 'deepgram_flux') {
    return language === 'auto' ? undefined : DEEPGRAM_FLUX_LANGUAGE_HINTS[language]
  }
  if (provider === 'elevenlabs') return language === 'auto' ? undefined : language
  if (provider === 'soniox') return language === 'auto' ? undefined : language
  if (provider === 'qwen_realtime') return language === 'auto' ? undefined : language
  return undefined
}

export function getCloudAsrSupportedLanguages(provider: string): readonly SpeechInputLanguage[] | null {
  if (provider === 'groq_whisper') return ['ru', 'uk', 'en', 'de', 'zh']
  if (provider === 'mimo') return ['zh', 'en']
  if (provider === 'deepgram') return ['ru', 'uk', 'en', 'de', 'zh']
  if (provider === 'deepgram_flux') return DEEPGRAM_FLUX_LANGUAGES
  if (provider === 'elevenlabs') return ['ru', 'uk', 'en', 'de', 'zh']
  if (provider === 'gemini_live') return ['ru', 'uk', 'en', 'de', 'zh']
  if (provider === 'soniox') return ['ru', 'uk', 'en', 'de', 'zh']
  return null
}

/**
 * Whether a model language list covers the selected speech language.
 * Returns null when there is nothing to badge: 'auto' lets the engine
 * detect the language, and a missing list means support is unknown.
 */
export function modelSupportsSpeechLanguage(
  languages: readonly string[] | undefined | null,
  language: SpeechInputLanguage,
): boolean | null {
  if (language === 'auto' || languages === undefined || languages === null) return null
  return languages.includes(language)
}

/**
 * Put models that support the requested language first without changing the
 * catalog order within each support group. Unknown metadata stays ahead of
 * models explicitly marked as unsupported.
 */
export function sortModelsBySpeechLanguageSupport<T extends { languages?: readonly string[] | null }>(
  models: readonly T[],
  language: Exclude<SpeechInputLanguage, 'auto'>,
): T[] {
  const supportRank = (support: boolean | null): number => {
    if (support === true) return 0
    if (support === null) return 1
    return 2
  }

  return models
    .map((model, index) => ({
      model,
      index,
      rank: supportRank(modelSupportsSpeechLanguage(model.languages, language)),
    }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ model }) => model)
}

/**
 * Display-only language for the compatibility badge: the selected speech
 * language, or — when it is 'auto' — the interface language mapped to an
 * ASR code. Never affects recognition; the engine still gets 'auto'.
 */
export function resolveBadgeLanguage(
  speechLanguage: SpeechInputLanguage,
  uiLocale: string,
): Exclude<SpeechInputLanguage, 'auto'> {
  if (speechLanguage !== 'auto') return speechLanguage
  if (uiLocale === 'uk') return 'uk'
  return 'en'
}

/**
 * Build the `extra` payload for a cloud ASR request. Omni providers carry the
 * resolved model ID plus system-prompt instructions. OpenAI, Gemini, OpenRouter,
 * custom endpoints, Groq, Deepgram and ElevenLabs carry a model and/or a language; MiMo,
 * Soniox and Qwen realtime carry the language when one is set. Providers without
 * any of these fields need no payload.
 */
export function buildCloudAsrExtra(
  provider: string,
  language: SpeechInputLanguage,
  omniInstructions?: string,
  selectedModel?: string,
): Record<string, unknown> | undefined {
  if (isQwenOmniProvider(provider)) {
    return { model: resolveQwenOmniModel(provider), instructions: omniInstructions }
  }
  if (
    provider === 'openai_transcribe'
    || provider === 'gemini_transcribe'
    || provider === 'gemini_live'
    || provider === 'openrouter_transcribe'
    || provider === CUSTOM_ASR_PROVIDER
  ) {
    return {
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(language === 'auto' ? {} : { language }),
    }
  }
  const requestLanguage = resolveCloudAsrLanguageRequest(provider, language)
  if (provider === 'groq_whisper' || provider === 'deepgram' || provider === 'deepgram_flux' || provider === 'elevenlabs') {
    if (!selectedModel && !requestLanguage) return undefined
    return {
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(requestLanguage ? { language: requestLanguage } : {}),
    }
  }
  return requestLanguage ? { language: requestLanguage } : undefined
}
