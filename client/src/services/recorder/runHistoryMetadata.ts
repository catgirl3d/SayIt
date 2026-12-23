import { formatAsrHistoryProvider } from '@/lib/asrModels'
import type { ActiveAppContext } from '../../types/appContext'
import type { PromptResolution } from '../personalization/types'
import { getSetting } from '../store'
import type { FinalResult, WorkMode } from '../transcription'
import { resolveServerModeAiProvider } from '../transcription/aiOutcome'
import type { RunIntent } from './runIntent'

/** The History fields that say which window a run worked in. */
export function buildWindowHistoryMetadata(appContext: ActiveAppContext | null) {
  return {
    // Raw details of the window that was focused during the run, for troubleshooting reports.
    windowTitle: appContext?.windowTitle || undefined,
    processName: appContext?.processName || undefined,
    windowClass: appContext?.windowClass || undefined,
  }
}

/** The History fields that say where a run was dictated and which prompt it used. */
export function buildRunHistoryMetadata(
  promptResolution: PromptResolution | null,
  appContext: ActiveAppContext | null,
  workMode: WorkMode,
  intent: RunIntent,
) {
  return {
    appId: promptResolution?.appId,
    appName: promptResolution?.appName,
    ...buildWindowHistoryMetadata(appContext),
    promptPresetId: promptResolution?.preset.id,
    promptPresetName: promptResolution?.preset.name,
    promptRuleId: promptResolution?.matchedRule?.id,
    promptSummary: promptResolution?.summary,
    workMode,
    ...(intent === 'ask' ? { intent: 'ask' as const } : {}),
  }
}

export type RunHistoryMetadata = ReturnType<typeof buildRunHistoryMetadata>

/** The ASR and AI provider labels of a final. The caller passes the mode captured for the run,
 *  which can differ from the live provider mode. */
export async function resolveFinalProviderMetadata(mode: WorkMode, result: FinalResult): Promise<{
  asrProvider: string
  aiProvider?: string
  aiModel?: string
  aiSource?: FinalResult['aiSource']
  aiStatus?: FinalResult['aiStatus']
}> {
  const execution = { aiSource: result.aiSource, aiStatus: result.aiStatus }
  if (mode === 'server') {
    const asrName = result.asrModel || result.asrEngine || 'server'
    return {
      // The backend reports a full Hugging Face repository name such as "Qwen/Qwen3-ASR-1.7B";
      // keep only the model name.
      asrProvider: asrName.slice(asrName.lastIndexOf('/') + 1),
      aiProvider: resolveServerModeAiProvider(result.aiSource, result.aiProvider),
      aiModel: result.aiSource === 'custom' ? result.aiModel : undefined,
      ...execution,
    }
  }
  if (mode === 'cloud_api') {
    // Provenance travels with the result. Never fall back to the runtime
    // `cloudAsr.provider` here: the active profile can be switched while the
    // recognition is still being written, which would mislabel the record.
    const asrProvider = formatAsrHistoryProvider(result.asrEngine, result.asrModel)
    const aiProvider = result.aiProvider || await getSetting<string>('cloudAi.provider')
    const aiModel = result.aiModel || await getSetting<string>('cloudAi.model')
    return { asrProvider, aiProvider: aiProvider || undefined, aiModel: aiModel || undefined, ...execution }
  }
  const modelId = await getSetting<string>('localAsr.modelId')
  const aiEnabled = Boolean(await getSetting<boolean>('aiEnabled'))
  const aiProvider = result.aiProvider
    || (aiEnabled ? await getSetting<string>('cloudAi.provider') : undefined)
  const aiModel = result.aiModel
    || (aiEnabled ? await getSetting<string>('cloudAi.model') : undefined)
  return { asrProvider: modelId || 'local', aiProvider, aiModel: aiModel || undefined, ...execution }
}
