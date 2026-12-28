// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import { getDefault } from '@/services/defaults'
import { recordShortcut } from '@/storybook/shortcutInputDom'

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  getPresetShortcuts: vi.fn(),
  testShortcut: vi.fn(),
}))

vi.mock('@/services/store', () => ({
  getPresetShortcuts: mocks.getPresetShortcuts,
  getSetting: mocks.getSetting,
}))
vi.mock('@/services/bridge', () => ({
  beginShortcutCapture: vi.fn().mockResolvedValue(undefined),
  endShortcutCapture: vi.fn().mockResolvedValue(undefined),
  onMouseShortcutCaptured: vi.fn(() => () => undefined),
  testShortcut: (...args: unknown[]) => mocks.testShortcut(...args),
}))

import PresetShortcutControl from '../PresetShortcutControl'

const PRESET_NAME = 'Intent processing'
const setLabel = t('promptPreset.shortcutSetFor', { name: PRESET_NAME })
const changeLabel = (shortcut: string) => t('promptPreset.shortcutChangeFor', { name: PRESET_NAME, shortcut })

describe('PresetShortcutControl', () => {
  beforeEach(() => {
    mocks.getSetting.mockReset().mockImplementation(async (key: string, fallback?: unknown) => {
      if (key === 'shortcutPTT') return 'ControlLeft+KeyP'
      if (key === 'shortcutHandsFree') return 'CommandOrControl+Shift+H'
      if (key === 'shortcutToggleAi') return 'Control+Shift+A'
      return getDefault(key, fallback)
    })
    mocks.getPresetShortcuts.mockReset().mockResolvedValue({})
    mocks.testShortcut.mockReset().mockResolvedValue(true)
  })

  it('records a combination after showing the recording prompt', async () => {
    const onChange = vi.fn()
    render(<PresetShortcutControl presetName={PRESET_NAME} value="" onChange={onChange} />)

    const button = screen.getByRole('button', { name: setLabel })
    fireEvent.click(button)
    expect(screen.getByText(t('shortcutInput.pressKeys'))).toBeTruthy()

    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true })
    expect(screen.getByRole('button', { name: setLabel }).textContent).toContain('Ctrl + K')
    fireEvent.keyUp(window, { key: 'k', code: 'KeyK', ctrlKey: true })

    await waitFor(() => expect(onChange).toHaveBeenCalledWith('CommandOrControl+K'))
  })

  it('shows the configured keys and clears the shortcut', () => {
    const onChange = vi.fn()
    render(<PresetShortcutControl presetName={PRESET_NAME} value="Alt+1" onChange={onChange} />)

    const changeButton = screen.getByRole('button', { name: changeLabel('Alt + 1') })
    expect(changeButton.textContent).toBe('Alt + 1')

    fireEvent.click(screen.getByRole('button', {
      name: t('promptPreset.shortcutClearFor', { name: PRESET_NAME }),
    }))

    expect(onChange).toHaveBeenCalledWith('')
  })

  it('records a new combination over the configured one', async () => {
    const onChange = vi.fn()
    render(<PresetShortcutControl presetName={PRESET_NAME} value="Alt+1" onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: changeLabel('Alt + 1') }))
    fireEvent.keyDown(window, { key: '2', code: 'Digit2', altKey: true })
    fireEvent.keyUp(window, { key: '2', code: 'Digit2', altKey: true })

    await waitFor(() => expect(onChange).toHaveBeenCalledWith('Alt+2'))
  })

  it('stops recording when the button is clicked again', () => {
    render(<PresetShortcutControl presetName={PRESET_NAME} value="" onChange={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: setLabel }))
    fireEvent.click(screen.getByRole('button', { name: setLabel }))

    expect(screen.queryByText(t('shortcutInput.pressKeys'))).toBeNull()
  })

  it('refuses a combination already used to toggle AI processing', async () => {
    const onChange = vi.fn()
    const { container } = render(
      <PresetShortcutControl presetName={PRESET_NAME} value="" onChange={onChange} />,
    )

    recordShortcut(container.firstElementChild as HTMLElement, 'a', 'KeyA', { ctrlKey: true, shiftKey: true })

    expect(await screen.findByText(t('settings.shortcuts.conflictAiToggle'))).toBeTruthy()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('accepts a combination that another preset has', async () => {
    mocks.getPresetShortcuts.mockResolvedValue({ faithful: 'Alt+2' })
    const onChange = vi.fn()
    const { container } = render(
      <PresetShortcutControl presetName={PRESET_NAME} value="" onChange={onChange} />,
    )

    recordShortcut(container.firstElementChild as HTMLElement, '2', 'Digit2', { altKey: true })

    await waitFor(() => expect(onChange).toHaveBeenCalledWith('Alt+2'))
  })

  it('ignores a single key and keeps recording', async () => {
    const onChange = vi.fn()
    const { container } = render(
      <PresetShortcutControl presetName={PRESET_NAME} value="" onChange={onChange} />,
    )

    recordShortcut(container.firstElementChild as HTMLElement, 'F8', 'F8')
    expect(screen.getByText(t('shortcutInput.pressKeys'))).toBeTruthy()

    fireEvent.keyDown(window, { key: '2', code: 'Digit2', altKey: true })
    fireEvent.keyUp(window, { key: '2', code: 'Digit2', altKey: true })
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('Alt+2'))
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('keeps clicks from reaching a parent click handler', () => {
    const onParentClick = vi.fn()
    render(
      <div onClick={onParentClick}>
        <PresetShortcutControl presetName={PRESET_NAME} value="" onChange={vi.fn()} />
      </div>,
    )

    fireEvent.click(screen.getByRole('button', { name: setLabel }))

    expect(onParentClick).not.toHaveBeenCalled()
  })
})
