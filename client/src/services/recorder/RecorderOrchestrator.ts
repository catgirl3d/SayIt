import * as bridge from '../bridge'
import type { RecordingCapture } from '../bridge'
import { stopCapture } from '../audio'
import { getProvider, type TranscriptionProvider, type TranscriptionCallbacks, type ASRResult, type FinalResult, type WorkMode } from '../transcription'
import { loadSelectionAiConfig } from '../transcription/selectionAi'
import { AskAnswerFlow } from '../ask/askAnswerFlow'
import { DEEPGRAM_KEYTERM_LIMIT, type AsrWarningCode } from '../transcription/types'
import { isStreamingDisplayReady } from '@/lib/asrModels'
import {
  getPromptPresets,
  getSetting,
  setActivePresetId,
} from '../store'
import { setActivePresetKnown } from '../../stores/activePreset'
import { addRuntimeEvent } from '../debugLog'
import { PCM_BYTES_PER_SAMPLE } from '../pcmFormat'
import { createWaveformBarState, computeBarsFromPCM, resetWaveformBarState } from '../waveform'
import { elapsedSecFromPerf } from '../timeModel'
import {
  captureActiveInsertionTarget,
  clearCapturedInsertionTarget,
  startInsertionTargetTracking,
  stopInsertionTargetTracking,
  type TextInsertionAttempt,
} from '../textInsertion'
import type { ActiveAppContext } from '../../types/appContext'
import { OverlayService } from './OverlayService'
import { PasteService, type ProbeResult } from './PasteService'
import type { PromptResolution } from '../personalization/types'
import type { RecorderState, StartTrigger, SubtitleOverlayPayload } from './types'
import {
  summarizeAppContext as _summarizeAppContext,
  computeProcessingTimeoutMs as _computeProcessingTimeoutMs,
  classifyMicLevel,
  providerFailReasonCode,
  providerNotReadyMessage,
} from './helpers'
import { StartHandshake } from './startHandshake'
import { DictationHotkeys } from './dictationHotkeys'
import { RunHistoryWriter } from './runHistoryWriter'
import {
  MIN_FAILED_RUN_AUDIO_SEC,
  writeFailedRun,
  writeNoSpeechRun,
  writeTimedOutRun,
} from './emptyRunHistory'
import { ResultDelivery, type ResultDeliveryPorts } from './resultDelivery'
import { ProviderConnection } from './providerConnection'
import { RecorderAdmission } from './recorderAdmission'
import { SystemOutputMute } from './systemOutputMute'
import { MicrophoneMonitor } from './microphoneMonitor'
import {
  LATE_FINAL_GRACE_MS,
  ProcessingTimeout,
  type TimedOutProcessingContext,
} from './processingTimeout'
import { RecorderSettings } from './recorderSettings'
import {
  createRunContext,
  createTranslationRunContext,
  type RunContext,
  type RunSnapshot,
  type RunStartTiming,
} from './runContext'
import { SelectionTranslation } from './selectionTranslation'
import { intentOfTrigger, runIntentPolicy, type RunIntent } from './runIntent'
import { createStartTimeline, type StartTimeline } from './startTimeline'
import {
  buildStartOptions,
  normalizeRecordingContext,
  resolveRunPrompt,
  type NormalizedRecordingContext,
} from './runStartInputs'
import { openRunCapture, type RunCaptureOpening } from './runCapture'
import { PreparedMicPlan } from './preparedMicPlan'
import { RecordingAccumulator } from './recordingAccumulator'
import { PreStartAudioBuffer } from './preStartAudio'
import { t } from '@/i18n'
import { promptPresetDisplayName } from '@/i18n/displayNames'
import { describeProviderError } from '@/lib/errorMessages'
import { type TextContextLog } from '../contextAware'

type StateTransition =
  | ['idle', 'recording']
  | ['idle', 'processing']
  | ['recording', 'processing']
  | ['recording', 'idle']
  | ['processing', 'idle']

const VALID_TRANSITIONS: StateTransition[] = [
  ['idle', 'recording'],
  // A translation run: there is nothing to record.
  ['idle', 'processing'],
  ['recording', 'processing'],
  ['recording', 'idle'],
  ['processing', 'idle'],
]

interface ResetToIdleOptions {
  keepOverlay?: boolean
  preserveLateFinalContext?: boolean
}

/** The capture opening of a start in flight. Cleanup paths stop it at most once. */
interface StartCaptureSession {
  runId: number
  capture?: RunCaptureOpening
  captureStop: Promise<void> | null
}

interface PreparedStartContext {
  activeAppContext: ActiveAppContext | null
  normalizedContext: NormalizedRecordingContext
  promptResolution: PromptResolution | null
  selectionAiConfig: Awaited<ReturnType<typeof loadSelectionAiConfig>>
}

/** The native side always answers with both parts. A null app context passes as no context. */
function isRecordingCapture(value: unknown): value is RecordingCapture {
  if (typeof value !== 'object' || value === null || !('appContext' in value)) return false
  const { probe } = value as { probe?: unknown }
  return typeof probe === 'object' && probe !== null
}

function appContextOf(capture: unknown) {
  if (!isRecordingCapture(capture)) throw new Error('malformed recording capture')
  return capture.appContext as unknown as ActiveAppContext
}

export class RecorderOrchestrator {
  private state: RecorderState = 'idle'
  private onStateChange: ((s: RecorderState) => void) | null = null
  private initialized = false
  private runSequence = 0
  /** Whether a start-timing record was written since this recorder was created. */
  private startTimingRecorded = false
  private activeRunId = 0
  private run: RunContext = createRunContext()
  private readonly recording = new RecordingAccumulator()
  /** Audio from after the microphone opens until provider.start succeeds. */
  private readonly preStartAudio = new PreStartAudioBuffer()
  /** The capture opening of the start in flight; shared by every pre-start cleanup path. */
  private startSession: StartCaptureSession | null = null
  /** Guards against re-entrant startRecording calls during async setup and latches an early key release. */
  private readonly startHandshake = new StartHandshake()
  private readonly processingTimeout = new ProcessingTimeout({
    isRunCurrent: (runId) => this.isRunCurrent(runId),
    onGraceExpired: (context) => this.handleLateFinalGraceExpired(context),
  })
  private readonly history = new RunHistoryWriter((runId) => this.isRunCurrent(runId))

  readonly settings = new RecorderSettings()
  /** The default route's plan between recordings: what the next start opens first, with no lookup. */
  private readonly preparedMicPlan = new PreparedMicPlan()
  private stopWatchingMicrophoneDevices: (() => void) | null = null
  private readonly outputMute = new SystemOutputMute()

  private readonly overlayWaveState = createWaveformBarState()
  private readonly overlayService = new OverlayService(() => this.getLiveElapsedSec())
  private readonly askAnswerFlow = new AskAnswerFlow(this.overlayService, this.history)
  private readonly microphone = new MicrophoneMonitor(this.overlayService, (runId) => {
    void this.cancelRecording(runId, { showCanceled: false, reason: 'mic_muted_timeout' })
  })
  private readonly paste = new PasteService()
  /** What the delivery of a final and a translation need from the run they work for. */
  private readonly resultPorts: ResultDeliveryPorts = {
    isRunCurrent: (runId) => this.isRunCurrent(runId),
    settleRun: (runId, options) => this.settleRun(runId, options),
    closeCancelWindow: () => { this.run.processingCancelable = false },
    waitForModifierRelease: () => this.hotkeys.waitForModifierRelease(),
  }
  private readonly delivery = new ResultDelivery(
    {
      overlay: this.overlayService,
      paste: this.paste,
      history: this.history,
      settings: this.settings,
      ask: this.askAnswerFlow,
    },
    this.resultPorts,
  )
  private readonly translation = new SelectionTranslation(
    { overlay: this.overlayService, paste: this.paste, settings: this.settings, history: this.history },
    this.resultPorts,
  )
  private get provider(): TranscriptionProvider { return getProvider() }
  readonly admission = new RecorderAdmission({
    currentMode: () => this.provider.mode,
    runMode: () => this.run.mode,
    isDictationBusy: () => this.isRecorderBusy() && !this.run.isTranslation,
    isRecorderBusy: () => this.isRecorderBusy(),
  })
  private readonly connection = new ProviderConnection({
    currentProvider: getProvider,
    buildCallbacks: () => this.buildProviderCallbacks(),
    isProviderLent: () => this.admission.subtitlesActive,
  })
  readonly hotkeys = new DictationHotkeys(this.startHandshake, {
    recorderState: () => this.state,
    areSubtitlesActive: () => this.admission.subtitlesActive,
    startRecording: (trigger) => { void this.startRecording(trigger) },
    stopRecording: () => { void this.stopRecording() },
    showTimeoutWarning: () => this.overlayService.showTimeoutWarning(),
    translateSelection: () => this.translateSelection(),
  })

