import { t } from '@/i18n'
import { addRuntimeEvent } from '../debugLog'
import type { ASRResult } from '../transcription'
import { emptyResultAsrProvider } from './helpers'
import type { RunSnapshot } from './runContext'
import { buildRunHistoryMetadata } from './runHistoryMetadata'
import type {
  RunHistoryFields,
  RunHistoryWriter,
  WriteRunHistoryOptions,
  WriteRunHistoryResult,
} from './runHistoryWriter'

type HistoryWriter = Pick<RunHistoryWriter, 'write'>
type FailReason = Pick<RunHistoryFields, 'failReason' | 'failReasonCode'>

/** A failed run with less audio shows no failure card and leaves no record. */
export const MIN_FAILED_RUN_AUDIO_SEC = 0.5

/**
 * Saves a run whose recognition failed, so the user can re-recognize it from History. Returns
 * whether a record with its audio file was written.
 */
export async function writeFailedRun(
  history: HistoryWriter,
  run: RunSnapshot,
  failure: FailReason,
): Promise<boolean> {
  if (run.audioDurationSec < MIN_FAILED_RUN_AUDIO_SEC || run.audioChunks.length === 0) return false
  const outcome = await writeEmptyRun(history, run, {
    mode: 'safetyNet',
    audioSaveFailureLog: 'Failed to save audio for recognition failure',
    writeFailureLog: 'Failed to write recognition failure to history',
    fields: failure,
  })
  return outcome.status === 'written' && Boolean(outcome.audioFilePath)
}

/**
 * Saves a run whose processing timed out, so the user can re-recognize it from History. Returns
 * whether a record with its audio file was written.
 */
export async function writeTimedOutRun(
  history: HistoryWriter,
  run: RunSnapshot,
  trigger: 'grace_expired' | 'new_recording',
): Promise<boolean> {
  const outcome = await writeEmptyRun(history, run, {
    mode: 'safetyNet',
    audioSaveFailureLog: 'Failed to save audio for timeout recovery',
    writeFailureLog: 'Failed to write timeout recovery history entry',
    fields: { failReason: t('recorder.processingTimeoutTitle'), failReasonCode: 'processing_timeout' },
  })
  if (outcome.status !== 'written') return false
  addRuntimeEvent('info', 'recorder', 'Timed-out recording saved to history for retry', {
    audioSec: run.audioDurationSec,
    trigger,
  })
  return Boolean(outcome.audioFilePath)
}

/** Saves a run whose recognition succeeded but heard no text. Esc can still revoke the write. */
export async function writeNoSpeechRun(
  history: HistoryWriter,
  run: RunSnapshot,
  result: ASRResult,
): Promise<void> {
  const asrProvider = emptyResultAsrProvider(result)
  await writeEmptyRun(history, run, {
    mode: 'revocable',
    audioSaveFailureLog: 'Failed to save audio for empty result',
    writeFailureLog: 'Failed to write empty result to history',
    fields: {
      asrMs: result.asrMs || 0,
      asrDurationSec: result.durationSec > 0 ? result.durationSec : undefined,
      // The call itself succeeded; it just produced no text. This reason must stay
      // distinguishable from the error reasons of the failure path: the former most
      // likely means the user really did not speak, the latter means the call failed.
      failReason: t('recorder.noTranscript'),
      failReasonCode: 'no_transcript',
      aiSource: result.aiSource,
      aiStatus: result.aiStatus,
      ...(asrProvider !== undefined && { asrProvider }),
    },
  })
}

interface EmptyRunWrite {
  mode: WriteRunHistoryOptions['mode']
  audioSaveFailureLog: string
  writeFailureLog: string
  /** What this kind of run adds to the empty record. */
  fields: FailReason & Partial<RunHistoryFields>
}

/** Writes the empty-result record of a run. Works only from the snapshot, so it stays valid
 *  after the run is finished and a newer one has started. */
async function writeEmptyRun(
  history: HistoryWriter,
  run: RunSnapshot,
  { mode, audioSaveFailureLog, writeFailureLog, fields }: EmptyRunWrite,
): Promise<WriteRunHistoryResult> {
  // Built before the write, so a record that cannot be built leaves no audio file behind. The
  // error is logged like any failed write: the promise never rejects, and the callers still
  // finish the run.
  let record: RunHistoryFields
  try {
    record = {
      asrText: '',
      llmText: '',
      asrMs: 0,
      llmMs: 0,
      durationSec: run.wallTimeSec,
      audioDurationSec: run.audioDurationSec > 0 ? run.audioDurationSec : undefined,
      charCount: 0,
      isEmpty: true,
      ...fields,
      ...buildRunHistoryMetadata(run.promptResolution, run.appContext, run.workMode, run.intent),
    }
  } catch (error) {
    addRuntimeEvent('warn', 'recorder', writeFailureLog, { error: String(error) })
    return { status: 'failed' }
  }
  return history.write({
    runId: run.runId,
    mode,
    audioChunks: run.audioChunks,
    audioSaveFailureLog,
    writeFailureLog,
    buildRecord: () => record,
  })
}
