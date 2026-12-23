import { t } from '@/i18n'
import { resolveContextAwareOutput } from '../contextAware'
import { addRuntimeEvent } from '../debugLog'
import { getSetting } from '../store'
import { applyTextTransforms } from '../textPostProcess'
import { pickVoiceDurationSec } from '../timeModel'
import type { FinalResult } from '../transcription'
import { DEEPGRAM_KEYTERM_LIMIT, type AsrWarningCode } from '../transcription/types'
import { getServerAiNoticeState } from '../transcription/serverAiNotice'
import { insertFinalText, type InsertionOutcome, type TextInsertionPorts } from './finalTextInsertion'
import { finalFailReason, resolveAiCleanupFailure } from './helpers'
import type { OverlayService, TextWithoutAi } from './OverlayService'
import type { PasteService } from './PasteService'
import type { RecorderSettings } from './recorderSettings'
import type { RunSnapshot } from './runContext'
import { buildRunHistoryMetadata, resolveFinalProviderMetadata } from './runHistoryMetadata'
import type { RunHistoryWriter, WriteRunHistoryResult } from './runHistoryWriter'
import { recordRunUsage } from './runUsage'
import { SELECTION_TOO_LONG_REASON } from './types'

export interface ResultDeliveryServices {
  overlay: OverlayService
  paste: PasteService
  history: RunHistoryWriter
  settings: RecorderSettings
  ask: { begin(runId: number, question: string, recordId: string | null): void }
}

export interface ResultDeliveryPorts extends TextInsertionPorts {
  /** Finishes the run. While the recorder is still processing it, also returns to idle; the run
   *  of a late final is already idle. */
  settleRun: (runId: number, options?: { keepOverlay?: boolean }) => void
}

export interface ResultDeliveryOptions {
  /** The final arrived after its run timed out. The recorder is idle by then, and no recording
   *  can start until the delivery settles. */
  late: boolean
  /** Only for a late final: store it in History and do not insert it. */
  suppressInsertion: boolean
  /** The dictionary warning the provider reported before the final. */
  asrWarning: AsrWarningCode | null
}

/** A final on its way through the delivery phases. */
interface Delivery extends Omit<ResultDeliveryOptions, 'asrWarning'> {
  result: FinalResult
  run: RunSnapshot
  receivedAt: number
  /** The translated dictionary warning for the cards. */
  warning: string | undefined
}

/**
 * Takes an accepted final to its outcome: text transforms, the History record, the usage log and
 * the insertion, or a card or toast when there is nothing to insert or the insertion fails.
 * Works only from the run snapshot. The recorder decides which finals are accepted and owns the
 * run and the recorder state.
 */
export class ResultDelivery {
  /** The server AI unavailable toast is shown at most once per app launch (until a new instance). */
  private serverAiUnavailableToastShown = false

  constructor(
    private readonly services: ResultDeliveryServices,
    private readonly ports: ResultDeliveryPorts,
  ) {}

