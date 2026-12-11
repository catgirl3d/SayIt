// Local mode settings panel — model management

import { useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import {
  FolderOpen,
  Copy,
  Check,
  CheckCircle2,
  ChevronDown,
  HardDrive,
  Loader2,
  Info,
  Download,
  Trash2,
  Crown,
  Mic,
  Cpu,
  SlidersHorizontal,
  AlertCircle,
  Sparkles,
} from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { Feedback } from '@/components/ui/feedback'
import { Segmented } from '@/components/ui/segmented'
import { Select } from '@/components/ui/select'
import { Modal } from '@/components/ui/modal'
import { getSetting, setSetting } from '@/services/store'
import { getSelectedLocalModelId } from '@/services/localModelStatus'
import { loadGgufDiagnostics, type GgufDevice } from '@/services/localDiagnostics'
import { refreshModeStatus } from '@/stores/modeStatus'
import { reconnectProvider } from '@/services/recorder'
import { describeDownloadError } from '@/lib/errorMessages'
import { modelSupportsSpeechLanguage, resolveBadgeLanguage } from '@/lib/asrModels'
import { getLocale, t } from '@/i18n'
import { useT } from '@/i18n/useT'
import type { SpeechInputLanguage } from '@/services/speechInputLanguage'
import { LANGUAGE_LABELS } from '@/components/SpeechLanguageSelect'
import { localModelDisplayDescription, localModelDisplayName } from '@/i18n/displayNames'
import { ModelLanguageBadge } from './ModelLanguageBadge'
import { type ModelFilterTab } from './modelFilter'
import {
  buildModelFamilyGroups,
  isModelRecommendedForLanguage,
  isNewModel,
  resolveActiveVariant,
} from './modelFamilies'
import { ModelFilterBar, ModelFilterEmptyState } from './ModelFilterBar'

/** Window event for a model storage location change: after the directory is changed in the
 *  secondary settings card (LocalModeAdvancedSection), tell the model list card to refresh its
 *  downloaded state — the two cards hold their own state and are not in the same component tree. */
const MODELS_DIR_CHANGED_EVENT = 'sayit:models-dir-changed'

function formatList(items: string[]): string {
  return items.join(t('common.listSeparator'))
}

/**
 * Names the GPUs among the local engine's devices for the hardware hints in local mode: CPU entries are
 * skipped, `(R)` / `(TM)` marks are dropped from names, and VRAM is appended when the engine reports it.
 * Empty when there is no GPU.
 */
function formatGpuSummary(devices: GgufDevice[]): string {
  return formatList(
    devices
      .filter((d) => d.kind !== 'cpu')
      .map((d) => `${d.name.replace(/\((R|TM)\)/gi, '')}${d.memory_mb > 0 ? t('local.vram', { gb: (d.memory_mb / 1024).toFixed(0) }) : ''}`),
  )
}

interface ModelFile {
  name: string
  url: string
  size_bytes: number
  sha256: string | null
}

interface DownloadSource {
  source: string
  files: ModelFile[]
}

interface ModelInfo {
  id: string
  name: string
  description: string
  model_type: string
  total_size_bytes: number
  languages: string[]
  sources: DownloadSource[]
  speed?: number
  accuracy?: number
  memory_mb?: number
  languages_label?: string
  quant?: string
}

interface LocalModelInfo {
  id: string
  name: string
  model_type: string
  total_size_bytes: number
  path: string
  complete: boolean
}

interface DownloadProgress {
  model_id: string
  file_name: string
  downloaded_bytes: number
  total_bytes: number
  percent: number
  file_index: number
  file_count: number
  status: string
  error: string | null
}

interface ModelsDirInfo {
  current: string
  default_dir: string
  is_custom: boolean
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(0)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
}

/** Resident memory display: 350 → "~350 MB", 1400 → "~1.4 GB".
 *  Always base-1024 and always "GB/MB" — the same page used to mix /1000 ("~1.4G"),
 *  /1024³ ("1.4 GB") and /1024 ("8 GB") conventions, so users could not compare side by side. */
function formatMemory(mb: number): string {
  if (mb < 1024) return `~${mb} MB`
  return `~${(mb / 1024).toFixed(1)} GB`
}

/** Download source display name. The same source used to be labeled "HF Mirror (China
 *  recommended)" on model cards and "HF Mirror (China)" in the offline guide; centralize it here. */
function sourceLabel(source: string): string {
  return source === 'HuggingFace Mirror' ? t('local.source.mirror') : source
}

/** Speed/accuracy rating: a thin bar on a 10-point scale (no numbers), on the same row as the specs */
function MiniRating({ label, value }: { label: string; value: number }) {
  const pct = Math.max(0, Math.min(100, (value / 10) * 100))
  return (
    <span className="inline-flex items-center gap-1.5">
      <span>{label}</span>
      <span className="h-1.5 w-14 overflow-hidden rounded-full bg-muted">
        <span className="block h-full rounded-full bg-foreground/60" style={{ width: `${pct}%` }} />
      </span>
    </span>
  )
}

function CopyLink({ url, label }: { url: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="rounded-md bg-muted/30 px-3 py-2">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{label}</span>
        {/* Icon-only buttons must carry their own aria-label: the Tooltip only responds to mouse hover, so keyboard and screen-reader users never get it */}
        <Tooltip content={copied ? t('record.copied') : t('common.copyLink')}>
          <button
            type="button"
            aria-label={copied ? t('common.copiedLink', { label }) : t('common.copyLinkAria', { label })}
            onClick={() => {
              void navigator.clipboard.writeText(url)
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            }}
            className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-success-strong" aria-hidden />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden />
            )}
          </button>
        </Tooltip>
      </div>
      <code className="mt-1 block select-all break-all text-[11px] leading-relaxed text-muted-foreground">{url}</code>
    </div>
  )
}

