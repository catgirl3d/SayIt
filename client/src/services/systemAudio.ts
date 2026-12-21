import * as bridge from './bridge'
import { t } from '@/i18n'
import { isLiveOnlyAsrProvider, validateLiveSourceLanguage } from '@/lib/asrModels'
import { getPromptPresets, getSetting, TRANSLATION_PRESET_PREFIX } from './store'
import { normalizeSpeechInputLanguage, type SpeechInputLanguage } from './speechInputLanguage'
import { cleanBatchCaptionText, endsSentence } from './batchCaptionText'
import {
  DEFAULT_SEGMENT_SECONDS,
  FRAME_BYTES,
  FRAME_MS,
  leadingContextMs,
  normalizeSegmentSeconds,
  segmentPlan,
  SubtitleSegmenter,
  withLeadingContext,
  type SealedSubtitleSegment,
  type SegmentPlan,
  type SubtitleFrame,
} from './subtitleSegmentation'
import {
  LiveSpeechAccumulator,
  type LiveFinalizeRequest,
  type LiveFrameTiming,
  type LiveIdleTiming,
  type LiveRecognitionError,
} from './systemAudioLiveRecognition'
import { buildSubtitlePrompt, RecentSpeech, SUBTITLE_CONTEXT_SOURCE, subtitleLanguageName } from './subtitleTranslation'
import { SubtitleTranscriptJournal } from './subtitleTranscript'
import { addRuntimeEvent } from './debugLog'
import { PCM_BYTES_PER_SECOND } from './pcmFormat'
import { describeProviderError, hasErrorCode, hasErrorEnvelope } from '@/lib/errorMessages'
import { base64ToUint8Array } from '@/lib/encoding'
import {
  DEEPGRAM_KEYTERM_LIMIT,
  type AsrWarningCode,
  type FinalResult,
  type LiveAsrResult,
  type LiveAsrSession,
  type StartOptions,
  type TranscriptionProvider,
  type WorkMode,
} from './transcription/types'
import {
  beginRun,
  countDiscontinuity,
  countFrame,
  failRun,
  finishRun,
  isPipelineDebugEnabled,
  markQueued,
  noteSpeechFrameGap,
  setPipelineActivity,
  setQueueDepth,
  type SegmentCloseReason,
} from './pipelineTrace'
import {
  acquireSystemAudio,
  hideSubtitleOverlay,
  presentSubtitleOverlay,
  releaseSystemAudio,
  assertLocalSystemAudioAdmission,
  updateSubtitleOverlay,
} from './recorder'
import { getProvider } from './transcription'
import { CloudAPIProvider } from './transcription/CloudAPIProvider'
import { LocalProvider } from './transcription/LocalProvider'
import { listInstalledLocalModels, type InstalledLocalModel } from './localModelStatus'
import { describeAsrMissing, findAsrProvider, type AsrProfile } from '@/services/settings/asrProviderCatalog'
import { isProfileComplete, type AiProfile } from '@/services/settings/aiProviderCatalog'
import { loadActiveAsrProfile, loadAsrProfileById } from '@/services/settings/asrProfileStore'
import { loadAiProfileById } from '@/services/settings/aiProfileStore'
import { loadRuntimeAiConfig, type RuntimeAiConfig } from './aiRuntimeConfig'
import { resolveAiPolishRoute } from './transcription/aiPolicy'
import { polishWithClientAi } from './transcription/clientAiPolish'
import { logAiOutcome, outcomeToResultFields, resolveAiOutcome } from './transcription/aiOutcome'
import { getRuntimeServerAiSource, readStoredServerAiSource } from './transcription/serverAiSource'
import { loadActiveHotwords } from './hotwords/settings'
import type { SubtitleOverlayPayload } from './recorder/types'
import type { TextContext } from '@/types/appContext'

// Targets are owned by the builtin translate_* presets in store/prompts.ts; sessions validate them by preset id lookup.
export type SubtitleTargetLanguage = string
export type SystemAudioState = 'idle' | 'starting' | 'listening' | 'paused' | 'stopping' | 'error'

/** Stored per-page recognition engine: '' follows the Voice engine. */
export type SubtitleAsrEngineChoice = '' | 'local' | 'cloud'

/** Engine computer subtitles actually run on after the stored choice is resolved. */
export type SubtitleAsrKind = 'cloud' | 'local' | 'server'

/** What computer subtitles will actually run on, resolved once per session. */
export interface SubtitleAsrResolution {
  /** Engine the session runs on: the Voice engine's mode when following. */
  kind: SubtitleAsrKind
  /** Mode to claim recorder admission with; it is the provider mode the session uses. */
  mode: WorkMode
  /**
   * True for a saved local choice (with or without a model) and for a cloud choice with
   * a profile id. False while following the Voice engine, including 'cloud' with no profile.
   */
  explicit: boolean
  /** Cloud profile id; '' means the active profile. Only meaningful for kind 'cloud'. */
  profileId: string
  /**
   * '' while following Local means the dictation model. '' on an explicit local choice
   * means no model was saved, and the session refuses to start.
   */
  localModelId: string
}

/**
 * The one place that turns the stored per-page choice and the Voice engine into the
 * engine subtitles use. The page reads it for the selected option, the mode badge and
 * every gate; the session reads it to pick the provider and the admission mode, so the
 * two can never drift apart.
 */
export function resolveSubtitleAsrEngine(input: {
  asrEngine: string
  asrProfileId: string
  localModelId: string
  workMode: WorkMode
}): SubtitleAsrResolution {
  const asrEngine = input.asrEngine.trim()
  const savedProfileId = input.asrProfileId.trim()
  // A saved local choice is always a choice, even without a model, so a missing model
  // blocks Start instead of following a Voice engine that may be the cloud. A cloud
  // choice counts only with a profile id; without one it follows the Voice engine.
  if (asrEngine === 'local') {
    return { kind: 'local', mode: 'local', explicit: true, profileId: '', localModelId: input.localModelId.trim() }
  }
  if (asrEngine === 'cloud' && savedProfileId) {
    return { kind: 'cloud', mode: 'cloud_api', explicit: true, profileId: savedProfileId, localModelId: '' }
  }
  // Following the Voice engine. A legacy saved profile keeps applying only under Cloud API,
  // where it has always meant "use this profile"; under Local and Server it never moves
  // computer audio to the cloud.
  switch (input.workMode) {
    case 'cloud_api':
      return { kind: 'cloud', mode: 'cloud_api', explicit: false, profileId: savedProfileId, localModelId: '' }
    case 'local':
      return { kind: 'local', mode: 'local', explicit: false, profileId: '', localModelId: '' }
    case 'server':
      return { kind: 'server', mode: 'server', explicit: false, profileId: '', localModelId: '' }
  }
}

export interface SystemAudioSnapshot {
  state: SystemAudioState
  caption: string
  error: string
  warning: string
  /** Notice describing the current caption itself (e.g. that it is the untranslated original); shown in the overlay status line. */
  captionNotice: string
  /** Recognized original shown next to the translation in dual-subtitle mode; empty otherwise. */
  source: string
  liveOriginal: string
  liveRecognition: boolean
}

export interface SystemAudioDevice {
  id: string
  name: string
  isDefault: boolean
}

interface SystemAudioFrame extends LiveFrameTiming {
  sessionId: number
  audioB64: string
  speechProbability: number
  discontinuity: boolean
}

interface SystemAudioLiveIdle extends LiveIdleTiming {
  sessionId: number
}

interface SystemAudioCaptureTimingError {
  sessionId: number
  message: string
}

export interface SystemAudioStartOptions {
  deviceId: string
  targetLanguage: SubtitleTargetLanguage
  asrOnly?: boolean
  /**
   * Saved recognition engine for this page's sessions: '' follows the Voice engine,
   * 'local' or 'cloud' run subtitles on the saved local model or cloud profile.
   */
  asrEngine?: string
  /**
   * Saved local model for this page's sessions when asrEngine is 'local'.
   */
  localModelId?: string
  /**
   * Saved cloud profile for this page's sessions: the profile of a cloud choice and
   * of a Cloud API follow. Ignored when following Local or Server.
   */
  asrProfileId?: string
  /**
   * Saved translation service for this page's sessions. Empty or absent follows the
   * active AI provider.
   */
  aiProfileId?: string
}

interface SessionDependencies {
  /** Claims the recorder for a subtitle session running on the given engine mode. */
  acquire: (mode: WorkMode) => Promise<void>
  release: () => Promise<void>
  getProvider: () => TranscriptionProvider
  loadAsrProfile?: (id: string) => Promise<AsrProfile | null>
  loadActiveAsrProfile?: () => Promise<AsrProfile | null>
  loadAiProfile?: (id: string) => Promise<AiProfile | null>
  loadRuntimeAiConfig?: () => Promise<RuntimeAiConfig>
  assertLocalAdmission?: () => void
  /** Releases the resident local model after a subtitle session that used it outside Local mode. */
  unloadLocalModel?: () => Promise<void>
  overlay: {
    present: (payload: SubtitleOverlayPayload) => Promise<number>
    update: (payload: SubtitleOverlayPayload) => Promise<void>
    hide: () => Promise<void>
  }
}

/** When a segment's speech started and ended, on the clock frames are received on. */
interface SegmentSpan {
  readonly startedAt: number
  readonly endedAt: number
}

/** Own counters for the finished-recording listening summary; independent of the pipeline trace. */
interface ListeningRunStats {
  startedAt: number
  sent: number
  shortSpeech: number
  shortSpeechMs: number
  stallCuts: number
}

interface SegmentJob extends SegmentSpan {
  audio: Uint8Array
  runId: number | null
  /** Speech-order number of this batch piece within the session; the continuation chain compares neighbours. */
  sequence: number
  closeReason: SegmentCloseReason
  continuesPrevious: boolean
  contextAudio: Uint8Array | null
}

/**
 * How the piece being recognized was cut, carried from its job until its recognition finishes. `leadingContext` is
 * true when the recognizer received the previous piece's tail, which already gives it the sentence context.
 */
interface ActiveCut {
  readonly sequence: number
  readonly closeReason: SegmentCloseReason
  readonly continuesPrevious: boolean
  readonly leadingContext: boolean
}

/** One recognized segment waiting for, or undergoing, client-side translation. */
interface TranslationJob {
  readonly runId: number | null
  readonly asrText: string
  readonly asrMs: number
  readonly durationSec: number
  readonly speechMs: number
  readonly context?: TextContext
  readonly asrEngine?: string
  readonly asrModel?: string
  readonly phraseId?: number
  readonly sourceSpan?: SegmentSpan
  /** Speech-order number for the transcript journal; assigned when the fragment's text became final. */
  readonly journalSequence?: number
}

interface OverlayDelivery {
  generation: number
  payload: SubtitleOverlayPayload
  runId: number | null
  finishDetails?: PipelineFinishDetails
}

interface PipelineFinishDetails {
  asrMs: number
  llmMs: number
  asrEngine?: string
  asrModel?: string
  aiProvider?: string
  aiModel?: string
  asrChars: number
  captionChars: number
}

interface LiveCallbackContext {
  sessionId: string | null
  fatalError: string | null
}

interface LiveReconnectState {
  lastError: string
  timer: ReturnType<typeof setTimeout> | null
}

const LIVE_RECONNECT_RETRYABLE_CODES = ['provider_unreachable', 'connect_failed', 'provider_timeout'] as const
const LIVE_RECONNECT_DELAYS_MS = [1_000, 2_000] as const
// A connection that lasted this long gets a fresh retry budget; shorter-lived reconnects share one.
const LIVE_RECONNECT_STABLE_MS = 30_000

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isLiveReconnectRetryable(message: string): boolean {
  return LIVE_RECONNECT_RETRYABLE_CODES.some((code) => hasErrorCode(message, code))
}

