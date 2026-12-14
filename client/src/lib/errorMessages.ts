/**
 * 把底层异常翻译成用户能据此行动的一句话。
 *
 * 为什么需要这个：设置页原来直接把 `String(error)` 贴到界面上，用户看到的是
 * 「连接失败：TypeError: Failed to fetch」——这句话不区分「网址打错了」「本机没网」
 * 「服务挂了」「被 WAF 拦了」，四种情况的下一步完全不同，用户无从下手。
 *
 * 原始文本不丢弃：`detail` 保留原文给能看懂的人排查，UI 以次要字号展示。
 */

import { t, type TranslationKey } from '@/i18n'
import { ASR_PROTOCOL_MISMATCH_CODE, NATIVE_ERROR_CODES } from '@/lib/errorCodes'
import { REASONING_EFFORT_OPTIONS } from '@/services/settings/aiProviderCatalog'

export type ErrorActionHint = 'reset_url' | 'check_key' | 'switch_source' | 'retry' | 'none'

/** Error codes produced only by the client-side classification here; they never arrive in the envelope. */
export const CLASSIFIED_ERROR_CODES = [
  'server_unreachable',
  'server_forbidden',
  'server_not_sayit',
  'server_internal',
  'provider_reasoning_effort_invalid',
] as const

interface TaggedServerError {
  /** Error code sent by the SayIt server (the Cloudflare ASR Worker or a self-hosted SayIt backend). */
  serverCode: string
  /**
   * Typed as string on purpose: the literal codes come from `as const` on
   * TAGGED_SERVER_ERRORS, and `FriendlyErrorCode` is derived from this table, so referring to
   * it here would be circular.
   */
  code: string
  messageKey: TranslationKey
  action: ErrorActionHint
}

/** Server errors with a dedicated client message. This is the only such table. */
export const TAGGED_SERVER_ERRORS = [
  { serverCode: 'quota_exceeded', code: 'server_quota_exceeded', messageKey: 'err.server.quotaExceeded', action: 'none' },
  { serverCode: 'provider_busy', code: 'server_busy', messageKey: 'err.server.busy', action: 'retry' },
  { serverCode: 'server_disabled', code: 'server_asr_unavailable', messageKey: 'err.server.asrUnavailable', action: 'none' },
  { serverCode: 'timeout', code: 'server_timeout', messageKey: 'err.server.timeout', action: 'retry' },
  { serverCode: 'recognition_failed', code: 'server_recognition_failed', messageKey: 'err.server.recognitionFailed', action: 'retry' },
] as const satisfies readonly TaggedServerError[]

type EnvelopeErrorCode =
  | (typeof NATIVE_ERROR_CODES)[number]
  | (typeof TAGGED_SERVER_ERRORS)[number]['code']

export type FriendlyErrorCode = EnvelopeErrorCode | (typeof CLASSIFIED_ERROR_CODES)[number]

export interface FriendlyError {
  /** 稳定分类；可持久化，展示时再按当前界面语言取文案。 */
  code: FriendlyErrorCode
  /** 一句话说清发生了什么，以及该往哪个方向查 */
  message: string
  /** 原始异常文本，供排查用；UI 以次要字号展示 */
  detail: string
  /** 建议提供的动作按钮类型，由调用方决定要不要渲染 */
  action: ErrorActionHint
}

const ERROR_PROTOCOL_PREFIX = 'sayit_error:'

interface DecodedError {
  code: EnvelopeErrorCode | null
  text: string
}

/** Split `sayit_error:<code>:<detail>`; null when the value does not carry the envelope. */
function errorProtocolParts(error: unknown): { code: string; text: string } | null {
  const value = error instanceof Error ? (error.message || String(error)) : String(error)
  if (!value.startsWith(ERROR_PROTOCOL_PREFIX)) return null

  const separator = value.indexOf(':', ERROR_PROTOCOL_PREFIX.length)
  if (separator < 0) return null
  return {
    code: value.slice(ERROR_PROTOCOL_PREFIX.length, separator),
    text: value.slice(separator + 1),
  }
}

