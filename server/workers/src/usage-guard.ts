import { DurableObject } from 'cloudflare:workers'
import { getQuotaLimits } from './config'
import { hashPrefix, writeLog } from './logger'
import type { QuotaLimits, WorkerEnv } from './config'

export interface ChargeInput {
  ipHash: string
  deviceHash: string
  seconds: number
}

export type ChargeDecision =
  | { status: 'ok' }
  | { status: 'quota_exceeded'; reason: 'device' | 'ip' | 'global' }

const CREATE_TABLE = `
  CREATE TABLE IF NOT EXISTS quota_counters (
    day TEXT NOT NULL,
    scope TEXT NOT NULL,
    bucket_key TEXT NOT NULL,
    seconds INTEGER NOT NULL,
    PRIMARY KEY (day, scope, bucket_key)
  )
`

export function utcDay(timestamp = Date.now()): string {
  return new Date(timestamp).toISOString().slice(0, 10)
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function validateChargeInput(input: ChargeInput): void {
  if (
    typeof input.ipHash !== 'string'
    || input.ipHash.length === 0
    || typeof input.deviceHash !== 'string'
    || input.deviceHash.length === 0
    || !isPositiveFinite(input.seconds)
  ) {
    throw new Error('Invalid usage charge input')
  }
}

export class UsageGuard extends DurableObject<WorkerEnv> {
  private readonly limits: QuotaLimits

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env)
    this.limits = getQuotaLimits(env)
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(CREATE_TABLE)
    })
  }

  async charge(input: ChargeInput): Promise<ChargeDecision> {
    validateChargeInput(input)

    const day = utcDay()
    const decision = this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM quota_counters WHERE day < ?', day)

      const readUsed = (scope: string, bucketKey: string): number => {
        const row = this.ctx.storage.sql
          .exec('SELECT seconds FROM quota_counters WHERE day = ? AND scope = ? AND bucket_key = ?', day, scope, bucketKey)
          .toArray()[0]
        return row ? Number(row.seconds) : 0
      }

      const deviceUsed = readUsed('device', input.deviceHash)
      const chargeSeconds = Math.ceil(input.seconds)
      if (deviceUsed >= this.limits.deviceSeconds) {
        return { status: 'quota_exceeded', reason: 'device' } as const
      }

      const ipUsed = readUsed('ip', input.ipHash)
      if (ipUsed >= this.limits.ipSeconds) {
        return { status: 'quota_exceeded', reason: 'ip' } as const
      }

      const globalUsed = readUsed('global', '')
      if (globalUsed >= this.limits.globalSeconds) {
        return { status: 'quota_exceeded', reason: 'global' } as const
      }

      const addSeconds = (scope: string, bucketKey: string): void => {
        this.ctx.storage.sql.exec(
          `INSERT INTO quota_counters(day, scope, bucket_key, seconds)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(day, scope, bucket_key)
           DO UPDATE SET seconds = seconds + excluded.seconds`,
          day,
          scope,
          bucketKey,
          chargeSeconds,
        )
      }

      addSeconds('device', input.deviceHash)
      addSeconds('ip', input.ipHash)
      addSeconds('global', '')
      return { status: 'ok' } as const
    })

    writeLog('info', {
      event: 'quota_charge',
      decision: decision.status,
      reason: decision.status === 'quota_exceeded' ? decision.reason : undefined,
      seconds: Math.ceil(input.seconds),
      ip_hash: hashPrefix(input.ipHash),
      device_hash: hashPrefix(input.deviceHash),
    })

    return decision
  }

}
