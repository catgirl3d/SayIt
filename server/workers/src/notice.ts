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
  translations?: Partial<Record<'zh-CN' | 'en' | 'uk', NoticeTranslation>>
  [key: string]: unknown
}

export interface NoticeParseResult {
  notice: Notice | null
  reason: string | null
}

const TRANSLATION_LOCALES = new Set(['zh-CN', 'en', 'uk'])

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
