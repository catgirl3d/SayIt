import { describe, expect, it, afterEach } from 'vitest'
import en from '../locales/en.json'
import uk from '../locales/uk.json'
import fr from '../locales/fr.json'
import {
  getLocale,
  isLocale,
  normalizePreference,
  resolveLocale,
  setLocale,
  t,
  tForLocale,
  LOCALES,
} from '..'
import {
  appPromptRuleDisplayName,
  historyAiNotAppliedDisplay,
  historyFailureReasonDisplay,
  localModelDisplayDescription,
  localModelDisplayLanguages,
  localModelDisplayName,
  promptPresetDisplayName,
  recordedAppDisplayName,
  recordedPromptPresetDisplayName,
} from '../displayNames'
import { TAGGED_SERVER_ERRORS } from '@/lib/errorMessages'

const LOCALE_TABLES = [['en', en], ['uk', uk], ['fr', fr]] as const

/**
 * 这些测试锁的是 i18n 的**不变量**，不是具体文案。
 * 断言里出现任何一句人类语言时都要先问：这条会不会在文案改一个字之后就挂？
 */
describe('locale 表', () => {
  it('includes the live system-audio settings, errors, overlay label, and diagnostics in every locale', () => {
    const liveSubtitleKeys = [
      'systemAudio.liveRecognitionLabel',
      'systemAudio.liveRecognitionHelp',
      'systemAudio.liveTargetHelp',
      'systemAudio.liveOriginalLabel',
      'systemAudio.livePhraseOverflow',
      'systemAudio.liveTimingUnavailable',
      'systemAudio.cleanupUnconfirmed',
      'systemAudio.captureTimingUnavailable',
      'systemAudio.debug.recognition',
      'systemAudio.debug.live',
      'systemAudio.debug.finished',
    ] as const

    for (const [locale, table] of LOCALE_TABLES) {
      for (const key of liveSubtitleKeys) {
        expect(table[key], `${locale}.${key}`).toBeTypeOf('string')
        expect(table[key].trim(), `${locale}.${key}`).not.toBe('')
      }
    }
  })

  it('says dictation stays blocked until pending live cleanup is confirmed', () => {
    expect(en['systemAudio.cleanupUnconfirmed']).toMatch(/dictation remains blocked until both are confirmed stopped/i)
    expect(en['systemAudio.cleanupUnconfirmed']).not.toMatch(/try stopping subtitles again/i)
    expect(uk['systemAudio.cleanupUnconfirmed']).toMatch(/диктування залишатиметься заблокованим, доки зупинку обох не буде підтверджено/i)
    expect(uk['systemAudio.cleanupUnconfirmed']).not.toMatch(/спробуйте.*зупинити/i)
    expect(en['systemAudio.cleanupFailed']).toMatch(/try stopping subtitles again/i)
    expect(uk['systemAudio.cleanupFailed']).toMatch(/спробуйте зупинити субтитри ще раз/i)
  })

  it('所有 locale 的 key 集合完全一致', () => {
    // 类型层面已经保证 en 不缺 key（i18n/index.ts 的 Record<TranslationKey, string>），
    // 这里补的是另一半：en 里**多出来**的 key 类型查不出来，只能靠测试。
    const enKeys = Object.keys(en).sort()
    for (const [locale, table] of LOCALE_TABLES.slice(1)) {
      expect(Object.keys(table).sort(), locale).toEqual(enKeys)
    }
  })

  it('没有空文案', () => {
    for (const [locale, table] of LOCALE_TABLES) {
      for (const [key, value] of Object.entries(table)) {
        expect(value.trim(), `${locale} 的 ${key} 是空的`).not.toBe('')
      }
    }
  })

  it('active locale interpolation placeholders match English', () => {
    // 漏掉一个 {name} 不会报错，只会在界面上少显示一个东西 —— 典型的静默失败。
    const placeholders = (text: string) => (text.match(/\{(\w+)\}/g) ?? []).sort()
    for (const [locale, table] of LOCALE_TABLES.slice(1)) {
      for (const key of Object.keys(en) as (keyof typeof en)[]) {
        expect(placeholders(table[key]), `${locale} key=${key}`).toEqual(placeholders(en[key]))
      }
    }
  })

  it('registers exactly the bundled locale files', () => {
    const bundled = Object.keys(import.meta.glob('../locales/*.json'))
      .map((path) => path.replace(/^.*\//, '').replace(/\.json$/, ''))
      .sort()
    expect(bundled).toEqual([...LOCALES].sort())
  })

  it('uses the selected provider label in every live-only message', () => {
    const liveOnlyKeys = [
      'asr.msg.liveOnlyActivation',
      'asr.msg.liveOnlySavedNotActivated',
      'asr.msg.liveOnlySavedReplacedActive',
      'asr.err.liveOnlyDictation',
      'asr.err.liveOnlyBatch',
      'asr.err.deepgramFluxLanguageUnsupported',
      'systemAudio.liveOnlyHelp',
    ] as const
    for (const key of liveOnlyKeys) {
      for (const [locale, table] of LOCALE_TABLES) {
        expect(table[key], `${locale}.${key}`).toContain('{label}')
      }
      expect(t(key, { label: 'Deepgram Flux' }), `rendered ${key}`).not.toContain('{label}')
    }
  })

  it('keeps exactly one named version slot in the release notes title', () => {
    for (const [locale, table] of LOCALE_TABLES) {
      expect(table['about.releaseNotes'].match(/\{\w+\}/g), locale).toEqual(['{versionLabel}'])
    }
  })

  it('active UI locales contain no Chinese glyphs', () => {
    const chineseGlyph = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u
    for (const [locale, table] of LOCALE_TABLES) {
      for (const [key, value] of Object.entries(table)) {
        expect(chineseGlyph.test(value), `${locale}.${key}`).toBe(false)
      }
    }
  })
})

describe('resolveLocale', () => {
  it('all Chinese variants fall back to English', () => {
    for (const tag of ['zh', 'zh-CN', 'zh-TW', 'zh-Hans', 'ZH-HK']) {
      expect(resolveLocale(tag), tag).toBe('en')
    }
  })

  it('resolves Ukrainian language and regional variants case-insensitively', () => {
    for (const tag of ['uk', 'uk-UA', 'uk_UA', 'UK', 'uk-ua', 'UK_ua']) {
      expect(resolveLocale(tag), tag).toBe('uk')
    }
  })

  it('resolves French language and regional variants case-insensitively', () => {
    for (const tag of ['fr', 'fr-FR', 'fr_CA', 'FR', 'fr-ca', 'fr_BE', 'fr-CH']) {
      expect(resolveLocale(tag), tag).toBe('fr')
    }
  })

  it('其余语言与空值一律落到英文', () => {
    for (const tag of ['en', 'en-US', 'ja-JP', 'ko-KR', 'de', '', null, undefined]) {
      expect(resolveLocale(tag), String(tag)).toBe('en')
    }
  })
})

describe('normalizePreference', () => {
  it('preserves supported values and migrates the removed Chinese UI locale', () => {
    expect(normalizePreference('auto')).toBe('auto')
    expect(normalizePreference('en')).toBe('en')
    expect(normalizePreference('uk')).toBe('uk')
    expect(normalizePreference('fr')).toBe('fr')
    expect(normalizePreference('zh-CN')).toBe('en')
    expect(normalizePreference('zh-Hans')).toBe('en')
  })

  it('脏数据回落 auto', () => {
    for (const value of ['EN', 'de', 'fr-FR', '', null, undefined, 42, {}]) {
      expect(normalizePreference(value), String(value)).toBe('auto')
    }
  })
})

describe('t', () => {
  afterEach(() => setLocale('en'))

  // 断言对照 JSON 表本身，不写死具体文案：改一个字就挂的测试没人愿意维护，
  // 而这里要锁的是「t 有没有按当前语言查表」这个机制。
  it('按当前语言取文案', () => {
    setLocale('en')
    expect(t('nav.home')).toBe(en['nav.home'])
    setLocale('uk')
    expect(t('nav.home')).toBe(uk['nav.home'])
    setLocale('fr')
    expect(t('nav.home')).toBe(fr['nav.home'])
  })

  it('替换插值占位符', () => {
    setLocale('en')
    const rendered = t('titleBar.presetTooltip', { name: 'Faithful' })
    expect(rendered).toBe(en['titleBar.presetTooltip'].replace('{name}', 'Faithful'))
    expect(rendered).not.toContain('{name}')
  })

  it('未提供的占位符原样保留，不吐 undefined', () => {
    setLocale('en')
    expect(t('titleBar.presetTooltip')).toContain('{name}')
    expect(t('titleBar.presetTooltip')).not.toContain('undefined')
  })
})

describe('tForLocale', () => {
  afterEach(() => setLocale('en'))

  it('resolves text for an explicit locale independently of currentLocale', () => {
    setLocale('en')
    expect(tForLocale('nav.home', 'uk')).toBe(uk['nav.home'])
    expect(tForLocale('nav.home', 'fr')).toBe(fr['nav.home'])
    expect(tForLocale('nav.home', 'fr-CA')).toBe(fr['nav.home'])
    expect(tForLocale('nav.home', 'en')).toBe(en['nav.home'])

    setLocale('uk')
    expect(tForLocale('nav.home', 'en')).toBe(en['nav.home'])
    expect(tForLocale('nav.home', 'uk')).toBe(uk['nav.home'])
  })

  it('interpolates placeholders in explicit locale', () => {
    const rendered = tForLocale('titleBar.presetTooltip', 'uk', { name: 'Faithful' })
    expect(rendered).toBe(uk['titleBar.presetTooltip'].replace('{name}', 'Faithful'))
    expect(rendered).not.toContain('{name}')
  })

  it('falls back to default locale for invalid locale tag', () => {
    expect(tForLocale('nav.home', 'unknown-tag')).toBe(en['nav.home'])
  })
})

describe('内置名称显示', () => {
  afterEach(() => setLocale('en'))

  it('内置 preset 与应用规则按稳定 id 切换语言', () => {
    const preset = { id: 'intent', name: 'legacy name', builtin: true }
    const rule = { id: 'notepad', appId: 'notepad', name: 'legacy name', builtin: true }

    for (const [locale, table] of LOCALE_TABLES) {
      setLocale(locale)
      expect(promptPresetDisplayName(preset), locale).toBe(table['builtinPreset.intent'])
      expect(appPromptRuleDisplayName(rule), locale).toBe(table['builtinApp.notepad'])
      expect(recordedPromptPresetDisplayName('intent', 'legacy name'), locale).toBe(table['builtinPreset.intent'])
      expect(recordedAppDisplayName('notepad', 'legacy name'), locale).toBe(table['builtinApp.notepad'])
    }
  })

  it('用户自建名称与未知历史名称保持原样', () => {
    setLocale('en')
    expect(promptPresetDisplayName({ id: 'custom', name: 'My preset', builtin: false })).toBe('My preset')
    expect(appPromptRuleDisplayName({ id: 'slack', appId: 'slack', name: 'My Slack', builtin: false })).toBe('My Slack')
    expect(recordedPromptPresetDisplayName('custom', 'My preset')).toBe('My preset')
    expect(recordedAppDisplayName('slack', 'My Slack')).toBe('My Slack')
  })
})

describe('本地模型目录显示', () => {
  afterEach(() => setLocale('en'))

  it('已知模型按稳定 id 切换名称、简介和语种', () => {
    const model = {
      id: 'qwen3-asr-1.7b-gguf',
      name: 'raw name',
      description: 'raw description',
      languages_label: 'raw languages',
    }

    for (const [locale, table] of LOCALE_TABLES) {
      setLocale(locale)
      expect(localModelDisplayName(model), locale).toBe(table['localModel.qwen17Accurate.name'])
      expect(localModelDisplayDescription(model), locale).toBe(table['localModel.qwen17Accurate.description'])
      expect(localModelDisplayLanguages(model), locale).toBe(table['localModel.qwen17Accurate.languages'])
    }
  })

  it('未知或用户侧载模型保留目录原文', () => {
    setLocale('en')
    const model = {
      id: 'custom-local-model',
      name: 'Custom model',
      description: 'Custom description',
      languages_label: 'Custom languages',
    }
    expect(localModelDisplayName(model)).toBe(model.name)
    expect(localModelDisplayDescription(model)).toBe(model.description)
    expect(localModelDisplayLanguages(model)).toBe(model.languages_label)
  })
})

describe('历史失败原因显示', () => {
  afterEach(() => setLocale('en'))

  it('新记录按稳定 code 跟随当前界面语言', () => {
    const record = { failReasonCode: 'provider_bad_key' as const, failReason: '底层原文' }

    expect(historyFailureReasonDisplay(record)).toBe(en['err.provider.badKey'])
  })

  it('localizes the insufficient-balance history category in the active locale', () => {
    const record = {
      failReasonCode: 'provider_insufficient_balance' as const,
      failReason: 'OpenRouter transcription request returned HTTP status 402',
    }

    for (const [locale, table] of LOCALE_TABLES) {
      setLocale(locale)
      const localized = historyFailureReasonDisplay(record)
      expect(localized, locale).toBe(table['err.provider.insufficientBalance'])
      expect(localized, locale).not.toBe(record.failReason)
      if (locale !== 'en') expect(localized, locale).not.toBe(en['err.provider.insufficientBalance'])
    }
  })

  it('shows the timeout title for a recording whose processing timed out', () => {
    setLocale('en')
    expect(historyFailureReasonDisplay({ failReasonCode: 'processing_timeout' }))
      .toBe(en['recorder.processingTimeoutTitle'])
  })

  it.each(TAGGED_SERVER_ERRORS)('localizes the $code history failure in the active locale', ({ code, messageKey }) => {
    const record = { failReasonCode: code }

    for (const [locale, table] of LOCALE_TABLES) {
      setLocale(locale)
      expect(historyFailureReasonDisplay(record), locale).toBe(table[messageKey])
    }
  })

  it('localizes a local recognition failure in the active locale', () => {
    const record = { failReasonCode: 'local_asr_failed' as const }

    for (const [locale, table] of LOCALE_TABLES) {
      setLocale(locale)
      expect(historyFailureReasonDisplay(record), locale).toBe(table['err.local.asrFailed'])
    }
  })

  it('老记录没有 code 时原样显示', () => {
    setLocale('en')
    expect(historyFailureReasonDisplay({ failReason: '旧版失败原因' })).toBe('旧版失败原因')
  })
})

describe('历史 AI 未应用标记', () => {
  afterEach(() => setLocale('en'))

  it('translates the mark from the stable status and follows the active locale', () => {
    for (const [locale, table] of LOCALE_TABLES) {
      setLocale(locale)
      expect(historyAiNotAppliedDisplay('failed'), locale).toBe(table['record.aiNotAppliedFailed'])
      expect(historyAiNotAppliedDisplay('unavailable'), locale).toBe(table['record.aiNotAppliedUnavailable'])
    }
  })

  it('leaves applied, skipped, and legacy records without a mark', () => {
    for (const status of ['applied', 'skipped', undefined] as const) {
      expect(historyAiNotAppliedDisplay(status), String(status)).toBe('')
    }
  })
})

describe('locale 状态', () => {
  afterEach(() => setLocale('en'))

  it('isLocale 只认受支持的值', () => {
    expect(LOCALES).toEqual(['en', 'uk', 'fr'])
    expect(LOCALES.every(isLocale)).toBe(true)
    for (const value of ['zh', 'zh-CN', 'en-US', 'fr-FR', '', null, 1]) {
      expect(isLocale(value), String(value)).toBe(false)
    }
  })

  it('setLocale 忽略非法值', () => {
    setLocale('en')
    // @ts-expect-error 故意传非法值：运行时来源（overlay payload）不受类型保护
    setLocale('de')
    expect(getLocale()).toBe('en')
  })

  it('setLocale applies French', () => {
    setLocale('fr')
    expect(getLocale()).toBe('fr')
  })
})