  setStateListener(cb: (s: RecorderState) => void) {
    this.onStateChange = cb
  }

  getState() {
    return this.state
  }

  private isRunCurrent(runId: number) {
    return runId !== 0 && this.activeRunId === runId
  }

  /** A dictation or a translation owns the overlay. */
  private isRecorderBusy() {
    return this.state !== 'idle' || this.startHandshake.isStarting()
      || this.processingTimeout.isBusy() || this.activeRunId !== 0
  }

  /** Idempotently finishes the given run; every cleanup is conditioned on runId, so it never
   *  clears a newer run created afterwards. */
  private finishRun(runId: number) {
    if (runId === 0) return
    this.history.forgetPending(runId)
    this.processingTimeout.forgetRun(runId)
    if (this.activeRunId === runId) {
      this.activeRunId = 0
      this.run.mode = null
      this.run.aiConfig = null
      this.run.processingCancelable = false
      this.microphone.end()
    }
  }

  /** Finishes a delivered run; while the recorder is still processing it, also returns to idle.
   *  The run of a late final is already idle. */
  private settleRun(runId: number, options?: ResetToIdleOptions) {
    this.finishRun(runId)
    if (this.state === 'processing') this.resetToIdle(options)
  }

  /** Switches the AI processing preset and, while idle, names the new one on the overlay. */
  private async handlePresetSwitch(presetId: string) {
    try {
      // Prefer the cached preset list to avoid waiting on IPC.
      let target = this.settings.current.presets.find((p) => p.id === presetId)
      if (!target) {
        const presets = await getPromptPresets()
        target = presets.find((p) => p.id === presetId)
        this.settings.setPromptPresets(presets)
      }
      if (!target) {
        addRuntimeEvent('warn', 'recorder', 'Failed to switch cleanup preset: preset not found', { presetId })
        return
      }
      // Apply immediately: update the recorder cache, notify the UI, and show the overlay hint
      // (none of these waits on IPC).
      this.settings.setActivePresetId(presetId)
      setActivePresetKnown(presetId, target.name)
      if (this.state === 'idle' && !this.admission.subtitlesActive) {
        this.overlayService.showPresetSwitched(promptPresetDisplayName(target), this.settings.current.aiEnabled)
      }
      addRuntimeEvent('info', 'recorder', 'Cleanup preset switched', { presetId, name: target.name })
      // Save in the background, so the UI feedback does not wait for it.
      void setActivePresetId(presetId)
    } catch (error) {
      addRuntimeEvent('error', 'recorder', 'Cleanup preset switch failed', { error: String(error) })
    }
  }

  presentSubtitleOverlay(payload: SubtitleOverlayPayload): Promise<number> {
    return this.overlayService.showSubtitles(payload)
  }

  updateSubtitleOverlay(payload: SubtitleOverlayPayload): Promise<void> {
    return this.overlayService.updateSubtitles(payload)
  }

  hideSubtitleOverlay(): Promise<void> {
    return this.overlayService.hideSubtitles()
  }

  async acquireSystemAudio(mode: WorkMode): Promise<void> {
    // Claim the provider and the overlay before any IPC can let a hotkey through.
    this.admission.claimForSubtitles(mode)
    await this.overlayService.hide()
    await this.connection.settled()
    this.provider.disconnect()
  }

  async releaseSystemAudio(): Promise<void> {
    if (!this.admission.subtitlesActive) return
    let reconnectFailed = false
    try {
      await this.refreshRuntimeSettings()
      await this.provider.connect(this.buildProviderCallbacks())
    } catch (error) {
      addRuntimeEvent('warn', 'recorder', 'Dictation provider reconnect after subtitles failed', { error: String(error) })
      reconnectFailed = true
    } finally {
      // Keep ownership through refresh and reconnect; neither can affect a newer subtitle session.
      this.admission.releaseFromSubtitles()
    }
    if (reconnectFailed) this.connection.ensure()
  }

  async init() {
    if (this.initialized) return
    this.initialized = true

    startInsertionTargetTracking()
    this.watchMicrophoneDevices()
    await this.refreshRuntimeSettings()
    // Static machine info is collected once at startup and not awaited, so it does not delay the
    // connection (clientMeta is nullable; null while collecting is harmless).
    void this.settings.ensureClientRuntimeInfo()
    this.connection.ensure()

    // Preset switches from the global shortcut and the tray menu, emitted by Rust.
    void bridge.listen('switch-preset', (event: unknown) => {
      const payload = (event as { payload?: { presetId?: string } })?.payload
      const presetId = payload?.presetId
      if (presetId) void this.handlePresetSwitch(presetId)
    })

    bridge.onEscapeAction(({ mode, token }) => {
      if (mode === 'cancel_recording') {
        // Esc can be pressed after the recording has begun to stop, while the event still waits
        // in the dispatcher queue. If the run is already in its reversible processing stage,
        // cancel it with the same run token, so the race does not swallow the key press.
        if (this.state === 'processing' && this.run.processingCancelable) {
          this.cancelProcessing(token)
        } else {
          void this.cancelRecording(token)
        }
        return
      }
      if (mode === 'cancel_processing') {
        this.cancelProcessing(token)
        return
      }
      if (mode === 'dismiss_fallback') {
        if (this.overlayService.dismissCard(token)) {
          addRuntimeEvent('info', 'recorder', 'Overlay card dismissed with Esc', { token })
          return
        }
        addRuntimeEvent('info', 'recorder', 'Ignored stale Esc fallback dismissal', {
          token,
          activeFallbackToken: this.overlayService.cardToken,
        })
      }
    })

    bridge.onOverlayCardDismissed(({ token }) => {
      if (this.overlayService.dismissCard(token)) return
      addRuntimeEvent('info', 'recorder', 'Ignored stale overlay card dismissal', {
        token,
        activeFallbackToken: this.overlayService.cardToken,
      })
    })

    this.hotkeys.listen()
  }

  cleanup() {
    this.processingTimeout.clearTimer()
    this.microphone.end()
    this.overlayService.dispose()
    stopInsertionTargetTracking()
    this.stopWatchingMicrophoneDevices?.()
    this.stopWatchingMicrophoneDevices = null
    void stopCapture().catch(() => { })
    this.outputMute.restore()
    this.connection.cancelRetry()
    this.provider.disconnect()
  }

  showAiEnabledToast(enabled: boolean) {
    if (this.state === 'idle' && !this.admission.subtitlesActive) this.overlayService.showAiCleanupToggled(enabled)
  }

  /** Decide at recording start whether the live-caption bubble is active (reads the
   *  freshest toggle/provider/WorkspaceId so a cached value cannot go stale).
   *  The verdict is centralised in isStreamingDisplayReady: doubao_v2, qwen_audio_stream
   *  and deepgram work as-is, qwen_realtime also needs a WorkspaceId, and non-streaming
   *  models such as qwen3-asr-flash stay inactive. */
  private async applyStreamingActive(): Promise<void> {
    try {
      const [streamOn, provider, workspaceId] = await Promise.all([
        getSetting<boolean>('streamingDisplayEnabled'),
        getSetting<string>('cloudAsr.provider'),
        getSetting('cloudAsr.qwen.workspaceId', ''),
      ])
      if (this.state !== 'recording') return
      const active = Boolean(streamOn)
        && this.provider.mode === 'cloud_api'
        && isStreamingDisplayReady(String(provider || ''), String(workspaceId || ''))
      this.overlayService.setStreamingActive(active)
    } catch {
      /* ignore — the bubble placeholder is a nice-to-have; a failed read must not affect recording */
    }
  }

