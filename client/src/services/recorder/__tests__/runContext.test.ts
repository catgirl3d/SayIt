import { describe, expect, it } from 'vitest'
import { createRunContext, createTranslationRunContext } from '../runContext'
import type { RunContext } from '../runContext'

const DEFAULT_RUN_CONTEXT: RunContext = {
  mode: null,
  intent: 'dictate',
  aiConfig: null,
  processingCancelable: false,
  completion: 'open',
  asrWarning: null,
  acceptingAudio: false,
  captureReady: false,
  earlyReleaseAtPerf: null,
  appContext: null,
  promptResolution: null,
  probeResult: null,
  probeReady: expect.any(Promise),
  startPerf: 0,
  startTiming: null,
  isTranslation: false,
}

describe('createRunContext', () => {
  it('starts every per-run field at its idle default', () => {
    expect(createRunContext()).toStrictEqual(DEFAULT_RUN_CONTEXT)
  })

  it('starts with no full probe pending: probeReady resolves null', async () => {
    await expect(createRunContext().probeReady).resolves.toBeNull()
  })

  it('records the provider mode for a new run', () => {
    expect(createRunContext('cloud_api').mode).toBe('cloud_api')
  })

  it('defaults the intent to dictate and keeps an explicit ask intent', () => {
    expect(createRunContext().intent).toBe('dictate')
    expect(createRunContext('cloud_api', 'ask').intent).toBe('ask')
  })

  it('marks a translation run as settled for the provider and cancelable with Esc', () => {
    expect(createTranslationRunContext()).toStrictEqual({
      ...DEFAULT_RUN_CONTEXT,
      isTranslation: true,
      completion: 'settled',
      processingCancelable: true,
    })
  })

  it('returns a fresh object on every call', () => {
    const first = createRunContext()
    const second = createRunContext()

    first.completion = 'settled'
    first.appContext = { processName: 'Editor.exe' }

    expect(second.completion).toBe('open')
    expect(second.appContext).toBeNull()
    expect(first).not.toBe(second)
  })
})
