import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, waitFor, within } from 'storybook/test'
import { t } from '@/i18n'
import { recordShortcut } from '@/storybook/shortcutInputDom'
import AskShortcutInput from './AskShortcutInput'

const meta = {
  title: 'askAi/AskShortcutInput',
  component: AskShortcutInput,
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
        presetShortcuts: {
          intent: 'Alt+1',
          faithful: 'Alt+2',
        },
      },
    },
  },
} satisfies Meta<typeof AskShortcutInput>

export default meta
type Story = StoryObj<typeof meta>

export const Empty: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('button', { name: t('askAi.shortcutSet') })).toBeVisible()
    await expect(canvas.getByText(t('askAi.shortcutOffHint'))).toBeVisible()
  },
}

export const Configured: Story = {
  args: {
    value: 'CommandOrControl+K',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('button', {
      name: t('shortcutInput.change', { shortcut: 'Ctrl + K' }),
    })).toBeVisible()
    await expect(canvas.getByText(t('askAi.shortcutHint'))).toBeVisible()
    // The warning about the dictation keys stays behind the info icon.
    await userEvent.hover(canvas.getByLabelText(t('askAi.shortcutDesc')))
    await expect(await within(document.body).findByText(t('askAi.shortcutDesc'))).toBeVisible()
  },
}

export const Conflict: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    const root = canvas.getByRole('group', { name: t('askAi.shortcutLabel') })
    recordShortcut(root, 'a', 'KeyA', { ctrlKey: true, shiftKey: true })

    await waitFor(() => {
      expect(within(root).getByText(t('settings.shortcuts.conflictAiToggle'))).toBeTruthy()
    })
    expect(args.onChange).not.toHaveBeenCalled()
  },
}
