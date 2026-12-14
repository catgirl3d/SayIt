import { describe, it, expect } from 'vitest'
import en from '@/i18n/locales/en.json'
import uk from '@/i18n/locales/uk.json'
import * as asrModels from '../asrModels'
import {
  buildCloudAsrExtra,
  DEEPGRAM_FLUX_LANGUAGES,
  getCloudAsrSupportedLanguages,
  hotwordCapabilityNoteKey,
  hotwordClientCapForModel,
  hotwordDeliveryForModel,
  hotwordSupportDependsOnModel,
  isLiveOnlyAsrProvider,
  isLiveRecognitionProvider,
  isQwenOmniProvider,
  isStreamingDisplayCapable,
  isStreamingDisplayReady,
  modelSupportsSpeechLanguage,
  resolveBadgeLanguage,
  resolveCloudAsrLanguageRequest,
  resolveQwenOmniModel,
  resolveAsrDisplayModel,
  sortModelsBySpeechLanguageSupport,
  validateLiveSourceLanguage,
} from '../asrModels'

describe('isQwenOmniProvider', () => {
  it('识别 Qwen Omni 系列', () => {
    expect(isQwenOmniProvider('qwen_omni_plus')).toBe(true)
    expect(isQwenOmniProvider('qwen_omni_35_plus')).toBe(true)
    expect(isQwenOmniProvider('qwen_omni_35_flash')).toBe(true)
    expect(isQwenOmniProvider('qwen_omni_38_realtime')).toBe(true)
    expect(isQwenOmniProvider('qwen_omni_flash')).toBe(true)
    expect(isQwenOmniProvider('qwen_omni_turbo')).toBe(true)
  })

  it('非 Omni 返回 false', () => {
    expect(isQwenOmniProvider('doubao_v2')).toBe(false)
    expect(isQwenOmniProvider('qwen')).toBe(false)
    expect(isQwenOmniProvider('')).toBe(false)
  })
})

describe('resolveQwenOmniModel', () => {
  it('返回正确的模型 ID', () => {
    expect(resolveQwenOmniModel('qwen_omni_35_plus')).toBe('qwen3.5-omni-plus-realtime')
    expect(resolveQwenOmniModel('qwen_omni_35_flash')).toBe('qwen3.5-omni-flash-realtime')
    expect(resolveQwenOmniModel('qwen_omni_38_realtime')).toBe('qwen3.8-omni-flash-realtime')
    expect(resolveQwenOmniModel('qwen_omni_flash')).toBe('qwen3-omni-flash-realtime')
    expect(resolveQwenOmniModel('qwen_omni_turbo')).toBe('qwen-omni-turbo-realtime')
  })

  it('非 Omni 返回 undefined', () => {
    expect(resolveQwenOmniModel('doubao_v2')).toBeUndefined()
    expect(resolveQwenOmniModel('qwen')).toBeUndefined()
  })
})

