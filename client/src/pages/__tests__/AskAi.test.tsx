// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import { getDefault } from '@/services/defaults'
import type { HistoryRecord } from '@/services/store'
import { recordShortcut } from '@/storybook/shortcutInputDom'

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  getPresetShortcuts: vi.fn(),
  listHistory: vi.fn(),
  deleteHistoryWithRecording: vi.fn(),
  listen: vi.fn(),
  notifyShortcutsChanged: vi.fn(),
  state: {
    shortcut: '',
    failShortcutRead: false,
    historyEnabled: true,
    answers: [] as HistoryRecord[],
    historyUpdatedListener: null as (() => void) | null,
  },
}))

vi.mock('@/services/store', () => ({
  getSetting: mocks.getSetting,
  setSetting: mocks.setSetting,
  getPresetShortcuts: mocks.getPresetShortcuts,
  listHistory: mocks.listHistory,
  deleteHistoryWithRecording: mocks.deleteHistoryWithRecording,
}))
vi.mock('@/services/bridge', () => ({
  beginShortcutCapture: vi.fn().mockResolvedValue(undefined),
  copyText: vi.fn().mockResolvedValue(undefined),
  endShortcutCapture: vi.fn().mockResolvedValue(undefined),
  listen: (...args: unknown[]) => mocks.listen(...args),
  notifyShortcutsChanged: mocks.notifyShortcutsChanged,
  onMouseShortcutCaptured: vi.fn(() => () => undefined),
  testShortcut: vi.fn().mockResolvedValue(true),
}))

import AskAi from '../AskAi'

function readSetting(key: string, fallback?: unknown) {
  if (key === 'shortcutAsk') {
    if (mocks.state.failShortcutRead) return Promise.reject(new Error('store read failed'))
    return Promise.resolve(mocks.state.shortcut)
  }
  if (key === 'historyEnabled') return Promise.resolve(mocks.state.historyEnabled)
  if (key === 'cloudAi.profilesMigrated') return Promise.resolve(true)
  if (key === 'cloudAi.activeProfileId') return Promise.resolve('p-active')
  if (key === 'cloudAi.profiles') {
    return Promise.resolve([
      { id: 'p-active', provider: 'openai', apiUrl: 'https://api.openai.com', apiKey: 'sk-test', model: 'gpt-4o-mini' },
      { id: 'p-other', provider: 'openai', apiUrl: 'https://api.openai.com', apiKey: 'sk-test', model: 'gpt-other' },
    ])
  }
  return Promise.resolve(getDefault(key, fallback))
}

