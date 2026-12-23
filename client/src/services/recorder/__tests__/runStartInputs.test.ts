import { describe, expect, it } from 'vitest'
import { buildStartOptions, normalizeRecordingContext, resolveRunPrompt } from '../runStartInputs'
import { resolvePromptRouting } from '../../personalization/promptRouter'
import { buildDynamicIdentityPrompt } from '../../personalization/userStats'
import { withContextAwareInstructions } from '../../contextAware'
import type { ActiveAppContext, TextContext } from '../../../types/appContext'
import type { AppPromptRule, PromptResolution, UserStats } from '../../personalization/types'
import type { PromptPreset } from '../../store'
import type { SelectionAiConfig } from '../../transcription/selectionAi'

const SELECTION: TextContext = {
  source: 'uia',
  textBefore: 'prefix',
  selectedText: 'selected',
  textAfter: 'suffix',
  selectionTruncated: false,
}

const CARET: TextContext = {
  source: 'uia',
  textBefore: 'prefix',
  selectedText: '',
  textAfter: 'suffix',
  selectionTruncated: false,
}

const PRESETS: PromptPreset[] = [
  { id: 'intent', name: 'Intent', systemPrompt: 'Base prompt', builtin: true },
  { id: 'other', name: 'Other', systemPrompt: 'Other prompt', builtin: true },
]

const RULE: AppPromptRule = {
  id: 'editor-rule',
  appId: 'editor',
  name: 'Editor',
  enabled: true,
  presetId: undefined,
  promptAppend: 'Editor append',
  matcher: { processNames: ['Editor.exe'] },
}

const STATS: UserStats = {
  totalWords: 2000,
  totalSessions: 2,
  domainWords: { code: 1500 },
  appUsageCount: { editor: 2 },
}

const SELECTION_AI: SelectionAiConfig = {
  provider: 'openai',
  apiUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-edit',
  model: 'gpt-edit',
  reasoningEffort: 'high',
  serviceTier: 'priority',
}

function routingSettings() {
  return {
    presets: PRESETS,
    activePresetId: 'other',
    appPromptRules: [RULE],
    userStats: STATS,
    hotwords: ['Kubernetes'],
    injectHotwords: true,
    language: 'de' as const,
    contextSelectionEditPrompt: 'EDIT SELECTION',
  }
}

function runPrompt(settings = routingSettings()) {
  return resolveRunPrompt({
    appContext: { processName: 'Editor.exe' },
    textContext: SELECTION,
    settings,
  })
}

