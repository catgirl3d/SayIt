import { describe, expect, it } from 'vitest'
import en from '@/i18n/locales/en.json'
import { ASR_PROTOCOL_MISMATCH_CODE, NATIVE_ERROR_CODES } from '../errorCodes'
import {
  CLASSIFIED_ERROR_CODES,
  describeDownloadError,
  describeProviderError,
  describeServerError,
  hasErrorCode,
  ServerRequestError,
  TAGGED_SERVER_ERRORS,
  tagServerError,
} from '../errorMessages'

const TAGGED_SERVER_ERROR_CASES = [
  ['server_quota_exceeded', 'err.server.quotaExceeded', 'none'],
  ['server_busy', 'err.server.busy', 'retry'],
  ['server_asr_unavailable', 'err.server.asrUnavailable', 'none'],
] as const

describe('error code sources', () => {
  it('lists the native, server-tagged, and classified-only codes without repeats', () => {
    const allCodes = [
      ...NATIVE_ERROR_CODES,
      ...TAGGED_SERVER_ERRORS.map(({ code }) => code),
      ...CLASSIFIED_ERROR_CODES,
    ]
    expect(new Set(allCodes).size).toBe(allCodes.length)
  })

  it('treats a classified-only code in the envelope like an unknown code', () => {
    expect(describeServerError('sayit_error:server_timeout:boom', false).code).toBe('connect_failed')
    expect(describeServerError('sayit_error:server_timeout:Request timed out', false).code).toBe('connect_failed')
    expect(describeProviderError('sayit_error:provider_reasoning_effort_invalid:boom').code).toBe('connect_failed')
  })
})

describe('tagServerError', () => {
  it.each([
    ['quota_exceeded', 'server_quota_exceeded'],
    ['provider_busy', 'server_busy'],
    ['server_disabled', 'server_asr_unavailable'],
  ] as const)('tags the Worker code %s as %s', (workerCode, stableCode) => {
    expect(tagServerError(workerCode, 'server detail')).toBe(`sayit_error:${stableCode}:server detail`)
  })

  it.each([
    ['another code', 'timeout'],
    ['no code', undefined],
    ['a non-string code', 429],
    ['a built-in object key', 'constructor'],
  ] as const)('passes %s through unchanged', (_label, code) => {
    expect(tagServerError(code, 'server detail')).toBe('server detail')
  })
})

/**
 * 这些断言守住一条规则：设置页里不再出现原始异常文本作为主文案。
 * 每条错误都必须给出「发生了什么 + 往哪查」，并把原文降级到 detail。
 */
describe('describeServerError', () => {
  it.each(TAGGED_SERVER_ERROR_CASES)(
    'maps the tagged server code %s to its own message',
    (stableCode, messageKey, action) => {
      const result = describeServerError(`sayit_error:${stableCode}:server detail`, true)

      expect(result.code).toBe(stableCode)
      expect(result.message).toBe(en[messageKey])
      expect(result.action).toBe(action)
      expect(result.detail).toBe('server detail')
      expect(result.detail).not.toContain('sayit_error:')
    },
  )

  it('turns an unreachable server into an actionable hint and suggests restoring the default address', () => {
    const result = describeServerError(new ServerRequestError('unreachable', 'Failed to fetch'), true)
    expect(result.message).not.toContain('Failed to fetch')
    expect(result.message).toContain("Couldn't reach that address")
    expect(result.detail).toBe('Failed to fetch')
    expect(result.action).toBe('reset_url')
    expect(result.code).toBe('server_unreachable')
  })

  it('does not suggest restoring the default when the address is already the default', () => {
    expect(describeServerError(new ServerRequestError('unreachable', 'Failed to fetch'), false).action).toBe('retry')
  })

  it('reports 401/403 as a permission problem rather than a network problem', () => {
    const result = describeServerError(new ServerRequestError('http', 'HTTP 403', 403), true)
    expect(result.message).toContain('refused')
    expect(result.message).toContain('403')
  })

  it('points to the service root on 404', () => {
    expect(describeServerError(new ServerRequestError('http', 'HTTP 404', 404), true).message).toContain('service root')
  })

  it('blames the server on 5xx', () => {
    expect(describeServerError(new ServerRequestError('http', 'HTTP 502', 502), true).message).toContain('server')
  })

  it('reports a timeout as its own category', () => {
    expect(describeServerError(new ServerRequestError('timeout', '超时'), true).message).toContain('too long')
  })

  it('classifies an untagged failure as connect_failed instead of reading its text', () => {
    expect(describeServerError(new Error('timed out'), false).code).toBe('connect_failed')
    expect(describeServerError(new TypeError('Failed to fetch'), true).code).toBe('connect_failed')
    expect(describeServerError(new Error('HTTP 403'), true).code).toBe('connect_failed')
  })

  it('classifies a translated timeout message by kind', () => {
    const result = describeServerError(new ServerRequestError('timeout', 'час очікування вичерпано'), true)
    expect(result.code).toBe('server_timeout')
    expect(result.detail).toBe('час очікування вичерпано')
  })

  it('classifies a WebSocket failure as an unreachable server', () => {
    const result = describeServerError(
      new ServerRequestError('unreachable', 'WebSocket connection failed'),
      true,
    )
    expect(result.code).toBe('server_unreachable')
    expect(result.action).toBe('reset_url')
  })

  it('falls back to connect_failed for an HTTP status without its own category', () => {
    const result = describeServerError(new ServerRequestError('http', 'HTTP 418', 418), false)
    expect(result.code).toBe('connect_failed')
    expect(result.detail).toBe('HTTP 418')
  })

  it('认不出来的错误也不把原文当主文案', () => {
    const result = describeServerError(new Error('weird internal thing'), false)
    expect(result.message).toBe('Connection failed.')
    expect(result.detail).toBe('weird internal thing')
  })
})

