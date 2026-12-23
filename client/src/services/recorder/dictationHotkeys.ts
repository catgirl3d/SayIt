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
/** Two hands-free presses closer than this count as one. */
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
  translateSelection: () => void
}

type HotkeyLog = (outcome: string, detail?: Record<string, unknown>) => void

/** When a key event reached its listener. */
type ReceivedAt = Pick<StartTrigger, 'receivedAtPerf' | 'receivedAtMs'>

/**
 * What a recording started by another key than PTT waits for: the next hands-free press, or the
 * release of the Ask AI key. PTT events do nothing meanwhile.
 */
type KeyMode = 'hands_free' | 'ask'

/**
 * Turns the dictation keys into recorder commands. The hold key (PTT) and the Ask AI key record
 * while they are held; the hands-free key starts a recording and stops it with the next press.
 * The translate shortcut records nothing and only asks to translate the selected text.
 */
export class DictationHotkeys {
  private suppressed = false
  private mode: KeyMode | null = null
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
    return this.mode === 'hands_free'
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
    bridge.onAskDown(this.keyListener('ask_down', (log, payload, receivedAt) => (
      this.handleAskDown(log, this.startTrigger('ask', payload, receivedAt))
    )))
    bridge.onAskUp(this.keyListener('ask_up', (log) => this.handleAskUp(log)))
    bridge.onTranslateSelection(this.keyListener('translate', (log) => this.handleTranslatePress(log)))
    // The Rust keyboard hook warns before it releases a key held up to the recording limit.
    bridge.onPTTTimeoutWarning(() => {
      if (this.ports.recorderState() !== 'recording') return
      addRuntimeEvent('warn', 'recorder', 'Recording is approaching the five-minute limit')
      this.ports.showTimeoutWarning()
    })
  }

  /**
   * Enforces MAX_RECORDING_SEC for hands-free and Ask AI recordings: warn RECORDING_COUNTDOWN_SEC
   * before the limit, then stop. It also ends an Ask AI recording whose key release never arrived.
   * A held PTT key is released at the same limit by the Rust keyboard hook's hard_timeout_release.
   */
  armLimit(): void {
    if (!this.mode) return
    // Derived from the same constants as the limit, so changing the limit cannot leave the
    // reminder at the old time.
    this.limitTimer = setTimeout(() => {
      // The end of a canceled recording clears this timer only after the capture has stopped.
      if (this.ports.recorderState() !== 'recording') return
      addRuntimeEvent('warn', 'recorder', 'Recording is approaching the five-minute limit')
      this.ports.showTimeoutWarning()
      this.limitTimer = setTimeout(() => {
        if (this.ports.recorderState() !== 'recording') return
        addRuntimeEvent('warn', 'recorder', 'Recording reached five minutes and stopped automatically')
        this.ports.stopRecording()
      }, RECORDING_COUNTDOWN_SEC * 1000)
    }, (MAX_RECORDING_SEC - RECORDING_COUNTDOWN_SEC) * 1000)
  }

  /** Ends the hands-free or Ask AI mode and its limit, so the hold key works again. */
  endMode(): void {
    if (this.limitTimer) {
      clearTimeout(this.limitTimer)
      this.limitTimer = null
    }
    this.mode = null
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
    event: 'down' | 'up' | 'hands_free' | 'ask_down' | 'ask_up' | 'translate',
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
    this.stopHeldRecording(log)
  }

  private handleAskDown(log: HotkeyLog, trigger: StartTrigger): void {
    if (this.isHoldKeyIgnored(log)) return
    // A start in progress belongs to the PTT key, whose release must still stop it.
    if (this.ports.recorderState() !== 'idle' || this.startHandshake.isStarting()) {
      log('ignored', { ignoreReason: 'state_not_idle' })
      return
    }
    log('accepted -> startRecording')
    this.startInMode('ask', trigger)
  }

  private handleAskUp(log: HotkeyLog): void {
    // The key no longer owns a recording: the start was ignored or refused, or the recording has
    // ended or gone hands-free while the key was held.
    if (this.mode !== 'ask') {
      log('ignored', { ignoreReason: 'ask_key_not_held' })
      return
    }
    this.endMode()
    this.stopHeldRecording(log)
  }

  private handleTranslatePress(log: HotkeyLog): void {
    if (this.isHoldKeyIgnored(log)) return
    if (this.ports.recorderState() !== 'idle' || this.startHandshake.isStarting()) {
      log('ignored', { ignoreReason: 'state_not_idle' })
      return
    }
    log('accepted -> translateSelection')
    this.ports.translateSelection()
  }

  private stopHeldRecording(log: HotkeyLog): void {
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
    if (!this.suppressed && !this.mode) return false
    const modeReason = this.mode === 'ask' ? 'ask_key_held' : 'hands_free_mode'
    log('ignored', { ignoreReason: this.suppressed ? 'ptt_suppressed' : modeReason })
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
      this.endMode()
      addRuntimeEvent('info', 'ptt', 'toggle -> stopRecording', { recorderState })
      this.ports.stopRecording()
    } else {
      addRuntimeEvent('info', 'ptt', 'Ignored toggle request', {
        ignoreReason: 'state_not_toggleable',
        recorderState,
        handsFreeMode: this.handsFree,
      })
    }
  }

  private startHandsFree(trigger: StartTrigger): void {
    this.suppressed = true
    setTimeout(() => { this.suppressed = false }, PAUSE_AFTER_HANDS_FREE_START_MS)
    addRuntimeEvent('info', 'ptt', 'toggle -> startRecording', { recorderState: 'idle' })
    // A start already in progress continues hands-free.
    this.startInMode('hands_free', trigger)
  }

  private startInMode(mode: KeyMode, trigger: StartTrigger): void {
    this.mode = mode
    this.ports.startRecording(trigger)
    // A refused start leaves no run whose end would end the mode, and the hold key would stay
    // ignored.
    if (!this.startHandshake.isStarting()) this.endMode()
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
      handsFreeMode: this.handsFree,
      pttSuppressed: this.suppressed,
    }
  }
}
