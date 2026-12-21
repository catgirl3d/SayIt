import type { RecorderOrchestrator } from '../RecorderOrchestrator'

/**
 * Typed access to the recorder internals that the unit tests seed and inspect.
 *
 * Bracket access reaches private members and is still type-checked: renaming or removing a member
 * breaks the build here instead of letting the tests drift silently.
 */
export function testSeam(recorder: RecorderOrchestrator) {
  return {
    get state() { return recorder['state'] },
    set state(value) { recorder['state'] = value },
    get activeRunId() { return recorder['activeRunId'] },
    set activeRunId(value) { recorder['activeRunId'] = value },
    get activeRunAiConfig() { return recorder['run'].aiConfig },
    set activeRunAiConfig(value) { recorder['run'].aiConfig = value },
    get audioSentSamples() { return recorder['recording'].sentSamples },
    set audioSentSamples(value) { recorder['recording'].sentSamples = value },
    get runAcceptingAudio() { return recorder['run'].acceptingAudio },
    set runAcceptingAudio(value) { recorder['run'].acceptingAudio = value },
    get wallTimeAtStopSec() { return recorder['recording'].wallTimeAtStopSec },
    set wallTimeAtStopSec(value) { recorder['recording'].wallTimeAtStopSec = value },
    get recordedChunks() { return recorder['recording'].chunks },
    set recordedChunks(value) { recorder['recording'].chunks = value },
    get finalHandledInCurrentRun() { return recorder['run'].completion === 'settled' },
    set finalHandledInCurrentRun(value) { recorder['run'].completion = value ? 'settled' : 'open' },
    get processingTimeoutId() { return recorder['processingTimeout'].timerId },
    set processingTimeoutId(value) { recorder['processingTimeout'].timerId = value },
    get cachedProbeResult() { return recorder['run'].probeResult },
    set cachedProbeResult(value) { recorder['run'].probeResult = value },
    get probeReady() { return recorder['run'].probeReady },
    get currentActiveAppContext() { return recorder['run'].appContext },
    set currentActiveAppContext(value) { recorder['run'].appContext = value },
    get currentPromptResolution() { return recorder['run'].promptResolution },
    set currentPromptResolution(value) { recorder['run'].promptResolution = value },
    get cachedPresets() { return recorder.settings.current.presets },
    set cachedPresets(value) { recorder.settings.setPromptPresets(value) },
    get cachedUserStats() { return recorder.settings.current.userStats },
    set cachedUserStats(value) { recorder.settings.setUserStats(value) },
    get finalizingLateRunId() { return recorder['processingTimeout'].finalizingLateRunId },
    set finalizingLateRunId(value) { recorder['processingTimeout'].finalizingLateRunId = value },
    get timedOutProcessingContext() { return recorder['processingTimeout'].timedOutContext },
    set timedOutProcessingContext(value) { recorder['processingTimeout'].timedOutContext = value },
    get startTiming() { return recorder['run'].startTiming },
    get recordStartPerf() { return recorder['run'].startPerf },
    set recordStartPerf(value) { recorder['run'].startPerf = value },
    get startRecordingLock() { return recorder['startHandshake'].isStarting() },
    set startRecordingLock(value) {
      if (value) recorder['startHandshake'].begin()
      else recorder['startHandshake'].reset()
    },
    get activeFallbackToken() { return recorder['overlayService'].cardToken },
    get cachedAiEnabled() { return recorder.settings.current.aiEnabled },
    get cachedMicId() { return recorder.settings.current.micId },
    get subtitleModeActive() { return recorder.admission.subtitlesActive },
    get overlayService() { return recorder['overlayService'] },
    freezeRunAiConfig: recorder['freezeRunAiConfig'].bind(recorder),
    buildProviderCallbacks: recorder['buildProviderCallbacks'].bind(recorder),
    startRecording: recorder.startRecording.bind(recorder),
    stopRecording: recorder['stopRecording'].bind(recorder),
    cancelRecording: recorder['cancelRecording'].bind(recorder),
  }
}

export type RecorderTestSeam = ReturnType<typeof testSeam>
