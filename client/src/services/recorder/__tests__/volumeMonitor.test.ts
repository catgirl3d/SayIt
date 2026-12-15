import { describe, expect, it } from 'vitest'
import type { MicLevel } from '../helpers'
import {
  VOLUME_CLEAR_VOICED_SAMPLES,
  VOLUME_FIRST_WARNING_AFTER_VOICE_SAMPLES,
  VOLUME_FIRST_WARNING_SAMPLES,
  VOLUME_REWARN_MS,
  VOLUME_VOICED_GAP_TOLERANCE_SAMPLES,
  advanceVolume,
  applySystemMuteReport,
  armSystemMuteClue,
  createVolumeState,
  dropSystemMuteClue,
  resetVolumeMute,
  resetVolumeTracking,
  type VolumeState,
} from '../volumeMonitor'

function advance(
  state: VolumeState,
  level: MicLevel,
  sampleCount = 1600,
  now = 0,
  virtualMic = false,
) {
  return advanceVolume(state, { level, sampleCount, now, virtualMic })
}

describe('volume monitor: system mute clue', () => {
  it('confirms the clue only after the configured all-zero sample count', () => {
    const armed = armSystemMuteClue(createVolumeState())
    expect(armed.armed).toBe(true)
    let state = armed.state

    const first = advance(state, 'muted')
    expect(first.effects).toEqual([])
    expect(first.state.systemMutePending).toBe(true)
    expect(first.state.systemMutePendingSamples).toBe(1600)
    state = first.state

    const second = advance(state, 'muted')
    expect(second.effects).toEqual([])
    state = second.state

    const third = advance(state, 'muted')
    expect(third.effects).toEqual([{ type: 'os-mic-mute-confirmed' }])
    expect(third.state.systemMuteConfirmed).toBe(true)
    expect(third.state.systemMutePending).toBe(false)
    expect(third.state.systemMutePendingSamples).toBe(0)
  })

  it('does not re-arm or reset progress while the clue is already pending', () => {
    const armed = armSystemMuteClue(createVolumeState())
    const pending = advance(armed.state, 'muted').state

    const again = armSystemMuteClue(pending)

    expect(again.armed).toBe(false)
    expect(again.state.systemMutePendingSamples).toBe(1600)
  })

  it('does not arm once the mute is confirmed', () => {
    const armed = armSystemMuteClue(createVolumeState())
    let state = advance(armed.state, 'muted').state
    state = advance(state, 'muted').state
    state = advance(state, 'muted').state
    expect(state.systemMuteConfirmed).toBe(true)

    expect(armSystemMuteClue(state).armed).toBe(false)
  })

  it('drops the clue permanently when any non-zero audio arrives', () => {
    const armed = armSystemMuteClue(createVolumeState())
    const waiting = advance(armed.state, 'muted').state

    const dismissed = advance(waiting, 'low')
    expect(dismissed.effects).toEqual([{ type: 'os-mic-mute-dismissed' }])
    expect(dismissed.state.systemMutePending).toBe(false)
    expect(dismissed.state.systemMutePendingSamples).toBe(0)
    expect(dismissed.state.systemMuteConfirmed).toBe(false)

    let later = advance(dismissed.state, 'muted').state
    later = advance(later, 'muted').state
    const result = advance(later, 'muted')
    expect(result.effects).toEqual([])
    expect(result.state.systemMuteConfirmed).toBe(false)
  })
})

describe('volume monitor: confirmed mute recovery', () => {
  it('clears only after sustained normal volume and tolerates a short speech gap', () => {
    let state: VolumeState = { ...createVolumeState(), systemMuteConfirmed: true }
    for (let index = 0; index < 4; index++) state = advance(state, 'voiced').state
    expect(state.consecutiveVoicedSamples).toBe(6400)
    expect(state.systemMuteConfirmed).toBe(true)

    state = advance(state, 'low').state
    expect(state.consecutiveVoicedSamples).toBe(6400)
    expect(state.systemMuteConfirmed).toBe(true)

    const result = advance(state, 'voiced')
    expect(result.effects).toEqual([
      { type: 'confirmed-mute-cleared' },
      { type: 'voice-detected' },
    ])
    expect(result.state.systemMuteConfirmed).toBe(false)
    expect(result.state.hasDetectedVoice).toBe(true)
    expect(result.state.currentWarning).toBe('none')
  })

  it('resets the clear progress after a gap longer than the tolerance', () => {
    let state: VolumeState = { ...createVolumeState(), systemMuteConfirmed: true }
    for (let index = 0; index < 4; index++) state = advance(state, 'voiced').state
    for (let index = 0; index < 3; index++) state = advance(state, 'muted').state

    expect(state.consecutiveVoicedSamples).toBe(0)
    const result = advance(state, 'voiced')
    expect(result.state.systemMuteConfirmed).toBe(true)
  })

  it('keeps the high alert while non-voiced audio continues', () => {
    const state: VolumeState = { ...createVolumeState(), systemMuteConfirmed: true }
    const result = advance(state, 'muted')

    expect(result.effects).toEqual([])
    expect(result.state.systemMuteConfirmed).toBe(true)
  })
})

