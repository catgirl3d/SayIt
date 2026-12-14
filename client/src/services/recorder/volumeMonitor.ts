import { judgeOsMicMute, type MicLevel } from './helpers'

export const VOLUME_REWARN_MS = 5000
/** About 0.5 s @16 kHz of continuous normal-level audio means the sound is back and clears the warning.
 *  This hysteresis keeps a short sound from clearing the warning instantly and making it flicker. */
export const VOLUME_CLEAR_VOICED_SAMPLES = 8000
/** About 300 ms @16 kHz: a pause inside one sentence must not reset the clear progress. Without this
 *  tolerance, natural pauses reset the progress again and again, so even normal speech never accumulates
 *  the continuous 0.5 s and the warning never clears. */
export const VOLUME_VOICED_GAP_TOLERANCE_SAMPLES = 4800
/** 2 s @16 kHz before the first warning, when no speech was heard yet in this run. */
export const VOLUME_FIRST_WARNING_SAMPLES = 32000
/** 5 s @16 kHz before the first warning after the user has already spoken. */
export const VOLUME_FIRST_WARNING_AFTER_VOICE_SAMPLES = 80000

export type VolumeWarning = 'none' | 'muted' | 'low'

/**
 * Two-level volume warning state machine plus the "system reports the endpoint muted" clue.
 *
 * Levels:
 *  - muted : the PCM frame is entirely zeros -> no input at all ("no sound detected")
 *  - low   : input exists but RMS is low -> far from the microphone / speaking softly
 *  - voiced: normal level; about 0.5 s of continuous normal-level audio is treated as recovery
 *            and clears the warning
 *
 * Accuracy constraint: "no sound detected" is shown only when no normal speech was heard
 * since the recording started AND every sample of this quiet stretch was zero. Any non-zero
 * input marks the run as "signal was seen", so it can only produce the softer "move closer
 * to the microphone" hint. This also keeps a natural thinking pause after speech from being
 * reported as a broken device.
 *
 * The system mute flag is only a clue, never the verdict: IAudioEndpointVolume::GetMute
 * reflects the endpoint's mute *setting*, not whether the capture stream is actually cut.
 * Measured in practice: a Plantronics Blackwire 5220 USB headset (its hardware/software mute
 * stays in sync with the Windows endpoint flag) stays at GetMute=true while getUserMedia keeps
 * receiving audio at a normal level. Trusting the flag would pop the red "microphone is muted"
 * high-alert on every hotkey press, only for it to clear by itself after ~0.5 s of speech. The
 * clue is confirmed only when all-zero PCM accumulates to the threshold, and it is dropped
 * permanently as soon as any non-zero sample arrives.
 */
export interface VolumeState {
  /** Samples with muted or low level in the current quiet stretch. */
  consecutiveSilentSamples: number
  /** Non-voiced samples, used to measure the gap between voiced candidates. */
  consecutiveNonVoicedSamples: number
  /** Normal-level samples accumulated toward clearing a warning. */
  consecutiveVoicedSamples: number
  /** True once this quiet stretch saw any non-zero sample: "no signal" is then impossible. */
  quietRunSawSignal: boolean
  /** Warning currently shown on the overlay. */
  currentWarning: VolumeWarning
  /** Whether normal speech was heard at least once in this run. */
  hasDetectedVoice: boolean
  /** Time of the last volume warning, for re-warning throttling. */
  lastWarningAt: number
  /** System mute flag confirmed by all-zero audio; suppresses lower-priority warnings. */
  systemMuteConfirmed: boolean
  /** The system reported a muted endpoint, but audio has not confirmed it yet. */
  systemMutePending: boolean
  /** All-zero samples accumulated while the mute clue is pending; confirmation happens at
   *  OS_MIC_MUTE_CONFIRM_SAMPLES. */
  systemMutePendingSamples: number
}

