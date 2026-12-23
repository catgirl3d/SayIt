import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FinalResult } from '@/services/transcription'
import { DEEPGRAM_KEYTERM_LIMIT } from '@/services/transcription/types'
import type { UserStats } from '@/services/personalization/types'
import type { PasteResult, ProbeResult } from '../PasteService'
import type { RunHistoryFields, WriteRunHistoryResult } from '../runHistoryWriter'
import type { RunSnapshot } from '../runContext'
import type { ResultDeliveryOptions, ResultDeliveryPorts } from '../resultDelivery'

const harness = vi.hoisted(() => ({
  getSetting: vi.fn(),
  applyTextTransforms: vi.fn(),
  addRuntimeEvent: vi.fn(),
  recordUsage: vi.fn(),
  getUserStats: vi.fn(),
  emit: vi.fn(),
  noticeState: { serverLlm: null as boolean | null, dismissed: null as boolean | null },
}))

vi.mock('../../transcription/serverAiNotice', () => ({
  getServerAiNoticeState: () => harness.noticeState,
}))

vi.mock('@/services/store', () => ({
  getActivePresetId: vi.fn(),
  getPromptPresets: vi.fn(),
  getSetting: (...args: unknown[]) => harness.getSetting(...args),
  recordUsage: (...args: unknown[]) => harness.recordUsage(...args),
  setSetting: vi.fn(),
}))
vi.mock('@/services/textPostProcess', () => ({
  applyTextTransforms: (...args: unknown[]) => harness.applyTextTransforms(...args),
}))
vi.mock('@/services/debugLog', () => ({
  addRuntimeEvent: (...args: unknown[]) => harness.addRuntimeEvent(...args),
}))
vi.mock('@/services/personalization/store', () => ({
  getAppPromptRules: vi.fn(),
  getUserStats: (...args: unknown[]) => harness.getUserStats(...args),
}))
vi.mock('@/services/bridge', () => ({
  deleteAudioFile: vi.fn(),
  emit: (...args: unknown[]) => harness.emit(...args),
  hideOverlay: vi.fn(),
  presentOverlay: vi.fn(),
  updateOverlay: vi.fn(),
}))

import { t } from '@/i18n'
import { OverlayService } from '../OverlayService'
import { RecorderSettings } from '../recorderSettings'
import { ResultDelivery } from '../resultDelivery'
import { RunHistoryWriter } from '../runHistoryWriter'
import { flushMicrotasks } from '@/services/__tests__/flushMicrotasks'

const EDITABLE: ProbeResult = {
  editable: true,
  hwnd: '0x1',
  process: 'Editor',
  detail: 'editable',
}

const PROFILE: UserStats = {
  totalWords: 0,
  totalSessions: 0,
  domainWords: {},
  appUsageCount: {},
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function makeResult(overrides: Partial<FinalResult> = {}): FinalResult {
  return {
    asrText: 'hello',
    llmText: 'hello',
    asrMs: 10,
    llmMs: 0,
    durationSec: 2,
    ...overrides,
  }
}

function makeRun(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    runId: 51,
    intent: 'dictate',
    workMode: 'cloud_api',
    audioDurationSec: 1.5,
    wallTimeSec: 2,
    promptResolution: null,
    appContext: null,
    audioChunks: [],
    probeResult: EDITABLE,
    probeReady: Promise.resolve(null),
    ...overrides,
  }
}

function makeOptions(overrides: Partial<ResultDeliveryOptions> = {}): ResultDeliveryOptions {
  return {
    late: false,
    suppressInsertion: false,
    asrWarning: null,
    ...overrides,
  }
}

function makeAppContext(
  selectedText: string,
  selectionReadOnly?: boolean,
): NonNullable<RunSnapshot['appContext']> {
  return {
    textContext: {
      source: 'uia',
      textBefore: '',
      selectedText,
      textAfter: '',
      selectionTruncated: false,
      ...(selectionReadOnly === undefined ? {} : { selectionReadOnly }),
    },
  }
}

