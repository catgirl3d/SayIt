// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import { getDefault } from '@/services/defaults'
import AIProviderSection from '../AIProviderSection'
import { resetModelCatalogCache } from '../useRemoteModelCatalog'
import { blankProfile, type AiProfile } from '@/services/settings/aiProviderCatalog'

// The editor's model field: a new service starts without a model (no seeded preset that
// would be saved next to the user's own pick), the chips and the typed text are the only
// source of truth for what is saved and tested, and an existing card keeps exactly one model.

const storeMocks = vi.hoisted(() => ({ getSetting: vi.fn(), setSetting: vi.fn() }))
const profileStoreMocks = vi.hoisted(() => ({ loadAiProfiles: vi.fn(), saveAiProfiles: vi.fn() }))
const coreMocks = vi.hoisted(() => ({ invoke: vi.fn() }))

vi.mock('@/services/store', () => ({
  getSetting: storeMocks.getSetting,
  getSettingOrDefault: (key: string, fallback?: unknown) =>
    Promise.resolve()
      .then(() => storeMocks.getSetting(key, fallback))
      .catch(() => getDefault(key, fallback)),
  setSetting: storeMocks.setSetting,
}))
vi.mock('@/services/settings/aiProfileStore', () => ({
  loadAiProfiles: profileStoreMocks.loadAiProfiles,
  saveAiProfiles: profileStoreMocks.saveAiProfiles,
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: coreMocks.invoke }))

const catalog = {
  ok: true,
  message: '',
  models: [
    { id: 'alpha-1', name: 'Alpha One', input_price_per_million: 1, output_price_per_million: 2 },
    { id: 'beta-2', name: 'Beta Two', input_price_per_million: 0.5, output_price_per_million: 1 },
    { id: 'gamma-3', name: 'Gamma Three' },
  ],
}

const saved: AiProfile = { ...blankProfile('deepseek'), id: 'p-saved', apiKey: 'sk-test', model: 'deepseek-v4-flash' }
const savedOllama: AiProfile = { ...blankProfile('ollama'), id: 'p-saved-ollama', model: 'qwen2.5:7b' }

beforeEach(() => {
  storeMocks.getSetting.mockReset()
  storeMocks.setSetting.mockReset()
  profileStoreMocks.loadAiProfiles.mockReset()
  profileStoreMocks.saveAiProfiles.mockReset()
  coreMocks.invoke.mockReset()
  storeMocks.getSetting.mockImplementation(async (key: string, fallback: unknown) =>
    key === 'workMode' ? 'local' : getDefault(key, fallback))
  profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [], activeId: '' })
  profileStoreMocks.saveAiProfiles.mockResolvedValue(undefined)
  coreMocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'list_remote_models') return catalog
    return { ok: true, message: '', elapsed_ms: 120, detail: '' }
  })
})

async function openNewDialog(): Promise<HTMLInputElement> {
  render(<AIProviderSection />)
  fireEvent.click(await screen.findByRole('button', { name: t('common.new') }))
  return await screen.findByLabelText(t('ai.model')) as HTMLInputElement
}

async function openEditDialog(profile: AiProfile): Promise<HTMLInputElement> {
  profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [profile], activeId: profile.id })
  render(<AIProviderSection />)
  fireEvent.click(await screen.findByLabelText(t('ai.editAria', { title: profile.model })))
  return await screen.findByLabelText(t('ai.model')) as HTMLInputElement
}

async function openNewOllamaDialog(): Promise<HTMLInputElement> {
  profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [savedOllama], activeId: savedOllama.id })
  render(<AIProviderSection />)
  await screen.findByRole('radio')
  fireEvent.click(screen.getByRole('button', { name: t('common.new') }))
  return await screen.findByLabelText(t('ai.model')) as HTMLInputElement
}

async function fillKey(key = 'sk-test') {
  fireEvent.change(await screen.findByLabelText('API Key'), { target: { value: key } })
}

