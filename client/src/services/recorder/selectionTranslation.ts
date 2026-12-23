import type { ActiveAppContext, CapturedTextContext } from '../../types/appContext'
import * as bridge from '../bridge'
import { SELECTED_TEXT_LIMIT, usableTextContext } from '../contextAware'
import { addRuntimeEvent } from '../debugLog'
import { applyTextTransforms } from '../textPostProcess'
import { loadTranslateLanguages } from '../translate/translateLanguages'
import { requestTranslation } from '../translate/translateRequest'
import { insertFinalText } from './finalTextInsertion'
import type { OverlayService } from './OverlayService'
import type { PasteService, ProbeResult } from './PasteService'
import type { RecorderSettings } from './recorderSettings'
import type { ResultDeliveryPorts } from './resultDelivery'
import { buildWindowHistoryMetadata } from './runHistoryMetadata'
import type { RunHistoryWriter } from './runHistoryWriter'

export interface SelectionTranslationServices {
  overlay: OverlayService
  paste: PasteService
  settings: Pick<RecorderSettings, 'current'>
  history: Pick<RunHistoryWriter, 'write'>
}

/** The selected text as captured, and the window it came from. */
interface Selection {
  captured: CapturedTextContext
  probe: ProbeResult
  appContext: ActiveAppContext | null
}

/**
 * Translates the selected text of one translation run: captures the selection, asks AI, keeps the
 * result in History, then replaces the selection, or shows the translation on a card when it cannot
 * be replaced. Every wait is followed by a check that the run is still current, so a canceled run
 * does nothing more.
 */
export class SelectionTranslation {
  constructor(
    private readonly services: SelectionTranslationServices,
    private readonly ports: ResultDeliveryPorts,
  ) {}

  async run(runId: number): Promise<void> {
    const selection = await this.captureSelection(runId)
    if (!selection) return
    const { captured, probe, appContext } = selection
    const original = captured.selectedText.trim()

    const languages = await loadTranslateLanguages()
    if (!this.ports.isRunCurrent(runId)) return
    // Only the selection leaves the app unless the user turned context awareness on.
    const surrounding = this.services.settings.current.contextAwareWriting
      ? usableTextContext(captured)
      : null
    const outcome = await requestTranslation({
      text: original,
      languages,
      textContext: surrounding && { ...surrounding, selectedText: '' },
    })
    if (!this.ports.isRunCurrent(runId)) return
    if (outcome.kind === 'failed') {
      this.fail(runId, outcome.reason)
      return
    }

    const translation = await this.applyReplacements(runId, outcome.text)
    if (!this.ports.isRunCurrent(runId)) return
    if (!translation.trim()) {
      this.fail(runId, 'empty_result')
      return
    }

    await this.services.history.write({
      runId,
      mode: 'revocable',
      audioChunks: [],
      audioSaveFailureLog: 'Failed to save the translation audio',
      writeFailureLog: 'Failed to write the translation to history',
      buildRecord: () => ({
        intent: 'translate',
        asrText: original,
        llmText: translation,
        asrMs: 0,
        llmMs: outcome.elapsedMs,
        durationSec: 0,
        charCount: translation.length,
        ...buildWindowHistoryMetadata(appContext),
        aiProvider: outcome.provider,
        aiModel: outcome.model || undefined,
        aiSource: 'custom',
        aiStatus: 'applied',
      }),
    })
    if (!this.ports.isRunCurrent(runId)) return

    if (captured.selectionReadOnly) {
      this.showCard(runId, original, translation)
      return
    }
    // A selection often ends with a line break; losing it would join two paragraphs.
    const raw = captured.selectedText
    const leading = raw.slice(0, raw.length - raw.trimStart().length)
    const trailing = raw.slice(raw.trimEnd().length)
    const insertion = await insertFinalText(
      { runId, text: `${leading}${translation}${trailing}`, probe, receivedAt: Date.now() },
      this.services,
      this.ports,
    )
    if (insertion.status === 'inserted') this.ports.settleRun(runId)
    else if (insertion.status === 'failed') this.showCard(runId, original, translation)
  }

  /** The selection to translate, or null once the run is over: canceled, or refused with a notice. */
  private async captureSelection(runId: number): Promise<Selection | null> {
    let appContext: ActiveAppContext | null = null
    let probe: ProbeResult | null = null
    let captured: CapturedTextContext | undefined
    try {
      const capture = await bridge.getRecordingContext(true)
      appContext = capture.appContext as ActiveAppContext | null
      probe = capture.probe as unknown as ProbeResult
      captured = appContext?.textContext
      // VS Code-like editors hide their selection from the capture. The copy sends keys, so a
      // canceled run must not ask for it.
      const nothingFound = !captured?.selectedText.trim() && !captured?.selectionTruncated
      if (nothingFound && probe.hwnd && this.ports.isRunCurrent(runId)) {
        captured = (await bridge.copyEditorSelection(probe.hwnd)) ?? captured
      }
    } catch (error) {
      // The message of the error could quote window or editor text.
      addRuntimeEvent('warn', 'translate', 'Could not read the selection', { error: errorName(error), runId })
    }
    if (!this.ports.isRunCurrent(runId)) return null

    // The request sends the captured selection as it is and the paste replaces all of it, so a
    // selection that the request context would clip is refused too.
    const tooLong = Boolean(
      captured?.selectionTruncated || (captured?.selectedText.length ?? 0) > SELECTED_TEXT_LIMIT,
    )
    if (!tooLong && captured && probe && usableTextContext(captured)?.selectedText.trim()) {
      return { captured, probe, appContext }
    }

    const reason = tooLong ? 'selection_too_long' : 'no_selection'
    addRuntimeEvent('info', 'translate', 'Nothing to translate', {
      reason,
      textContext: appContext?.textContextDiag?.result,
      process: probe?.process,
      runId,
    })
    this.services.overlay.showTranslateNotice(reason)
    this.ports.settleRun(runId, { keepOverlay: true })
    return null
  }

  /** The user's text replacements apply to a translation as they do to a voice command. */
  private async applyReplacements(runId: number, text: string): Promise<string> {
    try {
      return await applyTextTransforms(text, { rawAsr: false })
    } catch (error) {
      addRuntimeEvent('warn', 'translate', 'Text replacements failed', { error: errorName(error), runId })
      return text
    }
  }

  private fail(runId: number, reason: Parameters<OverlayService['showAiCleanupFailed']>[0]): void {
    this.services.overlay.showAiCleanupFailed(reason, 'original_selection')
    this.ports.settleRun(runId, { keepOverlay: true })
  }

  private showCard(runId: number, original: string, translation: string): void {
    this.ports.closeCancelWindow()
    this.services.overlay.showTranslation(runId, original, translation)
    this.ports.settleRun(runId, { keepOverlay: true })
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}