function OfflineGuideDialog({ models, onClose }: { models: ModelInfo[]; onClose: () => void }) {
  const [selectedSource, setSelectedSource] = useState(0)

  // Collect all source names
  const sourceNames = models[0]?.sources.map((s) => s.source) || []

  return (
    <Modal title={t('local.offlineGuideTitle')} onClose={onClose} showCloseButton panelClassName="w-[640px]">
      <>
        {/* Steps */}
        <div className="mt-3 space-y-1 text-xs text-muted-foreground">
          <p>{t('local.offlineStep1')}</p>
          <p>{t('local.offlineStep2')}</p>
          <p>{t('local.offlineStep3')}</p>
        </div>

        {/* Source switcher */}
        <div
          role="radiogroup"
          aria-label={t('local.downloadSourceAria')}
          className="mt-4 flex gap-1 rounded-lg border border-border p-0.5"
        >
          {sourceNames.map((name, i) => (
            <button
              key={name}
              type="button"
              role="radio"
              aria-checked={selectedSource === i}
              onClick={() => setSelectedSource(i)}
              className={`flex-1 rounded-md px-2 py-1.5 text-xs transition-colors ${
                selectedSource === i
                  ? 'bg-accent font-medium text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {sourceLabel(name)}
            </button>
          ))}
        </div>

        {/* Model file links */}
        <div className="mt-4 space-y-4">
          {models.map((model) => {
            const modelName = localModelDisplayName(model)
            // When a model lacks the source matching the current tab, fall back to its first
            // source (defensive; normally impossible because catalog tests guarantee every model
            // offers the same source set)
            const source = model.sources[selectedSource] ?? model.sources[0]
            if (!source) return null
            return (
              <div key={model.id}>
                <div className="mb-2 flex items-center gap-2">
                  <span className="text-sm font-medium">{modelName}</span>
                  <code className="rounded bg-muted/50 px-1.5 py-0.5 text-xs text-muted-foreground">{model.id}/</code>
                  <Tooltip content={t('local.openModelFolder')}>
                    <button
                      type="button"
                      aria-label={t('local.openModelFolderAria', { name: modelName })}
                      onClick={() => void invoke<string>('open_model_folder', { modelId: model.id })}
                      className="rounded p-1 text-muted-foreground transition-colors hover:text-foreground"
                    >
                      <FolderOpen className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  </Tooltip>
                </div>
                <div className="space-y-1.5">
                  {source.files.map((file) => <CopyLink key={file.name} url={file.url} label={file.name} />)}
                </div>
              </div>
            )
          })}
        </div>
      </>
    </Modal>
  )
}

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

/** Model storage location: view / change / restore default. On change, downloaded models can optionally be migrated along. */
function ModelsDirSection({
  info,
  onReload,
  onChanged,
  embedded = false,
}: {
  info: ModelsDirInfo | null
  onReload: () => Promise<void>
  onChanged: () => void
  embedded?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Pending directory change: null = none; dir=null means restore the default.
  const [pending, setPending] = useState<{ dir: string | null } | null>(null)

  async function pickDir() {
    setError('')
    try {
      const selected = await open({ directory: true, multiple: false, title: t('local.pickDirTitle') })
      if (typeof selected !== 'string') return // Cancelled
      if (info && selected === info.current) return // Unchanged
      setPending({ dir: selected })
    } catch (err) {
      setError(String(err))
    }
  }

  function requestResetDefault() {
    if (!info || !info.is_custom) return
    setPending({ dir: null })
  }

  async function applyChange() {
    if (!pending) return
    setBusy(true)
    setError('')
    try {
      // Always migrate downloaded models to the new directory automatically
      await invoke<string>('set_models_dir', { dir: pending.dir, moveExisting: true })
      setPending(null)
      await onReload()
      onChanged() // Path changed; refresh the downloaded model list
    } catch (err) {
      setError(String(err))
    } finally {
      setBusy(false)
    }
  }

  const body = (
    <>
      <div className="mb-2 flex items-center gap-2">
        <HardDrive className="h-4 w-4 text-muted-foreground" />
        <h2 className={embedded ? 'text-sm font-semibold' : 'text-base font-semibold'}>{t('local.storageTitle')}</h2>
        <Tooltip variant="light" content={t('local.storageHelp')}>
          <Info className="h-3.5 w-3.5 cursor-help text-muted-foreground/50 transition-colors hover:text-muted-foreground" />
        </Tooltip>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-[12rem] flex-1 items-center gap-1.5 rounded-md bg-muted/30 px-3 py-2">
          <code className="min-w-0 flex-1 select-all truncate text-xs text-muted-foreground" title={info?.current}>
            {info?.current || t('common.loading')}
          </code>
          {info?.is_custom && (
            <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
              {t('local.storageCustom')}
            </span>
          )}
          <Tooltip content={t('local.openDir')}>
            <button
              type="button"
              aria-label={t('local.openDirAria')}
              onClick={() => void invoke<string>('open_models_folder')}
              className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <FolderOpen className="h-3.5 w-3.5" aria-hidden />
            </button>
          </Tooltip>
        </div>
        <Button size="sm" variant="outline" onClick={() => void pickDir()} disabled={busy}>
          {t('local.changeLocation')}
        </Button>
        {info?.is_custom && (
          <Button size="sm" variant="ghost" onClick={requestResetDefault} disabled={busy}>
            {t('local.restoreDefault')}
          </Button>
        )}
      </div>

      {error && <Feedback className="mt-3" tone="error" message={t('local.dirOpFailed')} detail={error} />}
    </>
  )

  const modal = pending && (
    <Modal
      title={pending.dir === null ? t('local.restoreDefaultTitle') : t('local.changeLocationTitle')}
      onClose={() => setPending(null)}
      locked={busy}
      panelClassName="w-[420px]"
    >
      <>
        <p className="mt-2 break-all text-sm text-muted-foreground">
          {t('local.newLocation', {
            dir: pending.dir === null ? info?.default_dir || t('local.defaultDir') : pending.dir,
          })}
        </p>
        <p className="mt-3 text-xs text-muted-foreground">{t('local.migrateNote')}</p>
        <div className="mt-5 flex justify-end gap-2">
          <Button size="sm" variant="outline" onClick={() => setPending(null)} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button size="sm" onClick={() => void applyChange()} disabled={busy}>
            {busy ? (
              <>
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden />
                {t('common.processing')}
              </>
            ) : (
              t('common.confirm')
            )}
          </Button>
        </div>
      </>
    </Modal>
  )

  if (embedded) {
    return (
      <div className="p-6">
        {body}
        {modal}
      </div>
    )
  }

  return (
    <Card>
      <CardContent className="p-6">{body}</CardContent>
      {modal}
    </Card>
  )
}

interface Props {
  speechLanguage: SpeechInputLanguage
}

export default function LocalModeSection({ speechLanguage }: Props) {
  useT()
  const [availableModels, setAvailableModels] = useState<ModelInfo[]>([])
  const [downloadedModels, setDownloadedModels] = useState<LocalModelInfo[]>([])
  const [selectedModelId, setSelectedModelId] = useState('')
  const [downloadSource, setDownloadSource] = useState('HuggingFace')
  const [preloadingModelId, setPreloadingModelId] = useState('')
  const [downloading, setDownloading] = useState<Record<string, DownloadProgress>>({})
  const [selectedVariantByFamily, setSelectedVariantByFamily] = useState<Record<string, string>>({})
  const [otherLanguagesOpen, setOtherLanguagesOpen] = useState(false)
  const [modelFilterTab, setModelFilterTab] = useState<ModelFilterTab>('all')
  const [searchQuery, setSearchQuery] = useState('')
  // Loading state for the model catalog. loadData's catch used to be empty, so when
  // list_available_models failed the page was left with just the title, the download source
  // row and blank space below, looking like "local mode is broken".
  const [listState, setListState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [listError, setListError] = useState('')
  // The offline download guide toggle lives at this level: a failed download must be able to send the user straight into it
  const [offlineGuideOpen, setOfflineGuideOpen] = useState(false)
  // Detected GPU summary. When choosing a model, the most useful thing to know is "what this
  // machine can handle", but this information used to appear only in "Compute backend" after two cards.
  const [gpuSummary, setGpuSummary] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const selectedModelIdRef = useRef(selectedModelId)
  const modelIntentGenerationRef = useRef(0)
  const lifecycleGenerationRef = useRef(0)

  function isCurrentModelIntent(generation: number, modelId: string): boolean {
    return mountedRef.current && modelIntentGenerationRef.current === generation && selectedModelIdRef.current === modelId
  }

  async function activateSelectedModel(modelId: string, generation: number): Promise<boolean> {
    if (!isCurrentModelIntent(generation, modelId)) return false
    await setSetting('localAsr.modelId', modelId)
    if (!isCurrentModelIntent(generation, modelId)) return false
    void refreshModeStatus() // Synchronize the sidebar engine indicator.

    try {
      const accelerator = await getSetting<string>('localAsr.accelerator')
      if (!isCurrentModelIntent(generation, modelId)) return false
      await invoke<string>('preload_local_model', { modelId, accelerator })
    } catch {
      // A preload failure is reported by readiness checks and transcription.
    }

    if (!isCurrentModelIntent(generation, modelId)) return false
    reconnectProvider()
    return true
  }

  useEffect(() => {
    mountedRef.current = true
    const lifecycleGeneration = ++lifecycleGenerationRef.current
    void loadData(lifecycleGeneration)
    const unlisten = listen<DownloadProgress>('model-download-progress', (event) => {
      const p = event.payload
      setDownloading((prev) => ({ ...prev, [p.model_id]: p }))
      if (p.status === 'completed' || p.status === 'failed') {
        void refreshDownloaded()
      }
    })
    // Refresh the downloaded list after the model storage location (in the secondary settings card) changes
    const onDirChanged = () => {
      void refreshDownloaded()
    }
    window.addEventListener(MODELS_DIR_CHANGED_EVENT, onDirChanged)
    return () => {
      mountedRef.current = false
      modelIntentGenerationRef.current += 1
      void unlisten.then((fn) => fn())
      window.removeEventListener(MODELS_DIR_CHANGED_EVENT, onDirChanged)
    }
  }, [])

  async function loadData(lifecycleGeneration = lifecycleGenerationRef.current) {
    const isActive = () => mountedRef.current && lifecycleGenerationRef.current === lifecycleGeneration
    const hydrationIntentGeneration = modelIntentGenerationRef.current
    try {
      const [a, downloaded] = await Promise.all([
        invoke<ModelInfo[]>('list_available_models'),
        invoke<LocalModelInfo[]>('list_downloaded_models'),
      ])
      if (!isActive()) return
      setAvailableModels(a)
      setDownloadedModels(downloaded)
      setListState('ready')
      setListError('')
    } catch (err) {
      if (!isActive()) return
      setListState('error')
      setListError(String(err))
    }

    // GPU summary: one line of hardware context above the model list. A failure just hides it; choosing a model does not depend on it.
    try {
      const diag = await loadGgufDiagnostics()
      if (!isActive()) return
      setGpuSummary(formatGpuSummary(diag.devices))
    } catch {
      if (!isActive()) return
      setGpuSummary(null)
    }

    const selected = await getSelectedLocalModelId()
    if (isActive() && modelIntentGenerationRef.current === hydrationIntentGeneration && selectedModelIdRef.current === '') {
      selectedModelIdRef.current = selected
      setSelectedModelId(selected)
    }
    const persistedSource = await getSetting<string>('localAsr.downloadSource')
    if (isActive()) setDownloadSource(persistedSource)
  }

  async function refreshDownloaded() {
    try {
      const downloaded = await invoke<LocalModelInfo[]>('list_downloaded_models')
      if (!mountedRef.current) return
      setDownloadedModels(downloaded)
    } catch {
      /* ignore */
    }
  }

  async function handleDownload(modelId: string) {
    const generation = ++modelIntentGenerationRef.current
    // A new model intent invalidates any pending preload indicator. The old
    // operation may still finish, but its generation no longer owns cleanup.
    setPreloadingModelId('')
    try {
      await invoke('download_model', { modelId, source: downloadSource })
      if (!mountedRef.current || modelIntentGenerationRef.current !== generation) return
      // Select and preload automatically after download completes
      selectedModelIdRef.current = modelId
      setSelectedModelId(modelId)
      if (!isCurrentModelIntent(generation, modelId)) return
      setPreloadingModelId(modelId)
      await activateSelectedModel(modelId, generation)
    } catch (err) {
      if (!mountedRef.current) return
      setDownloading((prev) => ({
        ...prev,
        [modelId]: {
          ...prev[modelId],
          model_id: modelId,
          file_name: '',
          downloaded_bytes: 0,
          total_bytes: 0,
          percent: 0,
          status: 'failed',
          error: String(err),
        },
      }))
    } finally {
      if (mountedRef.current && modelIntentGenerationRef.current === generation) {
        setPreloadingModelId('')
      }
    }
  }

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  async function handleDelete(modelId: string) {
    const invalidatesSelection = selectedModelIdRef.current === modelId
    if (invalidatesSelection) {
      modelIntentGenerationRef.current += 1
      setPreloadingModelId('')
    }
    const deleteGeneration = modelIntentGenerationRef.current
    setConfirmDeleteId(null)
    try {
      await invoke('delete_model', { modelId })
      if (!mountedRef.current) return
      await refreshDownloaded()
      if (!mountedRef.current) return
      setDownloading((prev) => {
        const next = { ...prev }
        delete next[modelId]
        return next
      })
      // The deleted model may be the selected one → readiness changed; notify the badge and sidebar indicator
      void refreshModeStatus()
      // Also make the provider re-evaluate: otherwise it keeps a cached "ready" state and can start recording after the model is deleted
      if (mountedRef.current && (!invalidatesSelection || modelIntentGenerationRef.current === deleteGeneration)) {
        reconnectProvider()
      }
    } catch {
      /* ignore */
    }
  }

  /** Switch to another download source and retry immediately. This is the most common next step after a failed download. */
  async function retryWithOtherSource(modelId: string) {
    const options = availableModels[0]?.sources.map((s) => s.source) ?? []
    const next = options.find((s) => s !== downloadSource) ?? downloadSource
    setDownloadSource(next)
    await setSetting('localAsr.downloadSource', next)
    setDownloading((prev) => {
      const rest = { ...prev }
      delete rest[modelId]
      return rest
    })
    await handleDownload(modelId)
  }

  async function handleSelectModel(modelId: string) {
    if (preloadingModelId) return // Prevent duplicate triggers while switching/loading
    const generation = ++modelIntentGenerationRef.current
    selectedModelIdRef.current = modelId
    setSelectedModelId(modelId)
    setPreloadingModelId(modelId)
    let activated = false
    try {
      activated = await activateSelectedModel(modelId, generation)
    } catch {
      /* Missing downloads and load failures are reported by readiness checks and transcription; do not interrupt selection here */
    } finally {
      if (mountedRef.current && modelIntentGenerationRef.current === generation) {
        setPreloadingModelId('')
        // Keep the reconnect fallback for selection persistence failures. Successful activation
        // reconnects in activateSelectedModel after preload so the engine load is serialized.
        if (!activated && isCurrentModelIntent(generation, modelId)) reconnectProvider()
      }
    }
  }

  const downloadedIds = useMemo(
    () => new Set(downloadedModels.filter((m) => m.complete).map((m) => m.id)),
    [downloadedModels],
  )
  const selectedModel = availableModels.find((m) => m.id === selectedModelId)
  const preloadingModel = availableModels.find((m) => m.id === preloadingModelId)
  const preloadingModelName = preloadingModel ? localModelDisplayName(preloadingModel) : preloadingModelId
  const confirmDeleteModel = availableModels.find((m) => m.id === confirmDeleteId)
  const confirmDeleteModelName = confirmDeleteModel ? localModelDisplayName(confirmDeleteModel) : (confirmDeleteId ?? '')
  const currentLocale = getLocale()
  const badgeLanguage = resolveBadgeLanguage(speechLanguage, currentLocale)
  const downloadedCount = availableModels.filter((m) => downloadedIds.has(m.id)).length

  const activeDownloadIds = useMemo(
    () =>
      new Set(
        Object.values(downloading)
          .filter((item) => item.status === 'downloading' || item.status === 'failed')
          .map((item) => item.model_id),
      ),
    [downloading],
  )

  const familyGroups = useMemo(
    () =>
      buildModelFamilyGroups({
        models: availableModels,
        downloadedIds,
        filterTab: modelFilterTab,
        searchQuery,
        badgeLanguage,
        locale: currentLocale,
      }),
    [availableModels, downloadedIds, modelFilterTab, searchQuery, badgeLanguage, currentLocale],
  )

  const supportedGroups = useMemo(
    () => familyGroups.filter((group) => group.supportsBadgeLanguage),
    [familyGroups],
  )

  const otherLanguageGroups = useMemo(
    () => familyGroups.filter((group) => !group.supportsBadgeLanguage),
    [familyGroups],
  )

  const hasSelectedOrDownloadingInOther = useMemo(
    () =>
      otherLanguageGroups.some((group) =>
        group.variants.some(
          (variant) => variant.model.id === selectedModelId || activeDownloadIds.has(variant.model.id),
        ),
      ),
    [otherLanguageGroups, selectedModelId, activeDownloadIds],
  )

  const activeLanguageDisplayName = t(LANGUAGE_LABELS[badgeLanguage])

  const modelSections = useMemo(
    () => [
      ...(supportedGroups.length > 0 ? [{ id: 'supported' as const, groups: supportedGroups }] : []),
      ...(otherLanguageGroups.length > 0 ? [{ id: 'other' as const, groups: otherLanguageGroups }] : []),
    ],
    [supportedGroups, otherLanguageGroups],
  )

  // Download source buttons are generated from the catalog so they match the backend's sources
  // one-to-one (catalog tests guarantee every model has the same source set, so the first model's suffice)
  const sourceOptions = availableModels[0]?.sources.map((s) => s.source) ?? []
  // When a stale stored value (e.g. the retired ModelScope) matches no source, the actual
  // download falls back to the first source; mirror that behavior in the UI
  const effectiveSource = sourceOptions.includes(downloadSource) ? downloadSource : (sourceOptions[0] ?? downloadSource)

  return (
    <>
      <Card>
        <CardContent className="p-6">
          <div className="mb-4 flex items-center justify-between gap-3">
            <h2 className="text-lg font-semibold">{t('local.modelTitle')}</h2>
            <Tooltip content={t('local.openModelDir')}>
              <button
                type="button"
                aria-label={t('local.openModelDir')}
                onClick={() => void invoke<string>('open_models_folder')}
                className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <FolderOpen className="h-3.5 w-3.5" aria-hidden />
              </button>
            </Tooltip>
          </div>

          {/* Status info bar: Current Model & Hardware Acceleration */}
          <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
            {/* Card 1: Selected Model */}
            <div className="flex items-center gap-3 rounded-lg border border-border/70 bg-muted/30 p-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Mic className="h-4 w-4" aria-hidden />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">{t('local.currentModelLabel')}</span>
                  {selectedModelId &&
                    (downloadedIds.has(selectedModelId) ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-1.5 py-0.5 text-[10px] font-medium text-success-strong">
                        <Check className="h-2.5 w-2.5" />
                        {t('local.modelReady')}
                      </span>
                    ) : (
                      <span className="inline-flex items-center rounded-full bg-warning/10 px-1.5 py-0.5 text-[10px] font-medium text-warning-strong">
                        {t('local.modelNotDownloaded')}
                      </span>
                    ))}
                </div>
                <p className="truncate text-sm font-semibold text-foreground">
                  {selectedModel ? localModelDisplayName(selectedModel) : selectedModelId || '—'}
                </p>
              </div>
            </div>

            {/* Card 2: Hardware Acceleration / GPU */}
            {gpuSummary !== null && (
              <div className="flex items-center gap-3 rounded-lg border border-border/70 bg-muted/30 p-3">
                <div
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${gpuSummary ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' : 'bg-muted text-muted-foreground'}`}
                >
                  <Cpu className="h-4 w-4" aria-hidden />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">{t('local.hardwareAccel')}</span>
                    <span
                      className={`inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium ${gpuSummary ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' : 'bg-muted text-muted-foreground'}`}
                    >
                      {gpuSummary ? 'GPU' : 'CPU'}
                    </span>
                  </div>
                  <Tooltip content={gpuSummary ? t('local.gpuHint') : t('local.cpuHint')}>
                    <p className="truncate text-sm font-semibold text-foreground">{gpuSummary || t('local.cpuMode')}</p>
                  </Tooltip>
                </div>
              </div>
            )}
          </div>

          {selectedModelId && !downloadedIds.has(selectedModelId) && listState === 'ready' && (
            <Feedback className="mb-3" tone="warning" message={t('local.notDownloadedWarning')} />
          )}


          {/* Model filter bar: All / Downloaded tabs + quick search input */}
          <ModelFilterBar
            tab={modelFilterTab}
            onTabChange={setModelFilterTab}
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            totalCount={availableModels.length}
            downloadedCount={downloadedCount}
          />

          {listState === 'loading' && <p className="py-4 text-sm text-muted-foreground">{t('local.loadingCatalog')}</p>}
          {listState === 'error' && (
            <Feedback
              tone="error"
              message={t('local.catalogError')}
              detail={listError}
              actions={[{ label: t('local.reload'), onClick: () => void loadData() }]}
            />
          )}
          {listState === 'ready' && availableModels.length === 0 && (
            <Feedback tone="warning" message={t('local.catalogEmpty')} />
          )}

          <div
            id="model-catalog-list"
            role="tabpanel"
            aria-labelledby={modelFilterTab === 'downloaded' ? 'model-filter-tab-downloaded' : 'model-filter-tab-all'}
            className="space-y-4"
          >
            {modelSections.map((section) => {
              const isOtherSection = section.id === 'other'
              const isOtherAlwaysExpanded =
                modelFilterTab === 'downloaded' ||
                searchQuery.trim() !== '' ||
                supportedGroups.length === 0 ||
                hasSelectedOrDownloadingInOther
              const showSectionCards = !isOtherSection || isOtherAlwaysExpanded || otherLanguagesOpen

              return (
                <div key={section.id} className="space-y-2.5">
                  {section.id === 'supported' && otherLanguageGroups.length > 0 && (
                    <div className="flex items-center gap-2 px-0.5 pt-0.5 text-xs font-medium text-muted-foreground">
                      <span className="h-1.5 w-1.5 rounded-full bg-success" aria-hidden />
                      <span>{t('local.sectionSupportedFor', { lang: activeLanguageDisplayName })}</span>
                    </div>
                  )}
                  {isOtherSection &&
                    (isOtherAlwaysExpanded ? (
                      <div className="flex items-center gap-2 border-t border-border/50 px-0.5 pt-3 text-xs font-medium text-muted-foreground">
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" aria-hidden />
                        <span>
                          {t('local.sectionOtherLanguages', {
                            lang: activeLanguageDisplayName,
                            count: otherLanguageGroups.length,
                          })}
                        </span>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setOtherLanguagesOpen((prev) => !prev)}
                        aria-expanded={otherLanguagesOpen}
                        aria-controls="other-language-models"
                        className="flex w-full items-center justify-between gap-2 rounded-lg border border-dashed border-border/80 bg-muted/25 px-3 py-2 text-left text-xs font-medium text-foreground transition-colors hover:border-border hover:bg-muted/45"
                      >
                        <span className="flex items-center gap-2">
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" aria-hidden />
                          <span>
                            {t('local.sectionOtherLanguages', {
                              lang: activeLanguageDisplayName,
                              count: otherLanguageGroups.length,
                            })}
                          </span>
                        </span>
                        <ChevronDown
                          className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform ${
                            otherLanguagesOpen ? 'rotate-180' : ''
                          }`}
                          aria-hidden
                        />
                      </button>
                    ))}
                  {showSectionCards && (
                    <div id={isOtherSection ? 'other-language-models' : undefined} className="space-y-2.5">
                      {section.groups.map((group) => {
                        const activeVariant = resolveActiveVariant({
                group,
                explicitVariantId: selectedVariantByFamily[group.id],
                selectedModelId,
                downloadedIds,
                activeDownloadIds,
                badgeLanguage,
              })
              const model = activeVariant.model
              const modelName = localModelDisplayName(model)
              const cardTitle = group.variants.length > 1 ? group.title : modelName
              const modelDescription = localModelDisplayDescription(model)
              const isDownloaded = downloadedIds.has(model.id)
              const isSelected = selectedModelId === model.id
              const selectedSibling = group.variants.find(
                (v) => v.model.id === selectedModelId && v.model.id !== model.id,
              )
              const progress = downloading[model.id]
              const isDownloading = progress?.status === 'downloading'
              // Compatibility badge: selected speech language, or the interface
              // language when 'auto'. Informational only; it does not affect recognition.
              const langSupport = modelSupportsSpeechLanguage(model.languages, badgeLanguage)
              const isLanguageUnsupported = langSupport === false
              const speechLangName = t(LANGUAGE_LABELS[badgeLanguage])
              const isModelNew = isNewModel(model.id)
              const recommendedVariant = isModelRecommendedForLanguage(model.id, badgeLanguage)
                ? activeVariant
                : group.variants.find((v) => isModelRecommendedForLanguage(v.model.id, badgeLanguage))
              const recommendedTooltip = recommendedVariant
                ? recommendedVariant.model.id === model.id
                  ? t('local.recommended')
                  : `${t('local.recommended')} (${recommendedVariant.label})`
                : undefined

              return (
                <div
                  key={group.id}
                  onClick={() => {
                    if (isDownloaded && !isSelected && preloadingModelId === '') {
                      void handleSelectModel(model.id)
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return
                    if ((e.key === 'Enter' || e.key === ' ') && isDownloaded && !isSelected && preloadingModelId === '') {
                      e.preventDefault()
                      void handleSelectModel(model.id)
                    }
                  }}
                  tabIndex={isDownloaded ? 0 : undefined}
                  aria-current={isSelected ? 'true' : undefined}
                  className={`relative overflow-hidden rounded-xl border p-3.5 transition-colors ${
                    isSelected
                      ? 'border-primary bg-primary/5'
                      : selectedSibling
                        ? 'border-primary/40 bg-primary/[0.02]'
                        : isLanguageUnsupported
                          ? `border-dashed border-border ${
                              isDownloaded ? 'cursor-pointer hover:border-primary/50 hover:bg-accent/25' : ''
                            }`
                          : isDownloaded
                            ? 'cursor-pointer border-border hover:border-primary/50 hover:bg-accent/25'
                            : 'border-border'
                  }`}
                >
                  {isModelNew && (
                    <div
                      className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-violet-500/80 via-fuchsia-500/45 to-transparent"
                      aria-hidden
                    />
                  )}
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {langSupport !== null && (
                          <Tooltip
                            content={
                              langSupport
                                ? t('local.langSupported', { lang: speechLangName })
                                : t('local.languageFallback', { lang: speechLangName })
                            }
                          >
                            <span
                              className="flex h-4 w-4 shrink-0 cursor-help items-center justify-center"
                              aria-label={
                                langSupport
                                  ? t('local.langSupported', { lang: speechLangName })
                                  : t('local.langUnsupported', { lang: speechLangName })
                              }
                            >
                              <span
                                className={`h-2 w-2 rounded-full ${langSupport ? 'bg-success' : 'bg-warning'}`}
                              />
                            </span>
                          </Tooltip>
                        )}
                        <span className="text-sm font-semibold text-foreground">
                          {cardTitle}
                        </span>
                        {isDownloaded && (
                          <Tooltip content={t('local.downloaded')}>
                            <span
                              className="inline-flex items-center text-success-strong"
                              aria-label={t('local.downloaded')}
                            >
                              <CheckCircle2 className="h-3.5 w-3.5" />
                            </span>
                          </Tooltip>
                        )}
                        {recommendedTooltip && (
                          <Tooltip content={recommendedTooltip}>
                            <span
                              className="inline-flex cursor-help items-center text-amber-500"
                              aria-label={recommendedTooltip}
                            >
                              <Crown className="h-3.5 w-3.5" aria-hidden />
                            </span>
                          </Tooltip>
                        )}
                        {isSelected && (
                          <span className="inline-flex items-center rounded-md bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                            {t('common.inUse')}
                          </span>
                        )}
                        {!isSelected && selectedSibling && (
                          <span className="inline-flex items-center rounded-md border border-primary/25 bg-primary/5 px-2 py-0.5 text-[10px] font-medium text-primary">
                            {t('local.activeVariantElsewhere', { variant: selectedSibling.label })}
                          </span>
                        )}
                        {isLanguageUnsupported && (
                          <Tooltip content={t('local.languageFallback', { lang: speechLangName })}>
                            <span className="inline-flex cursor-help items-center rounded-md border border-warning/35 bg-warning/10 px-2 py-0.5 text-[10px] font-medium text-warning-strong">
                              {t('local.noLangBadge', { lang: speechLangName })}
                            </span>
                          </Tooltip>
                        )}
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {modelDescription}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {isModelNew && (
                        <Tooltip content={t('local.newModelTooltip')}>
                          <span className="inline-flex cursor-help items-center gap-1 rounded-md border border-violet-500/30 bg-violet-500/10 px-2 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
                            <Sparkles className="h-2.5 w-2.5 shrink-0" aria-hidden />
                            {t('local.newModelBadge')}
                          </span>
                        </Tooltip>
                      )}
                      {isDownloaded ? (
                        <>
                          {preloadingModelId === model.id ? (
                            <Tooltip content={t('local.loadingModel')}>
                              <div className="flex h-8 w-8 items-center justify-center text-primary">
                                <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                              </div>
                            </Tooltip>
                          ) : (
                            !isSelected && (
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7 px-2.5 text-xs"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void handleSelectModel(model.id)
                                }}
                              >
                                {t('local.selectModel')}
                              </Button>
                            )
                          )}
                          <Tooltip content={t('common.delete')}>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-8 w-8 rounded-md border border-destructive/20 bg-destructive/10 p-0 text-destructive transition-colors hover:border-destructive/40 hover:bg-destructive hover:text-destructive-foreground"
                              aria-label={t('common.delete')}
                              onClick={(e) => {
                                e.stopPropagation()
                                setConfirmDeleteId(model.id)
                              }}
                            >
                              <Trash2 className="h-4 w-4" aria-hidden />
                            </Button>
                          </Tooltip>
                        </>
                      ) : (
                        <Tooltip content={isDownloading ? t('local.downloading') : t('local.download')}>
                          <Button
                            size="sm"
                            className="h-8 gap-1.5 px-2.5 text-xs"
                            aria-label={isDownloading ? t('local.downloading') : t('local.download')}
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleDownload(model.id)
                            }}
                            disabled={isDownloading}
                          >
                            {isDownloading ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                            ) : (
                              <Download className="h-3.5 w-3.5" aria-hidden />
                            )}
                            <span className="hidden sm:inline">
                              {isDownloading ? t('local.downloading') : t('local.download')}
                            </span>
                          </Button>
                        </Tooltip>
                      )}
                    </div>
                  </div>

                  {/* Variant switcher pills inside multi-variant families */}
                  {group.variants.length > 1 && (
                    <div
                      role="tablist"
                      aria-label={t('local.variantSwitcherAria', { family: group.title })}
                      onClick={(e) => e.stopPropagation()}
                      className="mt-2.5 inline-flex max-w-full flex-wrap items-center gap-1 rounded-lg border border-border/70 bg-muted/40 p-1"
                    >
                      {group.variants.map((variant) => {
                        const isViewed = variant.model.id === model.id
                        const variantDownloaded = downloadedIds.has(variant.model.id)
                        const variantSelected = selectedModelId === variant.model.id
                        const variantDownloading = downloading[variant.model.id]?.status === 'downloading'
                        const variantRecommended = isModelRecommendedForLanguage(variant.model.id, badgeLanguage)
                        const variantUnsupported =
                          modelSupportsSpeechLanguage(variant.model.languages, badgeLanguage) === false

                        const tabButton = (
                          <button
                            key={variant.model.id}
                            type="button"
                            role="tab"
                            aria-selected={isViewed}
                            onClick={() =>
                              setSelectedVariantByFamily((prev) => ({
                                ...prev,
                                [group.id]: variant.model.id,
                              }))
                            }
                            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors ${
                              isViewed
                                ? variantUnsupported
                                  ? 'border border-dashed border-warning/50 bg-background font-medium text-foreground shadow-sm'
                                  : 'bg-background font-medium text-foreground shadow-sm ring-1 ring-border/70'
                                : variantUnsupported
                                  ? 'border border-dashed border-border text-muted-foreground hover:border-warning/40 hover:bg-background/50 hover:text-foreground'
                                  : 'text-foreground/80 hover:bg-background/65 hover:text-foreground'
                            }`}
                          >
                            {variantDownloading ? (
                              <Loader2 className="h-2.5 w-2.5 animate-spin text-primary" aria-hidden />
                            ) : variantSelected ? (
                              <span className="h-1.5 w-1.5 rounded-full bg-primary" aria-hidden />
                            ) : variantDownloaded ? (
                              <span className="h-1.5 w-1.5 rounded-full bg-success" aria-hidden />
                            ) : null}
                            <span>{variant.label}</span>
                            {variantUnsupported && (
                              <AlertCircle className="h-3 w-3 shrink-0 text-warning-strong" aria-hidden />
                            )}
                            {isNewModel(variant.model.id) && (
                              <Sparkles className="h-3 w-3 shrink-0 text-violet-600 dark:text-violet-400" aria-hidden />
                            )}
                            {variantRecommended && (
                              <Crown className="h-3 w-3 text-amber-500" aria-hidden />
                            )}
                          </button>
                        )

                        return variantUnsupported ? (
                          <Tooltip
                            key={variant.model.id}
                            content={t('local.languageFallback', { lang: speechLangName })}
                          >
                            {tabButton}
                          </Tooltip>
                        ) : (
                          tabButton
                        )
                      })}
                    </div>
                  )}

                  {/* Parameter row: rating bars + vertical divider + specs chips (disk, RAM, quant, languages) */}
                  <div className="mt-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-muted-foreground">
                    {model.speed ? <MiniRating label={t('local.speed')} value={model.speed} /> : null}
                    {model.accuracy ? <MiniRating label={t('local.accuracy')} value={model.accuracy} /> : null}
                    {(model.speed || model.accuracy) && (model.total_size_bytes > 0 || model.memory_mb || model.quant || (model.languages?.length ?? 0) > 0) && (
                      <div className="mx-0.5 h-3.5 w-px bg-border/80" aria-hidden />
                    )}
                    {model.total_size_bytes > 0 && (
                      <span className="inline-flex min-w-[72px] items-center justify-center gap-1 rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                        <HardDrive className="h-3 w-3 opacity-70" aria-hidden />
                        {formatSize(model.total_size_bytes)}
                      </span>
                    )}
                    {model.memory_mb ? (
                      <span className="inline-flex min-w-[110px] w-auto max-w-full items-center justify-center rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                        {t('local.memoryUsage', { size: formatMemory(model.memory_mb) })}
                      </span>
                    ) : null}
                    {model.quant ? (
                      <span className="inline-flex min-w-[56px] items-center justify-center rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] font-medium text-muted-foreground">
                        {model.quant}
                      </span>
                    ) : null}
                    {((model.languages?.length ?? 0) > 0 || Boolean(model.languages_label)) && (
                      <ModelLanguageBadge model={model} badgeLanguage={badgeLanguage} />
                    )}
                  </div>

                  {isDownloading && progress && (
                    <div className="mt-2.5">
                      <div
                        role="progressbar"
                        aria-label={t('local.downloadingAria', { name: modelName })}
                        aria-valuenow={Math.round(progress.percent)}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                      >
                        <div
                          className="h-full rounded-full bg-primary transition-all"
                          style={{ width: `${progress.percent}%` }}
                        />
                      </div>
                      {/* aria-live: downloads used to be completely silent for screen-reader users */}
                      <p className="mt-1 text-xs text-muted-foreground" aria-live="polite">
                        {progress.file_count > 1
                          ? t('local.fileProgress', { index: progress.file_index, count: progress.file_count })
                          : ''}
                        {progress.file_name} — {progress.percent.toFixed(1)}%
                        {progress.total_bytes > 0
                          ? t('local.downloadProgressBytes', {
                              downloaded: formatSize(progress.downloaded_bytes),
                              total: formatSize(progress.total_bytes),
                            })
                          : t('local.downloadedBytes', { downloaded: formatSize(progress.downloaded_bytes) })}
                      </p>
                    </div>
                  )}
                  {/* A failed download used to show only a raw exception line. The "switch source
                      and retry" and "manual download guide" fallback paths are on the same card,
                      yet the error pointed to neither — users assumed local mode was unusable.
                      Now both actions sit directly inside the error block. */}
                  {progress?.status === 'failed' &&
                    (() => {
                      const friendly = describeDownloadError(progress.error ?? '')
                      const hasOtherSource = sourceOptions.some((s) => s !== effectiveSource)
                      return (
                        <Feedback
                          className="mt-2.5"
                          tone="error"
                          message={friendly.message}
                          detail={friendly.detail}
                          actions={[
                            ...(friendly.action === 'switch_source' && hasOtherSource
                              ? [
                                  {
                                    label: t('local.switchSourceRetry', {
                                      source: sourceLabel(sourceOptions.find((s) => s !== effectiveSource) ?? ''),
                                    }),
                                    onClick: () => void retryWithOtherSource(model.id),
                                  },
                                ]
                              : [{ label: t('common.retry'), onClick: () => void handleDownload(model.id) }]),
                            { label: t('local.manualGuide'), onClick: () => setOfflineGuideOpen(true) },
                          ]}
                        />
                      )
                    })()}
                        </div>
                      )
                    })}
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {/* Loading a model requires reading the whole weight file and then warming up inference,
              so tens of seconds is normal for large models. This used to only gray out the button,
              making the UI look frozen — in 0.1.4 a user killed the process because of it.
              That is why this notice must stand out: it reuses Feedback's warning/error styling
              (5% background + 25% border + strong icon color), but **the continuously spinning
              icon carries the "still moving" information** — a static color block cannot say
              "not stuck", a spinner can. Not green: in this palette green means "success/done",
              and a green light while loading would make users think it is already finished.
              role=status + aria-live: otherwise this state is completely silent to screen readers. */}
          {preloadingModelId && (
            <div
              role="status"
              aria-live="polite"
              className="mt-3 flex items-start gap-2 rounded-md border border-info/25 bg-info/5 px-3 py-2.5"
            >
              <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-info-strong" aria-hidden />
              <p className="text-sm leading-relaxed text-foreground">
                {/* Explicit {' '}: JSX swallows the newline between the two expressions, so in
                    English they would stick together like "…Loading" without a space */}
                {t('local.preloading', { name: preloadingModelName })}{' '}
                {t('local.preloadingNote')}
              </p>
            </div>
          )}

          {availableModels.length > 0 && familyGroups.length === 0 && listState === 'ready' && (
            <ModelFilterEmptyState
              tab={modelFilterTab}
              downloadedCount={downloadedCount}
              searchQuery={searchQuery}
              onSwitchToAll={() => setModelFilterTab('all')}
              onClearFilters={() => {
                setSearchQuery('')
                setModelFilterTab('all')
              }}
            />
          )}

          {availableModels.length > 0 && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border/50 pt-3">
              <button
                type="button"
                onClick={() => setOfflineGuideOpen(true)}
                className="text-xs text-muted-foreground underline decoration-muted-foreground/40 underline-offset-2 transition-colors hover:text-foreground hover:decoration-foreground/60"
              >
                {t('local.slowDownloadHint')}
              </button>
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">
                  {t('local.downloadSource')}:
                </span>
                <div className="w-44 sm:w-52">
                  <Select
                    value={effectiveSource}
                    onChange={(src) => {
                      setDownloadSource(src)
                      void setSetting('localAsr.downloadSource', src)
                    }}
                    options={sourceOptions.map((src) => ({
                      value: src,
                      label: sourceLabel(src),
                    }))}
                    className="[&>button]:h-7 [&>button]:text-xs [&>button]:px-2.5"
                  />
                </div>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {offlineGuideOpen && <OfflineGuideDialog models={availableModels} onClose={() => setOfflineGuideOpen(false)} />}

      {/* Delete confirmation dialog */}
      {confirmDeleteId && (
        <Modal title={t('local.deleteModelTitle')} onClose={() => setConfirmDeleteId(null)} panelClassName="w-80">
          <>
            <p className="mt-2 text-sm text-muted-foreground">
              {t('local.deleteModelBody', {
                name: confirmDeleteModelName,
              })}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <Button size="sm" variant="outline" onClick={() => setConfirmDeleteId(null)}>
                {t('common.cancel')}
              </Button>
              <Button size="sm" variant="destructive" onClick={() => void handleDelete(confirmDeleteId)}>
                {t('common.delete')}
              </Button>
            </div>
          </>
        </Modal>
      )}
    </>
  )
}

