import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, waitFor, within } from 'storybook/test'
import { t } from '@/i18n'
import { recordShortcut, shortcutInputRoot } from '@/storybook/shortcutInputDom'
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

export const Empty: Story = {}

export const Configured: Story = {
  args: {
    value: 'CommandOrControl+K',
  },
}

export const Conflict: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    const root = shortcutInputRoot(await canvas.findByText(t('askAi.shortcutLabel')))
    recordShortcut(root, 'a', 'KeyA', { ctrlKey: true, shiftKey: true })

    await waitFor(() => {
      expect(within(root).getByText(t('settings.shortcuts.conflictAiToggle'))).toBeTruthy()
    })
    expect(args.onChange).not.toHaveBeenCalled()
  },
}