describe('normalizeRecordingContext', () => {
  it('returns the same app context with the usable selection and its log', () => {
    const appContext: ActiveAppContext = {
      processName: 'Editor.exe',
      textContext: { ...SELECTION, textBefore: 'prefix', selectedText: 'selected' },
      textContextDiag: { result: 'captured', depth: 2, elapsedMs: 7 },
    }

    const result = normalizeRecordingContext(appContext, { featureOn: true, aiOn: true, captureFailed: false })

    expect(result.appContext).toBe(appContext)
    expect(result.textContext).not.toBeNull()
    expect(result.textContext?.selectedText).toBe('selected')
    expect(appContext.textContext).toEqual(result.textContext)
    expect(result.textContextLog).toEqual({
      result: 'captured',
      kind: 'selection',
      source: 'uia',
      beforeLen: 'prefix'.length,
      selectedLen: 'selected'.length,
      afterLen: 'suffix'.length,
      depth: 2,
      elapsedMs: 7,
    })
  })

  it('keeps the read-only selection flag for the delivery and out of the AI request', () => {
    const appContext: ActiveAppContext = {
      textContext: { ...SELECTION, selectionReadOnly: true },
    }

    const result = normalizeRecordingContext(appContext, { featureOn: true, aiOn: true, captureFailed: false })

    expect(result.appContext?.textContext).toEqual({ ...SELECTION, selectionReadOnly: true })
    expect(result.appContext).not.toHaveProperty('selectionTooLong')
    expect(result.textContext).toEqual(SELECTION)
  })

  it('removes a truncated selection from the app context, but marks it for the delivery and logs why', () => {
    const appContext: ActiveAppContext = {
      processName: 'Editor.exe',
      textContext: { ...SELECTION, selectionTruncated: true },
      textContextDiag: { result: 'captured', elapsedMs: 7 },
    }

    const result = normalizeRecordingContext(appContext, { featureOn: true, aiOn: true, captureFailed: false })

    expect(result.textContext).toBeNull()
    expect('textContext' in appContext).toBe(false)
    expect(result.appContext?.selectionTooLong).toBe(true)
    expect(result.textContextLog).toEqual({
      result: 'selection_too_long',
      source: 'uia',
      elapsedMs: 7,
    })
  })

  it('omits the diagnostic when context writing is off', () => {
    const appContext: ActiveAppContext = {
      processName: 'Editor.exe',
      textContext: { ...SELECTION },
      textContextDiag: { result: 'captured', elapsedMs: 7 },
    }

    const result = normalizeRecordingContext(appContext, { featureOn: false, aiOn: true, captureFailed: false })

    expect(result.textContextLog).toBeNull()
    expect(result.textContext).not.toBeNull()
  })

  it('reports ai_off when AI cleanup is off but context was captured', () => {
    const appContext: ActiveAppContext = {
      processName: 'Editor.exe',
      textContext: { ...SELECTION },
      textContextDiag: { result: 'captured', elapsedMs: 7 },
    }

    const result = normalizeRecordingContext(appContext, { featureOn: true, aiOn: false, captureFailed: false })

    expect(result.textContextLog).toEqual({ result: 'ai_off' })
    expect(result.textContext).not.toBeNull()
  })

  it('reports a failed native capture when there is no app context', () => {
    expect(normalizeRecordingContext(null, { featureOn: true, aiOn: true, captureFailed: true })).toEqual({
      appContext: null,
      textContext: null,
      textContextLog: { result: 'capture_error' },
    })
  })
})

describe('resolveRunPrompt', () => {
  it('routes the prompt and appends selection context in the summary', () => {
    const settings = routingSettings()
    const base = resolvePromptRouting({
      appContext: { processName: 'Editor.exe' },
      presets: settings.presets,
      activePresetId: settings.activePresetId,
      appRules: settings.appPromptRules,
      userStats: settings.userStats,
      hotwords: settings.hotwords,
      injectHotwords: settings.injectHotwords,
      speechLanguage: settings.language,
    })

    const result = runPrompt(settings)

    expect(result).toEqual({
      ...base,
      systemPrompt: withContextAwareInstructions(base.systemPrompt, SELECTION, 'EDIT SELECTION'),
      summary: `${base.summary} | Text context: selection`,
    })
    expect(result.systemPrompt).toContain('EDIT SELECTION')
  })

  it('marks a caret context and keeps the context-aware rules on the base prompt', () => {
    const settings = routingSettings()
    const base = resolvePromptRouting({
      appContext: { processName: 'Editor.exe' },
      presets: settings.presets,
      activePresetId: settings.activePresetId,
      appRules: settings.appPromptRules,
      userStats: settings.userStats,
      hotwords: settings.hotwords,
      injectHotwords: settings.injectHotwords,
      speechLanguage: settings.language,
    })

    const result = resolveRunPrompt({
      appContext: { processName: 'Editor.exe' },
      textContext: CARET,
      settings,
    })

    expect(result.systemPrompt).toBe(withContextAwareInstructions(base.systemPrompt, CARET, 'EDIT SELECTION'))
    expect(result.systemPrompt).toContain('[Context-Aware Writing: Highest Priority Rules]')
    expect(buildDynamicIdentityPrompt(STATS)).not.toBe('')
    expect(result.systemPrompt).toContain(buildDynamicIdentityPrompt(STATS))
    expect(result.summary).toBe(`${base.summary} | Text context: caret`)
  })

  it('leaves the prompt untouched without text context', () => {
    const settings = routingSettings()
    const base = resolvePromptRouting({
      appContext: { processName: 'Editor.exe' },
      presets: settings.presets,
      activePresetId: settings.activePresetId,
      appRules: settings.appPromptRules,
      userStats: settings.userStats,
      hotwords: settings.hotwords,
      injectHotwords: settings.injectHotwords,
      speechLanguage: settings.language,
    })

    expect(resolveRunPrompt({
      appContext: { processName: 'Editor.exe' },
      textContext: null,
      settings,
    })).toEqual(base)
  })
})

