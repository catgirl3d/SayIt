import * as bridge from '../bridge'
import { startCapture, stopCapture } from '../audio'
import { getProvider, type TranscriptionProvider, type TranscriptionCallbacks, type FinalResult, type WorkMode } from '../transcription'
import { loadSelectionAiConfig } from '../transcription/selectionAi'
import { DEEPGRAM_KEYTERM_LIMIT, type AsrWarningCode, type AiFailureReason } from '../transcription/types'
import { resolveServerModeAiProvider } from '../transcription/aiOutcome'
import {
  CUSTOM_ASR_PROVIDER,
  formatAsrHistoryProvider,
  formatCustomAsrHistoryProvider,
  isStreamingDisplayReady,
  resolveQwenOmniModel,
} from '@/lib/asrModels'
import {
  addHistory,
  deleteHistory,
  getActivePresetId,
  getPromptPresets,
  getSetting,
  recordUsage,
  setActivePresetId,
  type HistoryFailReasonCode,
  type HistoryRecord,
  type PromptPreset,
} from '../store'
import { setActivePresetKnown } from '../../stores/activePreset'
import { addRuntimeEvent } from '../debugLog'
import { PCM_BYTES_PER_SAMPLE, PCM_SAMPLE_RATE } from '../pcmFormat'
import { saveRecordingAudio } from '../audioFileService'
import { loadActiveHotwords } from '../hotwords/settings'
import { invoke } from '@tauri-apps/api/core'
import { createWaveformBarState, computeBarsFromPCM, resetWaveformBarState } from '../waveform'
import { elapsedSecFromPerf, pickVoiceDurationSec } from '../timeModel'
import {
  captureActiveInsertionTarget,
  clearCapturedInsertionTarget,
  startInsertionTargetTracking,
  stopInsertionTargetTracking,
} from '../textInsertion'
import { applyTextTransforms } from '../textPostProcess'
import type { ActiveAppContext } from '../../types/appContext'
import type { ClientRuntimeInfo } from '../../types/appApi'
import { OverlayService } from './OverlayService'
import { PasteService, type ProbeResult } from './PasteService'
import { createDefaultUserStats } from '../personalization/defaults'
import { resolvePromptRouting } from '../personalization/promptRouter'
import {
  getAppPromptRules,
  getUserStats,
} from '../personalization/store'
import type { AppPromptRule, PromptResolution, UserStats } from '../personalization/types'
import type { PTTEventPayload, RecorderState, SubtitleOverlayPayload } from './types'
import { MAX_RECORDING_SEC, RECORDING_COUNTDOWN_SEC, normalizeAiMinDurationSec } from './types'
import {
  summarizeAppContext as _summarizeAppContext,
  buildStatsAppId as _buildStatsAppId,
  isModifierPTTSetting as _isModifierPTTSetting,
  computeProcessingTimeoutMs as _computeProcessingTimeoutMs,
  classifyMicLevel,
  judgeOsMicMute,
  createHistoryRecordId,
  resolveAiCleanupFailure,
  type MicLevel,
} from './helpers'
import { t } from '@/i18n'
import { describeProviderError } from '@/lib/errorMessages'
import { describeMicSource, micSourceChanged } from './micSourceReminder'
import { classifyActiveMic, rememberWorkingMic, resolveMicPlan, type CaptureEndpoint, type MicPlan } from '../micRouting'
import { normalizeSpeechInputLanguage } from '../speechInputLanguage'
import { ServerNotConfiguredError, WebSocketConnectError } from '../runtimeConfig'
import {
  CONTEXT_SELECTION_EDIT_PROMPT,
  CONTEXT_SELECTION_EDIT_PROMPT_SETTING_KEY,
  describeTextContextForLog,
  normalizeContextSelectionEditPrompt,
  resolveContextAwareOutput,
  usableTextContext,
  withContextAwareInstructions,
} from '../contextAware'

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

const LATE_FINAL_GRACE_MS = 15000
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

interface TimedOutProcessingContext {
  runId: number
  timedOutAt: number
  audioDurationSec: number
  wallTimeSec: number
  suppressLateFinalInsertion: boolean
  promptResolution: PromptResolution | null
  appContext: ActiveAppContext | null
  audioChunks: ArrayBuffer[]
  probeResult: ProbeResult | null
  /** Mode of the run that timed out. The provider mode can change before the record is written,
   *  and the History record must keep the mode the recording was made in. */
  workMode: WorkMode
}

interface ResetToIdleOptions {
  keepOverlay?: boolean
  preserveLateFinalContext?: boolean
}

/** What a History write has stored so far: the id and, once saved, the audio file. */
interface PendingHistoryArtifact {
  runId: number
  recordId: string
  audioFilePath?: string
}

interface WriteRunHistoryOptions {
  runId: number
  /** `revocable`: the run can still be canceled while the write is in flight (empty and final
   *  results). `safetyNet`: the run's outcome is already final and nothing revokes the write
   *  (error, timeout); the run itself may still be finishing. */
  mode: 'revocable' | 'safetyNet'
  audioChunks: ArrayBuffer[]
  audioSaveFailureLog: string
  writeFailureLog: string
  /** The record fields of this path; the id, timestamp and audio file are added by the writer. */
  buildRecord: () => RunHistoryFields | Promise<RunHistoryFields>
}

type RunHistoryFields = Omit<HistoryRecord, 'id' | 'timestamp' | 'audioFilePath'>

