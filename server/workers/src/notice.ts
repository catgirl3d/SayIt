export type NoticeLevel = 'info' | 'warning' | 'critical'

export interface NoticeTranslation {
  title?: string
  body?: string
  linkLabel?: string
}

export interface Notice {
  id: string
  title: string
  level: NoticeLevel
  body?: string
  linkLabel?: string
  linkUrl?: string
  translations?: Partial<Record<'zh-CN' | 'en' | 'uk' | 'fr', NoticeTranslation>>
  [key: string]: unknown
}

export interface NoticeParseResult {
  notice: Notice | null
  reason: string | null
}

const TRANSLATION_LOCALES = new Set(['zh-CN', 'en', 'uk', 'fr'])

const NOTICE_PROVIDER_PLACEHOLDER = '{provider}'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string'
}

function isTranslation(value: unknown): value is NoticeTranslation {
  if (!isRecord(value)) return false
  return isOptionalString(value.title)
    && isOptionalString(value.body)
    && isOptionalString(value.linkLabel)
}

function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false

  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

export function validateNotice(value: unknown): value is Notice {
  if (!isRecord(value)) return false

  const level = value.level
  if (
    typeof value.id !== 'string'
    || value.id.length === 0
    || typeof value.title !== 'string'
    || value.title.length === 0
    || (level !== 'info' && level !== 'warning' && level !== 'critical')
    || !isOptionalString(value.body)
    || !isOptionalString(value.linkLabel)
    || (value.linkUrl !== undefined && !isSafeHttpsUrl(value.linkUrl))
  ) {
    return false
  }

  if (value.translations === undefined) return true
  if (!isRecord(value.translations)) return false

  return Object.entries(value.translations).every(([locale, translation]) => (
    TRANSLATION_LOCALES.has(locale) && isTranslation(translation)
  ))
}

export function parseNotice(raw: unknown): NoticeParseResult {
  if (raw === undefined || raw === null || raw === '') {
    return { notice: null, reason: null }
  }

  let value = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      return { notice: null, reason: 'invalid_json' }
    }
  }

  if (!validateNotice(value)) {
    return { notice: null, reason: 'invalid_schema' }
  }

  return { notice: value, reason: null }
}

function fillProvider(value: string, label: string): string {
  return value.replaceAll(NOTICE_PROVIDER_PLACEHOLDER, label)
}

function containsProvider(value: string | undefined): boolean {
  return value !== undefined && value.includes(NOTICE_PROVIDER_PLACEHOLDER)
}

function containsProviderInTranslation(translation: NoticeTranslation | undefined): boolean {
  return translation !== undefined
    && (containsProvider(translation.title)
      || containsProvider(translation.body)
      || containsProvider(translation.linkLabel))
}

function fillTranslation(translation: NoticeTranslation, label: string): NoticeTranslation {
  return {
    ...translation,
    ...(translation.title === undefined ? {} : { title: fillProvider(translation.title, label) }),
    ...(translation.body === undefined ? {} : { body: fillProvider(translation.body, label) }),
    ...(translation.linkLabel === undefined
      ? {}
      : { linkLabel: fillProvider(translation.linkLabel, label) }),
  }
}

/**
 * Resolves `{provider}` in the substitutable notice fields. A notice that
 * uses the placeholder without a resolved provider is dropped instead of
 * being served as an unfilled template; a notice without the placeholder is
 * returned untouched.
 */
export function applyNoticeProvider(notice: Notice | null, label: string | null): NoticeParseResult {
  if (notice === null) return { notice: null, reason: null }

  const translations = notice.translations
  const usesProvider = containsProvider(notice.id)
    || containsProvider(notice.title)
    || containsProvider(notice.body)
    || containsProvider(notice.linkLabel)
    || (translations !== undefined
      && Object.values(translations).some(containsProviderInTranslation))

  if (!usesProvider) return { notice, reason: null }
  if (label === null) return { notice: null, reason: 'provider_unknown' }

  const filledTranslations = translations === undefined
    ? undefined
    : Object.fromEntries(Object.entries(translations).map(([locale, translation]) => [
        locale,
        translation === undefined ? translation : fillTranslation(translation, label),
      ]))

  return {
    notice: {
      ...notice,
      id: fillProvider(notice.id, label),
      title: fillProvider(notice.title, label),
      ...(notice.body === undefined ? {} : { body: fillProvider(notice.body, label) }),
      ...(notice.linkLabel === undefined
        ? {}
        : { linkLabel: fillProvider(notice.linkLabel, label) }),
      ...(filledTranslations === undefined ? {} : { translations: filledTranslations }),
    },
    reason: null,
  }
}
