import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The routing rules are the real ones: only the native endpoint list, the WebView device list, the
// store and the capture itself are replaced, so these tests pin which devices a start opens.
const harness = vi.hoisted(() => ({
  startCapture: vi.fn(),
  stopCapture: vi.fn(),
  listEndpoints: vi.fn(),
  enumerateDevices: vi.fn(),
  trace: [] as string[],
}))

vi.mock('@/services/audio', () => ({
  startCapture: (...args: unknown[]) => harness.startCapture(...args),
  stopCapture: () => harness.stopCapture(),
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string) => (
    command === 'list_capture_endpoints' ? harness.listEndpoints() : Promise.reject(new Error(`unexpected ${command}`))
  ),
}))
vi.mock('@/services/store', () => ({
  getSetting: async () => '',
  getSettingOrDefault: async () => '',
  setSetting: vi.fn(),
}))
vi.mock('@/services/debugLog', () => ({ addRuntimeEvent: vi.fn() }))

import { openRunCapture, type RunCaptureStep } from '../runCapture'
import { PreparedMicPlan } from '../preparedMicPlan'
import type { CaptureEndpoint, MicPlan } from '@/services/micRouting'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const CABLE = 'CABLE Output'
const USB = 'USB Microphone'
const HEADSET = 'Headset Microphone'

const endpoint = (name: string, extra: Partial<CaptureEndpoint> = {}): CaptureEndpoint => ({
  name,
  enumerator: extra.isVirtual ? 'ROOT' : 'USB',
  isVirtual: false,
  isDefault: false,
  isDefaultCommunications: false,
  ...extra,
})
const virtualDefault = endpoint(CABLE, { isVirtual: true, isDefault: true })
const usb = endpoint(USB, { isDefaultCommunications: true })
const headset = endpoint(HEADSET, { isDefaultCommunications: true })
const realDefault = endpoint(USB, { isDefault: true })
const web = (deviceId: string, label: string, groupId = `group-${deviceId}`) => ({
  deviceId, groupId, label, kind: 'audioinput',
})
const cableAlias = web('default', `Default - ${CABLE}`, 'cable')

/** What the system offers: native endpoints, WebView inputs and the label the default route opens. */
interface Scene {
  endpoints: CaptureEndpoint[]
  inputs: ReturnType<typeof web>[]
  defaultLabel: string
}

const scenes = {
  /** A virtual cable is the default and a USB microphone is the alternative the route names. */
  virtualWithUsb: {
    endpoints: [virtualDefault, usb],
    inputs: [cableAlias, web('usb-mic', USB, 'usb')],
    defaultLabel: CABLE,
  },
  virtualWithHeadset: {
    endpoints: [virtualDefault, headset],
    inputs: [cableAlias, web('headset', HEADSET, 'headset')],
    defaultLabel: CABLE,
  },
  virtualOnly: {
    endpoints: [virtualDefault],
    inputs: [cableAlias],
    defaultLabel: CABLE,
  },
  /** The WebView lists no alias for the default, so the route is unmapped until a stream is open. */
  unmapped: {
    endpoints: [virtualDefault, usb],
    inputs: [web('usb-mic', USB, 'usb')],
    defaultLabel: CABLE,
  },
  realDefault: {
    endpoints: [realDefault],
    inputs: [web('default', `Default - ${USB}`, 'usb'), web('usb-mic', USB, 'usb')],
    defaultLabel: USB,
  },
} satisfies Record<string, Scene>

const labels: Record<string, string> = { 'usb-mic': USB, headset: HEADSET }

function present(scene: Scene) {
  harness.listEndpoints.mockReset().mockResolvedValue(scene.endpoints)
  harness.enumerateDevices.mockReset().mockResolvedValue(scene.inputs)
  harness.startCapture.mockReset().mockImplementation(async (deviceId: string | undefined, ...rest: unknown[]) => {
    harness.trace.push(`open:${deviceId ?? 'default'}`)
    const options = rest[3] as { onStep?: (step: string) => void }
    options.onStep?.('gumRequested')
    return {
      label: deviceId ? labels[deviceId] ?? deviceId : scene.defaultLabel,
      deviceId: deviceId ?? 'default',
      groupId: 'group',
    }
  })
}

