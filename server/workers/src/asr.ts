/**
 * Shared ASR provider contract and helpers.
 *
 * Every provider adapter implements the same `AsrProvider` interface and uses
 * the same error kinds so `session.ts` never depends on a single provider. The
 * WebSocket protocol stays provider-agnostic: only engine and model strings
 * travel back to the client.
 */

export const ASR_TIMEOUT_MS = 20_000
export const MAX_PROVIDER_RESPONSE_BYTES = 1024 * 1024
export const SUPPORTED_ASR_LANGUAGES = ['ru', 'uk', 'en', 'de', 'zh'] as const

export type AsrProviderErrorKind =
  | 'config'
  | 'timeout'
  | 'aborted'
  | 'rate_limit'
  | 'unavailable'
  | 'parse'

export class AsrProviderError extends Error {
  readonly kind: AsrProviderErrorKind
  readonly status: number | null

  constructor(kind: AsrProviderErrorKind, status: number | null = null) {
    super(kind)
    this.name = 'AsrProviderError'
    this.kind = kind
    this.status = status
  }
}

export interface AsrTranscribeInput {
  pcm: Blob
  language: string | null
  hotwords: string[]
  signal: AbortSignal
}

export interface AsrTranscribeResult {
  transcript: string
  asrMs: number
}

export interface AsrProvider {
  transcribe(input: AsrTranscribeInput): Promise<AsrTranscribeResult>
}

export interface LimitedBody {
  text: string
  truncated: boolean
}

export interface SentResponse {
  response: Response
  signal: AbortSignal
  timeoutSignal: AbortSignal
}

function abortReason(): DOMException {
  return new DOMException('The operation was aborted', 'AbortError')
}

function decodeChunks(chunks: readonly Uint8Array[], totalBytes: number): string {
  const bytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) throw signal.reason ?? abortReason()

  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = (): void => signal.removeEventListener('abort', onAbort)
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(signal.reason ?? abortReason())
    }

    signal.addEventListener('abort', onAbort, { once: true })
    void reader.read().then(
      (result) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(result)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      },
    )
  })
}

/**
 * Reads a response body up to `maxBytes` while staying abort-aware. Providers
 * use it for success payloads and for the Deepgram keyterm-retry error body.
 */
export async function readLimitedBody(
  response: Response,
  signal: AbortSignal,
  maxBytes = MAX_PROVIDER_RESPONSE_BYTES,
): Promise<LimitedBody> {
  if (!response.body) return { text: '', truncated: false }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0

  while (true) {
    const { done, value } = await readChunk(reader, signal)
    if (done) {
      return { text: decodeChunks(chunks, bytes), truncated: false }
    }

    if (value.byteLength === 0) continue

    const remaining = maxBytes - bytes
    if (value.byteLength > remaining) {
      if (remaining > 0) chunks.push(value.slice(0, remaining))
      void reader.cancel().catch(() => undefined)
      return { text: decodeChunks(chunks, bytes + Math.max(remaining, 0)), truncated: true }
    }

    chunks.push(value)
    bytes += value.byteLength
  }
}

export function isTimeoutError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'TimeoutError') return true
  if (error instanceof Error && /timed out|timeout/i.test(error.message)) return true
  return false
}

export function requestSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; timeoutSignal: AbortSignal } {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return {
    timeoutSignal,
    signal: parent ? AbortSignal.any([parent, timeoutSignal]) : timeoutSignal,
  }
}

const CONFIG_STATUSES = new Set([401, 403])

/**
 * All adapters classify provider HTTP failures the same way: authentication
 * failures are configuration errors, 429 is a rate limit, and every other
 * non-ok response (including manuals-redirect 3xx) is unavailable.
 */
export function mapProviderStatus(status: number): AsrProviderError {
  if (status === 429) return new AsrProviderError('rate_limit', status)
  if (CONFIG_STATUSES.has(status)) return new AsrProviderError('config', status)
  return new AsrProviderError('unavailable', status)
}
