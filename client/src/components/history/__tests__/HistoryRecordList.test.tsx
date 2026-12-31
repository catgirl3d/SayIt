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

function chooseAction(name: string) {
  fireEvent.click(screen.getByRole('button', { name: t('record.more') }))
  fireEvent.click(screen.getByRole('menuitem', { name }))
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

  function startRerun(onReprocess: () => Promise<void>) {
    render(
      <HistoryRecordList
        records={[record({ audioFilePath: 'C:\\recordings\\one.wav' })]}
        onDelete={() => undefined}
        onReprocess={onReprocess}
      />,
    )
    chooseAction(t('record.reprocess'))
  }

  it('shows why a rerun failed and records the reason in the runtime log', async () => {
    startRerun(() => Promise.reject('sayit_error:provider_timeout:Retranscription timed out'))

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

  it('shows progress on the menu button of a collapsed row and the error outside the hidden details', async () => {
    let fail!: (reason: string) => void
    startRerun(() => new Promise<void>((_, reject) => { fail = reject }))

    const more = screen.getByRole('button', { name: t('record.more') })
    expect(more.querySelector('.animate-spin')).not.toBeNull()
    fireEvent.click(more)
    expect(screen.getByRole('menuitem', { name: t('record.reprocess') })).toHaveProperty('disabled', true)

    await act(async () => { fail('no signal') })

    expect(more.querySelector('.animate-spin')).toBeNull()
    expect(screen.getByRole('button', { name: t('record.details') }).getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByRole('alert').closest('[aria-hidden="true"]')).toBeNull()
  })

  it.each([
    { label: 'an empty string', rejection: '' },
    { label: 'an empty envelope detail', rejection: 'sayit_error:provider_timeout:' },
  ])('shows a fallback reason for $label', async ({ rejection }) => {
    startRerun(() => Promise.reject(rejection))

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
    return { item, audioFilePath, container }
  }

  it('copies the recording directly with the generated flat filename', async () => {
    const { item, audioFilePath, container } = renderDownloadRecord()
    const savedPath = 'C:\\Users\\Storybook\\Downloads\\sayit_20261025_101112.wav'
    invokeMock.mockResolvedValueOnce(savedPath)

    chooseAction(t('record.downloadAudio'))

    expect(invokeMock).toHaveBeenCalledWith('save_recording_to_downloads', {
      filePath: audioFilePath,
      fileName: 'sayit_20261025_101112.wav',
    })
    expect(invokeMock.mock.calls.some(([command]) => command === 'read_audio_file')).toBe(false)
    expect(invokeMock.mock.calls.some(([command]) => command === 'save_audio_to_downloads')).toBe(false)
    expect(item).toEqual(expect.objectContaining({ audioFilePath }))
    expect(await screen.findByText(t('record.savedTo', { path: savedPath }))).toBeTruthy()
    expect(container.querySelector('.success-check')).not.toBeNull()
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

    chooseAction(t('record.downloadAudio'))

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

  it('removes the saved line after five seconds', async () => {
    vi.useFakeTimers()
    try {
      invokeMock.mockResolvedValueOnce('C:\\Downloads\\one.wav')
      const { container } = renderDownloadRecord()

      chooseAction(t('record.downloadAudio'))
      await act(async () => { await Promise.resolve() })

      expect(container.querySelector('.success-check')).not.toBeNull()
      expect(screen.getByText(t('record.savedTo', { path: 'C:\\Downloads\\one.wav' }))).toBeTruthy()

      act(() => { vi.advanceTimersByTime(5000) })

      expect(container.querySelector('.success-check')).toBeNull()
      expect(screen.queryByText(t('record.savedTo', { path: 'C:\\Downloads\\one.wav' }))).toBeNull()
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

describe('history record menu', () => {
  beforeEach(() => setLocale('en'))

  it('offers every action that fits a server record with a recording', () => {
    render(
      <HistoryRecordList
        records={[record({ workMode: 'server', audioFilePath: 'C:\\recordings\\one.wav' })]}
        onDelete={() => undefined}
        onEdit={() => undefined}
        onReprocess={() => undefined}
        onSaveAsrCorrection={() => undefined}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: t('record.more') }))

    expect(screen.getAllByRole('menuitem').map((node) => node.textContent)).toEqual([
      t('record.edit'),
      t('record.reprocess'),
      t('asrCorrection.entry'),
      t('record.downloadAudio'),
      t('record.delete'),
    ])
  })

  it.each(['cloud_api', 'local'] as const)('never offers to send the recording of a %s record as a correction', (workMode) => {
    render(
      <HistoryRecordList
        records={[record({ workMode, audioFilePath: 'C:\\recordings\\one.wav' })]}
        onDelete={() => undefined}
        onSaveAsrCorrection={() => undefined}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: t('record.more') }))

    expect(screen.getAllByRole('menuitem').map((node) => node.textContent)).toEqual([
      t('record.downloadAudio'),
      t('record.delete'),
    ])
  })

  it('keeps the actions of a collapsed row visible while its menu is open', () => {
    render(<HistoryRecordList records={[record()]} onDelete={() => undefined} />)
    const more = screen.getByRole('button', { name: t('record.more') })
    const actions = more.closest('.transition-opacity')!
    expect(actions.classList.contains('opacity-0')).toBe(true)

    fireEvent.click(more)
    expect(actions.classList.contains('opacity-0')).toBe(false)

    fireEvent.click(more)
    expect(actions.classList.contains('opacity-0')).toBe(true)
  })

  it('offers only Delete for an empty record without a recording', () => {
    const onDelete = vi.fn()
    render(
      <HistoryRecordList
        records={[record({ asrText: '', llmText: '', charCount: 0, isEmpty: true })]}
        onDelete={onDelete}
        onEdit={() => undefined}
        onReprocess={() => undefined}
        onSaveAsrCorrection={() => undefined}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: t('record.more') }))
    expect(screen.getAllByRole('menuitem').map((node) => node.textContent)).toEqual([t('record.delete')])

    fireEvent.click(screen.getByRole('menuitem', { name: t('record.delete') }))
    expect(onDelete).toHaveBeenCalledWith('record-1')
  })

  it('keeps the editor open and focused after Edit is chosen, and saves on blur', async () => {
    const onEdit = vi.fn()
    render(<HistoryRecordList records={[record()]} onDelete={() => undefined} onEdit={onEdit} />)

    chooseAction(t('record.edit'))

    const editor = screen.getByRole('textbox')
    expect(document.activeElement).toBe(editor)
    fireEvent.change(editor, { target: { value: 'better words' } })
    await act(async () => { fireEvent.blur(editor) })
    expect(onEdit).toHaveBeenCalledWith('record-1', 'better words')
  })
})

describe('history details', () => {
  beforeEach(() => {
    setLocale('en')
    invokeMock.mockReset().mockResolvedValue(undefined)
  })

  it.each([
    { name: 'equal text', overrides: { asrText: 'raw words ', llmText: 'raw words' }, shown: false },
    { name: 'no processed text', overrides: { asrText: 'raw words', llmText: '' }, shown: false },
    { name: 'processed text', overrides: { asrText: 'raw words', llmText: 'Better words.' }, shown: true },
  ])('shows the raw transcript only when it differs: $name', ({ overrides, shown }) => {
    render(<HistoryRecordList records={[record(overrides)]} onDelete={() => undefined} />)

    expect(screen.queryByText(t('record.asrLabel')) !== null).toBe(shown)
    expect(screen.getAllByText('raw words').length).toBe(1)
  })

  it('shows the answer with the search highlight next to the question', () => {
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

    expect(screen.getByText(t('record.answerLabel'))).toBeTruthy()
    expect(container.textContent).toContain('Paris is the capital of France.')
    expect(container.querySelector('mark')?.textContent).toBe('Paris')
  })

  it('shows no answer for a record without one', () => {
    render(<HistoryRecordList records={[record()]} onDelete={() => undefined} />)

    expect(screen.queryByText(t('record.answerLabel'))).toBeNull()
  })

  it('copies the answer, not the question, when the answer is clicked', async () => {
    const { container } = render(
      <HistoryRecordList
        records={[record({ intent: 'ask', asrText: 'Question?', llmText: 'Question?', answerText: 'Answer.' })]}
        onDelete={() => undefined}
      />,
    )

    fireEvent.click(screen.getByText('Answer.'))

    await waitFor(() => expect(container.querySelector('.success-check')).not.toBeNull())
    expect(invokeMock.mock.calls.filter(([command]) => command === 'copy_text')).toEqual([
      ['copy_text', { text: 'Answer.' }],
    ])
    // The check belongs to the answer: the button that copies the question keeps its icon.
    expect(container.querySelector('.lucide-copy')).not.toBeNull()
  })

  it('shows the length on the play button, or in the details when there is no recording', () => {
    const lengths = { durationSec: 65.4, audioDurationSec: 65.4 }
    const first = render(
      <HistoryRecordList
        records={[record({ ...lengths, audioFilePath: 'C:\\recordings\\one.wav' })]}
        onDelete={() => undefined}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: t('record.details') }))
    expect(screen.getByRole('button', { name: t('record.play') }).textContent).toBe('01:05')
    expect(screen.queryByText(t('record.voiceLength', { sec: '65.4' }))).toBeNull()
    first.unmount()

    render(<HistoryRecordList records={[record(lengths)]} onDelete={() => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: t('record.details') }))
    expect(screen.queryByRole('button', { name: t('record.play') })).toBeNull()
    expect(screen.getByText(t('record.voiceLength', { sec: '65.4' }))).toBeTruthy()
  })

  it('leaves out the timing of a record that never reached recognition', () => {
    render(<HistoryRecordList records={[record({ asrMs: 0, llmMs: 0 })]} onDelete={() => undefined} />)

    expect(screen.queryByText(t('record.recognizeTime', { total: '0.0' }))).toBeNull()
  })

  it('does not repeat the server as its own recognition provider', () => {
    render(
      <HistoryRecordList
        records={[record({ workMode: 'server', asrProvider: 'server' })]}
        onDelete={() => undefined}
      />,
    )

    expect(screen.getByText(t('record.modeServer'))).toBeTruthy()
    expect(screen.queryByText(/^ASR:/)).toBeNull()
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

describe('history copying', () => {
  const copies = () => invokeMock.mock.calls.filter(([command]) => command === 'copy_text').map(([, args]) => args)
  const copyButton = () => screen.getByRole('button', { name: t('record.copy') })
  const showsCheck = () => copyButton().querySelector('.success-check') !== null

  beforeEach(() => {
    setLocale('en')
    invokeMock.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('copies the text from the button and shows a check for a moment', async () => {
    vi.useFakeTimers()
    render(<HistoryRecordList records={[record({ llmText: 'Final text.' })]} onDelete={() => undefined} />)

    fireEvent.click(copyButton())
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(copies()).toEqual([{ text: 'Final text.' }])
    expect(showsCheck()).toBe(true)
    expect(screen.getByText(t('record.copied'))).toBeTruthy()

    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect(showsCheck()).toBe(false)
    expect(screen.queryByText(t('record.copied'))).toBeNull()
  })

  it('copies the text when it is clicked and shows the check on the button', async () => {
    render(<HistoryRecordList records={[record({ llmText: 'Final text.' })]} onDelete={() => undefined} />)

    fireEvent.click(screen.getByText('Final text.'))

    await waitFor(() => expect(showsCheck()).toBe(true))
    expect(copies()).toEqual([{ text: 'Final text.' }])
  })

  it('does not copy when the click ends a text selection', async () => {
    render(
      <HistoryRecordList
        records={[record({ llmText: 'Question?', asrText: 'Question?', answerText: 'Answer.' })]}
        onDelete={() => undefined}
      />,
    )
    vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => 'part of it' } as Selection)

    fireEvent.click(screen.getByText('Question?'))
    fireEvent.click(screen.getByText('Answer.'))
    await act(async () => { await Promise.resolve() })

    expect(copies()).toEqual([])
  })
})

describe('history translation record', () => {
  const translation = () => record({
    intent: 'translate',
    asrText: 'Original words',
    llmText: 'Translated words',
    asrMs: 0,
    llmMs: 1240,
    durationSec: 0,
    workMode: undefined,
    aiProvider: 'openai',
    aiModel: 'gpt-4o-mini',
    aiSource: 'custom',
    aiStatus: 'applied',
  })

  it('labels the second text as the original and states only the AI provider and the time taken', () => {
    render(<HistoryRecordList records={[translation()]} onDelete={() => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: t('record.details') }))

    expect(screen.getByText(t('record.originalLabel'))).toBeTruthy()
    expect(screen.queryByText(t('record.asrLabel'))).toBeNull()
    const facts = screen.getByText('AI: openai (gpt-4o-mini)').parentElement!
    expect(facts.textContent).toBe(`AI: openai (gpt-4o-mini) · ${t('record.translateTime', { total: '1.2' })}`)
  })
})
