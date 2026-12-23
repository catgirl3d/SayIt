import * as bridge from '@/services/bridge'
import { cn } from '@/lib/utils'
import {
  formatAsrHistoryProvider,
  isQwenOmniProvider,
} from '@/lib/asrModels'
import {
  GEMINI_BATCH_MODEL,
  resolveAsrRequestMetadata,
} from '@/services/settings/asrProviderCatalog'
import { loadActiveAsrProfile } from '@/services/settings/asrProfileStore'
import { uint8ArrayToBase64 } from '@/lib/encoding'
import { PCM_BYTES_PER_SECOND } from '@/services/pcmFormat'
import { normalizeAiMinDurationSec } from '@/services/recorder/types'
import { getWorkMode } from '@/services/transcription'
import {
  logAiOutcome,
  normalizeServerLlmDebug,
  outcomeToResultFields,
  resolveAiOutcome,
  resolveServerModeAiProvider,
  type ServerLlmEvidence,
} from '@/services/transcription/aiOutcome'
import { polishWithClientAi, skippedPolishResult, skipPolish, type ClientAiPolishResult } from '@/services/transcription/clientAiPolish'
import { transcribeWithAsrProfile } from '@/services/transcription/customAsrRequest'
import { readStoredServerAiSource } from '@/services/transcription/serverAiSource'
import { resolveAiPolishRoute } from '@/services/transcription/aiPolicy'
import type { AiExecutionSource, AiExecutionStatus, WorkMode } from '@/services/transcription'
import { DEEPGRAM_KEYTERM_LIMIT, type AsrWarningCode } from '@/services/transcription/types'
import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Download, Search, Check, FolderOpen, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import { Tooltip } from '@/components/ui/tooltip'
import { useSlidingIndicator } from '@/components/ui/useSlidingIndicator'
import { Feedback } from '@/components/ui/feedback'
import { DeleteRecordDialog } from '@/components/history/DeleteRecordDialog'
import HistoryRecordList from '@/components/history/HistoryRecordList'
import { exportHistory } from '@/services/exports'
import {
  clearHistory,
  countHistory,
  listHistory,
  setHistoryFavorite,
  updateHistoryRecord,
  getActivePreset,
  getSetting,
  type HistoryRecord,
} from '@/services/store'
import { useT } from '@/i18n/useT'
import { applyTextTransforms, restoreHotwordSpacing } from '@/services/textPostProcess'
import { buildHotwordInjectionPart } from '@/services/personalization/promptRouter'
import { applySpeechLanguageToPrompt, getSpeechInputLanguage, type SpeechInputLanguage } from '@/services/speechInputLanguage'
import { loadActiveHotwords } from '@/services/hotwords/settings'
import { getSelectedLocalModelId } from '@/services/localModelStatus'

const HISTORY_PAGE_SIZE = 100

interface ReprocessResult {
  asrText: string
  llmText: string
  asrMs: number
  llmMs: number
  durationSec: number
  asrEngine?: string
  asrModel?: string
  aiSource?: AiExecutionSource
  aiStatus?: AiExecutionStatus
  aiProvider?: string
  aiModel?: string
  asrWarning?: AsrWarningCode
}

/** Localized text for the stable error codes of the `read_audio_pcm` command; null for any other failure. */
function readAudioErrorMessage(error: unknown, t: ReturnType<typeof useT>): string | null {
  switch (error) {
    case 'missing':
      return t('record.audioMissing')
    case 'malformed_wav':
      return t('record.audioMalformed')
    case 'unsupported_format':
      return t('record.audioUnsupported')
    case 'empty_audio':
      return t('record.audioEmpty')
    case 'unreadable':
      return t('record.audioUnreadable')
    default:
      return null
  }
}

