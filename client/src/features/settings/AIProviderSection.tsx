// "AI providers" — One card = One complete, usable configuration (provider + URL + key + model).
//
// Why this differs from the legacy "select provider first, then fill in details":
// Under the previous model, storage was slotted strictly per provider (`cloudAi.<provider>.*`). Consequently:
//   1. Two "OpenAI Compatible" configs pointing to different endpoints could not coexist physically.
//      Switching models only modified the model field while URL and key remained unchanged, forcing both
//      models to hit the same endpoint (one was inevitably broken).
//   2. Candidate models were filtered by the active provider. Comparing response speeds between DeepSeek
//      and Qwen required tedious dropdown toggling, even though round-trip latency is the single most
//      critical metric in dictation scenarios.
// Now, each card represents a self-contained configuration where clicking immediately activates the full set.
// The grid is flat, allowing all candidates to be compared side by side.
//
// The visual structure follows existing workspace patterns:
//   - Radio card grid matches `WorkModeSection` and the theme selector:
//     `role="radiogroup"` + `grid gap-3 sm:grid-cols-3`, active state `border-primary bg-primary/5`
//     with a checkmark so selection does not depend solely on color.
//   - The last grid cell is a dashed "New" tile. It sits outside the radiogroup (the cards are wrapped in a
//     `display: contents` group), so it is not announced as a radio option.
//   - Create / Edit / Delete uses `Modal` (sharing the shell with model directory and deletion dialogs):
//     Includes Escape handling, focus trapping, and focus restoration on close.
//
// Card display criteria focuses on distinguishing cards:
// Model name and provider are always visible; custom hostname is shown only when non-default;
// full URL is available in the edit modal. Latency is the primary benchmark metric and remains visible.

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { invoke } from '@tauri-apps/api/core'
import { open as shellOpen } from '@tauri-apps/plugin-shell'
import { Check, ExternalLink, Info, Plus, RefreshCw } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Feedback, FormatHint, type FeedbackTone } from '@/components/ui/feedback'
import { Modal } from '@/components/ui/modal'
import { PasswordInput } from '@/components/ui/password-input'
import { Switch } from '@/components/ui/switch'
import { Select } from '@/components/ui/select'
import { StatusChip, type StatusChipTone } from '@/components/ui/status-chip'
import { Tooltip } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { getSettingOrDefault, setSetting } from '@/services/store'
import {
  SERVER_AI_SOURCE_KEY,
  setRuntimeServerAiSource,
  type ServerAiSource,
} from '@/services/transcription/serverAiSource'
import {
  getServerAiNoticeState,
  subscribeServerAiNotice,
} from '@/services/transcription/serverAiNotice'
import { setEngineDraftDirty } from '@/stores/engineDraft'
import { useAiEnabled, useAiEnabledReady } from '@/hooks/useAiEnabled'
import { usePopover } from '@/hooks/usePopover'
import { describeProviderError } from '@/lib/errorMessages'
import {
  applyProviderSwitch,
  blankProfile,
  buildAiProviderConfig,
  checkAiKeyFormat,
  checkApiUrl,
  effectiveApiUrl,
  extractTestReply,
  findProvider,
  formatCheckedAt,
  formatLatency,
  gradeLatency,
  groupedAiProviders,
  isCheckFresh,
  isProfileComplete,
  lastProfileOf,
  newDraftProfile,
  profileSubtitle,
  profileTitle,
  providerLabel,
  reasoningEffortOptions,
  resolveActiveProfile,
  SERVICE_TIER_OPTIONS,
  supportsReasoningEffort,
  supportsServiceTier,
  type AiProfile,
  type AiProfileCheck,
} from '@/services/settings/aiProviderCatalog'
import { loadAiProfiles, saveAiProfiles } from '@/services/settings/aiProfileStore'
import { ConfirmDeleteModal } from './ConfirmDeleteModal'
import { composeBatchSummary, type BatchSummaryKeys } from './batchSummary'
import { helpIconClass, inputClass, linkClass } from './formStyles'
import { ModelPicker } from './ModelPicker'
import { ProfileCard } from './ProfileCard'
import { useBatchTest, type BatchRunResult } from './useBatchTest'
import { useRemoteModelCatalog } from './useRemoteModelCatalog'
import { getLocale, t } from '@/i18n'
import { useT } from '@/i18n/useT'

interface TestResult { ok: boolean; message: string; elapsed_ms: number; detail?: string }

interface Notice {
  tone: FeedbackTone
  message: string
  detail?: string
  /** Where to display the result: inside the modal ('editor') or beneath the grid ('list') */
  scope: 'editor' | 'list'
}

interface TestOutcome {
  ok: boolean
  elapsedMs: number
  reply: string
  message: string
  detail?: string
  /** Stable outcome code from describeProviderError, persisted for status rendering. */
  code?: string
}

interface DraftTestReport {
  message: string
  detail?: string
  latencyMs: number
}

/**
 * The editor's connection test. The signature ties the verdict to the exact configuration it
 * was produced for, so a later edit can tell whether the verdict still applies.
 */
interface DraftTestState {
  signature: string
  check: AiProfileCheck
  report: DraftTestReport | null
}

/**
 * Inline verdict of the editor's connection test. The result no longer pushes the form: a compact
 * chip sits beside the test button, and clicking it opens the full readout.
 */
function CheckResultChip({ report }: { report: DraftTestReport }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLButtonElement>(null)
  const { panelRef, panelStyle } = usePopover({
    open,
    onDismiss: () => setOpen(false),
    anchorRef,
    returnFocusRef: anchorRef,
    placement: { align: 'start', gap: 6 },
  })
  const fast = latencyTone(report.latencyMs) === 'success'

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-label={t('ai.checkDetails', { latency: formatLatency(report.latencyMs) })}
        className={cn(
          'inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium tabular-nums transition-colors',
          fast ? 'bg-success/10 text-success-strong' : 'bg-warning/10 text-warning-strong',
        )}
      >
        <Check className="h-3 w-3" aria-hidden />
        {formatLatency(report.latencyMs)}
      </button>
      {open && createPortal(
        <div
          ref={panelRef}
          role="dialog"
          aria-label={t('ai.checkDetails', { latency: formatLatency(report.latencyMs) })}
          style={panelStyle}
          className="fixed z-[9999] max-w-sm rounded-lg border border-border bg-popover px-3.5 py-2.5 text-left text-xs leading-relaxed shadow-lg"
        >
          <p className="text-foreground">{report.message}</p>
          {report.detail && <p className="mt-1.5 whitespace-pre-line break-words text-muted-foreground">{report.detail}</p>}
        </div>,
        document.body,
      )}
    </>
  )
}

