import { describe, expect, it } from 'vitest'
import { createRunContext } from '../runContext'
import type { RunContext } from '../runContext'

const DEFAULT_RUN_CONTEXT: RunContext = {
  mode: null,
  aiConfig: null,
  processingCancelable: false,
  completion: 'open',
  asrWarning: null,
  textInsertionInFlight: false,
  captureReady: null,
  acceptingAudio: false,
  capture: null,
  finalReceivedAt: 0,
  appContext: null,
  promptResolution: null,
  probeResult: null,
  startPerf: 0,
}

describe('createRunContext', () => {
  it('starts every per-run field at its idle default', () => {
    expect(createRunContext()).toStrictEqual(DEFAULT_RUN_CONTEXT)
  })

  it('records the provider mode for a new run', () => {
    expect(createRunContext('cloud_api').mode).toBe('cloud_api')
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