function createDeliveryFixture() {
  const overlay = new OverlayService(() => 0)
  const showFailureCard = vi.spyOn(overlay, 'showFailureCard').mockImplementation(() => {})
  const showFallback = vi.spyOn(overlay, 'showFallback').mockImplementation(() => {})
  const showNoSpeech = vi.spyOn(overlay, 'showNoSpeech').mockImplementation(() => {})
  const showAsrWarning = vi.spyOn(overlay, 'showAsrWarning').mockImplementation(() => {})
  const showAiCleanupFailed = vi.spyOn(overlay, 'showAiCleanupFailed').mockImplementation(() => {})
  const showServerAiUnavailable = vi
    .spyOn(overlay, 'showServerAiUnavailable')
    .mockImplementation(() => {})
  const showSelectionResult = vi.spyOn(overlay, 'showSelectionResult').mockImplementation(() => {})
  const showSelectionUnchanged = vi.spyOn(overlay, 'showSelectionUnchanged').mockImplementation(() => {})
  vi.spyOn(overlay, 'updateFailureRecovery').mockImplementation(() => {})
  const disableEscapeAction = vi.spyOn(overlay, 'disableEscapeAction').mockResolvedValue(undefined)

  const history = new RunHistoryWriter(() => true)
  const write = vi.spyOn(history, 'write').mockResolvedValue({
    status: 'written',
    recordId: 'rec-1',
    audioFilePath: 'history/audio.wav',
  })
  const discard = vi.spyOn(history, 'discard').mockResolvedValue(undefined)

  const settings = new RecorderSettings()
  const pasteText = vi.fn(async (): Promise<PasteResult> => ({
    ok: true,
    strategy: 'send_input',
  }))
  const paste = { getProbeResult: async (): Promise<ProbeResult> => EDITABLE, pasteText }

  const isRunCurrent = vi.fn((_runId: number) => true)
  const settleRun = vi.fn()
  const askBegin = vi.fn()
  const ports: ResultDeliveryPorts = {
    isRunCurrent,
    settleRun,
    closeCancelWindow: () => {},
    waitForModifierRelease: async () => {},
  }
  const delivery = new ResultDelivery({ overlay, paste, history, settings, ask: { begin: askBegin } }, ports)

  return {
    delivery,
    showFailureCard,
    showFallback,
    showNoSpeech,
    askBegin,
    showAsrWarning,
    showAiCleanupFailed,
    showServerAiUnavailable,
    showSelectionResult,
    showSelectionUnchanged,
    disableEscapeAction,
    write,
    discard,
    pasteText,
    isRunCurrent,
    settleRun,
  }
}

beforeEach(() => {
  harness.getSetting.mockReset().mockImplementation(async (key: string, fallback?: unknown) => (
    key === 'historyEnabled' ? true : fallback
  ))
  harness.applyTextTransforms.mockReset().mockImplementation(async (text: string) => text)
  harness.addRuntimeEvent.mockReset()
  harness.recordUsage.mockReset().mockResolvedValue(undefined)
  harness.getUserStats.mockReset().mockResolvedValue(PROFILE)
  harness.emit.mockReset().mockResolvedValue(undefined)
  harness.noticeState = { serverLlm: null, dismissed: null }
})