function answerRecord(id: string, question: string, answerText: string): HistoryRecord {
  return {
    id,
    timestamp: 1_700_000_000_000,
    intent: 'ask',
    asrText: question,
    llmText: question,
    answerText,
    asrMs: 5,
    llmMs: 10,
    durationSec: 1,
    charCount: question.length,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function renderPage() {
  return render(
    <MemoryRouter>
      <AskAi />
    </MemoryRouter>,
  )
}

function clickInDeleteDialog(key: 'common.cancel' | 'common.delete'): void {
  const dialog = screen.getByRole('dialog', { name: t('record.deleteTitle') })
  fireEvent.click(within(dialog).getByRole('button', { name: t(key) }))
}

async function emitHistoryUpdated() {
  await waitFor(() => expect(mocks.state.historyUpdatedListener).not.toBeNull())
  act(() => { mocks.state.historyUpdatedListener?.() })
}

describe('AskAi page', () => {
  beforeEach(() => {
    mocks.state.shortcut = ''
    mocks.state.failShortcutRead = false
    mocks.state.historyEnabled = true
    mocks.state.answers = []
    mocks.state.historyUpdatedListener = null
    mocks.getSetting.mockReset().mockImplementation(readSetting)
    mocks.getPresetShortcuts.mockReset().mockResolvedValue({})
    mocks.setSetting.mockReset().mockResolvedValue(undefined)
    mocks.listHistory.mockReset().mockImplementation(async () => mocks.state.answers)
    mocks.deleteHistoryWithRecording.mockReset().mockResolvedValue(undefined)
    mocks.listen.mockReset().mockImplementation((event: string, callback: () => void) => {
      if (event === 'history-updated') mocks.state.historyUpdatedListener = callback
      return Promise.resolve(() => undefined)
    })
    mocks.notifyShortcutsChanged.mockReset()
  })

  it('shows Set shortcut for an empty saved shortcut only after loading', async () => {
    const pending = deferred<string>()
    mocks.getSetting.mockImplementation((key: string, fallback?: unknown) => {
      if (key === 'shortcutAsk') return pending.promise
      return readSetting(key, fallback)
    })
    renderPage()

    await waitFor(() => expect(mocks.getSetting).toHaveBeenCalledWith('shortcutAsk'))
    expect(screen.queryByText(t('askAi.shortcutSet'))).toBeNull()
    expect(screen.queryByText(t('aiChoice.label'))).toBeNull()

    await act(async () => { pending.resolve('') })

    expect(await screen.findByText(t('askAi.shortcutSet'))).toBeTruthy()
    expect(screen.getByRole('button', { name: t('aiChoice.label') }).textContent)
      .toContain(t('aiChoice.followNamed', { name: 'gpt-4o-mini' }))
  })

  it('waits for the AI providers before it shows anything under the header', async () => {
    const pending = deferred<string>()
    mocks.getSetting.mockImplementation((key: string, fallback?: unknown) => (
      key === 'ask.aiProfileId' ? pending.promise : readSetting(key, fallback)
    ))
    renderPage()

    await waitFor(() => expect(mocks.getSetting).toHaveBeenCalledWith('ask.aiProfileId'))
    await act(async () => { await new Promise((done) => setTimeout(done, 0)) })
    expect(screen.queryByRole('group', { name: t('askAi.shortcutLabel') })).toBeNull()

    await act(async () => { pending.resolve('') })
    expect(await screen.findByRole('group', { name: t('askAi.shortcutLabel') })).toBeTruthy()
  })

  it('saves the service chosen for Ask AI', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: t('aiChoice.label') }))
    fireEvent.click(screen.getByRole('button', { name: /^gpt-other/ }))

    await waitFor(() => expect(mocks.setSetting.mock.calls).toEqual([['ask.aiProfileId', 'p-other']]))
  })

  it('saves a recorded combination and notifies once', async () => {
    renderPage()
    const root = await screen.findByRole('group', { name: t('askAi.shortcutLabel') })

    recordShortcut(root, 'k', 'KeyK', { ctrlKey: true })

    await waitFor(() => expect(mocks.setSetting).toHaveBeenCalledWith('shortcutAsk', 'CommandOrControl+K'))
    expect(mocks.notifyShortcutsChanged).toHaveBeenCalledTimes(1)
    expect(mocks.setSetting.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.notifyShortcutsChanged.mock.invocationCallOrder[0])
    expect(screen.queryByText(t('askAi.shortcutSet'))).toBeNull()
  })

  it('clears the shortcut by saving an empty value and notifies once', async () => {
    mocks.state.shortcut = 'CommandOrControl+K'
    renderPage()
    const root = await screen.findByRole('group', { name: t('askAi.shortcutLabel') })

    fireEvent.click(within(root).getByRole('button', { name: t('shortcutInput.clear') }))

    await waitFor(() => expect(mocks.setSetting).toHaveBeenCalledWith('shortcutAsk', ''))
    expect(mocks.notifyShortcutsChanged).toHaveBeenCalledTimes(1)
    expect(await screen.findByText(t('askAi.shortcutSet'))).toBeTruthy()
  })

  it('keeps the old value, shows an alert and does not notify when saving fails', async () => {
    mocks.state.shortcut = 'CommandOrControl+K'
    mocks.setSetting.mockRejectedValue(new Error('disk full'))
    renderPage()
    const root = await screen.findByRole('group', { name: t('askAi.shortcutLabel') })

    fireEvent.click(within(root).getByRole('button', { name: t('shortcutInput.clear') }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(t('askAi.saveFailed'))
    expect(within(root).getByRole('button', { name: t('shortcutInput.clear') })).toBeTruthy()
    expect(screen.queryByText(t('askAi.shortcutSet'))).toBeNull()
    expect(mocks.notifyShortcutsChanged).not.toHaveBeenCalled()

    mocks.setSetting.mockResolvedValue(undefined)
    fireEvent.click(within(root).getByRole('button', { name: t('shortcutInput.clear') }))
    await waitFor(() => expect(mocks.notifyShortcutsChanged).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText(t('askAi.shortcutSet'))).toBeTruthy()
  })

  it('shows an alert when loading fails and Retry recovers', async () => {
    mocks.state.failShortcutRead = true
    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(t('askAi.loadFailed'))
    expect(screen.getByText(t('askAi.stepHold'))).toBeTruthy()
    expect(screen.queryByRole('group', { name: t('askAi.shortcutLabel') })).toBeNull()
    expect(screen.queryByText(t('askAi.historyOff'))).toBeNull()

    mocks.state.failShortcutRead = false
    mocks.state.shortcut = 'CommandOrControl+K'
    fireEvent.click(screen.getByRole('button', { name: t('common.retry') }))

    expect(await screen.findByRole('group', { name: t('askAi.shortcutLabel') })).toBeTruthy()
    expect(screen.getByText(t('aiChoice.label'))).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('lists recent answers without the steps and asks for one extra record', async () => {
    mocks.state.answers = [answerRecord('a1', 'What is the capital of France?', 'Paris.')]
    renderPage()

    expect(await screen.findByText('What is the capital of France?')).toBeTruthy()
    expect(screen.getByText('Paris.')).toBeTruthy()
    expect(screen.getByRole('heading', { name: t('askAi.answersTitle') })).toBeTruthy()
    expect(screen.getByRole('link', { name: t('history.openAll') }).getAttribute('href')).toBe('/history')
    expect(mocks.listHistory).toHaveBeenCalledWith({ answeredOnly: true, limit: 21, offset: 0 })
    expect(screen.queryByText(t('askAi.stepHold'))).toBeNull()
    expect(screen.queryByText(t('askAi.historyOff'))).toBeNull()
  })

  it('keeps the steps and shows no answers heading when there are no answers', async () => {
    renderPage()

    expect(await screen.findByText(t('askAi.stepHold'))).toBeTruthy()
    expect(screen.queryByRole('heading', { name: t('askAi.answersTitle') })).toBeNull()
    expect(screen.queryByRole('button', { name: t('history.loadMore') })).toBeNull()
  })

  it.each([
    { name: 'without answers', answers: [], shown: () => t('askAi.stepHold') },
    { name: 'with answers', answers: [answerRecord('a1', 'Saved question', 'Saved answer')], shown: () => 'Saved question' },
  ])('renders no steps, rows or list while the settings read is pending, $name', async ({ answers, shown }) => {
    mocks.state.answers = answers
    const pending = deferred<string>()
    mocks.getSetting.mockImplementation((key: string, fallback?: unknown) => (
      key === 'shortcutAsk' ? pending.promise : readSetting(key, fallback)
    ))
    renderPage()

    await waitFor(() => expect(mocks.listHistory).toHaveBeenCalled())
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText(t('askAi.stepHold'))).toBeNull()
    expect(screen.queryByRole('group', { name: t('askAi.shortcutLabel') })).toBeNull()
    expect(screen.queryByRole('heading', { name: t('askAi.answersTitle') })).toBeNull()
    expect(screen.queryByText('Saved question')).toBeNull()

    await act(async () => { pending.resolve('') })
    expect(await screen.findByText(shown())).toBeTruthy()
    expect(screen.getByRole('group', { name: t('askAi.shortcutLabel') })).toBeTruthy()
  })

  it('renders no steps, rows or History note while the answers read is pending', async () => {
    mocks.state.historyEnabled = false
    const pending = deferred<HistoryRecord[]>()
    mocks.listHistory.mockImplementationOnce(() => pending.promise)
    renderPage()

    await waitFor(() => expect(mocks.listHistory).toHaveBeenCalled())
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText(t('askAi.stepHold'))).toBeNull()
    expect(screen.queryByRole('group', { name: t('askAi.shortcutLabel') })).toBeNull()
    expect(screen.queryByText(t('askAi.historyOff'))).toBeNull()

    await act(async () => { pending.resolve([]) })
    expect(await screen.findByText(t('askAi.stepHold'))).toBeTruthy()
    expect(screen.getByRole('group', { name: t('askAi.shortcutLabel') })).toBeTruthy()
    expect(await screen.findByText(t('askAi.historyOff'))).toBeTruthy()
  })

  it('shows 20 of 21 answers and loads the rest on Load more', async () => {
    mocks.state.answers = Array.from({ length: 21 }, (_, index) => (
      answerRecord(`a${index + 1}`, `Question ${index + 1}`, `Answer ${index + 1}`)
    ))
    mocks.listHistory.mockImplementation(async (query?: { limit?: number }) => (
      mocks.state.answers.slice(0, query?.limit ?? 20)
    ))
    renderPage()

    expect(await screen.findByText('Question 20')).toBeTruthy()
    expect(screen.queryByText('Question 21')).toBeNull()
    expect(mocks.listHistory).toHaveBeenCalledWith({ answeredOnly: true, limit: 21, offset: 0 })

    fireEvent.click(screen.getByRole('button', { name: t('history.loadMore') }))

    expect(await screen.findByText('Question 21')).toBeTruthy()
    expect(mocks.listHistory).toHaveBeenLastCalledWith({ answeredOnly: true, limit: 41, offset: 0 })
    expect(screen.queryByRole('button', { name: t('history.loadMore') })).toBeNull()
  })

  it('reloads on history-updated and hides the steps once an answer arrives', async () => {
    renderPage()
    expect(await screen.findByText(t('askAi.stepHold'))).toBeTruthy()

    mocks.state.answers = [answerRecord('a1', 'New question', 'New answer')]
    await emitHistoryUpdated()

    expect(await screen.findByText('New question')).toBeTruthy()
    expect(screen.queryByText(t('askAi.stepHold'))).toBeNull()
    expect(screen.getByRole('heading', { name: t('askAi.answersTitle') })).toBeTruthy()
  })

  it('ignores an older read that finishes after a newer one', async () => {
    const older = deferred<HistoryRecord[]>()
    const newer = deferred<HistoryRecord[]>()
    mocks.listHistory
      .mockImplementationOnce(() => older.promise)
      .mockImplementationOnce(() => newer.promise)
    renderPage()

    await waitFor(() => expect(mocks.listHistory).toHaveBeenCalledTimes(1))
    await emitHistoryUpdated()
    await waitFor(() => expect(mocks.listHistory).toHaveBeenCalledTimes(2))
    await act(async () => { newer.resolve([answerRecord('new', 'Newer question', 'Newer answer')]) })
    expect(await screen.findByText('Newer question')).toBeTruthy()

    await act(async () => { older.resolve([answerRecord('old', 'Older question', 'Older answer')]) })
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('Newer question')).toBeTruthy()
    expect(screen.queryByText('Older question')).toBeNull()
  })

  it('keeps the newer list when an older read rejects late', async () => {
    const older = deferred<HistoryRecord[]>()
    const newer = deferred<HistoryRecord[]>()
    mocks.listHistory
      .mockImplementationOnce(() => older.promise)
      .mockImplementationOnce(() => newer.promise)
    renderPage()

    await waitFor(() => expect(mocks.listHistory).toHaveBeenCalledTimes(1))
    await emitHistoryUpdated()
    await waitFor(() => expect(mocks.listHistory).toHaveBeenCalledTimes(2))
    await act(async () => { newer.resolve([answerRecord('new', 'Newer question', 'Newer answer')]) })
    expect(await screen.findByText('Newer question')).toBeTruthy()

    await act(async () => { older.reject(new Error('stale read failed')) })
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('Newer question')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows an alert when loading answers fails, keeps the shortcut row and recovers on Retry', async () => {
    mocks.state.answers = [answerRecord('a1', 'Saved question', 'Saved answer')]
    mocks.listHistory.mockRejectedValueOnce(new Error('history unavailable'))
    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(t('askAi.answersLoadFailed'))
    expect(screen.getByRole('group', { name: t('askAi.shortcutLabel') })).toBeTruthy()
    expect(screen.queryByText(t('askAi.stepHold'))).toBeNull()
    expect(screen.queryByText('Saved question')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: t('common.retry') }))

    expect(await screen.findByText('Saved question')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('group', { name: t('askAi.shortcutLabel') })).toBeTruthy()
  })

  it('deletes an answer and reloads the list', async () => {
    const record = answerRecord('a1', 'Delete me?', 'Delete me answer.')
    mocks.state.answers = [record]
    mocks.deleteHistoryWithRecording.mockImplementation(async (target: HistoryRecord) => {
      mocks.state.answers = mocks.state.answers.filter((item) => item.id !== target.id)
    })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: t('record.delete') }))
    clickInDeleteDialog('common.delete')

    await waitFor(() => expect(screen.queryByText('Delete me?')).toBeNull())
    expect(mocks.deleteHistoryWithRecording).toHaveBeenCalledWith(record)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(await screen.findByText(t('askAi.stepHold'))).toBeTruthy()
  })

  it('asks before deleting an answer and keeps it when the user cancels', async () => {
    mocks.state.answers = [answerRecord('a1', 'Delete me?', 'Delete me answer.')]
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: t('record.delete') }))
    expect(mocks.deleteHistoryWithRecording).not.toHaveBeenCalled()
    clickInDeleteDialog('common.cancel')
    await act(async () => { await Promise.resolve() })

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mocks.deleteHistoryWithRecording).not.toHaveBeenCalled()
    expect(screen.getByText('Delete me?')).toBeTruthy()
  })

  it('keeps the row and shows an error in the dialog when deleting fails, then deletes on retry', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const record = answerRecord('a1', 'Delete me?', 'Delete me answer.')
    mocks.state.answers = [record, answerRecord('a2', 'Keep me?', 'Keep me answer.')]
    mocks.deleteHistoryWithRecording.mockRejectedValueOnce(new Error('database locked'))
    renderPage()

    fireEvent.click((await screen.findAllByRole('button', { name: t('record.delete') }))[0])
    clickInDeleteDialog('common.delete')

    const dialog = within(screen.getByRole('dialog', { name: t('record.deleteTitle') }))
    expect((await dialog.findByRole('alert')).textContent).toBe(t('record.deleteFailed'))
    expect(screen.getByText('Delete me?')).toBeTruthy()
    expect(screen.getByText('Keep me?')).toBeTruthy()

    mocks.deleteHistoryWithRecording.mockImplementation(async (target: HistoryRecord) => {
      mocks.state.answers = mocks.state.answers.filter((item) => item.id !== target.id)
    })
    clickInDeleteDialog('common.delete')

    await waitFor(() => expect(screen.queryByText('Delete me?')).toBeNull())
    expect(screen.getByText('Keep me?')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    logged.mockRestore()
  })

  it('shows the History-off note linking to General and keeps older answers', async () => {
    mocks.state.historyEnabled = false
    mocks.state.answers = [answerRecord('a1', 'Old question', 'Old answer')]
    const first = renderPage()

    expect(await screen.findByText(t('askAi.historyOff'))).toBeTruthy()
    expect(screen.getByRole('link', { name: t('history.turnOn') }).getAttribute('href')).toBe('/general')
    expect(screen.getByText('Old question')).toBeTruthy()
    first.unmount()

    mocks.state.answers = []
    renderPage()
    expect(await screen.findByText(t('askAi.historyOff'))).toBeTruthy()
    expect(screen.getByRole('link', { name: t('history.turnOn') }).getAttribute('href')).toBe('/general')
  })
})
