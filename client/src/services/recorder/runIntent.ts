import type { AiSkipCause } from '../transcription/aiOutcome'
import { appRulesNeedUia } from '../personalization/promptRouter'
import type { RecorderSettingsValues } from './recorderSettings'
import type { StartTrigger } from './types'

export type RunIntent = 'dictate' | 'ask'

export interface RunIntentPolicy {
  aiEnabled: boolean
  aiMinDurationSec: number
  includeTextContext: boolean
  needsUiaBeforeStart: boolean
  routePrompt: boolean
  disableAiCause?: AiSkipCause
}

export function intentOfTrigger(trigger?: StartTrigger): RunIntent {
  return trigger?.source === 'ask' ? 'ask' : 'dictate'
}

export function runIntentPolicy(
  intent: RunIntent,
  settings: Pick<RecorderSettingsValues, 'aiEnabled' | 'aiMinDurationSec' | 'contextAwareWriting' | 'appPromptRules'>,
): RunIntentPolicy {
  if (intent === 'ask') {
    return {
      aiEnabled: false,
      aiMinDurationSec: 0,
      includeTextContext: false,
      needsUiaBeforeStart: false,
      routePrompt: false,
      disableAiCause: 'ask_question',
    }
  }
  // AI is the only consumer of editor text. If cleanup is off, do not read the text even when
  // the preference remains enabled, so the privacy boundary matches actual behavior.
  const includeTextContext = settings.contextAwareWriting && settings.aiEnabled
  // Prompt routing matches process name, window title and window class, which the window
  // capture has without UI Automation. Only editor text, the selection lookup that depends on it
  // and a rule that matches on an automationId need UI Automation before provider.start.
  const needsUiaBeforeStart = includeTextContext || appRulesNeedUia(settings.appPromptRules)
  return {
    aiEnabled: settings.aiEnabled,
    aiMinDurationSec: settings.aiMinDurationSec,
    includeTextContext,
    needsUiaBeforeStart,
    routePrompt: true,
    disableAiCause: undefined,
  }
}
