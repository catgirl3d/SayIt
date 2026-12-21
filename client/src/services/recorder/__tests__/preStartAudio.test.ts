import { describe, expect, it } from 'vitest'
import { PreStartAudioBuffer } from '../preStartAudio'

function chunk(bytes: number) {
  return new ArrayBuffer(bytes)
}

describe('pre-start audio buffer', () => {
  it('sends buffered chunks to the provider in arrival order and then clears itself', () => {
    const buffer = new PreStartAudioBuffer()
    const first = chunk(2)
    const second = chunk(4)
    buffer.push(first)
    buffer.push(second)

    const sent: ArrayBuffer[] = []
    buffer.flush((audio) => sent.push(audio))

    expect(sent).toHaveLength(2)
    expect(sent[0]).toBe(first)
    expect(sent[1]).toBe(second)
    expect(buffer.length).toBe(0)

    buffer.flush((audio) => sent.push(audio))
    expect(sent).toHaveLength(2)
  })

  it('discards buffered audio without sending it', () => {
    const buffer = new PreStartAudioBuffer()
    const audio = chunk(2)
    buffer.push(audio)
    expect(buffer.length).toBe(1)

    buffer.discard()

    expect(buffer.length).toBe(0)
    const sent: ArrayBuffer[] = []
    buffer.flush((item) => sent.push(item))
    expect(sent).toHaveLength(0)
  })
})
