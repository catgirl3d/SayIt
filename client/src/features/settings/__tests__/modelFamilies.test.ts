import { describe, expect, it } from 'vitest'
import { LOCALES, tForLocale } from '@/i18n'
import { LOCAL_MODEL_CATALOG } from '@/lib/localModelCatalog'
import type { FilterableModel } from '../modelFilter'
import {
  buildModelFamilyGroups,
  formatVariantLabel,
  isModelRecommendedForLanguage,
  isNewModel,
  resolveActiveVariant,
} from '../modelFamilies'

const GIGAAM_V4 = 'gigaam-v4-e2e-rnnt-gguf'
const GIGAAM_MULTILINGUAL_V2 = 'gigaam-multilingual-v2-e2e-rnnt-gguf'
const GIGAAM_MULTILINGUAL_V2_FAST = 'gigaam-multilingual-v2-e2e-rnnt-q4-gguf'
const GIGAAM_V3 = 'gigaam-v3-e2e-rnnt-gguf'
const GIGAAM_V3_CTC = 'gigaam-v3-e2e-ctc-gguf'
const WHISPER_SMALL = 'whisper-small-gguf'
const WHISPER_TURBO = 'whisper-large-v3-turbo-gguf'
const WHISPER_LARGE = 'whisper-large-v3-gguf'

function model(id: string, overrides: Partial<FilterableModel> = {}): FilterableModel {
  return { id, name: id, ...overrides }
}

const gigaamModels = [
  model(GIGAAM_V3_CTC, { languages: ['ru'], quant: 'Q8_0', description: 'CTC head' }),
  model(GIGAAM_V4, { languages: ['ru', 'en'], quant: 'Q4_K_M', description: 'Unified model' }),
  model(GIGAAM_V3, { languages: ['ru'], quant: 'Q8_0', description: 'RNNT head' }),
]

const whisperModels = [
  model(WHISPER_SMALL, { languages: ['en', 'de'], quant: 'Q8_0' }),
  model(WHISPER_TURBO, { languages: ['en', 'de'], quant: 'Q5_K_M' }),
  model(WHISPER_LARGE, { languages: ['en', 'de'], quant: 'Q4_K_M' }),
]

function buildGigaamGroup(downloadedIds: ReadonlySet<string> = new Set()) {
  return buildModelFamilyGroups({
    models: gigaamModels,
    downloadedIds,
    filterTab: 'all',
    searchQuery: '',
    badgeLanguage: 'ru',
    locale: 'en',
  })[0]
}

function buildWhisperGroup(downloadedIds: ReadonlySet<string> = new Set()) {
  return buildModelFamilyGroups({
    models: whisperModels,
    downloadedIds,
    filterTab: 'all',
    searchQuery: '',
    badgeLanguage: 'de',
    locale: 'en',
  })[0]
}

