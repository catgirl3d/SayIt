import { DurableObject } from 'cloudflare:workers'
import { getQuotaLimits } from './config'
import { hashPrefix, writeLog } from './logger'
import type { QuotaLimits, WorkerEnv } from './config'

export interface ChargeInput {
  ipHash: string
  deviceHash: string
  seconds: number
}

export interface BudgetExhaustion {
  day: string
  usedSeconds: number
  limitSeconds: number
  devices: number
  ips: number
}

export type ChargeDecision =
  | { status: 'ok'; budgetExhausted?: BudgetExhaustion }
  | {
    status: 'quota_exceeded'
    reason: 'device' | 'ip' | 'global'
    budgetExhausted?: BudgetExhaustion
  }

const CREATE_COUNTERS_TABLE = `
  CREATE TABLE IF NOT EXISTS quota_counters (
    day TEXT NOT NULL,
    scope TEXT NOT NULL,
    bucket_key TEXT NOT NULL,
    seconds INTEGER NOT NULL,
    PRIMARY KEY (day, scope, bucket_key)
  )
`

const CREATE_ALERTS_TABLE = `
  CREATE TABLE IF NOT EXISTS budget_alerts (
    day TEXT PRIMARY KEY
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
      ctx.storage.sql.exec(CREATE_COUNTERS_TABLE)
      ctx.storage.sql.exec(CREATE_ALERTS_TABLE)
    })
  }

  async charge(input: ChargeInput): Promise<ChargeDecision> {
    validateChargeInput(input)

    const day = utcDay()
    const decision = this.ctx.storage.transactionSync((): ChargeDecision => {
      this.ctx.storage.sql.exec('DELETE FROM quota_counters WHERE day < ?', day)
      this.ctx.storage.sql.exec('DELETE FROM budget_alerts WHERE day < ?', day)

      const readUsed = (scope: string, bucketKey: string): number => {
        const row = this.ctx.storage.sql
          .exec('SELECT seconds FROM quota_counters WHERE day = ? AND scope = ? AND bucket_key = ?', day, scope, bucketKey)
          .toArray()[0]
        return row ? Number(row.seconds) : 0
      }

      const chargeSeconds = Math.ceil(input.seconds)
      const deviceUsed = readUsed('device', input.deviceHash)
      const ipUsed = readUsed('ip', input.ipHash)
      const globalUsed = readUsed('global', '')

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

      let result: ChargeDecision
      if (deviceUsed >= this.limits.deviceSeconds) {
        result = { status: 'quota_exceeded', reason: 'device' }
      } else if (ipUsed >= this.limits.ipSeconds) {
        result = { status: 'quota_exceeded', reason: 'ip' }
      } else if (globalUsed + chargeSeconds > this.limits.globalSeconds) {
        result = { status: 'quota_exceeded', reason: 'global' }
      } else {
        addSeconds('device', input.deviceHash)
        addSeconds('ip', input.ipHash)
        addSeconds('global', '')
        result = { status: 'ok' }
      }

      // Alert when the global budget is full or a rejected charge does not fit
      // in the remaining budget. The counter is read after the decision so the
      // alert describes the stored usage, not the rejected charge.
      const usedSeconds = readUsed('global', '')
      const globalRejected = result.status === 'quota_exceeded' && result.reason === 'global'
      if (usedSeconds < this.limits.globalSeconds && !globalRejected) return result

      const marked = this.ctx.storage.sql
        .exec('INSERT OR IGNORE INTO budget_alerts(day) VALUES (?)', day)
      if (marked.rowsWritten === 0) return result

      const countBuckets = (scope: string): number => {
        const row = this.ctx.storage.sql
          .exec('SELECT COUNT(*) AS count FROM quota_counters WHERE day = ? AND scope = ?', day, scope)
          .toArray()[0]
        return row ? Number(row.count) : 0
      }

      return {
        ...result,
        budgetExhausted: {
          day,
          usedSeconds,
          limitSeconds: this.limits.globalSeconds,
          devices: countBuckets('device'),
          ips: countBuckets('ip'),
        },
      }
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