/** A 200 response whose visible answer was unusable, not a transport or credential failure. */
function isIncompleteReplyCode(code: string | undefined): boolean {
  return code === 'truncated_completion' || code === 'empty_completion'
}

/** Display-only label for verdict texts: a blank keyless model uses the native default. */
function testModelLabel(model: string): string {
  return model.trim() || t('ai.defaultModel')
}

/** Failure wording and tone: incomplete replies are a warning, everything else stays red. */
function failureNotice(model: string, outcome: TestOutcome): { tone: FeedbackTone; message: string } {
  if (isIncompleteReplyCode(outcome.code)) {
    return {
      tone: 'warning',
      message: t('ai.msg.checkFailed', { model: testModelLabel(model), message: outcome.message }),
    }
  }
  // The connection worked; only the selected level was rejected. The dedicated message
  // already explains that, so it must not be wrapped in "isn't working".
  if (outcome.code === 'provider_reasoning_effort_invalid') {
    return { tone: 'error', message: outcome.message }
  }
  return {
    tone: 'error',
    message: t('ai.msg.modelFailed', { model: testModelLabel(model), message: outcome.message }),
  }
}

/** Baseline snapshot for determining dirty state: model list is included, check outcome is excluded */
function draftSnapshot(draft: AiProfile, models: string[]): string {
  return JSON.stringify({
    provider: draft.provider,
    apiUrl: draft.apiUrl,
    apiKey: draft.apiKey,
    reasoningEffort: draft.reasoningEffort ?? '',
    serviceTier: draft.serviceTier ?? '',
    models,
  })
}

/** The list a save would write for the current text and chips; shared by the input handler and the snapshot. */
function pendingModelList(modelText: string, chipModels: string[], isNew: boolean): string[] {
  const typed = modelText.trim()
  if (!isNew) return typed ? [typed] : []
  if (!typed || chipModels.includes(typed)) return chipModels
  return [...chipModels, typed]
}

/** Summarize a test result into a persisted check outcome */
function outcomeToCheck(outcome: TestOutcome): AiProfileCheck {
  return outcome.ok
    ? { ok: true, at: Date.now(), latencyMs: outcome.elapsedMs }
    : {
        ok: false,
        at: Date.now(),
        reason: outcome.message,
        ...(outcome.code ? { code: outcome.code } : {}),
      }
}

interface CardStatus {
  /** Visible label on the card tag: shows only elapsed ms when available, using color for speed tiers */
  text: string
  /** Background and text tone of the status pill */
  tone: StatusChipTone
  /** Full spoken text for screen readers including qualitative assessment */
  spoken: string
  /** Tooltip explanation string */
  hint: string
}

/**
 * Categorize latency into visual feedback tones.
 * Above 1s introduces noticeable pause during dictation; above 2s is generally unusable for live workflow.
 */
function latencyTone(ms: number): FeedbackTone {
  return gradeLatency(ms).tone === 'ok' ? 'success' : 'warning'
}

/** One-line verdict message */
function successMessage(model: string, ms: number): string {
  const modelLabel = testModelLabel(model)
  const grade = gradeLatency(ms)
  if (grade.tier === 'tooSlow') {
    return t('ai.msg.tooSlow', { model: modelLabel, latency: formatLatency(ms) })
  }
  if (grade.tier === 'slow') {
    return t('ai.msg.slow', { model: modelLabel, latency: formatLatency(ms) })
  }
  return t('ai.msg.ok', { model: modelLabel, latency: formatLatency(ms), grade: grade.label })
}

/** Full diagnostic readout following a successful test */
function successDetail(profile: AiProfile, outcome: TestOutcome): string {
  const grade = gradeLatency(outcome.elapsedMs)
  return [
    t('ai.detail.provider', { value: providerLabel(profile.provider) }),
    t('ai.detail.model', { value: testModelLabel(profile.model) }),
    t('ai.detail.endpoint', { value: profile.apiUrl }),
    t('ai.detail.roundTrip', { latency: formatLatency(outcome.elapsedMs), grade: grade.label }),
    outcome.reply ? t('ai.detail.reply', { value: outcome.reply }) : '',
    t('ai.detail.time', { value: new Date().toLocaleTimeString(getLocale(), { hour12: false }) }),
  ].filter(Boolean).join('\n')
}

const AI_BATCH_SUMMARY_KEYS = {
  ok: 'ai.msg.batchOk',
  fail: 'ai.msg.batchFail',
  skipped: 'ai.msg.batchSkipped',
  note: 'ai.msg.batchNote',
  done: 'ai.msg.batchDone',
} as const satisfies BatchSummaryKeys

/**
 * Determine status tag display properties for an AI profile card.
 * Only displays latency numbers when available, relying on color and tooltips for qualitative tiers.
 */
