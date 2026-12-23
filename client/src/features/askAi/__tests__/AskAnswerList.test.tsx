// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocale, t } from '@/i18n'
import type { HistoryRecord } from '@/services/store'
import AskAnswerList from '../AskAnswerList'

const { loadAudioMock } = vi.hoisted(() => ({ loadAudioMock: vi.fn() }))
vi.mock('@/services/audioFileService', () => ({ loadAudioAsDataUrl: loadAudioMock }))

function record(id: string, overrides: Partial<HistoryRecord> = {}): HistoryRecord {
  return {
    id,
    timestamp: 1_700_000_000_000,
    intent: 'ask',
    asrText: `Question ${id}`,
    llmText: `Question ${id}`,
    answerText: `Answer ${id}`,
    asrMs: 5,
    llmMs: 0,
    durationSec: 2.6,
    audioDurationSec: 2.4,
    charCount: 10,
    ...overrides,
  }
}

describe('AskAnswerList recordings', () => {
  beforeEach(() => {
    setLocale('en')
    loadAudioMock.mockReset().mockResolvedValue('')
  })

  it('offers playback with the length only for an answer whose recording is kept', () => {
    const kept = render(
      <AskAnswerList records={[record('a1', { audioFilePath: 'C:\\recordings\\a1.wav' })]} onDelete={() => undefined} />,
    )
    expect(screen.getByRole('button', { name: t('record.play') }).textContent).toBe('00:02')
    kept.unmount()

    render(<AskAnswerList records={[record('a2')]} onDelete={() => undefined} />)
    expect(screen.queryByRole('button', { name: t('record.play') })).toBeNull()
  })

  it('plays the recording of the clicked answer', async () => {
    render(
      <AskAnswerList
        records={[
          record('a1', { audioFilePath: 'C:\\recordings\\a1.wav' }),
          record('a2', { audioFilePath: 'C:\\recordings\\a2.wav' }),
        ]}
        onDelete={() => undefined}
      />,
    )

    fireEvent.click(screen.getAllByRole('button', { name: t('record.play') })[1])

    await waitFor(() => expect(loadAudioMock).toHaveBeenCalledTimes(1))
    expect(loadAudioMock).toHaveBeenCalledWith('C:\\recordings\\a2.wav')
  })
})
