import * as bridge from '../bridge'
import { stopCapture } from '../audio'
import { getProvider, type TranscriptionProvider, type TranscriptionCallbacks, type ASRResult, type FinalResult, type WorkMode } from '../transcription'
import { loadSelectionAiConfig } from '../transcription/selectionAi'
import { DEEPGRAM_KEYTERM_LIMIT, type AsrWarningCode } from '../transcription/types'
import { isStreamingDisplayReady } from '@/lib/asrModels'
import {
  getPromptPresets,
  getSetting,
  setActivePresetId,
  type HistoryFailReasonCode,
  type PromptPreset,
} from '../store'
import { setActivePresetKnown } from '../../stores/activePreset'
import { addRuntimeEvent } from '../debugLog'
import { PCM_BYTES_PER_SAMPLE } from '../pcmFormat'
import { invoke } from '@tauri-apps/api/core'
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
import type { PromptResolution, UserStats } from '../personalization/types'
import type { PTTEventPayload, RecorderState, SubtitleOverlayPayload } from './types'
import { MAX_RECORDING_SEC, RECORDING_COUNTDOWN_SEC } from './types'
import {
  summarizeAppContext as _summarizeAppContext,
  isModifierPTTSetting as _isModifierPTTSetting,
  computeProcessingTimeoutMs as _computeProcessingTimeoutMs,
  classifyMicLevel,
  emptyResultAsrProvider,
  type MicLevel,
} from './helpers'
import {
  advanceVolume,
  applySystemMuteReport,
  createVolumeState,
  dropSystemMuteClue,
  resetVolumeMute,
  resetVolumeTracking,
  type VolumeEffect,
  type VolumeState,
} from './volumeMonitor'
import { StartHandshake } from './startHandshake'
import { RunHistoryWriter } from './runHistoryWriter'
import { buildRunHistoryMetadata, type RunHistoryMetadata } from './runHistoryMetadata'
import { ResultDelivery } from './resultDelivery'
import {
  LATE_FINAL_GRACE_MS,
  ProcessingTimeout,
  type TimedOutProcessingContext,
} from './processingTimeout'
import { RecorderSettings } from './recorderSettings'
import { createRunContext, type RunContext, type RunSnapshot } from './runContext'
import { buildStartOptions, normalizeRecordingContext, resolveRunPrompt } from './runStartInputs'
import { openRunCapture, type OpenedRunCapture, type RunCaptureOpening } from './runCapture'
import { RecordingAccumulator } from './recordingAccumulator'
import { t } from '@/i18n'
import { describeProviderError } from '@/lib/errorMessages'
import { describeMicSource, micSourceChanged } from './micSourceReminder'
import { classifyActiveMic, rememberWorkingMic } from '../micRouting'
import { ServerNotConfiguredError, WebSocketConnectError } from '../runtimeConfig'
import { type TextContextLog } from '../contextAware'

type StateTransition =
  | ['idle', 'recording']
  | ['recording', 'processing']
  | ['recording', 'idle']
  | ['processing', 'idle']

const VALID_TRANSITIONS: StateTransition[] = [
  ['idle', 'recording'],
  ['recording', 'processing'],
  ['recording', 'idle'],
  ['processing', 'idle'],
]

const MODIFIER_PTT_RELEASE_GUARD_MS = 200
const MIC_MUTED_AUTO_CANCEL_MS = 3000

function classifyHistoryProviderFailure(message: string): HistoryFailReasonCode {
  const code = describeProviderError(message).code
  switch (code) {
    case 'provider_timeout':
    case 'provider_unreachable':
    case 'provider_bad_key':
    case 'provider_insufficient_balance':
    case 'provider_invalid_audio':
    case 'provider_bad_request':
    case 'provider_forbidden':
    case 'provider_rate_limit':
    case 'provider_no_model':
    case 'server_quota_exceeded':
    case 'server_busy':
    case 'server_asr_unavailable':
    case 'server_timeout':
    case 'server_recognition_failed':
    case 'local_asr_failed':
      return code
    default:
      return 'provider_failed'
  }
}

interface ResetToIdleOptions {
  keepOverlay?: boolean
  preserveLateFinalContext?: boolean
}

/** Test-only typed seam over the recorder internals that the recorder unit
 *  tests seed and inspect. Every delegation in testSeam() is a real member
 *  access, so renaming a private field or method breaks the build inside the
 *  seam instead of letting the tests drift silently. Never use it in
 *  production code. */
export interface RecorderOrchestratorTestSeam {
  state: RecorderState
  activeRunId: number
  activeRunAiConfig: { aiEnabled: boolean; aiMinDurationSec: number; providerAiExpected?: boolean } | null
  audioSentSamples: number
  wallTimeAtStopSec: number
  recordedChunks: ArrayBuffer[]
  finalHandledInCurrentRun: boolean
  processingTimeoutId: ReturnType<typeof setTimeout> | null
  cachedProbeResult: ProbeResult | null
  currentActiveAppContext: ActiveAppContext | null
  currentPromptResolution: PromptResolution | null
  cachedPresets: PromptPreset[]
  cachedUserStats: UserStats
  finalizingLateRunId: number
  timedOutProcessingContext: TimedOutProcessingContext | null
  osMicMuted: boolean
  recordStartPerf: number
  startRecordingLock: boolean
  readonly activeFallbackToken: number
  readonly cachedAiEnabled: boolean
  readonly cachedMicId: string
  readonly subtitleModeActive: boolean
  readonly overlayService: OverlayService
  freezeRunAiConfig(): void
  buildProviderCallbacks(): TranscriptionCallbacks
  startRecording(): Promise<void>
  stopRecording(): Promise<void>
  cancelRecording(token: number, options?: { showCanceled?: boolean; reason?: 'user' | 'mic_muted_timeout' }): Promise<void>
  scheduleMicMutedAutoCancel(runId: number): void
}

export class RecorderOrchestrator {
  private state: RecorderState = 'idle'
  private onStateChange: ((s: RecorderState) => void) | null = null
  private initialized = false
  /** Blocks dictation bridge events during subtitles; startRecording, ensureConnection, reconnectProvider, acquireSystemAudio, and toast/preset suppression retain their own checks. */
  private subtitleModeActive = false
  private activeSubtitleMode: WorkMode | null = null
  private fileTranscriptionReservation: { blockedMode: WorkMode } | null = null
  private fileTranscriptionAdmissionReady = false
  private providerConnection: Promise<void> | null = null
  private runSequence = 0
  private activeRunId = 0
  private run: RunContext = createRunContext()
  private readonly recording = new RecordingAccumulator()
  /** Guards against re-entrant startRecording calls during async setup and latches an early PTT release. */
  private readonly startHandshake = new StartHandshake()
  private readonly processingTimeout = new ProcessingTimeout({
    isRunCurrent: (runId) => this.isRunCurrent(runId),
    onGraceExpired: (context) => this.handleLateFinalGraceExpired(context),
  })
  private readonly history = new RunHistoryWriter((runId) => this.isRunCurrent(runId))

  private handsFreeMode = false
  private pttSuppressed = false
  private lastToggleTime = 0
  private lastPTTUpAt = 0
  private lastPTTUpUsedModifier = false

  /** Last successfully opened input route in this app process. Kept in memory on purpose. */
  private lastMicSourceIdentity: string | null = null
  readonly settings = new RecorderSettings()
  /** 标记本次录音是否已施加系统静音，用于配对恢复。 */
  private systemMuteApplied = false
  /** 延迟静音定时器（等提示音播完再静音）。 */
  private systemMuteTimerId: ReturnType<typeof setTimeout> | null = null

