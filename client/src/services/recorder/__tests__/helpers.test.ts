import { afterEach, describe, it, expect, vi } from 'vitest'
import {
  summarizeAppContext,
  buildStatsAppId,
  isModifierPTTSetting,
  computeProcessingTimeoutMs,
  classifyMicLevel,
  judgeOsMicMute,
  createHistoryRecordId,
  resolveAiCleanupFailure,
  emptyResultAsrProvider,
  finalFailReason,
  providerFailReasonCode,
  providerNotReadyMessage,
  MIC_NO_SIGNAL_PEAK_THRESHOLD,
  MIC_LOW_RMS_THRESHOLD,
  OS_MIC_MUTE_CONFIRM_SAMPLES,
} from '../helpers'
import {
  CUSTOM_ASR_PROVIDER,
  formatCustomAsrHistoryProvider,
  resolveQwenOmniModel,
} from '@/lib/asrModels'
import type { FriendlyErrorCode } from '@/lib/errorMessages'
import { t } from '@/i18n'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('judgeOsMicMute', () => {
  // Regression: the Plantronics Blackwire 5220 stays at GetMute=true while audio flows normally;
  // trusting the system flag would falsely report "microphone muted" on every hotkey press.
  it('drops the system mute flag immediately while audio is flowing', () => {
    expect(judgeOsMicMute(0, 'voiced', 1600)).toEqual({ verdict: 'dismissed' })
    expect(judgeOsMicMute(0, 'low', 1600)).toEqual({ verdict: 'dismissed' })
  })

  it('lets one non-zero frame override the flag even just below the confirmation threshold', () => {
    expect(judgeOsMicMute(OS_MIC_MUTE_CONFIRM_SAMPLES - 1, 'low', 1600))
      .toEqual({ verdict: 'dismissed' })
  })

  it('keeps accumulating all-zero samples below the threshold without alerting', () => {
    expect(judgeOsMicMute(0, 'muted', 1600)).toEqual({ verdict: 'wait', silentSamples: 1600 })
    expect(judgeOsMicMute(1600, 'muted', 1600)).toEqual({ verdict: 'wait', silentSamples: 3200 })
  })

  it('confirms a real mute only once all-zero samples reach the threshold', () => {
    expect(judgeOsMicMute(OS_MIC_MUTE_CONFIRM_SAMPLES - 1600, 'muted', 1600))
      .toEqual({ verdict: 'confirmed' })
  })
})

describe('classifyMicLevel', () => {
  it('classifies muted only when the PCM peak is strictly zero', () => {
    expect(classifyMicLevel(0, 0)).toBe('muted')
    expect(classifyMicLevel(0.05, MIC_NO_SIGNAL_PEAK_THRESHOLD)).toBe('muted')
  })

  it('classifies any non-zero input as low however small', () => {
    expect(classifyMicLevel(Number.MIN_VALUE, Number.MIN_VALUE)).toBe('low')
    expect(classifyMicLevel(0.004, 0.05)).toBe('low')
    expect(classifyMicLevel(MIC_LOW_RMS_THRESHOLD - 0.0001, 1 / 32768)).toBe('low')
  })

  it('classifies a normal RMS level as voiced', () => {
    expect(classifyMicLevel(0.03, 0.2)).toBe('voiced')
    expect(classifyMicLevel(MIC_LOW_RMS_THRESHOLD, 0.1)).toBe('voiced')
  })
})

describe('summarizeAppContext', () => {
  it('returns null for null', () => {
    expect(summarizeAppContext(null)).toBeNull()
  })

  it('extracts the key fields', () => {
    const result = summarizeAppContext({
      processName: 'code.exe',
      exePath: 'C:\\Program Files\\Code\\code.exe',
      windowTitle: 'secret-doc.md',
      windowClass: 'Chrome_WidgetWin_1',
      focusClass: 'Chrome_RenderWidgetHostHWND',
      controlType: 'Edit',
    })
    expect(result?.processName).toBe('code.exe')
    expect(result?.windowTitle).toBe('secret-doc.md')
  })
})