// After 5 seconds, annotate an unconfirmed stop so the UI explains the delay while cleanup continues.
const LIVE_STOP_WATCHDOG_MS = 5_000
// Bound queued PCM at 12 seconds (16,000 samples/s x 2 bytes x 12); drop the oldest speech when processing lags.
const MAX_PENDING_BYTES = PCM_BYTES_PER_SECOND * 12
// Close the current speech segment after this receive inactivity interval.
// This is 512 ms, or 16 frame periods at FRAME_MS = 32 ms.
const FRAME_RECEIVE_GAP_MS = 512
// Abandon an ASR job after 30 seconds, cancel the provider, and report the fragment as skipped.
const PROCESSING_TIMEOUT_MS = 30_000
// One bad fragment (a slow or failing AI, a recognition error) is skipped or shown untranslated. The session
// stops only when this many fragments fail back to back, which means the service itself is down or misconfigured.
const MAX_CONSECUTIVE_FAILURES = 3
// Keep the latest settled caption visible for 8 seconds before clearing it unless a newer caption replaces it.
const CAPTION_HOLD_MS = 8_000
// A stalled transcript destination must not keep the session stopping forever; the unfinished write tail is dropped.
const JOURNAL_FLUSH_TIMEOUT_MS = 3_000
// Streamed translation text is repainted at most this often; the settled caption is always published.
const PARTIAL_UPDATE_INTERVAL_MS = 100
// Streamed partial translations are off. Repainting the settled caption with the growing prefix made the
// bottom panel collapse to a short line and grow back on every phrase, which reads as the caption jumping.
// This flag is the switch for that model streaming: when true, the native request streams partial text and
// the caption repaints as it arrives; when false, the translation lands whole.
const STREAM_SUBTITLE_TRANSLATIONS = false
// A flush answer normally lands within a few hundred milliseconds. When it is lost, the confirmed
// text is settled without it so captions keep moving; the advanced commit watermark keeps the late
// answer from publishing a second caption.
const LIVE_SETTLE_FALLBACK_MS = 1_000
// Every caption-bound field of the snapshot; reset together so a notice or original never outlives its caption.
const NO_CAPTION = { caption: '', captionNotice: '', source: '', liveOriginal: '' } as const
const NO_SETTLED_CAPTION = { caption: '', captionNotice: '', source: '' } as const
// Waiting translations are bounded by the same 12 s of speech as the audio queue: older fragments are dropped
// so captions never drift far behind the speech now playing.
const MAX_TRANSLATION_BACKLOG_MS = 12_000
let sequence = Date.now()

export async function getSystemAudioSourceLanguage(): Promise<SpeechInputLanguage> {
  return normalizeSpeechInputLanguage(await getSetting<SpeechInputLanguage>('systemAudio.sourceLanguage'))
}

export async function getSystemAudioDualSubtitles(): Promise<boolean> {
  return (await getSetting<boolean>('systemAudio.dualSubtitles')) === true
}

export async function getSystemAudioMaxSegmentSeconds(): Promise<number> {
  return normalizeSegmentSeconds(await getSetting<number>('systemAudio.maxSegmentSec'))
}

export function listSystemAudioDevices() {
  return bridge.invoke<SystemAudioDevice[]>('list_system_audio_devices')
}

/** Downloaded local models the subtitles picker can offer, with display names. */
export function listSubtitleLocalModels(): Promise<InstalledLocalModel[]> {
  return listInstalledLocalModels(bridge.invoke)
}

/** Owns a passive listening session; it never runs dictation insertion or microphone policies. */
export class SystemAudioSession {
  constructor(private readonly dependencies: SessionDependencies) {}

  private snapshot: SystemAudioSnapshot = { state: 'idle', ...NO_CAPTION, liveRecognition: false, error: '', warning: '' }
  private readonly listeners = new Set<() => void>()
  private generation = 0
  private leased = false
  private provider: TranscriptionProvider | null = null
  private localModelId = ''
  /**
   * The engine choice resolved once for this session: the Voice engine mode at the
   * start plus the stored per-page choice. Pause, resume and live recovery reuse it,
   * so a session never switches engines halfway.
   */
  private asrResolution: SubtitleAsrResolution | null = null
  private voiceWorkMode: WorkMode | null = null
  /**
   * A provider this session created for itself (local choice anywhere, cloud choice
   * outside Cloud API). It is reused across resume and disconnected when the session ends.
   */
  private dedicatedProvider: TranscriptionProvider | null = null
  private options: (SystemAudioStartOptions & { asrOnly: boolean }) | null = null
  private startOptions: Omit<StartOptions, 'runId'> | null = null
  /**
   * Session-frozen provider configuration. `undefined` means "not resolved yet";
   * `null` means "follow the active profile for this session". The first start
   * resolves it, and pause/resume or live recovery reuse the same snapshot.
   */
  private asrProfileSnapshot: AsrProfile | null | undefined
  private aiConfigSnapshot: RuntimeAiConfig | null | undefined
  private starting: Promise<void> | null = null
  private stopping: Promise<void> | null = null
  private liveCleanup: Promise<void> | null = null
  private liveRecovery: Promise<void> | null = null
  private captureId = 0
  private captureStop: Promise<void> = Promise.resolve()
  private captureStopId = 0
  private captureStartCompletion: Promise<void> | null = null
  private captureStartIssued = false
  private unlisteners: Array<() => void> = []
  private overlayInFlight: Promise<void> | null = null
  private pendingOverlay: OverlayDelivery | null = null
  private overlayFailure: unknown = null
  private plan: SegmentPlan = segmentPlan(DEFAULT_SEGMENT_SECONDS)
  private segmenter = this.createSegmenter()
  // Fixed per start: the overlay window is sized once, so the layout must not change under a running session.
  private dual = false
  // Experimental opt-in (systemAudio.deepgramLeadingContext), read once per start like the other settings. Off by
  // default: a continuation piece is then sent plain, exactly as for a provider that does not accept leading context.
  private deepgramLeadingContext = false
  private queue: SegmentJob[] = []
  private queuedBytes = 0
  private activeJob = 0
  private activeSpan: SegmentSpan | null = null
  private activeCut: ActiveCut | null = null
  private batchSequence = 0
  // The last piece whose recognition finished with text. The next piece continues the chain only when it is the
  // immediate successor; a dropped, failed, skipped, or empty piece leaves a gap that breaks it.
  private lastRecognizedPiece: { sequence: number; text: string } | null = null
  private consecutiveFailures = 0
  private translations: TranslationJob[] = []
  private translationBacklogMs = 0
  private translating: TranslationJob | null = null
  private lastPartialAt = 0
  private activeContext: TextContext | undefined
  private activeSplit = false
  private readonly recent = new RecentSpeech()
  private asrWarning: AsrWarningCode | null = null
  private publishedAsrJob = 0
  private activeRunId: number | null = null
  private lastFrameAt = 0
  private listeningRun: ListeningRunStats | null = null
  private gapTimer: ReturnType<typeof setTimeout> | null = null
  private processingTimer: ReturnType<typeof setTimeout> | null = null
  private captionTimer: ReturnType<typeof setTimeout> | null = null
  private liveSettleTimer: ReturnType<typeof setTimeout> | null = null
  private settledCaptionPhraseId: number | null = null
  private liveRequested = false
  private liveRequired = false
  private liveSelected = false
  private liveSession: LiveAsrSession | null = null
  private liveSessionId: string | null = null
  private liveAccumulator: LiveSpeechAccumulator | null = null
  private liveReconnect: LiveReconnectState | null = null
  private liveReconnectWork: Promise<void> | null = null
  private liveReconnectAttempts = 0
  private liveConnectedAt = 0
  /** The last non-empty original shown in the single-subtitle live panel; it stays until new speech replaces it. */
  private lastLiveOriginal = ''
  private liveDiscontinuityWarning = ''
  private journal: SubtitleTranscriptJournal | null = null
  private journalSequence = 0
  private freshStart = false

  getSnapshot = () => this.snapshot
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(change: Partial<SystemAudioSnapshot>, runId?: number | null, finishDetails?: PipelineFinishDetails) {
    this.snapshot = { ...this.snapshot, ...change }
    this.listeners.forEach((listener) => listener())
    const traceRunId = runId !== undefined && runId !== null && finishDetails ? runId : null
    if (!this.leased) {
      if (traceRunId !== null && isPipelineDebugEnabled()) finishRun(traceRunId, { ...finishDetails, overlayMs: null })
      return
    }
    const pending = this.pendingOverlay
    if (pending?.runId !== null && pending?.runId !== undefined && pending.finishDetails && isPipelineDebugEnabled()) {
      finishRun(pending.runId, { ...pending.finishDetails, overlayMs: null })
    }
    this.pendingOverlay = {
      generation: this.generation,
      payload: this.overlayPayload(),
      runId: traceRunId,
      ...(finishDetails && { finishDetails }),
    }
    this.startOverlayPump()
  }

  private startOverlayPump() {
    if (this.overlayInFlight) return
    const operation = (async () => {
      while (this.pendingOverlay) {
        const delivery = this.pendingOverlay
        this.pendingOverlay = null
        let overlayMs: number | null = null
        if (delivery.generation === this.generation && this.leased) {
          const traceOverlay = delivery.runId !== null && isPipelineDebugEnabled()
          const overlayStartedAt = traceOverlay ? Date.now() : 0
          try {
            await this.dependencies.overlay.update(delivery.payload)
            // A later successful render supersedes an earlier update error for release purposes.
            this.overlayFailure = null
            if (traceOverlay) overlayMs = Math.max(0, Date.now() - overlayStartedAt)
          } catch (error) {
            this.overlayFailure = error
            if (delivery.runId !== null && isPipelineDebugEnabled()) failRun(delivery.runId, 'failed', String(error))
            continue
          }
        }
        if (delivery.runId !== null && delivery.finishDetails && isPipelineDebugEnabled()) {
          finishRun(delivery.runId, { ...delivery.finishDetails, overlayMs })
        }
      }
    })()
    this.overlayInFlight = operation
    void operation.finally(() => {
      if (this.overlayInFlight === operation) this.overlayInFlight = null
      if (this.pendingOverlay) this.startOverlayPump()
    })
  }

  private async awaitOverlayUpdates() {
    while (this.overlayInFlight || this.pendingOverlay) {
      if (!this.overlayInFlight) this.startOverlayPump()
      await this.overlayInFlight
    }
    if (this.overlayFailure !== null) {
      const failure = this.overlayFailure
      this.overlayFailure = null
      throw failure
    }
  }

  private overlayPayload(): SubtitleOverlayPayload {
    const payload: SubtitleOverlayPayload = {
      subtitleText: this.snapshot.caption,
      // The steady "listening" label only sits on top of the video; every other state is named, and a warning replaces it.
      subtitleStatus: this.snapshot.warning || (this.snapshot.state === 'listening' ? '' : t(`systemAudio.status.${this.snapshot.state}`)),
      subtitleError: this.snapshot.error,
      subtitleNotice: this.snapshot.captionNotice,
      subtitleSource: this.snapshot.source,
    }
    if (this.snapshot.liveRecognition) {
      payload.subtitleLiveText = this.snapshot.liveOriginal
      payload.subtitleLiveRecognition = true
    }
    return payload
  }

  private currentWarning(extra = '') {
    const warnings = [
      this.liveDiscontinuityWarning,
      this.asrWarning === DEEPGRAM_KEYTERM_LIMIT ? t('asr.deepgramKeytermLimitWarning') : '',
      extra,
    ].filter(Boolean)
    return warnings.join(' ')
  }

  private acceptAsrWarning(generation: number, code: AsrWarningCode | undefined) {
    if (generation !== this.generation || code !== DEEPGRAM_KEYTERM_LIMIT || this.asrWarning === code) return
    this.asrWarning = code
    this.publish({ warning: this.currentWarning() })
  }

  // Single-subtitle live never blanks the live panel between phrases: while the service prepares the
  // translation, and until the next phrase starts streaming, the last recognized original stays on
  // screen. The panel clears only when the session resets (pause, stop, error), so it cannot flicker
  // off at every commit. Dual and recognition-only modes show the settled original below instead.
  private retainedLiveOriginal(text: string): string {
    if (this.dual || this.options?.asrOnly) return text
    if (text) this.lastLiveOriginal = text
    return text || this.lastLiveOriginal
  }

  /** The journal stopped for this session; subtitles keep running without it. */
  private reportJournalFailure(message: string): void {
    const warning = t('systemAudio.transcriptWriteFailed', { reason: message })
    this.publish({ warning: this.liveSelected ? this.currentWarning(warning) : warning })
    addRuntimeEvent('warn', 'system-audio', 'Subtitle transcript write failed; recording stopped', { message })
  }

