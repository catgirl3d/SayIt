import type { AsrProvider } from './asr'
import { DEEPGRAM_MODEL, DeepgramClient } from './deepgram'
import { GROQ_MODEL, GroqClient } from './groq'

export const DEFAULT_ASR_PROVIDER = 'deepgram'
export const ASR_PROVIDER_IDS = ['deepgram', 'groq'] as const
export type AsrProviderId = (typeof ASR_PROVIDER_IDS)[number]
export type AsrProviderKeyBinding = 'DEEPGRAM_API_KEY' | 'GROQ_API_KEY'

export interface AsrProviderKeyEnv {
  DEEPGRAM_API_KEY?: unknown
  GROQ_API_KEY?: unknown
}

export interface AsrProviderCreateOptions {
  apiKey: string
  mipOptOut?: boolean
  fetchImpl?: typeof fetch
}

export interface AsrProviderDefinition {
  id: AsrProviderId
  label: string
  engine: string
  model: string
  keyBinding: AsrProviderKeyBinding
  create(options: AsrProviderCreateOptions): AsrProvider
}

const DEFINITIONS: Record<AsrProviderId, AsrProviderDefinition> = {
  deepgram: {
    id: 'deepgram',
    label: 'Deepgram',
    engine: 'deepgram',
    model: DEEPGRAM_MODEL,
    keyBinding: 'DEEPGRAM_API_KEY',
    create: ({ apiKey, mipOptOut, fetchImpl }) => {
      const client = new DeepgramClient({
        apiKey,
        mipOptOut: mipOptOut === true,
        fetchImpl,
      })
      return { transcribe: (input) => client.transcribe(input) }
    },
  },
  groq: {
    id: 'groq',
    label: 'Groq',
    engine: 'groq',
    model: GROQ_MODEL,
    keyBinding: 'GROQ_API_KEY',
    create: ({ apiKey, fetchImpl }) => new GroqClient({ apiKey, fetchImpl }),
  },
}

/**
 * Resolves the deploy-time selector. An absent variable keeps the historical
 * Deepgram default; explicitly blank and unknown values fail closed instead of
 * silently falling back so a deploy cannot report readiness for the wrong key.
 */
export function resolveAsrProviderId(value: unknown): AsrProviderId | null {
  if (value === undefined) return DEFAULT_ASR_PROVIDER
  if (typeof value !== 'string') return null

  const id = value.trim()
  if (!id) return null
  return getAsrProviderDefinition(id)?.id ?? null
}

export function getAsrProviderDefinition(id: string | null | undefined): AsrProviderDefinition | null {
  if (!id || !Object.hasOwn(DEFINITIONS, id)) return null
  return DEFINITIONS[id as AsrProviderId]
}

export function readAsrProviderKey(
  definition: AsrProviderDefinition,
  env: AsrProviderKeyEnv,
): string {
  const value = env[definition.keyBinding]
  return typeof value === 'string' ? value.trim() : ''
}
