import { addRuntimeEvent } from '../debugLog'
import { ServerNotConfiguredError, WebSocketConnectError } from '../runtimeConfig'
import type { TranscriptionCallbacks, TranscriptionProvider } from '../transcription'

const RETRY_DELAY_MS = 5000

export interface ProviderConnectionPorts {
  /** The provider of the current work mode; switching the mode replaces it. */
  currentProvider: () => TranscriptionProvider
  buildCallbacks: () => TranscriptionCallbacks
  /** Computer subtitles own the provider, so dictation must not reconnect it. */
  isProviderLent: () => boolean
}

/** Keeps the provider of the current work mode connected between recordings. */
export class ProviderConnection {
  private attempt: Promise<void> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly ports: ProviderConnectionPorts) {}

  /** Connects the provider unless it is ready. Never throws: a failure is logged and, where
   *  nothing else retries it, retried. */
  ensure(): void {
    const provider = this.ports.currentProvider()
    if (this.ports.isProviderLent() || provider.isReady()) return
    // This attempt replaces the queued retry, which could otherwise restart it mid-handshake.
    this.cancelRetry()
    const attempt = provider.connect(this.ports.buildCallbacks()).catch((error) => this.handleFailure(error))
    this.attempt = attempt
    void attempt.finally(() => { if (this.attempt === attempt) this.attempt = null })
  }

  /**
   * Ends the provider session of a run that no longer needs it, so its late results are dropped.
   * ServerProvider does that by closing the socket, and nothing else reopens it: without a new
   * connection the next recording would be refused as not ready.
   */
  retireSession(provider = this.ports.currentProvider()): void {
    provider.cancel()
    if (this.ports.currentProvider().mode === 'server') this.ensure()
  }

  /** Resolves once the connection attempt in progress, if any, has ended. */
  async settled(): Promise<void> {
    await this.attempt
  }

  cancelRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private handleFailure(error: unknown): void {
    if (error instanceof ServerNotConfiguredError) {
      addRuntimeEvent('warn', 'websocket', 'No server address is configured; not reconnecting')
      return
    }
    // The socket was created, so websocket.ts already schedules its own backoff reconnect, or the
    // close was intentional. A second 5 s loop here would double the attempts and the log lines.
    // Failures before a socket exists (settings reads, a bad URL) still retry below.
    if (error instanceof WebSocketConnectError) {
      addRuntimeEvent('warn', 'websocket', 'Preconnection failed; websocket auto-reconnect will retry', { error: String(error) })
      return
    }
    addRuntimeEvent('warn', 'websocket', 'Preconnection failed; retrying in 5s', { error: String(error) })
    this.cancelRetry()
    this.retryTimer = setTimeout(() => this.ensure(), RETRY_DELAY_MS)
  }
}
