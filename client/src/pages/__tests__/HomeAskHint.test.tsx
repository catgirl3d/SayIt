// @vitest-environment jsdom
import { act, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import { getDefault } from '@/services/defaults'
import { SHORTCUTS_CHANGED_EVENT } from '@/services/bridge'
import { displayShortcut } from '@/lib/shortcutKeys'

const mocks = vi.hoisted(() => ({
  state: { ask: '' },
  getStats: vi.fn(),
  getSetting: vi.fn(),
}))

vi.mock('@/services/store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/store')>()
  return {
    ...actual,
    getStats: (...args: unknown[]) => mocks.getStats(...args),
    getSetting: (...args: unknown[]) => mocks.getSetting(...args),
  }
})
vi.mock('@/services/recorder', () => ({
  refreshRecorderSettings: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/services/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bridge')>()
  return {
    ...actual,
    listen: () => Promise.resolve(() => undefined),
  }
})
vi.mock('@/services/notice', () => ({
  fetchActiveNotice: vi.fn().mockResolvedValue(null),
  dismissNotice: vi.fn(),
  isSafeHttpsUrl: () => false,
}))
vi.mock('@/components/ServerAiBanner', () => ({ default: () => null }))

import Home from '../Home'

function readSetting(key: string, fallback?: unknown) {
  if (key === 'shortcutAsk') return Promise.resolve(mocks.state.ask)
  return Promise.resolve(getDefault(key, fallback))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function renderHome() {
  return render(
    <MemoryRouter>
      <Home />
    </MemoryRouter>,
  )
}

describe('Home Ask AI hint', () => {
  beforeEach(() => {
    mocks.state.ask = ''
    mocks.getStats.mockReset().mockResolvedValue({ totalDurationSec: 120, totalChars: 420 })
    mocks.getSetting.mockReset().mockImplementation(readSetting)
  })

  it('shows the Ask AI shortcut keys and no link when set', async () => {
    mocks.state.ask = 'CommandOrControl+Alt+K'
    renderHome()

    const keyLabel = displayShortcut('CommandOrControl+Alt+K').join(' + ')
    const chip = await screen.findByText(keyLabel)
    expect(chip.closest('p')?.textContent).toBe(t('home.askHint', { key: keyLabel }))
    expect(screen.queryByRole('link', { name: t('home.askEnable') })).toBeNull()
  })

  it('shows a link to /ask-ai when no shortcut is set', async () => {
    renderHome()

    const link = await screen.findByRole('link', { name: t('home.askEnable') })
    expect(link.getAttribute('href')).toBe('/ask-ai')
    expect(link.closest('p')?.textContent).toContain(t('home.askUnset'))
  })

  it('updates the line when shortcuts change', async () => {
    renderHome()
    expect(await screen.findByRole('link', { name: t('home.askEnable') })).toBeTruthy()

    mocks.state.ask = 'CommandOrControl+Alt+K'
    await act(async () => { window.dispatchEvent(new CustomEvent(SHORTCUTS_CHANGED_EVENT)) })

    const keyLabel = displayShortcut('CommandOrControl+Alt+K').join(' + ')
    expect(await screen.findByText(keyLabel)).toBeTruthy()
    expect(screen.queryByRole('link', { name: t('home.askEnable') })).toBeNull()
  })

  it('keeps the line height while shortcutAsk is still loading', async () => {
    const pending = deferred<string>()
    mocks.getSetting.mockImplementation((key: string, fallback?: unknown) => {
      if (key === 'shortcutAsk') return pending.promise
      return readSetting(key, fallback)
    })
    const { container } = renderHome()

    await waitFor(() => expect(mocks.getSetting).toHaveBeenCalledWith('shortcutAsk'))
    const line = container.querySelector('p.min-h-5')
    expect(line).not.toBeNull()
    expect(line?.textContent).toBe('')

    await act(async () => { pending.resolve('') })
    expect(await screen.findByRole('link', { name: t('home.askEnable') })).toBeTruthy()
  })
})