/** Build the `sayit_error:<code>:<detail>` envelope that `decodeError` reads back. */
function encodeErrorProtocol(code: EnvelopeErrorCode, detail: string): string {
  return `${ERROR_PROTOCOL_PREFIX}${code}:${detail}`
}

/**
 * Tag a SayIt server error with its stable client code when the table has one.
 * Every other error, including one without a string code, keeps its plain text. The recorder
 * passes it to `describeProviderError`, which may still classify that text; `describeServerError`
 * treats it as a failed connection.
 */
export function tagServerError(code: unknown, message: string): string {
  const tagged = TAGGED_SERVER_ERRORS.find((entry) => entry.serverCode === code)
  return tagged ? encodeErrorProtocol(tagged.code, message) : message
}

/** User-facing description for a tagged server code; null for every other error. */
function describeTaggedServerError(stableCode: EnvelopeErrorCode | null, text: string): FriendlyError | null {
  const tagged = TAGGED_SERVER_ERRORS.find((entry) => entry.code === stableCode)
  return tagged
    ? { code: tagged.code, message: t(tagged.messageKey), detail: text, action: tagged.action }
    : null
}

/** Raw codes callers may branch on before the friendly translation layer. */
type RawErrorCode = (typeof NATIVE_ERROR_CODES)[number] | typeof ASR_PROTOCOL_MISMATCH_CODE

/**
 * True when `error` carries the `sayit_error:` envelope with exactly `code`.
 * For callers that branch on a Rust-side code before the UI translation layer; the parameter
 * type limits `code` to the shared contract, so a renamed or mistyped code fails type checking.
 */
export function hasErrorCode(error: unknown, code: RawErrorCode): boolean {
  return errorProtocolParts(error)?.code === code
}

/** True when `error` carries a `sayit_error:` envelope with a recognized code; an unknown code does not count. */
export function hasErrorEnvelope(error: unknown): boolean {
  return decodeError(error).code !== null
}

/** Codes the `sayit_error:` envelope can carry: native codes plus server-tagged codes. */
const ENVELOPE_ERROR_CODES: ReadonlySet<string> = new Set<EnvelopeErrorCode>([
  ...NATIVE_ERROR_CODES,
  ...TAGGED_SERVER_ERRORS.map((entry) => entry.code),
])

/**
 * Rust/Tauri errors use `sayit_error:<stable-code>:<diagnostic detail>`; so do server errors that the
 * WebSocket layer tags with `encodeErrorProtocol`.
 * The code is the contract; the detail may change language and remains useful for diagnostics.
 * Only codes the envelope can actually carry are accepted: native and server-tagged. A
 * classified-only or unknown code yields `code: null`, and the detail is still returned with
 * the envelope stripped, so legacy text classification and raw-detail display keep working.
 */
function decodeError(error: unknown): DecodedError {
  const parts = errorProtocolParts(error)
  if (!parts) {
    const value = error instanceof Error ? (error.message || String(error)) : String(error)
    return { code: null, text: value }
  }
  return ENVELOPE_ERROR_CODES.has(parts.code)
    ? { code: parts.code as EnvelopeErrorCode, text: parts.text }
    : { code: null, text: parts.text }
}

/** Raw explanation without the internal `sayit_error:<code>:` envelope, for places that show the cause as-is. */
export function errorDetailText(error: unknown): string {
  return decodeError(error).text
}

/**
 * 从各种异常文本里抠出 HTTP 状态码（`HTTP 401` / `status: 403` / `http=403` / `(404)`）。
 *
 * `http=403` 这一种是**我们自己**的格式：Rust 侧 `diag::http_summary` 写的就是
 * `[http=403 x-request-id=…]`。原来的正则把 `[:=]?` 只挂在 status 那个分支上，
 * 于是 `http=403` 认不出来 —— 我们自己产出的诊断串，自己的解析器读不懂。
 * 平时不显形是因为 Rust 会把稳定错误码一起带过来（走 stableCode 分支），
 * 只有拿不到错误码、退回按文本分类时才会暴露成"认不出的错误"。
 */
