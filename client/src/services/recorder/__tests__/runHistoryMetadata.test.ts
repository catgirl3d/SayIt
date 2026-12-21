import { describe, expect, it } from 'vitest'
import type { ActiveAppContext } from '@/types/appContext'
import type { AppPromptRule, PromptResolution } from '@/services/personalization/types'
import type { FinalResult } from '@/services/transcription'
import { buildRunHistoryMetadata, resolveFinalProviderMetadata } from '../runHistoryMetadata'

const MATCHED_RULE: AppPromptRule = {
  id: 'rule-1',
  appId: 'snapshot-app',
  name: 'Snapshot Rule',
  enabled: true,
  promptAppend: 'Use the snapshot rule.',
  matcher: { processNames: ['Editor.exe'] },
}

const PROMPT_RESOLUTION: PromptResolution = {
  appId: 'snapshot-app',
  appName: 'Snapshot App',
  preset: {
    id: 'snapshot-preset',
    name: 'Snapshot Preset',
    systemPrompt: 'Base',
    builtin: true,
  },
  matchedRule: MATCHED_RULE,
  systemPrompt: 'Resolved snapshot prompt',
  summary: 'Snapshot summary',
}

const APP_CONTEXT: ActiveAppContext = {
  processName: 'Editor.exe',
  windowTitle: 'Notes',
  windowClass: 'EditorClass',
}

describe('runHistoryMetadata', () => {
  it('builds every History metadata field from the prompt resolution and app context', () => {
    expect(buildRunHistoryMetadata(PROMPT_RESOLUTION, APP_CONTEXT, 'cloud_api', 'dictate')).toEqual({
      appId: 'snapshot-app',
      appName: 'Snapshot App',
      windowTitle: 'Notes',
      processName: 'Editor.exe',
      windowClass: 'EditorClass',
      promptPresetId: 'snapshot-preset',
      promptPresetName: 'Snapshot Preset',
      promptRuleId: 'rule-1',
      promptSummary: 'Snapshot summary',
      workMode: 'cloud_api',
    })
  })

  it('keeps only the work mode when both inputs are null', () => {
    const metadata = buildRunHistoryMetadata(null, null, 'local', 'dictate')

    expect(metadata).toEqual({
      appId: undefined,
      appName: undefined,
      windowTitle: undefined,
      processName: undefined,
      windowClass: undefined,
      promptPresetId: undefined,
      promptPresetName: undefined,
      promptRuleId: undefined,
      promptSummary: undefined,
      workMode: 'local',
    })
  })

  it('turns empty window strings into undefined fields', () => {
    const metadata = buildRunHistoryMetadata(null, {
      processName: '',
      windowTitle: '',
      windowClass: '',
    }, 'cloud_api', 'dictate')

    expect(metadata.processName).toBeUndefined()
    expect(metadata.windowTitle).toBeUndefined()
    expect(metadata.windowClass).toBeUndefined()
    expect(metadata.workMode).toBe('cloud_api')
  })

  it('adds the ask intent only for an ask run', () => {
    const ask = buildRunHistoryMetadata(null, APP_CONTEXT, 'cloud_api', 'ask')
    const dictate = buildRunHistoryMetadata(null, APP_CONTEXT, 'cloud_api', 'dictate')

    expect(ask).toMatchObject({
      intent: 'ask',
      windowTitle: 'Notes',
      processName: 'Editor.exe',
      windowClass: 'EditorClass',
      promptPresetId: undefined,
      promptRuleId: undefined,
    })
    expect(dictate).not.toHaveProperty('intent')
  })

  it('labels server runs with server AI and omits the model from the record', async () => {
    const result: FinalResult = {
      asrText: '',
      llmText: '',
      asrMs: 0,
      llmMs: 0,
      durationSec: 0,
      asrEngine: 'qwen',
      asrModel: 'Qwen/Qwen3-ASR-1.7B',
      aiSource: 'server',
      aiStatus: 'applied',
      aiModel: 'ignored-model',
    }

    const metadata = await resolveFinalProviderMetadata('server', result)

    expect(metadata).toEqual({
      asrProvider: 'Qwen3-ASR-1.7B',
      aiProvider: 'server',
      aiModel: undefined,
      aiSource: 'server',
      aiStatus: 'applied',
    })
  })
})
