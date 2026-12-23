import { describe, expect, it } from 'vitest'
import { findAskShortcutConflict, type AskShortcutAssignments } from '../askShortcutConflicts'

const assignments: AskShortcutAssignments = {
  ptt: 'ControlLeft+KeyP',
  handsFree: 'Alt+Shift+H',
  aiToggle: 'Ctrl+Shift+A',
  presetShortcuts: {
    intent: 'Alt+1',
    faithful: 'Alt+2',
    meeting: 'CommandOrControl+Alt+M',
  },
}

describe('findAskShortcutConflict', () => {
  it('returns null for an empty candidate or a free accelerator', () => {
    expect(findAskShortcutConflict('', assignments)).toBeNull()
    expect(findAskShortcutConflict('CommandOrControl+K', assignments)).toBeNull()
  })

  it('finds each occupied slot', () => {
    expect(findAskShortcutConflict('CommandOrControl+P', assignments)).toBe('ptt')
    expect(findAskShortcutConflict('Shift+Alt+H', assignments)).toBe('handsFree')
    expect(findAskShortcutConflict('Control+Shift+A', assignments)).toBe('aiToggle')
    expect(findAskShortcutConflict('Alt+2', assignments)).toBe('preset')
    expect(findAskShortcutConflict('Alt+CommandOrControl+M', assignments)).toBe('preset')
  })

  it('reports push-to-talk first when several slots match', () => {
    expect(findAskShortcutConflict('CommandOrControl+P', {
      ...assignments,
      handsFree: 'Ctrl+P',
      aiToggle: 'Control+P',
      presetShortcuts: { intent: 'Ctrl+P' },
    })).toBe('ptt')
  })
})
