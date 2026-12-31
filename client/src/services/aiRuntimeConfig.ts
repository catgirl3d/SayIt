// Runtime AI settings assembled from the flat `cloudAi.*` keys.
//
// The AI providers page mirrors the active profile into these keys (see aiProfileStore)
// and every runtime consumer — the recording pipeline, history re-runs, the diagnostics
// page — reads them here. buildAiProviderConfig maps these settings to the native request
// shape so tuning and core fields stay aligned across callers.

import type { AiProfile } from './settings/aiProviderCatalog'
import { getSetting } from './store'

export interface RuntimeAiConfig {
  provider: string
  apiUrl: string
  apiKey: string
  model: string
  /**
   * Request tuning values. The request builder omits them for providers that do not
   * accept the field and when no value is set.
   */
  reasoningEffort: string
  serviceTier: string
}

/** The runtime settings of one saved service, for a request that does not use the active one. */
export function profileToRuntimeAiConfig(profile: AiProfile): RuntimeAiConfig {
  const { provider, apiUrl, apiKey, model, reasoningEffort = '', serviceTier = '' } = profile
  return { provider, apiUrl, apiKey, model, reasoningEffort, serviceTier }
}

export async function loadRuntimeAiConfig(): Promise<RuntimeAiConfig> {
  const [provider, apiUrl, apiKey, model, reasoningEffort, serviceTier] = await Promise.all([
    getSetting<string>('cloudAi.provider'),
    getSetting<string>('cloudAi.apiUrl'),
    getSetting<string>('cloudAi.apiKey'),
    getSetting<string>('cloudAi.model'),
    getSetting<string>('cloudAi.reasoningEffort'),
    getSetting<string>('cloudAi.serviceTier'),
  ])
  return {
    provider,
    apiUrl,
    apiKey,
    model,
    reasoningEffort,
    serviceTier,
  }
}
