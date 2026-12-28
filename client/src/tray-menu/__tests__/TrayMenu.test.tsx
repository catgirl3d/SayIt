// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TrayMenu from '../TrayMenu'

type TrayMenuSnapshot = {
  enabled: boolean
  presets: Array<{ id: string; name: string; builtin: boolean; shortcut?: string }>
  activePresetId: string
}

type EventHandler = (event: { payload?: unknown }) => void

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, EventHandler>(),
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, handler: EventHandler) => {
    tauri.listeners.set(event, handler)
    return () => {
      tauri.listeners.delete(event)
    }
  }),
}))

const baseSnapshot: TrayMenuSnapshot = {
  enabled: true,
  presets: [
    { id: 'intent', name: '', builtin: true },
    { id: 'translate_ru', name: '', builtin: true },
    { id: 'custom-notes', name: 'Meeting notes', builtin: false },
  ],
  activePresetId: 'translate_ru',
}

async function waitForListeners() {
  await waitFor(() => {
    expect(tauri.listeners.has('tray-menu-open')).toBe(true)
    expect(tauri.listeners.has('tray-menu-hidden')).toBe(true)
    expect(tauri.listeners.has('tray-ai-state')).toBe(true)
  })
}

async function emitOpen(snapshot: TrayMenuSnapshot) {
  await act(async () => {
    tauri.listeners.get('tray-menu-open')?.({ payload: snapshot })
  })
}

async function emitHidden() {
  await act(async () => {
    tauri.listeners.get('tray-menu-hidden')?.({ payload: {} })
  })
}

function mockSnapshotResponse(snapshot: TrayMenuSnapshot | Promise<TrayMenuSnapshot>) {
  tauri.invoke.mockImplementation(async (command: string) => {
    if (command === 'get_tray_menu_snapshot') return snapshot
    if (command === 'toggle_tray_ai_enabled') return false
    return undefined
  })
}

async function openPresetsView() {
  const row = await screen.findByRole('menuitem', { name: 'Presets: Translate to Russian' })
  fireEvent.click(row)
  await screen.findByRole('group', { name: 'Presets' })
}

beforeEach(() => {
  tauri.invoke.mockReset()
  tauri.listeners.clear()
})

afterEach(() => {
  cleanup()
})