const opened = () => harness.startCapture.mock.calls.map(([id]) => (id as string | undefined) ?? 'default')

function callbacks() {
  return { onData: vi.fn(), onVolume: vi.fn(), onFrame: vi.fn() }
}

function start(overrides: Partial<Parameters<typeof openRunCapture>[0]> = {}) {
  return openRunCapture({
    selectedMicId: '',
    isCurrent: () => true,
    callbacks: callbacks(),
    noiseSuppression: () => true,
    micBoost: () => 'auto',
    preparedPlan: new PreparedMicPlan(),
    ...overrides,
  })
}

const avoided = (deviceId: string): MicPlan => ({
  deviceId, reason: 'virtual_avoided', avoidedName: CABLE, chosenName: labels[deviceId] ?? deviceId,
})

/** Lets every continuation that is ready run, without advancing any timer. */
const settle = () => new Promise<void>((done) => setTimeout(done, 0))

beforeEach(() => {
  harness.trace.length = 0
  harness.stopCapture.mockReset().mockImplementation(async () => { harness.trace.push('stop') })
  present(scenes.realDefault)
  vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: harness.enumerateDevices } })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('openRunCapture routes', () => {
  it('opens the selected microphone once, with no verification, and still waits for the endpoint list', async () => {
    present(scenes.virtualWithUsb)
    const endpoints = deferred<CaptureEndpoint[]>()
    harness.listEndpoints.mockReturnValueOnce(endpoints.promise)
    const prepared = new PreparedMicPlan()
    const opening = start({ selectedMicId: 'usb-mic', preparedPlan: prepared })

    await settle()
    let done = false
    void opening.opened.then(() => { done = true })
    await settle()
    expect(done, 'opened must wait for the endpoint list: the monitor classifies the source with it').toBe(false)

    endpoints.resolve(scenes.virtualWithUsb.endpoints)
    const result = await opening.opened

    expect(opened()).toEqual(['usb-mic'])
    expect(harness.stopCapture).not.toHaveBeenCalled()
    expect(harness.enumerateDevices).not.toHaveBeenCalled()
    expect(result).toEqual({
      captureResult: expect.objectContaining({ deviceId: 'usb-mic' }),
      plan: { deviceId: 'usb-mic', reason: 'explicit', avoidedName: '', chosenName: '' },
      endpoints: scenes.virtualWithUsb.endpoints,
    })
    expect(prepared.initial().deviceId, 'a selected microphone never touches the default route memory').toBe('')
  })

  it('opens a real default once and plans no reopen', async () => {
    const result = await start().opened

    expect(opened()).toEqual(['default'])
    expect(harness.stopCapture).not.toHaveBeenCalled()
    expect(result?.plan).toMatchObject({ deviceId: '', reason: 'default' })
    expect(result?.endpoints).toEqual(scenes.realDefault.endpoints)
  })

  it('opens the virtual default first, then the alternative, and opens the alternative directly the next time', async () => {
    present(scenes.virtualWithUsb)
    const prepared = new PreparedMicPlan()

    const first = await start({ preparedPlan: prepared }).opened

    expect(harness.trace).toEqual(['open:default', 'stop', 'open:usb-mic'])
    expect(first?.plan).toEqual(avoided('usb-mic'))
    expect(first?.captureResult.deviceId).toBe('usb-mic')
    expect(prepared.initial().deviceId).toBe('usb-mic')

    harness.trace.length = 0
    const second = await start({ preparedPlan: prepared }).opened

    expect(harness.trace).toEqual(['open:usb-mic'])
    expect(second?.plan).toEqual(avoided('usb-mic'))
  })

  it('retries an unmapped default with the label of the stream that opened, then opens the alternative directly', async () => {
    present(scenes.unmapped)
    const prepared = new PreparedMicPlan()

    const first = await start({ preparedPlan: prepared }).opened

    expect(harness.trace).toEqual(['open:default', 'stop', 'open:usb-mic'])
    expect(first?.plan).toEqual(avoided('usb-mic'))

    harness.trace.length = 0
    const second = await start({ preparedPlan: prepared }).opened

    // The WebView still lists no alias, so the route stays unmapped; the opened device is the
    // remembered one, which nothing contradicts, so it is kept instead of reopening the cable.
    expect(harness.trace).toEqual(['open:usb-mic'])
    expect(second?.plan.deviceId).toBe('usb-mic')
  })

  it('keeps an unmapped default that no retry can improve', async () => {
    present({ ...scenes.unmapped, defaultLabel: 'Unknown Input' })

    const result = await start().opened

    expect(harness.trace).toEqual(['open:default'])
    expect(result?.plan).toMatchObject({ deviceId: '', reason: 'unmapped' })
  })

  it('opens the default once when every input is virtual', async () => {
    present(scenes.virtualOnly)

    const result = await start().opened

    expect(harness.trace).toEqual(['open:default'])
    expect(result?.plan).toMatchObject({ deviceId: '', reason: 'virtual_no_alternative' })
  })

  it('does not fail the start when the remembered device is gone: it opens the verified route instead', async () => {
    present(scenes.virtualWithHeadset)
    const prepared = new PreparedMicPlan()
    prepared.remember(avoided('usb-mic'))
    const unplugged = new Error('Requested device not found')
    harness.startCapture.mockImplementationOnce(async (deviceId: string | undefined) => {
      harness.trace.push(`open:${deviceId}`)
      throw unplugged
    })

    const result = await start({ preparedPlan: prepared }).opened

    expect(harness.trace).toEqual(['open:usb-mic', 'open:headset'])
    expect(result?.plan).toEqual(avoided('headset'))
    expect(prepared.initial().deviceId, 'the vanished device is forgotten and the verified one kept').toBe('headset')
  })

  it('opens the system default when the remembered device is gone and no alternative is left', async () => {
    present(scenes.virtualOnly)
    const prepared = new PreparedMicPlan()
    prepared.remember(avoided('usb-mic'))
    harness.startCapture.mockRejectedValueOnce(new Error('Requested device not found'))

    const result = await start({ preparedPlan: prepared }).opened

    expect(opened()).toEqual(['usb-mic', 'default'])
    expect(result?.plan).toMatchObject({ deviceId: '', reason: 'virtual_no_alternative' })
    expect(prepared.initial().deviceId).toBe('')
  })

  it('fails the start with the error of the verified route, and forgets the remembered device', async () => {
    present(scenes.virtualWithHeadset)
    const prepared = new PreparedMicPlan()
    prepared.remember(avoided('usb-mic'))
    const refused = new Error('Permission denied')
    harness.startCapture
      .mockRejectedValueOnce(new Error('Requested device not found'))
      .mockRejectedValueOnce(refused)

    await expect(start({ preparedPlan: prepared }).opened).rejects.toBe(refused)

    expect(opened()).toEqual(['usb-mic', 'headset'])
    expect(prepared.initial().deviceId).toBe('')
  })

  it('reopens the default when the remembered virtual-default route no longer applies', async () => {
    present(scenes.realDefault)
    const prepared = new PreparedMicPlan()
    prepared.remember(avoided('usb-mic'))

    const result = await start({ preparedPlan: prepared }).opened

    expect(harness.trace).toEqual(['open:usb-mic', 'stop', 'open:default'])
    expect(result?.plan).toMatchObject({ deviceId: '', reason: 'default' })
    expect(prepared.initial()).toMatchObject({ deviceId: '', reason: 'default' })
  })

  it('does not reopen when the remembered device is still the verified route', async () => {
    present(scenes.virtualWithUsb)
    const prepared = new PreparedMicPlan()
    prepared.remember(avoided('usb-mic'))

    await start({ preparedPlan: prepared }).opened

    expect(harness.trace).toEqual(['open:usb-mic'])
  })

  it('replaces a remembered device with the one the verification now names', async () => {
    present(scenes.virtualWithHeadset)
    const prepared = new PreparedMicPlan()
    prepared.remember(avoided('usb-mic'))

    const result = await start({ preparedPlan: prepared }).opened

    expect(harness.trace).toEqual(['open:usb-mic', 'stop', 'open:headset'])
    expect(result?.plan.deviceId).toBe('headset')
    expect(prepared.initial().deviceId).toBe('headset')
  })
})

