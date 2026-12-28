import { afterEach, describe, expect, it } from 'vitest'
import {
  AI_PROVIDERS,
  aiProvidersForDisplay,
  applyProviderSwitch,
  assessAiConfig,
  blankProfile,
  buildAiProviderConfig,
  checkAiKeyFormat,
  checkApiUrl,
  effectiveApiUrl,
  extractTestReply,
  formatCheckedAt,
  formatLatency,
  findProvider,
  gradeLatency,
  groupedAiProviders,
  isChatModelId,
  isCheckFresh,
  isProfileComplete,
  migrateLegacyProfiles,
  newDraftProfile,
  normalizeRemoteModels,
  normalizeProfiles,
  parseLegacyLatencies,
  parseProfiles,
  profileSubtitle,
  profileTitle,
  preferredAiProviderValue,
  reasoningEffortOptions,
  REASONING_EFFORT_OPTIONS,
  resolveActiveProfile,
  SERVICE_TIER_OPTIONS,
  supportsReasoningEffort,
  supportsServiceTier,
  type AiProfile,
  type LegacyProviderData,
} from '@/services/settings/aiProviderCatalog'
import { setLocale } from '@/i18n'

/**
 * These assertions protect the most regression-prone parts of the AI providers page:
 * 1. The provider catalog is the single source of truth, and every provider must have a default URL
 *    so selecting one never creates an unusable configuration.
 * 2. Format validation only performs checks that are unlikely to produce false positives; warning on
 *    a valid key costs more than missing a warning.
 * 3. Service-list parsing never throws; imported, exported, or manually edited data must not blank
 *    the page, and an invalid active id must not become "nothing enabled".
 */
