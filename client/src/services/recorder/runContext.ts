import type { WorkMode } from '../transcription'
import type { AsrWarningCode } from '../transcription/types'
import type { ActiveAppContext } from '../../types/appContext'
import type { PromptResolution } from '../personalization/types'
import type { ProbeResult } from './PasteService'

export type RunCompletion = 'open' | 'asr_text' | 'settled'

export interface RunContext {
  mode: WorkMode | null
  /** AI settings frozen when this run started; see freezeRunAiConfig in the orchestrator. */
  aiConfig: { aiEnabled: boolean; aiMinDurationSec: number; providerAiExpected?: boolean } | null
  /** Esc may cancel only during the reversible part of processing; it is closed for good before the system paste starts. */
  processingCancelable: boolean
  /** A run has exactly one terminal outcome; 'asr_text' means non-empty ASR arrived but the
   *  final has not, and onDone finishes that run silently. */
  completion: RunCompletion
  asrWarning: AsrWarningCode | null
  /** Audio callbacks are ignored until provider.start succeeds. */
  acceptingAudio: boolean
  capture: { label: string; isVirtual: boolean | null } | null
  finalReceivedAt: number
  appContext: ActiveAppContext | null
  promptResolution: PromptResolution | null
  /** Probe result captured at startRecording time (before audio capture begins).
   *  The insertion uses it to paste into the window that was focused when the user
   *  started speaking, not whatever happens to be focused later. */
  probeResult: ProbeResult | null
  startPerf: number
}

/** A stopped run as its result needs it: copied from the run and the recording, so nothing that
 *  happens to the recorder afterwards can change it. */
export interface RunSnapshot {
  runId: number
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
}

export function createRunContext(mode: WorkMode | null = null): RunContext {
  return {
    mode,
    aiConfig: null,
    processingCancelable: false,
    completion: 'open',
    asrWarning: null,
    acceptingAudio: false,
    capture: null,
    finalReceivedAt: 0,
    appContext: null,
    promptResolution: null,
    probeResult: null,
    startPerf: 0,
  }
}
