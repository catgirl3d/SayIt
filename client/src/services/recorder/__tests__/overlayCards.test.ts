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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function latestPayload(command: 'present_overlay' | 'update_overlay_state') {
  const all = native.invoke.mock.calls
    .filter(([name]) => name === command)
    .map(([, args]) => (isRecord(args) && isRecord(args.data) ? args.data : undefined))
  return all[all.length - 1]
}

function hideCount() {
  return native.invoke.mock.calls.filter(([name]) => name === 'hide_overlay').length
}

describe('overlay cards', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setLocale('en')
    native.invoke.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('tracks the token of a fallback or failure card until it is hidden', async () => {
    const overlay = new OverlayService(() => 0)
    expect(overlay.cardToken).toBe(0)

    overlay.showFallback('recognized words', 'not_editable', 91)
    expect(overlay.cardToken).toBe(91)
    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'fallback',
      cardToken: 91,
    })

    await overlay.hide()
    expect(overlay.cardToken).toBe(0)

    overlay.showFailureCard(92, 'Failed', 'Cause')
    expect(overlay.cardToken).toBe(92)
    await overlay.hide()
    expect(overlay.cardToken).toBe(0)
  })

  it('rejects a dismissal with token 0 when no card is shown', () => {
    const overlay = new OverlayService(() => 0)

    expect(overlay.dismissCard(0)).toBe(false)
    expect(hideCount()).toBe(0)
  })

  it('dismisses only the card with its own token, once', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showFallback('recognized words', 'not_editable', 93)

    expect(overlay.dismissCard(94)).toBe(false)
    expect(hideCount()).toBe(0)
    expect(overlay.cardToken).toBe(93)

    expect(overlay.dismissCard(93)).toBe(true)
    expect(hideCount()).toBe(1)
    expect(overlay.cardToken).toBe(0)

    expect(overlay.dismissCard(93)).toBe(false)
    expect(hideCount()).toBe(1)
  })

  it('shows an unknown-recovery failure card with its warning', () => {
    const overlay = new OverlayService(() => 0)

    overlay.showFailureCard(95, 'Title', 'Detail', 'Careful')

    expect(latestPayload('present_overlay')).toMatchObject({
      state: 'failure',
      cardToken: 95,
      failureTitle: 'Title',
      failureDetail: 'Detail',
      failureRecovery: 'unknown',
      warning: 'Careful',
    })
  })

  it('clears the warning of the previous card when none is given', () => {
    const overlay = new OverlayService(() => 0)
    overlay.showFailureCard(95, 'Title', 'Detail', 'Careful')

    overlay.showFailureCard(96, 'Title', 'Detail')

    expect(latestPayload('present_overlay')).toMatchObject({ cardToken: 96, warning: '' })
  })
})
