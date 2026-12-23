import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, waitFor, within } from 'storybook/test'
import { t } from '@/i18n'
import { recordShortcut } from '@/storybook/shortcutInputDom'
import TranslateShortcutInput from './TranslateShortcutInput'

const meta = {
  title: 'translate/TranslateShortcutInput',
  component: TranslateShortcutInput,
  args: {
    value: '',
    onChange: fn(),
  },
  parameters: {
    tauri: {
      commands: {
        begin_shortcut_capture: () => undefined,
        end_shortcut_capture: () => undefined,
        test_shortcut: () => true,
      },
      settings: {
        shortcutPTT: 'ControlLeft+KeyP',
        shortcutHandsFree: 'CommandOrControl+Shift+H',
        shortcutToggleAi: 'Control+Shift+A',
        shortcutAsk: 'CommandOrControl+Alt+K',
        presetShortcuts: {
          intent: 'Alt+1',
        },
      },
    },
  },
} satisfies Meta<typeof TranslateShortcutInput>

export default meta
type Story = StoryObj<typeof meta>

export const Empty: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('button', { name: t('translate.shortcutSet') })).toBeVisible()
    await expect(canvas.getByText(t('translate.shortcutOffHint'))).toBeVisible()
  },
}

export const Configured: Story = {
  args: {
    value: 'CommandOrControl+Shift+T',
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('button', {
      name: t('translate.shortcutChange', { shortcut: 'Ctrl + Shift + T' }),
    })).toBeVisible()
    await userEvent.click(canvas.getByRole('button', { name: t('shortcutInput.clear') }))
    await expect(args.onChange).toHaveBeenCalledWith('')
  },
}

export const Recording: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: t('translate.shortcutSet') }))
    await expect(canvas.getByText(t('shortcutInput.pressKeys'))).toBeVisible()
  },
}

export const Conflict: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    const root = canvas.getByRole('group', { name: t('translate.shortcutLabel') })
    recordShortcut(root, 'a', 'KeyA', { ctrlKey: true, shiftKey: true })

    await waitFor(() => {
      expect(canvas.getByText(t('settings.shortcuts.conflictAiToggle'))).toBeTruthy()
    })
    expect(args.onChange).not.toHaveBeenCalled()
  },
}
