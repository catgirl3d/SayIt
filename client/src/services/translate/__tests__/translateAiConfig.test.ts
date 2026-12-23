import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  loadDedicated: vi.fn(),
  loadRuntime: vi.fn(),
}))

vi.mock('@/services/transcription/selectionAi', () => ({
  loadDedicatedSelectionAiConfig: () => mocks.loadDedicated(),
}))
vi.mock('@/services/aiRuntimeConfig', () => ({ loadRuntimeAiConfig: () => mocks.loadRuntime() }))

import { buildAiProviderConfig } from '@/services/settings/aiProviderCatalog'
import { loadTranslateAiConfig } from '../translateAiConfig'

const ACTIVE = {
  provider: 'openai',
  apiUrl: 'https://api.openai.com/v1',
  apiKey: 'active',
  model: 'gpt',
  reasoningEffort: 'low',
  serviceTier: 'priority',
}

beforeEach(() => {
  mocks.loadDedicated.mockReset().mockResolvedValue(null)
  mocks.loadRuntime.mockReset().mockResolvedValue(ACTIVE)
})

describe('loadTranslateAiConfig', () => {
  it('uses the active service when none is chosen for selection edits', async () => {
    await expect(loadTranslateAiConfig()).resolves.toEqual({ config: ACTIVE, dedicated: false })
  })

  it('uses the selection-edit service and does not send tuning it has not set', async () => {
    mocks.loadDedicated.mockResolvedValue({
      provider: 'openai', apiUrl: 'https://example.test/v1', apiKey: 'other', model: 'small',
    })
    const result = await loadTranslateAiConfig()
    expect(result).toEqual({
      config: {
        provider: 'openai',
        apiUrl: 'https://example.test/v1',
        apiKey: 'other',
        model: 'small',
        reasoningEffort: '',
        serviceTier: '',
      },
      dedicated: true,
    })
    expect(buildAiProviderConfig(result.config)).not.toHaveProperty('extra')
    expect(mocks.loadRuntime).not.toHaveBeenCalled()
  })
})
