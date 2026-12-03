import { describe, expect, it } from 'vitest'
import { t } from '@/i18n'
import { composeBatchSummary, type BatchSummaryKeys } from '../batchSummary'

const AI_KEYS = {
  ok: 'ai.msg.batchOk',
  fail: 'ai.msg.batchFail',
  skipped: 'ai.msg.batchSkipped',
  note: 'ai.msg.batchNote',
  done: 'ai.msg.batchDone',
} as const satisfies BatchSummaryKeys

const ASR_KEYS = {
  ok: 'asr.msg.batchOk',
  fail: 'asr.msg.batchFail',
  skipped: 'asr.msg.batchSkipped',
  note: 'asr.msg.batchNote',
  done: 'asr.msg.batchDone',
} as const satisfies BatchSummaryKeys

describe('composeBatchSummary', () => {
  it('orders working, failing, and skipped parts and appends the note for several rows', () => {
    const summary = composeBatchSummary(
      [
        { ok: true, line: 'alpha works' },
        { ok: false, line: 'beta failed' },
      ],
      3,
      ASR_KEYS,
    )

    expect(summary.tone).toBe('warning')
    expect(summary.message).toBe(t(ASR_KEYS.done, {
      parts: [
        t(ASR_KEYS.ok, { count: 1 }),
        t(ASR_KEYS.fail, { count: 1 }),
        t(ASR_KEYS.skipped, { count: 1 }),
      ].join(t('asr.listSeparator')),
    }))
    expect(summary.detail).toBe(['alpha works', 'beta failed', '', t(ASR_KEYS.note)].join('\n'))
  })

  it('reports only the working part when every row works and nothing was skipped', () => {
    const summary = composeBatchSummary(
      [
        { ok: true, line: 'one works' },
        { ok: true, line: 'two works' },
      ],
      2,
      AI_KEYS,
    )

    expect(summary.tone).toBe('success')
    expect(summary.message).toBe(t(AI_KEYS.done, {
      parts: t(AI_KEYS.ok, { count: 2 }),
    }))
    expect(summary.detail).toBe(['one works', 'two works', '', t(AI_KEYS.note)].join('\n'))
  })

  it('keeps a single row without the concurrent note', () => {
    const summary = composeBatchSummary([{ ok: true, line: 'solo works' }], 1, AI_KEYS)

    expect(summary.message).toBe(t(AI_KEYS.done, {
      parts: t(AI_KEYS.ok, { count: 1 }),
    }))
    expect(summary.detail).toBe('solo works')
  })

  it('still includes the zero-count working part when every row fails', () => {
    const summary = composeBatchSummary(
      [
        { ok: false, line: 'alpha failed' },
        { ok: false, line: 'beta failed' },
      ],
      2,
      ASR_KEYS,
    )

    expect(summary.tone).toBe('warning')
    expect(summary.message).toBe(t(ASR_KEYS.done, {
      parts: [
        t(ASR_KEYS.ok, { count: 0 }),
        t(ASR_KEYS.fail, { count: 2 }),
      ].join(t('asr.listSeparator')),
    }))
    expect(summary.detail).toBe(['alpha failed', 'beta failed', '', t(ASR_KEYS.note)].join('\n'))
  })

  it('takes the note from the passed key set', () => {
    const rows = [
      { ok: true, line: 'one works' },
      { ok: true, line: 'two works' },
    ]
    const ai = composeBatchSummary(rows, 2, AI_KEYS)
    const asr = composeBatchSummary(rows, 2, ASR_KEYS)

    expect(t('ai.msg.batchNote')).not.toBe(t('asr.msg.batchNote'))
    expect(ai.detail.endsWith(t('ai.msg.batchNote'))).toBe(true)
    expect(asr.detail.endsWith(t('asr.msg.batchNote'))).toBe(true)
  })
})
