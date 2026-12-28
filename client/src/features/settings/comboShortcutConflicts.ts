import type { TranslationKey } from '@/i18n'
import { pttShortcutConflictsWithAccelerator, sameAccelerator } from '@/lib/shortcutKeys'
import { getPresetShortcuts, getSetting } from '@/services/store'

export type ComboShortcutSlot = 'ptt' | 'handsFree' | 'aiToggle' | 'ask' | 'translate' | 'preset'

export interface ComboShortcutAssignments {
  ptt: string
  handsFree: string
  aiToggle: string
  /** Left out when the Ask AI shortcut is the one being edited. */
  ask?: string
  /** Left out when the translate shortcut is the one being edited. */
  translate?: string
  presetShortcuts: Record<string, string>
}

const CONFLICT_MESSAGE_KEYS: Record<ComboShortcutSlot, TranslationKey> = {
  ptt: 'settings.shortcuts.conflictPtt',
  handsFree: 'settings.shortcuts.conflictHandsFree',
  aiToggle: 'settings.shortcuts.conflictAiToggle',
  ask: 'settings.shortcuts.conflictAsk',
  translate: 'settings.shortcuts.conflictTranslate',
  preset: 'settings.shortcuts.conflictPreset',
}

export function findComboShortcutConflict(
  candidate: string,
  assigned: ComboShortcutAssignments,
): ComboShortcutSlot | null {
  if (!candidate) return null
  if (pttShortcutConflictsWithAccelerator(assigned.ptt, candidate)) return 'ptt'
  if (sameAccelerator(candidate, assigned.handsFree)) return 'handsFree'
  if (sameAccelerator(candidate, assigned.aiToggle)) return 'aiToggle'
  if (sameAccelerator(candidate, assigned.ask ?? '')) return 'ask'
  if (sameAccelerator(candidate, assigned.translate ?? '')) return 'translate'
  if (Object.values(assigned.presetShortcuts).some((shortcut) => sameAccelerator(candidate, shortcut))) {
    return 'preset'
  }
  return null
}

/**
 * The message key for a new Ask AI, translate or preset combination that is already taken, or null.
 * For a preset, another preset's own combination is not a conflict: the latest assignment wins.
 */
export async function loadComboShortcutConflict(
  candidate: string,
  own: 'ask' | 'translate' | 'preset',
): Promise<TranslationKey | null> {
  const [ptt, handsFree, aiToggle, ask, translate, presetShortcuts] = await Promise.all([
    getSetting<string>('shortcutPTT'),
    getSetting<string>('shortcutHandsFree'),
    getSetting<string>('shortcutToggleAi'),
    getSetting<string>('shortcutAsk'),
    getSetting<string>('shortcutTranslate'),
    own === 'preset' ? Promise.resolve<Record<string, string>>({}) : getPresetShortcuts(),
  ])
  const assignments: ComboShortcutAssignments = own === 'ask'
    ? { ptt, handsFree, aiToggle, translate, presetShortcuts }
    : own === 'translate'
      ? { ptt, handsFree, aiToggle, ask, presetShortcuts }
      : { ptt, handsFree, aiToggle, ask, translate, presetShortcuts }
  const conflict = findComboShortcutConflict(candidate, assignments)
  return conflict ? CONFLICT_MESSAGE_KEYS[conflict] : null
}
