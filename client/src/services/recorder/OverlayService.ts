import { getLocale, t, type TranslationKey } from '@/i18n'
import * as bridge from '../bridge'
import { getDefault } from '../defaults'
import { SELECTED_TEXT_LIMIT } from '../contextAware'
import { addRuntimeEvent } from '../debugLog'
import { getSetting } from '../store'
import { clampSec } from '../timeModel'
import type { AiFailureReason } from '../transcription/types'
import {
  DEFAULT_CUSTOM_WAVE,
  DEFAULT_WAVE_THEME,
  normalizeCustomWave,
  normalizeWaveTheme,
  type CustomWaveColors,
} from '@/lib/overlayWaveColors'
import {
  formatRecordingLimit,
  isOverlayWidthPreset,
  OVERLAY_WIDTH_PRESETS,
  type AnswerOverlayPayload,
  type OverlayCommonPayload,
  type FailureOverlayPayload,
  type FailureRecovery,
  type OverlayWaveTheme,
  type OverlayWidthPreset,
  type SubtitleOverlayPayload,
} from './types'
import type { MicSourceMode } from './micSourceReminder'

type OverlayVisualState = 'waiting' | 'listening' | 'thinking' | 'fallback' | 'failure' | 'answer' | 'error' | 'toast'

interface MicSourceHint {
  mode: MicSourceMode
  label: string
}

const MIC_SOURCE_HINT_DURATION_MS = 3000

/**
 * How long a context woken by `prepareReadySound()` may stay running while no tone is requested.
 *
 * A recording attempt that is cancelled before the microphone is up (a short press) never plays
 * the tone, so nothing else would suspend the context again. Capture normally starts well within
 * this window, which is why the timer only covers the abandoned attempts.
 */
const READY_SOUND_IDLE_SUSPEND_MS = 5000

/**
 * Delay before the ready-tone audio context is created after startup.
 *
 * Prewarming is deferred so it does not compete with the first paint of the main window, timed
 * like the overlay WebView warm-up in main.rs (also 1.5 s). A press before the timer fires still
 * creates the context on demand, as before.
 */
const READY_SOUND_PREWARM_DELAY_MS = 1500

/**
 * How long the page keeps the overlay on screen after `hide()` flags the exit animation.
 *
 * Must cover the longest CSS exit in index.css: a notice folds for 240 ms and its circle pops at
 * 220 ms for 160 ms (380 ms total); thinking completes its ring for 150 ms and pops for 180 ms
 * (330 ms). Keep this in sync with those durations.
 */
export const OVERLAY_EXIT_HIDE_DELAY_MS = 400

/**
 * Width of the transparent, click-through overlay window for every Base presentation
 * (recording, processing, notices).
 *
 * The window is a fixed frame; the visible pill inside it is what changes width. One width for
 * the whole show keeps the pill centred and prevents the window from jumping sideways when a
 * notice replaces processing or when a new recording starts while a notice is shown. Recording
 * keeps its own narrower cap (`recordingWidth` in the common payload, the preset pill width);
 * notices use the frame up to 592px. The native overlay clamps
 * `baseWidth` at 600px without layout changes, and the pill itself hugs its content, so shorter
 * notices remain compact inside the fixed frame.
 */
export const OVERLAY_WINDOW_WIDTH = 600

/** What the user is left with when AI processing gave no usable result: the unprocessed text that
 *  was pasted, or the untouched selection, whether it was pasted back or left alone. */
export type TextWithoutAi = 'raw_text' | 'original_selection'

const AI_CLEANUP_FAILURE_TOAST_KEYS: Record<TextWithoutAi, Record<AiFailureReason, TranslationKey>> = {
  raw_text: {
    timeout: 'overlay.toastAiCleanupTimeout',
    provider_error: 'overlay.toastAiCleanupError',
    empty_result: 'overlay.toastAiCleanupEmpty',
    incomplete_profile: 'overlay.toastAiCleanupProfile',
  },
  original_selection: {
    timeout: 'overlay.toastAiSelectionTimeout',
    provider_error: 'overlay.toastAiSelectionError',
    empty_result: 'overlay.toastAiSelectionEmpty',
    incomplete_profile: 'overlay.toastAiSelectionProfile',
  },
}

/** Puts a second fact on the same toast: a toast has one line, and a second toast would replace it. */
function withWarningLabel(label: string, warningLabel?: string): string {
  return warningLabel ? `${label} · ${warningLabel}` : label
}

function normalizeWidthPreset(value: unknown): OverlayWidthPreset {
  return isOverlayWidthPreset(value) ? value : getDefault<OverlayWidthPreset>('overlayWidth')
}

