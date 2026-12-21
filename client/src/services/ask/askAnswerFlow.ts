import { t } from '@/i18n'
import { describeProviderError } from '@/lib/errorMessages'
import { addRuntimeEvent } from '../debugLog'
import { requestAskAnswer, type AskRequestOutcome } from './askRequest'

export interface AskAnswerOverlay {
  showAnswerPending(token: number, question: string): void
  showAnswer(token: number, text: string): boolean
  showAnswerError(token: number, title: string, detail: string): boolean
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
    private readonly request: (question: string) => Promise<AskRequestOutcome> = requestAskAnswer,
  ) {}

  begin(runId: number, question: string): void {
    this.overlay.showAnswerPending(runId, question)
    void this.settle(runId, question)
  }

  private logDropped(outcome: AskRequestOutcome['kind']): void {
    addRuntimeEvent('info', 'ask', 'Ask answer dropped', {
      reason: 'card_inactive',
      outcome,
    })
  }

  private async settle(runId: number, question: string): Promise<void> {
    let outcome: AskRequestOutcome
    try {
      outcome = await this.request(question)
    } catch (error) {
      outcome = { kind: 'failed', error }
    }
    try {
      if (outcome.kind === 'answer') {
        if (!this.overlay.showAnswer(runId, outcome.text)) this.logDropped('answer')
        return
      }
      const { title, detail } = errorTexts(outcome)
      if (!this.overlay.showAnswerError(runId, title, detail)) this.logDropped(outcome.kind)
    } catch (error) {
      // The pending card is already on screen; an overlay failure leaves it untouched. Only the
      // error name is logged: the message may quote the question or the answer.
      addRuntimeEvent('warn', 'ask', 'Ask card update failed', {
        outcome: outcome.kind,
        errorName: error instanceof Error ? error.name : typeof error,
      })
    }
  }
}
