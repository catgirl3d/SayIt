import { beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({ resolveMicPlan: vi.fn() }))

vi.mock('@/services/micRouting', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/micRouting')>(),
  resolveMicPlan: (...args: unknown[]) => harness.resolveMicPlan(...args),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@/services/store', () => ({ getSettingOrDefault: vi.fn(), getSetting: vi.fn(), setSetting: vi.fn() }))
vi.mock('@/services/debugLog', () => ({ addRuntimeEvent: vi.fn() }))

import type { MicPlan } from '@/services/micRouting'
import { PreparedMicPlan } from '../preparedMicPlan'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const avoided = (deviceId: string): MicPlan => ({
  deviceId, reason: 'virtual_avoided', avoidedName: 'CABLE Output', chosenName: deviceId,
})
const resolved = (plan: MicPlan) => ({ plan, endpoints: [] })

beforeEach(() => {
  harness.resolveMicPlan.mockReset().mockResolvedValue(resolved(avoided('usb-mic')))
})

describe('PreparedMicPlan', () => {
  it('starts as the system default, which needs no lookup', () => {
    expect(new PreparedMicPlan().initial()).toEqual({ deviceId: '', reason: 'default', avoidedName: '', chosenName: '' })
  })

  it('takes the plan of the full default-route resolution when refreshed', async () => {
    const prepared = new PreparedMicPlan()

    await prepared.refresh()

    expect(harness.resolveMicPlan).toHaveBeenCalledWith('')
    expect(prepared.initial()).toEqual(avoided('usb-mic'))
  })

  it('remembers a verified plan and forgets it again', () => {
    const prepared = new PreparedMicPlan()

    prepared.remember(avoided('headset'))
    expect(prepared.initial().deviceId).toBe('headset')

    prepared.forget()
    expect(prepared.initial().deviceId).toBe('')
  })

  it('keeps what it had while a refresh is pending, and when the refresh fails', async () => {
    const prepared = new PreparedMicPlan()
    prepared.remember(avoided('headset'))
    const lookup = deferred<ReturnType<typeof resolved>>()
    harness.resolveMicPlan.mockReturnValueOnce(lookup.promise)

    const refreshing = prepared.refresh()
    expect(prepared.initial().deviceId).toBe('headset')
    lookup.reject(new Error('native unavailable'))

    await expect(refreshing).rejects.toThrow('native unavailable')
    expect(prepared.initial().deviceId).toBe('headset')
  })

  it.each([
    { name: 'a plan was verified', change: (prepared: PreparedMicPlan) => prepared.remember(avoided('headset')), expected: 'headset' },
    { name: 'the remembered plan was forgotten', change: (prepared: PreparedMicPlan) => prepared.forget(), expected: '' },
    { name: 'a newer refresh started', change: (prepared: PreparedMicPlan) => { harness.resolveMicPlan.mockResolvedValueOnce(resolved(avoided('newer'))); void prepared.refresh() }, expected: 'newer' },
  ])('drops a refresh that lands after $name', async ({ change, expected }) => {
    const prepared = new PreparedMicPlan()
    const older = deferred<ReturnType<typeof resolved>>()
    harness.resolveMicPlan.mockReturnValueOnce(older.promise)

    const refreshing = prepared.refresh()
    change(prepared)
    older.resolve(resolved(avoided('older')))
    await refreshing
    await vi.waitFor(() => expect(prepared.initial().deviceId).toBe(expected))

    expect(prepared.initial().deviceId).toBe(expected)
  })
})
