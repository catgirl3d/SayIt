import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({ invoke: vi.fn() }))
const runtimeEvents = vi.hoisted(() => ({ addRuntimeEvent: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => native.invoke(...args),
}))
vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(async () => undefined),
  listen: vi.fn(async () => () => {}),
}))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: vi.fn() }))
vi.mock('@/services/debugLog', () => ({
  addRuntimeEvent: (...args: unknown[]) => runtimeEvents.addRuntimeEvent(...args),
}))

import { setLocale, t } from '@/i18n'
import { OVERLAY_EXIT_HIDE_DELAY_MS, OVERLAY_WINDOW_WIDTH, OverlayService } from '../OverlayService'

function payloads(command: 'present_overlay' | 'update_overlay_state') {
  return native.invoke.mock.calls
    .filter(([name]) => name === command)
    .map(([, args]) => (args as { data: Record<string, unknown> }).data)
}

function latestPayload(command: 'present_overlay' | 'update_overlay_state') {
  const all = payloads(command)
  return all[all.length - 1]
}

function hideCount() {
  return native.invoke.mock.calls.filter(([name]) => name === 'hide_overlay').length
}

describe('overlay toasts', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setLocale('en')
    native.invoke.mockReset().mockResolvedValue(undefined)
    runtimeEvents.addRuntimeEvent.mockReset()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('shows the preset-switch toast and auto-hides it after 1600ms', async () => {
    const overlay = new OverlayService(() => 0)
    overlay.showPresetSwitched('Fast', true)

    expect(payloads('present_overlay')).toHaveLength(1)
    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      toastText: t('overlay.toastPresetSwitched', { name: 'Fast' }),
      toastTone: 'info',
    })

    await vi.advanceTimersByTimeAsync(1599)
    expect(hideCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(hideCount()).toBe(0)
    expect(latestPayload('update_overlay_state')).toMatchObject({ state: 'toast', exit: true })
    await vi.advanceTimersByTimeAsync(OVERLAY_EXIT_HIDE_DELAY_MS)
    expect(hideCount()).toBe(1)
  })

  it('says AI processing is off in the preset-switch toast and hides it after 2400ms', async () => {
    const overlay = new OverlayService(() => 0)
    overlay.showPresetSwitched('Fast', false)

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      toastText: t('overlay.toastPresetSwitchedAiOff', { name: 'Fast' }),
      toastTone: 'info',
    })

    await vi.advanceTimersByTimeAsync(2399)
    expect(hideCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(latestPayload('update_overlay_state')).toMatchObject({ state: 'toast', exit: true })
    await vi.advanceTimersByTimeAsync(OVERLAY_EXIT_HIDE_DELAY_MS)
    expect(hideCount()).toBe(1)
  })

  it('keeps an expired toast timer from hiding a card presented later', async () => {
    const overlay = new OverlayService(() => 0)
    overlay.showAsrWarning()
    overlay.showCanceled()

    await vi.advanceTimersByTimeAsync(900)
    expect(hideCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(OVERLAY_EXIT_HIDE_DELAY_MS)
    expect(hideCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(5000)
    expect(hideCount()).toBe(1)
  })

  it.each([
    ['timeout', 'raw_text', 'overlay.toastAiCleanupTimeout'],
    ['timeout', 'original_selection', 'overlay.toastAiSelectionTimeout'],
    ['provider_error', 'raw_text', 'overlay.toastAiCleanupError'],
    ['provider_error', 'original_selection', 'overlay.toastAiSelectionError'],
    ['empty_result', 'raw_text', 'overlay.toastAiCleanupEmpty'],
    ['empty_result', 'original_selection', 'overlay.toastAiSelectionEmpty'],
    ['incomplete_profile', 'raw_text', 'overlay.toastAiCleanupProfile'],
    ['incomplete_profile', 'original_selection', 'overlay.toastAiSelectionProfile'],
  ] as const)('shows the %s AI cleanup failure toast with its own reason for %s', (reason, textWithoutAi, key) => {
    const overlay = new OverlayService(() => 0)
    overlay.showAiCleanupFailed(reason, textWithoutAi)

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      toastText: t(key),
      toastTone: 'warn',
    })
  })

  it('appends the dictionary warning label and auto-hides the AI failure toast after 4000ms', async () => {
    const overlay = new OverlayService(() => 0)
    overlay.showAiCleanupFailed('timeout', 'raw_text', t('asr.deepgramKeytermLimitToast'))

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      toastText: `${t('overlay.toastAiCleanupTimeout')} · ${t('asr.deepgramKeytermLimitToast')}`,
      toastTone: 'warn',
    })

    await vi.advanceTimersByTimeAsync(3999)
    expect(hideCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(hideCount()).toBe(0)
    expect(latestPayload('update_overlay_state')).toMatchObject({ state: 'toast', exit: true })
    await vi.advanceTimersByTimeAsync(OVERLAY_EXIT_HIDE_DELAY_MS)
    expect(hideCount()).toBe(1)
  })

  it('appends the dictionary warning label to the server AI unavailable toast', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showServerAiUnavailable('raw_text', t('asr.deepgramKeytermLimitToast'))

    expect(latestPayload('present_overlay')).toMatchObject({
      toastText: `${t('overlay.toastServerAiUnavailable')} · ${t('asr.deepgramKeytermLimitToast')}`,
    })
  })

  it.each([
    { textWithoutAi: 'raw_text' as const, key: 'overlay.toastServerAiUnavailable' as const },
    { textWithoutAi: 'original_selection' as const, key: 'overlay.toastServerAiSelectionUnchanged' as const },
  ])('shows the server AI unavailable toast for $textWithoutAi and hides it after 4000ms', async ({ textWithoutAi, key }) => {
    const overlay = new OverlayService(() => 0)
    overlay.showServerAiUnavailable(textWithoutAi)

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      toastText: t(key),
      toastTone: 'warn',
    })
    expect(runtimeEvents.addRuntimeEvent).toHaveBeenCalledWith(
      'warn',
      'recorder',
      'Showing server AI unavailable toast',
    )

    await vi.advanceTimersByTimeAsync(3999)
    expect(hideCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(hideCount()).toBe(0)
    expect(latestPayload('update_overlay_state')).toMatchObject({ state: 'toast', exit: true })
    await vi.advanceTimersByTimeAsync(OVERLAY_EXIT_HIDE_DELAY_MS)
    expect(hideCount()).toBe(1)
  })

  it('publishes the mic-source hint and drops it from the payload after 3000ms', async () => {
    const overlay = new OverlayService(() => 0)
    overlay.startListeningTicker()
    overlay.showMicSourceHint({ mode: 'fixed', label: 'USB Headset' })

    expect(latestPayload('update_overlay_state')).toMatchObject({
      state: 'listening',
      micSourceMode: 'fixed',
      micSourceLabel: 'USB Headset',
    })

    await vi.advanceTimersByTimeAsync(3000)
    expect(latestPayload('update_overlay_state')).toMatchObject({
      micSourceMode: null,
      micSourceLabel: '',
    })
  })

  it('sends the low-volume warning as an amber listening line', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showLowVolumeWarning()

    expect(latestPayload('update_overlay_state')).toMatchObject({
      state: 'listening',
      warning: t('overlay.warnLowVolume'),
      warningTone: 'warn',
    })
  })

  it('reports a silent virtual input without implying it is the system default', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showNoSignalWarning({ virtualMic: true })

    expect(latestPayload('update_overlay_state')).toMatchObject({
      state: 'listening',
      warning: 'Virtual mic, no sound',
      warningTone: 'error',
    })
  })

  it('uses one fixed window width for every base presentation', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showWaiting()
    overlay.startListeningTicker()
    overlay.showThinking(10)
    overlay.showPresetSwitched('Fast', true)
    overlay.showError('Audio capture failed')

    const basePayloads = [
      ...payloads('present_overlay'),
      ...payloads('update_overlay_state'),
    ]
    expect(basePayloads.length).toBeGreaterThanOrEqual(5)
    for (const payload of basePayloads) {
      expect(payload.baseWidth).toBe(OVERLAY_WINDOW_WIDTH)
      expect(typeof payload.recordingWidth).toBe('number')
    }
  })

  it('uses the fixed window width for toast notices', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showAiCleanupFailed('provider_error', 'raw_text')

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'toast',
      baseWidth: OVERLAY_WINDOW_WIDTH,
    })
  })

  it('uses the fixed window width for error notices', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showError('Audio capture failed')

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'error',
      baseWidth: OVERLAY_WINDOW_WIDTH,
      errorMessage: 'Audio capture failed',
    })
  })
})

describe('overlay translate notices', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setLocale('en')
    native.invoke.mockReset().mockResolvedValue(undefined)
    runtimeEvents.addRuntimeEvent.mockReset()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it.each([
    { reason: 'no_selection', text: () => t('overlay.toastTranslateNoSelection') },
    { reason: 'selection_too_long', text: () => t('overlay.toastTranslateTooLong', { limit: 6000 }) },
  ] as const)('warns about $reason and hides after 4000ms', async ({ reason, text }) => {
    const overlay = new OverlayService(() => 0)
    overlay.showTranslateNotice(reason)

    expect(latestPayload('present_overlay')).toMatchObject({ state: 'toast', toastTone: 'warn', toastText: text() })
    expect(runtimeEvents.addRuntimeEvent).toHaveBeenCalledWith('warn', 'recorder', 'Showing translate notice', { reason })
    await vi.advanceTimersByTimeAsync(3999)
    expect(hideCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(hideCount()).toBe(1)
  })
})
