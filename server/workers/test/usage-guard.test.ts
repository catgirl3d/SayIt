import { env, runInDurableObject } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { utcDay, type ChargeDecision, type ChargeInput } from '../src/usage-guard'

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

const DAY_BUCKETS: Array<[deviceHash: string, ipHash: string]> = [
  ['device-a', 'ip-a'],
  ['device-b', 'ip-a'],
  ['device-c', 'ip-a'],
  ['device-d', 'ip-b'],
  ['device-e', 'ip-b'],
  ['device-f', 'ip-b'],
  ['device-g', 'ip-c'],
  ['device-h', 'ip-c'],
  ['device-i', 'ip-c'],
  ['device-j', 'ip-d'],
  ['device-k', 'ip-d'],
  ['device-l', 'ip-d'],
]

async function chargeFullDay(
  stub: ReturnType<typeof newStub>,
): Promise<ChargeDecision[]> {
  const results: ChargeDecision[] = []
  for (const [deviceHash, ipHash] of DAY_BUCKETS) {
    results.push(await charge(stub, { seconds: 1200, deviceHash, ipHash }))
  }
  return results
}

const FULL_DAY_EXHAUSTION = {
  day: '2026-12-08',
  usedSeconds: 14400,
  limitSeconds: 14400,
  devices: 12,
  ips: 4,
}

