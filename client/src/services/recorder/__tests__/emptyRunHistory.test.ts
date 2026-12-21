import { beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({ addRuntimeEvent: vi.fn() }))

vi.mock('@/services/debugLog', () => ({
  addRuntimeEvent: (...args: unknown[]) => harness.addRuntimeEvent(...args),
}))

import type { ActiveAppContext } from '@/types/appContext'
import type { PromptResolution } from '@/services/personalization/types'
import type { ASRResult } from '@/services/transcription'
import { t } from '@/i18n'
import { writeFailedRun, writeNoSpeechRun, writeTimedOutRun } from '../emptyRunHistory'
import type { RunSnapshot } from '../runContext'
import type { WriteRunHistoryOptions, WriteRunHistoryResult } from '../runHistoryWriter'

const PROMPT_RESOLUTION: PromptResolution = {
  appId: 'editor',
  appName: 'Editor',
  preset: { id: 'preset-1', name: 'Preset One', systemPrompt: 'Base', builtin: true },
  matchedRule: {
    id: 'rule-1',
    appId: 'editor',
    name: 'Rule One',
    enabled: true,
    promptAppend: 'Append',
    matcher: { processNames: ['Editor.exe'] },
  },
  systemPrompt: 'Resolved prompt',
  summary: 'Prompt summary',
}

const APP_CONTEXT: ActiveAppContext = {
  processName: 'Editor.exe',
  windowTitle: 'Notes',
  windowClass: 'EditorClass',
}

const EMPTY_RECORD = {
  asrText: '',
  llmText: '',
  asrMs: 0,
  llmMs: 0,
  durationSec: 2.2,
  audioDurationSec: 1.1,
  charCount: 0,
  isEmpty: true,
  appId: 'editor',
  appName: 'Editor',
  windowTitle: 'Notes',
  processName: 'Editor.exe',
  windowClass: 'EditorClass',
  promptPresetId: 'preset-1',
  promptPresetName: 'Preset One',
  promptRuleId: 'rule-1',
  promptSummary: 'Prompt summary',
  workMode: 'cloud_api',
}

const FAILURE = {
  failReason: 'Network unavailable',
  failReasonCode: 'provider_unreachable' as const,
}

const WRITTEN_WITH_AUDIO: WriteRunHistoryResult = {
  status: 'written',
  recordId: 'record-1',
  audioFilePath: 'history/run.wav',
}

function makeRun(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    runId: 41,
    intent: 'dictate',
    workMode: 'cloud_api',
    audioDurationSec: 1.1,
    wallTimeSec: 2.2,
    promptResolution: PROMPT_RESOLUTION,
    appContext: APP_CONTEXT,
    audioChunks: [new ArrayBuffer(4), new ArrayBuffer(8)],
    probeResult: null,
    probeReady: Promise.resolve(null),
    ...overrides,
  }
}

function fakeHistory(outcome: WriteRunHistoryResult = WRITTEN_WITH_AUDIO) {
  const calls: WriteRunHistoryOptions[] = []
  return {
    calls,
    history: {
      async write(options: WriteRunHistoryOptions): Promise<WriteRunHistoryResult> {
        calls.push(options)
        return outcome
      },
    },
  }
}

type FakeHistory = ReturnType<typeof fakeHistory>['history']

function onlyCall(calls: WriteRunHistoryOptions[]): WriteRunHistoryOptions {
  expect(calls).toHaveLength(1)
  const [call] = calls
  if (!call) throw new Error('expected one History write')
  return call
}

beforeEach(() => {
  harness.addRuntimeEvent.mockReset()
})

