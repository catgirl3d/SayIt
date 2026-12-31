import { useCallback } from 'react'
import { Info, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { useT } from '@/i18n/useT'
import { loadComboShortcutConflict } from './comboShortcutConflicts'
import { useComboShortcutRecorder } from './ShortcutInputs'
import { displayAccelerator } from './utils'

/** A page's main shortcut, drawn as key caps. Accepts only key combinations. */
export default function KeycapShortcutInput({
  value,
  onChange,
  owner,
  label,
  setLabel,
  hint,
  offHint,
  help,
}: {
  value: string
  onChange: (value: string) => void
  /** The feature the shortcut belongs to; its own saved value is not a conflict. */
  owner: 'ask' | 'translate'
  label: string
  setLabel: string
  hint: string
  offHint: string
  /** Longer explanation behind the info icon. */
  help?: string
}) {
  const t = useT()
  const validate = useCallback(async (candidate: string) => {
    const key = await loadComboShortcutConflict(candidate, owner)
    return key ? t(key) : null
  }, [owner, t])
  const { recording, tempValue, conflict, toggleRecording } = useComboShortcutRecorder({
    onChange,
    comboOnly: true,
    validate,
  })

  const keys = value ? displayAccelerator(value) : []

  return (
    <div role="group" aria-label={label} className="space-y-2">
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
              aria-label={t('shortcutInput.change', { shortcut: keys.join(' + ') })}
              className="-ml-1 flex flex-wrap items-center gap-1.5 rounded-md p-1 transition-colors hover:bg-accent"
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
          <Button type="button" onClick={toggleRecording}>{setLabel}</Button>
        )}
      </div>
      {!recording && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          {value ? hint : offHint}
          {help && (
            <Tooltip variant="light" content={help} className="ml-1.5 inline-flex align-middle">
              <Info aria-label={help} className="h-3.5 w-3.5 cursor-help text-muted-foreground/60" />
            </Tooltip>
          )}
        </p>
      )}
      {conflict && <p className="text-xs text-destructive">{conflict}</p>}
    </div>
  )
}
