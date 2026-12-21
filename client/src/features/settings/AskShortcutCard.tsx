import { useCallback } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { useT } from '@/i18n/useT'
import { getPresetShortcuts, getSetting } from '@/services/store'
import { ComboShortcutInput } from './ShortcutInputs'
import { findAskShortcutConflict } from './askShortcutConflicts'

export default function AskShortcutCard({
  value,
  onChange,
  ptt,
  handsFree,
}: {
  value: string
  onChange: (value: string) => void
  ptt: string
  handsFree: string
}) {
  const t = useT()

  const validateShortcut = useCallback(async (candidate: string) => {
    const [aiToggle, presetShortcuts] = await Promise.all([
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
  }, [ptt, handsFree, t])

  return (
    <Card>
      <CardContent className="p-6">
        <h2 className="text-lg font-semibold">{t('settings.shortcuts.askTitle')}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{t('settings.shortcuts.askDesc')}</p>
        <div className="mt-5">
          <ComboShortcutInput
            value={value}
            onChange={onChange}
            validate={validateShortcut}
            comboOnly
            label={t('settings.shortcuts.askShortcutLabel')}
            description={t('settings.shortcuts.askShortcutDesc')}
          />
        </div>
      </CardContent>
    </Card>
  )
}
