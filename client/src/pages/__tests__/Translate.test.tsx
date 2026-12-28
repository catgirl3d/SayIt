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
  setSettings: vi.fn(),
  getPresetShortcuts: vi.fn(),
  notifyShortcutsChanged: vi.fn(),
  listHistory: vi.fn(),
  deleteHistoryWithRecording: vi.fn(),
  listen: vi.fn(),
  records: [] as unknown[],
  historyUpdated: () => undefined as void,
  settings: new Map<string, unknown>(),
}))

vi.mock('@/services/store', () => ({
  getSetting: mocks.getSetting,
  getSettingOrDefault: mocks.getSetting,
  setSetting: mocks.setSetting,
  setSettings: mocks.setSettings,
  getPresetShortcuts: mocks.getPresetShortcuts,
  listHistory: mocks.listHistory,
  deleteHistoryWithRecording: mocks.deleteHistoryWithRecording,
}))
vi.mock('@/services/bridge', () => ({
  beginShortcutCapture: vi.fn().mockResolvedValue(undefined),
  endShortcutCapture: vi.fn().mockResolvedValue(undefined),
  listen: (...args: unknown[]) => mocks.listen(...args),
  notifyShortcutsChanged: mocks.notifyShortcutsChanged,
  onMouseShortcutCaptured: vi.fn(() => () => undefined),
  testShortcut: vi.fn().mockResolvedValue(true),
}))

import Translate from '../Translate'

async function readSetting(key: string, fallback?: unknown) {
  return mocks.settings.has(key) ? mocks.settings.get(key) : getDefault(key, fallback)
}

function renderPage() {
  return render(
    <MemoryRouter>
      <Translate />
    </MemoryRouter>,
  )
}

async function shortcutGroup() {
  return screen.findByRole('group', { name: t('translate.shortcutLabel') })
}

function languageSelect(label: string) {
  return screen.getByRole('button', { name: label })
}

function pickLanguage(select: HTMLElement, option: string) {
  fireEvent.click(select)
  const options = screen.getAllByRole('button', { name: option })
  fireEvent.click(options[options.length - 1])
}

function translation(id: string): HistoryRecord {
  return {
    id,
    timestamp: new Date(2026, 2, 10, 8, 11).getTime(),
    intent: 'translate',
    asrText: `Original ${id}`,
    llmText: `Translation ${id}`,
    asrMs: 0,
    llmMs: 400,
    durationSec: 0,
    charCount: 10,
  }
}

const changeName = () => t('translate.shortcutChange', { shortcut: 'Ctrl + Shift + T' })