describe('buildModelFamilyGroups', () => {
  it('groups shuffled variants under one family with the curated variant order', () => {
    const groups = buildModelFamilyGroups({
      models: gigaamModels,
      downloadedIds: new Set(),
      filterTab: 'all',
      searchQuery: '',
      locale: 'en',
    })

    expect(groups).toHaveLength(1)
    expect(groups[0].id).toBe('gigaam')
    expect(groups[0].title).toBe('GigaAM')
    expect(groups[0].variants.map((variant) => variant.model.id)).toEqual([
      GIGAAM_V4,
      GIGAAM_V3,
      GIGAAM_V3_CTC,
    ])
    expect(groups[0].variants.map((variant) => variant.label)).toEqual(['v4', 'v3', 'v3 CTC'])
  })

  it('keeps unknown model ids as single-model groups in catalog order', () => {
    const groups = buildModelFamilyGroups({
      models: [
        model('custom-asr', { name: 'Custom ASR', description: 'Custom engine' }),
        model('another-asr', { name: 'Another ASR' }),
      ],
      downloadedIds: new Set(),
      filterTab: 'all',
      searchQuery: '',
      locale: 'en',
    })

    expect(groups.map((group) => group.id)).toEqual(['single:custom-asr', 'single:another-asr'])
    expect(groups[0].title).toBe('Custom ASR')
    expect(groups[0].variants[0].label).toBe('Custom ASR')
  })

  it('keeps downloaded variant filtering and search as an intersection', () => {
    const groups = buildModelFamilyGroups({
      models: gigaamModels,
      downloadedIds: new Set([GIGAAM_V3]),
      filterTab: 'downloaded',
      searchQuery: 'punctuation',
      badgeLanguage: 'ru',
      locale: 'en',
    })

    expect(groups).toHaveLength(1)
    expect(groups[0].variants.map((variant) => variant.model.id)).toEqual([GIGAAM_V3])
  })

  it('narrows a family to the variant matching a model-specific query', () => {
    const groups = buildModelFamilyGroups({
      models: gigaamModels,
      downloadedIds: new Set(),
      filterTab: 'all',
      searchQuery: 'q4_k_m',
      locale: 'en',
    })

    expect(groups.map((group) => group.variants.map((variant) => variant.model.id))).toEqual([
      [GIGAAM_V4],
    ])
  })

  it('drops a family whose variants match no search query', () => {
    const groups = buildModelFamilyGroups({
      models: gigaamModels,
      downloadedIds: new Set(),
      filterTab: 'all',
      searchQuery: 'no-such-model',
      locale: 'en',
    })

    expect(groups).toEqual([])
  })

  it('groups a lone catalog variant under its family', () => {
    const groups = buildModelFamilyGroups({
      models: [model(GIGAAM_V4, { languages: ['ru', 'en'] })],
      downloadedIds: new Set(),
      filterTab: 'all',
      searchQuery: '',
      badgeLanguage: 'ru',
      locale: 'en',
    })

    expect(groups[0].id).toBe('gigaam')
    expect(groups[0].variants.map((variant) => variant.model.id)).toEqual([GIGAAM_V4])
  })

  it('orders families by recommended, supported, unknown and unsupported visible variants', () => {
    const groups = buildModelFamilyGroups({
      models: [
        model('nemotron-asr-streaming-0.6b-gguf', { languages: ['uk'] }),
        model(GIGAAM_V4, { languages: ['ru'] }),
        model('custom-supported', { name: 'Custom Supported', languages: ['ru'] }),
        model('custom-unknown', { name: 'Custom Unknown' }),
        model('custom-empty-languages', { name: 'Custom Empty', languages: [] }),
      ],
      downloadedIds: new Set(),
      filterTab: 'all',
      searchQuery: '',
      badgeLanguage: 'ru',
      locale: 'en',
    })

    expect(groups.map((group) => group.id)).toEqual([
      'gigaam',
      'single:custom-supported',
      'single:custom-unknown',
      'nemotron',
      'single:custom-empty-languages',
    ])
    expect(groups.map((group) => group.supportsBadgeLanguage)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ])
  })

  it('re-ranks a family from its visible variants instead of the full catalog', () => {
    const groups = buildModelFamilyGroups({
      models: [
        model(GIGAAM_V4, { languages: ['zh'] }),
        model(GIGAAM_V3, { languages: ['zh'] }),
      ],
      downloadedIds: new Set([GIGAAM_V3]),
      filterTab: 'downloaded',
      searchQuery: '',
      badgeLanguage: 'ru',
      locale: 'en',
    })

    expect(groups).toHaveLength(1)
    expect(groups[0].variants.map((variant) => variant.model.id)).toEqual([GIGAAM_V3])
    expect(groups[0].supportsBadgeLanguage).toBe(false)
  })
})