describe('buildStatsAppId', () => {
  it('prefers processName', () => {
    expect(buildStatsAppId({ processName: 'code.exe' })).toBe('code.exe')
  })

  it('falls back to the last exePath segment when processName is empty', () => {
    expect(buildStatsAppId({ exePath: 'C:\\Apps\\notepad.exe' })).toBe('notepad.exe')
  })

  it('falls back to promptAppId when both are empty', () => {
    expect(buildStatsAppId(null, 'my-app')).toBe('my-app')
  })

  it('returns unknown when everything is empty', () => {
    expect(buildStatsAppId(null)).toBe('unknown')
  })
})

describe('isModifierPTTSetting', () => {
  it('accepts a lone modifier and any modifier inside a combo', () => {
    expect(isModifierPTTSetting('AltLeft')).toBe(true)
    expect(isModifierPTTSetting('ControlRight')).toBe(true)
    expect(isModifierPTTSetting('ShiftLeft')).toBe(true)
    expect(isModifierPTTSetting('ControlLeft+KeyK')).toBe(true)
    expect(isModifierPTTSetting('ControlLeft+MetaLeft')).toBe(true)
  })

  it('returns false for non-modifier keys', () => {
    expect(isModifierPTTSetting('Space')).toBe(false)
    expect(isModifierPTTSetting('F1')).toBe(false)
    expect(isModifierPTTSetting('KeyK')).toBe(false)
    expect(isModifierPTTSetting(undefined)).toBe(false)
  })
})

describe('computeProcessingTimeoutMs', () => {
  it('server mode: base timeout', () => {
    const ms = computeProcessingTimeoutMs(5, 'server')
    expect(ms).toBeGreaterThanOrEqual(15000)
    expect(ms).toBeLessThan(20000)
  })

  it('cloud_api mode: at least 30s', () => {
    const ms = computeProcessingTimeoutMs(1, 'cloud_api')
    expect(ms).toBeGreaterThanOrEqual(30000)
  })

  it('local mode: at least 30s', () => {
    const ms = computeProcessingTimeoutMs(1, 'local')
    expect(ms).toBeGreaterThanOrEqual(30000)
  })

  it('gives longer audio a longer timeout', () => {
    const short = computeProcessingTimeoutMs(5, 'server')
    const long = computeProcessingTimeoutMs(60, 'server')
    expect(long).toBeGreaterThan(short)
  })

  it('cloud_api mode: capped at 90s', () => {
    const ms = computeProcessingTimeoutMs(600, 'cloud_api')
    expect(ms).toBeLessThanOrEqual(90000)
  })
})

describe('createHistoryRecordId', () => {
  it('creates distinct ids within the same millisecond', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    vi.spyOn(Math, 'random').mockReturnValueOnce(0.123456).mockReturnValueOnce(0.654321)

    expect(createHistoryRecordId()).not.toBe(createHistoryRecordId())
  })
})

describe('resolveAiCleanupFailure', () => {
  it('explains a failed custom AI stage with its recorded cause', () => {
    expect(resolveAiCleanupFailure({ aiSource: 'custom', aiStatus: 'failed', aiFailureReason: 'timeout' }))
      .toBe('timeout')
    expect(resolveAiCleanupFailure({ aiSource: 'custom', aiStatus: 'unavailable', aiFailureReason: 'incomplete_profile' }))
      .toBe('incomplete_profile')
  })

  it('falls back to a generic cause when the status carries none', () => {
    expect(resolveAiCleanupFailure({ aiSource: 'custom', aiStatus: 'failed' })).toBe('provider_error')
    expect(resolveAiCleanupFailure({ aiSource: 'custom', aiStatus: 'unavailable' })).toBe('incomplete_profile')
  })

  it('reports nothing for applied, skipped, and managed-server AI', () => {
    expect(resolveAiCleanupFailure({ aiSource: 'custom', aiStatus: 'applied' })).toBeUndefined()
    expect(resolveAiCleanupFailure({ aiSource: 'custom', aiStatus: 'skipped' })).toBeUndefined()
    expect(resolveAiCleanupFailure({ aiSource: 'server', aiStatus: 'unavailable' })).toBeUndefined()
    expect(resolveAiCleanupFailure({ aiSource: 'none', aiStatus: 'skipped' })).toBeUndefined()
  })
})

