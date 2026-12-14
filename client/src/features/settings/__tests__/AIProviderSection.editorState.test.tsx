// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import { getDefault } from '@/services/defaults'
import AIProviderSection from '../AIProviderSection'
import { blankProfile, type AiProfile } from '@/services/settings/aiProviderCatalog'
import { resetModelCatalogCache } from '../useRemoteModelCatalog'

// Editor dirty state and the background model catalog: a test verdict is worth saving, while a
// stalled /models request must never block Save, Test connection, or closing the dialog, and its
// failures must not overwrite the validation and connection notices that share the editor.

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

const saved: AiProfile = {
  ...blankProfile('deepseek'),
  id: 'p-saved',
  apiKey: 'sk-test',
  model: 'deepseek-v4-flash',
}

const catalog = {
  ok: true,
  message: '',
  models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

beforeEach(() => {
  resetModelCatalogCache()
  storeMocks.getSetting.mockReset()
  storeMocks.setSetting.mockReset()
  profileStoreMocks.loadAiProfiles.mockReset()
  profileStoreMocks.saveAiProfiles.mockReset()
  coreMocks.invoke.mockReset()
  storeMocks.getSetting.mockImplementation(async (key: string, fallback: unknown) =>
    key === 'workMode' ? 'local' : getDefault(key, fallback))
  profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [saved], activeId: saved.id })
  profileStoreMocks.saveAiProfiles.mockResolvedValue(undefined)
  coreMocks.invoke.mockImplementation(async (command: string) => command === 'list_remote_models'
    ? catalog
    : { ok: true, message: '', elapsed_ms: 120, detail: '' })
})

async function openEditor(): Promise<HTMLElement> {
  render(<AIProviderSection />)
  fireEvent.click(await screen.findByLabelText(t('ai.editAria', { title: saved.model })))
  return screen.findByRole('dialog', { name: t('ai.editorEdit') })
}

async function openNewService(): Promise<HTMLElement> {
  render(<AIProviderSection />)
  fireEvent.click(await screen.findByRole('button', { name: t('common.new') }))
  return screen.findByRole('dialog', { name: t('ai.editorNew') })
}

const saveButton = () => screen.getByRole('button', { name: t('common.save') }) as HTMLButtonElement

