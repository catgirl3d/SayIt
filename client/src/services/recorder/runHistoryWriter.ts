import * as bridge from '../bridge'
import { getSetting, addHistory, deleteHistory, updateHistoryRecord, type HistoryRecord } from '../store'
import { saveRecordingAudio } from '../audioFileService'
import { addRuntimeEvent } from '../debugLog'
import { createHistoryRecordId } from './helpers'

/** What a History write has stored so far: the id and, once saved, the audio file. */
export interface PendingHistoryArtifact {
  runId: number
  recordId: string
  audioFilePath?: string
}

export interface WriteRunHistoryOptions {
  runId: number
  /** `revocable`: the run can still be canceled while the write is in flight (empty and final
   *  results, translations). `safetyNet`: the run's outcome is already final and nothing revokes
   *  the write (error, timeout); the run itself may still be finishing. */
  mode: 'revocable' | 'safetyNet'
  audioChunks: ArrayBuffer[]
  audioSaveFailureLog: string
  writeFailureLog: string
  /** The record fields of this path; the id, timestamp and audio file are added by the writer. */
  buildRecord: () => RunHistoryFields | Promise<RunHistoryFields>
}

export type RunHistoryFields = Omit<HistoryRecord, 'id' | 'timestamp' | 'audioFilePath'>

export type WriteRunHistoryResult =
  | { status: 'written'; recordId: string; audioFilePath?: string }
  | { status: 'disabled' }
  | { status: 'stale' }
  | { status: 'failed' }

/**
 * Executes the History writes of the recorder's runs and the Ask AI answer updates: the audio
 * file, the record, the answer on its existing record and the `history-updated` notification.
 * The caller decides when a write is allowed and what the record contains. Holds at most one
 * pending artifact, that of the latest revocable write.
 */
export class RunHistoryWriter {
  private pendingHistoryArtifact: PendingHistoryArtifact | null = null

  constructor(private readonly isRunCurrent: (runId: number) => boolean) {}

  /**
   * The one place where a run writes its History record: the audio file first, then the
   * record, then the `history-updated` notification. Callers keep their own follow-up
   * (cards, toasts, retry availability, run cleanup).
   *
   * A `revocable` write belongs to a run the user can still cancel (Esc while processing).
   * Its artifact is registered as pendingHistoryArtifact as soon as the id exists, so
   * takePending lets cancelProcessing remove it, and the run is re-checked after every await:
   * a stale run removes whatever the write already stored and reports `stale` without logging.
   * A `safetyNet` write records an outcome that is already final (an error can start it while
   * the capture is still stopping, before the run is finished), so it never checks the run and
   * never registers an artifact; a failed write is cleaned up and logged.
   */
  async write(options: WriteRunHistoryOptions): Promise<WriteRunHistoryResult> {
    const { runId } = options
    const revocable = options.mode === 'revocable'
    const lostRun = () => revocable && !this.isRunCurrent(runId)
    let artifact: PendingHistoryArtifact | null = null
    let recordWriteStarted = false
    // Only an audio file or a started record write needs removing; an id alone stores nothing.
    const removeStoredArtifact = () => (
      artifact && (artifact.audioFilePath || recordWriteStarted)
        ? this.discard(artifact)
        : undefined
    )
    try {
      const historyEnabled = await getSetting<boolean>('historyEnabled')
      if (lostRun()) return { status: 'stale' }
      if (!historyEnabled) return { status: 'disabled' }

      const recordId = createHistoryRecordId()
      artifact = { runId, recordId }
      if (revocable) this.pendingHistoryArtifact = artifact
      const saveAudioEnabled = await getSetting<boolean>('audioRetentionEnabled')
      if (lostRun()) return { status: 'stale' }
      if (saveAudioEnabled && options.audioChunks.length > 0) {
        const savedPath = await this.saveAudio(recordId, options.audioChunks, options.audioSaveFailureLog)
        if (savedPath) artifact.audioFilePath = savedPath
      }
      // Re-check the run after saving the file; once stale, both the file and any record
      // that already exists must be removed.
      if (lostRun()) {
        await removeStoredArtifact()
        return { status: 'stale' }
      }

      const fields = await options.buildRecord()
      if (lostRun()) {
        await removeStoredArtifact()
        return { status: 'stale' }
      }

      recordWriteStarted = true
      await addHistory({
        id: recordId,
        timestamp: Date.now(),
        ...fields,
        audioFilePath: artifact.audioFilePath,
      })
      // The run is re-checked after writing the record as well: a cancel or a new run
      // removes the file and record that were just written.
      if (lostRun()) {
        await removeStoredArtifact()
        return { status: 'stale' }
      }
      void bridge.emit('history-updated')
      return { status: 'written', recordId, audioFilePath: artifact.audioFilePath }
    } catch (error) {
      await removeStoredArtifact()
      if (lostRun()) return { status: 'stale' }
      addRuntimeEvent('warn', 'recorder', options.writeFailureLog, { error: String(error) })
      return { status: 'failed' }
    }
  }

  /**
   * Stores the answer to an Ask AI question on its existing History record and emits
   * `history-updated`. Never rejects: a failed update is logged and sends no notification.
   */
  async saveAnswer(recordId: string, answerText: string): Promise<void> {
    try {
      await updateHistoryRecord(recordId, { answerText })
    } catch (error) {
      addRuntimeEvent('warn', 'recorder', 'Failed to save the Ask AI answer to history', { error: String(error) })
      return
    }
    void bridge.emit('history-updated')
  }

  /** Save one recording's audio chunks for a history entry; returns the stored path.
   *  A rejected save is logged with the caller's message and treated as "no audio file". */
  private async saveAudio(
    recordId: string,
    chunks: ArrayBuffer[],
    failureLog: string,
  ): Promise<string | undefined> {
    try {
      const savedPath = await saveRecordingAudio(recordId, chunks)
      return savedPath ?? undefined
    } catch (error) {
      addRuntimeEvent('warn', 'recorder', failureLog, { error: String(error) })
      return undefined
    }
  }

  async discard(artifact: { recordId: string; audioFilePath?: string }): Promise<void> {
    try {
      if (artifact.audioFilePath) await bridge.deleteAudioFile(artifact.audioFilePath)
    } catch { /* A failed cleanup must not block the state reset */ }
    try {
      await deleteHistory(artifact.recordId)
      void bridge.emit('history-updated')
    } catch { /* The record may not have been written yet; `write` cleans up again once the record write completes */ }
  }

  /** Return and clear the artifact of this run, or null when it belongs to another run. */
  takePending(runId: number): PendingHistoryArtifact | null {
    const artifact = this.pendingHistoryArtifact
    if (!artifact || artifact.runId !== runId) return null
    this.pendingHistoryArtifact = null
    return artifact
  }

  /** Drop the artifact of this run without deleting anything; a newer run keeps its own. */
  forgetPending(runId: number): void {
    if (this.pendingHistoryArtifact?.runId === runId) this.pendingHistoryArtifact = null
  }

  clearPending(): void {
    this.pendingHistoryArtifact = null
  }
}
