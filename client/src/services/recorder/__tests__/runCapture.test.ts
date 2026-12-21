import { beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({
  startCapture: vi.fn(),
  stopCapture: vi.fn(),
  resolveMicPlan: vi.fn(),
}))

vi.mock('@/services/audio', () => ({
  startCapture: (...args: unknown[]) => harness.startCapture(...args),
  stopCapture: () => harness.stopCapture(),
}))
vi.mock('@/services/micRouting', () => ({
  resolveMicPlan: (...args: unknown[]) => harness.resolveMicPlan(...args),
}))

import { openRunCapture } from '../runCapture'
import type { CaptureEndpoint, MicPlan, MicPlanReason } from '@/services/micRouting'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function plan(reason: MicPlanReason = 'explicit', deviceId = 'device-1'): MicPlan {
  return { deviceId, reason, avoidedName: '', chosenName: '' }
}

const endpoints: CaptureEndpoint[] = [{
  name: 'USB Microphone',
  enumerator: 'USB',
  isVirtual: false,
  isDefault: false,
  isDefaultCommunications: true,
}]

function callbacks() {
  return {
    onData: vi.fn(),
    onVolume: vi.fn(),
    onFrame: vi.fn(),
  }
}

beforeEach(() => {
  harness.startCapture.mockReset().mockResolvedValue({ label: 'Microphone', deviceId: 'device-1', groupId: 'group-1' })
  harness.stopCapture.mockReset().mockResolvedValue(undefined)
  harness.resolveMicPlan.mockReset().mockResolvedValue({ plan: plan(), endpoints })
})

