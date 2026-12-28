import { useCallback } from 'react'
import { Keyboard, X } from 'lucide-react'
import { useComboShortcutRecorder } from '@/features/settings/ShortcutInputs'
import { loadComboShortcutConflict } from '@/features/settings/comboShortcutConflicts'
import { displayAccelerator } from '@/features/settings/utils'
import { useT } from '@/i18n/useT'

export default function PresetShortcutControl({
  presetName,
  value,
  onChange,
}: {
  presetName: string
  value: string
  onChange: (accelerator: string) => void
}) {
  const t = useT()
  const validate = useCallback(async (candidate: string) => {
    const key = await loadComboShortcutConflict(candidate, 'preset')
    return key ? t(key) : null
  }, [t])
  const { recording, tempValue, conflict, toggleRecording } = useComboShortcutRecorder({
    onChange,
    comboOnly: true,
    validate,
  })

  const keys = value ? displayAccelerator(value) : []
  const pressedKeys = tempValue ? displayAccelerator(tempValue) : []
  const changeLabel = value
    ? t('promptPreset.shortcutChangeFor', { name: presetName, shortcut: keys.join(' + ') })
    : t('promptPreset.shortcutSetFor', { name: presetName })

  return (
    <div
      className="flex flex-col items-end gap-1"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="flex items-center gap-1">
        {recording ? (
          <button
            type="button"
            onClick={toggleRecording}
            aria-label={changeLabel}
            className="rounded-md border border-primary bg-primary/5 px-2 py-1 text-xs ring-2 ring-primary/20"
          >
            {pressedKeys.length > 0
              ? pressedKeys.join(' + ')
              : <span className="animate-pulse text-muted-foreground">{t('shortcutInput.pressKeys')}</span>}
          </button>
        ) : value ? (
          <>
            <button
              type="button"
              onClick={toggleRecording}
              aria-label={changeLabel}
              className="rounded-md border px-2 py-1 text-xs transition-colors hover:bg-accent"
            >
              {keys.join(' + ')}
            </button>
            <button
              type="button"
              onClick={() => onChange('')}
              aria-label={t('promptPreset.shortcutClearFor', { name: presetName })}
              className="rounded p-1.5 hover:bg-accent"
            >
              <X className="h-3.5 w-3.5 text-muted-foreground" />
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={toggleRecording}
            aria-label={changeLabel}
            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent"
          >
            <Keyboard className="h-3.5 w-3.5" />
            <span>{t('promptPreset.shortcutSet')}</span>
          </button>
        )}
      </div>
      {conflict && (
        <p className="max-w-[14rem] text-right text-xs text-destructive">{conflict}</p>
      )}
    </div>
  )
}
