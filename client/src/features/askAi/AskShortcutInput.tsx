import { useCallback } from 'react'
import { useT } from '@/i18n/useT'
import { ComboShortcutInput } from '@/features/settings/ShortcutInputs'
import { loadComboShortcutConflict } from '@/features/settings/comboShortcutConflicts'

export default function AskShortcutInput({
  value,
  onChange,
}: {
  value: string
  onChange: (value: string) => void
}) {
  const t = useT()

  const validateShortcut = useCallback(async (candidate: string) => {
    const key = await loadComboShortcutConflict(candidate, 'ask')
    return key ? t(key) : null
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
