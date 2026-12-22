// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocale, t } from '@/i18n'
import { clearRuntimeEvents, getRuntimeEvents } from '@/services/debugLog'
import type { HistoryRecord } from '@/services/store'
import HistoryRecordList from '../HistoryRecordList'

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))

function record(overrides: Partial<HistoryRecord> = {}): HistoryRecord {
  return {
    id: 'record-1',
    timestamp: Date.now(),
    asrText: 'raw words',
    llmText: 'raw words',
    asrMs: 12,
    llmMs: 0,
    durationSec: 1,
    charCount: 9,
    workMode: 'cloud_api',
    ...overrides,
  }
}

describe('history AI execution mark', () => {
  afterEach(() => setLocale('en'))

  it('marks a failed AI stage instead of hiding the AI row', () => {
    setLocale('en')
    render(
      <HistoryRecordList
        records={[record({ aiSource: 'custom', aiStatus: 'failed', aiProvider: 'ollama', aiModel: 'qwen2.5:7b' })]}
        onDelete={() => undefined}
      />,
    )

    expect(screen.getByText(t('record.aiNotAppliedFailed'))).toBeTruthy()
    expect(screen.queryByText(/^AI: ollama/)).toBeNull()
  })

  it('keeps the applied provider row and shows no failure mark after a successful cleanup', () => {
    render(
      <HistoryRecordList
        records={[record({ aiSource: 'custom', aiStatus: 'applied', aiProvider: 'ollama', aiModel: 'qwen2.5:7b', llmMs: 25 })]}
        onDelete={() => undefined}
      />,
    )

    expect(screen.getByText(/^AI: ollama/)).toBeTruthy()
    expect(screen.queryByText(t('record.aiNotAppliedFailed'))).toBeNull()
  })

  it('keeps the legacy llmMs heuristic for records without an explicit status', () => {
    render(
      <HistoryRecordList
        records={[record({ aiProvider: 'ollama', aiModel: 'qwen2.5:7b', llmMs: 25 })]}
        onDelete={() => undefined}
      />,
    )

    expect(screen.getByText(/^AI: ollama/)).toBeTruthy()
    expect(screen.queryByText(t('record.aiNotAppliedFailed'))).toBeNull()
    expect(screen.queryByText(t('record.aiNotAppliedUnavailable'))).toBeNull()
  })
})

describe('history day groups', () => {
  afterEach(() => setLocale('en'))

  it('orders day headings by date, not by their localized text', () => {
    setLocale('en')
    render(
      <HistoryRecordList
        records={[
          record({ id: 'oct', timestamp: new Date(2026, 9, 1, 12).getTime(), asrText: 'newer' }),
          record({ id: 'sep', timestamp: new Date(2026, 8, 30, 12).getTime(), asrText: 'older' }),
        ]}
        onDelete={() => undefined}
      />,
    )

    const headings = screen.getAllByRole('heading', { level: 2 }).map((node) => node.textContent)
    expect(headings).toEqual(['October 1, 2026', 'September 30, 2026'])
  })
})

describe('history rerun failures', () => {
  beforeEach(() => {
    setLocale('en')
    clearRuntimeEvents()
  })
  afterEach(() => setLocale('en'))

  async function startRerun(onReprocess: () => Promise<void>) {
    render(
      <HistoryRecordList
        records={[record({ audioFilePath: 'C:\\recordings\\one.wav' })]}
        onDelete={() => undefined}
        onReprocess={onReprocess}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: t('record.details') }))
    fireEvent.click(await screen.findByRole('button', { name: t('record.reprocess') }))
  }

  it('shows why a rerun failed and records the reason in the runtime log', async () => {
    await startRerun(() => Promise.reject('sayit_error:provider_timeout:Retranscription timed out'))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(
      t('record.reprocessFailed', { reason: 'Retranscription timed out' }),
    )
    const event = getRuntimeEvents().find((entry) => entry.message === 'Transcribe again failed')
    expect(event?.level).toBe('warn')
    expect(event?.detail).toEqual({
      recordId: 'record-1',
      error: 'Retranscription timed out',
    })
  })

  it.each([
    { label: 'an empty string', rejection: '' },
    { label: 'an empty envelope detail', rejection: 'sayit_error:provider_timeout:' },
  ])('shows a fallback reason for $label', async ({ rejection }) => {
    await startRerun(() => Promise.reject(rejection))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(
      t('record.reprocessFailed', { reason: t('record.reprocessUnknown') }),
    )
  })
})

