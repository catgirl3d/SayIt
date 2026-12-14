// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import { getDefault } from '@/services/defaults'
import AIProviderSection from '../AIProviderSection'
import { resetModelCatalogCache } from '../useRemoteModelCatalog'
import { blankProfile, checkApiUrl, type AiProfile } from '@/services/settings/aiProviderCatalog'
import { MODEL_FETCH_DEBOUNCE_MS } from '../useRemoteModelCatalog'

// OpenRouter is the first provider whose URL field may be left blank: the editor
// promises the official endpoint instead. These tests pin the whole promise down
// at the persistence and IPC boundaries: a cleared URL must not block saving or
// testing, and it must not loosen the rules for providers that require a URL.

const storeMocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
}))

const profileStoreMocks = vi.hoisted(() => ({
  loadAiProfiles: vi.fn(),
  saveAiProfiles: vi.fn(),
}))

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

const openrouter: AiProfile = {
  ...blankProfile('openrouter'),
  id: 'p-openrouter',
  apiKey: 'sk-or-v1-test',
  model: 'deepseek/deepseek-v4.1-flash',
}

const deepseek: AiProfile = {
  ...blankProfile('deepseek'),
  id: 'p-deepseek',
  apiKey: 'sk-test',
  model: 'deepseek-v4-flash',
}

async function openEditor(profile: AiProfile, urlLabel: string): Promise<HTMLInputElement> {
  fireEvent.click(await screen.findByLabelText(t('ai.editAria', { title: profile.model })))
  return await screen.findByLabelText(urlLabel) as HTMLInputElement
}

beforeEach(() => {
  storeMocks.getSetting.mockReset()
  storeMocks.setSetting.mockReset()
  profileStoreMocks.loadAiProfiles.mockReset()
  profileStoreMocks.saveAiProfiles.mockReset()
  coreMocks.invoke.mockReset()
  storeMocks.getSetting.mockImplementation(async (key: string, fallback: unknown) =>
    key === 'workMode' ? 'local' : getDefault(key, fallback))
  profileStoreMocks.saveAiProfiles.mockResolvedValue(undefined)
  coreMocks.invoke.mockImplementation(async (command: string) => command === 'list_remote_models'
    ? { ok: true, models: [{ id: 'model-a', name: 'Model A' }], message: '' }
    : { ok: true, models: [], message: '', elapsed_ms: 0, detail: '' })
})

beforeEach(() => { resetModelCatalogCache() })

describe('AIProviderSection optional API URL', () => {
  it('saves the official endpoint when an optional URL is cleared', async () => {
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [openrouter], activeId: openrouter.id })
    render(<AIProviderSection />)

    const urlInput = await openEditor(openrouter, t('ai.apiUrlOptional'))
    expect(urlInput.value).toBe('https://openrouter.ai/api/v1')
    expect(urlInput.getAttribute('aria-describedby')).toBe('ai-api-url-hint')
    expect(screen.getByText(t('ai.apiUrlOptionalHint'))).toBeTruthy()

    fireEvent.change(urlInput, { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: t('common.save') }))

    await waitFor(() => expect(profileStoreMocks.saveAiProfiles).toHaveBeenCalledTimes(1))
    const saved = profileStoreMocks.saveAiProfiles.mock.calls[0][0] as { profiles: AiProfile[] }
    expect(saved.profiles[0].apiUrl).toBe('https://openrouter.ai/api/v1')
  })

  it('still refuses to save a cleared URL for a provider that requires one', async () => {
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [deepseek], activeId: deepseek.id })
    render(<AIProviderSection />)

    const urlInput = await openEditor(deepseek, t('ai.apiUrl'))
    expect(screen.queryByText(t('ai.apiUrlOptionalHint'))).toBeNull()

    fireEvent.change(urlInput, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: t('common.save') }))

    expect(await screen.findByText(t('ai.err.apiUrlEmpty'))).toBeTruthy()
    expect(profileStoreMocks.saveAiProfiles).not.toHaveBeenCalled()
  })

  it('tests the connection against the official endpoint when the URL is blank', async () => {
    coreMocks.invoke.mockResolvedValue({ ok: true, elapsed_ms: 120, detail: '' })
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [openrouter], activeId: openrouter.id })
    render(<AIProviderSection />)

    const urlInput = await openEditor(openrouter, t('ai.apiUrlOptional'))
    fireEvent.change(urlInput, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: t('ai.testConnection') }))

    await waitFor(() => expect(coreMocks.invoke).toHaveBeenCalledWith('test_ai_connection', {
      config: {
        provider: 'openrouter',
        api_url: 'https://openrouter.ai/api/v1',
        api_key: 'sk-or-v1-test',
        model: 'deepseek/deepseek-v4.1-flash',
      },
    }))
  })

  it('loads the model list from the official endpoint when the URL is blank', async () => {
    coreMocks.invoke.mockResolvedValue({
      ok: true,
      models: [{
        id: 'deepseek/deepseek-v4.1-flash',
        name: 'DeepSeek: DeepSeek V4.1 Flash',
        input_price_per_million: 0.15,
        output_price_per_million: 0.6,
      }],
      message: '',
    })
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [openrouter], activeId: openrouter.id })
    render(<AIProviderSection />)

    const urlInput = await openEditor(openrouter, t('ai.apiUrlOptional'))
    fireEvent.change(urlInput, { target: { value: '' } })

    // The editor loads the list on its own; clearing the field resolves to the official endpoint.
    await waitFor(() => expect(coreMocks.invoke).toHaveBeenCalledWith('list_remote_models', {
      config: {
        provider: 'openrouter',
        api_url: 'https://openrouter.ai/api/v1',
        api_key: 'sk-or-v1-test',
        model: '',
      },
    }))

    const field = screen.getByRole('combobox', { name: t('ai.model') })
    fireEvent.click(field)
    await screen.findByRole('option', { name: /DeepSeek V4\.1 Flash/ })
  })

  it('keeps a trimmed custom URL when saving an optional provider', async () => {
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [openrouter], activeId: openrouter.id })
    render(<AIProviderSection />)

    const urlInput = await openEditor(openrouter, t('ai.apiUrlOptional'))
    fireEvent.change(urlInput, { target: { value: ' https://proxy.example/v1 ' } })
    fireEvent.click(screen.getByRole('button', { name: t('common.save') }))

    await waitFor(() => expect(profileStoreMocks.saveAiProfiles).toHaveBeenCalledTimes(1))
    const saved = profileStoreMocks.saveAiProfiles.mock.calls[0][0] as { profiles: AiProfile[] }
    expect(saved.profiles[0].apiUrl).toBe('https://proxy.example/v1')
  })

  it('tests the connection against a custom URL the user typed', async () => {
    coreMocks.invoke.mockResolvedValue({ ok: true, elapsed_ms: 120, detail: '' })
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [openrouter], activeId: openrouter.id })
    render(<AIProviderSection />)

    const urlInput = await openEditor(openrouter, t('ai.apiUrlOptional'))
    fireEvent.change(urlInput, { target: { value: 'https://proxy.example/v1' } })
    fireEvent.click(screen.getByRole('button', { name: t('ai.testConnection') }))

    await waitFor(() => expect(coreMocks.invoke).toHaveBeenCalledWith('test_ai_connection', {
      config: {
        provider: 'openrouter',
        api_url: 'https://proxy.example/v1',
        api_key: 'sk-or-v1-test',
        model: 'deepseek/deepseek-v4.1-flash',
      },
    }))
  })

  it('refuses to test a required provider with a cleared URL', async () => {
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [deepseek], activeId: deepseek.id })
    render(<AIProviderSection />)

    const urlInput = await openEditor(deepseek, t('ai.apiUrl'))
    fireEvent.change(urlInput, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: t('ai.testConnection') }))

    expect(await screen.findByText(t('ai.err.apiUrlEmpty'))).toBeTruthy()
    expect(coreMocks.invoke.mock.calls.filter(([command]) => command === 'test_ai_connection')).toHaveLength(0)
  })

  it('does not request the model list through an unusable required URL', async () => {
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [deepseek], activeId: deepseek.id })
    render(<AIProviderSection />)

    const urlInput = await openEditor(deepseek, t('ai.apiUrl'))
    fireEvent.change(urlInput, { target: { value: 'api.deepseek.com' } })
    await new Promise((resolve) => { window.setTimeout(resolve, MODEL_FETCH_DEBOUNCE_MS + 150) })

    const calls = coreMocks.invoke.mock.calls
      .filter(([command]) => command === 'list_remote_models')
    expect(calls.some(([, payload]) =>
      (payload as { config: { api_url: string } }).config.api_url === 'api.deepseek.com')).toBe(false)
  })
})