describe('openRunCapture start path', () => {
  it('requests the endpoint list and opens the capture in the same tick, before any answer', () => {
    harness.listEndpoints.mockReturnValue(new Promise(() => undefined))
    const callbacksForRun = callbacks()

    const opening = start({ callbacks: callbacksForRun, micBoost: () => '7.5', noiseSuppression: () => false })

    expect(harness.listEndpoints).toHaveBeenCalledTimes(1)
    expect(harness.startCapture).toHaveBeenCalledTimes(1)
    expect(harness.startCapture).toHaveBeenCalledWith(
      undefined,
      callbacksForRun.onData,
      callbacksForRun.onVolume,
      callbacksForRun.onFrame,
      { micBoost: '7.5', noiseSuppression: false, onStep: undefined },
    )
    expect(opening.inFlight(), 'the first open is the operation in flight from the first tick').toBeDefined()
  })

  it('opens the remembered device while neither the endpoint list nor the WebView devices have answered', () => {
    present(scenes.virtualWithUsb)
    harness.listEndpoints.mockReturnValue(new Promise(() => undefined))
    const prepared = new PreparedMicPlan()
    prepared.remember(avoided('usb-mic'))

    start({ preparedPlan: prepared })

    expect(opened()).toEqual(['usb-mic'])
    expect(harness.enumerateDevices).not.toHaveBeenCalled()
  })

  it('holds the result back until the endpoint list has arrived, even though the capture is open', async () => {
    const endpoints = deferred<CaptureEndpoint[]>()
    harness.listEndpoints.mockReturnValue(endpoints.promise)
    const opening = start()
    let done = false
    void opening.opened.then(() => { done = true })

    await settle()
    expect(harness.startCapture).toHaveBeenCalledTimes(1)
    expect(done).toBe(false)

    endpoints.resolve(scenes.realDefault.endpoints)
    await opening.opened
    expect(done).toBe(true)
  })

  it('reads the live noise suppression and boost again for the replacement open', async () => {
    present(scenes.virtualWithUsb)
    const noiseSuppression = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    const micBoost = vi.fn().mockReturnValueOnce('3').mockReturnValueOnce('10')

    await start({ noiseSuppression, micBoost }).opened

    expect(harness.startCapture.mock.calls.map(([, , , , options]) => options)).toEqual([
      expect.objectContaining({ noiseSuppression: false, micBoost: '3' }),
      expect.objectContaining({ noiseSuppression: true, micBoost: '10' }),
    ])
  })

  it('passes undefined for an empty device id', async () => {
    await start().opened

    expect(harness.startCapture).toHaveBeenCalledWith(
      undefined, expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Object),
    )
  })

  it('fails right away when a capture without a remembered device fails, without waiting for the endpoint list', async () => {
    harness.listEndpoints.mockReturnValue(new Promise(() => undefined))
    const refused = new Error('Permission denied')
    harness.startCapture.mockRejectedValueOnce(refused)

    await expect(start().opened).rejects.toBe(refused)
    expect(harness.startCapture).toHaveBeenCalledTimes(1)
  })

  it('fails right away when the selected microphone fails: it is a choice, not a remembered hint', async () => {
    const refused = new Error('Requested device not found')
    harness.startCapture.mockRejectedValueOnce(refused)

    await expect(start({ selectedMicId: 'usb-mic' }).opened).rejects.toBe(refused)
    expect(harness.startCapture).toHaveBeenCalledTimes(1)
  })
})

