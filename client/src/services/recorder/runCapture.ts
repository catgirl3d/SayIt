import { startCapture, stopCapture, type CaptureStartStep } from '../audio'
import {
  listCaptureEndpoints,
  planDefaultRoute,
  planMicDevice,
  type CaptureEndpoint,
  type MicPlan,
  type MicPlanStep,
} from '../micRouting'
import type { PreparedMicPlan } from './preparedMicPlan'

/**
 * Steps of opening a run's microphone that the recording start-timing record reports.
 * `micPlanResolved` marks the verified route, which comes after the first capture was requested;
 * `captureRetryStarted` marks that the verification replaced the first capture.
 */
export type RunCaptureStep = MicPlanStep | CaptureStartStep | 'micPlanResolved' | 'captureRetryStarted'

type CaptureResult = Awaited<ReturnType<typeof startCapture>>

export interface OpenedRunCapture {
  captureResult: CaptureResult
  plan: MicPlan
  endpoints: CaptureEndpoint[]
}

export interface RunCaptureOpening {
  /** Resolves with the capture selected by the opening task, or null if opening was abandoned.
   *  The caller must independently verify that the run is still current. */
  opened: Promise<OpenedRunCapture | null>
  /** The latest in-flight capture open or stop, read at call time; the first open is in flight
   *  from the moment openRunCapture returns. */
  inFlight(): Promise<unknown> | undefined
}

/** A promise's outcome as data, so the caller decides what a failure means. */
async function outcomeOf<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  return promise.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  )
}

/**
 * Opens the microphone of a run without waiting for any native answer.
 *
 * Every IPC answer comes back through the Tauri main thread, which is busy showing the overlay
 * when a recording starts, so the first capture opens a plan that needs none: the selected
 * microphone, or for the default route the prepared plan (the system default until a route was
 * verified). The endpoint list is requested in the same tick. When the list and the capture are
 * both there, the default route is verified with the rules resolveMicPlan applies; a verified plan
 * that opens another device replaces the first capture, as the unmapped route always did.
 *
 * `opened` resolves only with the final capture, and the caller starts accepting audio only then,
 * so the audio of a replaced capture never reaches the provider, the history or the pre-start
 * buffer.
 */
export function openRunCapture(input: {
  selectedMicId: string
  isCurrent: () => boolean
  callbacks: {
    onData: (buffer: ArrayBuffer) => void
    onVolume?: (volume: number) => void
    onFrame?: (pcm: Int16Array) => void
  }
  noiseSuppression: () => boolean
  /** The cached `micBoost` setting, raw; read again for every open, like noiseSuppression. */
  micBoost: () => unknown
  /** The default route's remembered plan. A selected microphone never reads or writes it. */
  preparedPlan: PreparedMicPlan
  /** Called at each step named by RunCaptureStep; timing diagnostics only. A retry reports the same steps again. */
  onStep?: (step: RunCaptureStep) => void
}): RunCaptureOpening {
  const { selectedMicId, isCurrent, callbacks, noiseSuppression, micBoost, preparedPlan, onStep } = input
  let captureOperation: Promise<unknown> | undefined

  /** Opens the plan's device; null if the run is not current before or after the open. */
  const openCapture = async (plan: MicPlan): Promise<CaptureResult | null> => {
    if (!isCurrent()) return null
    const opening = startCapture(
      plan.deviceId || undefined,
      callbacks.onData,
      callbacks.onVolume,
      callbacks.onFrame,
      { micBoost: micBoost(), noiseSuppression: noiseSuppression(), onStep },
    )
    captureOperation = opening
    const captureResult = await opening
    return isCurrent() ? captureResult : null
  }

  const task = (async (): Promise<OpenedRunCapture | null> => {
    if (!isCurrent()) return null
    const defaultRoute = selectedMicId === ''

    // Both are requested in this tick: neither waits for the other, and no answer stands between
    // the key press and getUserMedia. listCaptureEndpoints never rejects.
    const endpointsListing = listCaptureEndpoints().then((list) => {
      onStep?.('endpointsListed')
      return list
    })
    const initial = defaultRoute
      ? preparedPlan.initial()
      : planMicDevice({ selectedMicId, webDevices: [], endpoints: [], lastGoodKey: '' })
    const first = await outcomeOf(openCapture(initial))

    let capture: CaptureResult
    let openedPlan = initial
    let endpoints: CaptureEndpoint[]
    // The default route as the endpoint list alone plans it, known here only after a fallback open.
    let route: MicPlan | undefined
    if (first.ok) {
      if (!first.value) return null
      capture = first.value
      endpoints = await endpointsListing
      if (!isCurrent()) return null
    } else {
      // Only a remembered device may fail without failing the start: it is a hint from an earlier
      // start, and the device may have been unplugged since. The selected microphone is a choice,
      // and the system default has nothing to fall back to.
      if (!defaultRoute || initial.deviceId === '' || !isCurrent()) throw first.error
      preparedPlan.forget()
      endpoints = await endpointsListing
      if (!isCurrent()) return null
      route = await planDefaultRoute(endpoints, { onStep })
      if (!isCurrent()) return null
      // The verified route has no fallback: its failure propagates as a failed start.
      const reopened = await openCapture(route)
      if (!reopened) return null
      capture = reopened
      openedPlan = route
    }

    if (!defaultRoute) {
      onStep?.('micPlanResolved')
      return { captureResult: capture, plan: initial, endpoints }
    }

    // Verification: the same rules resolveMicPlan applies, now that the capture is open.
    route ??= await planDefaultRoute(endpoints, { onStep })
    if (!isCurrent()) return null
    let target = route
    if (route.reason === 'unmapped') {
      if (openedPlan.deviceId === '') {
        // A hidden-label auto route may become mappable after the first permissioned stream: the
        // label of the stream that opened names the endpoint that is the default.
        const retry = await planDefaultRoute(endpoints, { openedDefaultLabel: capture.label, onStep })
        if (!isCurrent()) return null
        if (retry.reason === 'virtual_avoided' && retry.deviceId) target = retry
      } else {
        // A remembered device is open and nothing can tell whether the default route still
        // avoids a virtual endpoint. The device opened, so it stays.
        target = openedPlan
      }
    }
    onStep?.('micPlanResolved')

    // Compared by requested device: an opened default reports the id of the real device.
    if (target.deviceId !== openedPlan.deviceId) {
      onStep?.('captureRetryStarted')
      captureOperation = stopCapture()
      await captureOperation
      // openCapture opens nothing for a run that went stale during the stop.
      const replacement = await openCapture(target)
      if (!replacement) return null
      capture = replacement
    }
    preparedPlan.remember(target)
    return { captureResult: capture, plan: target, endpoints }
  })()

  return { opened: task, inFlight: () => captureOperation }
}