function extractHttpStatus(text: string): number | null {
  const match = text.match(/\b(?:HTTP|status(?:\s*code)?)\s*[:=]?\s*(\d{3})\b/i)
    || text.match(/\((\d{3})\)/)
  if (!match) return null
  const code = Number(match[1])
  return code >= 100 && code <= 599 ? code : null
}

/**
 * A 400 that names `reasoning_effort` is a rejected tuning value, not a broken endpoint.
 *
 * The native side classifies a generic HTTP 400 as `connect_failed`, so this heuristic must
 * also run for that fallback code; explicit semantic codes still win. The provider examples
 * are `API returned 400 ...` (connection test) and `API returned error 400 ...` (cleanup).
 */
function isReasoningEffortBadRequest(text: string): boolean {
  if (!/reasoning[_\s-]?effort/i.test(text)) return false
  if (extractHttpStatus(text) === 400) return true
  return /\bapi\s+returned(?:\s+error)?\s*400\b/i.test(text)
}

/** Levels listed after the provider's "must be one of" / "valid values" marker. */
function extractReasoningLevels(text: string): string[] {
  const marker = /must be one of|one of|valid values|supported/i.exec(text)
  if (!marker) return []
  const tail = text.slice(marker.index + marker[0].length)
  return REASONING_EFFORT_OPTIONS.filter((level) =>
    new RegExp(`\\b${level}\\b`, 'i').test(tail)
  )
}

function isNetworkFailure(text: string): boolean {
  return /failed to fetch|networkerror|error sending request|econnrefused|enotfound|dns|connection refused|unreachable|websocket 连接失败/i // i18n-allow: 匹配底层中文错误串
    .test(text)
}

function isTimeout(text: string): boolean {
  return /timeout|timed out|超时/i.test(text) // i18n-allow: 匹配底层中文错误串
}

/**
 * A server-address failure raised by the frontend itself, tagged with its kind so
 * `describeServerError` does not have to guess from the message text. The message stays the
 * original text and becomes the friendly error's detail.
 */
export class ServerRequestError extends Error {
  readonly kind: 'timeout' | 'unreachable' | 'http'
  /** HTTP status for `kind: 'http'`; undefined otherwise. */
  readonly status?: number

  constructor(kind: 'timeout' | 'unreachable' | 'http', message: string, status?: number) {
    super(message)
    this.name = 'ServerRequestError'
    this.kind = kind
    this.status = status
  }
}

/**
 * Server-address errors (health checks, WebSocket connections).
 * `hasCustomUrl` controls whether the caller may offer a reset action: restoring the
 * build's default address, or clearing the saved one when the build has no default.
 * When the address already equals the default, that action has no effect.
 */
export function describeServerError(error: unknown, hasCustomUrl: boolean): FriendlyError {
  const { code: stableCode, text } = decodeError(error)
  const taggedServerFailure = describeTaggedServerError(stableCode, text)
  if (taggedServerFailure) return taggedServerFailure

  if (!(error instanceof ServerRequestError)) {
    return {
      code: 'connect_failed',
      message: t('err.connectFailed'),
      detail: text,
      action: hasCustomUrl ? 'reset_url' : 'retry',
    }
  }

  if (error.kind === 'timeout') {
    return {
      code: 'server_timeout',
      message: t('err.server.timeout'),
      detail: text,
      action: 'retry',
    }
  }
  if (error.kind === 'unreachable') {
    return {
      code: 'server_unreachable',
      message: t('err.server.unreachable'),
      detail: text,
      action: hasCustomUrl ? 'reset_url' : 'retry',
    }
  }
  if (error.status === 401 || error.status === 403) {
    return {
      code: 'server_forbidden',
      message: t('err.server.forbidden', { status: String(error.status) }),
      detail: text,
      action: 'retry',
    }
  }
  if (error.status === 404) {
    return {
      code: 'server_not_sayit',
      message: t('err.server.notSayIt'),
      detail: text,
      action: hasCustomUrl ? 'reset_url' : 'retry',
    }
  }
  if (error.status !== undefined && error.status >= 500) {
    return {
      code: 'server_internal',
      message: t('err.server.internal', { status: String(error.status) }),
      detail: text,
      action: 'retry',
    }
  }
  return {
    code: 'connect_failed',
    message: t('err.connectFailed'),
    detail: text,
    action: hasCustomUrl ? 'reset_url' : 'retry',
  }
}

