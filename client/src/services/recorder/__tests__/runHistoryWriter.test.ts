import { beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  addHistory: vi.fn(),
  deleteHistory: vi.fn(),
  updateHistoryRecord: vi.fn(),
  saveRecordingAudio: vi.fn(),
  addRuntimeEvent: vi.fn(),
  emit: vi.fn(),
  deleteAudioFile: vi.fn(),
  nextRecordId: 0,
}))

vi.mock('@/services/store', () => ({
  getSetting: async (key: string, fallback: unknown) => (
    harness.settings.has(key) ? harness.settings.get(key) : fallback
  ),
  addHistory: (...args: unknown[]) => harness.addHistory(...args),
  deleteHistory: (...args: unknown[]) => harness.deleteHistory(...args),
  updateHistoryRecord: (...args: unknown[]) => harness.updateHistoryRecord(...args),
}))
vi.mock('@/services/audioFileService', () => ({
  saveRecordingAudio: (...args: unknown[]) => harness.saveRecordingAudio(...args),
}))
vi.mock('@/services/debugLog', () => ({
  addRuntimeEvent: (...args: unknown[]) => harness.addRuntimeEvent(...args),
}))
vi.mock('@/services/bridge', () => ({
  emit: (...args: unknown[]) => harness.emit(...args),
  deleteAudioFile: (...args: unknown[]) => harness.deleteAudioFile(...args),
}))
vi.mock('../helpers', () => ({
  createHistoryRecordId: () => `record-${++harness.nextRecordId}`,
}))

import {
  RunHistoryWriter,
  type RunHistoryFields,
  type WriteRunHistoryOptions,
} from '../runHistoryWriter'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

function makeOptions(overrides: Partial<WriteRunHistoryOptions> = {}): WriteRunHistoryOptions {
  return {
    runId: 1,
    mode: 'revocable',
    audioChunks: [new ArrayBuffer(4)],
    audioSaveFailureLog: 'save failed',
    writeFailureLog: 'write failed',
    buildRecord: () => ({ asrText: 'text', llmText: 'text' } as unknown as RunHistoryFields),
    ...overrides,
  }
}

beforeEach(() => {
  harness.settings.clear()
  harness.settings.set('historyEnabled', true)
  harness.settings.set('audioRetentionEnabled', true)
  harness.addHistory.mockReset().mockResolvedValue(undefined)
  harness.deleteHistory.mockReset().mockResolvedValue(undefined)
  harness.updateHistoryRecord.mockReset().mockResolvedValue(undefined)
  harness.saveRecordingAudio.mockReset().mockResolvedValue('/audio.wav')
  harness.addRuntimeEvent.mockReset()
  harness.emit.mockReset()
  harness.deleteAudioFile.mockReset().mockResolvedValue(undefined)
  harness.nextRecordId = 0
})

describe('RunHistoryWriter', () => {
  it('removes a revocable record and its audio when the run is lost during the record write', async () => {
    let currentRun = 1
    const writer = new RunHistoryWriter((runId) => runId === currentRun)
    const addHistory = deferred()
    harness.addHistory.mockReturnValueOnce(addHistory.promise)

    const result = writer.write(makeOptions())
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))
    currentRun = 2
    addHistory.resolve()

    await expect(result).resolves.toEqual({ status: 'stale' })
    expect(harness.deleteHistory).toHaveBeenCalledWith('record-1')
    expect(harness.deleteAudioFile).toHaveBeenCalledWith('/audio.wav')
    expect(harness.addRuntimeEvent).not.toHaveBeenCalled()
  })

  it('writes a safetyNet record even when the run is no longer current', async () => {
    const writer = new RunHistoryWriter(() => false)

    await expect(writer.write(makeOptions({ mode: 'safetyNet' }))).resolves.toMatchObject({
      status: 'written',
      recordId: 'record-1',
    })
    expect(harness.addHistory).toHaveBeenCalledTimes(1)
    expect(harness.deleteHistory).not.toHaveBeenCalled()
    expect(harness.deleteAudioFile).not.toHaveBeenCalled()
    expect(harness.emit).toHaveBeenCalledWith('history-updated')
  })

  it('takes the pending artifact only for its own run and clears it', async () => {
    const currentRun = 1
    const writer = new RunHistoryWriter((runId) => runId === currentRun)
    const addHistory = deferred()
    harness.addHistory.mockReturnValueOnce(addHistory.promise)

    const result = writer.write(makeOptions())
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))

    expect(writer.takePending(2)).toBeNull()
    expect(writer.takePending(1)).toMatchObject({
      runId: 1,
      recordId: 'record-1',
      audioFilePath: '/audio.wav',
    })
    expect(writer.takePending(1)).toBeNull()

    addHistory.resolve()
    await result
  })

  it('does not register a pending artifact for a safetyNet write', async () => {
    const writer = new RunHistoryWriter(() => true)
    const addHistory = deferred()
    harness.addHistory.mockReturnValueOnce(addHistory.promise)

    const result = writer.write(makeOptions({ mode: 'safetyNet' }))
    await vi.waitFor(() => expect(harness.addHistory).toHaveBeenCalledTimes(1))

    expect(writer.takePending(1)).toBeNull()

    addHistory.resolve()
    await result
  })

  it('returns disabled without saving audio when History is off', async () => {
    harness.settings.set('historyEnabled', false)
    const writer = new RunHistoryWriter(() => true)

    await expect(writer.write(makeOptions())).resolves.toEqual({ status: 'disabled' })
    expect(harness.saveRecordingAudio).not.toHaveBeenCalled()
    expect(harness.addHistory).not.toHaveBeenCalled()
  })

  it('saveAnswer patches only answerText and notifies once', async () => {
    const writer = new RunHistoryWriter(() => true)

    await writer.saveAnswer('record-9', 'Paris.')

    expect(harness.updateHistoryRecord).toHaveBeenCalledExactlyOnceWith('record-9', {
      answerText: 'Paris.',
    })
    expect(harness.emit).toHaveBeenCalledExactlyOnceWith('history-updated')
  })

  it('saveAnswer logs a rejected update without notifying or rejecting', async () => {
    const failure = new Error('disk full')
    harness.updateHistoryRecord.mockRejectedValueOnce(failure)
    const writer = new RunHistoryWriter(() => true)

    await expect(writer.saveAnswer('record-9', 'Paris.')).resolves.toBeUndefined()

    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'warn',
      'recorder',
      expect.any(String),
      { error: String(failure) },
    )
    expect(harness.emit).not.toHaveBeenCalled()
  })
})
