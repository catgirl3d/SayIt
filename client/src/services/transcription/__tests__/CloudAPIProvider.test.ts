import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefault } from '../../defaults'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getSetting: vi.fn(),
  loadActiveAsrProfile: vi.fn(),
  listen: vi.fn(),
  listeners: new Map<string, Set<(event: { payload: unknown }) => void>>(),
  eventOrder: [] as string[],
  boundaryOrder: [] as string[],
  polishWithClientAi: vi.fn(),
  addRuntimeEvent: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => {
    mocks.boundaryOrder.push(`invoke:${String(args[0])}`)
    return mocks.invoke(...args)
  },
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => {
    mocks.boundaryOrder.push(`listen:${String(args[0])}`)
    return mocks.listen(...args)
  },
}))
vi.mock('@/services/store', () => ({ getSetting: (...args: unknown[]) => mocks.getSetting(...args) }))
vi.mock('@/services/settings/asrProfileStore', () => ({
  loadActiveAsrProfile: (...args: unknown[]) => mocks.loadActiveAsrProfile(...args),
}))
vi.mock('../../debugLog', () => ({ addRuntimeEvent: (...args: unknown[]) => mocks.addRuntimeEvent(...args) }))
vi.mock('../clientAiPolish', async (importOriginal) => ({
  ...await importOriginal<typeof import('../clientAiPolish')>(),
  polishWithClientAi: (...args: unknown[]) => mocks.polishWithClientAi(...args),
}))

import { CloudAPIProvider } from '../CloudAPIProvider'
import type { StartOptions } from '../types'
import { withoutLeadingContext } from '../../subtitleSegmentation'
import { concatByteChunks } from '@/lib/bytes'
import { base64ToUint8Array, uint8ArrayToBase64 } from '@/lib/encoding'