export class OverlayService {
  private theme: OverlayWaveTheme = DEFAULT_WAVE_THEME
  private customWave: CustomWaveColors = DEFAULT_CUSTOM_WAVE
  private showDuration = true
  private animationsEnabled = true
  private readySoundEnabled = true
  private widthPreset: OverlayWidthPreset = getDefault<OverlayWidthPreset>('overlayWidth')
  private lastFrameAt = 0
  /** Arrival time of the latest PCM frame, which can be newer than `lastFrameAt` when the throttle drops it. */
  private lastPcmAt = 0
  private tickerId: ReturnType<typeof setInterval> | null = null
  private fallbackHideId: ReturnType<typeof setTimeout> | null = null
  /** Persistent warning text — included in every overlay update until cleared */
  private activeWarning = ''
  private timeoutWarningHideId: ReturnType<typeof setTimeout> | null = null
  /** Streaming live-recognition text — updated with intermediate results during recording and merged into every listening update. */
  private streamingText = ''
  /** Whether streaming live display is on for this recording: when true the bubble is shown from the very start (placeholder) and the window is never resized mid-recording. */
  private streamingActive = false
  private currentState: OverlayVisualState = 'waiting'
  /** Cache of the AI eligibility flag from the last thinking presentation, reused by state re-publishes. */
  private currentThinkingAi = false
  private activeMicSourceHint: MicSourceHint | null = null
  private micSourceHintHideId: ReturnType<typeof setTimeout> | null = null
  private micSourceHintGeneration = 0
  private overlayGeneration = 0
  private activeCardToken = 0
  private failurePayload: (FailureOverlayPayload & { warning?: string }) | null = null
  private answerPayload: AnswerOverlayPayload | null = null
  /** Settles once the native side has handled the show of the latest answer card. */
  private answerPresented: Promise<unknown> = Promise.resolve()
  private askRunActive = false
  /** Pending animated-exit native hide; any presentation cancels it. */
  private deferredHideId: ReturnType<typeof setTimeout> | null = null
  private deferredHideResolve: (() => void) | null = null

  constructor(private readonly getElapsedSec: () => number) { }

  async refreshSettings() {
    this.theme = normalizeWaveTheme(await getSetting('overlayWaveTheme'))
    this.customWave = normalizeCustomWave(await getSetting('overlayWaveCustom'))
    this.showDuration = Boolean(await getSetting('overlayShowDuration'))
    this.animationsEnabled = Boolean(await getSetting('ui.animations'))
    this.readySoundEnabled = Boolean(await getSetting('readySoundEnabled'))
    this.widthPreset = normalizeWidthPreset(await getSetting('overlayWidth'))
  }

  /**
   * The ready-tone context is kept between recordings, but only suspended: a running idle
   * context keeps rendering its audio graph (measured in Chromium 141: about 18.6 ms of CPU
   * per second against 8.5 ms suspended and 7.5 ms with no context at all, roughly 1% of a core
   * for as long as the app runs). Waking it takes a median of about 35 ms (rarely a few hundred).
   *
   * The first context in the WebView process is expensive to create: its constructor is
   * synchronous and measured 61-562 ms in Chromium 141, and the application log shows the first
   * PTT press after launch waiting 687 and 867 ms for it before the overlay appeared. It is
   * therefore created during idle time after startup (`scheduleReadySoundPrewarm`) and kept
   * suspended, so the first press wakes an existing context like every later one.
   */
  private readySoundCtx: AudioContext | null = null
  /**
   * Tail of the chain that serializes every wake, tone and suspend of the context.
   *
   * resume() and suspend() are asynchronous and `state` only changes once they settle, so a
   * tone requested while a suspend is in flight would still see `running` and schedule its
   * oscillator on a context that is about to freeze. Running the transitions one after another
   * also lets a tone reuse the wake-up that `prepareReadySound` already started instead of
   * calling resume() a second time.
   */
  private readySoundChain: Promise<void> = Promise.resolve()
  /** Tones requested or still sounding; the context is suspended only after the last one ends. */
  private readySoundPending = 0
  private readySoundIdleId: ReturnType<typeof setTimeout> | null = null
  private readySoundPrewarmId: ReturnType<typeof setTimeout> | null = null

  /**
   * Create the ready-tone context during idle time after startup.
   *
   * The first AudioContext in the WebView process is constructed synchronously and can take
   * hundreds of milliseconds, which otherwise delays the first PTT press after launch. Any
   * already armed timer is replaced, so repeated settings refreshes leave exactly one pending
   * warm-up. The enabled flag is checked when the timer fires, not when it is scheduled.
   */
  scheduleReadySoundPrewarm() {
    this.clearReadySoundPrewarmTimer()
    this.readySoundPrewarmId = setTimeout(() => {
      this.readySoundPrewarmId = null
      if (!this.readySoundEnabled) return
      if (this.readySoundCtx && this.readySoundCtx.state !== 'closed') return
      const ctx = this.ensureReadySoundCtx()
      if (!ctx) return
      this.enqueueReadySoundStep(() => this.suspendReadySoundCtx(ctx))
    }, READY_SOUND_PREWARM_DELAY_MS)
  }

