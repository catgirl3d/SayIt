// Local mode settings panel — model management

import { useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import {
  FolderOpen,
  Copy,
  Check,
  ChevronDown,
  Loader2,
  Mic,
  Cpu,
} from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { Feedback } from '@/components/ui/feedback'
import { Select } from '@/components/ui/select'
import { Modal } from '@/components/ui/modal'
import { getSetting, setSetting } from '@/services/store'
import { getSelectedLocalModelId } from '@/services/localModelStatus'
import { loadGgufDiagnostics } from '@/services/localDiagnostics'
import { refreshModeStatus } from '@/stores/modeStatus'
import { reconnectProvider } from '@/services/recorder'
import { resolveBadgeLanguage } from '@/lib/asrModels'
import { getLocale, t } from '@/i18n'
import { useT } from '@/i18n/useT'
import type { SpeechInputLanguage } from '@/services/speechInputLanguage'
import { LANGUAGE_LABELS } from '@/components/SpeechLanguageSelect'
import { localModelDisplayName } from '@/i18n/displayNames'
import { type ModelFilterTab } from './modelFilter'
import { buildModelFamilyGroups, resolveActiveVariant } from './modelFamilies'
import { ModelFilterBar, ModelFilterEmptyState } from './ModelFilterBar'
import { ModelFamilyCard } from './ModelFamilyCard'
import { MODELS_DIR_CHANGED_EVENT, formatGpuSummary, type DownloadProgress, type ModelInfo } from './localModeShared'

interface LocalModelInfo {
  id: string
  name: string
  model_type: string
  total_size_bytes: number
  path: string
  complete: boolean
}

/** Download source display name. The same source used to be labeled "HF Mirror (China
 *  recommended)" on model cards and "HF Mirror (China)" in the offline guide; centralize it here. */
function sourceLabel(source: string): string {
  return source === 'HuggingFace Mirror' ? t('local.source.mirror') : source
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

  async function handleDownload(modelId: string, source: string) {
    const generation = ++modelIntentGenerationRef.current
    // A new model intent invalidates any pending preload indicator. The old
    // operation may still finish, but its generation no longer owns cleanup.
    setPreloadingModelId('')
    try {
      await invoke('download_model', { modelId, source })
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
    const nextSource = options.find((s) => s !== downloadSource) ?? downloadSource
    setDownloadSource(nextSource)
    await setSetting('localAsr.downloadSource', nextSource)
    setDownloading((prev) => {
      const rest = { ...prev }
      delete rest[modelId]
      return rest
    })
    await handleDownload(modelId, nextSource)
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
  const alternateSource = sourceOptions.find((s) => s !== effectiveSource)
  const alternateSourceLabel = alternateSource ? sourceLabel(alternateSource) : null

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
                        return (
                          <ModelFamilyCard
                            key={group.id}
                            group={group}
                            activeVariant={activeVariant}
                            badgeLanguage={badgeLanguage}
                            selectedModelId={selectedModelId}
                            preloadingModelId={preloadingModelId}
                            downloadedIds={downloadedIds}
                            progressById={downloading}
                            alternateSourceLabel={alternateSourceLabel}
                            actions={{
                              viewVariant: (variantId) =>
                                setSelectedVariantByFamily((prev) => ({
                                  ...prev,
                                  [group.id]: variantId,
                                })),
                              selectModel: (modelId) => void handleSelectModel(modelId),
                              download: (modelId) => void handleDownload(modelId, downloadSource),
                              retryWithOtherSource: (modelId) => void retryWithOtherSource(modelId),
                              requestDelete: (modelId) => setConfirmDeleteId(modelId),
                              openOfflineGuide: () => setOfflineGuideOpen(true),
                            }}
                          />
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
