import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, within } from 'storybook/test'
import { t } from '@/i18n'
import type { HistoryRecord } from '@/services/store'
import AskAnswerList from './AskAnswerList'

const defaultRecord: HistoryRecord = {
  id: 'ask-answer-capital',
  timestamp: new Date(2026, 11, 21, 14, 5).getTime(),
  intent: 'ask',
  asrText: 'What is the capital of France?',
  llmText: 'What is the capital of France?',
  answerText: 'Paris is the capital of France. It is also the country\'s largest city and a major cultural center.',
  asrMs: 420,
  llmMs: 12,
  durationSec: 3.4,
  charCount: 25,
}

const longAnswerRecord: HistoryRecord = {
  id: 'ask-answer-long',
  timestamp: new Date(2026, 11, 20, 9, 30).getTime(),
  intent: 'ask',
  asrText: 'How do I prepare a simple weekly review?',
  llmText: 'How do I prepare a simple weekly review?',
  answerText: `Here is a short plan for a weekly review.

1. Read through what you finished during the week and note what took longer than you expected.

2. Check what is still open: move it forward, hand it over or drop it, so that nothing stays on the list out of habit.

3. Pick the three most important tasks for next week.

Keep the list short and write it down before closing the week. A deliberately long word follows to check wrapping: ${'pneumonoultramicroscopicsilicovolcanoconiosis'.repeat(3)}.`,
  asrMs: 510,
  llmMs: 18,
  durationSec: 4.2,
  charCount: 39,
}

const meta = {
  title: 'askAi/AskAnswerList',
  component: AskAnswerList,
  args: {
    records: [defaultRecord],
    onDelete: () => undefined,
  },
} satisfies Meta<typeof AskAnswerList>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText('What is the capital of France?')).toBeVisible()
    await expect(canvas.getByText(defaultRecord.answerText!)).toBeVisible()
    await expect(canvas.getByRole('button', { name: t('record.copy') })).toBeVisible()
    await expect(canvas.getByRole('button', { name: t('record.delete') })).toBeVisible()
  },
}

export const LongAnswer: Story = {
  args: {
    records: [longAnswerRecord],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText('How do I prepare a simple weekly review?')).toBeVisible()
    await expect(canvas.getByText(/Here is a short plan for a weekly review\./)).toBeVisible()
    await expect(canvas.getByText(/deliberately long word follows/)).toBeVisible()
  },
}

const EMPTY_WAV_BASE64 = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAESsAAABAAgAZGF0YQAAAAA='

export const WithRecording: Story = {
  parameters: {
    tauri: {
      commands: {
        audio_file_exists: () => true,
        read_audio_file: () => EMPTY_WAV_BASE64,
      },
    },
  },
  args: {
    records: [
      { ...defaultRecord, audioFilePath: 'C:\\Storybook\\ask-answer.wav', audioDurationSec: 3.1 },
      { ...longAnswerRecord, answerText: 'An answer whose recording was not kept.' },
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('button', { name: t('record.play') })).toHaveTextContent('00:03')
  },
}
