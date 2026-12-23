// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import { getDefault } from '@/services/defaults'
import { recordShortcut, shortcutInputRoot, shortcutRecordButton } from '@/storybook/shortcutInputDom'

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  getPresetShortcuts: vi.fn(),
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
  notifyShortcutsChanged: vi.fn(),
  onMouseShortcutCaptured: vi.fn(() => () => undefined),
  testShortcut: vi.fn().mockResolvedValue(true),
}))

import ShortcutsSettingsPage from '../ShortcutsSettingsPage'

function renderPage() {
  return render(
    <MemoryRouter>
      <ShortcutsSettingsPage />
    </MemoryRouter>,
  )
}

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
      if (key === 'shortcutAsk') return 'CommandOrControl+K'
      if (key === 'shortcutTranslate') return 'CommandOrControl+J'
      if (key === 'shortcutPTT') return 'ControlRight'
      if (key === 'shortcutHandsFree') return 'AltRight'
      if (key === 'shortcutToggleAi') return ''
      return getDefault(key, fallback)
    })
    mocks.setSetting.mockReset().mockResolvedValue(undefined)
    mocks.getPresetShortcuts.mockReset().mockResolvedValue({})
  })

  it('refuses the saved Ask AI combination in both PTT and hands-free validators', async () => {
    renderPage()
    await act(async () => undefined)

    recordPttCombo(t('settings.shortcuts.ptt'))
    await waitFor(() => expect(within(rootForLabel(t('settings.shortcuts.ptt'))).getByText(t('settings.shortcuts.conflictAsk'))).toBeTruthy())
    expect(mocks.setSetting).not.toHaveBeenCalledWith('shortcutPTT', expect.anything())

    recordAccelerator(t('settings.shortcuts.handsFree'), 'k', 'KeyK', { ctrlKey: true })
    await waitFor(() => expect(within(rootForLabel(t('settings.shortcuts.handsFree'))).getByText(t('settings.shortcuts.conflictAsk'))).toBeTruthy())
    expect(mocks.setSetting).not.toHaveBeenCalledWith('shortcutHandsFree', expect.anything())
  })

  it('refuses the saved translate combination in both PTT and hands-free validators', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback?: unknown) => {
      if (key === 'shortcutTranslate') return 'CommandOrControl+K'
      if (key === 'shortcutPTT') return 'ControlRight'
      if (key === 'shortcutHandsFree') return 'AltRight'
      if (key === 'shortcutToggleAi' || key === 'shortcutAsk') return ''
      return getDefault(key, fallback)
    })
    renderPage()
    await act(async () => undefined)

    recordPttCombo(t('settings.shortcuts.ptt'))
    await waitFor(() => expect(within(rootForLabel(t('settings.shortcuts.ptt'))).getByText(t('settings.shortcuts.conflictTranslate'))).toBeTruthy())
    expect(mocks.setSetting).not.toHaveBeenCalledWith('shortcutPTT', expect.anything())

    recordAccelerator(t('settings.shortcuts.handsFree'), 'k', 'KeyK', { ctrlKey: true })
    await waitFor(() => expect(within(rootForLabel(t('settings.shortcuts.handsFree'))).getByText(t('settings.shortcuts.conflictTranslate'))).toBeTruthy())
    expect(mocks.setSetting).not.toHaveBeenCalledWith('shortcutHandsFree', expect.anything())
  })

  it('points to the Translate page for its shortcut', () => {
    renderPage()

    expect(screen.getByRole('link', { name: t('nav.translate') }).getAttribute('href')).toBe('/translate')
  })

  it('points to the Ask AI page and no longer hosts the Ask AI input', () => {
    renderPage()

    const link = screen.getByRole('link', { name: t('nav.askAi') })
    expect(link.getAttribute('href')).toBe('/ask-ai')
    expect(screen.getByText(t('settings.shortcuts.askMoved'))).toBeTruthy()
    expect(screen.queryByText(t('askAi.shortcutLabel'))).toBeNull()
  })
})
