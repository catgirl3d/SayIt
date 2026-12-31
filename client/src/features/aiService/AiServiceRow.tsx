import { Link } from 'react-router-dom'
import { ChoiceFooter, InlineChoice } from '@/components/ChoiceFooter'
import { useT } from '@/i18n/useT'
import { isProfileComplete } from '@/services/settings/aiProviderCatalog'
import { chosenAiServiceOptions, followAiServiceOption } from './aiServiceOptions'
import type { AiServiceChoice } from './useAiServiceChoice'

const linkClass = 'underline underline-offset-2 hover:text-foreground'

/**
 * Card footer that picks the AI provider for a feature that always runs on one of the user's own
 * providers. It stays quiet until something is wrong.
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
  const { profiles, active, profileId, removed, incomplete, saving, error } = choice
  const loadFailed = error === 'load'
  const hasServices = profiles.length > 0
  const followsActive = !profileId || removed
  const cannotRun = incomplete || (followsActive && active !== null && !isProfileComplete(active))
  const setUpLink = <Link to="/ai-service" className={linkClass}>{t('aiChoice.setUp')}</Link>
  const nothingToChoose = loadFailed
    ? <span role="alert" className="text-destructive">{t('aiChoice.loadError')}</span>
    : <span className="text-warning-strong">{missingText} {setUpLink}</span>

  return (
    <ChoiceFooter
      notices={(
        <>
          {removed && hasServices && <p role="status" className="text-warning-strong">{t('aiChoice.removed')}</p>}
          {cannotRun && <p role="status" className="text-warning-strong">{t('aiChoice.incomplete')} {setUpLink}</p>}
          {loadFailed && hasServices && <p role="alert" className="text-destructive">{t('aiChoice.loadError')}</p>}
          {loadFailed && <button type="button" onClick={choice.reload} className={linkClass}>{t('common.retry')}</button>}
          {error === 'save' && <p role="alert" className="text-destructive">{t('aiChoice.saveError')}</p>}
        </>
      )}
    >
      <InlineChoice
        label={t('aiChoice.label')}
        value={profileId}
        options={[followAiServiceOption(active), ...chosenAiServiceOptions(choice)]}
        onChange={(value) => { void choice.save(value) }}
        disabled={saving || loadFailed}
        instead={hasServices ? undefined : nothingToChoose}
      />
    </ChoiceFooter>
  )
}