describe('describeProviderError', () => {
  it('优先使用 Rust 稳定错误码，并从 detail 中剥掉协议前缀', () => {
    const result = describeProviderError('sayit_error:provider_bad_key:HTTP 418 translated detail')
    expect(result.code).toBe('provider_bad_key')
    expect(result.action).toBe('check_key')
    expect(result.detail).toBe('HTTP 418 translated detail')
  })

  it.each(TAGGED_SERVER_ERROR_CASES)(
    'maps the tagged server code %s to its own message',
    (stableCode, messageKey, action) => {
      const result = describeProviderError(`sayit_error:${stableCode}:server detail`)

      expect(result.code).toBe(stableCode)
      expect(result.message).toBe(en[messageKey])
      expect(result.action).toBe(action)
      expect(result.detail).toBe('server detail')
      expect(result.detail).not.toContain('sayit_error:')
    },
  )

  it('maps truncated and empty completion codes before the legacy text heuristics', () => {
    const truncated = describeProviderError(
      'sayit_error:truncated_completion:Connection works, but the model was cut off by the output token limit',
    )
    expect(truncated.code).toBe('truncated_completion')
    expect(truncated.message).toBe(en['err.provider.truncatedCompletion'])
    expect(truncated.action).toBe('none')
    expect(truncated.detail).toContain('Connection works')

    const empty = describeProviderError(
      'sayit_error:empty_completion:Connection works, but the model returned no visible answer',
    )
    expect(empty.code).toBe('empty_completion')
    expect(empty.message).toBe(en['err.provider.emptyCompletion'])
    expect(empty.action).toBe('retry')
    expect(empty.detail).toContain('no visible answer')

    // The probe got a successful HTTP response; HTTP-looking text in its detail must not
    // reclassify it as a key or rate-limit failure.
    expect(describeProviderError('sayit_error:truncated_completion:HTTP 401 Invalid API key').code)
      .toBe('truncated_completion')
    expect(describeProviderError('sayit_error:empty_completion:HTTP 429 rate limit').code)
      .toBe('empty_completion')

    // A record or provider without the stable code keeps the old fallback.
    expect(describeProviderError('Connection works, but the model was cut off').code).toBe('connect_failed')
  })

  // A known code is final: no word in the provider's reply or request ID may reclassify it.
  it('keeps every known provider code final despite hostile detail text', () => {
    const codes = [
      'provider_timeout',
      'provider_unreachable',
      'provider_bad_key',
      'provider_rate_limit',
      'provider_forbidden',
      'provider_no_model',
      'connect_failed',
    ] as const
    const details = [
      'request timed out',
      'connection refused',
      'HTTP 401 Unauthorized',
      'invalid api key',
      'HTTP 429 quota exceeded',
      'HTTP 403 Forbidden',
      'HTTP 404 model not found',
      'Server error [http=500 x-request-id=quota]',
    ]

    for (const code of codes) {
      for (const detail of details) {
        expect(describeProviderError(`sayit_error:${code}:${detail}`).code).toBe(code)
      }
    }

    expect(describeProviderError(
      'sayit_error:provider_forbidden:Other provider error 403 [http=403 x-request-id=quota]',
    ).code).toBe('provider_forbidden')
    expect(describeProviderError(
      'sayit_error:provider_forbidden:AI polishing failed: HTTP 403 quota exceeded',
    ).code).toBe('provider_forbidden')
    expect(describeProviderError(
      'sayit_error:connect_failed:Failed to parse response: expected value at line 1 column 1 [http=200 x-request-id=groq-parse-trace]',
    ).code).toBe('connect_failed')
  })

  it('maps a 400 that rejects reasoning_effort to a dedicated configuration message', () => {
    const withLevels = describeProviderError(
      'sayit_error:connect_failed:API returned 400 [http=400]: reasoning_effort must be one of low, medium, or high',
    )
    expect(withLevels.code).toBe('provider_reasoning_effort_invalid')
    expect(withLevels.message).toBe(
      en['err.provider.reasoningEffortInvalid'].replace('{levels}', 'low, medium, high'),
    )
    expect(withLevels.message).toContain('low, medium, high')
    expect(withLevels.action).toBe('none')
    expect(withLevels.detail).toContain('reasoning_effort')

    const generic = describeProviderError(
      'sayit_error:connect_failed:API returned error 400: reasoning_effort is not supported by this model',
    )
    expect(generic.code).toBe('provider_reasoning_effort_invalid')
    expect(generic.message).toBe(en['err.provider.reasoningEffortInvalidGeneric'])
    expect(generic.action).toBe('none')

    const unrelated = describeProviderError(
      'sayit_error:connect_failed:API returned error 400: invalid request body',
    )
    expect(unrelated.code).toBe('connect_failed')
    expect(unrelated.message).toBe(en['err.connectFailed'])
  })

  it('does not refine a known code from reasoning_effort text', () => {
    expect(describeProviderError(
      'sayit_error:provider_rate_limit:API returned 400 [http=400]: reasoning_effort must be one of low, medium, high',
    ).code).toBe('provider_rate_limit')
  })

  it('keeps the legacy quota and busy text classification when the envelope is absent', () => {
    expect(describeProviderError(
      'Free server quota is exhausted. Connect your own Deepgram key in Cloud API for higher limits.',
    ).code).toBe('provider_rate_limit')
    expect(describeProviderError('Recognition rate limit reached. Please try again later.').code)
      .toBe('provider_rate_limit')
  })

  it('密钥类失败指向密钥本身', () => {
    const result = describeProviderError('Invalid API key')
    expect(result.message).toContain('key was rejected')
    expect(result.action).toBe('check_key')
    expect(result.code).toBe('provider_bad_key')
  })

  it('限流/欠费与密钥错误区分开', () => {
    expect(describeProviderError(new Error('HTTP 429 rate limit')).message).toContain('rate-limited')
  })

  it('maps an explicit insufficient-balance code to a provider-neutral message', () => {
    const detail = 'OpenRouter transcription request returned HTTP status 402'
    const result = describeProviderError(`sayit_error:provider_insufficient_balance:${detail}`)

    expect(result.code).toBe('provider_insufficient_balance')
    expect(result.message).not.toContain('OpenRouter')
    expect(result.message.toLowerCase()).toContain('balance')
    expect(result.detail).toBe(detail)
    expect(result.action).toBe('none')
  })

  it('maps an invalid-audio job failure without offering a retry', () => {
    const detail = 'Soniox transcription failed: invalid_audio_file: broken audio'
    const result = describeProviderError(`sayit_error:provider_invalid_audio:${detail}`)

    expect(result.code).toBe('provider_invalid_audio')
    expect(result.message).toContain('could not process')
    expect(result.detail).toBe(detail)
    expect(result.action).toBe('none')
  })

  it('maps a local recognition failure to its own message instead of a connection failure', () => {
    const detail = 'The model has not been downloaded'
    const result = describeProviderError(`sayit_error:local_asr_failed:${detail}`)

    expect(result.code).toBe('local_asr_failed')
    expect(result.message).toBe(en['err.local.asrFailed'])
    expect(result.detail).toBe(detail)
    expect(result.message).not.toBe(en['err.connectFailed'])
  })

  it('maps a rejected request without offering a retry', () => {
    const detail = 'ElevenLabs transcription request validation failed (http=422)'
    const result = describeProviderError(`sayit_error:provider_bad_request:${detail}`)

    expect(result.code).toBe('provider_bad_request')
    expect(result.message).toContain('rejected the request as invalid')
    expect(result.detail).toBe(detail)
    expect(result.action).toBe('none')
  })

  it('tells the user the dictionary was rejected when the no-hints retry fails too', () => {
    const detail = 'Deepgram retry without keyterms failed after an explicit keyterm limit rejection'
    const result = describeProviderError(`sayit_error:deepgram_keyterm_retry_failed:${detail}`)

    expect(result.code).toBe('deepgram_keyterm_retry_failed')
    expect(result.message.toLowerCase()).toContain('dictionary')
    expect(result.detail).toBe(detail)
    expect(result.action).toBe('none')
  })

  // 实测：Groq 在中国大陆 IP 上返回 403 {"error":{"message":"Forbidden"}}，
  // 而假密钥、真密钥、完全不带鉴权头三种情况的响应**完全相同** —— 请求在边缘节点
  // 就被拒了，密钥从未被验证。归成「密钥被拒绝」会把用户引去反复重建密钥。
  it('403 不报成密钥问题，而是指出可能是地区或权限', () => {
    // 实际链路：Rust 已经分好类，前端只按错误码取文案
    const tagged = describeProviderError('sayit_error:provider_forbidden:API error 403 Forbidden [http=403]')
    expect(tagged.code).toBe('provider_forbidden')
    expect(tagged.message).not.toContain('密钥被拒绝')
    expect(tagged.action).toBe('switch_source')

    // 退路：拿不到错误码时按文本分类，也不能落回「密钥被拒绝」。
    // 这里刻意用 `[http=403]` —— 那是 diag::http_summary 的格式，
    // 曾经因为正则认不出来而被归成"认不出的错误"。
    const raw = describeProviderError(new Error('API error 403 Forbidden [http=403]: {"error":{"message":"Forbidden"}}'))
    expect(raw.code).toBe('provider_forbidden')
  })

  it('403 但服务端明确说密钥无效时，仍然算密钥问题', () => {
    expect(describeProviderError(new Error('HTTP 403: Invalid API key')).code).toBe('provider_bad_key')
  })

  it('uses the stable code despite conflicting text in the provider detail', () => {
    const cases = [
      [
        'sayit_error:provider_bad_key:Groq ASR error 401 Unauthorized [http=401 x-request-id=quota]',
        'provider_bad_key',
      ],
      [
        'sayit_error:provider_forbidden:Groq ASR error 403 Forbidden [http=403 x-request-id=quota]',
        'provider_forbidden',
      ],
      ['sayit_error:provider_no_model:Groq ASR error 404 Not Found [http=404 x-request-id=401]', 'provider_no_model'],
      [
        'sayit_error:provider_rate_limit:Groq ASR error 429 Too Many Requests [http=429 x-request-id=invalid_api_key]',
        'provider_rate_limit',
      ],
      [
        'sayit_error:connect_failed:Groq ASR error 500 Internal Server Error [http=500 x-request-id=quota]',
        'connect_failed',
      ],
    ] as const

    for (const [error, expectedCode] of cases) {
      const result = describeProviderError(error)
      expect(result.code).toBe(expectedCode)
      expect(result.detail).toContain('x-request-id=')
    }
  })

  it('keeps legacy and unknown-code text classification unchanged', () => {
    const unchangedCases = [
      [new Error('API error 403 Forbidden [http=403 x-request-id=quota]'), 'provider_rate_limit'],
      ['sayit_error:unknown_code:Groq ASR error 403 Forbidden [http=403 x-request-id=quota]', 'provider_rate_limit'],
      ['Groq ASR error 403 Forbidden [http=403 x-request-id=quota]', 'provider_rate_limit'],
    ] as const

    for (const [error, expectedCode] of unchangedCases) {
      expect(describeProviderError(error).code).toBe(expectedCode)
    }
  })

  it('模型未开通给出换供应商的方向', () => {
    expect(describeProviderError(new Error('model not found')).message).toContain('model')
  })

  it('does not report an unavailable model-list endpoint as a missing model', () => {
    const result = describeProviderError(
      'sayit_error:provider_model_list_unavailable:API returned error 404',
    )
    expect(result.code).toBe('provider_model_list_unavailable')
    expect(result.message).toContain('model list')
    expect(result.action).toBe('none')
  })
})