export type VolumeEffect =
  | { type: 'os-mic-mute-confirmed' }
  | { type: 'os-mic-mute-dismissed' }
  | { type: 'confirmed-mute-cleared' }
  | { type: 'warning-cleared' }
  | { type: 'no-signal-warning'; virtualMic: boolean }
  | { type: 'low-volume-warning' }
  | { type: 'voice-detected' }

export interface VolumeFrame {
  level: MicLevel
  sampleCount: number
  /** Wall-clock time; the module stays pure and never reads the clock itself. */
  now: number
  /** Whether the active capture route is a known virtual device. */
  virtualMic: boolean
}

export function createVolumeState(): VolumeState {
  return {
    consecutiveSilentSamples: 0,
    consecutiveNonVoicedSamples: 0,
    consecutiveVoicedSamples: 0,
    quietRunSawSignal: false,
    currentWarning: 'none',
    hasDetectedVoice: false,
    lastWarningAt: 0,
    systemMuteConfirmed: false,
    systemMutePending: false,
    systemMutePendingSamples: 0,
  }
}

/** Reset for a new recording: the clue and the confirmed mute belong to the previous run. */
export function resetVolumeMute(state: VolumeState): VolumeState {
  return {
    ...state,
    systemMuteConfirmed: false,
    systemMutePending: false,
    systemMutePendingSamples: 0,
  }
}

/** Reset the warning tracking; the mute clue is owned by the early start phase and is kept. */
export function resetVolumeTracking(state: VolumeState): VolumeState {
  return {
    ...state,
    consecutiveSilentSamples: 0,
    consecutiveNonVoicedSamples: 0,
    consecutiveVoicedSamples: 0,
    quietRunSawSignal: false,
    currentWarning: 'none',
    hasDetectedVoice: false,
    lastWarningAt: 0,
  }
}

/** Record the system's muted-endpoint report. A pending or confirmed clue is never re-armed. */
export function armSystemMuteClue(state: VolumeState): { state: VolumeState; armed: boolean } {
  if (state.systemMuteConfirmed || state.systemMutePending) return { state, armed: false }
  return {
    state: { ...state, systemMutePending: true, systemMutePendingSamples: 0 },
    armed: true,
  }
}

/** Drop the unconfirmed clue, for example when the actual capture device differs from the probed one. */
export function dropSystemMuteClue(state: VolumeState): VolumeState {
  return { ...state, systemMutePending: false, systemMutePendingSamples: 0 }
}

/**
 * Apply the system's endpoint mute report from the pre-check or the actual-device re-check.
 * - muted: arm the clue. A pending or confirmed clue is never re-armed, so both checks can
 *   report it without resetting accumulated progress.
 * - not muted: drop the unconfirmed clue. A confirmed mute is cleared and reported so the
 *   recorder can cancel its auto-close timer and clear the overlay warning.
 */
export function applySystemMuteReport(
  state: VolumeState,
  muted: boolean,
): { state: VolumeState; armed: boolean; effects: VolumeEffect[] } {
  if (muted) {
    const armed = armSystemMuteClue(state)
    return { state: armed.state, armed: armed.armed, effects: [] }
  }

  let next = dropSystemMuteClue(state)
  const effects: VolumeEffect[] = []
  if (next.systemMuteConfirmed) {
    next = { ...next, systemMuteConfirmed: false }
    effects.push({ type: 'confirmed-mute-cleared' })
  }
  return { state: next, armed: false, effects }
}

