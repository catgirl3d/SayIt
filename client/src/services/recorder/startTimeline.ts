/**
 * Every step of a recording start that the start-timing record measures. The microphone steps
 * overlap with the native answers: `gumRequested` does not wait for `endpointsListed`, and
 * `micPlanResolved` is the moment the default route was verified, after the capture was requested.
 */
export type StartMark =
  | 'startEntered'
  | 'overlayRequested'
  | 'endpointsListed'
  | 'webDevicesListed'
  | 'micPlanResolved'
  | 'captureRetryStarted'
  | 'captureTeardownDone'
  | 'gumRequested'
  | 'gumResolved'
  | 'audioContextCreated'
  | 'workletLoaded'
  | 'audioContextResumed'
  | 'captureOpened'
  | 'providerConnected'
  | 'listening'
  | 'windowContextReady'
  | 'fullContextReady'
  | 'startContextReady'
  | 'firstAudio'
  | 'providerStarted'

export interface StartTimeline {
  /** Records the step as whole milliseconds since the origin; a step reached again keeps its first value. */
  mark(name: StartMark): void
  /** The steps reached so far, in the order they were reached. A copy: later marks do not change it. */
  marks(): Partial<Record<StartMark, number>>
}

/**
 * Measures where a recording start spends its time. `originPerf` is the performance.now() moment
 * every mark is counted from.
 */
export function createStartTimeline(
  originPerf: number,
  now: () => number = () => performance.now(),
): StartTimeline {
  const reached = new Map<StartMark, number>()
  return {
    mark(name) {
      if (!reached.has(name)) reached.set(name, Math.round(now() - originPerf))
    },
    marks() {
      return Object.fromEntries(reached)
    },
  }
}