describe('resolveAsrDisplayModel', () => {
  it('映射已知供应商', () => {
    expect(resolveAsrDisplayModel('doubao_v2')).toBe('Doubao-Seed-ASR-2.0')
    expect(resolveAsrDisplayModel('qwen')).toBe('qwen3-asr-flash')
    expect(resolveAsrDisplayModel('qwen_audio_stream')).toBe('qwen-audio-3.1-asr-flash-streaming')
    expect(resolveAsrDisplayModel('mimo')).toBe('mimo-v2.5-asr')
    expect(resolveAsrDisplayModel('groq_whisper')).toBe('whisper-large-v3-turbo')
    expect(resolveAsrDisplayModel('gemini_live')).toBe('gemini-3.5-transcribe-live')
    expect(resolveAsrDisplayModel('deepgram')).toBe('nova-3')
    expect(resolveAsrDisplayModel('deepgram_flux')).toBe('flux-general-multi')
    expect(resolveAsrDisplayModel('elevenlabs')).toBe('scribe_v3')
    expect(resolveAsrDisplayModel('soniox')).toBe('stt-async-v6')
    expect(resolveAsrDisplayModel('qwen_omni_35_plus')).toBe('qwen3.5-omni-plus-realtime')
    expect(resolveAsrDisplayModel('qwen_omni_38_realtime')).toBe('qwen3.8-omni-flash-realtime')
  })

  it('maps legacy and streaming provider keys to their display models', () => {
    expect(resolveAsrDisplayModel('doubao')).toBe('Doubao-Seed-ASR')
    expect(resolveAsrDisplayModel('qwen_realtime')).toBe('qwen3-asr-flash-realtime')
    expect(resolveAsrDisplayModel('qwen_audio_stream')).toBe('qwen-audio-3.1-asr-flash-streaming')
    expect(resolveAsrDisplayModel('qwen_omni_plus')).toBe('qwen3.5-omni-plus-realtime')
  })

  it('passes through providers and model IDs that are not engine keys', () => {
    for (const value of ['server', 'cloud', 'nova-3', 'qwen3.5-omni-plus-realtime', 'openai_compat']) {
      expect(resolveAsrDisplayModel(value), value).toBe(value)
    }
  })

  it('未知供应商返回原始 key', () => {
    expect(resolveAsrDisplayModel('custom_provider')).toBe('custom_provider')
  })

  it('空字符串返回 unknown', () => {
    expect(resolveAsrDisplayModel('')).toBe('unknown')
  })
})

