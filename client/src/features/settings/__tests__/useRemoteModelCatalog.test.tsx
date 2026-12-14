// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteModel } from '@/services/settings/aiProviderCatalog'
import {
  MODEL_FETCH_DEBOUNCE_MS,
  resetModelCatalogCache,
  useRemoteModelCatalog,
  type ModelCatalogTarget,
} from '../useRemoteModelCatalog'

const coreMocks = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: coreMocks.invoke }))

const target = (over: Partial<ModelCatalogTarget> = {}): ModelCatalogTarget => ({
  provider: 'openai_compat',
  apiUrl: 'https://api.example.test/v1',
  apiKey: 'sk-a',
  ...over,
})

const catalog = (...ids: string[]) => ({
  ok: true,
  message: '',
  models: ids.map((id): RemoteModel => ({ id })),
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

beforeEach(() => {
  coreMocks.invoke.mockReset()
  resetModelCatalogCache()
})

describe('useRemoteModelCatalog loading', () => {
  it('loads immediately when the editor opens with an endpoint and a key, and reuses the cache next time', async () => {
    coreMocks.invoke.mockResolvedValue(catalog('model-a', 'model-b'))
    const first = renderHook(() => useRemoteModelCatalog(target()))

    await waitFor(() => expect(first.result.current.status).toBe('ready'))
    expect(first.result.current.models.map((model) => model.id)).toEqual(['model-a', 'model-b'])
    expect(coreMocks.invoke).toHaveBeenCalledTimes(1)
    first.unmount()

    const second = renderHook(() => useRemoteModelCatalog(target()))
    expect(second.result.current.status).toBe('ready')
    expect(second.result.current.models.map((model) => model.id)).toEqual(['model-a', 'model-b'])
    expect(coreMocks.invoke).toHaveBeenCalledTimes(1)
  })

  it('loads a keyless provider without a key', async () => {
    coreMocks.invoke.mockResolvedValue(catalog('llama3.2:3b'))
    const { result } = renderHook(() => useRemoteModelCatalog(target({
      provider: 'ollama',
      apiUrl: 'http://127.0.0.1:11434',
      apiKey: '',
    })))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.models.map((model) => model.id)).toEqual(['llama3.2:3b'])
  })

  it('waits for the debounce after a key edit and hides the previous endpoint list at once', async () => {
    const pending = deferred<ReturnType<typeof catalog>>()
    coreMocks.invoke.mockReturnValueOnce(pending.promise)
    const { result, rerender } = renderHook(
      ({ value }) => useRemoteModelCatalog(value),
      { initialProps: { value: target({ apiKey: 'sk-a' }) } },
    )
    await waitFor(() => expect(coreMocks.invoke).toHaveBeenCalledTimes(1))

    rerender({ value: target({ apiKey: 'sk-b' }) })
    expect(result.current.models).toEqual([])
    expect(result.current.status).toBe('loading')
    expect(coreMocks.invoke).toHaveBeenCalledTimes(1)

    await act(async () => {
      pending.resolve(catalog('old-model'))
    })
    expect(result.current.models).toEqual([])
    expect(result.current.status).toBe('loading')

    coreMocks.invoke.mockResolvedValue(catalog('new-model'))
    await waitFor(() => expect(coreMocks.invoke).toHaveBeenCalledTimes(2), {
      timeout: MODEL_FETCH_DEBOUNCE_MS + 1500,
    })
    await waitFor(() => expect(result.current.models.map((model) => model.id)).toEqual(['new-model']))
  })

  it('does not let an older success replace a newer one', async () => {
    const first = deferred<ReturnType<typeof catalog>>()
    const second = deferred<ReturnType<typeof catalog>>()
    coreMocks.invoke
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)

    const { result, rerender } = renderHook(
      ({ value }) => useRemoteModelCatalog(value),
      { initialProps: { value: target({ apiKey: 'sk-a' }) } },
    )
    await waitFor(() => expect(coreMocks.invoke).toHaveBeenCalledTimes(1))

    rerender({ value: target({ apiKey: 'sk-b' }) })
    await waitFor(() => expect(coreMocks.invoke).toHaveBeenCalledTimes(2), {
      timeout: MODEL_FETCH_DEBOUNCE_MS + 1500,
    })

    await act(async () => {
      second.resolve(catalog('new-model'))
    })
    await waitFor(() => expect(result.current.models.map((model) => model.id)).toEqual(['new-model']))

    await act(async () => {
      first.resolve(catalog('old-model'))
    })
    expect(result.current.models.map((model) => model.id)).toEqual(['new-model'])
    expect(result.current.status).toBe('ready')
  })

  it('does not let an older failure paint an error over a newer list', async () => {
    const first = deferred<ReturnType<typeof catalog>>()
    const second = deferred<ReturnType<typeof catalog>>()
    coreMocks.invoke
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)

    const { result, rerender } = renderHook(
      ({ value }) => useRemoteModelCatalog(value),
      { initialProps: { value: target({ apiKey: 'sk-a' }) } },
    )
    await waitFor(() => expect(coreMocks.invoke).toHaveBeenCalledTimes(1))

    rerender({ value: target({ apiKey: 'sk-b' }) })
    await waitFor(() => expect(coreMocks.invoke).toHaveBeenCalledTimes(2), {
      timeout: MODEL_FETCH_DEBOUNCE_MS + 1500,
    })

    await act(async () => {
      second.resolve(catalog('new-model'))
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      first.reject(new Error('stale'))
    })
    expect(result.current.error).toBeNull()
    expect(result.current.models.map((model) => model.id)).toEqual(['new-model'])
  })

  it('reloads on demand, keeps the visible list while refreshing, and bypasses the cache', async () => {
    coreMocks.invoke.mockResolvedValueOnce(catalog('model-a'))
    const { result } = renderHook(() => useRemoteModelCatalog(target()))
    await waitFor(() => expect(result.current.status).toBe('ready'))

    const pending = deferred<ReturnType<typeof catalog>>()
    coreMocks.invoke.mockReturnValueOnce(pending.promise)
    act(() => result.current.reload())

    expect(result.current.status).toBe('loading')
    expect(result.current.models.map((model) => model.id)).toEqual(['model-a'])
    expect(coreMocks.invoke).toHaveBeenCalledTimes(2)

    await act(async () => {
      pending.resolve(catalog('model-b'))
    })
    await waitFor(() => expect(result.current.models.map((model) => model.id)).toEqual(['model-b']))
    expect(result.current.error).toBeNull()
  })

  it('keeps the previous list when a refresh fails, reports the error, and drops the cached copy', async () => {
    coreMocks.invoke.mockResolvedValueOnce(catalog('model-a'))
    const first = renderHook(() => useRemoteModelCatalog(target()))
    await waitFor(() => expect(first.result.current.status).toBe('ready'))

    coreMocks.invoke.mockResolvedValueOnce({ ok: false, message: 'boom', models: [] })
    act(() => first.result.current.reload())

    await waitFor(() => expect(first.result.current.status).toBe('error'))
    expect(first.result.current.models.map((model) => model.id)).toEqual(['model-a'])
    expect(first.result.current.error).not.toBeNull()
    first.unmount()

    // The failed refresh invalidated the cache, so the next open asks the endpoint again.
    coreMocks.invoke.mockResolvedValueOnce(catalog('model-b'))
    const second = renderHook(() => useRemoteModelCatalog(target()))
    await waitFor(() => expect(second.result.current.models.map((model) => model.id)).toEqual(['model-b']))
    expect(coreMocks.invoke).toHaveBeenCalledTimes(3)
  })

  it('does not cache failures or empty normalized catalogs', async () => {
    coreMocks.invoke.mockResolvedValueOnce({ ok: true, message: '', models: [{ id: 'gpt-4o-tts' }] })
    const first = renderHook(() => useRemoteModelCatalog(target()))
    await waitFor(() => expect(first.result.current.status).toBe('error'))
    first.unmount()

    coreMocks.invoke.mockResolvedValueOnce(catalog('model-a'))
    const second = renderHook(() => useRemoteModelCatalog(target()))
    await waitFor(() => expect(second.result.current.status).toBe('ready'))
    expect(coreMocks.invoke).toHaveBeenCalledTimes(2)
  })

  it('reports what is missing instead of requesting without a key or endpoint', async () => {
    const noKey = renderHook(() => useRemoteModelCatalog(target({ apiKey: '   ' })))
    expect(noKey.result.current.blocked).toBe('key')
    expect(noKey.result.current.status).toBe('idle')
    expect(coreMocks.invoke).not.toHaveBeenCalled()
    noKey.unmount()

    const badUrl = renderHook(() => useRemoteModelCatalog(target({ apiUrl: 'api.example.test' })))
    expect(badUrl.result.current.blocked).toBe('url')
    expect(badUrl.result.current.canLoad).toBe(false)
    expect(coreMocks.invoke).not.toHaveBeenCalled()
    badUrl.unmount()

    const emptyUrl = renderHook(() => useRemoteModelCatalog(target({ apiUrl: '' })))
    expect(emptyUrl.result.current.blocked).toBe('url')
    expect(coreMocks.invoke).not.toHaveBeenCalled()
  })

  it('cancels a scheduled load when the editor closes and ignores the answer', async () => {
    const pending = deferred<ReturnType<typeof catalog>>()
    coreMocks.invoke.mockReturnValueOnce(pending.promise)
    const { result, rerender } = renderHook(
      ({ value }: { value: ModelCatalogTarget | null }) => useRemoteModelCatalog(value),
      { initialProps: { value: target({ apiKey: 'sk-a' }) as ModelCatalogTarget | null } },
    )
    await waitFor(() => expect(coreMocks.invoke).toHaveBeenCalledTimes(1))

    rerender({ value: target({ apiKey: 'sk-b' }) })
    rerender({ value: null })

    await act(async () => {
      pending.resolve(catalog('old-model'))
    })
    expect(result.current.status).toBe('idle')
    expect(result.current.models).toEqual([])

    await new Promise((resolve) => { window.setTimeout(resolve, MODEL_FETCH_DEBOUNCE_MS + 50) })
    expect(coreMocks.invoke).toHaveBeenCalledTimes(1)
  })
})