describe('TrayMenu presets', () => {
  it('keeps the root compact and opens the preset list on click', async () => {
    mockSnapshotResponse(baseSnapshot)
    render(<TrayMenu />)
    await waitForListeners()

    const row = await screen.findByRole('menuitem', { name: 'Presets: Translate to Russian' })
    expect(row.getAttribute('aria-haspopup')).toBe('menu')
    expect(screen.queryByRole('menuitemradio')).toBeNull()

    tauri.invoke.mockClear()
    fireEvent.click(row)
    const group = await screen.findByRole('group', { name: 'Presets' })
    expect(tauri.invoke).not.toHaveBeenCalled()
    expect(group).toBeTruthy()
    expect(screen.getByRole('menuitemradio', { name: 'Translate to Russian' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('menuitemradio', { name: 'Intent processing' }).getAttribute('aria-checked')).toBe('false')
    expect(screen.getByRole('menuitemradio', { name: 'Meeting notes' }).getAttribute('aria-checked')).toBe('false')
    expect(screen.getByRole('menuitem', { name: 'Back' })).toBeTruthy()
  })

  it('shows a preset shortcut only for the preset that has one', async () => {
    mockSnapshotResponse({
      ...baseSnapshot,
      presets: [
        { id: 'intent', name: '', builtin: true },
        { id: 'translate_ru', name: '', builtin: true },
        { id: 'faithful', name: '', builtin: true, shortcut: 'CommandOrControl+Shift+1' },
        { id: 'custom-notes', name: 'Meeting notes', builtin: false },
      ],
    })
    render(<TrayMenu />)
    await waitForListeners()
    await openPresetsView()

    const withShortcut = screen.getByRole('menuitemradio', { name: /Faithful processing/ })
    expect(withShortcut.textContent).toContain('Ctrl+Shift+1')
    expect(withShortcut.getAttribute('title')).toBe('Faithful processing (Ctrl+Shift+1)')

    for (const name of ['Intent processing', 'Translate to Russian', 'Meeting notes']) {
      const row = screen.getByRole('menuitemradio', { name })
      expect(row.textContent).not.toContain('Ctrl+Shift+1')
      expect(row.getAttribute('title')).toBe(name)
    }
    expect(screen.getAllByText('Ctrl+Shift+1')).toHaveLength(1)
  })

  it('asks Rust to switch preset without touching the AI processing switch', async () => {
    mockSnapshotResponse(baseSnapshot)
    render(<TrayMenu />)
    await waitForListeners()
    await openPresetsView()

    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Intent processing' }))

    await waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith('tray_switch_preset', { presetId: 'intent' })
    })
    expect(tauri.invoke).not.toHaveBeenCalledWith('toggle_tray_ai_enabled')
    expect(screen.getByRole('menuitemradio', { name: 'Translate to Russian' }).getAttribute('aria-checked')).toBe('true')
  })

  it('returns from the preset list with Back and Escape without invoking Rust', async () => {
    mockSnapshotResponse(baseSnapshot)
    render(<TrayMenu />)
    await waitForListeners()
    await openPresetsView()
    tauri.invoke.mockClear()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Back' }))
    expect(await screen.findByRole('menuitem', { name: 'Presets: Translate to Russian' })).toBeTruthy()
    expect(screen.queryByRole('menuitemradio')).toBeNull()
    expect(tauri.invoke).not.toHaveBeenCalled()

    await openPresetsView()
    tauri.invoke.mockClear()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(await screen.findByRole('menuitem', { name: 'Presets: Translate to Russian' })).toBeTruthy()
    expect(tauri.invoke).not.toHaveBeenCalledWith('hide_tray_menu')
    expect(tauri.invoke).not.toHaveBeenCalled()

    tauri.invoke.mockClear()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(tauri.invoke).toHaveBeenCalledWith('hide_tray_menu')
  })

  it('applies the fresh snapshot from the open event, resets to root, and focuses the first item', async () => {
    mockSnapshotResponse(baseSnapshot)
    render(<TrayMenu />)
    await waitForListeners()
    await openPresetsView()

    await emitOpen({
      enabled: false,
      presets: [
        { id: 'intent', name: '', builtin: true },
        { id: 'custom-notes', name: 'Meeting notes', builtin: false },
      ],
      activePresetId: 'intent',
    })

    expect(screen.getByRole('menuitem', { name: 'Presets: Intent processing' })).toBeTruthy()
    expect(screen.queryByRole('menuitemradio')).toBeNull()
    expect(screen.getByRole('menuitemcheckbox').getAttribute('aria-checked')).toBe('false')
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Open SayIt' }))
    })
  })

  it('keeps a newer open snapshot when the initial load resolves late', async () => {
    let resolveInitial!: (snapshot: TrayMenuSnapshot) => void
    const initial = new Promise<TrayMenuSnapshot>((resolve) => {
      resolveInitial = resolve
    })
    mockSnapshotResponse(initial)
    render(<TrayMenu />)
    await waitForListeners()

    await emitOpen({
      enabled: true,
      presets: [{ id: 'faithful', name: '', builtin: true }],
      activePresetId: 'faithful',
    })
    expect(screen.getByRole('menuitem', { name: 'Presets: Faithful processing' })).toBeTruthy()

    await act(async () => {
      resolveInitial(baseSnapshot)
    })

    expect(screen.getByRole('menuitem', { name: 'Presets: Faithful processing' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Presets: Translate to Russian' })).toBeNull()
  })

  it('keeps a newer AI state when the initial snapshot resolves late', async () => {
    let resolveInitial!: (snapshot: TrayMenuSnapshot) => void
    const initial = new Promise<TrayMenuSnapshot>((resolve) => {
      resolveInitial = resolve
    })
    mockSnapshotResponse(initial)
    render(<TrayMenu />)
    await waitForListeners()

    await act(async () => {
      tauri.listeners.get('tray-ai-state')?.({ payload: { enabled: false } })
    })
    expect(screen.getByRole('menuitemcheckbox').getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      resolveInitial(baseSnapshot)
    })

    expect(screen.getByRole('menuitemcheckbox').getAttribute('aria-checked')).toBe('false')
    expect(await screen.findByRole('menuitem', { name: 'Presets: Translate to Russian' })).toBeTruthy()
  })

  it('scrolls and focuses the active preset when the list opens', async () => {
    mockSnapshotResponse(baseSnapshot)
    const scrollIntoView = vi.fn()
    const prototype = HTMLElement.prototype as unknown as {
      scrollIntoView?: (options?: ScrollIntoViewOptions) => void
    }
    const originalScrollIntoView = prototype.scrollIntoView
    prototype.scrollIntoView = scrollIntoView
    try {
      render(<TrayMenu />)
      await waitForListeners()
      await openPresetsView()

      await waitFor(() => {
        expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
      })
      const active = screen.getByRole('menuitemradio', { name: 'Translate to Russian' })
      expect(scrollIntoView.mock.instances).toContain(active)
      expect(document.activeElement).toBe(active)
    } finally {
      if (originalScrollIntoView) prototype.scrollIntoView = originalScrollIntoView
      else delete prototype.scrollIntoView
    }
  })

  it('hides the menu on Escape from the root view', async () => {
    mockSnapshotResponse(baseSnapshot)
    render(<TrayMenu />)
    await waitForListeners()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(tauri.invoke).toHaveBeenCalledWith('hide_tray_menu')
  })

  it('resets to the root without animation when the menu closes so the next open does not flash the list', async () => {
    mockSnapshotResponse(baseSnapshot)
    render(<TrayMenu />)
    await waitForListeners()
    expect(document.querySelector('.tray-menu-shell')?.classList.contains('tray-menu-shell--animated')).toBe(false)

    await openPresetsView()
    expect(document.querySelector('.tray-menu-shell')?.classList.contains('tray-menu-shell--animated')).toBe(true)

    await emitHidden()
    expect(await screen.findByRole('menuitem', { name: 'Presets: Translate to Russian' })).toBeTruthy()
    expect(screen.queryByRole('menuitemradio')).toBeNull()
    expect(document.querySelector('.tray-menu-shell')?.classList.contains('tray-menu-shell--animated')).toBe(false)

    await emitOpen(baseSnapshot)
    expect(screen.getByRole('menuitem', { name: 'Presets: Translate to Russian' })).toBeTruthy()
    expect(screen.queryByRole('menuitemradio')).toBeNull()
    expect(document.querySelector('.tray-menu-shell')?.classList.contains('tray-menu-shell--animated')).toBe(false)
  })
})
