import * as bridge from '../bridge'
import { addRuntimeEvent } from '../debugLog'
import { isModifierPTTSetting } from './helpers'
import type { StartHandshake } from './startHandshake'
import {
  MAX_RECORDING_SEC,
  RECORDING_COUNTDOWN_SEC,
  type PTTEventPayload,
  type RecorderState,
  type StartTrigger,
} from './types'

/** Text inserted sooner after the release of a modifier key could still be read as a shortcut. */
const MODIFIER_RELEASE_GUARD_MS = 200
/** Two toggle presses closer than this count as one. The hands-free and Ask AI keys share it. */
const TOGGLE_COOLDOWN_MS = 500
/** Dictation keys stay ignored this long after a hands-free start. */
const PAUSE_AFTER_HANDS_FREE_START_MS = 500

export interface DictationHotkeyPorts {
  recorderState: () => RecorderState
  /** Computer subtitles own the provider and the overlay, so dictation keys do nothing. */
  areSubtitlesActive: () => boolean
  startRecording: (trigger: StartTrigger) => void
  stopRecording: () => void
  showTimeoutWarning: () => void
}

type HotkeyLog = (outcome: string, detail?: Record<string, unknown>) => void

/** When a key event reached its listener. */
type ReceivedAt = Pick<StartTrigger, 'receivedAtPerf' | 'receivedAtMs'>

/**
 * Turns the dictation keys into recorder commands. The hold key (PTT) records while it is held;
 * the hands-free and Ask AI keys start a recording and stop it with the next press.
 */
