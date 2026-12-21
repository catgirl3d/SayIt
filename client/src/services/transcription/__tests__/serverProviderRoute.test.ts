import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TranscriptionCallbacks, FinalResult, StartOptions, StopOptions } from '../types'
import { getDefault } from '../../defaults'

type ServerAiSource = 'managed' | 'custom'

const mocks = vi.hoisted(() => ({
  runtimeSource: 'managed' as ServerAiSource,
  storedSource: 'managed' as ServerAiSource,
  getSetting: vi.fn(),
  connect: vi.fn(),
  sendStart: vi.fn(),
  sendStop: vi.fn(),
  sendAudio: vi.fn(),
  disconnect: vi.fn(),
  isConnected: vi.fn(() => true),
  supportsTextContext: vi.fn(() => false),
  polishWithClientAi: vi.fn(),
  addRuntimeEvent: vi.fn(),
  noteServerLlm: vi.fn(),
}))

vi.mock('../../store', () => ({
  getSetting: (...args: unknown[]) => mocks.getSetting(...args),
}))
vi.mock('../../debugLog', () => ({
  addRuntimeEvent: (...args: unknown[]) => mocks.addRuntimeEvent(...args),
}))
vi.mock('../../websocket', () => ({
  connect: (...args: unknown[]) => mocks.connect(...args),
  sendStart: (...args: unknown[]) => mocks.sendStart(...args),
  sendStop: (...args: unknown[]) => mocks.sendStop(...args),
  sendAudio: (...args: unknown[]) => mocks.sendAudio(...args),
  disconnect: (...args: unknown[]) => mocks.disconnect(...args),
  isConnected: () => mocks.isConnected(),
  supportsTextContext: () => mocks.supportsTextContext(),
}))
vi.mock('../serverAiSource', () => ({
  getRuntimeServerAiSource: () => mocks.runtimeSource,
  loadServerAiSource: async () => mocks.getSetting('server.aiSource'),
}))
vi.mock('../clientAiPolish', () => ({
  polishWithClientAi: (...args: unknown[]) => mocks.polishWithClientAi(...args),
}))
vi.mock('../serverAiNotice', () => ({
  noteServerLlm: (...args: unknown[]) => mocks.noteServerLlm(...args),
}))

import { ServerProvider } from '../ServerProvider'

const serverResult: FinalResult = {
  asrText: 'Recognized speech',
  llmText: 'Server result',
  asrMs: 10,
  llmMs: 5,
  durationSec: 1,
}

const startOptions: StartOptions = { runId: 1 }

let wireCallbacks: TranscriptionCallbacks | undefined

async function flushPromises() {
  await Promise.resolve()
  await Promise.resolve()
}

