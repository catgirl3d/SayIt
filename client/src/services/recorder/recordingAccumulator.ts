import { PCM_SAMPLE_RATE } from '../pcmFormat'
import type { StopOptions } from '../transcription/types'

// Not named AudioStats: websocket.ts already exports a type with that name.
type StopAudioStats = NonNullable<StopOptions['audioStats']>

const SILENCE_RMS_THRESHOLD = 0.01

export interface FrameLevel {
  rms: number
  framePeak: number
}

export interface RecordingSnapshot {
  audioDurationSec: number
  wallTimeSec: number
  audioChunks: ArrayBuffer[]
}

/** Normalized RMS and peak magnitude of one PCM frame. */
export function measurePcmFrame(frame: Int16Array): FrameLevel {
  let sum = 0
  let framePeakRaw = 0
  for (let i = 0; i < frame.length; i++) {
    const s = frame[i]
    sum += s * s
    const amp = s < 0 ? -s : s
    if (amp > framePeakRaw) framePeakRaw = amp
  }
  const rms = Math.sqrt(sum / frame.length) / 32768
  const framePeak = framePeakRaw / 32768
  return { rms, framePeak }
}

/**
 * Recording measurements for one recording lifecycle. Values are reset when a recording
 * starts, not when returning to idle: after stop, the timeout safety net, the overlay's
 * processing fallback duration, and late-result paths still read them.
 */
export class RecordingAccumulator {
  // These three fields are public only so the recorder test seam can seed them; production
  // code changes them through the methods below.
  sentSamples = 0
  chunks: ArrayBuffer[] = []
  /** Wall time captured at stopRecording — used for history durationSec so it
   *  matches what the user saw on the overlay (not inflated by backend latency). */
  wallTimeAtStopSec = 0
  private stats = {
    rmsSum: 0,
    peakRms: 0,
    peakAmplitude: 0,
    silentFrames: 0,
    totalFrames: 0,
  }

  reset(): void {
    this.sentSamples = 0
    this.wallTimeAtStopSec = 0
    this.chunks = []
    this.stats.rmsSum = 0
    this.stats.peakRms = 0
    this.stats.peakAmplitude = 0
    this.stats.silentFrames = 0
    this.stats.totalFrames = 0
  }

  addChunk(buffer: ArrayBuffer): void {
    this.chunks.push(buffer.slice(0))
  }

  addFrame(frame: Int16Array): FrameLevel {
    this.sentSamples += frame.length
    const level = measurePcmFrame(frame)
    this.stats.totalFrames++
    this.stats.rmsSum += level.rms
    if (level.rms > this.stats.peakRms) this.stats.peakRms = level.rms
    if (level.framePeak > this.stats.peakAmplitude) this.stats.peakAmplitude = level.framePeak
    if (level.rms < SILENCE_RMS_THRESHOLD) this.stats.silentFrames++
    return level
  }

  markStopped(wallTimeSec: number): void {
    this.wallTimeAtStopSec = wallTimeSec
  }

  discardAudio(): void {
    this.chunks = []
  }

  audioDurationSec(): number {
    return this.sentSamples > 0 ? this.sentSamples / PCM_SAMPLE_RATE : 0
  }

  snapshot(): RecordingSnapshot {
    const audioDurationSec = this.audioDurationSec()
    return {
      audioDurationSec,
      wallTimeSec: this.wallTimeAtStopSec > 0 ? this.wallTimeAtStopSec : audioDurationSec,
      audioChunks: this.chunks.slice(),
    }
  }

  audioStats(): StopAudioStats | undefined {
    if (this.stats.totalFrames === 0) return undefined
    return {
      avgRms: Math.round((this.stats.rmsSum / this.stats.totalFrames) * 10000) / 10000,
      peakRms: Math.round(this.stats.peakRms * 10000) / 10000,
      peakAmplitude: Math.round(this.stats.peakAmplitude * 10000) / 10000,
      silenceRatio: Math.round((this.stats.silentFrames / this.stats.totalFrames) * 1000) / 1000,
      totalFrames: this.stats.totalFrames,
    }
  }
}
