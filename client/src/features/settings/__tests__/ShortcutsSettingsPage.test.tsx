// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import { getDefault } from '@/services/defaults'
import { recordShortcut, shortcutInputRoot, shortcutRecordButton } from '@/storybook/shortcutInputDom'

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  getPresetShortcuts: vi.fn(),
  notifyShortcutsChanged: vi.fn(),
}))

vi.mock('@/services/store', () => ({
  getPresetShortcuts: mocks.getPresetShortcuts,
  getSetting: mocks.getSetting,
  setSetting: mocks.setSetting,
}))
vi.mock('@/services/webviewKeyboardFallback', () => ({
  refreshPTTSetting: vi.fn().mockResolvedValue(undefined),
  setShortcutCaptureActive: vi.fn(),
}))
vi.mock('@/services/recorder', () => ({
  refreshRecorderSettings: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/services/bridge', () => ({
  beginShortcutCapture: vi.fn().mockResolvedValue(undefined),
  endShortcutCapture: vi.fn().mockResolvedValue(undefined),
  notifyShortcutsChanged: mocks.notifyShortcutsChanged,
  onMouseShortcutCaptured: vi.fn(() => () => undefined),
  testShortcut: vi.fn().mockResolvedValue(true),
}))

import ShortcutsSettingsPage from '../ShortcutsSettingsPage'

function rootForLabel(label: string): HTMLElement {
  return shortcutInputRoot(screen.getByText(label))
}

function recordAccelerator(label: string, key: string, code: string, options: KeyboardEventInit = {}) {
  recordShortcut(rootForLabel(label), key, code, options)
}

function recordPttCombo(label: string) {
  fireEvent.click(shortcutRecordButton(rootForLabel(label)))
  fireEvent.keyDown(window, { key: 'Control', code: 'ControlLeft' })
  fireEvent.keyDown(window, { key: 'k', code: 'KeyK' })
  fireEvent.keyUp(window, { key: 'k', code: 'KeyK' })
}

describe('ShortcutsSettingsPage Ask AI shortcut', () => {
  beforeEach(() => {
    mocks.getSetting.mockReset().mockImplementation(async (key: string, fallback?: unknown) => {
      if (key === 'shortcutAsk') return ''
      if (key === 'shortcutPTT') return 'ControlRight'
      if (key === 'shortcutHandsFree') return 'AltRight'
      if (key === 'shortcutToggleAi') return ''
      return getDefault(key, fallback)
    })
    mocks.setSetting.mockReset().mockResolvedValue(undefined)
    mocks.getPresetShortcuts.mockReset().mockResolvedValue({})
    mocks.notifyShortcutsChanged.mockReset()
  })

  it('catches a newly saved Ask AI combination in both PTT and hands-free validators without remounting', async () => {
    render(<ShortcutsSettingsPage />)
    await waitFor(() => expect(mocks.getSetting).toHaveBeenCalledWith('shortcutAsk'))

    recordAccelerator(t('settings.shortcuts.askShortcutLabel'), 'k', 'KeyK', { ctrlKey: true })
    await waitFor(() => expect(mocks.setSetting).toHaveBeenCalledWith('shortcutAsk', 'CommandOrControl+K'))
    expect(mocks.notifyShortcutsChanged).toHaveBeenCalledTimes(1)

    recordPttCombo(t('settings.shortcuts.ptt'))
    await waitFor(() => expect(within(rootForLabel(t('settings.shortcuts.ptt'))).getByText(t('settings.shortcuts.conflictAsk'))).toBeTruthy())
    expect(mocks.setSetting).not.toHaveBeenCalledWith('shortcutPTT', expect.anything())

    recordAccelerator(t('settings.shortcuts.handsFree'), 'k', 'KeyK', { ctrlKey: true })
    await waitFor(() => expect(within(rootForLabel(t('settings.shortcuts.handsFree'))).getByText(t('settings.shortcuts.conflictAsk'))).toBeTruthy())
    expect(mocks.setSetting).not.toHaveBeenCalledWith('shortcutHandsFree', expect.anything())
  })

  it('clears the Ask AI shortcut and notifies Rust immediately', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback?: unknown) => {
      if (key === 'shortcutAsk') return 'CommandOrControl+K'
      if (key === 'shortcutPTT') return 'ControlRight'
      if (key === 'shortcutHandsFree') return 'AltRight'
      if (key === 'shortcutToggleAi') return ''
      return getDefault(key, fallback)
    })
    render(<ShortcutsSettingsPage />)
    await waitFor(() => expect(mocks.getSetting).toHaveBeenCalledWith('shortcutAsk'))

    const clearButton = within(rootForLabel(t('settings.shortcuts.askShortcutLabel'))).getAllByRole('button')[1]
    fireEvent.click(clearButton)

    await waitFor(() => expect(mocks.setSetting).toHaveBeenCalledWith('shortcutAsk', ''))
    expect(mocks.notifyShortcutsChanged).toHaveBeenCalledTimes(1)
  })
})
