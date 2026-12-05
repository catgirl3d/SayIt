import { describe, expect, it } from 'vitest'
import { formatElapsed } from '@/components/history/useRecordingPlayback'

describe('formatElapsed', () => {
  const cases: Array<[number, string]> = [
    [0, '00:00'],
    [5, '00:05'],
    [59.9, '00:59'],
    [61, '01:01'],
    [3600, '60:00'],
    [-3, '00:00'],
    [Number.NaN, '00:00'],
    [Number.POSITIVE_INFINITY, '00:00'],
  ]

  it.each(cases)('formats %s seconds as %s', (value, expected) => {
    expect(formatElapsed(value)).toBe(expected)
  })
})
