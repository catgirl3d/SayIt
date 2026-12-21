import type { SegmentCloseReason } from './pipelineTrace'

/** Duration of one captured frame: 512 samples at 16 kHz. */
export const FRAME_MS = 32
// Must match FRAME_SAMPLES = 512 i16 little-endian samples emitted by client/src-tauri/src/commands/system_audio.rs; receiveFrame hard-fails if the byte length differs.
export const FRAME_BYTES = 512 * 2

// The maximum segment length is user-adjustable within this range. The upper bound is the original 6 s cap:
// live translation must not wait longer than it did before the setting existed.
export const MIN_SEGMENT_SECONDS = 3
export const MAX_SEGMENT_SECONDS = 6
export const SEGMENT_SECONDS_STEP = 0.5
export const DEFAULT_SEGMENT_SECONDS = MAX_SEGMENT_SECONDS

// Pause splitting starts once a segment holds this share of its maximum length.
const SOFT_SHARE = 2 / 3

/** Clamps a stored maximum segment length to the supported range and snaps it to the slider grid. */
export function normalizeSegmentSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SEGMENT_SECONDS
  const clamped = Math.min(MAX_SEGMENT_SECONDS, Math.max(MIN_SEGMENT_SECONDS, value))
  return Math.round(clamped / SEGMENT_SECONDS_STEP) * SEGMENT_SECONDS_STEP
}

/**
 * Frame budgets for one subtitle segment.
 * Once a segment holds `softFrames`, the first short pause closes it. A segment that never pauses is
 * force-cut at `hardFrames`, at the quietest point of the tail window rather than on the cap itself.
 */
export interface SegmentPlan {
  readonly softFrames: number
  readonly hardFrames: number
}

export function segmentPlan(maxSeconds: number): SegmentPlan {
  const hardFrames = Math.round(maxSeconds * 1000 / FRAME_MS)
  return { softFrames: Math.round(hardFrames * SOFT_SHARE), hardFrames }
}

// Scores closer than this are treated as equal so floating-point noise cannot decide which frame wins.
const SCORE_EPSILON = 1e-6
// Minimum length of a submitted piece, in frames, for the ASR request.
const MIN_SUBMITTED_FRAMES = 10
// Some cloud ASR models drop or return nothing for speech that starts at the very first sample. Leading digital
// silence (300 ms, 4800 samples of 16-bit PCM) lets them lock on before the first word. Trailing silence did not help.
export const SUBMITTED_LEAD_BYTES = 300 * 16 * 2
// 16 kHz mono 16-bit PCM: 16 samples of 2 bytes per millisecond.
const BYTES_PER_MS = 16 * 2
// About one second of the previous submitted piece, sent as recognition context with a continuation. The recognizer
// then hears the sentence go on, so mid-sentence words stop getting capitals; the words inside this context are dropped.
export const LEADING_CONTEXT_FRAMES = 31
// Silero speech probability at or above which a frame counts as voiced.
const SPEECH_THRESHOLD = 0.3

/**
 * Returns how many leading frames to keep when a segment has to be cut at its hard cap.
 * Every frame from `softFrames` onward is a candidate. A candidate is scored by the mean speech
 * probability of itself and its two neighbours (about 96 ms), so a broad pause beats a one-frame
 * dip of the voice detector. Ties go to the latest frame, which keeps segments as long as possible.
 * Uniformly voiced audio is therefore cut exactly at the cap.
 * When the chosen frame is quiet, the cut moves into its pause: the contiguous quiet run around it
 * is clamped so it never starts before `softFrames`, and the cut falls after the first half of the run.
 * The second half becomes the lead-in of the next piece, so the word after the pause is not clipped.
 */
export function chooseForcedSplit(probabilities: readonly number[], softFrames: number): number {
  const last = probabilities.length - 1
  if (last < softFrames) return probabilities.length
  const score = (index: number) => {
    const from = Math.max(0, index - 1)
    const to = Math.min(last, index + 1)
    let sum = 0
    for (let i = from; i <= to; i++) sum += probabilities[i]
    return sum / (to - from + 1)
  }
  let best = last
  let bestScore = score(last)
  for (let index = last - 1; index >= softFrames; index--) {
    const candidate = score(index)
    if (candidate < bestScore - SCORE_EPSILON) {
      best = index
      bestScore = candidate
    }
  }
  if (probabilities[best] >= SPEECH_THRESHOLD) return best + 1

  let runStart = best
  while (runStart > softFrames && probabilities[runStart - 1] < SPEECH_THRESHOLD) runStart--
  let runEnd = best
  while (runEnd < last && probabilities[runEnd + 1] < SPEECH_THRESHOLD) runEnd++
  return runStart + Math.floor((runEnd - runStart + 1) / 2)
}