describe('describeDownloadError', () => {
  // A known code is final: the detail must not reclassify it as another failure.
  it('keeps every known download code final despite hostile detail text', () => {
    const codes = [
      'download_network',
      'download_no_space',
      'download_permission',
      'download_checksum',
      'download_failed',
      'download_busy',
      'download_source_mismatch',
    ] as const
    const details = [
      'request timed out',
      'connection refused',
      'No space left on device',
      'Access is denied',
      'sha256 checksum mismatch',
    ]

    for (const code of codes) {
      for (const detail of details) {
        expect(describeDownloadError(`sayit_error:${code}:${detail}`).code).toBe(code)
      }
    }
  })

  it('错误分类不依赖 Rust detail 使用哪种语言', () => {
    const result = describeDownloadError('sayit_error:download_no_space:write failed')
    expect(result.code).toBe('download_no_space')
    expect(result.action).toBe('none')
    expect(result.detail).toBe('write failed')
  })

  it('网络中断建议换下载源', () => {
    const result = describeDownloadError('error sending request for url (https://hf-mirror.com/...)')
    expect(result.message).toContain('another download source')
    expect(result.action).toBe('switch_source')
    expect(result.code).toBe('download_network')
    expect(result.detail).toContain('hf-mirror.com')
  })

  it('磁盘空间不足单独成一类，不建议换源', () => {
    const result = describeDownloadError('No space left on device')
    expect(result.message).toContain('Not enough disk space')
    expect(result.action).toBe('none')
  })

  it('校验失败建议换源重下', () => {
    expect(describeDownloadError('sha256 mismatch').action).toBe('switch_source')
  })

  it('重复下载只建议稍后重试，不误导用户切换下载源', () => {
    const result = describeDownloadError('sayit_error:download_busy:already downloading')
    expect(result.code).toBe('download_busy')
    expect(result.action).toBe('retry')
  })

  it('远端大小与目录不一致时建议切换下载源', () => {
    const result = describeDownloadError('sayit_error:download_source_mismatch:size changed')
    expect(result.code).toBe('download_source_mismatch')
    expect(result.action).toBe('switch_source')
  })
})

describe('hasErrorCode', () => {
  it('matches the exact code from a string or an Error', () => {
    expect(hasErrorCode('sayit_error:deepgram_keyterm_retry_failed:retry failed', 'deepgram_keyterm_retry_failed')).toBe(true)
    expect(hasErrorCode('sayit_error:provider_bad_key:HTTP 418', 'provider_bad_key')).toBe(true)
    expect(hasErrorCode(new Error('sayit_error:asr_protocol_mismatch:route mismatch'), ASR_PROTOCOL_MISMATCH_CODE)).toBe(true)
  })

  it('rejects a different code or a code that only shares a prefix', () => {
    expect(hasErrorCode('sayit_error:provider_bad_key:HTTP 418', 'provider_timeout')).toBe(false)
    expect(hasErrorCode('sayit_error:empty_completion_x:detail', 'empty_completion')).toBe(false)
  })

  it('rejects values without the protocol envelope', () => {
    expect(hasErrorCode('plain failure', 'empty_completion')).toBe(false)
    expect(hasErrorCode('sayit_error:missing-separator', 'empty_completion')).toBe(false)
    expect(hasErrorCode(new TypeError('Failed to fetch'), 'provider_timeout')).toBe(false)
  })
})
