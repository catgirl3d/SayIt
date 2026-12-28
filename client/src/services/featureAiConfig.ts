// Which AI provider a feature uses.
//
// A feature that lets the user pick its own AI provider stores only that provider's id. The provider
// itself is read when the feature needs it, so an edited key or model applies to every feature that
// uses the provider. An empty id means the feature's default, which differs between the keys below.

import { loadRuntimeAiConfig, profileToRuntimeAiConfig, type RuntimeAiConfig } from './aiRuntimeConfig'
import * as bridge from './bridge'
import { addRuntimeEvent } from './debugLog'
import { loadAiProfileById } from './settings/aiProfileStore'
import { getSetting } from './store'

/** Empty = the active AI provider. */
export const ASK_AI_PROFILE_KEY = 'ask.aiProfileId'
/** Empty = the active AI provider. */
export const TRANSLATE_AI_PROFILE_KEY = 'translate.aiProfileId'
/**
 * Empty = the same AI as dictation. That is not always the active provider: in Server mode dictation
 * can run on the server's own AI, so loadFeatureAiConfig does not accept this key.
 */
export const CONTEXT_SELECTION_AI_PROFILE_KEY = 'contextSelectionAiProfileId'

/**
 * The provider chosen under `key`, or null when none is chosen or the chosen one was removed; the
 * caller then applies the default of that key.
 * An incomplete provider is returned as it is: the caller reports it instead of quietly sending the
 * text to a provider the user did not pick. Rejects when the choice or the list cannot be read.
 */
export async function loadChosenAiConfig(key: string): Promise<RuntimeAiConfig | null> {
  const profileId = await getSetting<string>(key)
  if (!profileId) return null
  const profile = await loadAiProfileById(profileId)
  if (!profile) {
    addRuntimeEvent('warn', 'ai', "The chosen AI provider was removed; using the setting's default", { setting: key })
    return null
  }
  return profileToRuntimeAiConfig(profile)
}

/** The provider chosen under `key`, else the active one. */
export async function loadFeatureAiConfig(
  key: typeof ASK_AI_PROFILE_KEY | typeof TRANSLATE_AI_PROFILE_KEY,
): Promise<RuntimeAiConfig> {
  return await loadChosenAiConfig(key) ?? loadRuntimeAiConfig()
}

/**
 * v0.4.3 translated with the provider chosen for selection edits. Copy that choice once, so an update
 * does not send the text to another provider. The key is written even when nothing was chosen: a saved
 * value, empty or not, is what keeps a later selection-edit choice from being copied.
 */
export async function initTranslateAiProfileMigration(): Promise<void> {
  const saved = await bridge.storeGet(TRANSLATE_AI_PROFILE_KEY)
  if (saved !== null && saved !== undefined) return
  const selectionChoice = await bridge.storeGet(CONTEXT_SELECTION_AI_PROFILE_KEY)
  await bridge.storeSet(TRANSLATE_AI_PROFILE_KEY, typeof selectionChoice === 'string' ? selectionChoice : '')
}
