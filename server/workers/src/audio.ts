export const SAMPLE_RATE = 16_000
export const CHANNELS = 1
export const BYTES_PER_SAMPLE = 2
export const MAX_FRAME_BYTES = 32 * 1024 * 1024
export const MAX_PCM_BYTES = 10 * 1024 * 1024
export const MAX_AUDIO_SECONDS = 305
export const MIN_AUDIO_SECONDS = 0.3
export const SILENCE_PEAK = 0.01

export type PcmChunk = Uint8Array<ArrayBuffer>

export function durationSeconds(byteLength: number): number {
  return Math.floor(byteLength / (BYTES_PER_SAMPLE * CHANNELS)) / SAMPLE_RATE
}

export function roundDuration(seconds: number): number {
  return Math.round(seconds * 100) / 100
}

export function pcmIsSilent(chunks: readonly PcmChunk[]): boolean {
  let peak = 0
  let pendingByte: number | null = null

  for (const chunk of chunks) {
    let offset = 0
    if (pendingByte !== null && chunk.byteLength > 0) {
      const raw = pendingByte | ((chunk[0] ?? 0) << 8)
      const sample = Math.abs(raw >= 0x8000 ? raw - 0x10000 : raw) / 32768
      if (sample > peak) peak = sample
      if (peak >= SILENCE_PEAK) return false
      pendingByte = null
      offset = 1
    }

    const sampleBytes = chunk.byteLength - ((chunk.byteLength - offset) % BYTES_PER_SAMPLE)
    for (; offset < sampleBytes; offset += BYTES_PER_SAMPLE) {
      const raw = (chunk[offset] ?? 0) | ((chunk[offset + 1] ?? 0) << 8)
      const sample = Math.abs(raw >= 0x8000 ? raw - 0x10000 : raw) / 32768
      if (sample > peak) peak = sample
      if (peak >= SILENCE_PEAK) return false
    }

    if (offset < chunk.byteLength) {
      pendingByte = chunk[offset] ?? null
    }
  }

  return true
}

export function pcmBlob(chunks: readonly PcmChunk[]): Blob {
  if (chunks.length === 0) return new Blob([], { type: 'audio/raw' })

  const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  let remainingBytes = totalBytes - (totalBytes % BYTES_PER_SAMPLE)
  const parts: BlobPart[] = []
  for (const chunk of chunks) {
    if (remainingBytes === 0) break
    const length = Math.min(chunk.byteLength, remainingBytes)
    if (length > 0) parts.push(chunk.subarray(0, length))
    remainingBytes -= length
  }

  return new Blob(parts, { type: 'audio/raw' })
}