describe('cloud ASR language capabilities', () => {
  it('resolves explicit language requests by provider', () => {
    expect(resolveCloudAsrLanguageRequest('groq_whisper', 'auto')).toBeUndefined()
    expect(resolveCloudAsrLanguageRequest('groq_whisper', 'ru')).toBe('ru')
    expect(resolveCloudAsrLanguageRequest('groq_whisper', 'de')).toBe('de')
    expect(resolveCloudAsrLanguageRequest('mimo', 'zh')).toBe('zh')
    expect(resolveCloudAsrLanguageRequest('mimo', 'ru')).toBeUndefined()
    expect(resolveCloudAsrLanguageRequest('deepgram', 'ru')).toBe('ru')
    expect(resolveCloudAsrLanguageRequest('deepgram', 'uk')).toBe('uk')
    expect(resolveCloudAsrLanguageRequest('deepgram', 'en')).toBe('en')
    expect(resolveCloudAsrLanguageRequest('deepgram', 'de')).toBe('de')
    expect(resolveCloudAsrLanguageRequest('deepgram', 'zh')).toBe('zh')
    expect(resolveCloudAsrLanguageRequest('deepgram', 'auto')).toBeUndefined()
    expect(resolveCloudAsrLanguageRequest('deepgram_flux', 'ru')).toBe('ru')
    expect(resolveCloudAsrLanguageRequest('deepgram_flux', 'de')).toBe('de')
    expect(resolveCloudAsrLanguageRequest('deepgram_flux', 'auto')).toBeUndefined()
    expect(resolveCloudAsrLanguageRequest('deepgram_flux', 'uk')).toBeUndefined()
    for (const language of ['ru', 'uk', 'en', 'de', 'zh'] as const) {
      expect(resolveCloudAsrLanguageRequest('elevenlabs', language)).toBe(language)
    }
    expect(resolveCloudAsrLanguageRequest('elevenlabs', 'auto')).toBeUndefined()
    expect(resolveCloudAsrLanguageRequest('soniox', 'ru')).toBe('ru')
    expect(resolveCloudAsrLanguageRequest('soniox', 'uk')).toBe('uk')
    expect(resolveCloudAsrLanguageRequest('soniox', 'en')).toBe('en')
    expect(resolveCloudAsrLanguageRequest('soniox', 'de')).toBe('de')
    expect(resolveCloudAsrLanguageRequest('soniox', 'zh')).toBe('zh')
    expect(resolveCloudAsrLanguageRequest('soniox', 'auto')).toBeUndefined()
    for (const provider of ['doubao_v2', 'qwen', 'qwen_omni_plus']) {
      for (const language of ['auto', 'ru', 'uk', 'en', 'de', 'zh'] as const) {
        expect(resolveCloudAsrLanguageRequest(provider, language)).toBeUndefined()
      }
    }
  })

  it('passes qwen_realtime language through the shared extra builder and omits auto', () => {
    expect(resolveCloudAsrLanguageRequest('qwen_realtime', 'uk')).toBe('uk')
    expect(resolveCloudAsrLanguageRequest('qwen_realtime', 'auto')).toBeUndefined()
    expect(buildCloudAsrExtra('qwen_realtime', 'uk')).toEqual({ language: 'uk' })
    expect(buildCloudAsrExtra('qwen_realtime', 'auto')).toBeUndefined()
  })

  it('reports provider-supported explicit languages', () => {
    expect(getCloudAsrSupportedLanguages('groq_whisper')).toEqual(['ru', 'uk', 'en', 'de', 'zh'])
    expect(getCloudAsrSupportedLanguages('mimo')).toEqual(['zh', 'en'])
    expect(getCloudAsrSupportedLanguages('deepgram')).toEqual(['ru', 'uk', 'en', 'de', 'zh'])
    expect(getCloudAsrSupportedLanguages('deepgram_flux')).toEqual(['ru', 'en', 'de'])
    expect(getCloudAsrSupportedLanguages('elevenlabs')).toEqual(['ru', 'uk', 'en', 'de', 'zh'])
    expect(getCloudAsrSupportedLanguages('gemini_live')).toEqual(['ru', 'uk', 'en', 'de', 'zh'])
    expect(getCloudAsrSupportedLanguages('soniox')).toEqual(['ru', 'uk', 'en', 'de', 'zh'])
    expect(getCloudAsrSupportedLanguages('qwen')).toBeNull()
  })

  it('uses one canonical Flux language tuple and validates only Flux source languages', () => {
    expect(getCloudAsrSupportedLanguages('deepgram_flux')).toBe(DEEPGRAM_FLUX_LANGUAGES)
    expect(DEEPGRAM_FLUX_LANGUAGES).toEqual(['ru', 'en', 'de'])

    for (const language of ['auto', 'ru', 'en', 'de'] as const) {
      expect(validateLiveSourceLanguage('deepgram_flux', language)).toBeNull()
    }
    expect(validateLiveSourceLanguage('deepgram_flux', 'uk')).toBe('asr.err.deepgramFluxLanguageUnsupported')
    expect(validateLiveSourceLanguage('deepgram_flux', 'zh')).toBe('asr.err.deepgramFluxLanguageUnsupported')
    expect(validateLiveSourceLanguage('deepgram', 'uk')).toBeNull()
    expect(validateLiveSourceLanguage('openai_transcribe', 'zh')).toBeNull()
  })
})

describe('streaming display readiness', () => {
  it('marks Deepgram as streaming-capable and ready with just an API key', () => {
    expect(isStreamingDisplayCapable('deepgram')).toBe(true)
    expect(isStreamingDisplayReady('deepgram')).toBe(true)
  })

  it('marks Gemini Live as streaming-capable and ready with just an API key', () => {
    expect(isStreamingDisplayCapable('gemini_live')).toBe(true)
    expect(isStreamingDisplayReady('gemini_live')).toBe(true)
  })

  it('keeps the Qwen realtime workspace requirement', () => {
    expect(isStreamingDisplayReady('qwen_realtime')).toBe(false)
    expect(isStreamingDisplayReady('qwen_realtime', 'ws-1')).toBe(true)
  })
})