function typeModel(input: HTMLInputElement, text: string, commit = false) {
  fireEvent.change(input, { target: { value: text } })
  if (commit) fireEvent.keyDown(input, { key: 'Enter' })
}

/**
 * The catalog loads on its own after the key edit settles; opening the panel and waiting for a
 * known row proves both the automatic request and the rendered catalog, not just the field role.
 */
async function openLoadedListbox(): Promise<HTMLElement> {
  const field = await screen.findByRole('combobox', { name: t('ai.model') })
  fireEvent.click(field)
  await screen.findByRole('option', { name: /Alpha One/ }, { timeout: 2000 })
  return screen.getByRole('listbox')
}

const chip = (id: string) => screen.queryByRole('button', { name: t('ai.removeModel', { model: id }) })

async function savedWrite(): Promise<{ profiles: AiProfile[]; activeId: string }> {
  await waitFor(() => expect(profileStoreMocks.saveAiProfiles).toHaveBeenCalledTimes(1))
  return profileStoreMocks.saveAiProfiles.mock.calls[0][0] as { profiles: AiProfile[]; activeId: string }
}

beforeEach(() => { resetModelCatalogCache() })

describe('AIProviderSection model field: a new service', () => {
  it('starts without a model: no chip, an empty field, and the multi-card hint', async () => {
    const input = await openNewDialog()

    expect(input.value).toBe('')
    expect(input.placeholder).toBe(t('ai.modelPlaceholder'))
    expect(screen.queryAllByRole('button', { name: /^Remove / })).toHaveLength(0)
    expect(screen.getByText(t('ai.multiModelHint'))).toBeTruthy()
    expect(screen.getByRole('button', { name: t('common.save') })).toBeTruthy()
  })

  it('saves exactly the typed model as the active card', async () => {
    const input = await openNewDialog()
    typeModel(input, 'my-model')
    await fillKey()
    fireEvent.click(screen.getByRole('button', { name: t('common.save') }))

    const write = await savedWrite()
    expect(write.profiles.map((p) => p.model)).toEqual(['my-model'])
    expect(write.activeId).toBe(write.profiles[0].id)
  })

  it('tests the typed model, not a preset', async () => {
    const input = await openNewDialog()
    typeModel(input, 'my-model')
    await fillKey()
    fireEvent.click(screen.getByRole('button', { name: t('ai.testConnection') }))

    await waitFor(() => expect(coreMocks.invoke).toHaveBeenCalledWith('test_ai_connection', expect.anything()))
    const call = coreMocks.invoke.mock.calls.find(([command]) => command === 'test_ai_connection')
    expect((call?.[1] as { config: { model: string } }).config.model).toBe('my-model')
  })

  it('asks for a model before testing when none was entered', async () => {
    await openNewDialog()
    await fillKey()
    fireEvent.click(screen.getByRole('button', { name: t('ai.testConnection') }))

    expect(await screen.findByText(t('ai.err.testNoModel'))).toBeTruthy()
    expect(coreMocks.invoke).not.toHaveBeenCalledWith('test_ai_connection', expect.anything())
  })

  it('tests a keyless draft with a blank model and shows the default-model label', async () => {
    await openNewOllamaDialog()
    fireEvent.click(screen.getByRole('button', { name: t('ai.testConnection') }))

    await waitFor(() => expect(coreMocks.invoke).toHaveBeenCalledWith('test_ai_connection', {
      config: {
        provider: 'ollama',
        api_url: 'http://127.0.0.1:11434',
        api_key: '',
        model: '',
      },
    }))
    const chip = await screen.findByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })
    fireEvent.click(chip)
    const details = await screen.findByRole('dialog', { name: t('ai.checkDetails', { latency: '120ms' }) })

    expect(details.textContent).toContain(t('ai.msg.ok', {
      model: t('ai.defaultModel'),
      latency: '120ms',
      grade: t('grade.instant'),
    }))
    expect(details.textContent).toContain(t('ai.detail.model', { value: t('ai.defaultModel') }))
  })

  it('saves a keyless blank-model verdict without inventing a model name', async () => {
    await openNewOllamaDialog()
    fireEvent.click(screen.getByRole('button', { name: t('ai.testConnection') }))
    await screen.findByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })
    fireEvent.click(screen.getByRole('button', { name: t('common.save') }))

    const write = await savedWrite()
    const created = write.profiles.find((p) => p.id !== savedOllama.id)
    expect(created).toMatchObject({
      provider: 'ollama',
      model: '',
      check: { ok: true, latencyMs: 120 },
    })
  })

  it('saves a keyless profile with a blank model and shows the normal saved notice', async () => {
    const input = await openEditDialog(savedOllama)
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: t('common.save') }))

    const write = await savedWrite()
    expect(write.profiles).toHaveLength(1)
    expect(write.profiles[0]).toMatchObject({ id: savedOllama.id, provider: 'ollama', model: '' })
    expect(await screen.findByText(t('ai.msg.savedOne'))).toBeTruthy()
    expect(screen.queryByText(t('ai.msg.savedNoModel'))).toBeNull()
  })

  it('still warns when a keyed profile is saved without a model', async () => {
    const input = await openEditDialog(saved)
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: t('common.save') }))

    await savedWrite()
    expect(await screen.findByText(t('ai.msg.savedNoModel'))).toBeTruthy()
    expect(screen.queryByText(t('ai.msg.savedOne'))).toBeNull()
  })

  it('creates one card per chip, counts them on the Save button, and activates the first', async () => {
    const input = await openNewDialog()
    typeModel(input, 'model-a', true)
    typeModel(input, 'model-b', true)
    await fillKey()

    expect(chip('model-a')).toBeTruthy()
    expect(chip('model-b')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: t('ai.saveCount', { count: 2 }) }))

    const write = await savedWrite()
    expect(write.profiles.map((p) => p.model)).toEqual(['model-a', 'model-b'])
    expect(write.activeId).toBe(write.profiles[0].id)
  })

  it('counts a name that was typed but not committed yet', async () => {
    const input = await openNewDialog()
    typeModel(input, 'model-a', true)
    typeModel(input, 'model-b')
    await fillKey()

    fireEvent.click(screen.getByRole('button', { name: t('ai.saveCount', { count: 2 }) }))

    const write = await savedWrite()
    expect(write.profiles.map((p) => p.model)).toEqual(['model-a', 'model-b'])
  })

  it('does not bring a removed chip back when the model list is loaded', async () => {
    const input = await openNewDialog()
    await fillKey()
    typeModel(input, 'model-a', true)
    fireEvent.click(chip('model-a') as HTMLElement)
    expect(chip('model-a')).toBeNull()

    const listbox = await openLoadedListbox()
    expect(within(listbox).getByRole('option', { name: /Alpha One/ })).toBeTruthy()

    expect(chip('model-a')).toBeNull()
    expect(screen.queryAllByRole('button', { name: /^Remove / })).toHaveLength(0)
  })

  it('keeps the chips and picks several models from the loaded list', async () => {
    const input = await openNewDialog()
    await fillKey()
    typeModel(input, 'model-a', true)

    const listbox = await openLoadedListbox()
    expect(chip('model-a')).toBeTruthy()

    fireEvent.click(within(listbox).getByRole('option', { name: /Alpha One/ }))
    fireEvent.click(within(listbox).getByRole('option', { name: /Beta Two/ }))
    expect(chip('alpha-1')).toBeTruthy()
    expect(chip('beta-2')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: t('ai.saveCount', { count: 3 }) }))
    const write = await savedWrite()
    expect(write.profiles.map((p) => p.model)).toEqual(['model-a', 'alpha-1', 'beta-2'])
  })
})

