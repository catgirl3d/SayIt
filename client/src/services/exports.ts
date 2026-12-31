import * as bridge from './bridge'
import { getHotwords } from './api'
import {
  BUILTIN_SET_ACTIVE_KEY,
  BUILTIN_SET_EXTRA_WORDS_KEY,
  BUILTIN_SET_WORDS_KEY,
  CUSTOM_THEME_ACTIVE_KEY,
  CUSTOM_THEMES_KEY,
  LEGACY_MANUAL_WORDS_KEY,
  resolveBuiltinSetWords,
} from './hotwords/model'
import {
  countHistory,
  getSetting,
  listHistory,
  type HistoryListQuery,
  type HistoryRecord,
} from './store'

type ExportFormat = 'json' | 'csv'

interface SaveResult {
  canceled: boolean
  filePath: string | null
}

function slugTimestamp(ts = new Date()) {
  return ts.toISOString().replace(/[:.]/g, '-')
}

function escapeCsv(value: unknown) {
  const text = String(value ?? '')
  if (text.includes('"') || text.includes(',') || text.includes('\n')) {
    return `"${text.replace(/"/g, '""')}"`
  }
  return text
}

function historyToCsv(records: HistoryRecord[]) {
  const headers = [
    'id',
    'timestamp',
    'favorite',
    'appName',
    'durationSec',
    'charCount',
    'asrText',
    'llmText',
    'promptPresetName',
    'promptSummary',
    'styleSummary',
  ]

  const lines = records.map((record) => [
    record.id,
    record.timestamp,
    record.favorite ? 'true' : 'false',
    record.appName || '',
    record.durationSec,
    record.charCount,
    record.asrText || '',
    record.llmText || '',
    record.promptPresetName || '',
    record.promptSummary || '',
    record.styleSummary || '',
  ].map(escapeCsv).join(','))

  return [headers.join(','), ...lines].join('\n')
}

async function saveTextFile(defaultPath: string, content: string): Promise<SaveResult> {
  const filePath = await bridge.saveTextExport({
    defaultPath,
    content,
  })

  return {
    canceled: !filePath,
    filePath: filePath || null,
  }
}

async function buildHistoryPayload(query: HistoryListQuery = {}) {
  const [records, total] = await Promise.all([
    listHistory(query),
    countHistory({
      keyword: query.keyword,
      favoriteOnly: query.favoriteOnly,
    }),
  ])

  return {
    exportedAt: new Date().toISOString(),
    filters: {
      keyword: query.keyword || '',
      favoriteOnly: !!query.favoriteOnly,
    },
    total,
    records,
  }
}

async function buildHotwordsPayload() {
  const [
    activeWords,
    rawBuiltinSetWords,
    rawBuiltinSetExtraWords,
    builtinSetActive,
    customThemes,
    customThemeActive,
    manualHotwords,
    builtinHotwordSets,
    hotwordLearning,
  ] = await Promise.all([
    getHotwords().catch(() => [] as string[]),
    getSetting<Record<string, string[]>>(BUILTIN_SET_WORDS_KEY, {}),
    getSetting<Record<string, string[]>>(BUILTIN_SET_EXTRA_WORDS_KEY, {}),
    getSetting<Record<string, boolean>>(BUILTIN_SET_ACTIVE_KEY, {}),
    getSetting(CUSTOM_THEMES_KEY, [] as unknown[]),
    getSetting<Record<string, boolean>>(CUSTOM_THEME_ACTIVE_KEY, {}),
    getSetting<string[]>(LEGACY_MANUAL_WORDS_KEY, []),
    getSetting<Record<string, unknown>>('builtinHotwordSets', {}),
    getSetting('hotwordLearning'),
  ])

  // The exported list is the effective one, so a reader that only knows this field still gets the
  // user's terms; builtinSetExtraWords marks which of them the user added.
  const {
    effectiveWords: builtinSetWords,
    extraWords: builtinSetExtraWords,
  } = resolveBuiltinSetWords(rawBuiltinSetWords, rawBuiltinSetExtraWords)

  return {
    exportedAt: new Date().toISOString(),
    activeWords,
    builtinSetWords,
    builtinSetExtraWords,
    builtinSetActive,
    customThemes,
    customThemeActive,
    manualHotwords,
    builtinHotwordSets,
    hotwordLearning,
  }
}

export async function exportHistory(query: HistoryListQuery = {}, format: ExportFormat = 'json') {
  const payload = await buildHistoryPayload(query)
  const stamp = slugTimestamp()

  if (format === 'csv') {
    return saveTextFile(
      `sayit-history-${stamp}.csv`,
      historyToCsv(payload.records),
    )
  }

  return saveTextFile(
    `sayit-history-${stamp}.json`,
    JSON.stringify(payload, null, 2),
  )
}

export async function exportHotwords() {
  const payload = await buildHotwordsPayload()
  return saveTextFile(
    `sayit-hotwords-${slugTimestamp()}.json`,
    JSON.stringify(payload, null, 2),
  )
}
