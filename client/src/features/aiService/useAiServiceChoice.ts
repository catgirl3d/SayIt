import { useCallback, useEffect, useRef, useState } from 'react'
import { loadAiProfiles } from '@/services/settings/aiProfileStore'
import { isProfileComplete, resolveActiveProfile, type AiProfile } from '@/services/settings/aiProviderCatalog'
import { getSetting, setSetting } from '@/services/store'

export interface AiServiceChoice {
  profiles: AiProfile[]
  /** The active AI service, or null when there are no services. */
  active: AiProfile | null
  /** Saved id of the chosen service; empty = the default of `settingKey`, see featureAiConfig. */
  profileId: string
  /** The chosen service is no longer in the list. */
  removed: boolean
  /** The chosen service is in the list but cannot run yet. */
  incomplete: boolean
  /** The first read has not settled yet. */
  loading: boolean
  saving: boolean
  error: 'load' | 'save' | null
  save: (profileId: string) => Promise<void>
  reload: () => void
}

/**
 * The AI service a feature uses, stored as an id under `settingKey`. The list is read again when the
 * services change or the window gets focus. A failed save keeps the previous choice.
 */
export function useAiServiceChoice(settingKey: string): AiServiceChoice {
  const [profiles, setProfiles] = useState<AiProfile[]>([])
  const [activeId, setActiveId] = useState('')
  const [profileId, setProfileId] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<'load' | 'save' | null>(null)
  const revision = useRef(0)
  const savingRef = useRef(false)
  const loadInFlightRef = useRef(0)
  const pendingReloadRef = useRef(false)
  const loadRef = useRef<() => Promise<void>>(async () => {})

  useEffect(() => {
    let disposed = false
    const load = async () => {
      // A save owns the field while it runs. Remember the request instead of dropping it,
      // so a profile change that raced the save is replayed once the save settles.
      if (savingRef.current) {
        pendingReloadRef.current = true
        return
      }
      loadInFlightRef.current += 1
      const current = ++revision.current
      try {
        const [state, selectedId] = await Promise.all([loadAiProfiles(), getSetting<string>(settingKey)])
        if (disposed || current !== revision.current) return
        setProfiles(state.profiles)
        setActiveId(state.activeId)
        setProfileId(String(selectedId || ''))
        setError(null)
      } catch {
        if (!disposed && current === revision.current) setError('load')
      } finally {
        loadInFlightRef.current -= 1
        if (!disposed && current === revision.current) setLoading(false)
      }
    }
    loadRef.current = load
    void load()
    window.addEventListener('ai-profiles-changed', load)
    window.addEventListener('focus', load)
    return () => {
      disposed = true
      window.removeEventListener('ai-profiles-changed', load)
      window.removeEventListener('focus', load)
    }
  }, [settingKey])

  const save = async (nextId: string) => {
    if (savingRef.current) return
    savingRef.current = true
    // A load already in flight will be discarded by the revision bump below; replay it once
    // after the save so a profile change that raced the save is not lost.
    if (loadInFlightRef.current > 0) pendingReloadRef.current = true
    revision.current += 1
    setSaving(true)
    try {
      await setSetting(settingKey, nextId)
      setProfileId(nextId)
      setError(null)
    } catch {
      setError('save')
    } finally {
      savingRef.current = false
      setSaving(false)
      if (pendingReloadRef.current) {
        pendingReloadRef.current = false
        void loadRef.current()
      }
    }
  }

  const reload = useCallback(() => { void loadRef.current() }, [])

  const selected = profiles.find((profile) => profile.id === profileId)
  return {
    profiles,
    active: resolveActiveProfile(profiles, activeId),
    profileId,
    removed: Boolean(profileId && !selected),
    incomplete: Boolean(selected && !isProfileComplete(selected)),
    loading,
    saving,
    error,
    save,
    reload,
  }
}
