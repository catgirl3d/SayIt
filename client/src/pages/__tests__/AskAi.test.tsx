// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import { getDefault } from '@/services/defaults'
import { recordShortcut, shortcutInputRoot } from '@/storybook/shortcutInputDom'

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  getPresetShortcuts: vi.fn(),
  notifyShortcutsChanged: vi.fn(),
  state: { shortcut: '', failShortcutRead: false },
}))

vi.mock('@/services/store', () => ({
  getSetting: mocks.getSetting,
  setSetting: mocks.setSetting,
  getPresetShortcuts: mocks.getPresetShortcuts,
}))
vi.mock('@/services/bridge', () => ({
  beginShortcutCapture: vi.fn().mockResolvedValue(undefined),
  endShortcutCapture: vi.fn().mockResolvedValue(undefined),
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
  if (key === 'cloudAi.provider') return Promise.resolve('openai')
  if (key === 'cloudAi.apiUrl') return Promise.resolve('https://api.openai.com')
  if (key === 'cloudAi.apiKey') return Promise.resolve('sk-test')
  if (key === 'cloudAi.model') return Promise.resolve('gpt-4o-mini')
  if (key === 'cloudAi.reasoningEffort') return Promise.resolve('')
  if (key === 'cloudAi.serviceTier') return Promise.resolve('')
  return Promise.resolve(getDefault(key, fallback))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function renderPage() {
  return render(
    <MemoryRouter>
      <AskAi />
    </MemoryRouter>,
  )
}

describe('AskAi page', () => {
  beforeEach(() => {
    mocks.state.shortcut = ''
    mocks.state.failShortcutRead = false
    mocks.getSetting.mockReset().mockImplementation(readSetting)
    mocks.getPresetShortcuts.mockReset().mockResolvedValue({})
    mocks.setSetting.mockReset().mockResolvedValue(undefined)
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
    expect(screen.queryByText(t('askAi.serviceLabel'))).toBeNull()

    await act(async () => { pending.resolve('') })

    expect(await screen.findByText(t('askAi.shortcutSet'))).toBeTruthy()
    expect(screen.getByText(t('askAi.serviceLabel'))).toBeTruthy()
  })

  it('saves a recorded combination and notifies once', async () => {
    renderPage()
    const root = shortcutInputRoot(await screen.findByText(t('askAi.shortcutLabel')))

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
    const root = shortcutInputRoot(await screen.findByText(t('askAi.shortcutLabel')))

    fireEvent.click(within(root).getByRole('button', { name: t('shortcutInput.clear') }))

    await waitFor(() => expect(mocks.setSetting).toHaveBeenCalledWith('shortcutAsk', ''))
    expect(mocks.notifyShortcutsChanged).toHaveBeenCalledTimes(1)
    expect(await screen.findByText(t('askAi.shortcutSet'))).toBeTruthy()
  })

  it('keeps the old value, shows an alert and does not notify when saving fails', async () => {
    mocks.state.shortcut = 'CommandOrControl+K'
    mocks.setSetting.mockRejectedValue(new Error('disk full'))
    renderPage()
    const root = shortcutInputRoot(await screen.findByText(t('askAi.shortcutLabel')))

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
    expect(screen.queryByText(t('askAi.shortcutLabel'))).toBeNull()

    mocks.state.failShortcutRead = false
    mocks.state.shortcut = 'CommandOrControl+K'
    fireEvent.click(screen.getByRole('button', { name: t('common.retry') }))

    expect(await screen.findByText(t('askAi.shortcutLabel'))).toBeTruthy()
    expect(screen.getByText(t('askAi.serviceLabel'))).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
