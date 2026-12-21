import { pttShortcutConflictsWithAccelerator, sameAccelerator } from '@/lib/shortcutKeys'

export type AskShortcutConflictSlot = 'ptt' | 'handsFree' | 'aiToggle' | 'preset'

export interface AskShortcutAssignments {
  ptt: string
  handsFree: string
  aiToggle: string
  presetShortcuts: Record<string, string>
}

export function findAskShortcutConflict(
  candidate: string,
  assigned: AskShortcutAssignments,
): AskShortcutConflictSlot | null {
  if (!candidate) return null
  if (pttShortcutConflictsWithAccelerator(assigned.ptt, candidate)) return 'ptt'
  if (sameAccelerator(candidate, assigned.handsFree)) return 'handsFree'
  if (sameAccelerator(candidate, assigned.aiToggle)) return 'aiToggle'
  if (Object.values(assigned.presetShortcuts).some((shortcut) => sameAccelerator(candidate, shortcut))) {
    return 'preset'
  }
  return null
}
