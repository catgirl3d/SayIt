import { describe, it, expect } from 'vitest'
import {
  formatRecordingLimit,
  formatRecordingTimer,
  MAX_RECORDING_SEC,
  RECORDING_COUNTDOWN_SEC,
} from '../types'

describe('formatRecordingTimer', () => {
  it('shows the elapsed seconds before the countdown', () => {
    expect(formatRecordingTimer(0)).toMatchObject({ text: '0s', countdown: false })
    expect(formatRecordingTimer(12.7)).toMatchObject({ text: '12s', countdown: false })
    // 61 s are left, so the countdown has not started yet.
    expect(formatRecordingTimer(239)).toMatchObject({ text: '239s', countdown: false })
  })

  it('shows the remaining time in the last minute', () => {
    // The countdown starts at exactly 60 s left.
    expect(formatRecordingTimer(240)).toMatchObject({ text: '60s left', countdown: true, remainingSec: 60 })
    expect(formatRecordingTimer(253)).toMatchObject({ text: '47s left', countdown: true, remainingSec: 47 })
    expect(formatRecordingTimer(299)).toMatchObject({ text: '1s left', countdown: true, remainingSec: 1 })
  })

  it('stays at 0, never below, at the limit and past it', () => {
    expect(formatRecordingTimer(300)).toMatchObject({ text: '0s left', remainingSec: 0 })
    expect(formatRecordingTimer(999)).toMatchObject({ text: '0s left', remainingSec: 0 })
  })

  it('treats invalid input as 0 s', () => {
    expect(formatRecordingTimer(-5)).toMatchObject({ text: '0s', countdown: false })
    expect(formatRecordingTimer(Number.NaN)).toMatchObject({ text: '0s', countdown: false })
  })

  it('keeps the countdown shorter than the limit, so a recording does not start with it', () => {
    expect(RECORDING_COUNTDOWN_SEC).toBeGreaterThan(0)
    expect(RECORDING_COUNTDOWN_SEC).toBeLessThan(MAX_RECORDING_SEC)
  })

  it('matches the hard release time of the Rust keyboard hook', () => {
    // keyboard/mod.rs: const HARD_RELEASE_AFTER_SECS: u64 = 5 * 60
    // If only one of the two changes, the countdown no longer shows when the recording really ends.
    expect(MAX_RECORDING_SEC).toBe(5 * 60)
  })
})

describe('formatRecordingLimit', () => {
  it('takes the number from the limit, so changing the limit cannot leave an old number in the text', () => {
    // The UI renders the current recording limit directly.
    expect(formatRecordingLimit()).toBe(
      MAX_RECORDING_SEC < 60
        ? `${MAX_RECORDING_SEC} sec`
        : MAX_RECORDING_SEC % 60 === 0
          ? `${MAX_RECORDING_SEC / 60} min`
          : `${Math.floor(MAX_RECORDING_SEC / 60)} min ${MAX_RECORDING_SEC % 60}s`,
    )
  })
})