  /** Resolves only after the insertion: until then a late final keeps a new recording blocked. */
  async deliver(result: FinalResult, run: RunSnapshot, options: ResultDeliveryOptions): Promise<void> {
    const { runId } = run
    const { late, suppressInsertion } = options
    if (!this.ports.isRunCurrent(runId)) return
    const delivery: Delivery = {
      result,
      run,
      late,
      suppressInsertion,
      receivedAt: Date.now(),
      warning: (result.asrWarning ?? options.asrWarning) === DEEPGRAM_KEYTERM_LIMIT
        ? t('asr.deepgramKeytermLimitWarning')
        : undefined,
    }

    // llmText === asrText means the text was not processed by AI (fast mode, or the backend
    // returned asrText without running the LLM). It is still plain ASR output, so we apply the
    // formatting rules ourselves; text processed by AI keeps the AI's formatting and only gets
    // the text replacements.
    // New clients may talk to an older server that does not understand text_context. In that case
    // contextApplied is absent: paste the original selection back unchanged instead of replacing it
    // with a spoken edit command.
    const { baseText, rawAsr, selectedEditWasApplied } = resolveContextAwareOutput({
      asrText: result.asrText,
      llmText: result.llmText,
      contextApplied: result.contextApplied,
      textContext: run.appContext?.textContext,
    })
    if (suppressInsertion && baseText.trim()) {
      if (!(await this.admitSuppressed(runId))) return
    }

    // An Ask AI question goes to the model, not into a document, so it gets only the user's
    // replacements: the formatting rules could remove its question mark.
    const transformRawAsr = run.intent === 'ask' ? false : rawAsr
    const text = selectedEditWasApplied
      ? await this.transformText(baseText, transformRawAsr, delivery)
      : baseText
    if (text === null || !this.ports.isRunCurrent(runId)) return

    const hasText = Boolean(text && text.trim())
    const emptyAfterProcessing = !hasText && Boolean(result.asrText?.trim())
    if (emptyAfterProcessing) {
      this.ports.closeCancelWindow()
      this.services.overlay.showFailureCard(
        runId,
        t('recorder.emptyAfterProcessingTitle'),
        t('recorder.emptyAfterProcessingDetail'),
        delivery.warning,
      )
    }

    addRuntimeEvent('info', 'recorder', 'Final result received', {
      runId,
      hasText,
      asrMs: result.asrMs,
      llmMs: result.llmMs,
      durationSec: result.durationSec,
      audioSec: run.audioDurationSec,
      textLen: text ? text.length : 0,
      source: late ? 'late_after_timeout' : 'processing',
      contextApplied: result.contextApplied,
      intent: run.intent,
    })

    const written = await this.writeHistory(delivery, text, hasText)
    if (!this.ports.isRunCurrent(runId)) {
      if (written.status === 'written') {
        await this.services.history.discard({
          recordId: written.recordId,
          audioFilePath: written.audioFilePath,
        })
      }
      return
    }

    if (!hasText) {
      const retryAvailable = written.status === 'written' && Boolean(written.audioFilePath)
      this.settleEmpty(delivery, emptyAfterProcessing, retryAvailable)
      return
    }
    if (suppressInsertion) {
      this.ports.settleRun(runId)
      if (delivery.warning && written.status === 'written') this.services.overlay.showAsrWarning()
      return
    }
    if (run.intent === 'ask') {
      this.services.ask.begin(runId, text, written.status === 'written' ? written.recordId : null)
      this.ports.settleRun(runId, { keepOverlay: true })
      return
    }
    await this.insertText(delivery, text, selectedEditWasApplied)
  }

  /**
   * A suppressed late final is kept only for History, so it goes on only when History is enabled.
   * Returns false when the run is already settled here (History is off or its setting cannot be
   * read) or is no longer current.
   */
  private async admitSuppressed(runId: number): Promise<boolean> {
    try {
      if (!(await getSetting<boolean>('historyEnabled'))) {
        this.ports.settleRun(runId)
        return false
      }
    } catch {
      if (!this.ports.isRunCurrent(runId)) return false
      addRuntimeEvent('warn', 'recorder', 'History setting unavailable; discarded late result', { runId })
      this.ports.settleRun(runId)
      return false
    }
    return this.ports.isRunCurrent(runId)
  }

  /**
   * Applies the text transforms to the final's text. When they throw, the failure is settled here
   * (a suppressed late final is dropped, text falls back to the card, an empty result shows the
   * no-speech toast) and null is returned.
   */
  private async transformText(baseText: string, rawAsr: boolean, delivery: Delivery): Promise<string | null> {
    const { runId, workMode } = delivery.run
    try {
      return await applyTextTransforms(baseText, { rawAsr })
    } catch (error) {
      if (!this.ports.isRunCurrent(runId)) return null
      addRuntimeEvent('warn', 'recorder', 'Text post-processing failed', { error: String(error), runId })
      if (delivery.suppressInsertion) {
        this.ports.settleRun(runId)
      } else if (baseText && baseText.trim()) {
        this.showFallback(delivery, baseText, 'text_transform_failed')
      } else {
        if (!delivery.late) {
          this.services.overlay.showNoSpeech({
            reason: 'text_transform_failed',
            mode: workMode,
            error: String(error),
            runId,
          })
        }
        this.ports.settleRun(runId, { keepOverlay: true })
      }
      return null
    }
  }

