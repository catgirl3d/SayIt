// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import { ComboShortcutInput } from '../ShortcutInputs'

function renderCombo(value: string) {
  const onChange = vi.fn()
  render(
    <ComboShortcutInput
      value={value}
      onChange={onChange}
      label="Shortcut"
      description="Choose a shortcut."
      comboOnly
    />,
  )
  return onChange
}

describe('ComboShortcutInput', () => {
  it('shows the saved keys and clears them', () => {
    const onChange = renderCombo('CommandOrControl+K')

    expect(screen.getByRole('button', { name: /Ctrl/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: t('shortcutInput.clear') }))
    expect(onChange).toHaveBeenCalledWith('')
  })

  it('says that no shortcut is set', () => {
    renderCombo('')

    expect(screen.getByText(t('shortcut.notSet'))).toBeTruthy()
  })
})