/** Server-mode re-recognition: uses a separate WebSocket connection so it does not interfere with the global connection */
export async function reprocessViaServer(
  chunk: ArrayBuffer,
  hotwords: string[],
  aiEnabled: boolean,
  systemPrompt: string | undefined,
  clientMeta: Awaited<ReturnType<typeof bridge.getClientRuntimeInfo>> | null,
  language: SpeechInputLanguage,
): Promise<ReprocessResult> {
  const { getWSUrl, serverNotConfiguredMessage } = await import('@/services/runtimeConfig')
  const wsUrl = getWSUrl()
  if (!wsUrl) throw new Error(serverNotConfiguredMessage())
  const [serverAiSource, rawAiMinDurationSec] = await Promise.all([
    readStoredServerAiSource(), // Read-only lookup: History must not overwrite the live provider's runtime value.
    getSetting<number>('aiMinDurationSec'),
  ])
  const audioDurationSec = chunk.byteLength / PCM_BYTES_PER_SECOND
  const aiMinDurationSec = normalizeAiMinDurationSec(rawAiMinDurationSec)
  const skipAiForDuration = aiEnabled && aiMinDurationSec > 0 && audioDurationSec < aiMinDurationSec
  const route = resolveAiPolishRoute({ workMode: 'server', serverAiSource, selectionAiChosen: false })
  const useCustomAi = aiEnabled && route === 'client'
  const useManagedAi = aiEnabled && !useCustomAi && !skipAiForDuration

  // The wire evidence only feeds the outcome resolver below and is split off before the result is returned.
  const wireResult = await new Promise<ReprocessResult & { llmDebug?: ServerLlmEvidence }>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      try { socket.close() } catch { /* ignore */ }
      reject(new Error('Retranscription timed out'))
    }, 30_000) // ASR gets at most 30 seconds

    const socket = new WebSocket(wsUrl)
    socket.binaryType = 'arraybuffer'

    let resolved = false

    socket.onopen = () => {
      const startMsg: Record<string, unknown> = {
        cmd: 'start',
        source: 'history_reprocess',
        disable_ai: !useManagedAi,
        language,
      }
      if (useManagedAi && systemPrompt) startMsg.system_prompt = systemPrompt
      if (clientMeta) {
        startMsg.client_meta = {
          user_id: clientMeta.userId,
          device_id: clientMeta.deviceId,
          hostname: clientMeta.hostname,
          client_version: clientMeta.clientVersion,
          platform: clientMeta.platform,
          os_version: clientMeta.osVersion,
          local_ip: clientMeta.localIp,
          system_locale: clientMeta.systemLocale,
          cpu_cores: clientMeta.cpuCores,
          memory_mb: clientMeta.memoryMb,
        }
      }
      if (hotwords.length > 0) startMsg.hotwords = hotwords
      socket.send(JSON.stringify(startMsg))

      // Send one second of 16 kHz, 16-bit mono PCM per chunk.
      const CHUNK_SIZE = PCM_BYTES_PER_SECOND
      const totalBytes = chunk.byteLength
      for (let offset = 0; offset < totalBytes; offset += CHUNK_SIZE) {
        const end = Math.min(offset + CHUNK_SIZE, totalBytes)
        socket.send(chunk.slice(offset, end))
      }

      socket.send(JSON.stringify({ cmd: 'stop' }))
    }

    socket.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return
      try {
        const msg = JSON.parse(ev.data)
        if (msg.type === 'final') {
          resolved = true
          clearTimeout(timeout)
          socket.close()
          resolve({
            asrText: msg.asr_text || '',
            llmText: msg.llm_text || '',
            asrMs: msg.asr_ms || 0,
            llmMs: msg.llm_ms || 0,
            durationSec: Number(msg.duration_sec || 0),
            asrEngine: msg.asr_engine || undefined,
            asrModel: msg.asr_model || undefined,
            llmDebug: normalizeServerLlmDebug(msg.llm_debug),
          })
        } else if (msg.type === 'done' && !resolved) {
          // "done" arrived without a "final" (the backend judged it silent or without a result)
          resolved = true
          clearTimeout(timeout)
          socket.close()
          resolve({ asrText: '', llmText: '', asrMs: 0, llmMs: 0, durationSec: 0 })
        } else if (msg.type === 'error') {
          resolved = true
          clearTimeout(timeout)
          socket.close()
          reject(new Error(msg.message || 'backend error'))
        }
      } catch { /* ignore parse errors */ }
    }

    socket.onerror = () => {
      if (!resolved) {
        resolved = true
        clearTimeout(timeout)
        reject(new Error('WebSocket connection error'))
      }
    }

    socket.onclose = (ev) => {
      if (!resolved) {
        resolved = true
        clearTimeout(timeout)
        reject(new Error(`WebSocket closed unexpectedly, code=${ev.code}`))
      }
    }
  })

  const { llmDebug, ...serverResult } = wireResult

  if (!serverResult.asrText.trim()) {
    const outcome = resolveAiOutcome({ kind: 'skipped', cause: 'empty_asr' })
    logAiOutcome('history', outcome, undefined)
    return {
      ...serverResult,
      ...outcomeToResultFields(outcome),
      aiProvider: undefined,
      aiModel: undefined,
    }
  }

  if (!useCustomAi) {
    const outcome = resolveAiOutcome(
      useManagedAi
        ? { kind: 'server', llmMs: serverResult.llmMs, llmDebug }
        : { kind: 'skipped', cause: aiEnabled ? 'below_min_duration' : 'ai_disabled' },
    )
    logAiOutcome('history', outcome, undefined, { llmMs: serverResult.llmMs, provider: llmDebug?.provider })
    return {
      ...serverResult,
      ...outcomeToResultFields(outcome),
      aiProvider: resolveServerModeAiProvider(outcome.source),
    }
  }

  const polished = await polishWithClientAi({
    asrText: serverResult.asrText,
    durationSec: audioDurationSec,
    startOptions: {
      runId: 1,
      systemPrompt,
      disableAi: !aiEnabled,
      aiMinDurationSec,
      source: 'history_reprocess',
    },
    logSource: 'history',
  })
  return polished ? { ...serverResult, ...polished } : serverResult
}

