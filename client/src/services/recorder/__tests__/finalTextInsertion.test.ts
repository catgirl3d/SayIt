import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PasteResult, ProbeResult } from '../PasteService'
import type { TextInsertionPorts, TextInsertionServices } from '../finalTextInsertion'

const harness = vi.hoisted(() => ({ addRuntimeEvent: vi.fn() }))

vi.mock('@/services/debugLog', () => ({
  addRuntimeEvent: (...args: unknown[]) => harness.addRuntimeEvent(...args),
}))

import { RecorderSettings } from '../recorderSettings'
import { insertFinalText } from '../finalTextInsertion'

const EDITABLE: ProbeResult = {
  editable: true,
  hwnd: '0x1',
  process: 'Editor',
  detail: 'editable',
}

const NOT_EDITABLE: ProbeResult = { ...EDITABLE, editable: false, detail: 'not_editable' }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

/** Lets pending promise callbacks run, so a test can tell "still waiting" from "not yet checked". */
async function flushPromises() {
  for (let round = 0; round < 20; round++) await Promise.resolve()
}

function logged(message: string) {
  return harness.addRuntimeEvent.mock.calls.filter(([, , text]) => text === message)
}

function createServices(overrides: {
  probe?: ProbeResult
  getProbeResult?: () => Promise<ProbeResult>
  pasteText?: (text: string, probe?: ProbeResult, restore?: boolean) => Promise<PasteResult>
  disableEscapeAction?: () => Promise<void>
} = {}) {
  const probe = overrides.probe ?? EDITABLE
  const getProbeResult = vi.fn(overrides.getProbeResult ?? (async () => probe))
  const pasteText = vi.fn(overrides.pasteText ?? (async (): Promise<PasteResult> => ({
    ok: true,
    strategy: 'send_input',
  })))
  const disableEscapeAction = vi.fn(overrides.disableEscapeAction ?? (async () => {}))
  const services: TextInsertionServices = {
    overlay: { disableEscapeAction },
    paste: { getProbeResult, pasteText },
    settings: new RecorderSettings(),
  }
  return { services, getProbeResult, pasteText, disableEscapeAction }
}

function createPorts(overrides: Partial<TextInsertionPorts> = {}) {
  const isRunCurrent = vi.fn(overrides.isRunCurrent ?? (() => true))
  const closeCancelWindow = vi.fn(overrides.closeCancelWindow ?? (() => {}))
  const waitForModifierRelease = vi.fn(overrides.waitForModifierRelease ?? (async () => {}))
  const ports: TextInsertionPorts = { isRunCurrent, closeCancelWindow, waitForModifierRelease }
  return { ports, isRunCurrent, closeCancelWindow, waitForModifierRelease }
}

