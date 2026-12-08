import { describe, expect, it } from 'vitest'
import {
  durationSeconds,
  pcmBlob,
  pcmIsSilent,
  roundDuration,
} from '../src/audio'
import { pcm } from './helpers'

describe('raw PCM handling', () => {
  it('calculates 16 kHz linear16 duration', () => {
    expect(durationSeconds(16_000)).toBe(0.5)
    expect(roundDuration(0.1234)).toBe(0.12)
  })

  it('treats zero PCM and sub-threshold PCM as silent', () => {
    expect(pcmIsSilent([new Uint8Array(pcm(0.5, 0))])).toBe(true)
    expect(pcmIsSilent([new Uint8Array(pcm(0.5, 300))])).toBe(true)
    expect(pcmIsSilent([new Uint8Array(pcm(0.5, 400))])).toBe(false)
    expect(pcmIsSilent([new Uint8Array([0x00]), new Uint8Array([0x40])])).toBe(false)
  })

  it('builds an audio/raw blob and drops an incomplete sample byte', async () => {
    const blob = pcmBlob([new Uint8Array([1, 2]), new Uint8Array([3])])
    expect(blob.type).toBe('audio/raw')
    expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([1, 2])

    const splitSample = pcmBlob([new Uint8Array([0x00]), new Uint8Array([0x40]), new Uint8Array()])
    expect(Array.from(new Uint8Array(await splitSample.arrayBuffer()))).toEqual([0x00, 0x40])
  })
})
