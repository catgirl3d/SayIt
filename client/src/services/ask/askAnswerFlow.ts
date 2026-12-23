import { t } from '@/i18n'
import { describeProviderError } from '@/lib/errorMessages'
import { addRuntimeEvent } from '../debugLog'
import { requestAskAnswer, type AskRequestOutcome } from './askRequest'

export interface AskAnswerOverlay {
  showAnswerPending(token: number, question: string): void
  showAnswer(token: number, text: string): boolean
  showAnswerError(token: number, title: string, detail: string): boolean
}

export interface AskAnswerHistory {
  saveAnswer(recordId: string, answerText: string): Promise<void>
}

function errorTexts(outcome: Exclude<AskRequestOutcome, { kind: 'answer' }>): { title: string; detail: string } {
  if (outcome.kind === 'config_incomplete') {
    return { title: t('ask.setupTitle'), detail: t('ask.setupDetail') }
  }
  if (outcome.kind === 'empty') {
    return { title: t('ask.failedTitle'), detail: t('err.provider.emptyCompletion') }
  }
  return { title: t('ask.failedTitle'), detail: describeProviderError(outcome.error).message }
}

export class AskAnswerFlow {
  constructor(
    private readonly overlay: AskAnswerOverlay,
    private readonly history: AskAnswerHistory,
    private readonly request: (question: string) => Promise<AskRequestOutcome> = requestAskAnswer,
  ) {}

  begin(runId: number, question: string, recordId: string | null): void {
    this.overlay.showAnswerPending(runId, question)
    void this.settle(runId, question, recordId)
  }

  private logNotShown(outcome: AskRequestOutcome['kind']): void {
    addRuntimeEvent('info', 'ask', 'Ask outcome not shown', {
      reason: 'card_inactive',
      outcome,
    })
  }

  /** The pending card is already on screen; an overlay failure leaves it untouched. Only the
   *  error name is logged: the message may quote the question or the answer. */
  private logCardUpdateFailed(outcome: AskRequestOutcome['kind'], error: unknown): void {
    addRuntimeEvent('warn', 'ask', 'Ask card update failed', {
      outcome,
      errorName: error instanceof Error ? error.name : typeof error,
    })
  }

  private async settle(runId: number, question: string, recordId: string | null): Promise<void> {
    let outcome: AskRequestOutcome
    try {
      outcome = await this.request(question)
    } catch (error) {
      outcome = { kind: 'failed', error }
    }
    if (outcome.kind === 'answer') {
      try {
        if (!this.overlay.showAnswer(runId, outcome.text)) this.logNotShown('answer')
      } catch (error) {
        this.logCardUpdateFailed('answer', error)
      }
      // The answer is saved after the card update regardless of whether the card is still
      // there; a closed, replaced or failed card must not lose it.
      if (recordId !== null) await this.history.saveAnswer(recordId, outcome.text)
      return
    }
    try {
      const { title, detail } = errorTexts(outcome)
      if (!this.overlay.showAnswerError(runId, title, detail)) this.logNotShown(outcome.kind)
    } catch (error) {
      this.logCardUpdateFailed(outcome.kind, error)
    }
  }
}
