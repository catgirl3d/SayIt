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
    const body = within(canvasElement.ownerDocument.body)
    const frenchTrigger = await canvas.findByRole('button', {
      name: tForLocale('settings.general.language.title', 'fr'),
    })
    await expect(frenchTrigger).toHaveTextContent('Français')
    await expect(frenchTrigger).toHaveAttribute('aria-expanded', 'false')

    await userEvent.click(frenchTrigger)
    await expect(frenchTrigger).toHaveAttribute('aria-expanded', 'true')
    for (const label of ['Suivre le système', 'English', 'Українська', 'Français']) {
      await expect(await body.findByRole('button', { name: label })).toBeVisible()
    }

    await userEvent.click(await body.findByRole('button', { name: 'English' }))
    const englishTrigger = await canvas.findByRole('button', {
      name: tForLocale('settings.general.language.title', 'en'),
    })
    await expect(englishTrigger).toHaveTextContent('English')
    await expect(englishTrigger).toHaveAttribute('aria-expanded', 'false')
    await expect(
      canvas.getByRole('heading', { name: tForLocale('settings.general.language.title', 'en') }),
    ).toBeVisible()
  },
}
