import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { ArrowRight, Captions, Lock, Pause, Play, Square, RefreshCw, Stethoscope, Volume2 } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import SpeechLanguageSelect, { LANGUAGE_LABELS } from '@/components/SpeechLanguageSelect'
import { Select, type SelectOption } from '@/components/ui/select'
import { Segmented } from '@/components/ui/segmented'
import { getLocale } from '@/i18n'
import { builtinLocalModelName, promptPresetDisplayName } from '@/i18n/displayNames'
import { useLocale, useT } from '@/i18n/useT'
import { getPromptPresets, getSetting, setSetting, TRANSLATION_PRESET_PREFIX, type PromptPreset } from '@/services/store'
import { getWorkMode } from '@/services/transcription'
import {
  describeAsrMissing,
  findAsrProvider,
  resolveActiveAsrProfile,
  type AsrProfile,
} from '@/services/settings/asrProviderCatalog'
import {
  isProfileComplete,
  profileSubtitle,
  profileTitle,
  resolveActiveProfile,
  type AiProfile,
} from '@/services/settings/aiProviderCatalog'
import { loadAsrProfiles } from '@/services/settings/asrProfileStore'
import { loadAiProfiles } from '@/services/settings/aiProfileStore'
import { addRuntimeEvent } from '@/services/debugLog'
import { isLiveOnlyAsrProvider, isLiveRecognitionProvider, validateLiveSourceLanguage } from '@/lib/asrModels'
import { isSpeechInputLanguage, type SpeechInputLanguage } from '@/services/speechInputLanguage'
import { getSelectedLocalModelId, type InstalledLocalModel } from '@/services/localModelStatus'
import { getSystemAudioDualSubtitles, getSystemAudioMaxSegmentSeconds, getSystemAudioSourceLanguage, listSubtitleLocalModels, listSystemAudioDevices, resolveSubtitleAsrEngine, systemAudioSession, type SubtitleAsrEngineChoice, type SubtitleTargetLanguage, type SystemAudioDevice, type SystemAudioState } from '@/services/systemAudio'
import { DEFAULT_SEGMENT_SECONDS, MAX_SEGMENT_SECONDS, MIN_SEGMENT_SECONDS, SEGMENT_SECONDS_STEP } from '@/services/subtitleSegmentation'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import { setPipelineDebugEnabled } from '@/services/pipelineTrace'
import PipelineDebugPanel from '@/features/systemAudio/PipelineDebugPanel'
import SessionStatusDot from '@/features/systemAudio/SessionStatusDot'
import SettingsRow from '@/features/systemAudio/SettingsRow'
import SubtitleSavingSettings from '@/features/systemAudio/SubtitleSavingSettings'
import SystemAudioHelpContent from '@/features/systemAudio/SystemAudioHelpContent'
import { PageHelp } from '@/features/settings/PageHelp'
import AlphaBadge from '@/components/AlphaBadge'

export type SubtitleAction = 'start' | 'pause' | 'resume' | 'stop'

export function buildTranslationOptions(presets: PromptPreset[]): SelectOption[] {
  return presets
    .filter((preset) => preset.builtin && preset.id.startsWith(TRANSLATION_PRESET_PREFIX))
    .map((preset) => ({
      value: preset.id.slice(TRANSLATION_PRESET_PREFIX.length),
      label: promptPresetDisplayName(preset),
    }))
}

export function defaultSubtitleTargetLanguage(options: SelectOption[], locale: string = getLocale()): string {
  return options.find((option) => option.value === locale)?.value ?? options[0]?.value ?? ''
}

/** Short recognition-service name for the per-page subtitle picker. */
function asrProfileLabel(profile: AsrProfile): string {
  return findAsrProvider(profile.provider)?.label ?? profile.provider
}

function asrProfileOption(profile: AsrProfile): SelectOption {
  return {
    value: profile.id,
    label: asrProfileLabel(profile),
    ...(profile.model ? { secondary: profile.model } : {}),
  }
}

function aiProfileOption(profile: AiProfile): SelectOption {
  return {
    value: profile.id,
    label: profileTitle(profile),
    secondary: profileSubtitle(profile),
  }
}

export function SystemAudioControls({ state, busy, onAction }: { state: SystemAudioState; busy: boolean; onAction: (action: SubtitleAction) => void }) {
  const t = useT()
  return (
    <div className="flex flex-wrap items-center gap-3">
      {state === 'idle' ? (
        <Button disabled={busy} onClick={() => onAction('start')}><Play className="mr-2 h-4 w-4" />{t('systemAudio.start')}</Button>
      ) : (
        <>
          {state === 'listening' && <Button variant="outline" disabled={busy} onClick={() => onAction('pause')}><Pause className="mr-2 h-4 w-4" />{t('systemAudio.pause')}</Button>}
          {(state === 'paused' || state === 'error') && <Button disabled={busy} onClick={() => onAction('resume')}><Play className="mr-2 h-4 w-4" />{t('systemAudio.resume')}</Button>}
          {/* The short visible label keeps the session row on one line; the full action, which also
              returns the app to dictation, stays in the accessible name and the hover hint. */}
          <Button variant="outline" disabled={state === 'stopping'} onClick={() => onAction('stop')} aria-label={t('systemAudio.stop')} title={t('systemAudio.stop')}><Square className="mr-2 h-4 w-4" />{t('systemAudio.stopShort')}</Button>
        </>
      )}
    </div>
  )
}

/**
 * Per-page recognition and translation service pickers. Both stay visible while a
 * session runs, disabled, so the locked choice remains readable rather than vanishing
 * into a status line.
 */
