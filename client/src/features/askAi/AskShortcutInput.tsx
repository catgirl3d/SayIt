import { useCallback } from 'react'
import { useT } from '@/i18n/useT'
import { getPresetShortcuts, getSetting } from '@/services/store'
import { ComboShortcutInput } from '@/features/settings/ShortcutInputs'
import { findAskShortcutConflict } from './askShortcutConflicts'

export default function AskShortcutInput({
  value,
  onChange,
}: {
  value: string
  onChange: (value: string) => void
}) {
  const t = useT()

  const validateShortcut = useCallback(async (candidate: string) => {
    const [ptt, handsFree, aiToggle, presetShortcuts] = await Promise.all([
      getSetting<string>('shortcutPTT'),
      getSetting<string>('shortcutHandsFree'),
      getSetting<string>('shortcutToggleAi'),
      getPresetShortcuts(),
    ])
    const conflict = findAskShortcutConflict(candidate, {
      ptt,
      handsFree,
      aiToggle,
      presetShortcuts,
    })
    if (conflict === 'ptt') return t('settings.shortcuts.conflictPtt')
    if (conflict === 'handsFree') return t('settings.shortcuts.conflictHandsFree')
    if (conflict === 'aiToggle') return t('settings.shortcuts.conflictAiToggle')
    if (conflict === 'preset') return t('settings.shortcuts.conflictPreset')
    return null
  }, [t])

  return (
    <ComboShortcutInput
      value={value}
      onChange={onChange}
      validate={validateShortcut}
      comboOnly
      emptyLabel={t('askAi.shortcutSet')}
      label={t('askAi.shortcutLabel')}
      description={t('askAi.shortcutDesc')}
    />
  )
}
