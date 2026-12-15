import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({
  calls: [] as string[],
  mute: vi.fn(),
  restore: vi.fn(),
  runtimeEvents: vi.fn(),
}))
vi.mock('../../bridge', () => ({
  muteSystemOutput: () => { harness.calls.push('mute'); return harness.mute() },
  restoreSystemOutput: () => { harness.calls.push('restore'); return harness.restore() },
}))
vi.mock('@/services/debugLog', () => ({ addRuntimeEvent: harness.runtimeEvents }))

import { SystemOutputMute } from '../systemOutputMute'

describe('SystemOutputMute', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    harness.calls.length = 0
    harness.mute.mockReset().mockResolvedValue(true)
    harness.restore.mockReset().mockResolvedValue(true)
    harness.runtimeEvents.mockReset()
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('mutes 250 ms after it is scheduled and restores once', async () => {
    const mute = new SystemOutputMute()
    mute.schedule()
    await vi.advanceTimersByTimeAsync(249)
    expect(harness.calls).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.calls).toEqual(['mute'])
    mute.restore()
    mute.restore()
    expect(harness.calls).toEqual(['mute', 'restore'])
  })

  it('never mutes when the recording ends before the delay', async () => {
    const mute = new SystemOutputMute()
    mute.schedule()
    mute.restore()
    await vi.advanceTimersByTimeAsync(1000)
    expect(harness.calls).toEqual([])

    mute.schedule()
    await vi.advanceTimersByTimeAsync(249)
    expect(harness.calls).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.calls).toEqual(['mute'])
  })

  it('counts the delay from the latest schedule and does not mute twice', async () => {
    const mute = new SystemOutputMute()
    mute.schedule()
    await vi.advanceTimersByTimeAsync(200)
    mute.schedule()
    await vi.advanceTimersByTimeAsync(249)
    expect(harness.calls).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.calls).toEqual(['mute'])
    mute.schedule()
    await vi.advanceTimersByTimeAsync(250)
    expect(harness.calls).toEqual(['mute'])
  })

  it('still restores the output when an earlier mute fails late', async () => {
    let rejectMute!: (error: Error) => void
    harness.mute.mockReturnValueOnce(new Promise((_, reject) => { rejectMute = reject }))
    const mute = new SystemOutputMute()

    mute.schedule()
    await vi.advanceTimersByTimeAsync(250)
    mute.restore()
    mute.schedule()
    await vi.advanceTimersByTimeAsync(250)
    rejectMute(new Error('no device'))
    await vi.advanceTimersByTimeAsync(0)
    mute.restore()

    expect(harness.calls).toEqual(['mute', 'restore', 'mute', 'restore'])
  })

  it('asks for the restore even after a failed mute', async () => {
    harness.mute.mockRejectedValueOnce(new Error('no device'))
    const mute = new SystemOutputMute()
    mute.schedule()
    await vi.advanceTimersByTimeAsync(250)
    expect(harness.runtimeEvents.mock.calls).toEqual([
      ['warn', 'recorder', 'Failed to mute system audio', { error: 'Error: no device' }],
    ])
    mute.restore()
    expect(harness.calls).toEqual(['mute', 'restore'])
  })

  it('logs a failed restore', async () => {
    harness.restore.mockRejectedValueOnce(new Error('no device'))
    const mute = new SystemOutputMute()
    mute.schedule()
    await vi.advanceTimersByTimeAsync(250)
    mute.restore()
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.runtimeEvents.mock.calls).toEqual([
      ['warn', 'recorder', 'Failed to restore system audio', { error: 'Error: no device' }],
    ])
  })
})
