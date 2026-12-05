import { describe, expect, it } from 'vitest'
import { formatClockTime, formatElapsed } from '@/lib/timeFormat'

describe('formatClockTime', () => {
  const cases = [
    { name: 'single-digit fields', date: new Date(2026, 0, 2, 3, 4, 5), expected: '03:04:05' },
    { name: 'two-digit fields', date: new Date(2026, 0, 2, 23, 59, 58), expected: '23:59:58' },
  ]

  it.each(cases)('formats $name as $expected', ({ date, expected }) => {
    expect(formatClockTime(date.getTime())).toBe(expected)
  })
})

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