describe('ResultDelivery', () => {
  it('does nothing when the run is already stale', async () => {
    const fixture = createDeliveryFixture()
    fixture.isRunCurrent.mockReturnValue(false)

    await fixture.delivery.deliver(makeResult(), makeRun(), makeOptions())

    expect(fixture.isRunCurrent).toHaveBeenCalledWith(51)
    expect(harness.applyTextTransforms).not.toHaveBeenCalled()
    expect(harness.addRuntimeEvent).not.toHaveBeenCalled()
    expect(fixture.write).not.toHaveBeenCalled()
    expect(fixture.pasteText).not.toHaveBeenCalled()
    expect(fixture.settleRun).not.toHaveBeenCalled()
    expect(harness.recordUsage).not.toHaveBeenCalled()
  })

  it('does not show a card, log a final or write History when the run ends during transforms', async () => {
    const fixture = createDeliveryFixture()
    let current = true
    fixture.isRunCurrent.mockImplementation(() => current)
    harness.applyTextTransforms.mockImplementation(async () => {
      current = false
      return ''
    })

    await fixture.delivery.deliver(makeResult(), makeRun(), makeOptions())

    expect(harness.applyTextTransforms).toHaveBeenCalledWith('hello', { rawAsr: true })
    expect(fixture.showFailureCard).not.toHaveBeenCalled()
    expect(harness.addRuntimeEvent).not.toHaveBeenCalledWith(
      'info',
      'recorder',
      'Final result received',
      expect.anything(),
    )
    expect(fixture.write).not.toHaveBeenCalled()
  })

  it('settles nothing when transforms throw after the run ended', async () => {
    const fixture = createDeliveryFixture()
    let current = true
    fixture.isRunCurrent.mockImplementation(() => current)
    harness.applyTextTransforms.mockImplementation(async () => {
      current = false
      throw new Error('transform failed')
    })

    await fixture.delivery.deliver(makeResult(), makeRun(), makeOptions())

    expect(harness.applyTextTransforms).toHaveBeenCalledTimes(1)
    expect(harness.addRuntimeEvent).not.toHaveBeenCalledWith(
      'warn',
      'recorder',
      'Text post-processing failed',
      expect.anything(),
    )
    expect(fixture.showFallback).not.toHaveBeenCalled()
    expect(fixture.settleRun).not.toHaveBeenCalled()
  })

  it('discards a written History record when the run ends before insertion', async () => {
    const fixture = createDeliveryFixture()
    let current = true
    fixture.isRunCurrent.mockImplementation(() => current)
    fixture.write.mockImplementation(async () => {
      current = false
      return { status: 'written', recordId: 'rec-1', audioFilePath: 'history/audio.wav' }
    })

    await fixture.delivery.deliver(makeResult(), makeRun(), makeOptions())

    expect(fixture.write).toHaveBeenCalledTimes(1)
    expect(fixture.discard).toHaveBeenCalledWith({
      recordId: 'rec-1',
      audioFilePath: 'history/audio.wav',
    })
    expect(fixture.pasteText).not.toHaveBeenCalled()
    expect(fixture.settleRun).not.toHaveBeenCalled()
  })

  it.each<{
    name: string
    readHistorySetting: () => Promise<boolean>
  }>([
    { name: 'successful', readHistorySetting: async () => true },
    {
      name: 'failed',
      readHistorySetting: async () => {
        throw new Error('settings unavailable')
      },
    },
  ])('discards a suppressed late final when the run ends during a $name history read', async ({
    readHistorySetting,
  }) => {
    const fixture = createDeliveryFixture()
    let current = true
    fixture.isRunCurrent.mockImplementation(() => current)
    harness.getSetting.mockImplementation(async (key: string, fallback?: unknown) => {
      if (key !== 'historyEnabled') return fallback
      current = false
      return readHistorySetting()
    })

    await fixture.delivery.deliver(
      makeResult(),
      makeRun(),
      makeOptions({ late: true, suppressInsertion: true }),
    )

    expect(harness.getSetting).toHaveBeenCalledWith('historyEnabled')
    expect(harness.applyTextTransforms).not.toHaveBeenCalled()
    expect(harness.addRuntimeEvent).not.toHaveBeenCalledWith(
      'warn',
      'recorder',
      'History setting unavailable; discarded late result',
      expect.anything(),
    )
    expect(fixture.settleRun).not.toHaveBeenCalled()
  })

  it('records positive audio and ASR durations in History', async () => {
    const fixture = createDeliveryFixture()
    let record: RunHistoryFields | undefined
    fixture.write.mockImplementation(async (options) => {
      record = await options.buildRecord()
      return { status: 'written', recordId: 'rec-1' }
    })

    await fixture.delivery.deliver(
      makeResult({ durationSec: 2 }),
      makeRun({ audioDurationSec: 1.5 }),
      makeOptions(),
    )

    expect(fixture.write).toHaveBeenCalledTimes(1)
    if (!record) throw new Error('expected a History record')
    expect(record.audioDurationSec).toBe(1.5)
    expect(record.asrDurationSec).toBe(2)
  })

  it('omits zero audio and ASR durations from History', async () => {
    const fixture = createDeliveryFixture()
    let record: RunHistoryFields | undefined
    fixture.write.mockImplementation(async (options) => {
      record = await options.buildRecord()
      return { status: 'written', recordId: 'rec-1' }
    })

    await fixture.delivery.deliver(
      makeResult({ durationSec: 0 }),
      makeRun({ audioDurationSec: 0 }),
      makeOptions(),
    )

    expect(fixture.write).toHaveBeenCalledTimes(1)
    if (!record) throw new Error('expected a History record')
    expect(record.audioDurationSec).toBeUndefined()
    expect(record.asrDurationSec).toBeUndefined()
  })

  it('does not settle or show a card when insertion becomes stale', async () => {
    const fixture = createDeliveryFixture()
    let current = true
    fixture.isRunCurrent.mockImplementation(() => current)
    fixture.pasteText.mockImplementation(async () => {
      current = false
      return { ok: true, strategy: 'send_input' }
    })

    // Both notices of an inserted text are due, so a missed stale check would show them.
    await fixture.delivery.deliver(
      makeResult({ aiSource: 'custom', aiStatus: 'failed', aiFailureReason: 'timeout' }),
      makeRun(),
      makeOptions({ asrWarning: DEEPGRAM_KEYTERM_LIMIT }),
    )

    expect(harness.recordUsage).toHaveBeenCalledTimes(1)
    expect(fixture.pasteText).toHaveBeenCalledTimes(1)
    expect(fixture.settleRun).not.toHaveBeenCalled()
    expect(fixture.showFallback).not.toHaveBeenCalled()
    expect(fixture.showFailureCard).not.toHaveBeenCalled()
    expect(fixture.showAsrWarning).not.toHaveBeenCalled()
    expect(fixture.showAiCleanupFailed).not.toHaveBeenCalled()
  })

  it('does not log or settle when insertion throws after the run ended', async () => {
    const fixture = createDeliveryFixture()
    let current = true
    fixture.isRunCurrent.mockImplementation(() => current)
    fixture.disableEscapeAction.mockImplementation(async () => {
      current = false
      throw new Error('escape unavailable')
    })

    await fixture.delivery.deliver(makeResult(), makeRun(), makeOptions())

    expect(harness.recordUsage).toHaveBeenCalledTimes(1)
    expect(fixture.disableEscapeAction).toHaveBeenCalledTimes(1)
    expect(harness.addRuntimeEvent).not.toHaveBeenCalledWith(
      'error',
      'recorder',
      'Text insertion threw; showing fallback card',
      expect.anything(),
    )
    expect(fixture.showFallback).not.toHaveBeenCalled()
    expect(fixture.settleRun).not.toHaveBeenCalled()
  })

  it.each([
    { late: false, source: 'processing' },
    { late: true, source: 'late_after_timeout' },
  ])('logs Final result received with the $source source', async ({ late, source }) => {
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(makeResult(), makeRun(), makeOptions({ late }))

    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Final result received',
      expect.objectContaining({ source }),
    )
  })

  it('logs the fallback reason and late flag when insertion fails', async () => {
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(
      makeResult(),
      makeRun({ probeResult: { ...EDITABLE, editable: false } }),
      makeOptions({ late: true }),
    )

    expect(fixture.showFallback).toHaveBeenCalledWith('hello', 'not_editable', 51, undefined)
    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Showing fallback card',
      expect.objectContaining({ reason: 'not_editable', late: true }),
    )
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: true })
  })

  it('stays pending until the insertion finishes, with usage already recorded', async () => {
    const fixture = createDeliveryFixture()
    const gate = deferred<void>()
    fixture.pasteText.mockImplementation(async () => {
      await gate.promise
      return { ok: true, strategy: 'send_input' }
    })
    let settled = false

    const pending = fixture.delivery.deliver(makeResult(), makeRun(), makeOptions())
    void pending.then(() => { settled = true })
    await flushMicrotasks()
    expect(fixture.pasteText).toHaveBeenCalledTimes(1)
    expect(harness.recordUsage).toHaveBeenCalledTimes(1)
    expect(settled).toBe(false)
    expect(fixture.settleRun).not.toHaveBeenCalled()

    gate.resolve()
    await pending
    await Promise.resolve()
    expect(settled).toBe(true)
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: false })
  })

  it('passes the run\'s pending full probe to the insertion: an undecided probe waits for it', async () => {
    const fixture = createDeliveryFixture()
    const full = deferred<ProbeResult | null>()
    const fullProbe: ProbeResult = { ...EDITABLE, hwnd: '0x2', decisive: false }

    const pending = fixture.delivery.deliver(
      makeResult(),
      makeRun({ probeResult: { ...EDITABLE, decisive: false }, probeReady: full.promise }),
      makeOptions(),
    )
    await flushMicrotasks()
    expect(fixture.pasteText).not.toHaveBeenCalled()

    full.resolve(fullProbe)
    await pending

    expect(fixture.pasteText).toHaveBeenCalledWith('hello', fullProbe, expect.anything())
  })

  it('pastes a decisive probe without waiting for the pending full probe', async () => {
    const fixture = createDeliveryFixture()
    const decisive: ProbeResult = { ...EDITABLE, decisive: true }

    await fixture.delivery.deliver(
      makeResult(),
      makeRun({ probeResult: decisive, probeReady: new Promise<ProbeResult | null>(() => {}) }),
      makeOptions(),
    )

    expect(fixture.pasteText).toHaveBeenCalledWith('hello', decisive, expect.anything())
  })
})