/** Recognition and AI provider errors, cloud and local: dictation, subtitles, connection checks and tests. */
export function describeProviderError(error: unknown): FriendlyError {
  const { code: stableCode, text } = decodeError(error)
  // A recognized code is final: text and HTTP status only classify errors without one.
  // A native connect_failed is final too: Rust either classified the failure or chose the
  // generic code on purpose; the reasoning_effort refinement below is the only exception.
  const textFallback = stableCode === null
  const status = textFallback ? extractHttpStatus(text) : null

  const taggedServerFailure = describeTaggedServerError(stableCode, text)
  if (taggedServerFailure) return taggedServerFailure

  // The probe reached the provider and got a 200; these are not transport or credential
  // failures, so the dedicated codes must win over any HTTP-looking text in the detail.
  if (stableCode === 'truncated_completion') {
    return {
      code: 'truncated_completion',
      message: t('err.provider.truncatedCompletion'),
      detail: text,
      action: 'none',
    }
  }
  if (stableCode === 'empty_completion') {
    return {
      code: 'empty_completion',
      message: t('err.provider.emptyCompletion'),
      detail: text,
      action: 'retry',
    }
  }

  // A configuration error, not a transport failure: the provider answered and explained
  // which levels it accepts. Only the generic fallback (or no code) may be reclassified;
  // an explicit semantic code from the native side stays authoritative.
  if (
    (stableCode === null || stableCode === 'connect_failed') &&
    isReasoningEffortBadRequest(text)
  ) {
    const levels = extractReasoningLevels(text)
    return {
      code: 'provider_reasoning_effort_invalid',
      message: levels.length > 0
        ? t('err.provider.reasoningEffortInvalid', { levels: levels.join(', ') })
        : t('err.provider.reasoningEffortInvalidGeneric'),
      detail: text,
      action: 'none',
    }
  }

  if (stableCode === 'provider_insufficient_balance') {
    return {
      code: 'provider_insufficient_balance',
      message: t('err.provider.insufficientBalance'),
      detail: text,
      action: 'none',
    }
  }
  if (stableCode === 'local_asr_failed') {
    return {
      code: 'local_asr_failed',
      message: t('err.local.asrFailed'),
      detail: text,
      action: 'retry',
    }
  }
  if (stableCode === 'provider_invalid_audio') {
    return {
      code: 'provider_invalid_audio',
      message: t('err.provider.invalidAudio'),
      detail: text,
      action: 'none',
    }
  }
  if (stableCode === 'provider_bad_request') {
    return {
      code: 'provider_bad_request',
      message: t('err.provider.badRequest'),
      detail: text,
      action: 'none',
    }
  }
  if (stableCode === 'deepgram_keyterm_retry_failed') {
    // Retrying would resend the same over-limit dictionary; the fix is in Settings.
    return {
      code: 'deepgram_keyterm_retry_failed',
      message: t('err.provider.deepgramKeytermRetryFailed'),
      detail: text,
      action: 'none',
    }
  }
  if (stableCode === 'provider_timeout' || (textFallback && isTimeout(text))) {
    return { code: 'provider_timeout', message: t('err.provider.timeout'), detail: text, action: 'retry' }
  }
  if (stableCode === 'provider_unreachable' || (textFallback && isNetworkFailure(text))) {
    return {
      code: 'provider_unreachable',
      message: t('err.provider.unreachable'),
      detail: text,
      action: 'retry',
    }
  }
  // 401 is an explicit authentication failure. 403 is separate: common causes
  // include regional CDN rejection or a model unavailable to the account, with
  // no mention of the key. Reporting those as key failures sends users to recreate it.
  // i18n-allow-start: Match provider authentication and quota errors returned in Chinese.
  if (
    stableCode === 'provider_bad_key' ||
    (textFallback && (status === 401 || /invalid.*(key|token)|unauthorized|认证失败|鉴权/i.test(text)))
  ) {
    return {
      code: 'provider_bad_key',
      message: t('err.provider.badKey'),
      detail: text,
      action: 'check_key',
    }
  }
  if (
    stableCode === 'provider_rate_limit' ||
    (textFallback && (status === 429 || /rate.?limit|quota|欠费|余额/i.test(text)))
  ) {
    return {
      code: 'provider_rate_limit',
      message: t('err.provider.rateLimit'),
      detail: text,
      action: 'retry',
    }
  }
  // i18n-allow-end
  // Keep legacy detail-based quota detection ahead of 403: a 403 mentioning
  // quota is more likely a quota issue. Use switch_source rather than retry
  // because retries cannot fix regional unavailability; another provider can.
  // An explicit Rust code takes precedence over any text in the detail.
  if (stableCode === 'provider_forbidden' || (textFallback && status === 403)) {
    return {
      code: 'provider_forbidden',
      message: t('err.provider.forbidden'),
      detail: text,
      action: 'switch_source',
    }
  }
  if (stableCode === 'provider_model_list_unavailable') {
    return {
      code: 'provider_model_list_unavailable',
      message: t('err.provider.modelListUnavailable'),
      detail: text,
      action: 'none',
    }
  }
  if (
    stableCode === 'provider_no_model' ||
    (textFallback && (status === 404 || /model.*not.*(found|exist)/i.test(text)))
  ) {
    return {
      code: 'provider_no_model',
      message: t('err.provider.noModel'),
      detail: text,
      action: 'retry',
    }
  }
  return { code: 'connect_failed', message: t('err.connectFailed'), detail: text, action: 'retry' }
}

