// Remote model catalog for the AI provider editor.
//
// The model field is only plain text without a catalog, and the previous design required an
// explicit "Load models" press before the list appeared. The list endpoint is free (unlike a
// chat completion), so the editor loads it on its own: immediately when it opens with usable
// credentials, and after a short pause once the key, endpoint, or provider changes.
//
// Loading is deliberately not part of the editor's busy state. A slow or stalled /models
// request must never freeze Save, Test connection, or the close button. Failures live in this
// hook's own state and never touch the editor's notice slot, which the connection test and
// validation messages own.
//
// Every configuration change starts a new generation. A response from an older generation is
// dropped before it can replace the list, stop a newer spinner, or enter the cache.

import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { describeProviderError } from '@/lib/errorMessages'
import { t } from '@/i18n'
import {
  checkApiUrl,
  effectiveApiUrl,
  findProvider,
  normalizeRemoteModels,
  type RemoteModel,
} from '@/services/settings/aiProviderCatalog'

/** Pause between a key or endpoint edit and the request, so typing does not fire one per character. */
export const MODEL_FETCH_DEBOUNCE_MS = 600

export type ModelCatalogStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface ModelCatalogTarget {
  provider: string
  /** URL exactly as the editor holds it; optional endpoints are resolved inside the hook. */
  apiUrl: string
  apiKey: string
}

export interface RemoteModelCatalog {
  models: RemoteModel[]
  status: ModelCatalogStatus
  /** Friendly text of the last failed load; null when the catalog is fine. */
  error: string | null
  /** Why the catalog cannot load yet, so the empty panel can explain what is missing. */
  blocked: 'key' | 'url' | null
  /** Whether refresh and retry have a usable endpoint and credentials right now. */
  canLoad: boolean
  /** Loads now, bypassing the cache and any pending debounce. */
  reload: () => void
}

interface FetchModelsResult {
  ok: boolean
  models: RemoteModel[]
  message: string
}

interface CatalogSnapshot {
  /** Configuration the snapshot belongs to; a mismatch means the list must not be shown. */
  key: string
  models: RemoteModel[]
  status: ModelCatalogStatus
  error: string | null
}

const EMPTY_SNAPSHOT: CatalogSnapshot = { key: '', models: [], status: 'idle', error: null }

/**
 * Successful catalogs keyed by provider + resolved endpoint + trimmed key. The cache keeps a
 * bounded number of entries: partially typed credentials can produce successful lookups too,
 * and a session should not grow them without limit. Keys stay in memory only.
 */
const CACHE_LIMIT = 20
const catalogCache = new Map<string, RemoteModel[]>()

function cacheKeyOf(provider: string, url: string, key: string): string {
  return JSON.stringify([provider, url, key])
}

function readCached(key: string): RemoteModel[] | undefined {
  const cached = catalogCache.get(key)
  if (!cached) return undefined
  // Refresh the insertion order so the least recently used entry is evicted first.
  catalogCache.delete(key)
  catalogCache.set(key, cached)
  return cached
}

function writeCached(key: string, models: RemoteModel[]) {
  catalogCache.delete(key)
  catalogCache.set(key, models)
  while (catalogCache.size > CACHE_LIMIT) {
    const oldest = catalogCache.keys().next().value
    if (oldest === undefined) break
    catalogCache.delete(oldest)
  }
}

/** Test helper: cached catalogs must not leak between test cases. */
export function resetModelCatalogCache() {
  catalogCache.clear()
}

interface ResolvedCatalogTarget {
  provider: string
  /** Endpoint after provider defaults are applied. */
  url: string
  /** Trimmed key; the same value used in the request and the cache key. */
  key: string
  blocked: 'key' | 'url' | null
  canLoad: boolean
  configurationKey: string
}

/**
 * Single source of truth for target validity, endpoint resolution, and the cache key. The hook
 * body and manual reload must agree on all three, so they share this helper instead of repeating
 * the checks.
 */
function resolveCatalogTarget(target: ModelCatalogTarget | null): ResolvedCatalogTarget {
  if (!target) {
    return { provider: '', url: '', key: '', blocked: null, canLoad: false, configurationKey: '' }
  }
  const url = effectiveApiUrl(target.provider, target.apiUrl)
  const key = target.apiKey.trim()
  const keyless = findProvider(target.provider).keyless === true
  const blocked: 'key' | 'url' | null = !url.trim() || checkApiUrl(url) !== ''
    ? 'url'
    : !keyless && !key
      ? 'key'
      : null
  return {
    provider: target.provider,
    url,
    key,
    blocked,
    canLoad: blocked === null,
    configurationKey: cacheKeyOf(target.provider, url, key),
  }
}

