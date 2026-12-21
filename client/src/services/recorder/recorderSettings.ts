import * as bridge from '../bridge'
import { getActivePresetId, getPromptPresets, getSetting, getSettingOrDefault, type PromptPreset } from '../store'
import { getAppPromptRules, getUserStats } from '../personalization/store'
import { createDefaultUserStats } from '../personalization/defaults'
import type { AppPromptRule, UserStats } from '../personalization/types'
import { loadActiveHotwords } from '../hotwords/settings'
import { normalizeSpeechInputLanguage } from '../speechInputLanguage'
import {
  CONTEXT_SELECTION_EDIT_PROMPT,
  CONTEXT_SELECTION_EDIT_PROMPT_SETTING_KEY,
  normalizeContextSelectionEditPrompt,
} from '../contextAware'
import { addRuntimeEvent } from '../debugLog'
import { DEFAULT_MIC_BOOST } from '../defaults'
import type { ClientRuntimeInfo } from '../../types/appApi'
import { normalizeAiMinDurationSec } from './types'

export interface RecorderSettingsValues {
  micId: string
  /** The stored `micBoost` setting, raw. The capture resolves it with resolveMicBoost where it is
   *  used; it is cached here so that opening the microphone never waits for a store read. */
  micBoost: unknown
  /** Let the browser denoise the microphone. Default on for noisy machines, but denoising
   *  optimizes for comfortable listening and can cut detail ASR needs, so it can be disabled. */
  noiseSuppression: boolean
  /** Mute system output while recording so speaker audio is not picked up by the microphone.
   *  Default off. */
  muteSystemAudio: boolean
  /** Keep the last capture endpoint initialized between dictations so recording starts sooner. */
  micKeepReady: boolean
  /** Restore the clipboard after inserting text. Default on. */
  protectClipboard: boolean
  suppressLateFinalInsertion: boolean
  presets: PromptPreset[]
  activePresetId: string
  aiEnabled: boolean
  /** 0 = run AI for every voice input; a positive value = only at or above this duration. */
  aiMinDurationSec: number
  /** Reads bounded editor text only when explicitly enabled; default is false. */
  contextAwareWriting: boolean
  /** User-visible selection-edit prompt. Cached with other recording settings. */
  contextSelectionEditPrompt: string
  appPromptRules: AppPromptRule[]
  userStats: UserStats
  hotwords: string[]
  /** Inject hotwords into the AI prompt. Default off; the user enables it on the hotwords page. */
  injectHotwords: boolean
  language: ReturnType<typeof normalizeSpeechInputLanguage>
  /** Show live interim recognition results in the overlay. Default off. */
  streamingDisplay: boolean
  clientRuntimeInfo: ClientRuntimeInfo | null
}

/**
 * What the user configured, cached for the recorder. The recorder reads these values live at
 * the point of use and never writes them; only this class does. A run that must keep a value
 * for its whole duration copies it itself (see run.aiConfig in the orchestrator).
 */
export class RecorderSettings {
  private readonly values: RecorderSettingsValues = {
    micId: '',
    micBoost: DEFAULT_MIC_BOOST,
    noiseSuppression: true,
    muteSystemAudio: false,
    micKeepReady: false,
    protectClipboard: true,
    suppressLateFinalInsertion: false,
    presets: [],
    activePresetId: 'intent',
    aiEnabled: true,
    aiMinDurationSec: 0,
    contextAwareWriting: false,
    contextSelectionEditPrompt: CONTEXT_SELECTION_EDIT_PROMPT,
    appPromptRules: [],
    userStats: createDefaultUserStats(),
    hotwords: [],
    injectHotwords: false,
    language: normalizeSpeechInputLanguage(undefined),
    streamingDisplay: false,
    clientRuntimeInfo: null,
  }

