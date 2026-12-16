import { invoke } from '@tauri-apps/api/core'
import { t } from '@/i18n'
import { addRuntimeEvent } from '../debugLog'
import { classifyActiveMic, rememberWorkingMic } from '../micRouting'
import type { MicLevel } from './helpers'
import { describeMicSource, micSourceChanged } from './micSourceReminder'
import type { OverlayService } from './OverlayService'
import type { OpenedRunCapture } from './runCapture'
import {
  advanceVolume,
  applySystemMuteReport,
  createVolumeState,
  dropSystemMuteClue,
  type VolumeEffect,
  type VolumeState,
} from './volumeMonitor'

const MUTED_AUTO_CANCEL_MS = 3000

/**
 * Watches the microphone of one recording at a time: says which microphone records, warns when it
 * is quiet or silent, and closes a recording whose microphone is muted in the system. Outside
 * begin() and end() nothing is watched, so a late check, frame or timer of an earlier recording
 * has no effect.
 */
export class MicrophoneMonitor {
  /** The watched run; 0 outside a recording. */
  private runId = 0
  private volume: VolumeState = createVolumeState()
  private capture: { label: string; isVirtual: boolean | null } | null = null
  /** Counts the system mute checks: only the latest one may report, because the check of the
   *  opened device replaces the earlier check of the selected one. */
  private muteCheck = 0
  /** Closes a recording with a muted microphone, so the overlay does not stay open forever. */
  private autoCancelTimer: ReturnType<typeof setTimeout> | null = null
  /** Last successfully opened input route in this app process. Kept in memory on purpose. */
  private lastSourceIdentity: string | null = null

  constructor(
    private readonly overlay: OverlayService,
    private readonly cancelMutedRecording: (runId: number) => void,
  ) {}

  /**
   * Starts watching a new run. Reads the system mute flag before the capture opens, so the first
   * PCM frame can arbitrate it immediately (the flag alone is not enough; see systemMutePending
   * in volumeMonitor.ts).
   */
  begin(runId: number, selectedMicId: string): void {
    this.end()
    this.runId = runId
    void this.checkSelectedMic(selectedMicId)
  }

  /** Reports the microphone that the run actually records from. */
  captureOpened({ captureResult, plan, endpoints }: OpenedRunCapture, selectedMicId: string): void {
    const { label } = captureResult
    this.capture = { label, isVirtual: classifyActiveMic(label, endpoints) }
    const avoidedVirtual = plan.reason === 'virtual_avoided'
    this.announceSource(captureResult, selectedMicId, avoidedVirtual)

    // The early mute result describes the original Windows default, not its replacement.
    if (avoidedVirtual) this.volume = dropSystemMuteClue(this.volume)
    const check = ++this.muteCheck
    if (label || !avoidedVirtual) void this.checkSystemMute(label || null, check)
  }

  /** Feeds one PCM frame into the volume monitor and applies its overlay and log effects. */
  feed(level: MicLevel, sampleCount: number): void {
    if (this.runId === 0) return
    const { state, effects } = advanceVolume(this.volume, {
      level,
      sampleCount,
      now: Date.now(),
      virtualMic: this.capture?.isVirtual === true,
    })
    this.volume = state
    for (const effect of effects) this.applyVolumeEffect(effect)
  }

  /** Stops watching. Whatever ends a recording must call this. */
  end(): void {
    this.clearAutoCancelTimer()
    this.runId = 0
    this.volume = createVolumeState()
    this.capture = null
    this.muteCheck++
  }

  private announceSource(
    active: OpenedRunCapture['captureResult'],
    selectedMicId: string,
    avoidedVirtual: boolean,
  ): void {
    const { identity, mode, label: name } = describeMicSource(
      active,
      selectedMicId,
      t('mic.title'),
      avoidedVirtual ? 'avoided-virtual' : undefined,
    )
    if (!micSourceChanged(this.lastSourceIdentity, identity)) return
    this.lastSourceIdentity = identity
    const label = avoidedVirtual ? t('mic.avoidedVirtualHint', { name }) : name
    this.overlay.showMicSourceHint({ mode, label })
    addRuntimeEvent('info', 'recorder', 'Input source reminder shown', { mode, label })
  }