/**
 * Cleanup for a reprocess path that runs its AI stage on this client (cloud API and local).
 * The executor owns the policy: disableAi, the minimum-duration threshold, the request timeout,
 * keyless providers and the raw-ASR fallback. Reprocessing only supplies its settings snapshot.
 */
async function polishReprocessed(
  asrText: string,
  durationSec: number,
  aiEnabled: boolean,
  systemPrompt: string | undefined,
): Promise<ClientAiPolishResult> {
  const aiMinDurationSec = normalizeAiMinDurationSec(await getSetting<number>('aiMinDurationSec'))
  const polish = await polishWithClientAi({
    asrText,
    durationSec,
    startOptions: { runId: 1, systemPrompt, disableAi: !aiEnabled, aiMinDurationSec },
    logSource: 'history',
  })
  // No isCurrent callback is passed, so the executor never reports a superseded run here.
  return polish ?? skippedPolishResult(asrText)
}

/** Cloud API reprocessing: profile-based ASR through the shared helper and the shared client-AI cleanup policy. */
export async function reprocessViaCloudApi(
  chunk: ArrayBuffer,
  hotwords: string[],
  aiEnabled: boolean,
  systemPrompt: string | undefined,
  language: SpeechInputLanguage,
): Promise<ReprocessResult> {
  const durationSec = chunk.byteLength / PCM_BYTES_PER_SECOND
  const audioB64 = uint8ArrayToBase64(new Uint8Array(chunk))

  const loadedProfile = await loadActiveAsrProfile()
  if (!loadedProfile) throw new Error('No cloud ASR profile is active')
  const profile = { ...loadedProfile }
  const asrProvider = profile.provider
  const isQwenOmni = isQwenOmniProvider(asrProvider)
  const route = resolveAiPolishRoute({
    workMode: 'cloud_api',
    integratedAsr: isQwenOmni,
    requireTranslation: false,
    selectionAiChosen: false,
  })

  const asrStart = performance.now()
  const asrResult = await transcribeWithAsrProfile({
    profile,
    audioB64,
    language,
    hotwords,
    isCurrent: () => true,
  })
  if (!asrResult) throw new Error('History reprocessing no longer has an active custom ASR request')
  const asrWarning = asrProvider === 'deepgram'
    && 'warning' in asrResult
    && asrResult.warning === DEEPGRAM_KEYTERM_LIMIT
    ? DEEPGRAM_KEYTERM_LIMIT
    : undefined
  // Restore unspaced hotwords that the ASR split apart with a space (e.g. Doubao recognizes "SayIt" as "Say It")
  const asrText = restoreHotwordSpacing(asrResult.text, hotwords)
  const asrMs = asrResult.elapsed_ms || Math.round(performance.now() - asrStart)

  // The Omni engine already cleaned the text, so the AI stage is skipped.
  const polish = route === 'integrated'
    ? skipPolish(asrText, undefined, 'integrated', 'history')
    : await polishReprocessed(asrText, durationSec, aiEnabled, systemPrompt)

  // Stamp the model this snapshot actually used; the metadata writer must not
  // consult the runtime provider setting, which can change during reprocessing.
  const { engine: requestEngine, model: requestModel } = resolveAsrRequestMetadata(profile)
  const executedEngine = asrProvider === 'gemini_live' ? 'gemini_transcribe' : requestEngine
  const executedModel = asrProvider === 'gemini_live' ? GEMINI_BATCH_MODEL : requestModel

  return {
    asrText,
    llmText: polish.llmText,
    asrMs,
    llmMs: polish.llmMs,
    durationSec,
    aiSource: polish.aiSource,
    aiStatus: polish.aiStatus,
    aiProvider: polish.aiProvider,
    aiModel: polish.aiModel,
    ...(asrWarning && { asrWarning }),
    ...(executedModel && { asrEngine: executedEngine, asrModel: executedModel }),
  }
}