describe('AIProviderSection editor dirty state', () => {
  it('keeps Save disabled for an untouched card, including Enter in the URL field', async () => {
    const dialog = await openEditor()
    const urlInput = within(dialog).getByLabelText(t('ai.apiUrl'))

    expect(saveButton().disabled).toBe(true)
    fireEvent.keyDown(urlInput, { key: 'Enter' })
    expect(profileStoreMocks.saveAiProfiles).not.toHaveBeenCalled()

    // A round trip back to the original value restores the clean state.
    fireEvent.change(urlInput, { target: { value: 'https://example.test/v1' } })
    expect(saveButton().disabled).toBe(false)
    fireEvent.change(urlInput, { target: { value: saved.apiUrl } })
    expect(saveButton().disabled).toBe(true)
  })

  it('a successful test enables Save and a click persists the new check', async () => {
    const dialog = await openEditor()

    fireEvent.click(within(dialog).getByRole('button', { name: t('ai.testConnection') }))

    const chip = await within(dialog).findByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })
    expect(chip).toBeTruthy()

    // The chip keeps the form still; the full readout opens on click.
    fireEvent.click(chip)
    const details = await screen.findByRole('dialog', { name: t('ai.checkDetails', { latency: '120ms' }) })
    expect(details.textContent).toContain(saved.model)
    expect(details.textContent).toContain('120ms')
    expect(saveButton().disabled).toBe(false)

    fireEvent.click(saveButton())
    await waitFor(() => expect(profileStoreMocks.saveAiProfiles).toHaveBeenCalledTimes(1))
    const write = profileStoreMocks.saveAiProfiles.mock.calls[0][0] as { profiles: AiProfile[] }
    expect(write.profiles[0].check).toMatchObject({ ok: true, latencyMs: 120 })
  })

  it('shows the model reply in the successful test details', async () => {
    const detail = [
      'Elapsed: 1240ms',
      'Model: deepseek-v4-flash',
      'Sent: system="Reply with OK only. Do not output anything else." user="Connection test"',
      'Reply: OK',
    ].join('\n')
    coreMocks.invoke.mockImplementation(async (command: string) => command === 'list_remote_models'
      ? catalog
      : { ok: true, message: '', elapsed_ms: 120, detail })
    const dialog = await openEditor()

    fireEvent.click(within(dialog).getByRole('button', { name: t('ai.testConnection') }))
    const chip = await within(dialog).findByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })
    fireEvent.click(chip)
    const details = await screen.findByRole('dialog', { name: t('ai.checkDetails', { latency: '120ms' }) })

    expect(details.textContent).toContain(t('ai.detail.reply', { value: 'OK' }))
  })

  it('a failed test also enables Save and persists the failed verdict', async () => {
    coreMocks.invoke.mockImplementation(async (command: string) => command === 'list_remote_models'
      ? catalog
      : { ok: false, message: 'sayit_error:connect_failed:boom', elapsed_ms: 0, detail: '' })
    const dialog = await openEditor()

    fireEvent.click(within(dialog).getByRole('button', { name: t('ai.testConnection') }))
    expect(await within(dialog).findByText(t('ai.msg.modelFailed', {
      model: saved.model,
      message: t('err.connectFailed'),
    }))).toBeTruthy()
    expect(saveButton().disabled).toBe(false)

    fireEvent.click(saveButton())
    await waitFor(() => expect(profileStoreMocks.saveAiProfiles).toHaveBeenCalledTimes(1))
    const write = profileStoreMocks.saveAiProfiles.mock.calls[0][0] as { profiles: AiProfile[] }
    expect(write.profiles[0].check).toMatchObject({ ok: false, code: 'connect_failed' })
  })

  it('editing a field after a test invalidates the verdict and the Save incentive it created', async () => {
    const dialog = await openEditor()
    const urlInput = within(dialog).getByLabelText(t('ai.apiUrl'))

    fireEvent.click(within(dialog).getByRole('button', { name: t('ai.testConnection') }))
    await within(dialog).findByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })

    fireEvent.change(urlInput, { target: { value: 'https://example.test/v1' } })
    fireEvent.change(urlInput, { target: { value: saved.apiUrl } })

    // Returned to the same value and the old verdict was cleared: nothing is left to save.
    expect(saveButton().disabled).toBe(true)
    expect(within(dialog).queryByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })).toBeNull()
  })

  it('keeps the verdict when the input change saves the same trimmed model', async () => {
    const dialog = await openEditor()
    const modelInput = within(dialog).getByLabelText(t('ai.model'))

    fireEvent.click(within(dialog).getByRole('button', { name: t('ai.testConnection') }))
    await within(dialog).findByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })

    fireEvent.change(modelInput, { target: { value: `${saved.model} ` } })

    // Trailing whitespace does not change the model a save would write, so the test still applies.
    expect(within(dialog).getByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })).toBeTruthy()
    expect(saveButton().disabled).toBe(false)
  })

  it('keeps the verdict when typed text becomes the same chip', async () => {
    const dialog = await openNewService()
    fireEvent.change(within(dialog).getByLabelText('API Key'), { target: { value: 'sk-test' } })
    const modelInput = within(dialog).getByLabelText(t('ai.model'))

    fireEvent.change(modelInput, { target: { value: 'deepseek-chat' } })
    fireEvent.click(within(dialog).getByRole('button', { name: t('ai.testConnection') }))
    await within(dialog).findByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })

    fireEvent.keyDown(modelInput, { key: ',' })
    expect(within(dialog).getByRole('button', { name: 'Remove deepseek-chat' })).toBeTruthy()

    // The typed name already counted as a model; the chip stores the same list, so the verdict stays.
    expect(within(dialog).getByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })).toBeTruthy()
    expect(saveButton().disabled).toBe(false)
  })

  it('does not carry a stored verdict to a changed configuration', async () => {
    profileStoreMocks.loadAiProfiles.mockResolvedValue({
      profiles: [{ ...saved, check: { ok: true, at: Date.now(), latencyMs: 90 } }],
      activeId: saved.id,
    })
    const dialog = await openEditor()
    const urlInput = within(dialog).getByLabelText(t('ai.apiUrl'))

    fireEvent.change(urlInput, { target: { value: 'https://example.test/v1' } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(profileStoreMocks.saveAiProfiles).toHaveBeenCalledTimes(1))

    const write = profileStoreMocks.saveAiProfiles.mock.calls[0][0] as { profiles: AiProfile[] }
    expect(write.profiles[0].apiUrl).toBe('https://example.test/v1')
    expect(write.profiles[0].check).toBeUndefined()
  })

  it('drops the verdict when the provider changes', async () => {
    const dialog = await openEditor()
    const chip = () => within(dialog).queryByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })

    fireEvent.click(within(dialog).getByRole('button', { name: t('ai.testConnection') }))
    await within(dialog).findByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })

    fireEvent.click(within(dialog).getByRole('button', { name: 'DeepSeek' }))
    fireEvent.click(screen.getByRole('button', { name: 'Groq' }))

    expect(chip()).toBeNull()
    fireEvent.click(saveButton())
    await waitFor(() => expect(profileStoreMocks.saveAiProfiles).toHaveBeenCalledTimes(1))

    const write = profileStoreMocks.saveAiProfiles.mock.calls[0][0] as { profiles: AiProfile[] }
    expect(write.profiles[0].provider).toBe('groq')
    expect(write.profiles[0].check).toBeUndefined()
  })

  it('drops the verdict when the API key changes', async () => {
    const dialog = await openEditor()
    const chip = () => within(dialog).queryByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })

    fireEvent.click(within(dialog).getByRole('button', { name: t('ai.testConnection') }))
    await within(dialog).findByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })

    fireEvent.change(within(dialog).getByLabelText('API Key'), { target: { value: 'sk-rotated' } })

    expect(chip()).toBeNull()
    fireEvent.click(saveButton())
    await waitFor(() => expect(profileStoreMocks.saveAiProfiles).toHaveBeenCalledTimes(1))

    const write = profileStoreMocks.saveAiProfiles.mock.calls[0][0] as { profiles: AiProfile[] }
    expect(write.profiles[0].apiKey).toBe('sk-rotated')
    expect(write.profiles[0].check).toBeUndefined()
  })

  it('ignores a verdict that arrives after the configuration changed', async () => {
    const pending = deferred<unknown>()
    coreMocks.invoke.mockImplementation((command: string) => {
      if (command === 'list_remote_models') return Promise.resolve(catalog)
      if (command === 'test_ai_connection') return pending.promise
      return Promise.resolve({ ok: true, message: '', elapsed_ms: 120, detail: '' })
    })
    const dialog = await openEditor()
    const urlInput = within(dialog).getByLabelText(t('ai.apiUrl'))

    fireEvent.click(within(dialog).getByRole('button', { name: t('ai.testConnection') }))
    fireEvent.change(urlInput, { target: { value: 'https://example.test/v1' } })
    // A stale success leaves no trace once its signature stops matching; a stale failure would
    // still surface as an editor notice, so it is the answer that pins the guard.
    pending.resolve({ ok: false, message: 'sayit_error:connect_failed:boom', elapsed_ms: 0, detail: '' })

    await waitFor(() => expect(within(dialog).getByRole('button', { name: t('ai.testConnection') })).toBeTruthy())
    expect(within(dialog).queryByText(t('ai.msg.modelFailed', {
      model: saved.model,
      message: t('err.connectFailed'),
    }))).toBeNull()

    fireEvent.click(saveButton())
    await waitFor(() => expect(profileStoreMocks.saveAiProfiles).toHaveBeenCalledTimes(1))

    const write = profileStoreMocks.saveAiProfiles.mock.calls[0][0] as { profiles: AiProfile[] }
    expect(write.profiles[0].apiUrl).toBe('https://example.test/v1')
    expect(write.profiles[0].check).toBeUndefined()
  })

  it('persists the verdict only for the model that the test checked', async () => {
    const dialog = await openNewService()
    fireEvent.change(within(dialog).getByLabelText('API Key'), { target: { value: 'sk-test' } })
    const modelInput = within(dialog).getByLabelText(t('ai.model'))

    fireEvent.change(modelInput, { target: { value: 'model-a' } })
    fireEvent.keyDown(modelInput, { key: ',' })
    fireEvent.change(modelInput, { target: { value: 'model-b' } })
    fireEvent.keyDown(modelInput, { key: ',' })
    expect(within(dialog).getByRole('button', { name: 'Remove model-b' })).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: t('ai.testConnection') }))
    await within(dialog).findByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })
    fireEvent.click(within(dialog).getByRole('button', { name: t('ai.saveCount', { count: 2 }) }))
    await waitFor(() => expect(profileStoreMocks.saveAiProfiles).toHaveBeenCalledTimes(1))

    const write = profileStoreMocks.saveAiProfiles.mock.calls[0][0] as { profiles: AiProfile[] }
    const created = write.profiles.filter((p) => p.model === 'model-a' || p.model === 'model-b')
    expect(created.find((p) => p.model === 'model-a')?.check).toMatchObject({ ok: true, latencyMs: 120 })
    expect(created.find((p) => p.model === 'model-b')?.check).toBeUndefined()
  })
})

