import type { Meta, StoryObj } from '@storybook/react-vite'
import ShortcutsSettingsPage from './ShortcutsSettingsPage'

const meta = {
  title: 'settings/ShortcutsSettingsPage',
  component: ShortcutsSettingsPage,
  parameters: {
    tauri: {
      commands: {
        begin_shortcut_capture: () => undefined,
        end_shortcut_capture: () => undefined,
        shortcuts_changed: () => undefined,
        test_shortcut: () => true,
      },
      settings: {
        shortcutPTT: 'ControlRight',
        shortcutHandsFree: 'AltRight',
        shortcutToggleAi: 'Control+Shift+A',
        shortcutAsk: 'CommandOrControl+Alt+K',
        presetShortcuts: {
          intent: 'Alt+1',
          faithful: 'Alt+2',
        },
      },
    },
  },
} satisfies Meta<typeof ShortcutsSettingsPage>

export default meta
type Story = StoryObj<typeof meta>

export const Configured: Story = {}
