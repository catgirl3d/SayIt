import { describe, expect, it } from 'vitest'
import { createStartTimeline } from '../startTimeline'

/** A clock the test moves by hand. */
function clock(start: number) {
  const state = { value: start }
  return { now: () => state.value, set: (value: number) => { state.value = value } }
}

describe('createStartTimeline', () => {
  it('records marks as whole milliseconds since the origin', () => {
    const time = clock(1000)
    const timeline = createStartTimeline(1000, time.now)
    time.set(1012.4)
    timeline.mark('startEntered')
    time.set(1030.6)
    timeline.mark('overlayRequested')
    expect(timeline.marks()).toEqual({ startEntered: 12, overlayRequested: 31 })
  })

  it('keeps the first value when a mark is reached again', () => {
    const time = clock(0)
    const timeline = createStartTimeline(0, time.now)
    time.set(10)
    timeline.mark('gumResolved')
    time.set(90)
    timeline.mark('gumResolved')
    expect(timeline.marks()).toEqual({ gumResolved: 10 })
  })

  it('lists the marks in the order they were reached', () => {
    const time = clock(0)
    const timeline = createStartTimeline(0, time.now)
    for (const name of ['listening', 'startEntered', 'gumRequested'] as const) {
      time.set(time.now() + 5)
      timeline.mark(name)
    }
    expect(Object.keys(timeline.marks())).toEqual(['listening', 'startEntered', 'gumRequested'])
  })

  it('leaves out a mark that was not reached', () => {
    const timeline = createStartTimeline(0, () => 3)
    timeline.mark('startEntered')
    expect(timeline.marks()).not.toHaveProperty('webDevicesListed')
    expect(createStartTimeline(0, () => 3).marks()).toEqual({})
  })

  it('hands out a snapshot that later marks cannot change', () => {
    const time = clock(0)
    const timeline = createStartTimeline(0, time.now)
    timeline.mark('startEntered')
    const written = timeline.marks()
    time.set(40)
    timeline.mark('fullContextReady')
    expect(written).toEqual({ startEntered: 0 })
    expect(timeline.marks()).toEqual({ startEntered: 0, fullContextReady: 40 })
  })

  it('reads performance.now when no clock is given', () => {
    const origin = performance.now()
    const timeline = createStartTimeline(origin)
    timeline.mark('startEntered')
    expect(timeline.marks().startEntered).toBeGreaterThanOrEqual(0)
  })
})
