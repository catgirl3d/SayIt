import type { FeedbackTone } from '@/components/ui/feedback'
import { t, type TranslationKey } from '@/i18n'

/** One tested profile's outcome and its line in the summary detail. */
export interface BatchSummaryRow {
  ok: boolean
  line: string
}

/** The section's own i18n keys: the AI and ASR sections keep separate key namespaces. */
export interface BatchSummaryKeys {
  ok: TranslationKey
  fail: TranslationKey
  skipped: TranslationKey
  note: TranslationKey
  done: TranslationKey
}

export interface BatchSummary {
  tone: Extract<FeedbackTone, 'success' | 'warning'>
  message: string
  detail: string
}

/**
 * Summarizes a finished "test all" run. Profiles the run did not test (incomplete ones) count as
 * skipped: `totalProfiles - rows.length`. When more than one profile ran, the detail ends with the
 * note that concurrent timings are not comparable.
 */
export function composeBatchSummary(
  rows: readonly BatchSummaryRow[],
  totalProfiles: number,
  keys: BatchSummaryKeys,
): BatchSummary {
  const okCount = rows.filter((row) => row.ok).length
  const failCount = rows.length - okCount
  const skipped = totalProfiles - rows.length
  const parts = [t(keys.ok, { count: okCount })]
  if (failCount > 0) parts.push(t(keys.fail, { count: failCount }))
  if (skipped > 0) parts.push(t(keys.skipped, { count: skipped }))
  const lines = rows.map((row) => row.line)
  if (rows.length > 1) lines.push('', t(keys.note))
  return {
    tone: failCount > 0 ? 'warning' : 'success',
    // The list separator comes from the locale too
    message: t(keys.done, { parts: parts.join(t('asr.listSeparator')) }),
    detail: lines.join('\n'),
  }
}