describe('ServerProvider AI route snapshots', () => {
  beforeEach(() => {
    mocks.runtimeSource = 'managed'
    mocks.storedSource = 'managed'
    mocks.getSetting.mockReset().mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'server.aiSource') return mocks.storedSource
      if (key === 'cloudAi.provider') return 'ollama'
      if (key === 'cloudAi.apiUrl') return 'http://127.0.0.1:11434'
      if (key === 'cloudAi.apiKey') return ''
      if (key === 'cloudAi.model') return 'fixture-model'
      return getDefault(key, fallback)
    })
    mocks.connect.mockReset().mockImplementation(async (callbacks: TranscriptionCallbacks) => {
      wireCallbacks = callbacks
    })
    mocks.sendStart.mockReset().mockReturnValue(true)
    mocks.sendStop.mockReset().mockReturnValue(true)
    mocks.sendAudio.mockReset()
    mocks.disconnect.mockReset()
    mocks.isConnected.mockReset().mockReturnValue(true)
    mocks.supportsTextContext.mockReset().mockReturnValue(false)
    mocks.polishWithClientAi.mockReset()
    mocks.addRuntimeEvent.mockReset()
    mocks.noteServerLlm.mockReset()
    wireCallbacks = undefined
  })

  it('keeps the captured custom route after the runtime source flips before final delivery', async () => {
    mocks.runtimeSource = 'custom'
    const polished = {
      llmText: 'Client result',
      llmMs: 20,
      aiSource: 'custom' as const,
      aiStatus: 'applied' as const,
    }
    let resolvePolish!: (value: typeof polished) => void
    mocks.polishWithClientAi.mockImplementation(() => new Promise((resolve) => { resolvePolish = resolve }))

    const callbacks = {
      onFinal: vi.fn(),
      onDone: vi.fn(),
    }
    const provider = new ServerProvider()
    await provider.connect(callbacks)

    expect(provider.start(startOptions)).toBe(true)
    expect(mocks.sendStart).toHaveBeenCalledWith(expect.objectContaining({ disableAi: true }))
    expect(provider.stop()).toBe(true)
    expect(mocks.sendStop).toHaveBeenCalledWith(expect.objectContaining({ disableAi: true }))

    mocks.runtimeSource = 'managed'
    wireCallbacks?.onFinal?.(serverResult)
    wireCallbacks?.onDone?.()

    expect(mocks.polishWithClientAi).toHaveBeenCalledTimes(1)
    expect(callbacks.onDone).not.toHaveBeenCalled()

    resolvePolish(polished)
    await flushPromises()

    expect(callbacks.onFinal).toHaveBeenCalledWith(expect.objectContaining({
      llmText: 'Client result',
      aiSource: 'custom',
    }))
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
  })

  it('uses the frozen server AI source instead of the current runtime source', async () => {
    mocks.runtimeSource = 'managed'
    const provider = new ServerProvider()
    await provider.connect({})

    expect(provider.start({ ...startOptions, serverAiSource: 'custom' })).toBe(true)

    expect(mocks.sendStart).toHaveBeenCalledWith(expect.objectContaining({
      disableAi: true,
      serverAiSource: undefined,
    }))
    expect(provider.runAiExpected()).toBe(true)
  })

  it('reads the runtime source live when deciding text-context support', () => {
    const provider = new ServerProvider()
    mocks.runtimeSource = 'custom'
    expect(provider.acceptsTextContext()).toBe(true)

    mocks.runtimeSource = 'managed'
    expect(provider.acceptsTextContext()).toBe(false)
  })

  it.each([
    { storedSource: 'custom' as const, runtimeSource: 'managed' as const, serverLlm: false, expectedLlm: true },
    { storedSource: 'managed' as const, runtimeSource: 'custom' as const, serverLlm: false, expectedLlm: false },
    { storedSource: 'managed' as const, runtimeSource: 'custom' as const, serverLlm: true, expectedLlm: true },
  ])('maps connect-time readiness for stored $storedSource AI', async ({ storedSource, runtimeSource, serverLlm, expectedLlm }) => {
    mocks.storedSource = storedSource
    mocks.runtimeSource = runtimeSource
    const onReady = vi.fn()
    const provider = new ServerProvider()

    await provider.connect({ onReady })
    expect(wireCallbacks?.onReady).toBeDefined()
    wireCallbacks?.onReady?.({ connectionId: 'connection-1', asr: true, llm: serverLlm })

    expect(onReady).toHaveBeenCalledWith({ connectionId: 'connection-1', asr: true, llm: expectedLlm })
  })

  it('feeds null when a ready message omits the llm flag', async () => {
    const provider = new ServerProvider()
    await provider.connect({})
    wireCallbacks?.onReady?.({ connectionId: 'connection-1', asr: true, llm: undefined } as unknown as {
      connectionId: string
      asr: boolean
      llm: boolean
    })

    expect(mocks.noteServerLlm).toHaveBeenCalledWith(null)
  })

  it('feeds every ready message so a reconnect overwrites the notice state', async () => {
    const provider = new ServerProvider()
    await provider.connect({})
    wireCallbacks?.onReady?.({ connectionId: 'connection-1', asr: true, llm: false })
    wireCallbacks?.onReady?.({ connectionId: 'connection-2', asr: true, llm: true })

    expect(mocks.noteServerLlm.mock.calls).toEqual([[false], [true]])
  })

  it.each([
    { name: 'forgets the server AI flag on disconnect', method: 'disconnect' as const, calls: [[false], [null]] },
    { name: 'keeps the server AI flag on cancel, which reconnects to the same server', method: 'cancel' as const, calls: [[false]] },
  ])('$name', async ({ method, calls }) => {
    const provider = new ServerProvider()
    await provider.connect({})

    wireCallbacks?.onReady?.({ connectionId: 'connection-1', asr: true, llm: false })
    provider[method]()

    expect(mocks.noteServerLlm.mock.calls).toEqual(calls)
  })

  it.each([false, true])('writes the ready llm=%s into the managed ai.outcome record', async (llm) => {
    const onFinal = vi.fn()
    const provider = new ServerProvider()
    await provider.connect({ onFinal })
    wireCallbacks?.onReady?.({ connectionId: 'connection-1', asr: true, llm })
    expect(provider.start(startOptions)).toBe(true)
    wireCallbacks?.onFinal?.(serverResult)

    expect(mocks.addRuntimeEvent).toHaveBeenCalledWith(
      'info',
      'server',
      'ai.outcome',
      expect.objectContaining({ serverLlm: llm }),
    )
  })

  it.each([
    { name: 'reports false when the managed server has no LLM', serverLlm: false, expected: false },
    { name: 'reports true when the managed server has an LLM', serverLlm: true, expected: true },
    { name: 'reports unknown before the server sends ready', serverLlm: undefined, expected: undefined },
  ])('$name', async ({ serverLlm, expected }) => {
    const provider = new ServerProvider()
    await provider.connect({})
    if (serverLlm !== undefined) {
      wireCallbacks?.onReady?.({ connectionId: 'connection-1', asr: true, llm: serverLlm })
    }

    expect(provider.start(startOptions)).toBe(true)
    expect(provider.runAiExpected()).toBe(expected)
  })

  it.each([
    { name: 'changes from unavailable to available', first: false, second: true },
    { name: 'changes from available to unavailable', first: true, second: false },
  ])('uses each ready capability for its own run on the same open connection ($name)', async ({ first, second }) => {
    const provider = new ServerProvider()

    await provider.connect({})
    wireCallbacks?.onReady?.({ connectionId: 'connection-1', asr: true, llm: first })
    expect(provider.start({ ...startOptions, runId: 1 })).toBe(true)
    expect(provider.runAiExpected()).toBe(first)

    wireCallbacks?.onReady?.({ connectionId: 'connection-1', asr: true, llm: second })
    expect(provider.start({ ...startOptions, runId: 2 })).toBe(true)
    expect(provider.runAiExpected()).toBe(second)
  })

  it('expects AI for a custom client route even when the server reports llm=false', async () => {
    mocks.storedSource = 'custom'
    mocks.runtimeSource = 'custom'
    const provider = new ServerProvider()

    await provider.connect({})
    wireCallbacks?.onReady?.({ connectionId: 'connection-1', asr: true, llm: false })

    expect(provider.start(startOptions)).toBe(true)
    expect(provider.runAiExpected()).toBe(true)
  })

  it('routes an explicit subtitle translation service through the client and keeps its key off the wire', async () => {
    const provider = new ServerProvider()
    await provider.connect({})

    expect(provider.start({
      ...startOptions,
      serverAiSource: 'managed',
      subtitleAiChosen: true,
      subtitleAiConfig: {
        provider: 'openai',
        apiUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-subtitle',
        model: 'gpt-4o-mini',
        reasoningEffort: '',
        serviceTier: '',
      },
      asrProfile: {
        id: 'asr-subtitle',
        provider: 'deepgram',
        model: 'nova-3',
        apiKey: 'sk-asr',
        appId: '',
        console: 'new',
        otherKey: '',
        workspaceId: '',
        omniPrompt: '',
      },
    })).toBe(true)

    expect(mocks.sendStart).toHaveBeenCalledWith(expect.objectContaining({
      disableAi: true,
      serverAiSource: undefined,
      asrProfile: undefined,
      subtitleAiConfig: undefined,
      subtitleAiChosen: undefined,
    }))
    expect(provider.runAiExpected()).toBe(true)
  })

  it('strips frozen subtitle credentials from the managed server wire branch', async () => {
    mocks.runtimeSource = 'custom'
    const provider = new ServerProvider()
    await provider.connect({})

    expect(provider.start({
      ...startOptions,
      serverAiSource: 'managed',
      subtitleAiChosen: false,
      subtitleAiConfig: {
        provider: 'openai',
        apiUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-subtitle',
        model: 'gpt-4o-mini',
        reasoningEffort: '',
        serviceTier: '',
      },
      asrProfile: {
        id: 'asr-managed',
        provider: 'deepgram',
        model: 'nova-3',
        apiKey: 'sk-asr',
        appId: '',
        console: 'new',
        otherKey: '',
        workspaceId: '',
        omniPrompt: '',
      },
    })).toBe(true)

    expect(mocks.sendStart).toHaveBeenCalledWith(expect.objectContaining({
      serverAiSource: undefined,
      asrProfile: undefined,
      subtitleAiConfig: undefined,
      subtitleAiChosen: undefined,
    }))
    expect(mocks.sendStart.mock.calls[0]?.[0]).not.toHaveProperty('disableAi')
  })

  it('expects AI for a selection-edit client route even when the server reports llm=false', async () => {
    const provider = new ServerProvider()

    await provider.connect({})
    wireCallbacks?.onReady?.({ connectionId: 'connection-1', asr: true, llm: false })

    expect(provider.start({
      ...startOptions,
      selectionAiConfig: {
        provider: 'openai', apiUrl: 'https://api.openai.com/v1', apiKey: 'sk-edit', model: 'gpt-edit',
        reasoningEffort: '', serviceTier: '',
      },
    })).toBe(true)
    expect(provider.runAiExpected()).toBe(true)
  })

  it('keeps the known capability on an open socket and clears it for a new socket without ready', async () => {
    const provider = new ServerProvider()

    await provider.connect({})
    wireCallbacks?.onReady?.({ connectionId: 'connection-1', asr: true, llm: false })
    expect(provider.start(startOptions)).toBe(true)
    expect(provider.runAiExpected()).toBe(false)

    await provider.connect({})
    expect(provider.start({ ...startOptions, runId: 2 })).toBe(true)
    expect(provider.runAiExpected()).toBe(false)

    mocks.isConnected.mockReturnValue(false)
    await provider.connect({})
    expect(provider.start({ ...startOptions, runId: 3 })).toBe(true)
    expect(provider.runAiExpected()).toBeUndefined()
  })

  it('clears the capability when an automatic reconnect starts before the new ready', async () => {
    const provider = new ServerProvider()

    await provider.connect({})
    wireCallbacks?.onReady?.({ connectionId: 'connection-1', asr: true, llm: false })
    expect(provider.start(startOptions)).toBe(true)
    expect(provider.runAiExpected()).toBe(false)

    wireCallbacks?.onStateChange?.('connecting')
    expect(provider.start({ ...startOptions, runId: 2 })).toBe(true)
    expect(provider.runAiExpected()).toBeUndefined()
  })

  it('keeps reporting managed readiness on reconnect after a selection-edit run', async () => {
    // An incomplete custom profile makes a leaked per-run client route visible as llm=false.
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'server.aiSource') return mocks.storedSource
      if (key === 'cloudAi.provider') return 'openai'
      if (key === 'cloudAi.apiUrl') return 'https://api.openai.com/v1'
      if (key === 'cloudAi.apiKey') return ''
      if (key === 'cloudAi.model') return ''
      return getDefault(key, fallback)
    })
    mocks.polishWithClientAi.mockResolvedValue({
      llmText: 'Edited',
      llmMs: 20,
      aiSource: 'custom',
      aiStatus: 'applied',
    })
    const onReady = vi.fn()
    const onDone = vi.fn()
    const provider = new ServerProvider()
    await provider.connect({ onReady, onFinal: vi.fn(), onDone })

    expect(provider.start({
      runId: 1,
      selectionAiConfig: {
        provider: 'openai', apiUrl: 'https://api.openai.com/v1', apiKey: 'sk-edit', model: 'gpt-edit',
        reasoningEffort: '', serviceTier: '',
      },
    })).toBe(true)
    expect(provider.stop()).toBe(true)
    wireCallbacks?.onFinal?.(serverResult)
    wireCallbacks?.onDone?.()
    await flushPromises()
    expect(mocks.polishWithClientAi).toHaveBeenCalledTimes(1)
    expect(onDone).toHaveBeenCalledTimes(1)

    // The websocket module re-fires onReady with the same callbacks after an automatic reconnect.
    wireCallbacks?.onReady?.({ connectionId: 'connection-2', asr: true, llm: true })

    expect(onReady).toHaveBeenLastCalledWith({ connectionId: 'connection-2', asr: true, llm: true })
  })

  it('reports custom readiness for keyless Ollama with a blank model, since the native layer substitutes its default', async () => {
    mocks.storedSource = 'custom'
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'server.aiSource') return mocks.storedSource
      if (key === 'cloudAi.provider') return 'ollama'
      if (key === 'cloudAi.apiUrl') return 'http://127.0.0.1:11434'
      if (key === 'cloudAi.apiKey') return ''
      if (key === 'cloudAi.model') return ''
      return getDefault(key, fallback)
    })
    const onReady = vi.fn()
    const provider = new ServerProvider()

    await provider.connect({ onReady })
    wireCallbacks?.onReady?.({ connectionId: 'connection-1', asr: true, llm: false })

    expect(onReady).toHaveBeenCalledWith({ connectionId: 'connection-1', asr: true, llm: true })
  })

  it('keeps custom readiness false for a keyed provider with a blank model', async () => {
    mocks.storedSource = 'custom'
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'server.aiSource') return mocks.storedSource
      if (key === 'cloudAi.provider') return 'openai_compat'
      if (key === 'cloudAi.apiUrl') return 'https://api.openai.com'
      if (key === 'cloudAi.apiKey') return 'sk-key'
      if (key === 'cloudAi.model') return ''
      return getDefault(key, fallback)
    })
    const onReady = vi.fn()
    const provider = new ServerProvider()

    await provider.connect({ onReady })
    wireCallbacks?.onReady?.({ connectionId: 'connection-1', asr: true, llm: false })

    expect(onReady).toHaveBeenCalledWith({ connectionId: 'connection-1', asr: true, llm: false })
  })

  describe('managed server AI outcome', () => {
    const outcomeRecords = () => mocks.addRuntimeEvent.mock.calls
      .filter(([, , message]) => message === 'ai.outcome')
      .map(([, logSource, , detail]) => ({ logSource, detail }))

    // The wire layer hands the provider its own final shape, which carries the normalized llm_debug.
    async function deliverManagedFinal(
      wireFinal: Record<string, unknown>,
      opts: Partial<StartOptions> = {},
      stopOptions: StopOptions = {},
    ) {
      const onFinal = vi.fn()
      const provider = new ServerProvider()
      await provider.connect({ onFinal })
      expect(provider.start({ runId: 1, ...opts })).toBe(true)
      expect(provider.stop(stopOptions)).toBe(true)
      wireCallbacks?.onFinal?.({ ...serverResult, ...wireFinal } as FinalResult)
      expect(onFinal).toHaveBeenCalledTimes(1)
      return onFinal.mock.calls[0][0] as FinalResult
    }

    it.each([
      {
        name: 'llm_debug with a provider proves an applied call',
        wire: { llmMs: 42, llmDebug: { provider: 'openai', skipped: false, errored: false } },
        expected: { aiSource: 'server', aiStatus: 'applied', aiProvider: 'server' },
        detail: { status: 'applied', attempted: true, basis: 'llm_debug', provider: 'openai', llmMs: 42 },
      },
      {
        // Explicit behavior: llm_debug is stronger evidence than llm_ms, which is 0 for a sub-millisecond call.
        name: 'llm_debug with a provider wins over a zero llm_ms',
        wire: { llmMs: 0, llmDebug: { provider: 'openai', skipped: false, errored: false } },
        expected: { aiSource: 'server', aiStatus: 'applied', aiProvider: 'server' },
        detail: { status: 'applied', attempted: true, basis: 'llm_debug' },
      },
      {
        name: 'llm_debug error is an attempted call that stays unavailable, never failed',
        wire: { llmMs: 0, llmDebug: { skipped: false, errored: true } },
        expected: { aiSource: 'server', aiStatus: 'unavailable', aiProvider: 'server' },
        detail: { status: 'unavailable', attempted: true, basis: 'llm_debug' },
      },
      {
        name: 'llm_debug skipped means the server never called its LLM',
        wire: { llmMs: 0, llmDebug: { skipped: true, errored: false } },
        expected: { aiSource: 'server', aiStatus: 'unavailable', aiProvider: 'server' },
        detail: { status: 'unavailable', attempted: false, basis: 'llm_debug' },
      },
      {
        name: 'an older server without llm_debug falls back to a positive llm_ms',
        wire: { llmMs: 5 },
        expected: { aiSource: 'server', aiStatus: 'applied', aiProvider: 'server' },
        detail: { status: 'applied', attempted: true, basis: 'llm_ms' },
      },
      {
        name: 'an older server without llm_debug and a zero llm_ms is unavailable',
        wire: { llmMs: 0 },
        expected: { aiSource: 'server', aiStatus: 'unavailable', aiProvider: 'server' },
        detail: { status: 'unavailable', attempted: false, basis: 'llm_ms' },
      },
    ])('$name', async ({ wire, expected, detail }) => {
      const final = await deliverManagedFinal(wire)

      expect(final).toMatchObject(expected)
      expect(final).not.toHaveProperty('llmDebug')
      expect(outcomeRecords()).toStrictEqual([{
        logSource: 'server',
        detail: expect.objectContaining({ source: 'server', ...detail }),
      }])
    })

    it('reports disabled AI as skipped without a server provider', async () => {
      const final = await deliverManagedFinal(
        { llmMs: 0, llmDebug: { skipped: true, errored: false } },
        { disableAi: true },
      )

      expect(final).toMatchObject({ aiSource: 'none', aiStatus: 'skipped', aiProvider: undefined })
      expect(outcomeRecords()[0].detail).toMatchObject({ skipCause: 'ai_disabled', attempted: false })
    })

    it('keeps the stop-time skip cause for a short recording on the managed server', async () => {
      const final = await deliverManagedFinal(
        { llmMs: 0, llmDebug: { skipped: true, errored: false } },
        {},
        { disableAi: true, disableAiCause: 'below_min_duration' },
      )

      expect(final).toMatchObject({ aiSource: 'none', aiStatus: 'skipped', aiProvider: undefined })
      expect(outcomeRecords()).toHaveLength(1)
      expect(outcomeRecords()[0].detail).toMatchObject({ skipCause: 'below_min_duration', attempted: false })
    })

    it('falls back to a plain ai_disabled cause when stop disables AI without a cause', async () => {
      const final = await deliverManagedFinal(
        { llmMs: 0, llmDebug: { skipped: true, errored: false } },
        {},
        { disableAi: true },
      )

      expect(final).toMatchObject({ aiSource: 'none', aiStatus: 'skipped', aiProvider: undefined })
      expect(outcomeRecords()[0].detail).toMatchObject({ skipCause: 'ai_disabled', attempted: false })
    })

    it('keeps the start-time ai_disabled cause when stop later adds a short-speech cause', async () => {
      const final = await deliverManagedFinal(
        { llmMs: 0, llmDebug: { skipped: true, errored: false } },
        { disableAi: true },
        { disableAi: true, disableAiCause: 'below_min_duration' },
      )

      expect(final).toMatchObject({ aiSource: 'none', aiStatus: 'skipped', aiProvider: undefined })
      expect(outcomeRecords()[0].detail).toMatchObject({ skipCause: 'ai_disabled', attempted: false })
    })

    it('reports an empty recognition as skipped rather than an unavailable server AI', async () => {
      const final = await deliverManagedFinal({ asrText: '  ', llmText: '', llmMs: 0 })

      expect(final).toMatchObject({ aiSource: 'none', aiStatus: 'skipped', aiProvider: undefined })
      expect(outcomeRecords()[0].detail).toMatchObject({ skipCause: 'empty_asr', attempted: false })
    })

    it('stamps only an empty recognition on the ASR result and leaves the log to the final', async () => {
      const onASR = vi.fn()
      const provider = new ServerProvider()
      await provider.connect({ onASR })
      expect(provider.start({ runId: 1 })).toBe(true)

      wireCallbacks?.onASR?.({ text: 'words', asrMs: 3, durationSec: 1 })
      wireCallbacks?.onASR?.({ text: ' ', asrMs: 3, durationSec: 1 })

      expect(onASR).toHaveBeenNthCalledWith(1, expect.objectContaining({ aiSource: undefined, aiStatus: undefined }))
      expect(onASR).toHaveBeenNthCalledWith(2, expect.objectContaining({ aiSource: 'none', aiStatus: 'skipped' }))
      expect(outcomeRecords()).toHaveLength(0)
    })

    it('writes no outcome record for a segment consumer, and still reports the same metadata', async () => {
      const final = await deliverManagedFinal(
        { llmMs: 42, llmDebug: { provider: 'openai', skipped: false, errored: false } },
        { aiOutcomeLog: false },
      )

      expect(final).toMatchObject({ aiSource: 'server', aiStatus: 'applied', aiProvider: 'server' })
      expect(outcomeRecords()).toHaveLength(0)
    })

    it('keeps the wire llm_debug out of the final the client route delivers', async () => {
      mocks.runtimeSource = 'custom'
      mocks.polishWithClientAi.mockResolvedValue({
        llmText: 'Client result',
        llmMs: 20,
        aiSource: 'custom',
        aiStatus: 'applied',
      })
      const onFinal = vi.fn()
      const provider = new ServerProvider()
      await provider.connect({ onFinal, onDone: vi.fn() })
      expect(provider.start(startOptions)).toBe(true)
      expect(provider.stop()).toBe(true)

      wireCallbacks?.onFinal?.({
        ...serverResult,
        llmDebug: { provider: 'openai', skipped: false, errored: false },
      } as FinalResult)
      await flushPromises()

      expect(onFinal).toHaveBeenCalledTimes(1)
      expect(onFinal.mock.calls[0][0]).not.toHaveProperty('llmDebug')
      // The client route's single ai.outcome record belongs to the executor, which is mocked here.
      expect(outcomeRecords()).toHaveLength(0)
    })
  })
})