  private applyVolumeEffect(effect: VolumeEffect): void {
    switch (effect.type) {
      case 'os-mic-mute-confirmed':
        addRuntimeEvent(
          'warn', 'recorder', 'Microphone is muted by the operating system (confirmed: audio is all-zero)',
        )
        this.overlay.showMicMutedAlert()
        this.startAutoCancelTimer()
        break
      case 'os-mic-mute-dismissed':
        addRuntimeEvent(
          'info', 'recorder',
          'System reported the microphone as muted but audio is flowing; ignoring the flag',
        )
        break
      case 'confirmed-mute-cleared':
        this.clearAutoCancelTimer()
        this.overlay.clearWarning()
        break
      case 'warning-cleared':
        this.overlay.clearWarning()
        break
      case 'no-signal-warning':
        addRuntimeEvent(
          'warn', 'recorder', 'No microphone signal detected; device may be wrong or unavailable',
        )
        this.overlay.showNoSignalWarning({ virtualMic: effect.virtualMic })
        break
      case 'low-volume-warning':
        addRuntimeEvent('warn', 'recorder', 'Microphone volume is low')
        this.overlay.showLowVolumeWarning()
        break
      case 'voice-detected':
        if (this.capture?.isVirtual === false) void rememberWorkingMic(this.capture.label)
        break
    }
  }

  private startAutoCancelTimer(): void {
    const { runId } = this
    this.autoCancelTimer = setTimeout(() => {
      this.autoCancelTimer = null
      addRuntimeEvent(
        'info', 'recorder', 'Muted microphone warning timed out; recording will close automatically',
        { runId, timeoutMs: MUTED_AUTO_CANCEL_MS },
      )
      this.cancelMutedRecording(runId)
    }, MUTED_AUTO_CANCEL_MS)
  }

  private clearAutoCancelTimer(): void {
    if (this.autoCancelTimer) {
      clearTimeout(this.autoCancelTimer)
      this.autoCancelTimer = null
    }
  }

  /** Checks the system mute state before the capture opens. The default device needs no device
   *  enumeration, which can be slow. */
  private async checkSelectedMic(selectedMicId: string): Promise<void> {
    // Take the number before any await, so the later check of the opened device reliably
    // replaces this one.
    const check = ++this.muteCheck
    // An empty value and the Web Media "default" both mean the current Windows default recording
    // endpoint. With null the native side reads GetMute of that endpoint; deviceId only locates a
    // device and takes no part in the mute verdict.
    if (!selectedMicId || selectedMicId === 'default') {
      await this.checkSystemMute(null, check)
      return
    }

    try {
      const devices = await navigator.mediaDevices.enumerateDevices()
      if (check !== this.muteCheck) return
      const selected = devices.find((device) => (
        device.kind === 'audioinput' && device.deviceId === selectedMicId
      ))
      const label = selected?.label.trim()
      // Without the name of the selected device, do not fall back to the system default endpoint:
      // that could report the state of a different microphone.
      if (!label) return
      await this.checkSystemMute(label, check)
    } catch {
      // A failed early check does not affect the recording: once the capture opens, its
      // MediaStreamTrack.label is checked again.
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
  private async checkSystemMute(deviceLabel: string | null, check: number): Promise<void> {
    try {
      // Query the endpoint that this getUserMedia call actually opened instead of guessing from
      // the setting value or deviceId. When the name cannot be matched uniquely, Rust returns
      // matched=false and the signal-based detection remains the fallback.
      const { matched, muted } = await invoke<{ matched: boolean; muted: boolean }>(
        'get_mic_mute_state', { deviceLabel },
      )
      // Stale checks and recordings where speech was already heard must not raise the alert.
      if (check !== this.muteCheck || this.volume.hasDetectedVoice || !matched) return

      // For a muted report, record the clue only, no UI: wait for audio frames to confirm
      // all-zero PCM (see volumeMonitor.ts). A pending or confirmed clue is never re-armed,
      // because both the early check and the check of the opened device reach this point.
      const report = applySystemMuteReport(this.volume, muted)
      this.volume = report.state
      if (report.armed) {
        addRuntimeEvent(
          'info', 'recorder', 'System reports the microphone endpoint is muted; waiting for audio to confirm',
        )
      }
      // A "not muted" report means the actually opened endpoint differs from the early check, or
      // the user unmuted during setup: it drops the clue and clears a confirmed mute with its
      // auto-cancel timer.
      for (const effect of report.effects) this.applyVolumeEffect(effect)
    } catch { /* A failed query must not affect recording; signal-based detection is the fallback. */ }
  }
}