/** Model download errors. */
export function describeDownloadError(error: unknown): FriendlyError {
  const { code: stableCode, text } = decodeError(error)
  // A recognized code is final: text heuristics only classify errors without one.
  const textFallback = stableCode === null

  if (stableCode === 'download_busy') {
    return {
      code: 'download_busy',
      message: t('err.download.generic'),
      detail: text,
      action: 'retry',
    }
  }
  if (stableCode === 'download_source_mismatch') {
    return {
      code: 'download_source_mismatch',
      message: t('err.download.checksum'),
      detail: text,
      action: 'switch_source',
    }
  }
  if (stableCode === 'download_network' || (textFallback && (isTimeout(text) || isNetworkFailure(text)))) {
    return {
      code: 'download_network',
      message: t('err.download.network'),
      detail: text,
      action: 'switch_source',
    }
  }
  if (stableCode === 'download_no_space' || (textFallback && /no space|磁盘|disk full|not enough space/i.test(text))) { // i18n-allow: matches Chinese OS error text
    return {
      code: 'download_no_space',
      message: t('err.download.noSpace'),
      detail: text,
      action: 'none',
    }
  }
  if (stableCode === 'download_permission' || (textFallback && /permission|denied|access is denied|拒绝访问/i.test(text))) { // i18n-allow: matches Chinese OS error text
    return {
      code: 'download_permission',
      message: t('err.download.permission'),
      detail: text,
      action: 'none',
    }
  }
  if (stableCode === 'download_checksum' || (textFallback && /checksum|sha256|校验/i.test(text))) { // i18n-allow: matches Chinese OS error text
    return {
      code: 'download_checksum',
      message: t('err.download.checksum'),
      detail: text,
      action: 'switch_source',
    }
  }
  return {
    code: 'download_failed',
    message: t('err.download.generic'),
    detail: text,
    action: 'switch_source',
  }
}