describe('ResultDelivery selection runs that cannot insert', () => {
  const readOnlyProbe: ProbeResult = { ...EDITABLE, editable: false }
  const selectionRun = (overrides: Partial<RunSnapshot> = {}) => makeRun({
    probeResult: readOnlyProbe,
    appContext: makeAppContext('original selection'),
    ...overrides,
  })

  it('shows a selection result card when a selected-text edit cannot be inserted', async () => {
    const fixture = createDeliveryFixture()
    const result = makeResult({ asrText: 'translate', llmText: 'Переклад', contextApplied: true })

    await fixture.delivery.deliver(result, selectionRun(), makeOptions())

    expect(fixture.pasteText).not.toHaveBeenCalled()
    expect(fixture.showFallback).not.toHaveBeenCalled()
    expect(fixture.showSelectionResult).toHaveBeenCalledWith(51, 'translate', 'Переклад')
    expect(fixture.showAsrWarning).not.toHaveBeenCalled()
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: true })
    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Showing selection result card',
      expect.objectContaining({
        runId: 51,
        reason: 'not_editable',
        textLen: 'Переклад'.length,
        late: false,
      }),
    )
    const logged = harness.addRuntimeEvent.mock.calls.find(
      ([, , message]) => message === 'Showing selection result card',
    )
    expect(JSON.stringify(logged?.[3])).not.toContain('Переклад')
  })

  it('shows the custom AI failure notice instead of a card when the command was not applied', async () => {
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(
      makeResult({
        asrText: 'translate',
        aiSource: 'custom',
        aiStatus: 'failed',
        aiFailureReason: 'timeout',
        contextApplied: false,
      }),
      selectionRun(),
      makeOptions(),
    )

    expect(fixture.pasteText).not.toHaveBeenCalled()
    expect(fixture.showFallback).not.toHaveBeenCalled()
    expect(fixture.showSelectionResult).not.toHaveBeenCalled()
    expect(fixture.showSelectionUnchanged).not.toHaveBeenCalled()
    expect(fixture.showAiCleanupFailed).toHaveBeenCalledWith('timeout', 'original_selection', undefined)
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: true })
  })

  it('shows the general notice when a failed selection command has no other notice due', async () => {
    harness.noticeState = { serverLlm: false, dismissed: true }
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(
      makeResult({ aiSource: 'server', aiStatus: 'unavailable', contextApplied: false }),
      selectionRun({ providerAiExpected: false }),
      makeOptions(),
    )

    expect(fixture.pasteText).not.toHaveBeenCalled()
    expect(fixture.showFallback).not.toHaveBeenCalled()
    expect(fixture.showSelectionResult).not.toHaveBeenCalled()
    expect(fixture.showServerAiUnavailable).not.toHaveBeenCalled()
    expect(fixture.showAsrWarning).not.toHaveBeenCalled()
    expect(fixture.showSelectionUnchanged).toHaveBeenCalledWith(undefined)
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: true })
  })

  it('passes the dictionary warning label to the general selection notice', async () => {
    harness.noticeState = { serverLlm: false, dismissed: true }
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(
      makeResult({ aiSource: 'server', aiStatus: 'unavailable', contextApplied: false }),
      selectionRun({ providerAiExpected: false }),
      makeOptions({ asrWarning: DEEPGRAM_KEYTERM_LIMIT }),
    )

    expect(fixture.showSelectionUnchanged).toHaveBeenCalledWith(t('asr.deepgramKeytermLimitToast'))
    expect(fixture.showAsrWarning).not.toHaveBeenCalled()
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: true })
  })

  it('uses the once-per-launch server notice for a failed selection, then the general notice', async () => {
    harness.noticeState = { serverLlm: false, dismissed: false }
    const fixture = createDeliveryFixture()
    const result = makeResult({ aiSource: 'server', aiStatus: 'unavailable', contextApplied: false })
    const run = selectionRun({ providerAiExpected: false })

    await fixture.delivery.deliver(
      result,
      run,
      makeOptions({ asrWarning: DEEPGRAM_KEYTERM_LIMIT }),
    )

    expect(fixture.showServerAiUnavailable)
      .toHaveBeenCalledWith('original_selection', t('asr.deepgramKeytermLimitToast'))
    expect(fixture.showAsrWarning).not.toHaveBeenCalled()
    expect(fixture.showSelectionUnchanged).not.toHaveBeenCalled()
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: true })

    await fixture.delivery.deliver(result, { ...run, runId: 52 }, makeOptions())

    expect(fixture.showServerAiUnavailable).toHaveBeenCalledTimes(1)
    expect(fixture.showSelectionUnchanged).toHaveBeenCalledWith(undefined)
    expect(fixture.settleRun).toHaveBeenLastCalledWith(52, { keepOverlay: true })
  })

  it('shows the answer card without pasting for a read-only selection', async () => {
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(
      makeResult({ asrText: 'translate', llmText: 'Переклад', contextApplied: true }),
      makeRun({
        probeResult: EDITABLE,
        appContext: makeAppContext('original selection', true),
      }),
      makeOptions(),
    )

    expect(fixture.pasteText).not.toHaveBeenCalled()
    expect(fixture.showFallback).not.toHaveBeenCalled()
    expect(fixture.showSelectionResult).toHaveBeenCalledWith(51, 'translate', 'Переклад')
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: true })
    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Showing selection result card',
      expect.objectContaining({ runId: 51, reason: 'selection_read_only', late: false }),
    )
  })

  it('shows a notice without pasting when a read-only selection command was not applied', async () => {
    harness.noticeState = { serverLlm: false, dismissed: true }
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(
      makeResult({ aiSource: 'server', aiStatus: 'unavailable', contextApplied: false }),
      makeRun({
        providerAiExpected: false,
        probeResult: EDITABLE,
        appContext: makeAppContext('original selection', true),
      }),
      makeOptions(),
    )

    expect(fixture.pasteText).not.toHaveBeenCalled()
    expect(fixture.showFallback).not.toHaveBeenCalled()
    expect(fixture.showSelectionResult).not.toHaveBeenCalled()
    expect(fixture.showSelectionUnchanged).toHaveBeenCalledWith(undefined)
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: true })
  })

  it('keeps the dictated text on the transcript card instead of pasting over a too long selection', async () => {
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(
      makeResult({ asrText: 'translate', llmText: 'Translate.' }),
      makeRun({ probeResult: EDITABLE, appContext: { selectionTooLong: true } }),
      makeOptions(),
    )

    expect(fixture.pasteText).not.toHaveBeenCalled()
    expect(fixture.showSelectionResult).not.toHaveBeenCalled()
    expect(fixture.showSelectionUnchanged).not.toHaveBeenCalled()
    expect(fixture.showFallback).toHaveBeenCalledWith('Translate.', 'selection_too_long', 51, undefined)
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: true })
  })

  it('pastes a writable selection as before', async () => {
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(
      makeResult({ asrText: 'translate', llmText: 'Переклад', contextApplied: true }),
      makeRun({
        probeResult: EDITABLE,
        appContext: makeAppContext('original selection'),
      }),
      makeOptions(),
    )

    expect(fixture.pasteText).toHaveBeenCalledWith('Переклад', EDITABLE, expect.any(Boolean))
    expect(fixture.showSelectionResult).not.toHaveBeenCalled()
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: false })
  })
})

