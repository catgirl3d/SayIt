import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, waitFor, within } from 'storybook/test'
import { fireEvent } from '@testing-library/react'
import { t } from '@/i18n'
import { getTauriJournal, type TauriCommandHandler } from '@/storybook/tauriMock'
import ShortcutsSettingsPage from './ShortcutsSettingsPage'

const commands: Record<string, TauriCommandHandler> = {
  begin_shortcut_capture: () => undefined,
  end_shortcut_capture: () => undefined,
  shortcuts_changed: () => undefined,
  test_shortcut: () => true,
}

const baseSettings = {
  shortcutPTT: 'ControlRight',
  shortcutHandsFree: 'AltRight',
  shortcutToggleAi: 'Control+Shift+A',
  shortcutAsk: 'CommandOrControl+Alt+K',
}

const meta = {
  title: 'settings/ShortcutsSettingsPage',
  component: ShortcutsSettingsPage,
  parameters: {
    tauri: {
      commands,
    },
  },
} satisfies Meta<typeof ShortcutsSettingsPage>

export default meta
type Story = StoryObj<typeof meta>

export const Configured: Story = {
  parameters: {
    tauri: {
      commands,
      settings: {
        ...baseSettings,
        presetShortcuts: {
          intent: 'Alt+1',
          faithful: 'Alt+2',
        },
        promptPresets: [
          {
            id: 'storybook-notes',
            name: 'Meeting notes',
            systemPrompt: 'Turn spoken updates into concise meeting notes.',
          },
        ],
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText('Meeting notes')).toBeVisible()
    await expect(canvas.getByRole('button', {
      name: t('promptPreset.shortcutChangeFor', { name: t('builtinPreset.intent'), shortcut: 'Alt + 1' }),
    })).toBeVisible()
  },
}

export const NoPresetShortcuts: Story = {
  parameters: {
    tauri: {
      commands,
      settings: {
        ...baseSettings,
        presetShortcuts: {},
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const button = await canvas.findByRole('button', {
      name: t('promptPreset.shortcutSetFor', { name: t('builtinPreset.intent') }),
    })
    fireEvent.click(button)
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true })
    fireEvent.keyUp(window, { key: 'k', code: 'KeyK', ctrlKey: true })

    await waitFor(() => {
      const call = getTauriJournal().calls.find((entry) => entry.command === 'store_set'
        && (entry.args as { key?: string } | undefined)?.key === 'presetShortcuts')
      expect(call).toBeTruthy()
      expect((call?.args as { value?: unknown } | undefined)?.value).toEqual({ intent: 'CommandOrControl+K' })
    })
    await expect(await canvas.findByRole('button', {
      name: t('promptPreset.shortcutChangeFor', { name: t('builtinPreset.intent'), shortcut: 'Ctrl + K' }),
    })).toBeVisible()
  },
}
