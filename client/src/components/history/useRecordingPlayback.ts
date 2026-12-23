import { useCallback, useEffect, useRef, useState } from 'react'
import { loadAudioAsDataUrl } from '@/services/audioFileService'
import type { HistoryRecord } from '@/services/store'

/**
 * 历史录音的播放状态。
 *
 * 这段逻辑原来内联在 HistoryRecordList 的 HistoryItem 里，因为「纠正识别」面板
 * 也要放一个一模一样的播放器才抽出来。抽的时候行为一个字没改 —— 下面那些
 * 看起来多余的写法都有来由，别顺手"简化"。
 *
 * 同一时刻只允许播放一条录音：播新的先暂停旧的，只 pause、不重置进度，
 * 所以之后可以从原位置续播；被暂停那条会触发它自己的 onpause，按钮状态随之复位。
 */
let activeHistoryAudio: HTMLAudioElement | null = null
function claimHistoryPlayback(audio: HTMLAudioElement) {
  if (activeHistoryAudio && activeHistoryAudio !== audio) {
    activeHistoryAudio.pause()
  }
  activeHistoryAudio = audio
}
function releaseHistoryPlayback(audio: HTMLAudioElement) {
  if (activeHistoryAudio === audio) activeHistoryAudio = null
}

export interface RecordingPlayback {
  playing: boolean
  loading: boolean
  /** 元数据已就绪（能拿到总时长），进度条才有意义 */
  ready: boolean
  currentTime: number
  duration: number
  playbackRate: number
  /** 0~1 */
  progress: number
  toggle: () => Promise<void>
  seek: (seconds: number) => void
  changeRate: (rate: number) => void
}

/**
 * The total length is first taken from the durations stored on the record. The exact length comes
 * with `onloadedmetadata`, and that needs the whole WAV read first (about 13 MB of base64 for a
 * five-minute recording), which is not worth it just to show how long the recording is. Without the
 * stored length the user would see `00:00 / 00:00` before pressing play, as if it were broken. The
 * metadata then replaces it with the exact value.
 *
 * audioDurationSec is the real audio length; durationSec is how long the hotkey was held, used only
 * as a fallback for old records that lack the former.
 */
export function useRecordingPlayback(
  { audioFilePath, audioDurationSec, durationSec }: Pick<HistoryRecord, 'audioFilePath' | 'audioDurationSec' | 'durationSec'>,
): RecordingPlayback {
  const initialDurationSec = audioDurationSec || durationSec || 0
  const [playing, setPlaying] = useState(false)
  const [loading, setLoading] = useState(false)
  const [ready, setReady] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(
    Number.isFinite(initialDurationSec) && initialDurationSec > 0 ? initialDurationSec : 0,
  )
  const [playbackRate, setPlaybackRate] = useState(1)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const audioUrlRef = useRef<string>('')
  const rafRef = useRef<number>(0)

  // This is a data URL: clearing the ref on unmount releases the string reference; no blob URL is created here.
  useEffect(() => {
    return () => {
      cancelAnimationFrame(rafRef.current)
      if (audioRef.current) {
        releaseHistoryPlayback(audioRef.current)
        audioRef.current.pause()
        audioRef.current = null
      }
      if (audioUrlRef.current) {
        audioUrlRef.current = ''
      }
    }
  }, [])

  // 用 requestAnimationFrame 推进度，比 timeupdate 平滑
  useEffect(() => {
    function tick() {
      if (audioRef.current) {
        setCurrentTime(audioRef.current.currentTime)
      }
      if (playing) {
        rafRef.current = requestAnimationFrame(tick)
      }
    }
    if (playing) {
      rafRef.current = requestAnimationFrame(tick)
    }
    return () => cancelAnimationFrame(rafRef.current)
  }, [playing])

  const toggle = useCallback(async () => {
    if (!audioFilePath) return

    if (audioRef.current && playing) {
      audioRef.current.pause()
      setPlaying(false)
      return
    }

    // 已经加载过：续播
    if (audioRef.current && audioUrlRef.current) {
      audioRef.current.playbackRate = playbackRate
      await audioRef.current.play()
      setPlaying(true)
      return
    }

    setLoading(true)
    try {
      const dataUrl = await loadAudioAsDataUrl(audioFilePath)
      if (!dataUrl) {
        setLoading(false)
        return
      }
      const audio = new Audio(dataUrl)
      audioRef.current = audio
      audioUrlRef.current = dataUrl
      audio.playbackRate = playbackRate
      audio.onloadedmetadata = () => {
        setDuration(audio.duration)
        setReady(true)
      }
      // 原生 timeupdate 兜底：远程桌面 / 窗口失焦时 requestAnimationFrame 会被降频甚至暂停，
      // 导致进度条卡住。timeupdate 是媒体事件，不受 rAF 节流影响，保证进度稳定推进。
      audio.ontimeupdate = () => setCurrentTime(audio.currentTime)
      audio.onended = () => {
        releaseHistoryPlayback(audio)
        setPlaying(false)
        setCurrentTime(0)
      }
      audio.onpause = () => setPlaying(false)
      audio.onplay = () => {
        claimHistoryPlayback(audio)
        setPlaying(true)
      }
      await audio.play()
    } catch {
      // ignore playback errors
    } finally {
      setLoading(false)
    }
  }, [audioFilePath, playing, playbackRate])

  const seek = useCallback((seconds: number) => {
    if (audioRef.current) {
      audioRef.current.currentTime = seconds
      setCurrentTime(seconds)
    }
  }, [])

  const changeRate = useCallback((rate: number) => {
    setPlaybackRate(rate)
    if (audioRef.current) {
      audioRef.current.playbackRate = rate
    }
  }, [])

  const progress = duration > 0 ? Math.min(currentTime / duration, 1) : 0

  return { playing, loading, ready, currentTime, duration, playbackRate, progress, toggle, seek, changeRate }
}
