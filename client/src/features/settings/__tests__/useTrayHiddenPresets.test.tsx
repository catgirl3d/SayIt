// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getTrayHiddenPresetIds: vi.fn(),
  setTrayHiddenPresetIds: vi.fn(),
}))

vi.mock('@/services/store', () => ({
  getTrayHiddenPresetIds: mocks.getTrayHiddenPresetIds,
  setTrayHiddenPresetIds: mocks.setTrayHiddenPresetIds,
}))

import { useTrayHiddenPresets } from '../useTrayHiddenPresets'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('useTrayHiddenPresets', () => {
  beforeEach(() => {
    mocks.getTrayHiddenPresetIds.mockReset()
    mocks.setTrayHiddenPresetIds.mockReset().mockResolvedValue(undefined)
  })

  it('loads the saved list', async () => {
    mocks.getTrayHiddenPresetIds.mockResolvedValue(['faithful'])
    const { result } = renderHook(() => useTrayHiddenPresets())

    await waitFor(() => expect(result.current.trayHiddenPresetIds).toEqual(['faithful']))
  })

  it('hides a preset while keeping the other ids', async () => {
    mocks.getTrayHiddenPresetIds.mockResolvedValue(['faithful'])
    const { result } = renderHook(() => useTrayHiddenPresets())
    await waitFor(() => expect(result.current.trayHiddenPresetIds).toEqual(['faithful']))

    await act(async () => {
      await result.current.setPresetHiddenInTray('custom-a', true)
    })

    expect(mocks.setTrayHiddenPresetIds).toHaveBeenCalledWith(['faithful', 'custom-a'])
    expect(result.current.trayHiddenPresetIds).toEqual(['faithful', 'custom-a'])
  })

  it('shows a preset without touching the others', async () => {
    mocks.getTrayHiddenPresetIds.mockResolvedValue(['faithful', 'custom-a'])
    const { result } = renderHook(() => useTrayHiddenPresets())
    await waitFor(() => expect(result.current.trayHiddenPresetIds).toEqual(['faithful', 'custom-a']))

    await act(async () => {
      await result.current.setPresetHiddenInTray('faithful', false)
    })

    expect(mocks.setTrayHiddenPresetIds).toHaveBeenCalledWith(['custom-a'])
    expect(result.current.trayHiddenPresetIds).toEqual(['custom-a'])
  })

  it('keeps the stored ids when called before the first load has finished', async () => {
    const initial = deferred<string[]>()
    mocks.getTrayHiddenPresetIds
      .mockReturnValueOnce(initial.promise)
      .mockResolvedValue(['faithful'])
    const { result } = renderHook(() => useTrayHiddenPresets())

    await act(async () => {
      await result.current.setPresetHiddenInTray('custom-a', true)
    })

    expect(mocks.setTrayHiddenPresetIds).toHaveBeenCalledWith(['faithful', 'custom-a'])
    await act(async () => { initial.resolve(['faithful']) })
    expect(result.current.trayHiddenPresetIds).toEqual(['faithful', 'custom-a'])
  })

  it('does not show a change that could not be saved', async () => {
    mocks.getTrayHiddenPresetIds.mockResolvedValue(['faithful'])
    mocks.setTrayHiddenPresetIds.mockRejectedValue(new Error('disk full'))
    const { result } = renderHook(() => useTrayHiddenPresets())
    await waitFor(() => expect(result.current.trayHiddenPresetIds).toEqual(['faithful']))

    await act(async () => {
      await expect(result.current.setPresetHiddenInTray('custom-a', true)).rejects.toThrow('disk full')
    })

    expect(result.current.trayHiddenPresetIds).toEqual(['faithful'])
  })

  it('keeps one entry when an already hidden preset is hidden again', async () => {
    mocks.getTrayHiddenPresetIds.mockResolvedValue(['faithful'])
    const { result } = renderHook(() => useTrayHiddenPresets())

    await act(async () => {
      await result.current.setPresetHiddenInTray('faithful', true)
    })

    expect(result.current.trayHiddenPresetIds).toEqual(['faithful'])
  })

  it('keeps both changes when the second one starts before the first is saved', async () => {
    let stored = ['faithful']
    mocks.getTrayHiddenPresetIds.mockImplementation(async () => stored)
    mocks.setTrayHiddenPresetIds.mockImplementation(async (ids: string[]) => {
      await new Promise((done) => setTimeout(done, 0))
      stored = ids
    })
    const { result } = renderHook(() => useTrayHiddenPresets())
    await waitFor(() => expect(result.current.trayHiddenPresetIds).toEqual(['faithful']))

    await act(async () => {
      await Promise.all([
        result.current.setPresetHiddenInTray('custom-a', true),
        result.current.setPresetHiddenInTray('custom-b', true),
      ])
    })

    expect(stored).toEqual(['faithful', 'custom-a', 'custom-b'])
    expect(result.current.trayHiddenPresetIds).toEqual(['faithful', 'custom-a', 'custom-b'])
  })

  it('still saves the next change after a failed save', async () => {
    let stored = ['faithful']
    mocks.getTrayHiddenPresetIds.mockImplementation(async () => stored)
    mocks.setTrayHiddenPresetIds
      .mockRejectedValueOnce(new Error('disk full'))
      .mockImplementation(async (ids: string[]) => {
        await new Promise((done) => setTimeout(done, 0))
        stored = ids
      })
    const { result } = renderHook(() => useTrayHiddenPresets())
    await waitFor(() => expect(result.current.trayHiddenPresetIds).toEqual(['faithful']))

    const first = result.current.setPresetHiddenInTray('custom-a', true)
    const second = result.current.setPresetHiddenInTray('custom-b', true)
    await act(async () => {
      await expect(first).rejects.toThrow('disk full')
      await expect(second).resolves.toBeUndefined()
    })

    expect(stored).toEqual(['faithful', 'custom-b'])
    expect(result.current.trayHiddenPresetIds).toEqual(['faithful', 'custom-b'])
  })
})