describe('CloudAPIProvider selected-profile snapshots', () => {
  beforeEach(() => {
    mocks.invoke.mockReset()
    mocks.getSetting.mockReset()
    mocks.loadActiveAsrProfile.mockReset()
    mocks.listen.mockReset()
    mocks.listeners.clear()
    mocks.eventOrder.length = 0
    mocks.boundaryOrder.length = 0
    mocks.polishWithClientAi.mockReset()
    mocks.addRuntimeEvent.mockReset()

    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'cloudAsr.provider') return 'openai_transcribe'
      if (key === 'cloudAsr.apiKey') return 'stale-runtime-key'
      if (key === 'cloudAsr.appId') return ''
      return getDefault(key, fallback)
    })
    mocks.invoke.mockImplementation(async (command: string) => (
      command === 'cloud_transcribe' ? { text: 'recognized', elapsed_ms: 24 } : undefined
    ))
    mocks.listen.mockImplementation(async (
      eventName: string,
      handler: (event: { payload: unknown }) => void,
    ) => {
      mocks.eventOrder.push(eventName)
      const listeners = mocks.listeners.get(eventName) ?? new Set()
      listeners.add(handler)
      mocks.listeners.set(eventName, listeners)
      return () => listeners.delete(handler)
    })
    mocks.polishWithClientAi.mockImplementation(async ({ asrText }: { asrText: string }) => ({
      llmText: asrText,
      llmMs: 0,
      aiSource: 'none',
      aiStatus: 'skipped',
    }))
  })

  it("uses each run's selected key and model, not stale runtime credentials", async () => {
    mocks.loadActiveAsrProfile
      .mockResolvedValueOnce({
        id: 'account-a',
        provider: 'openai_transcribe',
        apiKey: 'key-account-a',
        appId: '',
        model: 'gpt-transcribe',
        omniPrompt: '',
      })
      .mockResolvedValueOnce({
        id: 'account-b',
        provider: 'openai_transcribe',
        apiKey: 'key-account-b',
        appId: '',
        model: 'whisper-1',
        omniPrompt: '',
      })

    const provider = new CloudAPIProvider()
    const results: Array<{ asrModel?: string }> = []
    let resolveDone = () => {}
    await provider.connect({
      onFinal: (result) => results.push(result),
      onDone: () => resolveDone(),
    })

    for (const runId of [1, 2]) {
      const done = new Promise<void>((resolve) => { resolveDone = resolve })
      expect(provider.start({ runId, language: 'uk' })).toBe(true)
      provider.sendAudio(new ArrayBuffer(16000))
      expect(provider.stop()).toBe(true)
      await done
    }

    const requests = mocks.invoke.mock.calls
      .filter(([command]) => command === 'cloud_transcribe')
      .map(([, args]) => (args as { request: { asr_config: Record<string, unknown> } }).request.asr_config)

    expect(requests).toEqual([
      {
        provider: 'openai_transcribe',
        api_key: 'key-account-a',
        app_id: '',
        extra: { model: 'gpt-transcribe', language: 'uk' },
      },
      {
        provider: 'openai_transcribe',
        api_key: 'key-account-b',
        app_id: '',
        extra: { model: 'whisper-1', language: 'uk' },
      },
    ])
    expect(results.map((result) => result.asrModel)).toEqual(['gpt-transcribe', 'whisper-1'])
  })

  it('uses a frozen session ASR profile instead of re-reading the active profile', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'active-account',
      provider: 'openai_transcribe',
      apiKey: 'active-key',
      appId: '',
      model: 'whisper-1',
      omniPrompt: '',
    })
    const frozenProfile = {
      id: 'frozen-account',
      provider: 'openai_transcribe',
      apiKey: 'frozen-key',
      appId: '',
      console: 'new' as const,
      otherKey: '',
      workspaceId: '',
      model: 'gpt-transcribe',
      omniPrompt: '',
    }
    const provider = new CloudAPIProvider()
    const results: Array<{ asrModel?: string }> = []
    let resolveDone = () => {}
    await provider.connect({
      onFinal: (result) => results.push(result),
      onDone: () => resolveDone(),
    })

    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    expect(provider.start({ runId: 1, asrProfile: frozenProfile, language: 'uk' })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16000))
    expect(provider.stop()).toBe(true)
    await done

    const request = mocks.invoke.mock.calls
      .find(([command]) => command === 'cloud_transcribe')?.[1] as {
        request: { asr_config: Record<string, unknown> }
      }
    expect(request.request.asr_config).toEqual({
      provider: 'openai_transcribe',
      api_key: 'frozen-key',
      app_id: '',
      extra: { model: 'gpt-transcribe', language: 'uk' },
    })
    expect(results.map((result) => result.asrModel)).toEqual(['gpt-transcribe'])
    expect(mocks.loadActiveAsrProfile).not.toHaveBeenCalled()
  })

  it('opens a live stream with a frozen session ASR profile', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'active-account',
      provider: 'openai_transcribe',
      apiKey: 'active-key',
      appId: '',
      model: 'whisper-1',
      omniPrompt: '',
    })
    const provider = new CloudAPIProvider()
    const session = await provider.openLive({
      runId: 1,
      asrProfile: {
        id: 'frozen-deepgram',
        provider: 'deepgram',
        apiKey: 'frozen-key',
        appId: '',
        console: 'new' as const,
        otherKey: '',
        workspaceId: '',
        model: 'nova-3',
        omniPrompt: '',
      },
    }, { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() })

    expect(session).not.toBeNull()
    const openArgs = mocks.invoke.mock.calls
      .find(([command]) => command === 'deepgram_stream_open')?.[1] as {
        config: Record<string, unknown>
      }
    expect(openArgs.config).toMatchObject({
      provider: 'deepgram',
      api_key: 'frozen-key',
      extra: { model: 'nova-3' },
    })
    expect(mocks.loadActiveAsrProfile).not.toHaveBeenCalled()
    await session?.close()
  })

  it('routes Flux live controls through the Flux command family without hotwords', async () => {
    const provider = new CloudAPIProvider()
    const session = await provider.openLive({
      runId: 2,
      language: 'ru',
      hotwords: ['stale-dictionary-term'],
      asrProfile: {
        id: 'flux-profile',
        provider: 'deepgram_flux',
        apiKey: 'flux-key',
        appId: '',
        console: 'new' as const,
        otherKey: '',
        workspaceId: '',
        model: 'flux-general-multi',
        omniPrompt: '',
      },
    }, { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() })

    expect(session).not.toBeNull()
    session?.sendAudio(new ArrayBuffer(16))
    await session?.finalize()
    await session?.close()

    const commands = mocks.invoke.mock.calls.map(([command]) => command)
    expect(commands).toContain('deepgram_flux_stream_open')
    expect(commands).toContain('deepgram_flux_stream_send')
    expect(commands).toContain('deepgram_flux_stream_finalize')
    expect(commands).toContain('deepgram_flux_stream_close')
    expect(commands).not.toContain('deepgram_stream_open')
    expect(commands).not.toContain('deepgram_stream_send')
    expect(commands).not.toContain('deepgram_stream_finalize')
    expect(commands).not.toContain('deepgram_stream_close')

    const openArgs = mocks.invoke.mock.calls
      .find(([command]) => command === 'deepgram_flux_stream_open')?.[1] as Record<string, unknown>
    expect(openArgs).toMatchObject({ sampleRate: 16_000 })
    expect(openArgs).not.toHaveProperty('hotwords')
  })

  it.each(['uk', 'zh'] as const)('rejects unsupported Flux source language %s before subscribing or native open', async (language) => {
    const provider = new CloudAPIProvider()

    await expect(provider.openLive({
      runId: 4,
      language,
      asrProfile: {
        id: 'flux-profile',
        provider: 'deepgram_flux',
        apiKey: 'flux-key',
        appId: '',
        console: 'new' as const,
        otherKey: '',
        workspaceId: '',
        model: 'flux-general-multi',
        omniPrompt: '',
      },
    }, { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() })).rejects.toThrow(/Flux.*Russian|language/i)

    expect(mocks.invoke).not.toHaveBeenCalledWith('deepgram_flux_stream_open', expect.anything())
    expect(mocks.listeners.get('deepgram-live-result')?.size ?? 0).toBe(0)
    expect(mocks.listeners.get('deepgram-live-error')?.size ?? 0).toBe(0)
  })

  it('rejects a live-only profile from normal dictation instead of falling back to batch', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'flux-profile',
      provider: 'deepgram_flux',
      apiKey: 'flux-key',
      appId: '',
      model: 'flux-general-multi',
      omniPrompt: '',
    })
    const provider = new CloudAPIProvider()
    const onError = vi.fn()
    let finish!: () => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    await provider.connect({ onError, onDone: finish })

    provider.start({ runId: 3, disableStreaming: true })
    provider.sendAudio(new ArrayBuffer(16_000))
    provider.stop()
    await done

    expect(onError).toHaveBeenCalled()
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
  })

  it('keeps a dictionary-limit fallback successful and delivers its warning with the recognized text', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({ id: 'dg', provider: 'deepgram', model: 'nova-3', apiKey: 'key', deepgramKeytermsEnabled: true })
    mocks.invoke.mockImplementation(async (command: string) => command === 'cloud_transcribe'
      ? { text: 'recognized', elapsed_ms: 24, warning: 'deepgram_keyterm_limit' } : undefined)
    const provider = new CloudAPIProvider()
    const onWarning = vi.fn()
    const onError = vi.fn()
    const onASR = vi.fn()
    const onFinal = vi.fn()
    let finish!: () => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    await provider.connect({ onWarning, onError, onASR, onFinal, onDone: finish })
    provider.start({ runId: 20, hotwords: ['SayIt'], disableStreaming: true })
    provider.sendAudio(new ArrayBuffer(16000))
    provider.stop()
    await done
    expect(onWarning).toHaveBeenCalledExactlyOnceWith('deepgram_keyterm_limit')
    expect(onASR).toHaveBeenCalledWith(expect.objectContaining({ text: 'recognized', asrWarning: 'deepgram_keyterm_limit' }))
    expect(onFinal).toHaveBeenCalledWith(expect.objectContaining({ asrText: 'recognized', asrWarning: 'deepgram_keyterm_limit' }))
    expect(onError).not.toHaveBeenCalled()
  })

  it('does not forward a dictionary fallback warning from a canceled request', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({ id: 'dg', provider: 'deepgram', model: 'nova-3', apiKey: 'key' })
    let respond!: (value: unknown) => void
    mocks.invoke.mockImplementation(async (command: string) => command === 'cloud_transcribe'
      ? new Promise((resolve) => { respond = resolve }) : undefined)
    const provider = new CloudAPIProvider()
    const onWarning = vi.fn()
    const onFinal = vi.fn()
    await provider.connect({ onWarning, onFinal })
    provider.start({ runId: 21, disableStreaming: true })
    provider.sendAudio(new ArrayBuffer(16000))
    provider.stop()
    await vi.waitFor(() => expect(respond).toBeTypeOf('function'))
    provider.cancel()
    respond({ text: 'stale', elapsed_ms: 24, warning: 'deepgram_keyterm_limit' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onWarning).not.toHaveBeenCalled()
    expect(onFinal).not.toHaveBeenCalled()
  })

  it('uses a recovered live connection warning without a second buffered recognition', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
      key === 'streamingDisplayEnabled' ? true : getDefault(key, fallback)
    ))
    mocks.loadActiveAsrProfile.mockResolvedValue({ id: 'dg', provider: 'deepgram', model: 'nova-3', apiKey: 'key', deepgramKeytermsEnabled: true })
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'deepgram_stream_open') return 'deepgram_keyterm_limit'
      if (command === 'deepgram_stream_finish') return 'recognized'
    })
    const provider = new CloudAPIProvider()
    const onWarning = vi.fn()
    const onFinal = vi.fn()
    let finish!: () => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    await provider.connect({ onWarning, onFinal, onDone: finish })
    provider.start({ runId: 22, hotwords: ['SayIt'] })
    const audio = new Uint8Array(16_000)
    for (let i = 0; i < audio.length; i++) audio[i] = i & 0xff
    provider.sendAudio(audio.buffer)
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_open')).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 0))
    provider.stop()
    await done
    expect(onWarning).toHaveBeenCalledExactlyOnceWith('deepgram_keyterm_limit')
    expect(onFinal).toHaveBeenCalledWith(expect.objectContaining({ asrText: 'recognized', asrWarning: 'deepgram_keyterm_limit' }))
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
    const sentBytes = concatByteChunks(
      mocks.invoke.mock.calls
        .filter(([command]) => command === 'deepgram_stream_send')
        .map(([, args]) => base64ToUint8Array((args as { pcmB64: string }).pcmB64)),
    )
    expect(sentBytes).toEqual(audio)
  })

  it('does not launch a third attempt when a live keyterm-limit retry fails before stop', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
      key === 'streamingDisplayEnabled' ? true : getDefault(key, fallback)
    ))
    mocks.loadActiveAsrProfile.mockResolvedValue({ id: 'dg', provider: 'deepgram', model: 'nova-3', apiKey: 'key', deepgramKeytermsEnabled: true })
    let rejectOpen!: (value: unknown) => void
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'deepgram_stream_open') return new Promise((_, reject) => { rejectOpen = reject })
      if (command === 'cloud_transcribe') return { text: 'unexpected third attempt', elapsed_ms: 24 }
    })
    const provider = new CloudAPIProvider()
    const onError = vi.fn()
    const onWarning = vi.fn()
    let finish!: () => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    await provider.connect({ onError, onWarning, onDone: finish })
    provider.start({ runId: 23, hotwords: ['SayIt'] })
    provider.sendAudio(new ArrayBuffer(16000))
    await vi.waitFor(() => expect(rejectOpen).toBeTypeOf('function'))
    provider.stop()
    rejectOpen('sayit_error:deepgram_keyterm_retry_failed:Retry without dictionary failed')
    await done
    expect(onError).toHaveBeenCalledExactlyOnceWith('sayit_error:deepgram_keyterm_retry_failed:Retry without dictionary failed')
    expect(onWarning).not.toHaveBeenCalled()
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
  })

  it('keeps an in-flight run bound to the profile captured at start', async () => {
    let resolveFirstProfile!: (profile: {
      id: string
      provider: string
      apiKey: string
      appId: string
      model: string
      omniPrompt: string
    }) => void
    const firstProfile = new Promise<{
      id: string
      provider: string
      apiKey: string
      appId: string
      model: string
      omniPrompt: string
    }>((resolve) => { resolveFirstProfile = resolve })
    mocks.loadActiveAsrProfile
      .mockReturnValueOnce(firstProfile)
      .mockResolvedValueOnce({
        id: 'account-b',
        provider: 'openai_transcribe',
        apiKey: 'key-account-b',
        appId: '',
        model: 'whisper-1',
        omniPrompt: '',
      })

    const provider = new CloudAPIProvider()
    const models: string[] = []
    let resolveDone = () => {}
    await provider.connect({
      onFinal: (result) => { if (result.asrModel) models.push(result.asrModel) },
      onDone: () => resolveDone(),
    })

    const firstDone = new Promise<void>((resolve) => { resolveDone = resolve })
    expect(provider.start({ runId: 1, language: 'uk' })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16000))
    expect(provider.stop()).toBe(true)
    resolveFirstProfile({
      id: 'account-a',
      provider: 'openai_transcribe',
      apiKey: 'key-account-a',
      appId: '',
      model: 'gpt-transcribe',
      omniPrompt: '',
    })
    await firstDone

    const secondDone = new Promise<void>((resolve) => { resolveDone = resolve })
    expect(provider.start({ runId: 2, language: 'uk' })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16000))
    expect(provider.stop()).toBe(true)
    await secondDone

    const configs = mocks.invoke.mock.calls
      .filter(([command]) => command === 'cloud_transcribe')
      .map(([, args]) => (args as { request: { asr_config: { api_key: string; extra: { model: string } } } }).request.asr_config)
    expect(configs.map(({ api_key, extra }) => [api_key, extra.model])).toEqual([
      ['key-account-a', 'gpt-transcribe'],
      ['key-account-b', 'whisper-1'],
    ])
    expect(models).toEqual(['gpt-transcribe', 'whisper-1'])
  })

  it('does not send a request with stale runtime credentials when the profile snapshot fails', async () => {
    mocks.loadActiveAsrProfile.mockRejectedValueOnce(new Error('activation save failed'))
    const errors: string[] = []
    let resolveDone = () => {}
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    const provider = new CloudAPIProvider()
    await provider.connect({
      onError: (error) => errors.push(error),
      onDone: () => resolveDone(),
    })

    expect(provider.start({ runId: 1, language: 'uk' })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16000))
    expect(provider.stop()).toBe(true)
    await done

    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')).toEqual([])
    expect(errors).toEqual(['Error: activation save failed'])
  })

  it('uses the custom profile snapshot for Auto and preserves provider/model on empty results', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'local-custom-asr',
      provider: 'openai_compat',
      baseUrl: 'http://localhost:8090/v1',
      apiKey: '',
      appId: '',
      model: 'local-whisper',
      protocol: 'auto',
      omniPrompt: '',
    })
    const calls: Array<{ asr_config: { extra?: Record<string, unknown> } }> = []
    mocks.invoke.mockImplementation(async (command: string, args: unknown) => {
      if (command !== 'cloud_transcribe') return undefined
      const request = (args as { request: { asr_config: { extra?: Record<string, unknown> } } }).request
      calls.push(request)
      if (calls.length === 1) throw 'sayit_error:asr_protocol_mismatch:route mismatch'
      return { text: '', elapsed_ms: 15 }
    })

    const provider = new CloudAPIProvider()
    const asrResults: Array<{ asrEngine?: string; asrModel?: string }> = []
    const finalResults: Array<{ asrEngine?: string; asrModel?: string }> = []
    let resolveDone = () => {}
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    await provider.connect({
      onASR: (result) => asrResults.push(result),
      onFinal: (result) => finalResults.push(result),
      onDone: () => resolveDone(),
    })

    expect(provider.start({ runId: 8, language: 'uk' })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16000))
    expect(provider.stop()).toBe(true)
    await done

    expect(calls).toHaveLength(2)
    expect(calls.map((request) => request.asr_config.extra)).toEqual([
      { model: 'local-whisper', language: 'uk', base_url: 'http://localhost:8090/v1', protocol: 'transcriptions' },
      { model: 'local-whisper', language: 'uk', base_url: 'http://localhost:8090/v1', protocol: 'chat' },
    ])
    expect(asrResults[0]).toMatchObject({ asrEngine: 'openai_compat', asrModel: 'local-whisper' })
    expect(finalResults[0]).toMatchObject({ asrEngine: 'openai_compat', asrModel: 'local-whisper' })
    // The recorder persists the empty record from the ASR result, so it must carry the execution metadata.
    expect(asrResults[0]).toMatchObject({ aiSource: 'none', aiStatus: 'skipped' })
    expect(finalResults[0]).toMatchObject({ aiSource: 'none', aiStatus: 'skipped' })
    const outcomes = mocks.addRuntimeEvent.mock.calls.filter(([, , message]) => message === 'ai.outcome')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toMatchObject(['info', 'cloud_api', 'ai.outcome', {
      source: 'none', status: 'skipped', attempted: false, skipCause: 'empty_asr',
    }])
  })

  it('stamps the snapshot engine and model for buffered profiles', async () => {
    const cases = [
      { id: 'qwen', model: 'qwen3-asr-flash' },
      { id: 'mimo', model: 'mimo-v2.5-asr' },
      { id: 'groq_whisper', model: 'whisper-large-v3-turbo' },
      { id: 'groq_whisper', model: 'whisper-large-v3' },
    ]
    const groqRequests: Array<{ extra?: Record<string, unknown> }> = []

    for (const { id, model } of cases) {
      mocks.invoke.mockReset()
      mocks.invoke.mockImplementation(async (command: string, args: unknown) => {
        if (command !== 'cloud_transcribe') return undefined
        const config = (args as { request: { asr_config: { provider: string; extra?: Record<string, unknown> } } }).request.asr_config
        if (config.provider === 'groq_whisper') groqRequests.push(config)
        return { text: 'recognized', elapsed_ms: 24 }
      })
      mocks.loadActiveAsrProfile.mockResolvedValue({
        id: `account-${id}`,
        provider: id,
        apiKey: 'key',
        appId: '',
        model,
        omniPrompt: '',
      })

      const provider = new CloudAPIProvider()
      const finals: Array<{ asrEngine?: string; asrModel?: string }> = []
      let resolveDone = () => {}
      const done = new Promise<void>((resolve) => { resolveDone = resolve })
      await provider.connect({ onFinal: (result) => finals.push(result), onDone: () => resolveDone() })

      expect(provider.start({ runId: 11, language: 'uk' })).toBe(true)
      provider.sendAudio(new ArrayBuffer(16000))
      expect(provider.stop()).toBe(true)
      await done

      expect(finals[0]).toMatchObject({ asrEngine: id, asrModel: model })
    }

    expect(groqRequests.map(({ extra }) => extra)).toEqual([
      { model: 'whisper-large-v3-turbo', language: 'uk' },
      { model: 'whisper-large-v3', language: 'uk' },
    ])
  })

  it('stamps the Doubao catalog model on a streamed result', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'doubao-account',
      provider: 'doubao_v2',
      apiKey: 'doubao-key',
      appId: '',
      model: 'Doubao-Seed-ASR-2.0',
      omniPrompt: '',
    })
    mocks.invoke.mockImplementation(async (command: string) => (
      command === 'doubao_stream_finish' ? 'recognized' : undefined
    ))

    const provider = new CloudAPIProvider()
    const finals: Array<{ asrEngine?: string; asrModel?: string }> = []
    let resolveDone = () => {}
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    await provider.connect({ onFinal: (result) => finals.push(result), onDone: () => resolveDone() })

    expect(provider.start({ runId: 12, language: 'uk' })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16000))
    // The Doubao stream opens asynchronously; stop only takes the streaming path once ready.
    await vi.waitFor(() => {
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'doubao_stream_open')).toBe(true)
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(provider.stop()).toBe(true)
    await done

    expect(finals[0]).toMatchObject({ asrEngine: 'doubao_v2', asrModel: 'Doubao-Seed-ASR-2.0' })
  })

  describe('Doubao stream finish failure', () => {
    const doubaoProfile = {
      id: 'doubao-account',
      provider: 'doubao_v2',
      apiKey: 'doubao-key',
      appId: '',
      model: 'Doubao-Seed-ASR-2.0',
      omniPrompt: '',
    }

    // Records two chunks on a Doubao run whose stream opens, stops it and waits for the run to finish.
    async function recordStreamedRun() {
      mocks.loadActiveAsrProfile.mockResolvedValue(doubaoProfile)
      const callbacks = { onFinal: vi.fn(), onError: vi.fn(), onDone: vi.fn() }
      const provider = new CloudAPIProvider()
      await provider.connect(callbacks)
      expect(provider.start({ runId: 13, language: 'uk' })).toBe(true)
      provider.sendAudio(new Uint8Array(16000).fill(1).buffer as ArrayBuffer)
      provider.sendAudio(new Uint8Array(16000).fill(2).buffer as ArrayBuffer)
      // The Doubao stream opens asynchronously; stop only takes the streaming path once ready.
      await vi.waitFor(() => {
        expect(mocks.invoke.mock.calls.some(([command]) => command === 'doubao_stream_open')).toBe(true)
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(provider.stop()).toBe(true)
      await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled())
      return callbacks
    }

    it('retries once with the full recording when the stream finish fails', async () => {
      mocks.invoke.mockImplementation(async (command: string) => {
        if (command === 'doubao_stream_finish') {
          throw new Error('Recognition error: server closed the connection before the final result')
        }
        if (command === 'cloud_transcribe') return { text: 'recovered text', elapsed_ms: 42 }
        return undefined
      })

      const callbacks = await recordStreamedRun()

      const cloudCalls = mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')
      expect(cloudCalls).toHaveLength(1)
      const fullRecording = new Uint8Array(32000)
      fullRecording.set(new Uint8Array(16000).fill(1), 0)
      fullRecording.set(new Uint8Array(16000).fill(2), 16000)
      const request = (cloudCalls[0][1] as {
        request: { audio_b64: string; asr_config: Record<string, unknown> }
      }).request
      expect(request.audio_b64).toBe(uint8ArrayToBase64(fullRecording))
      expect(request.asr_config.provider).toBe('doubao_v2')
      expect(callbacks.onFinal).toHaveBeenCalledWith(expect.objectContaining({ asrText: 'recovered text' }))
      expect(callbacks.onError).not.toHaveBeenCalled()
    })

    it('reports the error when the retry also fails', async () => {
      mocks.invoke.mockImplementation(async (command: string) => {
        if (command === 'doubao_stream_finish') {
          throw new Error('Recognition error: server closed the connection before the final result')
        }
        if (command === 'cloud_transcribe') throw new Error('one-shot failed')
        return undefined
      })

      const callbacks = await recordStreamedRun()

      expect(mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')).toHaveLength(1)
      expect(callbacks.onError).toHaveBeenCalledTimes(1)
      expect(callbacks.onError).toHaveBeenCalledWith(expect.stringContaining('one-shot failed'))
    })

    it('does not retry when the stream finish succeeds', async () => {
      mocks.invoke.mockImplementation(async (command: string) => (
        command === 'doubao_stream_finish' ? 'streamed text' : undefined
      ))

      const callbacks = await recordStreamedRun()

      expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
      expect(callbacks.onFinal).toHaveBeenCalledWith(expect.objectContaining({ asrText: 'streamed text' }))
    })
  })

  describe('Qwen stream finish failure', () => {
    const qwenProfile = {
      id: 'qwen-account',
      provider: 'qwen_realtime',
      apiKey: 'qwen-key',
      appId: '',
      workspaceId: 'ws-test',
      model: '',
      omniPrompt: '',
    }

    // Records two chunks on a Qwen run whose stream opens, stops it and waits for the run to finish.
    async function recordStreamedRun() {
      mocks.loadActiveAsrProfile.mockResolvedValue(qwenProfile)
      const callbacks = { onFinal: vi.fn(), onError: vi.fn(), onDone: vi.fn() }
      const provider = new CloudAPIProvider()
      await provider.connect(callbacks)
      expect(provider.start({ runId: 14, language: 'uk', streamingDisplay: true })).toBe(true)
      provider.sendAudio(new Uint8Array(16000).fill(1).buffer as ArrayBuffer)
      provider.sendAudio(new Uint8Array(16000).fill(2).buffer as ArrayBuffer)
      // The Qwen stream opens asynchronously; stop only takes the streaming path once ready.
      await vi.waitFor(() => {
        expect(mocks.invoke.mock.calls.some(([command]) => command === 'qwen_stream_open')).toBe(true)
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(provider.stop()).toBe(true)
      await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled())
      expect(mocks.invoke.mock.calls.filter(([command]) => command === 'qwen_stream_finish')).toHaveLength(1)
      return callbacks
    }

    it('retries once with the full recording when the stream finish fails', async () => {
      mocks.invoke.mockImplementation(async (command: string) => {
        if (command === 'qwen_stream_finish') {
          throw new Error('Recognition error: server closed the connection before the final result')
        }
        if (command === 'cloud_transcribe') return { text: 'recovered text', elapsed_ms: 42 }
        return undefined
      })

      const callbacks = await recordStreamedRun()

      const cloudCalls = mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')
      expect(cloudCalls).toHaveLength(1)
      const fullRecording = new Uint8Array(32000)
      fullRecording.set(new Uint8Array(16000).fill(1), 0)
      fullRecording.set(new Uint8Array(16000).fill(2), 16000)
      const request = (cloudCalls[0][1] as {
        request: { audio_b64: string; asr_config: { provider: string; extra?: Record<string, unknown> } }
      }).request
      expect(request.audio_b64).toBe(uint8ArrayToBase64(fullRecording))
      expect(request.asr_config.provider).toBe('qwen_realtime')
      expect(request.asr_config.extra).toEqual({ workspaceId: 'ws-test', language: 'uk' })
      expect(callbacks.onFinal).toHaveBeenCalledWith(expect.objectContaining({ asrText: 'recovered text' }))
      expect(callbacks.onError).not.toHaveBeenCalled()
    })

    it('reports the error when the retry also fails', async () => {
      mocks.invoke.mockImplementation(async (command: string) => {
        if (command === 'qwen_stream_finish') {
          throw new Error('Recognition error: server closed the connection before the final result')
        }
        if (command === 'cloud_transcribe') throw new Error('one-shot failed')
        return undefined
      })

      const callbacks = await recordStreamedRun()

      expect(mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')).toHaveLength(1)
      expect(callbacks.onError).toHaveBeenCalledTimes(1)
      expect(callbacks.onError).toHaveBeenCalledWith(expect.stringContaining('one-shot failed'))
    })

    it('does not retry when the stream finish succeeds', async () => {
      mocks.invoke.mockImplementation(async (command: string) => (
        command === 'qwen_stream_finish' ? 'streamed text' : undefined
      ))

      const callbacks = await recordStreamedRun()

      expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
      expect(callbacks.onFinal).toHaveBeenCalledWith(expect.objectContaining({ asrText: 'streamed text' }))
    })
  })

  describe('run-level stream failures and close order', () => {
    const doubaoProfile = {
      id: 'doubao-account',
      provider: 'doubao_v2',
      apiKey: 'doubao-key',
      appId: '',
      model: 'Doubao-Seed-ASR-2.0',
      omniPrompt: '',
    }
    const qwenProfile = {
      id: 'qwen-account',
      provider: 'qwen_realtime',
      apiKey: 'qwen-key',
      appId: '',
      workspaceId: 'ws-test',
      model: '',
      omniPrompt: '',
    }
    const deepgramProfile = {
      id: 'deepgram-account',
      provider: 'deepgram',
      apiKey: 'deepgram-key',
      appId: '',
      model: 'nova-3',
      omniPrompt: '',
    }

    async function runToOpen(openCommand: string) {
      await vi.waitFor(() => {
        expect(mocks.invoke.mock.calls.some(([command]) => command === openCommand)).toBe(true)
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
    }

    it('reports a Deepgram stream finish failure without a buffered retry', async () => {
      mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
        key === 'streamingDisplayEnabled' ? true : getDefault(key, fallback)
      ))
      mocks.loadActiveAsrProfile.mockResolvedValue(deepgramProfile)
      mocks.invoke.mockImplementation(async (command: string) => {
        if (command === 'deepgram_stream_finish') throw new Error('live finish failed')
        if (command === 'cloud_transcribe') return { text: 'unexpected buffered result', elapsed_ms: 1 }
        return undefined
      })
      const provider = new CloudAPIProvider()
      const onError = vi.fn()
      const onFinal = vi.fn()
      let resolveDone = () => {}
      const done = new Promise<void>((resolve) => { resolveDone = resolve })
      await provider.connect({ onError, onFinal, onDone: () => resolveDone() })

      expect(provider.start({ runId: 81, language: 'ru' })).toBe(true)
      provider.sendAudio(new ArrayBuffer(16000))
      await runToOpen('deepgram_stream_open')
      expect(provider.stop()).toBe(true)
      await done

      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError).toHaveBeenCalledWith(expect.stringContaining('live finish failed'))
      expect(onFinal).not.toHaveBeenCalled()
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
    })

    it('finishes a Doubao stream after a failed audio send', async () => {
      mocks.loadActiveAsrProfile.mockResolvedValue(doubaoProfile)
      mocks.invoke.mockImplementation(async (command: string) => {
        if (command === 'doubao_stream_send') throw new Error('audio send failed')
        if (command === 'doubao_stream_finish') return 'streamed despite send failure'
        if (command === 'cloud_transcribe') return { text: 'unexpected buffered result', elapsed_ms: 1 }
        return undefined
      })
      const provider = new CloudAPIProvider()
      const onFinal = vi.fn()
      let resolveDone = () => {}
      const done = new Promise<void>((resolve) => { resolveDone = resolve })
      await provider.connect({ onFinal, onDone: () => resolveDone() })

      expect(provider.start({ runId: 82, language: 'uk' })).toBe(true)
      await runToOpen('doubao_stream_open')
      provider.sendAudio(new ArrayBuffer(16000))
      expect(provider.stop()).toBe(true)
      await done

      expect(mocks.invoke.mock.calls.filter(([command]) => command === 'doubao_stream_finish')).toHaveLength(1)
      expect(onFinal).toHaveBeenCalledWith(expect.objectContaining({ asrText: 'streamed despite send failure' }))
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'doubao_stream_send')).toBe(true)
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
    })

    it('finishes a Qwen realtime stream after a failed audio send', async () => {
      mocks.loadActiveAsrProfile.mockResolvedValue(qwenProfile)
      mocks.invoke.mockImplementation(async (command: string) => {
        if (command === 'qwen_stream_send') throw new Error('audio send failed')
        if (command === 'qwen_stream_finish') return 'streamed despite send failure'
        if (command === 'cloud_transcribe') return { text: 'unexpected buffered result', elapsed_ms: 1 }
        return undefined
      })
      const provider = new CloudAPIProvider()
      const onFinal = vi.fn()
      let resolveDone = () => {}
      const done = new Promise<void>((resolve) => { resolveDone = resolve })
      await provider.connect({ onFinal, onDone: () => resolveDone() })

      expect(provider.start({ runId: 83, language: 'uk', streamingDisplay: true })).toBe(true)
      await runToOpen('qwen_stream_open')
      provider.sendAudio(new ArrayBuffer(16000))
      expect(provider.stop()).toBe(true)
      await done

      expect(mocks.invoke.mock.calls.filter(([command]) => command === 'qwen_stream_finish')).toHaveLength(1)
      expect(onFinal).toHaveBeenCalledWith(expect.objectContaining({ asrText: 'streamed despite send failure' }))
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'qwen_stream_send')).toBe(true)
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
    })

    it('falls back to buffered upload when a Deepgram send started during the open fails after the open succeeds', async () => {
      mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
        key === 'streamingDisplayEnabled' ? true : getDefault(key, fallback)
      ))
      mocks.loadActiveAsrProfile.mockResolvedValue(deepgramProfile)
      let releaseOpen!: () => void
      let rejectSend!: (reason: Error) => void
      mocks.invoke.mockImplementation((command: string) => {
        if (command === 'deepgram_stream_open') {
          return new Promise<void>((resolve) => { releaseOpen = resolve })
        }
        if (command === 'deepgram_stream_send') {
          return new Promise<void>((_resolve, reject) => { rejectSend = reject })
        }
        if (command === 'deepgram_stream_finish') return Promise.resolve('unexpected streamed result')
        if (command === 'cloud_transcribe') return Promise.resolve({ text: 'buffered result', elapsed_ms: 42 })
        return Promise.resolve(undefined)
      })
      const provider = new CloudAPIProvider()
      const onFinal = vi.fn()
      const onError = vi.fn()
      let resolveDone = () => {}
      const done = new Promise<void>((resolve) => { resolveDone = resolve })
      await provider.connect({ onFinal, onError, onDone: () => resolveDone() })

      expect(provider.start({ runId: 87, language: 'ru' })).toBe(true)
      provider.sendAudio(new ArrayBuffer(16000))
      await vi.waitFor(() => {
        expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_open')).toBe(true)
      })
      expect(provider.stop()).toBe(true)
      await vi.waitFor(() => {
        expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_send')).toBe(true)
      })

      releaseOpen()
      await vi.waitFor(() => {
        expect(mocks.addRuntimeEvent.mock.calls.some((call) => call[2] === 'Deepgram streaming: ready')).toBe(true)
      })
      rejectSend(new Error('socket is gone after the open'))
      await done

      expect(mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')).toHaveLength(1)
      expect(onFinal).toHaveBeenCalledWith(expect.objectContaining({ asrText: 'buffered result' }))
      expect(onError).not.toHaveBeenCalled()
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_finish')).toBe(false)
    })

    it('opens the Doubao stream with realtime disabled when live captions are off', async () => {
      mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
        key === 'streamingDisplayEnabled' ? false : getDefault(key, fallback)
      ))
      mocks.loadActiveAsrProfile.mockResolvedValue(doubaoProfile)
      mocks.invoke.mockImplementation(async (command: string) => (
        command === 'doubao_stream_finish' ? 'recognized' : undefined
      ))
      const provider = new CloudAPIProvider()
      const onFinal = vi.fn()
      let resolveDone = () => {}
      const done = new Promise<void>((resolve) => { resolveDone = resolve })
      await provider.connect({ onFinal, onDone: () => resolveDone() })

      expect(provider.start({ runId: 84, language: 'uk' })).toBe(true)
      provider.sendAudio(new ArrayBuffer(16000))
      await runToOpen('doubao_stream_open')

      const openArgs = mocks.invoke.mock.calls.find(([command]) => command === 'doubao_stream_open')?.[1]
      expect(openArgs).toMatchObject({ realtime: false })

      expect(provider.stop()).toBe(true)
      await done
      expect(onFinal).toHaveBeenCalledWith(expect.objectContaining({ asrText: 'recognized' }))
    })

    it.each([
      { name: 'Doubao with captions off', runId: 91, profile: doubaoProfile, streamingDisplayEnabled: false, streamPrefix: 'doubao_stream' },
      { name: 'Doubao with captions on', runId: 92, profile: doubaoProfile, streamingDisplayEnabled: true, streamPrefix: 'doubao_stream' },
      { name: 'Qwen realtime', runId: 93, profile: qwenProfile, streamingDisplayEnabled: true, streamPrefix: 'qwen_stream' },
      {
        name: 'Qwen audio stream',
        runId: 94,
        profile: {
          id: 'qwen-audio-account',
          provider: 'qwen_audio_stream',
          apiKey: 'qwen-key',
          appId: '',
          model: '',
          omniPrompt: '',
        },
        streamingDisplayEnabled: true,
        streamPrefix: 'qwen_audio_stream',
      },
    ])('does not open a stream for a $name run that disables streaming', async ({
      runId,
      profile,
      streamingDisplayEnabled,
      streamPrefix,
    }) => {
      mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
        key === 'streamingDisplayEnabled' ? streamingDisplayEnabled : getDefault(key, fallback)
      ))
      mocks.loadActiveAsrProfile.mockResolvedValue(profile)
      mocks.invoke.mockImplementation(async (command: string) => {
        if (command === 'cloud_transcribe') return { text: 'recognized', elapsed_ms: 24 }
        if (command.endsWith('_stream_finish')) return 'streamed'
        return undefined
      })
      const provider = new CloudAPIProvider()
      const onFinal = vi.fn()
      let resolveDone = () => {}
      const done = new Promise<void>((resolve) => { resolveDone = resolve })
      await provider.connect({ onFinal, onDone: () => resolveDone() })
      const audio = new Uint8Array(16_000).fill(7)

      expect(provider.start({ runId, language: 'uk', disableStreaming: true })).toBe(true)
      provider.sendAudio(audio.buffer as ArrayBuffer)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(provider.stop()).toBe(true)
      await done

      const commands = mocks.invoke.mock.calls.map(([command]) => String(command))
      for (const suffix of ['open', 'send', 'finish']) {
        expect(commands).not.toContain(`${streamPrefix}_${suffix}`)
      }
      const cloudCalls = mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')
      expect(cloudCalls).toHaveLength(1)
      const request = (cloudCalls[0][1] as {
        request: { audio_b64: string; asr_config: { provider: string } }
      }).request
      expect(request.audio_b64).toBe(uint8ArrayToBase64(audio))
      expect(request.asr_config.provider).toBe(profile.provider)
      expect(onFinal).toHaveBeenCalledWith(expect.objectContaining({ asrText: 'recognized' }))
    })

    it('closes the untagged stream commands in a fixed order after a Doubao run', async () => {
      mocks.loadActiveAsrProfile.mockResolvedValue(doubaoProfile)
      mocks.invoke.mockImplementation(async (command: string) => (
        command === 'doubao_stream_finish' ? 'recognized' : undefined
      ))
      const provider = new CloudAPIProvider()
      const onFinal = vi.fn()
      let resolveDone = () => {}
      const done = new Promise<void>((resolve) => { resolveDone = resolve })
      await provider.connect({ onFinal, onDone: () => resolveDone() })

      expect(provider.start({ runId: 86, language: 'uk' })).toBe(true)
      provider.sendAudio(new ArrayBuffer(16000))
      await runToOpen('doubao_stream_open')
      expect(provider.stop()).toBe(true)
      await done

      await vi.waitFor(() => {
        expect(mocks.invoke.mock.calls
          .map(([command]) => String(command))
          .filter((command) => command.endsWith('_stream_close'))
        ).toEqual([
          'doubao_stream_close',
          'qwen_stream_close',
          'qwen_audio_stream_close',
          'deepgram_stream_close',
        ])
      })
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'gemini_stream_close')).toBe(false)
    })
  })

  it('sends the selected speech language to the Qwen realtime session', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'qwen-account',
      provider: 'qwen_realtime',
      apiKey: 'qwen-key',
      appId: '',
      workspaceId: 'ws-test',
      model: '',
      omniPrompt: '',
    })
    mocks.invoke.mockImplementation(async (command: string) => (
      command === 'qwen_stream_finish' ? 'recognized' : undefined
    ))

    const provider = new CloudAPIProvider()
    const finals: Array<{ asrEngine?: string; asrText?: string }> = []
    let resolveDone = () => {}
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    await provider.connect({ onFinal: (result) => finals.push(result), onDone: () => resolveDone() })

    expect(provider.start({ runId: 21, language: 'uk', streamingDisplay: true })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16000))
    // The Qwen stream opens asynchronously; stop only takes the streaming path once ready.
    await vi.waitFor(() => {
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'qwen_stream_open')).toBe(true)
    })
    const openArgs = mocks.invoke.mock.calls.find(([command]) => command === 'qwen_stream_open')?.[1] as {
      language?: string
      realtime?: boolean
      workspaceId?: string
    }
    expect(openArgs.language).toBe('uk')
    expect(openArgs.realtime).toBe(true)
    expect(openArgs.workspaceId).toBe('ws-test')

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(provider.stop()).toBe(true)
    await done

    expect(finals[0]).toMatchObject({ asrEngine: 'qwen_realtime', asrText: 'recognized' })
  })

  it('does not dispatch Auto chat after cancellation while multipart is pending', async () => {
    let rejectMultipart!: (reason: string) => void
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'cancel-custom-asr',
      provider: 'openai_compat',
      baseUrl: 'http://localhost:8090/v1',
      apiKey: 'cancel-key',
      appId: '',
      model: 'cancel-model',
      protocol: 'auto',
      omniPrompt: '',
    })
    mocks.invoke.mockImplementation((command: string) => {
      if (command === 'cloud_transcribe') {
        return new Promise((_resolve, reject) => { rejectMultipart = reject })
      }
      return Promise.resolve(undefined)
    })
    const callbacks = { onASR: vi.fn(), onFinal: vi.fn(), onError: vi.fn(), onDone: vi.fn() }
    const provider = new CloudAPIProvider()
    await provider.connect(callbacks)
    expect(provider.start({ runId: 9, language: 'uk' })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16000))
    expect(provider.stop()).toBe(true)

    await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(true))
    provider.cancel()
    rejectMultipart('sayit_error:asr_protocol_mismatch:route mismatch')
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(true))
    await Promise.resolve()

    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')).toHaveLength(1)
    expect(callbacks.onASR).not.toHaveBeenCalled()
    expect(callbacks.onFinal).not.toHaveBeenCalled()
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it('streams Deepgram through its own transport and stamps the catalog model', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
      key === 'streamingDisplayEnabled' ? true : getDefault(key, fallback)
    ))
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-account',
      provider: 'deepgram',
      apiKey: 'deepgram-key',
      appId: '',
      model: 'nova-3',
      omniPrompt: '',
    })
    mocks.invoke.mockImplementation(async (command: string) => (
      command === 'deepgram_stream_finish' ? 'recognized' : undefined
    ))

    const provider = new CloudAPIProvider()
    const finals: Array<{ asrEngine?: string; asrModel?: string }> = []
    let resolveDone = () => {}
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    await provider.connect({ onFinal: (result) => finals.push(result), onDone: () => resolveDone() })

    expect(provider.start({ runId: 13, language: 'ru' })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16000))
    // The Deepgram stream opens asynchronously; stop only takes the streaming path once ready.
    await vi.waitFor(() => {
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_open')).toBe(true)
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Once ready, new audio must be pushed to the stream by the periodic flush,
    // not held until stop.
    provider.sendAudio(new ArrayBuffer(16000))
    await vi.waitFor(() => {
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_send')).toBe(true)
    }, { timeout: 2000 })
    expect(provider.stop()).toBe(true)
    await done

    const openCall = mocks.invoke.mock.calls.find(([command]) => command === 'deepgram_stream_open')
    expect(openCall?.[1]).toMatchObject({
      config: {
        provider: 'deepgram',
        api_key: 'deepgram-key',
        app_id: '',
        extra: { model: 'nova-3', language: 'ru' },
      },
      sampleRate: 16000,
    })
    expect(finals[0]).toMatchObject({ asrEngine: 'deepgram', asrModel: 'nova-3' })
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
  })

  it('transcribes a completed Deepgram segment without opening a live socket when captions are off', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
      key === 'streamingDisplayEnabled' ? false : getDefault(key, fallback)
    ))
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-account', provider: 'deepgram', apiKey: 'deepgram-key',
      appId: '', model: 'nova-3', omniPrompt: '',
    })
    const provider = new CloudAPIProvider()
    const finals: Array<{ asrText: string; asrEngine?: string }> = []
    let resolveDone = () => {}
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    await provider.connect({ onFinal: (result) => finals.push(result), onDone: () => resolveDone() })

    expect(provider.start({ runId: 14, language: 'en', disableAi: true })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16000))
    await vi.waitFor(() => {
      expect(mocks.addRuntimeEvent.mock.calls.some((call) => call[2] === 'Streaming display decision')).toBe(true)
    })
    const decisionCall = mocks.addRuntimeEvent.mock.calls.find((call) => call[2] === 'Streaming display decision')
    expect(decisionCall?.[3]).toEqual(expect.objectContaining({ settingOn: false, startOpt: false, realtime: false }))
    expect(provider.stop()).toBe(true)
    await done
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(finals).toEqual([expect.objectContaining({ asrText: 'recognized', asrEngine: 'deepgram' })])
    const requests = mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')
    expect(requests).toHaveLength(1)
    expect(requests[0][1]).toMatchObject({ request: {
      sample_rate: 16000,
      asr_config: { provider: 'deepgram', extra: { model: 'nova-3', language: 'en' } },
    } })
    expect(mocks.invoke.mock.calls.some(([command]) => (
      command === 'deepgram_stream_open' || command === 'deepgram_stream_send' || command === 'deepgram_stream_finish'
    ))).toBe(false)
    provider.disconnect()
  })

  it('keeps subtitle segment runs on the HTTP path even when live captions are enabled', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
      key === 'streamingDisplayEnabled' ? true : getDefault(key, fallback)
    ))
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-account', provider: 'deepgram', apiKey: 'deepgram-key',
      appId: '', model: 'nova-3', omniPrompt: '',
    })
    const provider = new CloudAPIProvider()
    const finals: Array<{ asrText: string }> = []
    let resolveDone = () => {}
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    await provider.connect({ onFinal: (result) => finals.push(result), onDone: () => resolveDone() })

    expect(provider.start({ runId: 15, language: 'ru', disableStreaming: true })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16000))
    expect(provider.stop()).toBe(true)
    await done
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(mocks.invoke.mock.calls.some(([command]) => (
      command === 'deepgram_stream_open' || command === 'deepgram_stream_send' || command === 'deepgram_stream_finish'
    ))).toBe(false)
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')).toHaveLength(1)
    expect(finals).toEqual([expect.objectContaining({ asrText: 'recognized' })])
    provider.disconnect()
  })

  it('falls back to the buffered HTTP path when a Deepgram stream send fails', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
      key === 'streamingDisplayEnabled' ? true : getDefault(key, fallback)
    ))
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-account', provider: 'deepgram', apiKey: 'deepgram-key',
      appId: '', model: 'nova-3', omniPrompt: '',
    })
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'deepgram_stream_send') throw new Error('socket is gone')
      if (command === 'cloud_transcribe') return { text: 'recognized', elapsed_ms: 24 }
      return undefined
    })

    const provider = new CloudAPIProvider()
    const finals: Array<{ asrText: string }> = []
    let resolveDone = () => {}
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    await provider.connect({ onFinal: (result) => finals.push(result), onDone: () => resolveDone() })

    expect(provider.start({ runId: 16, language: 'ru' })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16000))
    await vi.waitFor(() => {
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_open')).toBe(true)
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Queued after the stream is ready, so the periodic flush attempts to send it and fails.
    provider.sendAudio(new ArrayBuffer(16000))
    await vi.waitFor(() => {
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_send')).toBe(true)
    }, { timeout: 2000 })
    // Let the rejected send clear stream readiness before stopping.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(provider.stop()).toBe(true)
    await done

    expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_finish')).toBe(false)
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')).toHaveLength(1)
    expect(finals).toEqual([expect.objectContaining({ asrText: 'recognized' })])
  })

  it('opens a tagged live session from one immutable Deepgram profile and forwards tagged events', async () => {
    const profile = {
      id: 'deepgram-live',
      provider: 'deepgram',
      apiKey: 'live-key',
      appId: '',
      console: 'new',
      otherKey: '',
      workspaceId: '',
      model: 'nova-3',
      omniPrompt: '',
      deepgramKeytermsEnabled: true,
    }
    mocks.loadActiveAsrProfile.mockResolvedValue(profile)
    mocks.invoke.mockImplementation(async (command: string) => (
      command === 'deepgram_stream_open' ? 'deepgram_keyterm_limit' : undefined
    ))
    const options = { runId: 50, language: 'uk', hotwords: ['SayIt'] }
    const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
    const provider = new CloudAPIProvider()
    const openPromise = provider.openLive(options, callbacks)
    options.hotwords[0] = 'mutated-caller-value'

    const session = await openPromise
    expect(session).not.toBeNull()
    expect(mocks.loadActiveAsrProfile).toHaveBeenCalledTimes(1)
    expect(mocks.getSetting).not.toHaveBeenCalled()
    expect(mocks.eventOrder).toEqual(['deepgram-live-result', 'deepgram-live-error'])
    expect(mocks.boundaryOrder.slice(0, 3)).toEqual([
      'listen:deepgram-live-result',
      'listen:deepgram-live-error',
      'invoke:deepgram_stream_open',
    ])
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_open')).toHaveLength(1)
    const openArgs = mocks.invoke.mock.calls.find(([command]) => command === 'deepgram_stream_open')?.[1]
    expect(openArgs).toMatchObject({
      config: {
        provider: 'deepgram',
        api_key: 'live-key',
        app_id: '',
        extra: { model: 'nova-3', language: 'uk', keyterms_enabled: true },
      },
      sampleRate: 16000,
      hotwords: ['SayIt'],
    })
    const sessionId = (openArgs as { sessionId: string }).sessionId
    expect(typeof sessionId).toBe('string')
    expect(sessionId.length).toBeGreaterThan(0)
    expect(callbacks.onWarning).toHaveBeenCalledExactlyOnceWith({
      sessionId,
      code: 'deepgram_keyterm_limit',
      asrEngine: 'deepgram',
      asrModel: 'nova-3',
    })

    for (const listener of mocks.listeners.get('deepgram-live-result') ?? []) {
      listener({ payload: {
        sessionId,
        resultId: 7,
        audioStartMs: 1250,
        audioEndMs: 1500,
        text: '',
        isFinal: true,
        speechFinal: true,
        fromFinalize: true,
      } })
    }
    expect(callbacks.onResult).toHaveBeenCalledExactlyOnceWith({
      sessionId,
      resultId: 7,
      audioStartMs: 1250,
      audioEndMs: 1500,
      text: '',
      isFinal: true,
      speechFinal: true,
      fromFinalize: true,
      asrEngine: 'deepgram',
      asrModel: 'nova-3',
    })
    expect(profile.apiKey).toBe('live-key')
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
    expect(mocks.polishWithClientAi).not.toHaveBeenCalled()
    await session?.close()
  })

  it('keeps a completed buffered run from closing the socket of an open live owner', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
    })
    const provider = new CloudAPIProvider()
    const liveCallbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
    const session = await provider.openLive({ runId: 72 }, liveCallbacks)
    expect(session).not.toBeNull()

    let finishRun!: () => void
    const runDone = new Promise<void>((resolve) => { finishRun = resolve })
    const onFinal = vi.fn()
    await provider.connect({ onFinal, onDone: finishRun })
    expect(provider.start({ runId: 73, disableStreaming: true })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16000))
    provider.stop()
    await runDone

    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(true)
    expect(onFinal).toHaveBeenCalledWith(expect.objectContaining({ asrText: 'recognized' }))

    const sessionId = session?.sessionId
    for (const listener of mocks.listeners.get('deepgram-live-result') ?? []) {
      listener({ payload: {
        sessionId,
        resultId: 11,
        audioStartMs: 0,
        audioEndMs: 500,
        text: 'live text',
        isFinal: true,
        speechFinal: true,
        fromFinalize: false,
      } })
    }
    expect(liveCallbacks.onResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId, text: 'live text' }))
    expect(liveCallbacks.onError).not.toHaveBeenCalled()

    await session?.close()
    for (const command of ['doubao_stream_close', 'qwen_stream_close', 'qwen_audio_stream_close']) {
      expect(mocks.invoke.mock.calls.filter(([name]) => name === command)).toHaveLength(1)
    }
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_close')).toEqual([
      ['deepgram_stream_close', { sessionId }],
    ])
  })

  it('returns null for a known unsupported live profile without opening or using batch recognition', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'openai-profile', provider: 'openai_transcribe', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'whisper-1', omniPrompt: '',
    })
    const provider = new CloudAPIProvider()

    await expect(provider.openLive(
      { runId: 51 },
      { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() },
    )).resolves.toBeNull()

    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(mocks.polishWithClientAi).not.toHaveBeenCalled()
  })

  it('rejects a failed Deepgram live open instead of returning unsupported or falling back to HTTP', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
    })
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'deepgram_stream_open') throw new Error('Deepgram handshake failed')
      return undefined
    })
    const provider = new CloudAPIProvider()
    const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }

    await expect(provider.openLive(
      { runId: 52 },
      callbacks,
    )).rejects.toThrow('Deepgram handshake failed')

    expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual([
      'deepgram_stream_open',
      'deepgram_stream_close',
    ])
    expect(mocks.invoke.mock.calls[1][1]).toEqual({ sessionId: expect.any(String) })
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
    expect(mocks.polishWithClientAi).not.toHaveBeenCalled()
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it('cleans up a failed Flux open with Flux commands without batch fallback', async () => {
    const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
    const fluxProfile = {
      id: 'flux-profile', provider: 'deepgram_flux', apiKey: 'key', appId: '',
      console: 'new' as const, otherKey: '', workspaceId: '', model: 'flux-general-multi', omniPrompt: '',
    }
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'deepgram_flux_stream_open') throw new Error('Flux handshake failed')
      return undefined
    })
    const provider = new CloudAPIProvider()

    await expect(provider.openLive({ runId: 55, asrProfile: fluxProfile }, callbacks)).rejects.toThrow('Flux handshake failed')

    expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual([
      'deepgram_flux_stream_open',
      'deepgram_flux_stream_close',
    ])
    expect(mocks.listeners.get('deepgram-live-result')?.size ?? 0).toBe(0)
    expect(mocks.listeners.get('deepgram-live-error')?.size ?? 0).toBe(0)
    expect(callbacks.onError).not.toHaveBeenCalled()
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_close')).toBe(false)
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
  })

  it('ignores a session-mismatched Flux event while the current session remains active', async () => {
    const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'flux-profile', provider: 'deepgram_flux', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'flux-general-multi', omniPrompt: '',
    })
    const provider = new CloudAPIProvider()
    const session = await provider.openLive({ runId: 56 }, callbacks)
    const resultHandler = [...(mocks.listeners.get('deepgram-live-result') ?? [])][0]
    const errorHandler = [...(mocks.listeners.get('deepgram-live-error') ?? [])][0]

    resultHandler?.({ payload: {
      sessionId: 'stale-flux-session', resultId: 1, audioStartMs: 0, audioEndMs: 10,
      text: 'stale', isFinal: true, speechFinal: true, fromFinalize: false,
    } })
    errorHandler?.({ payload: { sessionId: 'stale-flux-session', message: 'stale error' } })

    expect(callbacks.onResult).not.toHaveBeenCalled()
    expect(callbacks.onError).not.toHaveBeenCalled()
    await session?.close()
  })

  it('rejects stale live events after closing and opening a replacement session', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
    })
    const provider = new CloudAPIProvider()
    const oldCallbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
    const oldSession = await provider.openLive({ runId: 53 }, oldCallbacks)
    const oldHandler = [...(mocks.listeners.get('deepgram-live-result') ?? [])][0]
    await oldSession?.close()

    const newCallbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
    const newSession = await provider.openLive({ runId: 54 }, newCallbacks)
    const openCalls = mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_open')
    const newOpenArgs = openCalls[openCalls.length - 1]?.[1] as { sessionId: string }
    const staleResult = {
      sessionId: oldSession?.sessionId,
      resultId: 1,
      audioStartMs: 0,
      audioEndMs: 100,
      text: 'stale',
      isFinal: true,
      speechFinal: true,
      fromFinalize: false,
    }

    expect(newOpenArgs.sessionId).not.toBe(oldSession?.sessionId)
    expect(oldHandler).toBeTypeOf('function')
    oldHandler!({ payload: staleResult })
    expect(oldCallbacks.onResult).not.toHaveBeenCalled()

    const currentHandler = [...(mocks.listeners.get('deepgram-live-result') ?? [])][0]
    expect(currentHandler).toBeTypeOf('function')
    currentHandler!({ payload: staleResult })
    expect(newCallbacks.onResult).not.toHaveBeenCalled()
    const currentResult = { ...staleResult, sessionId: newOpenArgs.sessionId, resultId: 2, text: 'current' }
    currentHandler!({ payload: currentResult })
    expect(newCallbacks.onResult).toHaveBeenCalledExactlyOnceWith({
      ...currentResult,
      asrEngine: 'deepgram',
      asrModel: 'nova-3',
    })
    await newSession?.close()
  })

  it('sends bounded ordered audio with only one unresolved IPC send at a time', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
    })
    let releaseFirstSend!: () => void
    let activeSends = 0
    let totalSends = 0
    let maxActiveSends = 0
    mocks.invoke.mockImplementation((command: string) => {
      if (command !== 'deepgram_stream_send') return Promise.resolve(undefined)
      totalSends++
      activeSends++
      maxActiveSends = Math.max(maxActiveSends, activeSends)
      if (totalSends === 1) {
        return new Promise<void>((resolve) => {
          releaseFirstSend = () => {
            activeSends--
            resolve()
          }
        })
      }
      activeSends--
      return Promise.resolve(undefined)
    })
    const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
    const provider = new CloudAPIProvider()
    const session = await provider.openLive({ runId: 55 }, callbacks)
    const first = new Uint8Array(12000).fill(0x11)
    const second = new Uint8Array(8000).fill(0x22)
    const third = new Uint8Array(5000).fill(0x33)

    session?.sendAudio(first.slice().buffer)
    session?.sendAudio(second.slice().buffer)
    session?.sendAudio(third.slice().buffer)
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_send')).toHaveLength(1))
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_send')).toHaveLength(1)
    releaseFirstSend()
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_send')).toHaveLength(2))
    await session?.close()

    const concatenated = concatByteChunks(
      mocks.invoke.mock.calls
        .filter(([command]) => command === 'deepgram_stream_send')
        .map(([, args]) => base64ToUint8Array((args as { pcmB64: string }).pcmB64)),
    )
    expect(concatenated).toEqual(new Uint8Array([...first, ...second, ...third]))
    expect(maxActiveSends).toBe(1)
    expect(mocks.invoke.mock.calls
      .filter(([command]) => command === 'deepgram_stream_send')
      .map(([, args]) => (args as { sessionId: string }).sessionId))
      .toEqual([session?.sessionId, session?.sessionId])
  })

  it('charges in-flight audio against the 384000-byte cap and makes overflow terminal', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
    })
    let releaseSend!: () => void
    mocks.invoke.mockImplementation((command: string) => {
      if (command === 'deepgram_stream_send') {
        return new Promise<void>((resolve) => { releaseSend = resolve })
      }
      return Promise.resolve(undefined)
    })
    const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
    const provider = new CloudAPIProvider()
    const session = await provider.openLive({ runId: 56 }, callbacks)

    session?.sendAudio(new ArrayBuffer(16000))
    await vi.waitFor(() => expect(releaseSend).toBeTypeOf('function'))
    session?.sendAudio(new ArrayBuffer(368000))
    session?.sendAudio(new ArrayBuffer(1))

    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: session?.sessionId,
      asrEngine: 'deepgram',
      asrModel: 'nova-3',
    }))
    releaseSend()
    await session?.close()
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_send')).toHaveLength(1)
  })

  it('places Finalize at its audio frontier, coalesces identical frontiers, and waits only for native write completion', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
    })
    const pending: Array<() => void> = []
    mocks.invoke.mockImplementation((command: string) => {
      if (command === 'deepgram_stream_send' || command === 'deepgram_stream_finalize') {
        return new Promise<void>((resolve) => { pending.push(resolve) })
      }
      return Promise.resolve(undefined)
    })
    const provider = new CloudAPIProvider()
    const session = await provider.openLive(
      { runId: 57 },
      { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() },
    )
    session?.sendAudio(new ArrayBuffer(16000))
    const finalize = session?.finalize()
    const repeatedFinalize = session?.finalize()
    session?.sendAudio(new ArrayBuffer(16000))
    expect(repeatedFinalize).toBe(finalize)

    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_send')).toHaveLength(1))
    expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual([
      'deepgram_stream_open',
      'deepgram_stream_send',
    ])
    pending.shift()?.()
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual([
      'deepgram_stream_open',
      'deepgram_stream_send',
      'deepgram_stream_finalize',
    ]))
    let closed = false
    const closing = session?.close().then(() => { closed = true })
    await Promise.resolve()
    expect(closed).toBe(false)
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_close')).toBe(false)
    let finalized = false
    void finalize?.then(() => { finalized = true })
    pending.shift()?.()
    await finalize
    expect(finalized).toBe(true)
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_send')).toHaveLength(2))
    pending.shift()?.()
    await closing
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_finalize')).toHaveLength(1)
    expect(mocks.invoke.mock.calls.find(([command]) => command === 'deepgram_stream_finalize')?.[1])
      .toEqual({ sessionId: session?.sessionId })
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_finish')).toBe(false)
  })

  it('cancels an opening epoch only after the captured tagged owner is closed', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
    })
    let completeOpen!: () => void
    mocks.invoke.mockImplementation((command: string) => command === 'deepgram_stream_open'
      ? new Promise<void>((resolve) => { completeOpen = resolve })
      : Promise.resolve(undefined))
    const provider = new CloudAPIProvider()
    const open = provider.openLive(
      { runId: 58 },
      { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() },
    )
    await vi.waitFor(() => expect(completeOpen).toBeTypeOf('function'))
    const openArgs = mocks.invoke.mock.calls.find(([command]) => command === 'deepgram_stream_open')?.[1] as { sessionId: string }
    let closed = false
    const close = provider.closeLive().then(() => { closed = true })
    await Promise.resolve()

    expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_close')).toBe(false)
    expect(closed).toBe(false)
    completeOpen()
    await expect(open).resolves.toBeNull()
    await close

    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_close')).toEqual([
      ['deepgram_stream_close', { sessionId: openArgs.sessionId }],
    ])
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_finish')).toBe(false)
  })

  it('rejects a native open that settles after its watchdog, after awaiting tagged cleanup', async () => {
    vi.useFakeTimers()
    try {
      mocks.loadActiveAsrProfile.mockResolvedValue({
        id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
        console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
      })
      let completeOpen!: () => void
      let completeClose!: () => void
      mocks.invoke.mockImplementation((command: string) => {
        if (command === 'deepgram_stream_open') {
          return new Promise<void>((resolve) => { completeOpen = resolve })
        }
        if (command === 'deepgram_stream_close') {
          return new Promise<void>((resolve) => { completeClose = resolve })
        }
        return Promise.resolve(undefined)
      })
      const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
      const provider = new CloudAPIProvider()
      let openingSettled = false
      const opening = provider.openLive({ runId: 65 }, callbacks).then(
        (session) => {
          openingSettled = true
          return { session }
        },
        (error: unknown) => {
          openingSettled = true
          return { error }
        },
      )
      for (let attempt = 0; attempt < 12 && !completeOpen; attempt++) await Promise.resolve()
      expect(completeOpen).toBeTypeOf('function')
      const openArgs = mocks.invoke.mock.calls.find(([command]) => command === 'deepgram_stream_open')?.[1] as { sessionId: string }

      await vi.advanceTimersByTimeAsync(10_001)
      expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        sessionId: openArgs.sessionId,
        message: expect.stringMatching(/stalled/i),
      }))
      completeOpen()
      for (let attempt = 0; attempt < 12 && !completeClose; attempt++) await Promise.resolve()

      expect(completeClose).toBeTypeOf('function')
      expect(openingSettled).toBe(false)
      expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_close')).toEqual([
        ['deepgram_stream_close', { sessionId: openArgs.sessionId }],
      ])

      completeClose()
      const outcome = await opening
      expect(outcome).toHaveProperty('error')
      expect(outcome).not.toHaveProperty('session')
      expect(String((outcome as { error: unknown }).error)).toMatch(/stalled/i)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects a tagged open error after settling and leaves failed tagged cleanup retryable', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
    })
    let completeOpen!: () => void
    let closeAttempts = 0
    mocks.invoke.mockImplementation((command: string) => {
      if (command === 'deepgram_stream_open') {
        return new Promise<void>((resolve) => { completeOpen = resolve })
      }
      if (command === 'deepgram_stream_close' && ++closeAttempts === 1) {
        return Promise.reject(new Error('captured owner close failed'))
      }
      return Promise.resolve(undefined)
    })
    const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
    const provider = new CloudAPIProvider()
    let returnedSession: Awaited<ReturnType<CloudAPIProvider['openLive']>> | undefined
    let openError: unknown
    const opening = provider.openLive({ runId: 66 }, callbacks).then(
      (session) => { returnedSession = session },
      (error: unknown) => { openError = error },
    )
    for (let attempt = 0; attempt < 12 && !completeOpen; attempt++) await Promise.resolve()
    expect(completeOpen).toBeTypeOf('function')
    const openArgs = mocks.invoke.mock.calls.find(([command]) => command === 'deepgram_stream_open')?.[1] as { sessionId: string }
    for (const listener of mocks.listeners.get('deepgram-live-error') ?? []) {
      listener({ payload: { sessionId: openArgs.sessionId, message: 'sayit_error:connect_failed:Deepgram closed the live stream unexpectedly' } })
    }
    completeOpen()
    await opening

    expect(returnedSession).toBeUndefined()
    expect(openError).toBeInstanceOf(Error)
    expect(String(openError)).toMatch(/Deepgram closed the live stream unexpectedly/)
    expect(String(openError)).toMatch(/captured owner close failed/)
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_close')).toEqual([
      ['deepgram_stream_close', { sessionId: openArgs.sessionId }],
    ])
    await expect(provider.openLive(
      { runId: 67 },
      { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() },
    )).rejects.toThrow(/owner|cleanup|close/i)
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_open')).toHaveLength(1)

    await provider.closeLive()
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_close')).toEqual([
      ['deepgram_stream_close', { sessionId: openArgs.sessionId }],
      ['deepgram_stream_close', { sessionId: openArgs.sessionId }],
    ])
  })

  it('keeps a failed live cleanup owner retryable and blocks replacement opens', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
    })
    let closeAttempts = 0
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'deepgram_stream_close' && ++closeAttempts === 1) throw new Error('native owner still active')
      return undefined
    })
    const provider = new CloudAPIProvider()
    const first = await provider.openLive(
      { runId: 59 },
      { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() },
    )

    await expect(first?.close()).rejects.toThrow('native owner still active')
    expect(closeAttempts).toBe(1)
    await expect(provider.openLive(
      { runId: 60 },
      { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() },
    )).rejects.toThrow(/cleanup|close|owner/i)
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_open')).toHaveLength(1)

    await provider.closeLive()
    expect(closeAttempts).toBe(2)
    const replacement = await provider.openLive(
      { runId: 61 },
      { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() },
    )
    expect(replacement).not.toBeNull()
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_open')).toHaveLength(2)
    await replacement?.close()
  })

  it('releases the owner after a close-window watchdog when tagged native close succeeds', async () => {
    vi.useFakeTimers()
    try {
      mocks.loadActiveAsrProfile.mockResolvedValue({
        id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
        console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
      })
      let releaseSend!: () => void
      let releaseClose!: () => void
      let closeAttempts = 0
      mocks.invoke.mockImplementation((command: string) => {
        if (command === 'deepgram_stream_send') return new Promise<void>((resolve) => { releaseSend = resolve })
        if (command === 'deepgram_stream_close' && ++closeAttempts === 1) {
          return new Promise<void>((resolve) => { releaseClose = resolve })
        }
        return Promise.resolve(undefined)
      })
      const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
      const provider = new CloudAPIProvider()
      const session = await provider.openLive({ runId: 73 }, callbacks)
      session?.sendAudio(new ArrayBuffer(16000))
      for (let attempt = 0; attempt < 12 && !releaseSend; attempt++) await Promise.resolve()
      expect(releaseSend).toBeTypeOf('function')

      const closing = session?.close()
      await vi.advanceTimersByTimeAsync(5001)
      expect(callbacks.onError).not.toHaveBeenCalled()
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_close')).toBe(false)

      releaseSend()
      for (let attempt = 0; attempt < 12 && !releaseClose; attempt++) await Promise.resolve()
      expect(releaseClose).toBeTypeOf('function')
      await expect(provider.openLive(
        { runId: 74 },
        { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() },
      )).rejects.toThrow(/cleanup.*pending/i)

      releaseClose()
      await expect(closing).resolves.toBeUndefined()
      expect(callbacks.onError).not.toHaveBeenCalled()
      expect(mocks.addRuntimeEvent).toHaveBeenCalledWith(
        'warn',
        'cloud_api',
        expect.stringMatching(/live operation failed while closing/i),
        expect.objectContaining({
          sessionId: session?.sessionId,
          error: expect.stringMatching(/deepgram_stream_send operation stalled/i),
        }),
      )

      const replacement = await provider.openLive(
        { runId: 75 },
        { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() },
      )
      expect(replacement).not.toBeNull()
      await replacement?.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps all close callers pending until an in-flight native operation actually completes', async () => {
    vi.useFakeTimers()
    try {
      mocks.loadActiveAsrProfile.mockResolvedValue({
        id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
        console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
      })
      let releaseSend!: () => void
      mocks.invoke.mockImplementation((command: string) => command === 'deepgram_stream_send'
        ? new Promise<void>((resolve) => { releaseSend = resolve })
        : Promise.resolve(undefined))
      const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
      const provider = new CloudAPIProvider()
      const session = await provider.openLive({ runId: 76 }, callbacks)
      session?.sendAudio(new ArrayBuffer(16000))
      await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_send')).toBe(true))
      let completed = 0
      let closeError: unknown
      const closing = session?.close().then(() => { completed++ }, (error: unknown) => { closeError = error; completed++ })

      await vi.advanceTimersByTimeAsync(10_001)
      expect(completed).toBe(0)
      expect(closeError).toBeUndefined()
      expect(callbacks.onError).not.toHaveBeenCalled()
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_close')).toBe(false)

      const retry = provider.closeLive().then(() => { completed++ })
      await vi.advanceTimersByTimeAsync(10_001)
      expect(completed).toBe(0)
      await expect(provider.openLive(
        { runId: 77 },
        { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() },
      )).rejects.toThrow(/cleanup.*pending/i)
      releaseSend()
      await Promise.all([closing, retry])
      expect(completed).toBe(2)
      expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_close')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps failed-open cleanup reachable through closeLive and never invokes an untagged close', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
    })
    let closeAttempts = 0
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'deepgram_stream_open') throw new Error('handshake failed')
      if (command === 'deepgram_stream_close' && ++closeAttempts === 1) throw new Error('close timed out')
      return undefined
    })
    const provider = new CloudAPIProvider()

    await expect(provider.openLive(
      { runId: 62 },
      { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() },
    )).rejects.toThrow(/handshake failed|close timed out/)
    await provider.closeLive()

    expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual([
      'deepgram_stream_open',
      'deepgram_stream_close',
      'deepgram_stream_close',
    ])
    expect(mocks.invoke.mock.calls.slice(1).every(([, args]) => (
      typeof (args as { sessionId?: unknown }).sessionId === 'string'
    ))).toBe(true)
  })

  it('reports a stalled send as terminal without releasing its in-flight owner or budget', async () => {
    vi.useFakeTimers()
    try {
      mocks.loadActiveAsrProfile.mockResolvedValue({
        id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
        console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
      })
      let releaseSend!: () => void
      mocks.invoke.mockImplementation((command: string) => command === 'deepgram_stream_send'
        ? new Promise<void>((resolve) => { releaseSend = resolve })
        : Promise.resolve(undefined))
      const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
      const provider = new CloudAPIProvider()
      const session = await provider.openLive({ runId: 63 }, callbacks)
      session?.sendAudio(new ArrayBuffer(16000))
      for (let attempt = 0; attempt < 12 && !releaseSend; attempt++) await Promise.resolve()
      expect(releaseSend).toBeTypeOf('function')
      await vi.advanceTimersByTimeAsync(5001)

      expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        sessionId: session?.sessionId,
        message: expect.stringMatching(/stalled|timeout/i),
      }))
      let closed = false
      const close = session?.close().then(() => { closed = true })
      await Promise.resolve()
      expect(closed).toBe(false)
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_close')).toBe(false)

      releaseSend()
      await close
      expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_send')).toHaveLength(1)
      expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_close')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects a stalled finalize but waits for native completion before confirming close', async () => {
    vi.useFakeTimers()
    try {
      mocks.loadActiveAsrProfile.mockResolvedValue({
        id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
        console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
      })
      let releaseFinalize!: () => void
      mocks.invoke.mockImplementation((command: string) => command === 'deepgram_stream_finalize'
        ? new Promise<void>((resolve) => { releaseFinalize = resolve })
        : Promise.resolve(undefined))
      const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
      const provider = new CloudAPIProvider()
      const session = await provider.openLive({ runId: 68 }, callbacks)
      const finalize = session?.finalize()
      let finalizeSettled = false
      let finalizeError: unknown
      void finalize?.then(
        () => { finalizeSettled = true },
        (error: unknown) => { finalizeSettled = true; finalizeError = error },
      )
      for (let attempt = 0; attempt < 12 && !releaseFinalize; attempt++) await Promise.resolve()
      expect(releaseFinalize).toBeTypeOf('function')

      await vi.advanceTimersByTimeAsync(5001)
      expect(finalizeSettled).toBe(true)
      expect(finalizeError).toBeInstanceOf(Error)
      expect(String(finalizeError)).toMatch(/stalled/i)
      expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        sessionId: session?.sessionId,
        message: expect.stringMatching(/stalled/i),
      }))

      let closeSettled = false
      const close = session?.close().then(() => { closeSettled = true })
      await vi.advanceTimersByTimeAsync(10_001)
      expect(closeSettled).toBe(false)
      expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_close')).toBe(false)
      expect(mocks.listeners.get('deepgram-live-result')?.size).toBe(1)
      expect(mocks.listeners.get('deepgram-live-error')?.size).toBe(1)

      releaseFinalize()
      await close
      expect(closeSettled).toBe(true)
      expect(mocks.listeners.get('deepgram-live-result')?.size).toBe(0)
      expect(mocks.listeners.get('deepgram-live-error')?.size).toBe(0)
      for (let attempt = 0; attempt < 12 && !mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_close'); attempt++) {
        await Promise.resolve()
      }
      expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_close')).toEqual([
        ['deepgram_stream_close', { sessionId: session?.sessionId }],
      ])
      expect(callbacks.onError).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('disconnects a live owner and allows opening again after deferred cleanup completes', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
    })
    let releaseSend!: () => void
    mocks.invoke.mockImplementation((command: string) => command === 'deepgram_stream_send'
      ? new Promise<void>((resolve) => { releaseSend = resolve })
      : Promise.resolve(undefined))
    const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
    const provider = new CloudAPIProvider()
    const session = await provider.openLive({ runId: 69 }, callbacks)
    session?.sendAudio(new ArrayBuffer(16000))
    await vi.waitFor(() => expect(releaseSend).toBeTypeOf('function'))

    provider.disconnect()
    await expect(provider.openLive(
      { runId: 70 },
      { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() },
    )).rejects.toThrow(/cleanup.*native operation settles/i)
    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: session?.sessionId,
      message: expect.stringMatching(/disconnect|cancel/i),
    }))

    releaseSend()
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'deepgram_stream_close')).toEqual([
      ['deepgram_stream_close', { sessionId: session?.sessionId }],
    ]))
    const replacement = await vi.waitFor(async () => {
      const opened = await provider.openLive(
        { runId: 71 },
        { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() },
      )
      if (!opened) throw new Error('Live ASR replacement did not open')
      return opened
    })
    await replacement.close()
    expect(mocks.listeners.get('deepgram-live-result')?.size).toBe(0)
    expect(mocks.listeners.get('deepgram-live-error')?.size).toBe(0)
  })

  it('does not retry a timed-out native close after its late success', async () => {
    vi.useFakeTimers()
    try {
      mocks.loadActiveAsrProfile.mockResolvedValue({
        id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
        console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
      })
      let releaseClose!: () => void
      let closeAttempts = 0
      let originalSessionId = ''
      mocks.invoke.mockImplementation((command: string, args: unknown) => {
        if (command === 'deepgram_stream_close') {
          const closeArgs = args as { sessionId: string }
          if (closeArgs.sessionId === originalSessionId) {
            closeAttempts++
            if (closeAttempts === 1) return new Promise<void>((resolve) => { releaseClose = resolve })
            throw new Error('duplicate tagged close after prior completion')
          }
        }
        return Promise.resolve(undefined)
      })
      const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
      const provider = new CloudAPIProvider()
      const session = await provider.openLive({ runId: 72 }, callbacks)
      originalSessionId = session?.sessionId ?? ''
      let closeError: unknown
      let closeSettled = false
      const close = session?.close().then(
        () => { closeSettled = true },
        (error: unknown) => { closeSettled = true; closeError = error },
      )
      for (let attempt = 0; attempt < 12 && !releaseClose; attempt++) await Promise.resolve()
      expect(releaseClose).toBeTypeOf('function')

      await vi.advanceTimersByTimeAsync(5001)
      expect(closeSettled).toBe(false)
      expect(closeError).toBeUndefined()
      expect(callbacks.onError).not.toHaveBeenCalled()

      const retry = provider.closeLive()
      releaseClose()
      await expect(close).resolves.toBeUndefined()
      await expect(retry).resolves.toBeUndefined()
      const replacement = await provider.openLive(
        { runId: 78 },
        { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() },
      )
      expect(replacement).not.toBeNull()
      expect(closeAttempts).toBe(1)
      await replacement?.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('treats a matching native stream error as terminal and preserves its provider metadata', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
    })
    const callbacks = { onResult: vi.fn(), onError: vi.fn(), onWarning: vi.fn() }
    const provider = new CloudAPIProvider()
    const session = await provider.openLive({ runId: 64 }, callbacks)
    for (const listener of mocks.listeners.get('deepgram-live-error') ?? []) {
      listener({ payload: { sessionId: session?.sessionId, message: 'Deepgram reader failed' } })
    }

    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith({
      sessionId: session?.sessionId,
      message: 'Deepgram reader failed',
      asrEngine: 'deepgram',
      asrModel: 'nova-3',
    })
    session?.sendAudio(new ArrayBuffer(16000))
    await session?.close()
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'deepgram_stream_send')).toBe(false)
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
  })

  it('does not leave an unhandled rejection when the live error callback throws an unstringifiable value', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'deepgram-profile', provider: 'deepgram', apiKey: 'key', appId: '',
      console: 'new', otherKey: '', workspaceId: '', model: 'nova-3', omniPrompt: '',
    })
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'deepgram_stream_send') throw new Error('socket is gone')
      return undefined
    })
    const onError = vi.fn(() => { throw Object.create(null) })
    const provider = new CloudAPIProvider()
    const session = await provider.openLive(
      { runId: 79 },
      { onResult: vi.fn(), onError, onWarning: vi.fn() },
    )
    const unhandledRejections: unknown[] = []
    const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason)
    const processEvents = Reflect.get(globalThis, 'process') as {
      on: (event: 'unhandledRejection', listener: (reason: unknown) => void) => void
      off: (event: 'unhandledRejection', listener: (reason: unknown) => void) => void
    }
    processEvents.on('unhandledRejection', onUnhandledRejection)
    try {
      session?.sendAudio(new ArrayBuffer(16000))
      await new Promise<void>((resolve) => setTimeout(resolve, 0))

      expect(unhandledRejections).toEqual([])
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: session?.sessionId }))
      expect(mocks.addRuntimeEvent).toHaveBeenCalledWith(
        'error',
        'cloud_api',
        expect.stringMatching(/drain/i),
        expect.objectContaining({ sessionId: session?.sessionId }),
      )
    } finally {
      processEvents.off('unhandledRejection', onUnhandledRejection)
      await provider.closeLive()
    }
  })

  it('runs a selected-text edit through the chosen service even when the ASR provider is Qwen Omni', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'omni', provider: 'qwen_omni_38_realtime', model: 'qwen3-omni-flash-realtime', apiKey: 'key', omniPrompt: '',
    })
    mocks.polishWithClientAi.mockResolvedValue({
      llmText: 'Edited by the chosen service', llmMs: 30, contextApplied: true,
      aiSource: 'custom', aiStatus: 'applied', aiModel: 'gpt-edit',
    })
    const provider = new CloudAPIProvider()
    const onFinal = vi.fn()
    let finish!: () => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    await provider.connect({ onFinal, onDone: finish })

    const selectionAiConfig = {
      provider: 'openai', apiUrl: 'https://api.openai.com/v1', apiKey: 'sk-edit', model: 'gpt-edit',
      reasoningEffort: 'high', serviceTier: 'priority',
    }
    provider.start({
      runId: 30,
      disableStreaming: true,
      selectionAiConfig,
      textContext: { source: 'uia', textBefore: '', selectedText: 'Original', textAfter: '', selectionTruncated: false },
      systemPrompt: 'Edit selected text',
    })
    provider.sendAudio(new ArrayBuffer(16000))
    provider.stop()
    await done

    expect(mocks.polishWithClientAi).toHaveBeenCalledTimes(1)
    const call = mocks.polishWithClientAi.mock.calls[0][0] as { startOptions: { selectionAiConfig: unknown } }
    expect(call.startOptions.selectionAiConfig).toEqual(selectionAiConfig)
    // ASR attribution stays Omni; AI attribution must describe the chosen service.
    expect(onFinal).toHaveBeenCalledWith(expect.objectContaining({
      llmText: 'Edited by the chosen service',
      asrText: 'recognized',
      asrEngine: 'qwen_omni',
      aiSource: 'custom',
      aiModel: 'gpt-edit',
    }))
  })

  it('keeps the built-in Omni skip and preserves the selection when no service is chosen', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'omni', provider: 'qwen_omni_38_realtime', model: 'qwen3-omni-flash-realtime', apiKey: 'key', omniPrompt: '',
    })
    const provider = new CloudAPIProvider()
    const onFinal = vi.fn()
    let finish!: () => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    await provider.connect({ onFinal, onDone: finish })

    provider.start({
      runId: 31,
      disableStreaming: true,
      textContext: { source: 'uia', textBefore: '', selectedText: 'Original', textAfter: '', selectionTruncated: false },
    })
    provider.sendAudio(new ArrayBuffer(16000))
    provider.stop()
    await done

    expect(mocks.polishWithClientAi).not.toHaveBeenCalled()
    expect(onFinal).toHaveBeenCalledWith(expect.objectContaining({
      llmText: 'Original',
      aiStatus: 'skipped',
    }))
    const outcomes = mocks.addRuntimeEvent.mock.calls.filter(([, , message]) => message === 'ai.outcome')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toMatchObject(['info', 'cloud_api', 'ai.outcome', {
      source: 'none', status: 'skipped', attempted: false, skipCause: 'integrated',
    }])
  })

  it('sends a translated Omni run through the client AI stage instead of the built-in cleanup', async () => {
    mocks.loadActiveAsrProfile.mockResolvedValue({
      id: 'omni', provider: 'qwen_omni_38_realtime', model: 'qwen3-omni-flash-realtime', apiKey: 'key', omniPrompt: '',
    })
    mocks.polishWithClientAi.mockResolvedValue({
      llmText: 'Translated speech', llmMs: 25, aiSource: 'custom', aiStatus: 'applied', aiModel: 'gpt-translate',
    })
    const provider = new CloudAPIProvider()
    const onFinal = vi.fn()
    let finish!: () => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    await provider.connect({ onFinal, onDone: finish })

    provider.start({
      runId: 32,
      disableStreaming: true,
      requireTranslation: true,
      systemPrompt: 'Translate into Russian',
    })
    provider.sendAudio(new ArrayBuffer(16000))
    provider.stop()
    await done

    expect(mocks.polishWithClientAi).toHaveBeenCalledTimes(1)
    const call = mocks.polishWithClientAi.mock.calls[0][0] as { asrText: string; startOptions: { requireTranslation?: boolean } }
    expect(call.asrText).toBe('recognized')
    expect(call.startOptions.requireTranslation).toBe(true)
    expect(onFinal).toHaveBeenCalledWith(expect.objectContaining({
      asrText: 'recognized',
      llmText: 'Translated speech',
      asrEngine: 'qwen_omni',
      aiSource: 'custom',
      aiStatus: 'applied',
    }))
  })
})