describe('volume monitor: signal warnings', () => {
  it('waits for the first warning threshold before reporting no signal', () => {
    let state = createVolumeState()
    for (let index = 0; index < 19; index++) state = advance(state, 'muted').state
    expect(state.consecutiveSilentSamples).toBe(VOLUME_FIRST_WARNING_SAMPLES - 1600)

    const result = advance(state, 'muted', 1600, 1000, true)
    expect(result.effects).toEqual([{ type: 'no-signal-warning', virtualMic: true }])
    expect(result.state.currentWarning).toBe('muted')
  })

  it('waits for the longer threshold once the user has spoken', () => {
    let state: VolumeState = { ...createVolumeState(), hasDetectedVoice: true }
    for (let index = 0; index < 49; index++) state = advance(state, 'muted').state
    expect(state.consecutiveSilentSamples).toBe(VOLUME_FIRST_WARNING_AFTER_VOICE_SAMPLES - 1600)

    const result = advance(state, 'muted', 1600, 1000)
    expect(result.effects).toEqual([{ type: 'low-volume-warning' }])
  })

  it('reports quiet input instead of no signal once any non-zero audio was seen', () => {
    let state = advance(createVolumeState(), 'low').state
    for (let index = 0; index < 18; index++) state = advance(state, 'muted').state

    const result = advance(state, 'muted', 1600, 1000)
    expect(result.effects).toEqual([{ type: 'low-volume-warning' }])
  })

  it('re-warns the same warning only after the re-warn interval', () => {
    const state: VolumeState = {
      ...createVolumeState(),
      currentWarning: 'muted',
      lastWarningAt: 1000,
      consecutiveSilentSamples: VOLUME_FIRST_WARNING_SAMPLES,
    }

    const early = advance(state, 'muted', 1600, 1000 + VOLUME_REWARN_MS - 1)
    expect(early.effects).toEqual([])

    const due = advance(early.state, 'muted', 1600, 1000 + VOLUME_REWARN_MS)
    expect(due.effects).toEqual([{ type: 'no-signal-warning', virtualMic: false }])
  })

  it('switches the warning kind immediately', () => {
    const state: VolumeState = {
      ...createVolumeState(),
      currentWarning: 'muted',
      lastWarningAt: 1000,
      consecutiveSilentSamples: VOLUME_FIRST_WARNING_SAMPLES,
    }

    const result = advance(state, 'low', 1600, 1001)
    expect(result.effects).toEqual([{ type: 'low-volume-warning' }])
  })

  it('detects voice once and clears the visible warning', () => {
    const state: VolumeState = {
      ...createVolumeState(),
      currentWarning: 'low',
      consecutiveSilentSamples: VOLUME_FIRST_WARNING_SAMPLES,
      consecutiveVoicedSamples: VOLUME_CLEAR_VOICED_SAMPLES - 1600,
      quietRunSawSignal: true,
    }

    const result = advance(state, 'voiced', 1600, 2000)
    expect(result.effects).toEqual([
      { type: 'voice-detected' },
      { type: 'warning-cleared' },
    ])
    expect(result.state.currentWarning).toBe('none')
    expect(result.state.hasDetectedVoice).toBe(true)
  })

  it('does not report voice again after the first detection', () => {
    const state: VolumeState = {
      ...createVolumeState(),
      hasDetectedVoice: true,
      consecutiveVoicedSamples: VOLUME_CLEAR_VOICED_SAMPLES,
    }

    expect(advance(state, 'voiced').effects).toEqual([])
  })
})