/** Local reprocessing: local_transcribe for ASR plus the shared client-AI cleanup policy. */
export async function reprocessViaLocal(
  chunk: ArrayBuffer,
  hotwords: string[],
  aiEnabled: boolean,
  systemPrompt: string | undefined,
  language: SpeechInputLanguage,
): Promise<ReprocessResult> {
  const durationSec = chunk.byteLength / PCM_BYTES_PER_SECOND
  const audioB64 = uint8ArrayToBase64(new Uint8Array(chunk))

  const modelId = await getSelectedLocalModelId()
  const accelerator = await getSetting<string>('localAsr.accelerator')

  // hotwords are not supported on the GGUF engine (transcribe.cpp only wires the whisper family to the initial prompt),
  // so the parameter is kept to avoid changing the caller signature; the backend ignores it.
  void hotwords
  const asrResult = await invoke<{ text: string; elapsed_ms: number }>('local_transcribe', {
    audioB64, modelId, language, accelerator,
  })
  const asrText = asrResult.text
  const asrMs = asrResult.elapsed_ms

  const polish = await polishReprocessed(asrText, durationSec, aiEnabled, systemPrompt)

  return {
    asrText,
    llmText: polish.llmText,
    asrMs,
    llmMs: polish.llmMs,
    durationSec,
    aiSource: polish.aiSource,
    aiStatus: polish.aiStatus,
    aiProvider: polish.aiProvider,
    aiModel: polish.aiModel,
  }
}

