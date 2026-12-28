import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULTS } from '../defaults'

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  loadAiProfileById: vi.fn(),
  loadRuntimeAiConfig: vi.fn(),
  addRuntimeEvent: vi.fn(),
  stored: new Map<string, unknown>(),
  storeGet: vi.fn(),
  storeSet: vi.fn(),
}))

vi.mock('../store', () => ({ getSetting: (...args: unknown[]) => mocks.getSetting(...args) }))
vi.mock('../settings/aiProfileStore', () => ({
  loadAiProfileById: (id: string) => mocks.loadAiProfileById(id),
}))
vi.mock('../aiRuntimeConfig', async (importOriginal) => ({
  ...await importOriginal<typeof import('../aiRuntimeConfig')>(),
  loadRuntimeAiConfig: () => mocks.loadRuntimeAiConfig(),
}))
vi.mock('../debugLog', () => ({ addRuntimeEvent: (...args: unknown[]) => mocks.addRuntimeEvent(...args) }))
vi.mock('../bridge', () => ({
  storeGet: (key: string) => mocks.storeGet(key),
  storeSet: (key: string, value: unknown) => mocks.storeSet(key, value),
}))

import { buildAiProviderConfig } from '../settings/aiProviderCatalog'
import {
  ASK_AI_PROFILE_KEY,
  CONTEXT_SELECTION_AI_PROFILE_KEY,
  initTranslateAiProfileMigration,
  loadFeatureAiConfig,
  TRANSLATE_AI_PROFILE_KEY,
} from '../featureAiConfig'

const ACTIVE = {
  provider: 'openai',
  apiUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-active',
  model: 'gpt-active',
  reasoningEffort: 'low',
  serviceTier: 'priority',
}
const CHOSEN = {
  id: 'p-chosen',
  provider: 'openai',
  apiUrl: 'https://example.test/v1',
  apiKey: 'sk-chosen',
  model: 'gpt-chosen',
}

beforeEach(() => {
  mocks.getSetting.mockReset().mockResolvedValue('')
  mocks.loadAiProfileById.mockReset().mockImplementation(async (id: string) => (id === CHOSEN.id ? CHOSEN : null))
  mocks.loadRuntimeAiConfig.mockReset().mockResolvedValue(ACTIVE)
  mocks.addRuntimeEvent.mockReset()
  mocks.stored.clear()
  mocks.storeGet.mockReset().mockImplementation(async (key: string) => mocks.stored.get(key) ?? null)
  mocks.storeSet.mockReset().mockImplementation(async (key: string, value: unknown) => {
    mocks.stored.set(key, value)
  })
})

describe('loadFeatureAiConfig', () => {
  it.each([ASK_AI_PROFILE_KEY, TRANSLATE_AI_PROFILE_KEY] as const)('follows the active service by default (%s)', async (key) => {
    expect(DEFAULTS[key]).toBe('')
    await expect(loadFeatureAiConfig(key)).resolves.toEqual(ACTIVE)
    expect(mocks.getSetting).toHaveBeenCalledWith(key)
    expect(mocks.loadAiProfileById).not.toHaveBeenCalled()
  })

  it('uses the chosen service and sends no tuning it has not set', async () => {
    mocks.getSetting.mockResolvedValue('p-chosen')

    const config = await loadFeatureAiConfig(ASK_AI_PROFILE_KEY)

    expect(config).toEqual({
      provider: 'openai',
      apiUrl: 'https://example.test/v1',
      apiKey: 'sk-chosen',
      model: 'gpt-chosen',
      reasoningEffort: '',
      serviceTier: '',
    })
    expect(buildAiProviderConfig(config)).not.toHaveProperty('extra')
    expect(mocks.loadRuntimeAiConfig).not.toHaveBeenCalled()
  })

  it('returns an incomplete chosen service as it is instead of switching to the active one', async () => {
    mocks.getSetting.mockResolvedValue('p-chosen')
    mocks.loadAiProfileById.mockResolvedValue({ ...CHOSEN, apiKey: '' })

    await expect(loadFeatureAiConfig(ASK_AI_PROFILE_KEY)).resolves.toMatchObject({ model: 'gpt-chosen', apiKey: '' })
    expect(mocks.loadRuntimeAiConfig).not.toHaveBeenCalled()
  })

  it('uses the active service and logs it when the chosen one was removed', async () => {
    mocks.getSetting.mockResolvedValue('p-removed')

    await expect(loadFeatureAiConfig(TRANSLATE_AI_PROFILE_KEY)).resolves.toEqual(ACTIVE)
    expect(mocks.addRuntimeEvent).toHaveBeenCalledWith('warn', 'ai', expect.any(String), {
      setting: TRANSLATE_AI_PROFILE_KEY,
    })
  })

  it('rejects when the service list cannot be read, so the text never goes to another service', async () => {
    mocks.getSetting.mockResolvedValue('p-chosen')
    mocks.loadAiProfileById.mockRejectedValue(new Error('storage unavailable'))

    await expect(loadFeatureAiConfig(TRANSLATE_AI_PROFILE_KEY)).rejects.toThrow('storage unavailable')
    expect(mocks.loadRuntimeAiConfig).not.toHaveBeenCalled()
  })
})

describe('initTranslateAiProfileMigration', () => {
  it('copies the selection-edit choice once and leaves later changes to it alone', async () => {
    mocks.stored.set(CONTEXT_SELECTION_AI_PROFILE_KEY, 'p-chosen')
    await initTranslateAiProfileMigration()
    expect(mocks.stored.get(TRANSLATE_AI_PROFILE_KEY)).toBe('p-chosen')

    mocks.stored.set(CONTEXT_SELECTION_AI_PROFILE_KEY, 'p-other')
    await initTranslateAiProfileMigration()
    expect(mocks.stored.get(TRANSLATE_AI_PROFILE_KEY)).toBe('p-chosen')
  })

  it('records the default when nothing was chosen, so a later selection-edit choice is not copied', async () => {
    await initTranslateAiProfileMigration()
    expect(mocks.stored.get(TRANSLATE_AI_PROFILE_KEY)).toBe('')

    mocks.stored.set(CONTEXT_SELECTION_AI_PROFILE_KEY, 'p-chosen')
    await initTranslateAiProfileMigration()
    expect(mocks.stored.get(TRANSLATE_AI_PROFILE_KEY)).toBe('')
  })

  it('writes nothing when the selection-edit choice cannot be read, so the next start tries again', async () => {
    mocks.storeGet.mockImplementation(async (key: string) => {
      if (key === CONTEXT_SELECTION_AI_PROFILE_KEY) throw new Error('storage unavailable')
      return null
    })

    await expect(initTranslateAiProfileMigration()).rejects.toThrow('storage unavailable')
    expect(mocks.storeSet).not.toHaveBeenCalled()
  })
})
