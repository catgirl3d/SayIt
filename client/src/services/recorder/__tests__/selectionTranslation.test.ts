import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CapturedTextContext } from '@/types/appContext'
import type { ProbeResult } from '../PasteService'
import type { WriteRunHistoryOptions, WriteRunHistoryResult } from '../runHistoryWriter'

const mocks = vi.hoisted(() => ({
  getRecordingContext: vi.fn(),
  copyEditorSelection: vi.fn(),
  loadTranslateLanguages: vi.fn(),
  requestTranslation: vi.fn(),
  applyTextTransforms: vi.fn(),
  addRuntimeEvent: vi.fn(),
}))

vi.mock('@/services/bridge', () => ({
  getRecordingContext: (...args: unknown[]) => mocks.getRecordingContext(...args),
  copyEditorSelection: (...args: unknown[]) => mocks.copyEditorSelection(...args),
}))
vi.mock('@/services/debugLog', () => ({
  addRuntimeEvent: (...args: unknown[]) => mocks.addRuntimeEvent(...args),
}))
vi.mock('@/services/translate/translateLanguages', () => ({
  loadTranslateLanguages: () => mocks.loadTranslateLanguages(),
}))
vi.mock('@/services/translate/translateRequest', () => ({
  requestTranslation: (...args: unknown[]) => mocks.requestTranslation(...args),
}))
vi.mock('@/services/textPostProcess', () => ({
  applyTextTransforms: (...args: unknown[]) => mocks.applyTextTransforms(...args),
}))

import { RecorderSettings } from '../recorderSettings'
import { SelectionTranslation } from '../selectionTranslation'

const PROBE: ProbeResult = { editable: true, hwnd: '0x1', process: 'Editor.exe', detail: 'editable' }
const LANGUAGES = { main: 'uk', alt: 'en' }
const RUN = 3
const WINDOW = { windowTitle: 'secret title', processName: 'Editor.exe', windowClass: 'EditorClass' }

function textContext(overrides: Partial<CapturedTextContext> = {}): CapturedTextContext {
  return {
    source: 'uia',
    textBefore: 'before secret',
    selectedText: '  secret original\r\n',
    textAfter: 'after secret',
    selectionTruncated: false,
    ...overrides,
  }
}

function capture(context: CapturedTextContext | null = textContext(), probe: ProbeResult = PROBE) {
  return { appContext: { ...WINDOW, textContext: context ?? undefined, textContextDiag: { result: 'captured', elapsedMs: 1 } }, probe }
}

function createFlow() {
  const settings = new RecorderSettings()
  const overlay = {
    showTranslation: vi.fn(),
    showTranslateNotice: vi.fn(),
    showAiCleanupFailed: vi.fn(),
    disableEscapeAction: vi.fn(async () => undefined),
  }
  const paste = {
    getProbeResult: vi.fn(async () => PROBE),
    pasteText: vi.fn(async (..._args: unknown[]) => ({ ok: true } as { ok: boolean; reason?: string })),
  }
  const state = { current: true }
  const ports = {
    isRunCurrent: vi.fn(() => state.current),
    closeCancelWindow: vi.fn(),
    waitForModifierRelease: vi.fn(async () => undefined),
    settleRun: vi.fn(),
  }
  const records: unknown[] = []
  const history = {
    write: vi.fn(async (options: WriteRunHistoryOptions): Promise<WriteRunHistoryResult> => {
      records.push(await options.buildRecord())
      return { status: 'written', recordId: 'record-1' }
    }),
  }
  const flow = new SelectionTranslation(
    { overlay: overlay as never, paste, settings, history },
    ports,
  )
  return { flow, overlay, paste, ports, state, settings, history, records }
}