describe('resolveActiveVariant', () => {
  it('prefers an explicit variant over the selected model and an active download', () => {
    const group = buildGigaamGroup(new Set([GIGAAM_V3]))
    const variant = resolveActiveVariant({
      group,
      explicitVariantId: GIGAAM_V4,
      selectedModelId: GIGAAM_V3,
      downloadedIds: new Set([GIGAAM_V3]),
      activeDownloadIds: new Set([GIGAAM_V3]),
      badgeLanguage: 'ru',
    })

    expect(variant.model.id).toBe(GIGAAM_V4)
  })

  it('prefers the selected model over an active download and the recommended variant', () => {
    const group = buildGigaamGroup()
    const variant = resolveActiveVariant({
      group,
      selectedModelId: GIGAAM_V3,
      downloadedIds: new Set(),
      activeDownloadIds: new Set([GIGAAM_V4]),
      badgeLanguage: 'ru',
    })

    expect(variant.model.id).toBe(GIGAAM_V3)
  })

  it('prefers an active download over the recommended variant', () => {
    const group = buildGigaamGroup(new Set([GIGAAM_V4]))
    const variant = resolveActiveVariant({
      group,
      selectedModelId: '',
      downloadedIds: new Set([GIGAAM_V4]),
      activeDownloadIds: new Set([GIGAAM_V3]),
      badgeLanguage: 'ru',
    })

    expect(variant.model.id).toBe(GIGAAM_V3)
  })

  it('prefers the recommended variant over an already downloaded variant', () => {
    const group = buildGigaamGroup(new Set([GIGAAM_V3]))
    const variant = resolveActiveVariant({
      group,
      selectedModelId: '',
      downloadedIds: new Set([GIGAAM_V3]),
      badgeLanguage: 'ru',
    })

    expect(variant.model.id).toBe(GIGAAM_V4)
  })

  it('falls back to a downloaded supported variant before the family default', () => {
    const group = buildWhisperGroup(new Set([WHISPER_SMALL]))
    const variant = resolveActiveVariant({
      group,
      selectedModelId: '',
      downloadedIds: new Set([WHISPER_SMALL]),
      badgeLanguage: 'de',
    })

    expect(variant.model.id).toBe(WHISPER_SMALL)
  })

  it('falls back to the family default variant, which is not the first one', () => {
    const group = buildWhisperGroup()
    const variant = resolveActiveVariant({
      group,
      selectedModelId: '',
      downloadedIds: new Set(),
      badgeLanguage: 'de',
    })

    expect(variant.model.id).toBe(WHISPER_TURBO)
  })

  it('ignores stale explicit and selected ids that are no longer visible', () => {
    const group = buildModelFamilyGroups({
      models: gigaamModels,
      downloadedIds: new Set([GIGAAM_V3]),
      filterTab: 'downloaded',
      searchQuery: '',
      badgeLanguage: 'ru',
      locale: 'en',
    })[0]
    const variant = resolveActiveVariant({
      group,
      explicitVariantId: GIGAAM_V4,
      selectedModelId: GIGAAM_V4,
      downloadedIds: new Set([GIGAAM_V3]),
      badgeLanguage: 'ru',
    })

    expect(group.variants.map((item) => item.model.id)).toEqual([GIGAAM_V3])
    expect(variant.model.id).toBe(GIGAAM_V3)
  })
})