describe('CloudAPIProvider Gemini Live streaming', () => {
  const geminiProfile = {
    id: 'gemini-live-account',
    provider: 'gemini_live',
    apiKey: 'gemini-key',
    appId: '',
    model: 'gemini-3.5-transcribe-live',
    omniPrompt: '',
  }

  beforeEach(() => {
    mocks.invoke.mockReset()
    mocks.getSetting.mockReset()
    mocks.loadActiveAsrProfile.mockReset()
    mocks.listen.mockReset()
    mocks.listeners.clear()
    mocks.eventOrder.length = 0
    mocks.boundaryOrder.length = 0
    mocks.polishWithClientAi.mockReset()
    mocks.addRuntimeEvent.mockReset()

    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
      key === 'streamingDisplayEnabled' ? true : getDefault(key, fallback)
    ))
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'cloud_transcribe') return { text: 'recognized', elapsed_ms: 24 }
      if (command === 'gemini_stream_finish') return 'streamed'
      return undefined
    })
    mocks.listen.mockImplementation(async (
      eventName: string,
      handler: (event: { payload: unknown }) => void,
    ) => {
      mocks.eventOrder.push(eventName)
      const listeners = mocks.listeners.get(eventName) ?? new Set()
      listeners.add(handler)
      mocks.listeners.set(eventName, listeners)
      return () => listeners.delete(handler)
    })
    mocks.polishWithClientAi.mockImplementation(async ({ asrText }: { asrText: string }) => ({
      llmText: asrText,
      llmMs: 0,
      aiSource: 'none',
      aiStatus: 'skipped',
    }))
  })

  async function prepareGeminiRun(startOptions: Partial<StartOptions> = {}) {
    mocks.loadActiveAsrProfile.mockResolvedValueOnce(geminiProfile)
    const callbacks = {
      onASR: vi.fn(),
      onFinal: vi.fn(),
      onError: vi.fn(),
      onDone: vi.fn(),
      onPartialASR: vi.fn(),
    }
    const provider = new CloudAPIProvider()
    await provider.connect(callbacks)
    expect(provider.start({ runId: 1, language: 'uk', ...startOptions })).toBe(true)
    return { provider, callbacks }
  }

  async function recordGeminiStream(audioChunks: Uint8Array[]) {
    const { provider, callbacks } = await prepareGeminiRun()
    for (const chunk of audioChunks) provider.sendAudio(chunk.buffer as ArrayBuffer)
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_open')).toHaveLength(1))
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_send')).toHaveLength(1))
    expect(provider.stop()).toBe(true)
    await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled())
    return { provider, callbacks }
  }

  it('ignores stale provider partials without clearing the expected Gemini provider', async () => {
    const { provider, callbacks } = await prepareGeminiRun()
    await vi.waitFor(() => expect(mocks.listeners.get('asr-partial')?.size).toBe(1))
    const emitPartial = (payload: Record<string, unknown>) => {
      for (const listener of mocks.listeners.get('asr-partial') ?? []) listener({ payload })
    }

    emitPartial({ provider: 'deepgram', text: 'stale Deepgram text' })
    emitPartial({ provider: 'gemini_live', text: 'Gemini text' })
    emitPartial({ provider: 'deepgram', text: 'another stale text' })
    emitPartial({ text: 'legacy payload text' })

    expect(callbacks.onPartialASR).toHaveBeenCalledTimes(2)
    expect(callbacks.onPartialASR).toHaveBeenNthCalledWith(1, 'Gemini text')
    expect(callbacks.onPartialASR).toHaveBeenNthCalledWith(2, 'legacy payload text')

    provider.sendAudio(new ArrayBuffer(16_000))
    expect(provider.stop()).toBe(true)
    await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled())
  })

  it('opens the native stream, preserves startup audio, forwards partial snapshots, and finishes without HTTP', async () => {
    let resolveOpen!: () => void
    let openArgs!: Record<string, unknown>
    mocks.invoke.mockImplementation(async (command: string, args: unknown) => {
      if (command === 'gemini_stream_open') {
        openArgs = args as Record<string, unknown>
        return new Promise<void>((resolve) => { resolveOpen = resolve })
      }
      if (command === 'gemini_stream_finish') return 'live text'
      return undefined
    })

    const { provider, callbacks } = await prepareGeminiRun()
    const first = new Uint8Array(16_000).fill(1)
    const second = new Uint8Array(16_000).fill(2)
    provider.sendAudio(first.buffer as ArrayBuffer)
    provider.sendAudio(second.buffer as ArrayBuffer)

    await vi.waitFor(() => expect(resolveOpen).toBeTypeOf('function'))
    const partialIndex = mocks.boundaryOrder.indexOf('listen:asr-partial')
    const openIndex = mocks.boundaryOrder.indexOf('invoke:gemini_stream_open')
    expect(partialIndex).toBeGreaterThanOrEqual(0)
    expect(partialIndex).toBeLessThan(openIndex)
    for (const listener of mocks.listeners.get('asr-partial') ?? []) {
      listener({ payload: { provider: 'gemini_live', text: 'whole snapshot' } })
    }
    expect(callbacks.onPartialASR).toHaveBeenCalledWith('whole snapshot')

    resolveOpen()
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_send')).toHaveLength(1))

    expect(openArgs).toEqual({
      config: {
        provider: 'gemini_live',
        api_key: 'gemini-key',
        app_id: '',
        extra: { model: 'gemini-3.5-transcribe-live', language: 'uk' },
      },
      sampleRate: 16_000,
      hotwords: [],
    })
    expect(mocks.invoke.mock.calls.find(([command]) => command === 'gemini_stream_send')?.[1]).toEqual({
      pcmB64: uint8ArrayToBase64(new Uint8Array([...first, ...second])),
    })
    expect(provider.stop()).toBe(true)
    await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled())

    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_finish')).toEqual([
      ['gemini_stream_finish'],
    ])
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
    expect(callbacks.onFinal).toHaveBeenCalledWith(expect.objectContaining({
      asrText: 'live text',
      asrEngine: 'gemini_live',
      asrModel: 'gemini-3.5-transcribe-live',
    }))
  })

  it('closes once and falls back when the Gemini stream open fails', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'gemini_stream_open') throw new Error('live open failed')
      if (command === 'cloud_transcribe') return { text: 'buffered recovery', elapsed_ms: 42 }
      return undefined
    })

    const { provider, callbacks } = await prepareGeminiRun()
    const audio = new Uint8Array(16_000).fill(6)
    provider.sendAudio(audio.buffer as ArrayBuffer)
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_open')).toHaveLength(1))
    expect(provider.stop()).toBe(true)
    await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled())
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_close')).toHaveLength(1))

    const cloudCalls = mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')
    expect(cloudCalls).toHaveLength(1)
    expect((cloudCalls[0][1] as { request: { audio_b64: string; asr_config: Record<string, unknown> } }).request).toMatchObject({
      audio_b64: uint8ArrayToBase64(audio),
      asr_config: {
        provider: 'gemini_live',
        extra: { model: 'gemini-3.5-transcribe-live', language: 'uk' },
      },
    })
    const commands = mocks.invoke.mock.calls.map(([command]) => command)
    expect(commands.indexOf('gemini_stream_close')).toBeLessThan(commands.indexOf('cloud_transcribe'))
    expect(callbacks.onFinal).toHaveBeenCalledWith(expect.objectContaining({
      asrText: 'buffered recovery',
      asrEngine: 'gemini_transcribe',
      asrModel: 'gemini-3.5-transcribe',
    }))

    provider.cancel()
    await Promise.resolve()
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_close')).toHaveLength(1)
  })

  it('does not close Gemini when setup fails before the native open', async () => {
    mocks.listen.mockRejectedValueOnce(new Error('partial subscription failed'))

    const { provider, callbacks } = await prepareGeminiRun()
    provider.sendAudio(new ArrayBuffer(16_000))
    expect(provider.stop()).toBe(true)
    await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled())

    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_open')).toHaveLength(0)
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_close')).toHaveLength(0)
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')).toHaveLength(1)
  })

  it.each([
    { name: 'captions are off', settingOn: false, startOptions: {} },
    { name: 'streaming is disabled for the run', settingOn: true, startOptions: { disableStreaming: true } },
  ])('uses the buffered route when $name', async ({ settingOn, startOptions }) => {
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
      key === 'streamingDisplayEnabled' ? settingOn : getDefault(key, fallback)
    ))
    const { provider, callbacks } = await prepareGeminiRun(startOptions)
    const audio = new Uint8Array(16_000).fill(7)
    provider.sendAudio(audio.buffer as ArrayBuffer)
    expect(provider.stop()).toBe(true)
    await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled())

    const cloudCalls = mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')
    expect(cloudCalls).toHaveLength(1)
    expect((cloudCalls[0][1] as { request: Record<string, unknown> }).request).toMatchObject({
      sample_rate: 16_000,
      audio_b64: uint8ArrayToBase64(audio),
      asr_config: {
        provider: 'gemini_live',
        extra: { model: 'gemini-3.5-transcribe-live', language: 'uk' },
      },
    })
    expect(mocks.invoke.mock.calls.some(([command]) => (
      command === 'gemini_stream_open' || command === 'gemini_stream_send' || command === 'gemini_stream_finish'
    ))).toBe(false)
  })

  it('stamps Gemini batch metadata on a captions-off one-shot result', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
      key === 'streamingDisplayEnabled' ? false : getDefault(key, fallback)
    ))
    const { provider, callbacks } = await prepareGeminiRun()
    provider.sendAudio(new ArrayBuffer(16_000))
    expect(provider.stop()).toBe(true)
    await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled())

    expect(callbacks.onFinal).toHaveBeenCalledWith(expect.objectContaining({
      asrText: 'recognized',
      asrEngine: 'gemini_transcribe',
      asrModel: 'gemini-3.5-transcribe',
    }))
  })

  it('stamps Gemini batch metadata on empty one-shot ASR results', async () => {
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
      key === 'streamingDisplayEnabled' ? false : getDefault(key, fallback)
    ))
    mocks.invoke.mockImplementation(async (command: string) => (
      command === 'cloud_transcribe' ? { text: '', elapsed_ms: 42 } : undefined
    ))
    const { provider, callbacks } = await prepareGeminiRun()
    provider.sendAudio(new ArrayBuffer(16_000))
    expect(provider.stop()).toBe(true)
    await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled())

    expect(callbacks.onASR).toHaveBeenCalledWith(expect.objectContaining({
      text: '',
      asrEngine: 'gemini_transcribe',
      asrModel: 'gemini-3.5-transcribe',
    }))
    expect(callbacks.onFinal).toHaveBeenCalledWith(expect.objectContaining({
      asrText: '',
      asrEngine: 'gemini_transcribe',
      asrModel: 'gemini-3.5-transcribe',
    }))
  })

  it('falls back once with the full recording when stream finish fails', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'gemini_stream_finish') throw new Error('live finish failed')
      if (command === 'cloud_transcribe') return { text: 'recovered text', elapsed_ms: 42 }
      return undefined
    })
    const first = new Uint8Array(16_000).fill(3)
    const second = new Uint8Array(16_000).fill(4)
    const { callbacks } = await recordGeminiStream([first, second])

    const cloudCalls = mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')
    expect(cloudCalls).toHaveLength(1)
    expect((cloudCalls[0][1] as { request: { audio_b64: string; asr_config: Record<string, unknown> } }).request).toMatchObject({
      audio_b64: uint8ArrayToBase64(new Uint8Array([...first, ...second])),
      asr_config: {
        provider: 'gemini_live',
        extra: { model: 'gemini-3.5-transcribe-live', language: 'uk' },
      },
    })
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_finish')).toHaveLength(1)
    expect(callbacks.onFinal).toHaveBeenCalledWith(expect.objectContaining({ asrText: 'recovered text' }))
    expect(callbacks.onFinal).toHaveBeenCalledWith(expect.objectContaining({
      asrEngine: 'gemini_transcribe',
      asrModel: 'gemini-3.5-transcribe',
    }))
    expect(callbacks.onError).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_close')).toHaveLength(1))
    const commands = mocks.invoke.mock.calls.map(([command]) => command)
    expect(commands.indexOf('gemini_stream_close')).toBeLessThan(commands.indexOf('cloud_transcribe'))
  })

  it('falls back once with the full recording when a stream send fails', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'gemini_stream_send') throw new Error('live send failed')
      if (command === 'cloud_transcribe') return { text: 'recovered text', elapsed_ms: 42 }
      return undefined
    })
    const { provider, callbacks } = await prepareGeminiRun()
    const audio = new Uint8Array(16_000).fill(5)
    provider.sendAudio(audio.buffer as ArrayBuffer)
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_send')).toHaveLength(1))
    expect(provider.stop()).toBe(true)
    await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled())

    const cloudCalls = mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')
    expect(cloudCalls).toHaveLength(1)
    expect((cloudCalls[0][1] as { request: { audio_b64: string } }).request.audio_b64).toBe(uint8ArrayToBase64(audio))
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'gemini_stream_finish')).toBe(false)
    expect(callbacks.onFinal).toHaveBeenCalledWith(expect.objectContaining({ asrText: 'recovered text' }))
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_close')).toHaveLength(1))
    const commands = mocks.invoke.mock.calls.map(([command]) => command)
    expect(commands.indexOf('gemini_stream_close')).toBeLessThan(commands.indexOf('cloud_transcribe'))
  })

  it('closes the native Gemini session when cancelled', async () => {
    const { provider } = await prepareGeminiRun()
    provider.sendAudio(new ArrayBuffer(16_000))
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === 'gemini_stream_open')).toBe(true))
    provider.cancel()
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_close')).toHaveLength(1))
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_close')).toEqual([
      ['gemini_stream_close'],
    ])
  })

  it('waits for a pending native open before choosing a recognition route on early stop', async () => {
    let resolveOpen!: () => void
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'gemini_stream_open') return new Promise<void>((resolve) => { resolveOpen = resolve })
      if (command === 'gemini_stream_finish') return 'streamed after early stop'
      if (command === 'cloud_transcribe') return { text: 'unexpected buffered result', elapsed_ms: 42 }
      return undefined
    })
    const { provider, callbacks } = await prepareGeminiRun()
    provider.sendAudio(new ArrayBuffer(16_000))
    await vi.waitFor(() => expect(resolveOpen).toBeTypeOf('function'))
    expect(provider.stop()).toBe(true)
    await Promise.resolve()
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'gemini_stream_finish')).toBe(false)

    resolveOpen()
    await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled())
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_finish')).toHaveLength(1)
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
  })

  it('waits for the previous Gemini close before a new buffered run starts', async () => {
    let resolveOpen!: () => void
    let resolveClose!: () => void
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'gemini_stream_open') return new Promise<void>((resolve) => { resolveOpen = resolve })
      if (command === 'gemini_stream_close') return new Promise<void>((resolve) => { resolveClose = resolve })
      if (command === 'cloud_transcribe') return { text: 'buffered result', elapsed_ms: 42 }
      return undefined
    })
    const provider = new CloudAPIProvider()
    const callbacks = { onDone: vi.fn(), onError: vi.fn() }
    mocks.loadActiveAsrProfile.mockResolvedValue(geminiProfile)
    await provider.connect(callbacks)

    expect(provider.start({ runId: 1, language: 'uk' })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16_000))
    await vi.waitFor(() => expect(resolveOpen).toBeTypeOf('function'))

    expect(provider.start({ runId: 2, language: 'uk', disableStreaming: true })).toBe(true)
    provider.sendAudio(new ArrayBuffer(16_000))
    expect(provider.stop()).toBe(true)
    await Promise.resolve()
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)

    resolveOpen()
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_close')).toHaveLength(1))
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cloud_transcribe')).toBe(false)
    resolveClose()
    await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled())
    const commands = mocks.invoke.mock.calls.map(([command]) => command)
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_close')).toHaveLength(1)
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')).toHaveLength(1)
    expect(commands.indexOf('gemini_stream_close')).toBeLessThan(commands.indexOf('cloud_transcribe'))
  })

  it('waits for the previous close before subscribing on a Gemini disableStreaming run', async () => {
    let resolveOpen!: () => void
    let resolveClose!: () => void
    let partialListenCount = 0
    let secondPartialHandler: ((event: { payload: unknown }) => void) | undefined
    const baseListen = mocks.listen.getMockImplementation()
    mocks.listen.mockImplementation(async (
      eventName: string,
      handler: (event: { payload: unknown }) => void,
    ) => {
      const unlisten = await baseListen?.(eventName, handler)
      if (eventName === 'asr-partial') {
        partialListenCount++
        if (partialListenCount === 2) secondPartialHandler = handler
      }
      return unlisten ?? (() => {})
    })
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'gemini_stream_open') return new Promise<void>((resolve) => { resolveOpen = resolve })
      if (command === 'gemini_stream_close') return new Promise<void>((resolve) => { resolveClose = resolve })
      return undefined
    })
    mocks.loadActiveAsrProfile.mockResolvedValue(geminiProfile)

    const callbacks = { onPartialASR: vi.fn(), onDone: vi.fn() }
    const provider = new CloudAPIProvider()
    await provider.connect(callbacks)
    expect(provider.start({ runId: 1, language: 'uk' })).toBe(true)
    await vi.waitFor(() => expect(resolveOpen).toBeTypeOf('function'))

    expect(provider.start({ runId: 2, language: 'uk', disableStreaming: true })).toBe(true)
    resolveOpen()
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gemini_stream_close')).toHaveLength(1))

    secondPartialHandler?.({ payload: { provider: 'gemini_live', text: 'retiring session' } })
    expect(callbacks.onPartialASR).not.toHaveBeenCalled()
    expect(partialListenCount).toBe(1)

    resolveClose()
    await vi.waitFor(() => expect(partialListenCount).toBe(2))
    expect(provider.stop()).toBe(true)
    await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled())
  })
})