// Writes a counter row directly, simulating usage recorded before the limit was lowered.
async function seedCounter(
  stub: ReturnType<typeof newStub>,
  scope: 'device' | 'global',
  bucketKey: string,
  seconds: number,
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    state.storage.sql.exec(
      'INSERT INTO quota_counters(day, scope, bucket_key, seconds) VALUES (?, ?, ?, ?)',
      '2026-12-08',
      scope,
      bucketKey,
      seconds,
    )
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
      .resolves.toMatchObject({ status: 'ok' })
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
      .resolves.toMatchObject({ status: 'ok' })
  })

  it('serializes concurrent charges at the global budget boundary and alerts only the winner', async () => {
    const stub = newStub()
    const requests = [
      { deviceHash: 'global-device-a', ipHash: 'global-ip-a' },
      { deviceHash: 'global-device-b', ipHash: 'global-ip-b' },
    ]
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'))
      await seedCounter(stub, 'global', '', 14399)

      const results = await Promise.all(requests.map((request) => charge(stub, {
        ...request,
        seconds: 1,
      })))
      expect(results.filter((result) => result.status === 'ok')).toHaveLength(1)
      expect(results.filter((result) => result.status === 'quota_exceeded')).toHaveLength(1)

      const winnerIndex = results.findIndex((result) => result.status === 'ok')
      expect(winnerIndex).toBeGreaterThanOrEqual(0)
      expect(results[winnerIndex]).toEqual({
        status: 'ok',
        budgetExhausted: {
          day: '2026-12-08',
          usedSeconds: 14400,
          limitSeconds: 14400,
          devices: 1,
          ips: 1,
        },
      })
      expect(results[1 - winnerIndex]).toEqual({ status: 'quota_exceeded', reason: 'global' })
      expect(results[1 - winnerIndex]).not.toHaveProperty('budgetExhausted')

      const counters = await runInDurableObject(stub, async (_instance, state) => state.storage.sql
        .exec(
          'SELECT scope, bucket_key, seconds FROM quota_counters WHERE day = ? ORDER BY scope, bucket_key',
          '2026-12-08',
        )
        .toArray())
      expect(counters).toEqual([
        { scope: 'device', bucket_key: requests[winnerIndex]?.deviceHash, seconds: 1 },
        { scope: 'global', bucket_key: '', seconds: 14400 },
        { scope: 'ip', bucket_key: requests[winnerIndex]?.ipHash, seconds: 1 },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not report budget exhaustion for an accepted charge below the global limit', async () => {
    const stub = newStub()
    const result = await charge(stub, { seconds: 600, deviceHash: 'device-a', ipHash: 'ip-a' })
    expect(result).toEqual({ status: 'ok' })
    expect(result.budgetExhausted).toBeUndefined()
  })

  it('rejects a charge that exceeds the remaining global budget without changing counters', async () => {
    const stub = newStub()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'))
      await seedCounter(stub, 'global', '', 14399)

      const result = await charge(stub, {
        seconds: 2,
        deviceHash: 'device-new',
        ipHash: 'ip-new',
      })
      expect(result).toEqual({
        status: 'quota_exceeded',
        reason: 'global',
        budgetExhausted: {
          day: '2026-12-08',
          usedSeconds: 14399,
          limitSeconds: 14400,
          devices: 0,
          ips: 0,
        },
      })

      const counters = await runInDurableObject(stub, async (_instance, state) => state.storage.sql
        .exec('SELECT scope, bucket_key, seconds FROM quota_counters WHERE day = ? ORDER BY scope, bucket_key', '2026-12-08')
        .toArray())
      expect(counters).toEqual([{ scope: 'global', bucket_key: '', seconds: 14399 }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('allows a charge that exactly fits the remaining global budget', async () => {
    const stub = newStub()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'))
      await seedCounter(stub, 'global', '', 14399)

      await expect(charge(stub, {
        seconds: 1,
        deviceHash: 'device-new',
        ipHash: 'ip-new',
      })).resolves.toEqual({
        status: 'ok',
        budgetExhausted: {
          day: '2026-12-08',
          usedSeconds: 14400,
          limitSeconds: 14400,
          devices: 1,
          ips: 1,
        },
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not repeat an alert after a global remainder rejection on the same UTC day', async () => {
    const stub = newStub()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'))
      await seedCounter(stub, 'global', '', 14399)

      const firstRejection = await charge(stub, {
        seconds: 2,
        deviceHash: 'device-first',
        ipHash: 'ip-first',
      })
      expect(firstRejection.budgetExhausted).toMatchObject({
        day: '2026-12-08',
        usedSeconds: 14399,
        limitSeconds: 14400,
      })

      const secondRejection = await charge(stub, {
        seconds: 2,
        deviceHash: 'device-second',
        ipHash: 'ip-second',
      })
      expect(secondRejection).toEqual({ status: 'quota_exceeded', reason: 'global' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks the charge that reaches the global limit exactly with today\'s device and IP counts', async () => {
    const stub = newStub()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'))
      const results = await chargeFullDay(stub)
      expect(results.slice(0, -1)).toEqual(
        DAY_BUCKETS.slice(0, -1).map(() => ({ status: 'ok' })),
      )
      expect(results.at(-1)).toEqual({
        status: 'ok',
        budgetExhausted: FULL_DAY_EXHAUSTION,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not repeat the budget alert on later calls in the same UTC day', async () => {
    const stub = newStub()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'))
      await chargeFullDay(stub)

      const globalRejection = await charge(stub, {
        seconds: 1,
        deviceHash: 'device-new',
        ipHash: 'ip-new',
      })
      expect(globalRejection).toEqual({ status: 'quota_exceeded', reason: 'global' })
      expect(globalRejection.budgetExhausted).toBeUndefined()

      const deviceRejection = await charge(stub, {
        seconds: 1,
        deviceHash: 'device-a',
        ipHash: 'ip-new',
      })
      expect(deviceRejection).toEqual({ status: 'quota_exceeded', reason: 'device' })
      expect(deviceRejection.budgetExhausted).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports budget exhaustion again on the next UTC day', async () => {
    const stub = newStub()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-07T12:00:00.000Z'))
      const firstDay = await chargeFullDay(stub)
      expect(firstDay.at(-1)?.budgetExhausted?.day).toBe('2026-12-07')

      vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'))
      const secondDay = await chargeFullDay(stub)
      expect(secondDay.at(-1)).toEqual({
        status: 'ok',
        budgetExhausted: FULL_DAY_EXHAUSTION,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports exhaustion on the first rejection when the global counter was already full without an alert', async () => {
    const stub = newStub()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'))
      await seedCounter(stub, 'global', '', 14400)

      const firstRejection = await charge(stub, {
        seconds: 1,
        deviceHash: 'device-new',
        ipHash: 'ip-new',
      })
      expect(firstRejection).toEqual({
        status: 'quota_exceeded',
        reason: 'global',
        budgetExhausted: {
          day: '2026-12-08',
          usedSeconds: 14400,
          limitSeconds: 14400,
          devices: 0,
          ips: 0,
        },
      })

      const secondRejection = await charge(stub, {
        seconds: 1,
        deviceHash: 'device-next',
        ipHash: 'ip-next',
      })
      expect(secondRejection).toEqual({ status: 'quota_exceeded', reason: 'global' })
      expect(secondRejection.budgetExhausted).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports exhaustion on a device rejection when the global counter was already full without an alert', async () => {
    const stub = newStub()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'))
      await seedCounter(stub, 'global', '', 14400)
      await seedCounter(stub, 'device', 'device-a', 1200)

      const deviceRejection = await charge(stub, {
        seconds: 1,
        deviceHash: 'device-a',
        ipHash: 'ip-new',
      })
      expect(deviceRejection).toEqual({
        status: 'quota_exceeded',
        reason: 'device',
        budgetExhausted: {
          day: '2026-12-08',
          usedSeconds: 14400,
          limitSeconds: 14400,
          devices: 1,
          ips: 0,
        },
      })
    } finally {
      vi.useRealTimers()
    }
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
