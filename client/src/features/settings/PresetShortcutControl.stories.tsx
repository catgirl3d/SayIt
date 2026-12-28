import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, waitFor, within } from 'storybook/test'
import { t } from '@/i18n'
import { recordShortcut } from '@/storybook/shortcutInputDom'
import PresetShortcutControl from './PresetShortcutControl'

const meta = {
  title: 'settings/PresetShortcutControl',
  component: PresetShortcutControl,
  args: {
    presetName: 'Intent processing',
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
} satisfies Meta<typeof PresetShortcutControl>

export default meta
type Story = StoryObj<typeof meta>

export const Empty: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('button', {
      name: t('promptPreset.shortcutSetFor', { name: 'Intent processing' }),
    })).toBeVisible()
    await expect(canvas.getByText(t('promptPreset.shortcutSet'))).toBeVisible()
  },
}

export const Configured: Story = {
  args: {
    value: 'Alt+1',
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('button', {
      name: t('promptPreset.shortcutChangeFor', { name: 'Intent processing', shortcut: 'Alt + 1' }),
    })).toBeVisible()
    await userEvent.click(canvas.getByRole('button', {
      name: t('promptPreset.shortcutClearFor', { name: 'Intent processing' }),
    }))
    await expect(args.onChange).toHaveBeenCalledWith('')
  },
}

export const Recording: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', {
      name: t('promptPreset.shortcutSetFor', { name: 'Intent processing' }),
    }))
    await expect(canvas.getByText(t('shortcutInput.pressKeys'))).toBeVisible()
  },
}

export const Conflict: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    recordShortcut(canvasElement.firstElementChild as HTMLElement, 'a', 'KeyA', { ctrlKey: true, shiftKey: true })

    await waitFor(() => {
      expect(canvas.getByText(t('settings.shortcuts.conflictAiToggle'))).toBeTruthy()
    })
    expect(args.onChange).not.toHaveBeenCalled()
  },
}
