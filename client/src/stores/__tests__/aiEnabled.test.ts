import { describe, expect, it, vi } from 'vitest'

const bridgeMocks = vi.hoisted(() => ({
  storeGet: vi.fn(async (_key: string): Promise<unknown> => null),
  storeSet: vi.fn(async (_key: string, _value: unknown) => undefined),
  setTrayAiEnabled: vi.fn(async (_enabled: boolean) => undefined),
  onAiCleanupChanged: vi.fn(),
  onAiCleanupToggleRequested: vi.fn(),
}))

vi.mock('@/services/bridge', () => bridgeMocks)
vi.mock('@/services/recorder', () => ({
  setAiEnabledCache: vi.fn(),
  showAiEnabledToast: vi.fn(),
}))

import * as bridge from '@/services/bridge'
import { initAiEnabled } from '../aiEnabled'

describe('AI enabled initialization', () => {
  it('syncs the default enabled state to the tray when no setting is saved', async () => {
    await initAiEnabled()

    expect(bridge.setTrayAiEnabled).toHaveBeenCalledWith(true)
  })
})