beforeEach(() => {
  harness.addRuntimeEvent.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('insertFinalText', () => {
  it('runs probe, modifier wait, cancel close, Esc disable and paste in order', async () => {
    const events: string[] = []
    const services = createServices({
      getProbeResult: async () => {
        events.push('probe')
        return EDITABLE
      },
      pasteText: async (text, probe, protectClipboard) => {
        events.push('paste')
        expect(text).toBe('hello')
        expect(probe).toEqual(EDITABLE)
        expect(protectClipboard).toBe(true)
        return { ok: true, strategy: 'send_input' }
      },
      disableEscapeAction: async () => {
        events.push('disable')
      },
    })
    const ports = createPorts({
      waitForModifierRelease: async () => {
        events.push('wait')
      },
      closeCancelWindow: () => {
        events.push('close')
      },
    })

    const outcome = await insertFinalText(
      { runId: 41, text: 'hello', probe: null, receivedAt: Date.now() },
      services.services,
      ports.ports,
    )

    expect(outcome).toEqual({ status: 'inserted' })
    expect(events).toEqual(['probe', 'wait', 'close', 'disable', 'paste'])
    expect(services.getProbeResult).toHaveBeenCalledTimes(1)
  })

  it('returns stale without a Paste decision when the run ends during the probe', async () => {
    let current = true
    const services = createServices({
      getProbeResult: async () => {
        current = false
        return NOT_EDITABLE
      },
    })
    const ports = createPorts({ isRunCurrent: () => current })

    const outcome = await insertFinalText(
      { runId: 42, text: 'hello', probe: null, receivedAt: Date.now() },
      services.services,
      ports.ports,
    )

    expect(outcome).toEqual({ status: 'stale' })
    expect(logged('Paste decision')).toHaveLength(0)
  })

  it('returns stale without pasting when the run ends during disableEscapeAction', async () => {
    let current = true
    const services = createServices({
      disableEscapeAction: async () => {
        current = false
      },
    })
    const ports = createPorts({ isRunCurrent: () => current })

    const outcome = await insertFinalText(
      { runId: 43, text: 'hello', probe: EDITABLE, receivedAt: Date.now() },
      services.services,
      ports.ports,
    )

    expect(outcome).toEqual({ status: 'stale' })
    expect(services.pasteText).not.toHaveBeenCalled()
  })

  it('returns stale without outcome logs when the run ends during paste', async () => {
    let current = true
    const services = createServices({
      pasteText: async () => {
        current = false
        return { ok: true, strategy: 'send_input' }
      },
    })
    const ports = createPorts({ isRunCurrent: () => current })

    const outcome = await insertFinalText(
      { runId: 44, text: 'hello', probe: EDITABLE, receivedAt: Date.now() },
      services.services,
      ports.ports,
    )

    expect(services.pasteText).toHaveBeenCalledTimes(1)
    expect(outcome).toEqual({ status: 'stale' })
    expect(logged('External text insertion succeeded')).toHaveLength(0)
    expect(logged('External text insertion failed; showing fallback card')).toHaveLength(0)
  })

  it.each([
    { name: 'captured probe', useCaptured: true, expectedUsed: true },
    { name: 'fresh probe', useCaptured: false, expectedUsed: false },
  ])('logs Paste decision timings for a $name', async ({ useCaptured, expectedUsed }) => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    const probe: ProbeResult = { ...EDITABLE, completedAt: 9_500, startedAt: 9_000 }
    const services = createServices({ probe })
    const ports = createPorts()

    const outcome = await insertFinalText(
      {
        runId: 45,
        text: 'hello',
        probe: useCaptured ? probe : null,
        receivedAt: 9_900,
      },
      services.services,
      ports.ports,
    )

    expect(outcome).toEqual({ status: 'inserted' })
    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Paste decision',
      expect.objectContaining({
        usedCapturedProbe: expectedUsed,
        finalToDecisionMs: 100,
        probeAgeMs: 500,
        probeDurationMs: 500,
      }),
    )
  })

  it('logs finalToPasteDoneMs from the final received time', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    const services = createServices({
      pasteText: async () => {
        vi.setSystemTime(10_300)
        return { ok: true, strategy: 'send_input' }
      },
    })
    const ports = createPorts()

    const outcome = await insertFinalText(
      { runId: 46, text: 'hello', probe: EDITABLE, receivedAt: 9_800 },
      services.services,
      ports.ports,
    )

    expect(outcome).toEqual({ status: 'inserted' })
    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'recorder',
      'External text insertion succeeded',
      expect.objectContaining({ finalToPasteDoneMs: 500, pasteExecMs: 300 }),
    )
  })

  it.each([
    {
      name: 'the SayIt window',
      probe: { ...EDITABLE, isCurrentAppProcess: true },
      expectedLogs: 1,
    },
    { name: 'a foreign window', probe: EDITABLE, expectedLogs: 0 },
  ])('pastes into $name and logs SayIt as the target only for itself', async ({ probe, expectedLogs }) => {
    const services = createServices({ probe })
    const ports = createPorts()

    const outcome = await insertFinalText(
      { runId: 47, text: 'hello', probe: null, receivedAt: Date.now() },
      services.services,
      ports.ports,
    )

    expect(outcome).toEqual({ status: 'inserted' })
    expect(logged('Target is SayIt; using native paste instead of renderer insertion'))
      .toHaveLength(expectedLogs)
    expect(services.pasteText).toHaveBeenCalledTimes(1)
  })

  it('returns not_editable without waiting, closing cancel or pasting', async () => {
    const services = createServices({ probe: NOT_EDITABLE })
    const ports = createPorts()

    const outcome = await insertFinalText(
      { runId: 48, text: 'hello', probe: null, receivedAt: Date.now() },
      services.services,
      ports.ports,
    )

    expect(outcome).toEqual({ status: 'failed', reason: 'not_editable' })
    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Target is not editable; showing fallback card',
      expect.anything(),
    )
    expect(ports.waitForModifierRelease).not.toHaveBeenCalled()
    expect(ports.closeCancelWindow).not.toHaveBeenCalled()
    expect(services.pasteText).not.toHaveBeenCalled()
  })
})