describe('AIProviderSection model catalog is a background concern', () => {
  it('does not block closing, testing, or saving while the catalog request is still pending', async () => {
    const pending = deferred<unknown>()
    coreMocks.invoke.mockImplementation((command: string) => {
      if (command === 'list_remote_models') return pending.promise
      return Promise.resolve({ ok: true, message: '', elapsed_ms: 120, detail: '' })
    })

    const dialog = await openEditor()
    fireEvent.click(within(dialog).getByRole('button', { name: t('common.cancel') }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    const reopened = await openEditor()
    fireEvent.click(within(reopened).getByRole('button', { name: t('ai.testConnection') }))
    expect(await within(reopened).findByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })).toBeTruthy()

    const modelInput = within(reopened).getByLabelText(t('ai.model'))
    fireEvent.change(modelInput, { target: { value: 'deepseek-chat' } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(profileStoreMocks.saveAiProfiles).toHaveBeenCalledTimes(1))
  })

  it('keeps a validation warning when a background catalog request fails', async () => {
    const pending = deferred<unknown>()
    coreMocks.invoke.mockImplementation((command: string) => command === 'list_remote_models'
      ? pending.promise
      : Promise.resolve({ ok: true, message: '', elapsed_ms: 120, detail: '' }))
    const dialog = await openEditor()
    const urlInput = within(dialog).getByLabelText(t('ai.apiUrl'))

    fireEvent.change(urlInput, { target: { value: '' } })
    fireEvent.click(within(dialog).getByRole('button', { name: t('ai.testConnection') }))
    const warning = await within(dialog).findByText(t('ai.err.apiUrlEmpty'))
    expect(warning).toBeTruthy()

    pending.resolve({ ok: false, message: 'boom', models: [] })
    await new Promise((resolve) => { window.setTimeout(resolve, 20) })

    // The request belonged to the old endpoint and is discarded; the warning is untouched.
    expect(within(dialog).getByText(t('ai.err.apiUrlEmpty'))).toBeTruthy()
    expect(within(dialog).queryByText(t('ai.modelsUnavailable'))).toBeNull()
  })
})
