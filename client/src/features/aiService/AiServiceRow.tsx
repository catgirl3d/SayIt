import { useId } from 'react'
import { Link } from 'react-router-dom'
import { Select } from '@/components/ui/select'
import { useT } from '@/i18n/useT'
import { isProfileComplete } from '@/services/settings/aiProviderCatalog'
import { chosenAiServiceOptions, followAiServiceOption } from './aiServiceOptions'
import type { AiServiceChoice } from './useAiServiceChoice'

const linkClass = 'underline underline-offset-2 hover:text-foreground'

/**
 * Card footer that picks the AI provider for a feature that always runs on one of the user's own
 * providers. It stays quiet until something is wrong: the provider is set once and rarely changed.
 */
export default function AiServiceRow({
  choice,
  missingText,
}: {
  choice: AiServiceChoice
  /** Shown while there are no providers at all. */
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
    <div className="space-y-1 rounded-b-xl bg-background/50 px-6 py-2.5 text-xs leading-relaxed text-muted-foreground">
      <div className="flex flex-wrap items-center gap-x-1">
        <span><span id={labelId}>{t('aiChoice.label')}</span>:</span>
        {hasServices && (
          <Select
            variant="inline"
            value={profileId}
            onChange={(value) => { void choice.save(value) }}
            options={[followAiServiceOption(active), ...chosenAiServiceOptions(choice)]}
            labelledBy={labelId}
            disabled={saving || loadFailed}
            className="font-medium"
            listClassName="min-w-80"
          />
        )}
        {nothingSetUp && (
          <span className="text-warning-strong">
            {missingText} <Link to="/ai-service" className={linkClass}>{t('aiChoice.setUp')}</Link>
          </span>
        )}
      </div>
      {removed && hasServices && <p role="status" className="text-warning-strong">{t('aiChoice.removed')}</p>}
      {cannotRun && (
        <p role="status" className="text-warning-strong">
          {t('aiChoice.incomplete')} <Link to="/ai-service" className={linkClass}>{t('aiChoice.setUp')}</Link>
        </p>
      )}
      {loadFailed && (
        <p role="alert" className="text-destructive">
          {t('aiChoice.loadError')}{' '}
          <button type="button" onClick={choice.reload} className={linkClass}>{t('common.retry')}</button>
        </p>
      )}
      {error === 'save' && <p role="alert" className="text-destructive">{t('aiChoice.saveError')}</p>}
    </div>
  )
}