describe('AIProviderSection model field: an existing card', () => {
  it('shows its single model as the text of a plain field, with no chip and no extra hint', async () => {
    const input = await openEditDialog(saved)

    expect(input.value).toBe(saved.model)
    expect(chip(saved.model)).toBeNull()
    expect(screen.queryAllByRole('button', { name: /^Remove / })).toHaveLength(0)
    expect(screen.queryByText(t('ai.multiModelHint'))).toBeNull()
  })

  it('saves the edited text as the card model instead of adding a second card', async () => {
    const input = await openEditDialog(saved)
    fireEvent.change(input, { target: { value: 'deepseek-other' } })
    fireEvent.click(screen.getByRole('button', { name: t('common.save') }))

    const write = await savedWrite()
    expect(write.profiles).toHaveLength(1)
    expect(write.profiles[0]).toMatchObject({ id: saved.id, model: 'deepseek-other' })
  })

  it('tests the edited text', async () => {
    const input = await openEditDialog(saved)
    fireEvent.change(input, { target: { value: 'deepseek-other' } })
    fireEvent.click(screen.getByRole('button', { name: t('ai.testConnection') }))

    await waitFor(() => expect(coreMocks.invoke).toHaveBeenCalledWith('test_ai_connection', expect.anything()))
    const call = coreMocks.invoke.mock.calls.find(([command]) => command === 'test_ai_connection')
    expect((call?.[1] as { config: { model: string } }).config.model).toBe('deepseek-other')
  })

  it('Enter in the field does not add a card or a chip', async () => {
    const input = await openEditDialog(saved)
    fireEvent.change(input, { target: { value: 'deepseek-other' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(chip('deepseek-other')).toBeNull()
    expect(input.value).toBe('deepseek-other')
  })

  it('keeps an emptied field as a card without a model', async () => {
    const input = await openEditDialog(saved)
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: t('common.save') }))

    const write = await savedWrite()
    expect(write.profiles.map((p) => p.model)).toEqual([''])
  })

  it('picks the replacement from the loaded list: the text becomes the picked id and the list closes', async () => {
    const input = await openEditDialog(saved)
    const listbox = await openLoadedListbox()

    // The field holds the current model, but the list opens unfiltered.
    expect(within(listbox).getAllByRole('option')).toHaveLength(catalog.models.length)
    fireEvent.click(within(listbox).getByRole('option', { name: /Gamma Three/ }))

    expect(input.value).toBe('gamma-3')
    expect(screen.queryByRole('listbox')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: t('common.save') }))
    const write = await savedWrite()
    expect(write.profiles.map((p) => p.model)).toEqual(['gamma-3'])
  })

  it('keeps the model text when the list is loaded', async () => {
    const input = await openEditDialog(saved)
    await openLoadedListbox()

    expect(input.value).toBe(saved.model)
  })
})