  /**
   * Wake the ready-tone context at the start of a recording attempt, so that it is already
   * running when `playReadySound` fires once capture is up. Does nothing when the sound is off.
   */
  prepareReadySound() {
    if (!this.readySoundEnabled) return
    const ctx = this.ensureReadySoundCtx()
    if (!ctx) return
    this.clearReadySoundIdleTimer()
    this.readySoundIdleId = setTimeout(() => {
      this.readySoundIdleId = null
      this.enqueueReadySoundStep(() => this.suspendReadySoundCtx(ctx))
    }, READY_SOUND_IDLE_SUSPEND_MS)
    this.enqueueReadySoundStep(() => this.wakeReadySoundCtx(ctx))
  }

  private playReadySound() {
    if (!this.readySoundEnabled) return
    const ctx = this.ensureReadySoundCtx()
    if (!ctx) return
    // A tone is on its way: the context must stay awake until it has ended.
    this.clearReadySoundIdleTimer()
    this.readySoundPending++
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      this.settleReadyTone(ctx)
    }
    this.enqueueReadySoundStep(async () => {
      try {
        await this.wakeReadySoundCtx(ctx)
        this.emitReadyTone(ctx, settle)
      } catch {
        // The chime is cosmetic and must never disturb recording. Release the tone so the
        // pending count cannot leak and keep the context awake for good.
        settle()
      }
    })
  }

  /** Reuse the context unless it is missing or closed; null when the WebView cannot create one. */
  private ensureReadySoundCtx(): AudioContext | null {
    if (this.readySoundCtx && this.readySoundCtx.state !== 'closed') return this.readySoundCtx
    try {
      this.readySoundCtx = new AudioContext()
    } catch {
      // No AudioContext (jsdom, unsupported WebView): the recorder works fine without the chime.
      this.readySoundCtx = null
    }
    return this.readySoundCtx
  }

  /**
   * Run one context transition after all earlier ones have settled. A failed step is swallowed
   * so that it can never block the next one: each step reads the context's actual state again.
   */
  private enqueueReadySoundStep(step: () => Promise<void>) {
    this.readySoundChain = this.readySoundChain.then(step).catch(() => { /* ignore */ })
  }

  private async wakeReadySoundCtx(ctx: AudioContext) {
    // A fresh AudioContext (browser autoplay/save-power policies), or one suspended after the
    // previous tone, is in the suspended state. resume() is asynchronous: calling start()
    // without waiting for it can silently drop or delay the oscillator — this is the root
    // cause of "no ready tone on the first hands-free press, and none on a later one either".
    if (ctx.state === 'suspended') await ctx.resume()
  }

  private async suspendReadySoundCtx(ctx: AudioContext) {
    if (ctx.state === 'running') await ctx.suspend()
  }

  private settleReadyTone(ctx: AudioContext) {
    if (--this.readySoundPending > 0) return
    this.enqueueReadySoundStep(() => this.suspendReadySoundCtx(ctx))
  }

  private clearReadySoundIdleTimer() {
    if (this.readySoundIdleId) {
      clearTimeout(this.readySoundIdleId)
      this.readySoundIdleId = null
    }
  }

  private clearReadySoundPrewarmTimer() {
    if (this.readySoundPrewarmId) {
      clearTimeout(this.readySoundPrewarmId)
      this.readySoundPrewarmId = null
    }
  }

  private emitReadyTone(ctx: AudioContext, onEnded: () => void) {
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.frequency.value = 880
    osc.type = 'sine'
    gain.gain.setValueAtTime(0.2, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.15)
    osc.onended = onEnded
    osc.start(ctx.currentTime)
    osc.stop(ctx.currentTime + 0.15)
  }

  getCommonPayload(): OverlayCommonPayload {
    const cfg = OVERLAY_WIDTH_PRESETS[this.widthPreset]
    return {
      theme: this.theme,
      customWave: this.customWave,
      showDuration: this.showDuration,
      animationsEnabled: this.animationsEnabled,
      baseWidth: OVERLAY_WINDOW_WIDTH,
      recordingWidth: cfg.pillWidth,
      barCount: cfg.barCount,
      // Sent on every call: the overlay window may be created for the first time after a
      // locale switch, so there is no "send once" moment.
      locale: getLocale(),
    }
  }

  getBarCount(): number {
    return OVERLAY_WIDTH_PRESETS[this.widthPreset].barCount
  }

  showSubtitles(payload: SubtitleOverlayPayload): Promise<number> {
    // A subtitle presentation keeps the window on screen; it must win over a pending exit.
    this.cancelDeferredHide()
    return bridge.presentOverlay({ state: 'subtitles', ...payload, locale: getLocale() })
  }

  updateSubtitles(payload: SubtitleOverlayPayload): Promise<void> {
    return bridge.updateOverlay({ state: 'subtitles', ...payload, locale: getLocale() })
  }

  hideSubtitles(): Promise<void> {
    return bridge.hideOverlay()
  }

  private setEscapeMode(mode: bridge.EscapeActionMode, token = 0) {
    void bridge.setEscapeActionMode(mode, token).catch(() => { /* A missing native hook does not affect the overlay */ })
  }

  private getMicSourceHintPayload() {
    return this.activeMicSourceHint
      ? {
        micSourceMode: this.activeMicSourceHint.mode,
        micSourceLabel: this.activeMicSourceHint.label,
      }
      : {
        micSourceMode: null,
        micSourceLabel: '',
      }
  }

  private getHintRowPayload() {
    return {
      ...this.getMicSourceHintPayload(),
      askRun: this.askRunActive,
    }
  }

  private clearMicSourceHint() {
    this.micSourceHintGeneration++
    if (this.micSourceHintHideId) {
      clearTimeout(this.micSourceHintHideId)
      this.micSourceHintHideId = null
    }
    this.activeMicSourceHint = null
  }

  /**
   * Cancel a pending animated exit.
   *
   * A presentation keeps the window on screen, so its exit never reaches the native hide and the
   * old promise resolves here. A superseding `hide()` passes `resolveNow = false`, takes the
   * resolver and settles it after its own native hide instead.
   */
  private cancelDeferredHide(resolveNow = true): (() => void) | null {
    if (this.deferredHideId) {
      clearTimeout(this.deferredHideId)
      this.deferredHideId = null
    }
    const resolve = this.deferredHideResolve
    this.deferredHideResolve = null
    if (resolveNow) resolve?.()
    return resolve
  }

  private beginPresentation(state: OverlayVisualState) {
    this.cancelDeferredHide()
    this.overlayGeneration++
    this.currentState = state
    this.currentThinkingAi = false
    this.activeCardToken = 0
    this.failurePayload = null
    this.answerPayload = null
    this.askRunActive = false
    this.clearFallbackHideTimer()
    this.clearMicSourceHint()
    return this.overlayGeneration
  }

  /** Briefly confirm the actual input route after a successful microphone open. */
  showMicSourceHint(hint: MicSourceHint) {
    this.clearMicSourceHint()
    this.activeMicSourceHint = hint
    const generation = this.micSourceHintGeneration

    this.publishLiveListening({}, this.currentState)

    this.micSourceHintHideId = setTimeout(() => {
      if (generation !== this.micSourceHintGeneration) return
      this.micSourceHintHideId = null
      this.activeMicSourceHint = null
      this.publishLiveListening({}, this.currentState)
    }, MIC_SOURCE_HINT_DURATION_MS)
  }

  /** Text is about to enter the irreversible system-paste stage; turn off the global Esc cancel first so a "canceled" notice cannot be followed by a completed paste. */
  async disableEscapeAction(): Promise<void> {
    try {
      await bridge.setEscapeActionMode('off', 0)
    } catch { /* A missing native hook does not affect text insertion */ }
  }

  showWaiting(options: { ask?: boolean } = {}) {
    // A recording attempt begins: wake the ready-tone context now so the tone is not delayed.
    this.prepareReadySound()
    this.beginPresentation('waiting')
    this.askRunActive = options.ask === true
    this.setEscapeMode('off', 0)
    this.clearFallbackHideTimer()
    void bridge.presentOverlay({
      state: 'waiting',
      elapsedSec: 0,
      ...this.getHintRowPayload(),
      ...this.getCommonPayload(),
    })
  }

  startListeningTicker(token = 0) {
    this.currentState = 'listening'
    this.stopListeningTicker()
    // Only a real recording run enables the global Esc; token=0 previews such as PTT Lab must never swallow system keys.
    this.setEscapeMode(token > 0 ? 'cancel_recording' : 'off', token)
    this.playReadySound()
    // Publish listening immediately once capture has started successfully; do not keep
    // waiting artificially for the ticker's first 33 ms. PCM still drives the real
    // waveform through pushListeningBars afterwards.
    this.pushListeningBars(undefined, true)
    // While PCM frames keep arriving, pushListeningBars already publishes every 33 ms with the
    // waveform, timer, streaming text and warnings attached, so the ticker yields. It fills in
    // only after 33 ms without frames (stalled capture, no first frame yet, PTT Lab). The two
    // sources used to run independently, giving ~60 updates per second for a 30 fps picture.
    // The yield decision uses frame arrival time, not the last publish: a fixed-phase ticker
    // that yielded on the last publish alone would win every slot and starve the bars.
    this.tickerId = setInterval(() => {
      if (Date.now() - this.lastPcmAt < 33) return
      this.publishLiveListening()
    }, 33)
  }

  /** Set whether streaming live display is on for this recording (called at recording start). When on, the bubble shows a placeholder from the very beginning. */
  setStreamingActive(on: boolean) {
    this.streamingActive = on
  }

  /** Update the streaming live-recognition text. The next listening heartbeat (33 ms) carries
   *  it to the overlay for rendering. An empty string clears the bubble. */
  setStreamingText(text: string) {
    this.streamingText = text || ''
  }

  /** Clear the streaming text and the active flag (called on recording stop/reset). */
  resetStreamingText() {
    this.streamingText = ''
    this.streamingActive = false
  }

  stopListeningTicker() {
    if (this.tickerId) {
      clearInterval(this.tickerId)
      this.tickerId = null
    }
  }

  pushListeningBars(bars?: number[], force = false) {
    const now = Date.now()
    if (bars) this.lastPcmAt = now
    if (!force && now - this.lastFrameAt < 33) return
    this.lastFrameAt = now
    this.publishLiveListening({ bars })
  }

  /** Publish one incremental listening update with the current warnings, streaming text
   *  and mic-source hint attached. `extra` carries per-call fields such as PCM `bars`. */
  private publishLiveListening(extra: Record<string, unknown> = {}, state: OverlayVisualState = 'listening') {
    void bridge.updateOverlay({
      state,
      ...(state === 'thinking' && this.currentThinkingAi ? { thinkingAi: true } : {}),
      ...extra,
      elapsedSec: clampSec(this.getElapsedSec()),
      ...(this.activeWarning ? { warning: this.activeWarning } : {}),
      ...(this.streamingActive ? { streaming: true } : {}),
      ...(this.streamingText ? { streamingText: this.streamingText } : {}),
      ...this.getHintRowPayload(),
      ...this.getCommonPayload(),
    })
  }

  /** Publish a transient listening warning line (text plus its tone) without touching
   *  the persistent warning state. */
  private publishListeningWarning(text: string, tone: 'warn' | 'error') {
    void bridge.updateOverlay({
      state: 'listening',
      warning: text,
      warningTone: tone,
      elapsedSec: clampSec(this.getElapsedSec()),
      ...this.getHintRowPayload(),
      ...this.getCommonPayload(),
    })
  }

  /**
   * @param options.ai Whether this run is set up to use AI, based on the eligibility frozen when
   *   it started (AI on and the recording at or above the start-time minimum), not the live
   *   toggle: a recording shorter than the minimum keeps the plain "Processing" label. This
   *   reflects the run's setup, not a guarantee that a separate AI call happens. Built-in ASR
   *   cleanup (Qwen Omni) counts as AI processing even inside recognition; a server-managed run
   *   whose server reports no AI capability keeps the plain "Processing" label.
   */
  showThinking(elapsedSec: number, token = 0, options: { ai?: boolean } = {}) {
    this.currentState = 'thinking'
    this.currentThinkingAi = options.ai === true
    // PTT Lab reuses the thinking animation but has no real recording run; token=0 only displays and never swallows the global Esc.
    this.setEscapeMode(token > 0 ? 'cancel_processing' : 'off', token)
    void bridge.updateOverlay({
      state: 'thinking',
      ...(options.ai && { thinkingAi: true }),
      elapsedSec: clampSec(elapsedSec),
      ...this.getHintRowPayload(),
      ...this.getCommonPayload(),
    })
  }

  /** Shows that AI is translating the selection. Nothing was recorded, so the window is still
   *  hidden and the processing state has to be presented, not updated. */
  showTranslating(token: number) {
    this.beginPresentation('thinking')
    this.currentThinkingAi = true
    this.setEscapeMode('cancel_processing', token)
    void bridge.presentOverlay({
      state: 'thinking',
      thinkingAi: true,
      elapsedSec: 0,
      ...this.getHintRowPayload(),
      ...this.getCommonPayload(),
    })
  }

  /**
   * Notice that the single-recording limit is coming up. **It flashes once and goes away**;
   * afterwards the countdown in the timer area keeps telling how much time is left.
   *
   * This line used to stay visible until the end of the recording, and combined with the
   * Overlay rule "a warning hides the timer" it left the final minute showing only
   * "single recording max 300 s" — neither how long the user had been recording nor how
   * much time remained.
   */
  showTimeoutWarning() {
    const text = t('overlay.warnMaxDuration', { limit: formatRecordingLimit() })
    this.activeWarning = text
    this.publishListeningWarning(text, 'warn')

    if (this.timeoutWarningHideId) clearTimeout(this.timeoutWarningHideId)
    this.timeoutWarningHideId = setTimeout(() => {
      this.timeoutWarningHideId = null
      // If a higher-priority warning (e.g. muted microphone) replaced it meanwhile, do not reclaim it.
      if (this.activeWarning !== text) return
      this.activeWarning = ''
      // The recording warning must not switch a later presentation back to listening.
      if (this.currentState === 'listening') {
        this.publishListeningWarning('', 'warn')
      }
    }, 4000)
  }

  /** Show the low-volume warning on the overlay (sound present but quiet: "move closer to the mic", amber). */
  showLowVolumeWarning() {
    if (this.activeWarning) return
    this.publishListeningWarning(t('overlay.warnLowVolume'), 'warn')
  }

  /** Show the no-signal warning; a confirmed virtual ROOT endpoint gets its specific guidance. */
  showNoSignalWarning(options: { virtualMic?: boolean } = {}) {
    if (this.activeWarning) return
    this.publishListeningWarning(t(options.virtualMic ? 'overlay.warnNoSignalVirtual' : 'overlay.warnNoSignal'), 'error')
  }

  /** Show the "mic is muted" high-alert (confirmed mute at the system level: red high-alert). */
  showMicMutedAlert() {
    if (this.activeWarning) return
    this.publishListeningWarning(t('overlay.warnMicMuted'), 'error')
  }

  /** Clear transient warnings (low volume etc.) — does NOT clear timeout warning */
  clearWarning() {
    if (this.activeWarning) return
    this.publishListeningWarning('', 'warn')
  }

  /**
   * Whether a persistent (sticky) warning is currently blocking transient warnings
   * from showing or clearing. Useful when investigating "the low-volume hint never
   * disappears / never appears" symptoms: they are usually being blocked by it.
   */
  hasStickyWarning() {
    return !!this.activeWarning
  }

  /** Reset all warnings including persistent ones (called on recording stop/reset) */
  resetWarnings() {
    if (this.timeoutWarningHideId) {
      clearTimeout(this.timeoutWarningHideId)
      this.timeoutWarningHideId = null
    }
    this.activeWarning = ''
  }

  showFallback(text: string, reason: string, token = 0, warning?: string) {
    const generation = this.beginPresentation('fallback')
    this.activeCardToken = token
    console.log('[OverlayService] showFallback called, text:', text.slice(0, 30), 'reason:', reason)
    // A PTT Lab card has no Orchestrator generation when token is zero, so it must not enable a global Esc action with no consumer.
    this.setEscapeMode(token > 0 ? 'dismiss_fallback' : 'off', token)
    void bridge.presentOverlay({
      state: 'fallback',
      fallbackText: text,
      fallbackReason: reason,
      cardToken: token,
      warning: warning ?? '',
      ...this.getCommonPayload(),
    })
    this.fallbackHideId = setTimeout(() => {
      if (generation !== this.overlayGeneration || this.currentState !== 'fallback') return
      console.log('[OverlayService] fallback auto-hide timer fired')
      this.hide()
    }, 10000)
  }

  private presentAnswer(payload: Omit<AnswerOverlayPayload, 'state'>) {
    const { cardToken } = payload
    this.beginPresentation('answer')
    this.activeCardToken = cardToken
    this.answerPayload = { state: 'answer', ...payload }
    this.setEscapeMode(cardToken > 0 ? 'dismiss_fallback' : 'off', cardToken)
    this.answerPresented = bridge.presentOverlay({
      ...this.answerPayload,
      ...this.getCommonPayload(),
    })
  }

  showAnswerPending(token: number, question: string) {
    this.presentAnswer({ cardToken: token, answerPhase: 'pending', answerQuestion: question })
  }

  private settlePendingAnswer(
    token: number,
    patch: Pick<AnswerOverlayPayload, 'answerPhase'> & Partial<Pick<AnswerOverlayPayload, 'answerText' | 'answerErrorTitle' | 'answerErrorDetail'>>,
  ): boolean {
    const current = this.answerPayload
    if (
      this.currentState !== 'answer'
      || this.activeCardToken !== token
      || !current
      || current.answerPhase !== 'pending'
    ) return false

    this.answerPayload = { ...current, ...patch }
    this.setEscapeMode(token > 0 ? 'dismiss_fallback' : 'off', token)
    const update = { ...this.answerPayload, ...this.getCommonPayload() }
    // The native commands run in parallel, and an update that overtakes the show is refused: its
    // card is not there yet. An outcome that comes at once, such as a missing AI provider, would
    // then leave the card pending for good. The native token check refuses an outdated update.
    void this.answerPresented.then(() => bridge.updateOverlay(update))
    return true
  }

  showAnswer(token: number, text: string): boolean {
    return this.settlePendingAnswer(token, {
      answerPhase: 'ready',
      answerText: text,
    })
  }

  showAnswerError(token: number, title: string, detail: string): boolean {
    return this.settlePendingAnswer(token, {
      answerPhase: 'error',
      answerErrorTitle: title,
      answerErrorDetail: detail,
    })
  }

  /** Shows the result of a command for selected text that cannot replace the selection. The result
   *  is already there, so this card has no pending phase. */
  showSelectionResult(token: number, command: string, text: string) {
    this.presentAnswer({
      cardToken: token,
      answerPhase: 'ready',
      answerQuestion: command,
      answerKind: 'selection',
      answerText: text,
    })
  }

  /** Shows the translation of a selection that cannot be replaced. */
  showTranslation(token: number, original: string, translation: string) {
    this.presentAnswer({
      cardToken: token,
      answerPhase: 'ready',
      answerQuestion: original,
      answerKind: 'translation',
      answerText: translation,
    })
  }

  showFailure(payload: Omit<FailureOverlayPayload, 'state'> & { warning?: string }) {
    const generation = this.beginPresentation('failure')
    this.activeCardToken = payload.cardToken
    this.failurePayload = { state: 'failure', ...payload, warning: payload.warning ?? '' }
    this.setEscapeMode(payload.cardToken > 0 ? 'dismiss_fallback' : 'off', payload.cardToken)
    void bridge.presentOverlay({
      ...this.failurePayload,
      ...this.getCommonPayload(),
    })
    this.fallbackHideId = setTimeout(() => {
      if (generation !== this.overlayGeneration || this.activeCardToken !== payload.cardToken) return
      this.hide()
    }, 5000)
  }

  /** Shows the failure card of a run before it is known whether its recording can be retried;
   *  `updateFailureRecovery` completes the card. */
  showFailureCard(token: number, title: string, detail: string, warning?: string) {
    this.showFailure({
      failureTitle: title,
      failureDetail: detail,
      failureRecovery: 'unknown',
      cardToken: token,
      warning,
    })
  }

  updateFailureRecovery(recovery: FailureRecovery, token: number) {
    if (
      this.currentState !== 'failure'
      || this.activeCardToken !== token
      || !this.failurePayload
    ) return

    this.failurePayload = { ...this.failurePayload, failureRecovery: recovery }
    void bridge.updateOverlay({
      ...this.failurePayload,
      ...this.getCommonPayload(),
    })
  }

  /** Token of the dismissible card on screen; 0 when there is none. */
  get cardToken(): number {
    return this.activeCardToken
  }

  /** Hides the card with this token and returns true. A token of a card that was already replaced
   *  or hidden is rejected, so a queued dismissal cannot close a newer card. */
  dismissCard(token: number): boolean {
    if (token === 0 || this.activeCardToken !== token) return false
    this.hide()
    return true
  }

  clearFallbackHideTimer() {
    if (this.fallbackHideId) {
      clearTimeout(this.fallbackHideId)
      this.fallbackHideId = null
    }
  }

  /**
   * Hide the overlay.
   *
   * With interface animations on, hiding from processing or a notice first publishes an exit
   * update and keeps the window up for `OVERLAY_EXIT_HIDE_DELAY_MS` so the page can play the
   * closing animation. Every other hide is immediate. Any presentation (including subtitles)
   * cancels a pending exit; a second hide while it is pending hides at once. Updates do not
   * cancel it: a stray update after `hide()` must not keep the overlay on screen. The returned
   * promise resolves only after the native hide.
   */
  hide(options: { animate?: boolean } = {}) {
    const stateBefore = this.currentState
    const thinkingAiBefore = this.currentThinkingAi
    const askRunBefore = this.askRunActive
    const hadPendingExit = this.deferredHideId !== null
    const supersededHideResolve = this.cancelDeferredHide(false)

    this.overlayGeneration++
    this.currentState = 'waiting'
    this.currentThinkingAi = false
    this.activeCardToken = 0
    this.failurePayload = null
    this.answerPayload = null
    this.askRunActive = false
    this.clearMicSourceHint()
    this.clearFallbackHideTimer()
    this.setEscapeMode('off', 0)

    const animateExit = options.animate !== false
      && !hadPendingExit
      && this.animationsEnabled
      && (stateBefore === 'thinking' || stateBefore === 'toast' || stateBefore === 'error')
    if (!animateExit) {
      const nativeHide = bridge.hideOverlay()
      // A hide that superseded a pending exit must not resolve the earlier caller before the
      // native hide it now shares has settled.
      if (supersededHideResolve) void nativeHide.finally(() => supersededHideResolve())
      return nativeHide
    }

    // Keep the state (and the thinking flag) in the exit update: a stateless payload would let
    // the native layout shrink an expanded window mid-show, and a replay would lose the state.
    // Toast and error text stay on the page because the fields are omitted.
    void bridge.updateOverlay({
      state: stateBefore,
      ...(stateBefore === 'thinking' && thinkingAiBefore ? { thinkingAi: true } : {}),
      ...(askRunBefore ? { askRun: true } : {}),
      exit: true,
      ...this.getCommonPayload(),
    }).catch(() => { /* The native hide below still closes the window */ })

    return new Promise<void>((resolve) => {
      this.deferredHideResolve = resolve
      this.deferredHideId = setTimeout(() => {
        this.deferredHideId = null
        const finish = this.deferredHideResolve
        this.deferredHideResolve = null
        void bridge.hideOverlay().finally(() => finish?.())
      }, OVERLAY_EXIT_HIDE_DELAY_MS)
    })
  }

  /** Present a short-lived toast card and auto-hide it after `durationMs`.
   *  Only the presentation that scheduled the timer may hide the overlay. */
  private showToast(text: string, tone: 'info' | 'warn', durationMs: number) {
    const generation = this.beginPresentation('toast')
    this.setEscapeMode('off', 0)
    void bridge.presentOverlay({
      state: 'toast',
      toastText: text,
      toastTone: tone,
      ...this.getCommonPayload(),
    })
    this.fallbackHideId = setTimeout(() => {
      if (generation === this.overlayGeneration) this.hide()
    }, durationMs)
  }

  /**
   * Confirm a setting that a shortcut has changed. An answer card (Ask AI or a selection result)
   * stays instead: the user may still be waiting for the answer or reading it, and with History
   * off the answer is stored nowhere else.
   */
  private showSettingToast(text: string, durationMs: number) {
    if (this.currentState === 'answer') return
    this.showToast(text, 'info', durationMs)
  }

  /** Briefly show the current text-polishing mode after its shortcut is pressed, then hide the overlay
   *  after about 1.6 seconds; with AI processing off, say so and keep the toast up for 2.4 seconds. */
  showPresetSwitched(name: string, aiEnabled: boolean) {
    if (aiEnabled) {
      this.showSettingToast(t('overlay.toastPresetSwitched', { name }), 1600)
    } else {
      this.showSettingToast(t('overlay.toastPresetSwitchedAiOff', { name }), 2400)
    }
  }

  /** Lightweight confirmation for the global AI-cleanup shortcut; it does not interrupt active recording. */
  showAiCleanupToggled(enabled: boolean) {
    this.showSettingToast(t(enabled ? 'overlay.toastAiCleanupOn' : 'overlay.toastAiCleanupOff'), 1400)
  }

  /**
   * Explain a failed AI cleanup once the fallback text has actually been inserted, or once a
   * command for selected text has left the selection as it was.
   *
   * The toast carries the reason (no response, provider error, empty response, incomplete
   * profile) because the inserted fallback text alone cannot tell the user whether the AI
   * stage ran at all. `warningLabel` is a short, already translated second fact for the same
   * single-line toast (e.g. the dictionary was dropped).
   */
  showAiCleanupFailed(reason: AiFailureReason, textWithoutAi: TextWithoutAi, warningLabel?: string) {
    addRuntimeEvent('warn', 'recorder', 'Showing AI cleanup failure toast', { reason })
    const baseLabel = t(AI_CLEANUP_FAILURE_TOAST_KEYS[textWithoutAi][reason])
    this.showToast(withWarningLabel(baseLabel, warningLabel), 'warn', 4000)
  }

  /** Explain once that the server provides no AI processing. `warningLabel` is the same as in
   *  showAiCleanupFailed. */
  showServerAiUnavailable(textWithoutAi: TextWithoutAi, warningLabel?: string) {
    addRuntimeEvent('warn', 'recorder', 'Showing server AI unavailable toast')
    const baseLabel = t(textWithoutAi === 'raw_text'
      ? 'overlay.toastServerAiUnavailable'
      : 'overlay.toastServerAiSelectionUnchanged')
    this.showToast(withWarningLabel(baseLabel, warningLabel), 'warn', 4000)
  }

  /** Say that a voice command or a translation left the selected text as it was, when no more
   *  specific notice is due. `warningLabel` is the same as in showAiCleanupFailed. */
  showSelectionUnchanged(warningLabel?: string) {
    addRuntimeEvent('warn', 'recorder', 'Showing selection unchanged toast')
    const baseLabel = t('overlay.toastSelectionUnchanged')
    this.showToast(withWarningLabel(baseLabel, warningLabel), 'warn', 4000)
  }

  /** Say why the translate shortcut did nothing with the selection. */
  showTranslateNotice(reason: 'no_selection' | 'selection_too_long') {
    addRuntimeEvent('warn', 'recorder', 'Showing translate notice', { reason })
    const text = reason === 'no_selection'
      ? t('overlay.toastTranslateNoSelection')
      : t('overlay.toastTranslateTooLong', { limit: SELECTED_TEXT_LIMIT })
    this.showToast(text, 'warn', 4000)
  }

  /**
   * Show the empty-recognition (no valid sound detected) notice.
   *
   * The caller supplies cause context through `diagnostic`. Logging intentionally lives here
   * rather than at each call site because this is one of the easiest notices in the application
   * to misinterpret: the actual cause may be silence, exhausted provider quota, an early server
   * disconnect, or failed text post-processing, while the user sees the same notice. Keeping the
   * log at this single exit point ensures every display of the notice has a corresponding log
   * entry, including if another call site is added later.
   *
   * `warningLabel` is a short, already translated second fact for the same toast (e.g. the
   * dictionary was dropped); the toast is single-line, so both facts must stay short.
   */
  showNoSpeech(diagnostic?: Record<string, unknown>, warningLabel?: string) {
    addRuntimeEvent('warn', 'recorder', 'Showing no-speech warning', diagnostic ?? {})
    const baseLabel = t('overlay.toastNoSpeech')
    this.showToast(withWarningLabel(baseLabel, warningLabel), 'warn', 1500)
  }

  /** Keep the native 56px toast short; recovery cards and History carry the full notice. */
  showAsrWarning() {
    this.showToast(t('asr.deepgramKeytermLimitToast'), 'warn', 5000)
  }

  /** Brief confirmation after the user cancels processing. */
  showCanceled() {
    this.showToast(t('overlay.toastCanceled'), 'info', 900)
  }

  /** Show an error message and hide it after a few seconds. */
  showError(message: string) {
    const generation = this.beginPresentation('error')
    this.setEscapeMode('off', 0)
    void bridge.presentOverlay({
      state: 'error',
      errorMessage: message,
      ...this.getCommonPayload(),
    })
    this.fallbackHideId = setTimeout(() => {
      if (generation === this.overlayGeneration) this.hide()
    }, 4000)
  }

  dispose() {
    this.clearReadySoundPrewarmTimer()
    this.stopListeningTicker()
    this.resetStreamingText()
    // Teardown must not wait for an exit animation.
    this.hide({ animate: false })
  }
}
