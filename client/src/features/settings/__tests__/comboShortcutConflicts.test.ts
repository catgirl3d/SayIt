import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  getPresetShortcuts: vi.fn(async (): Promise<Record<string, string>> => ({})),
}))

vi.mock('@/services/store', () => ({
  getSetting: vi.fn(async (key: string) => mocks.settings.get(key) ?? ''),
  getPresetShortcuts: () => mocks.getPresetShortcuts(),
}))

import {
  findComboShortcutConflict,
  loadComboShortcutConflict,
  type ComboShortcutAssignments,
} from '../comboShortcutConflicts'

const assignments: ComboShortcutAssignments = {
  ptt: 'ControlLeft+KeyP',
  handsFree: 'Alt+Shift+H',
  aiToggle: 'Ctrl+Shift+A',
  presetShortcuts: {
    intent: 'Alt+1',
    faithful: 'Alt+2',
    meeting: 'CommandOrControl+Alt+M',
  },
}

describe('findComboShortcutConflict', () => {
  it('returns null for an empty candidate or a free accelerator', () => {
    expect(findComboShortcutConflict('', assignments)).toBeNull()
    expect(findComboShortcutConflict('CommandOrControl+K', assignments)).toBeNull()
  })

  it('finds each occupied slot', () => {
    expect(findComboShortcutConflict('CommandOrControl+P', assignments)).toBe('ptt')
    expect(findComboShortcutConflict('Shift+Alt+H', assignments)).toBe('handsFree')
    expect(findComboShortcutConflict('Control+Shift+A', assignments)).toBe('aiToggle')
    expect(findComboShortcutConflict('Alt+2', assignments)).toBe('preset')
    expect(findComboShortcutConflict('Alt+CommandOrControl+M', assignments)).toBe('preset')
    expect(findComboShortcutConflict('Ctrl+K', { ...assignments, ask: 'CommandOrControl+K' })).toBe('ask')
    expect(findComboShortcutConflict('Ctrl+T', { ...assignments, translate: 'CommandOrControl+T' })).toBe('translate')
  })

  it('reports push-to-talk first when several slots match', () => {
    expect(findComboShortcutConflict('CommandOrControl+P', {
      ...assignments,
      handsFree: 'Ctrl+P',
      aiToggle: 'Control+P',
      presetShortcuts: { intent: 'Ctrl+P' },
    })).toBe('ptt')
  })
})

describe('loadComboShortcutConflict', () => {
  beforeEach(() => {
    mocks.settings.clear()
    mocks.getPresetShortcuts.mockResolvedValue({ intent: 'Alt+1' })
    mocks.settings.set('shortcutPTT', 'ControlRight')
    mocks.settings.set('shortcutHandsFree', 'Alt+Shift+H')
    mocks.settings.set('shortcutToggleAi', 'Ctrl+Shift+A')
    mocks.settings.set('shortcutAsk', 'CommandOrControl+K')
    mocks.settings.set('shortcutTranslate', 'CommandOrControl+Shift+T')
  })

  it('returns the message of the occupied slot', async () => {
    await expect(loadComboShortcutConflict('Shift+Alt+H', 'ask')).resolves.toBe('settings.shortcuts.conflictHandsFree')
    await expect(loadComboShortcutConflict('Control+Shift+A', 'ask')).resolves.toBe('settings.shortcuts.conflictAiToggle')
    await expect(loadComboShortcutConflict('Alt+1', 'ask')).resolves.toBe('settings.shortcuts.conflictPreset')
    await expect(loadComboShortcutConflict('CommandOrControl+Shift+T', 'ask')).resolves.toBe('settings.shortcuts.conflictTranslate')
    await expect(loadComboShortcutConflict('CommandOrControl+K', 'translate')).resolves.toBe('settings.shortcuts.conflictAsk')
  })

  it('does not count the shortcut being edited', async () => {
    await expect(loadComboShortcutConflict('CommandOrControl+K', 'ask')).resolves.toBeNull()
    await expect(loadComboShortcutConflict('CommandOrControl+Shift+T', 'translate')).resolves.toBeNull()
  })
})

describe('loadComboShortcutConflict for a preset', () => {
  beforeEach(() => {
    mocks.settings.clear()
    mocks.getPresetShortcuts.mockResolvedValue({ intent: 'Alt+1' })
    mocks.settings.set('shortcutPTT', 'ControlLeft+KeyP')
    mocks.settings.set('shortcutHandsFree', 'Alt+Shift+H')
    mocks.settings.set('shortcutToggleAi', 'Ctrl+Shift+A')
    mocks.settings.set('shortcutAsk', 'CommandOrControl+K')
    mocks.settings.set('shortcutTranslate', 'CommandOrControl+Shift+T')
  })

  it('finds a hit for each of the five slots', async () => {
    await expect(loadComboShortcutConflict('CommandOrControl+P', 'preset')).resolves.toBe('settings.shortcuts.conflictPtt')
    await expect(loadComboShortcutConflict('Shift+Alt+H', 'preset')).resolves.toBe('settings.shortcuts.conflictHandsFree')
    await expect(loadComboShortcutConflict('Control+Shift+A', 'preset')).resolves.toBe('settings.shortcuts.conflictAiToggle')
    await expect(loadComboShortcutConflict('CommandOrControl+K', 'preset')).resolves.toBe('settings.shortcuts.conflictAsk')
    await expect(loadComboShortcutConflict('CommandOrControl+Shift+T', 'preset')).resolves.toBe('settings.shortcuts.conflictTranslate')
  })

  it('does not treat another preset shortcut as a conflict', async () => {
    await expect(loadComboShortcutConflict('Alt+1', 'preset')).resolves.toBeNull()
  })
})
