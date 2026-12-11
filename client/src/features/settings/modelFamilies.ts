import type { SpeechInputLanguage } from '@/services/speechInputLanguage'
import { getLocale, tForLocale } from '@/i18n'
import { localModelDisplayName } from '@/i18n/displayNames'
import { modelSupportsSpeechLanguage, sortModelsBySpeechLanguageSupport } from '@/lib/asrModels'
import { LOCAL_MODEL_CATALOG, LOCAL_MODEL_CATALOG_BY_ID } from '@/lib/localModelCatalog'
import { matchesModelSearch, type FilterableModel, type ModelFilterTab } from './modelFilter'

interface FamilyDefinition {
  id: string
  title: string
  /** Variant IDs in variant-switcher (pill) order. The default variant is marked in the model registry, not by position. */
  modelIds: readonly string[]
}

/**
 * Families are derived from the model registry, so each model is described exactly once.
 * The first appearance in LOCAL_MODEL_CATALOG fixes family order; entries inside a family
 * fix the variant pill order.
 */
function buildFamilyDefinitions(): FamilyDefinition[] {
  const families = new Map<string, { id: string; title: string; modelIds: string[] }>()
  for (const entry of LOCAL_MODEL_CATALOG) {
    let family = families.get(entry.family.id)
    if (!family) {
      family = { id: entry.family.id, title: entry.family.title, modelIds: [] }
      families.set(entry.family.id, family)
    }
    family.modelIds.push(entry.id)
  }
  return [...families.values()]
}

const FAMILY_DEFINITIONS: readonly FamilyDefinition[] = buildFamilyDefinitions()

const FAMILY_BY_MODEL_ID = new Map<string, FamilyDefinition>(
  FAMILY_DEFINITIONS.flatMap((family) => family.modelIds.map((id) => [id, family] as const)),
)

const FAMILY_ORDER = new Map<string, number>(
  FAMILY_DEFINITIONS.map((family, index) => [family.id, index] as const),
)

/** Preferred default variant inside multi-variant families when no downloaded/selected match exists. */
const FAMILY_DEFAULT_VARIANT_ID = new Map<string, string>(
  LOCAL_MODEL_CATALOG.filter((entry) => entry.defaultVariant).map(
    (entry) => [entry.family.id, entry.id] as const,
  ),
)

export interface ModelVariantItem<T extends FilterableModel> {
  model: T
  label: string
}

export interface ModelFamilyGroup<T extends FilterableModel> {
  id: string
  title: string
  variants: ModelVariantItem<T>[]
  /** True when at least one visible variant supports (or may support) the active badge language. */
  supportsBadgeLanguage: boolean
}

export function formatVariantLabel(model: FilterableModel, locale: string = getLocale()): string {
  const entry = LOCAL_MODEL_CATALOG_BY_ID.get(model.id)
  if (!entry) return localModelDisplayName(model, locale)
  if (!entry.variantLabelSuffixKey) return entry.variantLabel
  return `${entry.variantLabel} ${tForLocale(entry.variantLabelSuffixKey, locale)}`
}

export function isModelRecommendedForLanguage(
  modelId: string,
  badgeLanguage: Exclude<SpeechInputLanguage, 'auto'>,
): boolean {
  return LOCAL_MODEL_CATALOG_BY_ID.get(modelId)?.recommendedFor?.includes(badgeLanguage) ?? false
}

export function isNewModel(modelId: string): boolean {
  return LOCAL_MODEL_CATALOG_BY_ID.get(modelId)?.isNew === true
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

    const familyMatchesQuery = trimmedQuery !== '' && title.toLowerCase().includes(trimmedQuery)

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
        variants,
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

    const preferredId = FAMILY_DEFAULT_VARIANT_ID.get(group.id)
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

  const preferredId = FAMILY_DEFAULT_VARIANT_ID.get(group.id)
  if (preferredId) {
    const preferred = variants.find((v) => v.model.id === preferredId)
    if (preferred) return preferred
  }

  return variants[0]
}
