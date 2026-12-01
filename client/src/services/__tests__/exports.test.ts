import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefault } from '@/services/defaults'

const dependencies = vi.hoisted(() => ({
  content: '',
  settings: new Map<string, unknown>(),
  getHotwords: vi.fn(),
  saveTextExport: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('../api', () => ({ getHotwords: dependencies.getHotwords }))
vi.mock('../bridge', () => ({ saveTextExport: dependencies.saveTextExport }))
vi.mock('../personalization/store', () => ({
  getAppPromptRules: vi.fn(),
  getUserStats: vi.fn(),
}))
vi.mock('../store', () => ({
  countHistory: vi.fn(),
  getPromptPresets: vi.fn(),
  getSetting: async (key: string, fallback?: unknown) => {
    const stored = dependencies.settings.get(key)
    return stored === null || stored === undefined ? getDefault(key, fallback) : stored
  },
  listHistory: vi.fn(),
}))

import { exportHotwords } from '../exports'

beforeEach(() => {
  dependencies.content = ''
  dependencies.settings.clear()
  dependencies.getHotwords.mockReset().mockResolvedValue([])
  dependencies.saveTextExport.mockReset().mockImplementation(async ({ content }: { content: string }) => {
    dependencies.content = content
    return 'sayit-hotwords.json'
  })
})

describe('hotword export', () => {
  it('includes the null default when hotword learning has no saved value', async () => {
    await exportHotwords()

    expect(JSON.parse(dependencies.content)).toHaveProperty('hotwordLearning', null)
  })
})
