import {
  durationSeconds,
  MAX_AUDIO_SECONDS,
  MAX_FRAME_BYTES,
  MAX_PCM_BYTES,
  MIN_AUDIO_SECONDS,
  pcmBlob,
  pcmIsSilent,
  roundDuration,
  type PcmChunk,
} from './audio'
import {
  AsrProviderError,
  type AsrTranscribeInput,
  type AsrTranscribeResult,
} from './asr'
import { normalizeQuotaIp } from './hash'
import type { ChargeDecision, ChargeInput } from './usage-guard'
import type { WorkerConfig } from './config'
import { hashPrefix, writeLog } from './logger'
import {
  buildFinal,
  buildSilentFinal,
  commandName,
  MAX_CONTROL_FRAME_BYTES,
  type AsrMetadata,
  type StartOptions,
  validateStart,
} from './protocol'

export type SessionState = 'idle' | 'recording' | 'processing'

export interface SessionSocket {
  send(data: string): void
}

export interface SessionDependencies {
  socket: SessionSocket
  connectionId: string
  clientIp: string
  config: WorkerConfig
  transcribe(input: AsrTranscribeInput): Promise<AsrTranscribeResult>
  charge(input: ChargeInput): Promise<ChargeDecision>
  hash(kind: 'ip' | 'device', value: string): Promise<string>
  waitUntil(promise: Promise<void>): void
  now?: () => number
}

interface RunSnapshot {
  generation: number
  chunks: PcmChunk[]
  byteLength: number
  options: StartOptions
  controller: AbortController
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readyMessage(connectionId: string, asrAvailable: boolean): Record<string, unknown> {
  return {
    type: 'ready',
    connection_id: connectionId,
    asr: asrAvailable,
    llm: false,
    client: 'desktop',
    capabilities: { text_context: true },
  }
}

export class TranscribeSession {
  private readonly socket: SessionSocket
  private readonly connectionId: string
  private readonly clientIp: string
  private readonly config: WorkerConfig
  private readonly transcribe: SessionDependencies['transcribe']
  private readonly charge: SessionDependencies['charge']
  private readonly hash: SessionDependencies['hash']
  private readonly waitUntil: SessionDependencies['waitUntil']
  private readonly now: () => number
  private readonly tasks = new Set<Promise<void>>()
  private chunks: PcmChunk[] = []
  private byteLength = 0
  private generation = 0
  private stateValue: SessionState = 'idle'
  private options: StartOptions = {
    source: 'live',
    language: null,
    hotwords: [],
    textContext: null,
    disableAi: false,
    deviceId: '',
  }
  private abortController: AbortController | null = null
  private closed = false

  constructor(dependencies: SessionDependencies) {
    this.socket = dependencies.socket
    this.connectionId = dependencies.connectionId
    this.clientIp = dependencies.clientIp
    this.config = dependencies.config
    this.transcribe = dependencies.transcribe
    this.charge = dependencies.charge
    this.hash = dependencies.hash
    this.waitUntil = dependencies.waitUntil
    this.now = dependencies.now ?? Date.now

    this.sendJson(readyMessage(this.connectionId, this.config.asrReady && !this.config.serverDisabled))
    writeLog('info', { event: 'ws_connected', connection_id: this.connectionId })
  }

  get state(): SessionState {
    return this.stateValue
  }

  async waitForIdle(): Promise<void> {
    while (this.tasks.size > 0) {
      await Promise.all(Array.from(this.tasks))
    }
  }

  handleMessage(data: string | ArrayBuffer): void {
    if (this.closed) return
    if (typeof data === 'string') {
      this.handleControl(data)
    } else {
      this.handleBinary(data)
    }
  }

  handleClose(): void {
    if (this.closed) return
    this.closed = true
    this.abortController?.abort()
    this.abortController = null
    this.generation += 1
    this.clearAudio()
    this.stateValue = 'idle'
    writeLog('info', { event: 'ws_disconnected', connection_id: this.connectionId })
  }

  private handleControl(raw: string): void {
    if (new TextEncoder().encode(raw).byteLength > MAX_CONTROL_FRAME_BYTES) {
      this.abortController?.abort()
      this.abortController = null
      this.generation += 1
      this.clearAudio()
      this.stateValue = 'idle'
      writeLog('warn', { event: 'ws_control_too_large', connection_id: this.connectionId })
      this.sendJson({
        type: 'error',
        code: 'control_too_large',
        message: 'Control message is too large.',
      })
      this.sendJson({ type: 'done' })
      return
    }

    let payload: unknown
    try {
      payload = JSON.parse(raw)
    } catch {
      writeLog('warn', { event: 'ws_invalid_json', connection_id: this.connectionId })
      return
    }

    const command = commandName(payload)
    if (command === 'start') {
      this.handleStart(payload)
    } else if (command === 'stop') {
      this.handleStop(payload)
    } else if (command === 'ping') {
      this.sendJson({ type: 'pong', ts: this.now() })
    }
  }

