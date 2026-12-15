import * as bridge from '../bridge'
import { addRuntimeEvent } from '../debugLog'

/** Slightly longer than the ready tone (~150 ms), so the tone itself is not muted. */
const MUTE_DELAY_MS = 250

/** Mutes the computer's sound while a recording runs and restores it afterwards. */
export class SystemOutputMute {
  private muteRequested = false
  private timer: ReturnType<typeof setTimeout> | null = null

  /** Mutes the output once the ready tone has finished. */
  schedule(): void {
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      this.apply()
    }, MUTE_DELAY_MS)
  }

  /** Drops a pending mute and returns the output to its state before the mute. Whatever ends a
   *  recording must call this, even when the mute has not been applied yet. */
  restore(): void {
    this.clearTimer()
    if (!this.muteRequested) return
    this.muteRequested = false
    void bridge.restoreSystemOutput().catch((error) => {
      addRuntimeEvent('warn', 'recorder', 'Failed to restore system audio', { error: String(error) })
    })
  }

  private apply(): void {
    if (this.muteRequested) return
    this.muteRequested = true
    void bridge.muteSystemOutput().catch((error) => {
      // Do not reset muteRequested: a late failure may arrive during the next recording, which still
      // needs its restore. After a failed mute the native restore does nothing.
      addRuntimeEvent('warn', 'recorder', 'Failed to mute system audio', { error: String(error) })
    })
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
