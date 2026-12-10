// One model family card in the local model catalog.

import { AlertCircle, CheckCircle2, Crown, Download, HardDrive, Loader2, Sparkles, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { Feedback } from '@/components/ui/feedback'
import { describeDownloadError } from '@/lib/errorMessages'
import { modelSupportsSpeechLanguage } from '@/lib/asrModels'
import { t } from '@/i18n'
import { useT } from '@/i18n/useT'
import type { SpeechInputLanguage } from '@/services/speechInputLanguage'
import { LANGUAGE_LABELS } from '@/components/SpeechLanguageSelect'
import { localModelDisplayDescription, localModelDisplayName } from '@/i18n/displayNames'
import { ModelLanguageBadge } from './ModelLanguageBadge'
import {
  isModelRecommendedForLanguage,
  isNewModel,
  type ModelFamilyGroup,
  type ModelVariantItem,
} from './modelFamilies'
import type { DownloadProgress, ModelInfo } from './localModeShared'

type BadgeLanguage = Exclude<SpeechInputLanguage, 'auto'>

interface ModelFamilyCardActions {
  viewVariant: (variantId: string) => void
  selectModel: (modelId: string) => void
  download: (modelId: string) => void
  retryWithOtherSource: (modelId: string) => void
  requestDelete: (modelId: string) => void
  openOfflineGuide: () => void
}

interface Props {
  group: ModelFamilyGroup<ModelInfo>
  activeVariant: ModelVariantItem<ModelInfo>
  badgeLanguage: BadgeLanguage
  selectedModelId: string
  preloadingModelId: string
  downloadedIds: ReadonlySet<string>
  progressById: Readonly<Record<string, DownloadProgress>>
  alternateSourceLabel: string | null
  actions: ModelFamilyCardActions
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

export function ModelFamilyCard({
  group,
  activeVariant,
  badgeLanguage,
  selectedModelId,
  preloadingModelId,
  downloadedIds,
  progressById,
  alternateSourceLabel,
  actions,
}: Props) {
  useT()
  const model = activeVariant.model
  const modelName = localModelDisplayName(model)
  const cardTitle = group.variants.length > 1 ? group.title : modelName
  const modelDescription = localModelDisplayDescription(model)
  const isDownloaded = downloadedIds.has(model.id)
  const isSelected = selectedModelId === model.id
  const selectedSibling = group.variants.find(
    (v) => v.model.id === selectedModelId && v.model.id !== model.id,
  )
  const progress = progressById[model.id]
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
      onClick={() => {
        if (isDownloaded && !isSelected && preloadingModelId === '') {
          void actions.selectModel(model.id)
        }
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if ((e.key === 'Enter' || e.key === ' ') && isDownloaded && !isSelected && preloadingModelId === '') {
          e.preventDefault()
          void actions.selectModel(model.id)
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
                      void actions.selectModel(model.id)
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
                    actions.requestDelete(model.id)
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
                  void actions.download(model.id)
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
            const variantDownloading = progressById[variant.model.id]?.status === 'downloading'
            const variantRecommended = isModelRecommendedForLanguage(variant.model.id, badgeLanguage)
            const variantUnsupported =
              modelSupportsSpeechLanguage(variant.model.languages, badgeLanguage) === false

            const tabButton = (
              <button
                key={variant.model.id}
                type="button"
                role="tab"
                aria-selected={isViewed}
                onClick={() => actions.viewVariant(variant.model.id)}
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
          const hasOtherSource = alternateSourceLabel !== null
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
                        label: t('local.switchSourceRetry', { source: alternateSourceLabel }),
                        onClick: () => void actions.retryWithOtherSource(model.id),
                      },
                    ]
                  : [{ label: t('common.retry'), onClick: () => void actions.download(model.id) }]),
                { label: t('local.manualGuide'), onClick: () => actions.openOfflineGuide() },
              ]}
            />
          )
        })()}
    </div>
  )
}
