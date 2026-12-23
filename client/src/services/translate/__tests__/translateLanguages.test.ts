import { beforeEach, describe, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  setSettings: vi.fn(async (_settings: Record<string, unknown>) => undefined),
}))

vi.mock('@/services/store', () => ({
  getSettingOrDefault: vi.fn(async (key: string) => store.settings.get(key)),
  setSettings: (settings: Record<string, unknown>) => store.setSettings(settings),
}))

import en from '@/i18n/locales/en.json'
import uk from '@/i18n/locales/uk.json'
import {
  loadTranslateLanguages,
  normalizeTranslateLanguages,
  saveTranslateLanguages,
  TRANSLATE_LANGUAGE_ENGLISH_NAMES,
  TRANSLATE_LANGUAGE_LABELS,
  TRANSLATE_LANGUAGES,
  withTranslateLanguage,
} from '../translateLanguages'

beforeEach(() => {
  store.settings.clear()
  store.setSettings.mockClear()
})

describe('translate languages', () => {
  it('names every language for the prompt and for both locales', () => {
    for (const language of TRANSLATE_LANGUAGES) {
      expect(TRANSLATE_LANGUAGE_ENGLISH_NAMES[language]).toBeTruthy()
      expect(en[TRANSLATE_LANGUAGE_LABELS[language] as keyof typeof en]).toBeTruthy()
      expect(uk[TRANSLATE_LANGUAGE_LABELS[language] as keyof typeof uk]).toBeTruthy()
    }
  })

  it.each([
    { main: 'de', alt: 'fr', expected: { main: 'de', alt: 'fr' } },
    { main: 'xx', alt: 'fr', expected: { main: 'uk', alt: 'fr' } },
    { main: undefined, alt: undefined, expected: { main: 'uk', alt: 'en' } },
    { main: 'de', alt: 'xx', expected: { main: 'de', alt: 'en' } },
    { main: 'de', alt: 'de', expected: { main: 'de', alt: 'en' } },
    { main: 'en', alt: 'en', expected: { main: 'en', alt: 'uk' } },
    { main: 'en', alt: null, expected: { main: 'en', alt: 'uk' } },
  ])('normalizes $main / $alt', ({ main, alt, expected }) => {
    expect(normalizeTranslateLanguages(main, alt)).toEqual(expected)
  })

  it('sets one language and leaves the other', () => {
    expect(withTranslateLanguage({ main: 'uk', alt: 'en' }, 'main', 'de')).toEqual({ main: 'de', alt: 'en' })
    expect(withTranslateLanguage({ main: 'uk', alt: 'en' }, 'alt', 'pl')).toEqual({ main: 'uk', alt: 'pl' })
  })

  it('swaps them when the other one already has the picked language', () => {
    expect(withTranslateLanguage({ main: 'uk', alt: 'en' }, 'main', 'en')).toEqual({ main: 'en', alt: 'uk' })
    expect(withTranslateLanguage({ main: 'uk', alt: 'en' }, 'alt', 'uk')).toEqual({ main: 'en', alt: 'uk' })
  })

  it('loads the saved languages and normalizes them', async () => {
    store.settings.set('translate.mainLanguage', 'de')
    store.settings.set('translate.altLanguage', 'de')
    await expect(loadTranslateLanguages()).resolves.toEqual({ main: 'de', alt: 'en' })
  })

  it('saves both languages in one write', async () => {
    await saveTranslateLanguages({ main: 'pl', alt: 'es' })
    expect(store.setSettings.mock.calls).toEqual([
      [{ 'translate.mainLanguage': 'pl', 'translate.altLanguage': 'es' }],
    ])
  })
})
