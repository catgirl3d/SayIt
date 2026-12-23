export type RecorderState = 'idle' | 'recording' | 'processing'
import { t } from '@/i18n'
import type { CustomWaveColors, OverlayWaveTheme } from '@/lib/overlayWaveColors'

/** Caption data the subtitle session hands to the overlay; transport shape (state, locale) belongs to OverlayService. */
export interface SubtitleOverlayPayload {
  subtitleText: string
  subtitleLiveText?: string
  subtitleLiveRecognition?: boolean
  subtitleStatus: string
  subtitleError: string
  /** Marks the caption itself (e.g. an original shown untranslated); rendered in the status line, empty hides it. */
  subtitleNotice: string
  /** Recognized original shown above the translation in dual-subtitle mode; empty in the single-caption layout. */
  subtitleSource: string
}

export type { CustomWaveColors, OverlayWaveTheme }

export type FailureRecovery = 'unknown' | 'history' | 'none'

export interface FailureOverlayPayload {
  state: 'failure'
  failureTitle: string
  failureDetail: string
  failureRecovery: FailureRecovery
  cardToken: number
}

/** `fallbackReason` of a transcript card shown because too much text was selected. The overlay
 *  gives this reason its own hint; every other reason gets the general one. */
export const SELECTION_TOO_LONG_REASON = 'selection_too_long'

export type AnswerCardPhase = 'pending' | 'ready' | 'error'

export type AnswerCardKind = 'ask' | 'selection' | 'translation'

export interface AnswerOverlayPayload {
  state: 'answer'
  cardToken: number
  answerPhase: AnswerCardPhase
  answerQuestion: string
  answerKind?: AnswerCardKind
  answerText?: string
  answerErrorTitle?: string
  answerErrorDetail?: string
}

export const OVERLAY_WIDTH_PRESET_VALUES = ['short', 'medium', 'long'] as const

export type OverlayWidthPreset = (typeof OVERLAY_WIDTH_PRESET_VALUES)[number]

export interface OverlayWidthConfig {
  barCount: number
  pillWidth: number
}

export const OVERLAY_WIDTH_PRESETS: Record<OverlayWidthPreset, OverlayWidthConfig> = {
  short: { barCount: 12, pillWidth: 192 },
  medium: { barCount: 18, pillWidth: 272 },
  long: { barCount: 24, pillWidth: 352 },
}

export function isOverlayWidthPreset(value: unknown): value is OverlayWidthPreset {
  return typeof value === 'string' && OVERLAY_WIDTH_PRESET_VALUES.includes(value as OverlayWidthPreset)
}

export interface OverlayCommonPayload {
  theme: OverlayWaveTheme
  /**
   * Custom wave colors. Sent whatever the active theme is, so every payload built by `getCommonPayload()`
   * is self-contained: the native side replaces the latest overlay payload as a whole and re-emits it
   * (`emit_latest` in window/mod.rs, e.g. after the overlay webview is recreated), so a re-emit must not
   * depend on a field that only an earlier payload carried. Subtitle payloads skip `getCommonPayload()`
   * and carry no theme; they draw no theme colors. It is three short strings, so the cost is negligible.
   */
  customWave: CustomWaveColors
  showDuration: boolean
  /**
   * Whether interface animations are enabled. Required because the overlay is a separate React
   * root and cannot read the main window's state; every common payload carries it. Subtitle
   * payloads are a separate shape and do not use the animated pill.
   */
  animationsEnabled: boolean
  /** Fixed width of the transparent overlay window; the visible pill is narrower. */
  baseWidth?: number
  /**
   * Visible width cap for the recording pill: the preset pill width. Applied only while
   * recording (waiting or listening); notices use the frame.
   */
  recordingWidth?: number
  barCount?: number
  /**
   * UI language, sent with every overlay update.
   *
   * The overlay is a **separate React root** and cannot read the main window's in-memory state.
   * It must also appear the moment the shortcut is pressed, so it cannot wait for an async
   * initialization just to read one setting (creating the overlay is fragile as it is). It
   * therefore reuses this existing channel: the payload is opaque JSON on the Rust side, so one
   * more field costs nothing.
   */
  locale?: string
}

export interface PTTEventPayload {
  source?: string
  keycode?: number
  rawcode?: number
  altKey?: boolean
  ctrlKey?: boolean
  shiftKey?: boolean
  reason?: string
  pttSetting?: string
  timestamp?: number
}

/** The key event that asked for a recording start, for the start-timing record. */
export interface StartTrigger {
  source: 'ptt' | 'hands_free' | 'ask'
  /** When the key event happened, in epoch milliseconds, as reported by the keyboard hook. */
  keyTimestampMs?: number
  /** performance.now() when the event reached this listener. */
  receivedAtPerf: number
  /** Date.now() when the event reached this listener; comparable with `keyTimestampMs`. */
  receivedAtMs: number
}

/**
 * Longest single recording, in seconds. At the limit the recording ends by itself and goes on to
 * recognition.
 *
 * ⚠️ Must match HARD_RELEASE_AFTER_SECS in `keyboard/mod.rs` on the Rust side: the watchdog there
 * releases a held push-to-talk key, and dictationHotkeys.ts stops a hands-free or Ask AI recording.
 */
export const MAX_RECORDING_SEC = 300

/**
 * Normalizes the `aiMinDurationSec` setting: non-negative and capped by the recording
 * limit. Does not round; the settings card rounds on input.
 */
export function normalizeAiMinDurationSec(value: unknown): number {
  return Math.max(0, Math.min(MAX_RECORDING_SEC, Number(value) || 0))
}

/** This many seconds before the limit the timer switches to a countdown, as a reminder. */
export const RECORDING_COUNTDOWN_SEC = 60

/** The limit in words, such as "5 min". All UI copy uses it, so changing the limit cannot leave an
 *  old number in the text. */
export function formatRecordingLimit(): string {
  if (MAX_RECORDING_SEC < 60) return t('duration.seconds', { count: MAX_RECORDING_SEC })
  const minutes = Math.floor(MAX_RECORDING_SEC / 60)
  const seconds = MAX_RECORDING_SEC % 60
  return seconds === 0
    ? t('duration.minutes', { count: minutes })
    : t('duration.minutesSeconds', { minutes, seconds })
}

/**
 * What the timer on the overlay shows.
 *
 * In the last minute the elapsed time gives way to the remaining time: the recording ends by
 * itself at the limit, so that is what the user needs to know. The text stays compact
 * (`47s left`), because the width of the pill is fixed by the number of wave bars and a longer
 * text would be cut off.
 */
export function formatRecordingTimer(elapsedSec: number): {
  text: string
  countdown: boolean
  remainingSec: number
} {
  const elapsed = Math.max(0, Math.floor(elapsedSec || 0))
  const remainingSec = Math.max(0, MAX_RECORDING_SEC - elapsed)
  const countdown = remainingSec <= RECORDING_COUNTDOWN_SEC
  return {
    text: countdown ? t('recording.remainingSeconds', { seconds: remainingSec }) : `${elapsed}s`,
    countdown,
    remainingSec,
  }
}
