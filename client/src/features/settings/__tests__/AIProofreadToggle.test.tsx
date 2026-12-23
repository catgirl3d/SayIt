// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import { getDefault } from '@/services/defaults'

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  refreshRecorderSettings: vi.fn(),
}))

vi.mock('@/services/store', () => ({
  getPresetShortcuts: vi.fn(async () => ({})),
  getSetting: mocks.getSetting,
  setSetting: mocks.setSetting,
}))
vi.mock('@/services/recorder', () => ({
  refreshRecorderSettings: mocks.refreshRecorderSettings,
}))
vi.mock('@/hooks/useAiEnabled', () => ({
  useAiEnabled: () => true,
}))
vi.mock('@/services/bridge', () => ({
  beginShortcutCapture: vi.fn().mockResolvedValue(undefined),
  endShortcutCapture: vi.fn().mockResolvedValue(undefined),
  notifyShortcutsChanged: vi.fn(),
  onMouseShortcutCaptured: vi.fn(() => () => undefined),
  testShortcut: vi.fn().mockResolvedValue(true),
}))

import AIProofreadToggle from '../AIProofreadToggle'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function mockSavedMinDuration(value: number | Promise<number>) {
  mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
    if (key === 'shortcutToggleAi') return ''
    if (key === 'aiMinDurationSec') return value
    return getDefault(key, fallback)
  })
}

async function renderWithSavedMinDuration(value: number | Promise<number>) {
  mockSavedMinDuration(value)
  render(<AIProofreadToggle />)
  return screen.findByRole('spinbutton', { name: t('aiProofread.minDurationLabel') }) as Promise<HTMLInputElement>
}

describe('AIProofreadToggle minimum duration', () => {
  beforeEach(() => {
    mocks.getSetting.mockReset()
    mocks.setSetting.mockReset().mockResolvedValue(undefined)
    mocks.refreshRecorderSettings.mockReset().mockResolvedValue(undefined)
  })

  it('shows a saved threshold above the recording limit as the limit', async () => {
    const saved = deferred<number>()
    const input = await renderWithSavedMinDuration(saved.promise)

    await act(async () => { saved.resolve(500) })

    expect(input.value).toBe('300')
  })

  it('shows a saved negative threshold as zero', async () => {
    const saved = deferred<number>()
    const input = await renderWithSavedMinDuration(saved.promise)

    await act(async () => { saved.resolve(-5) })

    expect(input.value).toBe('0')
  })

  it('saves and shows an entered threshold above the recording limit as the limit', async () => {
    const saved = deferred<number>()
    const input = await renderWithSavedMinDuration(saved.promise)
    await act(async () => { saved.resolve(0) })

    fireEvent.change(input, { target: { value: '500' } })

    expect(mocks.setSetting).toHaveBeenCalledWith('aiMinDurationSec', 300)
    expect(input.value).toBe('300')
  })

  it('rounds a fractional entered threshold when saving', async () => {
    const saved = deferred<number>()
    const input = await renderWithSavedMinDuration(saved.promise)
    await act(async () => { saved.resolve(0) })

    fireEvent.change(input, { target: { value: '2.5' } })

    expect(mocks.setSetting).toHaveBeenCalledWith('aiMinDurationSec', 3)
    expect(input.value).toBe('3')
  })
})

describe('AIProofreadToggle shortcut conflicts', () => {
  beforeEach(() => {
    mocks.getSetting.mockReset().mockImplementation(async (key: string, fallback?: unknown) => {
      if (key === 'shortcutToggleAi') return ''
      if (key === 'aiMinDurationSec') return 0
      if (key === 'shortcutAsk') return 'CommandOrControl+K'
      if (key === 'shortcutTranslate') return 'CommandOrControl+J'
      return getDefault(key, fallback)
    })
    mocks.setSetting.mockReset().mockResolvedValue(undefined)
    mocks.refreshRecorderSettings.mockReset().mockResolvedValue(undefined)
  })

  it('rejects a combination assigned to translation', async () => {
    render(<AIProofreadToggle />)

    fireEvent.click(screen.getByRole('button', { name: t('shortcut.notSet') }))
    fireEvent.keyDown(window, { key: 'j', code: 'KeyJ', ctrlKey: true })
    fireEvent.keyUp(window, { key: 'j', code: 'KeyJ', ctrlKey: true })

    await waitFor(() => expect(screen.getByText(t('aiProofread.shortcutConflictTranslate'))).toBeTruthy())
    expect(mocks.setSetting).not.toHaveBeenCalledWith('shortcutToggleAi', expect.anything())
  })

  it('rejects a combination assigned to Ask AI', async () => {
    render(<AIProofreadToggle />)

    fireEvent.click(screen.getByRole('button', { name: t('shortcut.notSet') }))
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true })
    fireEvent.keyUp(window, { key: 'k', code: 'KeyK', ctrlKey: true })

    await waitFor(() => expect(screen.getByText(t('aiProofread.shortcutConflictAsk'))).toBeTruthy())
    expect(mocks.setSetting).not.toHaveBeenCalledWith('shortcutToggleAi', expect.anything())
  })
})
