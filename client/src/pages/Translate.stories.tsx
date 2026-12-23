import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, waitFor, within } from 'storybook/test'
import { t } from '@/i18n'
import type { HistoryRecord } from '@/services/store'
import { recordShortcut } from '@/storybook/shortcutInputDom'
import { getTauriJournal } from '@/storybook/tauriMock'
import Translate from './Translate'

const configuredService = {
  'cloudAi.provider': 'openai',
  'cloudAi.apiUrl': 'https://api.openai.com',
  'cloudAi.apiKey': '[redacted]',
  'cloudAi.model': 'gpt-4o-mini',
}

function translation(id: string, original: string, translated: string): HistoryRecord {
  return {
    id,
    timestamp: new Date(2026, 11, 21, 14, 5).getTime(),
    intent: 'translate',
    asrText: original,
    llmText: translated,
    asrMs: 0,
    llmMs: 640,
    durationSec: 0,
    charCount: translated.length,
    processName: 'firefox.exe',
  }
}

const translationRecords = [
  translation('train', 'Der Zug ist pünktlich.', 'Поїзд прибуває вчасно.'),
  translation('friday', 'See you on Friday.', 'Побачимося в п’ятницю.'),
]

let deleteRecords: HistoryRecord[] = []

const configuredSettings = {
  shortcutTranslate: 'CommandOrControl+Shift+T',
  ...configuredService,
}

const meta = {
  title: 'pages/Translate',
  component: Translate,
  parameters: {
    tauri: {
      commands: {
        begin_shortcut_capture: () => undefined,
        end_shortcut_capture: () => undefined,
        history_list: () => [],
        shortcuts_changed: () => undefined,
        test_shortcut: () => true,
      },
    },
  },
} satisfies Meta<typeof Translate>

export default meta
type Story = StoryObj<typeof meta>

function storedSetting(key: string) {
  const calls = getTauriJournal().calls.filter((call) => (
    call.command === 'store_set' && (call.args as { key?: string } | undefined)?.key === key
  ))
  return (calls[calls.length - 1]?.args as { value?: unknown } | undefined)?.value
}

export const FirstVisit: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByRole('button', { name: t('translate.shortcutSet') })).toBeVisible()
  },
}

export const Configured: Story = {
  parameters: {
    tauri: {
      settings: {
        shortcutTranslate: 'CommandOrControl+Shift+T',
        ...configuredService,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByRole('button', {
      name: t('translate.shortcutChange', { shortcut: 'Ctrl + Shift + T' }),
    })).toBeVisible()
    await expect(canvas.getByText(t('translate.service', { service: 'OpenAI · gpt-4o-mini' }))).toBeVisible()
  },
}

export const DedicatedService: Story = {
  parameters: {
    tauri: {
      settings: {
        ...configuredService,
        contextSelectionAiProfileId: 'selection',
        'cloudAi.profiles': [{
          id: 'selection',
          provider: 'openai',
          apiUrl: 'https://api.openai.com',
          apiKey: '[redacted]',
          model: 'gpt-4.1-nano',
        }],
        'cloudAi.activeProfileId': 'selection',
        'cloudAi.profilesMigrated': true,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText(t('translate.service', { service: 'OpenAI · gpt-4.1-nano' }))).toBeVisible()
    await expect(canvas.getByRole('link', { name: t('translate.serviceChange') }))
      .toHaveAttribute('href', '/ai-instructions')
  },
}

export const ServiceMissing: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText(t('translate.serviceMissing'))).toBeVisible()
    await expect(canvas.getByRole('link', { name: t('translate.serviceSetUp') })).toBeVisible()
  },
}

export const LoadFailed: Story = {
  parameters: {
    tauri: {
      commands: {
        store_get: (args: unknown) => {
          const key = (args as { key?: string } | undefined)?.key
          if (key === 'shortcutTranslate') throw new Error('store read failed')
          return null
        },
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const alert = await canvas.findByRole('alert')
    await expect(alert.textContent).toBe(t('translate.loadFailed'))
    await expect(canvas.getByRole('button', { name: t('common.retry') })).toBeVisible()
  },
}

export const SaveShortcut: Story = {
  parameters: {
    tauri: {
      settings: {
        ...configuredService,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const root = await canvas.findByRole('group', { name: t('translate.shortcutLabel') })
    recordShortcut(root, 't', 'KeyT', { ctrlKey: true, shiftKey: true })

    await waitFor(() => {
      expect(getTauriJournal().calls.some((call) => call.command === 'shortcuts_changed')).toBe(true)
    })
    expect(storedSetting('shortcutTranslate')).toBe('CommandOrControl+Shift+T')
  },
}

export const SwapLanguages: Story = {
  parameters: {
    tauri: {
      settings: {
        ...configuredService,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole('button', { name: t('translate.otherLanguages') }))
    const options = within(document.body).getAllByRole('button', { name: t('local.lang.en') })
    await userEvent.click(options[options.length - 1])

    await waitFor(() => {
      const write = getTauriJournal().calls.find((call) => call.command === 'store_set_app_settings')
      expect(write?.args).toEqual({ settings: { 'translate.mainLanguage': 'en', 'translate.altLanguage': 'uk' } })
    })
  },
}

export const WithTranslations: Story = {
  parameters: {
    tauri: { commands: { history_list: () => translationRecords }, settings: configuredSettings },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByRole('heading', { name: t('translate.recentTitle') })).toBeVisible()
    await expect(canvas.getByText('Der Zug ist pünktlich.')).toBeVisible()
    await expect(canvas.getByRole('link', { name: t('history.openAll') })).toHaveAttribute('href', '/history')
  },
}

export const NoTranslations: Story = {
  parameters: { tauri: { settings: configuredSettings } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText(t('translate.recentEmpty'))).toBeVisible()
  },
}

export const HistoryOff: Story = {
  parameters: {
    tauri: {
      commands: { history_list: () => translationRecords },
      settings: { ...configuredSettings, historyEnabled: false },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText(t('translate.historyOff'))).toBeVisible()
    await expect(canvas.getByRole('link', { name: t('history.turnOn') })).toHaveAttribute('href', '/general')
    await expect(canvas.getByText('Der Zug ist pünktlich.')).toBeVisible()
  },
}

export const HistoryOffWithoutTranslations: Story = {
  parameters: { tauri: { settings: { ...configuredSettings, historyEnabled: false } } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText(t('translate.historyOff'))).toBeVisible()
    await expect(canvas.queryByRole('heading', { name: t('translate.recentTitle') })).toBeNull()
  },
}

export const ListLoadFailed: Story = {
  parameters: {
    tauri: {
      commands: { history_list: () => { throw new Error('history unavailable') } },
      settings: configuredSettings,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByRole('alert')).toHaveTextContent(t('translate.recentLoadFailed'))
    await expect(canvas.getByRole('button', { name: t('common.retry') })).toBeVisible()
  },
}

export const DeleteTranslation: Story = {
  beforeEach: () => {
    deleteRecords = [translationRecords[0]]
  },
  parameters: {
    tauri: {
      commands: {
        history_list: () => deleteRecords,
        history_delete: () => { deleteRecords = [] },
      },
      settings: configuredSettings,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole('button', { name: t('record.delete') }))
    const dialog = within(within(document.body).getByRole('dialog'))
    await expect(dialog.getByText(t('record.deleteTranslationBody'))).toBeVisible()
    await userEvent.click(dialog.getByRole('button', { name: t('common.delete') }))

    await expect(await canvas.findByText(t('translate.recentEmpty'))).toBeVisible()
  },
}
