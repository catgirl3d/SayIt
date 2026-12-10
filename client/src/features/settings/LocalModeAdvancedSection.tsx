// Secondary local-mode settings: compute backend, model residency, model storage location.

import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { ChevronDown, SlidersHorizontal } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Segmented } from '@/components/ui/segmented'
import { getSetting, setSetting } from '@/services/store'
import { getSelectedLocalModelId } from '@/services/localModelStatus'
import { loadGgufDiagnostics, type GgufDevice } from '@/services/localDiagnostics'
import { t } from '@/i18n'
import { useT } from '@/i18n/useT'
import { ModelsDirSection } from './ModelsDirSection'
import { formatGpuSummary, MODELS_DIR_CHANGED_EVENT, type ModelsDirInfo } from './localModeShared'

/** Shortens long filesystem paths to their trailing two segments for the collapsed summary line. */
function formatCompactModelsDir(path: string): string {
  const normalized = path.trim().replace(/[\\/]+$/, '')
  if (!normalized) return ''
  if (normalized.length <= 36) return normalized
  const parts = normalized.split(/[\\/]+/).filter(Boolean)
  if (parts.length <= 2) return normalized
  const sep = normalized.includes('\\') && !normalized.includes('/') ? '\\' : '/'
  return `…${sep}${parts.slice(-2).join(sep)}`
}

/** Secondary local-mode settings: compute backend, model residency,
 *  model storage location. Exported separately and placed by VoiceEnginePage after the
 *  "Recognition test" — choosing a model is the primary action; these are changed occasionally
 *  and should not come before the test entry point. Renders a prominent summary card with live
 *  current settings that expands on click. */