beforeEach(() => {
  mocks.getRecordingContext.mockReset().mockResolvedValue(capture())
  mocks.copyEditorSelection.mockReset().mockResolvedValue(null)
  mocks.loadTranslateLanguages.mockReset().mockResolvedValue(LANGUAGES)
  mocks.requestTranslation.mockReset().mockResolvedValue({
    kind: 'translation', text: 'secret translation', provider: 'openai', model: 'gpt', elapsedMs: 420,
  })
  mocks.applyTextTransforms.mockReset().mockImplementation(async (text: string) => text)
  mocks.addRuntimeEvent.mockReset()
})

describe('SelectionTranslation', () => {
  it('replaces an editable selection and keeps its outer whitespace', async () => {
    const { flow, paste, ports, overlay } = createFlow()
    await flow.run(RUN)

    expect(mocks.getRecordingContext).toHaveBeenCalledWith(true)
    expect(mocks.requestTranslation).toHaveBeenCalledWith({
      text: 'secret original', languages: LANGUAGES, textContext: null,
    })
    expect(mocks.applyTextTransforms).toHaveBeenCalledWith('secret translation', { rawAsr: false })
    expect(paste.pasteText).toHaveBeenCalledWith('  secret translation\r\n', PROBE, expect.any(Boolean))
    expect(paste.getProbeResult).not.toHaveBeenCalled()
    expect(ports.settleRun.mock.calls).toEqual([[RUN]])
    expect(overlay.showTranslation).not.toHaveBeenCalled()
    expect(JSON.stringify(mocks.addRuntimeEvent.mock.calls)).not.toContain('secret')
  })

  it('sends the surrounding text only when context awareness is on', async () => {
    const { flow, settings } = createFlow()
    ;(settings.current as { contextAwareWriting: boolean }).contextAwareWriting = true
    await flow.run(RUN)

    expect(mocks.requestTranslation.mock.calls[0][0]).toMatchObject({
      textContext: { source: 'uia', textBefore: 'before secret', selectedText: '', textAfter: 'after secret' },
    })
  })

  it('shows the card for a read-only selection without pasting', async () => {
    mocks.getRecordingContext.mockResolvedValue(capture(textContext({ selectionReadOnly: true })))
    const { flow, paste, overlay, ports } = createFlow()
    await flow.run(RUN)

    expect(overlay.showTranslation).toHaveBeenCalledWith(RUN, 'secret original', 'secret translation')
    expect(paste.pasteText).not.toHaveBeenCalled()
    expect(ports.settleRun.mock.calls).toEqual([[RUN, { keepOverlay: true }]])
  })

  it.each([
    { name: 'the target is not editable', probe: { ...PROBE, editable: false }, ok: true },
    { name: 'the paste fails', probe: PROBE, ok: false },
  ])('shows the card when $name', async ({ probe, ok }) => {
    mocks.getRecordingContext.mockResolvedValue(capture(textContext(), probe))
    const { flow, paste, overlay, ports } = createFlow()
    paste.pasteText.mockResolvedValue({ ok, reason: 'send_failed' })
    await flow.run(RUN)

    expect(overlay.showTranslation).toHaveBeenCalledWith(RUN, 'secret original', 'secret translation')
    expect(ports.settleRun.mock.calls).toEqual([[RUN, { keepOverlay: true }]])
  })

  it.each([
    { name: 'there is no app context', answer: { appContext: null, probe: PROBE } },
    { name: 'there is no text context', answer: capture(null) },
    { name: 'there is only a caret', answer: capture(textContext({ selectedText: '' })) },
    { name: 'the selection is blank', answer: capture(textContext({ selectedText: ' \n' })) },
  ])('says nothing is selected when $name', async ({ answer }) => {
    mocks.getRecordingContext.mockResolvedValue(answer)
    const { flow, overlay, ports } = createFlow()
    await flow.run(RUN)

    expect(overlay.showTranslateNotice).toHaveBeenCalledWith('no_selection')
    expect(mocks.requestTranslation).not.toHaveBeenCalled()
    expect(ports.settleRun.mock.calls).toEqual([[RUN, { keepOverlay: true }]])
  })

  it('treats a rejected capture as no selection without logging its message', async () => {
    mocks.getRecordingContext.mockRejectedValue(new Error('secret window title'))
    const { flow, overlay } = createFlow()
    await flow.run(RUN)

    expect(overlay.showTranslateNotice).toHaveBeenCalledWith('no_selection')
    expect(JSON.stringify(mocks.addRuntimeEvent.mock.calls)).not.toContain('secret')
  })

  it.each([
    { name: 'the native capture truncated it', context: textContext({ selectedText: '', selectionTruncated: true }) },
    { name: 'it is over the limit', context: textContext({ selectedText: 'x'.repeat(6001) }) },
  ])('refuses a selection when $name', async ({ context }) => {
    mocks.getRecordingContext.mockResolvedValue(capture(context))
    const { flow, overlay, history } = createFlow()
    await flow.run(RUN)

    expect(overlay.showTranslateNotice).toHaveBeenCalledWith('selection_too_long')
    expect(mocks.requestTranslation).not.toHaveBeenCalled()
    expect(history.write).not.toHaveBeenCalled()
  })

  it.each(['timeout', 'provider_error', 'empty_result', 'incomplete_profile'] as const)(
    'leaves the selection when AI fails with %s',
    async (reason) => {
      mocks.requestTranslation.mockResolvedValue({ kind: 'failed', reason })
      const { flow, overlay, paste, ports, history } = createFlow()
      await flow.run(RUN)

      expect(overlay.showAiCleanupFailed).toHaveBeenCalledWith(reason, 'original_selection')
      expect(paste.pasteText).not.toHaveBeenCalled()
      expect(history.write).not.toHaveBeenCalled()
      expect(ports.settleRun.mock.calls).toEqual([[RUN, { keepOverlay: true }]])
    },
  )

  it('stops when the run is canceled during the capture', async () => {
    const { flow, overlay, ports, state } = createFlow()
    mocks.getRecordingContext.mockImplementation(async () => {
      state.current = false
      return capture(null)
    })
    await flow.run(RUN)

    expect(mocks.requestTranslation).not.toHaveBeenCalled()
    expect(overlay.showTranslateNotice).not.toHaveBeenCalled()
    expect(ports.settleRun).not.toHaveBeenCalled()
  })

  it('stops when the run is canceled during the request', async () => {
    const { flow, overlay, paste, ports, state } = createFlow()
    mocks.requestTranslation.mockImplementation(async () => {
      state.current = false
      return { kind: 'translation', text: 'late' }
    })
    await flow.run(RUN)

    expect(paste.pasteText).not.toHaveBeenCalled()
    expect(overlay.showTranslation).not.toHaveBeenCalled()
    expect(ports.settleRun).not.toHaveBeenCalled()
  })

  it('applies the text replacements to the translation', async () => {
    mocks.applyTextTransforms.mockResolvedValue('replaced')
    const { flow, paste } = createFlow()
    await flow.run(RUN)

    expect(paste.pasteText).toHaveBeenCalledWith('  replaced\r\n', PROBE, expect.any(Boolean))
  })

  it('keeps the translation when the replacements fail', async () => {
    mocks.applyTextTransforms.mockRejectedValue(new Error('secret rule'))
    const { flow, paste } = createFlow()
    await flow.run(RUN)

    expect(paste.pasteText).toHaveBeenCalledWith('  secret translation\r\n', PROBE, expect.any(Boolean))
    expect(JSON.stringify(mocks.addRuntimeEvent.mock.calls)).not.toContain('secret')
  })

  it('treats a translation the replacements emptied as an empty result', async () => {
    mocks.applyTextTransforms.mockResolvedValue('  ')
    const { flow, overlay, paste, history } = createFlow()
    await flow.run(RUN)

    expect(overlay.showAiCleanupFailed).toHaveBeenCalledWith('empty_result', 'original_selection')
    expect(paste.pasteText).not.toHaveBeenCalled()
    expect(history.write).not.toHaveBeenCalled()
  })

  it('writes the translation as inserted to History, with the original and the window', async () => {
    const { flow, history, records } = createFlow()
    await flow.run(RUN)

    expect(history.write).toHaveBeenCalledWith(expect.objectContaining({
      runId: RUN, mode: 'revocable', audioChunks: [],
    }))
    expect(records).toEqual([{
      intent: 'translate',
      asrText: 'secret original',
      llmText: 'secret translation',
      asrMs: 0,
      llmMs: 420,
      durationSec: 0,
      charCount: 'secret translation'.length,
      ...WINDOW,
      aiProvider: 'openai',
      aiModel: 'gpt',
      aiSource: 'custom',
      aiStatus: 'applied',
    }])
    expect(JSON.stringify(mocks.addRuntimeEvent.mock.calls)).not.toContain('secret')
  })

  it('writes a read-only translation to History', async () => {
    mocks.getRecordingContext.mockResolvedValue(capture(textContext({ selectionReadOnly: true })))
    const { flow, records } = createFlow()
    await flow.run(RUN)

    expect(records).toMatchObject([{ intent: 'translate', llmText: 'secret translation' }])
  })

  it('writes to History before it pastes', async () => {
    const { flow, history, paste } = createFlow()
    await flow.run(RUN)

    expect(history.write.mock.invocationCallOrder[0]).toBeLessThan(paste.pasteText.mock.invocationCallOrder[0])
  })

  it.each(['disabled', 'failed'] as const)('still pastes when the History write is %s', async (status) => {
    const { flow, history, paste } = createFlow()
    history.write.mockResolvedValue({ status })
    await flow.run(RUN)

    expect(history.write).toHaveBeenCalledTimes(1)
    expect(paste.pasteText).toHaveBeenCalledTimes(1)
  })

  it.each([{ readOnly: false }, { readOnly: true }])(
    'neither pastes nor shows a card when canceled during the History write (read-only: $readOnly)',
    async ({ readOnly }) => {
      mocks.getRecordingContext.mockResolvedValue(capture(textContext({ selectionReadOnly: readOnly })))
      const { flow, history, paste, overlay, ports, state } = createFlow()
      history.write.mockImplementation(async () => {
        state.current = false
        return { status: 'stale' }
      })
      await flow.run(RUN)

      expect(history.write).toHaveBeenCalledTimes(1)
      expect(paste.pasteText).not.toHaveBeenCalled()
      expect(overlay.showTranslation).not.toHaveBeenCalled()
      expect(ports.settleRun).not.toHaveBeenCalled()
    },
  )
})