describe('live computer-audio recognition support', () => {
  it('supports Deepgram Nova and Flux, but Flux remains live-only', () => {
    expect(isLiveRecognitionProvider('deepgram')).toBe(true)
    expect(isLiveRecognitionProvider('deepgram_flux')).toBe(true)
    expect(isLiveOnlyAsrProvider('deepgram_flux')).toBe(true)
    expect(isLiveOnlyAsrProvider('deepgram')).toBe(false)
    for (const provider of ['doubao_v2', 'qwen', 'qwen_realtime', 'qwen_audio_stream', 'mimo', 'groq_whisper', 'elevenlabs', 'gemini_live', 'soniox', '']) {
      expect(isLiveRecognitionProvider(provider), provider).toBe(false)
    }
    expect(isStreamingDisplayCapable('soniox')).toBe(false)
  })

  it('keeps Flux out of normal streaming-display capability and readiness', () => {
    expect(isStreamingDisplayCapable('deepgram_flux')).toBe(false)
    expect(isStreamingDisplayReady('deepgram_flux')).toBe(false)
  })
})

describe('modelSupportsSpeechLanguage', () => {
  it('returns null for auto: the engine detects the language itself', () => {
    expect(modelSupportsSpeechLanguage(['ru', 'en'], 'auto')).toBeNull()
    expect(modelSupportsSpeechLanguage([], 'auto')).toBeNull()
    expect(modelSupportsSpeechLanguage(null, 'auto')).toBeNull()
  })

  it('matches the model language list exactly', () => {
    expect(modelSupportsSpeechLanguage(['ru', 'uk', 'en', 'zh'], 'ru')).toBe(true)
    expect(modelSupportsSpeechLanguage(['zh', 'en'], 'ru')).toBe(false)
  })

  it('returns null for a missing list: support is unknown, not absent', () => {
    expect(modelSupportsSpeechLanguage(null, 'ru')).toBeNull()
    expect(modelSupportsSpeechLanguage(undefined, 'ru')).toBeNull()
  })

  it('treats an empty list as supporting nothing', () => {
    expect(modelSupportsSpeechLanguage([], 'en')).toBe(false)
  })
})

describe('sortModelsBySpeechLanguageSupport', () => {
  it('puts supported models first and preserves order within support groups', () => {
    const models = [
      { id: 'unsupported-first', languages: ['en'] },
      { id: 'unknown', languages: null },
      { id: 'supported-first', languages: ['ru'] },
      { id: 'supported-second', languages: ['ru'] },
      { id: 'unsupported-second', languages: [] },
    ]
    const original = [...models]

    const ordered = sortModelsBySpeechLanguageSupport(models, 'ru')

    expect(ordered.map((model) => model.id)).toEqual([
      'supported-first',
      'supported-second',
      'unknown',
      'unsupported-first',
      'unsupported-second',
    ])
    expect(models).toEqual(original)
  })
})

describe('resolveBadgeLanguage', () => {
  it('prefers the selected speech language', () => {
    expect(resolveBadgeLanguage('ru', 'uk')).toBe('ru')
    expect(resolveBadgeLanguage('en', 'zh-CN')).toBe('en')
  })

  it('falls back to the interface language when speech is auto', () => {
    expect(resolveBadgeLanguage('auto', 'zh-CN')).toBe('en')
    expect(resolveBadgeLanguage('auto', 'uk')).toBe('uk')
    expect(resolveBadgeLanguage('auto', 'en')).toBe('en')
  })
})

