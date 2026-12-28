// Selection-edit service resolution: one saved AI provider can be dedicated to editing
// selected text by voice (rewrite, translate, ask) instead of the active dictation service.
//
// The snapshot is request-only state captured at recording start: profile edits or deletions
// during an in-flight run must not change what that run uses, and the API key inside must
// never be persisted to history, diagnostics or logs. The list is read through the queued
// profile store, so this module can never observe a half-written service list.

import type { TextContext } from '@/types/appContext'
import type { RuntimeAiConfig } from '../aiRuntimeConfig'
import { addRuntimeEvent } from '../debugLog'
import { CONTEXT_SELECTION_AI_PROFILE_KEY, loadChosenAiConfig } from '../featureAiConfig'

/** Request-only configuration frozen at recording start. Never persist or log this snapshot. */
export type SelectionAiConfig = RuntimeAiConfig

/**
 * Resolve once at recording start so profile edits cannot change an in-flight request.
 * Returns null when no service is chosen, when there is no usable selection, or when the
 * saved service cannot be found or read. In all those cases the caller uses the dictation model.
 */
export async function loadSelectionAiConfig(
  textContext: TextContext | null | undefined,
): Promise<SelectionAiConfig | null> {
  if (!textContext?.selectedText || textContext.selectionTruncated) return null
  try {
    return await loadChosenAiConfig(CONTEXT_SELECTION_AI_PROFILE_KEY)
  } catch {
    addRuntimeEvent('warn', 'ai', 'Could not resolve the selection-edit service; using the dictation model')
    return null
  }
}