  private handleStart(payload: unknown): void {
    const validation = validateStart(payload)
    this.abortController?.abort()
    this.abortController = null
    this.generation += 1
    this.clearAudio()

    if (!validation.ok) {
      this.stateValue = 'idle'
      writeLog('warn', {
        event: 'ws_invalid_start',
        connection_id: this.connectionId,
        code: validation.code,
      })
      this.sendJson({ type: 'error', code: validation.code, message: validation.message })
      this.sendJson({ type: 'done' })
      return
    }

    this.options = validation.options
    this.stateValue = 'recording'
    writeLog('info', {
      event: 'ws_start',
      connection_id: this.connectionId,
      hotwords: validation.options.hotwords.length,
      has_text_context: validation.options.textContext !== null,
    })
  }

  private handleBinary(data: ArrayBuffer): void {
    if (this.stateValue !== 'recording' || data.byteLength === 0) return

    const chunk = new Uint8Array(data)
    const nextByteLength = this.byteLength + chunk.byteLength
    if (
      chunk.byteLength > MAX_FRAME_BYTES
      || nextByteLength > MAX_PCM_BYTES
      || durationSeconds(nextByteLength) > MAX_AUDIO_SECONDS
    ) {
      this.abortController?.abort()
      this.abortController = null
      this.generation += 1
      this.clearAudio()
      this.stateValue = 'idle'
      writeLog('warn', {
        event: 'audio_too_long',
        connection_id: this.connectionId,
        bytes: nextByteLength,
      })
      this.sendJson({
        type: 'error',
        code: 'audio_too_long',
        message: 'Recording is too long: maximum 5 minutes per dictation.',
      })
      this.sendJson({ type: 'done' })
      return
    }

    this.chunks.push(chunk)
    this.byteLength = nextByteLength
  }

  private handleStop(payload: unknown): void {
    if (this.stateValue === 'processing') return
    if (this.stateValue !== 'recording') {
      this.sendJson({ type: 'done' })
      return
    }

    if (isRecord(payload) && Boolean(payload.disable_ai)) {
      this.options.disableAi = true
    }

    const snapshot: RunSnapshot = {
      generation: this.generation,
      chunks: this.chunks,
      byteLength: this.byteLength,
      options: { ...this.options },
      controller: new AbortController(),
    }
    this.chunks = []
    this.byteLength = 0
    this.abortController = snapshot.controller
    this.stateValue = 'processing'

    const task = this.processStop(snapshot)
    this.tasks.add(task)
    void task.finally(() => this.tasks.delete(task))
    this.waitUntil(task)
  }

