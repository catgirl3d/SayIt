import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, within } from 'storybook/test'
import { t } from '@/i18n'
import type { HistoryRecord } from '@/services/store'
import HistoryRecordList from './HistoryRecordList'

const now = Date.now()

const records: HistoryRecord[] = [
  {
    id: 'history-server-success',
    timestamp: now - 15 * 60 * 1000,
    asrText: 'We should review the release notes before the next deploy.',
    llmText: 'We should review the release notes before the next deploy.',
    asrMs: 820,
    llmMs: 310,
    durationSec: 5.4,
    audioDurationSec: 5.1,
    asrDurationSec: 4.9,
    charCount: 61,
    favorite: true,
    audioFilePath: 'C:\\recordings\\release-notes.wav',
    workMode: 'server',
    asrProvider: 'server',
    aiProvider: 'server',
    aiStatus: 'applied',
    promptPresetId: 'intent',
    promptPresetName: 'Intent processing',
    autoAppliedHotwords: ['release notes', 'deploy'],
    manualEditedAt: now - 10 * 60 * 1000,
  },
  {
    id: 'history-cloud-skipped',
    timestamp: now - 26 * 60 * 60 * 1000,
    asrText: 'The cloud provider returned the transcript without processing.',
    llmText: '',
    asrMs: 640,
    llmMs: 0,
    durationSec: 4.2,
    audioDurationSec: 4.0,
    charCount: 65,
    audioFilePath: 'C:\\recordings\\cloud-skipped.wav',
    workMode: 'cloud_api',
    asrProvider: 'qwen',
    aiProvider: 'openai_compat',
    aiModel: 'gpt-4o-mini',
    aiStatus: 'skipped',
  },
  {
    id: 'history-empty-failed',
    timestamp: now - 2 * 24 * 60 * 60 * 1000,
    asrText: '',
    llmText: '',
    asrMs: 1200,
    llmMs: 0,
    durationSec: 6.8,
    charCount: 0,
    isEmpty: true,
    failReasonCode: 'provider_rate_limit',
    workMode: 'server',
    asrProvider: 'server',
    aiStatus: 'failed',
  },
  {
    id: 'history-server-quota-failed',
    timestamp: now - 3 * 24 * 60 * 60 * 1000,
    asrText: '',
    llmText: '',
    asrMs: 0,
    llmMs: 0,
    durationSec: 4.6,
    audioDurationSec: 4.4,
    charCount: 0,
    isEmpty: true,
    failReasonCode: 'server_quota_exceeded',
    failReason: 'Free server quota is exhausted. Connect your own Deepgram key in Cloud API for higher limits.',
    workMode: 'server',
    asrProvider: 'server',
  },
]

const EMPTY_WAV_BASE64 = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAESsAAABAAgAZGF0YQAAAAA='

const meta = {
  title: 'components/history/HistoryRecordList',
  component: HistoryRecordList,
  parameters: {
    layout: 'padded',
    tauri: {
      commands: {
        append_debug_log: () => undefined,
        copy_text: () => undefined,
        audio_file_exists: () => true,
        read_audio_file: () => EMPTY_WAV_BASE64,
        save_recording_to_downloads: () => 'C:\\Users\\Storybook\\Downloads\\sayit-demo.wav',
        reveal_file_in_folder: () => undefined,
        get_client_runtime_info: () => ({
          userId: 'storybook-user',
          userName: 'Storybook',
          deviceId: 'storybook-device',
          hostname: 'storybook-host',
          clientVersion: '0.0.0',
          platform: 'windows',
          osVersion: 'storybook',
          localIp: '',
          systemLocale: 'en-US',
          cpuCores: 4,
          memoryMb: 8192,
        }),
      },
      settings: {
        asrCorrectionConsentVersion: '',
      },
    },
  },
} satisfies Meta<typeof HistoryRecordList>

export default meta
type Story = StoryObj<typeof meta>

const callbacks = {
  onDelete: () => undefined,
  onToggleFavorite: () => undefined,
  onReprocess: () => undefined,
  onEdit: () => undefined,
  onSaveAsrCorrection: () => undefined,
}

