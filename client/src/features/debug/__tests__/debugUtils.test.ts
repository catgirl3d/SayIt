import { describe, expect, it } from 'vitest'
import { getPTTLabel, joinPCMChunks, parsePTTEvent } from '../debugUtils'

function rawBytes(pcm: Int16Array): number[] {
  return Array.from(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength))
}

describe('joinPCMChunks', () => {
  it('joins even chunks in order and keeps an exact-length buffer', () => {
    const pcm = joinPCMChunks([
      new Uint8Array([1, 2, 3, 4]).buffer,
      new Uint8Array([5, 6]).buffer,
    ])

    expect(pcm).not.toBeNull()
    expect(rawBytes(pcm!)).toEqual([1, 2, 3, 4, 5, 6])
    expect(pcm!.buffer.byteLength).toBe(6)
  })

  it('drops a trailing odd byte', () => {
    const pcm = joinPCMChunks([
      new Uint8Array([1, 2, 3]).buffer,
      new Uint8Array([4, 5]).buffer,
    ])

    expect(pcm).not.toBeNull()
    expect(rawBytes(pcm!)).toEqual([1, 2, 3, 4])
    expect(pcm!.buffer.byteLength).toBe(4)
  })

  it('returns null for empty input', () => {
    expect(joinPCMChunks([])).toBeNull()
  })

  it('returns null for a single byte', () => {
    expect(joinPCMChunks([new Uint8Array([7]).buffer])).toBeNull()
  })
})

describe('parsePTTEvent', () => {
  function parse(message: string) {
    return parsePTTEvent({ time: 1, level: 'info', source: 'ptt', message })
  }

  it.each([
    { kind: 'down', label: 'DOWN' },
    { kind: 'up', label: 'UP' },
    { kind: 'hands_free', label: 'HANDS-FREE' },
    { kind: 'ask_down', label: 'ASK AI DOWN' },
    { kind: 'ask_up', label: 'ASK AI UP' },
  ] as const)('puts the $kind key event on the timeline as $label', ({ kind, label }) => {
    expect(parse(`event:${kind}`)?.kind).toBe(kind)
    expect(getPTTLabel(kind)).toBe(label)
  })

  it('leaves out the outcome of a key event and other messages', () => {
    expect(parse('event:ask_down accepted')).toBeNull()
    expect(parse('toggle -> startRecording')).toBeNull()
  })
})
