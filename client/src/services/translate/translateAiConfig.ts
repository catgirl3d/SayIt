import { loadRuntimeAiConfig, type RuntimeAiConfig } from '../aiRuntimeConfig'
import { loadDedicatedSelectionAiConfig } from '../transcription/selectionAi'

/**
 * The service a translation uses, the same as for the voice command "translate": the one chosen
 * for selection edits, else the active AI service. `dedicated` says it is the former.
 */
export async function loadTranslateAiConfig(): Promise<{ config: RuntimeAiConfig; dedicated: boolean }> {
  const selected = await loadDedicatedSelectionAiConfig()
  if (!selected) return { config: await loadRuntimeAiConfig(), dedicated: false }
  return {
    config: {
      ...selected,
      reasoningEffort: selected.reasoningEffort ?? '',
      serviceTier: selected.serviceTier ?? '',
    },
    dedicated: true,
  }
}