export class DictationHotkeys {
  private suppressed = false
  private handsFreeActive = false
  private lastTogglePressAt = 0
  private lastReleaseAt = 0
  private lastReleaseUsedModifier = false
  private limitTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly startHandshake: StartHandshake,
    private readonly ports: DictationHotkeyPorts,
  ) {}

  /** The current recording was started hands-free, so releasing the hold key does not stop it. */
  get handsFree(): boolean {
    return this.handsFreeActive
  }

  /** Ignores the dictation keys, e.g. while the welcome guide asks the user to try one. */
  setSuppressed(suppressed: boolean): void {
    this.suppressed = suppressed
  }

  listen(): void {
    bridge.onPTTDown(this.keyListener('down', (log, payload, receivedAt) => (
      this.handleDown(log, this.startTrigger('ptt', payload, receivedAt))
    )))
    bridge.onPTTUp(this.keyListener('up', (log, payload) => this.handleUp(log, payload)))
    bridge.onToggleHandsFree(this.keyListener('hands_free', (log, payload, receivedAt) => (
      this.handleTogglePress(log, this.startTrigger('hands_free', payload, receivedAt))
    )))
    bridge.onToggleAsk(this.keyListener('ask', (log, payload, receivedAt) => (
      this.handleTogglePress(log, this.startTrigger('ask', payload, receivedAt))
    )))
    // The Rust keyboard hook warns before it releases a key held up to the recording limit.
    bridge.onPTTTimeoutWarning(() => {
      if (this.ports.recorderState() !== 'recording') return
      addRuntimeEvent('warn', 'recorder', 'Recording is approaching the five-minute limit')
      this.ports.showTimeoutWarning()
    })
  }

  /**
   * Hands-free runs have no held key, so this timer enforces MAX_RECORDING_SEC: warn
   * RECORDING_COUNTDOWN_SEC before the limit, then stop. A held PTT key is released at the same
   * limit by the Rust keyboard hook's hard_timeout_release.
   */
  armHandsFreeLimit(): void {
    if (!this.handsFreeActive) return
    // Derived from the same constants as the limit, so changing the limit cannot leave the
    // reminder at the old time.
    this.limitTimer = setTimeout(() => {
      // The end of a canceled recording clears this timer only after the capture has stopped.
      if (this.ports.recorderState() !== 'recording') return
      addRuntimeEvent('warn', 'recorder', 'Hands-free recording is approaching the five-minute limit')
      this.ports.showTimeoutWarning()
      this.limitTimer = setTimeout(() => {
        if (this.ports.recorderState() !== 'recording') return
        addRuntimeEvent(
          'warn', 'recorder', 'Hands-free recording reached five minutes and stopped automatically',
        )
        this.ports.stopRecording()
      }, RECORDING_COUNTDOWN_SEC * 1000)
    }, (MAX_RECORDING_SEC - RECORDING_COUNTDOWN_SEC) * 1000)
  }

  /** Turns the hands-free mode and its limit off, so the hold key works again. */
  endHandsFree(): void {
    if (this.limitTimer) {
      clearTimeout(this.limitTimer)
      this.limitTimer = null
    }
    this.handsFreeActive = false
  }

  /** Waits until the system has seen the release of a modifier used as the hold key. */
  async waitForModifierRelease(): Promise<void> {
    if (!this.lastReleaseUsedModifier) return
    const elapsedMs = Date.now() - this.lastReleaseAt
    if (elapsedMs >= MODIFIER_RELEASE_GUARD_MS) return
    const waitMs = MODIFIER_RELEASE_GUARD_MS - elapsedMs
    addRuntimeEvent('info', 'recorder', 'Waiting for modifier keys to settle before inserting text', {
      waitMs,
      lastPTTUpAt: this.lastReleaseAt,
    })
    await new Promise((resolve) => setTimeout(resolve, waitMs))
  }

  /**
   * Wraps a handler with the arrival time of the event, the subtitle check and the log of the event
   * and its outcome.
   */
  private keyListener(
    event: 'down' | 'up' | 'hands_free' | 'ask',
    handle: (log: HotkeyLog, payload: PTTEventPayload, receivedAt: ReceivedAt) => void,
  ): (data?: unknown) => void {
    return (data) => {
      // First, so the start-timing record counts from the arrival of the event, not from the checks
      // and the logging below.
      const receivedAt: ReceivedAt = { receivedAtPerf: performance.now(), receivedAtMs: Date.now() }
      if (this.ports.areSubtitlesActive()) return
      // Some senders give no key details.
      const payload: PTTEventPayload = data && typeof data === 'object' ? data : {}
      const context = this.eventContext(payload)
      addRuntimeEvent('info', 'ptt', `event:${event}`, context)
      handle((outcome, detail) => {
        addRuntimeEvent('info', 'ptt', `event:${event} ${outcome}`, { ...context, ...detail })
      }, payload, receivedAt)
    }
  }

  private startTrigger(
    source: StartTrigger['source'],
    payload: PTTEventPayload,
    receivedAt: ReceivedAt,
  ): StartTrigger {
    const { timestamp } = payload
    return {
      source,
      ...(typeof timestamp === 'number' && Number.isFinite(timestamp) && { keyTimestampMs: timestamp }),
      ...receivedAt,
    }
  }

  private handleDown(log: HotkeyLog, trigger: StartTrigger): void {
    if (this.isHoldKeyIgnored(log)) return
    if (this.ports.recorderState() !== 'idle') {
      log('ignored', { ignoreReason: 'state_not_idle' })
      return
    }
    log('accepted -> startRecording')
    this.ports.startRecording(trigger)
  }

  private handleUp(log: HotkeyLog, payload: PTTEventPayload): void {
    this.lastReleaseAt = Date.now()
    this.lastReleaseUsedModifier = Boolean(
      payload.altKey || payload.ctrlKey || payload.shiftKey || isModifierPTTSetting(payload.pttSetting),
    )
    if (this.isHoldKeyIgnored(log)) return
    if (this.ports.recorderState() === 'recording') {
      log('accepted -> stopRecording')
      this.ports.stopRecording()
      return
    }
    // The release arrived while the recording is still starting (the state is still 'idle').
    if (this.startHandshake.requestStop()) {
      log('deferred — startRecording in progress')
      return
    }
    log('ignored', { ignoreReason: 'state_not_recording' })
  }

  private isHoldKeyIgnored(log: HotkeyLog): boolean {
    if (!this.suppressed && !this.handsFreeActive) return false
    log('ignored', { ignoreReason: this.suppressed ? 'ptt_suppressed' : 'hands_free_mode' })
    return true
  }

  private handleTogglePress(log: HotkeyLog, trigger: StartTrigger): void {
    if (this.suppressed) {
      log('ignored', { ignoreReason: 'ptt_suppressed' })
      return
    }
    log('accepted')
    const recorderState = this.ports.recorderState()
    const now = Date.now()
    if (now - this.lastTogglePressAt < TOGGLE_COOLDOWN_MS) {
      addRuntimeEvent('info', 'ptt', 'Ignored toggle request', { ignoreReason: 'cooldown', recorderState })
      return
    }
    this.lastTogglePressAt = now

    if (recorderState === 'idle') {
      this.startHandsFree(trigger)
    } else if (recorderState === 'recording') {
      this.endHandsFree()
      addRuntimeEvent('info', 'ptt', 'toggle -> stopRecording', { recorderState })
      this.ports.stopRecording()
    } else {
      addRuntimeEvent('info', 'ptt', 'Ignored toggle request', {
        ignoreReason: 'state_not_toggleable',
        recorderState,
        handsFreeMode: this.handsFreeActive,
      })
    }
  }

  private startHandsFree(trigger: StartTrigger): void {
    this.handsFreeActive = true
    this.suppressed = true
    setTimeout(() => { this.suppressed = false }, PAUSE_AFTER_HANDS_FREE_START_MS)
    addRuntimeEvent('info', 'ptt', 'toggle -> startRecording', { recorderState: 'idle' })
    this.ports.startRecording(trigger)
    // A refused start leaves no run whose end would end the mode, and the hold key would stay
    // ignored. A start already in progress continues hands-free.
    if (!this.startHandshake.isStarting()) this.endHandsFree()
  }

  private eventContext(payload: PTTEventPayload) {
    return {
      source: payload.source || 'unknown',
      keycode: payload.keycode,
      rawcode: payload.rawcode,
      modifiers: {
        alt: payload.altKey,
        ctrl: payload.ctrlKey,
        shift: payload.shiftKey,
      },
      reason: payload.reason,
      pttSetting: payload.pttSetting,
      timestamp: payload.timestamp,
      recorderState: this.ports.recorderState(),
      handsFreeMode: this.handsFreeActive,
      pttSuppressed: this.suppressed,
    }
  }
}