describe('buildCloudAsrExtra', () => {
  it('omni providers carry the resolved model and instructions, never a language code', () => {
    const omniExtra = buildCloudAsrExtra('qwen_omni_35_flash', 'ru')
    expect(omniExtra).toEqual({ model: 'qwen3.5-omni-flash-realtime', instructions: undefined })
    expect(omniExtra).not.toHaveProperty('language')
  })

  it('routes the 3.8 Omni provider with one exact realtime suffix', () => {
    expect(buildCloudAsrExtra('qwen_omni_38_realtime', 'uk', 'Keep the transcript faithful.')).toEqual({
      model: 'qwen3.8-omni-flash-realtime',
      instructions: 'Keep the transcript faithful.',
    })
  })

  it('explicit-language providers carry the resolved language code', () => {
    expect(buildCloudAsrExtra('groq_whisper', 'ru', undefined, 'whisper-large-v3')).toEqual({
      model: 'whisper-large-v3',
      language: 'ru',
    })
    expect(buildCloudAsrExtra('groq_whisper', 'auto', undefined, 'whisper-large-v3')).toEqual({
      model: 'whisper-large-v3',
    })
    expect(buildCloudAsrExtra('groq_whisper', 'ru')).toEqual({ language: 'ru' })
    expect(buildCloudAsrExtra('groq_whisper', 'auto')).toBeUndefined()
    expect(buildCloudAsrExtra('mimo', 'zh')).toEqual({ language: 'zh' })
    expect(buildCloudAsrExtra('mimo', 'uk')).toBeUndefined()
    expect(buildCloudAsrExtra('deepgram', 'ru', undefined, 'nova-3')).toEqual({
      model: 'nova-3',
      language: 'ru',
    })
    expect(buildCloudAsrExtra('deepgram', 'auto', undefined, 'nova-3')).toEqual({ model: 'nova-3' })
    expect(buildCloudAsrExtra('deepgram', 'uk', undefined, 'nova-3')).toEqual({
      model: 'nova-3',
      language: 'uk',
    })
    expect(buildCloudAsrExtra('deepgram', 'de', undefined, 'nova-3')).toEqual({
      model: 'nova-3',
      language: 'de',
    })
    expect(buildCloudAsrExtra('deepgram_flux', 'ru', undefined, 'flux-general-multi')).toEqual({
      model: 'flux-general-multi',
      language: 'ru',
    })
    expect(buildCloudAsrExtra('deepgram_flux', 'auto', undefined, 'flux-general-multi')).toEqual({
      model: 'flux-general-multi',
    })
    expect(buildCloudAsrExtra('deepgram_flux', 'uk', undefined, 'flux-general-multi')).toEqual({
      model: 'flux-general-multi',
    })
    expect(buildCloudAsrExtra('elevenlabs', 'uk', undefined, 'scribe_v3')).toEqual({
      model: 'scribe_v3',
      language: 'uk',
    })
    expect(buildCloudAsrExtra('elevenlabs', 'auto', undefined, 'scribe_v3')).toEqual({
      model: 'scribe_v3',
    })
    expect(buildCloudAsrExtra('soniox', 'uk')).toEqual({ language: 'uk' })
    expect(buildCloudAsrExtra('soniox', 'auto')).toBeUndefined()
    expect(buildCloudAsrExtra('groq_whisper', 'de', undefined, 'whisper-large-v3')).toEqual({
      model: 'whisper-large-v3',
      language: 'de',
    })
  })

  it('keeps language capability unknown for buffered providers while sending selected hints', () => {
    const providers = ['openai_transcribe', 'gemini_transcribe', 'openrouter_transcribe']
    for (const provider of providers) {
      expect(getCloudAsrSupportedLanguages(provider)).toBeNull()
    }
    expect(buildCloudAsrExtra('openai_transcribe', 'uk', undefined, 'gpt-transcribe')).toEqual({
      model: 'gpt-transcribe',
      language: 'uk',
    })
    expect(buildCloudAsrExtra('openrouter_transcribe', 'auto', undefined, 'openai/gpt-transcribe')).toEqual({
      model: 'openai/gpt-transcribe',
    })
  })

  it('providers without explicit language support get no extra payload', () => {
    for (const provider of ['doubao_v2', 'qwen']) {
      for (const language of ['auto', 'ru', 'uk', 'en', 'de', 'zh'] as const) {
        expect(buildCloudAsrExtra(provider, language)).toBeUndefined()
      }
    }
  })

  it('sends the selected buffered model and explicit language, omitting auto', () => {
    expect(buildCloudAsrExtra('openai_transcribe', 'uk', undefined, 'gpt-4o-transcribe')).toEqual({
      model: 'gpt-4o-transcribe',
      language: 'uk',
    })
    expect(buildCloudAsrExtra('gemini_transcribe', 'auto', undefined, 'gemini-3.5-transcribe')).toEqual({
      model: 'gemini-3.5-transcribe',
    })
    expect(buildCloudAsrExtra('gemini_live', 'uk', undefined, 'gemini-3.5-transcribe-live')).toEqual({
      model: 'gemini-3.5-transcribe-live',
      language: 'uk',
    })
    expect(buildCloudAsrExtra('gemini_live', 'auto', undefined, 'gemini-3.5-transcribe-live')).toEqual({
      model: 'gemini-3.5-transcribe-live',
    })
    expect(buildCloudAsrExtra('openrouter_transcribe', 'zh', undefined, 'qwen/qwen3-asr-1.7b')).toEqual({
      model: 'qwen/qwen3-asr-1.7b',
      language: 'zh',
    })
    expect(buildCloudAsrExtra('openai_compat', 'uk', undefined, 'local-audio-model')).toEqual({
      model: 'local-audio-model',
      language: 'uk',
    })
  })

  it('encodes custom provider and model together in the existing history provider field', () => {
    expect(asrModels.formatCustomAsrHistoryProvider('local-whisper')).toBe('openai_compat:local-whisper')
  })
})

