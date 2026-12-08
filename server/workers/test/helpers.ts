import { SAMPLE_RATE } from '../src/audio'
import type { WorkerConfig } from '../src/config'
import { getAsrProviderDefinition } from '../src/providers'
import type { SessionSocket } from '../src/session'

export class TestSocket implements SessionSocket {
  readonly messages: Record<string, unknown>[] = []

  send(data: string): void {
    this.messages.push(JSON.parse(data) as Record<string, unknown>)
  }
}

export function testConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  const providerId = overrides.asrProviderId === undefined ? 'deepgram' : overrides.asrProviderId
  const definition = getAsrProviderDefinition(providerId)
  const config = {
    asrProviderId: providerId,
    asrProviderLabel: overrides.asrProviderLabel === undefined
      ? definition?.label ?? null
      : overrides.asrProviderLabel,
    asrEngine: overrides.asrEngine ?? definition?.engine ?? null,
    asrModel: overrides.asrModel ?? definition?.model ?? null,
    asrApiKey: 'test-key',
    quotaHashSalt: 'test-salt',
    telegramAlert: null,
    alertTimeZone: null,
    deviceSeconds: 1200,
    ipSeconds: 3600,
    globalSeconds: 14400,
    serverDisabled: false,
    deepgramMipOptOut: false,
    notice: null,
    ...overrides,
  }

  return {
    ...config,
    asrReady: overrides.asrReady ?? (
      definition !== null
      && config.asrApiKey.trim().length > 0
      && config.quotaHashSalt.trim().length > 0
    ),
  }
}

export function pcm(seconds: number, amplitude = 1000): ArrayBuffer {
  const sampleCount = Math.floor(seconds * SAMPLE_RATE)
  const buffer = new ArrayBuffer(sampleCount * 2)
  const view = new DataView(buffer)
  for (let offset = 0; offset < buffer.byteLength; offset += 2) {
    view.setInt16(offset, amplitude, true)
  }
  return buffer
}

export function jsonMessage(value: unknown): string {
  return JSON.stringify(value)
}

export function deferred<T>(): {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
} {
  let resolvePromise: (value: T) => void = () => undefined
  let rejectPromise: (error: unknown) => void = () => undefined
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  return {
    promise,
    resolve: resolvePromise,
    reject: rejectPromise,
  }
}