  /** Client runtime info is process-static metadata (locale/memory/hostname) collected once at
   *  startup. It must not sit on the settings-refresh hot path; a failure keeps it retryable. */
  private clientRuntimeInfoLoaded = false
  // Profile reads outlive dictations; the latest refresh owns the cache.
  private userStatsRefreshVersion = 0

  get current(): Readonly<RecorderSettingsValues> {
    return this.values
  }

  /** Updates only the cached AI cleanup toggle, without the full refresh (IPC, hotwords,
   *  language). Used by the title-bar and settings toggles so rapid switching does not stall. */
  setAiEnabled(next: boolean): void {
    this.values.aiEnabled = next
  }

  /** Updates only the cached active cleanup preset, without the full refresh (IPC, hotwords,
   *  language). Used when the settings page switches presets so rapid switching does not stall. */
  setActivePresetId(id: string): void {
    this.values.activePresetId = id
  }

  /** Syncs the latest list after a preset is created, edited, or deleted, so the active id
   *  never points at a new preset that has not reached the runtime cache yet. */
  setPromptPresets(presets: PromptPreset[]): void {
    this.values.presets = presets.map((preset) => ({ ...preset }))
  }

  /** Syncs the snapshot the next recording uses after the hotwords change; a recording in
   *  progress keeps the StartOptions it captured at start. */
  setHotwords(words: string[]): void {
    this.values.hotwords = Array.from(new Set(words.map((word) => word.trim()).filter(Boolean)))
  }

  /** Update the speech language used by the next recording. */
  setSpeechLanguage(language: string): void {
    this.values.language = normalizeSpeechInputLanguage(language)
  }

  /** Updates only the cached live-caption toggle, so a change in the appearance settings takes
   *  effect immediately. */
  setStreamingDisplay(next: boolean): void {
    this.values.streamingDisplay = next
  }

  setSuppressLateFinalInsertion(next: boolean): void {
    this.values.suppressLateFinalInsertion = next
  }

  /** Replace the profile by reference; this must not advance the profile version. */
  setUserStats(stats: UserStats): void {
    this.values.userStats = stats
  }