function ProviderPickers({
  aiVisible,
  asrMode,
  asrAnimated,
  asrOptionValue,
  followEngineLabel,
  asrOptions,
  asrEmptyText,
  aiValue,
  aiOptions,
  asrProblem,
  aiProblem,
  disabled,
  onAsrModeChange,
  onAsrOptionChange,
  onAiChange,
}: {
  aiVisible: boolean
  asrMode: SubtitleAsrEngineChoice
  asrAnimated: boolean
  asrOptionValue: string
  followEngineLabel: string
  asrOptions: SelectOption[]
  asrEmptyText: string
  aiValue: string
  aiOptions: SelectOption[]
  asrProblem: string
  aiProblem: string
  disabled: boolean
  onAsrModeChange: (value: SubtitleAsrEngineChoice) => void
  onAsrOptionChange: (value: string) => void
  onAiChange: (value: string) => void
}) {
  const t = useT()
  return (
    <div className="mt-4 space-y-4 border-t border-border pt-4">
      <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] md:items-center md:gap-6">
        <div className="min-w-0 space-y-1">
          <label id="subtitle-asr-provider-label" className="text-sm font-medium">{t('systemAudio.asrProvider')}</label>
          <p className="text-xs leading-5 text-muted-foreground">{t('systemAudio.asrProviderHint')}</p>
        </div>
        <div className="min-w-0 space-y-2">
          <Segmented<SubtitleAsrEngineChoice>
            labelledBy="subtitle-asr-provider-label"
            value={asrMode}
            onChange={onAsrModeChange}
            size="sm"
            disabled={disabled}
            animated={asrAnimated}
            className="w-full rounded-lg bg-muted/40 p-1 [&>button]:flex-auto"
            options={[
              { value: '', label: t('common.auto') },
              { value: 'local', label: t('systemAudio.asrGroupLocal') },
              { value: 'cloud', label: t('systemAudio.asrGroupCloud') },
            ]}
          />
          {asrMode === '' ? (
            <div className="flex min-h-9 items-center rounded-md bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
              <span className="truncate">{followEngineLabel}</span>
            </div>
          ) : asrOptions.length > 0 ? (
            <Select
              value={asrOptionValue}
              onChange={onAsrOptionChange}
              options={asrOptions}
              labelledBy="subtitle-asr-provider-label"
              disabled={disabled}
              className="w-full"
            />
          ) : asrEmptyText ? (
            <div className="flex min-h-9 items-center rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              <span>{asrEmptyText}</span>
            </div>
          ) : null}
          {asrProblem && <p role="alert" className="text-xs leading-5 text-destructive">{asrProblem}</p>}
        </div>
      </div>
      {aiVisible && (
        <div className="grid gap-3 border-t border-border/60 pt-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] md:items-center md:gap-6">
          <div className="min-w-0 space-y-1">
            <label id="subtitle-ai-provider-label" className="text-sm font-medium">{t('systemAudio.aiProvider')}</label>
            <p className="text-xs leading-5 text-muted-foreground">{t('systemAudio.aiProviderHint')}</p>
          </div>
          <div className="min-w-0 space-y-1.5">
            <Select
              value={aiValue}
              onChange={onAiChange}
              options={aiOptions}
              labelledBy="subtitle-ai-provider-label"
              disabled={disabled}
              className="w-full"
            />
            {aiProblem && <p role="alert" className="text-xs leading-5 text-destructive">{aiProblem}</p>}
          </div>
        </div>
      )}
    </div>
  )
}

// One diagnostics switch with its own explanation. Each item owns a row because the three long labels
// and their hints used to share one wrapped line, which read as a single dense block. The switch sits
// at the row end, as on the General settings page, so the text column keeps a single left edge.
// The rows live in the diagnostics dialog, which opens from a settings row like the other two dialogs.
function DiagnosticsToggle({ id, checked, onChange, label, hint, disabled = false }: { id: string; checked: boolean; onChange: () => void; label: string; hint: string; disabled?: boolean }) {
  return (
    <div className="flex items-start justify-between gap-6">
      <div className="min-w-0 space-y-0.5">
        <p id={id} className="text-sm font-medium">{label}</p>
        <p className="text-xs leading-5 text-muted-foreground">{hint}</p>
      </div>
      <Switch labelledBy={id} checked={checked} onChange={onChange} disabled={disabled} className="mt-0.5 shrink-0" />
    </div>
  )
}