const ollama: AiProfile = {
  ...blankProfile('ollama'),
  id: 'p-ollama',
  model: 'qwen2.5:7b',
}

// The editor warning is the product behavior these cases pin down: Feedback renders a warning
// with role="status", while the same text may also sit under the field as a plain FormatHint <p>.
// The warning is looked up inside the editor dialog: a list-scoped notice renders beneath the
// cards, behind the open modal, where the user would never see it.
const draftUrlCases = [
  {
    scenario: 'a URL without a scheme',
    profile: deepseek,
    apiUrl: 'api.deepseek.com',
    urlLabel: t('ai.apiUrl'),
    message: t('aiProvider.urlNeedsScheme'),
  },
  {
    scenario: 'an unparseable URL',
    profile: deepseek,
    apiUrl: 'http://',
    urlLabel: t('ai.apiUrl'),
    message: t('aiProvider.urlInvalid'),
  },
  {
    scenario: 'an empty URL on a keyless provider',
    profile: ollama,
    apiUrl: '',
    urlLabel: t('ai.ollamaUrl'),
    message: t('ai.err.ollamaUrlEmpty'),
  },
]

const draftUrlActions = [
  {
    action: 'testing the connection',
    label: t('ai.testConnection'),
    expectBlocked: () => expect(coreMocks.invoke.mock.calls.filter(([command]) => command === 'test_ai_connection')).toHaveLength(0),
  },
  {
    action: 'saving',
    label: t('common.save'),
    expectBlocked: () => expect(profileStoreMocks.saveAiProfiles).not.toHaveBeenCalled(),
  },
]

describe('AIProviderSection draft URL warnings', () => {
  it('reads http:// as an unparseable URL', () => {
    expect(checkApiUrl('http://')).toBe(t('aiProvider.urlInvalid'))
  })

  describe.each(draftUrlCases)('with $scenario', ({ profile, apiUrl, urlLabel, message }) => {
    it.each(draftUrlActions)('blocks $action and posts the warning in the editor', async ({ label, expectBlocked }) => {
      profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [profile], activeId: profile.id })
      render(<AIProviderSection />)

      const urlInput = await openEditor(profile, urlLabel)
      fireEvent.change(urlInput, { target: { value: apiUrl } })
      fireEvent.click(screen.getByRole('button', { name: label }))

      const warning = await within(screen.getByRole('dialog')).findByRole('status')
      expect(within(warning).getByText(message)).toBeTruthy()
      expectBlocked()
    })
  })
})