/** PCM and speech score for one validated native audio frame. */
export interface SubtitleFrame {
  readonly audio: Uint8Array
  readonly probability: number
}

/** A batch segment sealed by a speech boundary. */
export interface SealedSubtitleSegment {
  readonly audio: Uint8Array
  readonly speechMs: number
  readonly closeReason: SegmentCloseReason
  /** True when this piece continues the previous submitted piece of the same utterance (a pause or cap cut before it). */
  readonly continuesPrevious: boolean
  /** The last kept frames of the previous submitted piece, as PCM, when this piece continues it; null otherwise. */
  readonly contextAudio: Uint8Array | null
}

/** Milliseconds of audio at the start of a submitted piece, given the byte length of its leading context. */
export function leadingContextMs(contextBytes: number): number {
  return (SUBMITTED_LEAD_BYTES + contextBytes) / BYTES_PER_MS
}

/** Lays out a piece as lead silence, the previous piece's context, then the piece's own audio. */
export function withLeadingContext(audio: Uint8Array, contextAudio: Uint8Array): Uint8Array {
  const ownAudio = audio.subarray(SUBMITTED_LEAD_BYTES)
  const result = new Uint8Array(SUBMITTED_LEAD_BYTES + contextAudio.byteLength + ownAudio.byteLength)
  result.set(contextAudio, SUBMITTED_LEAD_BYTES)
  result.set(ownAudio, SUBMITTED_LEAD_BYTES + contextAudio.byteLength)
  return result
}

/**
 * Inverse of withLeadingContext for a provider that cannot drop context words. The result is the plain submitted
 * piece, with the same lead silence and length as if no context had been composed.
 */
export function withoutLeadingContext(audio: Uint8Array, leadingContextMs: number): Uint8Array {
  const ownAudio = audio.subarray(leadingContextMs * BYTES_PER_MS)
  const result = new Uint8Array(Math.max(SUBMITTED_LEAD_BYTES + ownAudio.byteLength, MIN_SUBMITTED_FRAMES * FRAME_BYTES))
  result.set(ownAudio, SUBMITTED_LEAD_BYTES)
  return result
}

/** Per-frame state needed by the session before it submits a sealed segment. */
export interface SubtitleSegmenterPushResult {
  readonly segmentMs: number
  readonly sealed: SealedSubtitleSegment | null
}

// Retain up to 8 non-voiced frames (256 ms) before speech starts, preserving audio before voice detection turns voiced.
const PRE_ROLL_FRAMES = 8
// Require 8 voiced frames (256 ms) before submitting a segment; a continuation may submit with any voiced frame.
const MIN_VOICED_FRAMES = 8
// End an open segment after 15 silent frames (480 ms).
const END_SILENCE_FRAMES = 15
// A pause this long (160 ms) is a phrase boundary, not a gap between words or a stop consonant.
// Once a segment has reached its soft length (see segmentPlan) the first such pause closes it early,
// so continuous speech is cut between phrases instead of waiting for the hard cap.
const PAUSE_SPLIT_FRAMES = 5
const isVoiced = (frame: SubtitleFrame) => frame.probability >= SPEECH_THRESHOLD

/**
 * Synchronously composes captured frames into sealed batch PCM segments.
 * Receipt timing, lifecycle, tracing, and submission remain owned by the session.
 */
export class SubtitleSegmenter {
  private frames: SubtitleFrame[] = []
  private preRoll: SubtitleFrame[] = []
  private voicedFrames = 0
  private silenceFrames = 0
  private continuation = false
  // The kept frames of the last submitted piece, as PCM; the context of a continuation piece.
  private submittedTail = new Uint8Array(0)

  // onShortSpeech receives the captured duration of each closed segment dropped as below the eligibility rule,
  // only when the segment contains voiced speech; a silence-only carry after a pause split is not lost speech.
  constructor(
    private readonly plan: SegmentPlan,
    private readonly onShortSpeech?: (speechMs: number) => void,
  ) {}

  isSpeechOpen(): boolean {
    return this.frames.length > 0 || this.continuation
  }

  /** Captured duration of the speech open right now; 0 when nothing is open or no frame in it is voiced. */
  speechOpenMs(): number {
    return this.voicedFrames > 0 ? this.frames.length * FRAME_MS : 0
  }

