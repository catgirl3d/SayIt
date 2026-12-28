import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, waitFor, within } from 'storybook/test'
import { t } from '@/i18n'
import type { HistoryRecord } from '@/services/store'
import { recordShortcut } from '@/storybook/shortcutInputDom'
import { getTauriJournal } from '@/storybook/tauriMock'
import AskAi from './AskAi'

const configuredService = {
  'cloudAi.profiles': [{
    id: 'ai-storybook-active',
    provider: 'openai',
    apiUrl: 'https://api.openai.com',
    apiKey: '[redacted]',
    model: 'gpt-4o-mini',
  }],
  'cloudAi.activeProfileId': 'ai-storybook-active',
  'cloudAi.profilesMigrated': true,
}

const answerRecords: HistoryRecord[] = [
  {
    id: 'ask-answer-capital',
    timestamp: new Date(2026, 11, 21, 14, 5).getTime(),
    intent: 'ask',
    asrText: 'What is the capital of France?',
    llmText: 'What is the capital of France?',
    answerText: "Paris is the capital of France. It is also the country's largest city and a major cultural center.",
    asrMs: 420,
    llmMs: 12,
    durationSec: 3.4,
    charCount: 25,
    audioFilePath: 'C:\\Storybook\\ask-answer.wav',
  },
  {
    id: 'ask-answer-tea',
    timestamp: new Date(2026, 11, 20, 9, 30).getTime(),
    intent: 'ask',
    asrText: 'How long should I steep green tea?',
    llmText: 'How long should I steep green tea?',
    answerText: 'Steep green tea for about 2 to 3 minutes in water at 80 °C. Longer steeping can make it bitter.',
    asrMs: 380,
    llmMs: 10,
    durationSec: 3.1,
    charCount: 32,
  },
]

let deleteAnswerRecords: HistoryRecord[] = []

const meta = {
  title: 'pages/AskAi',
  component: AskAi,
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
    await expect(canvas.getByRole('button', { name: t('aiChoice.label') }))
      .toHaveTextContent(t('aiChoice.followNamed', { name: 'gpt-4o-mini' }))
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
    const root = await canvas.findByRole('group', { name: t('askAi.shortcutLabel') })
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
    const root = await canvas.findByRole('group', { name: t('askAi.shortcutLabel') })
    await userEvent.click(within(root).getByRole('button', { name: t('shortcutInput.clear') }))

    const alert = await canvas.findByRole('alert')
    await expect(alert.textContent).toBe(t('askAi.saveFailed'))
    await expect(within(root).getByRole('button', { name: t('shortcutInput.clear') })).toBeVisible()
  },
}

export const WithAnswers: Story = {
  parameters: {
    tauri: {
      commands: {
        history_list: () => answerRecords,
      },
      settings: {
        shortcutAsk: 'CommandOrControl+Alt+K',
        ...configuredService,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByRole('heading', { name: t('askAi.answersTitle') })).toBeVisible()
    await expect(canvas.getByText('What is the capital of France?')).toBeVisible()
    await expect(canvas.getByText(answerRecords[0].answerText!)).toBeVisible()
    await expect(canvas.queryByText(t('askAi.stepHold'))).toBeNull()
  },
}

export const HistoryOff: Story = {
  parameters: {
    tauri: {
      commands: {
        history_list: () => answerRecords,
      },
      settings: {
        historyEnabled: false,
        shortcutAsk: 'CommandOrControl+Alt+K',
        ...configuredService,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText(t('askAi.historyOff'))).toBeVisible()
    await expect(canvas.getByRole('link', { name: t('history.turnOn') })).toHaveAttribute('href', '/general')
    await expect(canvas.getByText('What is the capital of France?')).toBeVisible()
  },
}

export const HistoryOffWithoutAnswers: Story = {
  parameters: {
    tauri: {
      settings: {
        historyEnabled: false,
        shortcutAsk: 'CommandOrControl+Alt+K',
        ...configuredService,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText(t('askAi.historyOff'))).toBeVisible()
    await expect(canvas.getByText(t('askAi.stepHold'))).toBeVisible()
    await expect(canvas.queryByRole('heading', { name: t('askAi.answersTitle') })).toBeNull()
  },
}

export const AnswersLoadFailed: Story = {
  parameters: {
    tauri: {
      commands: {
        history_list: () => { throw new Error('history unavailable') },
      },
      settings: {
        shortcutAsk: 'CommandOrControl+Alt+K',
        ...configuredService,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const alerts = await canvas.findAllByRole('alert')
    await expect(alerts.some((element) => element.textContent === t('askAi.answersLoadFailed'))).toBe(true)
    await expect(canvas.getByRole('group', { name: t('askAi.shortcutLabel') })).toBeVisible()
    await expect(canvas.queryByText(t('askAi.stepHold'))).toBeNull()
  },
}

export const DeleteAnswer: Story = {
  beforeEach: () => {
    deleteAnswerRecords = [answerRecords[0]]
  },
  parameters: {
    tauri: {
      commands: {
        history_list: () => deleteAnswerRecords,
        history_delete: (args: unknown) => {
          const id = (args as { id?: string } | undefined)?.id
          deleteAnswerRecords = deleteAnswerRecords.filter((record) => record.id !== id)
        },
        delete_audio_file: () => undefined,
      },
      settings: {
        shortcutAsk: 'CommandOrControl+Alt+K',
        ...configuredService,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText('What is the capital of France?')).toBeVisible()
    await userEvent.click(canvas.getByRole('button', { name: t('record.delete') }))
    const dialog = within(await within(document.body).findByRole('dialog'))
    await expect(canvas.getByText('What is the capital of France?')).toBeVisible()
    await userEvent.click(dialog.getByRole('button', { name: t('common.delete') }))

    await waitFor(() => {
      expect(canvas.queryByText('What is the capital of France?')).toBeNull()
    })
    await expect(canvas.getByText(t('askAi.stepHold'))).toBeVisible()
  },
}