describe('AIProviderSection model field: recommended models', () => {
  const openrouter: AiProfile = { ...blankProfile('openrouter'), id: 'p-or', apiKey: 'sk-or-test', model: 'deepseek/deepseek-v4.1-flash' }
  const recommended = ['deepseek/deepseek-v4.1-flash-1017', 'anthropic/claude-haiku-5.5']
  const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pick = (id: string) => screen.getByRole('option', { name: new RegExp(escapeRegExp(id)) })

  async function openNewOpenRouterDialog(): Promise<HTMLInputElement> {
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [openrouter], activeId: openrouter.id })
    render(<AIProviderSection />)
    fireEvent.click(await screen.findByRole('button', { name: t('common.new') }))
    return await screen.findByLabelText(t('ai.model')) as HTMLInputElement
  }

  async function openRecommendedPanel(): Promise<HTMLElement> {
    const field = await screen.findByRole('combobox', { name: t('ai.model') })
    fireEvent.click(field)
    return await screen.findByRole('group', { name: t('ai.modelRecommended') })
  }

  it('offers the OpenRouter recommendations in a pinned section before the catalog', async () => {
    await openNewOpenRouterDialog()
    const section = await openRecommendedPanel()

    for (const id of recommended) {
      const row = within(section).getByRole('option', { name: new RegExp(escapeRegExp(id)) })
      expect(row.getAttribute('aria-selected')).toBe('false')
    }
  })

  it('does not show the section for a provider without recommendations', async () => {
    await openNewDialog()
    fireEvent.click(screen.getByRole('combobox', { name: t('ai.model') }))

    expect(screen.queryByRole('group', { name: t('ai.modelRecommended') })).toBeNull()
  })

  it('a pick in a new service becomes a chip and stays visible as chosen', async () => {
    const input = await openNewOpenRouterDialog()
    expect(input.value).toBe('')
    const section = await openRecommendedPanel()
    fireEvent.click(within(section).getByRole('option', { name: /anthropic\/claude-haiku-5\.5/ }))

    expect(chip('anthropic/claude-haiku-5.5')).toBeTruthy()
    expect(input.value).toBe('')
    expect(chip('deepseek/deepseek-v4.1-flash')).toBeNull()
    expect(within(section).getByRole('option', { name: /anthropic\/claude-haiku-5\.5/ }).getAttribute('aria-selected')).toBe('true')
    expect(pick('deepseek/deepseek-v4.1-flash-1017')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: t('common.save') }))
    const write = await savedWrite()
    expect(write.profiles.map((p) => p.model)).toEqual([openrouter.model, 'anthropic/claude-haiku-5.5'])
  })

  it('several picks make several cards and mark both recommendations as chosen', async () => {
    await openNewOpenRouterDialog()
    const section = await openRecommendedPanel()
    for (const id of recommended) fireEvent.click(pick(id))

    for (const id of recommended) {
      expect(within(section).getByRole('option', { name: new RegExp(escapeRegExp(id)) }).getAttribute('aria-selected')).toBe('true')
    }
    expect(screen.getByRole('button', { name: t('ai.saveCount', { count: 2 }) })).toBeTruthy()
  })

  it('a pick in an existing card replaces the model text', async () => {
    const input = await openEditDialog(openrouter)
    expect(input.value).toBe(openrouter.model)

    await openRecommendedPanel()
    fireEvent.click(pick('deepseek/deepseek-v4.1-flash-1017'))
    expect(input.value).toBe('deepseek/deepseek-v4.1-flash-1017')
    fireEvent.click(input)
    expect(pick('anthropic/claude-haiku-5.5')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: t('common.save') }))
    const write = await savedWrite()
    expect(write.profiles.map((p) => p.model)).toEqual(['deepseek/deepseek-v4.1-flash-1017'])
  })

  it('pins recommended models with the crown once the catalog arrives', async () => {
    coreMocks.invoke.mockImplementation(async (command: string) =>
      command === 'list_remote_models'
        ? { ok: true, message: '', models: [{ id: 'anthropic/claude-haiku-5.5', name: 'Claude Haiku 5.5' }, { id: 'other/model' }] }
        : { ok: true, message: '', elapsed_ms: 1, detail: '' })
    await openNewOpenRouterDialog()
    await fillKey()

    const field = await screen.findByRole('combobox', { name: t('ai.model') })
    fireEvent.click(field)
    await screen.findByRole('option', { name: /Claude Haiku 5\.5/ }, { timeout: 2000 })
    const listbox = screen.getByRole('listbox')
    const recommended = within(listbox).getByRole('group', { name: t('ai.modelRecommended') })
    const haiku = within(recommended).getByRole('option', { name: /Claude Haiku 5\.5/ })
    expect(within(haiku).getByRole('img', { name: t('local.recommended') })).toBeTruthy()
    // The curated id the endpoint did not return is still offered in the pinned section.
    expect(within(recommended).getByRole('option', { name: /deepseek\/deepseek-v4\.1-flash-1017/ })).toBeTruthy()
    expect(within(listbox).getByRole('option', { name: /other\/model/ })).toBeTruthy()
  })
})
