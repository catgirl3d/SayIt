import { describe, expect, it } from 'vitest'
import { StartHandshake } from '../startHandshake'

describe('start handshake', () => {
  it('starts idle and ignores a stop request outside a start', () => {
    const handshake = new StartHandshake()

    expect(handshake.isStarting()).toBe(false)
    expect(handshake.requestStop()).toBe(false)
    expect(handshake.release()).toBe(false)
  })

  it('latches a stop request during a start and returns it once on release', () => {
    const handshake = new StartHandshake()
    handshake.begin()

    expect(handshake.isStarting()).toBe(true)
    expect(handshake.requestStop()).toBe(true)
    expect(handshake.requestStop()).toBe(true)

    expect(handshake.release()).toBe(true)
    expect(handshake.isStarting()).toBe(false)
    expect(handshake.release()).toBe(false)
  })

  it('exposes a latched stop request without releasing the start', () => {
    const handshake = new StartHandshake()
    handshake.begin()

    expect(handshake.isStopRequested()).toBe(false)
    expect(handshake.requestStop()).toBe(true)
    expect(handshake.isStopRequested()).toBe(true)
    expect(handshake.isStarting()).toBe(true)
  })

  it('releases without a stop request', () => {
    const handshake = new StartHandshake()
    handshake.begin()

    expect(handshake.release()).toBe(false)
    expect(handshake.isStarting()).toBe(false)
  })

  it('drops a deferred stop but keeps the start lock', () => {
    const handshake = new StartHandshake()
    handshake.begin()
    handshake.requestStop()

    handshake.dropStopRequest()

    expect(handshake.isStarting()).toBe(true)
    expect(handshake.release()).toBe(false)
  })

  it('resets the lock and any deferred stop', () => {
    const handshake = new StartHandshake()
    handshake.begin()
    handshake.requestStop()

    handshake.reset()

    expect(handshake.isStarting()).toBe(false)
    expect(handshake.requestStop()).toBe(false)
    expect(handshake.release()).toBe(false)
  })

  it('begins a new start without the previous deferred stop', () => {
    const handshake = new StartHandshake()
    handshake.begin()
    handshake.requestStop()

    handshake.begin()

    expect(handshake.isStarting()).toBe(true)
    expect(handshake.release()).toBe(false)
  })
})