function describeStatus(profile: AiProfile, checking: boolean): CardStatus {
  if (checking) {
    return { text: t('ai.status.testing'), tone: 'warning', spoken: t('ai.status.testing'), hint: t('ai.status.testingHint') }
  }

  const check = profile.check
  if (!check) {
    return isProfileComplete(profile)
      ? { text: t('ai.status.untested'), tone: 'neutral', spoken: t('ai.status.untested'), hint: t('ai.status.untestedHint') }
      : { text: t('ai.status.incomplete'), tone: 'neutral', spoken: t('ai.status.incomplete'), hint: t('ai.status.incompleteHint') }
  }

  const fresh = isCheckFresh(check)
  const when = (verdict: string): string =>
    check.at
      ? t('ai.status.whenKnown', { when: formatCheckedAt(check.at), verdict })
      : t('ai.status.whenUnknown', { verdict })
  const staleNote = fresh ? '' : t('ai.status.staleNote')

  if (!check.ok) {
    // The provider answered but produced no usable text: that is a different failure from
    // an unreachable endpoint or a rejected key, and calling it "not working" hides the
    // fact that the connection itself is alive. Older records without a code keep the
    // red verdict they had before.
    if (isIncompleteReplyCode(check.code)) {
      const truncated = check.code === 'truncated_completion'
      const text = t(truncated ? 'ai.status.truncated' : 'ai.status.empty')
      const verdict = t(truncated ? 'ai.status.verdictTruncated' : 'ai.status.verdictEmpty')
      return {
        text,
        tone: fresh ? 'warning' : 'neutral',
        spoken: text,
        hint: [when(verdict), check.reason, staleNote].filter(Boolean).join(' · '),
      }
    }
    return {
      text: t('ai.status.unavailable'),
      tone: fresh ? 'danger' : 'neutral',
      spoken: t('ai.status.unavailable'),
      hint: [when(t('ai.status.verdictFail')), check.reason, staleNote].filter(Boolean).join(' · '),
    }
  }

  const ms = check.latencyMs
  if (ms === undefined) {
    return {
      text: t('ai.status.available'),
      tone: fresh ? 'success' : 'neutral',
      spoken: t('ai.status.available'),
      hint: [when(t('ai.status.verdictPass')), staleNote].filter(Boolean).join(' · '),
    }
  }

  const grade = gradeLatency(ms)
  const tone: StatusChipTone = !fresh
    ? 'neutral'
    : grade.tone === 'bad'
      ? 'danger'
      : grade.tone === 'warn'
        ? 'warning'
        : 'success'

  return {
    text: formatLatency(ms),
    tone,
    spoken: t('ai.status.availableSpoken', { grade: grade.label, latency: formatLatency(ms) }),
    hint: [
      when(t('ai.status.verdictPass')),
      grade.label,
      grade.tier === 'tooSlow' ? t('ai.status.tooSlowNote') : '',
      staleNote,
    ].filter(Boolean).join(' · '),
  }
}

interface AIProviderSectionProps {
  /**
   * Lays out the page header around the section's page-level actions (Test all). The actions need
   * this section's state, so the section builds them and the page decides where they go.
   * Defaults to a right-aligned row above the card.
   */
  renderHeader?: (actions: ReactNode) => ReactNode
}

const defaultHeader = (actions: ReactNode) => <div className="mb-3 flex justify-end">{actions}</div>

