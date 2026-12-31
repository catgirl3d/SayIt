import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, within } from 'storybook/test'
import { tForLocale } from '@/i18n'
import GeneralSettingsPage from './GeneralSettingsPage'

const meta = {
  title: 'settings/GeneralSettingsPage',
  component: GeneralSettingsPage,
  parameters: {
    tauri: {
      commands: {
        get_auto_launch: () => true,
        list_downloaded_models: () => [],
      },
      settings: {
        'ui.language': 'en',
        protectClipboard: false,
        historyEnabled: true,
        suppressLateFinalInsertion: true,
        audioRetentionEnabled: true,
        audioRetentionDays: 30,
        logRetentionDays: 15,
        autoCheckUpdate: false,
        'webdav.enabled': true,
        'webdav.url': 'https://dav.jianguoyun.com/dav/SayIt',
        'webdav.username': 'storybook@example.com',
        'webdav.password': 'storybook-app-password',
        'webdav.includeHistory': true,
        'webdav.includeAudio': true,
        'webdav.intervalHours': 72,
        'webdav.keepCount': 10,
        'webdav.lastResult': {
          at: Date.now() - 24 * 60 * 60 * 1000,
          ok: true,
          fileName: 'sayit-2026-10-16.zip',
          bytes: 1024 * 1024,
          includeHistory: true,
          includeAudio: true,
          error: null,
        },
      },
    },
  },
} satisfies Meta<typeof GeneralSettingsPage>

export default meta
type Story = StoryObj<typeof meta>

export const Configured: Story = {}

export const French: Story = {
  globals: { locale: 'fr' },
  parameters: {
    tauri: {
      settings: { 'ui.language': 'fr' },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const frenchGroup = await canvas.findByRole('radiogroup', {
      name: tForLocale('settings.general.language.title', 'fr'),
    })
    await expect(within(frenchGroup).getByRole('radio', { name: 'Français' })).toHaveAttribute('aria-checked', 'true')
    await expect(within(frenchGroup).getByRole('radio', { name: 'English' })).toHaveAttribute('aria-checked', 'false')

    await userEvent.click(within(frenchGroup).getByRole('radio', { name: 'English' }))
    const englishGroup = await canvas.findByRole('radiogroup', {
      name: tForLocale('settings.general.language.title', 'en'),
    })
    await expect(within(englishGroup).getByRole('radio', { name: 'English' })).toHaveAttribute('aria-checked', 'true')
    await expect(within(englishGroup).getByRole('radio', { name: 'Français' })).toHaveAttribute('aria-checked', 'false')
  },
}