  /** Journals a settled fragment outcome; the original is always recorded, with its translation when there is one. */
  private recordTranscriptOutcome(
    transcript: { sequence: number; span?: SegmentSpan } | undefined,
    original: string,
    translation: string | null,
    untranslated: boolean,
  ): void {
    if (!transcript || !this.journal) return
    this.journal.record({
      sequence: transcript.sequence,
      startedAt: transcript.span?.startedAt ?? Date.now(),
      original,
      translation,
      untranslated,
    })
  }

  /** Journals the recognized original of a fragment whose translation was dropped or cancelled. */
  private recordUnfinishedTranscript(job: Pick<TranslationJob, 'journalSequence' | 'sourceSpan' | 'asrText'>): void {
    if (job.journalSequence === undefined || !this.journal) return
    const original = job.asrText.trim()
    if (!original) return
    this.journal.record({
      sequence: job.journalSequence,
      startedAt: job.sourceSpan?.startedAt ?? Date.now(),
      original,
      translation: null,
      untranslated: true,
    })
  }

  private finishDetails(result: FinalResult, caption: string): PipelineFinishDetails {
    return {
      asrMs: result.asrMs,
      llmMs: result.llmMs,
      asrEngine: result.asrEngine ?? (this.provider?.mode === 'local' ? 'local' : undefined),
      asrModel: result.asrModel ?? (this.provider?.mode === 'local' ? this.localModelId : undefined),
      aiProvider: result.aiProvider,
      aiModel: result.aiModel,
      asrChars: result.asrText.length,
      captionChars: caption.length,
    }
  }

  // The outcome policy shared by the server-managed and client-AI paths: an absent translation is shown as
  // the recognized original with an untranslated notice and counts toward the failure streak; an applied
  // translation replaces the caption and pairs with its original in dual-subtitle mode. Returns false when
  // the session stopped and the caller must not continue.
  private publishTranslationOutcome(
    result: FinalResult,
    runId: number | null,
    generation: number,
    phraseId?: number,
    transcript?: { sequence: number; span?: SegmentSpan },
  ): boolean {
    const original = result.asrText.trim()
    const comparableTranslation = result.llmText.replace(/\s+/g, ' ').trim()
    const comparableSource = result.asrText.replace(/\s+/g, ' ').trim()
    // An older or custom provider may omit the execution status; the caption still has no applied
    // translation, and the diagnostic reason must stay one of the named codes.
    const aiStatus = result.aiStatus ?? 'unavailable'
    if (aiStatus !== 'applied' || !comparableTranslation) {
      const reason = aiStatus !== 'applied' ? aiStatus : 'empty_translation'
      // The AI produced no translation. Show what was heard, marked as untranslated, and keep listening.
      failRun(runId, 'rejected', reason)
      this.recordTranscriptOutcome(transcript, original, null, true)
      if (this.recordFailure(t('systemAudio.translationFailed'))) return false
      addRuntimeEvent('info', 'system-audio', 'Subtitle shown untranslated', {
        reason,
        asrChars: result.asrText.length,
      })
      this.publishCaption(original, generation, undefined, undefined, t('systemAudio.untranslated'), '', phraseId)
      return true
    }
    this.consecutiveFailures = 0
    const caption = result.llmText.trim()
    const traceRunId = isPipelineDebugEnabled() ? runId : null
    // A translation identical to the transcript is speech already in the target language, a name, a number,
    // or an AI echoing its input when its answer was empty. Never present it as a translation.
    const identical = comparableTranslation === comparableSource
    if (identical) {
      addRuntimeEvent('info', 'system-audio', 'Subtitle shown untranslated', {
        reason: 'identical',
        asrChars: result.asrText.length,
      })
    }
    this.recordTranscriptOutcome(transcript, original, identical ? null : caption, identical)
    this.publishCaption(caption, generation, traceRunId, traceRunId === null ? undefined : this.finishDetails(result, caption),
      identical ? t('systemAudio.untranslated') : '', this.dual && !identical ? original : '', phraseId)
    return true
  }

  private publishCaption(caption: string, generation: number, runId?: number | null, finishDetails?: PipelineFinishDetails, captionNotice = '', source = '', phraseId?: number) {
    const warning = this.currentWarning()
    const change = { caption, warning, captionNotice, source }
    if (runId !== undefined && runId !== null && finishDetails) this.publish(change, runId, finishDetails)
    else this.publish(change)
    this.holdCaption(generation, phraseId)
  }

  // Dual-subtitle mode shows the recognized original while its translation is still pending. The previous caption is
  // dropped with it, so the original is never paired with the translation of the fragment before.
  private publishSource(source: string, generation: number) {
    this.publish({ caption: '', captionNotice: '', source })
    this.holdCaption(generation)
  }

  // Partial translations repaint the caption while the AI is still writing it. They never arm the hold timer:
  // a pending timer belongs to the caption being replaced, and only the settled outcome starts a new hold.
  private publishPartialTranslation(job: TranslationJob, text: string, generation: number): void {
    if (generation !== this.generation || this.translating !== job) return
    const partial = text.trim()
    if (!partial) return
    const now = Date.now()
    if (now - this.lastPartialAt < PARTIAL_UPDATE_INTERVAL_MS) return
    this.lastPartialAt = now
    if (this.captionTimer) {
      clearTimeout(this.captionTimer)
      this.captionTimer = null
    }
    this.publish({ caption: partial, captionNotice: '' })
  }

  private holdCaption(generation: number, phraseId?: number) {
    if (this.captionTimer) clearTimeout(this.captionTimer)
    this.settledCaptionPhraseId = phraseId ?? null
    this.captionTimer = setTimeout(() => {
      if (generation === this.generation && this.settledCaptionPhraseId === (phraseId ?? null)) {
        this.publish(NO_SETTLED_CAPTION)
        this.settledCaptionPhraseId = null
      }
    }, CAPTION_HOLD_MS)
  }

  /**
   * The stored per-page choice plus the Voice engine mode, resolved once for the
   * session. Pause, resume and live recovery reuse this resolution, so a session uses
   * the engine it was started with for its whole life.
   */
  private resolveAsrResolution(): SubtitleAsrResolution {
    if (!this.asrResolution) {
      const workMode = this.dependencies.getProvider().mode
      this.voiceWorkMode = workMode
      this.asrResolution = resolveSubtitleAsrEngine({
        asrEngine: this.options?.asrEngine ?? '',
        asrProfileId: this.options?.asrProfileId ?? '',
        localModelId: this.options?.localModelId ?? '',
        workMode,
      })
    }
    return this.asrResolution
  }

  /**
   * Which provider instance serves this session. Follow keeps the shared instance, a
   * local choice always gets a dedicated LocalProvider, and a cloud choice outside
   * Cloud API gets a dedicated CloudAPIProvider. A dedicated instance is reused across
   * resume, so a resume never leaves the previous one behind.
   */
  private sessionProvider(resolution: SubtitleAsrResolution): TranscriptionProvider {
    if (resolution.kind === 'local') {
      if (resolution.localModelId) {
        this.dedicatedProvider ??= new LocalProvider(resolution.localModelId)
        return this.dedicatedProvider
      }
      // An explicit local choice with no model must never fall back to the dictation model.
      if (resolution.explicit) throw new Error(t('systemAudio.notReady'))
      return this.dependencies.getProvider()
    }
    if (resolution.kind === 'cloud' && this.voiceWorkMode !== 'cloud_api') {
      this.dedicatedProvider ??= new CloudAPIProvider()
      return this.dedicatedProvider
    }
    return this.dependencies.getProvider()
  }

  private releaseLocalModel(): Promise<void> {
    return this.dependencies.unloadLocalModel
      ? this.dependencies.unloadLocalModel()
      : bridge.invoke<void>('unload_local_model')
  }

  /**
   * Resolve the page's recognition service once for this session from the resolved
   * engine, so a cloud choice that resolved as follow never loads a cloud profile.
   * An empty profile id freezes the currently active Voice engine profile; both paths
   * reuse the same snapshot through pause/resume and live recovery.
   */
  private async resolveAsrProfileSnapshot(resolution: SubtitleAsrResolution): Promise<AsrProfile | null> {
    const id = resolution.profileId
    if (!id) {
      const loadActive = this.dependencies.loadActiveAsrProfile
      return loadActive ? await loadActive() : null
    }
    const load = this.dependencies.loadAsrProfile ?? loadAsrProfileById
    const profile = await load(id)
    if (!profile) throw new Error(t('systemAudio.asrProfileNotFound'))
    const missing = describeAsrMissing(profile)
    if (missing) throw new Error(t('systemAudio.asrProfileIncomplete', { reason: missing }))
    return { ...profile }
  }

  /**
   * Resolve the page's translation service once for this session. An explicit
   * choice also changes the route to client translation; an empty id freezes the
   * active runtime AI configuration but leaves the mode's route policy intact.
   */
  private async resolveAiConfigSnapshot(): Promise<RuntimeAiConfig | null> {
    const id = this.options?.aiProfileId?.trim() ?? ''
    if (!id) {
      const loadRuntime = this.dependencies.loadRuntimeAiConfig ?? (() => null)
      const config = await loadRuntime()
      return config
    }
    const load = this.dependencies.loadAiProfile ?? loadAiProfileById
    const profile = await load(id)
    if (!profile) throw new Error(t('systemAudio.aiProfileNotFound'))
    if (!isProfileComplete(profile)) throw new Error(t('systemAudio.aiProfileIncomplete'))
    const { provider, apiUrl, apiKey, model, reasoningEffort, serviceTier } = profile
    return {
      provider,
      apiUrl,
      apiKey,
      model,
      reasoningEffort: reasoningEffort ?? '',
      serviceTier: serviceTier ?? '',
    }
  }

  async start(options: SystemAudioStartOptions): Promise<void> {
    if (this.snapshot.state !== 'idle') return
    this.options = { ...options, asrOnly: options.asrOnly ?? false }
    // A new session must not inherit snapshots or the engine choice of the previous one.
    this.asrProfileSnapshot = undefined
    this.aiConfigSnapshot = undefined
    this.asrResolution = null
    this.voiceWorkMode = null
    this.dedicatedProvider = null
    this.liveRequired = false
    // A user start opens the optional transcript journal; pause, resume, and recovery keep it.
    this.freshStart = true
    await this.begin()
  }

  private async begin(reuseSnapshot = false, preserveWarnings = false) {
    const generation = ++this.generation
    if (!preserveWarnings) {
      this.asrWarning = null
      this.liveDiscontinuityWarning = ''
    }
    this.publish({
      state: 'starting',
      ...NO_CAPTION,
      liveRecognition: reuseSnapshot ? this.snapshot.liveRecognition : false,
      error: '',
      warning: preserveWarnings ? this.currentWarning() : '',
    })
    const operation = this.open(generation, reuseSnapshot)
    this.starting = operation
    try { await operation } finally { if (this.starting === operation) this.starting = null }
  }

  private async openLiveHandle(generation: number): Promise<{ live: LiveAsrSession | null; context: LiveCallbackContext }> {
    const provider = this.provider
    const context: LiveCallbackContext = { sessionId: null, fatalError: null }
    const earlyErrors: Array<{ sessionId: string; message: string }> = []
    if (!provider?.openLive) return { live: null, context }
    const live = await provider.openLive({ ...this.startOptions!, runId: ++sequence }, {
      onResult: (result) => {
        if (generation !== this.generation || context.fatalError !== null) return
        this.receiveLiveResult(generation, result)
      },
      onError: (error) => {
        if (generation !== this.generation || context.fatalError !== null) return
        if (context.sessionId === null) {
          earlyErrors.push({ sessionId: error.sessionId, message: error.message })
          return
        }
        if (error.sessionId !== context.sessionId) return
        context.fatalError = error.message
        this.handleLiveFailure(generation, error.sessionId, error.message)
      },
      onWarning: (warning) => {
        if (generation !== this.generation || context.fatalError !== null) return
        if (this.liveSessionId !== null && warning.sessionId !== this.liveSessionId) return
        this.acceptAsrWarning(generation, warning.code)
      },
    })
    const earlyFatal = live
      ? earlyErrors.find((entry) => entry.sessionId === live.sessionId)
      : earlyErrors[0]
    if (earlyFatal) context.fatalError = earlyFatal.message
    if (live) context.sessionId = live.sessionId
    return { live, context }
  }

