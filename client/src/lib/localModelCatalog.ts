import type { TranslationKey } from '@/i18n'
import type { SpeechInputLanguage } from '@/services/speechInputLanguage'

interface LocalModelFamily {
  id: string
  title: string
}

interface LocalModelDisplay {
  name: TranslationKey
  description: TranslationKey
  languages: TranslationKey
}

export interface LocalModelCatalogEntry {
  /** Rust catalog id: also the model directory name and download key. */
  id: string
  family: LocalModelFamily
  /** Short pill label rendered inside the family switcher (e.g. "v4", "Ultra", "0.6B"). */
  variantLabel: string
  /** Key for a localized suffix appended to `variantLabel` when needed. */
  variantLabelSuffixKey?: TranslationKey
  /** Marks the variant selected by default when no downloaded/selected match exists. */
  defaultVariant?: boolean
  /** Speech input languages this model is recommended for. */
  recommendedFor?: readonly Exclude<SpeechInputLanguage, 'auto'>[]
  /** Shows the new-model marker on the card. */
  isNew?: boolean
  /** Localized name, description, and language summary keys. */
  display: LocalModelDisplay
}

const GIGAAM: LocalModelFamily = { id: 'gigaam', title: 'GigaAM' }
const PARAKEET: LocalModelFamily = { id: 'parakeet', title: 'Parakeet' }
const NEMOTRON: LocalModelFamily = { id: 'nemotron', title: 'Nemotron' }
const COHERE: LocalModelFamily = { id: 'cohere', title: 'Cohere Transcribe' }
const SENSEVOICE: LocalModelFamily = { id: 'sensevoice', title: 'SenseVoice' }
const FUNASR: LocalModelFamily = { id: 'funasr', title: 'Fun-ASR' }
const QWEN3: LocalModelFamily = { id: 'qwen3', title: 'Qwen3-ASR' }
const CANARY: LocalModelFamily = { id: 'canary', title: 'Canary' }
const WHISPER: LocalModelFamily = { id: 'whisper', title: 'Whisper' }

/**
 * Single source of truth for local model presentation: family grouping and order, variant
 * labels, the default variant, language recommendations, the new-model marker, and localized
 * display keys.
 *
 * The model list itself belongs to the Rust catalog (`src-tauri/src/models/catalog.rs`). Its
 * `frontend_model_registry_matches_catalog` test reads this file via `include_str!` and requires
 * an exact id match in both directions, so a catalog change must update this table.
 */