describe('AI_PROVIDERS 清单', () => {
  it('every provider has a default URL', () => {
    for (const p of AI_PROVIDERS) {
      expect(p.defaultUrl, `${p.value} is missing a default URL`).toMatch(/^https?:\/\//)
    }
  })

  it('value 唯一', () => {
    const values = AI_PROVIDERS.map((p) => p.value)
    expect(new Set(values).size).toBe(values.length)
  })

  it('只有 Ollama 是免密钥的本机服务', () => {
    expect(AI_PROVIDERS.filter((p) => p.keyless).map((p) => p.value)).toEqual(['ollama'])
  })
})

describe('OpenCode Go provider preset', () => {
  it('uses the Go endpoint, starts with an empty model, and has no key format rule', () => {
    expect(findProvider('opencode_go').defaultUrl).toBe('https://opencode.ai/zen/go/v1')
    expect(blankProfile('opencode_go')).toMatchObject({ provider: 'opencode_go', model: '' })
    expect(checkAiKeyFormat('opencode_go', 'anything')).toBe('')
  })
})

describe('OpenRouter provider preset', () => {
  it('uses the official endpoint, the console link, and an optional URL', () => {
    const openrouter = findProvider('openrouter')
    expect(openrouter.defaultUrl).toBe('https://openrouter.ai/api/v1')
    expect(openrouter.urlOptional).toBe(true)
    expect(openrouter.consoleUrl).toBe('https://openrouter.ai/settings/keys')
    expect(blankProfile('openrouter')).toMatchObject({
      provider: 'openrouter',
      apiUrl: 'https://openrouter.ai/api/v1',
    })
  })

  it('recommends exactly the two curated models, and no other preset recommends anything', () => {
    expect(findProvider('openrouter').recommendedModels).toEqual([
      'deepseek/deepseek-v4.1-flash-1017',
      'anthropic/claude-haiku-5.5',
    ])
    expect(AI_PROVIDERS.filter((p) => p.recommendedModels).map((p) => p.value)).toEqual(['openrouter'])
  })

  it('is the only provider whose URL may be left blank', () => {
    expect(AI_PROVIDERS.filter((p) => p.urlOptional).map((p) => p.value)).toEqual(['openrouter'])
  })
})

describe('effectiveApiUrl', () => {
  it('falls back to the official endpoint for an optional-URL provider', () => {
    expect(effectiveApiUrl('openrouter', '')).toBe('https://openrouter.ai/api/v1')
    expect(effectiveApiUrl('openrouter', '   ')).toBe('https://openrouter.ai/api/v1')
  })

  it('keeps a custom URL and trims surrounding whitespace', () => {
    expect(effectiveApiUrl('openrouter', ' https://proxy.example/v1 ')).toBe('https://proxy.example/v1')
  })

  it('leaves a blank URL blank for providers that require one', () => {
    expect(effectiveApiUrl('deepseek', '')).toBe('')
    expect(effectiveApiUrl('deepseek', '  ')).toBe('')
  })

  it('does not grant optional-URL semantics to an unknown provider id', () => {
    expect(effectiveApiUrl('unknown-provider', '')).toBe('')
  })
})

describe('normalizeProfiles', () => {
  it('resolves a blank URL of an optional-URL provider to the official endpoint', () => {
    const [resolved] = normalizeProfiles([profile({ id: 'or', provider: 'openrouter', apiUrl: '  ' })])
    expect(resolved.apiUrl).toBe('https://openrouter.ai/api/v1')
  })

  it('leaves blank URLs of providers that require one untouched', () => {
    const source = [profile({ apiUrl: '' })]
    expect(normalizeProfiles(source)).toBe(source)
    expect(source[0].apiUrl).toBe('')
  })

  it('returns the same list when nothing needs resolving', () => {
    const source = [profile({ provider: 'openrouter' }), profile({ id: 'd' })]
    expect(normalizeProfiles(source)).toBe(source)
  })
})

describe('地区相关的供应商默认值', () => {
  afterEach(() => setLocale('en'))

  it('英文界面优先 OpenAI-compatible', () => {
    setLocale('en')
    expect(preferredAiProviderValue()).toBe('openai_compat')
    expect(aiProvidersForDisplay()[0].value).toBe('openai_compat')
    expect(blankProfile().provider).toBe('openai_compat')
  })

  it('乌克兰语界面不使用中国地区默认供应商', () => {
    setLocale('uk')
    expect(preferredAiProviderValue()).toBe('openai_compat')
    expect(aiProvidersForDisplay()[0].value).toBe('openai_compat')
    expect(blankProfile().provider).toBe('openai_compat')
  })
})

describe('groupedAiProviders', () => {
  afterEach(() => setLocale('en'))

  it('groups the editor dropdown by region and sorts each group alphabetically', () => {
    setLocale('en')
    const labelsOf = (group: string) => groupedAiProviders()
      .filter((item) => item.group === group)
      .map(({ provider }) => provider.label)

    expect(labelsOf('Global')).toEqual(['Groq', 'OpenAI', 'OpenCode Go', 'OpenRouter'])
    expect(labelsOf('China')).toEqual(['DeepSeek', 'Doubao (Volcengine Ark)', 'Qwen', 'Xiaomi MiMo'])
    expect(labelsOf('Local and custom')).toEqual(['Ollama (local)', 'OpenAI-compatible'])
  })

  it('lists every provider exactly once, with each group in one contiguous run', () => {
    setLocale('en')
    const grouped = groupedAiProviders()
    const groupRuns = grouped.filter((item, index) => index === 0 || item.group !== grouped[index - 1].group)

    expect(grouped.map(({ provider }) => provider.value).sort()).toEqual(AI_PROVIDERS.map((p) => p.value).sort())
    expect(groupRuns.map(({ group }) => group)).toEqual(['Global', 'China', 'Local and custom'])
  })

  it('does not reorder the catalog used by the migration logic', () => {
    const before = AI_PROVIDERS.map((p) => p.value)
    groupedAiProviders()
    expect(AI_PROVIDERS.map((p) => p.value)).toEqual(before)
  })
})

describe('checkAiKeyFormat', () => {
  it('空密钥不报警', () => {
    expect(checkAiKeyFormat('deepseek', '')).toBe('')
  })

  it('粘贴带进空白字符时报警', () => {
    expect(checkAiKeyFormat('deepseek', 'sk-abc def')).toContain('space')
    expect(checkAiKeyFormat('doubao', 'abc\ndef')).toContain('space')
  })

  it('DeepSeek / 千问 缺 sk- 前缀时报警', () => {
    expect(checkAiKeyFormat('deepseek', 'abcdef')).toContain('sk-')
    expect(checkAiKeyFormat('qwen', 'abcdef')).toContain('sk-')
  })

  it('不再对长度做断言——供应商改长度不该让合法密钥报警', () => {
    expect(checkAiKeyFormat('deepseek', 'sk-' + 'a'.repeat(64))).toBe('')
    expect(checkAiKeyFormat('deepseek', 'sk-abc')).toBe('')
    // 豆包的 key 不是 UUID 也不报警
    expect(checkAiKeyFormat('doubao', 'not-a-uuid-at-all')).toBe('')
  })

  it('没有专门规则的供应商只查空白字符', () => {
    expect(checkAiKeyFormat('mimo', 'whatever-key')).toBe('')
    expect(checkAiKeyFormat('openai_compat', 'anything')).toBe('')
  })
})

describe('checkApiUrl', () => {
  it('空地址不报警（由提交时统一处理）', () => {
    expect(checkApiUrl('')).toBe('')
  })

  it('缺协议前缀时报警', () => {
    expect(checkApiUrl('api.deepseek.com')).toContain('http')
  })

  it('接受 http 与 https', () => {
    expect(checkApiUrl('https://api.deepseek.com')).toBe('')
    expect(checkApiUrl('http://127.0.0.1:11434')).toBe('')
  })

  it('非法网址报警', () => {
    expect(checkApiUrl('https://')).toContain("valid URL")
  })
})

describe('extractTestReply', () => {
  const ollamaDetail = [
    'Elapsed: 812ms',
    'Model: qwen2.5:7b',
    'Sent: "Reply with OK only. Do not output anything else."',
    'Reply: OK',
  ].join('\n')
  const openAiCompatDetail = [
    'Elapsed: 1240ms',
    'Model: deepseek-v4-flash',
    'Sent: system="Reply with OK only. Do not output anything else." user="Connection test"',
    'Reply: OK',
  ].join('\n')

  it('takes only the reply from the Ollama detail', () => {
    expect(extractTestReply(ollamaDetail)).toBe('OK')
  })

  it('takes only the reply from the OpenAI-compatible detail', () => {
    expect(extractTestReply(openAiCompatDetail)).toBe('OK')
    expect(extractTestReply(openAiCompatDetail)).not.toContain('system=')
    expect(extractTestReply(openAiCompatDetail)).not.toContain('Reply with OK only')
  })

  it('returns an empty string without a reply line', () => {
    expect(extractTestReply('Elapsed: 5ms')).toBe('')
    expect(extractTestReply(undefined)).toBe('')
  })
})

describe('formatLatency', () => {
  it('1 秒以内用 ms，超过用秒', () => {
    expect(formatLatency(840)).toBe('840ms')
    expect(formatLatency(1240)).toBe('1.2s')
  })
})

describe('parseLegacyLatencies', () => {
  it('解析 model=ms 串', () => {
    expect(parseLegacyLatencies('deepseek-v4-flash=1240,qwen-plus=2380')).toEqual({
      'deepseek-v4-flash': 1240,
      'qwen-plus': 2380,
    })
  })

  it('忽略损坏的条目，绝不抛异常', () => {
    expect(parseLegacyLatencies('a=1,,broken,b=x,c=3')).toEqual({ a: 1, c: 3 })
    expect(parseLegacyLatencies('')).toEqual({})
  })
})

function profile(patch: Partial<AiProfile> = {}): AiProfile {
  return {
    id: 'p1',
    provider: 'deepseek',
    apiUrl: 'https://api.deepseek.com',
    apiKey: 'sk-key',
    model: 'deepseek-v4-flash',
    ...patch,
  }
}

describe('parseProfiles', () => {
  it('非数组一律当空列表（导入了坏文件、手改坏了数据库）', () => {
    expect(parseProfiles(null)).toEqual([])
    expect(parseProfiles('[]')).toEqual([])
    expect(parseProfiles({ profiles: [] })).toEqual([])
  })

  it('丢掉不是对象的条目，保留能救的', () => {
    const result = parseProfiles([profile(), 'junk', null, 42])
    expect(result).toHaveLength(1)
    expect(result[0].model).toBe('deepseek-v4-flash')
  })

  it('缺字段补空串、缺供应商回落到第一家', () => {
    const [entry] = parseProfiles([{ id: 'x' }])
    expect(entry).toEqual({
      id: 'x',
      provider: AI_PROVIDERS[0].value,
      apiUrl: '',
      apiKey: '',
      model: '',
      latencyMs: undefined,
    })
  })

  it('id 缺失或重复都要修掉：单选和编辑都靠 id 定位，重复会让你点 A 改到 B', () => {
    const ids = parseProfiles([{ model: 'a' }, { model: 'b' }, { id: 'same' }, { id: 'same' }])
      .map((p) => p.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('读回检测结论；ok 不是布尔值就当没测过', () => {
    const ok = parseProfiles([profile({ check: { ok: true, at: 1000, latencyMs: 1200 } })])[0].check
    expect(ok).toEqual({ ok: true, at: 1000, latencyMs: 1200, reason: undefined })

    const failed = parseProfiles([profile({ check: { ok: false, at: 1000, reason: '密钥被拒绝' } })])[0].check
    expect(failed?.ok).toBe(false)
    expect(failed?.reason).toBe('密钥被拒绝')

    expect(parseProfiles([{ ...profile(), check: { latencyMs: 1200 } }])[0].check).toBeUndefined()
    expect(parseProfiles([{ ...profile(), check: 'ok' }])[0].check).toBeUndefined()
  })

  it('preserves a stable check code and drops a non-string one', () => {
    const coded = parseProfiles([profile({
      check: { ok: false, at: 1000, reason: 'cut off', code: 'truncated_completion' },
    })])[0].check
    expect(coded).toEqual({
      ok: false,
      at: 1000,
      latencyMs: undefined,
      reason: 'cut off',
      code: 'truncated_completion',
    })

    const noCode = parseProfiles([profile({
      check: { ok: false, at: 1000, reason: 'old record' },
    })])[0].check
    expect(noCode?.code).toBeUndefined()

    const junkCode = parseProfiles([{
      id: 'junk-code',
      provider: 'deepseek',
      apiUrl: '',
      apiKey: '',
      model: '',
      check: { ok: false, at: 1000, reason: 'junk', code: 42 },
    }])[0].check
    expect(junkCode?.code).toBeUndefined()
  })

  it('更早版本平铺的 latencyMs 升级成"测通过"的结论（老版本只有测通才写这个数）', () => {
    const upgraded = parseProfiles([{ ...profile(), check: undefined, latencyMs: 1200 }])[0].check
    expect(upgraded).toEqual({ ok: true, latencyMs: 1200 })
    // 没有 at：那次是什么时候测的没人知道，界面上就不该声称"刚测过"
    expect(upgraded?.at).toBeUndefined()
  })

  it('脏的耗时不进结论', () => {
    expect(parseProfiles([{ ...profile(), latencyMs: 'fast' }])[0].check).toBeUndefined()
    expect(parseProfiles([{ ...profile(), latencyMs: Number.NaN }])[0].check).toBeUndefined()
  })
})

describe('gradeLatency', () => {
  it('五档，按口述场景的手感切：200 / 500 / 1000 / 2000', () => {
    expect(gradeLatency(0).label).toBe('Instant')
    expect(gradeLatency(199).label).toBe('Instant')
    expect(gradeLatency(200).label).toBe('Fast')
    expect(gradeLatency(499).label).toBe('Fast')
    expect(gradeLatency(500).label).toBe('Normal')
    expect(gradeLatency(999).label).toBe('Normal')
    expect(gradeLatency(1000).label).toBe('Slow')
    expect(gradeLatency(1999).label).toBe('Slow')
    expect(gradeLatency(2000).label).toBe('Too slow')
  })

  it('每一档都有词：极速也要说出来，用户才知道这个数好不好', () => {
    for (const ms of [80, 300, 700, 1500, 3000]) {
      expect(gradeLatency(ms).label).not.toBe('')
    }
  })

  it('颜色分三档，2 秒以上才升到 bad（那是"别用"，不只是"慢"）', () => {
    expect(gradeLatency(150).tone).toBe('ok')
    expect(gradeLatency(980).tone).toBe('ok')
    expect(gradeLatency(1400).tone).toBe('warn')
    expect(gradeLatency(2000).tone).toBe('bad')
    expect(gradeLatency(9000).tone).toBe('bad')
  })
})

describe('isCheckFresh', () => {
  const now = new Date('2026-08-03T12:00:00Z').getTime()

  it('保鲜期内才算新鲜——过期的结论不该继续挂绿灯', () => {
    expect(isCheckFresh({ ok: true, at: now - 60 * 1000 }, now)).toBe(true)
    expect(isCheckFresh({ ok: true, at: now - 23 * 3600 * 1000 }, now)).toBe(true)
    expect(isCheckFresh({ ok: true, at: now - 25 * 3600 * 1000 }, now)).toBe(false)
    expect(isCheckFresh({ ok: true, at: now - 3 * 24 * 3600 * 1000 }, now)).toBe(false)
  })

  it('没测过、或不知道什么时候测的，都不算新鲜', () => {
    expect(isCheckFresh(undefined, now)).toBe(false)
    expect(isCheckFresh({ ok: true, latencyMs: 300 }, now)).toBe(false)
  })
})

describe('formatCheckedAt', () => {
  const now = new Date('2026-08-03T12:00:00Z').getTime()

  // 断言"选了哪个粒度"，不写死具体文案：相对时间现在交给 Intl.RelativeTimeFormat
  // 渲染（英文的单复数没法用一条模板覆盖），所以文案随语言与 CLDR 走，不该锁死。
  const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })

  it('按最粗的合适粒度说"多久之前"', () => {
    setLocale('en')
    expect(formatCheckedAt(now - 30 * 1000, now)).toBe('just now')
    expect(formatCheckedAt(now - 5 * 60 * 1000, now)).toBe(rtf.format(-5, 'minute'))
    expect(formatCheckedAt(now - 3 * 3600 * 1000, now)).toBe(rtf.format(-3, 'hour'))
    expect(formatCheckedAt(now - 50 * 3600 * 1000, now)).toBe(rtf.format(-2, 'day'))
  })

  it('时钟往回跳时不说"负几分钟前"', () => {
    setLocale('en')
    expect(formatCheckedAt(now + 60 * 1000, now)).toBe('just now')
  })
})

describe('resolveActiveProfile', () => {
  it('id 失效时回落到第一条，而不是"什么都没启用"', () => {
    const list = [profile({ id: 'a' }), profile({ id: 'b' })]
    expect(resolveActiveProfile(list, 'b')?.id).toBe('b')
    expect(resolveActiveProfile(list, '已删掉的 id')?.id).toBe('a')
    expect(resolveActiveProfile(list, '')?.id).toBe('a')
  })

  it('空列表返回 null', () => {
    expect(resolveActiveProfile([], 'a')).toBeNull()
  })
})

describe('newDraftProfile', () => {
  it('starts without a model for any provider', () => {
    expect(newDraftProfile([], '').model).toBe('')
    expect(newDraftProfile([profile({ id: 'a', provider: 'groq' })], 'a')).toMatchObject({ provider: 'groq', model: '' })
  })

  it('never copies the URL or key of a saved profile', () => {
    const saved = profile({ id: 'saved', apiUrl: 'https://custom.example/v1', apiKey: 'sk-saved' })
    const draft = newDraftProfile([saved], saved.id)
    expect(draft.provider).toBe('deepseek')
    expect(draft.apiUrl).toBe(findProvider('deepseek').defaultUrl)
    expect(draft.apiKey).toBe('')
    expect(draft.id).not.toBe(saved.id)
  })

  it('follows the active provider even when its id is stale, and the preferred one with nothing saved', () => {
    const saved = profile({ id: 'a', provider: 'qwen', apiUrl: 'https://dashscope.aliyuncs.com/compatible-mode' })
    expect(newDraftProfile([saved], 'deleted-id').provider).toBe('qwen')
    expect(newDraftProfile([], '').provider).toBe(preferredAiProviderValue())
  })
})

describe('applyProviderSwitch', () => {
  it('replaces a URL and key inherited from the provider being left', () => {
    const qwen = profile({ id: 'q', provider: 'qwen', apiUrl: 'https://qwen.example/v1', apiKey: 'sk-qwen' })
    const ds = profile({ id: 'd', apiUrl: 'https://deepseek.example/v1', apiKey: 'sk-ds' })
    const draft = { ...blankProfile('qwen'), apiUrl: qwen.apiUrl, apiKey: qwen.apiKey }
    expect(applyProviderSwitch(draft, ['qwen3.6-flash'], 'deepseek', [qwen, ds])).toEqual({
      provider: 'deepseek',
      apiUrl: 'https://deepseek.example/v1',
      apiKey: 'sk-ds',
      models: ['qwen3.6-flash'],
    })
  })

  it('leaves no foreign key behind when switching back and forth', () => {
    const qwen = profile({ id: 'q', provider: 'qwen', apiUrl: 'https://qwen.example/v1', apiKey: 'sk-qwen' })
    const ds = profile({ id: 'd', apiKey: 'sk-ds' })
    const first = applyProviderSwitch(blankProfile('qwen'), ['qwen3.6-flash'], 'deepseek', [qwen, ds])
    const back = applyProviderSwitch(
      { ...blankProfile('qwen'), ...first },
      first.models,
      'qwen',
      [qwen, ds],
    )
    expect(back.apiKey).toBe('sk-qwen')
    expect(back.apiUrl).toBe('https://qwen.example/v1')
  })

  it('does the same when an existing card is edited rather than created', () => {
    const qwen = profile({ id: 'q', provider: 'qwen', apiUrl: 'https://qwen.example/v1', apiKey: 'sk-qwen' })
    const ds = profile({ id: 'd', apiKey: 'sk-ds' })
    const first = applyProviderSwitch(qwen, ['qwen3.6-flash'], 'deepseek', [qwen, ds])
    const back = applyProviderSwitch(
      { ...qwen, provider: first.provider, apiUrl: first.apiUrl, apiKey: first.apiKey },
      first.models,
      'qwen',
      [qwen, ds],
    )
    expect(back.apiKey).toBe('sk-qwen')
    expect(back.apiUrl).toBe('https://qwen.example/v1')
  })

  it('replaces the stored URL and key when an existing card is switched to another provider', () => {
    const qwen = profile({ id: 'q', provider: 'qwen', apiUrl: 'https://qwen.example/v1', apiKey: 'sk-qwen' })
    const next = applyProviderSwitch(qwen, ['qwen3.6-flash'], 'deepseek', [qwen])
    expect(next.apiUrl).toBe(findProvider('deepseek').defaultUrl)
    expect(next.apiKey).toBe('')
  })

  it('keeps model names from the provider being left', () => {
    const qwen = profile({ id: 'q', provider: 'qwen', model: 'qwen3.6-flash' })
    const next = applyProviderSwitch(qwen, ['qwen3.6-flash', 'qwen-plus'], 'deepseek', [qwen])
    expect(next.models).toEqual(['qwen3.6-flash', 'qwen-plus'])
  })

  it('keeps a recommended model from the provider being left', () => {
    const draft = { ...blankProfile('openrouter'), apiUrl: '' }
    const next = applyProviderSwitch(draft, ['anthropic/claude-haiku-5.5'], 'groq', [])
    expect(next.models).toEqual(['anthropic/claude-haiku-5.5'])
  })

  it('keeps a URL, key, and model names the user typed', () => {
    const draft = { ...blankProfile('qwen'), apiUrl: 'http://127.0.0.1:9000/v1', apiKey: 'sk-mine' }
    const next = applyProviderSwitch(draft, ['my-local-model'], 'deepseek', [])
    expect(next.apiUrl).toBe('http://127.0.0.1:9000/v1')
    expect(next.apiKey).toBe('sk-mine')
    expect(next.models).toEqual(['my-local-model'])
  })

  it('uses the target provider default URL when the optional URL was cleared', () => {
    const draft = { ...blankProfile('openrouter'), apiUrl: '' }
    const next = applyProviderSwitch(draft, ['deepseek/deepseek-v4.1-flash'], 'deepseek', [])
    expect(next.apiUrl).toBe(findProvider('deepseek').defaultUrl)
    expect(next.models).toEqual(['deepseek/deepseek-v4.1-flash'])
  })

  it('switches into and out of OpenRouter without leaking a URL or key', () => {
    const saved = { ...blankProfile('openrouter'), id: 'or', apiKey: 'sk-or-test' }
    const draft = { ...blankProfile('openrouter'), apiKey: 'sk-or-test' }
    const away = applyProviderSwitch(draft, ['deepseek/deepseek-v4.1-flash'], 'groq', [saved])
    expect(away.apiUrl).toBe(findProvider('groq').defaultUrl)
    expect(away.apiKey).toBe('')

    const back = applyProviderSwitch(
      { ...draft, provider: away.provider, apiUrl: away.apiUrl, apiKey: away.apiKey },
      away.models,
      'openrouter',
      [saved],
    )
    expect(back.apiUrl).toBe(findProvider('openrouter').defaultUrl)
    expect(back.apiKey).toBe('sk-or-test')
    expect(back.models).toEqual(['deepseek/deepseek-v4.1-flash'])
  })

  it('normalizes the selected reasoning level to the target provider', () => {
    const max = { ...blankProfile('openai'), reasoningEffort: 'max' }
    expect(applyProviderSwitch(max, [], 'openrouter', []).reasoningEffort).toBe('max')

    const minimal = { ...blankProfile('openai'), reasoningEffort: 'minimal' }
    expect(applyProviderSwitch(minimal, [], 'groq', []).reasoningEffort).toBeUndefined()
  })
})

describe('一行的标题与副标题', () => {
  it('没填模型时也有字，否则那一行看着像坏了', () => {
    expect(profileTitle(profile({ model: '  ' }))).toBe('no model set')
  })

  it('默认地址不重复念，自定义端点才显示主机名', () => {
    expect(profileSubtitle(profile())).toBe('DeepSeek')
    expect(profileSubtitle(profile({ provider: 'openai_compat', apiUrl: 'http://127.0.0.1:8000/v1' })))
      .toBe('OpenAI-compatible · 127.0.0.1:8000')
  })

  it('两个不同端点的 OpenAI 兼容在列表里能区分开——这正是旧结构做不到的事', () => {
    const a = profile({ id: 'a', provider: 'openai_compat', apiUrl: 'https://api.openai.com', model: 'gpt-4o-mini' })
    const b = profile({ id: 'b', provider: 'openai_compat', apiUrl: 'http://192.168.1.9:8000/v1', model: 'gpt-4o-mini' })
    expect(profileSubtitle(a)).not.toBe(profileSubtitle(b))
  })
})

describe('isProfileComplete', () => {
  it('does not require a key from keyless Ollama, and requires it from everyone else', () => {
    expect(isProfileComplete(profile({ apiKey: '' }))).toBe(false)
    expect(isProfileComplete(profile({ provider: 'ollama', apiKey: '', apiUrl: 'http://127.0.0.1:11434' }))).toBe(true)
  })

  it('lets a keyless provider run with a blank model, since the native layer substitutes its default', () => {
    expect(isProfileComplete(profile({ provider: 'ollama', apiKey: '', apiUrl: 'http://127.0.0.1:11434', model: '' }))).toBe(true)
    expect(isProfileComplete(profile({ provider: 'ollama', apiKey: '', apiUrl: 'http://127.0.0.1:11434', model: ' \t ' }))).toBe(true)
  })

  it('still treats a missing URL, model, or key as incomplete for keyed providers', () => {
    expect(isProfileComplete(profile({ apiUrl: '' }))).toBe(false)
    expect(isProfileComplete(profile({ model: ' ' }))).toBe(false)
    expect(isProfileComplete(profile({ provider: 'ollama', apiUrl: '' }))).toBe(false)
    expect(isProfileComplete(profile())).toBe(true)
  })
})

describe('assessAiConfig', () => {
  it('requires a key from a keyed provider', () => {
    const result = assessAiConfig({ provider: 'openai_compat', apiUrl: 'https://api.openai.com', apiKey: '', model: 'gpt-4o-mini' })
    expect(result.hasKey).toBe(false)
    expect(result.complete).toBe(false)
  })

  it('treats a whitespace-only model as missing for a keyed provider', () => {
    const result = assessAiConfig({ provider: 'openai_compat', apiUrl: 'https://api.openai.com', apiKey: 'sk-key', model: '   ' })
    expect(result.hasModel).toBe(false)
    expect(result.complete).toBe(false)
  })

  it('treats keyless Ollama with a URL as complete, without key or model', () => {
    const result = assessAiConfig({ provider: 'ollama', apiUrl: 'http://127.0.0.1:11434', apiKey: '', model: '' })
    expect(result.hasKey).toBe(true)
    expect(result.hasModel).toBe(true)
    expect(result.complete).toBe(true)
  })

  it('reports a missing URL for Ollama as incomplete', () => {
    const result = assessAiConfig({ provider: 'ollama', apiUrl: '', apiKey: '', model: '' })
    expect(result.hasUrl).toBe(false)
    expect(result.complete).toBe(false)
  })

  it('agrees with isProfileComplete for a keyed and a keyless profile', () => {
    const keyed = profile({ model: '' })
    const keyless = profile({ provider: 'ollama', apiKey: '', apiUrl: 'http://127.0.0.1:11434', model: '' })
    expect(isProfileComplete(keyed)).toBe(assessAiConfig(keyed).complete)
    expect(isProfileComplete(keyless)).toBe(assessAiConfig(keyless).complete)
  })
})

describe('migrateLegacyProfiles', () => {
  const legacy: LegacyProviderData[] = [
    {
      provider: 'deepseek',
      apiUrl: 'https://api.deepseek.com',
      apiKey: 'sk-ds',
      model: 'deepseek-v4-flash',
      models: ['deepseek-v4-flash', 'deepseek-chat'],
      latencies: { 'deepseek-v4-flash': 1200 },
    },
    // 没填密钥的一家不该被迁成"看着能用其实打不通"的服务
    { provider: 'qwen', apiUrl: '', apiKey: '', model: '', models: [], latencies: {} },
  ]

  it('每个候选模型各成一条，带上原来的地址、密钥；有耗时的算测通过一次', () => {
    const { profiles } = migrateLegacyProfiles(legacy, 'deepseek', 'deepseek-chat')
    expect(profiles.map((p) => p.model)).toEqual(['deepseek-v4-flash', 'deepseek-chat'])
    expect(profiles.every((p) => p.apiKey === 'sk-ds')).toBe(true)
    expect(profiles[0].check).toEqual({ ok: true, latencyMs: 1200 })
    expect(profiles[1].check).toBeUndefined()
  })

  it('老的「当前供应商 + 当前模型」成为启用项', () => {
    const { profiles, activeId } = migrateLegacyProfiles(legacy, 'deepseek', 'deepseek-chat')
    expect(resolveActiveProfile(profiles, activeId)?.model).toBe('deepseek-chat')
  })

  it('没填完的供应商直接跳过', () => {
    const { profiles } = migrateLegacyProfiles(legacy, 'deepseek', '')
    expect(profiles.some((p) => p.provider === 'qwen')).toBe(false)
  })

  it('新用户（什么都没配过）迁出空列表，不是一堆空壳', () => {
    const blank = AI_PROVIDERS.map((p) => ({
      provider: p.value, apiUrl: '', apiKey: '', model: '', models: [], latencies: {},
    }))
    const { profiles, activeId } = migrateLegacyProfiles(blank, '', '')
    expect(profiles).toEqual([])
    expect(activeId).toBe('')
  })

  it('id 是确定性的：重复迁移不会产生两份', () => {
    const first = migrateLegacyProfiles(legacy, 'deepseek', '')
    const second = migrateLegacyProfiles(legacy, 'deepseek', '')
    expect(first.profiles.map((p) => p.id)).toEqual(second.profiles.map((p) => p.id))
  })
})

describe('normalizeRemoteModels', () => {
  it('trims ids, removes empty entries, and keeps the first duplicate with its metadata', () => {
    expect(normalizeRemoteModels([
      { id: ' model-a ', name: 'Model A', input_price_per_million: 0.15 },
      { id: '', name: 'broken' },
      { id: 'model-a', name: 'Duplicate A' },
      { id: 'model-b' },
      { id: '  ' },
    ])).toEqual([
      { id: 'model-a', name: 'Model A', input_price_per_million: 0.15 },
      { id: 'model-b' },
    ])
  })

  it('hides batch, voice, and other non-chat models but keeps chat models with their metadata', () => {
    expect(normalizeRemoteModels([
      { id: 'openai/gpt-4o-mini', name: 'GPT-4o mini', input_price_per_million: 0.15 },
      { id: 'mistral-large-batch' },
      { id: 'openai/gpt-4o-mini-tts' },
      { id: 'nvidia/nemotron-3.5-content-safety:free' },
      { id: 'deepseek/deepseek-v4.1-flash' },
    ])).toEqual([
      { id: 'openai/gpt-4o-mini', name: 'GPT-4o mini', input_price_per_million: 0.15 },
      { id: 'deepseek/deepseek-v4.1-flash' },
    ])
  })
})

describe('isChatModelId', () => {
  it.each([
    'mistral-large-batch',
    'gpt-4o-batch',
    'whisper-large-v3-turbo',
    'distil-whisper-large-v3-en',
    'playai-tts-arabic',
    'gemini-2.5-flash-preview-tts',
    'gpt-4o-mini-transcribe',
    'gpt-4o-audio-preview',
    'gpt-4o-realtime-preview',
    'canopylabs/orpheus-v1-english',
    'text-embedding-3-small',
    'nomic-embed-text',
    'cohere/rerank-v3.5',
    'omni-moderation-latest',
    'meta-llama/llama-guard-4-12b',
    'nvidia/nemotron-3.5-content-safety:free',
    'gpt-image-1',
    'dall-e-3',
    'google/gemini-2.5-flash-image',
    'google/gemini-3-pro-image-preview',
    'nano-banana-pro',
  ])('hides %s', (id) => {
    expect(isChatModelId(id)).toBe(false)
  })

  it.each([
    'gpt-4o-mini',
    'openai/gpt-oss-20b',
    'llama-3.3-70b-versatile',
    'qwen2.5:7b',
    'qwen-omni-turbo',
    'nvidia/nemotron-3.5-lightning:free',
    'nvidia/nemotron-3.5-super-vl:free',
    'poolside/laguna-s-2.1:free',
    'google/gemini-2.5-flash',
    'openai/gpt-5-nano',
  ])('keeps %s', (id) => {
    expect(isChatModelId(id)).toBe(true)
  })

  it('matches whole id tokens, never substrings', () => {
    expect(isChatModelId('outstts-pro')).toBe(true)
    expect(isChatModelId('imagery-chat')).toBe(true)
    expect(isChatModelId('batching-flash')).toBe(true)
  })

  it('is case-insensitive', () => {
    expect(isChatModelId('Whisper-Large-V3')).toBe(false)
  })

  it('keeps every curated recommended model as a chat model', () => {
    for (const provider of AI_PROVIDERS) {
      for (const model of provider.recommendedModels ?? []) {
        expect(isChatModelId(model), `${provider.value}: ${model}`).toBe(true)
      }
    }
  })
})

describe('OpenAI provider preset', () => {
  it('is a first-class provider: official endpoint and console link', () => {
    const provider = findProvider('openai')
    expect(provider.value).toBe('openai')
    expect(provider.defaultUrl).toBe('https://api.openai.com')
    expect(provider.consoleUrl).toBe('https://platform.openai.com/api-keys')
    expect(blankProfile('openai')).toMatchObject({ provider: 'openai' })
  })

  it('has no key format rule of its own', () => {
    expect(checkAiKeyFormat('openai', 'sk-proj-anything')).toBe('')
  })
})

describe('OpenAI request tuning', () => {
  /**
   * Capability matrix: openai gets both knobs; every provider with a documented
   * `reasoning_effort` field gets effort only (no service tiers). Providers whose
   * endpoints were not verified, and local Ollama, get neither.
   */
  it('offers reasoning effort to providers with a documented field, service tier for openai only', () => {
    for (const value of ['openai', 'opencode_go', 'openai_compat', 'openrouter', 'groq', 'deepseek', 'qwen']) {
      expect(supportsReasoningEffort(value), value).toBe(true)
      expect(supportsServiceTier(value), value).toBe(value === 'openai')
    }
    for (const value of ['doubao', 'mimo', 'ollama']) {
      expect(supportsReasoningEffort(value), value).toBe(false)
      expect(supportsServiceTier(value), value).toBe(false)
    }
  })

  /**
   * Docs contract, verified against developers.openai.com (2026-10): reasoning effort values are
   * model-dependent and include none, minimal, low, medium, high, xhigh, and max. GPT-6 Luna, for
   * example, accepts only low/medium/high/xhigh/max and rejects the rest with HTTP 400 listing the
   * valid levels. OpenCode Zen/Go was probed live (2026-10-07): its chat/completions gateway accepts
   * the same seven values for GLM, DeepSeek, and Kimi models, and its error message lists exactly
   * this set. Keep the full documented set so the editor never invents or drops a level.
   */
  it('offers every reasoning effort level the OpenAI API documents', () => {
    expect([...REASONING_EFFORT_OPTIONS]).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  })

  /**
   * Docs contract, verified against developers.openai.com (2026-10): auto, default, and
   * priority, plus the `fast` alias that opts into Fast mode and is reported back as priority.
   * `flex` is deliberately not offered: it is documented as slower, beta, and limited to
   * selected models — a latency trap in a dictation app.
   */
  it('offers only the service tier values that make sense for dictation latency', () => {
    expect([...SERVICE_TIER_OPTIONS]).toEqual(['auto', 'default', 'priority', 'fast'])
  })

  /**
   * Provider enum contracts: OpenRouter's flat `reasoning_effort` is equivalent to
   * `reasoning.effort` and accepts the full set. Groq's documented enum omits `minimal` and
   * `max`; `default` is represented by "not set" (no field sent), so the editor offers the
   * union of Groq's model-specific sets: none/low/medium/high/xhigh.
   */
  it('filters levels the provider-wide enum rejects', () => {
    expect(reasoningEffortOptions('openai')).toEqual([...REASONING_EFFORT_OPTIONS])
    expect(reasoningEffortOptions('openai_compat')).toEqual([...REASONING_EFFORT_OPTIONS])
    expect(reasoningEffortOptions('openrouter')).toEqual([...REASONING_EFFORT_OPTIONS])
    expect(reasoningEffortOptions('groq')).toEqual(['none', 'low', 'medium', 'high', 'xhigh'])
  })

  it('builds the native request config with tuning only for providers that accept it', () => {
    expect(buildAiProviderConfig({
      provider: 'openai',
      apiUrl: 'https://relay.example/v1',
      apiKey: 'sk-test',
      model: 'gpt-5-mini',
      reasoningEffort: ' low ',
      serviceTier: 'fast',
    })).toEqual({
      provider: 'openai',
      api_url: 'https://relay.example/v1',
      api_key: 'sk-test',
      model: 'gpt-5-mini',
      extra: { reasoning_effort: 'low', service_tier: 'fast' },
    })

    // DeepSeek accepts reasoning effort but has no service tiers, so the tier is dropped.
    expect(buildAiProviderConfig({
      provider: 'deepseek',
      apiUrl: 'https://api.deepseek.com',
      apiKey: 'sk-test',
      model: 'deepseek-v4-flash',
      reasoningEffort: 'low',
      serviceTier: 'fast',
    })).toEqual({
      provider: 'deepseek',
      api_url: 'https://api.deepseek.com',
      api_key: 'sk-test',
      model: 'deepseek-v4-flash',
      extra: { reasoning_effort: 'low' },
    })

    // The generic compatible preset is opt-in: an untouched profile sends no extra field.
    expect(buildAiProviderConfig({
      provider: 'openai_compat',
      apiUrl: 'https://gateway.example/v1',
      apiKey: 'sk-test',
      model: 'glm-5.3-flash',
      reasoningEffort: 'minimal',
      serviceTier: 'fast',
    })).toEqual({
      provider: 'openai_compat',
      api_url: 'https://gateway.example/v1',
      api_key: 'sk-test',
      model: 'glm-5.3-flash',
      extra: { reasoning_effort: 'minimal' },
    })

    expect(buildAiProviderConfig({
      provider: 'openai_compat',
      apiUrl: 'https://gateway.example/v1',
      apiKey: 'sk-test',
      model: 'glm-5.3-flash',
    })).toEqual({
      provider: 'openai_compat',
      api_url: 'https://gateway.example/v1',
      api_key: 'sk-test',
      model: 'glm-5.3-flash',
    })

    expect(buildAiProviderConfig({
      provider: 'openrouter',
      apiUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-test',
      model: 'deepseek/deepseek-v4.1-flash',
      reasoningEffort: ' medium ',
      serviceTier: 'fast',
    })).toEqual({
      provider: 'openrouter',
      api_url: 'https://openrouter.ai/api/v1',
      api_key: 'sk-or-test',
      model: 'deepseek/deepseek-v4.1-flash',
      extra: { reasoning_effort: 'medium' },
    })

    // OpenRouter's flat `reasoning_effort` is equivalent to `reasoning.effort` and accepts
    // `max`, so the saved level is sent unchanged.
    expect(buildAiProviderConfig({
      provider: 'openrouter',
      apiUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-test',
      model: 'deepseek/deepseek-v4.1-flash',
      reasoningEffort: 'max',
    })).toEqual({
      provider: 'openrouter',
      api_url: 'https://openrouter.ai/api/v1',
      api_key: 'sk-or-test',
      model: 'deepseek/deepseek-v4.1-flash',
      extra: { reasoning_effort: 'max' },
    })

    // opencode_go sends reasoning effort but must never send a service tier.
    expect(buildAiProviderConfig({
      provider: 'opencode_go',
      apiUrl: 'https://opencode.ai/zen/go/v1',
      apiKey: 'oc_sk-test',
      model: 'glm-5.3-flash',
      reasoningEffort: ' high ',
      serviceTier: 'fast',
    })).toEqual({
      provider: 'opencode_go',
      api_url: 'https://opencode.ai/zen/go/v1',
      api_key: 'oc_sk-test',
      model: 'glm-5.3-flash',
      extra: { reasoning_effort: 'high' },
    })

    expect(buildAiProviderConfig({
      provider: 'opencode_go',
      apiUrl: 'https://opencode.ai/zen/go/v1',
      apiKey: 'oc_sk-test',
      model: 'kimi-k2.6',
      serviceTier: 'fast',
    })).toEqual({
      provider: 'opencode_go',
      api_url: 'https://opencode.ai/zen/go/v1',
      api_key: 'oc_sk-test',
      model: 'kimi-k2.6',
    })

    expect(buildAiProviderConfig({
      provider: 'openai',
      apiUrl: 'https://api.openai.com',
      apiKey: 'sk-test',
      model: 'gpt-5-mini',
      reasoningEffort: '',
      serviceTier: '',
    })).toEqual({
      provider: 'openai',
      api_url: 'https://api.openai.com',
      api_key: 'sk-test',
      model: 'gpt-5-mini',
    })
  })

  it('round-trips tuning through parseProfiles and drops junk values', () => {
    const parsed = parseProfiles([
      { ...profile({ provider: 'openai' }), reasoningEffort: ' high ', serviceTier: 'fast' },
    ])[0]
    expect(parsed.reasoningEffort).toBe('high')
    expect(parsed.serviceTier).toBe('fast')

    const junk = parseProfiles([
      { ...profile({ provider: 'openai' }), reasoningEffort: 42, serviceTier: { value: 'fast' } },
    ])[0]
    expect(junk.reasoningEffort).toBeUndefined()
    expect(junk.serviceTier).toBeUndefined()

    // A value outside the catalog's set (removed tier, hand-edited string) must not survive:
    // it would stay invisible in the editor and keep failing the request.
    const unknown = parseProfiles([
      { ...profile({ provider: 'openai' }), reasoningEffort: 'turbo', serviceTier: 'flex' },
    ])[0]
    expect(unknown.reasoningEffort).toBeUndefined()
    expect(unknown.serviceTier).toBeUndefined()

    // Provider-wide enums also apply on load: OpenRouter accepts `max`, while Groq rejects
    // `minimal` entirely.
    const openrouterMax = parseProfiles([
      profile({ provider: 'openrouter', reasoningEffort: 'max' }),
    ])[0]
    expect(openrouterMax.reasoningEffort).toBe('max')
    const groqMinimal = parseProfiles([
      profile({ provider: 'groq', reasoningEffort: 'minimal' }),
    ])[0]
    expect(groqMinimal.reasoningEffort).toBeUndefined()

    const blank = parseProfiles([profile({ provider: 'openai' })])[0]
    expect(blank.reasoningEffort).toBeUndefined()
    expect(blank.serviceTier).toBeUndefined()
  })
})

describe('Groq reasoning level', () => {
  it('offers the provider union and sends a selected level', () => {
    expect(reasoningEffortOptions('groq')).toEqual(['none', 'low', 'medium', 'high', 'xhigh'])
    expect(buildAiProviderConfig({
      provider: 'groq',
      apiUrl: 'https://api.groq.com/openai/v1',
      apiKey: 'gsk-test',
      model: 'openai/gpt-oss-120b',
      reasoningEffort: 'low',
    })).toEqual({
      provider: 'groq',
      api_url: 'https://api.groq.com/openai/v1',
      api_key: 'gsk-test',
      model: 'openai/gpt-oss-120b',
      extra: { reasoning_effort: 'low' },
    })
  })
})