  push(frame: SubtitleFrame): SubtitleSegmenterPushResult {
    const voiced = isVoiced(frame)
    if (!this.frames.length && !this.continuation && !voiced) {
      this.preRoll.push(frame)
      if (this.preRoll.length > PRE_ROLL_FRAMES) this.preRoll.shift()
      return { segmentMs: 0, sealed: null }
    }
    if (!this.frames.length) {
      this.frames = this.preRoll
      this.preRoll = []
    }
    this.frames.push(frame)
    const segmentMs = this.frames.length * FRAME_MS
    if (voiced) {
      this.voicedFrames++
      this.silenceFrames = 0
    } else {
      this.silenceFrames++
    }

    let sealed: SealedSubtitleSegment | null = null
    if (this.silenceFrames >= END_SILENCE_FRAMES) sealed = this.finishSegment('silence')
    else if (this.frames.length >= this.plan.softFrames && this.silenceFrames >= PAUSE_SPLIT_FRAMES) sealed = this.splitInPause()
    else if (this.frames.length >= this.plan.hardFrames) sealed = this.splitAtQuietestPoint()
    return { segmentMs, sealed }
  }

  closeGap(): SealedSubtitleSegment | null {
    const last = this.frames[this.frames.length - 1]
    const sealed = this.finishSegment(last && isVoiced(last) ? 'dropout' : 'gap')
    this.preRoll = []
    return sealed
  }

  /**
   * Closes the open speech because the native side reported a real audio gap. The piece is submitted like
   * any other when it passes the eligibility rule; the gap ends the utterance, so the next piece neither
   * continues it nor carries its leading context, and stale pre-roll silence is dropped.
   */
  closeDiscontinuity(): SealedSubtitleSegment | null {
    const sealed = this.finishSegment('discontinuity')
    this.preRoll = []
    return sealed
  }

  reset(): void {
    this.frames = []
    this.preRoll = []
    this.voicedFrames = 0
    this.silenceFrames = 0
    this.continuation = false
    this.submittedTail = new Uint8Array(0)
  }

  // The segment hit its hard cap without a phrase boundary. Cut inside the quietest point of the tail window and
  // carry the frames after it into the next segment, so a word is not severed on an arbitrary frame.
  private splitAtQuietestPoint(): SealedSubtitleSegment | null {
    const keep = chooseForcedSplit(this.frames.map((frame) => frame.probability), this.plan.softFrames)
    return this.finishSegment('cap', this.frames.splice(keep))
  }

  // The trailing quiet run is the pause. The piece keeps its first half and the second half leads the next piece,
  // so the next word does not start flush against the cut. An odd frame goes to the next piece.
  private splitInPause(): SealedSubtitleSegment | null {
    const keep = this.frames.length - this.silenceFrames + Math.floor(this.silenceFrames / 2)
    return this.finishSegment('pause', this.frames.splice(keep))
  }

  // `carry` holds frames that were captured after the cut point and open the next segment. A pause or length-limit
  // cut means speech is still going on, so the next segment continues it; every other reason ends the utterance.
  private finishSegment(reason: SegmentCloseReason, carry: SubtitleFrame[] = []): SealedSubtitleSegment | null {
    const eligible = this.voicedFrames >= MIN_VOICED_FRAMES || (this.continuation && this.voicedFrames > 0)
    const continuesPrevious = this.continuation
    const contextAudio = continuesPrevious ? this.submittedTail : null
    const frames = this.frames
    this.frames = carry
    this.voicedFrames = carry.filter(isVoiced).length
    this.silenceFrames = 0
    while (this.silenceFrames < carry.length && !isVoiced(carry[carry.length - 1 - this.silenceFrames]!)) this.silenceFrames++
    this.continuation = (reason === 'pause' || reason === 'cap') && eligible
    if (!eligible || !frames.length) {
      this.submittedTail = new Uint8Array(0)
      if (!eligible && frames.some(isVoiced)) {
        this.onShortSpeech?.(frames.length * FRAME_MS)
      }
      return null
    }

    // A short continuation still contains real speech; pad only the submitted job to the ASR minimum.
    // The lead silence counts toward that minimum, so the total never shrinks below the old padding.
    const audio = new Uint8Array(Math.max(SUBMITTED_LEAD_BYTES + frames.length * FRAME_BYTES, MIN_SUBMITTED_FRAMES * FRAME_BYTES))
    frames.forEach((frame, index) => audio.set(frame.audio, SUBMITTED_LEAD_BYTES + index * FRAME_BYTES))
    const tail = frames.slice(-LEADING_CONTEXT_FRAMES)
    this.submittedTail = new Uint8Array(tail.length * FRAME_BYTES)
    tail.forEach((frame, index) => this.submittedTail.set(frame.audio, index * FRAME_BYTES))
    return { audio, speechMs: frames.length * FRAME_MS, closeReason: reason, continuesPrevious, contextAudio }
  }
}
