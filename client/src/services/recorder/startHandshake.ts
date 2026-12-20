/**
 * Hidden "start is in progress" state: RecorderState is still 'idle' while the provider
 * connection and audio capture are being prepared. This keeps a PTT release that arrives in
 * that window from being lost without adding a 'starting' value to the public recorder state.
 * It performs no I/O and owns no timers; the orchestrator decides what a deferred stop means.
 */
export class StartHandshake {
  private starting = false
  private stopRequested = false

  begin() {
    this.starting = true
    this.stopRequested = false
  }

  isStarting() {
    return this.starting
  }

  /** A PTT release latched during the start; the orchestrator drops post-release audio. */
  isStopRequested() {
    return this.stopRequested
  }

  requestStop() {
    if (!this.starting) return false
    this.stopRequested = true
    return true
  }

  release() {
    const requested = this.stopRequested
    this.starting = false
    this.stopRequested = false
    return requested
  }

  dropStopRequest() {
    this.stopRequested = false
  }

  reset() {
    this.starting = false
    this.stopRequested = false
  }
}