describe('writeFailedRun', () => {
  it('writes the complete empty record as a safety net', async () => {
    const fake = fakeHistory()
    const run = makeRun()

    await expect(writeFailedRun(fake.history, run, FAILURE)).resolves.toBe(true)

    const call = onlyCall(fake.calls)
    expect(call).toMatchObject({
      runId: run.runId,
      mode: 'safetyNet',
      audioChunks: run.audioChunks,
      audioSaveFailureLog: 'Failed to save audio for recognition failure',
      writeFailureLog: 'Failed to write recognition failure to history',
    })
    expect(await call.buildRecord()).toEqual({ ...EMPTY_RECORD, ...FAILURE })
  })

  it('writes from 0.5 s of audio on and never without audio chunks', async () => {
    const short = fakeHistory()
    await expect(writeFailedRun(short.history, makeRun({ audioDurationSec: 0.49 }), FAILURE))
      .resolves.toBe(false)
    expect(short.calls).toHaveLength(0)

    const withoutChunks = fakeHistory()
    await expect(writeFailedRun(withoutChunks.history, makeRun({ audioChunks: [] }), FAILURE))
      .resolves.toBe(false)
    expect(withoutChunks.calls).toHaveLength(0)

    const exact = fakeHistory()
    await expect(writeFailedRun(exact.history, makeRun({ audioDurationSec: 0.5 }), FAILURE))
      .resolves.toBe(true)
    expect(exact.calls).toHaveLength(1)
  })

  it.each<{ name: string; outcome: WriteRunHistoryResult }>([
    { name: 'a record without an audio file', outcome: { status: 'written', recordId: 'record-1' } },
    { name: 'a disabled History', outcome: { status: 'disabled' } },
    { name: 'a failed write', outcome: { status: 'failed' } },
  ])('reports no saved audio for $name', async ({ outcome }) => {
    const fake = fakeHistory(outcome)

    await expect(writeFailedRun(fake.history, makeRun(), FAILURE)).resolves.toBe(false)

    expect(fake.calls).toHaveLength(1)
  })
})

describe('writeTimedOutRun', () => {
  it('writes a record as a safety net and leaves out a zero audio duration', async () => {
    const fake = fakeHistory()
    const run = makeRun({ audioDurationSec: 0 })

    await expect(writeTimedOutRun(fake.history, run, 'grace_expired')).resolves.toBe(true)

    const call = onlyCall(fake.calls)
    expect(call).toMatchObject({
      runId: run.runId,
      mode: 'safetyNet',
      audioChunks: run.audioChunks,
      audioSaveFailureLog: 'Failed to save audio for timeout recovery',
      writeFailureLog: 'Failed to write timeout recovery history entry',
    })
    expect(await call.buildRecord()).toEqual({
      ...EMPTY_RECORD,
      audioDurationSec: undefined,
      failReason: t('recorder.processingTimeoutTitle'),
      failReasonCode: 'processing_timeout',
    })
  })

  it.each([
    'grace_expired',
    'new_recording',
  ] as const)('logs the audio duration and the trigger %s', async (trigger) => {
    await writeTimedOutRun(fakeHistory().history, makeRun(), trigger)

    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Timed-out recording saved to history for retry',
      { audioSec: 1.1, trigger },
    )
  })

  it('logs a record without an audio file but reports no saved audio', async () => {
    const fake = fakeHistory({ status: 'written', recordId: 'record-1' })

    await expect(writeTimedOutRun(fake.history, makeRun(), 'grace_expired')).resolves.toBe(false)

    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Timed-out recording saved to history for retry',
      { audioSec: 1.1, trigger: 'grace_expired' },
    )
  })

  it.each([
    { status: 'disabled' as const },
    { status: 'failed' as const },
  ])('logs no saved recording when the write is $status', async (outcome) => {
    const fake = fakeHistory(outcome)

    await expect(writeTimedOutRun(fake.history, makeRun(), 'grace_expired')).resolves.toBe(false)

    expect(fake.calls).toHaveLength(1)
    expect(harness.addRuntimeEvent).not.toHaveBeenCalled()
  })
})