describe('foldHotwordDelivery', () => {
  const fold = (asrModels as typeof asrModels & {
    foldHotwordDelivery?: (delivery: string) => string
  }).foldHotwordDelivery

  it.each([
    ['vocabulary', 'sent'],
    ['context', 'sent'],
    ['instruction', 'sent'],
    ['not_wired_up', 'not_sent'],
    ['protocol_has_no_slot', 'not_sent'],
    ['unknown_provider', 'undecided'],
  ])('maps %s to %s', (delivery, expected) => {
    expect(fold?.(delivery)).toBe(expected)
  })
})

describe('hotwordDeliveryForModel', () => {
  it('keeps OpenAI hotwords only for gpt-transcribe', () => {
    expect(hotwordDeliveryForModel('openai_transcribe', 'gpt-transcribe', 'vocabulary')).toBe('vocabulary')
    expect(hotwordDeliveryForModel('openai_transcribe', 'whisper-1', 'vocabulary')).toBe('protocol_has_no_slot')
  })

  it('keeps OpenRouter hotwords only for the supported models', () => {
    expect(hotwordDeliveryForModel('openrouter_transcribe', 'openai/gpt-transcribe', 'vocabulary')).toBe('vocabulary')
    expect(hotwordDeliveryForModel('openrouter_transcribe', 'deepgram/nova-3', 'vocabulary')).toBe('vocabulary')
    expect(hotwordDeliveryForModel('openrouter_transcribe', 'qwen/qwen-audio-3.1-asr-flash', 'vocabulary'))
      .toBe('protocol_has_no_slot')
    for (const model of [
      'x-ai/grok-stt-2.0',
      'nvidia/nemotron-3.5-transcribe',
      'google/gemini-3.5-transcribe',
    ]) {
      expect(hotwordDeliveryForModel('openrouter_transcribe', model, 'vocabulary')).toBe('vocabulary')
    }
  })

  it('leaves delivery unchanged when the model is unknown or the provider is not model-gated', () => {
    expect(hotwordDeliveryForModel('openai_transcribe', null, 'vocabulary')).toBe('vocabulary')
    expect(hotwordDeliveryForModel('openrouter_transcribe', undefined, 'vocabulary')).toBe('vocabulary')
    expect(hotwordDeliveryForModel('deepgram', 'nova-3', 'vocabulary')).toBe('vocabulary')
  })

  it('leaves inherited object names outside the model-gated provider list', () => {
    expect(hotwordSupportDependsOnModel('constructor')).toBe(false)
    expect(hotwordDeliveryForModel('constructor', 'model', 'context')).toBe('context')
  })
})

describe('hotwordSupportDependsOnModel', () => {
  it('marks only OpenAI and OpenRouter transcription providers as model-dependent', () => {
    expect(hotwordSupportDependsOnModel('openai_transcribe')).toBe(true)
    expect(hotwordSupportDependsOnModel('openrouter_transcribe')).toBe(true)
    expect(hotwordSupportDependsOnModel('gemini_transcribe')).toBe(false)
    expect(hotwordSupportDependsOnModel('deepgram')).toBe(false)
  })
})

