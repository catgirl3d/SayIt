// @vitest-environment jsdom
import { render, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import { recordShortcut } from '@/storybook/shortcutInputDom'

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  getPresetShortcuts: vi.fn(),
}))

vi.mock('@/services/store', () => ({
  getPresetShortcuts: mocks.getPresetShortcuts,
  getSetting: mocks.getSetting,
}))
vi.mock('@/services/bridge', () => ({
  beginShortcutCapture: vi.fn().mockResolvedValue(undefined),
  endShortcutCapture: vi.fn().mockResolvedValue(undefined),
  onMouseShortcutCaptured: vi.fn(() => () => undefined),
  testShortcut: vi.fn().mockResolvedValue(true),
}))

import AskShortcutCard from '../AskShortcutCard'

describe('AskShortcutCard', () => {
  beforeEach(() => {
    mocks.getSetting.mockReset().mockImplementation(async (key: string) => {
      if (key === 'shortcutToggleAi') return 'Control+Shift+A'
      return ''
    })
    mocks.getPresetShortcuts.mockReset().mockResolvedValue({ intent: 'Alt+1', faithful: 'Alt+2' })
  })

  it('rejects combinations already used by PTT, hands-free, the AI toggle, or a preset', async () => {
    const onChange = vi.fn()
    const { container } = render(
      <AskShortcutCard
        value=""
        onChange={onChange}
        ptt="ControlLeft+KeyP"
        handsFree="CommandOrControl+Shift+H"
      />,
    )
    const card = container.firstElementChild as HTMLElement
    await waitFor(() => expect(within(card).getByText(t('settings.shortcuts.askTitle'))).toBeTruthy())

    recordShortcut(card, 'p', 'KeyP', { ctrlKey: true })
    await waitFor(() => expect(within(card).getByText(t('settings.shortcuts.conflictPtt'))).toBeTruthy())

    recordShortcut(card, 'h', 'KeyH', { ctrlKey: true, shiftKey: true })
    await waitFor(() => expect(within(card).getByText(t('settings.shortcuts.conflictHandsFree'))).toBeTruthy())

    recordShortcut(card, 'a', 'KeyA', { ctrlKey: true, shiftKey: true })
    await waitFor(() => expect(within(card).getByText(t('settings.shortcuts.conflictAiToggle'))).toBeTruthy())

    recordShortcut(card, '1', 'Digit1', { altKey: true })
    await waitFor(() => expect(within(card).getByText(t('settings.shortcuts.conflictPreset'))).toBeTruthy())

    expect(onChange).not.toHaveBeenCalled()
  })

  it('accepts a free combination and reports it through onChange', async () => {
    const onChange = vi.fn()
    const { container } = render(
      <AskShortcutCard value="" onChange={onChange} ptt="ControlLeft+KeyP" handsFree="AltRight" />,
    )
    const card = container.firstElementChild as HTMLElement
    await waitFor(() => expect(within(card).getByText(t('settings.shortcuts.askTitle'))).toBeTruthy())

    recordShortcut(card, 'k', 'KeyK', { ctrlKey: true })

    await waitFor(() => expect(onChange).toHaveBeenCalledWith('CommandOrControl+K'))
  })
})
