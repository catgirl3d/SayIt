import type { WorkMode } from '../transcription'
import type { ActiveAppContext } from '../../types/appContext'
import type { PromptResolution } from '../personalization/types'
import type { ProbeResult } from './PasteService'

/** How long after a processing timeout a late final is still accepted. */
export const LATE_FINAL_GRACE_MS = 15000

export interface TimedOutProcessingContext {
  runId: number
  timedOutAt: number
  audioDurationSec: number
  wallTimeSec: number
  suppressLateFinalInsertion: boolean
  promptResolution: PromptResolution | null
  appContext: ActiveAppContext | null
  audioChunks: ArrayBuffer[]
  probeResult: ProbeResult | null
  /** Mode of the run that timed out. The provider mode can change before the record is written,
   *  and the History record must keep the mode the recording was made in. */
  workMode: WorkMode
}

export interface ProcessingTimeoutPorts {
  isRunCurrent: (runId: number) => boolean
  /** The grace window of a held snapshot ended without a late final. The snapshot is already
   *  dropped; the recorder settles the run. */
  onGraceExpired: (context: TimedOutProcessingContext) => void
}

/**
 * The processing deadline of a stopped run and the late-final grace window that follows it.
 * Owns the deadline timer, the snapshot of a run whose processing timed out, and the run id of
 * a late final that is still finishing, and decides whether a late final is still accepted.
 * Performs no I/O: the recorder builds the snapshot and settles the run.
 */
export class ProcessingTimeout {
  // These three fields are public only so the recorder test seam can seed and inspect them;
  // production code changes them through the methods below.
  timerId: ReturnType<typeof setTimeout> | null = null
  timedOutContext: TimedOutProcessingContext | null = null
  /** A late final is finishing its History write and insertion; until it settles, a new
   *  recording must not start on the same provider. */
  finalizingLateRunId = 0

  constructor(private readonly ports: ProcessingTimeoutPorts) {}

  /** Arms the processing deadline of the stopped run. */
  armTimer(timeoutMs: number, onTimeout: () => void): void {
    this.timerId = setTimeout(onTimeout, timeoutMs)
  }

  clearTimer(): void {
    if (this.timerId) {
      clearTimeout(this.timerId)
      this.timerId = null
    }
  }

  /**
   * Holds the snapshot of a run whose processing timed out and opens its grace window. Within
   * LATE_FINAL_GRACE_MS a late final can still take the snapshot; after that the grace timer
   * hands the run to onGraceExpired.
   */
  holdTimedOutRun(context: TimedOutProcessingContext): void {
    this.timedOutContext = context
    setTimeout(() => {
      // Skip if the snapshot is gone: a late final took it during the grace period, or a new
      // recording took it over. Either path settles the run itself, so exactly one of them does.
      if (this.timedOutContext !== context || !this.ports.isRunCurrent(context.runId)) return
      // The grace period has expired, so reject late results.
      this.timedOutContext = null
      this.ports.onGraceExpired(context)
    }, LATE_FINAL_GRACE_MS)
  }

  /** The held snapshot for a late final, while its grace window is open; null otherwise. */
  takeLateFinal(): TimedOutProcessingContext | null {
    const context = this.timedOutContext
    if (!context) return null
    if (!this.ports.isRunCurrent(context.runId)) {
      this.timedOutContext = null
      return null
    }
    // Past the grace window, leave the snapshot for the grace timer that is already queued: if
    // this path dropped it as well, neither side would settle the run.
    if (Date.now() - context.timedOutAt > LATE_FINAL_GRACE_MS) return null
    this.timedOutContext = null
    return context
  }

  /** Takes over the held snapshot whatever its window: a new recording settles the timed-out
   *  run itself. */
  takeTimedOutRun(): TimedOutProcessingContext | null {
    const context = this.timedOutContext
    this.timedOutContext = null
    return context
  }

  /** Drops the snapshot of the given run; a snapshot of another run stays. */
  forgetRun(runId: number): void {
    if (this.timedOutContext?.runId === runId) {
      this.timedOutContext = null
    }
  }

  dropTimedOutRun(): void {
    this.timedOutContext = null
  }

  /** Marks the run's late final as finishing while work runs; the mark clears when work settles,
   *  unless a newer late final has replaced it. */
  finalizeLate(runId: number, work: () => Promise<void>): Promise<void> {
    this.finalizingLateRunId = runId
    return work().finally(() => {
      if (this.finalizingLateRunId === runId) this.finalizingLateRunId = 0
    })
  }

  /** A timed-out run still owns the provider: its snapshot is held or its late final is
   *  finishing. */
  isBusy(): boolean {
    return this.finalizingLateRunId !== 0 || this.timedOutContext !== null
  }
}
