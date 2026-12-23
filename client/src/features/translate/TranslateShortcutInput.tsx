import { useCallback } from 'react'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useComboShortcutRecorder } from '@/features/settings/ShortcutInputs'
import { loadComboShortcutConflict } from '@/features/settings/comboShortcutConflicts'
import { displayAccelerator } from '@/features/settings/utils'
import { useT } from '@/i18n/useT'

export default function TranslateShortcutInput({
  value,
  onChange,
}: {
  value: string
  onChange: (value: string) => void
}) {
  const t = useT()
  const validate = useCallback(async (candidate: string) => {
    const key = await loadComboShortcutConflict(candidate, 'translate')
    return key ? t(key) : null
  }, [t])
  const { recording, tempValue, conflict, toggleRecording } = useComboShortcutRecorder({
    onChange,
    comboOnly: true,
    validate,
  })

  const keys = value ? displayAccelerator(value) : []

  return (
    <div role="group" aria-label={t('translate.shortcutLabel')} className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {recording ? (
          <button
            type="button"
            onClick={toggleRecording}
            className="rounded-md border border-primary bg-primary/5 px-3 py-2 text-sm ring-2 ring-primary/20"
          >
            {tempValue
              ? displayAccelerator(tempValue).join(' + ')
              : <span className="animate-pulse text-muted-foreground">{t('shortcutInput.pressKeys')}</span>}
          </button>
        ) : value ? (
          <>
            <button
              type="button"
              onClick={toggleRecording}
              aria-label={t('translate.shortcutChange', { shortcut: keys.join(' + ') })}
              className="flex flex-wrap items-center gap-1.5 rounded-md p-1 transition-colors hover:bg-accent"
            >
              {keys.map((key, index) => (
                <kbd
                  key={index}
                  className="rounded-md border border-b-[3px] bg-background px-2.5 py-1 font-sans text-[15px] font-semibold"
                >
                  {key}
                </kbd>
              ))}
            </button>
            <button
              type="button"
              onClick={() => onChange('')}
              className="rounded p-1 hover:bg-accent"
              title={t('shortcutInput.clear')}
              aria-label={t('shortcutInput.clear')}
            >
              <X className="h-3.5 w-3.5 text-muted-foreground" />
            </button>
          </>
        ) : (
          <Button type="button" onClick={toggleRecording}>{t('translate.shortcutSet')}</Button>
        )}
      </div>
      {!recording && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t(value ? 'translate.shortcutChangeHint' : 'translate.shortcutOffHint')}
        </p>
      )}
      {conflict && <p className="text-xs text-destructive">{conflict}</p>}
    </div>
  )
}