describe('variant labels and new model metadata', () => {
  it('formats known variant labels with their localized suffix and falls back to the model name', () => {
    expect(formatVariantLabel(model(GIGAAM_V4), 'en')).toBe('v4')
    expect(formatVariantLabel(model(GIGAAM_MULTILINGUAL_V2), 'en')).toBe('Multilingual v2')
    expect(formatVariantLabel(model(GIGAAM_MULTILINGUAL_V2_FAST), 'en')).toBe('Multilingual v2 Fast')
    expect(formatVariantLabel(model('qwen3-asr-1.7b-q4-gguf'), 'en')).toBe('1.7B Fast')
    expect(formatVariantLabel(model('qwen3-asr-1.7b-gguf'), 'en')).toBe('1.7B Max')
    expect(formatVariantLabel(model('custom-asr', { name: 'Custom ASR' }), 'en')).toBe('Custom ASR')
  })

  it('orders the five GigaAM variants by the registry', () => {
    const variants = [
      GIGAAM_V3_CTC,
      GIGAAM_MULTILINGUAL_V2_FAST,
      GIGAAM_V3,
      GIGAAM_MULTILINGUAL_V2,
      GIGAAM_V4,
    ].map((id) => model(id, { languages: ['ru'] }))
    const [group] = buildModelFamilyGroups({
      models: variants,
      downloadedIds: new Set(),
      filterTab: 'all',
      searchQuery: '',
      badgeLanguage: 'ru',
      locale: 'en',
    })

    expect(group.variants.map((variant) => variant.model.id)).toEqual([
      GIGAAM_V4,
      GIGAAM_MULTILINGUAL_V2,
      GIGAAM_MULTILINGUAL_V2_FAST,
      GIGAAM_V3,
      GIGAAM_V3_CTC,
    ])
    expect(group.variants.map((variant) => variant.label)).toEqual([
      'v4',
      'Multilingual v2',
      'Multilingual v2 Fast',
      'v3',
      'v3 CTC',
    ])
  })

  it('flags exactly the newly added checkpoints as new', () => {
    const newIds = LOCAL_MODEL_CATALOG.filter((entry) => isNewModel(entry.id))
      .map((entry) => entry.id)
      .sort()
    expect(newIds).toEqual([
      'canary-1b-v2-gguf',
      'cohere-transcribe-2-nano-gguf',
      GIGAAM_MULTILINGUAL_V2,
      GIGAAM_MULTILINGUAL_V2_FAST,
      GIGAAM_V4,
      'nemotron-labs-unified-asr-0.6b-gguf',
      'parakeet-ultra-gguf',
    ])
  })

  it('matches recommended models for a language with positive and negative pairs', () => {
    expect(isModelRecommendedForLanguage('nemotron-asr-streaming-0.6b-gguf', 'uk')).toBe(true)
    expect(isModelRecommendedForLanguage('gigaam-v3-e2e-rnnt-gguf', 'uk')).toBe(false)
    expect(isModelRecommendedForLanguage('gigaam-v4-e2e-rnnt-gguf', 'ru')).toBe(true)
    expect(isModelRecommendedForLanguage('nemotron-asr-streaming-0.6b-gguf', 'ru')).toBe(false)
    expect(isModelRecommendedForLanguage('parakeet-unified-en-0.6b-gguf', 'en')).toBe(true)
    expect(isModelRecommendedForLanguage('parakeet-ultra-gguf', 'de')).toBe(true)
    expect(isModelRecommendedForLanguage('canary-1b-v2-gguf', 'ru')).toBe(true)
    expect(isModelRecommendedForLanguage('canary-1b-v2-gguf', 'uk')).toBe(true)
    for (const id of [GIGAAM_MULTILINGUAL_V2, GIGAAM_MULTILINGUAL_V2_FAST]) {
      for (const language of ['ru', 'en', 'de'] as const) {
        expect(isModelRecommendedForLanguage(id, language)).toBe(false)
      }
    }
  })
})

describe('local model registry', () => {
  it('keeps GigaAM v4 as the default GigaAM variant', () => {
    const defaults = LOCAL_MODEL_CATALOG.filter(
      (entry) => entry.family.id === 'gigaam' && entry.defaultVariant,
    ).map((entry) => entry.id)
    expect(defaults).toEqual([GIGAAM_V4])
  })

  it('does not mark the new GigaAM Multilingual variants as recommended', () => {
    for (const id of [GIGAAM_MULTILINGUAL_V2, GIGAAM_MULTILINGUAL_V2_FAST]) {
      const entry = LOCAL_MODEL_CATALOG.find((item) => item.id === id)
      expect(entry).toBeDefined()
      expect(entry?.recommendedFor ?? []).toEqual([])
    }
  })

  it('keeps ids unique and marks exactly one default for every multi-variant family', () => {
    const families = new Map<string, { variants: number; defaults: number }>()
    const ids = new Set<string>()
    for (const entry of LOCAL_MODEL_CATALOG) {
      expect(ids.has(entry.id), `duplicate model id: ${entry.id}`).toBe(false)
      ids.add(entry.id)
      const family = families.get(entry.family.id) ?? { variants: 0, defaults: 0 }
      family.variants += 1
      if (entry.defaultVariant) family.defaults += 1
      families.set(entry.family.id, family)
    }
    for (const [id, family] of families) {
      expect(family.defaults, `family ${id} marks more than one default variant`).toBeLessThanOrEqual(1)
      if (family.variants > 1) {
        expect(family.defaults, `family ${id} must mark exactly one default variant`).toBe(1)
      }
    }
  })

  it('gives every model a distinct localized name in each locale', () => {
    for (const locale of LOCALES) {
      const owners = new Map<string, string>()
      for (const entry of LOCAL_MODEL_CATALOG) {
        const name = tForLocale(entry.display.name, locale)
        const owner = owners.get(name)
        expect(owner, `${entry.id} and ${owner} share the ${locale} name "${name}"`).toBeUndefined()
        owners.set(name, entry.id)
      }
    }
  })
})
