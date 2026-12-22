import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerAiSource } from '../serverAiSource'

const mocks = vi.hoisted(() => ({
  addRuntimeEvent: vi.fn(),
  isNoticeDismissed: vi.fn(),
  dismissNotice: vi.fn(),
}))

vi.mock('../../debugLog', () => ({ addRuntimeEvent: mocks.addRuntimeEvent }))
vi.mock('../../notice', () => ({
  isNoticeDismissed: mocks.isNoticeDismissed,
  dismissNotice: mocks.dismissNotice,
}))

import {
  SERVER_AI_NOTICE_ID,
  dismissServerAiNotice,
  getServerAiNoticeState,
  isServerAiBannerVisible,
  noteServerLlm,
  resetServerAiNoticeState,
  subscribeServerAiNotice,
} from '../serverAiNotice'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

beforeEach(() => {
  resetServerAiNoticeState()
  mocks.addRuntimeEvent.mockReset()
  mocks.isNoticeDismissed.mockReset()
  mocks.dismissNotice.mockReset().mockResolvedValue(undefined)
})

describe('serverAiNotice state', () => {
  it('starts with unknown server capability and unknown dismissal', () => {
    expect(getServerAiNoticeState()).toEqual({ serverLlm: null, dismissed: null })
    expect(getServerAiNoticeState()).toBe(getServerAiNoticeState())
  })

  it('updates serverLlm and notifies only when the value changes', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeServerAiNotice(listener)

    noteServerLlm(true)
    const afterTrue = getServerAiNoticeState()
    expect(afterTrue).toEqual({ serverLlm: true, dismissed: null })
    expect(listener).toHaveBeenCalledTimes(1)

    noteServerLlm(true)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getServerAiNoticeState()).toBe(afterTrue)

    noteServerLlm(null)
    expect(getServerAiNoticeState()).toEqual({ serverLlm: null, dismissed: null })
    expect(listener).toHaveBeenCalledTimes(2)

    unsubscribe()
    noteServerLlm(true)
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('does not read the saved dismissal until the first llm=false ready', async () => {
    const pending = deferred<boolean>()
    mocks.isNoticeDismissed.mockReturnValue(pending.promise)

    noteServerLlm(true)
    noteServerLlm(null)
    expect(mocks.isNoticeDismissed).not.toHaveBeenCalled()

    noteServerLlm(false)
    expect(mocks.isNoticeDismissed).toHaveBeenCalledTimes(1)
    expect(mocks.isNoticeDismissed).toHaveBeenCalledWith(SERVER_AI_NOTICE_ID)
    expect(getServerAiNoticeState().dismissed).toBeNull()

    noteServerLlm(false)
    expect(mocks.isNoticeDismissed).toHaveBeenCalledTimes(1)

    pending.resolve(false)
    await pending.promise
    expect(getServerAiNoticeState()).toEqual({ serverLlm: false, dismissed: false })

    noteServerLlm(true)
    noteServerLlm(false)
    expect(mocks.isNoticeDismissed).toHaveBeenCalledTimes(1)
  })

  it('exposes a saved dismissal after the lazy read settles', async () => {
    mocks.isNoticeDismissed.mockResolvedValue(true)

    noteServerLlm(false)
    await vi.waitFor(() => expect(getServerAiNoticeState().dismissed).toBe(true))

    expect(getServerAiNoticeState()).toEqual({ serverLlm: false, dismissed: true })
  })

  it('treats a read failure as not dismissed and logs the named warning', async () => {
    mocks.isNoticeDismissed.mockRejectedValue(new Error('settings unavailable'))

    noteServerLlm(false)
    await vi.waitFor(() => expect(getServerAiNoticeState().dismissed).toBe(false))

    expect(mocks.addRuntimeEvent).toHaveBeenCalledWith(
      'warn',
      'server',
      'Could not read the server AI notice dismissal',
    )
  })

  it('keeps an in-memory dismissal when the saved read settles later', async () => {
    const pending = deferred<boolean>()
    mocks.isNoticeDismissed.mockReturnValue(pending.promise)

    noteServerLlm(false)
    const dismissal = dismissServerAiNotice()
    expect(getServerAiNoticeState().dismissed).toBe(true)

    pending.resolve(false)
    await pending.promise
    await dismissal

    expect(getServerAiNoticeState().dismissed).toBe(true)
  })

  it('sets dismissal synchronously and persists the namespaced notice id', async () => {
    const persist = deferred<void>()
    mocks.dismissNotice.mockReturnValue(persist.promise)
    const listener = vi.fn()
    const unsubscribe = subscribeServerAiNotice(listener)

    const dismissal = dismissServerAiNotice()

    expect(getServerAiNoticeState().dismissed).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(mocks.dismissNotice).toHaveBeenCalledWith(SERVER_AI_NOTICE_ID)

    persist.resolve()
    await dismissal
    expect(getServerAiNoticeState().dismissed).toBe(true)
    expect(mocks.dismissNotice).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('keeps dismissal after a persist failure and logs the named warning', async () => {
    mocks.dismissNotice.mockRejectedValue(new Error('disk full'))

    await dismissServerAiNotice()

    expect(getServerAiNoticeState().dismissed).toBe(true)
    expect(mocks.addRuntimeEvent).toHaveBeenCalledWith(
      'warn',
      'server',
      'Could not save the server AI notice dismissal',
    )
  })

  it('reset returns to the initial state and ignores a read that was in flight', async () => {
    const pending = deferred<boolean>()
    mocks.isNoticeDismissed.mockReturnValue(pending.promise)

    noteServerLlm(false)
    resetServerAiNoticeState()
    expect(getServerAiNoticeState()).toEqual({ serverLlm: null, dismissed: null })

    pending.resolve(true)
    await pending.promise
    expect(getServerAiNoticeState()).toEqual({ serverLlm: null, dismissed: null })

    mocks.isNoticeDismissed.mockResolvedValue(false)
    noteServerLlm(false)
    await vi.waitFor(() => expect(getServerAiNoticeState().dismissed).toBe(false))
    expect(mocks.isNoticeDismissed).toHaveBeenCalledTimes(2)
    expect(getServerAiNoticeState()).toEqual({ serverLlm: false, dismissed: false })
  })
})

describe('isServerAiBannerVisible', () => {
  const sources: ServerAiSource[] = ['managed', 'custom']
  const flags = [true, false] as const
  const serverLlms = [true, false, null] as const
  const dismissals = [true, false, null] as const
  const visibleInput = {
    aiEnabled: true,
    aiSource: 'managed' as const,
    state: { serverLlm: false, dismissed: false },
  }
  const cases = flags.flatMap((aiEnabled) => sources.flatMap((aiSource) => serverLlms.flatMap((serverLlm) => (
    dismissals.map((dismissed) => {
      const input = { aiEnabled, aiSource, state: { serverLlm, dismissed } }
      const expected = input.aiEnabled === visibleInput.aiEnabled
        && input.aiSource === visibleInput.aiSource
        && input.state.serverLlm === visibleInput.state.serverLlm
        && input.state.dismissed === visibleInput.state.dismissed
      return {
        input,
        expected,
        label: `aiEnabled=${aiEnabled} source=${aiSource} serverLlm=${String(serverLlm)} dismissed=${String(dismissed)}`,
      }
    })
  ))))

  it.each(cases)('is $expected for $label', ({ input, expected }) => {
    expect(isServerAiBannerVisible(input)).toBe(expected)
  })
})