  private async open(generation: number, reuseSnapshot = false) {
    try {
      const resolution = this.resolveAsrResolution()
      if (!this.leased) {
        await this.dependencies.acquire(resolution.mode)
        this.leased = true
      }
      if (generation !== this.generation) return
      const asrOnly = this.options!.asrOnly
      if (!reuseSnapshot) {
        const provider = this.sessionProvider(resolution)
        const chosen = Boolean(this.options?.aiProfileId?.trim())
        const serverAiSource = provider.mode === 'server' && !asrOnly && !chosen
          ? this.startOptions?.serverAiSource ?? await readStoredServerAiSource()
          : undefined
        // A cloud profile only describes cloud recognition; Local and Server modes keep
        // their own engine and must not fail because the cloud profile list is unavailable.
        if (this.asrProfileSnapshot === undefined) {
          this.asrProfileSnapshot = provider.mode === 'cloud_api'
            ? await this.resolveAsrProfileSnapshot(resolution)
            : null
        }
        const shouldLoadAi = !asrOnly && (
          provider.mode !== 'server'
          || chosen
          || resolveAiPolishRoute({
            workMode: 'server',
            serverAiSource: serverAiSource ?? 'managed',
            selectionAiChosen: false,
          }) === 'client'
        )
        if (shouldLoadAi && this.aiConfigSnapshot === undefined) {
          this.aiConfigSnapshot = await this.resolveAiConfigSnapshot()
        }
        if (generation !== this.generation) return
        const [presets, language, hotwords, maxSegmentSeconds, dual, liveRecognitionEnabled, deepgramLeadingContext, transcriptEnabled, transcriptDir] = await Promise.all([
          asrOnly ? Promise.resolve([]) : getPromptPresets(),
          getSystemAudioSourceLanguage(),
          loadActiveHotwords(),
          getSystemAudioMaxSegmentSeconds(),
          getSystemAudioDualSubtitles(),
          getSetting<boolean>('systemAudio.liveRecognitionEnabled'),
          getSetting<boolean>('systemAudio.deepgramLeadingContext'),
          getSetting<boolean>('systemAudio.transcriptEnabled'),
          getSetting<string>('systemAudio.transcriptDir'),
        ])
        if (generation !== this.generation) return
        this.plan = segmentPlan(maxSegmentSeconds)
        this.segmenter = this.createSegmenter()
        this.dual = dual && !asrOnly
        this.deepgramLeadingContext = deepgramLeadingContext === true
        if (this.freshStart) {
          this.freshStart = false
          if (transcriptEnabled === true) {
            this.journal = new SubtitleTranscriptJournal({
              dir: typeof transcriptDir === 'string' ? transcriptDir : '',
              startedAt: Date.now(),
              untranslatedMarker: t('systemAudio.transcriptUntranslatedMarker'),
              onWriteError: (message) => this.reportJournalFailure(message),
            })
            this.journalSequence = 0
          }
        }
        // Both provider snapshots belong to this session. Empty profile choices keep
        // active-profile behavior, while Server mode still freezes its route input.
        const frozenProviders = {
          ...(this.asrProfileSnapshot ? { asrProfile: this.asrProfileSnapshot } : {}),
          ...(serverAiSource !== undefined ? { serverAiSource } : {}),
          ...(!asrOnly && this.aiConfigSnapshot
            ? { subtitleAiConfig: this.aiConfigSnapshot, subtitleAiChosen: chosen }
            : {}),
        }
        if (asrOnly) {
          this.startOptions = { systemPrompt: '', language, hotwords: [...hotwords], disableAi: true, aiMinDurationSec: 0, requireTranslation: false, disableStreaming: true, aiOutcomeLog: false, ...frozenProviders }
        } else {
          const targetLanguage = this.options!.targetLanguage
          if (!presets.some((preset) => preset.id === `${TRANSLATION_PRESET_PREFIX}${targetLanguage}`)) throw new Error(t('systemAudio.notReady'))
          this.startOptions = { systemPrompt: buildSubtitlePrompt(subtitleLanguageName(targetLanguage)), language, hotwords: [...hotwords], disableAi: false, aiMinDurationSec: 0, requireTranslation: true, disableStreaming: true, aiOutcomeLog: false, ...frozenProviders }
        }
        this.provider = provider
        // The model recorded for the trace must be the one the engine actually uses:
        // a saved local choice, or the dictation model when following Local.
        this.localModelId = provider.mode === 'local'
          ? (resolution.localModelId || await getSetting<string>('localAsr.modelId'))
          : ''
        this.liveRequired = isLiveOnlyAsrProvider(this.asrProfileSnapshot?.provider ?? '')
        const asrProvider = this.asrProfileSnapshot?.provider ?? ''
        const liveSourceLanguageError = validateLiveSourceLanguage(asrProvider, language)
        if (liveSourceLanguageError) {
          const label = findAsrProvider(asrProvider)?.label ?? asrProvider
          const message = t(liveSourceLanguageError, { label })
          this.fail(message, message)
          return
        }
        this.liveRequested = this.liveRequired || (liveRecognitionEnabled === true && typeof this.provider.openLive === 'function')
        this.liveSelected = false
        this.snapshot = { ...this.snapshot, liveRecognition: false }
      }
      if (generation !== this.generation) return
      if (this.provider?.mode === 'local') this.dependencies.assertLocalAdmission?.()
      const provider = this.provider
      if (!provider) throw new Error(t('systemAudio.notReady'))
      await provider.connect({
        onReady: (ready) => {
          if (generation !== this.generation) return
          if (!ready.asr || (!asrOnly && provider.mode === 'server' && !ready.llm && !this.usesClientTranslation())) {
            this.fail(t('systemAudio.notReady'))
          }
        },
        onASR: (result) => {
          if (generation !== this.generation || !this.activeJob || !this.activeCut) return
          this.acceptAsrWarning(generation, result.asrWarning)
          if (asrOnly) {
            setPipelineActivity({ phase: 'listening', stageStartedAt: null })
            const caption = this.batchCaptionText(result.text.trim(), this.activeCut)
            if (caption) {
              this.publishedAsrJob = this.activeJob
              this.publishCaption(caption, generation)
            }
          } else {
            setPipelineActivity({ phase: 'translation', stageStartedAt: Date.now() })
            const original = this.batchCaptionText(result.text.trim(), this.activeCut)
            if (this.dual && original) this.publishSource(original, generation)
          }
        },
        onFinal: (result) => {
          if (generation !== this.generation || !this.activeJob || !this.activeCut) return
          this.acceptAsrWarning(generation, result.asrWarning)
          const jobId = this.activeJob
          setPipelineActivity({ phase: 'listening', stageStartedAt: null })
          const cut = this.activeCut
          const raw = result.asrText.trim()
          const text = this.batchCaptionText(raw, cut)
          if (!text) {
            addRuntimeEvent('info', 'system-audio', 'Subtitle fragment empty', {
              reason: raw ? 'cut_marker_only' : 'no_text',
              speechMs: this.spanSpeechMs(),
            })
            failRun(this.activeRunId, 'empty')
            return
          }
          // The next piece may continue this text only once it is final, so the chain advances here.
          this.lastRecognizedPiece = { sequence: cut.sequence, text }
          const recognized: FinalResult = { ...result, asrText: text }
          // One speech-order sequence per recognized fragment: a translation that settles, drops, or is
          // cancelled later than a following one still reaches the journal in speech order.
          const transcriptSequence = ++this.journalSequence
          if (asrOnly) {
            this.consecutiveFailures = 0
            const caption = text
            const runId = isPipelineDebugEnabled() ? this.activeRunId : null
            const finishDetails = this.finishDetails(recognized, caption)
            this.journal?.record({
              sequence: transcriptSequence,
              startedAt: this.activeSpan?.startedAt ?? Date.now(),
              original: caption,
              translation: null,
              untranslated: false,
            })
            if (this.publishedAsrJob !== jobId) {
              this.publishedAsrJob = jobId
              this.publishCaption(caption, generation, runId, finishDetails)
            } else if (this.activeRunId !== null) {
              finishRun(this.activeRunId, finishDetails)
            }
            return
          }
          if (this.activeSpan) this.recent.push(text, this.activeSpan)
          // Client-AI modes detach the translation from this run, so the next segment's ASR can start
          // while this text is still being translated.
          if (this.activeSplit) {
            this.enqueueTranslation(recognized, transcriptSequence)
            this.pumpTranslation()
            return
          }
          this.publishTranslationOutcome(recognized, this.activeRunId, generation, undefined, {
            sequence: transcriptSequence,
            span: this.activeSpan ?? undefined,
          })
        },
        onDone: () => {
          if (generation !== this.generation || !this.activeJob) return
          this.finishJob(generation)
        },
        onError: (message) => {
          if (generation !== this.generation) return
          const described = describeProviderError(message)
          const reason = described.message
          // An error outside any job (connection, readiness) cannot be skipped over.
          if (!this.activeJob) { this.fail(reason); return }
          failRun(this.activeRunId, 'failed', reason)
          addRuntimeEvent('warn', 'system-audio', 'Subtitle fragment skipped', {
            reason: 'recognition_error',
            speechMs: this.spanSpeechMs(),
            code: described.code,
          })
          this.skipFragment(generation, reason, reason)
        },
        onWarning: (code) => this.acceptAsrWarning(generation, code),
      })
      if (generation !== this.generation) return
      if (!provider.isReady()) throw new Error(t('systemAudio.notReady'))
      if (this.liveRequested) {
        if (!provider.openLive) throw new Error(t('systemAudio.notReady'))
        let live: LiveAsrSession | null
        try {
          const opened = await this.openLiveHandle(generation)
          if (generation !== this.generation) {
            if (opened.live) {
              try {
                await opened.live.close()
              } catch (error) {
                this.preserveUnclosedLiveHandle(opened.live)
                throw error
              }
            }
            return
          }
          if (opened.context.fatalError !== null) {
            if (opened.live) {
              try {
                await opened.live.close()
              } catch (error) {
                if (generation !== this.generation) {
                  this.preserveUnclosedLiveHandle(opened.live)
                  throw error
                }
                this.liveSession = opened.live
                this.liveSessionId = opened.live.sessionId
                this.fail(t('systemAudio.cleanupFailed'), errorMessage(error))
                return
              }
            }
            if (generation !== this.generation) return
            throw new Error(opened.context.fatalError)
          }
          live = opened.live
        } catch (error) {
          // A specific provider code on the open (for example a rejected key) is the
          // explanation the user needs; the general catch would replace it with "not ready"
          // because liveRequested is already set. A bare connect_failed keeps "not ready": the
          // native side also uses it for internal open rejections, such as a previous live
          // session that is still closing, where "couldn't connect" would send the user to
          // check a network that is fine. Every other open failure keeps that message too.
          const described = hasErrorEnvelope(error) ? describeProviderError(error) : null
          if (generation === this.generation && described && described.code !== 'connect_failed') {
            this.fail(described.message, String(error))
            return
          }
          throw error
        }
        if (generation !== this.generation) {
          if (live) await live.close()
          return
        }
        if (!live) {
          if (this.liveRequired || reuseSnapshot) throw new Error(t('systemAudio.notReady'))
          this.liveRequested = false
          this.liveSelected = false
          this.liveAccumulator = null
          this.snapshot = { ...this.snapshot, liveRecognition: false, liveOriginal: '' }
        } else {
          this.liveSession = live
          this.liveSessionId = live.sessionId
          this.liveSelected = true
          this.liveReconnectAttempts = 0
          this.liveConnectedAt = performance.now()
          this.liveAccumulator = new LiveSpeechAccumulator({
            language: this.startOptions?.language ?? '',
            targetMs: this.plan.hardFrames * FRAME_MS,
          })
          this.snapshot = { ...this.snapshot, liveRecognition: true, liveOriginal: '' }
          this.listeners.forEach((listener) => listener())
        }
      }
      if (generation !== this.generation) return
      const showId = await this.dependencies.overlay.present(this.overlayPayload())
      if (generation !== this.generation) return
      if (!showId) throw new Error(t('systemAudio.captureFailed'))
      const captureId = ++sequence
      this.captureId = captureId
      this.captureStartIssued = false
      // The run starts before the frame listener exists: frames may arrive before start_system_audio_capture
      // resolves, and a failure while it is pending still writes the summary.
      this.beginListeningRun()
      for (const [event, handler] of [
        ['system-audio-frame', (payload: unknown) => this.receiveFrame(payload as SystemAudioFrame, generation, captureId)],
        ['system-audio-live-idle', (payload: unknown) => this.receiveLiveIdle(payload as SystemAudioLiveIdle, generation, captureId)],
        ['system-audio-capture-timing-error', (payload: unknown) => {
          const error = payload as SystemAudioCaptureTimingError
          if (generation === this.generation && this.liveSelected && error.sessionId === captureId) {
            this.fail(t('systemAudio.captureTimingUnavailable'), error.message)
          }
        }],
        ['system-audio-error', (payload: unknown) => {
          const error = payload as { sessionId: number; message: string }
          if (error.sessionId === captureId) this.fail(t('systemAudio.captureFailed'), error.message)
        }],
      ] as const) {
        const unlisten = await bridge.listen<unknown>(event, (data) => {
          if (generation === this.generation) handler(data.payload)
        })
        if (generation !== this.generation) { unlisten(); return }
        this.unlisteners.push(unlisten)
      }
      if (provider.mode === 'local') this.dependencies.assertLocalAdmission?.()
      this.captureStartIssued = true
      let settleCaptureStart!: () => void
      const captureStartCompletion = new Promise<void>((resolve) => { settleCaptureStart = resolve })
      this.captureStartCompletion = captureStartCompletion
      try {
        await bridge.invoke<void>('start_system_audio_capture', { sessionId: captureId, deviceId: this.options!.deviceId || null })
      } finally {
        settleCaptureStart()
        if (this.captureStartCompletion === captureStartCompletion) this.captureStartCompletion = null
      }
        if (generation !== this.generation) {
          await this.stopNativeCapture()
          return
        }
      this.publish({ state: 'listening' })
      setPipelineActivity({ phase: 'listening', segmentMs: 0, stageStartedAt: null })
    } catch (error) {
      if (generation === this.generation) {
        this.fail(this.liveRequested
          ? t('systemAudio.notReady')
          : !this.leased ? t('systemAudio.busy') : this.captureId ? t('systemAudio.captureFailed') : t('systemAudio.notReady'), String(error))
      }
    }
  }

