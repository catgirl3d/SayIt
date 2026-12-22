// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import { ComboShortcutInput } from '../ShortcutInputs'

function renderCombo(props: { value?: string; emptyLabel?: string } = {}) {
  const onChange = vi.fn()
  const view = render(
    <ComboShortcutInput
      value={props.value ?? ''}
      onChange={onChange}
      label="Shortcut"
      description="Choose a shortcut."
      comboOnly
      emptyLabel={props.emptyLabel}
    />,
  )
  return { onChange, ...view }
}

describe('ComboShortcutInput emptyLabel', () => {
  it('shows the call to action in the primary style and hides clear when empty', () => {
    renderCombo({ value: '', emptyLabel: 'Set shortcut' })

    const button = screen.getByRole('button', { name: 'Set shortcut' })
    expect(button.className).toContain('text-primary-foreground')
    expect(screen.getByText('Set shortcut').className).not.toContain('text-muted-foreground')
    expect(screen.queryByRole('button', { name: t('shortcutInput.clear') })).toBeNull()
  })

  it('shows the recorded keys and the clear button when a value is set', () => {
    const { onChange } = renderCombo({ value: 'CommandOrControl+K', emptyLabel: 'Set shortcut' })

    expect(screen.queryByText('Set shortcut')).toBeNull()
    const button = screen.getByRole('button', { name: /Ctrl/ })
    expect(button.className).not.toContain('text-primary-foreground')
    const clear = screen.getByRole('button', { name: t('shortcutInput.clear') })
    fireEvent.click(clear)
    expect(onChange).toHaveBeenCalledWith('')
  })

  it('keeps "Not set" and the clear button without the prop', () => {
    renderCombo({ value: '' })

    expect(screen.getByText(t('shortcut.notSet'))).toBeTruthy()
    expect(screen.getByRole('button', { name: t('shortcutInput.clear') })).toBeTruthy()
  })
})