  /** Writes the final's History record as a revocable write of its run. */
  private writeHistory(delivery: Delivery, text: string, hasText: boolean): Promise<WriteRunHistoryResult> {
    const { result, run } = delivery
    return this.services.history.write({
      runId: run.runId,
      mode: 'revocable',
      audioChunks: run.audioChunks,
      audioSaveFailureLog: 'Failed to save audio file',
      writeFailureLog: 'Failed to write history entry',
      buildRecord: async () => {
        const providerMeta = await resolveFinalProviderMetadata(run.workMode, result)
        return {
          asrText: result.asrText,
          llmText: text,
          asrMs: result.asrMs,
          llmMs: result.llmMs,
          durationSec: run.wallTimeSec,
          audioDurationSec: run.audioDurationSec > 0 ? run.audioDurationSec : undefined,
          asrDurationSec: result.durationSec > 0 ? result.durationSec : undefined,
          charCount: hasText ? text.length : 0,
          isEmpty: !hasText,
          ...finalFailReason(hasText, result.asrText),
          ...buildRunHistoryMetadata(run.promptResolution, run.appContext, run.workMode, run.intent),
          ...providerMeta,
        }
      },
    })
  }

  /**
   * Settles a final with no text to insert: updates the recovery of the empty-after-processing
   * card, or shows the no-speech toast while processing, or keeps the dropped-dictionary warning
   * visible for a late result. Then finishes the run.
   */
  private settleEmpty(delivery: Delivery, emptyAfterProcessing: boolean, retryAvailable: boolean): void {
    const { result, run, warning } = delivery
    const { overlay } = this.services
    if (emptyAfterProcessing) {
      overlay.updateFailureRecovery(retryAvailable ? 'history' : 'none', run.runId)
    } else if (!delivery.late) {
      overlay.showNoSpeech({
        reason: 'final_empty',
        mode: run.workMode,
        audioSec: Number(run.audioDurationSec.toFixed(1)),
        asrMs: result.asrMs,
        llmMs: result.llmMs,
        asrLen: result.asrText?.length ?? 0,
        llmLen: result.llmText?.length ?? 0,
        runId: run.runId,
      }, warning ? t('asr.deepgramKeytermLimitToast') : undefined)
    } else if (warning) {
      // A late empty final has no card of its own; keep the dropped dictionary visible.
      overlay.showAsrWarning()
    }
    this.ports.settleRun(run.runId, { keepOverlay: true })
  }

  /**
   * Records usage for a final with text and inserts it, unless its selection must not be pasted
   * over (see `pasteBlockReason`). Text that did not get into the document is shown on the
   * transcript card, or for a selection run on the result card when AI applied the command. When
   * AI did not apply it, there is only a notice.
   */
  private async insertText(
    delivery: Delivery,
    text: string,
    selectedEditWasApplied: boolean,
  ): Promise<void> {
    const { result, run } = delivery
    // The single usage write point: the run is current, the text is non-empty,
    // and it is not a suppressed late final — independent of the history setting.
    void recordRunUsage(run, {
      text,
      durationSec: pickVoiceDurationSec({
        holdSec: run.wallTimeSec,
        audioSec: run.audioDurationSec,
        asrSec: result.durationSec,
      }),
    }, this.services.settings)

    const blockReason = this.pasteBlockReason(run)
    const outcome = blockReason
      ? { status: 'skipped' as const, reason: blockReason }
      : await this.tryInsert(delivery, text)
    if (outcome.status === 'stale') return
    if (outcome.status === 'inserted') {
      this.settleWithNotice(delivery, { selectedEditWasApplied, selectionLeftUnchanged: false })
    } else if (!selectedEditWasApplied) {
      // Only a selection run can have an edit that was not applied, and its text is the untouched
      // selection: a card would show the user their own text as if it were the result.
      this.settleWithNotice(delivery, { selectedEditWasApplied, selectionLeftUnchanged: true })
    } else if (this.isSelectionRun(run)) {
      this.showSelectionResultCard(delivery, text, outcome.reason)
    } else {
      this.showFallback(delivery, text, outcome.reason)
    }
  }