describe('history recording downloads', () => {
  beforeEach(() => {
    setLocale('en')
    invokeMock.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => setLocale('en'))

  function renderDownloadRecord() {
    const timestamp = new Date(2026, 9, 25, 10, 11, 12).getTime()
    const audioFilePath = 'C:\\recordings\\one.wav'
    const item = record({ timestamp, audioFilePath })
    const { container } = render(<HistoryRecordList records={[item]} onDelete={() => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: t('record.details') }))
    return { item, audioFilePath, container }
  }

  it('copies the recording directly with the generated flat filename', async () => {
    const { item, audioFilePath, container } = renderDownloadRecord()
    const savedPath = 'C:\\Users\\Storybook\\Downloads\\sayit_20261025_101112.wav'
    invokeMock.mockResolvedValueOnce(savedPath)

    fireEvent.click(await screen.findByRole('button', { name: t('record.downloadAudio') }))

    expect(invokeMock).toHaveBeenCalledWith('save_recording_to_downloads', {
      filePath: audioFilePath,
      fileName: 'sayit_20261025_101112.wav',
    })
    expect(invokeMock.mock.calls.some(([command]) => command === 'read_audio_file')).toBe(false)
    expect(invokeMock.mock.calls.some(([command]) => command === 'save_audio_to_downloads')).toBe(false)
    expect(item).toEqual(expect.objectContaining({ audioFilePath }))
    expect(await screen.findByText(t('record.savedTo', { path: savedPath }))).toBeTruthy()
    expect(container.querySelector('.success-check')).not.toBeNull()
    expect(container.querySelector('.lucide-download')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t('record.openFolder') }))
    expect(invokeMock).toHaveBeenCalledWith('reveal_file_in_folder', { filePath: savedPath })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([
    ['missing', 'record.downloadMissing'],
    ['invalid_name', 'record.downloadInvalidName'],
    ['already_exists', 'record.downloadAlreadyExists'],
    ['unreadable', 'record.downloadUnreadable'],
  ] as const)('shows a localized message for %s and leaves the record unchanged', async (errorCode, key) => {
    invokeMock.mockRejectedValueOnce(errorCode)
    const { item, audioFilePath, container } = renderDownloadRecord()
    const before = { ...item }

    fireEvent.click(await screen.findByRole('button', { name: t('record.downloadAudio') }))

    expect(await screen.findByText(t(key), { exact: false })).toBeTruthy()
    expect(item).toEqual(before)
    // A failure replaces the success check with the destructive X.
    expect(container.querySelector('.success-check')).toBeNull()
    expect(container.querySelector('.lucide-x')).not.toBeNull()
    expect(invokeMock).toHaveBeenCalledWith('save_recording_to_downloads', {
      filePath: audioFilePath,
      fileName: 'sayit_20261025_101112.wav',
    })
  })

  it('remounts the download icon when the success state resets', async () => {
    vi.useFakeTimers()
    try {
      const { container } = renderDownloadRecord()

      fireEvent.click(screen.getByRole('button', { name: t('record.downloadAudio') }))
      await act(async () => { await Promise.resolve() })

      expect(container.querySelector('.success-check')).not.toBeNull()
      expect(container.querySelector('.lucide-download')).toBeNull()

      act(() => { vi.advanceTimersByTime(5000) })

      expect(container.querySelector('.success-check')).toBeNull()
      expect(container.querySelector('.lucide-download')).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('history copy success', () => {
  beforeEach(() => {
    setLocale('en')
    invokeMock.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => setLocale('en'))

  it('mounts the success check after copying a record', async () => {
    const { container } = render(<HistoryRecordList records={[record()]} onDelete={() => undefined} />)

    fireEvent.click(screen.getByRole('button', { name: t('record.copy') }))

    await waitFor(() => expect(container.querySelector('.success-check')).not.toBeNull())
    expect(container.querySelector('.lucide-copy')).toBeNull()
  })
})

describe('history Ask AI answer', () => {
  afterEach(() => setLocale('en'))

  it('shows the answer with the search highlight in the wide column of the details', () => {
    setLocale('en')
    const { container } = render(
      <HistoryRecordList
        records={[record({
          intent: 'ask',
          asrText: 'What is the capital of France?',
          llmText: 'What is the capital of France?',
          answerText: 'Paris is the capital of France.',
        })]}
        onDelete={() => undefined}
        highlight="Paris"
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: t('record.details') }))

    const label = screen.getByText(t('record.answerLabel'))
    const block = label.parentElement!
    expect(block.className).toContain('col-start-1')
    expect(block.className).toContain('break-words')
    expect(container.textContent).toContain('Paris is the capital of France.')
    const mark = container.querySelector('mark')
    expect(mark?.textContent).toBe('Paris')
  })

  it('shows no answer label for a record without an answer', () => {
    render(<HistoryRecordList records={[record()]} onDelete={() => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: t('record.details') }))

    expect(screen.queryByText(t('record.answerLabel'))).toBeNull()
  })
})

describe('history ASR provider labels', () => {
  afterEach(() => setLocale('en'))

  function renderExpandedProvider(provider: string) {
    setLocale('en')
    render(<HistoryRecordList records={[record({ asrProvider: provider })]} onDelete={() => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: t('record.details') }))
  }

  it.each([
    ['doubao', 'Doubao-Seed-ASR'],
    ['deepgram', 'nova-3'],
    ['qwen_realtime', 'qwen3-asr-flash-realtime'],
  ])('renders %s as the canonical display model %s', (provider, expected) => {
    renderExpandedProvider(provider)

    expect(screen.getByText(`ASR: ${expected}`)).toBeTruthy()
  })

  it.each(['en', 'uk'] as const)('keeps the localized openai_compat label in %s, including colons in the model id', (locale) => {
    setLocale(locale)
    render(
      <HistoryRecordList
        records={[record({ asrProvider: 'openai_compat:vendor/model:latest' })]}
        onDelete={() => undefined}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: t('record.details') }))

    expect(screen.getByText(`ASR: ${t('asrProvider.openaiCompat')} · vendor/model:latest`)).toBeTruthy()
  })
})
