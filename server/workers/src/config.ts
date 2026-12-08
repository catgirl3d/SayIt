import { writeLog } from './logger'
import { applyNoticeProvider, parseNotice, type Notice } from './notice'
import {
  getAsrProviderDefinition,
  readAsrProviderKey,
  resolveAsrProviderId,
  type AsrProviderId,
} from './providers'
import type { UsageGuard } from './usage-guard'

export const DEFAULT_DEVICE_QUOTA_SECONDS = 1_200
export const DEFAULT_IP_QUOTA_SECONDS = 3_600
export const DEFAULT_GLOBAL_QUOTA_SECONDS = 14_400

export interface WorkerEnv extends Omit<
  Env,
  | 'ASR_PROVIDER'
  | 'DEEPGRAM_API_KEY'
  | 'GROQ_API_KEY'
  | 'QUOTA_HASH_SALT'
  | 'TELEGRAM_BOT_TOKEN'
  | 'TELEGRAM_CHAT_ID'
  | 'QUOTA_DEVICE_SECONDS'
  | 'QUOTA_IP_SECONDS'
  | 'QUOTA_GLOBAL_SECONDS'
  | 'SERVER_DISABLED'
  | 'DEEPGRAM_MIP_OPT_OUT'
  | 'ALERT_TIME_ZONE'
  | 'NOTICE_JSON'
  | 'USAGE_GUARD'
> {
  ASR_PROVIDER?: string
  DEEPGRAM_API_KEY?: string
  GROQ_API_KEY?: string
  QUOTA_HASH_SALT?: string
  TELEGRAM_BOT_TOKEN?: string
  TELEGRAM_CHAT_ID?: string
  QUOTA_DEVICE_SECONDS?: string | number
  QUOTA_IP_SECONDS?: string | number
  QUOTA_GLOBAL_SECONDS?: string | number
  SERVER_DISABLED?: string | boolean
  DEEPGRAM_MIP_OPT_OUT?: string | boolean
  ALERT_TIME_ZONE?: string
  NOTICE_JSON?: unknown
  USAGE_GUARD: DurableObjectNamespace<UsageGuard>
}

export interface TelegramAlertTarget {
  botToken: string
  chatId: string
}

export interface QuotaLimits {
  deviceSeconds: number
  ipSeconds: number
  globalSeconds: number
}

export interface WorkerConfig extends QuotaLimits {
  asrProviderId: AsrProviderId | null
  asrProviderLabel: string | null
  asrEngine: string | null
  asrModel: string | null
  asrApiKey: string
  quotaHashSalt: string
  telegramAlert: TelegramAlertTarget | null
  alertTimeZone: string | null
  asrReady: boolean
  serverDisabled: boolean
  deepgramMipOptOut: boolean
  notice: Notice | null
}

const configCache = new WeakMap<object, WorkerConfig>()

function parsePositiveInteger(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}

function parseBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return fallback

  const normalized = value.trim().toLowerCase()
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false
  return fallback
}

export function getQuotaLimits(env: WorkerEnv): QuotaLimits {
  return {
    deviceSeconds: parsePositiveInteger(env.QUOTA_DEVICE_SECONDS, DEFAULT_DEVICE_QUOTA_SECONDS),
    ipSeconds: parsePositiveInteger(env.QUOTA_IP_SECONDS, DEFAULT_IP_QUOTA_SECONDS),
    globalSeconds: parsePositiveInteger(env.QUOTA_GLOBAL_SECONDS, DEFAULT_GLOBAL_QUOTA_SECONDS),
  }
}

function parseTelegramAlert(env: WorkerEnv): TelegramAlertTarget | null {
  const botToken = typeof env.TELEGRAM_BOT_TOKEN === 'string' ? env.TELEGRAM_BOT_TOKEN.trim() : ''
  const chatId = typeof env.TELEGRAM_CHAT_ID === 'string' ? env.TELEGRAM_CHAT_ID.trim() : ''
  if (botToken.length === 0 || chatId.length === 0) return null
  return { botToken, chatId }
}

function parseAlertTimeZone(value: unknown): string | null {
  const timeZone = typeof value === 'string' ? value.trim() : ''
  if (timeZone.length === 0) return null

  try {
    new Intl.DateTimeFormat('en-GB', { timeZone })
    return timeZone
  } catch (error) {
    // Only an unknown zone name is expected here; anything else is a runtime fault and must surface.
    if (!(error instanceof RangeError)) throw error
    writeLog('warn', { event: 'alert_time_zone_invalid' })
    return null
  }
}

export function parseConfig(env: WorkerEnv): WorkerConfig {
  const rawNotice = parseNotice(env.NOTICE_JSON)
  if (rawNotice.reason) {
    writeLog('warn', { event: 'notice_invalid', reason: rawNotice.reason })
  }

  const definition = getAsrProviderDefinition(resolveAsrProviderId(env.ASR_PROVIDER))
  const resolvedNotice = applyNoticeProvider(rawNotice.notice, definition?.label ?? null)
  if (resolvedNotice.reason) {
    writeLog('warn', { event: 'notice_invalid', reason: resolvedNotice.reason })
  }

  const asrApiKey = definition ? readAsrProviderKey(definition, env) : ''
  const quotaHashSalt = typeof env.QUOTA_HASH_SALT === 'string' ? env.QUOTA_HASH_SALT : ''

  return {
    ...getQuotaLimits(env),
    asrProviderId: definition?.id ?? null,
    asrProviderLabel: definition?.label ?? null,
    asrEngine: definition?.engine ?? null,
    asrModel: definition?.model ?? null,
    asrApiKey,
    quotaHashSalt,
    telegramAlert: parseTelegramAlert(env),
    alertTimeZone: parseAlertTimeZone(env.ALERT_TIME_ZONE),
    asrReady: definition !== null && asrApiKey.length > 0 && quotaHashSalt.trim().length > 0,
    serverDisabled: parseBoolean(env.SERVER_DISABLED, false),
    deepgramMipOptOut: parseBoolean(env.DEEPGRAM_MIP_OPT_OUT, false),
    notice: resolvedNotice.notice,
  }
}

export function getConfig(env: WorkerEnv): WorkerConfig {
  const cached = configCache.get(env)
  if (cached) return cached

  const config = parseConfig(env)
  configCache.set(env, config)
  return config
}
