import {
  ASR_TIMEOUT_MS,
  AsrProviderError,
  isTimeoutError,
  mapProviderStatus,
  readLimitedBody,
  requestSignal,
  SUPPORTED_ASR_LANGUAGES,
  type AsrProvider,
  type AsrTranscribeInput,
  type AsrTranscribeResult,
  type LimitedBody,
} from './asr'
import { BYTES_PER_SAMPLE, CHANNELS, SAMPLE_RATE } from './audio'

export const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions'
export const GROQ_MODEL = 'whisper-large-v3-turbo'

/**
 * Whisper treats the `prompt` field as preceding text and imitates its style,
 * so this must be a punctuated sentence rather than an instruction. Without it,
 * short Chinese transcripts can contain no punctuation at all; the mixed
 * Chinese/English sentence guides both languages without rewriting either.
 * The client normalizes punctuation width after recognition.
 */
export const GROQ_CHINESE_PUNCTUATION_PROMPT = '以下是中文转写，使用全角标点，例如逗号、句号和问号。The following is an English transcript with half-width punctuation, such as commas, periods, and question marks.'

export interface GroqClientOptions {
  apiKey: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export function normalizeGroqLanguage(language: string | null | undefined): string | null {
  const normalized = (language ?? '').trim().toLowerCase()
  return (SUPPORTED_ASR_LANGUAGES as readonly string[]).includes(normalized) ? normalized : null
}

/**
 * Wraps raw little-endian PCM16 into a canonical 44-byte RIFF/WAVE header.
 * The payload stays a separate Blob part so the Worker never allocates a
 * second flat copy of the recording.
 */
export function pcmToWav(pcm: Blob): Blob {
  const dataSize = pcm.size
  const header = new Uint8Array(44)
  const view = new DataView(header.buffer)
  const bitsPerSample = BYTES_PER_SAMPLE * 8
  const blockAlign = CHANNELS * BYTES_PER_SAMPLE
  const byteRate = SAMPLE_RATE * blockAlign

  const ascii = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      header[offset + index] = text.charCodeAt(index)
    }
  }

  ascii(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, CHANNELS, true)
  view.setUint32(24, SAMPLE_RATE, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitsPerSample, true)
  ascii(36, 'data')
  view.setUint32(40, dataSize, true)

  return new Blob([header, pcm], { type: 'audio/wav' })
}

function buildForm(input: AsrTranscribeInput): FormData {
  const language = normalizeGroqLanguage(input.language)
  const form = new FormData()
  form.set('model', GROQ_MODEL)
  form.set('response_format', 'json')
  if (language) form.set('language', language)
  if (language === 'zh') form.set('prompt', GROQ_CHINESE_PUNCTUATION_PROMPT)
  form.set('file', pcmToWav(input.pcm), 'audio.wav')
  return form
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export class GroqClient implements AsrProvider {
  private readonly fetchImpl: typeof fetch

  constructor(private readonly options: GroqClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis)
  }

  async transcribe(input: AsrTranscribeInput): Promise<AsrTranscribeResult> {
    const apiKey = this.options.apiKey.trim()
    if (!apiKey) throw new AsrProviderError('config')

    const started = performance.now()
    const { signal, timeoutSignal } = requestSignal(
      input.signal,
      this.options.timeoutMs ?? ASR_TIMEOUT_MS,
    )

    let response: Response
    try {
      response = await this.fetchImpl(GROQ_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: buildForm(input),
        signal,
        redirect: 'manual',
      })
    } catch (error) {
      if (input.signal.aborted) throw new AsrProviderError('aborted')
      if (timeoutSignal.aborted || isTimeoutError(error)) throw new AsrProviderError('timeout')
      throw new AsrProviderError('unavailable')
    }

    if (!response.ok) throw mapProviderStatus(response.status)

    let body: LimitedBody
    try {
      body = await readLimitedBody(response, signal)
    } catch (error) {
      if (input.signal.aborted) throw new AsrProviderError('aborted')
      if (timeoutSignal.aborted || isTimeoutError(error)) throw new AsrProviderError('timeout')
      throw new AsrProviderError('unavailable')
    }

    if (body.truncated) throw new AsrProviderError('parse', response.status)

    let payload: unknown
    try {
      payload = JSON.parse(body.text) as unknown
    } catch {
      throw new AsrProviderError('parse', response.status)
    }

    if (!isRecord(payload) || typeof payload.text !== 'string') {
      throw new AsrProviderError('parse', response.status)
    }

    return {
      transcript: payload.text.trim(),
      asrMs: Math.max(0, Math.round(performance.now() - started)),
    }
  }
}