describe('ResultDelivery for Ask AI', () => {
  it('shows the pending answer, settles immediately and writes ask History without preset metadata', async () => {
    const fixture = createDeliveryFixture()
    let record: RunHistoryFields | undefined
    fixture.write.mockImplementation(async (options) => {
      record = await options.buildRecord()
      return { status: 'written', recordId: 'rec-1' }
    })
    const appContext = {
      processName: 'Code.exe',
      windowTitle: 'SayIt.ts - Code',
      windowClass: 'Editor',
    }
    const question = 'What is the capital of France?'

    await fixture.delivery.deliver(
      makeResult({ asrText: question, llmText: question, aiSource: 'none', aiStatus: 'skipped' }),
      makeRun({ intent: 'ask', promptResolution: null, appContext }),
      makeOptions(),
    )

    expect(harness.applyTextTransforms).toHaveBeenCalledWith(question, { rawAsr: false })
    expect(fixture.askBegin).toHaveBeenCalledWith(51, question, 'rec-1')
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: true })
    expect(fixture.pasteText).not.toHaveBeenCalled()
    expect(harness.recordUsage).not.toHaveBeenCalled()
    expect(fixture.showAsrWarning).not.toHaveBeenCalled()
    expect(fixture.showAiCleanupFailed).not.toHaveBeenCalled()
    if (!record) throw new Error('expected a History record')
    expect(record).toMatchObject({
      intent: 'ask',
      llmText: question,
      windowTitle: 'SayIt.ts - Code',
      processName: 'Code.exe',
      windowClass: 'Editor',
    })
    expect(record.promptPresetId).toBeUndefined()
    expect(record.promptPresetName).toBeUndefined()
    expect(record.promptRuleId).toBeUndefined()
    expect(record.promptSummary).toBeUndefined()
    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Final result received',
      expect.objectContaining({ intent: 'ask' }),
    )
  })

  it.each<{ result: WriteRunHistoryResult }>([
    { result: { status: 'disabled' } },
    { result: { status: 'failed' } },
  ])('starts the answer request without a record id when the history write is $result.status', async ({ result }) => {
    const fixture = createDeliveryFixture()
    fixture.write.mockResolvedValue(result)

    await fixture.delivery.deliver(
      makeResult({ asrText: 'What is this?', llmText: 'What is this?' }),
      makeRun({ intent: 'ask' }),
      makeOptions(),
    )

    expect(fixture.askBegin).toHaveBeenCalledWith(51, 'What is this?', null)
  })

  it('shows no-speech for an empty ask final without starting an answer request', async () => {
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(
      makeResult({ asrText: '', llmText: '' }),
      makeRun({ intent: 'ask' }),
      makeOptions(),
    )

    expect(fixture.askBegin).not.toHaveBeenCalled()
    expect(fixture.showNoSpeech).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'final_empty', runId: 51 }),
      undefined,
    )
    expect(fixture.pasteText).not.toHaveBeenCalled()
    expect(harness.recordUsage).not.toHaveBeenCalled()
  })

  it('keeps a suppressed late ask final in History only', async () => {
    const fixture = createDeliveryFixture()
    let record: RunHistoryFields | undefined
    fixture.write.mockImplementation(async (options) => {
      record = await options.buildRecord()
      return { status: 'written', recordId: 'rec-1' }
    })

    await fixture.delivery.deliver(
      makeResult({ asrText: 'What is this?', llmText: 'What is this?' }),
      makeRun({ intent: 'ask' }),
      makeOptions({ late: true, suppressInsertion: true }),
    )

    expect(fixture.askBegin).not.toHaveBeenCalled()
    expect(fixture.pasteText).not.toHaveBeenCalled()
    expect(harness.recordUsage).not.toHaveBeenCalled()
    expect(fixture.settleRun).toHaveBeenCalledWith(51)
    expect(fixture.write).toHaveBeenCalledTimes(1)
    expect(record?.intent).toBe('ask')
  })

  it('uses the shared fallback path with the question when transforms fail', async () => {
    const fixture = createDeliveryFixture()
    harness.applyTextTransforms.mockRejectedValue(new Error('transform failed'))

    await fixture.delivery.deliver(
      makeResult({ asrText: 'What is this?', llmText: 'What is this?' }),
      makeRun({ intent: 'ask' }),
      makeOptions(),
    )

    expect(fixture.showFallback).toHaveBeenCalledWith('What is this?', 'text_transform_failed', 51, undefined)
    expect(fixture.askBegin).not.toHaveBeenCalled()
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: true })
  })

  it('keeps the question mark and applies replacements for an ask, while dictation is still stripped', async () => {
    const actual = await vi.importActual<typeof import('@/services/textPostProcess')>('@/services/textPostProcess')
    harness.applyTextTransforms.mockImplementation(actual.applyTextTransforms)
    harness.getSetting.mockImplementation(async (key: string, fallback?: unknown) => {
      if (key === 'textPostProcess') {
        return {
          autoSegment: false,
          normalizeNumbers: false,
          stripTrailingPunctuation: true,
          punctuationToSpace: false,
        }
      }
      if (key === 'textReplacements') return [{ id: 'r1', from: 'colour', to: 'color', enabled: true }]
      return fallback
    })
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(
      makeResult({ asrText: 'What is the colour?', llmText: 'What is the colour?' }),
      makeRun({ intent: 'ask' }),
      makeOptions(),
    )

    expect(fixture.askBegin).toHaveBeenCalledWith(51, 'What is the color?', 'rec-1')
    expect(fixture.pasteText).not.toHaveBeenCalled()

    await fixture.delivery.deliver(
      makeResult({ asrText: 'This is colour.', llmText: 'This is colour.' }),
      makeRun(),
      makeOptions(),
    )

    expect(fixture.pasteText).toHaveBeenCalledWith('This is color', expect.anything(), expect.anything())
  })
})