describe('openRunCapture while the run goes stale', () => {
  it('opens nothing when the run is already stale', async () => {
    const opening = start({ isCurrent: () => false })

    await expect(opening.opened).resolves.toBeNull()
    expect(harness.startCapture).not.toHaveBeenCalled()
    expect(harness.listEndpoints).not.toHaveBeenCalled()
  })

  it('returns null when the run becomes stale while the first capture opens', async () => {
    const capture = deferred<{ label: string }>()
    const current = { value: true }
    harness.startCapture.mockReturnValueOnce(capture.promise)
    const opening = start({ isCurrent: () => current.value })

    await settle()
    current.value = false
    capture.resolve({ label: USB })

    await expect(opening.opened).resolves.toBeNull()
    expect(harness.stopCapture).not.toHaveBeenCalled()
  })

  it('opens nothing more when the run becomes stale while the endpoint list is pending', async () => {
    present(scenes.virtualWithUsb)
    const endpoints = deferred<CaptureEndpoint[]>()
    harness.listEndpoints.mockReturnValue(endpoints.promise)
    const current = { value: true }
    const opening = start({ isCurrent: () => current.value })
    await settle()
    const firstOpen = opening.inFlight()

    current.value = false
    endpoints.resolve(scenes.virtualWithUsb.endpoints)

    await expect(opening.opened).resolves.toBeNull()
    expect(opened()).toEqual(['default'])
    expect(harness.stopCapture, 'stopping the stale capture is the cleanup path, which waits for inFlight').not.toHaveBeenCalled()
    expect(opening.inFlight()).toBe(firstOpen)
  })

  it('opens nothing more when the run becomes stale while the route is being verified', async () => {
    present(scenes.virtualWithUsb)
    const inputs = deferred<ReturnType<typeof web>[]>()
    harness.enumerateDevices.mockReturnValue(inputs.promise)
    const current = { value: true }
    const opening = start({ isCurrent: () => current.value })
    await vi.waitFor(() => expect(harness.enumerateDevices).toHaveBeenCalled())

    current.value = false
    inputs.resolve(scenes.virtualWithUsb.inputs)

    await expect(opening.opened).resolves.toBeNull()
    expect(opened()).toEqual(['default'])
    expect(harness.stopCapture).not.toHaveBeenCalled()
  })

  it('does not reopen when the run becomes stale during the stop of the replaced capture', async () => {
    present(scenes.virtualWithUsb)
    const stop = deferred<void>()
    harness.stopCapture.mockReturnValueOnce(stop.promise)
    const current = { value: true }
    const opening = start({ isCurrent: () => current.value })
    await vi.waitFor(() => expect(harness.stopCapture).toHaveBeenCalledTimes(1))

    current.value = false
    stop.resolve()

    await expect(opening.opened).resolves.toBeNull()
    expect(opened()).toEqual(['default'])
  })

  it('returns null and leaves the replacement open to its cleanup when the run becomes stale while it opens', async () => {
    present(scenes.virtualWithUsb)
    const replacement = deferred<{ label: string }>()
    harness.startCapture.mockImplementationOnce(async () => ({ label: CABLE, deviceId: 'default', groupId: 'cable' }))
    harness.startCapture.mockReturnValueOnce(replacement.promise)
    const current = { value: true }
    const opening = start({ isCurrent: () => current.value })
    await vi.waitFor(() => expect(opening.inFlight()).toBe(harness.startCapture.mock.results[1]?.value))

    current.value = false
    replacement.resolve({ label: USB })

    await expect(opening.opened).resolves.toBeNull()
    expect(harness.stopCapture, 'only the reopen stopped the first capture').toHaveBeenCalledTimes(1)
    expect(opening.inFlight(), 'the cleanup waits for this open before it stops the capture').toBe(
      harness.startCapture.mock.results[1].value,
    )
  })

  it('does not fall back to another device when the run is stale and the remembered capture fails', async () => {
    present(scenes.virtualWithHeadset)
    const prepared = new PreparedMicPlan()
    prepared.remember(avoided('usb-mic'))
    const failure = deferred<never>()
    harness.startCapture.mockReturnValueOnce(failure.promise)
    const current = { value: true }
    const opening = start({ preparedPlan: prepared, isCurrent: () => current.value })
    await settle()

    current.value = false
    const unplugged = new Error('Requested device not found')
    failure.reject(unplugged)

    await expect(opening.opened).rejects.toBe(unplugged)
    expect(harness.startCapture).toHaveBeenCalledTimes(1)
  })
})

