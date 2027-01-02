import { describe, it, expect } from 'vitest'
import { t } from '@/i18n'
import {
  ASR_PLATFORMS,
  ASR_PROVIDERS,
  GEMINI_BATCH_MODEL,
  asrAvailabilityLabel,
  asrProfileCheckShouldInvalidate,
  buildAsrProviderConfig,
  changeAsrProfileProvider,
  CUSTOM_ASR_PROVIDER,
  describeAsrMissing,
  effectiveAsrCredentials,
  emptyAsrProfile,
  findAsrProvider,
  gradeAsrLatency,
  groupedAsrProviders,
  keyFingerprint,
  normalizeAsrProfileForSave,
  parseAsrProfiles,
  providersOfPlatform,
  resolveActiveAsrProfile,
  resolveAsrRequestMetadata,
  supportsBatchAsr,
  type AsrProfile,
} from '@/services/settings/asrProviderCatalog'

function profile(over: Partial<AsrProfile> = {}): AsrProfile {
  return { ...emptyAsrProfile(), ...over }
}

describe('ASR_PROVIDERS 结构性不变量', () => {
  it('id 唯一', () => {
    const ids = ASR_PROVIDERS.map((p) => p.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('每项都有标题、模型名、一句定位', () => {
    for (const p of ASR_PROVIDERS) {
      expect(p.label.trim()).not.toBe('')
      if (!p.customEndpoint) expect(p.model.trim()).not.toBe('')
      expect(p.blurb.trim()).not.toBe('')
      expect(['mainland_china', 'global', 'custom']).toContain(p.availability)
    }
  })

  // 这条断言变过两次，记下来免得再绕回去：
  //   v1「每一家都是 mainland_china」—— 只是把当时的事实写死，加海外供应商时它拦的是新功能；
  //   v2「每种地区都有展示文案」—— 于是七张卡上各挂一句「面向中国大陆账号」，是纯噪音；
  //   现在：国内是默认情形，不给字；只有需要海外账号/网络的才提醒。
  it('只有海外供应商才给地区提示，国内的不占字', () => {
    for (const p of ASR_PROVIDERS) {
      const label = asrAvailabilityLabel(p).trim()
      if (p.availability === 'global') expect(label).not.toBe('')
      else expect(label).toBe('')
    }
    // 至少还有一家是海外的，否则上面那半条断言等于没跑
    expect(ASR_PROVIDERS.some((p) => p.availability === 'global')).toBe(true)
  })

  it('平台都在 ASR_PLATFORMS 里有定义', () => {
    for (const p of ASR_PROVIDERS) expect(ASR_PLATFORMS[p.platform]).toBeTruthy()
  })

  // 卡片标题不该再出现「（qwen3.5-omni-plus，ASR+AI）」这种括号串——模型名有自己的一行
  it('标题不带括号与模型名', () => {
    for (const p of ASR_PROVIDERS) {
      expect(p.label).not.toMatch(/[（(]/)
      if (p.model) expect(p.label).not.toContain(p.model)
    }
  })

  it('6 Qwen profiles share the same credential platform', () => {
    expect(providersOfPlatform('qwen').map((p) => p.id)).toEqual([
      'qwen_audio_stream', 'qwen', 'qwen_realtime', 'qwen_omni_35_plus', 'qwen_omni_35_flash',
      'qwen_omni_38_realtime',
    ])
  })

  it('describes Qwen 3.8 Omni as buffered without unverified quality claims', () => {
    const provider = findAsrProvider('qwen_omni_38_realtime')

    expect(provider).toMatchObject({
      id: 'qwen_omni_38_realtime',
      model: 'qwen3.8-omni-flash-realtime',
      platform: 'qwen',
      omni: true,
    })
    expect(provider?.label).toContain('Qwen 3.8 Omni Flash')
    expect(provider?.blurb).toMatch(/after you finish speaking/i)
    expect(provider?.blurb).toMatch(/does not mean live captions/i)
    expect(provider?.blurb).not.toMatch(/more accurate|faster|cheaper|superior/i)
  })

  it('shows on every Omni card the model the request and metadata actually use', () => {
    const omniEntries = ASR_PROVIDERS.filter((entry) => entry.omni)
    expect(omniEntries.length).toBeGreaterThan(0)
    for (const entry of omniEntries) {
      const requestProfile = emptyAsrProfile(entry.id)
      const config = buildAsrProviderConfig(requestProfile, 'auto')

      expect(requestProfile.model).toBe(entry.model)
      expect(config.provider).toBe('qwen_omni')
      expect(config.extra).toMatchObject({ model: entry.model })
      expect(resolveAsrRequestMetadata(requestProfile)).toEqual({
        engine: 'qwen_omni',
        model: entry.model,
      })
    }
  })

  /** The catalog order is the recommendation order (card order); the first two are pinned. */
  it('推荐顺序：豆包第一，千问 Audio 3.1 第二', () => {
    expect(ASR_PROVIDERS.slice(0, 2).map((p) => p.id)).toEqual(['doubao_v2', 'qwen_audio_stream'])
  })

  it('groups the editor dropdown by availability and sorts each group alphabetically', () => {
    const labelsOf = (group: string) => groupedAsrProviders()
      .filter((item) => item.group === group)
      .map(({ entry }) => entry.label)

    expect(labelsOf(t('asrProvider.groupGlobal'))).toEqual([
      'Deepgram',
      'Deepgram Flux',
      'ElevenLabs Scribe',
      'Gemini',
      'Gemini Live',
      'Groq Whisper',
      'OpenAI',
      'OpenRouter',
      'Soniox',
    ])
    expect(labelsOf(t('asrProvider.groupChina'))).toEqual([
      'Doubao ASR',
      'Qwen 3.5 Omni Flash',
      'Qwen 3.5 Omni Plus',
      'Qwen 3.8 Omni Flash Realtime',
      'Qwen ASR',
      'Qwen ASR streaming',
      'Qwen Audio 3.1 streaming',
      'Xiaomi MiMo',
    ])
    expect(labelsOf(t('asrProvider.groupCustom'))).toEqual(['OpenAI-compatible ASR'])
  })

  it('starts a new service on the first grouped editor entry (Deepgram)', () => {
    const first = groupedAsrProviders()[0].entry
    expect(first.id).toBe('deepgram')
    expect(emptyAsrProfile().provider).toBe(first.id)
  })

  it('lists every provider exactly once, with each group in one contiguous run', () => {
    const grouped = groupedAsrProviders()
    const groupRuns = grouped.filter((item, index) => index === 0 || item.group !== grouped[index - 1].group)

    expect(grouped.map(({ entry }) => entry.id).sort()).toEqual(ASR_PROVIDERS.map((p) => p.id).sort())
    expect(groupRuns.map(({ group }) => group)).toEqual([
      t('asrProvider.groupGlobal'),
      t('asrProvider.groupChina'),
      t('asrProvider.groupCustom'),
    ])
  })

  it('does not reorder the curated catalog when building the grouped view', () => {
    const before = ASR_PROVIDERS.map((p) => p.id)
    groupedAsrProviders()
    expect(ASR_PROVIDERS.map((p) => p.id)).toEqual(before)
  })

  /** Diagnostics probes only these providers after an explicit user action. */
  it('marks exactly the providers whose Diagnostics check is manual-only', () => {
    expect(ASR_PROVIDERS.filter((p) => p.manualTestOnly).map((p) => p.id).sort()).toEqual([
      'deepgram',
      'elevenlabs',
      'gemini_transcribe',
      'groq_whisper',
      'mimo',
      'openai_transcribe',
      'openrouter_transcribe',
      'qwen',
    ])
  })

  it('Qwen Audio catalog identifies the active 3.1 model without unverified quality claims', () => {
    const provider = findAsrProvider('qwen_audio_stream')

    expect(provider?.model).toBe('qwen-audio-3.1-asr-flash-streaming')
    expect(provider?.label).toContain('Qwen Audio 3.1')
    expect(provider?.blurb.toLowerCase()).not.toMatch(/accuracy|accurate|fast|quick/)
  })

  /**
   * Only qwen3-asr-flash-realtime requires a workspace ID. The existing
   * no-workspace behavior is preserved for Qwen Audio; the historical generic-host
   * probe covered 3.0 and is not evidence of a live 3.1 connection.
   */
  it('只有 qwen_realtime 需要业务空间 ID', () => {
    expect(ASR_PROVIDERS.filter((p) => p.needsWorkspaceId).map((p) => p.id)).toEqual([
      'qwen_realtime',
    ])
  })

  it('findAsrProvider 查得到也查不崩', () => {
    expect(findAsrProvider('doubao_v2')?.platform).toBe('doubao')
    expect(findAsrProvider('nope')).toBeUndefined()
  })

  it('exposes the frozen buffered provider defaults and model choices', () => {
    expect(GEMINI_BATCH_MODEL).toBe('gemini-transcribe-1')
    expect(findAsrProvider('groq_whisper')).toMatchObject({
      model: 'whisper-large-v3-turbo',
      models: ['whisper-large-v3-turbo', 'whisper-large-v3'],
    })
    expect(findAsrProvider('openai_transcribe')).toMatchObject({
      platform: 'openai',
      model: 'gpt-transcribe',
      models: ['gpt-transcribe', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'whisper-1'],
    })
    expect(findAsrProvider('gemini_transcribe')).toMatchObject({
      platform: 'gemini',
      model: 'gemini-transcribe-1',
      models: ['gemini-transcribe-1', 'gemini-3.5-transcribe'],
    })
    expect(findAsrProvider('gemini_live')).toMatchObject({
      id: 'gemini_live',
      label: 'Gemini Live',
      model: 'gemini-transcribe-live-1',
      models: ['gemini-transcribe-live-1'],
      platform: 'gemini',
      availability: 'global',
      streaming: true,
    })
    expect(findAsrProvider('openrouter_transcribe')).toMatchObject({
      platform: 'openrouter',
      model: 'openai/gpt-transcribe',
      models: [
        'openai/gpt-transcribe',
        'qwen/qwen3-asr-1.7b',
        'qwen/qwen3-asr-0.6b',
        'qwen/qwen-audio-3.1-asr-flash',
        'microsoft/mai-transcribe-2',
        'microsoft/mai-transcribe-2.5',
        'google/chirp-3',
        'google/gemini-3.5-transcribe',
        'openai/gpt-4o-transcribe',
        'openai/gpt-4o-mini-transcribe',
        'openai/whisper-large-v3-turbo',
        'openai/whisper-large-v3',
        'openai/whisper-1',
        'deepgram/nova-3',
        'meta/muse-voice-transcribe-1.0',
        'x-ai/grok-stt-2.0',
        'mistralai/voxtral-mini-transcribe',
        'mistralai/voxtral-small-24b-2507-stt',
        'mistralai/voxtral-mini-3b-2507',
        'nvidia/parakeet-tdt-0.6b-v3',
        'nvidia/nemotron-3.5-asr-streaming-multilingual-0.6b',
        'nvidia/nemotron-3.5-transcribe',
        'fish-audio/transcribe-2-pro:free',
      ],
    })
  })

  it('defaults new Gemini services to Transcribe 1 and keeps a saved 3.5 selection', () => {
    const check = { ok: true, at: 123, latencyMs: 80, audioSec: 2 }
    expect(emptyAsrProfile('gemini_transcribe').model).toBe('gemini-transcribe-1')
    const [gemini] = parseAsrProfiles([{
      id: 'gemini-3-5',
      provider: 'gemini_transcribe',
      apiKey: '[redacted]',
      model: 'gemini-3.5-transcribe',
      check,
    }])

    expect(gemini.model).toBe('gemini-3.5-transcribe')
    expect(gemini.check).toEqual({ ...check, reason: undefined })
    expect(buildAsrProviderConfig(gemini, 'uk').extra).toEqual({
      model: 'gemini-3.5-transcribe',
      language: 'uk',
    })
  })

  it('keeps existing Groq profile credentials and language payload intact', () => {
    const groq = profile({
      provider: 'groq_whisper',
      model: 'whisper-large-v3-turbo',
      apiKey: 'groq-profile-key',
    })
    expect(buildAsrProviderConfig(groq, 'uk')).toEqual({
      provider: 'groq_whisper',
      api_key: 'groq-profile-key',
      app_id: '',
      extra: { model: 'whisper-large-v3-turbo', language: 'uk' },
    })
  })

  it('preserves a saved Groq v3 selection and its check in the request config', () => {
    const check = { ok: true, at: 123, latencyMs: 80, audioSec: 2 }
    const [groq] = parseAsrProfiles([{
      id: 'groq-v3',
      provider: 'groq_whisper',
      apiKey: 'groq-profile-key',
      model: 'whisper-large-v3',
      check,
    }])

    expect(groq.model).toBe('whisper-large-v3')
    expect(groq.check).toEqual({ ...check, reason: undefined })
    expect(buildAsrProviderConfig(groq, 'uk').extra).toEqual({
      model: 'whisper-large-v3',
      language: 'uk',
    })
  })

  it('keeps providers without extra payloads unchanged', () => {
    expect(buildAsrProviderConfig(profile({ provider: 'doubao_v2' }), 'auto').extra).toBeUndefined()
  })

  it('sends the WorkspaceId and speech language with a buffered qwen_realtime request', () => {
    const realtime = profile({ provider: 'qwen_realtime', workspaceId: ' ws-1 ', apiKey: 'qwen-key' })
    expect(buildAsrProviderConfig(realtime, 'uk').extra).toEqual({ workspaceId: 'ws-1', language: 'uk' })
  })

  it('omits the language and an empty WorkspaceId from a buffered qwen_realtime request under auto', () => {
    const realtime = profile({ provider: 'qwen_realtime', workspaceId: '   ', apiKey: 'qwen-key' })
    const { extra } = buildAsrProviderConfig(realtime, 'auto')
    expect(extra).toEqual({})
    expect(extra).not.toHaveProperty('language')
    expect(extra).not.toHaveProperty('workspaceId')
  })

  it('lists Deepgram as a global streaming provider with its own platform', () => {
    expect(findAsrProvider('deepgram')).toMatchObject({
      platform: 'deepgram',
      model: 'nova-3',
      availability: 'global',
      streaming: true,
    })
    expect(ASR_PLATFORMS.deepgram.consoleUrl).toContain('console.deepgram.com')
  })

  it('lists Deepgram Flux as a global live-only provider on the Deepgram platform', () => {
    expect(findAsrProvider('deepgram_flux')).toMatchObject({
      id: 'deepgram_flux',
      model: 'flux-general-multi-v1.5',
      platform: 'deepgram',
      availability: 'global',
      streaming: true,
      liveOnly: true,
    })
  })

  it('lists ElevenLabs Scribe as a global batch provider with its own platform', () => {
    const elevenlabs = findAsrProvider('elevenlabs')

    expect(elevenlabs).toMatchObject({
      id: 'elevenlabs',
      model: 'scribe_v3',
      platform: 'elevenlabs',
      availability: 'global',
    })
    expect(elevenlabs).not.toHaveProperty('models')
    expect(elevenlabs).not.toHaveProperty('streaming')
    expect(elevenlabs).not.toHaveProperty('omni')
    expect(elevenlabs).not.toHaveProperty('needsWorkspaceId')
    expect(elevenlabs).not.toHaveProperty('customEndpoint')
    expect(ASR_PLATFORMS.elevenlabs.consoleUrl).toBe('https://elevenlabs.io/app/settings/api-keys')
  })

  it('lists Soniox as a global batch provider with one fixed async model', () => {
    expect(findAsrProvider('soniox')).toMatchObject({
      platform: 'soniox',
      model: 'stt-async-v6',
      availability: 'global',
    })
    expect(findAsrProvider('soniox')?.streaming).toBeUndefined()
    expect(ASR_PLATFORMS.soniox.consoleUrl).toContain('console.soniox.com')
  })

  it('round-trips a Soniox profile and sends only the selected language hint', () => {
    const [soniox] = parseAsrProfiles([{ id: 'soniox-a', provider: 'soniox', apiKey: 'soniox-key' }])

    expect(soniox).toMatchObject({
      id: 'soniox-a', model: 'stt-async-v6', apiKey: 'soniox-key',
    })
    expect(buildAsrProviderConfig(soniox, 'uk')).toEqual({
      provider: 'soniox',
      api_key: 'soniox-key',
      app_id: '',
      extra: { language: 'uk' },
    })
    expect(buildAsrProviderConfig(soniox, 'auto').extra).toBeUndefined()
  })

  it('round-trips a Deepgram profile and sends the selected language with the model', () => {
    const [deepgram] = parseAsrProfiles([{ id: 'deepgram-a', provider: 'deepgram', apiKey: 'deepgram-key' }])

    expect(deepgram).toMatchObject({
      id: 'deepgram-a', model: 'nova-3', apiKey: 'deepgram-key', deepgramKeytermsEnabled: false,
    })
    expect(buildAsrProviderConfig(deepgram, 'ru')).toEqual({
      provider: 'deepgram',
      api_key: 'deepgram-key',
      app_id: '',
      extra: { model: 'nova-3', language: 'ru' },
    })
    expect(buildAsrProviderConfig(deepgram, 'auto').extra).toEqual({ model: 'nova-3' })
  })

  it('builds ElevenLabs batch config with explicit and auto language payloads', () => {
    const elevenlabs = profile({ provider: 'elevenlabs', model: 'scribe_v3', apiKey: 'elevenlabs-key' })

    expect(buildAsrProviderConfig(elevenlabs, 'ru')).toEqual({
      provider: 'elevenlabs',
      api_key: 'elevenlabs-key',
      app_id: '',
      extra: { model: 'scribe_v3', language: 'ru' },
    })
    expect(buildAsrProviderConfig(elevenlabs, 'auto').extra).toEqual({ model: 'scribe_v3' })
    expect(buildAsrProviderConfig(elevenlabs, 'auto').extra).not.toHaveProperty('language')
  })

  it('defaults new and legacy Deepgram profiles to paid keyterms off', () => {
    const fresh = emptyAsrProfile('deepgram')
    const [legacy] = parseAsrProfiles([{ id: 'deepgram-legacy', provider: 'deepgram', apiKey: 'deepgram-key' }])

    expect(fresh.deepgramKeytermsEnabled).toBe(false)
    expect(legacy.deepgramKeytermsEnabled).toBe(false)
    expect(buildAsrProviderConfig(legacy, 'ru').extra).not.toHaveProperty('keyterms_enabled')
    expect(parseAsrProfiles([{
      id: 'deepgram-malformed-opt-in',
      provider: 'deepgram',
      deepgramKeytermsEnabled: 'true',
    }])[0].deepgramKeytermsEnabled).toBe(false)
  })

  it('sends Deepgram dictionary hints only for a literal profile opt-in', () => {
    const optedIn = profile({
      provider: 'deepgram',
      model: 'nova-3',
      apiKey: 'deepgram-key',
      deepgramKeytermsEnabled: true,
    })
    const staleNonDeepgramFlag = profile({
      provider: 'groq_whisper',
      model: 'whisper-large-v3-turbo',
      apiKey: 'groq-key',
      deepgramKeytermsEnabled: true,
    })

    expect(buildAsrProviderConfig(optedIn, 'ru').extra).toEqual({
      model: 'nova-3',
      language: 'ru',
      keyterms_enabled: true,
    })
    expect(buildAsrProviderConfig(staleNonDeepgramFlag, 'uk').extra).toEqual({
      model: 'whisper-large-v3-turbo',
      language: 'uk',
    })

    const fluxWithStaleFlag = profile({
      provider: 'deepgram_flux',
      model: 'flux-general-multi-v1.5',
      apiKey: 'flux-key',
      deepgramKeytermsEnabled: true,
    })
    expect(buildAsrProviderConfig(fluxWithStaleFlag, 'ru').extra).toEqual({
      model: 'flux-general-multi-v1.5',
      language: 'ru',
    })
  })

  it('round-trips custom endpoint settings and defaults old profiles to one explicit protocol', () => {
    expect(emptyAsrProfile(CUSTOM_ASR_PROVIDER).protocol).toBe('transcriptions')
    const [custom, oldCustom] = parseAsrProfiles([
      {
        id: 'custom-chat',
        provider: 'openai_compat',
        baseUrl: 'http://localhost:8090/v1',
        model: 'local-audio-model',
        apiKey: 'profile-key',
        protocol: 'chat',
      },
      {
        id: 'custom-legacy',
        provider: 'openai_compat',
        baseUrl: 'https://asr.example.test/v1',
      },
    ])

    expect(custom).toMatchObject({
      id: 'custom-chat',
      baseUrl: 'http://localhost:8090/v1',
      model: 'local-audio-model',
      apiKey: 'profile-key',
      protocol: 'chat',
    })
    expect(oldCustom).toMatchObject({
      id: 'custom-legacy',
      baseUrl: 'https://asr.example.test/v1',
      model: '',
      apiKey: '',
      protocol: 'transcriptions',
    })
    expect(buildAsrProviderConfig(custom, 'uk')).toEqual({
      provider: 'openai_compat',
      api_key: 'profile-key',
      app_id: '',
      extra: {
        model: 'local-audio-model',
        base_url: 'http://localhost:8090/v1',
        protocol: 'chat',
        language: 'uk',
      },
    })
  })

  it('trims freeform custom model names in the actual provider request payload', () => {
    const custom = profile({
      provider: CUSTOM_ASR_PROVIDER,
      baseUrl: 'http://localhost:8090/v1',
      model: '  local-audio-model  ',
    })

    expect(buildAsrProviderConfig(custom, 'uk').extra?.model).toBe('local-audio-model')
    expect(buildAsrProviderConfig(profile({ provider: 'openai_transcribe', model: 'whisper-1' }), 'uk').extra?.model)
      .toBe('whisper-1')
  })

  it('canonicalizes custom model whitespace at the profile save boundary without changing built-ins', () => {
    const custom = profile({
      provider: CUSTOM_ASR_PROVIDER,
      model: '  local-audio-model  ',
      check: { ok: true, at: 123, latencyMs: 100, audioSec: 2 },
    })
    const savedCustom = normalizeAsrProfileForSave(custom)
    const savedOpenAi = normalizeAsrProfileForSave(profile({ provider: 'openai_transcribe', model: 'whisper-1' }))

    expect(savedCustom).toMatchObject({
      model: 'local-audio-model',
      check: custom.check,
    })
    expect(savedOpenAi.model).toBe('whisper-1')
  })

  it('round-trips the 3.8 profile and sends its exact model through qwen_omni', () => {
    const [profile] = parseAsrProfiles([{
      id: 'qwen38-account-a',
      provider: 'qwen_omni_38_realtime',
      apiKey: 'qwen38-key',
      omniPrompt: 'Transcribe faithfully.',
    }])

    expect(profile).toMatchObject({
      id: 'qwen38-account-a',
      provider: 'qwen_omni_38_realtime',
      model: 'qwen3.8-omni-flash-realtime',
      apiKey: 'qwen38-key',
    })
    expect(buildAsrProviderConfig(profile, 'uk')).toEqual({
      provider: 'qwen_omni',
      api_key: 'qwen38-key',
      app_id: '',
      extra: {
        model: 'qwen3.8-omni-flash-realtime',
        instructions: 'Transcribe faithfully.',
      },
    })

    const [qwen35] = parseAsrProfiles([{
      id: 'qwen35-account-a',
      provider: 'qwen_omni_35_flash',
      apiKey: 'qwen35-key',
    }])
    expect(qwen35.model).toBe('qwen3.5-omni-flash-realtime')
    expect(buildAsrProviderConfig(qwen35, 'uk').extra).toEqual({
      model: 'qwen3.5-omni-flash-realtime',
      instructions: undefined,
    })
  })
})

describe('parseAsrProfiles 容错', () => {
  it('非数组一律当空列表', () => {
    expect(parseAsrProfiles(null)).toEqual([])
    expect(parseAsrProfiles({})).toEqual([])
    expect(parseAsrProfiles('x')).toEqual([])
  })

  it('丢掉供应商不在内置清单里的条目', () => {
    // 留着只会渲染出一张点不动的卡
    const r = parseAsrProfiles([
      { id: 'a', provider: 'doubao_v2' },
      { id: 'b', provider: 'gpt-4-asr' },
      { id: 'c' },
    ])
    expect(r.map((p) => p.id)).toEqual(['a'])
  })

  it('丢掉重复 id', () => {
    const r = parseAsrProfiles([
      { id: 'a', provider: 'doubao_v2' },
      { id: 'a', provider: 'qwen' },
    ])
    expect(r).toHaveLength(1)
  })

  it('缺字段补成空串，不会渲染出 undefined', () => {
    const [p] = parseAsrProfiles([{ id: 'a', provider: 'qwen' }])
    expect(p.apiKey).toBe('')
    expect(p.appId).toBe('')
    expect(p.workspaceId).toBe('')
    expect(p.omniPrompt).toBe('')
    expect(p.console).toBe('new')
  })

  it('fills each provider-specific default when a saved profile has no model', () => {
    expect(parseAsrProfiles([
      { id: 'legacy-openai', provider: 'openai_transcribe', apiKey: 'openai-key' },
      { id: 'legacy-gemini', provider: 'gemini_transcribe', apiKey: 'gemini-key' },
      { id: 'legacy-gemini-live', provider: 'gemini_live', apiKey: 'gemini-key' },
      { id: 'legacy-openrouter', provider: 'openrouter_transcribe', apiKey: 'openrouter-key' },
    ]).map((profile) => profile.model)).toEqual([
      'gpt-transcribe',
      'gemini-transcribe-1',
      'gemini-transcribe-live-1',
      'openai/gpt-transcribe',
    ])
  })

  it('console 只认 new / legacy，其它值回落到 new', () => {
    expect(parseAsrProfiles([{ id: 'a', provider: 'doubao_v2', console: 'legacy' }])[0].console).toBe('legacy')
    expect(parseAsrProfiles([{ id: 'a', provider: 'doubao_v2', console: 'garbage' }])[0].console).toBe('new')
  })

  it('坏的检测结论被丢掉，好的保留', () => {
    const r = parseAsrProfiles([
      // Valid saved models: the malformed-check filter must be tested independently
      // from the model reconciliation that drops a check for a substituted model.
      { id: 'a', provider: 'qwen', model: 'qwen3-asr-flash', check: { ok: true, at: 100, latencyMs: 800, audioSec: 3 } },
      { id: 'b', provider: 'qwen', model: 'qwen3-asr-flash', check: { ok: true } },
      { id: 'c', provider: 'qwen', model: 'qwen3-asr-flash', check: 'nope' },
    ])
    expect(r[0].check).toEqual({ ok: true, at: 100, latencyMs: 800, audioSec: 3, reason: undefined })
    expect(r[1].check).toBeUndefined()
    expect(r[2].check).toBeUndefined()
  })

  it('没有 id 时自动补一个，不会整条丢掉', () => {
    const r = parseAsrProfiles([{ provider: 'qwen', apiKey: 'sk-1' }])
    expect(r).toHaveLength(1)
    expect(r[0].id).not.toBe('')
  })
})

describe('parseAsrProfiles check invalidation on model substitution', () => {
  it.each([
    'qwen/qwen3-asr-flash-2026-02-10',
    'x-ai/grok-stt-1.0',
    'microsoft/mai-transcribe-1.5',
    'fish-audio/transcribe-1',
  ])('falls back and drops the saved check for removed OpenRouter model %s', (removedModel) => {
    const [p] = parseAsrProfiles([{
      id: 'openrouter-removed-model',
      provider: 'openrouter_transcribe',
      apiKey: 'key',
      model: removedModel,
      check: { ok: true, at: 100, latencyMs: 120, audioSec: 2 },
    }])

    expect(p.model).toBe('openai/gpt-transcribe')
    expect(p.check).toBeUndefined()
  })

  it('drops the previous check when the saved model is no longer selectable', () => {
    const at = Date.now()
    const [p] = parseAsrProfiles([{
      id: 'openai-a',
      provider: 'openai_transcribe',
      apiKey: 'key',
      model: 'whisper-1-removed-from-catalog',
      check: { ok: true, at, latencyMs: 120, audioSec: 2 },
    }])

    expect(p.model).toBe('gpt-transcribe')
    expect(p.check).toBeUndefined()
  })

  it('drops the previous check when a fixed-model provider switched catalog models', () => {
    const at = Date.now()
    const [p] = parseAsrProfiles([{
      id: 'qwen-audio',
      provider: 'qwen_audio_stream',
      apiKey: 'key',
      model: 'qwen-audio-3.0-asr-flash-streaming',
      check: { ok: true, at, latencyMs: 120, audioSec: 2 },
    }])

    expect(p.model).toBe('qwen-audio-3.1-asr-flash-streaming')
    expect(p.check).toBeUndefined()
  })

  it('moves a saved Deepgram Flux profile to v1.5 and drops its previous check', () => {
    const at = Date.now()
    const [p] = parseAsrProfiles([{
      id: 'flux-a',
      provider: 'deepgram_flux',
      apiKey: 'flux-key',
      model: 'flux-general-multi',
      check: { ok: true, at, latencyMs: 120, audioSec: 2 },
    }])

    expect(p.model).toBe('flux-general-multi-v1.5')
    expect(p.check).toBeUndefined()
    expect(resolveAsrRequestMetadata(p)).toEqual({
      engine: 'deepgram_flux',
      model: 'flux-general-multi-v1.5',
    })
    expect(buildAsrProviderConfig(p, 'zh').extra).toEqual({
      model: 'flux-general-multi-v1.5',
      language: 'zh-CN',
    })
  })

  it('normalizes the pre-realtime Omni ids and keeps the check, which ran against the realtime id', () => {
    const at = Date.now()
    const check = { ok: true, at, latencyMs: 90, audioSec: 2 }
    const [plus, flash, currentPlus, currentFlash] = parseAsrProfiles([
      { id: 'omni-plus-old', provider: 'qwen_omni_35_plus', apiKey: 'key', omniPrompt: 'P', model: 'qwen3.5-omni-plus', check },
      { id: 'omni-flash-old', provider: 'qwen_omni_35_flash', apiKey: 'key', omniPrompt: 'P', model: 'qwen3.5-omni-flash', check },
      { id: 'omni-plus-current', provider: 'qwen_omni_35_plus', apiKey: 'key', omniPrompt: 'P', model: 'qwen3.5-omni-plus-realtime', check },
      { id: 'omni-flash-current', provider: 'qwen_omni_35_flash', apiKey: 'key', omniPrompt: 'P', model: 'qwen3.5-omni-flash-realtime', check },
    ])

    expect(plus).toMatchObject({
      id: 'omni-plus-old', model: 'qwen3.5-omni-plus-realtime', apiKey: 'key', omniPrompt: 'P',
    })
    expect(plus.check).toEqual({ ...check, reason: undefined })
    expect(flash).toMatchObject({
      id: 'omni-flash-old', model: 'qwen3.5-omni-flash-realtime', apiKey: 'key', omniPrompt: 'P',
    })
    expect(flash.check).toEqual({ ...check, reason: undefined })
    expect(currentPlus.model).toBe('qwen3.5-omni-plus-realtime')
    expect(currentPlus.check).toEqual({ ...check, reason: undefined })
    expect(currentFlash.model).toBe('qwen3.5-omni-flash-realtime')
    expect(currentFlash.check).toEqual({ ...check, reason: undefined })
  })

  it('falls back to Gemini Transcribe Live 1 and drops the check for the retired live model', () => {
    const at = Date.now()
    const [p] = parseAsrProfiles([{
      id: 'gemini-live-old',
      provider: 'gemini_live',
      apiKey: 'key',
      model: 'gemini-3.5-transcribe-live',
      check: { ok: true, at, latencyMs: 120, audioSec: 2 },
    }])

    expect(p.model).toBe('gemini-transcribe-live-1')
    expect(p.check).toBeUndefined()
  })

  it('drops the check of a pre-realtime Omni id stored under the other Omni provider', () => {
    const [p] = parseAsrProfiles([{
      id: 'omni-crossed',
      provider: 'qwen_omni_35_flash',
      apiKey: 'key',
      model: 'qwen3.5-omni-plus',
      check: { ok: true, at: Date.now(), latencyMs: 90, audioSec: 2 },
    }])

    expect(p.model).toBe('qwen3.5-omni-flash-realtime')
    expect(p.check).toBeUndefined()
  })

  it('keeps the check of a custom endpoint whose model is named like a pre-realtime Omni id', () => {
    const at = Date.now()
    const check = { ok: true, at, latencyMs: 90, audioSec: 2 }
    const [custom] = parseAsrProfiles([{
      id: 'custom-omni-name',
      provider: CUSTOM_ASR_PROVIDER,
      baseUrl: 'https://dashscope.example.test/compatible-mode/v1',
      model: 'qwen3.5-omni-plus',
      check,
    }])

    expect(custom.model).toBe('qwen3.5-omni-plus')
    expect(custom.check).toEqual({ ...check, reason: undefined })
  })

  it('drops a failed check as well when the model changed', () => {
    const [p] = parseAsrProfiles([{
      id: 'openai-b',
      provider: 'openai_transcribe',
      apiKey: 'key',
      model: 'gone-model',
      check: { ok: false, at: Date.now(), reason: 'old failure' },
    }])

    expect(p.check).toBeUndefined()
  })

  it('keeps a check while the saved model is still current', () => {
    const at = Date.now()
    const check = { ok: true, at, latencyMs: 80, audioSec: 2 }
    const [selectable, fixed, geminiLive] = parseAsrProfiles([
      { id: 'openai-c', provider: 'openai_transcribe', apiKey: 'key', model: 'whisper-1', check },
      { id: 'doubao-a', provider: 'doubao_v2', apiKey: 'key', model: 'Doubao-Seed-ASR-2.0', check },
      { id: 'gemini-live-current', provider: 'gemini_live', apiKey: 'key', model: 'gemini-transcribe-live-1', check },
    ])

    expect(selectable.check).toEqual({ ...check, reason: undefined })
    expect(fixed.check).toEqual({ ...check, reason: undefined })
    expect(geminiLive.check).toEqual({ ...check, reason: undefined })
  })

  it('drops a check when the tested model cannot be established', () => {
    const [p] = parseAsrProfiles([{
      id: 'legacy-qwen',
      provider: 'qwen',
      apiKey: 'key',
      check: { ok: true, at: Date.now(), latencyMs: 100, audioSec: 2 },
    }])

    expect(p.check).toBeUndefined()
  })
})

describe('resolveActiveAsrProfile', () => {
  it('指向不存在的 id 时回落到第一条', () => {
    const list = [profile({ id: 'a' }), profile({ id: 'b' })]
    expect(resolveActiveAsrProfile(list, 'zzz')?.id).toBe('a')
    expect(resolveActiveAsrProfile(list, 'b')?.id).toBe('b')
  })

  it('空列表返回 null', () => {
    expect(resolveActiveAsrProfile([], 'a')).toBeNull()
  })

  it('never selects a live-only profile for normal dictation', () => {
    const flux = profile({ id: 'flux', provider: 'deepgram_flux', model: 'flux-general-multi-v1.5' })
    const nova = profile({ id: 'nova', provider: 'deepgram', model: 'nova-3' })

    expect(resolveActiveAsrProfile([flux, nova], flux.id)?.id).toBe(nova.id)
    expect(resolveActiveAsrProfile([flux], flux.id)).toBeNull()
    expect(supportsBatchAsr(nova)).toBe(true)
    expect(supportsBatchAsr(flux)).toBe(false)
  })
})

describe('effectiveAsrCredentials', () => {
  // 核心不变量：Rust 侧靠 app_id 空不空来选两代鉴权头
  it('豆包新版控制台必须把 appId 清空', () => {
    const p = profile({
      provider: 'doubao_v2', console: 'new', apiKey: 'APPKEY', otherKey: 'TOKEN', appId: '1234567890',
    })
    expect(effectiveAsrCredentials(p)).toEqual({ apiKey: 'APPKEY', appId: '' })
  })

  it('豆包旧版控制台用 Access Token + App ID', () => {
    const p = profile({
      provider: 'doubao_v2', console: 'legacy', apiKey: 'TOKEN', otherKey: 'APPKEY', appId: '1234567890',
    })
    expect(effectiveAsrCredentials(p)).toEqual({ apiKey: 'TOKEN', appId: '1234567890' })
  })

  it('非豆包平台不带 appId', () => {
    const p = profile({ provider: 'qwen', apiKey: ' sk-1 ', appId: '999' })
    expect(effectiveAsrCredentials(p)).toEqual({ apiKey: 'sk-1', appId: '' })
  })
})

describe('describeAsrMissing', () => {
  it('豆包新版只要密钥', () => {
    expect(describeAsrMissing(profile({ provider: 'doubao_v2', console: 'new' }))).toBe('no API key yet')
    expect(describeAsrMissing(profile({ provider: 'doubao_v2', console: 'new', apiKey: 'k' }))).toBe('')
  })

  it('豆包旧版两个都要，且先报密钥', () => {
    expect(describeAsrMissing(profile({ provider: 'doubao_v2', console: 'legacy' }))).toBe('no Access Token yet')
    expect(describeAsrMissing(profile({ provider: 'doubao_v2', console: 'legacy', apiKey: 't' }))).toBe('no App ID yet')
    expect(describeAsrMissing(profile({ provider: 'doubao_v2', console: 'legacy', apiKey: 't', appId: '1' }))).toBe('')
  })

  it('其它平台只要 API Key', () => {
    expect(describeAsrMissing(profile({ provider: 'mimo' }))).toBe('no API key yet')
    expect(describeAsrMissing(profile({ provider: 'mimo', apiKey: 'k' }))).toBe('')
  })

  it('custom endpoints require a safe HTTP(S) URL and model, but not an API key', () => {
    expect(describeAsrMissing(profile({ provider: 'openai_compat' }))).toBe('base URL is required')
    expect(describeAsrMissing(profile({
      provider: 'openai_compat',
      baseUrl: 'ftp://asr.example.test/v1',
      model: 'local-model',
    }))).toMatch(/HTTP\(S\)/)
    expect(describeAsrMissing(profile({
      provider: 'openai_compat',
      baseUrl: 'https://user:secret@asr.example.test/v1',
      model: 'local-model',
    }))).toMatch(/without username or password/)
    expect(describeAsrMissing(profile({
      provider: 'openai_compat',
      baseUrl: 'https://asr.example.test/v1?token=secret',
      model: 'local-model',
    }))).toMatch(/without username or password/)
    expect(describeAsrMissing(profile({
      provider: 'openai_compat',
      baseUrl: 'http://localhost:8090/v1',
      model: '',
    }))).toBe('model is required')
    expect(describeAsrMissing(profile({
      provider: 'openai_compat',
      baseUrl: 'http://localhost:8090/v1',
      model: 'local-model',
    }))).toBe('')
  })
})

describe('changeAsrProfileProvider', () => {
  it('clears custom route, model, and key when switching providers', () => {
    const custom = profile({
      provider: 'openai_compat',
      baseUrl: 'http://localhost:8090/v1',
      model: 'private-model',
      apiKey: 'custom-key',
      protocol: 'chat',
    })
    const builtIn = changeAsrProfileProvider(custom, 'openai_transcribe')

    expect(builtIn).toMatchObject({
      provider: 'openai_transcribe',
      model: 'gpt-transcribe',
      apiKey: '',
    })
    expect(builtIn).not.toHaveProperty('baseUrl')
    expect(builtIn).not.toHaveProperty('protocol')

    const freshCustom = changeAsrProfileProvider(builtIn, 'openai_compat')
    expect(freshCustom).toMatchObject({
      provider: 'openai_compat',
      model: '',
      apiKey: '',
      baseUrl: '',
      protocol: 'transcriptions',
    })
  })

  it('does not carry paid Deepgram keyterms when switching away and back', () => {
    const optedIn = profile({ provider: 'deepgram', deepgramKeytermsEnabled: true })

    const qwen = changeAsrProfileProvider(optedIn, 'qwen')
    expect(qwen).not.toHaveProperty('deepgramKeytermsEnabled')

    const deepgram = changeAsrProfileProvider(qwen, 'deepgram')
    expect(deepgram.deepgramKeytermsEnabled).toBe(false)
    expect(changeAsrProfileProvider(optedIn, 'deepgram').deepgramKeytermsEnabled).toBe(true)
  })
})

describe('asrProfileCheckShouldInvalidate', () => {
  it('invalidates an old check when Deepgram paid keyterms change, but treats missing as off', () => {
    const saved = profile({ provider: 'deepgram', model: 'nova-3' })

    expect(asrProfileCheckShouldInvalidate(saved, { ...saved, deepgramKeytermsEnabled: true })).toBe(true)
    expect(asrProfileCheckShouldInvalidate(
      { ...saved, deepgramKeytermsEnabled: undefined },
      saved,
    )).toBe(false)
  })
})

describe('keyFingerprint', () => {
  it('只露最后 4 位，够区分同一家的两份配置', () => {
    expect(keyFingerprint(profile({ provider: 'qwen', apiKey: 'sk-abcdef1234' }))).toBe('••1234')
  })

  it('密钥太短或为空时不给指纹，避免把整把密钥露出来', () => {
    expect(keyFingerprint(profile({ provider: 'qwen', apiKey: 'ab' }))).toBe('')
    expect(keyFingerprint(profile({ provider: 'qwen', apiKey: '' }))).toBe('')
  })

  it('豆包按当前代次的生效密钥取，不会取到另一代那把', () => {
    const p = profile({ provider: 'doubao_v2', console: 'new', apiKey: 'NEWKEY9999', otherKey: 'OLD1111' })
    expect(keyFingerprint(p)).toBe('••9999')
  })
})

describe('gradeAsrLatency', () => {
  // 口径是 RTF，不是绝对毫秒。3 秒音频花 1 秒是正常水平，
  // 若照搬 AI 服务那套「1 秒就算慢」的阈值，所有 ASR 都会被标成太慢。
  it('3 秒音频花 1 秒算正常，不算慢', () => {
    expect(gradeAsrLatency(1000, 3).tone).toBe('ok')
    expect(gradeAsrLatency(1000, 3).label).toBe('Normal')
  })

  it('按 RTF 分档', () => {
    expect(gradeAsrLatency(300, 3).label).toBe('Instant')
    expect(gradeAsrLatency(700, 3).label).toBe('Fast')
    expect(gradeAsrLatency(1200, 3).label).toBe('Normal')
    expect(gradeAsrLatency(2000, 3).label).toBe('Slow')
    expect(gradeAsrLatency(3000, 3).label).toBe('Too slow')
  })

  it('同样的毫秒数，音频越长档位越好', () => {
    // 刻意不取边界值：阈值是「小于」，1500/10s 正好等于 0.15 会落进 fast 而非 instant
    expect(gradeAsrLatency(1000, 2).tier).toBe('slow')
    expect(gradeAsrLatency(1000, 10).tier).toBe('instant')
  })

  it('阈值是「小于」，边界值落进下一档', () => {
    expect(gradeAsrLatency(150, 1).tier).toBe('fast')
    expect(gradeAsrLatency(149, 1).tier).toBe('instant')
  })

  it('只有太慢才给 bad —— 红色留给「不可用」', () => {
    expect(gradeAsrLatency(2000, 3).tone).toBe('warn')
    expect(gradeAsrLatency(9000, 3).tone).toBe('bad')
  })

  it('音频时长缺失时不硬猜档位', () => {
    expect(gradeAsrLatency(1000, 0).label).toBe('Works')
    expect(gradeAsrLatency(1000, NaN).label).toBe('Works')
  })
})
