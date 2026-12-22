import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, waitFor, within } from 'storybook/test'
import { t } from '@/i18n'
import { recordShortcut, shortcutInputRoot } from '@/storybook/shortcutInputDom'
import { getTauriJournal } from '@/storybook/tauriMock'
import AskAi from './AskAi'

const configuredService = {
  'cloudAi.provider': 'openai',
  'cloudAi.apiUrl': 'https://api.openai.com',
  'cloudAi.apiKey': '[redacted]',
  'cloudAi.model': 'gpt-4o-mini',
}

const meta = {
  title: 'pages/AskAi',
  component: AskAi,
  parameters: {
    tauri: {
      commands: {
        begin_shortcut_capture: () => undefined,
        end_shortcut_capture: () => undefined,
        shortcuts_changed: () => undefined,
        test_shortcut: () => true,
      },
    },
  },
} satisfies Meta<typeof AskAi>

export default meta
type Story = StoryObj<typeof meta>

export const FirstVisit: Story = {
  parameters: {
    tauri: {
      settings: {
        shortcutAsk: '',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText(t('askAi.shortcutSet'))).toBeVisible()
    await expect(canvas.getByText(t('askAi.serviceMissing'))).toBeVisible()
  },
}

export const Configured: Story = {
  parameters: {
    tauri: {
      settings: {
        shortcutAsk: 'CommandOrControl+Alt+K',
        ...configuredService,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByRole('button', { name: /Ctrl.*Alt.*K/ })).toBeVisible()
    await expect(canvas.getByText('OpenAI · gpt-4o-mini')).toBeVisible()
  },
}

export const SaveShortcut: Story = {
  parameters: {
    tauri: {
      settings: {
        shortcutAsk: '',
        ...configuredService,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const root = shortcutInputRoot(await canvas.findByText(t('askAi.shortcutLabel')))
    recordShortcut(root, 'k', 'KeyK', { ctrlKey: true })

    await waitFor(() => {
      expect(getTauriJournal().calls.some((call) => call.command === 'shortcuts_changed')).toBe(true)
    })
    expect(getTauriJournal().calls.some((call) => (
      call.command === 'store_set'
      && (call.args as { key?: string; value?: unknown } | undefined)?.key === 'shortcutAsk'
      && (call.args as { value?: unknown } | undefined)?.value === 'CommandOrControl+K'
    ))).toBe(true)
  },
}

export const LoadFailed: Story = {
  parameters: {
    tauri: {
      commands: {
        store_get: (args: unknown) => {
          const key = (args as { key?: string } | undefined)?.key
          if (key === 'shortcutAsk') throw new Error('store read failed')
          return null
        },
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const alert = await canvas.findByRole('alert')
    await expect(alert.textContent).toBe(t('askAi.loadFailed'))
    await expect(canvas.getByRole('button', { name: t('common.retry') })).toBeVisible()
  },
}

export const SaveFailed: Story = {
  parameters: {
    tauri: {
      commands: {
        store_set: () => {
          throw new Error('store write failed')
        },
      },
      settings: {
        shortcutAsk: 'CommandOrControl+K',
        ...configuredService,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const root = shortcutInputRoot(await canvas.findByText(t('askAi.shortcutLabel')))
    await userEvent.click(within(root).getByRole('button', { name: t('shortcutInput.clear') }))

    const alert = await canvas.findByRole('alert')
    await expect(alert.textContent).toBe(t('askAi.saveFailed'))
    await expect(within(root).getByRole('button', { name: t('shortcutInput.clear') })).toBeVisible()
  },
}