describe('ResultDelivery server AI unavailable toast', () => {
  const unavailableResult = makeResult({ aiSource: 'server', aiStatus: 'unavailable' })
  const affectedRun = (overrides: Partial<RunSnapshot> = {}) => makeRun({
    providerAiExpected: false,
    ...overrides,
  })

  beforeEach(() => {
    harness.noticeState = { serverLlm: false, dismissed: false }
  })

  it('shows the toast after a successful insertion and keeps the overlay', async () => {
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(unavailableResult, affectedRun(), makeOptions())

    expect(fixture.showServerAiUnavailable).toHaveBeenCalledTimes(1)
    expect(fixture.showServerAiUnavailable).toHaveBeenCalledWith('raw_text', undefined)
    expect(fixture.showAsrWarning).not.toHaveBeenCalled()
    expect(fixture.showAiCleanupFailed).not.toHaveBeenCalled()
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: true })
  })

  it('shows the toast for an inserted late final even if the live server now reports AI', async () => {
    harness.noticeState = { serverLlm: true, dismissed: false }
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(
      unavailableResult,
      affectedRun(),
      makeOptions({ late: true, suppressInsertion: false }),
    )

    expect(fixture.showServerAiUnavailable).toHaveBeenCalledTimes(1)
  })

  it('does not show the toast on a failed insertion and does not consume it', async () => {
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(
      unavailableResult,
      affectedRun({ probeResult: { ...EDITABLE, editable: false } }),
      makeOptions(),
    )

    expect(fixture.showFallback).toHaveBeenCalledTimes(1)
    expect(fixture.showServerAiUnavailable).not.toHaveBeenCalled()

    await fixture.delivery.deliver(
      unavailableResult,
      affectedRun({ runId: 52 }),
      makeOptions(),
    )

    expect(fixture.showServerAiUnavailable).toHaveBeenCalledTimes(1)
  })

  it.each([
    { name: 'custom AI', result: { aiSource: 'custom' as const, aiStatus: 'unavailable' as const } },
    { name: 'no AI source', result: { aiSource: 'none' as const, aiStatus: 'skipped' as const } },
    { name: 'applied server AI', result: { aiSource: 'server' as const, aiStatus: 'applied' as const } },
  ])('does not show the toast for $name', async ({ result }) => {
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(makeResult(result), affectedRun(), makeOptions())

    expect(fixture.showServerAiUnavailable).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'AI was expected', value: true },
    { name: 'AI expectation is unknown', value: undefined },
  ])('does not show the toast when $name', async ({ value }) => {
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(
      unavailableResult,
      makeRun({ providerAiExpected: value }),
      makeOptions(),
    )

    expect(fixture.showServerAiUnavailable).not.toHaveBeenCalled()
  })

  it('shows the toast only once per ResultDelivery instance', async () => {
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(unavailableResult, affectedRun(), makeOptions())
    await fixture.delivery.deliver(unavailableResult, affectedRun({ runId: 52 }), makeOptions())

    expect(fixture.showServerAiUnavailable).toHaveBeenCalledTimes(1)
    expect(fixture.settleRun).toHaveBeenNthCalledWith(1, 51, { keepOverlay: true })
    expect(fixture.settleRun).toHaveBeenNthCalledWith(2, 52, { keepOverlay: false })
  })

  it('does not show the toast when the banner was dismissed', async () => {
    harness.noticeState = { serverLlm: false, dismissed: true }
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(unavailableResult, affectedRun(), makeOptions())

    expect(fixture.showServerAiUnavailable).not.toHaveBeenCalled()
    expect(fixture.settleRun).toHaveBeenCalledWith(51, { keepOverlay: false })
  })

  it('leaves the once-per-launch allowance unused while dismissal is unknown', async () => {
    harness.noticeState = { serverLlm: false, dismissed: null }
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(unavailableResult, affectedRun(), makeOptions())
    expect(fixture.showServerAiUnavailable).not.toHaveBeenCalled()

    harness.noticeState = { serverLlm: false, dismissed: false }
    await fixture.delivery.deliver(unavailableResult, affectedRun({ runId: 52 }), makeOptions())
    expect(fixture.showServerAiUnavailable).toHaveBeenCalledTimes(1)
  })

  it.each([
    {
      name: 'a selection the server did not edit',
      selectedText: 'original selection',
      pasted: 'original selection',
      textWithoutAi: 'original_selection',
    },
    { name: 'caret-only context', selectedText: '', pasted: 'hello', textWithoutAi: 'raw_text' },
  ])('words the toast as $textWithoutAi for $name', async ({ selectedText, pasted, textWithoutAi }) => {
    const fixture = createDeliveryFixture()
    const run = affectedRun({ appContext: makeAppContext(selectedText) })

    await fixture.delivery.deliver(
      makeResult({ aiSource: 'server', aiStatus: 'unavailable', contextApplied: false }),
      run,
      makeOptions(),
    )

    expect(fixture.pasteText).toHaveBeenCalledWith(pasted, EDITABLE, expect.any(Boolean))
    expect(fixture.showServerAiUnavailable).toHaveBeenCalledWith(textWithoutAi, undefined)
  })
})

