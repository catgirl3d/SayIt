// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefault } from '@/services/defaults'

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  refreshOverlaySettings: vi.fn(),
  setStreamingDisplayCache: vi.fn(),
  refreshMainWindowIcon: vi.fn(),
}))

vi.mock('@/services/store', () => ({
  getSetting: (...args: unknown[]) => mocks.getSetting(...args),
  getSettingOrDefault: (key: string, fallback?: unknown) =>
    Promise.resolve()
      .then(() => mocks.getSetting(key, fallback))
      .catch(() => getDefault(key, fallback)),
  setSetting: (...args: unknown[]) => mocks.setSetting(...args),
}))

vi.mock('@/services/recorder', () => ({
  refreshOverlaySettings: (...args: unknown[]) => mocks.refreshOverlaySettings(...args),
  setStreamingDisplayCache: (...args: unknown[]) => mocks.setStreamingDisplayCache(...args),
}))

vi.mock('@/services/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bridge')>()
  return {
    ...actual,
    refreshMainWindowIcon: (...args: unknown[]) => mocks.refreshMainWindowIcon(...args),
  }
})

vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn() }))

import AppearancePage from '../AppearancePage'

const SAVED_CUSTOM_WAVE = { mode: 'solid', from: '#60a5fa', to: '#f472b6' }

/** The page reads its settings asynchronously; the custom editor appears only after the saved custom theme is applied. */
async function renderCustomWavePage() {
  render(<AppearancePage />)
  await screen.findByRole('button', { name: '#60A5FA' })
}

beforeEach(() => {
  mocks.getSetting.mockReset().mockImplementation(async (key: string, fallback: unknown) => {
    if (key === 'overlayWaveTheme') return 'custom'
    if (key === 'overlayWaveCustom') return SAVED_CUSTOM_WAVE
    return getDefault(key, fallback)
  })
  mocks.setSetting.mockReset().mockResolvedValue(undefined)
  mocks.refreshOverlaySettings.mockReset().mockResolvedValue(undefined)
  mocks.setStreamingDisplayCache.mockReset()
  mocks.refreshMainWindowIcon.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
  delete document.documentElement.dataset.motion
  vi.restoreAllMocks()
})

describe('AppearancePage custom wave saving', () => {
  it('coalesces rapid color changes and writes only the latest value after the debounce', async () => {
    await renderCustomWavePage()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fireEvent.click(screen.getByRole('button', { name: '#F472B6' }))
    fireEvent.click(screen.getByRole('button', { name: '#A78BFA' }))

    await vi.advanceTimersByTimeAsync(249)
    expect(mocks.setSetting).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(mocks.setSetting).toHaveBeenCalledTimes(1)
    expect(mocks.setSetting).toHaveBeenCalledWith('overlayWaveCustom', {
      mode: 'solid',
      from: '#a78bfa',
      to: '#f472b6',
    })
  })

  it('flushes a pending color change when the page unmounts', async () => {
    const view = render(<AppearancePage />)
    await screen.findByRole('button', { name: '#60A5FA' })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fireEvent.click(screen.getByRole('button', { name: '#A78BFA' }))
    expect(mocks.setSetting).not.toHaveBeenCalled()

    view.unmount()

    expect(mocks.setSetting).toHaveBeenCalledTimes(1)
    expect(mocks.setSetting).toHaveBeenCalledWith('overlayWaveCustom', {
      mode: 'solid',
      from: '#a78bfa',
      to: '#f472b6',
    })
  })

  it('writes a shorthand hex color as the canonical #rrggbb form', async () => {
    await renderCustomWavePage()

    fireEvent.click(screen.getByRole('button', { name: 'Color' }))
    const hexInput = await screen.findByRole('textbox', { name: 'Color HEX' })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fireEvent.change(hexInput, { target: { value: 'abc' } })
    await vi.advanceTimersByTimeAsync(250)

    expect(mocks.setSetting).toHaveBeenCalledTimes(1)
    expect(mocks.setSetting).toHaveBeenCalledWith('overlayWaveCustom', {
      mode: 'solid',
      from: '#aabbcc',
      to: '#f472b6',
    })
  })
})

describe('AppearancePage interface animations', () => {
  it('persists the switch and updates the document motion attribute', async () => {
    render(<AppearancePage />)

    const toggle = await screen.findByRole('switch', { name: 'Interface animations' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(toggle)

    await waitFor(() => expect(mocks.setSetting).toHaveBeenCalledWith('ui.animations', false))
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(document.documentElement.dataset.motion).toBe('off')

    fireEvent.click(toggle)

    await waitFor(() => expect(mocks.setSetting).toHaveBeenCalledWith('ui.animations', true))
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(document.documentElement.dataset.motion).toBe('on')
  })

  it('applies a saved animations=false on mount when no attribute is set yet', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'ui.animations') return false
      return getDefault(key, fallback)
    })

    render(<AppearancePage />)

    const toggle = await screen.findByRole('switch', { name: 'Interface animations' })
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'))
    expect(document.documentElement.dataset.motion).toBe('off')
  })
})

