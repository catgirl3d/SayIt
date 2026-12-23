import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../bridge', () => ({
  appendDebugLog: vi.fn(),
}))

import { appendDebugLog } from '../bridge'
import {
  addAudioChunk,
  addRuntimeEvent,
  clearRuntimeEvents,
  clearSessions,
  getRuntimeEvents,
  getSessionAudioBlob,
  getSessions,
  startSession,
} from '../debugLog'

describe('runtime event allowlist', () => {
  beforeEach(() => {
    clearRuntimeEvents()
    vi.mocked(appendDebugLog).mockClear()
  })

  it('drops an ordinary info event from a work-mode source', () => {
    addRuntimeEvent('info', 'server', 'Custom AI cleanup started', { provider: 'ollama' })

    expect(getRuntimeEvents()).toHaveLength(0)
    expect(appendDebugLog).not.toHaveBeenCalled()
  })

  it.each(['server', 'cloud_api', 'local', 'history', 'system_audio'])(
    'keeps and mirrors the ai.outcome record written by the %s source',
    (source) => {
      addRuntimeEvent('info', source, 'ai.outcome', { status: 'applied', attempted: true })

      expect(getRuntimeEvents()).toHaveLength(1)
      expect(getRuntimeEvents()[0]).toMatchObject({ source, message: 'ai.outcome', level: 'info' })
      expect(appendDebugLog).toHaveBeenCalledTimes(1)
      expect(appendDebugLog).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'runtime',
        message: 'ai.outcome',
        detail: { status: 'applied', attempted: true },
      }))
    },
  )

  it('keeps and mirrors the recording start timing record of the recorder', () => {
    const detail = { trigger: 'ptt', keyToJsMs: 4, marks: { startEntered: 0, providerStarted: 180 } }

    addRuntimeEvent('info', 'recorder', 'Recording start timing', detail)

    expect(getRuntimeEvents()).toHaveLength(1)
    expect(getRuntimeEvents()[0]).toMatchObject({ source: 'recorder', message: 'Recording start timing', detail })
    expect(appendDebugLog).toHaveBeenCalledTimes(1)
    expect(appendDebugLog).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'runtime',
      source: 'recorder',
      message: 'Recording start timing',
      detail,
    }))
  })

  it('keeps and mirrors the selection result card record of the recorder', () => {
    const detail = { runId: 51, reason: 'not_editable', textLen: 12, late: false }

    addRuntimeEvent('info', 'recorder', 'Showing selection result card', detail)

    expect(getRuntimeEvents()).toHaveLength(1)
    expect(getRuntimeEvents()[0]).toMatchObject({
      source: 'recorder',
      message: 'Showing selection result card',
      level: 'info',
      detail,
    })
    expect(appendDebugLog).toHaveBeenCalledTimes(1)
    expect(appendDebugLog).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'runtime',
      source: 'recorder',
      message: 'Showing selection result card',
      detail,
    }))
  })

  it('keeps warnings from any source', () => {
    addRuntimeEvent('warn', 'server', 'Anything went wrong')

    expect(getRuntimeEvents()).toHaveLength(1)
  })

  it('keeps and mirrors an info event from the ask source but still drops an unlisted source', () => {
    addRuntimeEvent('info', 'ask', 'Ask request started', { provider: 'openai', questionLen: 12 })
    addRuntimeEvent('info', 'unlisted-source', 'Unlisted event', { detail: 1 })

    expect(getRuntimeEvents()).toHaveLength(1)
    expect(getRuntimeEvents()[0]).toMatchObject({
      source: 'ask',
      message: 'Ask request started',
      level: 'info',
      detail: { provider: 'openai', questionLen: 12 },
    })
    expect(appendDebugLog).toHaveBeenCalledTimes(1)
    expect(appendDebugLog).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'runtime',
      source: 'ask',
      message: 'Ask request started',
    }))
  })

  it('keeps and mirrors an info event from the translate source', () => {
    addRuntimeEvent('info', 'translate', 'Translate request started', { textLen: 12 })

    expect(getRuntimeEvents()).toHaveLength(1)
    expect(appendDebugLog).toHaveBeenCalledWith(expect.objectContaining({ source: 'translate' }))
  })

  it('keeps and mirrors only the named subtitle drop diagnostics written by system-audio', () => {
    addRuntimeEvent('info', 'system-audio', 'Subtitle shown untranslated', { reason: 'identical', asrChars: 15 })
    addRuntimeEvent('info', 'system-audio', 'Subtitle fragment empty', { reason: 'no_text', speechMs: 640 })
    addRuntimeEvent('info', 'system-audio', 'Subtitle listening summary', { shortSpeech: 3 })
    addRuntimeEvent('info', 'system-audio', 'Live ASR reconnected', { sessionId: 9 })

    expect(getRuntimeEvents()).toHaveLength(3)
    expect(getRuntimeEvents().map((event) => event.message)).toEqual([
      'Subtitle listening summary',
      'Subtitle fragment empty',
      'Subtitle shown untranslated',
    ])
    expect(appendDebugLog).toHaveBeenCalledTimes(3)
    expect(appendDebugLog).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'runtime',
      source: 'system-audio',
      message: 'Subtitle listening summary',
      detail: { shortSpeech: 3 },
    }))
  })
})

describe('session audio blob', () => {
  beforeEach(() => {
    clearSessions()
    vi.mocked(appendDebugLog).mockClear()
  })

  it('returns null when the session has no audio or only a zero-length chunk', () => {
    startSession()

    expect(getSessionAudioBlob(getSessions()[0])).toBeNull()

    addAudioChunk(new ArrayBuffer(0))
    expect(getSessionAudioBlob(getSessions()[0])).toBeNull()
  })

  it('writes chunks into a WAV blob in order after the 44-byte header', async () => {
    startSession()
    addAudioChunk(new Uint8Array([1, 2, 3, 4]).buffer)
    addAudioChunk(new Uint8Array([5, 6]).buffer)

    const blob = getSessionAudioBlob(getSessions()[0])

    expect(blob).not.toBeNull()
    expect(blob!.size).toBe(44 + 6)
    const bytes = new Uint8Array(await blob!.arrayBuffer())
    const view = new DataView(bytes.buffer)
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe('RIFF')
    expect(String.fromCharCode(...bytes.slice(8, 12))).toBe('WAVE')
    expect(String.fromCharCode(...bytes.slice(36, 40))).toBe('data')
    expect(view.getUint32(40, true)).toBe(6)
    expect(Array.from(bytes.slice(44))).toEqual([1, 2, 3, 4, 5, 6])
  })
})
