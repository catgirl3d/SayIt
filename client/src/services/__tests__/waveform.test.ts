import { describe, it, expect } from 'vitest'
import { computeBarsFromPCM, createWaveformBarState, drawBars, resetWaveform, resetWaveformBarState } from '../waveform'

describe('drawBars', () => {
  /** Tallest bar of the last frame after drawing a steady signal of the given 8-bit amplitude. */
  function settledHeight(amplitude: number): number {
    const heights: number[] = []
    const context = {
      clearRect: () => {},
      fillRect: () => {},
      beginPath: () => {},
      fill: () => {},
      roundRect: (_x: number, _y: number, _width: number, height: number) => { heights.push(height) },
    } as unknown as CanvasRenderingContext2D
    const analyser = {
      fftSize: 256,
      getByteTimeDomainData: (data: Uint8Array) => {
        data.forEach((_, i) => { data[i] = 128 + (i % 2 ? amplitude : -amplitude) })
      },
    } as unknown as AnalyserNode

    resetWaveform()
    // Two seconds of frames: long enough for any self-adjusting scale to settle.
    for (let frame = 0; frame < 120; frame++) drawBars(context, analyser, 160, 40)
    return Math.max(...heights.slice(-24))
  }

  it('keeps a quiet signal low however long it lasts', () => {
    // RMS of about 0.023, just above the threshold the settings page calls quiet.
    expect(settledHeight(3)).toBeLessThan(8)
  })

  it('draws a stronger signal taller, so a boost change stays visible', () => {
    expect(settledHeight(9)).toBeGreaterThan(settledHeight(3) * 2)
    expect(settledHeight(30)).toBeGreaterThan(settledHeight(9) * 1.5)
  })
})

describe('computeBarsFromPCM', () => {
  it('空 PCM 返回上一帧的高度', () => {
    const state = createWaveformBarState()
    const bars = computeBarsFromPCM(new Int16Array(0), state)
    expect(bars).toHaveLength(24) // 默认 barCount
    expect(bars.every((h) => h === 2)).toBe(true) // 默认 minHeight
  })

  it('静音 PCM 返回最小高度附近的值', () => {
    const state = createWaveformBarState()
    const silent = new Int16Array(1600) // 100ms of silence
    const bars = computeBarsFromPCM(silent, state)
    expect(bars).toHaveLength(24)
    bars.forEach((h) => {
      expect(h).toBeGreaterThanOrEqual(1)
      expect(h).toBeLessThanOrEqual(5)
    })
  })

  it('有声音的 PCM 产生更高的 bar', () => {
    const state = createWaveformBarState()
    // 生成一个有声音的 PCM（正弦波）
    const samples = 1600
    const pcm = new Int16Array(samples)
    for (let i = 0; i < samples; i++) {
      pcm[i] = Math.round(Math.sin(i * 0.1) * 16000)
    }
    const bars = computeBarsFromPCM(pcm, state)
    expect(bars).toHaveLength(24)
    const maxBar = Math.max(...bars)
    expect(maxBar).toBeGreaterThan(5)
  })

  it('自定义 barCount 生效', () => {
    const state = createWaveformBarState()
    const pcm = new Int16Array(1600)
    const bars = computeBarsFromPCM(pcm, state, { barCount: 12 })
    expect(bars).toHaveLength(12)
  })

  it('resetWaveformBarState 重置状态', () => {
    const state = createWaveformBarState()
    // 先喂一些数据改变状态
    const pcm = new Int16Array(1600)
    for (let i = 0; i < 1600; i++) pcm[i] = Math.round(Math.sin(i * 0.1) * 16000)
    computeBarsFromPCM(pcm, state)
    expect(state.peakLevel).toBeGreaterThan(0.05)

    // 重置
    resetWaveformBarState(state)
    expect(state.peakLevel).toBe(0.05)
    expect(state.prevHeights).toHaveLength(24)
    expect(state.prevHeights.every((h) => h === 2)).toBe(true)
  })
})