describe('emptyResultAsrProvider', () => {
  it.each([
    'openai_transcribe',
    'gemini_transcribe',
    'gemini_live',
    'openrouter_transcribe',
    'soniox',
  ])('keeps the model of %s', (asrEngine) => {
    expect(emptyResultAsrProvider({ asrEngine, asrModel: 'model-x' })).toBe('model-x')
  })

  it('prefixes the model of a custom ASR endpoint', () => {
    expect(emptyResultAsrProvider({ asrEngine: CUSTOM_ASR_PROVIDER, asrModel: 'custom-model-x' }))
      .toBe(formatCustomAsrHistoryProvider('custom-model-x'))
  })

  it.each([
    {
      name: 'keeps the Qwen 3.8 Omni model',
      asrModel: resolveQwenOmniModel('qwen_omni_38_realtime'),
      expected: resolveQwenOmniModel('qwen_omni_38_realtime'),
    },
    {
      name: 'drops another Qwen Omni model',
      asrModel: 'qwen3.5-omni-plus-realtime',
      expected: undefined,
    },
  ])('$name', ({ asrModel, expected }) => {
    expect(emptyResultAsrProvider({ asrEngine: 'qwen_omni', asrModel })).toBe(expected)
  })

  it.each([
    { name: 'an unsupported engine', result: { asrEngine: 'deepgram', asrModel: 'nova-3' } },
    { name: 'a supported engine without a model', result: { asrEngine: 'soniox', asrModel: undefined } },
    { name: 'a supported engine with an empty model', result: { asrEngine: 'soniox', asrModel: '' } },
    { name: 'custom ASR with an empty model', result: { asrEngine: CUSTOM_ASR_PROVIDER, asrModel: '' } },
    {
      name: 'a Qwen 3.8 model from another engine',
      result: { asrEngine: 'deepgram', asrModel: resolveQwenOmniModel('qwen_omni_38_realtime') },
    },
  ])('returns undefined for $name', ({ result }) => {
    expect(emptyResultAsrProvider(result)).toBeUndefined()
  })
})

describe('finalFailReason', () => {
  it.each([
    {
      name: 'text is present',
      hasText: true,
      asrText: 'words',
      failReasonKey: undefined,
      failReasonCode: undefined,
    },
    {
      name: 'post-processing emptied the text',
      hasText: false,
      asrText: 'words',
      failReasonKey: 'recorder.emptyAfterProcessing',
      failReasonCode: 'empty_after_processing',
    },
    {
      name: 'ASR text is whitespace',
      hasText: false,
      asrText: '   ',
      failReasonKey: 'recorder.noTranscript',
      failReasonCode: 'no_transcript',
    },
    {
      name: 'ASR text is empty',
      hasText: false,
      asrText: '',
      failReasonKey: 'recorder.noTranscript',
      failReasonCode: 'no_transcript',
    },
  ] as const)('classifies when $name', ({ hasText, asrText, failReasonKey, failReasonCode }) => {
    expect(finalFailReason(hasText, asrText)).toStrictEqual({
      failReason: failReasonKey ? t(failReasonKey) : undefined,
      failReasonCode,
    })
  })
})

describe('providerFailReasonCode', () => {
  it.each<FriendlyErrorCode>([
    'provider_timeout',
    'provider_unreachable',
    'provider_bad_key',
    'provider_insufficient_balance',
    'provider_invalid_audio',
    'provider_bad_request',
    'provider_forbidden',
    'provider_rate_limit',
    'provider_no_model',
    'server_quota_exceeded',
    'server_busy',
    'server_asr_unavailable',
    'server_timeout',
    'server_recognition_failed',
    'local_asr_failed',
  ])('keeps %s as its own History reason', (code) => {
    expect(providerFailReasonCode(code)).toBe(code)
  })

  it.each<FriendlyErrorCode>([
    'truncated_completion',
    'server_internal',
    'connect_failed',
  ])('maps %s to the generic provider_failed reason', (code) => {
    expect(providerFailReasonCode(code)).toBe('provider_failed')
  })
})

describe('providerNotReadyMessage', () => {
  it.each([
    { mode: 'server', messageKey: 'recorder.serverDisconnected' },
    { mode: 'local', messageKey: 'recorder.modelNotDownloaded' },
    { mode: 'cloud_api', messageKey: 'recorder.serviceNotReady' },
  ] as const)('explains why the $mode provider is not ready', ({ mode, messageKey }) => {
    expect(providerNotReadyMessage(mode)).toBe(t(messageKey))
  })
})