  private readonly overlayWaveState = createWaveformBarState()
  private readonly overlayService = new OverlayService(() => this.getLiveElapsedSec())
  private readonly delivery = new ResultDelivery(
    {
      overlay: this.overlayService,
      paste: new PasteService(),
      history: this.history,
      settings: this.settings,
    },
    {
      isRunCurrent: (runId) => this.isRunCurrent(runId),
      settleRun: (runId, options) => this.settleRun(runId, options),
      closeCancelWindow: () => { this.run.processingCancelable = false },
      waitForModifierRelease: () => this.waitForModifierPTTReleaseIfNeeded(),
    },
  )
  private get provider(): TranscriptionProvider { return getProvider() }
  /** 5-minute auto-stop timer for hands-free mode */
  private handsFreeAutoStopId: ReturnType<typeof setTimeout> | null = null
  /** 系统确认麦克风静音后的自动取消计时器，避免悬浮窗无限停留。 */
  private micMutedAutoCancelId: ReturnType<typeof setTimeout> | null = null
  /** 静音探测代次：实际打开设备的复核必须覆盖较早发起的预检查结果。 */
  private micMuteProbeSequence = 0
  /** Volume warning state machine and the system-mute clue; see volumeMonitor.ts. */
  private volume: VolumeState = createVolumeState()

  setStateListener(cb: (s: RecorderState) => void) {
    this.onStateChange = cb
  }

  getState() {
    return this.state
  }

  /** Test-only seam used by the recorder unit tests; see RecorderOrchestratorTestSeam. */
  testSeam(): RecorderOrchestratorTestSeam {
    return RecorderOrchestrator.buildTestSeam(this)
  }

  /** Kept separate so the object-literal accessors close over the instance
   *  parameter instead of an aliased `this`. */
  private static buildTestSeam(recorder: RecorderOrchestrator): RecorderOrchestratorTestSeam {
    return {
      get state() { return recorder.state },
      set state(value) { recorder.state = value },
      get activeRunId() { return recorder.activeRunId },
      set activeRunId(value) { recorder.activeRunId = value },
      get activeRunAiConfig() { return recorder.run.aiConfig },
      set activeRunAiConfig(value) { recorder.run.aiConfig = value },
      get audioSentSamples() { return recorder.recording.sentSamples },
      set audioSentSamples(value) { recorder.recording.sentSamples = value },
      get wallTimeAtStopSec() { return recorder.recording.wallTimeAtStopSec },
      set wallTimeAtStopSec(value) { recorder.recording.wallTimeAtStopSec = value },
      get recordedChunks() { return recorder.recording.chunks },
      set recordedChunks(value) { recorder.recording.chunks = value },
      get finalHandledInCurrentRun() { return recorder.run.completion === 'settled' },
      set finalHandledInCurrentRun(value) { recorder.run.completion = value ? 'settled' : 'open' },
      get processingTimeoutId() { return recorder.processingTimeout.timerId },
      set processingTimeoutId(value) { recorder.processingTimeout.timerId = value },
      get cachedProbeResult() { return recorder.run.probeResult },
      set cachedProbeResult(value) { recorder.run.probeResult = value },
      get currentActiveAppContext() { return recorder.run.appContext },
      set currentActiveAppContext(value) { recorder.run.appContext = value },
      get currentPromptResolution() { return recorder.run.promptResolution },
      set currentPromptResolution(value) { recorder.run.promptResolution = value },
      get cachedPresets() { return recorder.settings.current.presets },
      set cachedPresets(value) { recorder.settings.setPromptPresets(value) },
      get cachedUserStats() { return recorder.settings.current.userStats },
      set cachedUserStats(value) { recorder.settings.setUserStats(value) },
      get finalizingLateRunId() { return recorder.processingTimeout.finalizingLateRunId },
      set finalizingLateRunId(value) { recorder.processingTimeout.finalizingLateRunId = value },
      get timedOutProcessingContext() { return recorder.processingTimeout.timedOutContext },
      set timedOutProcessingContext(value) { recorder.processingTimeout.timedOutContext = value },
      get osMicMuted() { return recorder.volume.systemMuteConfirmed },
      set osMicMuted(value) { recorder.volume = { ...recorder.volume, systemMuteConfirmed: value } },
      get recordStartPerf() { return recorder.run.startPerf },
      set recordStartPerf(value) { recorder.run.startPerf = value },
      get startRecordingLock() { return recorder.startHandshake.isStarting() },
      set startRecordingLock(value) { if (value) recorder.startHandshake.begin(); else recorder.startHandshake.reset() },
      get activeFallbackToken() { return recorder.overlayService.cardToken },
      get cachedAiEnabled() { return recorder.settings.current.aiEnabled },
      get cachedMicId() { return recorder.settings.current.micId },
      get subtitleModeActive() { return recorder.subtitleModeActive },
      get overlayService() { return recorder.overlayService },
      freezeRunAiConfig: () => { recorder.freezeRunAiConfig() },
      buildProviderCallbacks: () => recorder.buildProviderCallbacks(),
      startRecording: () => recorder.startRecording(),
      stopRecording: () => recorder.stopRecording(),
      cancelRecording: (token, options) => recorder.cancelRecording(token, options),
      scheduleMicMutedAutoCancel: (runId) => recorder.scheduleMicMutedAutoCancel(runId),
    }
  }

  setFileTranscriptionAdmissionReady(ready: boolean) {
    this.fileTranscriptionAdmissionReady = ready
  }

  reserveFileTranscription() {
    if (this.fileTranscriptionReservation) throw new Error(t('filesBusy'))
    const mode = this.provider.mode
    const localDictationActive = this.run.mode === 'local'
      || (this.run.mode === null && mode === 'local' && (
        this.state !== 'idle'
        || this.startHandshake.isStarting()
        || this.activeRunId !== 0
        || this.processingTimeout.isBusy()
      ))
    if (localDictationActive || this.activeSubtitleMode === 'local') throw new Error(t('filesBusy'))
    this.fileTranscriptionReservation = { blockedMode: mode }
  }

  releaseFileTranscription() {
    this.fileTranscriptionReservation = null
  }

  assertLocalSystemAudioAdmission() {
    if (!this.fileTranscriptionAdmissionReady) throw new Error(t('filesUnavailable'))
    if (this.subtitleModeActive && this.provider.mode === 'local') this.activeSubtitleMode = 'local'
    if (this.fileTranscriptionReservation) throw new Error(t('filesBusy'))
  }