describe('AppearancePage taskbar icon', () => {
  it('selects the square variant by default without writing or applying it on mount', async () => {
    render(<AppearancePage />)

    const square = await screen.findByRole('radio', { name: 'Dark square' })
    expect(square.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('radio', { name: 'Without background' }).getAttribute('aria-checked')).toBe('false')
    expect(mocks.setSetting).not.toHaveBeenCalled()
    expect(mocks.refreshMainWindowIcon).not.toHaveBeenCalled()
  })

  it('selects the saved plain variant', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'ui.windowIcon') return 'plain'
      return getDefault(key, fallback)
    })

    render(<AppearancePage />)

    const plain = await screen.findByRole('radio', { name: 'Without background' })
    expect(plain.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('radio', { name: 'Dark square' }).getAttribute('aria-checked')).toBe('false')
  })

  it('falls back to the square variant for an unknown saved value', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'ui.windowIcon') return 'transparent'
      return getDefault(key, fallback)
    })

    render(<AppearancePage />)

    const square = await screen.findByRole('radio', { name: 'Dark square' })
    expect(square.getAttribute('aria-checked')).toBe('true')
    expect(mocks.setSetting).not.toHaveBeenCalled()
  })

  it('saves the chosen variant and then refreshes the window icon', async () => {
    const order: string[] = []
    mocks.setSetting.mockImplementation(async () => { order.push('save') })
    mocks.refreshMainWindowIcon.mockImplementation(async () => { order.push('apply') })

    render(<AppearancePage />)

    const plain = await screen.findByRole('radio', { name: 'Without background' })
    fireEvent.click(plain)

    await waitFor(() => expect(mocks.refreshMainWindowIcon).toHaveBeenCalledTimes(1))
    expect(mocks.setSetting).toHaveBeenCalledWith('ui.windowIcon', 'plain')
    expect(order).toEqual(['save', 'apply'])
    expect(plain.getAttribute('aria-checked')).toBe('true')
  })

  it('keeps the previous variant and does not apply it when saving fails', async () => {
    mocks.setSetting.mockRejectedValueOnce(new Error('disk full'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    render(<AppearancePage />)

    const plain = await screen.findByRole('radio', { name: 'Without background' })
    fireEvent.click(plain)

    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Could not save the icon setting.'))
    expect(screen.getByRole('radio', { name: 'Dark square' }).getAttribute('aria-checked')).toBe('true')
    expect(mocks.refreshMainWindowIcon).not.toHaveBeenCalled()
  })

  it('keeps the saved variant and reports when applying it fails', async () => {
    mocks.refreshMainWindowIcon.mockRejectedValueOnce(new Error('main window is unavailable'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    render(<AppearancePage />)

    const plain = await screen.findByRole('radio', { name: 'Without background' })
    fireEvent.click(plain)

    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(
      'Saved, but the icon could not be changed right now. It will apply after a restart.',
    ))
    expect(plain.getAttribute('aria-checked')).toBe('true')
    expect(mocks.setSetting).toHaveBeenCalledWith('ui.windowIcon', 'plain')
  })

  it('does not save or apply when the active variant is clicked again', async () => {
    render(<AppearancePage />)

    const square = await screen.findByRole('radio', { name: 'Dark square' })
    fireEvent.click(square)
    await waitFor(() => expect(square.getAttribute('aria-checked')).toBe('true'))

    expect(mocks.setSetting).not.toHaveBeenCalled()
    expect(mocks.refreshMainWindowIcon).not.toHaveBeenCalled()
  })
})

describe('AppearancePage overlay width default', () => {
  it('selects the shared short default when no width is saved', async () => {
    render(<AppearancePage />)

    const shortWidth = await screen.findByRole('button', { name: 'Short' })
    expect(shortWidth.className).toContain('border-primary')
    expect(screen.getByRole('button', { name: 'Medium' }).className).not.toContain('border-primary')
  })

  it('selects the short preset when reading the saved width rejects', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'overlayWidth') throw new Error('read failed')
      return getDefault(key, fallback)
    })

    render(<AppearancePage />)

    const shortWidth = await screen.findByRole('button', { name: 'Short' })
    expect(shortWidth.className).toContain('border-primary')
    expect(screen.getByRole('button', { name: 'Medium' }).className).not.toContain('border-primary')
    expect(screen.getByRole('button', { name: 'Long' }).className).not.toContain('border-primary')
  })

  it('selects the short preset when the saved width is invalid', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'overlayWidth') return 'tiny'
      return getDefault(key, fallback)
    })

    render(<AppearancePage />)

    const shortWidth = await screen.findByRole('button', { name: 'Short' })
    expect(shortWidth.className).toContain('border-primary')
    expect(screen.getByRole('button', { name: 'Medium' }).className).not.toContain('border-primary')
    expect(screen.getByRole('button', { name: 'Long' }).className).not.toContain('border-primary')
  })
})
