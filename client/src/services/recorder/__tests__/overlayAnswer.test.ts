import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({ invoke: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => native.invoke(...args),
}))
vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(async () => undefined),
  listen: vi.fn(async () => () => {}),
}))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: vi.fn() }))
vi.mock('@/services/debugLog', () => ({ addRuntimeEvent: vi.fn() }))

import { setLocale } from '@/i18n'
import { OverlayService } from '../OverlayService'

type Command = 'present_overlay' | 'update_overlay_state' | 'hide_overlay' | 'set_escape_action_mode'

function calls(command: Command) {
  return native.invoke.mock.calls
    .filter(([name]) => name === command)
    .map(([, args]) => args as Record<string, unknown>)
}

function payloads(command: 'present_overlay' | 'update_overlay_state') {
  return calls(command).map((args) => args.data as Record<string, unknown>)
}

function latestPayload(command: 'present_overlay' | 'update_overlay_state') {
  const all = payloads(command)
  return all[all.length - 1]
}

function hideCount() {
  return calls('hide_overlay').length
}

function escapeCalls() {
  return calls('set_escape_action_mode')
}

function latestEscapeCall() {
  const all = escapeCalls()
  return all[all.length - 1]
}

describe('overlay answer card', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setLocale('en')
    native.invoke.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('shows a pending answer card and arms a dismiss_fallback Esc without auto-hide', async () => {
    const overlay = new OverlayService(() => 0)

    overlay.showAnswerPending(41, 'What is the capital of France?')

    expect(overlay.cardToken).toBe(41)
    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'answer',
      cardToken: 41,
      answerPhase: 'pending',
      answerQuestion: 'What is the capital of France?',
    })
    expect(latestEscapeCall()).toMatchObject({ mode: 'dismiss_fallback', token: 41 })

    await vi.advanceTimersByTimeAsync(120_000)
    expect(hideCount()).toBe(0)
    expect(payloads('update_overlay_state')).toHaveLength(0)
  })

  it('updates the pending card in place, re-arms Esc, and rejects a second settlement', async () => {
    const overlay = new OverlayService(() => 0)
    overlay.showAnswerPending(41, 'What is the capital of France?')

    expect(overlay.showAnswer(41, 'Paris.')).toBe(true)
    await vi.advanceTimersByTimeAsync(0)

    expect(latestPayload('update_overlay_state')).toMatchObject({
      state: 'answer',
      cardToken: 41,
      answerPhase: 'ready',
      answerQuestion: 'What is the capital of France?',
      answerText: 'Paris.',
    })
    expect(latestEscapeCall()).toMatchObject({ mode: 'dismiss_fallback', token: 41 })

    expect(overlay.showAnswer(41, 'Lyon.')).toBe(false)
    expect(overlay.showAnswerError(41, 'Title', 'Detail')).toBe(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(payloads('update_overlay_state')).toHaveLength(1)
    expect(escapeCalls().filter((call) => call.mode === 'dismiss_fallback')).toHaveLength(2)
  })

  it('switches the pending card to an error in place and rejects later updates', async () => {
    const overlay = new OverlayService(() => 0)
    overlay.showAnswerPending(41, 'What is the capital of France?')

    expect(overlay.showAnswerError(41, 'Set up an AI provider', 'Add one and try again.')).toBe(true)
    await vi.advanceTimersByTimeAsync(0)

    expect(latestPayload('update_overlay_state')).toMatchObject({
      state: 'answer',
      cardToken: 41,
      answerPhase: 'error',
      answerQuestion: 'What is the capital of France?',
      answerErrorTitle: 'Set up an AI provider',
      answerErrorDetail: 'Add one and try again.',
    })
    expect(latestEscapeCall()).toMatchObject({ mode: 'dismiss_fallback', token: 41 })
    expect(overlay.showAnswer(41, 'Paris.')).toBe(false)
    expect(overlay.showAnswerError(41, 'Again', 'Again')).toBe(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(payloads('update_overlay_state')).toHaveLength(1)
  })

  it.each([
    { name: 'an answer', settle: (overlay: OverlayService) => overlay.showAnswer(41, 'Paris.'), phase: 'ready' },
    { name: 'an error', settle: (overlay: OverlayService) => overlay.showAnswerError(41, 'Title', 'Detail'), phase: 'error' },
  ])('sends $name that comes at once only after the pending card is shown', async ({ settle, phase }) => {
    let finishPresent!: (showId: number) => void
    native.invoke.mockImplementation((command: Command) => (
      command === 'present_overlay'
        ? new Promise<number>((resolve) => { finishPresent = resolve })
        : Promise.resolve(undefined)
    ))
    const overlay = new OverlayService(() => 0)
    overlay.showAnswerPending(41, 'Question')

    expect(settle(overlay)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(payloads('update_overlay_state')).toHaveLength(0)

    finishPresent(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(payloads('update_overlay_state')).toHaveLength(1)
    expect(latestPayload('update_overlay_state')).toMatchObject({ cardToken: 41, answerPhase: phase })
  })

  it('rejects updates for a wrong token or when no answer card is current', () => {
    const overlay = new OverlayService(() => 0)
    expect(overlay.showAnswer(41, 'Paris.')).toBe(false)
    expect(overlay.showAnswerError(41, 'Title', 'Detail')).toBe(false)
    expect(payloads('update_overlay_state')).toHaveLength(0)

    overlay.showAnswerPending(41, 'Question')
    const escapesBefore = escapeCalls().length
    expect(overlay.showAnswer(42, 'Paris.')).toBe(false)
    expect(overlay.showAnswerError(42, 'Title', 'Detail')).toBe(false)
    expect(overlay.cardToken).toBe(41)
    expect(payloads('update_overlay_state')).toHaveLength(0)
    expect(escapeCalls()).toHaveLength(escapesBefore)
  })

  it('clears the answer token when another presentation starts', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showAnswerPending(41, 'Question')

    overlay.showWaiting()

    expect(overlay.cardToken).toBe(0)
    expect(overlay.showAnswer(41, 'Paris.')).toBe(false)
    expect(overlay.showAnswerError(41, 'Title', 'Detail')).toBe(false)
    expect(payloads('update_overlay_state')).toHaveLength(0)
  })

  it.each([
    { name: 'the preset switch', confirm: (overlay: OverlayService) => overlay.showPresetSwitched('Fast', true) },
    { name: 'the AI cleanup toggle', confirm: (overlay: OverlayService) => overlay.showAiCleanupToggled(true) },
  ])('keeps the card when a shortcut asks to confirm $name', async ({ confirm }) => {
    const overlay = new OverlayService(() => 0)
    overlay.showAnswerPending(41, 'Question')

    confirm(overlay)
    expect(overlay.showAnswer(41, 'Paris.')).toBe(true)
    confirm(overlay)
    await vi.advanceTimersByTimeAsync(10_000)

    expect(overlay.cardToken).toBe(41)
    expect(payloads('present_overlay')).toHaveLength(1)
    expect(hideCount()).toBe(0)

    await overlay.hide()
    confirm(overlay)
    expect(latestPayload('present_overlay')).toMatchObject({ state: 'toast' })
  })

  it('drops answer updates after hide, as when computer subtitles start', async () => {
    const overlay = new OverlayService(() => 0)
    overlay.showAnswerPending(41, 'Question')

    await overlay.hide()

    expect(overlay.cardToken).toBe(0)
    expect(hideCount()).toBe(1)
    const updatesAfterHide = payloads('update_overlay_state').length
    const escapesAfterHide = escapeCalls().length

    expect(overlay.showAnswer(41, 'Paris.')).toBe(false)
    expect(overlay.showAnswerError(41, 'Title', 'Detail')).toBe(false)
    expect(payloads('update_overlay_state')).toHaveLength(updatesAfterHide)
    expect(escapeCalls()).toHaveLength(escapesAfterHide)
    expect(latestEscapeCall()).toMatchObject({ mode: 'off' })
  })

  it('presents a ready selection result card directly without auto-hide and dismisses by token', async () => {
    const overlay = new OverlayService(() => 0)

    overlay.showSelectionResult(41, 'translate', 'Переклад')

    expect(overlay.cardToken).toBe(41)
    expect(payloads('present_overlay')).toHaveLength(1)
    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'answer',
      cardToken: 41,
      answerPhase: 'ready',
      answerQuestion: 'translate',
      answerKind: 'selection',
      answerText: 'Переклад',
    })
    expect(latestEscapeCall()).toMatchObject({ mode: 'dismiss_fallback', token: 41 })
    expect(payloads('update_overlay_state')).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(120_000)
    expect(hideCount()).toBe(0)

    expect(overlay.dismissCard(41)).toBe(true)
    expect(hideCount()).toBe(1)
    expect(overlay.cardToken).toBe(0)
    expect(overlay.dismissCard(41)).toBe(false)
  })

  it('never auto-hides in ready or error phase', async () => {
    const ready = new OverlayService(() => 0)
    ready.showAnswerPending(41, 'Question')
    ready.showAnswer(41, 'Answer')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(hideCount()).toBe(0)

    const error = new OverlayService(() => 0)
    error.showAnswerPending(41, 'Question')
    error.showAnswerError(41, 'Title', 'Detail')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(hideCount()).toBe(0)
  })

  it('carries askRun on waiting, listening, warning and thinking payloads for an ask run', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showWaiting({ ask: true })
    expect(latestPayload('present_overlay')).toMatchObject({ state: 'waiting', askRun: true })

    overlay.startListeningTicker(1)
    expect(latestPayload('update_overlay_state')).toMatchObject({ state: 'listening', askRun: true })

    overlay.showLowVolumeWarning()
    expect(latestPayload('update_overlay_state')).toMatchObject({ state: 'listening', askRun: true })

    overlay.showThinking(2, 1)
    expect(latestPayload('update_overlay_state')).toMatchObject({ state: 'thinking', askRun: true })
    overlay.stopListeningTicker()
  })

  it('carries askRun false on dictation payloads', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showWaiting()
    expect(latestPayload('present_overlay')).toMatchObject({ state: 'waiting', askRun: false })

    overlay.startListeningTicker(1)
    expect(latestPayload('update_overlay_state')).toMatchObject({ state: 'listening', askRun: false })

    overlay.showLowVolumeWarning()
    expect(latestPayload('update_overlay_state')).toMatchObject({ state: 'listening', askRun: false })

    overlay.showThinking(2, 1)
    expect(latestPayload('update_overlay_state')).toMatchObject({ state: 'thinking', askRun: false })
    overlay.stopListeningTicker()
  })

  it('keeps the ask label through the microphone hint lifecycle', async () => {
    const overlay = new OverlayService(() => 0)
    overlay.showWaiting({ ask: true })
    overlay.startListeningTicker(1)
    overlay.showMicSourceHint({ mode: 'fixed', label: 'USB Headset' })

    expect(latestPayload('update_overlay_state')).toMatchObject({
      state: 'listening',
      askRun: true,
      micSourceLabel: 'USB Headset',
    })

    await vi.advanceTimersByTimeAsync(3_000)
    expect(latestPayload('update_overlay_state')).toMatchObject({
      askRun: true,
      micSourceMode: null,
      micSourceLabel: '',
    })
    overlay.stopListeningTicker()
  })

  it('keeps askRun on the animated thinking exit update', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showWaiting({ ask: true })
    overlay.showThinking(2, 1)

    void overlay.hide()

    expect(latestPayload('update_overlay_state')).toMatchObject({
      state: 'thinking',
      exit: true,
      askRun: true,
    })
  })

  it('does not add askRun to answer card or toast payloads', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showWaiting({ ask: true })

    overlay.showAnswerPending(41, 'Question')
    expect(latestPayload('present_overlay')).not.toHaveProperty('askRun')

    overlay.showCanceled()
    expect(latestPayload('present_overlay')).not.toHaveProperty('askRun')
  })
})

describe('overlay translation', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setLocale('en')
    native.invoke.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('presents the AI processing state with the Esc cancel of the run', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showTranslating(7)

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'thinking', thinkingAi: true, elapsedSec: 0, askRun: false,
    })
    expect(latestEscapeCall()).toEqual({ mode: 'cancel_processing', token: 7 })
  })

  it('shows the translation card with the original above it', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showTranslation(7, 'Hallo', 'Hello')

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'answer',
      cardToken: 7,
      answerPhase: 'ready',
      answerKind: 'translation',
      answerQuestion: 'Hallo',
      answerText: 'Hello',
    })
    expect(latestEscapeCall()).toEqual({ mode: 'dismiss_fallback', token: 7 })
  })
})