type WriteRunHistoryResult =
  | { status: 'written'; recordId: string; audioFilePath?: string }
  | { status: 'disabled' }
  | { status: 'stale' }
  | { status: 'failed' }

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
  activeFallbackToken: number
  osMicMuted: boolean
  recordStartPerf: number
  startRecordingLock: boolean
  textInsertionInFlight: boolean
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
  private activeRunMode: WorkMode | null = null
  /** AI settings frozen when this run started; see the snapshot assignment in startRecordingInner. */
  private activeRunAiConfig: { aiEnabled: boolean; aiMinDurationSec: number; providerAiExpected?: boolean } | null = null

  private recordStartPerf = 0
  private audioSentSamples = 0
  /** Wall time captured at stopRecording — used for history durationSec so it
   *  matches what the user saw on the overlay (not inflated by backend latency). */
  private wallTimeAtStopSec = 0
  private finalHandledInCurrentRun = false
  private asrResultReceivedInCurrentRun = false
  private activeAsrWarning: AsrWarningCode | null = null
  private textInsertionInFlight = false
  /** 迟到 final 正在完成历史/插入；此期间禁止新录音复用 Provider。 */
  private finalizingLateRunId = 0
  /** Esc 仅在 processing 的可逆阶段允许取消；进入系统粘贴前永久关闭。 */
  private processingCancelable = false
  /** Token of the active dismissible card; rejects dismissal events queued for a replaced card. */
  private activeFallbackToken = 0
  /** Guard against re-entrant startRecording calls during async setup */
  private startRecordingLock = false
  /** PTT up arrived while startRecording was still initializing — stop immediately after setup */
  private pendingStopWhileStarting = false
  private processingTimeoutId: ReturnType<typeof setTimeout> | null = null
  private finalReceivedAt = 0
  private timedOutProcessingContext: TimedOutProcessingContext | null = null
  private pendingHistoryArtifact: PendingHistoryArtifact | null = null

  private handsFreeMode = false
  private pttSuppressed = false
  private lastToggleTime = 0
  private lastPTTUpAt = 0
  private lastPTTUpUsedModifier = false

  private cachedMicId = ''
  /** Last successfully opened input route in this app process. Kept in memory on purpose. */
  private lastMicSourceIdentity: string | null = null
  /**
   * 是否让浏览器对麦克风做降噪。默认开（底噪大的机器需要），
   * 但降噪是按"人听得舒服"优化的，可能削掉 ASR 要的细节，所以可关。
   */
  private noiseSuppression = true
  /** 是否在录音期间静音系统输出（防外放被麦克风回采）。默认关闭。 */
  private cachedMuteSystemAudio = false
  /** Keep the last capture endpoint initialized between dictations so recording starts sooner. */
  private cachedMicKeepReady = false
  /** 插入文本后是否自动还原剪贴板为插入前内容。默认开启。 */
  private cachedProtectClipboard = true
  private cachedSuppressLateFinalInsertion = false
  /** 标记本次录音是否已施加系统静音，用于配对恢复。 */
  private systemMuteApplied = false
  /** 延迟静音定时器（等提示音播完再静音）。 */
  private systemMuteTimerId: ReturnType<typeof setTimeout> | null = null
  private cachedPresets: PromptPreset[] = []
  private cachedActivePresetId = 'intent'
  private cachedAiEnabled = true
  /** 0 = 所有语音都用 AI；正数 = 达到门槛才调用 AI。 */
  private cachedAiMinDurationSec = 0
  /** Reads bounded editor text only when explicitly enabled; default is false. */
  private cachedContextAwareWriting = false
  /** User-visible selection-edit prompt. Cached with other recording settings. */
  private cachedContextSelectionEditPrompt = CONTEXT_SELECTION_EDIT_PROMPT
  private cachedClientRuntimeInfo: ClientRuntimeInfo | null = null
  /** 客户端运行时信息是否已成功采集一次。它是进程内静态元数据（区域/内存/主机名等），
   *  只需启动时取一次，不该挂在每次改设置都触发的刷新热路径上。失败时保持 false 以便重试。 */
  private clientRuntimeInfoLoaded = false
  private cachedAppPromptRules: AppPromptRule[] = []
  private cachedUserStats: UserStats = createDefaultUserStats()
  // Profile reads outlive dictations; the latest refresh owns the cache.
  private userStatsRefreshVersion = 0
  private cachedHotwords: string[] = []
  /** 是否把热词注入 AI 提示词（默认关，用户可在热词页开启）。 */
  private cachedInjectHotwords = false
  private cachedLanguage = normalizeSpeechInputLanguage(undefined)
  /** 是否开启流式实时显示（识别过程中把中间结果实时显示在悬浮窗）。默认关闭。 */
  private cachedStreamingDisplay = false
  private currentActiveAppContext: ActiveAppContext | null = null
  private currentPromptResolution: PromptResolution | null = null
  /** Probe result captured at startRecording time (before audio capture begins).
   *  Used by handleTextInsertion so we inject into the window that was focused
   *  when the user started speaking, not whatever happens to be focused later. */
  private cachedProbeResult: import('./PasteService').ProbeResult | null = null

  private readonly overlayWaveState = createWaveformBarState()
  private readonly overlayService = new OverlayService(() => this.getLiveElapsedSec())
  private readonly pasteService = new PasteService()
  private get provider(): TranscriptionProvider { return getProvider() }
  private recordedChunks: ArrayBuffer[] = []
  private captureReadyPromise: Promise<void> | null = null
  private activeCapture: { label: string; isVirtual: boolean | null } | null = null
  /** Audio callbacks are ignored until provider.start succeeds. */
  private captureAcceptingAudio = false
  /** 5-minute auto-stop timer for hands-free mode */
  private handsFreeAutoStopId: ReturnType<typeof setTimeout> | null = null
  /** 系统确认麦克风静音后的自动取消计时器，避免悬浮窗无限停留。 */
  private micMutedAutoCancelId: ReturnType<typeof setTimeout> | null = null
  /** 静音探测代次：实际打开设备的复核必须覆盖较早发起的预检查结果。 */
  private micMuteProbeSequence = 0
  /** 连续「非正常音量」（静音或偏低）的采样数 */
  private consecutiveSilentSamples = 0
  /** 当前连续非正常音量的采样数，仅用于判断正常说话候选之间的间隔。 */
  private consecutiveNonVoicedSamples = 0
  /** 当前这段安静里是否出现过任何非零采样。
   * 只要为真，就只能提示「请靠近麦克风」，不能提示「未检测到声音」。 */
  private quietRunSawSignal = false
  /** 连续正常音量的采样数——用于「持续说话一段时间才清除警告」的迟滞判断，避免瞬时小声音把警告瞬间清掉造成闪烁 */
  private consecutiveVoicedSamples = 0
  /** 悬浮窗当前正在显示的音量类警告 */
  private currentVolumeWarning: 'none' | 'muted' | 'low' = 'none'
  /** 本次录音是否已经听到过一次正常音量的说话。一旦听到过，说明麦克风正常，
   *  后续安静只是正常停顿思考——只给温和「请靠近麦克风」，绝不再报「未检测到声音」造成惊吓。 */
  private hasDetectedVoiceThisSession = false
  private lastLowVolumeWarnAt = 0
  /** 麦克风被静音已被「系统标志 + 音频信号」双重证实。为真时悬浮窗显示红色高警，
   *  并抑制基于信号的琥珀提醒，直到检测到真实说话（用户中途取消了静音）。 */
  private osMicMuted = false
  /** 系统报了「端点被静音」，但还没被音频信号证实。
   *
   *  为什么不能直接相信系统：IAudioEndpointVolume::GetMute 反映的是端点上的静音**设置**，
   *  不等于采集流真被切断。实测 Plantronics Blackwire 5220 USB 耳麦（软/硬静音会与 Windows
   *  端点标志同步）会停在 GetMute=true，而 getUserMedia 照常收到正常音量的音频 —— 于是每次
   *  按热键都先弹一次红色高警「麦克风已被静音」，说话 0.5s 后又自己消失。
   *  所以这个标志只当线索：必须等 PCM 证实真的全 0 才升级成 osMicMuted。 */
  private pendingOsMicMuted = false
  /** pending 期间累计的全 0 采样数，达到 OS_MIC_MUTE_CONFIRM_SAMPLES 才确认。 */
  private pendingOsMicMutedSamples = 0

  /** Audio stats tracking */
  private audioStatsRmsSum = 0
  private audioStatsPeakRms = 0
  private audioStatsPeakAmplitude = 0
  private audioStatsSilentFrames = 0
  private audioStatsTotalFrames = 0
  private static readonly SILENCE_RMS_THRESHOLD = 0.01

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
      get activeRunAiConfig() { return recorder.activeRunAiConfig },
      set activeRunAiConfig(value) { recorder.activeRunAiConfig = value },
      get audioSentSamples() { return recorder.audioSentSamples },
      set audioSentSamples(value) { recorder.audioSentSamples = value },
      get wallTimeAtStopSec() { return recorder.wallTimeAtStopSec },
      set wallTimeAtStopSec(value) { recorder.wallTimeAtStopSec = value },
      get recordedChunks() { return recorder.recordedChunks },
      set recordedChunks(value) { recorder.recordedChunks = value },
      get finalHandledInCurrentRun() { return recorder.finalHandledInCurrentRun },
      set finalHandledInCurrentRun(value) { recorder.finalHandledInCurrentRun = value },
      get processingTimeoutId() { return recorder.processingTimeoutId },
      set processingTimeoutId(value) { recorder.processingTimeoutId = value },
      get cachedProbeResult() { return recorder.cachedProbeResult },
      set cachedProbeResult(value) { recorder.cachedProbeResult = value },
      get currentActiveAppContext() { return recorder.currentActiveAppContext },
      set currentActiveAppContext(value) { recorder.currentActiveAppContext = value },
      get currentPromptResolution() { return recorder.currentPromptResolution },
      set currentPromptResolution(value) { recorder.currentPromptResolution = value },
      get cachedPresets() { return recorder.cachedPresets },
      set cachedPresets(value) { recorder.cachedPresets = value },
      get cachedUserStats() { return recorder.cachedUserStats },
      set cachedUserStats(value) { recorder.cachedUserStats = value },
      get finalizingLateRunId() { return recorder.finalizingLateRunId },
      set finalizingLateRunId(value) { recorder.finalizingLateRunId = value },
      get timedOutProcessingContext() { return recorder.timedOutProcessingContext },
      set timedOutProcessingContext(value) { recorder.timedOutProcessingContext = value },
      get activeFallbackToken() { return recorder.activeFallbackToken },
      set activeFallbackToken(value) { recorder.activeFallbackToken = value },
      get osMicMuted() { return recorder.osMicMuted },
      set osMicMuted(value) { recorder.osMicMuted = value },
      get recordStartPerf() { return recorder.recordStartPerf },
      set recordStartPerf(value) { recorder.recordStartPerf = value },
      get startRecordingLock() { return recorder.startRecordingLock },
      set startRecordingLock(value) { recorder.startRecordingLock = value },
      get textInsertionInFlight() { return recorder.textInsertionInFlight },
      set textInsertionInFlight(value) { recorder.textInsertionInFlight = value },
      get cachedAiEnabled() { return recorder.cachedAiEnabled },
      get cachedMicId() { return recorder.cachedMicId },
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
    const localDictationActive = this.activeRunMode === 'local'
      || (this.activeRunMode === null && mode === 'local' && (
        this.state !== 'idle'
        || this.startRecordingLock
        || this.activeRunId !== 0
        || this.finalizingLateRunId !== 0
        || this.timedOutProcessingContext !== null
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

  /** 幂等结束指定代次；所有清理都带 runId 条件，绝不清除随后创建的新代次。 */
  private finishRun(runId: number) {
    if (runId === 0) return
    if (this.pendingHistoryArtifact?.runId === runId) {
      this.pendingHistoryArtifact = null
    }
    if (this.timedOutProcessingContext?.runId === runId) {
      this.timedOutProcessingContext = null
    }
    if (this.activeRunId === runId) {
      this.activeRunId = 0
      this.activeRunMode = null
      this.activeRunAiConfig = null
      this.processingCancelable = false
    }
  }

  /** 若已开启「录音时静音系统声音」，在就绪提示音播放之后再静音系统输出。
   *  延迟略长于提示音时长（~150ms），避免把提示音也一起静掉。 */
  private scheduleSystemMuteIfEnabled() {
    if (!this.cachedMuteSystemAudio) return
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

  /** 未就绪时的简短提示文案（按当前工作模式区分）。 */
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
      // 优先用已缓存的预设列表，避免 IPC 等待导致的延时
      let target = this.cachedPresets.find((p) => p.id === presetId)
      if (!target) {
        const presets = await getPromptPresets()
        target = presets.find((p) => p.id === presetId)
        this.cachedPresets = presets
      }
      if (!target) {
        addRuntimeEvent('warn', 'recorder', 'Failed to switch cleanup preset: preset not found', { presetId })
        return
      }
      // 立即生效：更新录音器缓存 + 通知 UI + 悬浮窗提示（均无需等待 IPC）
      this.cachedActivePresetId = presetId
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
    if (this.subtitleModeActive || this.state !== 'idle' || this.startRecordingLock
      || this.textInsertionInFlight || this.finalizingLateRunId !== 0
      || this.activeRunId !== 0 || this.timedOutProcessingContext) {
      throw new Error(t('systemAudio.busy'))
    }
    if (mode === 'local' && !this.fileTranscriptionAdmissionReady) throw new Error(t('filesUnavailable'))
    if (mode === 'local' && this.fileTranscriptionReservation) throw new Error(t('filesBusy'))
    // Reserve shared provider/overlay ownership before any IPC can let a hotkey through.
    this.subtitleModeActive = true
    this.activeSubtitleMode = mode
    this.activeFallbackToken = 0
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
    // 静态机器信息只在启动采集一次；不 await，避免拖慢建连（clientMeta 可空，采集期间为 null 无碍）。
    void this.ensureClientRuntimeInfo()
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
        if (this.state === 'processing' && this.processingCancelable) {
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
        if (token === 0 || token !== this.activeFallbackToken) {
          addRuntimeEvent('info', 'recorder', 'Ignored stale Esc fallback dismissal', {
            token,
            activeFallbackToken: this.activeFallbackToken,
          })
          return
        }
        addRuntimeEvent('info', 'recorder', 'Overlay card dismissed with Esc', { token })
        this.activeFallbackToken = 0
        this.overlayService.dismissCard(token)
      }
    })

    bridge.onOverlayCardDismissed(({ token }) => {
      if (token === 0 || token !== this.activeFallbackToken) {
        addRuntimeEvent('info', 'recorder', 'Ignored stale overlay card dismissal', {
          token,
          activeFallbackToken: this.activeFallbackToken,
        })
        return
      }
      this.activeFallbackToken = 0
      this.overlayService.dismissCard(token)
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
      if (this.startRecordingLock) {
        addRuntimeEvent('info', 'ptt', 'event:up deferred — startRecording in progress', this.getPTTEventContext(payload))
        this.pendingStopWhileStarting = true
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
    this.clearProcessingTimeout()
    this.clearMicMutedAutoCancelTimer()
    this.micMuteProbeSequence++
    this.overlayService.dispose()
    stopInsertionTargetTracking()
    void stopCapture().catch(() => { })
    this.provider.disconnect()
  }

  /** 仅更新 AI 整理开关的缓存值，无 IPC/热词/语言等全量刷新。
   *  供标题栏/设置页的开关按钮使用，避免快速切换时卡顿。 */
  setAiEnabledCache(next: boolean) {
    this.cachedAiEnabled = next
  }

  showAiEnabledToast(enabled: boolean) {
    if (this.state === 'idle' && !this.subtitleModeActive) this.overlayService.showAiCleanupToggled(enabled)
  }

  /** 仅更新当前润色模式（preset）的缓存值，无 IPC/热词/语言等全量刷新。
   *  供设置页点击切换润色模式使用，避免快速切换时卡顿。 */
  setActivePresetCache(id: string) {
    this.cachedActivePresetId = id
  }

  /** 新建、编辑或删除预设后同步最新列表，避免 active id 指向尚未进入运行时缓存的新预设。 */
  setPromptPresetsCache(presets: PromptPreset[]) {
    this.cachedPresets = presets.map((preset) => ({ ...preset }))
  }

  /** 热词变更后同步下一次录音使用的快照；当前录音仍使用开始时已捕获的 StartOptions。 */
  setHotwordsCache(words: string[]) {
    this.cachedHotwords = Array.from(new Set(words.map((word) => word.trim()).filter(Boolean)))
  }

  /** Update the speech language used by the next recording. */
  setSpeechLanguageCache(language: string) {
    this.cachedLanguage = normalizeSpeechInputLanguage(language)
  }

  /** 仅更新「流式实时显示」开关缓存，供外观设置切换后立即生效。 */
  setStreamingDisplayCache(next: boolean) {
    this.cachedStreamingDisplay = next
  }

  setSuppressLateFinalInsertionCache(next: boolean) {
    this.cachedSuppressLateFinalInsertion = next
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
    const refreshVersion = ++this.userStatsRefreshVersion
    try {
      this.cachedSuppressLateFinalInsertion = Boolean(await getSetting<boolean>('suppressLateFinalInsertion'))
    } catch {
      addRuntimeEvent('warn', 'recorder', 'Late-insertion setting unavailable; suppressing late result insertion')
      this.cachedSuppressLateFinalInsertion = true
    }

    let userStatsPromise!: Promise<UserStats>
    const runtimeSettingsPromise = Promise.all([
      getSetting<string>('selectedMic'),
      getSetting<boolean>('muteSystemAudioWhileRecording'),
      getSetting<boolean>('protectClipboard'),
      getPromptPresets(),
      getActivePresetId(),
      getSetting<boolean>('aiEnabled'),
      getSetting<number>('aiMinDurationSec'),
      getSetting<boolean>('contextAwareWritingEnabled'),
      getSetting(CONTEXT_SELECTION_EDIT_PROMPT_SETTING_KEY, CONTEXT_SELECTION_EDIT_PROMPT),
      getAppPromptRules(),
      (userStatsPromise = getUserStats()),
      getSetting<boolean>('streamingDisplayEnabled'),
      getSetting<boolean>('injectHotwordsToPrompt'),
      getSetting<boolean>('micNoiseSuppression'),
      getSetting<boolean>('micKeepReady'),
    ])
    const [runtimeSettingsResult, userStatsResult] = await Promise.allSettled([
      runtimeSettingsPromise,
      userStatsPromise,
    ])
    if (userStatsResult.status === 'fulfilled') {
      this.applyUserStats(userStatsResult.value, refreshVersion)
    }
    if (runtimeSettingsResult.status === 'rejected') throw runtimeSettingsResult.reason

    const [
      micId,
      muteSystemAudio,
      protectClipboard,
      presets,
      activePresetId,
      aiEnabled,
      aiMinDurationSec,
      contextAwareWriting,
      contextSelectionEditPrompt,
      appPromptRules,
      ,
      streamingDisplay,
      injectHotwords,
      noiseSuppression,
      micKeepReady,
    ] = runtimeSettingsResult.value

    this.noiseSuppression = Boolean(noiseSuppression)
    this.cachedMicId = String(micId || '')
    this.cachedMuteSystemAudio = Boolean(muteSystemAudio)
    const nextMicKeepReady = Boolean(micKeepReady)
    if (this.cachedMicKeepReady && !nextMicKeepReady) {
      void bridge.releaseMicEndpoint().catch((error) => {
        addRuntimeEvent('warn', 'audio', 'Failed to release the kept microphone endpoint', { error: String(error) })
      })
    }
    this.cachedMicKeepReady = nextMicKeepReady
    this.cachedProtectClipboard = Boolean(protectClipboard)
    this.cachedInjectHotwords = Boolean(injectHotwords)
    this.cachedPresets = presets
    this.cachedActivePresetId = activePresetId
    this.cachedAiEnabled = Boolean(aiEnabled)
    this.cachedAiMinDurationSec = normalizeAiMinDurationSec(aiMinDurationSec)
    this.cachedContextAwareWriting = Boolean(contextAwareWriting)
    this.cachedContextSelectionEditPrompt = normalizeContextSelectionEditPrompt(contextSelectionEditPrompt)
    this.cachedAppPromptRules = appPromptRules
    this.cachedStreamingDisplay = Boolean(streamingDisplay)
    await this.overlayService.refreshSettings()
    this.overlayService.scheduleReadySoundPrewarm()

    // Hotwords and server language are independent, so load them in parallel rather than sequentially to reduce total latency.
    // This path runs on every AI cleanup toggle change and similar refreshes.
    // Client runtime info (locale/memory/hostname) is process-static metadata, already moved out of this hot path
    // and collected once at startup by ensureClientRuntimeInfo(), so changing a setting does not re-collect it.
    const [hotwordsResult, languageResult] = await Promise.allSettled([
      loadActiveHotwords(),
      getSetting('speechInput.language').then((lang) => {
        return normalizeSpeechInputLanguage(lang)
      }),
    ])

    this.cachedHotwords = hotwordsResult.status === 'fulfilled' ? hotwordsResult.value : []
    this.cachedLanguage = languageResult.status === 'fulfilled' ? languageResult.value : 'auto'
  }

  private applyUserStats(stats: UserStats, refreshVersion: number): boolean {
    if (refreshVersion !== this.userStatsRefreshVersion) return false
    this.cachedUserStats = stats
    return true
  }

  /** 采集一次客户端运行时信息并缓存。静态元数据，进程内只成功采集一次；
   *  失败不置位 loaded，留待下次重试（避免把 unknown/0 永久缓存）。
   *  clientMeta 本就可空，采集期间为 null 不影响业务。 */
  async ensureClientRuntimeInfo() {
    if (this.clientRuntimeInfoLoaded) return
    try {
      this.cachedClientRuntimeInfo = await bridge.getClientRuntimeInfo()
      this.clientRuntimeInfoLoaded = true
    } catch {
      this.cachedClientRuntimeInfo = null
    }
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

  private clearProcessingTimeout() {
    if (this.processingTimeoutId) {
      clearTimeout(this.processingTimeoutId)
      this.processingTimeoutId = null
    }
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
      if (!this.isRunCurrent(runId) || !this.osMicMuted) return
      if (this.state === 'idle' && this.startRecordingLock) {
        // 防御：这个计时器现在只在收到音频帧后才排，理论上必定已在 recording。
        // 万一将来又从「采集就绪前」的路径调用，也不要在这里直接放弃。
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
    if (!this.cachedMicId || this.cachedMicId === 'default') {
      await this.checkMicMuted(null, runId, probeSequence)
      return
    }

    try {
      const devices = await navigator.mediaDevices.enumerateDevices()
      if (probeSequence !== this.micMuteProbeSequence || !this.isRunCurrent(runId)) return
      const inputs = devices.filter((device) => device.kind === 'audioinput')
      const selected = inputs.find((device) => device.deviceId === this.cachedMicId)

      const label = selected?.label?.trim() || ''
      // 指定设备却无法取得名称时不能回退查系统默认端点，否则可能把另一支麦克风的状态报过来。
      if (!label) return
      await this.checkMicMuted(label, runId, probeSequence)
    } catch {
      // 预检查失败不影响录音；采集真正打开后还会用 MediaStreamTrack.label 再复核一次。
    }
  }

  private getLiveElapsedSec() {
    if (this.state === 'recording' && this.recordStartPerf > 0) {
      return elapsedSecFromPerf(this.recordStartPerf)
    }
    return this.getAudioDurationSec()
  }

  private getAudioDurationSec() {
    return this.audioSentSamples > 0 ? this.audioSentSamples / PCM_SAMPLE_RATE : 0
  }

  private resetToIdle(options?: ResetToIdleOptions) {
    addRuntimeEvent('info', 'recorder', 'Reset to idle', {
      fromState: this.state,
      keepOverlay: Boolean(options?.keepOverlay),
      handsFreeMode: this.handsFreeMode,
      textInsertionInFlight: this.textInsertionInFlight,
    })
    this.clearProcessingTimeout()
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
    this.startRecordingLock = false
    this.activeRunMode = null
    this.activeRunAiConfig = null
    this.pendingStopWhileStarting = false
    this.captureAcceptingAudio = false
    this.activeCapture = null
    this.handsFreeMode = false
    this.finalHandledInCurrentRun = false
    this.asrResultReceivedInCurrentRun = false
    this.activeAsrWarning = null
    this.textInsertionInFlight = false
    this.processingCancelable = false
    this.captureReadyPromise = null
    this.finalReceivedAt = 0
    this.pendingHistoryArtifact = null
    this.currentActiveAppContext = null
    this.currentPromptResolution = null
    this.cachedProbeResult = null
    this.consecutiveSilentSamples = 0
    this.consecutiveNonVoicedSamples = 0
    this.quietRunSawSignal = false
    this.consecutiveVoicedSamples = 0
    this.currentVolumeWarning = 'none'
    this.hasDetectedVoiceThisSession = false
    this.lastLowVolumeWarnAt = 0
    this.osMicMuted = false
    this.pendingOsMicMuted = false
    this.pendingOsMicMutedSamples = 0
    clearCapturedInsertionTarget()
    this.recordStartPerf = 0
    if (!options?.preserveLateFinalContext) {
      this.timedOutProcessingContext = null
    }
    this.transition('idle')
    if (!options?.keepOverlay) {
      this.overlayService.clearFallbackHideTimer()
      this.overlayService.hide()
    }
  }

  private presentFailureCard(runId: number, title: string, detail: string, warning?: string) {
    this.activeFallbackToken = runId
    this.overlayService.showFailure({
      failureTitle: title,
      failureDetail: detail,
      failureRecovery: 'unknown',
      cardToken: runId,
      ...(warning ? { warning } : {}),
    })
  }

  /** Save one recording's audio chunks for a history entry; returns the stored path.
   *  A rejected save is logged with the caller's message and treated as "no audio file". */
  private async saveHistoryAudio(
    recordId: string,
    chunks: ArrayBuffer[],
    failureLog: string,
  ): Promise<string | undefined> {
    try {
      const savedPath = await saveRecordingAudio(recordId, chunks)
      return savedPath ?? undefined
    } catch (error) {
      addRuntimeEvent('warn', 'recorder', failureLog, { error: String(error) })
      return undefined
    }
  }

  /**
   * The one place where a run writes its History record: the audio file first, then the
   * record, then the `history-updated` notification. Callers keep their own follow-up
   * (cards, toasts, retry availability, run cleanup).
   *
   * A `revocable` write belongs to a run the user can still cancel (Esc while processing).
   * Its artifact is registered as pendingHistoryArtifact as soon as the id exists, so
   * cancelProcessing can remove it, and the run is re-checked after every await: a stale run
   * removes whatever the write already stored and reports `stale` without logging. A
   * `safetyNet` write records an outcome that is already final (an error can start it while
   * the capture is still stopping, before the run is finished), so it never checks the run and
   * never registers an artifact; a failed write is cleaned up and logged.
   */
  private async writeRunHistory(options: WriteRunHistoryOptions): Promise<WriteRunHistoryResult> {
    const { runId } = options
    const revocable = options.mode === 'revocable'
    const lostRun = () => revocable && !this.isRunCurrent(runId)
    let artifact: PendingHistoryArtifact | null = null
    let recordWriteStarted = false
    // Only an audio file or a started record write needs removing; an id alone stores nothing.
    const removeStoredArtifact = () => (
      artifact && (artifact.audioFilePath || recordWriteStarted)
        ? this.discardCanceledHistory(artifact)
        : undefined
    )
    try {
      const historyEnabled = await getSetting<boolean>('historyEnabled')
      if (lostRun()) return { status: 'stale' }
      if (!historyEnabled) return { status: 'disabled' }

      const recordId = createHistoryRecordId()
      artifact = { runId, recordId }
      if (revocable) this.pendingHistoryArtifact = artifact
      const saveAudioEnabled = await getSetting<boolean>('audioRetentionEnabled')
      if (lostRun()) return { status: 'stale' }
      if (saveAudioEnabled && options.audioChunks.length > 0) {
        const savedPath = await this.saveHistoryAudio(recordId, options.audioChunks, options.audioSaveFailureLog)
        if (savedPath) artifact.audioFilePath = savedPath
      }
      // Re-check the run after saving the file; once stale, both the file and any record
      // that already exists must be removed.
      if (lostRun()) {
        await removeStoredArtifact()
        return { status: 'stale' }
      }

      const fields = await options.buildRecord()
      if (lostRun()) {
        await removeStoredArtifact()
        return { status: 'stale' }
      }

      recordWriteStarted = true
      await addHistory({
        id: recordId,
        timestamp: Date.now(),
        ...fields,
        audioFilePath: artifact.audioFilePath,
      })
      // The run is re-checked after writing the record as well: a cancel or a new run
      // removes the file and record that were just written.
      if (lostRun()) {
        await removeStoredArtifact()
        return { status: 'stale' }
      }
      void bridge.emit('history-updated')
      return { status: 'written', recordId, audioFilePath: artifact.audioFilePath }
    } catch (error) {
      await removeStoredArtifact()
      if (lostRun()) return { status: 'stale' }
      addRuntimeEvent('warn', 'recorder', options.writeFailureLog, { error: String(error) })
      return { status: 'failed' }
    }
  }

  private async persistFailureHistory(options: {
    runId: number
    audioDurationSec: number
    wallTimeSec: number
    audioChunks: ArrayBuffer[]
    historyMeta: ReturnType<RecorderOrchestrator['buildHistoryMetadata']>
    failReason: string
    failReasonCode?: HistoryFailReasonCode
  }): Promise<boolean> {
    if (options.audioDurationSec < 0.5 || options.audioChunks.length === 0) return false

    const outcome = await this.writeRunHistory({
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
    // Built before the first await: its fallback to the live prompt resolution must not pick
    // up a newer run that starts while the write is in flight. A failure here is logged like
    // any failed write, so the promise never rejects and the callers still finish the run.
    let historyMeta: ReturnType<RecorderOrchestrator['buildHistoryMetadata']>
    try {
      historyMeta = this.buildHistoryMetadata(ctx.promptResolution, ctx.appContext)
    } catch (error) {
      addRuntimeEvent('warn', 'recorder', 'Failed to write timeout recovery history entry', { error: String(error) })
      return false
    }
    const outcome = await this.writeRunHistory({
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
        workMode: ctx.workMode,
      }),
    })
    if (outcome.status !== 'written') return false
    addRuntimeEvent('info', 'recorder', 'Timed-out recording saved to history for retry', {
      audioSec: ctx.audioDurationSec,
      trigger,
    })
    return Boolean(outcome.audioFilePath)
  }

  private async discardCanceledHistory(artifact: { recordId: string; audioFilePath?: string }) {
    try {
      if (artifact.audioFilePath) await bridge.deleteAudioFile(artifact.audioFilePath)
    } catch { /* A failed cleanup must not block the state reset */ }
    try {
      await deleteHistory(artifact.recordId)
      void bridge.emit('history-updated')
    } catch { /* The record may not have been written yet; writeRunHistory cleans up again once its write completes */ }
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
    // 在任何 await 之前离开 recording 并让 run 失效。这样同时到达的 PTT up 不会
    // 再进入正常 stopRecording，Provider 的迟到 partial/error 也会被 run guard 丢弃。
    if (!this.transition('processing')) return
    this.finalHandledInCurrentRun = true
    this.processingCancelable = false
    this.overlayService.stopListeningTicker()
    this.restoreSystemMuteIfNeeded()
    this.recordedChunks = []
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
      || !this.processingCancelable
    ) {
      addRuntimeEvent('info', 'recorder', 'Ignored Esc processing cancellation', {
        state: this.state,
        token,
        activeRunId: this.activeRunId,
        processingCancelable: this.processingCancelable,
      })
      return
    }

    const canceledRunId = this.activeRunId
    const historyArtifact = this.pendingHistoryArtifact
    this.clearProcessingTimeout()
    this.timedOutProcessingContext = null
    this.processingCancelable = false
    this.provider.cancel()
    this.recordedChunks = []
    this.finishRun(canceledRunId)
    if (historyArtifact?.runId === canceledRunId) {
      void this.discardCanceledHistory(historyArtifact)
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
      onPartialASR: (text) => {
        // 仅在录音进行中把流式中间结果推给悬浮窗；下一次 listening 心跳会带上它一起渲染
        if (this.state !== 'recording') return
        this.overlayService.setStreamingText(text)
      },

      onWarning: (code) => {
        const runId = this.activeRunId
        if (!this.isRunCurrent(runId) || this.finalHandledInCurrentRun) return
        if (code === DEEPGRAM_KEYTERM_LIMIT) this.activeAsrWarning = code
      },

      onASR: (result) => {
        if (this.state !== 'processing') return
        if (this.finalHandledInCurrentRun) return
        const runId = this.activeRunId
        if (!this.isRunCurrent(runId)) return
        if (result.asrWarning === DEEPGRAM_KEYTERM_LIMIT) this.activeAsrWarning = result.asrWarning
        this.asrResultReceivedInCurrentRun = true
        if (result.text && result.text.trim() !== '') return

        // An empty ASR result is terminal for this run and suppresses protocol failure handling.
        this.finalHandledInCurrentRun = true
        this.clearProcessingTimeout()

        const audioDur = this.getAudioDurationSec()
        const wallSec = this.wallTimeAtStopSec > 0 ? this.wallTimeAtStopSec : audioDur
        const audioChunks = this.recordedChunks.slice()
        const historyMeta = this.buildHistoryMetadata(
          this.currentPromptResolution,
          this.currentActiveAppContext,
        )
        const hasQwen38OmniMetadata = result.asrEngine === 'qwen_omni'
          && result.asrModel === resolveQwenOmniModel('qwen_omni_38_realtime')
        const shouldPersistAsrModel = Boolean(result.asrModel)
          && (
            hasQwen38OmniMetadata
            || result.asrEngine === 'openai_transcribe'
            || result.asrEngine === 'gemini_transcribe'
            || result.asrEngine === 'gemini_live'
            || result.asrEngine === 'openrouter_transcribe'
            || result.asrEngine === 'soniox'
            || result.asrEngine === CUSTOM_ASR_PROVIDER
          )
        void (async () => {
          await this.writeRunHistory({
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
              ...(shouldPersistAsrModel && {
                asrProvider: result.asrEngine === CUSTOM_ASR_PROVIDER
                  ? formatCustomAsrHistoryProvider(result.asrModel ?? '')
                  : result.asrModel,
              }),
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
            ...(this.activeAsrWarning && { asrWarning: this.activeAsrWarning }),
          }, this.activeAsrWarning === DEEPGRAM_KEYTERM_LIMIT
            ? t('asr.deepgramKeytermLimitToast')
            : undefined)
          this.finishRun(runId)
          this.resetToIdle({ keepOverlay: true })
        })()
      },

      onFinal: (result) => {
        if (this.state !== 'processing') {
          const lateContext = this.consumeTimedOutProcessingContext()
          if (!lateContext) return

          addRuntimeEvent('warn', 'recorder', 'Received a late final result for a timed-out session', {
            timedOutAt: lateContext.timedOutAt,
            lateByMs: Date.now() - lateContext.timedOutAt,
            durationSec: result.durationSec,
            asrMs: result.asrMs,
            llmMs: result.llmMs,
          })
          // final 已经快照到前端，立即废弃旧 Provider 会话；尤其 Server 必须断开旧 socket，
          // 防止随后迟到的 done/error 在下一代 start 后误清新会话。
          this.provider.cancel()
          if (this.provider.mode === 'server') this.ensureConnection()
          this.finalizingLateRunId = lateContext.runId
          void this.processFinalResult(result, lateContext, {
            allowInsertionWhenIdle: true,
            source: 'late_after_timeout',
          }).finally(() => {
            if (this.finalizingLateRunId === lateContext.runId) this.finalizingLateRunId = 0
          })
          return
        }
        if (this.finalHandledInCurrentRun) {
          addRuntimeEvent('warn', 'recorder', 'Ignored duplicate final result')
          return
        }
        this.finalHandledInCurrentRun = true
        // 首个 processing final 在同步回调路径立即撤销 timeout，避免二者双收尾。
        this.clearProcessingTimeout()
        this.finalReceivedAt = Date.now()

        const localAudioDur = this.getAudioDurationSec()
        console.log('[ptt-diag] onFinal', {
          backendDurationSec: result.durationSec,
          localAudioDurSec: localAudioDur.toFixed(2),
          audioSentSamples: this.audioSentSamples,
          asrMs: result.asrMs,
          llmMs: result.llmMs,
        })

        void this.processFinalResult(result, {
          runId: this.activeRunId,
          timedOutAt: 0,
          workMode: this.provider.mode,
          audioDurationSec: this.getAudioDurationSec(),
          wallTimeSec: this.wallTimeAtStopSec > 0 ? this.wallTimeAtStopSec : this.getAudioDurationSec(),
          suppressLateFinalInsertion: false,
          promptResolution: this.currentPromptResolution ? { ...this.currentPromptResolution } : null,
          appContext: this.currentActiveAppContext ? { ...this.currentActiveAppContext } : null,
          audioChunks: this.recordedChunks.slice(),
          probeResult: this.cachedProbeResult ? { ...this.cachedProbeResult } : null,
        }, {
          allowInsertionWhenIdle: false,
          source: 'processing',
        })
      },

      onDone: () => {
        if (this.state !== 'processing') return
        if (this.finalHandledInCurrentRun) return
        if (this.textInsertionInFlight) return
        const runId = this.activeRunId
        this.clearProcessingTimeout()
        if (this.asrResultReceivedInCurrentRun) {
          this.finishRun(runId)
          this.resetToIdle()
          return
        }
        this.finalHandledInCurrentRun = true
        const audioDurationSec = this.getAudioDurationSec()
        const wallTimeSec = this.wallTimeAtStopSec > 0 ? this.wallTimeAtStopSec : audioDurationSec
        const audioChunks = this.recordedChunks.slice()
        const historyMeta = this.buildHistoryMetadata(this.currentPromptResolution, this.currentActiveAppContext)
        const showFailure = audioDurationSec >= 0.5
        if (showFailure) {
          this.processingCancelable = false
          this.presentFailureCard(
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
      },

      onError: (msg) => {
        const runId = this.activeRunId
        if (!this.isRunCurrent(runId) || (this.state !== 'recording' && this.state !== 'processing')) {
          addRuntimeEvent('warn', 'backend', 'Ignored error callback from a stale session', { msg, state: this.state, runId })
          return
        }
        const friendlyFailure = describeProviderError(msg)
        addRuntimeEvent('error', 'backend', msg)
        this.clearProcessingTimeout()
        this.processingCancelable = false
        this.finalHandledInCurrentRun = true

        // Stop capture and enter a state that cannot trigger stopRecording again.
        let captureStop: Promise<void> | null = null
        if (this.state === 'recording') {
          this.overlayService.stopListeningTicker()
          captureStop = stopCapture()
          this.restoreSystemMuteIfNeeded()
          this.transition('processing')
        }

        // Snapshot this run before capture cleanup and archival proceed independently.
        const audioDur = this.getAudioDurationSec()
        const wallSec = this.wallTimeAtStopSec > 0 ? this.wallTimeAtStopSec : audioDur
        const audioChunks = this.recordedChunks.slice()
        const historyMeta = this.buildHistoryMetadata(
          this.currentPromptResolution,
          this.currentActiveAppContext,
        )
        const showFailure = audioDur >= 0.5
        if (showFailure) {
          this.presentFailureCard(runId, t('recorder.recognitionFailedTitle'), friendlyFailure.message)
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
      },
    }
  }

  // ── Text insertion: uses pre-probed editable result ──

  private async handleTextInsertion(
    text: string,
    options: { allowWhenIdle?: boolean; runId: number; probeResult?: ProbeResult | null; warning?: string; aiCleanupFailure?: AiFailureReason },
  ) {
    const insertionStartedAt = Date.now()
    const { runId } = options
    const allowWhenIdle = options.allowWhenIdle === true
    if (!this.isRunCurrent(runId)) return

    // Guard: if we're no longer in processing (e.g. timeout fired), bail out unless this
    // is the explicitly retained late-final path.
    if (this.state !== 'processing' && !allowWhenIdle) {
      addRuntimeEvent('warn', 'recorder', 'Skipped text insertion because state is no longer processing', { state: this.state, runId })
      return
    }

    // Cancel the processing timeout — we're handling the result now.
    if (this.state === 'processing') {
      this.clearProcessingTimeout()
    }

    // 始终使用本次 final 携带的 probe 快照，不能读取可能已被下一次录音覆盖的实例字段。
    const capturedProbe = options.probeResult ?? null
    const probe = capturedProbe ?? await this.pasteService.getProbeResult()
    if (!this.isRunCurrent(runId)) return

    const usedCapturedProbe = capturedProbe !== null
    const probeAgeMs = typeof probe.completedAt === 'number' ? Date.now() - probe.completedAt : undefined
    const probeDurationMs = (
      typeof probe.completedAt === 'number'
      && typeof probe.startedAt === 'number'
    )
      ? probe.completedAt - probe.startedAt
      : undefined
    addRuntimeEvent('info', 'recorder', 'Paste decision', {
      runId,
      probeId: probe.probeId,
      editable: probe.editable,
      hwnd: probe.hwnd,
      focusHwnd: probe.focusHwnd,
      pid: probe.pid,
      process: probe.process,
      verdict: probe.verdict,
      isCurrentAppProcess: probe.isCurrentAppProcess,
      windowClass: probe.windowClass,
      focusClass: probe.focusClass,
      usedCapturedProbe,
      probeAgeMs,
      probeDurationMs,
      finalToDecisionMs: this.finalReceivedAt > 0 ? insertionStartedAt - this.finalReceivedAt : undefined,
      detail: probe.detail,
      textLen: text.length,
    })

    if (probe.isCurrentAppProcess) {
      // SayIt 自身也是 Chromium 窗口，renderer 直插对 React 受控组件无效
      // （DOM value 被设置但 React state 不同步，下次 re-render 会覆盖）。
      // 所以不走 renderer 直插，而是和外部窗口一样走 Rust paste（Ctrl+V）。
      addRuntimeEvent('info', 'recorder', 'Target is SayIt; using native paste instead of renderer insertion', {
        probeId: probe.probeId,
        editable: probe.editable,
        hwnd: probe.hwnd,
        focusHwnd: probe.focusHwnd,
      })
    }

    if (!probe.editable) {
      // 目标不可编辑时只展示主动操作卡片，不提前改写用户剪贴板。
      addRuntimeEvent('info', 'recorder', 'Target is not editable; showing fallback card', {
        probeId: probe.probeId,
        pid: probe.pid,
        process: probe.process,
        verdict: probe.verdict,
        isCurrentAppProcess: probe.isCurrentAppProcess,
        detail: probe.detail,
      })
      if (!this.isRunCurrent(runId)) return
      this.showFallbackAndReset(text, 'not_editable', runId, options.warning)
      return
    }

    await this.waitForModifierPTTReleaseIfNeeded()
    if (!this.isRunCurrent(runId)) return

    // pasteText 一旦进入 Rust SendInput 就无法撤销。先关闭本地取消屏障，再确认原生
    // Esc 模式已关闭，最后验代；已排队的旧 cancel 因 processingCancelable=false 只能被忽略。
    this.processingCancelable = false
    await this.overlayService.disableEscapeAction()
    if (!this.isRunCurrent(runId)) return

    // Target was editable → paste (pass the captured probe so Rust uses the original hwnd)
    const pasteStartedAt = Date.now()
    const result = await this.pasteService.pasteText(text, probe, this.cachedProtectClipboard)
    if (!this.isRunCurrent(runId)) return

    if (result.ok) {
      addRuntimeEvent('info', 'recorder', 'External text insertion succeeded', {
        strategy: result.strategy,
        detail: result.detail,
        attempts: result.attempts,
        finalToPasteDoneMs: this.finalReceivedAt > 0 ? Date.now() - this.finalReceivedAt : undefined,
        pasteExecMs: Date.now() - pasteStartedAt,
      })

      this.finishRun(runId)
      // A failed AI cleanup is reported only after the text is actually inserted; when the
      // Deepgram dictionary notice is also due, it rides along on the same single-line toast.
      if (options.warning && !options.aiCleanupFailure) this.overlayService.showAsrWarning()
      if (this.state === 'processing') {
        this.resetToIdle({ keepOverlay: Boolean(options.warning) || Boolean(options.aiCleanupFailure) })
      }
      if (options.aiCleanupFailure) {
        this.overlayService.showAiCleanupFailed(
          options.aiCleanupFailure,
          options.warning ? t('asr.deepgramKeytermLimitToast') : undefined,
        )
      }
      return
    }

    // Paste command failed (SendInput error, timeout, etc.). The card now lets the user
    // explicitly copy or dismiss; do not overwrite the clipboard automatically here.
    const level = result.reason === 'paste_exception' ? 'error' : 'warn'
    addRuntimeEvent(level, 'recorder', 'External text insertion failed; showing fallback card', {
      strategy: result.strategy,
      reason: result.reason,
      detail: result.detail,
      attempts: result.attempts,
      finalToPasteDoneMs: this.finalReceivedAt > 0 ? Date.now() - this.finalReceivedAt : undefined,
      pasteExecMs: Date.now() - pasteStartedAt,
    })
    this.showFallbackAndReset(text, result.reason || 'paste_failed', runId, options.warning)
  }

  /**
   * Show fallback card and transition to idle.
   * Ensures overlay layout is switched to fallback BEFORE hiding other states.
   */
  private showFallbackAndReset(text: string, reason: string, runId: number, warning?: string) {
    if (!this.isRunCurrent(runId)) return
    addRuntimeEvent('info', 'recorder', 'Showing fallback card', {
      runId,
      reason,
      textLen: text.length,
      stateBeforeReset: this.state,
    })
    // 先发布带本代 token 的 fallback，再结束 run；后续旧 dismiss 只能匹配这张卡片。
    this.activeFallbackToken = runId
    this.overlayService.showFallback(text, reason, runId, warning)
    this.finishRun(runId)
    // Then: transition to idle but keep overlay visible
    if (this.state === 'processing') {
      this.resetToIdle({ keepOverlay: true })
    }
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
   * data — previously escaped through `void this.startRecording()` and left
   * startRecordingLock set forever, so every later PTT press was ignored until
   * restart. Release the lock and return to idle for any setup failure.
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
      this.startRecordingLock = false
      this.pendingStopWhileStarting = false
      this.restoreSystemMuteIfNeeded()
      if (runId !== 0) {
        this.finishRun(runId)
        this.provider.cancel()
      }
      this.overlayService.showError(t('recorder.startFailed'))
      this.resetToIdle({ keepOverlay: true })
    }
  }

  // This run keeps the AI settings it started with: changing them mid-recording must not
  // change what this run does or what the overlay says.
  private freezeRunAiConfig() {
    const runAi = {
      aiEnabled: this.cachedAiEnabled,
      aiMinDurationSec: this.cachedAiMinDurationSec,
    }
    this.activeRunAiConfig = runAi
    return runAi
  }

  private async startRecordingInner() {
    const provider = this.provider
    const providerMode = provider.mode
    if (providerMode === 'local' && !this.fileTranscriptionAdmissionReady) {
      addRuntimeEvent('info', 'recorder', 'Ignored local start while file transcription admission is restoring')
      this.overlayService.showError(t('filesUnavailable'))
      return
    }
    if (providerMode === 'local' && this.fileTranscriptionReservation) {
      addRuntimeEvent('info', 'recorder', 'Ignored local start while file transcription owns local admission', {
        blockedMode: this.fileTranscriptionReservation.blockedMode,
      })
      this.overlayService.showError(t('filesBusy'))
      return
    }
    if (
      this.subtitleModeActive
      || this.state !== 'idle'
      || this.startRecordingLock
      || this.textInsertionInFlight
      || this.finalizingLateRunId !== 0
    ) {
      addRuntimeEvent('info', 'recorder', 'Ignored start-recording request', {
        state: this.state,
        locked: this.startRecordingLock,
        textInsertionInFlight: this.textInsertionInFlight,
        finalizingLateRunId: this.finalizingLateRunId,
      })
      return
    }

    // 未就绪（如 server 模式后端未连接）：给出告警，不进入录音，避免悬浮窗卡住关不掉
    if (!provider.isReady()) {
      this.handsFreeMode = false
      addRuntimeEvent('warn', 'recorder', 'Provider not ready; ignored start-recording request', { mode: providerMode })
      this.overlayService.showError(this.notReadyMessage())
      this.ensureConnection()
      return
    }

    // Before the new run is created, retire the old provider generation left over from the
    // timeout grace period; the existing connect flow below sets up a new socket for
    // ServerProvider, and Cloud/Local drop the old callbacks because of cancel.
    // The grace timer returns early once the context is retired, so this is the only place
    // that can still save the timed-out recording; it is started first and not awaited (the
    // new recording must not wait on disk). It works from the context snapshot alone, so the
    // run reset below cannot affect it.
    const timedOutContext = this.timedOutProcessingContext
    if (timedOutContext) {
      void this.persistTimedOutRunHistory(timedOutContext, 'new_recording')
      this.timedOutProcessingContext = null
      provider.cancel()
      this.finishRun(timedOutContext.runId)
    }

    const runId = ++this.runSequence
    this.activeRunId = runId
    this.activeRunMode = providerMode
    this.activeAsrWarning = null
    this.activeFallbackToken = 0
    this.startRecordingLock = true
    this.pendingStopWhileStarting = false
    this.captureAcceptingAudio = false
    this.activeCapture = null
    this.timedOutProcessingContext = null
    this.clearMicMutedAutoCancelTimer()
    this.osMicMuted = false
    this.pendingOsMicMuted = false
    this.pendingOsMicMutedSamples = 0

    // 先给用户即时视觉反馈；overlay 不聚焦，因此后续原生上下文捕获仍指向原目标窗口。
    // 首次 WebView 已在启动空闲期预热，正常情况下这里只剩一次轻量 show + emit。
    this.overlayService.showWaiting()
    // 不等待上下文捕获、Provider 建连或 AudioWorklet 初始化：提前拿到系统静音标志，
    // 好让第一帧 PCM 一到就能立刻裁决（标志本身不足以判定，见 pendingOsMicMuted）。
    void this.checkConfiguredMicMuted(runId)

    const targetCapture = captureActiveInsertionTarget(undefined, {
      preserveExistingOnFailure: true,
    })
    let activeAppContext: ActiveAppContext | null
    let recordingContextFailed = false
    try {
      // AI is the only consumer of editor text. If cleanup is off, do not read the text even when
      // the preference remains enabled, so the privacy boundary matches actual behavior.
      const includeTextContext = this.cachedContextAwareWriting && this.cachedAiEnabled
      const recordingContext = await bridge.getRecordingContext(includeTextContext)
      activeAppContext = recordingContext.appContext as unknown as ActiveAppContext
      this.cachedProbeResult = recordingContext.probe as unknown as ProbeResult
      addRuntimeEvent('info', 'recorder', 'Insertion probe cached at recording start', {
        probeId: this.cachedProbeResult.probeId,
        hwnd: this.cachedProbeResult.hwnd,
        focusHwnd: this.cachedProbeResult.focusHwnd,
        editable: this.cachedProbeResult.editable,
        process: this.cachedProbeResult.process,
        verdict: this.cachedProbeResult.verdict,
      })
    } catch {
      activeAppContext = null
      this.cachedProbeResult = null
      recordingContextFailed = true
    }
    const textContext = usableTextContext(activeAppContext?.textContext)
    // Read the raw capture before it is deleted: selection_too_long is decided on the original
    // context, and the diagnostic must survive the usable-context filtering.
    const textContextLog = describeTextContextForLog({
      featureOn: this.cachedContextAwareWriting,
      aiOn: this.cachedAiEnabled,
      captureFailed: recordingContextFailed,
      diag: activeAppContext?.textContextDiag,
      raw: activeAppContext?.textContext,
      usable: textContext,
    })
    if (activeAppContext) {
      if (textContext) activeAppContext.textContext = textContext
      else delete activeAppContext.textContext
    }
    this.currentActiveAppContext = activeAppContext

    this.currentPromptResolution = resolvePromptRouting({
      appContext: activeAppContext,
      presets: this.cachedPresets,
      activePresetId: this.cachedActivePresetId,
      appRules: this.cachedAppPromptRules,
      userStats: this.cachedUserStats,
      hotwords: this.cachedHotwords,
      injectHotwords: this.cachedInjectHotwords,
      speechLanguage: this.cachedLanguage,
    })
    if (textContext) {
      this.currentPromptResolution = {
        ...this.currentPromptResolution,
        systemPrompt: withContextAwareInstructions(
          this.currentPromptResolution.systemPrompt,
          textContext,
          this.cachedContextSelectionEditPrompt,
        ),
        summary: `${this.currentPromptResolution.summary} | Text context: ${textContext.selectedText ? 'selection' : 'caret'}`,
      }
    }

    // Freeze the selection-edit service for this run: editing settings mid-recording must not
    // change the model an in-flight request uses. The lookup needs a usable selection, so the
    // common dictation path pays only the selection check. A run canceled or superseded while
    // the lookup is in flight must not continue to start the provider.
    const selectionAiConfig = this.cachedAiEnabled ? await loadSelectionAiConfig(textContext) : null
    if (!this.isRunCurrent(runId)) return

    const selectedMicId = this.cachedMicId
    addRuntimeEvent('info', 'recorder', 'Recording started', {
      micId: selectedMicId || 'default',
      preset: this.currentPromptResolution.preset.id || this.currentPromptResolution.preset.name || 'none',
      targetCapture,
      appContext: this.summarizeAppContext(activeAppContext || null),
      promptRouting: {
        appId: this.currentPromptResolution.appId,
        appName: this.currentPromptResolution.appName,
        presetId: this.currentPromptResolution.preset.id,
        presetName: this.currentPromptResolution.preset.name,
        promptRuleId: this.currentPromptResolution.matchedRule?.id,
        summary: this.currentPromptResolution.summary,
      },
      // Reason codes and counts only; see describeTextContextForLog.
      ...(textContextLog && { textContext: textContextLog }),
    })
    addRuntimeEvent('info', 'personalization', 'Prompt routing resolved', {
      appContext: this.summarizeAppContext(activeAppContext || null),
      appId: this.currentPromptResolution.appId,
      appName: this.currentPromptResolution.appName,
      presetId: this.currentPromptResolution.preset.id,
      presetName: this.currentPromptResolution.preset.name,
      promptRuleId: this.currentPromptResolution.matchedRule?.id,
      summary: this.currentPromptResolution.summary,
    })

    this.finalHandledInCurrentRun = false
    this.asrResultReceivedInCurrentRun = false
    this.audioSentSamples = 0
    this.wallTimeAtStopSec = 0
    this.recordedChunks = []
    // Reset audio stats
    this.audioStatsRmsSum = 0
    this.audioStatsPeakRms = 0
    this.audioStatsPeakAmplitude = 0
    this.audioStatsSilentFrames = 0
    this.audioStatsTotalFrames = 0
    this.consecutiveSilentSamples = 0
    this.consecutiveNonVoicedSamples = 0
    this.quietRunSawSignal = false
    this.consecutiveVoicedSamples = 0
    this.currentVolumeWarning = 'none'
    this.hasDetectedVoiceThisSession = false
    this.lastLowVolumeWarnAt = 0
    resetWaveformBarState(this.overlayWaveState, this.overlayService.getBarCount(), 3)

    // Hands-free mode: arm a 5-minute auto-stop timer
    // is handled by the Rust keyboard hook's hard_timeout_release)
    const armHandsFreeTimer = () => {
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
        // 与上限统一由常量推导，避免"改了上限忘了改提醒时机"
      }, (MAX_RECORDING_SEC - RECORDING_COUNTDOWN_SEC) * 1000)
    }

    const runAi = this.freezeRunAiConfig()
    const promptOpts = this.currentPromptResolution
      ? {
        runId,
        systemPrompt: runAi.aiEnabled ? this.currentPromptResolution.systemPrompt : undefined,
        disableAi: !runAi.aiEnabled,
        aiMinDurationSec: runAi.aiMinDurationSec,
        clientMeta: this.cachedClientRuntimeInfo,
        appContext: activeAppContext,
        textContext,
        selectionAiConfig,
        hotwords: this.cachedHotwords.length > 0 ? this.cachedHotwords : undefined,
        language: this.cachedLanguage,
        streamingDisplay: this.cachedStreamingDisplay,
      }
      : {
        runId,
        disableAi: !runAi.aiEnabled,
        aiMinDurationSec: runAi.aiMinDurationSec,
        clientMeta: this.cachedClientRuntimeInfo,
        appContext: activeAppContext,
        textContext,
        selectionAiConfig,
        hotwords: this.cachedHotwords.length > 0 ? this.cachedHotwords : undefined,
        language: this.cachedLanguage,
        streamingDisplay: this.cachedStreamingDisplay,
      }

    // Wrap the async setup so stopRecording can wait for it
    let resolveCaptureReady: () => void
    this.captureReadyPromise = new Promise<void>((resolve) => { resolveCaptureReady = resolve })

    let captureOperation: Promise<unknown> | undefined
    try {
      const captureCallbacks = {
        onData: (buffer: ArrayBuffer) => {
          if (!this.isRunCurrent(runId) || !this.captureAcceptingAudio) return
          if (this.audioSentSamples === 0) {
            console.log('[ptt-diag] first onData buffer', {
              byteLength: buffer.byteLength,
              samples: buffer.byteLength / PCM_BYTES_PER_SAMPLE,
            })
          }
          this.recordedChunks.push(buffer.slice(0))
          provider.sendAudio(buffer)
        },
        onVolume: undefined,
        onFrame: (pcmFrame: Int16Array) => {
          if (!this.isRunCurrent(runId) || !this.captureAcceptingAudio) return
          this.audioSentSamples += pcmFrame.length
          const bars = computeBarsFromPCM(pcmFrame, this.overlayWaveState, {
            barCount: this.overlayService.getBarCount(),
            minHeight: 3,
            maxHeight: 18,
          })
          this.overlayService.pushListeningBars(bars)

          // Compute normalized RMS and peak from the actual PCM frame.
          let sum = 0
          let framePeakRaw = 0
          for (let i = 0; i < pcmFrame.length; i++) {
            const s = pcmFrame[i]
            sum += s * s
            const amp = s < 0 ? -s : s
            if (amp > framePeakRaw) framePeakRaw = amp
          }
          const rms = Math.sqrt(sum / pcmFrame.length) / 32768
          const framePeak = framePeakRaw / 32768

          this.audioStatsTotalFrames++
          this.audioStatsRmsSum += rms
          if (rms > this.audioStatsPeakRms) this.audioStatsPeakRms = rms
          if (framePeak > this.audioStatsPeakAmplitude) this.audioStatsPeakAmplitude = framePeak
          if (rms < RecorderOrchestrator.SILENCE_RMS_THRESHOLD) this.audioStatsSilentFrames++

          this.updateVolumeWarning(classifyMicLevel(rms, framePeak), pcmFrame.length)
        },
      }

      const openCapture = async (plan: MicPlan, endpoints: CaptureEndpoint[]) => {
        if (!this.isRunCurrent(runId)) return null
        const opening = startCapture(
          plan.deviceId || undefined,
          captureCallbacks.onData,
          captureCallbacks.onVolume,
          captureCallbacks.onFrame,
          this.noiseSuppression,
        )
        captureOperation = opening
        const captureResult = await opening
        return this.isRunCurrent(runId) ? { captureResult, plan, endpoints } : null
      }

      // Resolve the route before opening gUM; provider connection and native/WebView metadata
      // remain parallel, but neither branch owns the other branch's cleanup.
      const captureTask = (async () => {
        const initial = await resolveMicPlan(selectedMicId)
        let opened = await openCapture(initial.plan, initial.endpoints)
        if (!opened || !this.isRunCurrent(runId)) return opened

        // A hidden-label auto route may become mappable after the first permissioned stream.
        // The first stream is never sent to the provider; at most one sequential retry follows.
        if (initial.plan.reason === 'unmapped') {
          const retry = await resolveMicPlan('', {
            openedDefaultLabel: opened.captureResult.label,
          })
          if (retry.plan.reason === 'virtual_avoided' && retry.plan.deviceId && this.isRunCurrent(runId)) {
            captureOperation = stopCapture()
            await captureOperation
            if (!this.isRunCurrent(runId)) return null
            opened = await openCapture(retry.plan, retry.endpoints)
          }
        }
        return opened
      })()

      // Provider connection and microphone setup run in parallel, but start is sent only after
      // both complete. Promise.all does not cancel the other branch; the catch below invalidates
      // this run before stopping capture so a late resolver cannot open its route.
      const [, captureResult] = await Promise.all([
        provider.connect(this.buildProviderCallbacks()),
        captureTask,
      ])
      resolveCaptureReady!()
      if (!this.isRunCurrent(runId)) {
        return
      }
      if (!captureResult) return

      const activeMic = captureResult.captureResult
      this.activeCapture = {
        label: activeMic.label,
        isVirtual: classifyActiveMic(activeMic.label, captureResult.endpoints),
      }
      if (this.cachedMicKeepReady && activeMic.label) {
        void bridge.holdMicEndpoint(activeMic.label).catch((error) => {
          addRuntimeEvent('warn', 'audio', 'Failed to hold the microphone endpoint ready', { error: String(error) })
        })
      }

      // Both WebSocket and mic are ready — send start command
      const started = provider.start(promptOpts)
      if (!started) {
        throw new Error('sendStart failed')
      }
      if (this.activeRunAiConfig) {
        // Freeze the provider-reported AI capability after its route is frozen for this run.
        this.activeRunAiConfig = {
          ...this.activeRunAiConfig,
          providerAiExpected: provider.runAiExpected?.(),
        }
      }
      this.captureAcceptingAudio = true
      addRuntimeEvent('info', 'recorder', 'Start sent; audio capture beginning')

      // Audio capture is now active — transition to recording state and show audio bars
      this.recordStartPerf = performance.now()
      if (!this.transition('recording')) {
        this.startRecordingLock = false
        provider.cancel()
        this.finishRun(runId)
        this.resetToIdle()
        if (providerMode === 'server') this.ensureConnection()
        return
      }
      this.startRecordingLock = false
      // 若本次会走流式实时显示，录音一开始就让气泡显示占位，避免中途弹出+缩放导致的抖动。
      // 实时读取供应商/WorkspaceId（避免切换供应商后缓存过期，导致非实时模型也弹气泡）。
      void this.applyStreamingActive()
      this.overlayService.startListeningTicker(runId)
      const avoidedVirtual = captureResult.plan.reason === 'virtual_avoided'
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
        this.pendingOsMicMuted = false
        this.pendingOsMicMutedSamples = 0
      }
      const probeSequence = ++this.micMuteProbeSequence
      if (activeMic.label || !avoidedVirtual) {
        void this.checkMicMuted(activeMic.label || null, runId, probeSequence)
      }
      // 就绪提示音已触发，稍后再静音系统输出（避免把提示音一起静掉）
      this.scheduleSystemMuteIfEnabled()
      armHandsFreeTimer()

      // Check if PTT up arrived while we were initializing
      if (this.pendingStopWhileStarting) {
        this.pendingStopWhileStarting = false
        addRuntimeEvent('info', 'recorder', 'PTT released during initialization; stopping immediately')
        void this.stopRecording()
        return
      }

    } catch (error) {
      resolveCaptureReady!()
      if (!this.isRunCurrent(runId)) return
      this.captureAcceptingAudio = false
      this.pendingStopWhileStarting = false
      // Invalidate the pending route before stopping capture, even if teardown takes time.
      this.finishRun(runId)
      // A failed start must not leave system output muted.
      this.restoreSystemMuteIfNeeded()
      addRuntimeEvent('error', 'recorder', 'Failed to start recording', { error: String(error) })
      // Wait for an in-flight open or close, not the whole route lookup. The invalidated run
      // cannot open another stream while cleanup waits.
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
      // 在悬浮窗显示错误信息，让用户知道发生了什么
      const errMsg = String(error)
      if (errMsg.includes('麦克风') || errMsg.includes('microphone') || errMsg.includes('audio')) { // i18n-allow: 匹配底层中文错误串
        this.overlayService.showError(t('recorder.microphoneUnavailable'))
      } else {
        this.overlayService.showError(t('recorder.startFailed'))
      }
      this.resetToIdle({ keepOverlay: true })
    }
  }

  /**
   * 录音时的音量提醒状态机（两档）：
   *  - muted（PCM 全 0）：麦克风没有任何输入 → 「未检测到声音」
   *  - low （有声音但 RMS 偏低）：距离远 / 说太小声 → 「请靠近麦克风」
   *  - voiced（正常）：连续约 0.5s 即认定恢复，清除提醒
   *
   * 关键准确性约束：「未检测到声音」只在「从录音开始就没听到过正常说话，且这整段安静里
   * 每个采样都为 0」时才报；任何非零输入都只能算声音小。这样也避免把说话后的正常停顿
   * 思考误判成设备故障（那种情况只温和提示「请靠近麦克风」）。
   * 计时/迟滞沿用原逻辑：没听到过说话时更早提醒（2s），
   * 听到过后放宽（5s）；同档每 5s 重弹；连续正常音量 0.5s 才清警告，避免瞬时小声闪烁。
   */
  private updateVolumeWarning(level: MicLevel, sampleCount: number) {
    const REWARN_MS = 5000
    const CLEAR_VOICED = 8000 // ~0.5s @16kHz 累计正常音量才清除
    const VOICED_GAP_TOLERANCE = 4800 // ~300ms：容忍说话中字与字之间的短暂停顿，不清零已累计的清除进度
    const firstWarn = this.hasDetectedVoiceThisSession ? 80000 : 32000 // 5s / 2s @16kHz

    // 系统报了端点静音，但那只是设置标志，不代表采集流真被切断（见 pendingOsMicMuted）。
    // 用真实 PCM 裁决：全 0 累计到阈值才升级成红色高警；一旦出现任何非零采样，
    // 就说明这块设备的 mute 标志不作数，本次录音永久丢弃这条线索。
    if (this.pendingOsMicMuted) {
      const decision = judgeOsMicMute(this.pendingOsMicMutedSamples, level, sampleCount)
      if (decision.verdict === 'confirmed') {
        this.pendingOsMicMuted = false
        this.pendingOsMicMutedSamples = 0
        this.osMicMuted = true
        addRuntimeEvent('warn', 'recorder', 'Microphone is muted by the operating system (confirmed: audio is all-zero)')
        this.overlayService.showMicMutedAlert()
        this.scheduleMicMutedAutoCancel(this.activeRunId)
      } else if (decision.verdict === 'dismissed') {
        this.pendingOsMicMuted = false
        this.pendingOsMicMutedSamples = 0
        addRuntimeEvent('info', 'recorder', 'System reported the microphone as muted but audio is flowing; ignoring the flag')
      } else {
        this.pendingOsMicMutedSamples = decision.silentSamples
      }
    }

    // Preserve the confirmed OS mute alert over lower-priority warnings until normal
    // input returns (for example, the user unmutes the microphone during recording).
    if (this.osMicMuted) {
      if (level === 'voiced') {
        this.consecutiveVoicedSamples += sampleCount
        this.consecutiveNonVoicedSamples = 0
        if (this.consecutiveVoicedSamples < CLEAR_VOICED) return
      } else {
        this.consecutiveNonVoicedSamples += sampleCount
        if (this.consecutiveNonVoicedSamples >= VOICED_GAP_TOLERANCE) this.consecutiveVoicedSamples = 0
        return
      }
      this.osMicMuted = false
      this.clearMicMutedAutoCancelTimer()
      this.overlayService.clearWarning()
      this.currentVolumeWarning = 'none'
      this.consecutiveVoicedSamples = 0
      this.consecutiveSilentSamples = 0
      this.consecutiveNonVoicedSamples = 0
      this.quietRunSawSignal = false
      this.markVoiceDetected()
      return
    }

    if (level === 'voiced') {
      // A shorter burst of normal PCM rules out an all-zero input but does not confirm recovery.
      this.quietRunSawSignal = true
      this.consecutiveVoicedSamples += sampleCount
      this.consecutiveNonVoicedSamples = 0
      if (this.consecutiveVoicedSamples >= CLEAR_VOICED) {
        this.markVoiceDetected()
        this.consecutiveSilentSamples = 0
        this.quietRunSawSignal = false
        if (this.currentVolumeWarning !== 'none') {
          this.overlayService.clearWarning()
          this.currentVolumeWarning = 'none'
        }
      }
      return
    }

    // 非正常音量（muted / low）：累计安静时长；任何非零输入都永久标记本段并非「无声音」。
    this.consecutiveSilentSamples += sampleCount
    this.consecutiveNonVoicedSamples += sampleCount
    if (level === 'low') this.quietRunSawSignal = true
    // 说话时字与字之间的短暂停顿（<~300ms）不清零已累计的正常音量，否则一句话里的自然
    // 停顿会反复把"清除进度"打回 0，导致明明在正常说话也凑不满连续 0.5s、警告始终清不掉。
    // 只有持续安静超过这个小间隙，才认为不是说话停顿、归零重新计。
    if (this.consecutiveNonVoicedSamples >= VOICED_GAP_TOLERANCE) this.consecutiveVoicedSamples = 0

    if (this.consecutiveSilentSamples < firstWarn) return

    // 只有从未正常说过话且整段所有采样均为 0，才允许提示「未检测到声音」。
    const kind: 'muted' | 'low' =
      !this.hasDetectedVoiceThisSession && !this.quietRunSawSignal ? 'muted' : 'low'

    const now = Date.now()
    // 切换到不同档位立即刷新文案；同档位按节流重弹，避免频繁催促
    if (kind === this.currentVolumeWarning && now - this.lastLowVolumeWarnAt < REWARN_MS) return
    this.lastLowVolumeWarnAt = now
    this.currentVolumeWarning = kind
    if (kind === 'muted') {
      addRuntimeEvent('warn', 'recorder', 'No microphone signal detected; device may be wrong or unavailable')
      this.overlayService.showNoSignalWarning({ virtualMic: this.activeCapture?.isVirtual === true })
    } else {
      addRuntimeEvent('warn', 'recorder', 'Microphone volume is low')
      this.overlayService.showLowVolumeWarning()
    }
  }

  private markVoiceDetected() {
    if (this.hasDetectedVoiceThisSession) return
    this.hasDetectedVoiceThisSession = true
    if (this.activeCapture?.isVirtual === false) {
      void rememberWorkingMic(this.activeCapture.label)
    }
  }

  /**
   * 录音开始时查询系统麦克风的静音标志，作为「麦克风已被静音」红色高警的**线索**记录下来；
   * 真正弹警告要等音频帧证实 PCM 全 0（见 pendingOsMicMuted）——系统标志会骗人。
   * 仅在能可靠定位设备时才采信（系统默认设备，或按名字唯一匹配到选中设备），
   * 否则（如选了特定设备但拿不到名字/同名多个）返回不判定，交给基于信号的琥珀提醒兜底。
   */
  private async checkMicMuted(
    activeDeviceLabel: string | null,
    runId: number,
    probeSequence: number,
  ) {
    try {
      // 查询本次 getUserMedia 实际打开的端点，而不是根据设置值或 deviceId 猜测。
      // 设备名无法唯一匹配时 Rust 返回 matched=false，继续交给信号检测兜底。
      const res = await invoke<{ matched: boolean; muted: boolean }>('get_mic_mute_state', {
        deviceLabel: activeDeviceLabel,
      })
      // 后发的实际设备复核优先；旧探测、旧录音或已恢复正常说话时都不能再弹。
      if (probeSequence !== this.micMuteProbeSequence || !this.isRunCurrent(runId)) return
      if (this.state !== 'recording' && !(this.state === 'idle' && this.startRecordingLock)) return
      if (this.hasDetectedVoiceThisSession || !res.matched) return

      if (res.muted) {
        // 只记线索、不弹 UI：等音频帧证实真的全 0（原因见 pendingOsMicMuted 注释）。
        // 已确认、或已在等待证实时都不要重置累计进度（预检查与实际设备复核都会走到这里）。
        if (this.osMicMuted || this.pendingOsMicMuted) return
        this.pendingOsMicMuted = true
        this.pendingOsMicMutedSamples = 0
        addRuntimeEvent('info', 'recorder', 'System reports the microphone endpoint is muted; waiting for audio to confirm')
      } else {
        // 实际打开的端点与预检查不一致，或用户在初始化期间取消了静音。
        this.pendingOsMicMuted = false
        this.pendingOsMicMutedSamples = 0
        if (this.osMicMuted) {
          this.osMicMuted = false
          this.clearMicMutedAutoCancelTimer()
          this.overlayService.clearWarning()
        }
      }
    } catch { /* 查询失败不影响录音，交给信号检测兜底 */ }
  }

  private async stopRecording() {
    if (this.state !== 'recording') {
      addRuntimeEvent('info', 'recorder', 'Ignored stop-recording request', { state: this.state })
      return
    }

    const runId = this.activeRunId
    this.clearMicMutedAutoCancelTimer()

    // Wait for capture setup to complete (getUserMedia + AudioWorklet can take time)
    if (this.captureReadyPromise) {
      try {
        await Promise.race([
          this.captureReadyPromise,
          new Promise<void>((resolve) => setTimeout(resolve, 3000)), // 3s max wait
        ])
      } catch { /* ignore */ }
      this.captureReadyPromise = null
    }
    if (this.state !== 'recording' || !this.isRunCurrent(runId)) return

    this.overlayService.stopListeningTicker()
    addRuntimeEvent('info', 'recorder', 'Recording stopped')

    try { await stopCapture() } catch (error) {
      addRuntimeEvent('error', 'recorder', 'Failed to stop audio capture', { error: String(error) })
    }
    // stopCapture 等待期间用户可能按 Esc 使 run 失效；此时绝不能继续 provider.stop。
    if (this.state !== 'recording' || !this.isRunCurrent(runId)) return

    // 采集已停止，恢复系统输出到静音前的状态
    this.restoreSystemMuteIfNeeded()

    const audioDur = this.getAudioDurationSec()
    const pttHoldMs = elapsedSecFromPerf(this.recordStartPerf) * 1000
    const wallTimeSec = pttHoldMs / 1000
    this.wallTimeAtStopSec = wallTimeSec
    console.log('[ptt-diag] stopRecording', {
      audioSentSamples: this.audioSentSamples,
      audioDurSec: audioDur.toFixed(2),
      wallTimeSec: wallTimeSec.toFixed(2),
      durationRatio: pttHoldMs > 0 ? (audioDur / wallTimeSec).toFixed(3) : 'N/A',
    })

    // 数据一致性检查：PCM 时长应接近实际按住时长
    const durationRatio = wallTimeSec > 0 ? audioDur / wallTimeSec : 1
    if (wallTimeSec > 1 && (durationRatio > 2.0 || durationRatio < 0.3)) {
      addRuntimeEvent('warn', 'recorder', 'Unexpected audio byte count; sample rate may not match', {
        audioDurSec: audioDur.toFixed(2),
        wallTimeSec: wallTimeSec.toFixed(2),
        durationRatio: durationRatio.toFixed(3),
        audioSentSamples: this.audioSentSamples,
        recordedChunksCount: this.recordedChunks.length,
        recordedChunksTotalBytes: this.recordedChunks.reduce((s, c) => s + c.byteLength, 0),
      })
      // 不再丢弃音频，保留以便用户回放和重新识别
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
    const runAi = this.activeRunAiConfig ?? { aiEnabled: false, aiMinDurationSec: 0 }
    const skipAiForShortSpeech = runAi.aiMinDurationSec > 0
      && audioDur < runAi.aiMinDurationSec
    // The overlay reflects this run's start-frozen AI setup (AI on and at/above the start-time
    // minimum), not the live settings.
    const aiEligibleForThisRun = runAi.aiEnabled && !skipAiForShortSpeech && runAi.providerAiExpected !== false

    this.provider.stop({
      pttHoldMs,
      disableAi: skipAiForShortSpeech || undefined,
      disableAiCause: skipAiForShortSpeech ? 'below_min_duration' : undefined,
      audioStats: this.audioStatsTotalFrames > 0 ? {
        avgRms: Math.round((this.audioStatsRmsSum / this.audioStatsTotalFrames) * 10000) / 10000,
        peakRms: Math.round(this.audioStatsPeakRms * 10000) / 10000,
        peakAmplitude: Math.round(this.audioStatsPeakAmplitude * 10000) / 10000,
        silenceRatio: Math.round((this.audioStatsSilentFrames / this.audioStatsTotalFrames) * 1000) / 1000,
        totalFrames: this.audioStatsTotalFrames,
      } : undefined,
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
    this.processingCancelable = true

    const processingTimeoutMs = this.computeProcessingTimeoutMs(audioDur)
    addRuntimeEvent('info', 'recorder', 'Entered processing', {
      audioSec: audioDur,
      timeoutMs: processingTimeoutMs,
    })
    this.overlayService.showThinking(audioDur, runId, { ai: aiEligibleForThisRun })
    this.processingTimeoutId = setTimeout(() => {
      if (this.state !== 'processing' || !this.isRunCurrent(runId)) return
      if (this.textInsertionInFlight) {
        addRuntimeEvent('warn', 'recorder', 'Processing timed out while text insertion is active; extending wait')
        return
      }
      const timedOutCtx: TimedOutProcessingContext = {
        runId,
        timedOutAt: Date.now(),
        workMode: this.provider.mode,
        audioDurationSec: audioDur,
        wallTimeSec,
        suppressLateFinalInsertion: this.cachedSuppressLateFinalInsertion,
        promptResolution: this.currentPromptResolution ? { ...this.currentPromptResolution } : null,
        appContext: this.currentActiveAppContext ? { ...this.currentActiveAppContext } : null,
        audioChunks: this.recordedChunks.slice(),
        probeResult: this.cachedProbeResult ? { ...this.cachedProbeResult } : null,
      }
      this.timedOutProcessingContext = timedOutCtx
      addRuntimeEvent('warn', 'recorder', 'Processing timed out; returning to idle', {
        audioSec: audioDur,
        timeoutMs: processingTimeoutMs,
        lateFinalGraceMs: LATE_FINAL_GRACE_MS,
      })

      // Safety net: if no late final arrives within the grace period, the recording is saved
      // to History (flagged as an empty result) so the user can "re-recognize" it there and a
      // timeout does not lose the whole recording. resetToIdle does not clear recordedChunks,
      // but a following recording replaces that buffer, so the write works from the audio and
      // metadata snapshot held by timedOutCtx instead of the live recorder fields.
      window.setTimeout(() => {
        // Skip if the context is gone: onFinal consumed it during the grace period (the late
        // final is already in History), or a new recording retired it (startRecordingInner has
        // already saved this run's record). Either way exactly one record exists per run.
        if (this.timedOutProcessingContext !== timedOutCtx || !this.isRunCurrent(timedOutCtx.runId)) return
        // The grace period has expired, so reject late results. Retire the old Provider session
        // before saving timeout recovery asynchronously; server mode must rotate its socket so
        // final/done/error events from this generation cannot leak into the next one.
        this.timedOutProcessingContext = null
        this.presentFailureCard(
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
      }, LATE_FINAL_GRACE_MS)

      this.resetToIdle({ preserveLateFinalContext: true })
    }, processingTimeoutMs)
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

  private buildStatsAppId(appContext: ActiveAppContext | null, promptResolution: PromptResolution | null) {
    return _buildStatsAppId(appContext, promptResolution?.appId)
  }

  private buildHistoryMetadata(
    promptResolution?: PromptResolution | null,
    appContext?: ActiveAppContext | null,
  ) {
    const resolved = promptResolution || this.currentPromptResolution || undefined
    const ctx = appContext === undefined ? this.currentActiveAppContext : appContext
    return {
      appId: resolved?.appId,
      appName: resolved?.appName,
      // 录音时聚焦窗口的原始信息（用于反馈排错）
      windowTitle: ctx?.windowTitle || undefined,
      processName: ctx?.processName || undefined,
      windowClass: ctx?.windowClass || undefined,
      promptPresetId: resolved?.preset.id,
      promptPresetName: resolved?.preset.name,
      promptRuleId: resolved?.matchedRule?.id,
      promptSummary: resolved?.summary,
      workMode: this.provider.mode,
    }
  }

  /** Asynchronously resolves the ASR/AI provider info for the given work mode. The caller passes
   *  the mode captured for the run, which can differ from the live provider mode. */
  private async buildProviderMetadata(mode: WorkMode, finalResult?: FinalResult): Promise<{
    asrProvider?: string
    aiProvider?: string
    aiModel?: string
    aiSource?: FinalResult['aiSource']
    aiStatus?: FinalResult['aiStatus']
  }> {
    const executionMeta = {
      aiSource: finalResult?.aiSource,
      aiStatus: finalResult?.aiStatus,
    }
    if (mode === 'server') {
      let asrProvider = finalResult?.asrModel || finalResult?.asrEngine || 'server'
      // 后端返回 HuggingFace repo 全名如 "Qwen/Qwen3-ASR-1.7B"，只取模型名
      const slashIdx = asrProvider.lastIndexOf('/')
      if (slashIdx >= 0) asrProvider = asrProvider.slice(slashIdx + 1)
      if (finalResult?.aiSource === 'custom') {
        return {
          asrProvider,
          aiProvider: finalResult.aiProvider,
          aiModel: finalResult.aiModel,
          ...executionMeta,
        }
      }
      return {
        asrProvider,
        aiProvider: resolveServerModeAiProvider(finalResult?.aiSource),
        ...executionMeta,
      }
    }
    if (mode === 'cloud_api') {
      // Provenance travels with the result. Never fall back to the runtime
      // `cloudAsr.provider` here: the active profile can be switched while the
      // recognition is still being written, which would mislabel the record.
      const asrProvider = formatAsrHistoryProvider(finalResult?.asrEngine, finalResult?.asrModel)
      const aiProvider = finalResult?.aiProvider || await getSetting<string>('cloudAi.provider')
      const aiModel = finalResult?.aiModel || await getSetting<string>('cloudAi.model')
      return { asrProvider, aiProvider: aiProvider || undefined, aiModel: aiModel || undefined, ...executionMeta }
    }
    if (mode === 'local') {
      const modelId = await getSetting<string>('localAsr.modelId')
      const aiEnabled = Boolean(await getSetting<boolean>('aiEnabled'))
      const aiProvider = finalResult?.aiProvider
        || (aiEnabled ? await getSetting<string>('cloudAi.provider') : undefined)
      const aiModel = finalResult?.aiModel
        || (aiEnabled ? await getSetting<string>('cloudAi.model') : undefined)
      return { asrProvider: modelId || 'local', aiProvider, aiModel: aiModel || undefined, ...executionMeta }
    }
    return executionMeta
  }

  private computeProcessingTimeoutMs(audioDurationSec: number) {
    return _computeProcessingTimeoutMs(audioDurationSec, this.provider.mode)
  }

  private consumeTimedOutProcessingContext() {
    const context = this.timedOutProcessingContext
    if (!context) return null
    if (!this.isRunCurrent(context.runId)) {
      this.timedOutProcessingContext = null
      return null
    }
    // 超过 15 秒时把 context 留给已排队的宽限期兜底定时器，避免双方都放弃收尾。
    if (Date.now() - context.timedOutAt > LATE_FINAL_GRACE_MS) return null
    this.timedOutProcessingContext = null
    return context
  }

  private async processFinalResult(
    result: FinalResult,
    context: TimedOutProcessingContext,
    options: { allowInsertionWhenIdle: boolean; source: 'processing' | 'late_after_timeout' },
  ) {
    const runId = context.runId
    const suppressLateFinalInsertion = options.source === 'late_after_timeout'
      && context.suppressLateFinalInsertion
    if (!this.isRunCurrent(runId)) return
    const warning = (result.asrWarning ?? this.activeAsrWarning) === DEEPGRAM_KEYTERM_LIMIT
      ? t('asr.deepgramKeytermLimitWarning')
      : undefined
    // A failed AI cleanup is only reported to the user once the text is actually inserted.
    const aiCleanupFailure = resolveAiCleanupFailure(result)

    // llmText === asrText 说明这段没经过 AI 整理（极速模式，或后端未跑 LLM 直接回 asrText）。
    // 此时文本仍是纯 ASR，「格式规范」由我们兜底；AI 整理过的文本则把格式交给 AI，只做文本替换。
    // New clients may talk to an older server that does not understand text_context. In that case
    // contextApplied is absent: paste the original selection back unchanged instead of replacing it
    // with a spoken edit command.
    const { baseText, rawAsr, selectedEditWasApplied } = resolveContextAwareOutput({
      asrText: result.asrText,
      llmText: result.llmText,
      contextApplied: result.contextApplied,
      textContext: context.appContext?.textContext,
    })
    if (suppressLateFinalInsertion && baseText.trim()) {
      try {
        if (!(await getSetting<boolean>('historyEnabled'))) {
          this.finishRun(runId)
          return
        }
      } catch {
        if (!this.isRunCurrent(runId)) return
        addRuntimeEvent('warn', 'recorder', 'History setting unavailable; discarded late result', { runId })
        this.finishRun(runId)
        return
      }
      if (!this.isRunCurrent(runId)) return
    }

    let textToPaste: string
    try {
      textToPaste = selectedEditWasApplied
        ? await applyTextTransforms(baseText, { rawAsr })
        : baseText
    } catch (error) {
      if (!this.isRunCurrent(runId)) return
      addRuntimeEvent('warn', 'recorder', 'Text post-processing failed', { error: String(error), runId })
      if (suppressLateFinalInsertion) {
        this.finishRun(runId)
      } else if (baseText && baseText.trim()) {
        this.showFallbackAndReset(baseText, 'text_transform_failed', runId, warning)
      } else {
        if (this.state === 'processing') {
          this.overlayService.showNoSpeech({
            reason: 'text_transform_failed',
            mode: this.provider.mode,
            error: String(error),
            runId,
          })
        }
        this.finishRun(runId)
        if (this.state === 'processing') this.resetToIdle({ keepOverlay: true })
      }
      return
    }
    if (!this.isRunCurrent(runId)) return

    const hasText = Boolean(textToPaste && textToPaste.trim())
    const emptyAfterProcessing = !hasText && Boolean(result.asrText?.trim())
    const showEmptyFailure = emptyAfterProcessing
      && (this.state === 'processing' || options.source === 'late_after_timeout')
    const audioDur = context.audioDurationSec
    const wallSec = context.wallTimeSec > 0 ? context.wallTimeSec : audioDur
    const promptResolution = context.promptResolution
    const appContext = context.appContext

    if (showEmptyFailure) {
      this.processingCancelable = false
      this.presentFailureCard(
        runId,
        t('recorder.emptyAfterProcessingTitle'),
        t('recorder.emptyAfterProcessingDetail'),
        warning,
      )
    }

    addRuntimeEvent('info', 'recorder', 'Final result received', {
      runId,
      hasText,
      asrMs: result.asrMs,
      llmMs: result.llmMs,
      durationSec: result.durationSec,
      audioSec: audioDur,
      textLen: textToPaste ? textToPaste.length : 0,
      source: options.source,
      contextApplied: result.contextApplied,
    })

    const historyOutcome = await this.writeRunHistory({
      runId,
      mode: 'revocable',
      audioChunks: context.audioChunks,
      audioSaveFailureLog: 'Failed to save audio file',
      writeFailureLog: 'Failed to write history entry',
      buildRecord: async () => {
        const providerMeta = await this.buildProviderMetadata(context.workMode, result)
        return {
          asrText: result.asrText,
          llmText: textToPaste,
          asrMs: result.asrMs,
          llmMs: result.llmMs,
          durationSec: wallSec,
          audioDurationSec: audioDur > 0 ? audioDur : undefined,
          asrDurationSec: result.durationSec > 0 ? result.durationSec : undefined,
          charCount: hasText ? textToPaste.length : 0,
          isEmpty: !hasText,
          // Distinguish "ASR produced no text in the first place" from "ASR produced text but
          // post-processing emptied it": the latter is our own problem (replacement rules or
          // formatting), so the user must not be led to think nothing was recognized.
          failReason: hasText
            ? undefined
            : result.asrText?.trim()
              ? t('recorder.emptyAfterProcessing')
              : t('recorder.noTranscript'),
          failReasonCode: hasText
            ? undefined
            : result.asrText?.trim()
              ? 'empty_after_processing'
              : 'no_transcript',
          ...this.buildHistoryMetadata(promptResolution, appContext),
          ...providerMeta,
          workMode: context.workMode,
        }
      },
    })

    if (!this.isRunCurrent(runId)) {
      if (historyOutcome.status === 'written') {
        await this.discardCanceledHistory({ recordId: historyOutcome.recordId, audioFilePath: historyOutcome.audioFilePath })
      }
      return
    }
    const historyWriteSucceeded = historyOutcome.status === 'written'
    const historyRetryAvailable = historyWriteSucceeded
      && emptyAfterProcessing
      && Boolean(historyOutcome.audioFilePath)

    if (suppressLateFinalInsertion && hasText && !historyWriteSucceeded) {
      this.finishRun(runId)
      return
    }

    if (!hasText) {
      if (showEmptyFailure) {
        this.overlayService.updateFailureRecovery(historyRetryAvailable ? 'history' : 'none', runId)
      } else if (this.state === 'processing') {
        this.overlayService.showNoSpeech({
          reason: 'final_empty',
          mode: this.provider.mode,
          audioSec: Number(audioDur.toFixed(1)),
          asrMs: result.asrMs,
          llmMs: result.llmMs,
          asrLen: result.asrText?.length ?? 0,
          llmLen: result.llmText?.length ?? 0,
          runId,
        }, warning ? t('asr.deepgramKeytermLimitToast') : undefined)
      } else if (warning) {
        // A late empty final has no card of its own; keep the dropped dictionary visible.
        this.overlayService.showAsrWarning()
      }
      this.finishRun(runId)
      if (this.state === 'processing') {
        this.resetToIdle({ keepOverlay: true })
      }
      return
    }

    if (suppressLateFinalInsertion) {
      this.finishRun(runId)
      if (warning) this.overlayService.showAsrWarning()
      return
    }

    // The single usage write point: the run is current, the text is non-empty,
    // and it is not a suppressed late final — independent of the history setting.
    void this.recordUsageFromFinal(
      runId,
      textToPaste,
      pickVoiceDurationSec({ holdSec: wallSec, audioSec: audioDur, asrSec: result.durationSec }),
      promptResolution,
      appContext,
    )

    this.textInsertionInFlight = true
    try {
      await this.handleTextInsertion(textToPaste, {
        allowWhenIdle: options.allowInsertionWhenIdle,
        runId,
        probeResult: context.probeResult,
        warning,
        aiCleanupFailure,
      })
    } catch (error) {
      if (!this.isRunCurrent(runId)) return
      addRuntimeEvent('error', 'recorder', 'Text insertion threw; showing fallback card', { error: String(error), runId })
      this.showFallbackAndReset(textToPaste, 'paste_exception', runId, warning)
    } finally {
      this.textInsertionInFlight = false
    }
  }

  /**
   * Records one completed dictation in the usage log, then refreshes the
   * personalization profile that is derived from it.
   */
  private async recordUsageFromFinal(
    runId: number,
    finalText: string,
    durationSec: number,
    promptResolution: PromptResolution | null,
    appContext: ActiveAppContext | null,
  ) {
    if (!finalText.trim() || !this.isRunCurrent(runId)) return

    const appId = this.buildStatsAppId(appContext, promptResolution)
    try {
      await recordUsage({
        charCount: finalText.length,
        durationSec,
        appId,
        workMode: this.provider.mode,
        promptPresetId: promptResolution?.preset.id,
      })
    } catch (error) {
      addRuntimeEvent('warn', 'personalization', 'failed to record usage', { error: String(error), runId })
      return
    }
    void bridge.emit('stats-updated')

    const refreshVersion = ++this.userStatsRefreshVersion
    try {
      const nextStats = await getUserStats()
      if (!this.applyUserStats(nextStats, refreshVersion)) return
      addRuntimeEvent('info', 'personalization', 'usage recorded', {
        appId,
        appName: promptResolution?.appName,
        charCount: finalText.length,
        totalWords: nextStats.totalWords,
        totalSessions: nextStats.totalSessions,
      })
    } catch (error) {
      if (refreshVersion !== this.userStatsRefreshVersion) return
      addRuntimeEvent('warn', 'personalization', 'failed to refresh usage profile', { error: String(error) })
    }
  }
}
