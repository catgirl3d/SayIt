import type { SpeechInputLanguage } from '@/services/speechInputLanguage'
import { getLocale, tForLocale, type TranslationKey } from '@/i18n'
import { localModelDisplayName } from '@/i18n/displayNames'
import { modelSupportsSpeechLanguage, sortModelsBySpeechLanguageSupport } from '@/lib/asrModels'
import { matchesModelSearch, type FilterableModel, type ModelFilterTab } from './modelFilter'

export interface ModelVariantSpec {
  /** Short pill label rendered inside the family switcher (e.g. "v4", "Ultra", "0.6B"). */
  label: string
  /** Key for a localized suffix appended to `label` when needed. */
  labelSuffixKey?: TranslationKey
}

interface FamilyDefinition {
  id: string
  title: string
  taglineKey: TranslationKey
  /** Ordered variant IDs inside this family (first entries represent preferred/flagship choices). */
  modelIds: readonly string[]
}

const FAMILY_DEFINITIONS: readonly FamilyDefinition[] = [
  {
    id: 'gigaam',
    title: 'GigaAM',
    taglineKey: 'local.family.gigaam.tagline',
    modelIds: [
      'gigaam-v4-e2e-rnnt-gguf',
      'gigaam-v3-e2e-rnnt-gguf',
      'gigaam-v3-e2e-ctc-gguf',
    ],
  },
  {
    id: 'parakeet',
    title: 'Parakeet',
    taglineKey: 'local.family.parakeet.tagline',
    modelIds: [
      'parakeet-ultra-gguf',
      'parakeet-unified-en-0.6b-gguf',
      'parakeet-tdt-0.6b-v3-gguf',
      'parakeet-tdt-1.1b-gguf',
    ],
  },
  {
    id: 'nemotron',
    title: 'Nemotron',
    taglineKey: 'local.family.nemotron.tagline',
    modelIds: [
      'nemotron-asr-streaming-0.6b-gguf',
      'nemotron-labs-unified-asr-0.6b-gguf',
    ],
  },
  {
    id: 'cohere',
    title: 'Cohere Transcribe',
    taglineKey: 'local.family.cohere.tagline',
    modelIds: ['cohere-transcribe-2-nano-gguf'],
  },
  {
    id: 'sensevoice',
    title: 'SenseVoice',
    taglineKey: 'local.family.sensevoice.tagline',
    modelIds: ['sensevoice-small-gguf'],
  },
  {
    id: 'funasr',
    title: 'Fun-ASR',
    taglineKey: 'local.family.funasr.tagline',
    modelIds: [
      'funasr-nano-2512-gguf',
      'funasr-mlt-nano-2512-gguf',
    ],
  },
  {
    id: 'qwen3',
    title: 'Qwen3-ASR',
    taglineKey: 'local.family.qwen3.tagline',
    modelIds: [
      'qwen3-asr-0.6b-gguf',
      'qwen3-asr-1.7b-q4-gguf',
      'qwen3-asr-1.7b-gguf',
    ],
  },
  {
    id: 'canary',
    title: 'Canary',
    taglineKey: 'local.family.canary.tagline',
    modelIds: ['canary-1b-v2-gguf'],
  },
  {
    id: 'whisper',
    title: 'Whisper',
    taglineKey: 'local.family.whisper.tagline',
    modelIds: [
      'whisper-small-gguf',
      'whisper-large-v3-turbo-gguf',
      'whisper-large-v3-gguf',
    ],
  },
]

const VARIANT_SPECS: Record<string, ModelVariantSpec> = {
  'gigaam-v4-e2e-rnnt-gguf': { label: 'v4' },
  'gigaam-v3-e2e-rnnt-gguf': { label: 'v3' },
  'gigaam-v3-e2e-ctc-gguf': { label: 'v3 CTC' },

  'parakeet-ultra-gguf': { label: 'Ultra' },
  'parakeet-unified-en-0.6b-gguf': { label: 'Unified EN' },
  'parakeet-tdt-0.6b-v3-gguf': { label: 'TDT v3' },
  'parakeet-tdt-1.1b-gguf': { label: 'TDT 1.1B' },

  'nemotron-asr-streaming-0.6b-gguf': { label: '3.5 Streaming' },
  'nemotron-labs-unified-asr-0.6b-gguf': { label: 'Labs Unified' },

  'cohere-transcribe-2-nano-gguf': { label: '2 Nano' },
  'sensevoice-small-gguf': { label: 'Small' },

  'funasr-nano-2512-gguf': { label: 'Nano' },
  'funasr-mlt-nano-2512-gguf': { label: 'MLT Nano' },

  'qwen3-asr-0.6b-gguf': { label: '0.6B' },
  'qwen3-asr-1.7b-q4-gguf': { label: '1.7B', labelSuffixKey: 'local.variant.fast' },
  'qwen3-asr-1.7b-gguf': { label: '1.7B', labelSuffixKey: 'local.variant.max' },

  'canary-1b-v2-gguf': { label: '1B v2' },

  'whisper-small-gguf': { label: 'Small' },
  'whisper-large-v3-turbo-gguf': { label: 'Large v3 Turbo' },
  'whisper-large-v3-gguf': { label: 'Large v3' },
}