  private async processStop(snapshot: RunSnapshot): Promise<void> {
    const durationSec = durationSeconds(snapshot.byteLength)
    writeLog('info', {
      event: 'ws_stop',
      connection_id: this.connectionId,
      bytes: snapshot.byteLength,
      duration_sec: roundDuration(durationSec),
    })

    try {
      if (snapshot.byteLength === 0 || durationSec < MIN_AUDIO_SECONDS) {
        this.sendIfCurrent(snapshot.generation, { type: 'done' })
        return
      }

      if (pcmIsSilent(snapshot.chunks)) {
        const metadata = this.asrMetadata()
        if (!metadata) {
          this.sendErrorAndDone(snapshot.generation, 'server_disabled', 'Server recognition is temporarily unavailable.')
          return
        }
        const duration = roundDuration(durationSec)
        if (!this.sendIfCurrent(snapshot.generation, {
          type: 'asr',
          text: '',
          asr_ms: 0,
          duration_sec: duration,
        })) return
        if (!this.sendIfCurrent(snapshot.generation, buildSilentFinal(duration, metadata))) return
        this.sendIfCurrent(snapshot.generation, { type: 'done' })
        return
      }

      if (this.config.serverDisabled || !this.config.asrReady) {
        this.sendErrorAndDone(snapshot.generation, 'server_disabled', 'Server recognition is temporarily unavailable.')
        return
      }

      const metadata = this.asrMetadata()
      if (!metadata) {
        this.sendErrorAndDone(snapshot.generation, 'server_disabled', 'Server recognition is temporarily unavailable.')
        return
      }

      const ipHash = await this.hash('ip', this.clientIp)
      const deviceIdentity = snapshot.options.deviceId || `ip:${normalizeQuotaIp(this.clientIp)}`
      const deviceHash = await this.hash('device', deviceIdentity)
      if (!this.isCurrent(snapshot.generation)) return

      const decision = await this.charge({
        ipHash,
        deviceHash,
        seconds: Math.ceil(durationSec),
      })
      // The quota charge is final; a superseded or closed run keeps it but does not call the provider.
      if (!this.isCurrent(snapshot.generation)) return

      if (decision.status !== 'ok') {
        writeLog('info', {
          event: 'quota_rejected',
          connection_id: this.connectionId,
          reason: decision.reason,
          ip_hash: hashPrefix(ipHash),
          device_hash: hashPrefix(deviceHash),
        })
        const providerLabel = this.config.asrProviderLabel
        if (providerLabel === null) {
          this.sendErrorAndDone(
            snapshot.generation,
            'server_disabled',
            'Server recognition is temporarily unavailable.',
          )
          return
        }
        this.sendErrorAndDone(
          snapshot.generation,
          'quota_exceeded',
          `Free server quota is exhausted. Connect your own ${providerLabel} key in Cloud API for higher limits.`,
        )
        return
      }

      const result = await this.transcribe({
        pcm: pcmBlob(snapshot.chunks),
        language: snapshot.options.language,
        hotwords: snapshot.options.hotwords,
        signal: snapshot.controller.signal,
      })
      if (!this.isCurrent(snapshot.generation)) return

      const duration = roundDuration(durationSec)
      if (!this.sendIfCurrent(snapshot.generation, {
        type: 'asr',
        text: result.transcript,
        asr_ms: result.asrMs,
        duration_sec: duration,
      })) return
      if (!this.sendIfCurrent(snapshot.generation, buildFinal(
        result.transcript,
        result.asrMs,
        duration,
        snapshot.options.textContext,
        metadata,
      ))) return
      this.sendIfCurrent(snapshot.generation, { type: 'done' })
      writeLog('info', {
        event: 'asr_complete',
        connection_id: this.connectionId,
        asr_ms: result.asrMs,
        duration_sec: duration,
      })
    } catch (error) {
      if (!this.isCurrent(snapshot.generation)) return
      if (error instanceof AsrProviderError) {
        writeLog('warn', {
          event: 'asr_error',
          connection_id: this.connectionId,
          kind: error.kind,
          status: error.status,
        })
        if (error.kind === 'aborted') return
        if (error.kind === 'rate_limit') {
          this.sendErrorAndDone(
            snapshot.generation,
            'provider_busy',
            'Recognition rate limit reached. Please try again later.',
          )
          return
        }
        if (error.kind === 'timeout') {
          this.sendErrorAndDone(
            snapshot.generation,
            'timeout',
            'Recognition timed out. Please try again.',
          )
          return
        }
      } else {
        writeLog('error', { event: 'asr_error', connection_id: this.connectionId, kind: 'internal' })
      }
      this.sendErrorAndDone(
        snapshot.generation,
        'recognition_failed',
        'Recognition is temporarily unavailable.',
      )
    } finally {
      if (this.abortController === snapshot.controller) this.abortController = null
      if (this.generation === snapshot.generation && this.stateValue === 'processing') {
        this.stateValue = 'idle'
      }
    }
  }

  /**
   * Metadata comes from the cached config and is present for every known
   * provider, even when its key is missing. An unknown selector has no
   * engine/model, so callers must fail closed instead of fabricating one.
   */
  private asrMetadata(): AsrMetadata | null {
    const { asrEngine, asrModel } = this.config
    return asrEngine !== null && asrModel !== null
      ? { engine: asrEngine, model: asrModel }
      : null
  }

  private isCurrent(generation: number): boolean {
    return !this.closed && this.generation === generation && this.stateValue === 'processing'
  }

  private sendIfCurrent(generation: number, message: Record<string, unknown>): boolean {
    if (!this.isCurrent(generation)) return false
    this.sendJson(message)
    return !this.closed
  }

  private sendErrorAndDone(generation: number, code: string, message: string): void {
    if (!this.sendIfCurrent(generation, { type: 'error', code, message })) return
    this.sendIfCurrent(generation, { type: 'done' })
  }

  private sendJson(message: Record<string, unknown>): void {
    if (this.closed) return
    try {
      this.socket.send(JSON.stringify(message))
    } catch {
      this.closed = true
      this.abortController?.abort()
      this.abortController = null
      this.generation += 1
      this.clearAudio()
      this.stateValue = 'idle'
      writeLog('warn', { event: 'ws_send_failed', connection_id: this.connectionId })
    }
  }

  private clearAudio(): void {
    this.chunks = []
    this.byteLength = 0
  }
}
