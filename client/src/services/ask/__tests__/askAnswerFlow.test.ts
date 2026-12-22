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
    const flow = new AskAnswerFlow(overlay, requestSpy)

    flow.begin(7, 'What is the capital of France?')

    expect(overlay.showAnswerPending).toHaveBeenCalledWith(7, 'What is the capital of France?')
    expect(requestSpy).toHaveBeenCalledWith('What is the capital of France?')
    expect(sawPendingBeforeRequest).toBe(true)
    request.resolve({ kind: 'answer', text: 'Paris.' })
    await flushMicrotasks()
    expect(overlay.showAnswer).toHaveBeenCalledWith(7, 'Paris.')
  })

  it('shows the answer only while the card token is active', async () => {
    const overlay = makeOverlay()
    const flow = new AskAnswerFlow(overlay, async () => ({
      kind: 'answer', text: 'Paris.',
    }))

    flow.begin(7, 'Question')
    await flushMicrotasks()

    expect(overlay.showAnswer).toHaveBeenCalledWith(7, 'Paris.')
    expect(overlay.showAnswerError).not.toHaveBeenCalled()
    expect(mocks.addRuntimeEvent).not.toHaveBeenCalled()
  })

  it('drops the answer and logs card_inactive after the card is gone', async () => {
    const overlay = makeOverlay()
    vi.mocked(overlay.showAnswer).mockReturnValue(false)
    const flow = new AskAnswerFlow(overlay, async () => ({
      kind: 'answer', text: 'Paris.',
    }))

    flow.begin(7, 'Question')
    await flushMicrotasks()

    expect(mocks.addRuntimeEvent).toHaveBeenCalledWith('info', 'ask', 'Ask answer dropped', {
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
    const flow = new AskAnswerFlow(overlay, async () => outcome)

    flow.begin(11, 'Question')
    await flushMicrotasks()

    expect(overlay.showAnswerError).toHaveBeenCalledWith(11, title, detail)
    expect(overlay.showAnswer).not.toHaveBeenCalled()
  })

  it('drops an error and logs card_inactive after the card is gone', async () => {
    const overlay = makeOverlay()
    vi.mocked(overlay.showAnswerError).mockReturnValue(false)
    const flow = new AskAnswerFlow(overlay, async () => ({ kind: 'empty' }))

    flow.begin(12, 'Question')
    await flushMicrotasks()

    expect(mocks.addRuntimeEvent).toHaveBeenCalledWith('info', 'ask', 'Ask answer dropped', {
      reason: 'card_inactive',
      outcome: 'empty',
    })
  })

  it('logs a failed card update without the question, answer or error message', async () => {
    const overlay = makeOverlay()
    vi.mocked(overlay.showAnswer).mockImplementation(() => {
      throw new TypeError('secret overlay failure detail')
    })
    const flow = new AskAnswerFlow(overlay, async () => ({
      kind: 'answer', text: 'Secret answer',
    }))

    expect(() => flow.begin(14, 'Secret question')).not.toThrow()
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
    const flow = new AskAnswerFlow(overlay, async () => { throw error })

    expect(() => flow.begin(13, 'Question')).not.toThrow()
    await flushMicrotasks()

    expect(overlay.showAnswerError).toHaveBeenCalledWith(
      13,
      t('ask.failedTitle'),
      describeProviderError(error).message,
    )
  })
})