  /** Refreshes the prepared microphone plan in the background. A recording never waits for it:
   *  a refresh that lands during a start only updates the plan for the next one. */
  private refreshPreparedMicPlan(): void {
    void this.preparedMicPlan.refresh().catch((error) => {
      addRuntimeEvent('warn', 'audio', 'Could not prepare the default microphone route', { error: String(error) })
    })
  }

  /** A plugged or unplugged microphone, or a changed system default, changes what the default route
   *  should open. WebView2 always has media devices; hosts without them (the unit tests) have none. */
  private watchMicrophoneDevices(): void {
    const devices = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices
    if (!devices?.addEventListener) return
    const onDevicesChanged = () => this.refreshPreparedMicPlan()
    devices.addEventListener('devicechange', onDevicesChanged)
    this.stopWatchingMicrophoneDevices = () => devices.removeEventListener('devicechange', onDevicesChanged)
  }

  async refreshRuntimeSettings() {
    this.refreshPreparedMicPlan()
    const { micKeepReadyTurnedOff } = await this.settings.refresh()
    if (micKeepReadyTurnedOff) {
      void bridge.releaseMicEndpoint().catch((error) => {
        addRuntimeEvent('warn', 'audio', 'Failed to release the kept microphone endpoint', { error: String(error) })
      })
    }
    await this.overlayService.refreshSettings()
    this.overlayService.scheduleReadySoundPrewarm()
    await this.settings.refreshHotwordsAndLanguage()
  }

  /** Reconnects the provider after the work mode or the server address changed. The old connection is
   *  dropped first, so the connection state always belongs to the new settings; otherwise a wrong new
   *  address would still show as connected. A recording in progress keeps its connection, so the
   *  current session is not interrupted. */
  reconnectProvider() {
    if (this.admission.subtitlesActive) return
    if (this.state === 'idle') {
      this.provider.disconnect()
    }
    this.connection.ensure()
  }

  /** Refreshes only the overlay display settings (theme, length, duration) and leaves the recording
   *  caches alone. For the Appearance page, where changing a color must not trigger a dozen IPC calls. */
  async refreshOverlaySettings() {
    await this.overlayService.refreshSettings()
  }

  // ── State machine ──

  private transition(to: RecorderState): boolean {
    const pair = [this.state, to] as [RecorderState, RecorderState]
    const valid = VALID_TRANSITIONS.some(([f, t]) => f === pair[0] && t === pair[1])
    if (!valid) {
      addRuntimeEvent('warn', 'recorder', `Ignored invalid state transition ${this.state} → ${to}`)
      return false
    }
    addRuntimeEvent('info', 'recorder', 'State changed', { from: this.state, to })
    this.state = to
    this.onStateChange?.(to)
    return true
  }

  private getLiveElapsedSec() {
    if (this.state === 'recording' && this.run.startPerf > 0) {
      return elapsedSecFromPerf(this.run.startPerf)
    }
    return this.recording.audioDurationSec()
  }

  private resetToIdle(options?: ResetToIdleOptions) {
    addRuntimeEvent('info', 'recorder', 'Reset to idle', {
      fromState: this.state,
      keepOverlay: Boolean(options?.keepOverlay),
      handsFreeMode: this.hotkeys.handsFree,
    })
    this.processingTimeout.clearTimer()
    this.hotkeys.endMode()
    this.overlayService.stopListeningTicker()
    this.overlayService.resetWarnings()
    this.overlayService.resetStreamingText()
    // Safety net: restore the system output if our mute is still applied.
    this.outputMute.restore()
    this.startHandshake.reset()
    this.preStartAudio.discard()
    this.run = createRunContext()
    this.history.clearPending()
    clearCapturedInsertionTarget()
    if (!options?.preserveLateFinalContext) {
      this.processingTimeout.dropTimedOutRun()
    }
    this.transition('idle')
    if (!options?.keepOverlay) {
      this.overlayService.clearFallbackHideTimer()
      this.overlayService.hide()
    }
  }

  private async cancelRecording(
    token: number,
    options: { showCanceled?: boolean; reason?: 'user' | 'mic_muted_timeout' } = {},
  ) {
    const showCanceled = options.showCanceled ?? true
    const reason = options.reason ?? 'user'
    if (
      this.state !== 'recording'
      || token === 0
      || token !== this.activeRunId
    ) {
      addRuntimeEvent('info', 'recorder', 'Ignored recording cancellation', {
        state: this.state,
        token,
        activeRunId: this.activeRunId,
        reason,
      })
      return
    }

    // A run canceled before its first audio buffer still gets its start-timing record.
    this.logStartTiming(this.run.startTiming, { requireFirstAudio: false })
    const canceledRunId = this.activeRunId
    // Leave recording and invalidate the run before any await: a PTT up arriving at the same
    // moment must not enter the normal stopRecording, and the provider's late partial/error is
    // dropped by the run guard.
    if (!this.transition('processing')) return
    this.run.completion = 'settled'
    this.run.processingCancelable = false
    this.overlayService.stopListeningTicker()
    this.outputMute.restore()
    this.recording.discardAudio()
    this.preStartAudio.discard()
    this.finishRun(canceledRunId)
    this.connection.retireSession()

    addRuntimeEvent('info', 'recorder', 'Recording canceled', {
      runId: canceledRunId,
      mode: this.provider.mode,
      reason,
    })
    if (showCanceled) this.overlayService.showCanceled()

    // While this run is still starting, its start continuation may also stop the capture, so both
    // share the session's single stop and the capture is stopped once. A recording that has
    // started has no session (cleared after provider.start) and stops its live capture directly.
    const session = this.startSession?.runId === canceledRunId ? this.startSession : null
    if (session) {
      await this.stopSessionCapture(session)
    } else {
      try {
        await stopCapture()
      } catch (error) {
        addRuntimeEvent('warn', 'recorder', 'Failed to stop capture while canceling', { error: String(error) })
      }
    }
    // The state stays processing while the capture stops, so a new recording cannot reuse the
    // same capture; it returns to idle only once the old capture has ended. keepOverlay keeps
    // the short "Canceled" feedback on screen.
    if (this.getState() === 'processing' && this.activeRunId === 0) {
      this.resetToIdle({ keepOverlay: showCanceled })
    }
  }

  /** Stops the capture of this start at most once; a late continuation shares the same promise. */
  private stopStartCaptureFor(runId: number): Promise<void> {
    const session = this.startSession
    if (!session || session.runId !== runId) return Promise.resolve()
    if (session.captureStop) return session.captureStop
    // This start still owns the handshake; a newer start replaces the session first.
    this.startHandshake.reset()
    return this.stopSessionCapture(session)
  }

  private stopSessionCapture(session: StartCaptureSession): Promise<void> {
    if (session.captureStop) return session.captureStop
    const capture = session.capture
    session.captureStop = (async () => {
      // Wait for an in-flight open first, so stopping cannot race the route lookup.
      const inFlight = capture?.inFlight()
      if (inFlight) {
        try {
          await inFlight
        } catch (error) {
          addRuntimeEvent('warn', 'audio', 'Capture operation also failed while abandoning recording start', { error: String(error) })
        }
      }
      try {
        await stopCapture()
      } catch (error) {
        addRuntimeEvent('warn', 'recorder', 'Failed to stop capture while abandoning recording start', { error: String(error) })
      }
    })()
    return session.captureStop
  }

  private cancelProcessing(token: number) {
    if (
      this.state !== 'processing'
      || token === 0
      || token !== this.activeRunId
      || !this.run.processingCancelable
    ) {
      addRuntimeEvent('info', 'recorder', 'Ignored Esc processing cancellation', {
        state: this.state,
        token,
        activeRunId: this.activeRunId,
        processingCancelable: this.run.processingCancelable,
      })
      return
    }

    const canceledRunId = this.activeRunId
    const historyArtifact = this.history.takePending(canceledRunId)
    this.processingTimeout.clearTimer()
    this.processingTimeout.dropTimedOutRun()
    this.run.processingCancelable = false
    // A translation never used the provider; retiring would drop an idle dictation connection.
    if (!this.run.isTranslation) this.connection.retireSession()
    this.recording.discardAudio()
    this.finishRun(canceledRunId)
    if (historyArtifact) {
      void this.history.discard(historyArtifact)
    }

    // "Canceled" is shown only after the token and the current run were checked in the same
    // synchronous step, so a queued old action cannot affect a newer run.
    addRuntimeEvent('info', 'recorder', 'Processing canceled by user', {
      runId: canceledRunId,
      mode: this.provider.mode,
    })
    this.overlayService.showCanceled()
    this.resetToIdle({ keepOverlay: true })
  }