describe('buildStartOptions', () => {
  const resolution: PromptResolution = {
    appId: 'editor',
    appName: 'Editor',
    preset: PRESETS[0],
    systemPrompt: 'Resolved prompt',
    summary: 'Resolved summary',
  }
  const appContext: ActiveAppContext = { processName: 'Editor.exe' }
  const clientRuntimeInfo = {
    userId: 'u', userName: 'n', deviceId: 'd', hostname: 'h', clientVersion: '1', platform: 'win',
    osVersion: '10', localIp: '127.0.0.1', systemLocale: 'en', cpuCores: 8, memoryMb: 16384,
  }

  it('maps every start option from the live inputs', () => {
    const hotwords = ['Kubernetes']

    expect(buildStartOptions({
      runId: 41,
      ai: { aiEnabled: true, aiMinDurationSec: 3 },
      promptResolution: resolution,
      settings: {
        clientRuntimeInfo,
        hotwords,
        language: 'de',
        streamingDisplay: true,
      },
      appContext,
      textContext: SELECTION,
      selectionAiConfig: SELECTION_AI,
    })).toStrictEqual({
      runId: 41,
      systemPrompt: 'Resolved prompt',
      disableAi: false,
      aiMinDurationSec: 3,
      clientMeta: clientRuntimeInfo,
      appContext,
      textContext: SELECTION,
      selectionAiConfig: SELECTION_AI,
      hotwords,
      language: 'de',
      streamingDisplay: true,
    })
  })

  it('disables AI and drops the prompt when AI is off', () => {
    const options = buildStartOptions({
      runId: 42,
      ai: { aiEnabled: false, aiMinDurationSec: 7 },
      promptResolution: resolution,
      settings: { clientRuntimeInfo, hotwords: [], language: 'auto', streamingDisplay: false },
      appContext: null,
      textContext: null,
      selectionAiConfig: null,
    })

    expect(options.systemPrompt).toBeUndefined()
    expect(options.disableAi).toBe(true)
    expect(options.aiMinDurationSec).toBe(7)
  })

  it('drops the prompt when routing produced no resolution', () => {
    const options = buildStartOptions({
      runId: 43,
      ai: { aiEnabled: true, aiMinDurationSec: 0 },
      promptResolution: null,
      settings: { clientRuntimeInfo, hotwords: [], language: 'auto', streamingDisplay: false },
      appContext: null,
      textContext: null,
      selectionAiConfig: null,
    })

    expect(options.systemPrompt).toBeUndefined()
    expect(options.disableAi).toBe(false)
  })

  it('passes disableAiCause only when a cause is given', () => {
    const base = {
      runId: 46,
      ai: { aiEnabled: false, aiMinDurationSec: 0 },
      promptResolution: null,
      settings: { clientRuntimeInfo, hotwords: [], language: 'auto' as const, streamingDisplay: false },
      appContext: null,
      textContext: null,
      selectionAiConfig: null,
    }

    expect(buildStartOptions(base)).not.toHaveProperty('disableAiCause')
    expect(buildStartOptions({ ...base, disableAiCause: 'ask_question' }))
      .toMatchObject({ disableAi: true, disableAiCause: 'ask_question' })
  })

  it('passes hotwords only when the list is not empty', () => {
    const settings = { clientRuntimeInfo, hotwords: ['Kubernetes'], language: 'auto' as const, streamingDisplay: false }
    const withHotwords = buildStartOptions({
      runId: 44,
      ai: { aiEnabled: true, aiMinDurationSec: 0 },
      promptResolution: resolution,
      settings,
      appContext: null,
      textContext: null,
      selectionAiConfig: null,
    })
    const withoutHotwords = buildStartOptions({
      runId: 45,
      ai: { aiEnabled: true, aiMinDurationSec: 0 },
      promptResolution: resolution,
      settings: { ...settings, hotwords: [] },
      appContext: null,
      textContext: null,
      selectionAiConfig: null,
    })

    expect(withHotwords.hotwords).toBe(settings.hotwords)
    expect(withoutHotwords.hotwords).toBeUndefined()
  })
})
