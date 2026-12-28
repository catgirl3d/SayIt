// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getPresetShortcuts: vi.fn(),
  setPresetShortcuts: vi.fn(),
  notifyShortcutsChanged: vi.fn(),
}))

vi.mock('@/services/store', () => ({
  getPresetShortcuts: mocks.getPresetShortcuts,
  setPresetShortcuts: mocks.setPresetShortcuts,
}))
vi.mock('@/services/bridge', () => ({
  notifyShortcutsChanged: mocks.notifyShortcutsChanged,
}))

import { usePresetShortcuts } from '../usePresetShortcuts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('usePresetShortcuts', () => {
  beforeEach(() => {
    mocks.getPresetShortcuts.mockReset()
    mocks.setPresetShortcuts.mockReset().mockResolvedValue(undefined)
    mocks.notifyShortcutsChanged.mockReset()
  })

  it('loads the saved map and saves a new shortcut', async () => {
    mocks.getPresetShortcuts.mockResolvedValue({ intent: 'Alt+1' })
    const { result } = renderHook(() => usePresetShortcuts())
    await waitFor(() => expect(result.current.presetShortcuts).toEqual({ intent: 'Alt+1' }))

    await act(async () => {
      await result.current.setPresetShortcut('faithful', 'Alt+2')
    })

    expect(mocks.setPresetShortcuts).toHaveBeenCalledWith({ intent: 'Alt+1', faithful: 'Alt+2' })
    expect(result.current.presetShortcuts).toEqual({ intent: 'Alt+1', faithful: 'Alt+2' })
    expect(mocks.notifyShortcutsChanged).toHaveBeenCalledTimes(1)
  })

  it('clears the shortcut when the accelerator is empty', async () => {
    mocks.getPresetShortcuts.mockResolvedValue({ intent: 'Alt+1', faithful: 'Alt+2' })
    const { result } = renderHook(() => usePresetShortcuts())
    await waitFor(() => expect(result.current.presetShortcuts).toEqual({ intent: 'Alt+1', faithful: 'Alt+2' }))

    await act(async () => {
      await result.current.setPresetShortcut('intent', '')
    })

    expect(mocks.setPresetShortcuts).toHaveBeenCalledWith({ faithful: 'Alt+2' })
    expect(result.current.presetShortcuts).toEqual({ faithful: 'Alt+2' })
  })

  it('takes the same combination over from another preset', async () => {
    mocks.getPresetShortcuts.mockResolvedValue({ intent: 'Ctrl+Alt+M' })
    const { result } = renderHook(() => usePresetShortcuts())
    await waitFor(() => expect(result.current.presetShortcuts).toEqual({ intent: 'Ctrl+Alt+M' }))

    await act(async () => {
      await result.current.setPresetShortcut('faithful', 'CommandOrControl+Alt+M')
    })

    expect(mocks.setPresetShortcuts).toHaveBeenCalledWith({ faithful: 'CommandOrControl+Alt+M' })
    expect(result.current.presetShortcuts).toEqual({ faithful: 'CommandOrControl+Alt+M' })
  })

  it('keeps the stored entries when called before the first load has finished', async () => {
    const initial = deferred<Record<string, string>>()
    mocks.getPresetShortcuts
      .mockReturnValueOnce(initial.promise)
      .mockResolvedValue({ intent: 'Alt+1', faithful: 'Alt+2' })
    const { result } = renderHook(() => usePresetShortcuts())

    await act(async () => {
      await result.current.setPresetShortcut('casual', 'Alt+3')
    })

    expect(mocks.setPresetShortcuts).toHaveBeenCalledWith({
      intent: 'Alt+1',
      faithful: 'Alt+2',
      casual: 'Alt+3',
    })

    await act(async () => { initial.resolve({ intent: 'Alt+1', faithful: 'Alt+2' }) })
    expect(result.current.presetShortcuts).toEqual({ intent: 'Alt+1', faithful: 'Alt+2', casual: 'Alt+3' })
  })

  it('notifies shortcuts changed only after the map is saved', async () => {
    const save = deferred<void>()
    mocks.getPresetShortcuts.mockResolvedValue({})
    mocks.setPresetShortcuts.mockReturnValue(save.promise)
    const { result } = renderHook(() => usePresetShortcuts())
    await waitFor(() => expect(mocks.getPresetShortcuts).toHaveBeenCalledTimes(1))

    let pending: Promise<void> | undefined
    act(() => {
      pending = result.current.setPresetShortcut('intent', 'Alt+1')
    })
    await waitFor(() => expect(mocks.setPresetShortcuts).toHaveBeenCalled())
    expect(mocks.notifyShortcutsChanged).not.toHaveBeenCalled()
    expect(result.current.presetShortcuts).toEqual({})

    await act(async () => {
      save.resolve()
      await pending
    })
    expect(mocks.notifyShortcutsChanged).toHaveBeenCalledTimes(1)
  })

  it('keeps both changes when the second one starts before the first is saved', async () => {
    let stored: Record<string, string> = { intent: 'Alt+1' }
    mocks.getPresetShortcuts.mockImplementation(async () => stored)
    mocks.setPresetShortcuts.mockImplementation(async (map: Record<string, string>) => {
      await new Promise((done) => setTimeout(done, 0))
      stored = map
    })
    const { result } = renderHook(() => usePresetShortcuts())
    await waitFor(() => expect(result.current.presetShortcuts).toEqual({ intent: 'Alt+1' }))

    await act(async () => {
      await Promise.all([
        result.current.setPresetShortcut('faithful', 'Alt+2'),
        result.current.setPresetShortcut('casual', 'Alt+3'),
      ])
    })

    expect(stored).toEqual({ intent: 'Alt+1', faithful: 'Alt+2', casual: 'Alt+3' })
    expect(result.current.presetShortcuts).toEqual({ intent: 'Alt+1', faithful: 'Alt+2', casual: 'Alt+3' })
  })

  it('still saves the next change after a failed save', async () => {
    let stored: Record<string, string> = { intent: 'Alt+1' }
    mocks.getPresetShortcuts.mockImplementation(async () => stored)
    mocks.setPresetShortcuts
      .mockRejectedValueOnce(new Error('disk full'))
      .mockImplementation(async (map: Record<string, string>) => {
        await new Promise((done) => setTimeout(done, 0))
        stored = map
      })
    const { result } = renderHook(() => usePresetShortcuts())
    await waitFor(() => expect(result.current.presetShortcuts).toEqual({ intent: 'Alt+1' }))

    const first = result.current.setPresetShortcut('faithful', 'Alt+2')
    const second = result.current.setPresetShortcut('casual', 'Alt+3')
    await act(async () => {
      await expect(first).rejects.toThrow('disk full')
      await expect(second).resolves.toBeUndefined()
    })

    expect(stored).toEqual({ intent: 'Alt+1', casual: 'Alt+3' })
    expect(result.current.presetShortcuts).toEqual({ intent: 'Alt+1', casual: 'Alt+3' })
  })
})