/** Secondary local-mode settings: compute backend, model residency,
 *  model storage location. Exported separately and placed by VoiceEnginePage after the
 *  "Recognition test" — choosing a model is the primary action; these are changed occasionally
 *  and should not come before the test entry point. When `collapsible` is true, renders a
 *  prominent summary card with live current settings that expands on click. */
export function LocalModeAdvancedSection({ collapsible = false }: { collapsible?: boolean } = {}) {
  useT()
  const [expanded, setExpanded] = useState(!collapsible)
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
          <h2 id="accelerator-heading" className={collapsible ? 'text-sm font-semibold' : 'text-lg font-semibold'}>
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
        <h2 id="unload-idle-heading" className={collapsible ? 'text-sm font-semibold' : 'text-lg font-semibold'}>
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

  if (!collapsible) {
    return (
      <>
        <Card>
          <CardContent className="p-6">{backendSectionBody}</CardContent>
        </Card>
        <Card>
          <CardContent className="p-6">{unloadSectionBody}</CardContent>
        </Card>
        <ModelsDirSection
          info={dirInfo}
          onReload={refreshDirInfo}
          onChanged={() => window.dispatchEvent(new Event(MODELS_DIR_CHANGED_EVENT))}
        />
      </>
    )
  }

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
            embedded
            info={dirInfo}
            onReload={refreshDirInfo}
            onChanged={() => window.dispatchEvent(new Event(MODELS_DIR_CHANGED_EVENT))}
          />
        </div>
      )}
    </Card>
  )
}