  /** Inserts the text. An exception counts as a failed insertion, so the text still gets its card. */
  private async tryInsert(delivery: Delivery, text: string): Promise<InsertionOutcome> {
    const { runId, probeResult, probeReady } = delivery.run
    try {
      return await insertFinalText(
        { runId, text, probe: probeResult, probeReady, receivedAt: delivery.receivedAt },
        this.services,
        this.ports,
      )
    } catch (error) {
      if (!this.ports.isRunCurrent(runId)) return { status: 'stale' }
      addRuntimeEvent('error', 'recorder', 'Text insertion threw; showing fallback card', {
        error: String(error),
        runId,
      })
      return { status: 'failed', reason: 'paste_exception' }
    }
  }

  /**
   * Settles the run and shows the notice that is due, if any. `selectionLeftUnchanged` says that a
   * command for selected text was neither carried out nor pasted: then there is always a notice,
   * or the user would see nothing at all. When the Deepgram dictionary notice is also due, it
   * rides along on the other notice, because a second toast would replace the first.
   */
  private settleWithNotice(
    delivery: Delivery,
    { selectedEditWasApplied, selectionLeftUnchanged }: {
      selectedEditWasApplied: boolean
      selectionLeftUnchanged: boolean
    },
  ): void {
    const { result, run, warning } = delivery
    const { overlay } = this.services
    const textWithoutAi: TextWithoutAi = selectedEditWasApplied ? 'raw_text' : 'original_selection'
    const aiCleanupFailure = resolveAiCleanupFailure(result)
    const serverAiToast = this.shouldShowServerAiUnavailableToast(result, run)
    const warningLabel = warning ? t('asr.deepgramKeytermLimitToast') : undefined
    if (serverAiToast) this.serverAiUnavailableToastShown = true
    this.ports.settleRun(run.runId, {
      keepOverlay: Boolean(warning || aiCleanupFailure) || serverAiToast || selectionLeftUnchanged,
    })
    if (aiCleanupFailure) {
      overlay.showAiCleanupFailed(aiCleanupFailure, textWithoutAi, warningLabel)
    } else if (serverAiToast) {
      overlay.showServerAiUnavailable(textWithoutAi, warningLabel)
    } else if (selectionLeftUnchanged) {
      overlay.showSelectionUnchanged(warningLabel)
    } else if (warning) {
      overlay.showAsrWarning()
    }
  }

  private shouldShowServerAiUnavailableToast(result: FinalResult, run: RunSnapshot): boolean {
    if (this.serverAiUnavailableToastShown) return false
    if (run.providerAiExpected !== false) return false
    if (result.aiSource !== 'server' || result.aiStatus !== 'unavailable') return false
    return getServerAiNoticeState().dismissed === false
  }

  private isSelectionRun(run: RunSnapshot): boolean {
    return Boolean(run.appContext?.textContext?.selectedText)
  }

  /**
   * Why the text must not be pasted over the selection, or null when it can be inserted. A too long
   * selection never reached AI, so its run is ordinary dictation: the text may be a command that
   * was not carried out, and pasting it would replace everything the user selected.
   */
  private pasteBlockReason(run: RunSnapshot): string | null {
    if (run.appContext?.selectionTooLong) return SELECTION_TOO_LONG_REASON
    if (this.isSelectionRun(run) && run.appContext?.textContext?.selectionReadOnly) return 'selection_read_only'
    return null
  }

  /** Shows the result of a selection command that cannot replace the selection and settles the run. */
  private showSelectionResultCard(delivery: Delivery, text: string, reason: string): void {
    const { result, run, late } = delivery
    addRuntimeEvent('info', 'recorder', 'Showing selection result card', {
      runId: run.runId,
      reason,
      textLen: text.length,
      late,
    })
    this.services.overlay.showSelectionResult(run.runId, result.asrText, text)
    this.ports.settleRun(run.runId, { keepOverlay: true })
  }

  /** Shows the text on the fallback card and settles the run, keeping the card on screen. */
  private showFallback(delivery: Delivery, text: string, reason: string): void {
    const { runId } = delivery.run
    addRuntimeEvent('info', 'recorder', 'Showing fallback card', {
      runId,
      reason,
      textLen: text.length,
      late: delivery.late,
    })
    this.services.overlay.showFallback(text, reason, runId, delivery.warning)
    this.ports.settleRun(runId, { keepOverlay: true })
  }
}
