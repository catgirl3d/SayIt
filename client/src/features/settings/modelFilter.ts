import { getLocale } from '@/i18n'
import {
  localModelDisplayDescription,
  localModelDisplayLanguages,
  localModelDisplayName,
} from '@/i18n/displayNames'
import { getLanguageDisplayName } from '@/lib/languageNames'

export type ModelFilterTab = 'all' | 'downloaded'

const SEARCH_LOCALES = ['uk', 'ru', 'en'] as const

export interface FilterableModel {
  id: string
  name: string
  description?: string
  total_size_bytes?: number
  languages?: string[]
  languages_label?: string
  quant?: string
  featured?: boolean
  speed?: number
  accuracy?: number
  memory_mb?: number
}

/**
 * Checks whether a model matches the search query string.
 *
 * Matching rules:
 * - Localized model name and description in the active UI locale.
 * - Raw catalog model name and description.
 * - Quantization tier (e.g. 'q4', 'q8') and language display label.
 * - Language tags: expands ISO-639 codes into localized language names across
 *   common search locales (UK, RU, EN) and matches raw ISO codes directly.
 */
export function matchesModelSearch(
  model: FilterableModel,
  query: string,
  locale: string = getLocale(),
): boolean {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return true

  const name = localModelDisplayName(model, locale).toLowerCase()
  const origName = model.name.toLowerCase()
  const desc = localModelDisplayDescription(model, locale).toLowerCase()
  const origDesc = (model.description || '').toLowerCase()
  const langLabel = localModelDisplayLanguages(model, locale).toLowerCase()
  const origLangLabel = (model.languages_label || '').toLowerCase()
  const quant = (model.quant || '').toLowerCase()

  if (
    name.includes(trimmed) ||
    origName.includes(trimmed) ||
    desc.includes(trimmed) ||
    origDesc.includes(trimmed) ||
    langLabel.includes(trimmed) ||
    origLangLabel.includes(trimmed) ||
    quant.includes(trimmed)
  ) {
    return true
  }

  if (model.languages && model.languages.length > 0) {
    return model.languages.some((code) => {
      const norm = code.toLowerCase()
      if (norm.includes(trimmed)) return true

      // Check in the active UI locale
      const nameInCurrent = getLanguageDisplayName(norm, locale).toLowerCase()
      if (nameInCurrent.includes(trimmed)) return true

      // Cross-lingual search across UK, RU, EN aliases
      return SEARCH_LOCALES.some((searchLocale) => {
        if (searchLocale === locale) return false
        const localizedName = getLanguageDisplayName(norm, searchLocale).toLowerCase()
        return localizedName.includes(trimmed)
      })
    })
  }

  return false
}
