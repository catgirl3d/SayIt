import { beforeEach, describe, expect, it, vi } from 'vitest'

const bridge = vi.hoisted(() => ({
  storeGet: vi.fn(),
  storeSet: vi.fn(),
}))

vi.mock('../bridge', () => bridge)

import { getTrayHiddenPresetIds, setTrayHiddenPresetIds } from '../store'

describe('tray hidden preset ids', () => {
  beforeEach(() => {
    bridge.storeGet.mockReset()
    bridge.storeSet.mockReset().mockResolvedValue(undefined)
  })

  it('reads a missing or malformed value as an empty list', async () => {
    bridge.storeGet.mockResolvedValueOnce(null)
    await expect(getTrayHiddenPresetIds()).resolves.toEqual([])

    bridge.storeGet.mockResolvedValueOnce({ bad: true })
    await expect(getTrayHiddenPresetIds()).resolves.toEqual([])

    bridge.storeGet.mockResolvedValueOnce(['faithful', 1])
    await expect(getTrayHiddenPresetIds()).resolves.toEqual([])
  })

  it('reads and saves the stored list', async () => {
    bridge.storeGet.mockResolvedValueOnce(['faithful', 'custom-a'])
    await expect(getTrayHiddenPresetIds()).resolves.toEqual(['faithful', 'custom-a'])
    expect(bridge.storeGet).toHaveBeenCalledWith('trayHiddenPresetIds')

    await setTrayHiddenPresetIds(['faithful'])
    expect(bridge.storeSet).toHaveBeenCalledWith('trayHiddenPresetIds', ['faithful'])
  })
})
