import type { TranslationKey } from '@/i18n'
import { getDefault } from '../defaults'
import { getSettingOrDefault, setSettings } from '../store'

export const TRANSLATE_LANGUAGES = ['uk', 'en', 'ru', 'de', 'pl', 'es', 'fr'] as const

export type TranslateLanguage = (typeof TRANSLATE_LANGUAGES)[number]

export interface TranslateLanguages {
  /** Text in any other language is translated into this one. */
  main: TranslateLanguage
  /** Where text that is already in the main language goes. Never equal to `main`. */
  alt: TranslateLanguage
}

const MAIN_LANGUAGE_KEY = 'translate.mainLanguage'
const ALT_LANGUAGE_KEY = 'translate.altLanguage'

/** The names the prompt uses. */
export const TRANSLATE_LANGUAGE_ENGLISH_NAMES: Record<TranslateLanguage, string> = {
  uk: 'Ukrainian',
  en: 'English',
  ru: 'Russian',
  de: 'German',
  pl: 'Polish',
  es: 'Spanish',
  fr: 'French',
}

export const TRANSLATE_LANGUAGE_LABELS: Record<TranslateLanguage, TranslationKey> = {
  uk: 'local.lang.uk',
  en: 'local.lang.en',
  ru: 'local.lang.ru',
  de: 'local.lang.de',
  pl: 'local.lang.pl',
  es: 'local.lang.es',
  fr: 'local.lang.fr',
}

function isTranslateLanguage(value: unknown): value is TranslateLanguage {
  return (TRANSLATE_LANGUAGES as readonly unknown[]).includes(value)
}

export function normalizeTranslateLanguages(main: unknown, alt: unknown): TranslateLanguages {
  const normalizedMain = isTranslateLanguage(main) ? main : getDefault<TranslateLanguage>(MAIN_LANGUAGE_KEY, 'uk')
  if (isTranslateLanguage(alt) && alt !== normalizedMain) return { main: normalizedMain, alt }
  return { main: normalizedMain, alt: normalizedMain === 'en' ? 'uk' : 'en' }
}

/** Sets one of the two languages. Picking the language of the other one swaps them. */
export function withTranslateLanguage(
  current: TranslateLanguages,
  slot: keyof TranslateLanguages,
  language: TranslateLanguage,
): TranslateLanguages {
  const other = slot === 'main' ? 'alt' : 'main'
  const next = { ...current, [slot]: language }
  if (next[other] === language) next[other] = current[slot]
  return next
}

export async function loadTranslateLanguages(): Promise<TranslateLanguages> {
  const [main, alt] = await Promise.all([
    getSettingOrDefault<string>(MAIN_LANGUAGE_KEY),
    getSettingOrDefault<string>(ALT_LANGUAGE_KEY),
  ])
  return normalizeTranslateLanguages(main, alt)
}

export async function saveTranslateLanguages(languages: TranslateLanguages): Promise<void> {
  await setSettings({ [MAIN_LANGUAGE_KEY]: languages.main, [ALT_LANGUAGE_KEY]: languages.alt })
}
