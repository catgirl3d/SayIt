import { useId } from 'react'
import { Link } from 'react-router-dom'
import { buttonVariants } from '@/components/ui/button'
import { Feedback } from '@/components/ui/feedback'
import { Select } from '@/components/ui/select'
import { useT } from '@/i18n/useT'
import { isProfileComplete } from '@/services/settings/aiProviderCatalog'
import { chosenAiServiceOptions, followAiServiceOption } from './aiServiceOptions'
import type { AiServiceChoice } from './useAiServiceChoice'

/** Picks the AI provider for a feature that always runs on one of the user's own providers. */
export default function AiServiceRow({
  choice,
  description,
  missingText,
}: {
  choice: AiServiceChoice
  /** What the feature does with the provider. */
  description: string
  /** Shown instead of the description while there are no providers at all. */
  missingText: string
}) {
  const t = useT()
  const labelId = useId()
  const { profiles, active, profileId, removed, incomplete, saving, error } = choice
  const loadFailed = error === 'load'
  const hasServices = profiles.length > 0
  const nothingSetUp = !hasServices && !loadFailed
  const followsActive = !profileId || removed
  const cannotRun = incomplete || (followsActive && active !== null && !isProfileComplete(active))

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] md:items-center md:gap-6">
        <div className="min-w-0">
          <p id={labelId} className="text-sm font-medium">{t('aiChoice.label')}</p>
          <p className={`mt-0.5 text-xs leading-relaxed ${nothingSetUp ? 'text-warning-strong' : 'text-muted-foreground'}`}>
            {nothingSetUp ? missingText : description}
          </p>
        </div>
        {hasServices && (
          <Select
            value={profileId}
            onChange={(value) => { void choice.save(value) }}
            options={[followAiServiceOption(active), ...chosenAiServiceOptions(choice)]}
            labelledBy={labelId}
            disabled={saving || loadFailed}
          />
        )}
        {nothingSetUp && (
          <Link to="/ai-service" className={buttonVariants({ variant: 'outline', size: 'sm', className: 'justify-self-start md:justify-self-end' })}>
            {t('aiChoice.setUp')}
          </Link>
        )}
      </div>
      {removed && hasServices && <Feedback tone="warning" message={t('aiChoice.removed')} />}
      {cannotRun && (
        <Feedback
          tone="warning"
          message={(
            <>
              {t('aiChoice.incomplete')}{' '}
              <Link to="/ai-service" className="underline underline-offset-2">{t('aiChoice.setUp')}</Link>
            </>
          )}
        />
      )}
      {loadFailed && (
        <Feedback
          tone="error"
          message={t('aiChoice.loadError')}
          actions={[{ label: t('common.retry'), onClick: choice.reload }]}
        />
      )}
      {error === 'save' && <Feedback tone="error" message={t('aiChoice.saveError')} />}
    </div>
  )
}