export default function AIProviderSection({ renderHeader = defaultHeader }: AIProviderSectionProps) {
  useT()
  const [profiles, setProfiles] = useState<AiProfile[]>([])
  const [activeId, setActiveId] = useState('')
  const [loaded, setLoaded] = useState(false)
  /** Active profile draft being edited in the modal. null = closed */
  const [draft, setDraft] = useState<AiProfile | null>(null)
  const [draftIsNew, setDraftIsNew] = useState(false)
  /** List of model names to save under the shared provider endpoint and credentials */
  const [draftModels, setDraftModels] = useState<string[]>([])
  const [modelInput, setModelInput] = useState('')
  /** Snapshot taken when opening the modal, used to determine unsaved changes */
  const [draftBaseline, setDraftBaseline] = useState('')
  /**
   * Verdict of the editor's connection test, bound to the configuration signature it describes.
   * null = no verdict is available for the configuration currently in the editor.
   */
  const [draftTest, setDraftTest] = useState<DraftTestState | null>(null)
  const [saving, setSaving] = useState(false)
  /** Another card is being switched active; also disables the other write paths. */
  const [activating, setActivating] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [testingDraft, setTestingDraft] = useState(false)
  const [checkingId, setCheckingId] = useState('')
  const [pendingDeleteId, setPendingDeleteId] = useState('')
  const [notice, setNotice] = useState<Notice | null>(null)
  const [serverAiSource, setServerAiSource] = useState<ServerAiSource>('managed')
  const [savingServerAiSource, setSavingServerAiSource] = useState(false)
  const [serverAiSourceError, setServerAiSourceError] = useState(false)
  const [serverAiSourceLoaded, setServerAiSourceLoaded] = useState(false)
  const [isServerMode, setIsServerMode] = useState(false)
  const aiEnabled = useAiEnabled()
  const aiReady = useAiEnabledReady()
  const serverAiNoticeState = useSyncExternalStore(subscribeServerAiNotice, getServerAiNoticeState)
  const serverHasNoAi = serverAiNoticeState.serverLlm === false
  /**
   * Whether these services take part in automatic AI processing right now. The cards stay
   * editable and testable, so this is a status note, not a disabled state. The server-managed
   * copy names the Ask AI and selected-text exceptions instead of guessing per card; a server
   * without AI processing gets its own honest line. Until the initial AI value is known, show
   * nothing rather than claiming the toggle is off.
   */
  const servicesInactiveReason: 'aiOff' | 'serverManaged' | 'serverNoAi' | null = !aiReady
    ? null
    : !aiEnabled
      ? 'aiOff'
      : serverAiSourceLoaded && isServerMode && serverAiSource === 'managed'
        ? serverHasNoAi ? 'serverNoAi' : 'serverManaged'
        : null

  /**
   * Batch "test all" runner. Its commit callback persists the collected checks
   * and posts the summary while the batch state still keeps the page busy.
   */
  const { batch, isRunning, runBatch } = useBatchTest<AiProfile, TestOutcome>({
    runOne: runTest,
    commit: commitBatchResults,
  })

  const draftProvider = findProvider(draft?.provider ?? '')
  const draftSupportsReasoning = supportsReasoningEffort(draft?.provider ?? '')
  const draftSupportsServiceTier = supportsServiceTier(draft?.provider ?? '')
  const draftNeedsKey = !draftProvider.keyless
  const draftUrlError = draft ? checkApiUrl(draft.apiUrl) : ''
  const draftKeyHint = draft && draftNeedsKey ? checkAiKeyFormat(draft.provider, draft.apiKey) : ''
  /**
   * The models this submit will save. A new service collects chips (`draftModels`) and may save
   * several, one card each, plus a name typed but not yet committed. An existing card holds one
   * model, and the field's text is that model (`draftModels` stays empty). `draft.model` is never
   * read for this, so the chips and the field text are the only source of truth.
   */
  const pendingModels = pendingModelList(modelInput, draftModels, draftIsNew)
  const draftSignature = draft ? draftSnapshot(draft, pendingModels) : ''
  const draftDirty = draft !== null && draftSignature !== draftBaseline
  const draftSignatureRef = useRef('')
  draftSignatureRef.current = draftSignature
  /** A verdict is usable only while it describes the configuration the editor would save. */
  const testIsValid = draftTest !== null && draftTest.signature === draftSignature
  const draftKeyInherited = draft !== null
    && draftIsNew
    && draft.apiKey.trim() !== ''
    && lastProfileOf(profiles, draft.provider)?.apiKey === draft.apiKey
  /**
   * A test run is a change worth saving even when no field moved: the card's stored verdict
   * would otherwise stay stale while the editor shows a newer one.
   */
  const editorDirty = draftDirty || testIsValid
  const busy = saving || activating || deleting || testingDraft || checkingId !== '' || batch !== null
  const isChecking = (id: string) => checkingId === id || isRunning(id)
  const pendingDelete = profiles.find((p) => p.id === pendingDeleteId) ?? null
  const modelCatalog = useRemoteModelCatalog(
    draft ? { provider: draft.provider, apiUrl: draft.apiUrl, apiKey: draft.apiKey } : null,
  )
  const modelHint = modelCatalog.blocked === 'key'
    ? t('ai.modelNeedsKey')
    : modelCatalog.blocked === 'url'
      ? t('ai.modelNeedsUrl')
      : undefined

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const state = await loadAiProfiles()
      setProfiles(state.profiles)
      setActiveId(state.activeId)
      setLoaded(true)
    })()

    void Promise.all([
      getSettingOrDefault<string>('workMode'),
      getSettingOrDefault<string>(SERVER_AI_SOURCE_KEY),
    ]).then(([mode, value]) => {
      if (cancelled) return
      const source = value === 'custom' ? 'custom' : 'managed'
      setServerAiSource(source)
      setRuntimeServerAiSource(source)
      setIsServerMode(mode === 'server')
      setServerAiSourceLoaded(true)
    })

    return () => {
      cancelled = true
      setEngineDraftDirty(false)
    }
  }, [])

  useEffect(() => { setEngineDraftDirty(editorDirty) }, [editorDirty])

  // A test describes one configuration. Raw text edits that save the same trimmed model list keep
  // it; a real provider/key/URL/model change drops it. Forgetting the verdict when the signature
  // diverges also keeps an A -> B -> A edit from reviving it.
  useEffect(() => {
    if (!draftTest || draftTest.signature === draftSignature) return
    setDraftTest(null)
  }, [draftSignature, draftTest])

  async function handleServerAiSource(next: ServerAiSource) {
    if (savingServerAiSource || next === serverAiSource) return
    const previous = serverAiSource
    setServerAiSource(next)
    setRuntimeServerAiSource(next)
    setSavingServerAiSource(true)
    setServerAiSourceError(false)
    try {
      await setSetting(SERVER_AI_SOURCE_KEY, next)
    } catch {
      setServerAiSource(previous)
      setRuntimeServerAiSource(previous)
      setServerAiSourceError(true)
    } finally {
      setSavingServerAiSource(false)
    }
  }

  // Write first, commit the state second: a failed save must not leave the list
  // showing a selection that was never persisted (same semantics as the ASR store).
  async function persist(nextProfiles: AiProfile[], nextActiveId: string) {
    const active = resolveActiveProfile(nextProfiles, nextActiveId)
    try {
      await saveAiProfiles({ profiles: nextProfiles, activeId: nextActiveId })
    } catch (error) {
      // A transaction can commit before its IPC acknowledgement fails. Re-read the
      // saved state before reporting the error rather than assuming nothing changed.
      try {
        const state = await loadAiProfiles()
        setProfiles(state.profiles)
        setActiveId(state.activeId)
      } catch {
        // Best-effort reconciliation: the save failure stays the error to report.
      }
      throw error
    }
    setProfiles(nextProfiles)
    setActiveId(active?.id ?? '')
  }

  function openEditor(profile: AiProfile, isNew: boolean) {
    const model = profile.model.trim()
    // The baseline lists what the field would save untouched, so only a real change makes the draft dirty.
    const models = !isNew && model ? [model] : []
    setDraft(profile)
    setDraftIsNew(isNew)
    setDraftModels([])
    setModelInput(isNew ? '' : model)
    setDraftBaseline(draftSnapshot(profile, models))
    setDraftTest(null)
    setNotice(null)
  }

  function closeEditor() {
    if (saving || testingDraft) return
    setDraft(null)
    setDraftIsNew(false)
    setDraftModels([])
    setModelInput('')
    setDraftBaseline('')
    setDraftTest(null)
    setNotice(null)
    setEngineDraftDirty(false)
  }

  /** A new service collects models as chips; picking from the list in an existing card swaps its one model. */
  function addModel(name: string) {
    const value = name.trim()
    setNotice(null)
    if (!draftIsNew) {
      if (!value || value === modelInput.trim()) return
      setModelInput(value)
      return
    }
    setModelInput('')
    if (value && !draftModels.includes(value)) {
      // A name typed but not committed already counts as a model, so this keeps the same saved
      // configuration and the signature check keeps a verdict for it valid.
      setDraftModels([...draftModels, value])
    }
  }

  function removeModel(name: string) {
    setDraftModels(draftModels.filter((m) => m !== name))
    setNotice(null)
  }

  /**
   * Posts the editor warning when the draft's endpoint cannot be used and returns true, so the
   * caller stops. A malformed address reports the format problem first; an empty one asks for an
   * address (keyless providers such as Ollama get their own wording).
   */
  function rejectUnusableDraftUrl(apiUrl: string): boolean {
    const message = checkApiUrl(apiUrl)
      || (apiUrl ? '' : draftNeedsKey ? t('ai.err.apiUrlEmpty') : t('ai.err.ollamaUrlEmpty'))
    if (!message) return false
    setNotice({ tone: 'warning', scope: 'editor', message })
    return true
  }

  async function handleActivate(id: string) {
    // Serialize with every other write path: a second activation (or any state change
    // while a save is in flight) would persist a list that is already out of date.
    if (id === activeId || busy) return
    setNotice(null)
    setActivating(true)
    try {
      await persist(profiles, id)
    } catch (err) {
      const friendly = describeProviderError(err)
      setNotice({
        tone: 'error',
        scope: 'list',
        message: t('ai.msg.activationFailed', { message: friendly.message }),
        detail: friendly.detail,
      })
    } finally {
      setActivating(false)
    }
  }

  async function handleDelete(id: string) {
    if (busy) return
    setDeleting(true)
    const next = profiles.filter((p) => p.id !== id)
    setPendingDeleteId('')
    if (draft?.id === id) closeEditor()
    setNotice(null)
    try {
      await persist(next, id === activeId ? '' : activeId)
    } catch (err) {
      const friendly = describeProviderError(err)
      setNotice({
        tone: 'error',
        scope: 'list',
        message: t('ai.msg.deleteFailed', { message: friendly.message }),
        detail: friendly.detail,
      })
    } finally {
      setDeleting(false)
    }
  }

  function handleDraftProvider(value: string) {
    if (!draft) return
    const next = applyProviderSwitch(draft, draftIsNew ? draftModels : pendingModels, value, profiles)
    if (draftIsNew) setDraftModels(next.models)
    else setModelInput(next.models[0] ?? '')
    setDraft({
      ...draft,
      provider: next.provider,
      apiUrl: next.apiUrl,
      apiKey: next.apiKey,
      reasoningEffort: next.reasoningEffort,
    })
    setNotice(null)
  }

  function patchDraft(patch: Partial<AiProfile>) {
    if (!draft) return
    setDraft({ ...draft, ...patch })
    setNotice(null)
  }

  async function runTest(profile: AiProfile): Promise<TestOutcome> {
    try {
      const result = await invoke<TestResult>('test_ai_connection', {
        config: buildAiProviderConfig({ ...profile, model: profile.model.trim() }),
      })
      if (result.ok) {
        return { ok: true, elapsedMs: result.elapsed_ms, reply: extractTestReply(result.detail), message: '' }
      }
      const friendly = describeProviderError(result.message)
      return {
        ok: false,
        elapsedMs: 0,
        reply: '',
        message: friendly.message,
        detail: friendly.detail,
        code: friendly.code,
      }
    } catch (err) {
      const friendly = describeProviderError(err)
      return {
        ok: false,
        elapsedMs: 0,
        reply: '',
        message: friendly.message,
        detail: friendly.detail,
        code: friendly.code,
      }
    }
  }

  /**
   * Test the active editor draft endpoint and credentials against the real service.
   *
   * This gives instant feedback without saving the profile or closing the editor modal,
   * keeping network tests separate from persistence.
   */
  async function handleTestDraft() {
    if (!draft || busy) return

    const base = {
      provider: draft.provider,
      apiUrl: effectiveApiUrl(draft.provider, draft.apiUrl),
      apiKey: draft.apiKey.trim(),
    }
    if (rejectUnusableDraftUrl(base.apiUrl)) return
    if (draftNeedsKey && !base.apiKey) {
      setNotice({ tone: 'warning', scope: 'editor', message: t('ai.err.testNoKey') })
      return
    }

    const testModel = pendingModels[0] ?? ''
    if (draftNeedsKey && !testModel) {
      setNotice({ tone: 'warning', scope: 'editor', message: t('ai.err.testNoModel') })
      return
    }

    setTestingDraft(true)
    setNotice(null)
    // Keep the verdict and its dirty incentive while the new request runs, but drop the stale chip.
    setDraftTest((prev) => (prev ? { ...prev, report: null } : null))

    const testProfile: AiProfile = {
      ...draft,
      ...base,
      model: testModel,
    }
    const testSignature = draftSignature

    const outcome = await runTest(testProfile)
    setTestingDraft(false)

    // Fields stay editable while the request runs. A stale verdict could never apply, since it
    // carries its own signature, but a stale failure would still post an editor notice for a
    // configuration that is no longer on screen.
    if (draftSignatureRef.current !== testSignature) return

    // Both verdicts are worth persisting: a red card is more honest than leaving the old green one.
    setDraftTest({
      signature: testSignature,
      check: outcomeToCheck(outcome),
      report: outcome.ok
        ? {
            message: successMessage(testModel, outcome.elapsedMs),
            detail: successDetail(testProfile, outcome),
            latencyMs: outcome.elapsedMs,
          }
        : null,
    })
    if (!outcome.ok) {
      setNotice({
        ...failureNotice(testModel, outcome),
        scope: 'editor',
        detail: outcome.detail,
      })
    }
  }

  /**
   * Persist the draft provider configuration to disk.
   *
   * Network connection testing is decoupled into a dedicated test button in the editor,
   * avoiding unwanted billable API calls when users simply want to save or configure endpoints.
   */
  async function handleSave() {
    if (!draft || busy || !editorDirty) return

    // A model name typed without pressing Enter still counts.
    const models = pendingModels

    const base = {
      provider: draft.provider,
      apiUrl: effectiveApiUrl(draft.provider, draft.apiUrl),
      apiKey: draft.apiKey.trim(),
      reasoningEffort: draft.reasoningEffort,
      serviceTier: draft.serviceTier,
    }
    if (rejectUnusableDraftUrl(base.apiUrl)) return

    // The first model reuses the current profile ID (editing modifies it), and additional models each become a new profile card.
    // A verdict from the editor is written only while it still describes the configuration being saved.
    const testedCheck = testIsValid ? draftTest.check : undefined
    const targets: AiProfile[] = models.length === 0
      ? [{ ...draft, ...base, model: '', check: testedCheck }]
      : models.map((model, index) => index === 0
        ? { ...draft, ...base, model, check: testedCheck }
        : { ...blankProfile(draft.provider), ...base, model })

    // Preserve check outcome if the configuration has not changed at all, or preserve the outcome from in-modal testing.
    const withChecks = targets.map((target) => {
      const stored = profiles.find((p) => p.id === target.id)
      const unchanged = stored
        && stored.provider === target.provider
        && stored.apiUrl === target.apiUrl
        && stored.apiKey === target.apiKey
        && stored.model === target.model
        && (stored.reasoningEffort ?? '') === (target.reasoningEffort ?? '')
        && (stored.serviceTier ?? '') === (target.serviceTier ?? '')
      return { ...target, check: target.check ?? (unchanged ? stored.check : undefined) }
    })

    setSaving(true)
    setNotice(null)
    // Commit the collected names into the field's own state, so a failed save keeps them on screen.
    if (draftIsNew) {
      setModelInput('')
      setDraftModels(models)
    } else {
      setModelInput(models[0] ?? '')
    }

    const existingIds = new Set(profiles.map((p) => p.id))
    let nextProfiles = profiles.map((p) => withChecks.find((t) => t.id === p.id) ?? p)
    nextProfiles = [...nextProfiles, ...withChecks.filter((t) => !existingIds.has(t.id))]
    // The first newly created profile is activated immediately; editing existing profiles does not hijack the active selection.
    const nextActiveId = draftIsNew ? withChecks[0].id : activeId

    try {
      await persist(nextProfiles, nextActiveId)
    } catch (err) {
      setNotice({ tone: 'error', scope: 'editor', message: t('ai.err.saveFailed'), detail: String(err) })
      setSaving(false)
      return
    }

    const created = withChecks.length
    // Close the editor dialog and report notification on the profile list under the grid.
    setDraft(null)
    setDraftIsNew(false)
    setDraftModels([])
    setModelInput('')
    setDraftBaseline('')
    setDraftTest(null)
    setEngineDraftDirty(false)
    setSaving(false)

    if (draftNeedsKey && !base.apiKey) {
      setNotice({ tone: 'warning', scope: 'list', message: t('ai.msg.savedNoKey', { count: created }) })
      return
    }
    if (draftNeedsKey && models.length === 0) {
      setNotice({ tone: 'warning', scope: 'list', message: t('ai.msg.savedNoModel') })
      return
    }

    setNotice({
      tone: 'success',
      scope: 'list',
      message: created > 1 ? t('ai.msg.savedCount', { count: created }) : t('ai.msg.savedOne'),
      detail: created > 1 ? withChecks.map((t) => t.model).join('\n') : undefined,
    })
  }

  async function handleCheck(profile: AiProfile) {
    if (busy) return
    const scope: Notice['scope'] = draft ? 'editor' : 'list'
    if (!isProfileComplete(profile)) {
      setNotice({
        tone: 'warning',
        scope,
        message: t('ai.msg.incompleteCard', { title: profileTitle(profile) }),
      })
      return
    }

    setCheckingId(profile.id)
    setNotice(null)
    try {
      const outcome = await runTest(profile)
      await persist(
        profiles.map((p) => (p.id === profile.id ? { ...p, check: outcomeToCheck(outcome) } : p)),
        activeId,
      )
      if (outcome.ok) {
        setNotice({
          tone: latencyTone(outcome.elapsedMs),
          scope,
          message: successMessage(profile.model, outcome.elapsedMs),
          detail: successDetail(profile, outcome),
        })
      } else {
        setNotice({
          ...failureNotice(profile.model, outcome),
          scope,
          detail: outcome.detail,
        })
      }
    } catch (err) {
      // runTest folds recognition failures into outcomes, so a throw here means the
      // verdict could not be persisted. The card must not stay in the testing state.
      setNotice({ tone: 'error', scope, message: t('ai.err.saveFailed'), detail: String(err) })
    } finally {
      setCheckingId('')
    }
  }

  /**
   * Persist the collected checks and post the batch summary. Runs inside the
   * batch runner before its state is cleared, so the page stays busy until the
   * write actually finishes.
   */
  async function commitBatchResults(results: BatchRunResult<AiProfile, TestOutcome>[]) {
    const checks = new Map(results.map(({ item, result }) => [item.id, outcomeToCheck(result)]))
    await persist(
      profiles.map((p) => {
        const check = checks.get(p.id)
        return check ? { ...p, check } : p
      }),
      activeId,
    )

    const rows = results.map(({ item, result }) => {
      const model = testModelLabel(item.model)
      return result.ok
        ? {
          ok: true,
          line: t('ai.msg.batchLineOk', { model, latency: formatLatency(result.elapsedMs) }),
        }
        : {
          ok: false,
          line: isIncompleteReplyCode(result.code)
            ? t('ai.msg.checkFailed', { model, message: result.message })
            : t('ai.msg.batchLineFail', { model, message: result.message }),
        }
    })

    setNotice({
      ...composeBatchSummary(rows, profiles.length, AI_BATCH_SUMMARY_KEYS),
      scope: 'list',
    })
  }

  async function handleCheckAll() {
    if (busy) return
    const targets = profiles.filter(isProfileComplete)
    if (targets.length === 0) {
      setNotice({
        tone: 'warning',
        scope: 'list',
        message: t('ai.msg.nothingToTest'),
      })
      return
    }

    setNotice(null)
    try {
      await runBatch(targets)
    } catch (err) {
      setNotice({ tone: 'error', scope: 'list', message: t('ai.err.saveFailed'), detail: String(err) })
    }
  }

  function renderCard(profile: AiProfile) {
    const checking = isChecking(profile.id)
    const status = describeStatus(profile, checking)

    return (
      <ProfileCard
        key={profile.id}
        className={servicesInactiveReason ? 'opacity-60 hover:opacity-100 focus-within:opacity-100' : undefined}
        active={profile.id === activeId}
        onActivate={() => void handleActivate(profile.id)}
        activateDisabled={busy}
        ariaLabel={t('common.cardStatusAria', {
          title: profileTitle(profile),
          subtitle: profileSubtitle(profile),
          status: status.spoken,
        })}
        title={profileTitle(profile)}
        subtitle={profileSubtitle(profile)}
        subtitleTitle={profile.apiUrl}
        statusChip={<StatusChip tone={status.tone} hint={status.hint}>{status.text}</StatusChip>}
        test={{
          ariaLabel: t('ai.testAria', { title: profileTitle(profile) }),
          onClick: () => void handleCheck(profile),
          disabled: busy,
          spinning: checking,
        }}
        edit={{
          ariaLabel: t('ai.editAria', { title: profileTitle(profile) }),
          onClick: () => openEditor({ ...profile }, false),
          disabled: activating,
        }}
        delete={{
          ariaLabel: t('ai.deleteAria', { title: profileTitle(profile) }),
          onClick: () => setPendingDeleteId(profile.id),
          disabled: busy,
        }}
      />
    )
  }

  const testAllButton = (
    <Button
      variant="outline"
      size="sm"
      className="shrink-0"
      onClick={() => void handleCheckAll()}
      disabled={busy || profiles.length === 0}
    >
      <RefreshCw className={cn('mr-1 h-3.5 w-3.5', batch && 'animate-spin')} aria-hidden />
      {batch ? t('ai.testingBatch', { done: batch.done, total: batch.total }) : t('ai.testAll')}
    </Button>
  )

  // Doubles as the empty state: with no cards it spans the row and carries the "no services" note.
  const noProfiles = profiles.length === 0
  const newServiceTile = (
    <button
      type="button"
      onClick={() => openEditor(newDraftProfile(profiles, activeId), true)}
      aria-label={noProfiles ? t('common.new') : undefined}
      aria-describedby={noProfiles ? 'ai-service-empty' : undefined}
      className={cn(
        'flex min-h-16 flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-border px-3 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        noProfiles && 'py-5 sm:col-span-3',
      )}
    >
      <span className="flex items-center gap-1.5">
        <Plus className="h-3.5 w-3.5" aria-hidden />
        {t('common.new')}
      </span>
      {noProfiles && <span id="ai-service-empty">{t('ai.empty')}</span>}
    </button>
  )

  return (
    <>
      {renderHeader(testAllButton)}
      <Card>
        <CardContent className="p-6">
          {serverAiSourceLoaded && isServerMode && (
            <section className="mb-4 border-b border-border pb-4" aria-labelledby="server-ai-source-heading">
              <div className={`flex items-start justify-between gap-4 ${servicesInactiveReason === 'aiOff' ? 'opacity-60 hover:opacity-100 focus-within:opacity-100' : ''}`}>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 id="server-ai-source-heading" className="text-lg font-semibold">
                      {t('ai.serverSource.title')}
                    </h2>
                    <Tooltip variant="light" content={t('ai.serverSource.help')}>
                      <Info
                        aria-label={t('settings.helpAria', { label: t('ai.serverSource.title') })}
                        className={helpIconClass}
                      />
                    </Tooltip>
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {t(serverAiSource === 'custom'
                      ? 'ai.serverSource.descCustom'
                      : serverHasNoAi
                        ? 'ai.serverSource.descManagedNoAi'
                        : 'ai.serverSource.descManaged')}
                  </p>
                </div>
                <Switch
                  checked={serverAiSource === 'custom'}
                  onChange={() => void handleServerAiSource(serverAiSource === 'custom' ? 'managed' : 'custom')}
                  labelledBy="server-ai-source-heading"
                  disabled={savingServerAiSource}
                />
              </div>

              {serverAiSourceError && (
                <Feedback className="mt-2" tone="error" message={t('ai.err.saveFailed')} />
              )}
            </section>
          )}

          {loaded && !noProfiles && servicesInactiveReason && (
            <div
              role="status"
              className="mb-3 flex items-start gap-2.5 rounded-md border border-border bg-muted/40 px-3 py-2.5"
            >
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              <p className="min-w-0 flex-1 text-sm leading-relaxed text-foreground">
                {t(servicesInactiveReason === 'aiOff'
                  ? 'ai.inactiveAiOff'
                  : servicesInactiveReason === 'serverNoAi'
                    ? 'ai.inactiveServerNoAi'
                    : 'ai.inactiveServerManaged')}
              </p>
            </div>
          )}

          <fieldset className="min-w-0">
            {!loaded ? (
              <p className="py-2 text-sm text-muted-foreground">{t('ai.loading')}</p>
            ) : (
              <div className="grid gap-2.5 sm:grid-cols-3">
                {!noProfiles && (
                  <div role="radiogroup" aria-label={t('ai.title')} className="contents">
                    {profiles.map(renderCard)}
                  </div>
                )}
                {newServiceTile}
              </div>
            )}

            {notice?.scope === 'list' && (
              <Feedback className="mt-3" tone={notice.tone} message={notice.message} detail={notice.detail} />
            )}
          </fieldset>
        </CardContent>

        {draft && (
          <Modal
            title={draftIsNew ? t('ai.editorNew') : t('ai.editorEdit')}
            onClose={closeEditor}
            locked={saving || testingDraft}
            showCloseButton
            panelClassName="w-[520px]"
          >
            <div className="mt-4 space-y-3">
              <div>
                <label htmlFor="ai-provider" className="mb-1 block text-sm text-muted-foreground">{t('ai.provider')}</label>
                <Select
                  value={draft.provider}
                  onChange={(value) => handleDraftProvider(value)}
                  options={groupedAiProviders().map(({ provider, group }) => ({
                    value: provider.value,
                    label: provider.label,
                    group,
                  }))}
                />
              </div>

              <div>
                <label htmlFor="ai-api-url" className="mb-1 block text-sm text-muted-foreground">
                  {draftProvider.urlOptional ? t('ai.apiUrlOptional') : draftProvider.keyless ? t('ai.ollamaUrl') : t('ai.apiUrl')}
                </label>
                <input
                  id="ai-api-url"
                  type="url"
                  inputMode="url"
                  value={draft.apiUrl}
                  onChange={(e) => patchDraft({ apiUrl: e.target.value })}
                  onKeyDown={(e) => { if (e.key === 'Enter') void handleSave() }}
                  placeholder={draftProvider.defaultUrl}
                  aria-describedby={draftProvider.urlOptional ? 'ai-api-url-hint' : undefined}
                  className={inputClass}
                />
                {draftProvider.urlOptional && (
                  <p id="ai-api-url-hint" className="mt-1 text-xs text-muted-foreground">{t('ai.apiUrlOptionalHint')}</p>
                )}
                {draftUrlError && <FormatHint text={draftUrlError} />}
              </div>

              {draftNeedsKey && (
                <div data-modal-autofocus>
                  <label htmlFor="ai-api-key" className="mb-1 block text-sm text-muted-foreground">API Key</label>
                  <PasswordInput
                    id="ai-api-key"
                    label="API Key"
                    value={draft.apiKey}
                    onChange={(v) => patchDraft({ apiKey: v })}
                    onSubmit={() => void handleSave()}
                    placeholder={t('ai.keyPlaceholder')}
                    className={cn(inputClass, 'pr-8')}
                  />
                  {!notice && draftKeyHint && <FormatHint text={draftKeyHint} />}
                  {draftKeyInherited && (
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      {t('ai.keyReused', { provider: draftProvider.label })}
                    </p>
                  )}
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1">
                    {draftProvider.consoleUrl && (
                      <button
                        type="button"
                        onClick={() => void shellOpen(draftProvider.consoleUrl as string)}
                        className={linkClass}
                      >
                        {t('ai.openConsole', { provider: draftProvider.label })}
                        <ExternalLink className="h-3 w-3" aria-hidden />
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div>
                <label htmlFor="ai-model" className="mb-1 block text-sm text-muted-foreground">
                  {t('ai.model')}
                </label>
                <ModelPicker
                  models={modelCatalog.models}
                  status={modelCatalog.status}
                  error={modelCatalog.error}
                  hint={modelHint}
                  onRefresh={modelCatalog.reload}
                  canRefresh={modelCatalog.canLoad}
                  value={draftModels}
                  multiple={draftIsNew}
                  onAdd={addModel}
                  onRemove={removeModel}
                  inputValue={modelInput}
                  onInputChange={(text) => {
                    // The effect above compares the semantic signature, so a raw edit that saves the
                    // same model list does not throw away a verdict; a real change clears it.
                    setModelInput(text)
                    setNotice(null)
                  }}
                  inputId="ai-model"
                  recommended={draftProvider.recommendedModels}
                  placeholder={draftIsNew && draftModels.length > 0 ? t('ai.modelAddPlaceholder') : t('ai.modelPlaceholder')}
                />
                {draftIsNew && <p className="mt-1.5 text-[11px] text-muted-foreground">{t('ai.multiModelHint')}</p>}
              </div>

              {/* Request tuning, per capability. Hidden for providers without a verified
                  reasoning control; a generic OpenAI-compatible endpoint gets the field only
                  after a level is chosen, so an untouched profile keeps its old request body.
                  OpenCode Zen/Go has no service tiers. */}
              {(draftSupportsReasoning || draftSupportsServiceTier) && (
                <div className={cn('grid gap-3', draftSupportsReasoning && draftSupportsServiceTier && 'grid-cols-2')}>
                  {draftSupportsReasoning && (
                    <div>
                      <span id="ai-reasoning-effort-label" className="mb-1 block text-sm text-muted-foreground">
                        {t('ai.reasoningEffort')}
                      </span>
                      <Select
                        value={draft.reasoningEffort ?? ''}
                        onChange={(value) => patchDraft({ reasoningEffort: value || undefined })}
                        labelledBy="ai-reasoning-effort-label"
                        options={[
                          { value: '', label: t('ai.tuningUnset') },
                          ...reasoningEffortOptions(draft.provider).map((value) => ({ value, label: value })),
                        ]}
                      />
                      <p className="mt-1 text-[11px] text-muted-foreground">{t('ai.reasoningEffortHint')}</p>
                    </div>
                  )}
                  {draftSupportsServiceTier && (
                    <div>
                      <span id="ai-service-tier-label" className="mb-1 block text-sm text-muted-foreground">
                        {t('ai.serviceTier')}
                      </span>
                      <Select
                        value={draft.serviceTier ?? ''}
                        onChange={(value) => patchDraft({ serviceTier: value || undefined })}
                        labelledBy="ai-service-tier-label"
                        options={[
                          { value: '', label: t('ai.tuningUnset') },
                          ...SERVICE_TIER_OPTIONS.map((value) => ({ value, label: value })),
                        ]}
                      />
                      <p className="mt-1 text-[11px] text-muted-foreground">{t('ai.serviceTierHint')}</p>
                    </div>
                  )}
                </div>
              )}

              {notice?.scope === 'editor' && (
                <Feedback tone={notice.tone} message={notice.message} detail={notice.detail} />
              )}

              {/* Dedicated test action on the left allows validating credentials without persisting or closing.
                  Cancel and Save actions on the right follow standard modal dialog conventions. */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-9"
                    onClick={() => void handleTestDraft()}
                    disabled={busy}
                  >
                    <RefreshCw className={cn('mr-1.5 h-3.5 w-3.5', testingDraft && 'animate-spin')} aria-hidden />
                    {testingDraft ? t('ai.testingConnection') : t('ai.testConnection')}
                  </Button>
                  {testIsValid && draftTest?.report && <CheckResultChip report={draftTest.report} />}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-9"
                    onClick={closeEditor}
                    disabled={busy}
                  >
                    {t('common.cancel')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="h-9"
                    onClick={() => void handleSave()}
                    disabled={busy || !editorDirty}
                  >
                    {saving
                      ? t('common.saving')
                      : pendingModels.length > 1
                        ? t('ai.saveCount', { count: pendingModels.length })
                        : t('common.save')}
                  </Button>
                </div>
              </div>
            </div>
          </Modal>
        )}

        {pendingDelete && (
          <ConfirmDeleteModal
            title={t('ai.deleteTitle')}
            danger
            body={`${profileTitle(pendingDelete)} (${profileSubtitle(pendingDelete)}). ${t('ai.deleteBody')}`}
            onCancel={() => setPendingDeleteId('')}
            onConfirm={() => void handleDelete(pendingDelete.id)}
          />
        )}
      </Card>
    </>
  )
}