describe('Translate page', () => {
  beforeEach(() => {
    mocks.settings.clear()
    mocks.settings.set('cloudAi.profilesMigrated', true)
    mocks.settings.set('cloudAi.activeProfileId', 'p-active')
    mocks.settings.set('cloudAi.profiles', [
      { id: 'p-active', provider: 'openai', apiUrl: 'https://api.openai.com', apiKey: 'key', model: 'gpt-4o-mini' },
      { id: 'p-other', provider: 'openai', apiUrl: 'https://api.openai.com', apiKey: 'key', model: 'gpt-other' },
    ])
    mocks.getSetting.mockReset().mockImplementation(readSetting)
    mocks.setSetting.mockReset().mockImplementation(async (key: string, value: unknown) => {
      mocks.settings.set(key, value)
    })
    mocks.setSettings.mockReset().mockResolvedValue(undefined)
    mocks.getPresetShortcuts.mockReset().mockResolvedValue({})
    mocks.notifyShortcutsChanged.mockReset()
    mocks.records = []
    mocks.listHistory.mockReset().mockImplementation(async () => mocks.records)
    mocks.deleteHistoryWithRecording.mockReset().mockResolvedValue(undefined)
    mocks.listen.mockReset().mockImplementation((event: string, callback: () => void) => {
      if (event === 'history-updated') mocks.historyUpdated = callback
      return Promise.resolve(() => undefined)
    })
  })

  it('shows only the header until the settings have loaded', async () => {
    let resolve!: (value: string) => void
    const pending = new Promise<string>((done) => { resolve = done })
    mocks.getSetting.mockImplementation((key: string, fallback?: unknown) => (
      key === 'shortcutTranslate' ? pending : readSetting(key, fallback)
    ))
    renderPage()

    expect(screen.getByRole('heading', { name: new RegExp(t('nav.translate')) })).toBeTruthy()
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByRole('group')).toBeNull()

    await act(async () => { resolve('') })
    expect(await shortcutGroup()).toBeTruthy()
    expect(screen.getByRole('button', { name: t('translate.shortcutSet') })).toBeTruthy()
    expect(screen.getByText(t('translate.shortcutOffHint'))).toBeTruthy()
    expect(screen.getByRole('button', { name: t('aiChoice.label') }).textContent)
      .toContain(t('aiChoice.followNamed', { name: 'gpt-4o-mini' }))
  })

  it('shows an alert when loading fails and Retry recovers', async () => {
    mocks.getSetting.mockImplementation((key: string, fallback?: unknown) => (
      key === 'shortcutTranslate' ? Promise.reject(new Error('read failed')) : readSetting(key, fallback)
    ))
    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(t('translate.loadFailed'))
    expect(screen.queryByRole('group')).toBeNull()

    mocks.getSetting.mockImplementation(readSetting)
    fireEvent.click(screen.getByRole('button', { name: t('common.retry') }))

    expect(await shortcutGroup()).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('saves a recorded combination, then notifies', async () => {
    renderPage()
    const group = await shortcutGroup()

    recordShortcut(group, 't', 'KeyT', { ctrlKey: true, shiftKey: true })

    await waitFor(() => expect(mocks.notifyShortcutsChanged).toHaveBeenCalledTimes(1))
    expect(mocks.setSetting).toHaveBeenCalledWith('shortcutTranslate', 'CommandOrControl+Shift+T')
    expect(within(group).getByRole('button', { name: changeName() })).toBeTruthy()
  })

  it('refuses a combination that is already taken', async () => {
    mocks.settings.set('shortcutAsk', 'CommandOrControl+K')
    renderPage()
    const group = await shortcutGroup()

    recordShortcut(group, 'k', 'KeyK', { ctrlKey: true })

    expect(await within(group).findByText(t('settings.shortcuts.conflictAsk'))).toBeTruthy()
    expect(mocks.setSetting).not.toHaveBeenCalled()
  })

  it('keeps the shortcut and shows an alert when saving fails', async () => {
    mocks.settings.set('shortcutTranslate', 'CommandOrControl+Shift+T')
    mocks.setSetting.mockRejectedValue(new Error('disk full'))
    renderPage()
    const group = await shortcutGroup()

    fireEvent.click(within(group).getByRole('button', { name: t('shortcutInput.clear') }))

    expect((await screen.findByRole('alert')).textContent).toBe(t('translate.saveFailed'))
    expect(within(group).getByRole('button', { name: changeName() })).toBeTruthy()
    expect(mocks.notifyShortcutsChanged).not.toHaveBeenCalled()
  })

  it('clears the shortcut', async () => {
    mocks.settings.set('shortcutTranslate', 'CommandOrControl+Shift+T')
    renderPage()
    const group = await shortcutGroup()

    fireEvent.click(within(group).getByRole('button', { name: t('shortcutInput.clear') }))

    await waitFor(() => expect(mocks.notifyShortcutsChanged).toHaveBeenCalledTimes(1))
    expect(mocks.setSetting).toHaveBeenCalledWith('shortcutTranslate', '')
    expect(within(group).getByRole('button', { name: t('translate.shortcutSet') })).toBeTruthy()
  })

  it('swaps the languages when the other one is picked and saves both', async () => {
    renderPage()
    await shortcutGroup()

    pickLanguage(languageSelect(t('translate.otherLanguages')), t('local.lang.en'))

    await waitFor(() => {
      expect(languageSelect(t('translate.otherLanguages')).textContent).toContain(t('local.lang.en'))
    })
    expect(mocks.setSettings.mock.calls).toEqual([
      [{ 'translate.mainLanguage': 'en', 'translate.altLanguage': 'uk' }],
    ])
    // The second row is named after the main language.
    expect(languageSelect(t('local.lang.en')).textContent).toContain(t('local.lang.uk'))
  })

  it('saves the service chosen for translation', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: t('aiChoice.label') }))
    fireEvent.click(screen.getByRole('button', { name: /^gpt-other/ }))

    await waitFor(() => expect(mocks.setSetting.mock.calls).toEqual([['translate.aiProfileId', 'p-other']]))
  })

  it('ignores the service chosen for selection edits', async () => {
    mocks.settings.set('contextSelectionAiProfileId', 'p-other')
    renderPage()

    expect((await screen.findByRole('button', { name: t('aiChoice.label') })).textContent)
      .toContain(t('aiChoice.followNamed', { name: 'gpt-4o-mini' }))
  })

  it('warns when no service is set up', async () => {
    mocks.settings.set('cloudAi.profiles', [])
    mocks.settings.set('cloudAi.activeProfileId', '')
    renderPage()

    expect(await screen.findByText(t('translate.serviceMissing'))).toBeTruthy()
    expect(screen.getByRole('link', { name: t('aiChoice.setUp') }).getAttribute('href')).toBe('/ai-service')
  })

  it('waits for the AI providers before it shows anything under the header', async () => {
    let resolve!: (value: string) => void
    const pending = new Promise<string>((done) => { resolve = done })
    mocks.getSetting.mockImplementation((key: string, fallback?: unknown) => (
      key === 'translate.aiProfileId' ? pending : readSetting(key, fallback)
    ))
    renderPage()
    await waitFor(() => expect(mocks.getSetting).toHaveBeenCalledWith('translate.aiProfileId'))
    await act(async () => { await new Promise((done) => setTimeout(done, 0)) })

    expect(screen.queryByRole('group')).toBeNull()

    await act(async () => { resolve('') })
    expect(await shortcutGroup()).toBeTruthy()
  })

  it('lists the recent translations under the settings', async () => {
    mocks.records = [translation('a'), translation('b')]
    renderPage()

    expect(await screen.findByRole('heading', { name: t('translate.recentTitle') })).toBeTruthy()
    expect(screen.getByText('Original a')).toBeTruthy()
    expect(screen.getByText('Translation b')).toBeTruthy()
    expect(screen.getByRole('link', { name: t('history.openAll') }).getAttribute('href')).toBe('/history')
    expect(mocks.listHistory).toHaveBeenCalledWith({ translationsOnly: true, limit: 21, offset: 0 })
    expect(screen.queryByText(t('translate.historyOff'))).toBeNull()
  })

  it('waits for the translations before it shows anything under the header', async () => {
    let resolve!: (value: HistoryRecord[]) => void
    mocks.listHistory.mockImplementation(() => new Promise<HistoryRecord[]>((done) => { resolve = done }))
    renderPage()
    await waitFor(() => expect(mocks.listHistory).toHaveBeenCalled())
    await act(async () => { await new Promise((done) => setTimeout(done, 0)) })

    expect(screen.queryByRole('group')).toBeNull()

    await act(async () => { resolve([]) })
    expect(await shortcutGroup()).toBeTruthy()
  })

  it('says where translations will appear when there are none', async () => {
    renderPage()

    expect(await screen.findByText(t('translate.recentEmpty'))).toBeTruthy()
    expect(screen.getByRole('heading', { name: t('translate.recentTitle') })).toBeTruthy()
  })

  it('keeps older translations listed while History is off', async () => {
    mocks.settings.set('historyEnabled', false)
    mocks.records = [translation('a')]
    renderPage()

    expect(await screen.findByText(t('translate.historyOff'))).toBeTruthy()
    expect(screen.getByRole('link', { name: t('history.turnOn') }).getAttribute('href')).toBe('/general')
    expect(screen.getByText('Original a')).toBeTruthy()
  })

  it('promises no translations while History is off', async () => {
    mocks.settings.set('historyEnabled', false)
    renderPage()

    expect(await screen.findByText(t('translate.historyOff'))).toBeTruthy()
    expect(screen.queryByRole('heading', { name: t('translate.recentTitle') })).toBeNull()
    expect(screen.queryByText(t('translate.recentEmpty'))).toBeNull()
  })

  it('loads more translations', async () => {
    mocks.records = Array.from({ length: 21 }, (_, index) => translation(`r${index}`))
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: t('history.loadMore') }))

    await waitFor(() => {
      expect(mocks.listHistory).toHaveBeenLastCalledWith({ translationsOnly: true, limit: 41, offset: 0 })
    })
    expect(await screen.findByText('Original r20')).toBeTruthy()
  })

  it('reloads when History changes', async () => {
    renderPage()
    await screen.findByText(t('translate.recentEmpty'))

    mocks.records = [translation('new')]
    act(() => { mocks.historyUpdated() })

    expect(await screen.findByText('Original new')).toBeTruthy()
  })

  it('deletes a translation after confirming', async () => {
    const record = translation('a')
    mocks.records = [record]
    mocks.deleteHistoryWithRecording.mockImplementation(async () => { mocks.records = [] })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: t('record.delete') }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText(t('record.deleteTranslationBody'))).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: t('common.delete') }))

    expect(await screen.findByText(t('translate.recentEmpty'))).toBeTruthy()
    expect(mocks.deleteHistoryWithRecording).toHaveBeenCalledWith(record)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows a failed read with Retry', async () => {
    mocks.listHistory.mockRejectedValueOnce(new Error('history unavailable'))
    mocks.records = [translation('a')]
    renderPage()

    expect((await screen.findByRole('alert')).textContent).toBe(t('translate.recentLoadFailed'))
    fireEvent.click(screen.getByRole('button', { name: t('common.retry') }))

    expect(await screen.findByText('Original a')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