  // ── Translation of the selection ──

  /** Runs a translation as a run in the processing state, so the busy lock and the Esc and card
   *  tokens work as they do for a dictation. */
  private translateSelection() {
    // Also covers the wait for a late final, whose run must not lose its id.
    if (this.admission.subtitlesActive || this.isRecorderBusy()) {
      addRuntimeEvent('info', 'translate', 'Ignored translate request', { state: this.state })
      return
    }
    const runId = ++this.runSequence
    this.activeRunId = runId
    this.run = createTranslationRunContext()
    this.transition('processing')
    this.overlayService.showTranslating(runId)
    void this.translation.run(runId).catch((error) => {
      // The name only: the message could quote the selected text.
      addRuntimeEvent('error', 'translate', 'Translation failed', {
        error: error instanceof Error ? error.name : typeof error,
        runId,
      })
      if (!this.isRunCurrent(runId)) return
      this.overlayService.showSelectionUnchanged()
      this.settleRun(runId, { keepOverlay: true })
    })
  }

  // ── Provider callbacks ──

  private buildProviderCallbacks(): TranscriptionCallbacks {
    return {
      onPartialASR: (text) => this.handleProviderPartial(text),
      onWarning: (code) => this.handleProviderWarning(code),
      onASR: (result) => this.handleProviderAsr(result),
      onFinal: (result) => this.handleProviderFinal(result),
      onDone: () => this.handleProviderDone(),
      onError: (msg) => this.handleProviderError(msg),
    }
  }

  private handleProviderPartial(text: string) {
    // Push interim streaming results to the overlay only while recording; the next listening
    // heartbeat renders them.
    if (this.state !== 'recording') return
    this.overlayService.setStreamingText(text)
  }

  private handleProviderWarning(code: AsrWarningCode) {
    const runId = this.activeRunId
    if (!this.isRunCurrent(runId) || this.run.completion === 'settled') return
    if (code === DEEPGRAM_KEYTERM_LIMIT) this.run.asrWarning = code
  }

  private handleProviderAsr(result: ASRResult) {
    if (this.state !== 'processing') return
    if (this.run.completion === 'settled') return
    const runId = this.activeRunId
    if (!this.isRunCurrent(runId)) return
    if (result.asrWarning === DEEPGRAM_KEYTERM_LIMIT) this.run.asrWarning = result.asrWarning
    const hasText = Boolean(result.text && result.text.trim() !== '')
    this.run.completion = hasText ? 'asr_text' : 'settled'
    if (hasText) return

    this.settleEmptyAsr(runId, result)
  }

  private settleEmptyAsr(runId: number, result: ASRResult) {
    // An empty ASR result is terminal for this run and suppresses protocol failure handling.
    this.processingTimeout.clearTimer()

    const snapshot = this.snapshotRun()
    void (async () => {
      await writeNoSpeechRun(this.history, snapshot, result)

      if (!this.isRunCurrent(runId)) return
      this.overlayService.showNoSpeech({
        reason: 'asr_empty',
        mode: snapshot.workMode,
        audioSec: Number(snapshot.audioDurationSec.toFixed(1)),
        asrMs: result.asrMs || 0,
        audioChunks: snapshot.audioChunks.length,
        runId,
        ...(this.run.asrWarning && { asrWarning: this.run.asrWarning }),
      }, this.run.asrWarning === DEEPGRAM_KEYTERM_LIMIT
        ? t('asr.deepgramKeytermLimitToast')
        : undefined)
      this.finishRun(runId)
      this.resetToIdle({ keepOverlay: true })
    })()
  }

  private handleProviderFinal(result: FinalResult) {
    if (this.state !== 'processing') {
      this.handleLateFinal(result)
      return
    }
    if (this.run.completion === 'settled') {
      addRuntimeEvent('warn', 'recorder', 'Ignored duplicate final result')
      return
    }
    this.run.completion = 'settled'
    // The first processing final cancels the timeout synchronously in the callback, so the
    // final and the timeout cannot both finish the run.
    this.processingTimeout.clearTimer()

    const localAudioDur = this.recording.audioDurationSec()
    console.log('[ptt-diag] onFinal', {
      backendDurationSec: result.durationSec,
      localAudioDurSec: localAudioDur.toFixed(2),
      audioSentSamples: this.recording.sentSamples,
      asrMs: result.asrMs,
      llmMs: result.llmMs,
    })

    void this.delivery.deliver(result, this.snapshotRun(), {
      late: false,
      suppressInsertion: false,
      asrWarning: this.run.asrWarning,
    })
  }

  private handleLateFinal(result: FinalResult) {
    const lateContext = this.processingTimeout.takeLateFinal()
    if (!lateContext) return

    addRuntimeEvent('warn', 'recorder', 'Received a late final result for a timed-out session', {
      timedOutAt: lateContext.timedOutAt,
      lateByMs: Date.now() - lateContext.timedOutAt,
      durationSec: result.durationSec,
      asrMs: result.asrMs,
      llmMs: result.llmMs,
    })
    // The final is already snapshotted on the frontend, so retire the old provider
    // session now. Server in particular must drop the old socket, so a done/error that
    // arrives after the next start cannot clear the new session.
    this.connection.retireSession()
    void this.processingTimeout.finalizeLate(
      lateContext.runId,
      () => this.delivery.deliver(result, lateContext, {
        late: true,
        suppressInsertion: lateContext.suppressLateFinalInsertion,
        asrWarning: this.run.asrWarning,
      }),
    )
  }

  /**
   * The processing deadline of the run passed: holds a snapshot of the run for a late final and
   * returns to idle. A run that is no longer processing is left alone.
   */
  private handleProcessingTimeout(
    runId: number,
    stopped: { audioDur: number; processingTimeoutMs: number },
  ) {
    const { audioDur, processingTimeoutMs } = stopped
    if (this.state !== 'processing' || !this.isRunCurrent(runId)) return
    const timedOutCtx: TimedOutProcessingContext = {
      ...this.snapshotRun(),
      timedOutAt: Date.now(),
      suppressLateFinalInsertion: this.settings.current.suppressLateFinalInsertion,
    }
    addRuntimeEvent('warn', 'recorder', 'Processing timed out; returning to idle', {
      audioSec: audioDur,
      timeoutMs: processingTimeoutMs,
      lateFinalGraceMs: LATE_FINAL_GRACE_MS,
    })

    // Safety net: if no late final arrives within the grace period, the recording is saved
    // to History (flagged as an empty result) so the user can "re-recognize" it there and a
    // timeout does not lose the whole recording. resetToIdle does not clear the recording
    // accumulator, but the next recording resets it, so the write works from the audio and
    // metadata snapshot held by timedOutCtx instead of the live recorder fields.
    this.processingTimeout.holdTimedOutRun(timedOutCtx)
    this.resetToIdle({ preserveLateFinalContext: true })
  }

  /**
   * No late final arrived within the grace period: shows the timeout card, retires the provider
   * session and saves the recording to History for a retry.
   */
  private handleLateFinalGraceExpired(timedOutCtx: TimedOutProcessingContext) {
    // Retire the old Provider session before saving timeout recovery asynchronously; server mode
    // must rotate its socket so final/done/error events from this generation cannot leak into
    // the next one.
    this.overlayService.showFailureCard(
      timedOutCtx.runId,
      t('recorder.processingTimeoutTitle'),
      t('recorder.processingTimeoutDetail'),
    )
    this.connection.retireSession()
    void writeTimedOutRun(this.history, timedOutCtx, 'grace_expired').then((hasSavedAudio) => {
      this.overlayService.updateFailureRecovery(hasSavedAudio ? 'history' : 'none', timedOutCtx.runId)
      this.finishRun(timedOutCtx.runId)
    })
  }