export function useRemoteModelCatalog(target: ModelCatalogTarget | null): RemoteModelCatalog {
  const [snapshot, setSnapshot] = useState<CatalogSnapshot>(EMPTY_SNAPSHOT)
  const generation = useRef(0)
  const timer = useRef<number | null>(null)
  /** Configuration the last effect handled; null means the editor is closed. */
  const appliedKey = useRef<string | null>(null)
  const targetRef = useRef(target)
  targetRef.current = target

  const resolved = resolveCatalogTarget(target)
  const { provider, url: resolvedUrl, key, blocked, canLoad, configurationKey } = resolved
  const active = target !== null

  const cancelTimer = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }, [])

  const startLoad = useCallback((
    configKey: string,
    provider: string,
    url: string,
    apiKey: string,
    keepModels: boolean,
  ) => {
    const requestId = ++generation.current
    setSnapshot((prev) => ({
      key: configKey,
      models: keepModels && prev.key === configKey ? prev.models : [],
      status: 'loading',
      error: null,
    }))
    /** Ends the load with an error, keeping a visible list during a failed refresh. */
    const fail = (message: string) => {
      // A failed refresh must not leave the previous success in the cache: reopening should
      // retry instead of silently presenting an older list as current.
      catalogCache.delete(configKey)
      setSnapshot((prev) => ({
        key: configKey,
        models: keepModels && prev.key === configKey ? prev.models : [],
        status: 'error',
        error: message,
      }))
    }
    void (async () => {
      try {
        const result = await invoke<FetchModelsResult>('list_remote_models', {
          config: { provider, api_url: url, api_key: apiKey, model: '' },
        })
        if (requestId !== generation.current) return
        if (!result.ok) {
          const friendly = describeProviderError(result.message)
          fail(friendly.message)
          return
        }
        const models = Array.isArray(result.models) ? normalizeRemoteModels(result.models) : []
        if (models.length === 0) {
          // An empty catalog is not a usable selector, and it must not be cached as success.
          fail(t('ai.msg.noModels'))
          return
        }
        writeCached(configKey, models)
        setSnapshot({ key: configKey, models, status: 'ready', error: null })
      } catch (error) {
        if (requestId !== generation.current) return
        const friendly = describeProviderError(error)
        fail(friendly.message)
      }
    })()
  }, [])

  useEffect(() => {
    if (!active) {
      appliedKey.current = null
      cancelTimer()
      generation.current += 1
      setSnapshot(EMPTY_SNAPSHOT)
      return
    }
    if (configurationKey === appliedKey.current) return

    const opened = appliedKey.current === null
    appliedKey.current = configurationKey
    cancelTimer()
    // Invalidate immediately, not when the debounced request starts: otherwise an answer for
    // the previous key would be accepted during the pause.
    generation.current += 1
    if (!canLoad) {
      setSnapshot(EMPTY_SNAPSHOT)
      return
    }

    const cached = readCached(configurationKey)
    if (cached) {
      setSnapshot({ key: configurationKey, models: cached, status: 'ready', error: null })
      return
    }

    // A configuration change must not leave the previous endpoint's list on screen, even for
    // the length of the debounce; the spinner starts right away.
    setSnapshot({ key: configurationKey, models: [], status: 'loading', error: null })

    const request = () => {
      timer.current = null
      // Use the configuration captured when the effect ran, never the mutable ref: a render
      // that already moved to another key must not send its credentials under the old cache key.
      startLoad(configurationKey, provider, resolvedUrl, key, false)
    }
    if (opened) request()
    else timer.current = window.setTimeout(request, MODEL_FETCH_DEBOUNCE_MS)
  }, [active, configurationKey, canLoad, provider, resolvedUrl, key, cancelTimer, startLoad])

  useEffect(() => () => {
    cancelTimer()
    // A late answer from an unmounted editor must not repopulate the cache. Reset the applied key
    // too, so a StrictMode remount starts a fresh request instead of waiting forever.
    generation.current += 1
    appliedKey.current = null
  }, [cancelTimer])

  const reload = useCallback(() => {
    const current = targetRef.current
    if (!current) return
    const resolvedCurrent = resolveCatalogTarget(current)
    if (!resolvedCurrent.canLoad) return

    cancelTimer()
    appliedKey.current = resolvedCurrent.configurationKey
    generation.current += 1
    startLoad(
      resolvedCurrent.configurationKey,
      resolvedCurrent.provider,
      resolvedCurrent.url,
      resolvedCurrent.key,
      true,
    )
  }, [cancelTimer, startLoad])

  // A snapshot for another configuration is never displayed, even in the render before the
  // effect above runs after a key or endpoint edit.
  const visible = snapshot.key === configurationKey ? snapshot : EMPTY_SNAPSHOT
  return {
    models: visible.models,
    status: visible.status,
    error: visible.error,
    blocked,
    canLoad,
    reload,
  }
}
