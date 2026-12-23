import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, waitFor, within } from 'storybook/test'
import { t } from '@/i18n'
import type { HistoryRecord } from '@/services/store'
import { DeleteRecordDialog } from './DeleteRecordDialog'

const record: HistoryRecord = {
  id: 'delete-record',
  timestamp: 0,
  asrText: 'The staging notes are ready for review.',
  llmText: 'The staging notes are ready for review.',
  asrMs: 0,
  llmMs: 0,
  durationSec: 3.4,
  charCount: 39,
}
const audioFilePath = 'C:\\Storybook\\delete-record.wav'

const meta = {
  title: 'components/history/DeleteRecordDialog',
  component: DeleteRecordDialog,
  args: { record, onCancel: fn(), onDeleted: fn() },
  parameters: {
    layout: 'fullscreen',
    tauri: { commands: { delete_audio_file: () => undefined, history_delete: () => undefined } },
  },
} satisfies Meta<typeof DeleteRecordDialog>

export default meta
type Story = StoryObj<typeof meta>

export const TextOnly: Story = {}

export const WithRecording: Story = {
  args: { record: { ...record, audioFilePath } },
  play: async ({ args }) => {
    const dialog = within(within(document.body).getByRole('dialog'))
    const cancel = dialog.getByRole('button', { name: t('common.cancel') })
    await expect(cancel).toHaveFocus()

    await userEvent.click(cancel)
    await expect(args.onCancel).toHaveBeenCalledTimes(1)
    await expect(args.onDeleted).not.toHaveBeenCalled()

    await userEvent.click(dialog.getByRole('button', { name: t('common.delete') }))
    await waitFor(() => expect(args.onDeleted).toHaveBeenCalledTimes(1))
  },
}

export const DeleteFailed: Story = {
  parameters: {
    tauri: { commands: { history_delete: () => { throw new Error('database locked') } } },
  },
  play: async ({ args }) => {
    const dialog = within(within(document.body).getByRole('dialog'))
    await userEvent.click(dialog.getByRole('button', { name: t('common.delete') }))

    await expect(await dialog.findByRole('alert')).toHaveTextContent(t('record.deleteFailed'))
    await expect(args.onDeleted).not.toHaveBeenCalled()
  },
}

export const Answer: Story = {
  args: { record: { ...record, answerText: 'The capital of France is Paris.' } },
}

export const AnswerWithRecording: Story = {
  args: { record: { ...record, answerText: 'The capital of France is Paris.', audioFilePath } },
}

export const Translation: Story = {
  args: { record: { ...record, intent: 'translate', asrText: 'Der Zug ist pünktlich.', llmText: 'The train is on time.' } },
  play: async () => {
    const dialog = within(within(document.body).getByRole('dialog'))
    await expect(dialog.getByText(t('record.deleteTranslationBody'))).toBeVisible()
  },
}