/** Advance the state machine by one PCM frame; effects are applied by the recorder. */
export function advanceVolume(
  state: VolumeState,
  frame: VolumeFrame,
): { state: VolumeState; effects: VolumeEffect[] } {
  const next = { ...state }
  const effects: VolumeEffect[] = []

  // The system flag is only a clue: arbitrate it against the real signal first.
  if (next.systemMutePending) {
    const decision = judgeOsMicMute(next.systemMutePendingSamples, frame.level, frame.sampleCount)
    if (decision.verdict === 'confirmed') {
      next.systemMutePending = false
      next.systemMutePendingSamples = 0
      next.systemMuteConfirmed = true
      effects.push({ type: 'os-mic-mute-confirmed' })
    } else if (decision.verdict === 'dismissed') {
      next.systemMutePending = false
      next.systemMutePendingSamples = 0
      effects.push({ type: 'os-mic-mute-dismissed' })
    } else {
      next.systemMutePendingSamples = decision.silentSamples
    }
  }

  // Keep the confirmed mute alert above lower-priority warnings until normal input returns.
  if (next.systemMuteConfirmed) {
    if (frame.level === 'voiced') {
      next.consecutiveVoicedSamples += frame.sampleCount
      next.consecutiveNonVoicedSamples = 0
      if (next.consecutiveVoicedSamples < VOLUME_CLEAR_VOICED_SAMPLES) {
        return { state: next, effects }
      }
    } else {
      next.consecutiveNonVoicedSamples += frame.sampleCount
      if (next.consecutiveNonVoicedSamples >= VOLUME_VOICED_GAP_TOLERANCE_SAMPLES) {
        next.consecutiveVoicedSamples = 0
      }
      return { state: next, effects }
    }

    next.systemMuteConfirmed = false
    next.currentWarning = 'none'
    next.consecutiveVoicedSamples = 0
    next.consecutiveSilentSamples = 0
    next.consecutiveNonVoicedSamples = 0
    next.quietRunSawSignal = false
    effects.push({ type: 'confirmed-mute-cleared' })
    if (!next.hasDetectedVoice) {
      next.hasDetectedVoice = true
      effects.push({ type: 'voice-detected' })
    }
    return { state: next, effects }
  }

  if (frame.level === 'voiced') {
    // A short burst of normal PCM rules out an all-zero input but does not confirm recovery.
    next.quietRunSawSignal = true
    next.consecutiveVoicedSamples += frame.sampleCount
    next.consecutiveNonVoicedSamples = 0
    if (next.consecutiveVoicedSamples >= VOLUME_CLEAR_VOICED_SAMPLES) {
      if (!next.hasDetectedVoice) {
        next.hasDetectedVoice = true
        effects.push({ type: 'voice-detected' })
      }
      next.consecutiveSilentSamples = 0
      next.quietRunSawSignal = false
      if (next.currentWarning !== 'none') {
        next.currentWarning = 'none'
        effects.push({ type: 'warning-cleared' })
      }
    }
    return { state: next, effects }
  }

  // Non-normal volume (muted / low): accumulate quiet time; any non-zero input is real signal.
  next.consecutiveSilentSamples += frame.sampleCount
  next.consecutiveNonVoicedSamples += frame.sampleCount
  if (frame.level === 'low') next.quietRunSawSignal = true
  // Pauses inside one sentence (<~300 ms) must not reset the clear progress; only a longer
  // quiet stretch proves this is not speech and restarts the count.
  if (next.consecutiveNonVoicedSamples >= VOLUME_VOICED_GAP_TOLERANCE_SAMPLES) {
    next.consecutiveVoicedSamples = 0
  }

  const firstWarning = next.hasDetectedVoice
    ? VOLUME_FIRST_WARNING_AFTER_VOICE_SAMPLES
    : VOLUME_FIRST_WARNING_SAMPLES
  if (next.consecutiveSilentSamples < firstWarning) return { state: next, effects }

  // "No sound detected" only when no normal speech was heard and every sample was zero.
  const kind: VolumeWarning = !next.hasDetectedVoice && !next.quietRunSawSignal ? 'muted' : 'low'

  // A different kind refreshes the text immediately; the same kind is throttled.
  if (kind === next.currentWarning && frame.now - next.lastWarningAt < VOLUME_REWARN_MS) {
    return { state: next, effects }
  }
  next.lastWarningAt = frame.now
  next.currentWarning = kind
  effects.push(kind === 'muted'
    ? { type: 'no-signal-warning', virtualMic: frame.virtualMic }
    : { type: 'low-volume-warning' })
  return { state: next, effects }
}
