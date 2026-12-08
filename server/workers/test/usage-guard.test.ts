import { env } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { utcDay, type ChargeInput } from '../src/usage-guard'

function newStub() {
  return env.USAGE_GUARD.getByName(`test-${crypto.randomUUID()}`)
}

function charge(stub: ReturnType<typeof newStub>, input: Partial<ChargeInput> = {}) {
  return stub.charge({
    ipHash: 'ip-hash',
    deviceHash: 'device-hash',
    seconds: 1,
    ...input,
  })
}

describe('UsageGuard', () => {
  it('lets the last clip through and rejects the next call after the counter reaches the limit', async () => {
    const stub = newStub()

    await expect(charge(stub, { seconds: 1199 })).resolves.toEqual({ status: 'ok' })
    await expect(charge(stub, { seconds: 2 })).resolves.toEqual({ status: 'ok' })
    await expect(charge(stub, { seconds: 1 })).resolves.toEqual({
      status: 'quota_exceeded',
      reason: 'device',
    })
  })

  it('applies device, IP, and global limits independently', async () => {
    const deviceLimited = newStub()
    await expect(charge(deviceLimited, { seconds: 1200 })).resolves.toEqual({ status: 'ok' })
    await expect(charge(deviceLimited, { seconds: 1 })).resolves.toEqual({
      status: 'quota_exceeded',
      reason: 'device',
    })

    const ipLimited = newStub()
    await expect(charge(ipLimited, { seconds: 3600, ipHash: 'shared-ip', deviceHash: 'device-a' }))
      .resolves.toEqual({ status: 'ok' })
    await expect(charge(ipLimited, { seconds: 1, ipHash: 'shared-ip', deviceHash: 'device-b' }))
      .resolves.toEqual({ status: 'quota_exceeded', reason: 'ip' })

    const globalLimited = newStub()
    await expect(charge(globalLimited, { seconds: 14400, ipHash: 'ip-a', deviceHash: 'device-a' }))
      .resolves.toEqual({ status: 'ok' })
    await expect(charge(globalLimited, { seconds: 1, ipHash: 'ip-b', deviceHash: 'device-b' }))
      .resolves.toEqual({ status: 'quota_exceeded', reason: 'global' })
  })

  it('keeps different device buckets separate', async () => {
    const stub = newStub()
    await expect(charge(stub, { deviceHash: 'device-a', ipHash: 'ip-a', seconds: 1200 }))
      .resolves.toEqual({ status: 'ok' })
    await expect(charge(stub, { deviceHash: 'device-b', ipHash: 'ip-b', seconds: 1 }))
      .resolves.toEqual({ status: 'ok' })
    await expect(charge(stub, { deviceHash: 'device-a', ipHash: 'ip-c', seconds: 1 }))
      .resolves.toEqual({ status: 'quota_exceeded', reason: 'device' })
  })

  it('serializes boundary charges and does not mutate other counters after a rejection', async () => {
    const concurrent = newStub()
    await expect(charge(concurrent, { seconds: 1199 })).resolves.toEqual({ status: 'ok' })
    const results = await Promise.all([
      charge(concurrent, { seconds: 1 }),
      charge(concurrent, { seconds: 1 }),
    ])
    expect(results.filter((result) => result.status === 'ok')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'quota_exceeded')).toHaveLength(1)

    const rejected = newStub()
    await expect(charge(rejected, { seconds: 14399, deviceHash: 'device-a', ipHash: 'ip-a' }))
      .resolves.toEqual({ status: 'ok' })
    await expect(charge(rejected, { seconds: 1, deviceHash: 'device-a', ipHash: 'ip-b' }))
      .resolves.toEqual({ status: 'quota_exceeded', reason: 'device' })
    await expect(charge(rejected, { seconds: 1, deviceHash: 'device-b', ipHash: 'ip-b' }))
      .resolves.toEqual({ status: 'ok' })
  })

  it('uses a new UTC date key for the next day', () => {
    expect(utcDay(Date.parse('2026-12-07T23:59:59.000Z'))).toBe('2026-12-07')
    expect(utcDay(Date.parse('2026-12-08T00:00:00.000Z'))).toBe('2026-12-08')
  })

  it('starts fresh counters on the next UTC date for the same DO buckets', async () => {
    const stub = newStub()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-07T12:00:00.000Z'))
      await expect(charge(stub, { seconds: 1200, ipHash: 'rollover-ip', deviceHash: 'rollover-device' }))
        .resolves.toEqual({ status: 'ok' })
      vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'))
      await expect(charge(stub, { seconds: 1200, ipHash: 'rollover-ip', deviceHash: 'rollover-device' }))
        .resolves.toEqual({ status: 'ok' })
    } finally {
      vi.useRealTimers()
    }
  })

})