  private handleProviderDone() {
    if (this.state !== 'processing') return
    if (this.run.completion === 'settled') return
    const runId = this.activeRunId
    this.processingTimeout.clearTimer()
    if (this.run.completion === 'asr_text') {
      this.finishRun(runId)
      this.resetToIdle()
      return
    }
    this.run.completion = 'settled'
    const snapshot = this.snapshotRun()
    const showFailure = snapshot.audioDurationSec >= MIN_FAILED_RUN_AUDIO_SEC
    if (showFailure) {
      this.run.processingCancelable = false
      this.overlayService.showFailureCard(
        runId,
        t('recorder.protocolIncompleteTitle'),
        t('recorder.protocolIncompleteDetail'),
      )
    }
    this.finishRun(runId)
    this.resetToIdle({ keepOverlay: showFailure })
    if (showFailure) {
      void writeFailedRun(this.history, snapshot, {
        failReason: t('recorder.protocolIncompleteDetail'),
      }).then((hasSavedAudio) => {
        this.overlayService.updateFailureRecovery(hasSavedAudio ? 'history' : 'none', runId)
      })
    }
  }

  private handleProviderError(msg: string) {
    const runId = this.activeRunId
    if (!this.isRunCurrent(runId) || (this.state !== 'recording' && this.state !== 'processing')) {
      addRuntimeEvent('warn', 'backend', 'Ignored error callback from a stale session', { msg, state: this.state, runId })
      return
    }
    // Before provider.start succeeds this run is only preparing: no provider session exists yet,
    // so an error cannot be attributed to it. A broken connection is reported by
    // provider.start returning false and goes through abortFailedStart.
    if (!this.run.acceptingAudio) {
      addRuntimeEvent('warn', 'backend', 'Ignored error callback before the recording started', {
        msg,
        runId,
        state: this.state,
      })
      return
    }
    if (this.run.completion === 'settled') {
      addRuntimeEvent('warn', 'backend', 'Ignored error callback after the run settled', { msg, runId, state: this.state })
      return
    }
    const friendlyFailure = describeProviderError(msg)
    addRuntimeEvent('error', 'backend', msg)
    this.processingTimeout.clearTimer()
    this.run.processingCancelable = false
    this.run.completion = 'settled'

    // Stop capture and enter a state that cannot trigger stopRecording again.
    let captureStop: Promise<void> | null = null
    if (this.state === 'recording') {
      this.overlayService.stopListeningTicker()
      captureStop = stopCapture()
      this.outputMute.restore()
      this.microphone.end()
      this.transition('processing')
    }

    // Snapshot this run before capture cleanup and archival proceed independently.
    const snapshot = this.snapshotRun()
    const showFailure = snapshot.audioDurationSec >= MIN_FAILED_RUN_AUDIO_SEC
    if (showFailure) {
      this.overlayService.showFailureCard(
        runId,
        t('recorder.recognitionFailedTitle'),
        friendlyFailure.message,
      )
    } else {
      void this.overlayService.disableEscapeAction()
    }

    const resetAfterCapture = () => {
      if (!this.isRunCurrent(runId) || this.state !== 'processing') return
      this.finishRun(runId)
      this.resetToIdle({ keepOverlay: showFailure })
    }
    if (captureStop) {
      void captureStop
        .catch((error) => {
          addRuntimeEvent('warn', 'recorder', 'Failed to stop capture after recognition failure', { error: String(error) })
        })
        .finally(resetAfterCapture)
    } else {
      resetAfterCapture()
    }

    void writeFailedRun(this.history, snapshot, {
      failReason: friendlyFailure.detail,
      failReasonCode: providerFailReasonCode(friendlyFailure.code),
    }).then((hasSavedAudio) => {
      if (showFailure) this.overlayService.updateFailureRecovery(hasSavedAudio ? 'history' : 'none', runId)
    })
  }

  // ── Recording lifecycle ──

  /**
   * Outer safety net for a start that throws before the microphone opens.
   *
   * Everything after openRunCapture runs inside startRecordingInner's own try, including the wait
   * for the start context, prompt routing and the selection lookup through prepareStartContext.
   * The synchronous setup before it — the overlay, the microphone monitor and the insertion-target
   * capture — can still throw out of startRecordingInner. Such a throw used to escape through
   * `void this.startRecording()` and leave the start handshake set forever, so every later PTT
   * press was ignored until restart. Release it and return to idle for any setup failure.
   */
  async startRecording(trigger?: StartTrigger) {
    try {
      await this.startRecordingInner(trigger)
    } catch (error) {
      const runId = this.activeRunId
      addRuntimeEvent('error', 'recorder', 'Failed to start recording', {
        error: String(error),
        stage: 'setup',
        runId,
      })
      // Release the start handshake so the next press is accepted, and return to idle.
      this.preStartAudio.discard()
      if (runId !== 0) {
        this.finishRun(runId)
        this.connection.retireSession()
      }
      this.startHandshake.reset()
      this.outputMute.restore()
      this.overlayService.showError(t('recorder.startFailed'))
      this.resetToIdle({ keepOverlay: true })
    }
  }

  private admitStart(provider: TranscriptionProvider, providerMode: WorkMode): boolean {
    const localRefusal = this.admission.refuseLocalDictation(providerMode)
    if (localRefusal) {
      this.overlayService.showError(localRefusal)
      return false
    }
    if (
      this.admission.subtitlesActive
      || this.state !== 'idle'
      || this.startHandshake.isStarting()
      || this.processingTimeout.finalizingLateRunId !== 0
    ) {
      addRuntimeEvent('info', 'recorder', 'Ignored start-recording request', {
        state: this.state,
        locked: this.startHandshake.isStarting(),
        finalizingLateRunId: this.processingTimeout.finalizingLateRunId,
      })
      return false
    }

    // Not ready (for example, the server-mode backend is not connected): warn and do not enter
    // recording, so the overlay does not get stuck where it cannot be closed.
    if (!provider.isReady()) {
      addRuntimeEvent('warn', 'recorder', 'Provider not ready; ignored start-recording request', { mode: providerMode })
      this.overlayService.showError(providerNotReadyMessage(providerMode))
      this.connection.ensure()
      return false
    }
    return true
  }

  private logRunStart(input: {
    selectedMicId: string
    targetCapture: TextInsertionAttempt
    appContext: ActiveAppContext | null
    promptResolution: PromptResolution | null
    textContextLog: TextContextLog | null
    intent: RunIntent
  }) {
    const resolution = input.promptResolution
    const promptRouting = resolution ? {
      appId: resolution.appId,
      appName: resolution.appName,
      presetId: resolution.preset.id,
      presetName: resolution.preset.name,
      promptRuleId: resolution.matchedRule?.id,
      summary: resolution.summary,
    } : null
    addRuntimeEvent('info', 'recorder', 'Recording started', {
      micId: input.selectedMicId || 'default',
      ...(resolution && {
        preset: resolution.preset.id || resolution.preset.name || 'none',
        promptRouting,
      }),
      targetCapture: input.targetCapture,
      appContext: this.summarizeAppContext(input.appContext),
      intent: input.intent,
      // Reason codes and counts only; see describeTextContextForLog.
      ...(input.textContextLog && { textContext: input.textContextLog }),
    })
    if (promptRouting) {
      addRuntimeEvent('info', 'personalization', 'Prompt routing resolved', {
        appContext: this.summarizeAppContext(input.appContext),
        ...promptRouting,
      })
    }
  }

  private async abortFailedStart(
    runId: number,
    provider: TranscriptionProvider,
    error: unknown,
    capture: RunCaptureOpening | undefined,
  ) {
    this.run.acceptingAudio = false
    this.startHandshake.dropStopRequest()
    // Invalidate the pending route before stopping capture, even if teardown takes time.
    this.finishRun(runId)
    // A failed start must not leave system output muted.
    this.outputMute.restore()
    addRuntimeEvent('error', 'recorder', 'Failed to start recording', { error: String(error) })
    // Wait for an in-flight open or close, not the whole route lookup. The invalidated run
    // cannot open another stream while cleanup waits.
    const captureOperation = capture?.inFlight()
    let micFailed = false
    if (captureOperation) {
      try {
        await captureOperation
      } catch (captureError) {
        micFailed = captureError === error
        if (!micFailed) {
          addRuntimeEvent('warn', 'audio', 'Capture operation also failed during recording start', { error: String(captureError) })
        }
      }
    }
    try {
      await stopCapture()
    } catch (stopError) {
      addRuntimeEvent('warn', 'audio', 'Could not stop capture after a failed recording start', { error: String(stopError) })
    }
    this.connection.retireSession(provider)
    // Show the error in the overlay so the user knows what happened.
    this.overlayService.showError(t(micFailed ? 'recorder.microphoneUnavailable' : 'recorder.startFailed'))
    this.resetToIdle({ keepOverlay: true })
  }

