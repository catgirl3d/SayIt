import { describe, expect, it } from 'vitest'
import { RecordingAccumulator, measurePcmFrame } from '../recordingAccumulator'

function constantFrame(length: number, value: number) {
  return new Int16Array(length).fill(value)
}

function alternatingPeakFrame(length = 4_000) {
  const frame = new Int16Array(length)
  for (let index = 0; index < frame.length; index += 2) frame[index] = -16_384
  return frame
}

function bytesOf(buffer: ArrayBuffer) {
  return Array.from(new Uint8Array(buffer))
}

function bufferOf(...values: number[]) {
  return Uint8Array.from(values).buffer as ArrayBuffer
}

function r1Frames() {
  return [
    constantFrame(4_000, 0),
    constantFrame(4_000, 1_000),
    alternatingPeakFrame(4_000),
  ]
}

describe('measurePcmFrame', () => {
  it.each([
    { name: 'zeros', create: () => constantFrame(4_000, 0), rms: 0, framePeak: 0 },
    {
      name: 'constant positive samples',
      create: () => constantFrame(4_000, 1_000),
      rms: 1_000 / 32_768,
      framePeak: 1_000 / 32_768,
    },
    {
      name: 'constant negative samples',
      create: () => constantFrame(4_000, -1_000),
      rms: 1_000 / 32_768,
      framePeak: 1_000 / 32_768,
    },
    {
      name: 'alternating negative peak and zero',
      create: () => alternatingPeakFrame(4_000),
      rms: 0.5 / Math.SQRT2,
      framePeak: 0.5,
    },
    {
      name: 'a peak after the first sample',
      create: () => new Int16Array([0, 1_000, -2_000, 500]),
      rms: Math.sqrt(5_250_000 / 4) / 32_768,
      framePeak: 2_000 / 32_768,
    },
  ])('measures $name', ({ create, rms, framePeak }) => {
    const level = measurePcmFrame(create())

    expect(level.rms).toBeCloseTo(rms, 12)
    expect(level.framePeak).toBeCloseTo(framePeak, 12)
  })
})

