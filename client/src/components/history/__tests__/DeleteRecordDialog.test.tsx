// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import type { HistoryRecord } from '@/services/store'

const mocks = vi.hoisted(() => ({ deleteHistoryWithRecording: vi.fn() }))
vi.mock('@/services/store', () => ({ deleteHistoryWithRecording: mocks.deleteHistoryWithRecording }))

import { DeleteRecordDialog } from '../DeleteRecordDialog'

function renderDialog(overrides: Partial<HistoryRecord> = {}) {
  const record: HistoryRecord = {
    id: 'record-1',
    timestamp: 0,
    asrText: 'text',
    llmText: 'text',
    asrMs: 0,
    llmMs: 0,
    durationSec: 1,
    charCount: 4,
    ...overrides,
  }
  const props = { onCancel: vi.fn(), onDeleted: vi.fn() }
  render(<DeleteRecordDialog record={record} {...props} />)
  return { ...props, record, dialog: within(screen.getByRole('dialog', { name: t('record.deleteTitle') })) }
}

describe('DeleteRecordDialog', () => {
  const audioFilePath = 'C:\\recordings\\record-1.wav'

  beforeEach(() => {
    mocks.deleteHistoryWithRecording.mockReset().mockResolvedValue(undefined)
  })

  it.each([
    ['a record without audio', {}, 'record.deleteBody'],
    ['a record with audio', { audioFilePath }, 'record.deleteBodyAudio'],
    ['an answer without audio', { answerText: 'Paris.' }, 'record.deleteAnswerBody'],
    ['a translation', { intent: 'translate' }, 'record.deleteTranslationBody'],
    ['an answer with audio', { answerText: 'Paris.', audioFilePath }, 'record.deleteAnswerBodyAudio'],
  ] as const)('says what is deleted for %s', (_name, overrides, key) => {
    const { dialog } = renderDialog(overrides)

    expect(dialog.getByText(t(key))).toBeTruthy()
  })

  it('puts the focus on Cancel, so a stray Enter deletes nothing', () => {
    const { dialog } = renderDialog()

    expect(document.activeElement).toBe(dialog.getByRole('button', { name: t('common.cancel') }))
  })

  it('deletes nothing on Cancel and Esc', () => {
    const { dialog, onCancel, onDeleted } = renderDialog()

    fireEvent.click(dialog.getByRole('button', { name: t('common.cancel') }))
    fireEvent.keyDown(document, { key: 'Escape' })

    expect(onCancel).toHaveBeenCalledTimes(2)
    expect(mocks.deleteHistoryWithRecording).not.toHaveBeenCalled()
    expect(onDeleted).not.toHaveBeenCalled()
  })

  it('deletes the record and reports it only after the deletion is done', async () => {
    let finish!: () => void
    mocks.deleteHistoryWithRecording.mockReturnValue(new Promise<void>((resolve) => { finish = resolve }))
    const { dialog, record, onDeleted } = renderDialog({ audioFilePath })

    fireEvent.click(dialog.getByRole('button', { name: t('common.delete') }))
    expect(mocks.deleteHistoryWithRecording).toHaveBeenCalledWith(record)
    expect(onDeleted).not.toHaveBeenCalled()

    finish()
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
    expect(dialog.queryByRole('alert')).toBeNull()
  })

  it('stays open with an error when the deletion fails, and a retry can succeed', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failure = new Error('database locked')
    mocks.deleteHistoryWithRecording.mockRejectedValueOnce(failure)
    const { dialog, onCancel, onDeleted } = renderDialog()

    fireEvent.click(dialog.getByRole('button', { name: t('common.delete') }))
    expect((await dialog.findByRole('alert')).textContent).toBe(t('record.deleteFailed'))
    expect(logged).toHaveBeenCalledWith(expect.any(String), failure)
    expect(onDeleted).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()

    fireEvent.click(dialog.getByRole('button', { name: t('common.delete') }))
    expect(dialog.queryByRole('alert')).toBeNull()
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
    logged.mockRestore()
  })
})