/** Metadata written back to a history record after reprocessing. Exported for tests. */
export async function buildReprocessMetadata(
  workMode: WorkMode,
  result: ReprocessResult,
): Promise<{
  asrProvider?: string
  aiProvider?: string | null
  aiModel?: string | null
  aiSource?: AiExecutionSource
  aiStatus?: AiExecutionStatus
}> {
  if (workMode === 'cloud_api') {
    // Snapshot-backed metadata only: the result carries the model its request used.
    const asrProvider = formatAsrHistoryProvider(result.asrEngine, result.asrModel)
    return {
      asrProvider,
      aiProvider: result.aiProvider || null,
      aiModel: result.aiModel || null,
      aiSource: result.aiSource,
      aiStatus: result.aiStatus,
    }
  }
  if (workMode === 'local') {
    const modelId = await getSetting<string>('localAsr.modelId')
    return {
      asrProvider: modelId || 'local',
      aiProvider: result.aiProvider || null,
      aiModel: result.aiModel || null,
      aiSource: result.aiSource,
      aiStatus: result.aiStatus,
    }
  }
  // server
  return {
    asrProvider: (result.asrModel || result.asrEngine || 'server').replace(/^.*\//, ''),
    aiProvider: resolveServerModeAiProvider(result.aiSource, result.aiProvider || undefined) || null,
    aiModel: result.aiModel || null,
    aiSource: result.aiSource,
    aiStatus: result.aiStatus,
  }
}

export default function History() {
  const t = useT()
  const [records, setRecords] = useState<HistoryRecord[]>([])
  const [keyword, setKeyword] = useState('')
  const [debouncedKeyword, setDebouncedKeyword] = useState('')
  const [favoriteOnly, setFavoriteOnly] = useState(false)
  const filterGroupRef = useRef<HTMLDivElement>(null)
  const filterIndicatorRef = useSlidingIndicator(filterGroupRef, favoriteOnly, { activeSelector: '[aria-pressed="true"]' })
  const [visibleCount, setVisibleCount] = useState(HISTORY_PAGE_SIZE)
  const [totalCount, setTotalCount] = useState(0)
  const [exportResult, setExportResult] = useState<{ filePath: string | null; canceled: boolean } | null>(null)
  const [exportStatus, setExportStatus] = useState<'idle' | 'exporting' | 'failed'>('idle')
  const [reprocessWarning, setReprocessWarning] = useState<AsrWarningCode | null>(null)
  const [isClearDialogOpen, setIsClearDialogOpen] = useState(false)
  const [isClearing, setIsClearing] = useState(false)
  const [clearError, setClearError] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [recordToDelete, setRecordToDelete] = useState<HistoryRecord | null>(null)
  const loadRequestGeneration = useRef(0)
  const reprocessWarningGeneration = useRef(0)

  const loadRecords = useCallback(async (searchKeyword: string, limit: number, favOnly: boolean) => {
    const requestGeneration = ++loadRequestGeneration.current
    try {
      const [items, total] = await Promise.all([
        listHistory({ keyword: searchKeyword, favoriteOnly: favOnly, limit, offset: 0 }),
        countHistory({ keyword: searchKeyword, favoriteOnly: favOnly }),
      ])
      if (requestGeneration !== loadRequestGeneration.current) return
      setRecords(items)
      setTotalCount(total)
      setLoadError(false)
    } catch (error) {
      if (requestGeneration !== loadRequestGeneration.current) return
      console.error('[history] Failed to load history:', error)
      // Drop rows from the previous query so a failed load never shows records that may not match the current filter
      setRecords([])
      setTotalCount(0)
      setLoadError(true)
    }
  }, [])

  useEffect(() => {
    setVisibleCount(HISTORY_PAGE_SIZE)
  }, [debouncedKeyword, favoriteOnly])

  // Search debounce: the query fires only after input has stopped for 300ms
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedKeyword(keyword), 300)
    return () => clearTimeout(timer)
  }, [keyword])

  useEffect(() => {
    void loadRecords(debouncedKeyword, visibleCount, favoriteOnly)
  }, [debouncedKeyword, favoriteOnly, loadRecords, visibleCount])

  // Listen for new record writes and refresh the list automatically
  useEffect(() => {
    const unlisten = bridge.listen('history-updated', () => {
      void loadRecords(debouncedKeyword, visibleCount, favoriteOnly)
    })
    return () => { void unlisten.then((fn) => fn()) }
  }, [debouncedKeyword, visibleCount, favoriteOnly, loadRecords])

  const handleToggleFavorite = async (id: string, nextFavorite: boolean) => {
    await setHistoryFavorite(id, nextFavorite)
    setRecords((prev) => prev.map((r) => (r.id === id ? { ...r, favorite: nextFavorite } : r)))
  }

  const handleEdit = async (id: string, nextText: string) => {
    const editedAt = Date.now()
    const patch = {
      llmText: nextText,
      charCount: nextText.length,
      isEmpty: !nextText.trim(),
      manualEditedAt: editedAt,
    }
    await updateHistoryRecord(id, patch)
    // Partial update, so that a full page refresh does not lose the expanded state or scroll position
    setRecords((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)))
  }

  /**
   * Records that this entry's ASR correction has been submitted / withdrawn.
   *
   * Writes only the three asrCorrection* fields, **does not touch llmText / charCount / manualEditedAt** —
   * the correction applies to the recognized source text, so the body and the stats should not be changed along with it (handleEdit is what changes the body).
   */
  const handleSaveAsrCorrection = async (id: string, patch: Partial<HistoryRecord>) => {
    await updateHistoryRecord(id, patch)
    setRecords((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)))
  }

  // The export button is disabled while exporting, so attempts never overlap and need no generation guard.
  useEffect(() => {
    if (!exportResult || exportResult.canceled) return
    const timer = setTimeout(() => setExportResult(null), 8000)
    return () => clearTimeout(timer)
  }, [exportResult])

  const handleExport = async () => {
    setExportStatus('exporting')
    setExportResult(null)
    try {
      const result = await exportHistory({ keyword: debouncedKeyword })
      setExportResult(result)
      setExportStatus('idle')
    } catch (error) {
      console.error('[history] Failed to export history:', error)
      setExportStatus('failed')
    }
  }

  // Clearing the whole history: records, their recordings, and their share of the
  // usage stats. The dialog closes and the refresh event fires only after success,
  // so Home totals follow; on failure the dialog keeps the warning visible instead
  // of silently leaving the old list on screen.
  const handleClearHistory = async () => {
    setIsClearing(true)
    setClearError(false)
    try {
      await clearHistory()
      setIsClearDialogOpen(false)
      void bridge.emit('history-updated')
      await loadRecords(debouncedKeyword, visibleCount, favoriteOnly)
    } catch (error) {
      console.error('[history] Failed to clear history:', error)
      setClearError(true)
    } finally {
      setIsClearing(false)
    }
  }

  const handleReprocess = async (record: HistoryRecord) => {
    const audioMissingError = () => new Error(t('record.audioMissing'))
    if (!record.audioFilePath) throw audioMissingError()
    const warningGeneration = ++reprocessWarningGeneration.current
    setReprocessWarning(null)

    let chunk: ArrayBuffer
    try {
      chunk = await bridge.readAudioPcm(record.audioFilePath)
    } catch (error) {
      const message = readAudioErrorMessage(error, t)
      if (message === null) throw error
      throw new Error(message, { cause: error })
    }

    const preset = await getActivePreset()
    const aiEnabled = await getSetting<boolean>('aiEnabled')

    // Load hotwords
    let hotwords: string[] = []
    try {
      hotwords = await loadActiveHotwords()
    } catch { /* ignore */ }

    const clientMeta = await bridge.getClientRuntimeInfo().catch(() => null)

    // Re-recognize according to the user's currently selected work mode, consistent with live recording
    // (this used to hard-code server mode, which wrongly sent re-recognition in cloud API/local mode back to the server)
    const workMode = getWorkMode()
    const speechLanguage = await getSpeechInputLanguage()
    let systemPrompt = aiEnabled ? preset.systemPrompt : undefined
    const speechLanguagePart = applySpeechLanguageToPrompt(preset, speechLanguage)
    if (systemPrompt && speechLanguagePart) systemPrompt = `${systemPrompt}\n\n${speechLanguagePart}`
    // Consistent with live recording: when "Send hotwords to the AI prompt" is enabled, re-recognition also injects the hotword list into the system prompt
    if (systemPrompt && (await getSetting<boolean>('injectHotwordsToPrompt'))) {
      const part = buildHotwordInjectionPart(hotwords)
      if (part) systemPrompt = `${systemPrompt}\n\n${part}`
    }

    let result: ReprocessResult
    if (workMode === 'cloud_api') {
      result = await reprocessViaCloudApi(chunk, hotwords, Boolean(aiEnabled), systemPrompt, speechLanguage)
    } else if (workMode === 'local') {
      result = await reprocessViaLocal(chunk, hotwords, Boolean(aiEnabled), systemPrompt, speechLanguage)
    } else {
      result = await reprocessViaServer(chunk, hotwords, Boolean(aiEnabled), systemPrompt, clientMeta, speechLanguage)
    }
    if (warningGeneration === reprocessWarningGeneration.current) {
      setReprocessWarning(result.asrWarning ?? null)
    }

    // The new pipeline prefers the explicit execution status; text comparison is only a fallback for legacy cloud/local history reruns that have not returned a status yet.
    const rawAsr = result.aiStatus
      ? result.aiStatus !== 'applied'
      : !result.llmText || result.llmText === result.asrText
    const baseText = rawAsr ? result.asrText : result.llmText
    const replacedLlm = await applyTextTransforms(baseText, { rawAsr })

    const meta = await buildReprocessMetadata(workMode, result)

    await updateHistoryRecord(record.id, {
      asrText: result.asrText,
      llmText: replacedLlm,
      asrMs: result.asrMs,
      llmMs: result.llmMs,
      charCount: (result.llmText || result.asrText).length,
      isEmpty: !(result.llmText || result.asrText).trim(),
      workMode,
      aiSource: meta.aiSource,
      aiStatus: meta.aiStatus,
      aiProvider: meta.aiProvider,
      aiModel: meta.aiModel,
      asrProvider: meta.asrProvider,
    })

    void loadRecords(debouncedKeyword, visibleCount, favoriteOnly)
  }

  return (
    <div className="mx-auto max-w-4xl">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-4">
          <h1 className="text-2xl font-bold">{t('history.title')}</h1>
          {/* The selected background is a sliding indicator (useSlidingIndicator); the buttons do not
              paint it themselves. aria-pressed is both the screen-reader state and the indicator target. */}
          <div ref={filterGroupRef} className="relative flex gap-1 rounded-lg border border-border p-0.5">
            <span ref={filterIndicatorRef} aria-hidden className="sliding-indicator rounded-md bg-accent" />
            <button
              type="button"
              aria-pressed={!favoriteOnly}
              onClick={() => setFavoriteOnly(false)}
              className={cn(
                'relative rounded-md px-3 py-1 text-xs transition-colors',
                !favoriteOnly ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground',
              )}
            >{t('history.filterAll')}</button>
            <button
              type="button"
              aria-pressed={favoriteOnly}
              onClick={() => setFavoriteOnly(true)}
              className={cn(
                'relative rounded-md px-3 py-1 text-xs transition-colors',
                favoriteOnly ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground',
              )}
            >{t('history.filterFavorites')}</button>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <div className="relative">
            <Search className="absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder={t('history.searchPlaceholder')}
              className="w-64 rounded-md border border-input-border bg-input-bg py-1.5 pl-8 pr-3 text-sm"
            />
          </div>
          <Tooltip content={t('history.export')}>
            <Button
              variant="ghost"
              size="icon"
              disabled={exportStatus === 'exporting'}
              className="h-8 w-8 text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
              onClick={() => void handleExport()}
              aria-label={t('history.export')}
              title={t('history.export')}
            >
              <Download className="h-4 w-4" />
            </Button>
          </Tooltip>
          <Tooltip content={t('history.clear')}>
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 text-muted-foreground transition-colors hover:bg-accent/60 hover:text-destructive"
              onClick={() => {
                setClearError(false)
                setIsClearDialogOpen(true)
              }}
              aria-label={t('history.clear')}
              title={t('history.clear')}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {exportResult && !exportResult.canceled && exportResult.filePath && (
        <div className="mb-3 flex items-center gap-2 text-xs text-success">
          <Check className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 truncate">{t('history.savedTo', { path: exportResult.filePath })}</span>
          <button
            onClick={() => void invoke('reveal_file_in_folder', { filePath: exportResult.filePath })}
            className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <FolderOpen className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {exportResult?.canceled && (
        <p className="mb-3 text-xs text-muted-foreground">{t('history.exportCanceled')}</p>
      )}
      {exportStatus === 'failed' && <Feedback className="mb-3" tone="error" message={t('history.exportError')} />}
      {loadError && (
        <Feedback
          className="mb-3"
          tone="error"
          message={t('history.loadError')}
          actions={[{ label: t('common.retry'), onClick: () => void loadRecords(debouncedKeyword, visibleCount, favoriteOnly) }]}
        />
      )}

      {reprocessWarning === DEEPGRAM_KEYTERM_LIMIT && (
        <Feedback className="mb-3" tone="warning" message={t('asr.deepgramKeytermLimitWarning')} />
      )}

      <HistoryRecordList
        records={records}
        onDelete={(id) => setRecordToDelete(records.find((r) => r.id === id) ?? null)}
        onToggleFavorite={handleToggleFavorite}
        onReprocess={handleReprocess}
        onEdit={handleEdit}
        onSaveAsrCorrection={handleSaveAsrCorrection}
        highlight={debouncedKeyword}
        emptyText={loadError ? '' : keyword.trim() ? t('history.emptyNoMatch') : favoriteOnly ? t('history.emptyFavorites') : t('history.empty')}
      />

      {totalCount > records.length && (
        <div className="mt-4 flex justify-center">
          <Button variant="outline" size="sm" onClick={() => setVisibleCount((count) => count + HISTORY_PAGE_SIZE)}>
            {t('history.loadMore')}
          </Button>
        </div>
      )}

      {recordToDelete && (
        <DeleteRecordDialog
          record={recordToDelete}
          onCancel={() => setRecordToDelete(null)}
          onDeleted={() => {
            setRecordToDelete(null)
            void loadRecords(debouncedKeyword, visibleCount, favoriteOnly)
          }}
        />
      )}

      {isClearDialogOpen && (
        <Modal
          title={t('history.clearTitle')}
          onClose={() => setIsClearDialogOpen(false)}
          locked={isClearing}
          panelClassName="w-[420px]"
        >
          <div className="mt-3 space-y-4">
            <p className="text-sm leading-relaxed text-muted-foreground">{t('history.clearConfirm')}</p>
            {clearError && <p role="alert" className="text-sm text-destructive">{t('history.clearError')}</p>}
            <div className="flex items-center justify-end gap-2">
              <Button variant="outline" size="sm" disabled={isClearing} onClick={() => setIsClearDialogOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="button" variant="destructive" size="sm" disabled={isClearing} onClick={() => void handleClearHistory()}>
                {isClearing ? t('history.clearLoading') : t('history.clear')}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
