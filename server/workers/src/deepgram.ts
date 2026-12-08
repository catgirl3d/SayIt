import {
  ASR_TIMEOUT_MS,
  AsrProviderError,
  isTimeoutError,
  mapProviderStatus,
  MAX_PROVIDER_RESPONSE_BYTES,
  readLimitedBody,
  requestSignal,
  SUPPORTED_ASR_LANGUAGES,
  type AsrTranscribeInput,
  type AsrTranscribeResult,
  type LimitedBody,
  type SentResponse,
} from './asr'
import { BYTES_PER_SAMPLE, CHANNELS, SAMPLE_RATE } from './audio'
import { writeLog } from './logger'

export const DEEPGRAM_URL = 'https://api.deepgram.com/v1/listen'
export const DEEPGRAM_MODEL = 'nova-3'
export const DEEPGRAM_TIMEOUT_MS = ASR_TIMEOUT_MS
export const MAX_KEYTERM_TOKENS = 500
export const MAX_DEEPGRAM_QUERY_CHARS = 8 * 1024
export const MAX_KEYTERM_ERROR_BODY_BYTES = 16 * 1024

export type DeepgramTranscribeInput = Omit<AsrTranscribeInput, 'signal'> & { signal?: AbortSignal }

export interface DeepgramClientOptions {
  apiKey: string
  mipOptOut: boolean
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export function mapLanguage(language: string | null | undefined): string {
  const normalized = (language ?? '').trim().toLowerCase()
  if ((SUPPORTED_ASR_LANGUAGES as readonly string[]).includes(normalized)) {
    return normalized
  }
  return 'multi'
}

function hotwordTokenCost(term: string): number {
  const charsPerToken = /^[\x20-\x7e]*$/.test(term) ? 3 : 2
  return Math.max(1, Math.ceil(term.length / charsPerToken))
}

export function estimateHotwordTokens(words: string[]): number {
  let total = 0
  for (const word of words) {
    const term = word.trim()
    if (!term) continue
    total += hotwordTokenCost(term)
  }
  return total
}

export interface ListenUrl {
  url: string
  keyterms: string[]
}

export function buildListenUrl(
  language: string | null,
  hotwords: string[],
  mipOptOut: boolean,
): ListenUrl {
  const params = new URLSearchParams()
  params.set('model', DEEPGRAM_MODEL)
  params.set('smart_format', 'true')
  params.set('punctuate', 'true')
  params.set('language', mapLanguage(language))
  params.set('encoding', `linear${BYTES_PER_SAMPLE * 8}`)
  params.set('sample_rate', String(SAMPLE_RATE))
  params.set('channels', String(CHANNELS))
  params.set('redact_usage', 'true')
  if (mipOptOut) params.set('mip_opt_out', 'true')

  let url = `${DEEPGRAM_URL}?${params.toString()}`
  let tokenCount = 0
  const selected: string[] = []

  for (const hotword of hotwords) {
    const term = hotword.trim()
    if (!term) continue

    const tokenCost = hotwordTokenCost(term)
    if (tokenCount + tokenCost > MAX_KEYTERM_TOKENS) continue

    const addition = `&keyterm=${encodeURIComponent(term)}`
    if (url.length + addition.length > MAX_DEEPGRAM_QUERY_CHARS) break

    url += addition
    selected.push(term)
    tokenCount += tokenCost
  }

  return { url, keyterms: selected }
}

function isKeytermLimitBody(body: LimitedBody): boolean {
  if (body.truncated) return false

  try {
    const parsed: unknown = JSON.parse(body.text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false
    const message = (parsed as Record<string, unknown>).err_msg
    return typeof message === 'string' && message.toLowerCase().includes('keyterm limit exceeded')
  } catch {
    return false
  }
}

export class DeepgramClient {
  private readonly fetchImpl: typeof fetch

  constructor(private readonly options: DeepgramClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis)
  }

  async transcribe(input: DeepgramTranscribeInput): Promise<AsrTranscribeResult> {
    if (!this.options.apiKey.trim()) {
      throw new AsrProviderError('config')
    }

    const started = performance.now()
    const firstRequest = buildListenUrl(input.language, input.hotwords, this.options.mipOptOut)
    let sent = await this.send(firstRequest.url, input, input.signal)
    let response = sent.response

    if (response.status === 400 && firstRequest.keyterms.length > 0) {
      const body = await this.readBody(sent, input.signal)
      if (isKeytermLimitBody(body)) {
        writeLog('info', { event: 'deepgram_keyterm_retry', keyterms: firstRequest.keyterms.length })
        const retryRequest = buildListenUrl(input.language, [], this.options.mipOptOut)
        sent = await this.send(retryRequest.url, input, input.signal)
        response = sent.response
      }
    }

    if (!response.ok) {
      throw mapProviderStatus(response.status)
    }

    const body = await this.readBody(sent, input.signal, MAX_PROVIDER_RESPONSE_BYTES)
    if (body.truncated) throw new AsrProviderError('parse', response.status)

    let payload: unknown
    try {
      payload = JSON.parse(body.text) as unknown
    } catch {
      throw new AsrProviderError('parse', response.status)
    }

    const transcript = this.readTranscript(payload)
    return {
      transcript,
      asrMs: Math.max(0, Math.round(performance.now() - started)),
    }
  }

  private async send(
    url: string,
    input: DeepgramTranscribeInput,
    parentSignal: AbortSignal | undefined,
  ): Promise<SentResponse> {
    const { signal, timeoutSignal } = requestSignal(parentSignal, this.options.timeoutMs ?? DEEPGRAM_TIMEOUT_MS)

    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Token ${this.options.apiKey.trim()}`,
          'Content-Type': 'audio/raw',
        },
        body: input.pcm,
        signal,
        redirect: 'manual',
      })
      return { response, signal, timeoutSignal }
    } catch (error) {
      if (parentSignal?.aborted) throw new AsrProviderError('aborted')
      if (timeoutSignal.aborted || isTimeoutError(error)) throw new AsrProviderError('timeout')
      throw new AsrProviderError('unavailable')
    }
  }

  private async readBody(
    sent: SentResponse,
    parentSignal: AbortSignal | undefined,
    maxBytes = MAX_KEYTERM_ERROR_BODY_BYTES,
  ): Promise<LimitedBody> {
    try {
      return await readLimitedBody(sent.response, sent.signal, maxBytes)
    } catch (error) {
      if (parentSignal?.aborted) throw new AsrProviderError('aborted')
      if (sent.timeoutSignal.aborted || isTimeoutError(error)) throw new AsrProviderError('timeout')
      throw new AsrProviderError('unavailable')
    }
  }

  private readTranscript(payload: unknown): string {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new AsrProviderError('parse')
    }

    const results = (payload as Record<string, unknown>).results
    const channels = results && typeof results === 'object' && !Array.isArray(results)
      ? (results as Record<string, unknown>).channels
      : null
    const firstChannel = Array.isArray(channels) ? channels[0] : null
    const alternatives = firstChannel && typeof firstChannel === 'object' && !Array.isArray(firstChannel)
      ? (firstChannel as Record<string, unknown>).alternatives
      : null
    const firstAlternative = Array.isArray(alternatives) ? alternatives[0] : null
    const transcript = firstAlternative && typeof firstAlternative === 'object' && !Array.isArray(firstAlternative)
      ? (firstAlternative as Record<string, unknown>).transcript
      : null

    if (typeof transcript !== 'string') throw new AsrProviderError('parse')
    return transcript.trim()
  }
}
