import { describe, expect, it } from 'vitest'
import type { AppPromptRule } from '@/services/personalization/types'
import { appRulesNeedUia } from '@/services/personalization/promptRouter'
import { intentOfTrigger, runIntentPolicy } from '../runIntent'
import type { StartTrigger } from '../types'

const AUTOMATION_RULE: AppPromptRule = {
  id: 'rule-auto',
  appId: 'app-auto',
  name: 'Automation rule',
  enabled: true,
  promptAppend: 'Use the field name.',
  matcher: { processNames: [], automationIds: ['field-1'] },
}

const DISABLED_AUTOMATION_RULE: AppPromptRule = {
  ...AUTOMATION_RULE,
  id: 'rule-disabled',
  enabled: false,
}

function trigger(source: StartTrigger['source']): StartTrigger {
  return { source, receivedAtPerf: 10, receivedAtMs: 100 }
}

describe('intentOfTrigger', () => {
  it('is ask only for the Ask AI trigger source', () => {
    expect(intentOfTrigger(undefined)).toBe('dictate')
    expect(intentOfTrigger(trigger('ptt'))).toBe('dictate')
    expect(intentOfTrigger(trigger('hands_free'))).toBe('dictate')
    expect(intentOfTrigger(trigger('ask'))).toBe('ask')
  })
})

describe('runIntentPolicy', () => {
  it("reproduces today's dictate expressions for every setting combination", () => {
    for (const aiEnabled of [false, true]) {
      for (const contextAwareWriting of [false, true]) {
        for (const appPromptRules of [[], [AUTOMATION_RULE], [DISABLED_AUTOMATION_RULE]]) {
          const settings = { aiEnabled, aiMinDurationSec: 4, contextAwareWriting, appPromptRules }
          const includeTextContext = contextAwareWriting && aiEnabled
          const needsUiaBeforeStart = includeTextContext || appRulesNeedUia(appPromptRules)

          expect(runIntentPolicy('dictate', settings)).toEqual({
            aiEnabled,
            aiMinDurationSec: 4,
            includeTextContext,
            needsUiaBeforeStart,
            routePrompt: true,
            disableAiCause: undefined,
          })
        }
      }
    }
  })

  it('turns off AI, editor context, prompt routing and UI Automation for ask', () => {
    expect(runIntentPolicy('ask', {
      aiEnabled: true,
      aiMinDurationSec: 5,
      contextAwareWriting: true,
      appPromptRules: [AUTOMATION_RULE],
    })).toEqual({
      aiEnabled: false,
      aiMinDurationSec: 0,
      includeTextContext: false,
      needsUiaBeforeStart: false,
      routePrompt: false,
      disableAiCause: 'ask_question',
    })
  })
})
