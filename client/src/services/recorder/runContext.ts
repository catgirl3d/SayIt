import type { WorkMode } from '../transcription'
import type { AsrWarningCode } from '../transcription/types'
import type { ActiveAppContext } from '../../types/appContext'
import type { PromptResolution } from '../personalization/types'
import type { ProbeResult } from './PasteService'
import type { RunIntent } from './runIntent'
import type { StartTimeline } from './startTimeline'
import type { StartTrigger } from './types'

export type RunCompletion = 'open' | 'asr_text' | 'settled'

/**
 * The start-timing record of one run: its marks and the rest of what the record says about the
 * start. The steps of a start close over this run's timeline, so a late step of an older run
 * cannot write into the marks of a newer one.
 */
export interface RunStartTiming {
  timeline: StartTimeline
  trigger: StartTrigger['source'] | 'other'
  /** Key event to listener, in ms; null when the event carried no key timestamp. */
  keyToJsMs: number | null
  providerMode: WorkMode
  needsUiaBeforeStart: boolean
  micKeepReady: boolean
  /** The record was written; no other path writes a second one. */
  logged: boolean
}

export interface RunContext {
  mode: WorkMode | null
  intent: RunIntent
  /** AI settings frozen when this run started; see freezeRunAiConfig in the orchestrator. */
  aiConfig: { aiEnabled: boolean; aiMinDurationSec: number; providerAiExpected?: boolean } | null
  /** Esc may cancel only during the reversible part of processing; it is closed for good before the system paste starts. */
  processingCancelable: boolean
  /** A run has exactly one terminal outcome; 'asr_text' means non-empty ASR arrived but the
   *  final has not, and onDone finishes that run silently. */
  completion: RunCompletion
  asrWarning: AsrWarningCode | null
  /** provider.start succeeded: captured audio is sent live instead of being held for start. */
  acceptingAudio: boolean
  /** This run's final capture is open; audio callbacks are recorded while provider.start pends. */
  captureReady: boolean
  /**
   * PTT was released before provider.start. The value is the performance.now() moment of the
   * release; 0 means the release was latched before listening started, so no hold time is known.
   * Later audio is dropped and the run stops after provider.start.
   */
  earlyReleaseAtPerf: number | null
  appContext: ActiveAppContext | null
  promptResolution: PromptResolution | null
  /** Insertion probe captured at the recording start, while the microphone opens.
   *  The insertion uses it to paste into the window that was focused when the user
   *  started speaking, not whatever happens to be focused later. It is the full probe once that
   *  capture lands. Before that it is the window probe if Win32 data alone settled its verdict
   *  (`decisive`), and otherwise null: an undecided window probe is not acted on. */
  probeResult: ProbeResult | null
  /** Resolves with the full probe of the recording start, or null when that capture failed. The
   *  full capture waits on UI Automation, so it may land long after provider.start and even
   *  after the recording ends; an undecided insertion waits for it here. Never rejects. */
  probeReady: Promise<ProbeResult | null>
  startPerf: number
  /** Null until the start of the run has begun. */
  startTiming: RunStartTiming | null
  /** The run translates the selected text: there is no recording and no provider session. */
  isTranslation: boolean
}

/** A stopped run as its result needs it: copied from the run and the recording, so nothing that
 *  happens to the recorder afterwards can change it. */
export interface RunSnapshot {
  runId: number
  intent: RunIntent
  /** Mode the recording was made in. The provider mode can change before the result is delivered
   *  or recorded, and the History record and the usage log must keep this one. */
  workMode: WorkMode
  audioDurationSec: number
  /** How long the user held the recording; the audio duration when the hold time is unknown. */
  wallTimeSec: number
  promptResolution: PromptResolution | null
  appContext: ActiveAppContext | null
  audioChunks: ArrayBuffer[]
  probeResult: ProbeResult | null
  /** The run's own `probeReady`: it keeps resolving for this run after a new one has started. */
  probeReady: Promise<ProbeResult | null>
  /** Frozen `providerAiExpected` of this run: false when a server run started without server AI. */
  providerAiExpected?: boolean
}

export function createRunContext(mode: WorkMode | null = null, intent: RunIntent = 'dictate'): RunContext {
  return {
    mode,
    intent,
    aiConfig: null,
    processingCancelable: false,
    completion: 'open',
    asrWarning: null,
    acceptingAudio: false,
    captureReady: false,
    earlyReleaseAtPerf: null,
    appContext: null,
    promptResolution: null,
    probeResult: null,
    // No full capture is pending until the recording start requests one.
    probeReady: Promise.resolve(null),
    startPerf: 0,
    startTiming: null,
    isTranslation: false,
  }
}

/** The run of a translation. It is settled from the start as far as the provider goes, so its
 *  callbacks leave this run alone. */
export function createTranslationRunContext(): RunContext {
  return { ...createRunContext(), isTranslation: true, completion: 'settled', processingCancelable: true }
}