  private receiveFrame(frame: SystemAudioFrame, generation = this.generation, captureId = this.captureId) {
    if (generation !== this.generation || captureId !== this.captureId || frame.sessionId !== captureId
      || !['starting', 'listening'].includes(this.snapshot.state)) return
    let audio: Uint8Array
    try {
      audio = base64ToUint8Array(frame.audioB64)
      if (audio.byteLength !== FRAME_BYTES || !Number.isFinite(frame.speechProbability)) throw new Error('Invalid system-audio frame')
    } catch (error) { this.fail(t('systemAudio.captureFailed'), String(error)); return }

    if (frame.discontinuity) {
      countDiscontinuity()
      if (this.liveSelected) {
        this.recoverLiveAfterDiscontinuity()
        return
      }
      this.closeSpeechAtDiscontinuity()
    }

    const now = Date.now()
    if (this.liveSelected) {
      const accumulator = this.liveAccumulator
      if (!accumulator) {
        this.fail(t('systemAudio.notReady'), 'Live recognition state is unavailable')
        return
      }
      const inspected = accumulator.inspectFrame(frame)
      if (inspected.kind === 'error') {
        this.failLiveRecognition(inspected.error)
        return
      }
      if (inspected.kind === 'duplicate') return
      if (inspected.closeGap) this.closeLiveGap()
      accumulator.recordFrame(inspected)
    } else if (this.lastFrameAt) {
      const gapMs = now - this.lastFrameAt
      if (gapMs >= FRAME_RECEIVE_GAP_MS) this.closeGap(gapMs)
      else if (this.segmenter.isSpeechOpen()) noteSpeechFrameGap(gapMs)
    }
    if (this.snapshot.state === 'error') {
      countFrame(audio.byteLength)
      return
    }
    const speechFrame: SubtitleFrame = { audio, probability: frame.speechProbability }
    if (this.liveSelected) {
      countFrame(audio.byteLength, { phase: 'listening', segmentMs: this.liveAccumulator?.audioMs ?? 0 })
      this.sendLiveFrame(audio, generation)
      return
    }
    this.lastFrameAt = now
    if (this.gapTimer) clearTimeout(this.gapTimer)
    // Measure from the last frame, so a timer that fires late (a frozen event loop) still reports the real stall.
    this.gapTimer = setTimeout(() => {
      if (generation !== this.generation) return
      this.closeGap(Date.now() - this.lastFrameAt)
    }, FRAME_RECEIVE_GAP_MS)
    // Capture-driven phases must stay out of the way while a queued ASR or translation job is in flight,
    // otherwise the next captured frame immediately hides the stage that stageElapsedMs is timing.
    const processing = this.activeJob !== 0 || this.translating !== null
    const result = this.segmenter.push(speechFrame)
    countFrame(audio.byteLength, processing ? undefined : {
      phase: result.segmentMs ? 'speech' : 'listening',
      segmentMs: result.segmentMs,
    })
    if (result.sealed) this.enqueueSegment(result.sealed)
  }

  private sendLiveFrame(audio: Uint8Array, generation: number) {
    const live = this.liveSession
    const accumulator = this.liveAccumulator
    if (!accumulator || !this.liveSelected || generation !== this.generation) return
    if (!live || this.liveReconnect) {
      accumulator.markFrameDropped()
      return
    }
    let sent = false
    try {
      live.sendAudio(audio.buffer as ArrayBuffer)
      sent = generation === this.generation && live === this.liveSession && this.liveReconnect === null
    } catch (error) {
      this.handleLiveFailure(generation, live.sessionId, errorMessage(error))
    }
    if (generation !== this.generation) return
    if (!sent) {
      accumulator.markFrameDropped()
      return
    }
    const sendResult = accumulator.markFrameSent(audio)
    // A target crossing during silence must not flush the stream: Deepgram would finalize a
    // stray word into a phrase of its own. Flush only while speech is actually pending.
    // The flush answer confirms the whole window and commits it as one caption; committing a
    // confirmed prefix here would make that answer publish the tail as a second, replacing caption.
    if (!sendResult.targetCrossed || !sendResult.pendingText) return
    this.requestLiveFinalize(generation, 'cap')
  }

  private receiveLiveIdle(idle: SystemAudioLiveIdle, generation: number, captureId: number) {
    if (generation !== this.generation || !this.liveSelected || !['starting', 'listening'].includes(this.snapshot.state)
      || idle.sessionId !== captureId || idle.sessionId !== this.captureId) return
    const accumulator = this.liveAccumulator
    if (!accumulator) {
      this.fail(t('systemAudio.notReady'), 'Live recognition state is unavailable')
      return
    }
    const outcome = accumulator.acceptIdle(idle)
    if (outcome.kind === 'error') {
      this.failLiveRecognition(outcome.error)
      return
    }
    if (outcome.kind === 'closeGap') this.closeLiveGap()
  }

  private receiveLiveResult(generation: number, result: LiveAsrResult) {
    if (generation !== this.generation || !this.liveSelected || this.liveSessionId !== result.sessionId) return
    const accumulator = this.liveAccumulator
    if (!accumulator) {
      this.fail(t('systemAudio.notReady'), 'Live recognition state is unavailable')
      return
    }
    const outcome = accumulator.acceptResult(result, Date.now())
    if (outcome.kind === 'error') {
      this.failLiveRecognition(outcome.error)
      return
    }
    if (outcome.kind === 'ignored') return
    if (outcome.kind === 'updated') {
      this.publish({ liveOriginal: this.retainedLiveOriginal(outcome.liveOriginal) })
      return
    }
    if (outcome.matchedFinalizeRequest) accumulator.consumeFinalizeRequest(outcome.matchedFinalizeRequest)
    this.commitLivePhrase(outcome.boundaryAudioMs, outcome.closeReason, outcome.targetStartMs)
  }

  private failLiveRecognition(error: LiveRecognitionError) {
    switch (error.kind) {
      case 'overflow':
        this.fail(t('systemAudio.livePhraseOverflow'))
        return
      case 'timingUnavailable':
        this.fail(t('systemAudio.liveTimingUnavailable'))
        return
      case 'frameTiming':
      case 'anchor':
      case 'frameSequence':
      case 'idle':
      case 'resultRange':
        this.fail(t('systemAudio.notReady'), error.detail)
        return
      default: {
        const unreachable: never = error.kind
        throw new Error(`Unhandled live recognition error: ${unreachable}`)
      }
    }
  }

  private commitLivePhrase(boundaryAudioMs: number, closeReason: SegmentCloseReason, targetStartMs = this.liveAccumulator?.audioMs ?? 0) {
    const accumulator = this.liveAccumulator
    if (!accumulator) return
    // Only a length cut lands mid-speech; a pause or gap already ends the caption where the speaker stopped.
    const prepared = accumulator.prepareCommit(boundaryAudioMs, targetStartMs, closeReason === 'cap')
    if (prepared.kind === 'none') return
    if (prepared.kind === 'error') {
      this.failLiveRecognition(prepared.error)
      return
    }
    const generation = this.generation
    let job: TranslationJob | null = null
    let recognitionOnlyResult: {
      caption: string
      phraseId: number
      runId: number | null
      finishDetails: PipelineFinishDetails
    } | null = null

    if (prepared.text && prepared.startedAt !== null && prepared.endedAt !== null) {
      const text = prepared.text
      const sourceSpan = { startedAt: prepared.startedAt, endedAt: prepared.endedAt }
      const context = this.translationContext(sourceSpan)
      const phraseId = ++sequence
      const transcriptSequence = ++this.journalSequence
      const asrMs = Math.max(0, (prepared.confirmedAt ?? Date.now()) - sourceSpan.endedAt)
      const speechMs = Math.max(0, sourceSpan.endedAt - sourceSpan.startedAt)
      const asrEngine = prepared.asrEngine || 'deepgram'
      const asrModel = prepared.asrModel
      const runId = beginRun({
        mode: this.provider?.mode ?? 'unknown',
        speechMs,
        closeReason,
        recognitionKind: 'live',
        asrOnly: this.options?.asrOnly ?? false,
      })
      this.recent.push(text, sourceSpan)
      if (this.options?.asrOnly) {
        const caption = text
        const finishDetails: PipelineFinishDetails = {
          asrMs,
          llmMs: 0,
          asrEngine,
          asrModel,
          asrChars: text.length,
          captionChars: caption.length,
        }
        this.consecutiveFailures = 0
        recognitionOnlyResult = { caption, phraseId, runId, finishDetails }
        this.journal?.record({
          sequence: transcriptSequence,
          startedAt: sourceSpan.startedAt,
          original: text,
          translation: null,
          untranslated: false,
        })
      } else {
        job = {
          runId,
          asrText: text,
          asrMs,
          durationSec: speechMs / 1000,
          speechMs,
          context,
          asrEngine,
          asrModel,
          phraseId,
          sourceSpan,
          journalSequence: transcriptSequence,
        }
      }
    }

    const liveOriginal = accumulator.completeCommit(prepared).liveOriginal
    this.clearLiveSettleFallback()
    if (recognitionOnlyResult) {
      this.publish({
        caption: recognitionOnlyResult.caption,
        captionNotice: '',
        source: '',
        warning: this.currentWarning(),
        liveOriginal,
      }, recognitionOnlyResult.runId, recognitionOnlyResult.finishDetails)
      this.holdCaption(generation, recognitionOnlyResult.phraseId)
    } else if (this.dual) {
      this.publish({ liveOriginal })
    } else {
      this.publish({ liveOriginal: this.retainedLiveOriginal(liveOriginal || prepared.text) })
    }
    if (job) {
      this.enqueueTranslation(job)
      this.pumpTranslation()
    }
  }

  private requestLiveFinalize(generation: number, reason: SegmentCloseReason) {
    const live = this.liveSession
    const accumulator = this.liveAccumulator
    if (!live || !accumulator) return
    const request = accumulator.registerFinalize(reason)
    if (!request) return
    this.armLiveSettleFallback(generation, request)
    void live.finalize().catch((error: unknown) => {
      if (generation === this.generation && live === this.liveSession) {
        this.handleLiveFailure(generation, live.sessionId, errorMessage(error))
      }
    })
  }