export const LOCAL_MODEL_CATALOG: readonly LocalModelCatalogEntry[] = [
  {
    id: 'gigaam-v4-e2e-rnnt-gguf',
    family: GIGAAM,
    variantLabel: 'v4',
    defaultVariant: true,
    isNew: true,
    recommendedFor: ['ru'],
    display: {
      name: 'localModel.gigaamV4.name',
      description: 'localModel.gigaamV4.description',
      languages: 'localModel.gigaamV4.languages',
    },
  },
  {
    id: 'gigaam-multilingual-v2-e2e-rnnt-gguf',
    family: GIGAAM,
    variantLabel: 'Multilingual v2',
    isNew: true,
    display: {
      name: 'localModel.gigaamMultilingual.name',
      description: 'localModel.gigaamMultilingual.description',
      languages: 'localModel.gigaamMultilingual.languages',
    },
  },
  {
    id: 'gigaam-multilingual-v2-e2e-rnnt-q4-gguf',
    family: GIGAAM,
    variantLabel: 'Multilingual v2',
    variantLabelSuffixKey: 'local.variant.fast',
    isNew: true,
    display: {
      name: 'localModel.gigaamMultilingualFast.name',
      description: 'localModel.gigaamMultilingualFast.description',
      languages: 'localModel.gigaamMultilingualFast.languages',
    },
  },
  {
    id: 'gigaam-v3-e2e-rnnt-gguf',
    family: GIGAAM,
    variantLabel: 'v3',
    display: {
      name: 'localModel.gigaam.name',
      description: 'localModel.gigaam.description',
      languages: 'localModel.gigaam.languages',
    },
  },
  {
    id: 'gigaam-v3-e2e-ctc-gguf',
    family: GIGAAM,
    variantLabel: 'v3 CTC',
    display: {
      name: 'localModel.gigaamCtc.name',
      description: 'localModel.gigaamCtc.description',
      languages: 'localModel.gigaamCtc.languages',
    },
  },
  {
    id: 'parakeet-ultra-gguf',
    family: PARAKEET,
    variantLabel: 'Ultra',
    defaultVariant: true,
    isNew: true,
    recommendedFor: ['ru', 'de'],
    display: {
      name: 'localModel.parakeetUltra.name',
      description: 'localModel.parakeetUltra.description',
      languages: 'localModel.parakeetUltra.languages',
    },
  },
  {
    id: 'parakeet-unified-en-0.6b-gguf',
    family: PARAKEET,
    variantLabel: 'Unified EN',
    recommendedFor: ['en'],
    display: {
      name: 'localModel.parakeetEn.name',
      description: 'localModel.parakeetEn.description',
      languages: 'localModel.parakeetEn.languages',
    },
  },
  {
    id: 'parakeet-tdt-0.6b-v3-gguf',
    family: PARAKEET,
    variantLabel: 'TDT v3',
    display: {
      name: 'localModel.parakeetV3.name',
      description: 'localModel.parakeetV3.description',
      languages: 'localModel.parakeetV3.languages',
    },
  },
  {
    id: 'parakeet-tdt-1.1b-gguf',
    family: PARAKEET,
    variantLabel: 'TDT 1.1B',
    display: {
      name: 'localModel.parakeet11.name',
      description: 'localModel.parakeet11.description',
      languages: 'localModel.parakeet11.languages',
    },
  },
  {
    id: 'nemotron-asr-streaming-0.6b-gguf',
    family: NEMOTRON,
    variantLabel: '3.5 Streaming',
    defaultVariant: true,
    recommendedFor: ['uk'],
    display: {
      name: 'localModel.nemotron.name',
      description: 'localModel.nemotron.description',
      languages: 'localModel.nemotron.languages',
    },
  },
  {
    id: 'nemotron-labs-unified-asr-0.6b-gguf',
    family: NEMOTRON,
    variantLabel: 'Labs Unified',
    isNew: true,
    display: {
      name: 'localModel.nemotronLabs.name',
      description: 'localModel.nemotronLabs.description',
      languages: 'localModel.nemotronLabs.languages',
    },
  },
  {
    id: 'cohere-transcribe-2-nano-gguf',
    family: COHERE,
    variantLabel: '2 Nano',
    isNew: true,
    display: {
      name: 'localModel.cohereNano.name',
      description: 'localModel.cohereNano.description',
      languages: 'localModel.cohereNano.languages',
    },
  },
  {
    id: 'sensevoice-small-gguf',
    family: SENSEVOICE,
    variantLabel: 'Small',
    display: {
      name: 'localModel.sensevoice.name',
      description: 'localModel.sensevoice.description',
      languages: 'localModel.sensevoice.languages',
    },
  },
  {
    id: 'funasr-nano-2512-gguf',
    family: FUNASR,
    variantLabel: 'Nano',
    defaultVariant: true,
    display: {
      name: 'localModel.funasr.name',
      description: 'localModel.funasr.description',
      languages: 'localModel.funasr.languages',
    },
  },
  {
    id: 'funasr-mlt-nano-2512-gguf',
    family: FUNASR,
    variantLabel: 'MLT Nano',
    display: {
      name: 'localModel.funasrMlt.name',
      description: 'localModel.funasrMlt.description',
      languages: 'localModel.funasrMlt.languages',
    },
  },
  {
    id: 'qwen3-asr-0.6b-gguf',
    family: QWEN3,
    variantLabel: '0.6B',
    display: {
      name: 'localModel.qwen06.name',
      description: 'localModel.qwen06.description',
      languages: 'localModel.qwen06.languages',
    },
  },
  {
    id: 'qwen3-asr-1.7b-q4-gguf',
    family: QWEN3,
    variantLabel: '1.7B',
    variantLabelSuffixKey: 'local.variant.fast',
    display: {
      name: 'localModel.qwen17Fast.name',
      description: 'localModel.qwen17Fast.description',
      languages: 'localModel.qwen17Fast.languages',
    },
  },
  {
    id: 'qwen3-asr-1.7b-gguf',
    family: QWEN3,
    variantLabel: '1.7B',
    variantLabelSuffixKey: 'local.variant.max',
    defaultVariant: true,
    display: {
      name: 'localModel.qwen17Accurate.name',
      description: 'localModel.qwen17Accurate.description',
      languages: 'localModel.qwen17Accurate.languages',
    },
  },
  {
    id: 'canary-1b-v2-gguf',
    family: CANARY,
    variantLabel: '1B v2',
    isNew: true,
    recommendedFor: ['ru', 'uk'],
    display: {
      name: 'localModel.canaryV2.name',
      description: 'localModel.canaryV2.description',
      languages: 'localModel.canaryV2.languages',
    },
  },
  {
    id: 'whisper-small-gguf',
    family: WHISPER,
    variantLabel: 'Small',
    display: {
      name: 'localModel.whisperSmall.name',
      description: 'localModel.whisperSmall.description',
      languages: 'localModel.whisperSmall.languages',
    },
  },
  {
    id: 'whisper-large-v3-turbo-gguf',
    family: WHISPER,
    variantLabel: 'Large v3 Turbo',
    defaultVariant: true,
    display: {
      name: 'localModel.whisperTurbo.name',
      description: 'localModel.whisperTurbo.description',
      languages: 'localModel.whisperTurbo.languages',
    },
  },
  {
    id: 'whisper-large-v3-gguf',
    family: WHISPER,
    variantLabel: 'Large v3',
    display: {
      name: 'localModel.whisperLargeV3.name',
      description: 'localModel.whisperLargeV3.description',
      languages: 'localModel.whisperLargeV3.languages',
    },
  },
]

export const LOCAL_MODEL_CATALOG_BY_ID = new Map<string, LocalModelCatalogEntry>(
  LOCAL_MODEL_CATALOG.map((entry) => [entry.id, entry] as const),
)