describe('RecordingAccumulator', () => {
  it('returns undefined audio stats before any frame arrives', () => {
    expect(new RecordingAccumulator().audioStats()).toBeUndefined()
  })

  it('aggregates frame levels and rounds avgRms to four and silenceRatio to three decimals', () => {
    const accumulator = new RecordingAccumulator()
    for (const frame of r1Frames()) accumulator.addFrame(frame)

    expect(accumulator.audioStats()).toEqual({
      avgRms: 0.128,
      peakRms: 0.3536,
      peakAmplitude: 0.5,
      silenceRatio: 0.333,
      totalFrames: 3,
    })
  })

  it.each([
    { level: 327, silenceRatio: 1 },
    { level: 328, silenceRatio: 0 },
  ])('classifies a constant frame at $level by the silence threshold', ({ level, silenceRatio }) => {
    const accumulator = new RecordingAccumulator()
    accumulator.addFrame(constantFrame(1_600, level))

    expect(accumulator.audioStats()).toMatchObject({ silenceRatio, totalFrames: 1 })
  })

  it('reports zero audio duration without frames', () => {
    expect(new RecordingAccumulator().audioDurationSec()).toBe(0)
  })

  it('accumulates sent samples into audio duration', () => {
    const accumulator = new RecordingAccumulator()
    accumulator.addFrame(new Int16Array(4))
    accumulator.addFrame(new Int16Array(6))

    expect(accumulator.sentSamples).toBe(10)
    expect(accumulator.audioDurationSec()).toBe(10 / 16_000)
  })

  it('keeps the largest peaks from an earlier frame', () => {
    const accumulator = new RecordingAccumulator()
    accumulator.addFrame(alternatingPeakFrame(4_000))
    accumulator.addFrame(constantFrame(4_000, 10))

    expect(accumulator.audioStats()).toMatchObject({
      peakRms: 0.3536,
      peakAmplitude: 0.5,
      totalFrames: 2,
    })
  })

  it('classifies silence by RMS rather than a single-sample frame peak', () => {
    const frame = new Int16Array(4_000)
    frame[1] = 1_000
    const level = measurePcmFrame(frame)

    expect(level.rms).toBeLessThan(0.01)
    expect(level.framePeak).toBeGreaterThan(0.01)

    const accumulator = new RecordingAccumulator()
    accumulator.addFrame(frame)
    expect(accumulator.audioStats()).toMatchObject({
      peakAmplitude: 0.0305,
      silenceRatio: 1,
      totalFrames: 1,
    })
  })

  it('rounds average RMS and silence ratio up instead of truncating', () => {
    const accumulator = new RecordingAccumulator()
    accumulator.addFrame(constantFrame(4_000, 1_100))
    accumulator.addFrame(constantFrame(4_000, 0))
    accumulator.addFrame(constantFrame(4_000, 0))

    expect(accumulator.audioStats()).toMatchObject({
      avgRms: 0.0112,
      silenceRatio: 0.667,
      totalFrames: 3,
    })
  })

  it('stores a copy of each audio chunk', () => {
    const accumulator = new RecordingAccumulator()
    const source = Uint8Array.from([1, 2, 3, 4])
    const chunk = source.buffer as ArrayBuffer

    accumulator.addChunk(chunk)
    source.fill(0)

    expect(accumulator.chunks).toHaveLength(1)
    expect(bytesOf(accumulator.chunks[0] as ArrayBuffer)).toEqual([1, 2, 3, 4])
  })

  it('keeps every audio chunk in order in snapshots', () => {
    const accumulator = new RecordingAccumulator()
    accumulator.addChunk(bufferOf(1, 2))
    accumulator.addChunk(bufferOf(3, 4, 5))

    const snapshot = accumulator.snapshot()

    expect(snapshot.audioChunks).toHaveLength(2)
    expect(bytesOf(snapshot.audioChunks[0] as ArrayBuffer)).toEqual([1, 2])
    expect(bytesOf(snapshot.audioChunks[1] as ArrayBuffer)).toEqual([3, 4, 5])
  })

  it('uses audio duration until stopped and the hold time after markStopped', () => {
    const accumulator = new RecordingAccumulator()
    accumulator.addFrame(constantFrame(8_000, 0))

    expect(accumulator.snapshot()).toEqual({
      audioDurationSec: 0.5,
      wallTimeSec: 0.5,
      audioChunks: [],
    })

    accumulator.markStopped(1.5)
    expect(accumulator.snapshot()).toEqual({
      audioDurationSec: 0.5,
      wallTimeSec: 1.5,
      audioChunks: [],
    })
  })

  it('copies the chunk list into snapshots', () => {
    const accumulator = new RecordingAccumulator()
    accumulator.addChunk(bufferOf(1))
    const first = accumulator.snapshot()

    accumulator.addChunk(bufferOf(2))
    expect(first.audioChunks).toHaveLength(1)

    accumulator.reset()
    expect(first.audioChunks).toHaveLength(1)

    accumulator.addChunk(bufferOf(3))
    const second = accumulator.snapshot()
    accumulator.discardAudio()
    expect(second.audioChunks).toHaveLength(1)
  })

  it('resets samples, hold time, chunks, and all statistics', () => {
    const accumulator = new RecordingAccumulator()
    accumulator.addChunk(bufferOf(1, 2))
    accumulator.addFrame(constantFrame(4_000, 0))
    accumulator.addFrame(alternatingPeakFrame(4_000))
    accumulator.markStopped(2)

    accumulator.reset()

    expect(accumulator.sentSamples).toBe(0)
    expect(accumulator.wallTimeAtStopSec).toBe(0)
    expect(accumulator.chunks).toEqual([])
    expect(accumulator.audioDurationSec()).toBe(0)
    accumulator.addFrame(constantFrame(4_000, 0))
    const fresh = new RecordingAccumulator()
    fresh.addFrame(constantFrame(4_000, 0))
    expect(accumulator.audioStats()).toEqual(fresh.audioStats())
  })

  it('discards only audio chunks and keeps duration, hold time, and statistics', () => {
    const accumulator = new RecordingAccumulator()
    accumulator.addFrame(constantFrame(8_000, 1_000))
    accumulator.addChunk(bufferOf(1, 2))
    accumulator.markStopped(1.25)
    const stats = accumulator.audioStats()

    accumulator.discardAudio()

    expect(accumulator.chunks).toEqual([])
    expect(accumulator.sentSamples).toBe(8_000)
    expect(accumulator.wallTimeAtStopSec).toBe(1.25)
    expect(accumulator.audioDurationSec()).toBe(0.5)
    expect(accumulator.audioStats()).toEqual(stats)
  })
})