describe('insertFinalText probe choice while the full probe may still be pending', () => {
  const DECISIVE: ProbeResult = { ...EDITABLE, decisive: true }
  const UNDECIDED: ProbeResult = { ...EDITABLE, decisive: false }

  it('pastes a decisive probe without waiting for the full probe', async () => {
    const services = createServices()
    const ports = createPorts()

    const outcome = await insertFinalText(
      {
        runId: 61,
        text: 'hello',
        probe: DECISIVE,
        probeReady: new Promise<ProbeResult | null>(() => {}),
        receivedAt: Date.now(),
      },
      services.services,
      ports.ports,
    )

    expect(outcome).toEqual({ status: 'inserted' })
    expect(services.pasteText).toHaveBeenCalledWith('hello', DECISIVE, true)
    expect(services.getProbeResult).not.toHaveBeenCalled()
    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Paste decision',
      expect.objectContaining({ usedCapturedProbe: true, waitedForFullProbe: false, probeWaitMs: 0 }),
    )
  })

  it('does not paste an undecided probe until the full probe arrives, then uses the full probe', async () => {
    const services = createServices()
    const ports = createPorts()
    const full = deferred<ProbeResult | null>()
    const fullProbe: ProbeResult = { ...EDITABLE, hwnd: '0x2', decisive: false, detail: 'full' }

    const insertion = insertFinalText(
      { runId: 62, text: 'hello', probe: UNDECIDED, probeReady: full.promise, receivedAt: Date.now() },
      services.services,
      ports.ports,
    )
    await flushPromises()

    expect(services.pasteText).not.toHaveBeenCalled()
    expect(ports.waitForModifierRelease).not.toHaveBeenCalled()

    full.resolve(fullProbe)
    const outcome = await insertion

    expect(outcome).toEqual({ status: 'inserted' })
    expect(services.pasteText).toHaveBeenCalledWith('hello', fullProbe, true)
    expect(services.getProbeResult).not.toHaveBeenCalled()
    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Paste decision',
      expect.objectContaining({
        usedCapturedProbe: true,
        waitedForFullProbe: true,
        probeWaitMs: expect.any(Number),
        hwnd: '0x2',
      }),
    )
  })

  it('takes the verdict of the full probe when it disagrees with the undecided one', async () => {
    const services = createServices()
    const ports = createPorts()
    const full = deferred<ProbeResult | null>()

    const insertion = insertFinalText(
      { runId: 63, text: 'hello', probe: UNDECIDED, probeReady: full.promise, receivedAt: Date.now() },
      services.services,
      ports.ports,
    )
    full.resolve({ ...NOT_EDITABLE, decisive: false })

    expect(await insertion).toEqual({ status: 'failed', reason: 'not_editable' })
    expect(services.pasteText).not.toHaveBeenCalled()
    expect(services.getProbeResult).not.toHaveBeenCalled()
  })

  it('probes the target as before when the full capture failed and no probe was captured', async () => {
    const services = createServices()
    const ports = createPorts()

    const outcome = await insertFinalText(
      { runId: 64, text: 'hello', probe: null, probeReady: Promise.resolve(null), receivedAt: Date.now() },
      services.services,
      ports.ports,
    )

    expect(outcome).toEqual({ status: 'inserted' })
    expect(services.getProbeResult).toHaveBeenCalledTimes(1)
    expect(harness.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'recorder',
      'Paste decision',
      expect.objectContaining({ usedCapturedProbe: false }),
    )
  })

  it('keeps an undecided captured probe when the full capture failed', async () => {
    const services = createServices()
    const ports = createPorts()

    const outcome = await insertFinalText(
      { runId: 65, text: 'hello', probe: UNDECIDED, probeReady: Promise.resolve(null), receivedAt: Date.now() },
      services.services,
      ports.ports,
    )

    expect(outcome).toEqual({ status: 'inserted' })
    expect(services.pasteText).toHaveBeenCalledWith('hello', UNDECIDED, true)
    expect(services.getProbeResult).not.toHaveBeenCalled()
  })

  it('returns stale without a Paste decision when the run ends while waiting for the full probe', async () => {
    let current = true
    const services = createServices()
    const ports = createPorts({ isRunCurrent: () => current })
    const full = deferred<ProbeResult | null>()

    const insertion = insertFinalText(
      { runId: 66, text: 'hello', probe: UNDECIDED, probeReady: full.promise, receivedAt: Date.now() },
      services.services,
      ports.ports,
    )
    await flushPromises()
    current = false
    full.resolve({ ...EDITABLE, decisive: false })

    expect(await insertion).toEqual({ status: 'stale' })
    expect(logged('Paste decision')).toHaveLength(0)
    expect(services.pasteText).not.toHaveBeenCalled()
  })
})
