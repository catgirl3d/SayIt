import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LATE_FINAL_GRACE_MS,
  ProcessingTimeout,
  type TimedOutProcessingContext,
} from '../processingTimeout'

function makeContext(runId = 1, timedOutAt = Date.now()): TimedOutProcessingContext {
  return {
    runId,
    intent: 'dictate',
    timedOutAt,
    audioDurationSec: 1,
    wallTimeSec: 1,
    suppressLateFinalInsertion: false,
    promptResolution: null,
    appContext: null,
    audioChunks: [],
    probeResult: null,
    probeReady: Promise.resolve(null),
    workMode: 'cloud_api',
  }
}

function createTimeout(options: { isRunCurrent?: (runId: number) => boolean } = {}) {
  const onGraceExpired = vi.fn()
  const timeout = new ProcessingTimeout({
    isRunCurrent: options.isRunCurrent ?? (() => true),
    onGraceExpired,
  })
  return { timeout, onGraceExpired }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('ProcessingTimeout', () => {
  it('fires the armed processing timer once at its deadline', () => {
    const { timeout } = createTimeout()
    const onTimeout = vi.fn()

    timeout.armTimer(1_000, onTimeout)

    expect(timeout.timerId).not.toBeNull()
    vi.advanceTimersByTime(999)
    expect(onTimeout).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onTimeout).toHaveBeenCalledTimes(1)
  })

  it('clears the armed processing timer and tolerates repeated clears', () => {
    const { timeout } = createTimeout()
    const onTimeout = vi.fn()
    timeout.armTimer(1_000, onTimeout)
    expect(timeout.timerId).not.toBeNull()

    timeout.clearTimer()

    expect(timeout.timerId).toBeNull()
    vi.advanceTimersByTime(2_000)
    expect(onTimeout).not.toHaveBeenCalled()
    timeout.clearTimer()
    expect(timeout.timerId).toBeNull()
  })

  it('holds the snapshot until the grace period expires and drops it before notifying', () => {
    const { timeout, onGraceExpired } = createTimeout()
    const context = makeContext(1)
    let contextDuringCallback: TimedOutProcessingContext | null | undefined
    onGraceExpired.mockImplementation(() => {
      contextDuringCallback = timeout.timedOutContext
    })

    timeout.holdTimedOutRun(context)

    expect(timeout.timedOutContext).toBe(context)
    expect(timeout.isBusy()).toBe(true)
    vi.advanceTimersByTime(LATE_FINAL_GRACE_MS - 1)
    expect(onGraceExpired).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onGraceExpired).toHaveBeenCalledTimes(1)
    expect(onGraceExpired).toHaveBeenCalledWith(context)
    expect(contextDuringCallback).toBeNull()
    expect(timeout.timedOutContext).toBeNull()
  })

  it('hands the held snapshot to a late final and cancels the grace callback', () => {
    const { timeout, onGraceExpired } = createTimeout()
    const context = makeContext(1)
    timeout.holdTimedOutRun(context)

    expect(timeout.takeLateFinal()).toBe(context)
    expect(timeout.timedOutContext).toBeNull()
    vi.advanceTimersByTime(LATE_FINAL_GRACE_MS)
    expect(onGraceExpired).not.toHaveBeenCalled()
  })

  it('accepts a late final exactly at the end of the grace window', () => {
    const { timeout } = createTimeout()
    const context = makeContext(1, Date.now())
    timeout.holdTimedOutRun(context)
    vi.setSystemTime(context.timedOutAt + LATE_FINAL_GRACE_MS)

    expect(timeout.takeLateFinal()).toBe(context)
  })

  it('rejects a late final just past the grace window and keeps the snapshot for the timer', () => {
    const { timeout, onGraceExpired } = createTimeout()
    const context = makeContext(1, Date.now())
    timeout.holdTimedOutRun(context)
    vi.setSystemTime(context.timedOutAt + LATE_FINAL_GRACE_MS + 1)

    expect(timeout.takeLateFinal()).toBeNull()
    expect(timeout.timedOutContext).toBe(context)

    vi.advanceTimersByTime(LATE_FINAL_GRACE_MS)
    expect(onGraceExpired).toHaveBeenCalledTimes(1)
    expect(onGraceExpired).toHaveBeenCalledWith(context)
  })

  it('drops a revoked snapshot and refuses its late final', () => {
    const { timeout } = createTimeout({ isRunCurrent: () => false })
    const context = makeContext(1)
    timeout.holdTimedOutRun(context)
    expect(timeout.timedOutContext).toBe(context)

    expect(timeout.takeLateFinal()).toBeNull()
    expect(timeout.timedOutContext).toBeNull()
  })

  it('does not notify on grace expiry when the held run is no longer current', () => {
    let current = true
    const { timeout, onGraceExpired } = createTimeout({ isRunCurrent: () => current })
    const context = makeContext(1)
    timeout.holdTimedOutRun(context)
    expect(timeout.isBusy()).toBe(true)
    current = false

    vi.advanceTimersByTime(LATE_FINAL_GRACE_MS)

    expect(onGraceExpired).not.toHaveBeenCalled()
    expect(timeout.timedOutContext).toBe(context)
  })

  it('ignores the older grace callback when a newer snapshot replaced it', () => {
    const { timeout, onGraceExpired } = createTimeout()
    const first = makeContext(1)
    const second = makeContext(2)
    timeout.holdTimedOutRun(first)
    vi.advanceTimersByTime(LATE_FINAL_GRACE_MS / 2)
    timeout.holdTimedOutRun(second)
    expect(timeout.timedOutContext).toBe(second)

    vi.advanceTimersByTime(LATE_FINAL_GRACE_MS / 2)
    expect(onGraceExpired).not.toHaveBeenCalled()

    vi.advanceTimersByTime(LATE_FINAL_GRACE_MS / 2)
    expect(onGraceExpired).toHaveBeenCalledTimes(1)
    expect(onGraceExpired).toHaveBeenCalledWith(second)
  })

  it('takes over a snapshot outside its window and for a non-current run', () => {
    let current = true
    const { timeout, onGraceExpired } = createTimeout({ isRunCurrent: () => current })
    const context = makeContext(1, Date.now())
    timeout.holdTimedOutRun(context)
    vi.setSystemTime(context.timedOutAt + LATE_FINAL_GRACE_MS + 1)
    current = false

    expect(timeout.takeTimedOutRun()).toBe(context)
    expect(timeout.timedOutContext).toBeNull()
    expect(timeout.takeTimedOutRun()).toBeNull()

    vi.advanceTimersByTime(LATE_FINAL_GRACE_MS)
    expect(onGraceExpired).not.toHaveBeenCalled()
  })

  it('forgets only the snapshot of the given run', () => {
    const { timeout } = createTimeout()
    const context = makeContext(1)
    timeout.holdTimedOutRun(context)
    expect(timeout.timedOutContext).toBe(context)

    timeout.forgetRun(2)

    expect(timeout.timedOutContext).toBe(context)
    timeout.forgetRun(1)
    expect(timeout.timedOutContext).toBeNull()
  })

  it('drops the held snapshot without firing the grace callback', () => {
    const { timeout, onGraceExpired } = createTimeout()
    const context = makeContext(1)
    timeout.holdTimedOutRun(context)
    expect(timeout.isBusy()).toBe(true)

    timeout.dropTimedOutRun()

    expect(timeout.timedOutContext).toBeNull()
    expect(timeout.isBusy()).toBe(false)
    vi.advanceTimersByTime(LATE_FINAL_GRACE_MS)
    expect(onGraceExpired).not.toHaveBeenCalled()
  })

  it('marks the late run while its work runs and clears it after success', async () => {
    const { timeout } = createTimeout()
    let release!: () => void
    const workGate = new Promise<void>((resolve) => { release = resolve })
    let insideRunId = -1
    let insideBusy = false
    const work = vi.fn(async () => {
      insideRunId = timeout.finalizingLateRunId
      insideBusy = timeout.isBusy()
      await workGate
    })

    const pending = timeout.finalizeLate(7, work)

    expect(timeout.finalizingLateRunId).toBe(7)
    expect(timeout.isBusy()).toBe(true)
    expect(work).toHaveBeenCalledTimes(1)
    expect(insideRunId).toBe(7)
    expect(insideBusy).toBe(true)

    release()
    await pending
    expect(timeout.finalizingLateRunId).toBe(0)
    expect(timeout.isBusy()).toBe(false)
  })

  it('clears the mark and rejects with the same error when late work fails', async () => {
    const { timeout } = createTimeout()
    const error = new Error('late final failed')

    const pending = timeout.finalizeLate(9, async () => { throw error })

    await expect(pending).rejects.toBe(error)
    expect(timeout.finalizingLateRunId).toBe(0)
    expect(timeout.isBusy()).toBe(false)
  })

  it('keeps a newer late run mark when the previous work settles', async () => {
    const { timeout } = createTimeout()
    let releaseFirst!: () => void
    let releaseSecond!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve })

    const first = timeout.finalizeLate(7, () => firstGate)
    expect(timeout.finalizingLateRunId).toBe(7)
    const second = timeout.finalizeLate(8, () => secondGate)
    expect(timeout.finalizingLateRunId).toBe(8)

    releaseFirst()
    await first
    expect(timeout.finalizingLateRunId).toBe(8)

    releaseSecond()
    await second
    expect(timeout.finalizingLateRunId).toBe(0)
  })
})
