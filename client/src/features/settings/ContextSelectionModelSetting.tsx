import { Info } from 'lucide-react'
import { Feedback } from '@/components/ui/feedback'
import { Select } from '@/components/ui/select'
import { Tooltip } from '@/components/ui/tooltip'
import { chosenAiServiceOptions } from '@/features/aiService/aiServiceOptions'
import { useAiServiceChoice } from '@/features/aiService/useAiServiceChoice'
import { useT } from '@/i18n/useT'
import { CONTEXT_SELECTION_AI_PROFILE_KEY } from '@/services/featureAiConfig'

const helpIconClass = 'h-3.5 w-3.5 shrink-0 cursor-help text-muted-foreground/50'

/**
 * Choose a saved AI provider for selected-text editing. The empty value follows dictation, not the
 * active AI provider: in Server mode dictation can run on the server's own AI.
 */
export default function ContextSelectionModelSetting() {
  const t = useT()
  const choice = useAiServiceChoice(CONTEXT_SELECTION_AI_PROFILE_KEY)
  const { profiles, profileId, removed, incomplete, loading, saving, error } = choice

  return (
    <div className="space-y-3 border-t border-border pt-4">
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-1.5">
          <p id="context-selection-model-label" className="text-sm font-medium">
            {t('settings.contextAware.model')}
          </p>
          <Tooltip variant="light" content={t('settings.contextAware.modelDesc')}>
            <Info
              aria-label={t('settings.helpAria', { label: t('settings.contextAware.model') })}
              className={helpIconClass}
            />
          </Tooltip>
        </div>
        <Select
          value={profileId}
          onChange={(value) => void choice.save(value)}
          options={[
            { value: '', label: t('settings.contextAware.sameModel') },
            ...chosenAiServiceOptions(choice),
          ]}
          labelledBy="context-selection-model-label"
          disabled={loading || saving || error === 'load'}
          className="w-full max-w-full sm:w-64"
        />
      </div>
      {!loading && !profiles.length && !error && (
        <p className="text-xs text-muted-foreground">{t('settings.contextAware.modelEmpty')}</p>
      )}
      {removed && !error && <Feedback tone="warning" message={t('settings.contextAware.modelMissing')} />}
      {incomplete && !error && <Feedback tone="warning" message={t('settings.contextAware.modelIncomplete')} />}
      {error && (
        <Feedback
          tone="error"
          message={t(error === 'load' ? 'settings.contextAware.modelLoadError' : 'aiChoice.saveError')}
        />
      )}
    </div>
  )
}