describe('SelectionTranslation in an editor that hides its selection', () => {
  const copied = (overrides: Partial<CapturedTextContext> = {}) =>
    textContext({ source: 'editor_copy', textBefore: '', textAfter: '', ...overrides })

  it.each([
    { name: 'the capture found no selection', context: textContext({ selectedText: '' }) },
    { name: 'the capture found a blank selection', context: textContext({ selectedText: ' \n' }) },
    { name: 'the capture found no text at all', context: null },
  ])('translates the copied selection when $name', async ({ context }) => {
    mocks.getRecordingContext.mockResolvedValue(capture(context))
    mocks.copyEditorSelection.mockResolvedValue(copied({ selectedText: 'secret copied' }))
    const { flow, paste } = createFlow()
    await flow.run(RUN)

    expect(mocks.copyEditorSelection.mock.calls).toEqual([[PROBE.hwnd]])
    expect(mocks.requestTranslation.mock.calls[0][0]).toMatchObject({ text: 'secret copied' })
    expect(paste.pasteText).toHaveBeenCalledWith('secret translation', PROBE, expect.any(Boolean))
    expect(JSON.stringify(mocks.addRuntimeEvent.mock.calls)).not.toContain('secret')
  })

  it.each([
    { name: 'there is a selection', context: textContext() },
    { name: 'the native capture truncated it', context: textContext({ selectedText: '', selectionTruncated: true }) },
    { name: 'it is over the limit', context: textContext({ selectedText: 'x'.repeat(6001) }) },
  ])('does not copy when $name', async ({ context }) => {
    mocks.getRecordingContext.mockResolvedValue(capture(context))
    const { flow } = createFlow()
    await flow.run(RUN)

    expect(mocks.copyEditorSelection).not.toHaveBeenCalled()
  })

  it('does not copy without a window handle', async () => {
    mocks.getRecordingContext.mockResolvedValue(capture(null, { ...PROBE, hwnd: '' }))
    const { flow, overlay } = createFlow()
    await flow.run(RUN)

    expect(mocks.copyEditorSelection).not.toHaveBeenCalled()
    expect(overlay.showTranslateNotice).toHaveBeenCalledWith('no_selection')
  })

  it('says nothing is selected when the copy gives nothing', async () => {
    mocks.getRecordingContext.mockResolvedValue(capture(null))
    const { flow, overlay } = createFlow()
    await flow.run(RUN)

    expect(mocks.copyEditorSelection).toHaveBeenCalledTimes(1)
    expect(overlay.showTranslateNotice).toHaveBeenCalledWith('no_selection')
    expect(mocks.requestTranslation).not.toHaveBeenCalled()
  })

  it('says the copied selection is too long', async () => {
    mocks.getRecordingContext.mockResolvedValue(capture(null))
    mocks.copyEditorSelection.mockResolvedValue(copied({ selectedText: '', selectionTruncated: true }))
    const { flow, overlay } = createFlow()
    await flow.run(RUN)

    expect(overlay.showTranslateNotice).toHaveBeenCalledWith('selection_too_long')
    expect(mocks.requestTranslation).not.toHaveBeenCalled()
  })

  it('shows the card for a copied selection that cannot be replaced', async () => {
    mocks.getRecordingContext.mockResolvedValue(capture(null))
    mocks.copyEditorSelection.mockResolvedValue(copied({ selectionReadOnly: true }))
    const { flow, paste, overlay } = createFlow()
    await flow.run(RUN)

    expect(overlay.showTranslation).toHaveBeenCalledWith(RUN, 'secret original', 'secret translation')
    expect(paste.pasteText).not.toHaveBeenCalled()
  })

  it('sends no keys when the run is canceled during the capture', async () => {
    const { flow, state } = createFlow()
    mocks.getRecordingContext.mockImplementation(async () => {
      state.current = false
      return capture(null)
    })
    await flow.run(RUN)

    expect(mocks.copyEditorSelection).not.toHaveBeenCalled()
  })

  it('does nothing more when the run is canceled during the copy', async () => {
    mocks.getRecordingContext.mockResolvedValue(capture(null))
    const { flow, overlay, ports, state } = createFlow()
    mocks.copyEditorSelection.mockImplementation(async () => {
      state.current = false
      return copied()
    })
    await flow.run(RUN)

    expect(mocks.copyEditorSelection).toHaveBeenCalledTimes(1)
    expect(mocks.requestTranslation).not.toHaveBeenCalled()
    expect(overlay.showTranslateNotice).not.toHaveBeenCalled()
    expect(ports.settleRun).not.toHaveBeenCalled()
  })

  it('treats a rejected copy as no selection without logging its message', async () => {
    mocks.getRecordingContext.mockResolvedValue(capture(null))
    mocks.copyEditorSelection.mockRejectedValue(new Error('secret editor text'))
    const { flow, overlay } = createFlow()
    await flow.run(RUN)

    expect(mocks.copyEditorSelection).toHaveBeenCalledTimes(1)
    expect(overlay.showTranslateNotice).toHaveBeenCalledWith('no_selection')
    expect(JSON.stringify(mocks.addRuntimeEvent.mock.calls)).not.toContain('secret')
  })
})
