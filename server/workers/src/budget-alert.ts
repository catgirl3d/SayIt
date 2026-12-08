import { writeLog } from './logger'
import type { WorkerConfig } from './config'
import type { BudgetExhaustion } from './usage-guard'

const TELEGRAM_API_BASE = 'https://api.telegram.org'
const ALERT_TIMEOUT_MS = 10_000
const ONE_DAY_MS = 86_400_000

// Sub-minute limits (e.g. short test deploys) would round to "0 min", so they are shown in seconds.
function formatSeconds(seconds: number): string {
  return seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`
}

// The quota resets at 00:00 UTC on the day after the exhausted UTC day. With a time zone,
// the same instant is also shown as local wall-clock time, so daylight saving is applied by Intl.
function formatResetTime(day: string, timeZone: string | null): string {
  if (timeZone === null) return '00:00 UTC'

  const resetInstant = Date.parse(`${day}T00:00:00Z`) + ONE_DAY_MS
  const localTime = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(resetInstant)
  return `${localTime} ${timeZone} (00:00 UTC)`
}

export function formatBudgetAlert(exhaustion: BudgetExhaustion, timeZone: string | null): string {
  return [
    'SayIt Worker: the free daily budget is used up.',
    `UTC day: ${exhaustion.day}`,
    `Used: ${formatSeconds(exhaustion.usedSeconds)} of ${formatSeconds(exhaustion.limitSeconds)}`,
    `Distinct devices today: ${exhaustion.devices}, IPs: ${exhaustion.ips}`,
    `Free dictations are refused until ${formatResetTime(exhaustion.day, timeZone)}. To turn the server off, set SERVER_DISABLED to true and deploy.`,
  ].join('\n')
}

function telegramAccepted(payload: unknown): boolean {
  return typeof payload === 'object'
    && payload !== null
    && (payload as { ok?: unknown }).ok === true
}

export async function sendBudgetAlert(
  target: WorkerConfig['telegramAlert'],
  exhaustion: BudgetExhaustion,
  timeZone: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (target === null) {
    writeLog('info', { event: 'budget_alert', result: 'not_configured' })
    return
  }

  try {
    const response = await fetchImpl(`${TELEGRAM_API_BASE}/bot${target.botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: target.chatId,
        text: formatBudgetAlert(exhaustion, timeZone),
      }),
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
    })

    if (!response.ok) {
      writeLog('warn', { event: 'budget_alert', result: 'failed', status: response.status })
      return
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      writeLog('warn', { event: 'budget_alert', result: 'failed', status: null })
      return
    }

    if (!telegramAccepted(payload)) {
      writeLog('warn', { event: 'budget_alert', result: 'failed', status: response.status })
      return
    }

    writeLog('info', { event: 'budget_alert', result: 'sent' })
  } catch {
    writeLog('warn', { event: 'budget_alert', result: 'failed', status: null })
  }
}