describe('openRunCapture', () => {
  it('opens the initial route with live noise suppression and returns the selected plan', async () => {
    const onData = vi.fn()
    const onVolume = vi.fn()
    const onFrame = vi.fn()
    const opening = openRunCapture({
      selectedMicId: 'device-1',
      isCurrent: () => true,
      callbacks: { onData, onVolume, onFrame },
      noiseSuppression: () => false,
    })

    const result = await opening.opened

    expect(harness.startCapture).toHaveBeenCalledWith('device-1', onData, onVolume, onFrame, false, undefined)
    expect(result).toEqual({
      captureResult: { label: 'Microphone', deviceId: 'device-1', groupId: 'group-1' },
      plan: plan(),
      endpoints,
    })
  })

  it('passes undefined for an empty device id', async () => {
    harness.resolveMicPlan.mockResolvedValueOnce({ plan: plan('default', ''), endpoints })
    const opening = openRunCapture({
      selectedMicId: '',
      isCurrent: () => true,
      callbacks: callbacks(),
      noiseSuppression: () => true,
    })

    await opening.opened

    expect(harness.startCapture).toHaveBeenCalledWith(
      undefined, expect.any(Function), expect.any(Function), expect.any(Function), true, undefined,
    )
  })

  it('does not open when the run is already stale', async () => {
    const opening = openRunCapture({
      selectedMicId: 'device-1',
      isCurrent: () => false,
      callbacks: callbacks(),
      noiseSuppression: () => true,
    })

    await expect(opening.opened).resolves.toBeNull()
    expect(harness.startCapture).not.toHaveBeenCalled()
  })

  it('returns null when the run becomes stale while opening', async () => {
    const capture = deferred<{ label: string }>()
    const current = { value: true }
    harness.startCapture.mockReturnValueOnce(capture.promise)
    const opening = openRunCapture({
      selectedMicId: 'device-1',
      isCurrent: () => current.value,
      callbacks: callbacks(),
      noiseSuppression: () => true,
    })

    await vi.waitFor(() => expect(harness.startCapture).toHaveBeenCalledTimes(1))
    current.value = false
    capture.resolve({ label: 'Microphone' })

    await expect(opening.opened).resolves.toBeNull()
  })

  it('retries an unmapped route with the label of the opened default', async () => {
    const stop = deferred<void>()
    harness.resolveMicPlan
      .mockResolvedValueOnce({ plan: plan('unmapped', ''), endpoints })
      .mockResolvedValueOnce({ plan: plan('virtual_avoided', 'usb-mic'), endpoints })
    harness.startCapture
      .mockResolvedValueOnce({ label: 'CABLE Output', deviceId: 'default', groupId: 'cable' })
      .mockResolvedValueOnce({ label: 'USB Microphone', deviceId: 'usb-mic', groupId: 'usb' })
    harness.stopCapture.mockReturnValueOnce(stop.promise)

    const opening = openRunCapture({
      selectedMicId: '',
      isCurrent: () => true,
      callbacks: callbacks(),
      noiseSuppression: () => true,
    })
    await vi.waitFor(() => expect(harness.stopCapture).toHaveBeenCalledTimes(1))
    expect(harness.startCapture).toHaveBeenCalledTimes(1)

    await vi.waitFor(() => expect(opening.inFlight()).not.toBeUndefined())
    expect(harness.startCapture).toHaveBeenCalledTimes(1)
    stop.resolve()
    const result = await opening.opened

    expect(harness.resolveMicPlan).toHaveBeenNthCalledWith(2, '', { openedDefaultLabel: 'CABLE Output' })
    expect(harness.startCapture).toHaveBeenCalledTimes(2)
    expect(result?.plan).toEqual(plan('virtual_avoided', 'usb-mic'))
    expect(result?.endpoints).toBe(endpoints)
  })

  it('reads noise suppression again for the replacement open', async () => {
    const stop = deferred<void>()
    const noiseSuppression = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    harness.resolveMicPlan
      .mockResolvedValueOnce({ plan: plan('unmapped', ''), endpoints })
      .mockResolvedValueOnce({ plan: plan('virtual_avoided', 'usb-mic'), endpoints })
    harness.startCapture
      .mockResolvedValueOnce({ label: 'CABLE Output', deviceId: 'default', groupId: 'cable' })
      .mockResolvedValueOnce({ label: 'USB Microphone', deviceId: 'usb-mic', groupId: 'usb' })
    harness.stopCapture.mockReturnValueOnce(stop.promise)
    const opening = openRunCapture({
      selectedMicId: '',
      isCurrent: () => true,
      callbacks: callbacks(),
      noiseSuppression,
    })
    await vi.waitFor(() => expect(harness.stopCapture).toHaveBeenCalledTimes(1))
    stop.resolve()
    await opening.opened

    expect(noiseSuppression).toHaveBeenCalledTimes(2)
    expect(harness.startCapture.mock.calls[0][4]).toBe(false)
    expect(harness.startCapture.mock.calls[1][4]).toBe(true)
  })

  it('does not retry when the initial route is not unmapped', async () => {
    harness.resolveMicPlan.mockResolvedValueOnce({ plan: plan('explicit', 'device-1'), endpoints })
    const opening = openRunCapture({
      selectedMicId: 'device-1',
      isCurrent: () => true,
      callbacks: callbacks(),
      noiseSuppression: () => true,
    })

    await opening.opened

    expect(harness.resolveMicPlan).toHaveBeenCalledTimes(1)
    expect(harness.startCapture).toHaveBeenCalledTimes(1)
  })

  it.each([
    { name: 'a non-avoided route', retry: plan('default', 'device-2') },
    { name: 'an avoided route without a device', retry: plan('virtual_avoided', '') },
  ])('does not retry when the retry route is $name', async ({ retry }) => {
    harness.resolveMicPlan
      .mockResolvedValueOnce({ plan: plan('unmapped', ''), endpoints })
      .mockResolvedValueOnce({ plan: retry, endpoints })
    const opening = openRunCapture({
      selectedMicId: '',
      isCurrent: () => true,
      callbacks: callbacks(),
      noiseSuppression: () => true,
    })

    await opening.opened

    expect(harness.startCapture).toHaveBeenCalledTimes(1)
  })

  it('does not stop or reopen when the run becomes stale during the retry lookup', async () => {
    const retry = deferred<{ plan: MicPlan; endpoints: CaptureEndpoint[] }>()
    const current = { value: true }
    harness.resolveMicPlan
      .mockResolvedValueOnce({ plan: plan('unmapped', ''), endpoints })
      .mockReturnValueOnce(retry.promise)
    harness.startCapture.mockResolvedValueOnce({ label: 'CABLE Output', deviceId: 'default', groupId: 'cable' })
    const opening = openRunCapture({
      selectedMicId: '',
      isCurrent: () => current.value,
      callbacks: callbacks(),
      noiseSuppression: () => true,
    })

    await vi.waitFor(() => expect(harness.resolveMicPlan).toHaveBeenCalledTimes(2))
    current.value = false
    retry.resolve({ plan: plan('virtual_avoided', 'usb-mic'), endpoints })

    const result = await opening.opened

    expect(harness.stopCapture).not.toHaveBeenCalled()
    expect(harness.startCapture).toHaveBeenCalledTimes(1)
    expect(result?.plan.reason).toBe('unmapped')
  })

  it('does not reopen after the run becomes stale during the retry stop', async () => {
    const stop = deferred<void>()
    const current = { value: true }
    harness.resolveMicPlan
      .mockResolvedValueOnce({ plan: plan('unmapped', ''), endpoints })
      .mockResolvedValueOnce({ plan: plan('virtual_avoided', 'usb-mic'), endpoints })
    harness.stopCapture.mockReturnValueOnce(stop.promise)
    const opening = openRunCapture({
      selectedMicId: '',
      isCurrent: () => current.value,
      callbacks: callbacks(),
      noiseSuppression: () => true,
    })
    await vi.waitFor(() => expect(harness.stopCapture).toHaveBeenCalledTimes(1))
    current.value = false
    stop.resolve()

    await expect(opening.opened).resolves.toBeNull()
    expect(harness.startCapture).toHaveBeenCalledTimes(1)
  })

  describe('step reports', () => {
    it('reports the resolved plan after it resolves and before the capture opens', async () => {
      const route = deferred<{ plan: MicPlan; endpoints: CaptureEndpoint[] }>()
      const trace: string[] = []
      harness.resolveMicPlan.mockReturnValueOnce(route.promise)
      harness.startCapture.mockImplementationOnce(async () => {
        trace.push('startCapture')
        return { label: 'Microphone', deviceId: 'device-1', groupId: 'group-1' }
      })
      const opening = openRunCapture({
        selectedMicId: 'device-1',
        isCurrent: () => true,
        callbacks: callbacks(),
        noiseSuppression: () => true,
        onStep: (step) => trace.push(step),
      })

      await Promise.resolve()
      expect(trace).toEqual([])
      route.resolve({ plan: plan(), endpoints })
      await opening.opened

      expect(trace).toEqual(['micPlanResolved', 'startCapture'])
    })

    it('forwards the callback to the route lookup and to the capture, on the retry too', async () => {
      const trace: string[] = []
      harness.resolveMicPlan
        .mockImplementationOnce(async (_id: string, options: { onStep?: (step: string) => void }) => {
          options.onStep?.('endpointsListed')
          return { plan: plan('unmapped', ''), endpoints }
        })
        .mockImplementationOnce(async (_id: string, options: { onStep?: (step: string) => void }) => {
          options.onStep?.('webDevicesListed')
          return { plan: plan('virtual_avoided', 'usb-mic'), endpoints }
        })
      harness.startCapture
        .mockImplementationOnce(async (...args: unknown[]) => {
          (args[5] as (step: string) => void)('gumResolved')
          return { label: 'CABLE Output', deviceId: 'default', groupId: 'cable' }
        })
        .mockImplementationOnce(async (...args: unknown[]) => {
          (args[5] as (step: string) => void)('workletLoaded')
          return { label: 'USB Microphone', deviceId: 'usb-mic', groupId: 'usb' }
        })
      harness.stopCapture.mockImplementationOnce(async () => { trace.push('stopCapture') })
      const opening = openRunCapture({
        selectedMicId: '',
        isCurrent: () => true,
        callbacks: callbacks(),
        noiseSuppression: () => true,
        onStep: (step) => trace.push(step),
      })

      await opening.opened

      expect(trace).toEqual([
        'endpointsListed',
        'micPlanResolved',
        'gumResolved',
        'webDevicesListed',
        'captureRetryStarted',
        'stopCapture',
        'workletLoaded',
      ])
    })

    it.each([
      { name: 'the route is not unmapped', first: plan('explicit', 'device-1'), retry: null },
      { name: 'the retry route is not virtual', first: plan('unmapped', ''), retry: plan('default', '') },
    ])('does not report a retry when $name', async ({ first, retry }) => {
      const trace: string[] = []
      harness.resolveMicPlan.mockResolvedValueOnce({ plan: first, endpoints })
      if (retry) harness.resolveMicPlan.mockResolvedValueOnce({ plan: retry, endpoints })
      const opening = openRunCapture({
        selectedMicId: '',
        isCurrent: () => true,
        callbacks: callbacks(),
        noiseSuppression: () => true,
        onStep: (step) => trace.push(step),
      })

      await opening.opened

      expect(trace).toEqual(['micPlanResolved'])
    })
  })

  it('reports the latest opening or stopping operation in flight', async () => {
    const firstOpen = deferred<{ label: string }>()
    const stop = deferred<void>()
    const secondOpen = deferred<{ label: string }>()
    harness.resolveMicPlan
      .mockResolvedValueOnce({ plan: plan('unmapped', ''), endpoints })
      .mockResolvedValueOnce({ plan: plan('virtual_avoided', 'usb-mic'), endpoints })
    harness.startCapture
      .mockReturnValueOnce(firstOpen.promise)
      .mockReturnValueOnce(secondOpen.promise)
    harness.stopCapture.mockReturnValueOnce(stop.promise)
    const opening = openRunCapture({
      selectedMicId: '',
      isCurrent: () => true,
      callbacks: callbacks(),
      noiseSuppression: () => true,
    })

    await vi.waitFor(() => expect(opening.inFlight()).toBe(firstOpen.promise))
    firstOpen.resolve({ label: 'CABLE Output' })
    await vi.waitFor(() => expect(opening.inFlight()).toBe(stop.promise))
    stop.resolve()
    await vi.waitFor(() => expect(opening.inFlight()).toBe(secondOpen.promise))
    secondOpen.resolve({ label: 'USB Microphone' })
    await opening.opened
  })

  it('reports no operation while the route lookup is still pending', async () => {
    const route = deferred<{ plan: MicPlan; endpoints: CaptureEndpoint[] }>()
    harness.resolveMicPlan.mockReturnValueOnce(route.promise)
    const opening = openRunCapture({
      selectedMicId: 'device-1',
      isCurrent: () => true,
      callbacks: callbacks(),
      noiseSuppression: () => true,
    })

    expect(opening.inFlight()).toBeUndefined()
    route.resolve({ plan: plan(), endpoints })
    await expect(opening.opened).resolves.not.toBeNull()
  })
})
