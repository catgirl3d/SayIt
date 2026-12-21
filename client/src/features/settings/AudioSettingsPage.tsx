import { useState, useEffect, useRef, useCallback } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { Switch } from '@/components/ui/switch'
import MicrophoneSection, { type MicVolumeLevel } from './MicrophoneSection'
import { buildMicAudioConstraints, listMicrophones } from '@/services/audio'
import { getSetting, getSettingOrDefault, setSetting } from '@/services/store'
import { refreshRecorderSettings } from '@/services/recorder'
import { DEFAULT_MIC_BOOST, resolveMicBoost, type MicBoostConfig, type MicBoostSetting } from '@/services/defaults'
import { drawBars, resetWaveform } from '@/services/waveform'
import { useT } from '@/i18n/useT'
import { resolveMicPlan, type MicPlan } from '@/services/micRouting'

/** What a boost change needs to reach the microphone test that is currently running. */
interface MicTestRun {
  /** Boost in effect for this run; null until it is picked on the page or read from the store. */
  boost: MicBoostConfig | null
  /** Browser AGC mode the stream was requested with; null before the request. */
  requestedAutoGain: boolean | null
  /** Applies a new gain to the audio graph; null until the graph exists. */
  applyGain: ((gain: number) => void) | null
}

export default function AudioSettingsPage() {
  const t = useT()
  const [mics, setMics] = useState<MediaDeviceInfo[]>([])
  const [selectedMic, setSelectedMic] = useState('')
  const [micPlan, setMicPlan] = useState<MicPlan | null>(null)
  const [micBoost, setMicBoost] = useState<MicBoostSetting>(DEFAULT_MIC_BOOST)
  const [testing, setTesting] = useState(false)
  const [volumeLevel, setVolumeLevel] = useState<MicVolumeLevel>('idle')
  const [micError, setMicError] = useState('')
  const [muteSystemAudio, setMuteSystemAudio] = useState(false)
  const [readySoundEnabled, setReadySoundEnabled] = useState(true)
  const [micKeepReady, setMicKeepReady] = useState(false)
  const [ready, setReady] = useState(false)
  const [animate, setAnimate] = useState(false)

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const animRef = useRef<number>(0)
  const cleanupTestRef = useRef<(() => void) | null>(null)
  const testAttemptRef = useRef(0)
  const testRunRef = useRef<MicTestRun | null>(null)

  const stopMicTest = useCallback(() => {
    testRunRef.current = null
    if (cleanupTestRef.current) {
      cleanupTestRef.current()
      cleanupTestRef.current = null
    }
    setTesting(false)
  }, [])

  useEffect(() => {
    return () => {
      testAttemptRef.current++
      if (cleanupTestRef.current) {
        cleanupTestRef.current()
        cleanupTestRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    void resolveMicPlan(selectedMic, { webDevices: mics }).then(({ plan }) => {
      if (!cancelled) setMicPlan(plan)
    })
    return () => { cancelled = true }
  }, [mics, selectedMic])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [mute, readySound, boost, keepReady] = await Promise.all([
        getSettingOrDefault<boolean>('muteSystemAudioWhileRecording'),
        getSettingOrDefault<boolean>('readySoundEnabled'),
        getSettingOrDefault<unknown>('micBoost'),
        getSettingOrDefault<boolean>('micKeepReady'),
      ])
      if (cancelled) return
      setMuteSystemAudio(Boolean(mute))
      setReadySoundEnabled(Boolean(readySound))
      setMicKeepReady(Boolean(keepReady))
      setMicBoost(resolveMicBoost(boost).setting)
      setReady(true)
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (!cancelled) setAnimate(true)
      }))
    })()

    getSetting<string>('selectedMic').then(setSelectedMic).catch(() => { })
    listMicrophones().then(setMics).catch(() => { })
    return () => { cancelled = true }
  }, [])

  const handleMicChange = async (deviceId: string) => {
    setSelectedMic(deviceId)
    await setSetting('selectedMic', deviceId)
    await refreshRecorderSettings()
  }

  const toggleMuteSystemAudio = async () => {
    const next = !muteSystemAudio
    setMuteSystemAudio(next)
    await setSetting('muteSystemAudioWhileRecording', next)
    await refreshRecorderSettings()
  }

  const toggleReadySound = async () => {
    const next = !readySoundEnabled
    setReadySoundEnabled(next)
    await setSetting('readySoundEnabled', next)
    await refreshRecorderSettings()
  }

  const toggleMicKeepReady = async () => {
    const next = !micKeepReady
    setMicKeepReady(next)
    await setSetting('micKeepReady', next)
    await refreshRecorderSettings()
  }

  const drawWaveform = useCallback((analyser: AnalyserNode) => {
    const canvas = canvasRef.current
    if (!canvas) return
    const context = canvas.getContext('2d')
    if (!context) return
    const draw = () => {
      drawBars(context, analyser, canvas.width, canvas.height)
      animRef.current = requestAnimationFrame(draw)
    }
    draw()
  }, [])

  const startMicTest = async (pickedBoost: MicBoostConfig | null) => {
    stopMicTest()
    const attempt = ++testAttemptRef.current
    const run: MicTestRun = { boost: pickedBoost, requestedAutoGain: null, applyGain: null }
    testRunRef.current = run
    setTesting(true)
    setVolumeLevel('idle')
    setMicError('')
    let stream: MediaStream | null = null
    let context: AudioContext | null = null
    let source: MediaStreamAudioSourceNode | null = null
    let gainNode: GainNode | null = null
    let analyser: AnalyserNode | null = null
    const releaseStream = () => {
      const opened = stream
      stream = null
      opened?.getTracks().forEach((track) => track.stop())
    }
    const releaseAttempt = () => {
      releaseStream()
      try { source?.disconnect() } catch { /* ignore */ }
      try { gainNode?.disconnect() } catch { /* ignore */ }
      try { analyser?.disconnect() } catch { /* ignore */ }
      if (context) void context.close().catch(() => undefined)
    }
    try {
      const [{ plan }, storedBoost, storedNoiseSuppression] = await Promise.all([
        resolveMicPlan(selectedMic),
        getSettingOrDefault<unknown>('micBoost'),
        getSettingOrDefault<boolean>('micNoiseSuppression'),
      ])
      if (attempt !== testAttemptRef.current) return

      // Mirror the constraints dictation uses: the test must exercise the same browser input
      // pipeline, including browser AGC in auto boost mode and the saved noise-suppression mode.
      // A boost picked on the page meanwhile wins: the stored one was requested before that write.
      const boostConfig = run.boost ?? resolveMicBoost(storedBoost)
      run.boost = boostConfig
      run.requestedAutoGain = boostConfig.autoGainControl
      const noiseSuppression = Boolean(storedNoiseSuppression)
      const openStream = (deviceId: string) => navigator.mediaDevices.getUserMedia({
        audio: buildMicAudioConstraints(deviceId || undefined, boostConfig, noiseSuppression),
      })

      stream = await openStream(plan.deviceId)
      if (attempt !== testAttemptRef.current) {
        releaseAttempt()
        return
      }
      cleanupTestRef.current = releaseAttempt

      if (plan.reason === 'unmapped') {
        const { plan: retry } = await resolveMicPlan('', {
          openedDefaultLabel: stream.getAudioTracks()[0]?.label ?? '',
        })
        if (attempt !== testAttemptRef.current) return
        if (retry.reason === 'virtual_avoided') {
          releaseStream()
          stream = await openStream(retry.deviceId)
          if (attempt !== testAttemptRef.current) {
            releaseAttempt()
            return
          }
        }
      }

      context = new AudioContext()
      source = context.createMediaStreamSource(stream)
      gainNode = context.createGain()
      // run.boost rather than boostConfig: the gain may have been changed while the stream opened.
      gainNode.gain.value = run.boost.gain
      source.connect(gainNode)
      analyser = context.createAnalyser()
      analyser.fftSize = 256
      analyser.smoothingTimeConstant = 0.7
      gainNode.connect(analyser)
      resetWaveform()
      drawWaveform(analyser)

      const dataArray = new Float32Array(analyser.frequencyBinCount)
      let peakRms = 0
      let sawNonZeroSignal = false
      const volumeCheckId = setInterval(() => {
        analyser?.getFloatTimeDomainData(dataArray)
        let sum = 0
        for (let i = 0; i < dataArray.length; i++) {
          const v = dataArray[i]
          sum += v * v
          if (v !== 0) sawNonZeroSignal = true
        }
        const rms = Math.sqrt(sum / dataArray.length)
        if (rms > peakRms) peakRms = rms
        if (!sawNonZeroSignal) setVolumeLevel('silent')
        else if (peakRms < 0.02) setVolumeLevel('low')
        else setVolumeLevel('normal')
      }, 500)

      let timerId: ReturnType<typeof setTimeout> | undefined
      const armStopTimer = () => {
        clearTimeout(timerId)
        timerId = setTimeout(() => {
          stopMicTest()
        }, 5000)
      }
      armStopTimer()

      const graphGain = gainNode
      run.applyGain = (gain) => {
        graphGain.gain.value = gain
        // The verdict keeps the loudest level heard, so it starts over with the new gain,
        // and the user gets the full test window to judge it.
        peakRms = 0
        armStopTimer()
      }

      const cleanup = () => {
        clearTimeout(timerId)
        clearInterval(volumeCheckId)
        cancelAnimationFrame(animRef.current)
        releaseAttempt()
      }
      if (attempt !== testAttemptRef.current) {
        cleanup()
        return
      }
      cleanupTestRef.current = cleanup
    } catch (err) {
      if (attempt !== testAttemptRef.current) {
        releaseAttempt()
        return
      }
      stopMicTest()
      const msg = err instanceof DOMException && err.name === 'NotFoundError'
        ? t('mic.error.notFound')
        : err instanceof DOMException && err.name === 'NotAllowedError'
          ? t('mic.error.denied')
          : t('mic.error.failed')
      setMicError(msg)
      setVolumeLevel('idle')
    }
  }

  const testMic = () => {
    if (testing) return
    void startMicTest(null)
  }

  const applyBoostToRunningTest = (next: MicBoostConfig) => {
    const run = testRunRef.current
    if (!run) return
    // Browser AGC is a capture constraint, so switching it needs a new stream.
    if (run.requestedAutoGain !== null && run.requestedAutoGain !== next.autoGainControl) {
      void startMicTest(next)
      return
    }
    run.boost = next
    run.applyGain?.(next.gain)
  }

  const handleMicBoostChange = async (value: MicBoostSetting) => {
    const next = resolveMicBoost(value)
    setMicBoost(next.setting)
    applyBoostToRunningTest(next)
    await setSetting('micBoost', next.setting)
    await refreshRecorderSettings()
  }

  return (
    <div className="mx-auto max-w-4xl">
      <h1 className="mb-6 text-2xl font-bold">{t('nav.audio')}</h1>
      <div className="space-y-6">
        <MicrophoneSection
          mics={mics}
          selectedMic={selectedMic}
          testing={testing}
          volumeLevel={volumeLevel}
          micBoost={micBoost}
          onMicBoostChange={(val) => { void handleMicBoostChange(val) }}
          ready={ready}
          animate={animate}
          onCanvasRef={(node) => { canvasRef.current = node }}
          onMicChange={handleMicChange}
          onTestMic={testMic}
          errorMessage={micError}
        />
        {!selectedMic && micPlan?.reason === 'virtual_avoided' && (
          <p className="-mt-4 text-xs text-muted-foreground">
            {t('mic.virtualDefaultNote', { virtual: micPlan.avoidedName, name: micPlan.chosenName })}
          </p>
        )}

        <Card>
          <CardContent className="space-y-4 p-6">
            <h2 className="text-lg font-semibold">{t('settings.prefs.title')}</h2>
            <div className="flex items-center justify-between">
              <div>
                <p id="ready-sound-label" className="text-sm font-medium">{t('settings.prefs.readySound')}</p>
                <p className="text-xs text-muted-foreground">{t('settings.prefs.readySoundDesc')}</p>
              </div>
              <Switch labelledBy="ready-sound-label" checked={readySoundEnabled} onChange={() => void toggleReadySound()} noAnimation={!animate} hidden={!ready} />
            </div>
            <div className="flex items-center justify-between border-t border-border pt-4">
              <div>
                <p id="mic-keep-ready-label" className="text-sm font-medium">{t('settings.prefs.micKeepReady')}</p>
                <p className="text-xs text-muted-foreground">{t('settings.prefs.micKeepReadyDesc')}</p>
              </div>
              <Switch labelledBy="mic-keep-ready-label" checked={micKeepReady} onChange={() => void toggleMicKeepReady()} noAnimation={!animate} hidden={!ready} />
            </div>
            <div className="flex items-center justify-between border-t border-border pt-4">
              <div>
                <p id="mute-system-audio-label" className="text-sm font-medium">{t('settings.prefs.muteSystemAudio')}</p>
                <p className="text-xs text-muted-foreground">{t('settings.prefs.muteSystemAudioDesc')}</p>
              </div>
              <Switch labelledBy="mute-system-audio-label" checked={muteSystemAudio} onChange={() => void toggleMuteSystemAudio()} noAnimation={!animate} hidden={!ready} />
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