  // The provider's flush answer carries the whole phrase, and the regular result path publishes it.
  // This fallback settles the confirmed text anyway when that answer is late or lost, so a stalled
  // stream cannot freeze captions; it never promotes interim text.
  private armLiveSettleFallback(generation: number, request: LiveFinalizeRequest) {
    this.clearLiveSettleFallback()
    this.liveSettleTimer = setTimeout(() => {
      this.liveSettleTimer = null
      if (generation !== this.generation) return
      const accumulator = this.liveAccumulator
      if (!accumulator || !this.liveSelected) return
      const boundary = accumulator.confirmedBoundaryMs
      if (boundary === null) return
      // A cap flush settles on its window grid, exactly like its answer; a pause anchors at the
      // current frontier, as its answer does.
      const targetStartMs = request.closeReason === 'cap' ? request.targetStartMs : accumulator.audioMs
      addRuntimeEvent('warn', 'system-audio', 'Live flush answer is late; settling confirmed speech', { reason: request.closeReason })
      this.commitLivePhrase(boundary, request.closeReason, targetStartMs)
    }, LIVE_SETTLE_FALLBACK_MS)
  }

  private clearLiveSettleFallback() {
    if (this.liveSettleTimer) clearTimeout(this.liveSettleTimer)
    this.liveSettleTimer = null
  }

  private failLiveError(message: string) {
    this.fail(message ? describeProviderError(message).message : t('systemAudio.notReady'), message || undefined)
  }

  private handleLiveFailure(generation: number, sessionId: string, message: string) {
    if (generation !== this.generation || !this.liveSelected) return
    if (this.liveSessionId === null || sessionId !== this.liveSessionId) return
    if (this.liveReconnect) return
    if (!isLiveReconnectRetryable(message)) {
      this.failLiveError(message)
      return
    }
    if (performance.now() - this.liveConnectedAt >= LIVE_RECONNECT_STABLE_MS) this.liveReconnectAttempts = 0
    if (this.liveReconnectAttempts >= LIVE_RECONNECT_DELAYS_MS.length) {
      this.failLiveError(message)
      return
    }
    const oldSession = this.liveSession
    const state: LiveReconnectState = { lastError: message, timer: null }
    this.liveReconnect = state
    this.liveSession = null
    this.liveSessionId = null
    this.clearLiveSettleFallback()
    // Confirmed speech before the drop is still valid; the unfinished interim tail belongs to
    // the lost socket and cannot be continued by its replacement.
    const accumulator = this.liveAccumulator
    if (accumulator) {
      const hadLiveText = accumulator.liveOriginal !== ''
      accumulator.discardInterim()
      const boundary = accumulator.confirmedBoundaryMs
      if (boundary !== null) this.commitLivePhrase(boundary, 'gap', accumulator.audioMs)
      else if (hadLiveText) {
        this.lastLiveOriginal = ''
        this.publish({ liveOriginal: '' })
      }
    }
    if (generation !== this.generation || this.liveReconnect !== state) return
    addRuntimeEvent('warn', 'system-audio', 'Live ASR connection lost; reconnecting', {
      error: message || undefined,
      sessionId,
    })
    this.setLiveReconnectWork(this.closeOldLiveAndReconnect(generation, state, oldSession))
  }

  private setLiveReconnectWork(operation: Promise<void>) {
    this.liveReconnectWork = operation
    void operation.catch(() => { }).finally(() => {
      if (this.liveReconnectWork === operation) this.liveReconnectWork = null
    })
  }

  private closeLiveSessionForReconnect(session: LiveAsrSession | null): Promise<void> {
    const provider = this.provider
    if (provider?.closeLive) return provider.closeLive()
    return session ? session.close() : Promise.resolve()
  }

  private preserveUnclosedLiveHandle(live: LiveAsrSession | null) {
    if (this.liveSession === null && live) {
      this.liveSession = live
      this.liveSessionId = live.sessionId
    }
  }

  private async closeOldLiveAndReconnect(generation: number, state: LiveReconnectState, oldSession: LiveAsrSession | null) {
    try {
      await this.closeLiveSessionForReconnect(oldSession)
    } catch (error) {
      if (generation !== this.generation || this.liveReconnect !== state) {
        this.preserveUnclosedLiveHandle(oldSession)
        throw error
      }
      this.liveSession = oldSession
      this.liveSessionId = oldSession?.sessionId ?? null
      this.fail(t('systemAudio.cleanupFailed'), errorMessage(error))
      return
    }
    if (generation !== this.generation || this.liveReconnect !== state) return
    this.scheduleLiveReconnect(generation, state)
  }

  private scheduleLiveReconnect(generation: number, state: LiveReconnectState) {
    if (generation !== this.generation || this.liveReconnect !== state) return
    if (this.liveReconnectAttempts >= LIVE_RECONNECT_DELAYS_MS.length) {
      this.failLiveError(state.lastError)
      return
    }
    const delay = LIVE_RECONNECT_DELAYS_MS[this.liveReconnectAttempts]!
    this.liveReconnectAttempts += 1
    state.timer = setTimeout(() => {
      state.timer = null
      if (generation !== this.generation || this.liveReconnect !== state) return
      this.setLiveReconnectWork(this.performLiveReconnect(generation, state))
    }, delay)
  }

  private async performLiveReconnect(generation: number, state: LiveReconnectState) {
    const provider = this.provider
    if (!provider?.openLive || !this.liveSelected) {
      if (generation === this.generation && this.liveReconnect === state) this.fail(t('systemAudio.notReady'))
      return
    }
    let opened: { live: LiveAsrSession | null; context: LiveCallbackContext }
    try {
      opened = await this.openLiveHandle(generation)
    } catch (error) {
      if (generation !== this.generation || this.liveReconnect !== state) return
      this.handleLiveReconnectFailure(generation, state, errorMessage(error))
      return
    }
    if (generation !== this.generation || this.liveReconnect !== state || !this.liveSelected) {
      if (opened.live) {
        try {
          await opened.live.close()
        } catch (error) {
          this.preserveUnclosedLiveHandle(opened.live)
          throw error
        }
      }
      return
    }
    if (opened.context.fatalError !== null) {
      if (opened.live) {
        try {
          await opened.live.close()
        } catch (error) {
          if (generation !== this.generation || this.liveReconnect !== state) {
            this.preserveUnclosedLiveHandle(opened.live)
            throw error
          }
          this.liveSession = opened.live
          this.liveSessionId = opened.live.sessionId
          this.fail(t('systemAudio.cleanupFailed'), errorMessage(error))
          return
        }
      }
      if (generation !== this.generation || this.liveReconnect !== state) return
      this.handleLiveReconnectFailure(generation, state, opened.context.fatalError)
      return
    }
    if (!opened.live) {
      this.fail(t('systemAudio.notReady'))
      return
    }
    const live = opened.live
    this.liveSession = live
    this.liveSessionId = live.sessionId
    this.liveAccumulator?.beginLiveSocket()
    this.liveReconnect = null
    this.liveConnectedAt = performance.now()
    addRuntimeEvent('info', 'system-audio', 'Live ASR reconnected', { sessionId: live.sessionId })
  }

  private handleLiveReconnectFailure(generation: number, state: LiveReconnectState, message: string) {
    if (generation !== this.generation || this.liveReconnect !== state) return
    if (!isLiveReconnectRetryable(message)) {
      this.failLiveError(message)
      return
    }
    state.lastError = message
    this.scheduleLiveReconnect(generation, state)
  }

  private cancelLiveReconnect() {
    const state = this.liveReconnect
    if (state?.timer) clearTimeout(state.timer)
    this.liveReconnect = null
  }

  private closeLiveGap() {
    const accumulator = this.liveAccumulator
    if (!this.liveSelected || !accumulator) return
    // Like the target flush, a pause settles through the provider's answer: committing the
    // confirmed prefix here would leave that answer to publish the tail as a second caption.
    if (accumulator.shouldFinalizeOnGap()) this.requestLiveFinalize(this.generation, 'gap')
  }

  private recoverLiveAfterDiscontinuity() {
    if (this.liveRecovery) return
    const generation = ++this.generation
    this.liveDiscontinuityWarning = t('systemAudio.discontinuity')
    this.clearWork(true)
    this.publish({ state: 'starting', ...NO_CAPTION, liveRecognition: true, error: '', warning: this.currentWarning() })
    addRuntimeEvent('warn', 'system-audio', 'Audio gap; unfinished live speech discarded before restarting the capture epoch')

    const operation = (async () => {
      const provider = this.provider
      await this.cleanupCapture(true)
      if (generation !== this.generation) return
      if (provider && this.provider === provider) {
        provider.disconnect()
      }
      await this.begin(true, true)
    })()
    this.liveRecovery = operation
    void operation.catch((error: unknown) => {
      if (generation !== this.generation) return
      const detail = String(error)
      this.publish({ state: 'error', error: `${t('systemAudio.cleanupFailed')}: ${detail}`, warning: this.currentWarning() })
    }).finally(() => {
      if (this.liveRecovery === operation) this.liveRecovery = null
    })
  }

  // No frame arrived for `gapMs`: either playback stopped or frame delivery stalled. The two look the same here, but
  // the last frame tells them apart for diagnostics: a voiced one means speech was cut off mid-way.
  private closeGap(gapMs: number) {
    if (this.gapTimer) clearTimeout(this.gapTimer)
    this.gapTimer = null
    if (this.liveSelected) {
      this.closeLiveGap()
      this.lastFrameAt = 0
      return
    }
    if (this.segmenter.isSpeechOpen()) noteSpeechFrameGap(gapMs)
    // A continuation with no buffered frames or only silence has no speech to cut; counting it
    // would add a stall cut that never closed a segment.
    if (this.listeningRun && this.segmenter.speechOpenMs() > 0) this.listeningRun.stallCuts += 1
    const sealed = this.segmenter.closeGap()
    if (sealed) this.enqueueSegment(sealed)
    this.lastFrameAt = 0
  }

  private enqueueSegment(segment: SealedSubtitleSegment) {
    this.dropOldestToFit(segment.audio.byteLength)
    const runId = beginRun({ mode: this.provider?.mode ?? 'unknown', speechMs: segment.speechMs, closeReason: segment.closeReason, asrOnly: this.options?.asrOnly ?? false })
    const endedAt = Date.now()
    this.batchSequence++
    this.queue.push({
      audio: segment.audio,
      runId,
      startedAt: endedAt - segment.speechMs,
      endedAt,
      sequence: this.batchSequence,
      closeReason: segment.closeReason,
      continuesPrevious: segment.continuesPrevious,
      contextAudio: segment.contextAudio,
    })
    this.queuedBytes += segment.audio.byteLength
    if (this.listeningRun) this.listeningRun.sent += 1
    this.publishQueueDepth()
    this.processNext()
  }

  // Captions older than the speech now playing are worthless, so when processing falls behind the oldest waiting
  // speech is dropped to bound the backlog; the session keeps listening.
  private dropOldestToFit(incomingBytes: number) {
    let droppedPieces = 0
    let droppedSpeechMs = 0
    while (this.queue.length && this.queuedBytes + incomingBytes > MAX_PENDING_BYTES) {
      const oldest = this.queue.shift()!
      this.queuedBytes -= oldest.audio.byteLength
      failRun(oldest.runId, 'failed', 'dropped: processing is behind playback')
      droppedPieces += 1
      droppedSpeechMs += Math.max(0, oldest.endedAt - oldest.startedAt)
    }
    if (droppedPieces) {
      addRuntimeEvent('warn', 'system-audio', 'Subtitle speech dropped', {
        reason: 'recognition_behind',
        pieces: droppedPieces,
        speechMs: droppedSpeechMs,
      })
      this.publish({ warning: this.liveSelected
        ? this.currentWarning(t('systemAudio.behind'))
        : t('systemAudio.behind') })
    }
  }

  // Ends the active job and, once the provider is done with its callback, starts the next queued one.
  private finishJob(generation: number) {
    setPipelineActivity({ phase: 'listening', stageStartedAt: null })
    this.activeJob = 0
    this.activeSpan = null
    this.activeCut = null
    this.activeContext = undefined
    this.activeSplit = false
    this.publishedAsrJob = 0
    this.activeRunId = null
    if (this.processingTimer) clearTimeout(this.processingTimer)
    this.processingTimer = null
    // Providers finalize their run after onDone returns. Never start a new run inside that callback.
    queueMicrotask(() => {
      if (generation !== this.generation) return
      this.processNext()
      this.pumpTranslation()
    })
  }