describe('volume monitor: resets', () => {
  const populated: VolumeState = {
    ...createVolumeState(),
    consecutiveSilentSamples: 100,
    consecutiveNonVoicedSamples: 200,
    consecutiveVoicedSamples: 300,
    quietRunSawSignal: true,
    currentWarning: 'low',
    hasDetectedVoice: true,
    lastWarningAt: 123,
    systemMuteConfirmed: true,
    systemMutePending: true,
    systemMutePendingSamples: 456,
  }

  it('clears only the mute clue and the confirmed mute for a new run', () => {
    const state = resetVolumeMute(populated)

    expect(state.systemMuteConfirmed).toBe(false)
    expect(state.systemMutePending).toBe(false)
    expect(state.systemMutePendingSamples).toBe(0)
    expect(state.hasDetectedVoice).toBe(true)
    expect(state.currentWarning).toBe('low')
    expect(state.consecutiveSilentSamples).toBe(100)
  })

  it('clears the warning tracking but preserves the mute state', () => {
    const state = resetVolumeTracking(populated)

    expect(state.systemMuteConfirmed).toBe(true)
    expect(state.systemMutePending).toBe(true)
    expect(state.systemMutePendingSamples).toBe(456)
    expect(state.hasDetectedVoice).toBe(false)
    expect(state.currentWarning).toBe('none')
    expect(state.consecutiveSilentSamples).toBe(0)
    expect(state.consecutiveNonVoicedSamples).toBe(0)
    expect(state.consecutiveVoicedSamples).toBe(0)
    expect(state.quietRunSawSignal).toBe(false)
    expect(state.lastWarningAt).toBe(0)
  })

  it('drops a pending clue without touching a confirmed mute', () => {
    const state = dropSystemMuteClue(populated)

    expect(state.systemMutePending).toBe(false)
    expect(state.systemMutePendingSamples).toBe(0)
    expect(state.systemMuteConfirmed).toBe(true)
  })
})

describe('volume monitor: system mute reports', () => {
  it('arms a pending clue from a muted report', () => {
    const report = applySystemMuteReport(createVolumeState(), true)

    expect(report.armed).toBe(true)
    expect(report.effects).toEqual([])
    expect(report.state.systemMutePending).toBe(true)
    expect(report.state.systemMutePendingSamples).toBe(0)
  })

  it('does not reset a pending clue on a repeated muted report', () => {
    const pending = advance(applySystemMuteReport(createVolumeState(), true).state, 'muted').state

    const repeated = applySystemMuteReport(pending, true)
    expect(repeated.armed).toBe(false)
    expect(repeated.state.systemMutePendingSamples).toBe(1600)
  })

  it('does not re-arm a confirmed mute on a repeated muted report', () => {
    let state = applySystemMuteReport(createVolumeState(), true).state
    state = advance(state, 'muted').state
    state = advance(state, 'muted').state
    state = advance(state, 'muted').state
    expect(state.systemMuteConfirmed).toBe(true)

    const repeated = applySystemMuteReport(state, true)
    expect(repeated.armed).toBe(false)
    expect(repeated.state.systemMuteConfirmed).toBe(true)
  })

  it('drops a pending clue when the actual device reports not muted', () => {
    const pending = advance(applySystemMuteReport(createVolumeState(), true).state, 'muted').state

    const report = applySystemMuteReport(pending, false)
    expect(report.armed).toBe(false)
    expect(report.effects).toEqual([])
    expect(report.state.systemMutePending).toBe(false)
    expect(report.state.systemMutePendingSamples).toBe(0)
    expect(report.state.systemMuteConfirmed).toBe(false)
  })

  it('clears a confirmed mute when the actual device reports not muted', () => {
    const report = applySystemMuteReport(
      { ...createVolumeState(), systemMuteConfirmed: true },
      false,
    )

    expect(report.effects).toEqual([{ type: 'confirmed-mute-cleared' }])
    expect(report.state.systemMuteConfirmed).toBe(false)
  })
})

describe('volume monitor: sample gap boundary', () => {
  it('keeps the voiced progress below the gap tolerance and resets at it', () => {
    let state: VolumeState = { ...createVolumeState(), systemMuteConfirmed: true }
    for (let index = 0; index < 4; index++) state = advance(state, 'voiced').state

    const below = advance(state, 'low', VOLUME_VOICED_GAP_TOLERANCE_SAMPLES - 1)
    expect(below.state.consecutiveVoicedSamples).toBe(VOLUME_CLEAR_VOICED_SAMPLES - 1600)

    const atGap = advance(below.state, 'low', 1)
    expect(atGap.state.consecutiveVoicedSamples).toBe(0)
  })
})
