import type { ActiveAppContext, TextContext } from '../../types/appContext'
import type { PromptResolution } from '../personalization/types'
import type { StartOptions } from '../transcription/types'
import {
  describeTextContextForLog,
  usableTextContext,
  withContextAwareInstructions,
  type TextContextLog,
} from '../contextAware'
import { resolvePromptRouting } from '../personalization/promptRouter'
import type { RecorderSettingsValues } from './recorderSettings'

export interface RecordingContextFlags {
  featureOn: boolean
  aiOn: boolean
  captureFailed: boolean
}

export interface NormalizedRecordingContext {
  appContext: ActiveAppContext | null
  textContext: TextContext | null
  textContextLog: TextContextLog | null
}

type PromptSettings = Pick<
  RecorderSettingsValues,
  | 'presets'
  | 'activePresetId'
  | 'appPromptRules'
  | 'userStats'
  | 'hotwords'
  | 'injectHotwords'
  | 'language'
  | 'contextSelectionEditPrompt'
>

type StartOptionSettings = Pick<
  RecorderSettingsValues,
  'clientRuntimeInfo' | 'hotwords' | 'language' | 'streamingDisplay'
>

export function normalizeRecordingContext(
  appContext: ActiveAppContext | null,
  flags: RecordingContextFlags,
): NormalizedRecordingContext {
  const textContext = usableTextContext(appContext?.textContext)
  // Read the raw capture before it is deleted: selection_too_long is decided on the original
  // context, and the diagnostic must survive the usable-context filtering.
  const textContextLog = describeTextContextForLog({
    featureOn: flags.featureOn,
    aiOn: flags.aiOn,
    captureFailed: flags.captureFailed,
    diag: appContext?.textContextDiag,
    raw: appContext?.textContext,
    usable: textContext,
  })
  if (appContext) {
    if (textContext) {
      const selectionReadOnly = appContext.textContext?.selectionReadOnly
      appContext.textContext = { ...textContext, selectionReadOnly }
    } else {
      if (appContext.textContext?.selectionTruncated) appContext.selectionTooLong = true
      delete appContext.textContext
    }
  }
  return { appContext, textContext, textContextLog }
}

export function resolveRunPrompt(input: {
  appContext: ActiveAppContext | null
  textContext: TextContext | null
  settings: PromptSettings
}): PromptResolution {
  const { appContext, textContext, settings } = input
  const resolution = resolvePromptRouting({
    appContext,
    presets: settings.presets,
    activePresetId: settings.activePresetId,
    appRules: settings.appPromptRules,
    userStats: settings.userStats,
    hotwords: settings.hotwords,
    injectHotwords: settings.injectHotwords,
    speechLanguage: settings.language,
  })
  if (!textContext) return resolution
  return {
    ...resolution,
    systemPrompt: withContextAwareInstructions(
      resolution.systemPrompt,
      textContext,
      settings.contextSelectionEditPrompt,
    ),
    summary: `${resolution.summary} | Text context: ${textContext.selectedText ? 'selection' : 'caret'}`,
  }
}

export function buildStartOptions(input: {
  runId: number
  ai: { aiEnabled: boolean; aiMinDurationSec: number }
  promptResolution: PromptResolution | null
  settings: StartOptionSettings
  appContext: ActiveAppContext | null
  textContext: TextContext | null
  selectionAiConfig: StartOptions['selectionAiConfig']
  disableAiCause?: StartOptions['disableAiCause']
}): StartOptions {
  const { runId, ai, promptResolution, settings, appContext, textContext, selectionAiConfig, disableAiCause } = input
  return {
    runId,
    systemPrompt: ai.aiEnabled && promptResolution ? promptResolution.systemPrompt : undefined,
    disableAi: !ai.aiEnabled,
    ...(disableAiCause ? { disableAiCause } : {}),
    aiMinDurationSec: ai.aiMinDurationSec,
    clientMeta: settings.clientRuntimeInfo,
    appContext,
    textContext,
    selectionAiConfig,
    hotwords: settings.hotwords.length > 0 ? settings.hotwords : undefined,
    language: settings.language,
    streamingDisplay: settings.streamingDisplay,
  }
}