  /** Counts a failed fragment and stops the session once too many failed in a row. Returns true when it stopped. */
  private recordFailure(message: string): boolean {
    if (++this.consecutiveFailures < MAX_CONSECUTIVE_FAILURES) return false
    this.fail(message)
    return true
  }

  // Gives up on the active fragment, tells the user, and moves on to the next one. A provider reports a failed job
  // with onError immediately followed by onDone (or without onDone at all); finishJob makes either order safe,
  // because the trailing onDone finds no active job.
  private skipFragment(generation: number, failure: string, reason = failure) {
    // The piece is skipped, not left in flight: when this failure ends the run, the summary must not
    // count it as cancelled.
    this.activeJob = 0
    if (this.recordFailure(failure)) return
    const fragmentWarning = t('systemAudio.fragmentSkipped', { reason })
    this.publish({ warning: this.liveSelected ? this.currentWarning(fragmentWarning) : fragmentWarning })
    this.finishJob(generation)
  }

  private processNext() {
    if (this.activeJob || !this.provider || !this.startOptions || !['starting', 'listening'].includes(this.snapshot.state)) return
    const job = this.queue.shift()
    if (!job) return
    this.queuedBytes -= job.audio.byteLength
    this.activeRunId = job.runId
    this.activeSpan = { startedAt: job.startedAt, endedAt: job.endedAt }
    const leading = this.leadingContextFor(job)
    this.activeCut = {
      sequence: job.sequence,
      closeReason: job.closeReason,
      continuesPrevious: job.continuesPrevious,
      leadingContext: leading !== null,
    }
    this.activeContext = this.translationContext(job)
    // Client-AI modes can translate in a separate lane; a managed server run cannot.
    this.activeSplit = !this.options?.asrOnly && this.usesClientTranslation()
    this.publishedAsrJob = 0
    markQueued(job.runId)
    this.publishQueueDepth()
    const generation = this.generation
    this.activeJob = ++sequence
    this.processingTimer = setTimeout(() => {
      if (generation !== this.generation || !this.activeJob) return
      if (this.activeRunId !== null) {
        failRun(this.activeRunId, 'timeout', t('systemAudio.timeout'))
        this.activeRunId = null
      }
      addRuntimeEvent('warn', 'system-audio', 'Subtitle fragment skipped', {
        reason: 'timeout',
        speechMs: this.spanSpeechMs(),
      })
      // Abandon the stuck run: after cancel() the provider drops anything it still returns for it.
      this.provider?.cancel()
      this.skipFragment(generation, t('systemAudio.timeout'), t('systemAudio.timeoutReason'))
    }, PROCESSING_TIMEOUT_MS)
    try {
      const startOptions: StartOptions = {
        ...this.startOptions,
        // A split run must not translate inside the provider: the translation lane owns that stage.
        disableAi: this.activeSplit || Boolean(this.startOptions.disableAi),
        textContext: this.activeContext,
        runId: this.activeJob,
        ...(leading ? { leadingContextMs: leading.leadingContextMs } : {}),
      }
      if (!this.provider.start(startOptions)) throw new Error('ASR did not start')
      setPipelineActivity({ phase: 'asr', stageStartedAt: Date.now() })
      const submitted = leading?.audio ?? job.audio
      this.provider.sendAudio(submitted.buffer as ArrayBuffer)
      if (!this.provider.stop()) throw new Error('ASR did not accept the segment')
    } catch (error) { this.fail(t('systemAudio.notReady'), String(error)) }
  }

  // The previous piece's tail is sent only when the experimental setting is on and the provider can drop its words, so
  // the recognizer hears the sentence continue. Otherwise the piece goes out plain, exactly as before. Span and
  // duration stay the spoken span.
  private leadingContextFor(job: SegmentJob): { audio: Uint8Array; leadingContextMs: number } | null {
    if (!this.deepgramLeadingContext || !job.contextAudio || this.provider?.acceptsLeadingContext?.() !== true) return null
    return {
      audio: withLeadingContext(job.audio, job.contextAudio),
      leadingContextMs: leadingContextMs(job.contextAudio.byteLength),
    }
  }

  // Cleans one batch piece's text. The chain is read, never advanced, here: onASR and onFinal of the same piece
  // must agree, and only onFinal records the cleaned text as the piece that the next one may continue.
  private batchCaptionText(text: string, cut: ActiveCut): string {
    const previous = this.lastRecognizedPiece
    // With context words the recognizer already heard the sentence, so the first letter keeps the case it was given.
    const continuesUnfinishedSentence = cut.continuesPrevious && !cut.leadingContext
      && previous !== null
      && previous.sequence === cut.sequence - 1
      && !endsSentence(previous.text)
    return cleanBatchCaptionText(text, {
      cutMidSpeech: cut.closeReason === 'pause' || cut.closeReason === 'cap',
      continuesUnfinishedSentence,
      language: this.startOptions?.language ?? '',
    })
  }

  // The speech recognized just before this segment, passed to the translation as read-only context.
  private translationContext(job: SegmentSpan): TextContext | undefined {
    if (this.provider?.acceptsTextContext?.() === false) return undefined
    const textBefore = this.recent.contextBefore(job.startedAt)
    return textBefore ? { source: SUBTITLE_CONTEXT_SOURCE, textBefore, selectedText: '', textAfter: '', selectionTruncated: false } : undefined
  }

  // Cloud API, local and custom-AI server modes run their AI stage on this client, so it can be a lane
  // of its own. A managed server run performs ASR and translation inside one server run. Only a translated
  // (non-asrOnly) session reaches this check, and its runs always require translation, which keeps even an
  // integrated-cleanup cloud engine (Qwen Omni) on the client route; so only server mode needs the route policy.
  private usesClientTranslation(): boolean {
    const provider = this.provider
    if (!provider) return false
    // Only an explicitly chosen translation service changes the route; a frozen
    // snapshot of the active provider leaves managed Server-mode AI managed.
    if (this.startOptions?.subtitleAiChosen) return true
    if (provider.mode !== 'server') return true
    return resolveAiPolishRoute({
      workMode: 'server',
      serverAiSource: this.startOptions?.serverAiSource ?? getRuntimeServerAiSource(),
      selectionAiChosen: false,
    }) === 'client'
  }

  private publishQueueDepth(): void {
    setQueueDepth(this.queue.length + this.translations.length)
  }

  private enqueueTranslation(result: FinalResult | TranslationJob, transcriptSequence?: number): void {
    const job: TranslationJob = 'runId' in result
      ? result
      : {
          runId: this.activeRunId,
          asrText: result.asrText,
          asrMs: result.asrMs,
          durationSec: result.durationSec,
          speechMs: this.spanSpeechMs(),
          context: this.activeContext,
          asrEngine: result.asrEngine,
          asrModel: result.asrModel,
          journalSequence: transcriptSequence,
          sourceSpan: this.activeSpan ? { ...this.activeSpan } : undefined,
        }
    this.translations.push(job)
    this.translationBacklogMs += job.speechMs
    // Translations older than the speech now playing are worthless; drop the oldest waiting ones to bound the
    // backlog, mirroring dropOldestToFit, and keep listening.
    let droppedPieces = 0
    let droppedSpeechMs = 0
    while (this.translations.length && this.translationBacklogMs > MAX_TRANSLATION_BACKLOG_MS) {
      const oldest = this.translations.shift()!
      this.translationBacklogMs -= oldest.speechMs
      failRun(oldest.runId, 'failed', 'dropped: translation is behind playback')
      this.recordUnfinishedTranscript(oldest)
      droppedPieces += 1
      droppedSpeechMs += oldest.speechMs
    }
    if (droppedPieces) {
      addRuntimeEvent('warn', 'system-audio', 'Subtitle speech dropped', {
        reason: 'translation_behind',
        pieces: droppedPieces,
        speechMs: droppedSpeechMs,
      })
      this.publish({ warning: this.liveSelected
        ? this.currentWarning(t('systemAudio.behind'))
        : t('systemAudio.behind') })
    }
    this.publishQueueDepth()
  }

  // One translation at a time, in speech order: captions must follow each other the way they were spoken.
  private pumpTranslation(): void {
    if (this.translating || !this.translations.length || !['starting', 'listening'].includes(this.snapshot.state)) return
    const job = this.translations.shift()!
    this.translationBacklogMs = Math.max(0, this.translationBacklogMs - job.speechMs)
    this.publishQueueDepth()
    markQueued(job.runId)
    this.translating = job
    this.lastPartialAt = 0
    if (job.phraseId !== undefined) {
      if (this.captionTimer) clearTimeout(this.captionTimer)
      this.captionTimer = null
      this.settledCaptionPhraseId = job.phraseId
      if (this.dual) {
        // Dual mode pairs the incoming original with its own pending translation; the previous
        // translation must never sit under the next phrase's original.
        this.publish({ caption: '', captionNotice: '', source: job.asrText, warning: this.currentWarning() })
      }
      // Single-subtitle live keeps the previous translation on screen until the streamed
      // replacement arrives, so the settled card never blinks empty between phrases.
    }
    const generation = this.generation
    // While an ASR run is active, the live stage already reflects the lane that gates the queue.
    if (!this.activeJob) setPipelineActivity({ phase: 'translation', stageStartedAt: Date.now() })
    void this.translateWithClientAi(job, generation)
  }

  private async translateWithClientAi(job: TranslationJob, generation: number): Promise<void> {
    const startOptions: StartOptions = { ...this.startOptions!, runId: job.runId ?? 0, textContext: job.context }
    let polish: Awaited<ReturnType<typeof polishWithClientAi>>
    try {
      polish = await polishWithClientAi({
        asrText: job.asrText,
        durationSec: job.durationSec,
        startOptions,
        logSource: this.provider?.mode ?? 'system-audio',
        isCurrent: () => generation === this.generation && this.translating === job,
        onPartial: STREAM_SUBTITLE_TRANSLATIONS
          ? (text) => this.publishPartialTranslation(job, text, generation)
          : undefined,
      })
    } catch (error) {
      // polishWithClientAi can reject before its own request-error handling, for example when the AI settings
      // cannot be read. The lane must not stay occupied: treat it as a failed translation.
      const logSource = this.provider?.mode ?? 'system-audio'
      addRuntimeEvent('warn', logSource, 'Subtitle translation failed before its request', { error: String(error) })
      const outcome = resolveAiOutcome({ kind: 'client_error_before_request' })
      logAiOutcome(logSource, outcome, this.startOptions ?? undefined)
      polish = { llmText: '', llmMs: 0, ...outcomeToResultFields(outcome) }
    }
    if (generation !== this.generation || this.translating !== job) return
    this.translating = null
    if (!polish) { this.pumpTranslation(); return }
    const outcome: FinalResult = {
      ...polish,
      asrText: job.asrText,
      asrMs: job.asrMs,
      durationSec: job.durationSec,
      asrEngine: job.asrEngine,
      asrModel: job.asrModel,
    }
    if (!this.publishTranslationOutcome(outcome, job.runId, generation, job.phraseId,
      job.journalSequence === undefined ? undefined : { sequence: job.journalSequence, span: job.sourceSpan })) return
    if (!this.activeJob) setPipelineActivity({ phase: 'listening', stageStartedAt: null })
    this.pumpTranslation()
  }

  // A real captured audio gap ends the utterance. The speech heard before it is submitted like any
  // other closed piece, the settled caption and its hold stay untouched, and the marked frame opens
  // the next segment. Clearing the receive timer keeps it from sealing that next segment.
  private closeSpeechAtDiscontinuity() {
    const speechMs = this.segmenter.speechOpenMs()
    if (this.gapTimer) clearTimeout(this.gapTimer)
    this.gapTimer = null
    const sealed = this.segmenter.closeDiscontinuity()
    if (sealed) this.enqueueSegment(sealed)
    this.lastFrameAt = 0
    addRuntimeEvent('warn', 'system-audio', 'Subtitle audio gap', { speechMs, sent: sealed !== null })
  }

  private beginListeningRun() {
    if (this.liveSelected || this.listeningRun) return
    this.listeningRun = { startedAt: Date.now(), sent: 0, shortSpeech: 0, shortSpeechMs: 0, stallCuts: 0 }
  }

