// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'

const native = vi.hoisted(() => ({ store: new Map<string, unknown>() }))

// Only the native side is faked, so the page, its hooks and the store keys are the real ones.
vi.mock('@/services/bridge', () => ({
  storeGet: vi.fn(async (key: string) => structuredClone(native.store.get(key) ?? null)),
  storeSet: vi.fn(async (key: string, value: unknown) => { native.store.set(key, structuredClone(value)) }),
  beginShortcutCapture: vi.fn(),
  endShortcutCapture: vi.fn(),
  notifyShortcutsChanged: vi.fn(),
  onMouseShortcutCaptured: vi.fn(() => () => undefined),
  testShortcut: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/services/webviewKeyboardFallback', () => ({ setShortcutCaptureActive: vi.fn() }))
vi.mock('@/services/recorder', () => ({
  refreshPreset: vi.fn(),
  refreshRecorderSettings: vi.fn(),
  setActivePresetCache: vi.fn(),
  setPromptPresetsCache: vi.fn(),
}))
vi.mock('../AIProofreadToggle', () => ({ default: () => null }))
vi.mock('../HotwordPromptInjectToggle', () => ({ default: () => null }))
vi.mock('../ContextAwareSection', () => ({ default: () => null }))
vi.mock('../AppPromptRulesSection', () => ({ default: () => null }))

import AIInstructionsPage from '../AIInstructionsPage'

const button = (name: string) => screen.findByRole('button', { name })

describe('AIInstructionsPage preset rows', () => {
  beforeEach(() => {
    native.store.clear()
    native.store.set('promptPresets', [{ id: 'custom-a', name: 'Meeting notes', systemPrompt: 'Notes' }])
    native.store.set('presetShortcuts', { intent: 'Alt+1', 'custom-a': 'Alt+2' })
    native.store.set('trayHiddenPresetIds', ['custom-a', 'casual'])
  })

  it('shows the saved shortcuts and tray visibility', async () => {
    render(<AIInstructionsPage />)

    expect(await button('Change shortcut for Meeting notes: Alt + 2')).toBeTruthy()
    expect(await button('Show Meeting notes in the tray menu')).toBeTruthy()
    expect(await button('Hide Faithful processing from the tray menu')).toBeTruthy()
  })

  it('saves a shortcut recorded in a row for that preset', async () => {
    render(<AIInstructionsPage />)
    await button('Change shortcut for Meeting notes: Alt + 2')

    fireEvent.click(await button('Set shortcut for Faithful processing'))
    fireEvent.keyDown(window, { key: '9', code: 'Digit9', altKey: true })
    fireEvent.keyUp(window, { key: '9', code: 'Digit9', altKey: true })

    expect(await button('Change shortcut for Faithful processing: Alt + 9')).toBeTruthy()
    expect(native.store.get('presetShortcuts')).toEqual({ intent: 'Alt+1', 'custom-a': 'Alt+2', faithful: 'Alt+9' })
  })

  it('saves the tray visibility of the clicked preset', async () => {
    render(<AIInstructionsPage />)
    await button('Show Meeting notes in the tray menu')

    fireEvent.click(await button('Hide Faithful processing from the tray menu'))

    expect(await button('Show Faithful processing in the tray menu')).toBeTruthy()
    expect(native.store.get('trayHiddenPresetIds')).toEqual(['custom-a', 'casual', 'faithful'])
  })

  it('forgets the shortcut and the tray visibility of a deleted preset only', async () => {
    render(<AIInstructionsPage />)
    await button('Change shortcut for Meeting notes: Alt + 2')

    fireEvent.click(await button(t('promptPreset.delete')))

    await waitFor(() => expect(native.store.get('trayHiddenPresetIds')).toEqual(['casual']))
    expect(native.store.get('presetShortcuts')).toEqual({ intent: 'Alt+1' })
    expect(screen.queryByText('Meeting notes')).toBeNull()
  })
})
