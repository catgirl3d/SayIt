import { describe, expect, it } from 'vitest'
import { MAX_RECORDING_SEC, normalizeRecorderAiMinDurationSec } from '../types'

describe('normalizeRecorderAiMinDurationSec', () => {
  it.each([
    { name: 'NaN', value: NaN, expected: 0 },
    { name: 'undefined', value: undefined, expected: 0 },
    { name: 'unparseable text', value: 'not a number', expected: 0 },
    { name: 'a negative threshold', value: -5, expected: 0 },
    { name: 'zero', value: 0, expected: 0 },
    { name: 'a fractional threshold', value: 2.5, expected: 2.5 },
    { name: 'a numeric string', value: '10', expected: 10 },
    { name: 'the recording limit', value: MAX_RECORDING_SEC, expected: MAX_RECORDING_SEC },
    { name: 'a threshold above the recording limit', value: MAX_RECORDING_SEC + 1, expected: MAX_RECORDING_SEC },
  ])('normalizes $name to $expected', ({ value, expected }) => {
    expect(normalizeRecorderAiMinDurationSec(value)).toBe(expected)
  })
})