  // This run keeps the AI settings it started with: changing them mid-recording must not
  // change what this run does or what the overlay says. A command on selected text always runs
  // AI, regardless of the short-speech threshold.
  private freezeRunAiConfig() {
    const policy = runIntentPolicy(this.run.intent, this.settings.current)
    const hasSelection = Boolean(this.run.appContext?.textContext?.selectedText)
    const runAi = {
      aiEnabled: policy.aiEnabled,
      aiMinDurationSec: hasSelection ? 0 : policy.aiMinDurationSec,
    }
    this.run.aiConfig = runAi
    return runAi
  }

  private async startRecordingInner(trigger?: StartTrigger) {
    const provider = this.provider
    const providerMode = provider.mode
    const intent = intentOfTrigger(trigger)
    // The key event is the origin when it is known; a start without one counts from its entry.
    const timeline = createStartTimeline(trigger?.receivedAtPerf ?? performance.now())
    if (!this.admitStart(provider, providerMode)) return
    timeline.mark('startEntered')

    // Before the new run is created, retire the old provider generation left over from the
    // timeout grace period; the existing connect flow below sets up a new socket for
    // ServerProvider, and Cloud/Local drop the old callbacks because of cancel.
    // The grace timer returns early once the context is retired, so this is the only place
    // that can still save the timed-out recording; it is started first and not awaited (the
    // new recording must not wait on disk). It works from the context snapshot alone, so the
    // run reset below cannot affect it.
    const timedOutContext = this.processingTimeout.takeTimedOutRun()
    if (timedOutContext) {
      void writeTimedOutRun(this.history, timedOutContext, 'new_recording')
      provider.cancel()
      this.finishRun(timedOutContext.runId)
    }

    const runId = ++this.runSequence
    this.activeRunId = runId
    this.run = createRunContext(providerMode, intent)
    this.startHandshake.begin()
    const startSession: StartCaptureSession = { runId, captureStop: null }
    this.startSession = startSession

    // Give the user immediate visual feedback; the overlay does not take focus, so the later
    // native context capture still targets the original window.
    // The first WebView was prewarmed during idle, so normally only a light show + emit remains.
    this.overlayService.showWaiting({ ask: intent === 'ask' })
    timeline.mark('overlayRequested')
    // Watches the system mute state early, before the microphone stream opens.
    this.microphone.begin(runId, this.settings.current.micId)

    const targetCapture = captureActiveInsertionTarget(undefined, {
      preserveExistingOnFailure: true,
    })
    const selectedMicId = this.settings.current.micId
    const intentPolicy = runIntentPolicy(intent, this.settings.current)
    const includeTextContext = intentPolicy.includeTextContext
    const needsUiaBeforeStart = intentPolicy.needsUiaBeforeStart
    const timing: RunStartTiming = {
      timeline,
      trigger: trigger?.source ?? 'other',
      keyToJsMs: trigger?.keyTimestampMs === undefined ? null : trigger.receivedAtMs - trigger.keyTimestampMs,
      providerMode,
      needsUiaBeforeStart,
      micKeepReady: this.settings.current.micKeepReady,
      logged: false,
    }
    this.run.startTiming = timing

    // The accumulator must be clean before the microphone opens: audio captured before
    // provider.start belongs to this recording, and a later reset would wipe it.
    this.preStartAudio.discard()
    this.recording.reset()
    resetWaveformBarState(this.overlayWaveState, this.overlayService.getBarCount(), 3)

    // The window capture, the full UI Automation capture, the provider connection and the
    // microphone start in parallel. Only provider.start waits for the start context, and it waits
    // for the window capture alone unless needsUiaBeforeStart: UI Automation waits on the target
    // application, so a busy app would otherwise hold recognition back for seconds. connect() waits
    // for neither.
    const captures = this.beginRecordingCaptures(runId, includeTextContext, timeline)
    const contextSetup = this.prepareStartContext({ runId, intent, needsUiaBeforeStart, ...captures }).then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    )

