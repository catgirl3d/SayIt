import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, waitFor, within } from 'storybook/test'
import { t } from '@/i18n'
import { recordShortcut, shortcutInputRoot } from '@/storybook/shortcutInputDom'
import AskShortcutCard from './AskShortcutCard'

const meta = {
  title: 'settings/AskShortcutCard',
  component: AskShortcutCard,
  args: {
    value: '',
    onChange: fn(),
    ptt: 'ControlLeft+KeyP',
    handsFree: 'CommandOrControl+Shift+H',
  },
  parameters: {
    tauri: {
      commands: {
        begin_shortcut_capture: () => undefined,
        end_shortcut_capture: () => undefined,
        test_shortcut: () => true,
      },
      settings: {
        shortcutToggleAi: 'Control+Shift+A',
        presetShortcuts: {
          intent: 'Alt+1',
          faithful: 'Alt+2',
        },
      },
    },
  },
} satisfies Meta<typeof AskShortcutCard>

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
    const root = shortcutInputRoot(await canvas.findByText(t('settings.shortcuts.askShortcutLabel')))
    recordShortcut(root, 'a', 'KeyA', { ctrlKey: true, shiftKey: true })

    await waitFor(() => {
      expect(within(root).getByText(t('settings.shortcuts.conflictAiToggle'))).toBeTruthy()
    })
    expect(args.onChange).not.toHaveBeenCalled()
  },
}
