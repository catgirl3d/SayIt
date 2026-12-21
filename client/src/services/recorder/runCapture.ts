import { startCapture, stopCapture, type CaptureStartStep } from '../audio'
import { resolveMicPlan, type CaptureEndpoint, type MicPlan, type MicPlanStep } from '../micRouting'

/** Awaited steps of opening a run's microphone that the recording start-timing record reports. */
export type RunCaptureStep = MicPlanStep | CaptureStartStep | 'micPlanResolved' | 'captureRetryStarted'

export interface OpenedRunCapture {
  captureResult: Awaited<ReturnType<typeof startCapture>>
  plan: MicPlan
  endpoints: CaptureEndpoint[]
}

export interface RunCaptureOpening {
  /** Resolves with the capture selected by the opening task, or null if opening was abandoned.
   *  The caller must independently verify that the run is still current. */
  opened: Promise<OpenedRunCapture | null>
  /** The latest in-flight capture open or stop, read at call time; undefined before the first one. */
  inFlight(): Promise<unknown> | undefined
}

export function openRunCapture(input: {
  selectedMicId: string
  isCurrent: () => boolean
  callbacks: {
    onData: (buffer: ArrayBuffer) => void
    onVolume?: (volume: number) => void
    onFrame?: (pcm: Int16Array) => void
  }
  noiseSuppression: () => boolean
  /** Called at each step named by RunCaptureStep; timing diagnostics only. A retry reports the same steps again. */
  onStep?: (step: RunCaptureStep) => void
}): RunCaptureOpening {
  const { selectedMicId, isCurrent, callbacks, noiseSuppression, onStep } = input
  let captureOperation: Promise<unknown> | undefined

  const openCapture = async (plan: MicPlan, endpoints: CaptureEndpoint[]) => {
    if (!isCurrent()) return null
    const opening = startCapture(
      plan.deviceId || undefined,
      callbacks.onData,
      callbacks.onVolume,
      callbacks.onFrame,
      noiseSuppression(),
      onStep,
    )
    captureOperation = opening
    const captureResult = await opening
    return isCurrent() ? { captureResult, plan, endpoints } : null
  }

  // Resolve the route before opening gUM; provider connection and native/WebView metadata
  // remain parallel, but neither branch owns the other branch's cleanup.
  const task = (async () => {
    const initial = await resolveMicPlan(selectedMicId, { onStep })
    onStep?.('micPlanResolved')
    let opened = await openCapture(initial.plan, initial.endpoints)
    if (!opened || !isCurrent()) return opened

    // A hidden-label auto route may become mappable after the first permissioned stream.
    // The first stream is never sent to the provider; at most one sequential retry follows.
    if (initial.plan.reason === 'unmapped') {
      const retry = await resolveMicPlan('', {
        openedDefaultLabel: opened.captureResult.label,
        onStep,
      })
      if (retry.plan.reason === 'virtual_avoided' && retry.plan.deviceId && isCurrent()) {
        onStep?.('captureRetryStarted')
        captureOperation = stopCapture()
        await captureOperation
        if (!isCurrent()) return null
        opened = await openCapture(retry.plan, retry.endpoints)
      }
    }
    return opened
  })()

  return { opened: task, inFlight: () => captureOperation }
}