describe('ResultDelivery AI cleanup failure toast', () => {
  const failedResult = makeResult({
    aiSource: 'custom',
    aiStatus: 'failed',
    aiFailureReason: 'timeout',
    contextApplied: false,
  })

  it.each([
    {
      name: 'a selection the AI did not edit',
      appContext: makeAppContext('original selection'),
      pasted: 'original selection',
      textWithoutAi: 'original_selection',
    },
    { name: 'caret-only context', appContext: makeAppContext(''), pasted: 'hello', textWithoutAi: 'raw_text' },
    { name: 'no text context', appContext: null, pasted: 'hello', textWithoutAi: 'raw_text' },
  ])('words the toast as $textWithoutAi for $name', async ({ appContext, pasted, textWithoutAi }) => {
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(failedResult, makeRun({ appContext }), makeOptions())

    expect(fixture.pasteText).toHaveBeenCalledWith(pasted, EDITABLE, expect.any(Boolean))
    expect(fixture.showAiCleanupFailed).toHaveBeenCalledWith('timeout', textWithoutAi, undefined)
  })

  it('passes the dictionary warning label along with the untouched selection', async () => {
    const fixture = createDeliveryFixture()

    await fixture.delivery.deliver(
      failedResult,
      makeRun({ appContext: makeAppContext('original selection') }),
      makeOptions({ asrWarning: DEEPGRAM_KEYTERM_LIMIT }),
    )

    expect(fixture.showAiCleanupFailed).toHaveBeenCalledWith(
      'timeout',
      'original_selection',
      t('asr.deepgramKeytermLimitToast'),
    )
  })
})
