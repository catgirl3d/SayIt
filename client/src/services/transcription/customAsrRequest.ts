import { invoke } from '@tauri-apps/api/core'
import { buildAsrProviderConfig, CUSTOM_ASR_PROVIDER, findAsrProvider, type AsrProfile } from '@/services/settings/asrProviderCatalog'
import { isLiveOnlyAsrProvider } from '@/lib/asrModels'
import { t } from '@/i18n'
import { errorProtocolCode } from '@/lib/errorMessages'
import type { SpeechInputLanguage } from '../speechInputLanguage'
import { PCM_SAMPLE_RATE } from '../pcmFormat'
import type { AsrWarningCode } from './types'

interface CustomAsrResult {
  text: string
  elapsed_ms: number
}

interface CustomAsrInput {
  profile: AsrProfile
  audioB64: string
  sampleRate: number
  language: SpeechInputLanguage
  hotwords: readonly string[]
  isCurrent: () => boolean
}

interface CloudTranscribeRequest {
  audio_b64: string
  sample_rate: number
  asr_config: ReturnType<typeof buildAsrProviderConfig>
  hotwords: string[]
  leading_context_ms?: number
}

// Must equal ErrorCode::AsrProtocolMismatch, checked by a Rust test in error_protocol.rs.
const AUTO_PROTOCOL_MISMATCH_CODE = 'asr_protocol_mismatch'
type CustomAsrProtocol = 'transcriptions' | 'chat'
const successfulAutoProtocol = new Map<string, CustomAsrProtocol>()

function makeRequest(input: CustomAsrInput): CloudTranscribeRequest {
  return {
    audio_b64: input.audioB64,
    sample_rate: input.sampleRate,
    asr_config: buildAsrProviderConfig(input.profile, input.language),
    hotwords: [...input.hotwords],
  }
}

function autoProtocolCacheKey(profileId: string, request: CloudTranscribeRequest): string {
  const extra = request.asr_config.extra ?? {}
  const rawBaseUrl = typeof extra.base_url === 'string' ? extra.base_url.trim() : ''
  let baseUrl: string
  try {
    const url = new URL(rawBaseUrl)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    url.pathname = url.pathname
      .replace(/\/(?:audio\/transcriptions|chat\/completions)\/?$/, '')
      .replace(/\/+$/, '')
    baseUrl = url.toString()
  } catch {
    baseUrl = ''
  }
  const model = typeof extra.model === 'string' ? extra.model.trim() : ''
  return JSON.stringify([profileId, baseUrl, model])
}

function withProtocol(request: CloudTranscribeRequest, protocol: 'transcriptions' | 'chat'): CloudTranscribeRequest {
  return {
    ...request,
    asr_config: {
      ...request.asr_config,
      extra: { ...(request.asr_config.extra ?? {}), protocol },
    },
  }
}

async function send(request: CloudTranscribeRequest): Promise<CustomAsrResult> {
  return invoke<CustomAsrResult>('cloud_transcribe', { request })
}

export async function transcribeCustomAsr(input: CustomAsrInput): Promise<CustomAsrResult | null> {
  if (!input.isCurrent()) return null
  const profile = { ...input.profile }
  const request = makeRequest({ ...input, profile })
  const configuredProtocol = profile.protocol ?? 'transcriptions'
  if (configuredProtocol !== 'auto') {
    try {
      const result = await send(request)
      return input.isCurrent() ? result : null
    } catch (error) {
      if (!input.isCurrent()) return null
      throw error
    }
  }

  const cacheKey = autoProtocolCacheKey(profile.id, request)
  const cachedProtocol = successfulAutoProtocol.get(cacheKey)
  if (cachedProtocol) {
    try {
      const result = await send(withProtocol(request, cachedProtocol))
      if (!input.isCurrent()) return null
      successfulAutoProtocol.set(cacheKey, cachedProtocol)
      return result
    } catch (error) {
      if (!input.isCurrent()) return null
      throw error
    }
  }

  try {
    const result = await send(withProtocol(request, 'transcriptions'))
    if (!input.isCurrent()) return null
    successfulAutoProtocol.set(cacheKey, 'transcriptions')
    return result
  } catch (error) {
    if (!input.isCurrent()) return null
    if (errorProtocolCode(error) !== AUTO_PROTOCOL_MISMATCH_CODE) {
      throw error
    }
    try {
      const result = await send(withProtocol(request, 'chat'))
      if (!input.isCurrent()) return null
      successfulAutoProtocol.set(cacheKey, 'chat')
      return result
    } catch (chatError) {
      if (!input.isCurrent()) return null
      throw chatError
    }
  }
}

/** Result of a cloud ASR request; only the standard providers ever add a warning. */
export interface CloudAsrResult {
  text: string
  elapsed_ms: number
  warning?: AsrWarningCode
}

export interface CloudAsrInput {
  profile: AsrProfile
  /** Base64 of 16 kHz mono Int16 PCM. */
  audioB64: string
  language: SpeechInputLanguage
  hotwords?: readonly string[]
  /**
   * Milliseconds of already-transcribed context at the start of the audio. Only the Deepgram batch
   * route accepts it, so the caller decides when to pass it; the custom route never receives it.
   */
  leadingContextMs?: number
  isCurrent: () => boolean
}

/**
 * Transcribes PCM with a cloud ASR profile: a custom profile goes through transcribeCustomAsr, any
 * other provider through one cloud_transcribe request. Both routes resolve to null when the run is
 * no longer current before sending, when the result arrives, or when the request fails, so a stale
 * run never surfaces a result or an error.
 */
export async function transcribeWithAsrProfile(input: CloudAsrInput): Promise<CloudAsrResult | null> {
  if (isLiveOnlyAsrProvider(input.profile.provider)) {
    const label = findAsrProvider(input.profile.provider)?.label ?? input.profile.provider
    throw new Error(t('asr.err.liveOnlyBatch', { label }))
  }
  const hotwords = input.hotwords ?? []
  if (input.profile.provider === CUSTOM_ASR_PROVIDER) {
    return transcribeCustomAsr({
      profile: input.profile,
      audioB64: input.audioB64,
      sampleRate: PCM_SAMPLE_RATE,
      language: input.language,
      hotwords,
      isCurrent: input.isCurrent,
    })
  }

  if (!input.isCurrent()) return null
  const leadingContextMs = input.leadingContextMs ?? 0
  const request: CloudTranscribeRequest = {
    audio_b64: input.audioB64,
    sample_rate: PCM_SAMPLE_RATE,
    asr_config: buildAsrProviderConfig(input.profile, input.language),
    hotwords: [...hotwords],
    ...(leadingContextMs > 0 ? { leading_context_ms: leadingContextMs } : {}),
  }
  try {
    const result = await invoke<CloudAsrResult>('cloud_transcribe', { request })
    return input.isCurrent() ? result : null
  } catch (error) {
    if (!input.isCurrent()) return null
    throw error
  }
}
