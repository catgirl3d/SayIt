import { describe, expect, it, vi } from 'vitest'
import { formatBudgetAlert, sendBudgetAlert } from '../src/budget-alert'
import type { BudgetExhaustion } from '../src/usage-guard'

const TOKEN = '123456:fake-token'
const CHAT_ID = '555000111'
const TARGET = { botToken: TOKEN, chatId: CHAT_ID }

const EXHAUSTION: BudgetExhaustion = {
  day: '2026-12-08',
  usedSeconds: 14401,
  limitSeconds: 14400,
  devices: 14,
  ips: 5,
}

function startLogSpies() {
  return {
    log: vi.spyOn(console, 'log').mockImplementation(() => undefined),
    warn: vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    error: vi.spyOn(console, 'error').mockImplementation(() => undefined),
  }
}

function restoreLogSpies(spies: ReturnType<typeof startLogSpies>): void {
  spies.log.mockRestore()
  spies.warn.mockRestore()
  spies.error.mockRestore()
}

function logEntries(calls: unknown[][]): Record<string, unknown>[] {
  return calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>)
}

function fetchMock(handler: () => Promise<Response>) {
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => handler())
}

describe('formatBudgetAlert', () => {
  it('includes the UTC day, rounded minutes, and both distinct counts', () => {
    const text = formatBudgetAlert(EXHAUSTION, null)
    expect(text).toContain('SayIt Worker')
    expect(text).toContain('UTC day: 2026-12-08')
    expect(text).toContain('Used: 240 min of 240 min')
    expect(text).toContain('Distinct devices today: 14, IPs: 5')
  })

  it('prints a sub-minute limit in seconds instead of rounding it to 0 min', () => {
    const text = formatBudgetAlert({ ...EXHAUSTION, usedSeconds: 1560, limitSeconds: 15 }, null)
    expect(text).toContain('Used: 26 min of 15 s')
  })

  it('switches from seconds to minutes at exactly 60 seconds', () => {
    const text = formatBudgetAlert({ ...EXHAUSTION, usedSeconds: 59, limitSeconds: 60 }, null)
    expect(text).toContain('Used: 59 s of 1 min')
  })

  it('states only the UTC reset when no time zone is configured', () => {
    const text = formatBudgetAlert(EXHAUSTION, null)
    expect(text).toContain('refused until 00:00 UTC.')
    expect(text).not.toContain('Europe/Kyiv')
  })

  it('adds the local reset time in winter, when Kyiv is UTC+2', () => {
    const text = formatBudgetAlert(EXHAUSTION, 'Europe/Kyiv')
    expect(text).toContain('refused until 02:00 Europe/Kyiv (00:00 UTC).')
  })

  it('adds the local reset time in summer, when Kyiv is UTC+3', () => {
    const text = formatBudgetAlert({ ...EXHAUSTION, day: '2026-07-08' }, 'Europe/Kyiv')
    expect(text).toContain('refused until 03:00 Europe/Kyiv (00:00 UTC).')
  })
})

describe('sendBudgetAlert', () => {
  it('logs not_configured and skips the fetch when the target is null', async () => {
    const spies = startLogSpies()
    const fetchImpl = fetchMock(async () => new Response('', { status: 200 }))
    try {
      await sendBudgetAlert(null, EXHAUSTION, null, fetchImpl as unknown as typeof fetch)
      expect(fetchImpl).not.toHaveBeenCalled()
      expect(logEntries(spies.log.mock.calls)).toContainEqual(
        expect.objectContaining({ event: 'budget_alert', result: 'not_configured' }),
      )
      expect(spies.warn).not.toHaveBeenCalled()
    } finally {
      restoreLogSpies(spies)
    }
  })

  it('posts the message once and logs sent on success', async () => {
    const spies = startLogSpies()
    const fetchImpl = fetchMock(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    try {
      await sendBudgetAlert(TARGET, EXHAUSTION, 'Europe/Kyiv', fetchImpl as unknown as typeof fetch)
      expect(fetchImpl).toHaveBeenCalledTimes(1)

      const [url, init] = fetchImpl.mock.calls[0]
      expect(String(url)).toBe('https://api.telegram.org/bot123456:fake-token/sendMessage')
      expect(init?.method).toBe('POST')
      expect(init?.signal).toBeDefined()
      const body = JSON.parse(String(init?.body)) as { chat_id: string, text: string }
      expect(body).toEqual({
        chat_id: CHAT_ID,
        text: formatBudgetAlert(EXHAUSTION, 'Europe/Kyiv'),
      })
      expect(body.text).toContain('refused until 02:00 Europe/Kyiv (00:00 UTC).')

      expect(logEntries(spies.log.mock.calls)).toContainEqual(
        expect.objectContaining({ event: 'budget_alert', result: 'sent' }),
      )
      expect(spies.warn).not.toHaveBeenCalled()
    } finally {
      restoreLogSpies(spies)
    }
  })

  it.each<[string, () => Promise<Response>, number | null]>([
    ['an HTTP 500 response', async () => new Response('server error', { status: 500 }), 500],
    ['an HTTP 200 response with ok false', async () => new Response(JSON.stringify({ ok: false }), { status: 200 }), 200],
    ['a non-JSON body', async () => new Response('not json', { status: 200 }), null],
    ['a rejecting fetch', async () => {
      throw new Error('network down')
    }, null],
  ])('resolves and logs a failed budget alert for $0 with status $2', async (_label, handler, expectedStatus) => {
    const spies = startLogSpies()
    try {
      await expect(sendBudgetAlert(
        TARGET,
        EXHAUSTION,
        null,
        fetchMock(handler) as unknown as typeof fetch,
      )).resolves.toBeUndefined()
      expect(logEntries(spies.warn.mock.calls)).toContainEqual(
        expect.objectContaining({
          event: 'budget_alert',
          result: 'failed',
          status: expectedStatus,
        }),
      )
    } finally {
      restoreLogSpies(spies)
    }
  })

  it('never logs the bot token, chat id, or request URL', async () => {
    const spies = startLogSpies()
    try {
      await sendBudgetAlert(null, EXHAUSTION, null, fetchMock(async () => new Response('', { status: 200 })) as unknown as typeof fetch)
      await sendBudgetAlert(
        TARGET,
        EXHAUSTION,
        'Europe/Kyiv',
        fetchMock(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch,
      )
      await sendBudgetAlert(
        TARGET,
        EXHAUSTION,
        null,
        fetchMock(async () => {
          throw new Error('network down')
        }) as unknown as typeof fetch,
      )

      const lines = [
        ...spies.log.mock.calls,
        ...spies.warn.mock.calls,
        ...spies.error.mock.calls,
      ].map(([line]) => String(line))
      expect(lines.length).toBeGreaterThan(0)
      for (const line of lines) {
        expect(line).not.toContain('fake-token')
        expect(line).not.toContain(CHAT_ID)
        expect(line).not.toContain('api.telegram.org')
      }
    } finally {
      restoreLogSpies(spies)
    }
  })
})