export default function SystemAudio() {
  const t = useT()
  const snapshot = useSyncExternalStore(systemAudioSession.subscribe, systemAudioSession.getSnapshot)
  const [devices, setDevices] = useState<SystemAudioDevice[]>([])
  const [deviceId, setDeviceId] = useState('')
  const [sourceLanguage, setSourceLanguage] = useState<SpeechInputLanguage>('auto')
  const [targetLanguage, setTargetLanguage] = useState<SubtitleTargetLanguage>('')
  const [maxSegmentSeconds, setMaxSegmentSeconds] = useState(DEFAULT_SEGMENT_SECONDS)
  const [presets, setPresets] = useState<PromptPreset[]>([])
  const [ready, setReady] = useState(false)
  const [pending, setPending] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [pipelineDebugEnabled, setPipelineDebugEnabledState] = useState(false)
  const [asrOnlyTest, setAsrOnlyTest] = useState(false)
  const [deepgramLeadingContext, setDeepgramLeadingContext] = useState(false)
  const [dualSubtitles, setDualSubtitles] = useState(false)
  const [liveRecognitionEnabled, setLiveRecognitionEnabled] = useState(false)
  const [liveRecognitionReady, setLiveRecognitionReady] = useState(false)
  const [liveRecognitionError, setLiveRecognitionError] = useState('')
  const [outputOpen, setOutputOpen] = useState(false)
  const [captionsOpen, setCaptionsOpen] = useState(false)
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  // Per-page recognition choices. Empty means "follow the Voice engine"; the session
  // resolves the effective engine and freezes it when it starts.
  const [asrEngine, setAsrEngine] = useState<SubtitleAsrEngineChoice>('')
  const [asrProfileId, setAsrProfileId] = useState('')
  const [localModelId, setLocalModelId] = useState('')
  const [asrProfiles, setAsrProfiles] = useState<AsrProfile[]>([])
  const [asrActiveId, setAsrActiveId] = useState('')
  const [dictationModelId, setDictationModelId] = useState('')
  const [localModels, setLocalModels] = useState<InstalledLocalModel[]>([])
  // Per-page translation choice. Empty means "follow the active AI service".
  const [aiProfiles, setAiProfiles] = useState<AiProfile[]>([])
  const [aiActiveId, setAiActiveId] = useState('')
  const [aiProfileId, setAiProfileId] = useState('')
  // Saved choices settle before Start, so an unread empty id never silently falls back.
  const [asrChoicesReady, setAsrChoicesReady] = useState(false)
  const [asrProfilesReady, setAsrProfilesReady] = useState(false)
  const [asrProfilesError, setAsrProfilesError] = useState('')
  const [localModelsReady, setLocalModelsReady] = useState(false)
  const [localModelsError, setLocalModelsError] = useState('')
  const [aiChoicesReady, setAiChoicesReady] = useState(false)
  const [providerLoadError, setProviderLoadError] = useState('')
  const locale = useLocale()
  // Derive option labels from the loaded presets on every locale change; they are not stored in state.
  const translationOptions = useMemo(() => buildTranslationOptions(presets), [presets, locale])
  const active = snapshot.state !== 'idle'
  const mode = getWorkMode()
  // Everything below is about the engine subtitles will use, not the dictation engine.
  const resolvedAsr = resolveSubtitleAsrEngine({ asrEngine, asrProfileId, localModelId, workMode: mode })
  const effectiveAsrMode = resolvedAsr.mode
  const cloudProfilesNeeded = resolvedAsr.kind === 'cloud'
  const localModelChoice = resolvedAsr.kind === 'local' && resolvedAsr.explicit
  const activeAsrProfile = resolveActiveAsrProfile(asrProfiles, asrActiveId)
  const selectedAsrProfile = resolvedAsr.kind === 'cloud'
    ? (resolvedAsr.profileId
        ? asrProfiles.find((profile) => profile.id === resolvedAsr.profileId) ?? activeAsrProfile
        : activeAsrProfile)
    : undefined
  const selectedAsrProvider = selectedAsrProfile?.provider ?? ''
  const activeAiProfile = resolveActiveProfile(aiProfiles, aiActiveId)
  const selectedAiProfile = aiProfileId
    ? aiProfiles.find((profile) => profile.id === aiProfileId) ?? activeAiProfile
    : activeAiProfile
  const error = snapshot.error || loadError || providerLoadError || liveRecognitionError
  // A list that failed to load is always visible with its reason and Retry, whatever the
  // effective choice needs; it only stops Start when the session would use it. A message
  // already shown as the page error is not repeated, and neither is the same message twice.
  const providerListErrors = [...new Set([asrProfilesError, localModelsError].filter(Boolean))]
    .filter((message) => message !== error)
  const providerListsRetryable = asrProfilesError !== '' || localModelsError !== '' || providerLoadError !== ''
  // Start waits for exactly what the effective choice needs: the saved values always,
  // the cloud list only for a cloud engine, the local model list only for a saved model.
  const providerChoicesReady = asrChoicesReady
    && (asrOnlyTest || aiChoicesReady)
    && (!cloudProfilesNeeded || (asrProfilesReady && asrProfilesError === ''))
    && (!localModelChoice || (localModelsReady && localModelsError === ''))
  const providerChoicesLoading = !asrChoicesReady
    || (!asrOnlyTest && !aiChoicesReady)
    || (cloudProfilesNeeded && !asrProfilesReady)
    || (localModelChoice && !localModelsReady)
  const dictationModelName = localModels.find((model) => model.id === dictationModelId)?.name
    ?? builtinLocalModelName(dictationModelId)
    ?? dictationModelId
  // Mirrors the runtime gate: live recognition is implemented only by CloudAPIProvider, and only
  // a Deepgram profile can open it; every other engine keeps batch recognition, so the page must
  // not offer the setting at all. The mode and profile are the resolved subtitle engine's.
  const liveRecognitionSupported = effectiveAsrMode === 'cloud_api' && isLiveRecognitionProvider(selectedAsrProvider)
  const liveOnlySelected = liveRecognitionSupported && isLiveOnlyAsrProvider(selectedAsrProvider)
  const selectedAsrProviderLabel = findAsrProvider(selectedAsrProvider)?.label ?? selectedAsrProvider
  const liveOnlySourceLanguageError = liveOnlySelected
    ? validateLiveSourceLanguage(selectedAsrProvider, sourceLanguage)
    : null
  const liveOnlySourceLanguageProblem = liveOnlySourceLanguageError
    ? t(liveOnlySourceLanguageError, { label: selectedAsrProviderLabel })
    : ''
  const effectiveLiveRecognitionEnabled = liveRecognitionEnabled || liveOnlySelected
  // The overlap experiment is a Deepgram request shape: the session only attaches the previous
  // fragment's tail when the provider accepts leading context, which no other engine does. Offering
  // the switch elsewhere would advertise a setting that changes nothing.
  const deepgramOverlapSupported = effectiveAsrMode === 'cloud_api' && selectedAsrProvider === 'deepgram'
  const asrProfileMissing = resolvedAsr.kind === 'cloud' && selectedAsrProfile
    ? describeAsrMissing(selectedAsrProfile)
    : ''
  const localModelMissing = localModelChoice && asrChoicesReady && localModelsReady && localModelsError === ''
    && (localModelId === '' || !localModels.some((model) => model.id === localModelId))
  // Only an explicit choice can be blocked here. Following the active AI service keeps the
  // existing fallback: an incomplete profile produces untranslated captions and a notice
  // instead of preventing the whole subtitle session from starting.
  const aiProfileMissing = !asrOnlyTest && aiProfileId !== ''
    && selectedAiProfile
    && !isProfileComplete(selectedAiProfile)
  // A Server Voice engine cannot translate a cloud or local recognition run through its own
  // managed AI, so the client AI is required; without a usable profile the session would stop
  // after three failed fragments. Recognition-only mode never reaches translation.
  const serverAsrNeedsAi = mode === 'server' && !asrOnlyTest && resolvedAsr.explicit && aiChoicesReady
    && !(selectedAiProfile && isProfileComplete(selectedAiProfile))
  // A running session keeps the snapshots it started with, so a profile edited elsewhere
  // must not surface as a start-blocking error over the locked selectors.
  const asrProfileProblem = !active && asrProfileMissing
    ? t('systemAudio.asrProfileIncomplete', { reason: asrProfileMissing })
    : ''
  const localModelProblem = !active && localModelMissing ? t('systemAudio.localModelMissing') : ''
  const aiProfileProblem = !active && aiProfileMissing ? t('systemAudio.aiProfileIncomplete') : ''
  const serverAsrNeedsAiProblem = !active && serverAsrNeedsAi ? t('systemAudio.asrNeedsAiService') : ''
  const providerProblem = asrProfileProblem || localModelProblem || aiProfileProblem
    || liveOnlySourceLanguageProblem || serverAsrNeedsAiProblem
  // One-line state shown on the captions row, kept in step with what will actually run: recognition-only
  // mode ignores translation and dual subtitles, and live recognition counts only where it is offered.
  // Empty until the saved values have loaded, so a row never advertises a default that the stored
  // setting is about to replace.
  const captionsSummary = ready
    ? [
      t('systemAudio.summaryMaxLength', { duration: t('duration.seconds', { count: maxSegmentSeconds }) }),
      asrOnlyTest ? t('systemAudio.summaryRecognitionOnly') : dualSubtitles ? t('systemAudio.summaryDual') : t('systemAudio.summaryTranslationOnly'),
      liveRecognitionSupported && effectiveLiveRecognitionEnabled ? t('systemAudio.summaryLive') : '',
    ].filter(Boolean).join(' · ')
    : ''
  // One-line state of the diagnostics row, so a test mode that was left on stays visible with the
  // dialog closed. It names only what will actually run: the overlap experiment counts where it is
  // offered. Empty until the saved values and the provider that gates the experiment have loaded.
  const diagnosticsSummary = ready && asrChoicesReady && (!cloudProfilesNeeded || asrProfilesReady)
    ? [
      pipelineDebugEnabled ? t('systemAudio.debug.toggle') : '',
      asrOnlyTest ? t('systemAudio.summaryRecognitionTest') : '',
      deepgramOverlapSupported && deepgramLeadingContext ? t('systemAudio.summaryDeepgramOverlap') : '',
    ].filter(Boolean).join(' · ') || t('systemAudio.summaryOff')
    : ''
  const deviceOptions: SelectOption[] = [
    { value: '', label: t('systemAudio.defaultOutput') },
    ...devices.map((device) => ({ value: device.id, label: device.name })),
  ]
  if (deviceId && !devices.some((device) => device.id === deviceId)) {
    deviceOptions.push({ value: deviceId, label: t('systemAudio.savedNotListed') })
  }
  // The picker renders in every Voice engine mode: the follow option names what the
  // Voice engine uses, and the groups offer the downloaded local models and saved profiles.
  const showAiPicker = !asrOnlyTest && aiProfiles.length > 0
  const followEngineName = mode === 'cloud_api'
    ? (activeAsrProfile ? asrProfileLabel(activeAsrProfile) : '')
    : mode === 'local'
      ? dictationModelName
      : t('mode.server')
  const localModelOptions: SelectOption[] = localModels.map((model) => ({
    value: model.id,
    label: model.name,
  }))
  // A saved local model that is not downloaded still appears as the selected option;
  // otherwise the trigger would fall back to the placeholder while the choice stays saved.
  if (localModelChoice && localModelId !== '' && !localModels.some((model) => model.id === localModelId)) {
    localModelOptions.push({
      value: localModelId,
      label: builtinLocalModelName(localModelId) ?? localModelId,
    })
  }
  const cloudProfileOptions: SelectOption[] = asrProfiles.map(asrProfileOption)
  const followEngineLabel = followEngineName || t('systemAudio.asrProviderFollow')
  // Reflect the resolved engine for legacy saved cloud profiles in Cloud API mode,
  // while keeping an explicit empty-profile cloud choice on the Cloud tab instead of
  // snapping back to Follow.
  const asrModeValue: SubtitleAsrEngineChoice = asrEngine === 'local'
    ? 'local'
    : asrEngine === 'cloud' || (resolvedAsr.kind === 'cloud' && resolvedAsr.profileId !== '')
      ? 'cloud'
      : ''
  const asrOptions = asrModeValue === 'local'
    ? localModelOptions
    : asrModeValue === 'cloud'
      ? cloudProfileOptions
      : []
  const asrOptionValue = asrModeValue === 'local'
    ? localModelId
    : asrModeValue === 'cloud'
      ? (resolvedAsr.kind === 'cloud' ? resolvedAsr.profileId : asrProfileId)
      : ''
  const asrEmptyText = asrModeValue === 'cloud' && asrProfilesReady && asrProfilesError === '' && cloudProfileOptions.length === 0
    ? t('files.cloudNoProfiles')
    : ''
  const aiProviderOptions: SelectOption[] = [
    {
      value: '',
      label: activeAiProfile
        ? t('systemAudio.aiProviderFollowNamed', { name: profileTitle(activeAiProfile) })
        : t('systemAudio.aiProviderFollow'),
      ...(activeAiProfile ? { secondary: profileSubtitle(activeAiProfile) } : {}),
    },
    ...aiProfiles.map(aiProfileOption),
  ]
  const chooseAsrMode = (nextMode: SubtitleAsrEngineChoice) => {
    if (nextMode === 'local') {
      setAsrEngine('local')
      void setSetting('systemAudio.asrEngine', 'local')
      if (localModelId === '' && localModels.length > 0) {
        const preferred = localModels.find((model) => model.id === dictationModelId)?.id ?? localModels[0].id
        setLocalModelId(preferred)
        void setSetting('systemAudio.localModelId', preferred)
      }
      return
    }
    if (nextMode === 'cloud') {
      setAsrEngine('cloud')
      void setSetting('systemAudio.asrEngine', 'cloud')
      // resolveSubtitleAsrEngine treats 'cloud' without a profile id as Follow, so select
      // an available profile immediately when switching to Cloud.
      if (!asrProfiles.some((profile) => profile.id === asrProfileId) && asrProfiles.length > 0) {
        const preferred = activeAsrProfile?.id ?? asrProfiles[0].id
        setAsrProfileId(preferred)
        void setSetting('systemAudio.asrProfileId', preferred)
      }
      return
    }
    // Follow: clearing the engine is what makes a stale saved profile stop applying
    // outside Cloud API mode.
    setAsrEngine('')
    setAsrProfileId('')
    void setSetting('systemAudio.asrEngine', '')
    void setSetting('systemAudio.asrProfileId', '')
  }
  const chooseAsrOption = (id: string) => {
    if (asrModeValue === 'local') {
      setAsrEngine('local')
      setLocalModelId(id)
      void setSetting('systemAudio.localModelId', id)
      void setSetting('systemAudio.asrEngine', 'local')
      return
    }
    if (asrModeValue === 'cloud') {
      setAsrEngine('cloud')
      setAsrProfileId(id)
      void setSetting('systemAudio.asrProfileId', id)
      void setSetting('systemAudio.asrEngine', 'cloud')
    }
  }
  /**
   * Load the saved per-page choices and the lists they refer to. All four reads start
   * together, but each one is applied as soon as it settles, so a slow or failing list
   * only delays Start when the effective choice needs it. The cloud profile list is
   * applied after the saved settings, because the deleted-profile reset needs them.
   */
  const loadProviderChoices = (isCurrent: () => boolean = () => true) => {
    setProviderLoadError('')
    setAsrProfilesError('')
    setLocalModelsError('')
    setAsrChoicesReady(false)
    setAsrProfilesReady(false)
    setLocalModelsReady(false)
    setAiChoicesReady(false)
    const settingsRead = Promise.all([
      getSetting<string>('systemAudio.asrEngine'),
      getSetting<string>('systemAudio.asrProfileId'),
      getSetting<string>('systemAudio.localModelId'),
      getSelectedLocalModelId(),
    ])
    const profilesRead = loadAsrProfiles()
    const modelsRead = listSubtitleLocalModels()
    const aiRead = Promise.all([loadAiProfiles(), getSetting<string>('systemAudio.aiProfileId')])
    let savedEngine: SubtitleAsrEngineChoice = ''
    let savedProfileId = ''
    let savedAsrSettings = false
    const settingsApplied = settingsRead.then(
      ([storedEngine, storedProfileId, storedLocalModelId, dictationId]) => {
        if (!isCurrent()) return
        savedEngine = storedEngine === 'local' || storedEngine === 'cloud' ? storedEngine : ''
        savedProfileId = typeof storedProfileId === 'string' ? storedProfileId : ''
        savedAsrSettings = true
        setAsrEngine(savedEngine)
        setAsrProfileId(savedProfileId)
        setLocalModelId(typeof storedLocalModelId === 'string' ? storedLocalModelId : '')
        setDictationModelId(String(dictationId ?? ''))
        setAsrChoicesReady(true)
      },
      (reason) => {
        if (!isCurrent()) return
        addRuntimeEvent('warn', 'system-audio', 'Failed to load the saved recognition engine for subtitles', { error: String(reason) })
        setProviderLoadError(t('systemAudio.providersLoadFailed'))
      },
    )
    // Promise.all attaches the rejection handler at once, so a list that fails before
    // the settings arrive is never an unhandled rejection.
    void Promise.all([settingsApplied, profilesRead]).then(
      ([, state]) => {
        if (!isCurrent()) return
        setAsrProfiles(state.profiles)
        setAsrActiveId(state.activeId)
        if (savedAsrSettings) {
          // A deleted profile resets its saved choice to follow, but only once the list
          // was actually read; an unreadable list must not erase the saved id. The list
          // is marked ready after this reset, so Start never sees the stale profile.
          const nextId = state.profiles.some((profile) => profile.id === savedProfileId) ? savedProfileId : ''
          setAsrProfileId(nextId)
          if (savedProfileId !== '' && nextId === '') {
            void setSetting('systemAudio.asrProfileId', '')
            if (savedEngine === 'cloud') {
              setAsrEngine('')
              void setSetting('systemAudio.asrEngine', '')
            }
          }
        }
        setAsrProfilesReady(true)
      },
      (reason) => {
        if (!isCurrent()) return
        addRuntimeEvent('warn', 'system-audio', 'Failed to load recognition services for subtitle controls', { error: String(reason) })
        setAsrProfilesError(t('systemAudio.providersLoadFailed'))
        // Settle the list even on failure, so the failed list never locks the picker
        // against switching to an engine whose list did load. Start stays blocked below.
        setAsrProfilesReady(true)
      },
    )
    void modelsRead.then(
      (models) => {
        if (!isCurrent()) return
        setLocalModels(models)
        setLocalModelsReady(true)
      },
      (reason) => {
        if (!isCurrent()) return
        addRuntimeEvent('warn', 'system-audio', 'Failed to load downloaded models for subtitle controls', { error: String(reason) })
        setLocalModels([])
        setLocalModelsError(t('systemAudio.localModelsLoadFailed'))
        setLocalModelsReady(true)
      },
    )
    void aiRead.then(
      ([state, savedId]) => {
        if (!isCurrent()) return
        setAiProfiles(state.profiles)
        setAiActiveId(state.activeId)
        const nextId = state.profiles.some((profile) => profile.id === savedId) ? savedId : ''
        setAiProfileId(nextId)
        if (savedId !== '' && nextId === '') void setSetting('systemAudio.aiProfileId', '')
        setAiChoicesReady(true)
      },
      (reason) => {
        if (!isCurrent()) return
        addRuntimeEvent('warn', 'system-audio', 'Failed to load AI services for subtitle controls', { error: String(reason) })
        setProviderLoadError(t('systemAudio.providersLoadFailed'))
      },
    )
  }

  const providerPickers = (
    <ProviderPickers
      aiVisible={showAiPicker}
      asrMode={asrModeValue}
      asrAnimated={asrChoicesReady}
      asrOptionValue={asrOptionValue}
      followEngineLabel={followEngineLabel}
      asrOptions={asrOptions}
      asrEmptyText={asrEmptyText}
      aiValue={aiProfileId}
      aiOptions={aiProviderOptions}
      asrProblem={asrProfileProblem || localModelProblem || liveOnlySourceLanguageProblem || serverAsrNeedsAiProblem}
      aiProblem={aiProfileProblem}
      disabled={active || pending || providerChoicesLoading}
      onAsrModeChange={chooseAsrMode}
      onAsrOptionChange={chooseAsrOption}
      onAiChange={(value) => {
        setAiProfileId(value)
        void setSetting('systemAudio.aiProfileId', value)
      }}
    />
  )

  useEffect(() => {
    let disposed = false
    void Promise.all([
      listSystemAudioDevices(),
      getSetting<string>('systemAudio.deviceId'),
      getSystemAudioSourceLanguage(),
      getSetting<SubtitleTargetLanguage>('systemAudio.targetLanguage', ''),
      getPromptPresets(),
      getSetting<boolean>('systemAudio.debugPipeline'),
      getSetting<boolean>('systemAudio.asrOnlyTest'),
      getSetting<boolean>('systemAudio.deepgramLeadingContext'),
      getSystemAudioMaxSegmentSeconds(),
      getSystemAudioDualSubtitles(),
      getSetting<boolean>('systemAudio.liveRecognitionEnabled').then((savedLiveRecognitionEnabled) => {
        if (!disposed) {
          setLiveRecognitionEnabled(savedLiveRecognitionEnabled)
          setLiveRecognitionReady(true)
        }
        return savedLiveRecognitionEnabled
      }),
    ]).then(([outputs, savedDevice, savedSourceLanguage, language, presets, debugPipeline, asrOnly, savedDeepgramLeadingContext, savedMaxSegmentSeconds, savedDualSubtitles]) => {
      if (disposed) return
      setDevices(outputs)
      setDeviceId(savedDevice)
      setSourceLanguage(savedSourceLanguage)
      setMaxSegmentSeconds(savedMaxSegmentSeconds)
      setDualSubtitles(savedDualSubtitles)
      setPipelineDebugEnabledState(debugPipeline)
      setPipelineDebugEnabled(debugPipeline)
      setAsrOnlyTest(asrOnly)
      setDeepgramLeadingContext(savedDeepgramLeadingContext)
      const options = buildTranslationOptions(presets)
      setPresets(presets)
      setTargetLanguage(options.some((option) => option.value === language) ? language : defaultSubtitleTargetLanguage(options))
      setReady(true)
    }).catch(() => { if (!disposed) setLoadError(t('systemAudio.captureFailed')) })
    // Provider choices load independently from the settings batch, but Start waits for them so
    // a saved override is never replaced by a global one.
    void loadProviderChoices(() => !disposed)
    // Navigation does not own the listening session; only its controls or app teardown stop it.
    return () => { disposed = true }
  }, [])

  const refreshDevices = async () => {
    setPending(true)
    try {
      setDevices(await listSystemAudioDevices())
      setReady(true)
      setLoadError('')
    } catch { setLoadError(t('systemAudio.captureFailed')) } finally { setPending(false) }
  }

  const handleAction = async (action: SubtitleAction) => {
    setPending(true)
    setLoadError('')
    try {
      if (action === 'start') {
        await systemAudioSession.start({
          deviceId,
          targetLanguage,
          asrOnly: asrOnlyTest,
          asrEngine,
          asrProfileId,
          localModelId,
          ...(!asrOnlyTest && aiProfileId ? { aiProfileId } : {}),
        })
      } else {
        await systemAudioSession[action]()
      }
    } catch (reason) {
      setLoadError(reason instanceof Error && reason.message ? reason.message : t('systemAudio.notReady'))
    } finally { setPending(false) }
  }

  // Read-only summary of what the running session was started with; the page selects are locked meanwhile.
  const deviceLabel = deviceOptions.find((option) => option.value === deviceId)?.label ?? ''
  const sourceLanguageLabel = t(LANGUAGE_LABELS[sourceLanguage])
  // The presets read "Translate to X"; the summary names just the language, falling back to the preset
  // name for a target the speech-language list does not cover.
  const targetLanguageLabel = asrOnlyTest
    ? t('systemAudio.summaryRecognitionOnly')
    : isSpeechInputLanguage(targetLanguage)
      ? t(LANGUAGE_LABELS[targetLanguage])
      : translationOptions.find((option) => option.value === targetLanguage)?.label ?? ''

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header className="flex items-start justify-between gap-4">
        <div>
          <h1 className="mb-2 flex items-center gap-2 text-2xl font-bold">
            {t('systemAudio.title')}
            <AlphaBadge className="text-xs" />
          </h1>
          <p className="text-sm text-muted-foreground">{t('systemAudio.description')}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="rounded-md bg-secondary px-2 py-1 text-xs text-muted-foreground">{t(effectiveAsrMode === 'local' ? 'mode.local' : effectiveAsrMode === 'cloud_api' ? 'mode.cloudApi' : 'mode.server')}</span>
          <PageHelp title={t('help.systemAudio.title')}>
            <SystemAudioHelpContent />
          </PageHelp>
        </div>
      </header>
      <Card>
        <CardContent className="p-0">
          {active ? (
            <div className="space-y-3 p-5">
              <div className="flex flex-wrap items-center gap-3">
                <SessionStatusDot state={snapshot.state} className="h-2.5 w-2.5" />
                <p role="status" className="text-sm font-semibold">{t(`systemAudio.status.${snapshot.state}`)}</p>
                <div className="ml-auto">
                  <SystemAudioControls state={snapshot.state} busy={pending || (!ready && !active)} onAction={(action) => void handleAction(action)} />
                </div>
              </div>
              {/* Indented to the status text: the dot (h-2.5) plus the row gap (gap-3). */}
              <p className="flex min-w-0 items-center gap-1.5 pl-[1.375rem] text-xs text-muted-foreground">
                {/* Returning to the page mid-session remounts it; until the saved values load, the
                    summary would name defaults the stored settings are about to replace. */}
                {ready && (
                  <>
                    <span className="truncate">{deviceLabel}</span>
                    <span aria-hidden>·</span>
                    <span className="shrink-0">{sourceLanguageLabel}</span>
                    <ArrowRight className="h-3 w-3 shrink-0" aria-hidden />
                    <span className="shrink-0">{targetLanguageLabel}</span>
                  </>
                )}
                <span className="inline-flex shrink-0" title={t('systemAudio.lockedDuringSession')}>
                  <Lock className="h-3 w-3" aria-hidden />
                  <span className="sr-only">{t('systemAudio.lockedDuringSession')}</span>
                </span>
              </p>
              {providerPickers}
            </div>
          ) : (
            <div className="p-5">
              <div className="flex flex-wrap items-end gap-3">
                <div className="min-w-0 flex-[1_1_180px] space-y-2">
                  <label id="subtitle-source-language-label" className="text-sm font-medium">{t('systemAudio.sourceLanguage')}</label>
                  <SpeechLanguageSelect
                    value={sourceLanguage}
                    onChange={(value) => {
                      setSourceLanguage(value)
                      void setSetting('systemAudio.sourceLanguage', value)
                    }}
                    labelledBy="subtitle-source-language-label"
                    disabled={active || pending}
                    className="w-full"
                  />
                </div>
                <div className="flex h-9 items-center text-muted-foreground" aria-hidden>
                  <ArrowRight className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-[1_1_200px] space-y-2">
                  <label id="subtitle-language-label" className="text-sm font-medium">{t('systemAudio.targetLanguage')}</label>
                  <Select
                    value={targetLanguage}
                    onChange={(value) => {
                      setTargetLanguage(value)
                      void setSetting('systemAudio.targetLanguage', value)
                    }}
                    options={translationOptions}
                    labelledBy="subtitle-language-label"
                    disabled={active || pending || asrOnlyTest}
                    className="w-full"
                  />
                </div>
                <div className="shrink-0">
                  <SystemAudioControls state={snapshot.state} busy={pending || (!ready && !active) || !providerChoicesReady || providerProblem !== ''} onAction={(action) => void handleAction(action)} />
                </div>
              </div>
              {providerChoicesLoading && !error && (
                <p className="mt-3 text-xs text-muted-foreground">{t('systemAudio.providersLoading')}</p>
              )}
              {providerPickers}
            </div>
          )}
          {(error || providerListErrors.length > 0 || snapshot.warning) && (
            <div className="space-y-2 border-t border-border px-5 py-3">
              {error && <p role="alert" className="text-sm leading-6 text-destructive">{error}</p>}
              {providerListErrors.map((message, index) => (
                <p key={`${index}:${message}`} role="alert" className="text-sm leading-6 text-destructive">{message}</p>
              ))}
              {providerListsRetryable && (
                <Button variant="outline" size="sm" onClick={() => void loadProviderChoices()}>{t('common.retry')}</Button>
              )}
              {snapshot.warning && <p role="status" className="text-sm leading-6 text-amber-600 dark:text-amber-300">{snapshot.warning}</p>}
            </div>
          )}
          {((snapshot.liveRecognition && snapshot.liveOriginal) || snapshot.caption || snapshot.source) && (
            <div className="space-y-3 border-t border-border p-5">
              {snapshot.liveRecognition && snapshot.liveOriginal && (
                <div aria-live="polite" className="min-w-0 space-y-1 rounded-lg border-l-2 border-primary/40 bg-secondary/50 p-4">
                  <p className="text-xs font-medium text-muted-foreground">{t('systemAudio.liveOriginalLabel')}</p>
                  <p className="whitespace-pre-wrap break-words text-sm leading-6">{snapshot.liveOriginal}</p>
                </div>
              )}
              {(snapshot.caption || snapshot.source) && (
                <div aria-live="polite" className="space-y-1 rounded-lg bg-secondary p-4">
                  {snapshot.source && <p className="whitespace-pre-wrap text-sm leading-6 text-muted-foreground">{snapshot.source}</p>}
                  {snapshot.caption && <p className="whitespace-pre-wrap text-base leading-7">{snapshot.caption}</p>}
                </div>
              )}
            </div>
          )}
          {!active && (
            <div className="flex flex-wrap items-center gap-2.5 border-t border-border px-5 py-3 text-xs text-muted-foreground">
              <SessionStatusDot state={snapshot.state} />
              <p role="status" className="font-medium text-foreground">{t(`systemAudio.status.${snapshot.state}`)}</p>
              <span aria-hidden>·</span>
              <span>{t('systemAudio.dictationBlockedHint')}</span>
            </div>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardContent className="p-0">
          <h2 className="px-6 pb-2 pt-4 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{t('systemAudio.settingsHeading')}</h2>
          <div className="divide-y divide-border border-t border-border">
            <SettingsRow
              icon={Volume2}
              title={t('systemAudio.source')}
              summary={ready ? deviceLabel : ''}
              configureLabel={t('systemAudio.source')}
              locked={active}
              onConfigure={() => setOutputOpen(true)}
            />
            <SettingsRow
              icon={Captions}
              title={t('systemAudio.captionsRow')}
              summary={captionsSummary}
              configureLabel={t('systemAudio.configureCaptions')}
              locked={active}
              onConfigure={() => setCaptionsOpen(true)}
            />
            <SubtitleSavingSettings active={active} pending={pending} onPendingChange={setPending} />
            {/* Not marked locked: the pipeline trace switch stays editable during a session, so only some
                of the dialog's controls are read-only and a lock would overstate it. */}
            <SettingsRow
              icon={Stethoscope}
              title={t('systemAudio.diagnostics')}
              summary={diagnosticsSummary}
              configureLabel={t('systemAudio.configureDiagnostics')}
              onConfigure={() => setDiagnosticsOpen(true)}
            />
          </div>
        </CardContent>
      </Card>
      {pipelineDebugEnabled && <PipelineDebugPanel />}
      {/* The dialog sits last so the page-level alert stays the first one in the document. */}
      {outputOpen && (
        <Modal title={t('systemAudio.source')} onClose={() => setOutputOpen(false)} showCloseButton panelClassName="w-[520px]">
          <div className="mt-4 space-y-2">
            <label id="subtitle-output-label" className="text-sm font-medium">{t('systemAudio.source')}</label>
            <div className="flex gap-2">
              <Select
                value={deviceId}
                onChange={(value) => {
                  setDeviceId(value)
                  void setSetting('systemAudio.deviceId', value)
                }}
                options={deviceOptions}
                labelledBy="subtitle-output-label"
                disabled={active || pending || !ready}
                className="min-w-0 flex-1"
              />
              <Button variant="outline" size="icon" disabled={active || pending} onClick={() => void refreshDevices()} aria-label={t('systemAudio.refreshDevices')}><RefreshCw className="h-4 w-4" /></Button>
            </div>
            {loadError && <p role="alert" className="text-sm leading-6 text-destructive">{loadError}</p>}
          </div>
        </Modal>
      )}
      {captionsOpen && (
        <Modal title={t('systemAudio.captionsRow')} onClose={() => setCaptionsOpen(false)} showCloseButton panelClassName="w-[520px]">
          <div className="mt-4 space-y-6">
            <div className="space-y-2">
              <div className="flex items-baseline justify-between gap-3">
                <label id="subtitle-segment-length-label" className="text-sm font-medium">{t('systemAudio.segmentLength')}</label>
                <span className="text-sm tabular-nums text-muted-foreground">{t('duration.seconds', { count: maxSegmentSeconds })}</span>
              </div>
              <Slider
                value={maxSegmentSeconds}
                min={MIN_SEGMENT_SECONDS}
                max={MAX_SEGMENT_SECONDS}
                step={SEGMENT_SECONDS_STEP}
                onChange={(value) => {
                  setMaxSegmentSeconds(value)
                  void setSetting('systemAudio.maxSegmentSec', value)
                }}
                labelledBy="subtitle-segment-length-label"
                valueText={t('duration.seconds', { count: maxSegmentSeconds })}
                disabled={active || pending}
              />
              <div className="flex justify-between text-xs text-muted-foreground" aria-hidden>
                <span>{t('duration.seconds', { count: MIN_SEGMENT_SECONDS })}</span>
                <span>{t('duration.seconds', { count: MAX_SEGMENT_SECONDS })}</span>
              </div>
              <p className="text-xs text-muted-foreground">{t('systemAudio.segmentLengthHint')}</p>
              {liveRecognitionSupported && effectiveLiveRecognitionEnabled && <p className="text-xs text-muted-foreground">{t('systemAudio.liveTargetHelp')}</p>}
            </div>
            {liveRecognitionSupported && (
              <div className="space-y-1">
                <Switch
                  checked={effectiveLiveRecognitionEnabled}
                  onChange={() => {
                    if (liveOnlySelected || !liveRecognitionReady || active || pending) return
                    const enabled = !liveRecognitionEnabled
                    setPending(true)
                    void setSetting('systemAudio.liveRecognitionEnabled', enabled).then(() => {
                      setLiveRecognitionEnabled(enabled)
                      setLiveRecognitionError('')
                    }).catch(() => {
                      setLiveRecognitionError(t('systemAudio.captureFailed'))
                    }).finally(() => { setPending(false) })
                  }}
                  label={t('systemAudio.liveRecognitionLabel')}
                  disabled={liveOnlySelected || !liveRecognitionReady || active || pending}
                />
                <p className="text-xs text-muted-foreground">{liveOnlySelected ? t('systemAudio.liveOnlyHelp', { label: selectedAsrProviderLabel }) : t('systemAudio.liveRecognitionHelp')}</p>
              </div>
            )}
            <div className="space-y-1">
              <Switch
                checked={dualSubtitles}
                onChange={() => {
                  const enabled = !dualSubtitles
                  setDualSubtitles(enabled)
                  void setSetting('systemAudio.dualSubtitles', enabled)
                }}
                label={t('systemAudio.dualSubtitles')}
                disabled={active || pending || asrOnlyTest}
              />
              <p className="text-xs text-muted-foreground">{t('systemAudio.dualSubtitlesHint')}</p>
            </div>
            {/* The page-level alert is behind the dimmed backdrop and hidden from assistive technology while a dialog is open. */}
            {liveRecognitionError && <p role="alert" className="text-sm leading-6 text-destructive">{liveRecognitionError}</p>}
          </div>
        </Modal>
      )}
      {diagnosticsOpen && (
        <Modal title={t('systemAudio.diagnostics')} onClose={() => setDiagnosticsOpen(false)} showCloseButton panelClassName="w-[520px]">
          <div className="mt-4 space-y-5">
            <DiagnosticsToggle
              id="subtitle-diagnostics-debug-label"
              checked={pipelineDebugEnabled}
              onChange={() => {
                const enabled = !pipelineDebugEnabled
                setPipelineDebugEnabledState(enabled)
                setPipelineDebugEnabled(enabled)
                void setSetting('systemAudio.debugPipeline', enabled)
              }}
              label={t('systemAudio.debug.toggle')}
              hint={t('systemAudio.debug.toggleHint')}
            />
            <DiagnosticsToggle
              id="subtitle-diagnostics-asr-only-label"
              checked={asrOnlyTest}
              onChange={() => {
                const enabled = !asrOnlyTest
                setAsrOnlyTest(enabled)
                void setSetting('systemAudio.asrOnlyTest', enabled)
              }}
              label={t('systemAudio.asrOnlyTest')}
              hint={t('systemAudio.asrOnlyHint')}
              disabled={active || pending}
            />
            {deepgramOverlapSupported && (
              <DiagnosticsToggle
                id="subtitle-diagnostics-overlap-label"
                checked={deepgramLeadingContext}
                onChange={() => {
                  const enabled = !deepgramLeadingContext
                  setDeepgramLeadingContext(enabled)
                  void setSetting('systemAudio.deepgramLeadingContext', enabled)
                }}
                label={t('systemAudio.deepgramLeadingContext')}
                hint={t('systemAudio.deepgramLeadingContextHint')}
                disabled={active || pending}
              />
            )}
          </div>
        </Modal>
      )}
    </div>
  )
}