describe('hotwordClientCapForModel', () => {
  it('limits OpenRouter Nova-3 to the Rust request cap without increasing lower caps', () => {
    expect(hotwordClientCapForModel('openrouter_transcribe', 'deepgram/nova-3', 1000)).toBe(100)
    expect(hotwordClientCapForModel('openrouter_transcribe', 'deepgram/nova-3', 50)).toBe(50)
  })

  it('keeps the OpenRouter gpt-transcribe cap unchanged', () => {
    expect(hotwordClientCapForModel('openrouter_transcribe', 'openai/gpt-transcribe', 1000)).toBe(1000)
  })

  it('keeps the incoming 1000 cap for OpenRouter models without a client-side reduction', () => {
    for (const model of [
      'x-ai/grok-stt-2.0',
      'nvidia/nemotron-3.5-transcribe',
      'google/gemini-3.5-transcribe',
      'qwen/qwen-audio-3.1-asr-flash',
    ]) {
      expect(hotwordClientCapForModel('openrouter_transcribe', model, 1000)).toBe(1000)
    }
  })

  it('keeps the cap unchanged for an unknown model or another provider', () => {
    expect(hotwordClientCapForModel('openrouter_transcribe', null, 1000)).toBe(1000)
    expect(hotwordClientCapForModel('openrouter_transcribe', undefined, 1000)).toBe(1000)
    expect(hotwordClientCapForModel('deepgram', 'nova-3', 1000)).toBe(1000)
    expect(hotwordClientCapForModel('openrouter_transcribe', 'deepgram/nova-3', null)).toBeNull()
  })
})

describe('hotwordCapabilityNoteKey', () => {
  it.each([
    ['doubao', 'dict.note.doubao'],
    ['doubao_v2', 'dict.note.doubao'],
    ['qwen_realtime', 'dict.note.qwenRealtime'],
    ['deepgram', 'dict.note.deepgram'],
    ['groq_whisper', 'dict.note.groq'],
    ['openai_transcribe', 'dict.note.openai'],
    ['openrouter_transcribe', 'dict.note.openrouter'],
    ['server', 'dict.note.server'],
    ['qwen', null],
    ['deepgram_flux', null],
  ])('maps provider %s to its support note', (provider, expected) => {
    expect(hotwordCapabilityNoteKey(provider)).toBe(expected)
  })

  it('defines every used note key in both supported locales', () => {
    const providers = [
      'doubao',
      'doubao_v2',
      'qwen_realtime',
      'deepgram',
      'groq_whisper',
      'openai_transcribe',
      'openrouter_transcribe',
      'server',
    ]
    const noteKeys = new Set(providers.map((provider) => hotwordCapabilityNoteKey(provider)))

    for (const noteKey of noteKeys) {
      if (noteKey === null) continue
      expect(Object.prototype.hasOwnProperty.call(en, noteKey), `${noteKey} missing from en`).toBe(true)
      expect(Object.prototype.hasOwnProperty.call(uk, noteKey), `${noteKey} missing from uk`).toBe(true)
      expect(String(en[noteKey] ?? '').trim().length, `${noteKey} empty in en`).toBeGreaterThan(0)
      expect(String(uk[noteKey] ?? '').trim().length, `${noteKey} empty in uk`).toBeGreaterThan(0)
    }

    for (const localeKey of ['hotwords.groqPromptLimit'] as const) {
      expect(Object.prototype.hasOwnProperty.call(en, localeKey), `${localeKey} missing from en`).toBe(true)
      expect(Object.prototype.hasOwnProperty.call(uk, localeKey), `${localeKey} missing from uk`).toBe(true)
      expect(String(en[localeKey] ?? '').trim().length, `${localeKey} empty in en`).toBeGreaterThan(0)
      expect(String(uk[localeKey] ?? '').trim().length, `${localeKey} empty in uk`).toBeGreaterThan(0)
    }
  })
})
