import { RecorderOrchestrator } from './recorder/RecorderOrchestrator'
import type { RecorderState, SubtitleOverlayPayload } from './recorder/types'
import type { PromptPreset } from './store'
import type { WorkMode } from './transcription'

const orchestrator = new RecorderOrchestrator()

// HMR cleanup: dispose old orchestrator when module is hot-replaced
if ((import.meta as unknown as Record<string, unknown>).hot) {
  const hot = (import.meta as unknown as Record<string, unknown>).hot as { dispose: (cb: () => void) => void }
  hot.dispose(() => {
    console.log('[recorder] HMR dispose: cleaning up old orchestrator')
    orchestrator.cleanup()
  })
}

export function setStateListener(cb: (s: RecorderState) => void) {
  orchestrator.setStateListener(cb)
}

export function getState() {
  return orchestrator.getState()
}

export async function initRecorder() {
  await orchestrator.init()
}

export function cleanup() {
  orchestrator.cleanup()
}

/** Call after changing settings that recorder caches (preset, mic, overlay display) */
export async function refreshRecorderSettings() {
  await orchestrator.refreshRuntimeSettings()
}

/** Lightweight: sync only the AI cleanup toggle, no IPC, so rapid switches do not stall. */
export function setAiEnabledCache(next: boolean) {
  orchestrator.settings.setAiEnabled(next)
}

/** Confirms on the overlay, while idle, that the global shortcut toggled AI cleanup. */
export function showAiEnabledToast(enabled: boolean) {
  orchestrator.showAiEnabledToast(enabled)
}

/** Lightweight: sync only the active cleanup preset, no IPC, so rapid switches do not stall. */
export function setActivePresetCache(id: string) {
  orchestrator.settings.setActivePresetId(id)
}

/** Lightweight: sync the preset list so a created or edited preset resolves on the next recording. */
export function setPromptPresetsCache(presets: PromptPreset[]) {
  orchestrator.settings.setPromptPresets(presets)
}

/** Lightweight: sync the hotword snapshot for the next recording without a full settings refresh. */
export function setHotwordsCache(words: string[]) {
  orchestrator.settings.setHotwords(words)
}

/** Update the speech language used by the next recording. */
export function setSpeechLanguageCache(language: string) {
  orchestrator.settings.setSpeechLanguage(language)
}

/** Lightweight: sync only the live-caption toggle, no IPC, so it applies immediately. */
export function setStreamingDisplayCache(next: boolean) {
  orchestrator.settings.setStreamingDisplay(next)
}

/** Update late-result insertion behavior without reloading unrelated settings. */
export function setSuppressLateFinalInsertionCache(next: boolean) {
  orchestrator.settings.setSuppressLateFinalInsertion(next)
}

/** Lightweight: refresh the overlay display settings (theme, length, duration), not the recording caches. */
export async function refreshOverlaySettings() {
  await orchestrator.refreshOverlaySettings()
}

/** Reconnect after the work mode has changed. */
export function reconnectProvider() {
  orchestrator.reconnectProvider()
}

/** Backward-compatible alias */
export async function refreshPreset() {
  await orchestrator.refreshRuntimeSettings()
}

/** Ignores the dictation keys while the welcome guide asks the user to try one. */
export function setPttSuppressed(suppressed: boolean) {
  orchestrator.hotkeys.setSuppressed(suppressed)
}

export function acquireSystemAudio(mode: WorkMode) {
  return orchestrator.acquireSystemAudio(mode)
}

export function releaseSystemAudio() {
  return orchestrator.releaseSystemAudio()
}

export function presentSubtitleOverlay(payload: SubtitleOverlayPayload) {
  return orchestrator.presentSubtitleOverlay(payload)
}

export function updateSubtitleOverlay(payload: SubtitleOverlayPayload) {
  return orchestrator.updateSubtitleOverlay(payload)
}

export function hideSubtitleOverlay() {
  return orchestrator.hideSubtitleOverlay()
}

/** Reserve the local engine for file transcription without touching capture state. */
export function reserveFileTranscription() {
  return orchestrator.admission.reserveFileTranscription()
}

/** Release the file transcription reservation after native resources are actually free. */
export function releaseFileTranscription() {
  orchestrator.admission.releaseFileTranscription()
}

/** Keep local capture closed until the file service has restored its native state. */
export function setFileTranscriptionAdmissionReady(ready: boolean) {
  orchestrator.admission.setFileTranscriptionAdmissionReady(ready)
}

/** Check the local subtitle boundary after its provider mode is resolved. */
export function assertLocalSystemAudioAdmission() {
  orchestrator.admission.assertLocalSystemAudioAdmission()
}

