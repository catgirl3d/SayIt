import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, waitFor, within } from 'storybook/test'
import { t } from '@/i18n'
import { recordShortcut, shortcutInputRoot } from '@/storybook/shortcutInputDom'
import { getTauriJournal } from '@/storybook/tauriMock'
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

export const SaveAskShortcut: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const root = shortcutInputRoot(await canvas.findByText(t('settings.shortcuts.askShortcutLabel')))
    recordShortcut(root, 'k', 'KeyK', { ctrlKey: true })

    await waitFor(() => {
      expect(getTauriJournal().calls.some((call) => call.command === 'shortcuts_changed')).toBe(true)
    })
    expect(getTauriJournal().calls.some((call) => (
      call.command === 'store_set'
      && (call.args as { key?: string } | undefined)?.key === 'shortcutAsk'
    ))).toBe(true)
  },
}