  /**
   * Full refresh, phase one: recorder settings and the personalization profile.
   * The profile version is taken before any await so a usage refresh started later owns the
   * cache; the profile is applied even when an unrelated setting read fails.
   */
  async refresh(): Promise<{ micKeepReadyTurnedOff: boolean }> {
    const refreshVersion = this.beginUserStatsRefresh()
    let suppressLateFinalInsertion: boolean
    try {
      suppressLateFinalInsertion = Boolean(await getSetting<boolean>('suppressLateFinalInsertion'))
    } catch {
      addRuntimeEvent('warn', 'recorder', 'Late-insertion setting unavailable; suppressing late result insertion')
      suppressLateFinalInsertion = true
    }
    this.values.suppressLateFinalInsertion = suppressLateFinalInsertion

    // A failed read means the default, as it did when the capture read it itself, so it never
    // fails the refresh; it is a separate read for that reason.
    const micBoostPromise = getSettingOrDefault<unknown>('micBoost')
    let userStatsPromise!: Promise<UserStats>
    const runtimeSettingsPromise = Promise.all([
      getSetting<string>('selectedMic'),
      getSetting<boolean>('muteSystemAudioWhileRecording'),
      getSetting<boolean>('protectClipboard'),
      getPromptPresets(),
      getActivePresetId(),
      getSetting<boolean>('aiEnabled'),
      getSetting<number>('aiMinDurationSec'),
      getSetting<boolean>('contextAwareWritingEnabled'),
      getSetting(CONTEXT_SELECTION_EDIT_PROMPT_SETTING_KEY, CONTEXT_SELECTION_EDIT_PROMPT),
      getAppPromptRules(),
      (userStatsPromise = getUserStats()),
      getSetting<boolean>('streamingDisplayEnabled'),
      getSetting<boolean>('injectHotwordsToPrompt'),
      getSetting<boolean>('micNoiseSuppression'),
      getSetting<boolean>('micKeepReady'),
    ])
    const [runtimeSettingsResult, userStatsResult] = await Promise.allSettled([
      runtimeSettingsPromise,
      userStatsPromise,
    ])
    if (userStatsResult.status === 'fulfilled') {
      this.applyUserStats(userStatsResult.value, refreshVersion)
    }
    if (runtimeSettingsResult.status === 'rejected') throw runtimeSettingsResult.reason

    const [
      micId,
      muteSystemAudio,
      protectClipboard,
      presets,
      activePresetId,
      aiEnabled,
      aiMinDurationSec,
      contextAwareWriting,
      contextSelectionEditPrompt,
      appPromptRules,
      ,
      streamingDisplay,
      injectHotwords,
      noiseSuppression,
      micKeepReady,
    ] = runtimeSettingsResult.value

    this.values.noiseSuppression = Boolean(noiseSuppression)
    this.values.micId = String(micId || '')
    this.values.micBoost = await micBoostPromise
    this.values.muteSystemAudio = Boolean(muteSystemAudio)
    const nextMicKeepReady = Boolean(micKeepReady)
    const micKeepReadyTurnedOff = this.values.micKeepReady && !nextMicKeepReady
    this.values.micKeepReady = nextMicKeepReady
    this.values.protectClipboard = Boolean(protectClipboard)
    this.values.injectHotwords = Boolean(injectHotwords)
    this.values.presets = presets
    this.values.activePresetId = activePresetId
    this.values.aiEnabled = Boolean(aiEnabled)
    this.values.aiMinDurationSec = normalizeAiMinDurationSec(aiMinDurationSec)
    this.values.contextAwareWriting = Boolean(contextAwareWriting)
    this.values.contextSelectionEditPrompt = normalizeContextSelectionEditPrompt(contextSelectionEditPrompt)
    this.values.appPromptRules = appPromptRules
    this.values.streamingDisplay = Boolean(streamingDisplay)
    return { micKeepReadyTurnedOff }
  }

  /** Full refresh, phase two: hotwords and the speech language. */
  async refreshHotwordsAndLanguage(): Promise<void> {
    // Hotwords and server language are independent, so load them in parallel rather than
    // sequentially to reduce total latency. This path runs on every AI cleanup toggle change
    // and similar refreshes. Client runtime info (locale/memory/hostname) is process-static
    // metadata, already moved out of this hot path and collected once at startup by
    // ensureClientRuntimeInfo(), so changing a setting does not re-collect it.
    const [hotwordsResult, languageResult] = await Promise.allSettled([
      loadActiveHotwords(),
      getSetting('speechInput.language').then((lang) => {
        return normalizeSpeechInputLanguage(lang)
      }),
    ])

    this.values.hotwords = hotwordsResult.status === 'fulfilled' ? hotwordsResult.value : []
    this.values.language = languageResult.status === 'fulfilled' ? languageResult.value : 'auto'
  }

  /** Collects client runtime info once and caches it. It is static metadata, collected
   *  successfully at most once per process; a failure leaves it unloaded so a later call
   *  retries, instead of caching unknown/0 values forever. clientMeta is nullable, so null
   *  while collection is pending does no harm. */
  async ensureClientRuntimeInfo(): Promise<void> {
    if (this.clientRuntimeInfoLoaded) return
    try {
      this.values.clientRuntimeInfo = await bridge.getClientRuntimeInfo()
      this.clientRuntimeInfoLoaded = true
    } catch {
      this.values.clientRuntimeInfo = null
    }
  }

  beginUserStatsRefresh(): number {
    return ++this.userStatsRefreshVersion
  }

  applyUserStats(stats: UserStats, version: number): boolean {
    if (version !== this.userStatsRefreshVersion) return false
    this.values.userStats = stats
    return true
  }

  isLatestUserStatsRefresh(version: number): boolean {
    return version === this.userStatsRefreshVersion
  }
}