  private endListeningRun() {
    const run = this.listeningRun
    if (!run) return
    this.listeningRun = null
    // Count unfinished pieces before the caller empties the queues.
    const cancelled = this.queue.length + this.translations.length
      + (this.activeJob ? 1 : 0) + (this.translating ? 1 : 0)
    addRuntimeEvent('info', 'system-audio', 'Subtitle listening summary', {
      listenedSec: Math.max(0, Math.round((Date.now() - run.startedAt) / 1000)),
      sent: run.sent,
      shortSpeech: run.shortSpeech,
      shortSpeechMs: run.shortSpeechMs,
      stallCuts: run.stallCuts,
      cancelled,
    })
  }

  private spanSpeechMs(): number {
    return this.activeSpan ? Math.max(0, this.activeSpan.endedAt - this.activeSpan.startedAt) : 0
  }

  private countShortSpeech(speechMs: number) {
    if (!this.listeningRun) return
    this.listeningRun.shortSpeech += 1
    this.listeningRun.shortSpeechMs += speechMs
  }

  private createSegmenter() {
    return new SubtitleSegmenter(this.plan, (speechMs) => this.countShortSpeech(speechMs))
  }

  private resetSegment() {
    if (this.gapTimer) clearTimeout(this.gapTimer)
    this.gapTimer = null
    this.segmenter.reset()
    this.lastFrameAt = 0
  }

  private clearWork(preserveWarnings = false) {
    this.cancelLiveReconnect()
    this.resetSegment()
    for (const timer of [this.processingTimer, this.captionTimer, this.liveSettleTimer]) if (timer) clearTimeout(timer)
    this.processingTimer = this.captionTimer = this.liveSettleTimer = null
    this.settledCaptionPhraseId = null
    if (this.activeRunId !== null) {
      failRun(this.activeRunId, 'cancelled')
      this.activeRunId = null
    }
    this.queue.forEach(({ runId }) => failRun(runId, 'cancelled'))
    this.queue = []
    if (this.translating) {
      failRun(this.translating.runId, 'cancelled')
      this.recordUnfinishedTranscript(this.translating)
      this.translating = null
    }
    this.translations.forEach((job) => {
      failRun(job.runId, 'cancelled')
      this.recordUnfinishedTranscript(job)
    })
    this.translations = []
    this.translationBacklogMs = 0
    this.recent.clear()
    this.activeSpan = null
    this.activeCut = null
    this.lastRecognizedPiece = null
    this.consecutiveFailures = 0
    this.activeContext = undefined
    this.activeSplit = false
    if (!preserveWarnings) this.asrWarning = null
    this.queuedBytes = this.activeJob = 0
    this.publishedAsrJob = 0
    this.liveAccumulator?.reset()
    this.lastLiveOriginal = ''
    setQueueDepth(0)
    setPipelineActivity({ phase: 'idle', segmentMs: 0, stageStartedAt: null })
    this.unlisteners.splice(0).forEach((unlisten) => unlisten())
    if (!this.liveRequested && !this.liveSession) {
      this.liveSelected = false
      this.provider?.disconnect()
    }
  }

  private async closeLiveProvider() {
    const provider = this.provider
    const live = this.liveSession
    // The provider owns pending opens as well as the current handle; close it only once.
    if (provider?.closeLive) await provider.closeLive()
    else if (live) await live.close()
    if (this.provider !== provider || this.liveSession !== live) return
    this.liveSession = null
    this.liveSessionId = null
    this.liveSelected = false
    this.liveAccumulator = null
    if (this.snapshot.liveRecognition) this.publish({ liveRecognition: false, liveOriginal: '' })
  }

  private cleanupCapture(preserveProvider = false): Promise<void> {
    if (this.liveCleanup) return this.liveCleanup
    const operation = this.stopCaptureAndProvider(preserveProvider)
    this.liveCleanup = operation
    const clear = () => {
      if (this.liveCleanup === operation) this.liveCleanup = null
    }
    void operation.then(clear, clear)
    return operation
  }

  private async stopCaptureAndProvider(preserveProvider: boolean) {
    const closeLive = this.liveRequested || this.liveSession !== null
    const provider = this.provider
    const captureStop = this.stopNativeCapture()
    const liveClose = closeLive ? this.closeLiveProvider() : Promise.resolve()
    const reconnectWork = this.liveReconnectWork ?? Promise.resolve()
    const [captureResult, liveResult, reconnectResult] = await Promise.allSettled([captureStop, liveClose, reconnectWork])
    if (!preserveProvider && this.provider === provider && this.liveSession === null
      && closeLive && captureResult.status === 'fulfilled' && liveResult.status === 'fulfilled'
      && reconnectResult.status === 'fulfilled' && provider) {
      provider.disconnect()
      this.provider = null
    }
    if (this.liveSession === null && !preserveProvider
      && captureResult.status === 'fulfilled' && liveResult.status === 'fulfilled'
      && reconnectResult.status === 'fulfilled') {
      this.liveRequested = false
    }
    const errors = [captureResult, liveResult, reconnectResult]
      .flatMap((result) => result.status === 'rejected' ? [String(result.reason)] : [])
    if (errors.length) throw new Error(errors.join('; '))
  }

  private stopNativeCapture() {
    const captureId = this.captureId
    if (!captureId) return this.captureStop
    if (!this.captureStartIssued) {
      if (this.captureId === captureId) this.captureId = 0
      return this.captureStop
    }
    if (this.captureStopId === captureId) return this.captureStop
    const captureStartCompletion = this.captureStartCompletion
    const stop = async () => {
      if (captureStartCompletion) await captureStartCompletion
      await bridge.invoke<void>('stop_system_audio_capture', { sessionId: captureId })
      if (this.captureId === captureId) {
        this.captureId = 0
        this.captureStartIssued = false
      }
    }
    this.captureStopId = captureId
    const operation = this.captureStop.then(stop, stop)
    this.captureStop = operation.finally(() => {
      if (this.captureStopId === captureId) this.captureStopId = 0
    })
    return this.captureStop
  }

  private fail(message: string, detail?: string) {
    if (this.snapshot.state === 'error' || this.snapshot.state === 'stopping') return
    if (this.activeRunId !== null) {
      failRun(this.activeRunId, 'failed', message)
      this.activeRunId = null
    }
    const generation = ++this.generation
    const needsLiveClose = this.liveRequested || this.liveSession !== null
    this.endListeningRun()
    this.clearWork(needsLiveClose)
    this.publish({ state: 'error', ...NO_CAPTION, error: message, warning: this.currentWarning() })
    addRuntimeEvent('warn', 'system-audio', 'Subtitle session interrupted', { message, detail })
    void this.waitForCleanup(this.cleanupCapture(), generation).then(() => {
      if (generation === this.generation && this.snapshot.error !== message) this.publish({ error: message })
    }).catch((error: unknown) => {
      addRuntimeEvent('error', 'system-audio', 'Capture or live ASR cleanup failed', { error: String(error) })
      if (generation !== this.generation) return
      this.publish({ error: `${message} ${t('systemAudio.cleanupFailed')}: ${String(error)}`, warning: this.currentWarning() })
    })
  }

  async pause(): Promise<void> {
    if (this.snapshot.state !== 'listening') return
    const generation = ++this.generation
    const needsLiveClose = this.liveRequested || this.liveSession !== null
    this.endListeningRun()
    this.clearWork(needsLiveClose)
    this.publish({ state: 'paused', ...NO_CAPTION, warning: this.currentWarning() })
    try {
      await this.waitForCleanup(this.cleanupCapture(), generation)
      if (generation === this.generation && this.snapshot.error) this.publish({ error: '' })
    } catch (error) {
      if (generation !== this.generation) return
      this.publish({ state: 'error', error: `${t('systemAudio.cleanupFailed')}: ${String(error)}`, warning: this.currentWarning() })
    }
  }

  async resume(): Promise<void> {
    if (!['paused', 'error'].includes(this.snapshot.state) || !this.options || this.stopping) return
    const generation = ++this.generation
    this.publish({ state: 'starting', error: '', warning: this.currentWarning() })
    try {
      await this.waitForCleanup((async () => {
        await this.cleanupCapture()
        await this.starting
        await this.liveRecovery
      })(), generation)
    } catch (error) {
      if (generation !== this.generation) return
      this.publish({ state: 'error', error: `${t('systemAudio.cleanupFailed')}: ${String(error)}`, warning: this.currentWarning() })
      return
    }
    if (generation !== this.generation || this.stopping) return
    this.clearWork()
    await this.begin()
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping
    if (this.snapshot.state === 'idle') return
    const generation = ++this.generation
    this.publish({ state: 'stopping', ...NO_CAPTION, error: '', warning: this.currentWarning() })
    this.endListeningRun()
    this.clearWork(this.liveRequested || this.liveSession !== null)
    const operation = this.release()
    this.stopping = operation
    try { await this.waitForCleanup(operation, generation) } finally { if (this.stopping === operation) this.stopping = null }
  }

  private async waitForCleanup(operation: Promise<void>, generation: number): Promise<void> {
    const timer = setTimeout(() => {
      if (generation !== this.generation) return
      // Diagnose a delay without abandoning cleanup or enqueueing updates during overlay hiding.
      this.snapshot = { ...this.snapshot, error: t('systemAudio.cleanupUnconfirmed') }
      this.listeners.forEach((listener) => listener())
    }, LIVE_STOP_WATCHDOG_MS)
    try { await operation } finally { clearTimeout(timer) }
  }

  private async release() {
    try {
      await this.cleanupCapture()
      await this.starting
      await this.liveRecovery
      this.liveRequested = false
      this.liveRequired = false
      this.clearWork()
      // A model loaded for subtitles must not stay resident when dictation will not load
      // it back. In Local mode the dictation reconnect in releaseSystemAudio owns the model,
      // so unloading here would only force it to load again. Admission is still held here.
      const localProvider = this.provider instanceof LocalProvider ? this.provider : null
      if (localProvider && this.voiceWorkMode !== 'local') {
        // Stop cancels the callbacks, not the native transcription. Unloading before it
        // finishes lets the canceled call load the model back after the unload.
        await localProvider.whenIdle()
        try {
          await this.releaseLocalModel()
        } catch (error) {
          addRuntimeEvent('warn', 'system-audio', 'Failed to unload the local model after subtitles', {
            error: String(error),
          })
        }
      }
      const journal = this.journal
      this.journal = null
      if (journal) {
        // The journal keeps finishing in the background; the deadline only bounds how long stop waits.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, JOURNAL_FLUSH_TIMEOUT_MS)
          void journal.finish().then(() => { clearTimeout(timer); resolve() })
        })
      }
      await this.awaitOverlayUpdates()
      if (this.leased) {
        await this.dependencies.overlay.hide()
        await this.dependencies.release()
        this.leased = false
      }
      this.provider = null
      this.liveSelected = false
      this.liveSession = null
      this.liveSessionId = null
      this.liveAccumulator = null
      this.liveReconnectAttempts = 0
      this.liveConnectedAt = 0
      this.liveDiscontinuityWarning = ''
      // The session is over: drop the frozen credentials with it.
      this.asrProfileSnapshot = undefined
      this.aiConfigSnapshot = undefined
      this.asrResolution = null
      this.voiceWorkMode = null
      this.dedicatedProvider = null
      this.startOptions = null
      this.publish({ state: 'idle', ...NO_CAPTION, liveRecognition: false, error: '', warning: '' })
    } catch (error) {
      this.publish({ state: 'error', error: `${t('systemAudio.cleanupFailed')}: ${String(error)}`, warning: this.currentWarning() })
      addRuntimeEvent('error', 'system-audio', 'Subtitle session release failed', { error: String(error) })
    }
  }
}

export const systemAudioSession = new SystemAudioSession({
  acquire: acquireSystemAudio,
  release: releaseSystemAudio,
  getProvider,
  loadAsrProfile: loadAsrProfileById,
  loadActiveAsrProfile,
  loadAiProfile: loadAiProfileById,
  loadRuntimeAiConfig,
  assertLocalAdmission: assertLocalSystemAudioAdmission,
  unloadLocalModel: () => bridge.invoke<void>('unload_local_model'),
  overlay: {
    present: presentSubtitleOverlay,
    update: updateSubtitleOverlay,
    hide: hideSubtitleOverlay,
  },
})

if (import.meta.hot) import.meta.hot.dispose(() => { void systemAudioSession.stop() })