const FAMILY_BY_MODEL_ID = new Map<string, FamilyDefinition>(
  FAMILY_DEFINITIONS.flatMap((family) => family.modelIds.map((id) => [id, family] as const)),
)

const FAMILY_ORDER = new Map<string, number>(
  FAMILY_DEFINITIONS.map((family, index) => [family.id, index]),
)

/** Preferred default variant inside multi-variant families when no downloaded/selected match exists. */
const FAMILY_DEFAULT_VARIANT_ID: Record<string, string> = {
  gigaam: 'gigaam-v4-e2e-rnnt-gguf',
  parakeet: 'parakeet-ultra-gguf',
  nemotron: 'nemotron-asr-streaming-0.6b-gguf',
  funasr: 'funasr-nano-2512-gguf',
  qwen3: 'qwen3-asr-1.7b-gguf',
  whisper: 'whisper-large-v3-turbo-gguf',
}

export interface ModelVariantItem<T extends FilterableModel> {
  model: T
  label: string
}

export interface ModelFamilyGroup<T extends FilterableModel> {
  id: string
  title: string
  tagline?: string
  variants: ModelVariantItem<T>[]
  /** Whether the family has multiple variants across the full catalog (even when filtered to 1). */
  isMultiVariantFamily: boolean
  /** True when at least one visible variant supports (or may support) the active badge language. */
  supportsBadgeLanguage: boolean
}

export function formatVariantLabel(model: FilterableModel, locale: string = getLocale()): string {
  const spec = VARIANT_SPECS[model.id]
  if (!spec) return localModelDisplayName(model, locale)
  if (!spec.labelSuffixKey) return spec.label
  return `${spec.label} ${tForLocale(spec.labelSuffixKey, locale)}`
}

const RECOMMENDED_MODELS_BY_LANGUAGE: Partial<
  Record<Exclude<SpeechInputLanguage, 'auto'>, readonly string[]>
> = {
  uk: ['nemotron-asr-streaming-0.6b-gguf'],
  ru: ['parakeet-ultra-gguf', 'gigaam-v4-e2e-rnnt-gguf'],
  en: ['parakeet-unified-en-0.6b-gguf'],
  de: ['parakeet-ultra-gguf'],
}

export function isModelRecommendedForLanguage(
  modelId: string,
  badgeLanguage: Exclude<SpeechInputLanguage, 'auto'>,
): boolean {
  return RECOMMENDED_MODELS_BY_LANGUAGE[badgeLanguage]?.includes(modelId) ?? false
}

const NEW_MODEL_IDS = new Set([
  'gigaam-v4-e2e-rnnt-gguf',
  'parakeet-ultra-gguf',
  'nemotron-labs-unified-asr-0.6b-gguf',
  'canary-1b-v2-gguf',
  'cohere-transcribe-2-nano-gguf',
])

export function isNewModel(modelId: string): boolean {
  return NEW_MODEL_IDS.has(modelId)
}

export interface BuildFamilyGroupsOptions<T extends FilterableModel> {
  models: readonly T[]
  downloadedIds: ReadonlySet<string>
  filterTab: ModelFilterTab
  searchQuery: string
  badgeLanguage?: Exclude<SpeechInputLanguage, 'auto'>
  locale?: string
}

/**
 * Groups local models into families, applies tab/search filtering, and orders
 * families so recommended and language-compatible groups appear first.
 */