export function LocalModeAdvancedSection() {
  useT()
  const [expanded, setExpanded] = useState(false)
  const [accelerator, setAccelerator] = useState('auto')
  const [unloadIdleMinutes, setUnloadIdleMinutes] = useState(0)
  const [devices, setDevices] = useState<GgufDevice[]>([])
  const [currentBackend, setCurrentBackend] = useState<string | null>(null)
  const [dirInfo, setDirInfo] = useState<ModelsDirInfo | null>(null)
  // A load may already be in progress when this page opens (most commonly the background
  // warm-up at local-mode startup). The backend is not bound yet then, so showing "loading"
  // is more accurate than showing nothing.
  const [loadingModel, setLoadingModel] = useState<string | null>(null)
  const [diagnosticsState, setDiagnosticsState] = useState<'loading' | 'ready' | 'error'>('loading')
  // Switching the compute backend reloads the current model in place (a few seconds); disable the buttons meanwhile to prevent double clicks
  const [rebinding, setRebinding] = useState(false)

  /** Fetches the engine's live state once. Used on mount and after a backend switch, so these setState calls live in one place. */
  async function refreshDiagnostics() {
    try {
      const diag = await loadGgufDiagnostics()
      setDevices(diag.devices)
      setCurrentBackend(diag.current_backend)
      setLoadingModel(diag.loading_model)
      setDiagnosticsState('ready')
    } catch {
      setDiagnosticsState('error')
    }
  }

  async function refreshDirInfo() {
    try {
      setDirInfo(await invoke<ModelsDirInfo>('get_models_dir'))
    } catch {
      /* ignore */
    }
  }

  useEffect(() => {
    void (async () => {
      setAccelerator(await getSetting<string>('localAsr.accelerator'))
      setUnloadIdleMinutes(Number(await getSetting<number>('localAsr.unloadIdleMinutes')) || 0)
      await Promise.all([refreshDiagnostics(), refreshDirInfo()])
    })()
  }, [])

  const gpuDevices = devices.filter((d) => d.kind !== 'cpu')
  const hasGpu = gpuDevices.length > 0
  const gpuSummary = formatGpuSummary(devices)

  /** Switch the compute backend. The engine caches by (model, backend), so changing the backend
   *  requires reloading the model — re-preload the current model in place so the switch takes
   *  effect immediately instead of on the next dictation. Preloading reports an error when the
   *  model is not downloaded; ignore it (the model loads with the new setting after download). */
  async function handleSelectAccelerator(value: string) {
    if (rebinding) return
    setAccelerator(value)
    await setSetting('localAsr.accelerator', value)
    setRebinding(true)
    try {
      const modelId = await getSelectedLocalModelId()
      await invoke<string>('preload_local_model', { modelId, accelerator: value })
    } catch {
      /* ignore */
    } finally {
      await refreshDiagnostics()
      setRebinding(false)
    }
  }

  async function handleSelectUnloadIdle(value: number) {
    setUnloadIdleMinutes(value)
    try {
      await setSetting('localAsr.unloadIdleMinutes', value)
      await invoke('set_local_model_idle_unload', { idleMinutes: value })
    } catch {
      /* The persisted setting is read again after restart; a failed immediate update does not affect recognition */
    }
  }

  const backendSummary =
    accelerator === 'auto'
      ? diagnosticsState === 'ready'
        ? `${t('common.auto')} (${hasGpu ? 'GPU' : 'CPU'})`
        : t('common.auto')
      : accelerator.toUpperCase()

  const unloadSummary =
    unloadIdleMinutes === 0
      ? t('local.unload.never')
      : unloadIdleMinutes === 10
        ? t('local.unload.10m')
        : unloadIdleMinutes === 30
          ? t('local.unload.30m')
          : unloadIdleMinutes === 60
            ? t('local.unload.1h')
            : t('local.minutes', { count: unloadIdleMinutes })

  const storageSummary = dirInfo?.current
    ? formatCompactModelsDir(dirInfo.current)
    : t('local.advancedSummaryDefaultDir')

  const liveSummary = [backendSummary, unloadSummary, storageSummary].join(' · ')
  const fullSummaryTooltip = [backendSummary, unloadSummary, dirInfo?.current || storageSummary].join(' · ')

  const backendSectionBody = (
    <>
      <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <h2 id="accelerator-heading" className="text-sm font-semibold">
            {t('local.backendTitle')}
          </h2>
          <span
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-1 text-xs ${
              diagnosticsState === 'ready' && hasGpu
                ? 'border-success/30 bg-success/10 text-success-strong'
                : 'border-border bg-muted/40 text-muted-foreground'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${diagnosticsState === 'ready' && hasGpu ? 'bg-success' : 'bg-muted-foreground'}`}
              aria-hidden
            />
            {diagnosticsState === 'loading'
              ? t('local.backendChecking')
              : diagnosticsState === 'error'
                ? t('local.backendCheckFailed')
                : hasGpu
                  ? t('local.backendGpuReady')
                  : t('local.backendCpuOnly')}
          </span>
        </div>
        <Segmented
          labelledBy="accelerator-heading"
          value={accelerator}
          disabled={rebinding}
          options={[
            { value: 'auto', label: t('common.auto') },
            { value: 'gpu', label: 'GPU' },
            { value: 'cpu', label: 'CPU' },
          ]}
          onChange={(value) => void handleSelectAccelerator(value)}
          className="shrink-0 justify-end"
        />
      </div>
      {diagnosticsState === 'ready' && hasGpu && (
        <p className="mt-2 text-xs text-muted-foreground">
          {gpuSummary}
          {/* Say "loading" while loading: the backend is bound only while a model loads, so
              currentBackend is always empty during that time; this used to show nothing and
              look like a failed check. */}
          {loadingModel
            ? t('local.backendLoadingModel')
            : currentBackend
              ? t('local.backendCurrent', { backend: currentBackend.toUpperCase() })
              : ''}
        </p>
      )}
      <p className="mt-1.5 text-xs text-muted-foreground">
        {diagnosticsState === 'loading'
          ? t('local.backendHintLoading')
          : diagnosticsState === 'error'
            ? t('local.backendHintError')
            : hasGpu
              ? t('local.backendHintGpu')
              : t('local.backendHintCpu')}
      </p>
    </>
  )

  const unloadSectionBody = (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <h2 id="unload-idle-heading" className="text-sm font-semibold">
          {t('local.unloadTitle')}
        </h2>
        <p className="mt-1 text-xs text-muted-foreground">{t('local.unloadDesc')}</p>
        <p className="mt-2 text-xs text-muted-foreground">
          {unloadIdleMinutes === 0
            ? t('local.unloadNever')
            : t('local.unloadAfter', {
                duration:
                  unloadIdleMinutes === 60
                    ? t('local.unload.1h')
                    : t('local.minutes', { count: unloadIdleMinutes }),
              })}
        </p>
      </div>
      <Segmented
        labelledBy="unload-idle-heading"
        value={unloadIdleMinutes}
        options={[
          { value: 0, label: t('local.unload.never') },
          { value: 10, label: t('local.unload.10m') },
          { value: 30, label: t('local.unload.30m') },
          { value: 60, label: t('local.unload.1h') },
        ]}
        onChange={(value) => void handleSelectUnloadIdle(value)}
        className="shrink-0 justify-end"
      />
    </div>
  )

  return (
    <Card className="overflow-hidden">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls="local-engine-storage-details"
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center gap-3.5 px-6 py-4 text-left transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground">
          <SlidersHorizontal className="h-4 w-4" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-foreground">
            {t('local.advancedCardTitle')}
          </span>
          <span
            className="mt-0.5 block truncate text-xs text-muted-foreground"
            title={fullSummaryTooltip}
          >
            {liveSummary}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2 text-xs font-medium text-muted-foreground">
          <span className="hidden sm:inline">{t('local.advancedConfigure')}</span>
          <ChevronDown
            className={`h-4 w-4 transition-transform ${expanded ? 'rotate-180' : ''}`}
            aria-hidden
          />
        </span>
      </button>

      {expanded && (
        <div id="local-engine-storage-details" className="divide-y divide-border border-t border-border">
          <div className="p-6">{backendSectionBody}</div>
          <div className="p-6">{unloadSectionBody}</div>
          <ModelsDirSection
            info={dirInfo}
            onReload={refreshDirInfo}
            onChanged={() => window.dispatchEvent(new Event(MODELS_DIR_CHANGED_EVENT))}
          />
        </div>
      )}
    </Card>
  )
}