describe('CloudAPIProvider leading context', () => {
  // A submitted piece is 300 ms of lead silence, then 31 frames of context, then the piece's own audio.
  const LEAD_BYTES = 9600
  const CONTEXT_BYTES = 31 * 1024
  const OWN_BYTES = 2 * 1024
  const LEADING_CONTEXT_MS = 1292

  const deepgramProfile = { id: 'dg', provider: 'deepgram', apiKey: 'key-dg', appId: '', model: 'nova-3', omniPrompt: '' }
  const openaiProfile = { id: 'oa', provider: 'openai_transcribe', apiKey: 'key-oa', appId: '', model: 'whisper-1', omniPrompt: '' }

  beforeEach(() => {
    mocks.invoke.mockReset()
    mocks.loadActiveAsrProfile.mockReset()
    mocks.getSetting.mockReset()
    mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => getDefault(key, fallback))
    mocks.invoke.mockImplementation(async (command: string) => (
      command === 'cloud_transcribe' ? { text: 'recognized', elapsed_ms: 24 } : undefined
    ))
  })

  async function runBatchPiece(profile: unknown, audio: Uint8Array, leadingContextMs?: number) {
    mocks.loadActiveAsrProfile.mockResolvedValueOnce(profile)
    const provider = new CloudAPIProvider()
    let finished = () => {}
    const done = new Promise<void>((resolve) => { finished = resolve })
    await provider.connect({ onDone: () => finished() })
    const leading = leadingContextMs === undefined ? {} : { leadingContextMs }
    expect(provider.start({ runId: 1, language: 'auto', disableStreaming: true, ...leading })).toBe(true)
    provider.sendAudio(audio.buffer as ArrayBuffer)
    expect(provider.stop()).toBe(true)
    await done
    return provider
  }

  function cloudRequest() {
    return mocks.invoke.mock.calls.find(([command]) => command === 'cloud_transcribe')?.[1].request as Record<string, unknown>
  }

  it('sends the context and its offset to the Deepgram batch route', async () => {
    const audio = new Uint8Array(LEAD_BYTES + CONTEXT_BYTES + OWN_BYTES)
    const provider = await runBatchPiece(deepgramProfile, audio, LEADING_CONTEXT_MS)

    expect(provider.acceptsLeadingContext()).toBe(true)
    expect(cloudRequest().leading_context_ms).toBe(LEADING_CONTEXT_MS)
    expect(cloudRequest().audio_b64).toBe(uint8ArrayToBase64(audio))
  })

  it('strips the context for any other engine and sends the plain piece without a context field', async () => {
    const audio = new Uint8Array(LEAD_BYTES + CONTEXT_BYTES + OWN_BYTES)
    audio.fill(5, LEAD_BYTES, LEAD_BYTES + CONTEXT_BYTES)
    audio.fill(7, LEAD_BYTES + CONTEXT_BYTES)
    const provider = await runBatchPiece(openaiProfile, audio, LEADING_CONTEXT_MS)

    expect(provider.acceptsLeadingContext()).toBe(false)
    expect(cloudRequest()).not.toHaveProperty('leading_context_ms')
    const plain = new Uint8Array(LEAD_BYTES + OWN_BYTES)
    plain.fill(7, LEAD_BYTES)
    expect(cloudRequest().audio_b64).toBe(uint8ArrayToBase64(plain))
  })

  it('omits the context field on a Deepgram run that carries no context', async () => {
    await runBatchPiece(deepgramProfile, new Uint8Array(LEAD_BYTES + OWN_BYTES))

    expect(cloudRequest()).not.toHaveProperty('leading_context_ms')
  })

  describe('with live streaming display enabled and streaming not disabled', () => {
    const doubaoProfile = { id: 'db', provider: 'doubao_v2', apiKey: 'key-db', appId: 'app-db', model: 'Doubao-Seed-ASR-2.0', omniPrompt: '' }

    beforeEach(() => {
      mocks.listen.mockReset()
      mocks.listen.mockImplementation(async () => () => {})
    })

    // Runs one piece on a provider that is allowed to stream. The pause after start lets the stream startup run to its
    // end first, so a run that would open a stream has it ready when stop arrives.
    async function runStreamablePiece(
      profile: unknown,
      audio: Uint8Array,
      startOptions: Partial<StartOptions>,
      provider = new CloudAPIProvider(),
    ) {
      mocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
        key === 'streamingDisplayEnabled' ? true : getDefault(key, fallback)
      ))
      mocks.invoke.mockImplementation(async (command: string) => {
        if (command === 'cloud_transcribe') return { text: 'recognized', elapsed_ms: 24 }
        if (command === 'doubao_stream_finish' || command === 'deepgram_stream_finish') return 'streamed'
        return undefined
      })
      mocks.loadActiveAsrProfile.mockResolvedValueOnce(profile)
      let finished = () => {}
      const done = new Promise<void>((resolve) => { finished = resolve })
      await provider.connect({ onDone: () => finished() })
      expect(provider.start({ runId: 1, language: 'auto', ...startOptions })).toBe(true)
      provider.sendAudio(audio.buffer as ArrayBuffer)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(provider.stop()).toBe(true)
      await done
      return provider
    }

    function invokedCommands(): string[] {
      return mocks.invoke.mock.calls.map(([command]) => String(command))
    }

    function openedStreams(): string[] {
      return invokedCommands().filter((command) => command.endsWith('_stream_open'))
    }

    function subscribedToPartials(): boolean {
      return mocks.listen.mock.calls.some(([eventName]) => eventName === 'asr-partial')
    }

    it('gives a Doubao run that follows a Deepgram run the plain piece and never opens a stream', async () => {
      const audio = new Uint8Array(LEAD_BYTES + CONTEXT_BYTES + OWN_BYTES)
      audio.fill(5, LEAD_BYTES, LEAD_BYTES + CONTEXT_BYTES)
      audio.fill(7, LEAD_BYTES + CONTEXT_BYTES)
      const provider = await runBatchPiece(deepgramProfile, audio, LEADING_CONTEXT_MS)
      expect(provider.acceptsLeadingContext()).toBe(true)
      mocks.invoke.mockClear()

      await runStreamablePiece(doubaoProfile, audio, { leadingContextMs: LEADING_CONTEXT_MS }, provider)

      expect(openedStreams()).toEqual([])
      expect(invokedCommands()).not.toContain('doubao_stream_send')
      expect(invokedCommands()).not.toContain('doubao_stream_finish')
      expect(subscribedToPartials()).toBe(false)
      expect(cloudRequest()).not.toHaveProperty('leading_context_ms')
      expect(cloudRequest().audio_b64).toBe(uint8ArrayToBase64(withoutLeadingContext(audio, LEADING_CONTEXT_MS)))
      expect(cloudRequest().asr_config).toMatchObject({ provider: 'doubao_v2' })
    })

    it('sends a Deepgram piece with context over the batch route instead of opening a socket', async () => {
      const audio = new Uint8Array(LEAD_BYTES + CONTEXT_BYTES + OWN_BYTES)

      await runStreamablePiece(deepgramProfile, audio, { leadingContextMs: LEADING_CONTEXT_MS })

      expect(openedStreams()).toEqual([])
      expect(invokedCommands()).not.toContain('deepgram_stream_finish')
      expect(subscribedToPartials()).toBe(false)
      expect(cloudRequest().leading_context_ms).toBe(LEADING_CONTEXT_MS)
      expect(cloudRequest().audio_b64).toBe(uint8ArrayToBase64(audio))
    })

    it.each([
      { name: 'Doubao', profile: doubaoProfile, open: 'doubao_stream_open', finish: 'doubao_stream_finish' },
      { name: 'Deepgram', profile: deepgramProfile, open: 'deepgram_stream_open', finish: 'deepgram_stream_finish' },
    ])('still streams a $name run that carries no context', async ({ profile, open, finish }) => {
      await runStreamablePiece(profile, new Uint8Array(LEAD_BYTES + OWN_BYTES), {})

      expect(openedStreams()).toEqual([open])
      expect(invokedCommands()).toContain(finish)
      expect(invokedCommands()).not.toContain('cloud_transcribe')
      expect(subscribedToPartials()).toBe(true)
    })
  })
})
