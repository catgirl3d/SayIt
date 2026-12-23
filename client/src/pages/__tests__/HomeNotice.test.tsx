// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefault } from '@/services/defaults'
import type { RemoteNotice } from '@/services/notice'
import type { WorkMode } from '@/services/transcription'

const mocks = vi.hoisted(() => ({
  mode: 'local' as WorkMode,
  getStats: vi.fn(),
  getSetting: vi.fn(),
  refreshRecorderSettings: vi.fn(),
  fetchActiveNotice: vi.fn(),
  dismissNotice: vi.fn(),
}))

vi.mock('@/services/transcription', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/transcription')>()
  return {
    ...actual,
    getWorkMode: () => mocks.mode,
  }
})

vi.mock('@/services/store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/store')>()
  return {
    ...actual,
    getStats: (...args: unknown[]) => mocks.getStats(...args),
    getSetting: (...args: unknown[]) => mocks.getSetting(...args),
  }
})

vi.mock('@/services/recorder', () => ({
  refreshRecorderSettings: (...args: unknown[]) => mocks.refreshRecorderSettings(...args),
}))

vi.mock('@/services/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bridge')>()
  return {
    ...actual,
    listen: () => Promise.resolve(() => undefined),
  }
})

vi.mock('@/services/notice', () => ({
  fetchActiveNotice: (...args: unknown[]) => mocks.fetchActiveNotice(...args),
  dismissNotice: (...args: unknown[]) => mocks.dismissNotice(...args),
  isSafeHttpsUrl: () => false,
}))
vi.mock('@/components/ServerAiBanner', () => ({ default: () => null }))

import Home from '../Home'

const serverNotice: RemoteNotice = {
  id: 'worker-free-quota-test',
  level: 'info',
  title: 'Free server recognition',
}

describe('server notice visibility on Home', () => {
  beforeEach(() => {
    mocks.mode = 'local'
    mocks.getStats.mockReset().mockResolvedValue({ totalDurationSec: 120, totalChars: 420 })
    mocks.getSetting
      .mockReset()
      .mockImplementation(async (key: string, fallback: unknown) => getDefault(key, fallback))
    mocks.refreshRecorderSettings.mockReset().mockResolvedValue(undefined)
    mocks.fetchActiveNotice.mockReset().mockResolvedValue(serverNotice)
    mocks.dismissNotice.mockReset()
  })

  it.each(['local', 'cloud_api'] as const)(
    'does not mount the server notice when the %s engine is active',
    async (mode) => {
      mocks.mode = mode
      render(<MemoryRouter><Home /></MemoryRouter>)

      await waitFor(() => expect(mocks.getStats).toHaveBeenCalled())
      expect(mocks.fetchActiveNotice).not.toHaveBeenCalled()
      expect(screen.queryByText(serverNotice.title)).toBeNull()
    },
  )

  it('shows the server notice when the server engine is active', async () => {
    mocks.mode = 'server'
    render(<MemoryRouter><Home /></MemoryRouter>)

    expect(await screen.findByText(serverNotice.title)).toBeTruthy()
    expect(mocks.fetchActiveNotice).toHaveBeenCalledTimes(1)
  })
})
