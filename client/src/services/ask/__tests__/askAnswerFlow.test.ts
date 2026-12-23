import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ addRuntimeEvent: vi.fn() }))

vi.mock('@/services/debugLog', () => ({ addRuntimeEvent: mocks.addRuntimeEvent }))

import { setLocale, t } from '@/i18n'
import { describeProviderError } from '@/lib/errorMessages'
import { AskAnswerFlow, type AskAnswerOverlay } from '../askAnswerFlow'
import type { AskRequestOutcome } from '../askRequest'
import { flushMicrotasks } from '@/services/__tests__/flushMicrotasks'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function makeOverlay() {
  const overlay: AskAnswerOverlay = {
    showAnswerPending: vi.fn(),
    showAnswer: vi.fn(() => true),
    showAnswerError: vi.fn(() => true),
  }
  return overlay
}

function makeHistory() {
  return { saveAnswer: vi.fn(async (_recordId: string, _answerText: string) => undefined) }
}

describe('AskAnswerFlow', () => {
  beforeEach(() => {
    setLocale('en')
    mocks.addRuntimeEvent.mockReset()
  })

  it('shows the pending card synchronously in begin before starting the request', async () => {
    const overlay = makeOverlay()
    const request = deferred<AskRequestOutcome>()
    let sawPendingBeforeRequest = false
    const requestSpy = vi.fn((_question: string) => {
      sawPendingBeforeRequest = vi.mocked(overlay.showAnswerPending).mock.calls.length === 1
      return request.promise
    })
    const flow = new AskAnswerFlow(overlay, makeHistory(), requestSpy)

    flow.begin(7, 'What is the capital of France?', null)

    expect(overlay.showAnswerPending).toHaveBeenCalledWith(7, 'What is the capital of France?')
    expect(requestSpy).toHaveBeenCalledWith('What is the capital of France?')
    expect(sawPendingBeforeRequest).toBe(true)
    request.resolve({ kind: 'answer', text: 'Paris.' })
    await flushMicrotasks()
    expect(overlay.showAnswer).toHaveBeenCalledWith(7, 'Paris.')
  })

  it('shows the answer only while the card token is active', async () => {
    const overlay = makeOverlay()
    const flow = new AskAnswerFlow(overlay, makeHistory(), async () => ({
      kind: 'answer', text: 'Paris.',
    }))

    flow.begin(7, 'Question', null)
    await flushMicrotasks()

    expect(overlay.showAnswer).toHaveBeenCalledWith(7, 'Paris.')
    expect(overlay.showAnswerError).not.toHaveBeenCalled()
    expect(mocks.addRuntimeEvent).not.toHaveBeenCalled()
  })

  it('does not show the answer and logs card_inactive after the card is gone', async () => {
    const overlay = makeOverlay()
    vi.mocked(overlay.showAnswer).mockReturnValue(false)
    const flow = new AskAnswerFlow(overlay, makeHistory(), async () => ({
      kind: 'answer', text: 'Paris.',
    }))

    flow.begin(7, 'Question', null)
    await flushMicrotasks()

    expect(mocks.addRuntimeEvent).toHaveBeenCalledWith('info', 'ask', 'Ask outcome not shown', {
      reason: 'card_inactive',
      outcome: 'answer',
    })
  })

  it.each<{ name: string; outcome: AskRequestOutcome; title: string; detail: string }>([
    {
      name: 'incomplete config',
      outcome: { kind: 'config_incomplete' },
      title: t('ask.setupTitle'),
      detail: t('ask.setupDetail'),
    },
    {
      name: 'empty answer',
      outcome: { kind: 'empty' },
      title: t('ask.failedTitle'),
      detail: t('err.provider.emptyCompletion'),
    },
    {
      name: 'failed request',
      outcome: { kind: 'failed', error: new Error('sayit_error:provider_bad_key:bad key') },
      title: t('ask.failedTitle'),
      detail: describeProviderError(new Error('sayit_error:provider_bad_key:bad key')).message,
    },
  ])('maps $name to the contract error card', async ({ outcome, title, detail }) => {
    const overlay = makeOverlay()
    const flow = new AskAnswerFlow(overlay, makeHistory(), async () => outcome)

    flow.begin(11, 'Question', null)
    await flushMicrotasks()

    expect(overlay.showAnswerError).toHaveBeenCalledWith(11, title, detail)
    expect(overlay.showAnswer).not.toHaveBeenCalled()
  })

  it('does not show an error and logs card_inactive after the card is gone', async () => {
    const overlay = makeOverlay()
    vi.mocked(overlay.showAnswerError).mockReturnValue(false)
    const flow = new AskAnswerFlow(overlay, makeHistory(), async () => ({ kind: 'empty' }))

    flow.begin(12, 'Question', null)
    await flushMicrotasks()

    expect(mocks.addRuntimeEvent).toHaveBeenCalledWith('info', 'ask', 'Ask outcome not shown', {
      reason: 'card_inactive',
      outcome: 'empty',
    })
  })

  it('logs a failed card update without the question, answer or error message', async () => {
    const overlay = makeOverlay()
    vi.mocked(overlay.showAnswer).mockImplementation(() => {
      throw new TypeError('secret overlay failure detail')
    })
    const flow = new AskAnswerFlow(overlay, makeHistory(), async () => ({
      kind: 'answer', text: 'Secret answer',
    }))

    expect(() => flow.begin(14, 'Secret question', null)).not.toThrow()
    await flushMicrotasks()

    expect(mocks.addRuntimeEvent).toHaveBeenCalledWith('warn', 'ask', 'Ask card update failed', {
      outcome: 'answer',
      errorName: 'TypeError',
    })
    const serialized = JSON.stringify(mocks.addRuntimeEvent.mock.calls)
    expect(serialized).not.toContain('Secret question')
    expect(serialized).not.toContain('Secret answer')
    expect(serialized).not.toContain('secret overlay failure detail')
  })

  it('never rejects when an injected request throws', async () => {
    const overlay = makeOverlay()
    const error = new Error('unexpected failure')
    const flow = new AskAnswerFlow(overlay, makeHistory(), async () => { throw error })

    expect(() => flow.begin(13, 'Question', null)).not.toThrow()
    await flushMicrotasks()

    expect(overlay.showAnswerError).toHaveBeenCalledWith(
      13,
      t('ask.failedTitle'),
      describeProviderError(error).message,
    )
  })

  it('updates the card first and then saves the answer on the question record', async () => {
    const overlay = makeOverlay()
    const history = makeHistory()
    const order: string[] = []
    vi.mocked(overlay.showAnswer).mockImplementation(() => {
      order.push('card')
      return true
    })
    history.saveAnswer.mockImplementation(async () => {
      order.push('save')
    })
    const flow = new AskAnswerFlow(overlay, history, async () => ({
      kind: 'answer', text: 'Paris.',
    }))

    flow.begin(7, 'Question', 'rec-1')
    await flushMicrotasks()

    expect(order).toEqual(['card', 'save'])
    expect(history.saveAnswer).toHaveBeenCalledWith('rec-1', 'Paris.')
  })

  it('saves the answer even when the card was closed before it arrived', async () => {
    const overlay = makeOverlay()
    vi.mocked(overlay.showAnswer).mockReturnValue(false)
    const history = makeHistory()
    const flow = new AskAnswerFlow(overlay, history, async () => ({
      kind: 'answer', text: 'Paris.',
    }))

    flow.begin(7, 'Question', 'rec-1')
    await flushMicrotasks()

    expect(history.saveAnswer).toHaveBeenCalledWith('rec-1', 'Paris.')
  })

  it('saves the answer even when updating the card throws', async () => {
    const overlay = makeOverlay()
    vi.mocked(overlay.showAnswer).mockImplementation(() => {
      throw new TypeError('overlay failure')
    })
    const history = makeHistory()
    const flow = new AskAnswerFlow(overlay, history, async () => ({
      kind: 'answer', text: 'Paris.',
    }))

    flow.begin(7, 'Question', 'rec-1')
    await flushMicrotasks()

    expect(history.saveAnswer).toHaveBeenCalledWith('rec-1', 'Paris.')
    expect(mocks.addRuntimeEvent).toHaveBeenCalledWith('warn', 'ask', 'Ask card update failed', {
      outcome: 'answer',
      errorName: 'TypeError',
    })
  })

  it('saves nothing when the question has no History record id', async () => {
    const overlay = makeOverlay()
    const history = makeHistory()
    const flow = new AskAnswerFlow(overlay, history, async () => ({
      kind: 'answer', text: 'Paris.',
    }))

    flow.begin(7, 'Question', null)
    await flushMicrotasks()

    expect(history.saveAnswer).not.toHaveBeenCalled()
  })

  it.each<{ name: string; outcome: AskRequestOutcome }>([
    { name: 'empty', outcome: { kind: 'empty' } },
    { name: 'failed', outcome: { kind: 'failed', error: new Error('provider failed') } },
    { name: 'config_incomplete', outcome: { kind: 'config_incomplete' } },
  ])('saves nothing for a $name outcome', async ({ outcome }) => {
    const overlay = makeOverlay()
    const history = makeHistory()
    const flow = new AskAnswerFlow(overlay, history, async () => outcome)

    flow.begin(11, 'Question', 'rec-1')
    await flushMicrotasks()

    expect(history.saveAnswer).not.toHaveBeenCalled()
  })
})
