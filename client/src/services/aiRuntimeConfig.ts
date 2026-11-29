// Runtime AI settings assembled from the flat `cloudAi.*` keys.
//
// The AI Services page mirrors the active profile into these keys (see aiProfileStore)
// and every runtime consumer — the recording pipeline, history re-runs, the diagnostics
// page — reads them here. buildAiProviderConfig maps these settings to the native request
// shape so tuning and core fields stay aligned across callers.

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