describe('writeNoSpeechRun', () => {
  it('writes a revocable record with the ASR and AI details of the result', async () => {
    const fake = fakeHistory()
    const run = makeRun()
    const result: ASRResult = {
      text: '',
      asrMs: 87,
      durationSec: 1.9,
      aiSource: 'custom',
      aiStatus: 'failed',
      asrEngine: 'soniox',
      asrModel: 'stt-rt-v3',
    }

    await writeNoSpeechRun(fake.history, run, result)

    const call = onlyCall(fake.calls)
    expect(call).toMatchObject({
      runId: run.runId,
      mode: 'revocable',
      audioChunks: run.audioChunks,
      audioSaveFailureLog: 'Failed to save audio for empty result',
      writeFailureLog: 'Failed to write empty result to history',
    })
    expect(await call.buildRecord()).toEqual({
      ...EMPTY_RECORD,
      asrMs: 87,
      asrDurationSec: 1.9,
      aiSource: 'custom',
      aiStatus: 'failed',
      asrProvider: 'stt-rt-v3',
      failReason: t('recorder.noTranscript'),
      failReasonCode: 'no_transcript',
    })
  })

  it('marks the no-speech, timeout and failed records of an ask run with intent ask', async () => {
    const noSpeechFake = fakeHistory()
    await writeNoSpeechRun(noSpeechFake.history, makeRun({ intent: 'ask' }), { text: '', asrMs: 0, durationSec: 0 })
    expect((await onlyCall(noSpeechFake.calls).buildRecord()).intent).toBe('ask')

    const timeoutFake = fakeHistory()
    await writeTimedOutRun(timeoutFake.history, makeRun({ intent: 'ask' }), 'grace_expired')
    expect((await onlyCall(timeoutFake.calls).buildRecord()).intent).toBe('ask')

    const failedFake = fakeHistory()
    await writeFailedRun(failedFake.history, makeRun({ intent: 'ask' }), FAILURE)
    expect((await onlyCall(failedFake.calls).buildRecord()).intent).toBe('ask')

    const dictationFake = fakeHistory()
    await writeNoSpeechRun(dictationFake.history, makeRun(), { text: '', asrMs: 0, durationSec: 0 })
    expect(await onlyCall(dictationFake.calls).buildRecord()).not.toHaveProperty('intent')
  })

  it('leaves out what a bare result does not report', async () => {
    const fake = fakeHistory()
    const result = { text: '', durationSec: 0 } as ASRResult

    await writeNoSpeechRun(fake.history, makeRun(), result)

    const record = await onlyCall(fake.calls).buildRecord()
    expect(record).toEqual({
      ...EMPTY_RECORD,
      asrMs: 0,
      asrDurationSec: undefined,
      failReason: t('recorder.noTranscript'),
      failReasonCode: 'no_transcript',
    })
    expect(record).not.toHaveProperty('asrProvider')
  })
})

describe('a run whose metadata cannot be built', () => {
  it.each([
    {
      name: 'writeFailedRun',
      write: (history: FakeHistory, run: RunSnapshot) => writeFailedRun(history, run, FAILURE),
      returns: false,
      log: 'Failed to write recognition failure to history',
    },
    {
      name: 'writeTimedOutRun',
      write: (history: FakeHistory, run: RunSnapshot) => writeTimedOutRun(history, run, 'grace_expired'),
      returns: false,
      log: 'Failed to write timeout recovery history entry',
    },
    {
      name: 'writeNoSpeechRun',
      write: (history: FakeHistory, run: RunSnapshot) => (
        writeNoSpeechRun(history, run, { text: '', asrMs: 0, durationSec: 0 })
      ),
      returns: undefined,
      log: 'Failed to write empty result to history',
    },
  ])('is logged by $name, which neither writes nor rejects', async ({ write, returns, log }) => {
    const fake = fakeHistory()
    // Building the metadata reads promptResolution.preset.id, so this snapshot makes it throw.
    const run = makeRun({ promptResolution: {} as PromptResolution })

    await expect(write(fake.history, run)).resolves.toBe(returns)

    expect(fake.calls).toHaveLength(0)
    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'warn',
      'recorder',
      log,
      { error: expect.any(String) },
    )
  })
})
