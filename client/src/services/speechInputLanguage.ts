import * as bridge from './bridge'
import { getSetting, setSetting } from './store'

export const SPEECH_INPUT_LANGUAGES = ['auto', 'ru', 'uk', 'en', 'de', 'zh'] as const

export type SpeechInputLanguage = (typeof SPEECH_INPUT_LANGUAGES)[number]

export function isSpeechInputLanguage(value: unknown): value is SpeechInputLanguage {
  return typeof value === 'string' && (SPEECH_INPUT_LANGUAGES as readonly string[]).includes(value)
}

export function normalizeSpeechInputLanguage(value: unknown): SpeechInputLanguage {
  return isSpeechInputLanguage(value) ? value : 'auto'
}

export async function getSpeechInputLanguage(): Promise<SpeechInputLanguage> {
  return normalizeSpeechInputLanguage(await getSetting('speechInput.language'))
}

export async function setSpeechInputLanguage(language: SpeechInputLanguage): Promise<void> {
  await setSetting('speechInput.language', normalizeSpeechInputLanguage(language))
}

export async function initSpeechInputLanguageMigration(): Promise<void> {
  const existing = await bridge.storeGet('speechInput.language')
  if (existing !== null && existing !== undefined) {
    if (normalizeSpeechInputLanguage(existing) !== existing) {
      await bridge.storeSet('speechInput.language', normalizeSpeechInputLanguage(existing))
    }
    return
  }

  const workMode = await bridge.storeGet('workMode')
  let legacyLanguage: unknown
  if (workMode === 'local') legacyLanguage = await bridge.storeGet('localAsr.language')
  if (workMode === 'server') legacyLanguage = await bridge.storeGet('server.language')
  await bridge.storeSet('speechInput.language', normalizeSpeechInputLanguage(legacyLanguage))
}

const SPEECH_LANGUAGE_ENGLISH_NAMES = {
  ru: 'Russian',
  uk: 'Ukrainian',
  en: 'English',
  de: 'German',
  zh: 'Chinese',
} as const satisfies Record<Exclude<SpeechInputLanguage, 'auto'>, string>

export function getSpeechLanguageEnglishName(
  lang: SpeechInputLanguage,
): (typeof SPEECH_LANGUAGE_ENGLISH_NAMES)[keyof typeof SPEECH_LANGUAGE_ENGLISH_NAMES] | null {
  return lang === 'auto' ? null : SPEECH_LANGUAGE_ENGLISH_NAMES[lang]
}

export function applySpeechLanguageToPrompt(
  preset: { builtin?: boolean; id: string },
  lang: SpeechInputLanguage,
): string | null {
  if (!preset.builtin || !['intent', 'faithful', 'casual'].includes(preset.id) || lang === 'auto') return null
  const name = getSpeechLanguageEnglishName(lang)
  if (!name) return null
  return `Speech language: the speaker dictated primarily in ${name}. Treat it as the expected transcript language: fix recognition errors against it and return the cleaned transcript in the same language; never translate it.`
}