    let capture: RunCaptureOpening | undefined
    try {
      const captureCallbacks = {
        onData: (buffer: ArrayBuffer) => {
          if (!this.isRunCurrent(runId) || !this.run.captureReady) return
          if (this.audioAfterEarlyRelease()) return
          // Every accepted buffer marks, but only the first one counts. Before provider.start there
          // is nothing to write yet; the providerStarted mark checks again.
          timeline.mark('firstAudio')
          if (this.run.acceptingAudio) this.logStartTiming(timing, { requireFirstAudio: true })
          if (this.recording.sentSamples === 0) {
            console.log('[ptt-diag] first onData buffer', {
              byteLength: buffer.byteLength,
              samples: buffer.byteLength / PCM_BYTES_PER_SAMPLE,
            })
          }
          this.recording.addChunk(buffer)
          if (this.run.acceptingAudio) provider.sendAudio(buffer)
          else this.preStartAudio.push(buffer)
        },
        onVolume: undefined,
        onFrame: (pcmFrame: Int16Array) => {
          if (!this.isRunCurrent(runId) || !this.run.captureReady) return
          if (this.audioAfterEarlyRelease()) return
          const level = this.recording.addFrame(pcmFrame)
          // The waveform and microphone warnings belong to the listening presentation, which
          // starts only once the microphone and the provider are both ready.
          if (this.state !== 'recording') return
          const bars = computeBarsFromPCM(pcmFrame, this.overlayWaveState, {
            barCount: this.overlayService.getBarCount(),
            minHeight: 3,
            maxHeight: 18,
          })
          this.overlayService.pushListeningBars(bars)
          this.microphone.feed(classifyMicLevel(level.rms, level.framePeak), pcmFrame.length)
        },
      }

      capture = openRunCapture({
        selectedMicId,
        isCurrent: () => this.isRunCurrent(runId),
        callbacks: captureCallbacks,
        noiseSuppression: () => this.settings.current.noiseSuppression,
        micBoost: () => this.settings.current.micBoost,
        preparedPlan: this.preparedMicPlan,
        onStep: (step) => timeline.mark(step),
      })
      startSession.capture = capture
      // Audio is accepted only once the final capture is open; the first stream of an
      // unmapped default route is abandoned and must never reach the provider or History.
      const captureOpened = capture.opened.then((result) => {
        if (result && this.isRunCurrent(runId)) {
          this.run.captureReady = true
          timeline.mark('captureOpened')
        }
        return result
      })

      // Any of these can fail; Promise.all does not cancel the other branch. The catch below
      // invalidates this run before stopping capture so a late resolver cannot open its route.
      const [, captureResult] = await Promise.all([
        Promise.resolve(provider.connect(this.buildProviderCallbacks())).then(() => {
          timeline.mark('providerConnected')
        }),
        captureOpened,
      ])
      if (!this.isRunCurrent(runId)) {
        await this.stopStartCaptureFor(runId)
        return
      }
      if (!captureResult) {
        await this.stopStartCaptureFor(runId)
        return
      }

      const { label } = captureResult.captureResult
      if (this.settings.current.micKeepReady && label) {
        void bridge.holdMicEndpoint(label).catch((error) => {
          addRuntimeEvent('warn', 'audio', 'Failed to hold the microphone endpoint ready', { error: String(error) })
        })
      }

      // The listening presentation needs only the microphone and the provider connection, not the
      // start context.
      this.run.startPerf = performance.now()
      if (!this.transition('recording')) {
        this.startHandshake.release()
        await this.stopStartCaptureFor(runId)
        this.connection.retireSession(provider)
        this.finishRun(runId)
        this.resetToIdle()
        return
      }
      this.overlayService.startListeningTicker(runId)
      timeline.mark('listening')
      this.microphone.captureOpened(captureResult, selectedMicId)
      // If this run streams live text, show the bubble placeholder as soon as recording starts,
      // so it does not pop up and resize mid-recording. Read the provider/WorkspaceId live:
      // otherwise a stale cache after a provider switch would show the bubble for a
      // non-streaming model too.
      void this.applyStreamingActive()
      // The ready tone has already been triggered; mute system output a little later so the
      // tone itself is not muted.
      if (this.settings.current.muteSystemAudio) this.outputMute.schedule()
      this.hotkeys.armLimit()

      // A release latched before listening started: no more audio belongs to this run, and the
      // stop follows provider.start below. No hold time is known, so the stop passes 0.
      const stopRequestedDuringStart = this.startHandshake.release()
      if (stopRequestedDuringStart) {
        this.run.earlyReleaseAtPerf = 0
        this.overlayService.stopListeningTicker()
        addRuntimeEvent('info', 'recorder', 'Key released before the recording started; stopping after start')
      }

      const prepared = await contextSetup
      if (!this.isRunCurrent(runId)) {
        await this.stopStartCaptureFor(runId)
        return
      }
      if (!prepared.ok) throw prepared.error
      timeline.mark('startContextReady')

      const { activeAppContext, normalizedContext, promptResolution, selectionAiConfig } = prepared.value
      const textContext = normalizedContext.textContext
      this.run.appContext = normalizedContext.appContext
      this.run.promptResolution = promptResolution

      this.logRunStart({
        selectedMicId,
        targetCapture,
        appContext: normalizedContext.appContext,
        promptResolution,
        textContextLog: normalizedContext.textContextLog,
        intent,
      })

      const runAi = this.freezeRunAiConfig()
      const promptOpts = buildStartOptions({
        runId,
        ai: runAi,
        promptResolution,
        settings: this.settings.current,
        appContext: activeAppContext,
        textContext,
        selectionAiConfig,
        disableAiCause: intentPolicy.disableAiCause,
      })

      const started = provider.start(promptOpts)
      if (!started) {
        throw new Error('sendStart failed')
      }
      timeline.mark('providerStarted')
      this.logStartTiming(timing, { requireFirstAudio: true })
      if (this.run.aiConfig) {
        // Freeze the provider-reported AI capability after its route is frozen for this run.
        this.run.aiConfig = {
          ...this.run.aiConfig,
          providerAiExpected: provider.runAiExpected?.(),
        }
      }
      this.run.acceptingAudio = true
      // The start is complete; from here the run is a normal live recording.
      this.startSession = null
      // Audio captured before the start is part of this recording: hand it to the provider
      // before any live chunk, so the provider receives the phrases in the order spoken.
      this.preStartAudio.flush((buffer) => provider.sendAudio(buffer))
      addRuntimeEvent('info', 'recorder', 'Start sent; audio capture beginning')

      // Check if the key release arrived before provider.start: while it waited for the
      // microphone, the connection or the start context.
      if (this.run.earlyReleaseAtPerf !== null) {
        await this.stopRecording()
        return
      }

    } catch (error) {
      if (!this.isRunCurrent(runId)) {
        await this.stopStartCaptureFor(runId)
        return
      }
      await this.abortFailedStart(runId, provider, error, capture)
    }
  }

  /**
   * Requests both native captures of the recording target in the same tick, and caches the run's
   * insertion probe from them.
   *
   * The window capture answers from Win32 data alone. The full capture also reads UI Automation,
   * which waits on the target application. Their handlers are attached here, so a rejection is
   * never unhandled even when provider.start does not wait for the full capture.
   *
   * `run.probeResult` is set from the window probe at once when that probe is decisive, and from
   * the full probe when it lands. `run.probeReady` resolves with the full probe, or null when the
   * full capture fails.
   */
  private beginRecordingCaptures(runId: number, includeTextContext: boolean, timeline: StartTimeline) {
    const windowCapture = bridge.getRecordingWindow()
    const fullCapture = bridge.getRecordingContext(includeTextContext)
    void windowCapture.then(
      (capture) => {
        timeline.mark('windowContextReady')
        this.cacheWindowProbe(runId, capture)
      },
      () => undefined,
    )
    this.run.probeReady = fullCapture.then(
      (capture) => {
        timeline.mark('fullContextReady')
        return this.cacheFullProbe(runId, capture)
      },
      () => null,
    )
    return { windowCapture, fullCapture }
  }

  /**
   * An undecided window probe may rest on the process-name fallback only, so it is never cached:
   * the insertion waits for the full probe instead. A decisive one cannot change when UI
   * Automation answers. A full probe that landed first is kept. A capture of a finished run must
   * not write into a newer one.
   */
  private cacheWindowProbe(runId: number, capture: unknown) {
    if (!isRecordingCapture(capture)) return
    const probe = capture.probe as unknown as ProbeResult
    if (!probe.decisive || !this.isRunCurrent(runId) || this.run.probeResult !== null) return
    this.run.probeResult = probe
    this.logCachedProbe(probe, 'window')
  }

  private cacheFullProbe(runId: number, capture: unknown): ProbeResult | null {
    if (!isRecordingCapture(capture)) return null
    const probe = capture.probe as unknown as ProbeResult
    if (this.isRunCurrent(runId)) {
      this.run.probeResult = probe
      this.logCachedProbe(probe, 'full')
    }
    return probe
  }

  private logCachedProbe(probe: ProbeResult, source: 'window' | 'full') {
    addRuntimeEvent('info', 'recorder', 'Insertion probe cached at recording start', {
      source,
      probeId: probe.probeId,
      hwnd: probe.hwnd,
      focusHwnd: probe.focusHwnd,
      editable: probe.editable,
      decisive: probe.decisive,
      process: probe.process,
      verdict: probe.verdict,
    })
  }

  /**
   * Resolves everything provider.start needs, while the microphone and the provider connection
   * start in parallel. Prompt routing and the selection service need the captured context, so
   * they run here instead of blocking the listening presentation.
   *
   * The context comes from the window capture, so a busy target application cannot delay the
   * start, unless `needsUiaBeforeStart`: the text context and automationId rules need the full
   * capture. If the window capture fails, the start waits for the full capture as it did before
   * there was a window capture.
   */
  private async prepareStartContext(input: {
    runId: number
    intent: RunIntent
    needsUiaBeforeStart: boolean
    windowCapture: Promise<RecordingCapture>
    fullCapture: Promise<RecordingCapture>
  }): Promise<PreparedStartContext> {
    let activeAppContext: ActiveAppContext | null = null
    let recordingContextFailed = false
    let windowCaptured = false
    if (!input.needsUiaBeforeStart) {
      try {
        const windowCapture = await input.windowCapture
        // A canceled or superseded start must not write its capture into a newer run.
        if (!this.isRunCurrent(input.runId)) {
          throw new Error('recording start was superseded')
        }
        activeAppContext = appContextOf(windowCapture)
        windowCaptured = true
      } catch (error) {
        if (!this.isRunCurrent(input.runId)) throw error
        addRuntimeEvent('warn', 'recorder', 'Recording window capture failed; waiting for the full capture', {
          error: String(error),
        })
      }
    }
    if (!windowCaptured) {
      try {
        const recordingContext = await input.fullCapture
        // A canceled or superseded start must not write its capture into a newer run.
        if (!this.isRunCurrent(input.runId)) {
          throw new Error('recording start was superseded')
        }
        activeAppContext = appContextOf(recordingContext)
      } catch (error) {
        if (!this.isRunCurrent(input.runId)) throw error
        activeAppContext = null
        recordingContextFailed = true
      }
    }
    const policy = runIntentPolicy(input.intent, this.settings.current)
    const normalizedContext = normalizeRecordingContext(activeAppContext, {
      featureOn: this.settings.current.contextAwareWriting,
      aiOn: policy.aiEnabled,
      captureFailed: recordingContextFailed,
    })
    const promptResolution = policy.routePrompt ? resolveRunPrompt({
      appContext: normalizedContext.appContext,
      textContext: normalizedContext.textContext,
      settings: this.settings.current,
    }) : null

    // Freeze the selection-edit service for this run: editing settings mid-recording must not
    // change the model an in-flight request uses. The lookup needs a usable selection, so the
    // common dictation path pays only the selection check.
    const selectionAiConfig = policy.aiEnabled
      ? await loadSelectionAiConfig(normalizedContext.textContext)
      : null

    return {
      activeAppContext,
      normalizedContext,
      promptResolution,
      selectionAiConfig,
    }
  }

  /**
   * Writes the start-timing record of a run once, after provider.start: when the first audio buffer
   * has arrived, or when the run ends first (`requireFirstAudio: false`, at a stop or a cancel).
   * A run that never reached provider.start writes none.
   */
  private logStartTiming(timing: RunStartTiming | null, options: { requireFirstAudio: boolean }) {
    if (!timing || timing.logged) return
    const marks = timing.timeline.marks()
    if (marks.providerStarted === undefined) return
    if (options.requireFirstAudio && marks.firstAudio === undefined) return
    timing.logged = true
    addRuntimeEvent('info', 'recorder', 'Recording start timing', {
      trigger: timing.trigger,
      keyToJsMs: timing.keyToJsMs,
      firstStartInSession: !this.startTimingRecorded,
      providerMode: timing.providerMode,
      needsUiaBeforeStart: timing.needsUiaBeforeStart,
      micKeepReady: timing.micKeepReady,
      marks,
    })
    this.startTimingRecorded = true
  }

  /** True while this run must drop audio because PTT was released before provider.start. */
  private audioAfterEarlyRelease() {
    return this.run.earlyReleaseAtPerf !== null || this.startHandshake.isStopRequested()
  }

  private async stopRecording() {
    if (this.state !== 'recording') {
      addRuntimeEvent('info', 'recorder', 'Ignored stop-recording request', { state: this.state })
      return
    }

    const runId = this.activeRunId
    if (!this.isRunCurrent(runId)) return

    // A run stopped before its first audio buffer still gets its start-timing record. A release
    // before provider.start writes nothing here: the stop that the start continuation makes right
    // after provider.start writes it.
    this.logStartTiming(this.run.startTiming, { requireFirstAudio: false })

    // Listening starts before provider.start. A release in that gap must not stop a provider
    // that has not started: freeze the hold time and the overlay timer at the release, drop
    // the audio that arrives from now on, and let the start continuation stop the run right
    // after provider.start succeeds.
    if (!this.run.acceptingAudio) {
      if (this.run.earlyReleaseAtPerf === null) this.run.earlyReleaseAtPerf = performance.now()
      this.overlayService.stopListeningTicker()
      addRuntimeEvent('info', 'recorder', 'Key released before the recording started; stopping after start')
      return
    }

    this.microphone.end()
    this.overlayService.stopListeningTicker()
    addRuntimeEvent('info', 'recorder', 'Recording stopped')

    try { await stopCapture() } catch (error) {
      addRuntimeEvent('error', 'recorder', 'Failed to stop audio capture', { error: String(error) })
    }
    // Esc may have invalidated the run while stopCapture was pending; provider.stop must not run then.
    if (this.state !== 'recording' || !this.isRunCurrent(runId)) return

    // The capture has stopped; return the system output to its state before the mute.
    this.outputMute.restore()

    const audioDur = this.recording.audioDurationSec()
    // An early release freezes the measured hold at the release moment instead of counting the
    // wait for provider.start. A release latched before listening has no hold time (0), so the
    // accumulator later falls back to the audio duration.
    const releasePerf = this.run.earlyReleaseAtPerf
    const wallTimeSec = releasePerf === 0
      ? 0
      : elapsedSecFromPerf(this.run.startPerf, releasePerf ?? performance.now())
    const pttHoldMs = wallTimeSec * 1000
    this.recording.markStopped(wallTimeSec)
    console.log('[ptt-diag] stopRecording', {
      audioSentSamples: this.recording.sentSamples,
      audioDurSec: audioDur.toFixed(2),
      wallTimeSec: wallTimeSec.toFixed(2),
      durationRatio: pttHoldMs > 0 ? (audioDur / wallTimeSec).toFixed(3) : 'N/A',
    })

    // Consistency check: the PCM duration should be close to the actual key-hold time.
    const durationRatio = wallTimeSec > 0 ? audioDur / wallTimeSec : 1
    if (wallTimeSec > 1 && (durationRatio > 2.0 || durationRatio < 0.3)) {
      addRuntimeEvent('warn', 'recorder', 'Unexpected audio byte count; sample rate may not match', {
        audioDurSec: audioDur.toFixed(2),
        wallTimeSec: wallTimeSec.toFixed(2),
        durationRatio: durationRatio.toFixed(3),
        audioSentSamples: this.recording.sentSamples,
        recordedChunksCount: this.recording.chunks.length,
        recordedChunksTotalBytes: this.recording.chunks.reduce((s, c) => s + c.byteLength, 0),
      })
      // Audio is no longer discarded here; it is kept so the user can replay and re-recognize it.
    }
    if (audioDur < 0.5) {
      addRuntimeEvent('info', 'recorder', 'Recording shorter than 0.5s; canceled provider and discarded audio')
      this.connection.retireSession()
      this.finishRun(runId)
      this.resetToIdle()
      return
    }

    // The short-speech threshold can only be decided here because the duration is known only
    // after the recording ends. audioDur counts samples already sent while recording (not audio
    // buffered locally), so it does not affect the upload: Server mode still streams as before.
    //
    // Local and Cloud API providers decide AI in their own post-ASR request, using the threshold
    // frozen in their start options. This stop flag is for Server mode, whose AI runs immediately
    // after ASR and leaves no client-side gap, so the conclusion travels with stop. The overlay
    // indicator uses the same start-frozen settings: changing the AI toggle or threshold mid-run
    // must not change what this run does or what the overlay says.
    // Production cannot stop without a start (the state guard above), so this neutral fallback
    // is only for a seam/test-driven stop.
    const runAi = this.run.aiConfig ?? { aiEnabled: false, aiMinDurationSec: 0 }
    const skipAiForShortSpeech = runAi.aiMinDurationSec > 0
      && audioDur < runAi.aiMinDurationSec
    // The overlay reflects this run's start-frozen AI setup (AI on and at/above the start-time
    // minimum), not the live settings.
    const aiEligibleForThisRun = runAi.aiEnabled && !skipAiForShortSpeech && runAi.providerAiExpected !== false

    this.provider.stop({
      pttHoldMs,
      disableAi: skipAiForShortSpeech || undefined,
      disableAiCause: skipAiForShortSpeech ? 'below_min_duration' : undefined,
      audioStats: this.recording.audioStats(),
    })
    addRuntimeEvent('info', 'recorder', 'Stop sent', {
      audioSec: audioDur,
      pttHoldMs: Math.round(pttHoldMs),
      aiMinDurationSec: runAi.aiMinDurationSec || undefined,
      skipAiForShortSpeech: skipAiForShortSpeech || undefined,
    })

    if (!this.transition('processing')) {
      this.finishRun(runId)
      this.resetToIdle()
      return
    }
    this.run.processingCancelable = true

    const processingTimeoutMs = this.computeProcessingTimeoutMs(audioDur)
    addRuntimeEvent('info', 'recorder', 'Entered processing', {
      audioSec: audioDur,
      timeoutMs: processingTimeoutMs,
    })
    this.overlayService.showThinking(audioDur, runId, { ai: aiEligibleForThisRun })
    this.processingTimeout.armTimer(
      processingTimeoutMs,
      () => this.handleProcessingTimeout(runId, { audioDur, processingTimeoutMs }),
    )
  }

  private summarizeAppContext(context: ActiveAppContext | null) {
    return _summarizeAppContext(context)
  }

  /** The stopped run as its result will need it, now or after a timeout. Read synchronously, so a
   *  later await cannot mix in another run. */
  private snapshotRun(): RunSnapshot {
    const { intent, promptResolution, appContext, probeResult, probeReady } = this.run
    return {
      runId: this.activeRunId,
      intent,
      workMode: this.provider.mode,
      ...this.recording.snapshot(),
      promptResolution: promptResolution ? { ...promptResolution } : null,
      appContext: appContext ? { ...appContext } : null,
      probeResult: probeResult ? { ...probeResult } : null,
      probeReady,
      providerAiExpected: this.run.aiConfig?.providerAiExpected,
    }
  }

  private computeProcessingTimeoutMs(audioDurationSec: number) {
    return _computeProcessingTimeoutMs(audioDurationSec, this.provider.mode)
  }
}