describe('openRunCapture operation in flight', () => {
  it('reports the latest opening or stopping operation, the replacement open included', async () => {
    present(scenes.virtualWithUsb)
    const firstOpen = deferred<{ label: string }>()
    const stop = deferred<void>()
    const secondOpen = deferred<{ label: string }>()
    harness.startCapture
      .mockReturnValueOnce(firstOpen.promise)
      .mockReturnValueOnce(secondOpen.promise)
    harness.stopCapture.mockReturnValueOnce(stop.promise)
    const opening = start()

    expect(opening.inFlight()).toBe(firstOpen.promise)
    firstOpen.resolve({ label: CABLE })
    await vi.waitFor(() => expect(opening.inFlight()).toBe(stop.promise))
    stop.resolve()
    await vi.waitFor(() => expect(opening.inFlight()).toBe(secondOpen.promise))
    secondOpen.resolve({ label: USB })
    await opening.opened
  })
})

describe('openRunCapture step reports', () => {
  function recorded() {
    const steps: string[] = []
    const onStep = (step: RunCaptureStep) => { steps.push(step) }
    // The capture mock reports `gumRequested` itself, so the trace shows the real causal order.
    harness.stopCapture.mockImplementation(async () => { steps.push('stop') })
    return { steps, onStep }
  }

  it('marks the route as resolved only after the capture was requested and the endpoint list arrived', async () => {
    const endpoints = deferred<CaptureEndpoint[]>()
    harness.listEndpoints.mockReturnValue(endpoints.promise)
    const { steps, onStep } = recorded()
    const opening = start({ onStep })

    expect(steps).toEqual(['gumRequested'])
    endpoints.resolve(scenes.realDefault.endpoints)
    await opening.opened

    expect(steps).toEqual(['gumRequested', 'endpointsListed', 'micPlanResolved'])
  })

  it('reports the selected microphone the same way, with no web device step', async () => {
    const { steps, onStep } = recorded()

    await start({ selectedMicId: 'usb-mic', onStep }).opened

    expect(steps).toEqual(['gumRequested', 'endpointsListed', 'micPlanResolved'])
  })

  it('reports the web device step, the retry and the replacement open of a virtual default', async () => {
    present(scenes.virtualWithUsb)
    const { steps, onStep } = recorded()

    await start({ onStep }).opened

    expect(steps).toEqual([
      'gumRequested', 'endpointsListed', 'webDevicesListed', 'micPlanResolved', 'captureRetryStarted', 'stop', 'gumRequested',
    ])
  })

  it('reports the web device step again for the unmapped retry', async () => {
    present(scenes.unmapped)
    const { steps, onStep } = recorded()

    await start({ onStep }).opened

    expect(steps).toEqual([
      'gumRequested', 'endpointsListed', 'webDevicesListed', 'webDevicesListed',
      'micPlanResolved', 'captureRetryStarted', 'stop', 'gumRequested',
    ])
  })

  it('reports no retry when the route is kept', async () => {
    const { steps, onStep } = recorded()

    await start({ onStep }).opened

    expect(steps).not.toContain('captureRetryStarted')
  })
})