function crossMonthRecord(id: string, timestamp: number, asrText: string): HistoryRecord {
  return {
    id,
    timestamp,
    asrText,
    llmText: asrText,
    asrMs: 480,
    llmMs: 0,
    durationSec: 2.4,
    charCount: asrText.length,
    workMode: 'cloud_api',
    asrProvider: 'deepgram',
  }
}

// Fixed dates keep the headings stable and pin the month-boundary order.
const crossMonthRecords = [
  crossMonthRecord('history-october', new Date(2026, 9, 13, 12).getTime(), 'Newest October note'),
  crossMonthRecord('history-september', new Date(2026, 8, 30, 12).getTime(), 'Older September note'),
  crossMonthRecord('history-august', new Date(2026, 7, 18, 12).getTime(), 'Oldest August note'),
]

export const RichHistory: Story = {
  args: {
    records,
    ...callbacks,
    highlight: 'release',
  },
}

const downloadRecord: HistoryRecord = {
  ...records[0],
  id: 'history-download',
  timestamp: new Date(2026, 9, 25, 10, 11, 12).getTime(),
}

export const DownloadSuccess: Story = {
  args: {
    records: [downloadRecord],
    ...callbacks,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: t('record.details') }))
    await userEvent.click(await canvas.findByRole('button', { name: t('record.downloadAudio') }))
    await expect(await canvas.findByText(t('record.savedTo', { path: 'C:\\Users\\Storybook\\Downloads\\sayit-demo.wav' }))).toBeTruthy()
    await expect(canvasElement.querySelector('.success-check')).not.toBeNull()
  },
}

export const DownloadAlreadyExists: Story = {
  args: {
    records: [downloadRecord],
    ...callbacks,
  },
  parameters: {
    tauri: {
      commands: {
        save_recording_to_downloads: () => { throw 'already_exists' },
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: t('record.details') }))
    await userEvent.click(await canvas.findByRole('button', { name: t('record.downloadAudio') }))
    await expect(await canvas.findByText(t('record.downloadAlreadyExists'), { exact: false })).toBeTruthy()
    await expect(canvasElement.querySelector('.lucide-x')).not.toBeNull()
    await expect(canvasElement.querySelector('.success-check')).toBeNull()
  },
}

export const CrossMonthDayGroups: Story = {
  args: {
    records: crossMonthRecords,
    ...callbacks,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const text = await canvas.findByText('Newest October note', { selector: 'p' })
    const row = text.closest<HTMLElement>('.group')
    if (!row) throw new Error('History record row not found')
    const record = within(row)
    const details = record.getByRole('button', { name: t('record.details') })
    await userEvent.click(details)
    await expect(details.getAttribute('aria-expanded')).toBe('true')
    await expect(record.getByText('ASR: nova-3')).toBeTruthy()
  },
}

export const EmptyHistory: Story = {
  args: {
    records: [],
    onDelete: () => undefined,
  },
}

export const ReprocessFailure: Story = {
  args: {
    records: [records[0]],
    onDelete: () => undefined,
    onReprocess: () => Promise.reject('sayit_error:provider_timeout:Retranscription timed out'),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: t('record.details') }))
    await userEvent.click(await canvas.findByRole('button', { name: t('record.reprocess') }))
    await expect(await canvas.findByRole('alert')).toHaveTextContent(
      t('record.reprocessFailed', { reason: 'Retranscription timed out' }),
    )
  },
}

const askAiAnswerRecord: HistoryRecord = {
  ...records[0],
  manualEditedAt: undefined,
  id: 'history-ask-ai-answer',
  intent: 'ask',
  asrText: 'What is the capital of France?',
  llmText: 'What is the capital of France?',
  answerText: 'Paris is the capital of France.\nIt is also the most populous city in the country.',
  charCount: 25,
  aiProvider: null,
  aiModel: null,
  aiSource: 'none',
  aiStatus: 'skipped',
}

export const AskAiAnswer: Story = {
  args: {
    records: [askAiAnswerRecord],
    ...callbacks,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: t('record.details') }))
    await expect(await canvas.findByText(t('record.answerLabel'))).toBeVisible()
    await expect(canvas.getByText(/Paris is the capital of France\./)).toBeVisible()
  },
}