export function buildModelFamilyGroups<T extends FilterableModel>({
  models,
  downloadedIds,
  filterTab,
  searchQuery,
  badgeLanguage,
  locale = getLocale(),
}: BuildFamilyGroupsOptions<T>): ModelFamilyGroup<T>[] {
  const trimmedQuery = searchQuery.trim().toLowerCase()
  const grouped = new Map<string, { def?: FamilyDefinition; models: T[]; order: number }>()
  let unknownOrder = FAMILY_DEFINITIONS.length

  for (const model of models) {
    const def = FAMILY_BY_MODEL_ID.get(model.id)
    const id = def?.id ?? `single:${model.id}`
    let bucket = grouped.get(id)
    if (!bucket) {
      bucket = {
        def,
        models: [],
        order: def ? (FAMILY_ORDER.get(def.id) ?? unknownOrder++) : unknownOrder++,
      }
      grouped.set(id, bucket)
    }
    bucket.models.push(model)
  }

  const results: Array<{ group: ModelFamilyGroup<T>; rank: number; order: number }> = []

  for (const [id, bucket] of grouped) {
    const def = bucket.def
    const title = def?.title ?? localModelDisplayName(bucket.models[0], locale)
    const tagline = def ? tForLocale(def.taglineKey, locale) : undefined
    const isMultiVariantFamily = bucket.models.length > 1

    // Preserve the curated variant order defined on the family when available.
    const orderedModels = def
      ? [...bucket.models].sort((a, b) => {
          const ai = def.modelIds.indexOf(a.id)
          const bi = def.modelIds.indexOf(b.id)
          return (ai === -1 ? Number.MAX_SAFE_INTEGER : ai) - (bi === -1 ? Number.MAX_SAFE_INTEGER : bi)
        })
      : bucket.models

    const tabFiltered = filterTab === 'downloaded'
      ? orderedModels.filter((m) => downloadedIds.has(m.id))
      : orderedModels

    if (tabFiltered.length === 0) continue

    const familyMatchesQuery = trimmedQuery !== '' && (
      title.toLowerCase().includes(trimmedQuery)
      || (tagline?.toLowerCase().includes(trimmedQuery) ?? false)
    )

    const matchingModels = trimmedQuery === '' || familyMatchesQuery
      ? tabFiltered
      : tabFiltered.filter((m) => matchesModelSearch(m, trimmedQuery, locale))

    if (matchingModels.length === 0) continue

    const variants: ModelVariantItem<T>[] = matchingModels.map((model) => ({
      model,
      label: formatVariantLabel(model, locale),
    }))

    let rank = 2
    let supportsBadgeLanguage = true
    if (badgeLanguage) {
      const hasRecommended = matchingModels.some((m) => isModelRecommendedForLanguage(m.id, badgeLanguage))
      const supports = matchingModels.map((m) => modelSupportsSpeechLanguage(m.languages, badgeLanguage))
      supportsBadgeLanguage = supports.some((s) => s !== false)
      if (hasRecommended) {
        rank = -1
      } else {
        if (supports.some((s) => s === true)) rank = 0
        else if (supports.some((s) => s === null)) rank = 1
        else rank = 2
      }
    }

    results.push({
      group: {
        id,
        title,
        tagline,
        variants,
        isMultiVariantFamily,
        supportsBadgeLanguage,
      },
      rank,
      order: bucket.order,
    })
  }

  results.sort((a, b) => a.rank - b.rank || a.order - b.order)
  return results.map((entry) => entry.group)
}

/**
 * Picks which variant inside a family card should be displayed when the user has
 * not explicitly clicked a variant pill for that card yet.
 */
export function resolveActiveVariant<T extends FilterableModel>(options: {
  group: ModelFamilyGroup<T>
  explicitVariantId?: string
  selectedModelId: string
  downloadedIds: ReadonlySet<string>
  activeDownloadIds?: ReadonlySet<string>
  badgeLanguage: Exclude<SpeechInputLanguage, 'auto'>
}): ModelVariantItem<T> {
  const { group, explicitVariantId, selectedModelId, downloadedIds, activeDownloadIds, badgeLanguage } = options
  const { variants } = group

  if (explicitVariantId) {
    const explicit = variants.find((v) => v.model.id === explicitVariantId)
    if (explicit) return explicit
  }

  const selected = variants.find((v) => v.model.id === selectedModelId)
  if (selected) return selected

  if (activeDownloadIds && activeDownloadIds.size > 0) {
    const downloading = variants.find((v) => activeDownloadIds.has(v.model.id))
    if (downloading) return downloading
  }

  const recommended = variants.find((v) => isModelRecommendedForLanguage(v.model.id, badgeLanguage))
  if (recommended) return recommended

  const supported = sortModelsBySpeechLanguageSupport(
    variants.map((v) => v.model),
    badgeLanguage,
  )
  const firstSupported = supported[0]
  if (firstSupported && modelSupportsSpeechLanguage(firstSupported.languages, badgeLanguage) === true) {
    // Prefer an already-downloaded language-compatible variant when browsing.
    const downloadedSupported = variants.find(
      (v) => downloadedIds.has(v.model.id) && modelSupportsSpeechLanguage(v.model.languages, badgeLanguage) === true,
    )
    if (downloadedSupported) return downloadedSupported

    const preferredId = FAMILY_DEFAULT_VARIANT_ID[group.id]
    const preferredSupported = preferredId
      ? variants.find(
          (v) => v.model.id === preferredId && modelSupportsSpeechLanguage(v.model.languages, badgeLanguage) === true,
        )
      : undefined
    if (preferredSupported) return preferredSupported

    const matched = variants.find((v) => v.model.id === firstSupported.id)
    if (matched) return matched
  }

  const downloaded = variants.find((v) => downloadedIds.has(v.model.id))
  if (downloaded) return downloaded

  const preferredId = FAMILY_DEFAULT_VARIANT_ID[group.id]
  if (preferredId) {
    const preferred = variants.find((v) => v.model.id === preferredId)
    if (preferred) return preferred
  }

  return variants[0]
}