  private isRunCurrent(runId: number) {
    return runId !== 0 && this.activeRunId === runId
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
    }
  }

  /** Finishes a delivered run; while the recorder is still processing it, also returns to idle.
   *  The run of a late final is already idle. */
  private settleRun(runId: number, options?: ResetToIdleOptions) {
    this.finishRun(runId)
    if (this.state === 'processing') this.resetToIdle(options)
  }

  /** If "mute system audio while recording" is enabled, mute system output after the ready tone
   *  finishes. The delay is slightly longer than the tone (~150 ms) so the tone itself is not muted. */
  private scheduleSystemMuteIfEnabled() {
    if (!this.settings.current.muteSystemAudio) return
    this.clearSystemMuteTimer()
    this.systemMuteTimerId = setTimeout(() => {
      this.systemMuteTimerId = null
      // 若此时已不在录音（短按等），不再静音，避免残留
      if (this.state !== 'recording') return
      this.applySystemMute()
    }, 250)
  }

  private applySystemMute() {
    if (this.systemMuteApplied) return
    this.systemMuteApplied = true
    void bridge.muteSystemOutput().catch((e) => {
      this.systemMuteApplied = false
      addRuntimeEvent('warn', 'recorder', 'Failed to mute system audio', { error: String(e) })
    })
  }

  private clearSystemMuteTimer() {
    if (this.systemMuteTimerId) {
      clearTimeout(this.systemMuteTimerId)
      this.systemMuteTimerId = null
    }
  }

  /** 恢复系统输出到静音前的状态，并清除挂起的静音定时器。 */
  private restoreSystemMuteIfNeeded() {
    this.clearSystemMuteTimer()
    if (!this.systemMuteApplied) return
    this.systemMuteApplied = false
    void bridge.restoreSystemOutput().catch((e) => {
      addRuntimeEvent('warn', 'recorder', 'Failed to restore system audio', { error: String(e) })
    })
  }

  /** Short message shown when the provider is not ready, by current work mode. */
  private notReadyMessage(): string {
    switch (this.provider.mode) {
      case 'server':
        return t('recorder.serverDisconnected')
      case 'local':
        return t('recorder.modelNotDownloaded')
      default:
        return t('recorder.serviceNotReady')
    }
  }

  /** 通过快捷键切换当前润色模式，并在空闲时用悬浮窗提示。 */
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
      if (this.state === 'idle' && !this.subtitleModeActive) {
        this.overlayService.showPresetSwitched(target.name)
      }
      addRuntimeEvent('info', 'recorder', 'Cleanup preset switched by shortcut', { presetId, name: target.name })
      // 持久化放到后台，不阻塞 UI 反馈
      void setActivePresetId(presetId)
    } catch (error) {
      addRuntimeEvent('error', 'recorder', 'Cleanup preset switch failed', { error: String(error) })
    }
  }

  /** 临时禁用/启用 PTT（用于欢迎向导热键确认步骤） */
  setPttSuppressed(suppressed: boolean) {
    this.pttSuppressed = suppressed
  }

  /** Dictation bridge events are ignored while the subtitle session owns the provider and overlay. */
  private dictationEventHandler<T>(handler: (payload: T) => void): (payload: T) => void {
    return (payload) => {
      if (this.subtitleModeActive) return
      handler(payload)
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

  async acquireSystemAudio(): Promise<void> {
    const mode = this.provider.mode
    if (this.subtitleModeActive || this.state !== 'idle' || this.startHandshake.isStarting()
      || this.processingTimeout.isBusy() || this.activeRunId !== 0) {
      throw new Error(t('systemAudio.busy'))
    }
    if (mode === 'local' && !this.fileTranscriptionAdmissionReady) throw new Error(t('filesUnavailable'))
    if (mode === 'local' && this.fileTranscriptionReservation) throw new Error(t('filesBusy'))
    // Reserve shared provider/overlay ownership before any IPC can let a hotkey through.
    this.subtitleModeActive = true
    this.activeSubtitleMode = mode
    this.overlayService.stopListeningTicker()
    this.overlayService.resetStreamingText()
    this.overlayService.resetWarnings()
    await this.overlayService.hide()
    if (this.providerConnection) await this.providerConnection
    this.provider.disconnect()
  }

  async releaseSystemAudio(): Promise<void> {
    if (!this.subtitleModeActive) return
    let reconnectFailed = false
    try {
      await this.refreshRuntimeSettings()
      await this.provider.connect(this.buildProviderCallbacks())
    } catch (error) {
      addRuntimeEvent('warn', 'recorder', 'Dictation provider reconnect after subtitles failed', { error: String(error) })
      reconnectFailed = true
    } finally {
      // Keep ownership through refresh and reconnect; neither can affect a newer subtitle session.
      this.subtitleModeActive = false
      this.activeSubtitleMode = null
    }
    if (reconnectFailed) this.ensureConnection()
  }

  async init() {
    if (this.initialized) return
    this.initialized = true

    startInsertionTargetTracking()
    await this.refreshRuntimeSettings()
    // Static machine info is collected once at startup and not awaited, so it does not delay the
    // connection (clientMeta is nullable; null while collecting is harmless).
    void this.settings.ensureClientRuntimeInfo()
    this.ensureConnection()

    // 快捷键切换润色模式（由 Rust global_shortcut 触发）
    void bridge.listen('switch-preset', (event: unknown) => {
      const payload = (event as { payload?: { presetId?: string } })?.payload
      const presetId = payload?.presetId
      if (presetId) void this.handlePresetSwitch(presetId)
    })

    bridge.onEscapeAction(({ mode, token }) => {
      if (mode === 'cancel_recording') {
        // Esc 可能在录音 stop 已发起、事件尚在 dispatcher 队列时到达；若此时已进入
        // 可逆 processing，沿用同一 run token 取消，避免用户明明按了却被竞态吞掉。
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

    bridge.onPTTDown(this.dictationEventHandler((payload?: unknown) => {
      this.notePTTDown(payload)
      this.logPTTEvent('down', payload)
      if (this.pttSuppressed || this.handsFreeMode) {
        addRuntimeEvent('info', 'ptt', 'event:down ignored', {
          ...this.getPTTEventContext(payload),
          ignoreReason: this.pttSuppressed ? 'ptt_suppressed' : 'hands_free_mode',
        })
        return
      }
      if (this.state === 'idle') {
        addRuntimeEvent('info', 'ptt', 'event:down accepted -> startRecording', this.getPTTEventContext(payload))
        void this.startRecording()
        return
      }
      addRuntimeEvent('info', 'ptt', 'event:down ignored', {
        ...this.getPTTEventContext(payload),
        ignoreReason: 'state_not_idle',
      })
    }))

    bridge.onPTTUp(this.dictationEventHandler((payload?: unknown) => {
      this.notePTTUp(payload)
      this.logPTTEvent('up', payload)
      if (this.pttSuppressed || this.handsFreeMode) {
        addRuntimeEvent('info', 'ptt', 'event:up ignored', {
          ...this.getPTTEventContext(payload),
          ignoreReason: this.pttSuppressed ? 'ptt_suppressed' : 'hands_free_mode',
        })
        return
      }
      if (this.state === 'recording') {
        addRuntimeEvent('info', 'ptt', 'event:up accepted -> stopRecording', this.getPTTEventContext(payload))
        void this.stopRecording()
        return
      }
      // PTT up arrived while startRecording is still initializing (state is still 'idle')
      if (this.startHandshake.isStarting()) {
        addRuntimeEvent('info', 'ptt', 'event:up deferred — startRecording in progress', this.getPTTEventContext(payload))
        this.startHandshake.requestStop()
        return
      }
      addRuntimeEvent('info', 'ptt', 'event:up ignored', {
        ...this.getPTTEventContext(payload),
        ignoreReason: 'state_not_recording',
      })
    }))

    bridge.onPTTToggle(this.dictationEventHandler((payload?: unknown) => {
      this.logPTTEvent('toggle', payload)
      if (this.pttSuppressed || this.handsFreeMode) {
        addRuntimeEvent('info', 'ptt', 'event:toggle ignored', {
          ...this.getPTTEventContext(payload),
          ignoreReason: this.pttSuppressed ? 'ptt_suppressed' : 'hands_free_mode',
        })
        return
      }
      addRuntimeEvent('info', 'ptt', 'event:toggle accepted', this.getPTTEventContext(payload))
      this.pttToggle(false)
    }))

    bridge.onToggleHandsFree(this.dictationEventHandler((payload?: unknown) => {
      this.logPTTEvent('hands_free', payload)
      if (this.pttSuppressed) {
        addRuntimeEvent('info', 'ptt', 'event:hands_free ignored', {
          ...this.getPTTEventContext(payload),
          ignoreReason: 'ptt_suppressed',
        })
        return
      }
      addRuntimeEvent('info', 'ptt', 'event:hands_free accepted', this.getPTTEventContext(payload))
      this.pttToggle(true)
    }))

    // 9-minute warning from Rust keyboard hook (PTT hold mode)
    bridge.onPTTTimeoutWarning(() => {
      if (this.state === 'recording') {
        addRuntimeEvent('warn', 'recorder', 'Recording is approaching the five-minute limit')
        this.overlayService.showTimeoutWarning()
      }
    })
  }

  cleanup() {
    this.processingTimeout.clearTimer()
    this.clearMicMutedAutoCancelTimer()
    this.micMuteProbeSequence++
    this.overlayService.dispose()
    stopInsertionTargetTracking()
    void stopCapture().catch(() => { })
    this.provider.disconnect()
  }

  showAiEnabledToast(enabled: boolean) {
    if (this.state === 'idle' && !this.subtitleModeActive) this.overlayService.showAiCleanupToggled(enabled)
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

  async refreshRuntimeSettings() {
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

  /** 工作模式或服务地址变更后强制重连 provider。
   *  先断开旧连接再按新配置连接，确保连接状态与新地址一致（否则改错地址后仍显示"已连接"）。
   *  录音进行中不强制断开，避免打断当前会话。 */
  reconnectProvider() {
    if (this.subtitleModeActive) return
    if (this.state === 'idle') {
      this.provider.disconnect()
    }
    this.ensureConnection()
  }

  /** 仅刷新 overlay 显示设置（主题/长度/时长），不触碰录音相关缓存。
   *  用于外观设置页面，避免改个颜色就触发十几个 IPC 调用。 */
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

  private clearMicMutedAutoCancelTimer() {
    if (this.micMutedAutoCancelId) {
      clearTimeout(this.micMutedAutoCancelId)
      this.micMutedAutoCancelId = null
    }
  }

  private scheduleMicMutedAutoCancel(runId: number) {
    this.clearMicMutedAutoCancelTimer()
    const closeWhenReady = () => {
      this.micMutedAutoCancelId = null
      if (!this.isRunCurrent(runId) || !this.volume.systemMuteConfirmed) return
      if (this.state === 'idle' && this.startHandshake.isStarting()) {
        // Defensive: this timer is scheduled only after an audio frame arrives, so the recorder
        // should already be recording. If a future path schedules it before capture is ready,
        // retry instead of giving up here.
        this.micMutedAutoCancelId = setTimeout(closeWhenReady, 100)
        return
      }
      if (this.state !== 'recording') return
      addRuntimeEvent('info', 'recorder', 'Muted microphone warning timed out; recording will close automatically', {
        runId,
        timeoutMs: MIC_MUTED_AUTO_CANCEL_MS,
      })
      void this.cancelRecording(runId, { showCanceled: false, reason: 'mic_muted_timeout' })
    }
    this.micMutedAutoCancelId = setTimeout(closeWhenReady, MIC_MUTED_AUTO_CANCEL_MS)
  }

  /** 在采集链路初始化前查询系统静音状态；默认设备不经过可能很慢的设备枚举。 */
  private async checkConfiguredMicMuted(runId: number) {
    // 在任何异步操作之前占用代次；之后发起的实际设备复核可以可靠淘汰本次预检查。
    const probeSequence = ++this.micMuteProbeSequence
    // 空值与 Web Media 的 "default" 都表示跟随 Windows 当前默认录音端点。
    // 直接把 null 交给原生层查询该端点的 GetMute；deviceId 只用于定位，不参与静音判定。
    if (!this.settings.current.micId || this.settings.current.micId === 'default') {
      await this.checkMicMuted(null, runId, probeSequence)
      return
    }

    try {
      const devices = await navigator.mediaDevices.enumerateDevices()
      if (probeSequence !== this.micMuteProbeSequence || !this.isRunCurrent(runId)) return
      const inputs = devices.filter((device) => device.kind === 'audioinput')
      const selected = inputs.find((device) => device.deviceId === this.settings.current.micId)

      const label = selected?.label?.trim() || ''
      // 指定设备却无法取得名称时不能回退查系统默认端点，否则可能把另一支麦克风的状态报过来。
      if (!label) return
      await this.checkMicMuted(label, runId, probeSequence)
    } catch {
      // 预检查失败不影响录音；采集真正打开后还会用 MediaStreamTrack.label 再复核一次。
    }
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
      handsFreeMode: this.handsFreeMode,
    })
    this.processingTimeout.clearTimer()
    this.clearMicMutedAutoCancelTimer()
    this.micMuteProbeSequence++
    if (this.handsFreeAutoStopId) {
      clearTimeout(this.handsFreeAutoStopId)
      this.handsFreeAutoStopId = null
    }
    this.overlayService.stopListeningTicker()
    this.overlayService.resetWarnings()
    this.overlayService.resetStreamingText()
    // 安全网：若仍处于我们施加的系统静音中，确保恢复
    this.restoreSystemMuteIfNeeded()
    this.startHandshake.reset()
    this.run = createRunContext()
    this.handsFreeMode = false
    this.history.clearPending()
    this.volume = createVolumeState()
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

  private async persistFailureHistory(options: {
    runId: number
    audioDurationSec: number
    wallTimeSec: number
    audioChunks: ArrayBuffer[]
    historyMeta: RunHistoryMetadata
    failReason: string
    failReasonCode?: HistoryFailReasonCode
  }): Promise<boolean> {
    if (options.audioDurationSec < 0.5 || options.audioChunks.length === 0) return false

    const outcome = await this.history.write({
      runId: options.runId,
      mode: 'safetyNet',
      audioChunks: options.audioChunks,
      audioSaveFailureLog: 'Failed to save audio for recognition failure',
      writeFailureLog: 'Failed to write recognition failure to history',
      buildRecord: () => ({
        asrText: '',
        llmText: '',
        asrMs: 0,
        llmMs: 0,
        durationSec: options.wallTimeSec,
        audioDurationSec: options.audioDurationSec,
        charCount: 0,
        isEmpty: true,
        failReason: options.failReason,
        failReasonCode: options.failReasonCode,
        ...options.historyMeta,
      }),
    })
    return outcome.status === 'written' && Boolean(outcome.audioFilePath)
  }

  /**
   * Saves the recording of a run whose processing timed out to History, flagged as an empty
   * result, so the user can re-recognize it from there. It works only from the context snapshot,
   * so it stays valid after the run is finished and a newer run has started. Returns whether a
   * record with its audio file was written.
   */
  private async persistTimedOutRunHistory(
    ctx: TimedOutProcessingContext,
    trigger: 'grace_expired' | 'new_recording',
  ): Promise<boolean> {
    // Built before the write, so metadata that cannot be built leaves no audio file behind. A
    // failure here is logged like any failed write, so the promise never rejects and the
    // callers still finish the run.
    let historyMeta: RunHistoryMetadata
    try {
      historyMeta = buildRunHistoryMetadata(ctx.promptResolution, ctx.appContext, ctx.workMode)
    } catch (error) {
      addRuntimeEvent('warn', 'recorder', 'Failed to write timeout recovery history entry', { error: String(error) })
      return false
    }
    const outcome = await this.history.write({
      runId: ctx.runId,
      mode: 'safetyNet',
      audioChunks: ctx.audioChunks,
      audioSaveFailureLog: 'Failed to save audio for timeout recovery',
      writeFailureLog: 'Failed to write timeout recovery history entry',
      buildRecord: () => ({
        asrText: '',
        llmText: '',
        asrMs: 0,
        llmMs: 0,
        durationSec: ctx.wallTimeSec,
        audioDurationSec: ctx.audioDurationSec > 0 ? ctx.audioDurationSec : undefined,
        charCount: 0,
        isEmpty: true,
        failReason: t('recorder.processingTimeoutTitle'),
        failReasonCode: 'processing_timeout',
        ...historyMeta,
      }),
    })
    if (outcome.status !== 'written') return false
    addRuntimeEvent('info', 'recorder', 'Timed-out recording saved to history for retry', {
      audioSec: ctx.audioDurationSec,
      trigger,
    })
    return Boolean(outcome.audioFilePath)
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

    const canceledRunId = this.activeRunId
    // Leave recording and invalidate the run before any await: a PTT up arriving at the same
    // moment must not enter the normal stopRecording, and the provider's late partial/error is
    // dropped by the run guard.
    if (!this.transition('processing')) return
    this.run.completion = 'settled'
    this.run.processingCancelable = false
    this.overlayService.stopListeningTicker()
    this.restoreSystemMuteIfNeeded()
    this.recording.discardAudio()
    this.finishRun(canceledRunId)
    this.provider.cancel()

    addRuntimeEvent('info', 'recorder', 'Recording canceled', {
      runId: canceledRunId,
      mode: this.provider.mode,
      reason,
    })
    if (showCanceled) this.overlayService.showCanceled()

    try {
      await stopCapture()
    } catch (error) {
      addRuntimeEvent('warn', 'recorder', 'Failed to stop capture while canceling', { error: String(error) })
    } finally {
      // state 在停止采集期间保持 processing，阻止新录音复用同一个 capture；确认旧
      // capture 已结束后再回 idle。keepOverlay 保留短暂的“已取消”反馈。
      if (this.getState() === 'processing' && this.activeRunId === 0) {
        this.resetToIdle({ keepOverlay: showCanceled })
      }
      if (this.provider.mode === 'server') this.ensureConnection()
    }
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
    this.provider.cancel()
    this.recording.discardAudio()
    this.finishRun(canceledRunId)
    if (historyArtifact) {
      void this.history.discard(historyArtifact)
    }

    // token 与当前 run 在同一同步检查内通过后才允许提示“已取消”；旧队列动作不会影响新代次。
    addRuntimeEvent('info', 'recorder', 'Processing canceled by user', {
      runId: canceledRunId,
      mode: this.provider.mode,
    })
    this.overlayService.showCanceled()
    this.resetToIdle({ keepOverlay: true })

    // ServerProvider.cancel 会主动断开旧 socket，隔离可能迟到的服务端结果。
    if (this.provider.mode === 'server') this.ensureConnection()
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

    const {
      audioDurationSec: audioDur,
      wallTimeSec: wallSec,
      audioChunks,
      historyMeta,
    } = this.snapshotRunForHistory()
    const asrProvider = emptyResultAsrProvider(result)
    void (async () => {
      await this.history.write({
        runId,
        mode: 'revocable',
        audioChunks,
        audioSaveFailureLog: 'Failed to save audio for empty result',
        writeFailureLog: 'Failed to write empty result to history',
        buildRecord: () => ({
          asrText: '',
          llmText: '',
          asrMs: result.asrMs || 0,
          llmMs: 0,
          durationSec: wallSec,
          audioDurationSec: audioDur > 0 ? audioDur : undefined,
          asrDurationSec: result.durationSec > 0 ? result.durationSec : undefined,
          charCount: 0,
          isEmpty: true,
          // The call itself succeeded; it just produced no text. This reason must stay
          // distinguishable from the error reasons of the failure path: the former most
          // likely means the user really did not speak, the latter means the call failed.
          failReason: t('recorder.noTranscript'),
          failReasonCode: 'no_transcript',
          aiSource: result.aiSource,
          aiStatus: result.aiStatus,
          ...(asrProvider !== undefined && { asrProvider }),
          ...historyMeta,
        }),
      })

      if (!this.isRunCurrent(runId)) return
      this.overlayService.showNoSpeech({
        reason: 'asr_empty',
        mode: this.provider.mode,
        audioSec: Number(audioDur.toFixed(1)),
        asrMs: result.asrMs || 0,
        audioChunks: audioChunks.length,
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
    this.provider.cancel()
    if (this.provider.mode === 'server') this.ensureConnection()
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
    this.provider.cancel()
    if (this.provider.mode === 'server') this.ensureConnection()
    void this.persistTimedOutRunHistory(timedOutCtx, 'grace_expired').then((hasSavedAudio) => {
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
    const { audioDurationSec, wallTimeSec, audioChunks, historyMeta } = this.snapshotRunForHistory()
    const showFailure = audioDurationSec >= 0.5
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
      void this.persistFailureHistory({
        runId,
        audioDurationSec,
        wallTimeSec,
        audioChunks,
        historyMeta,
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
      this.restoreSystemMuteIfNeeded()
      this.transition('processing')
    }

    // Snapshot this run before capture cleanup and archival proceed independently.
    const {
      audioDurationSec: audioDur,
      wallTimeSec: wallSec,
      audioChunks,
      historyMeta,
    } = this.snapshotRunForHistory()
    const showFailure = audioDur >= 0.5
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

    void this.persistFailureHistory({
      runId,
      audioDurationSec: audioDur,
      wallTimeSec: wallSec,
      audioChunks,
      historyMeta,
      failReason: friendlyFailure.detail,
      failReasonCode: classifyHistoryProviderFailure(msg),
    }).then((hasSavedAudio) => {
      if (showFailure) this.overlayService.updateFailureRecovery(hasSavedAudio ? 'history' : 'none', runId)
    })
  }

  // ── Connection management ──

  private ensureConnection() {
    if (this.subtitleModeActive || this.provider.isReady()) return
    const connection = this.provider.connect(this.buildProviderCallbacks()).catch((err) => {
      if (err instanceof ServerNotConfiguredError) {
        addRuntimeEvent('warn', 'websocket', 'No server address is configured; not reconnecting')
        return
      }
      // The socket was created, so websocket.ts already schedules its own backoff reconnect, or the close was intentional.
      // A second 5 s loop here would double the attempts and the log lines. Failures before a socket exists
      // (settings reads, a bad URL) still retry below.
      if (err instanceof WebSocketConnectError) {
        addRuntimeEvent('warn', 'websocket', 'Preconnection failed; websocket auto-reconnect will retry', { error: String(err) })
        return
      }
      addRuntimeEvent('warn', 'websocket', 'Preconnection failed; retrying in 5s', { error: String(err) })
      setTimeout(() => this.ensureConnection(), 5000)
    })
    this.providerConnection = connection
    void connection.finally(() => { if (this.providerConnection === connection) this.providerConnection = null })
  }

  // ── Recording lifecycle ──

  /**
   * Outer safety net for the preparation stage.
   *
   * startRecordingInner's own try/catch only covers provider connection and audio
   * capture. A throw earlier — context capture, prompt routing, malformed stored
   * data — previously escaped through `void this.startRecording()` and left the start
   * handshake set forever, so every later PTT press was ignored until restart.
   * Release it and return to idle for any setup failure.
   */
  async startRecording() {
    try {
      await this.startRecordingInner()
    } catch (error) {
      const runId = this.activeRunId
      addRuntimeEvent('error', 'recorder', 'Failed to start recording', {
        error: String(error),
        stage: 'setup',
        runId,
      })
      this.startHandshake.reset()
      this.restoreSystemMuteIfNeeded()
      if (runId !== 0) {
        this.finishRun(runId)
        this.provider.cancel()
      }
      this.overlayService.showError(t('recorder.startFailed'))
      this.resetToIdle({ keepOverlay: true })
    }
  }

  private admitStart(provider: TranscriptionProvider, providerMode: WorkMode): boolean {
    if (providerMode === 'local' && !this.fileTranscriptionAdmissionReady) {
      addRuntimeEvent('info', 'recorder', 'Ignored local start while file transcription admission is restoring')
      this.overlayService.showError(t('filesUnavailable'))
      return false
    }
    if (providerMode === 'local' && this.fileTranscriptionReservation) {
      addRuntimeEvent('info', 'recorder', 'Ignored local start while file transcription owns local admission', {
        blockedMode: this.fileTranscriptionReservation.blockedMode,
      })
      this.overlayService.showError(t('filesBusy'))
      return false
    }
    if (
      this.subtitleModeActive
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
      this.handsFreeMode = false
      addRuntimeEvent('warn', 'recorder', 'Provider not ready; ignored start-recording request', { mode: providerMode })
      this.overlayService.showError(this.notReadyMessage())
      this.ensureConnection()
      return false
    }
    return true
  }

  private logRunStart(input: {
    selectedMicId: string
    targetCapture: TextInsertionAttempt
    appContext: ActiveAppContext | null
    promptResolution: PromptResolution
    textContextLog: TextContextLog | null
  }) {
    addRuntimeEvent('info', 'recorder', 'Recording started', {
      micId: input.selectedMicId || 'default',
      preset: input.promptResolution.preset.id || input.promptResolution.preset.name || 'none',
      targetCapture: input.targetCapture,
      appContext: this.summarizeAppContext(input.appContext),
      promptRouting: {
        appId: input.promptResolution.appId,
        appName: input.promptResolution.appName,
        presetId: input.promptResolution.preset.id,
        presetName: input.promptResolution.preset.name,
        promptRuleId: input.promptResolution.matchedRule?.id,
        summary: input.promptResolution.summary,
      },
      // Reason codes and counts only; see describeTextContextForLog.
      ...(input.textContextLog && { textContext: input.textContextLog }),
    })
    addRuntimeEvent('info', 'personalization', 'Prompt routing resolved', {
      appContext: this.summarizeAppContext(input.appContext),
      appId: input.promptResolution.appId,
      appName: input.promptResolution.appName,
      presetId: input.promptResolution.preset.id,
      presetName: input.promptResolution.preset.name,
      promptRuleId: input.promptResolution.matchedRule?.id,
      summary: input.promptResolution.summary,
    })
  }

  /**
   * Hands-free runs have no held key, so this timer enforces MAX_RECORDING_SEC: warn
   * RECORDING_COUNTDOWN_SEC before the limit, then stop. A held PTT key is released at the same
   * limit by the Rust keyboard hook's hard_timeout_release.
   */
  private armHandsFreeTimer() {
    if (!this.handsFreeMode) return
    this.handsFreeAutoStopId = setTimeout(() => {
      if (this.state === 'recording' && this.handsFreeMode) {
        addRuntimeEvent('warn', 'recorder', 'Hands-free recording is approaching the five-minute limit')
        this.overlayService.showTimeoutWarning()
        // Auto-stop after 1 more minute
        this.handsFreeAutoStopId = setTimeout(() => {
          if (this.state === 'recording' && this.handsFreeMode) {
            addRuntimeEvent('warn', 'recorder', 'Hands-free recording reached five minutes and stopped automatically')
            void this.stopRecording()
          }
        }, RECORDING_COUNTDOWN_SEC * 1000)
      }
      // Derived from the same constants as the limit, so changing the limit cannot leave the
      // reminder at the old time.
    }, (MAX_RECORDING_SEC - RECORDING_COUNTDOWN_SEC) * 1000)
  }

  private announceCaptureSource(runId: number, opened: OpenedRunCapture, selectedMicId: string) {
    const activeMic = opened.captureResult
    const avoidedVirtual = opened.plan.reason === 'virtual_avoided'
    const micSource = describeMicSource(
      activeMic,
      selectedMicId,
      t('mic.title'),
      avoidedVirtual ? 'avoided-virtual' : undefined,
    )
    if (micSourceChanged(this.lastMicSourceIdentity, micSource.identity)) {
      this.lastMicSourceIdentity = micSource.identity
      const label = avoidedVirtual
        ? t('mic.avoidedVirtualHint', { name: micSource.label })
        : micSource.label
      this.overlayService.showMicSourceHint({ mode: micSource.mode, label })
      addRuntimeEvent('info', 'recorder', 'Input source reminder shown', {
        mode: micSource.mode,
        label,
      })
    }
    // The early mute result describes the original Windows default, not its replacement.
    if (avoidedVirtual) {
      this.volume = dropSystemMuteClue(this.volume)
    }
    const probeSequence = ++this.micMuteProbeSequence
    if (activeMic.label || !avoidedVirtual) {
      void this.checkMicMuted(activeMic.label || null, runId, probeSequence)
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
    this.restoreSystemMuteIfNeeded()
    addRuntimeEvent('error', 'recorder', 'Failed to start recording', { error: String(error) })
    // Wait for an in-flight open or close, not the whole route lookup. The invalidated run
    // cannot open another stream while cleanup waits.
    const captureOperation = capture?.inFlight()
    if (captureOperation) {
      try {
        await captureOperation
      } catch (captureError) {
        if (captureError !== error) {
          addRuntimeEvent('warn', 'audio', 'Capture operation also failed during recording start', { error: String(captureError) })
        }
      }
    }
    try {
      await stopCapture()
    } catch (stopError) {
      addRuntimeEvent('warn', 'audio', 'Could not stop capture after a failed recording start', { error: String(stopError) })
    }
    provider.cancel()
    // Show the error in the overlay so the user knows what happened.
    const errMsg = String(error)
    if (errMsg.includes('麦克风') || errMsg.includes('microphone') || errMsg.includes('audio')) { // i18n-allow: matches the underlying Chinese error text
      this.overlayService.showError(t('recorder.microphoneUnavailable'))
    } else {
      this.overlayService.showError(t('recorder.startFailed'))
    }
    this.resetToIdle({ keepOverlay: true })
  }

  // This run keeps the AI settings it started with: changing them mid-recording must not
  // change what this run does or what the overlay says.
  private freezeRunAiConfig() {
    const runAi = {
      aiEnabled: this.settings.current.aiEnabled,
      aiMinDurationSec: this.settings.current.aiMinDurationSec,
    }
    this.run.aiConfig = runAi
    return runAi
  }

  private async startRecordingInner() {
    const provider = this.provider
    const providerMode = provider.mode
    if (!this.admitStart(provider, providerMode)) return

    // Before the new run is created, retire the old provider generation left over from the
    // timeout grace period; the existing connect flow below sets up a new socket for
    // ServerProvider, and Cloud/Local drop the old callbacks because of cancel.
    // The grace timer returns early once the context is retired, so this is the only place
    // that can still save the timed-out recording; it is started first and not awaited (the
    // new recording must not wait on disk). It works from the context snapshot alone, so the
    // run reset below cannot affect it.
    const timedOutContext = this.processingTimeout.takeTimedOutRun()
    if (timedOutContext) {
      void this.persistTimedOutRunHistory(timedOutContext, 'new_recording')
      provider.cancel()
      this.finishRun(timedOutContext.runId)
    }

    const runId = ++this.runSequence
    this.activeRunId = runId
    this.run = createRunContext(providerMode)
    this.startHandshake.begin()
    this.clearMicMutedAutoCancelTimer()
    this.volume = resetVolumeMute(this.volume)

    // Give the user immediate visual feedback; the overlay does not take focus, so the later
    // native context capture still targets the original window.
    // The first WebView was prewarmed during idle, so normally only a light show + emit remains.
    this.overlayService.showWaiting()
    // Do not wait for context capture, provider connection, or AudioWorklet initialization:
    // read the system mute flag early so the first PCM frame can arbitrate it immediately
    // (the flag alone is not enough; see systemMutePending in volumeMonitor.ts).
    void this.checkConfiguredMicMuted(runId)

    const targetCapture = captureActiveInsertionTarget(undefined, {
      preserveExistingOnFailure: true,
    })
    let activeAppContext: ActiveAppContext | null
    let recordingContextFailed = false
    try {
      // AI is the only consumer of editor text. If cleanup is off, do not read the text even when
      // the preference remains enabled, so the privacy boundary matches actual behavior.
      const includeTextContext = this.settings.current.contextAwareWriting && this.settings.current.aiEnabled
      const recordingContext = await bridge.getRecordingContext(includeTextContext)
      activeAppContext = recordingContext.appContext as unknown as ActiveAppContext
      this.run.probeResult = recordingContext.probe as unknown as ProbeResult
      addRuntimeEvent('info', 'recorder', 'Insertion probe cached at recording start', {
        probeId: this.run.probeResult.probeId,
        hwnd: this.run.probeResult.hwnd,
        focusHwnd: this.run.probeResult.focusHwnd,
        editable: this.run.probeResult.editable,
        process: this.run.probeResult.process,
        verdict: this.run.probeResult.verdict,
      })
    } catch {
      activeAppContext = null
      this.run.probeResult = null
      recordingContextFailed = true
    }
    const normalizedContext = normalizeRecordingContext(activeAppContext, {
      featureOn: this.settings.current.contextAwareWriting,
      aiOn: this.settings.current.aiEnabled,
      captureFailed: recordingContextFailed,
    })
    const textContext = normalizedContext.textContext
    const textContextLog = normalizedContext.textContextLog
    this.run.appContext = normalizedContext.appContext
    this.run.promptResolution = resolveRunPrompt({
      appContext: normalizedContext.appContext,
      textContext,
      settings: this.settings.current,
    })

    // Freeze the selection-edit service for this run: editing settings mid-recording must not
    // change the model an in-flight request uses. The lookup needs a usable selection, so the
    // common dictation path pays only the selection check. A run canceled or superseded while
    // the lookup is in flight must not continue to start the provider.
    const selectionAiConfig = this.settings.current.aiEnabled ? await loadSelectionAiConfig(textContext) : null
    if (!this.isRunCurrent(runId)) return

    const selectedMicId = this.settings.current.micId
    this.logRunStart({
      selectedMicId,
      targetCapture,
      appContext: normalizedContext.appContext,
      promptResolution: this.run.promptResolution,
      textContextLog,
    })

    this.run.completion = 'open'
    this.recording.reset()
    this.volume = resetVolumeTracking(this.volume)
    resetWaveformBarState(this.overlayWaveState, this.overlayService.getBarCount(), 3)

    const runAi = this.freezeRunAiConfig()
    const promptOpts = buildStartOptions({
      runId,
      ai: runAi,
      promptResolution: this.run.promptResolution,
      settings: this.settings.current,
      appContext: activeAppContext,
      textContext,
      selectionAiConfig,
    })

    let capture: RunCaptureOpening | undefined
    try {
      const captureCallbacks = {
        onData: (buffer: ArrayBuffer) => {
          if (!this.isRunCurrent(runId) || !this.run.acceptingAudio) return
          if (this.recording.sentSamples === 0) {
            console.log('[ptt-diag] first onData buffer', {
              byteLength: buffer.byteLength,
              samples: buffer.byteLength / PCM_BYTES_PER_SAMPLE,
            })
          }
          this.recording.addChunk(buffer)
          provider.sendAudio(buffer)
        },
        onVolume: undefined,
        onFrame: (pcmFrame: Int16Array) => {
          if (!this.isRunCurrent(runId) || !this.run.acceptingAudio) return
          const level = this.recording.addFrame(pcmFrame)
          const bars = computeBarsFromPCM(pcmFrame, this.overlayWaveState, {
            barCount: this.overlayService.getBarCount(),
            minHeight: 3,
            maxHeight: 18,
          })
          this.overlayService.pushListeningBars(bars)
          this.updateVolumeWarning(classifyMicLevel(level.rms, level.framePeak), pcmFrame.length)
        },
      }

      capture = openRunCapture({
        selectedMicId,
        isCurrent: () => this.isRunCurrent(runId),
        callbacks: captureCallbacks,
        noiseSuppression: () => this.settings.current.noiseSuppression,
      })

      // Provider connection and microphone setup run in parallel, but start is sent only after
      // both complete. Promise.all does not cancel the other branch; the catch below invalidates
      // this run before stopping capture so a late resolver cannot open its route.
      const [, captureResult] = await Promise.all([
        provider.connect(this.buildProviderCallbacks()),
        capture.opened,
      ])
      if (!this.isRunCurrent(runId)) {
        return
      }
      if (!captureResult) return

      const activeMic = captureResult.captureResult
      this.run.capture = {
        label: activeMic.label,
        isVirtual: classifyActiveMic(activeMic.label, captureResult.endpoints),
      }
      if (this.settings.current.micKeepReady && activeMic.label) {
        void bridge.holdMicEndpoint(activeMic.label).catch((error) => {
          addRuntimeEvent('warn', 'audio', 'Failed to hold the microphone endpoint ready', { error: String(error) })
        })
      }

      // Both WebSocket and mic are ready — send start command
      const started = provider.start(promptOpts)
      if (!started) {
        throw new Error('sendStart failed')
      }
      if (this.run.aiConfig) {
        // Freeze the provider-reported AI capability after its route is frozen for this run.
        this.run.aiConfig = {
          ...this.run.aiConfig,
          providerAiExpected: provider.runAiExpected?.(),
        }
      }
      this.run.acceptingAudio = true
      addRuntimeEvent('info', 'recorder', 'Start sent; audio capture beginning')

      // Audio capture is now active — transition to recording state and show audio bars
      this.run.startPerf = performance.now()
      if (!this.transition('recording')) {
        this.startHandshake.release()
        provider.cancel()
        this.finishRun(runId)
        this.resetToIdle()
        if (providerMode === 'server') this.ensureConnection()
        return
      }
      const stopRequested = this.startHandshake.release()
      // If this run streams live text, show the bubble placeholder as soon as recording starts,
      // so it does not pop up and resize mid-recording. Read the provider/WorkspaceId live:
      // otherwise a stale cache after a provider switch would show the bubble for a
      // non-streaming model too.
      void this.applyStreamingActive()
      this.overlayService.startListeningTicker(runId)
      this.announceCaptureSource(runId, captureResult, selectedMicId)
      // The ready tone has already been triggered; mute system output a little later so the
      // tone itself is not muted.
      this.scheduleSystemMuteIfEnabled()
      this.armHandsFreeTimer()

      // Check if PTT up arrived while we were initializing
      if (stopRequested) {
        addRuntimeEvent('info', 'recorder', 'PTT released during initialization; stopping immediately')
        void this.stopRecording()
        return
      }

    } catch (error) {
      if (!this.isRunCurrent(runId)) return
      await this.abortFailedStart(runId, provider, error, capture)
    }
  }

  /** Feed one PCM frame into the volume monitor and apply its overlay/log effects. */
  private updateVolumeWarning(level: MicLevel, sampleCount: number) {
    const { state, effects } = advanceVolume(this.volume, {
      level,
      sampleCount,
      now: Date.now(),
      virtualMic: this.run.capture?.isVirtual === true,
    })
    this.volume = state
    for (const effect of effects) this.applyVolumeEffect(effect)
  }

  private applyVolumeEffect(effect: VolumeEffect) {
    switch (effect.type) {
      case 'os-mic-mute-confirmed':
        addRuntimeEvent('warn', 'recorder', 'Microphone is muted by the operating system (confirmed: audio is all-zero)')
        this.overlayService.showMicMutedAlert()
        this.scheduleMicMutedAutoCancel(this.activeRunId)
        break
      case 'os-mic-mute-dismissed':
        addRuntimeEvent('info', 'recorder', 'System reported the microphone as muted but audio is flowing; ignoring the flag')
        break
      case 'confirmed-mute-cleared':
        this.clearMicMutedAutoCancelTimer()
        this.overlayService.clearWarning()
        break
      case 'warning-cleared':
        this.overlayService.clearWarning()
        break
      case 'no-signal-warning':
        addRuntimeEvent('warn', 'recorder', 'No microphone signal detected; device may be wrong or unavailable')
        this.overlayService.showNoSignalWarning({ virtualMic: effect.virtualMic })
        break
      case 'low-volume-warning':
        addRuntimeEvent('warn', 'recorder', 'Microphone volume is low')
        this.overlayService.showLowVolumeWarning()
        break
      case 'voice-detected':
        if (this.run.capture?.isVirtual === false) {
          void rememberWorkingMic(this.run.capture.label)
        }
        break
    }
  }

  /**
   * Query the system microphone mute flag at recording start and keep it as a **clue** for the
   * red "microphone is muted" high alert; the alert itself waits until audio frames confirm
   * all-zero PCM (see systemMutePending in volumeMonitor.ts) because the system flag can lie.
   * The clue is trusted only when the device can be located reliably (the system default, or a
   * unique name match for the selected device); otherwise (a specific device without a name, or
   * several same-named devices) the result is ignored and the signal-based amber hint takes over.
   */
  private async checkMicMuted(
    activeDeviceLabel: string | null,
    runId: number,
    probeSequence: number,
  ) {
    try {
      // Query the endpoint that this getUserMedia call actually opened instead of guessing from
      // the setting value or deviceId. When the name cannot be matched uniquely, Rust returns
      // matched=false and the signal-based detection remains the fallback.
      const res = await invoke<{ matched: boolean; muted: boolean }>('get_mic_mute_state', {
        deviceLabel: activeDeviceLabel,
      })
      // The later actual-device re-check wins; stale probes, stale runs, and runs where speech
      // was already heard must not raise the alert.
      if (probeSequence !== this.micMuteProbeSequence || !this.isRunCurrent(runId)) return
      if (this.state !== 'recording' && !(this.state === 'idle' && this.startHandshake.isStarting())) return
      if (this.volume.hasDetectedVoice || !res.matched) return

      // For a muted report, record the clue only, no UI: wait for audio frames to confirm
      // all-zero PCM (see volumeMonitor.ts). A pending or confirmed clue is never re-armed,
      // because both the pre-check and the actual-device re-check reach this point.
      const report = applySystemMuteReport(this.volume, res.muted)
      this.volume = report.state
      if (report.armed) {
        addRuntimeEvent('info', 'recorder', 'System reports the microphone endpoint is muted; waiting for audio to confirm')
      }
      // A "not muted" report means the actually opened endpoint differs from the pre-check, or the
      // user unmuted during setup: it drops the clue and clears a confirmed mute with its auto-close timer.
      for (const effect of report.effects) this.applyVolumeEffect(effect)
    } catch { /* A failed query must not affect recording; signal-based detection is the fallback. */ }
  }

  private async stopRecording() {
    if (this.state !== 'recording') {
      addRuntimeEvent('info', 'recorder', 'Ignored stop-recording request', { state: this.state })
      return
    }

    const runId = this.activeRunId
    this.clearMicMutedAutoCancelTimer()

    if (!this.isRunCurrent(runId)) return

    this.overlayService.stopListeningTicker()
    addRuntimeEvent('info', 'recorder', 'Recording stopped')

    try { await stopCapture() } catch (error) {
      addRuntimeEvent('error', 'recorder', 'Failed to stop audio capture', { error: String(error) })
    }
    // stopCapture 等待期间用户可能按 Esc 使 run 失效；此时绝不能继续 provider.stop。
    if (this.state !== 'recording' || !this.isRunCurrent(runId)) return

    // 采集已停止，恢复系统输出到静音前的状态
    this.restoreSystemMuteIfNeeded()

    const audioDur = this.recording.audioDurationSec()
    const pttHoldMs = elapsedSecFromPerf(this.run.startPerf) * 1000
    const wallTimeSec = pttHoldMs / 1000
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
      this.provider.cancel()
      this.finishRun(runId)
      this.resetToIdle()
      if (this.provider.mode === 'server') this.ensureConnection()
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

  // ── Toggle / hands-free ──

  private pttToggle(isHandsFree = false) {
    if (this.subtitleModeActive) return
    const now = Date.now()
    if (now - this.lastToggleTime < 500) {
      addRuntimeEvent('info', 'ptt', 'Ignored toggle request', {
        isHandsFree,
        ignoreReason: 'cooldown',
        recorderState: this.state,
      })
      return
    }
    this.lastToggleTime = now

    if (this.state === 'idle') {
      if (isHandsFree) {
        this.handsFreeMode = true
        this.pttSuppressed = true
        setTimeout(() => { this.pttSuppressed = false }, 500)
      }
      addRuntimeEvent('info', 'ptt', 'toggle -> startRecording', {
        isHandsFree,
        recorderState: this.state,
      })
      void this.startRecording()
      return
    }

    if (this.state === 'recording') {
      if (isHandsFree || !this.handsFreeMode) {
        this.handsFreeMode = false
        addRuntimeEvent('info', 'ptt', 'toggle -> stopRecording', {
          isHandsFree,
          recorderState: this.state,
        })
        void this.stopRecording()
      }
      return
    }

    addRuntimeEvent('info', 'ptt', 'Ignored toggle request', {
      isHandsFree,
      ignoreReason: 'state_not_toggleable',
      recorderState: this.state,
      handsFreeMode: this.handsFreeMode,
    })
  }

  private getPTTEventContext(payload?: unknown) {
    const p = (payload && typeof payload === 'object')
      ? (payload as PTTEventPayload)
      : {}
    return {
      source: p.source || 'unknown',
      keycode: p.keycode,
      rawcode: p.rawcode,
      modifiers: {
        alt: p.altKey,
        ctrl: p.ctrlKey,
        shift: p.shiftKey,
      },
      reason: p.reason,
      pttSetting: p.pttSetting,
      timestamp: p.timestamp,
      recorderState: this.state,
      handsFreeMode: this.handsFreeMode,
      pttSuppressed: this.pttSuppressed,
    }
  }

  private logPTTEvent(event: 'down' | 'up' | 'toggle' | 'hands_free', payload?: unknown) {
    addRuntimeEvent('info', 'ptt', `event:${event}`, this.getPTTEventContext(payload))
  }

  private notePTTDown(payload?: unknown) {
    const p = (payload && typeof payload === 'object')
      ? (payload as PTTEventPayload)
      : {}
    this.lastPTTUpUsedModifier = Boolean(
      p.altKey
      || p.ctrlKey
      || p.shiftKey
      || this.isModifierPTTSetting(p.pttSetting),
    )
  }

  private notePTTUp(payload?: unknown) {
    const p = (payload && typeof payload === 'object')
      ? (payload as PTTEventPayload)
      : {}
    this.lastPTTUpAt = Date.now()
    this.lastPTTUpUsedModifier = Boolean(
      p.altKey
      || p.ctrlKey
      || p.shiftKey
      || this.isModifierPTTSetting(p.pttSetting),
    )
  }

  private isModifierPTTSetting(pttSetting?: string) {
    return _isModifierPTTSetting(pttSetting)
  }

  private async waitForModifierPTTReleaseIfNeeded() {
    if (!this.lastPTTUpUsedModifier || this.lastPTTUpAt <= 0) return
    const elapsedMs = Date.now() - this.lastPTTUpAt
    if (elapsedMs >= MODIFIER_PTT_RELEASE_GUARD_MS) return
    const waitMs = MODIFIER_PTT_RELEASE_GUARD_MS - elapsedMs
    addRuntimeEvent('info', 'recorder', 'Waiting for modifier keys to settle before inserting text', {
      waitMs,
      lastPTTUpAt: this.lastPTTUpAt,
    })
    await new Promise((resolve) => setTimeout(resolve, waitMs))
  }

  private summarizeAppContext(context: ActiveAppContext | null) {
    return _summarizeAppContext(context)
  }

  /** The stopped run as its result will need it, now or after a timeout. */
  private snapshotRun(): RunSnapshot {
    const { promptResolution, appContext, probeResult } = this.run
    return {
      runId: this.activeRunId,
      workMode: this.provider.mode,
      ...this.recording.snapshot(),
      promptResolution: promptResolution ? { ...promptResolution } : null,
      appContext: appContext ? { ...appContext } : null,
      probeResult: probeResult ? { ...probeResult } : null,
    }
  }

  /** Recording measurements and History metadata of the current run, read synchronously so a
   *  later await cannot mix in another run. */
  private snapshotRunForHistory() {
    const { promptResolution, appContext } = this.run
    return {
      ...this.recording.snapshot(),
      historyMeta: buildRunHistoryMetadata(promptResolution, appContext, this.provider.mode),
    }
  }

  private computeProcessingTimeoutMs(audioDurationSec: number) {
    return _computeProcessingTimeoutMs(audioDurationSec, this.provider.mode)
  }
}
