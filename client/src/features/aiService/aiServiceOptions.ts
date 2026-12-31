import type { SelectOption } from '@/components/ui/select'
import { t } from '@/i18n'
import { isProfileComplete, profileSubtitle, profileTitle, type AiProfile } from '@/services/settings/aiProviderCatalog'

export function aiServiceOption(profile: AiProfile): SelectOption {
  return {
    value: profile.id,
    label: profileTitle(profile),
    secondary: profileSubtitle(profile),
  }
}

/** The default option: names the active provider, so the user sees what the feature uses now. */
export function followAiServiceOption(active: AiProfile | null): SelectOption {
  if (!active) return { value: '', label: t('aiChoice.follow') }
  return {
    value: '',
    label: t('aiChoice.followNamed', { name: profileTitle(active) }),
    secondary: profileSubtitle(active),
  }
}

/**
 * The providers a feature can use: every complete one, plus the chosen one even if it is incomplete or
 * was removed, so the user can see what happened and switch away from it.
 */
export function chosenAiServiceOptions({ profiles, profileId, removed }: {
  profiles: AiProfile[]
  profileId: string
  removed: boolean
}): SelectOption[] {
  return [
    ...(removed ? [{ value: profileId, label: t('aiChoice.removedOption') }] : []),
    ...profiles
      .filter((profile) => profile.id === profileId || isProfileComplete(profile))
      .map((profile) => {
        const option = aiServiceOption(profile)
        return isProfileComplete(profile)
          ? option
          : { ...option, secondary: `${option.secondary} — ${t('ai.status.incomplete')}` }
      }),
  ]
}
