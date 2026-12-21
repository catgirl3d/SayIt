// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import { getDefault } from '@/services/defaults'
import { setAiEnabled } from '@/stores/aiEnabled'
import { noteServerLlm, resetServerAiNoticeState } from '@/services/transcription/serverAiNotice'
import AIProviderSection from '../AIProviderSection'
import { resetModelCatalogCache } from '../useRemoteModelCatalog'
import {
  blankProfile,
  CHECK_FRESH_MS,
  formatLatency,
  gradeLatency,
  type AiProfile,
} from '@/services/settings/aiProviderCatalog'

const storeMocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  setSettings: vi.fn(),
}))

const profileStoreMocks = vi.hoisted(() => ({
  loadAiProfiles: vi.fn(),
  saveAiProfiles: vi.fn(),
}))

const coreMocks = vi.hoisted(() => ({ invoke: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => ({ invoke: coreMocks.invoke }))
// Answer connection tests with a realistic unsuccessful verdict: the component reads
// result.ok, so a bare `undefined` would only fail with a TypeError inside the catch
// path. Other commands (for example the tray toggle) chain .catch on the result and
// therefore keep receiving `undefined`.
coreMocks.invoke.mockImplementation(async (command: string) =>
  command === 'test_ai_connection' ? { ok: false, message: '', elapsed_ms: 0 } : undefined,
)

vi.mock('@/services/store', () => ({
  getSetting: storeMocks.getSetting,
  getSettingOrDefault: (key: string, fallback?: unknown) =>
    Promise.resolve()
      .then(() => storeMocks.getSetting(key, fallback))
      .catch(() => getDefault(key, fallback)),
  setSetting: storeMocks.setSetting,
  setSettings: storeMocks.setSettings,
}))

vi.mock('@/services/settings/aiProfileStore', () => ({
  loadAiProfiles: profileStoreMocks.loadAiProfiles,
  saveAiProfiles: profileStoreMocks.saveAiProfiles,
}))

const profile = {
  ...blankProfile('deepseek'),
  id: 'p-test',
  model: 'deepseek-v4-flash',
  apiKey: 'sk-test',
}

const saveFailure = new Error('disk full')
const activationFailureText = t('ai.msg.activationFailed', { message: t('err.connectFailed') })
const deleteFailureText = t('ai.msg.deleteFailed', { message: t('err.connectFailed') })

const groqProfile = (over: Partial<AiProfile> = {}): AiProfile => ({
  ...blankProfile('groq'),
  id: 'p-groq',
  model: 'openai/gpt-oss-120b',
  apiKey: 'gsk-test',
  reasoningEffort: 'low',
  ...over,
})

function setupGroqChecks(): void {
  storeMocks.getSetting.mockReset()
  storeMocks.setSetting.mockReset()
  profileStoreMocks.loadAiProfiles.mockReset()
  profileStoreMocks.saveAiProfiles.mockReset()
  coreMocks.invoke.mockReset()
  storeMocks.getSetting.mockImplementation(async (key: string) =>
    key === 'workMode' ? 'local' : 'managed',
  )
  profileStoreMocks.saveAiProfiles.mockResolvedValue(undefined)
  coreMocks.invoke.mockImplementation(async (command: string) => command === 'test_ai_connection'
    ? { ok: true, message: '', elapsed_ms: 120 }
    : undefined)
}

async function openEdit(profile: AiProfile): Promise<HTMLElement> {
  profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [profile], activeId: profile.id })
  render(<AIProviderSection />)
  fireEvent.click(await screen.findByLabelText(t('ai.editAria', { title: profile.model })))
  return screen.findByRole('dialog', { name: t('ai.editorEdit') })
}

beforeEach(() => {
  resetModelCatalogCache()
  resetServerAiNoticeState()
})

describe('AIProviderSection persistence failures', () => {
  beforeEach(() => {
    storeMocks.getSetting.mockReset()
    storeMocks.setSetting.mockReset()
    profileStoreMocks.loadAiProfiles.mockReset()
    profileStoreMocks.saveAiProfiles.mockReset()
    storeMocks.getSetting.mockImplementation(async (key: string) => key === 'workMode' ? 'local' : 'managed')
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [profile], activeId: '' })
  })

  it('activates the clicked profile after a successful save', async () => {
    profileStoreMocks.saveAiProfiles.mockResolvedValue(undefined)
    render(<AIProviderSection />)

    const radio = await screen.findByRole('radio')
    expect(radio.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(radio)

    await waitFor(() => expect(screen.getByRole('radio').getAttribute('aria-checked')).toBe('true'))
    expect(profileStoreMocks.saveAiProfiles).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(activationFailureText)).toBeNull()
  })

  it('shows an error notice when activating the profile fails to save', async () => {
    profileStoreMocks.saveAiProfiles.mockRejectedValue(saveFailure)
    render(<AIProviderSection />)

    fireEvent.click(await screen.findByRole('radio'))

    expect(await screen.findByText(activationFailureText)).toBeTruthy()
    expect(screen.getByText('disk full')).toBeTruthy()
    expect(screen.getByRole('radio').getAttribute('aria-checked')).toBe('false')
  })

  it('re-reads the stored profiles when a save fails so the view matches storage', async () => {
    profileStoreMocks.saveAiProfiles.mockRejectedValue(saveFailure)
    profileStoreMocks.loadAiProfiles.mockReset()
    profileStoreMocks.loadAiProfiles
      .mockResolvedValueOnce({ profiles: [profile], activeId: '' })
      .mockResolvedValueOnce({ profiles: [profile], activeId: profile.id })
    render(<AIProviderSection />)

    fireEvent.click(await screen.findByRole('radio'))

    expect(await screen.findByText(activationFailureText)).toBeTruthy()
    await waitFor(() => expect(screen.getByRole('radio').getAttribute('aria-checked')).toBe('true'))
  })

  it('shows an error notice when deleting the profile fails to save', async () => {
    profileStoreMocks.saveAiProfiles.mockRejectedValue(saveFailure)
    render(<AIProviderSection />)

    fireEvent.click(await screen.findByLabelText(t('ai.deleteAria', { title: 'deepseek-v4-flash' })))
    fireEvent.click(await screen.findByRole('button', { name: t('common.delete') }))

    expect(await screen.findByText(deleteFailureText)).toBeTruthy()
    expect(screen.getByRole('radio')).toBeTruthy()
  })

  it('reconciles to the stored list when a committed deletion loses its acknowledgement', async () => {
    profileStoreMocks.saveAiProfiles.mockRejectedValue(saveFailure)
    profileStoreMocks.loadAiProfiles.mockReset()
    profileStoreMocks.loadAiProfiles
      .mockResolvedValueOnce({ profiles: [profile], activeId: '' })
      .mockResolvedValueOnce({ profiles: [], activeId: '' })
    render(<AIProviderSection />)

    fireEvent.click(await screen.findByLabelText(t('ai.deleteAria', { title: 'deepseek-v4-flash' })))
    fireEvent.click(await screen.findByRole('button', { name: t('common.delete') }))

    // The database may commit before IPC reports an error. Show the saved list,
    // without claiming that the rejected call preserved the card.
    expect(await screen.findByText(deleteFailureText)).toBeTruthy()
    expect(screen.queryByRole('radio')).toBeNull()
  })

  it('leaves the testing state when the test verdict cannot be saved', async () => {
    profileStoreMocks.saveAiProfiles.mockRejectedValue(saveFailure)
    render(<AIProviderSection />)

    const testAria = t('ai.testAria', { title: 'deepseek-v4-flash' })
    fireEvent.click(await screen.findByLabelText(testAria))

    expect(await screen.findByText(t('ai.err.saveFailed'))).toBeTruthy()
    // A stuck checking state keeps the whole page busy: the card must not spin forever.
    await waitFor(() => {
      const button = screen.getByLabelText(testAria) as HTMLButtonElement
      expect(button.disabled).toBe(false)
      expect(button.querySelector('svg')?.getAttribute('class') ?? '').not.toContain('animate-spin')
    })
  })
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

describe('AIProviderSection deletion with the real profile store', () => {
  const settings = new Map<string, unknown>()
  const first = { ...profile, id: 'p-first', model: 'first-model' }
  const third = { ...profile, id: 'p-third', model: 'third-model' }

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@/services/settings/aiProfileStore')>('@/services/settings/aiProfileStore')
    profileStoreMocks.loadAiProfiles.mockReset().mockImplementation(actual.loadAiProfiles)
    profileStoreMocks.saveAiProfiles.mockReset().mockImplementation(actual.saveAiProfiles)
    settings.clear()
    settings.set('workMode', 'local')
    settings.set('cloudAi.profilesMigrated', true)
    settings.set('cloudAi.profiles', [first, profile, third])
    settings.set('cloudAi.activeProfileId', first.id)
    storeMocks.getSetting.mockReset().mockImplementation(async (key: string, fallback: unknown) => settings.get(key) ?? getDefault(key, fallback))
    storeMocks.setSetting.mockReset().mockImplementation(async (key: string, value: unknown) => {
      settings.set(key, structuredClone(value))
    })
    storeMocks.setSettings.mockReset().mockImplementation(async (values: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(values)) settings.set(key, structuredClone(value))
    })
  })

  async function deleteProfile() {
    fireEvent.click(await screen.findByLabelText(t('ai.deleteAria', { title: profile.model })))
    fireEvent.click(await screen.findByRole('button', { name: t('common.delete') }))
  }

  it('blocks activation during deletion and never restores the deleted profile on a later activation', async () => {
    render(<AIProviderSection />)
    await screen.findByRole('radio', { name: /third-model/ })
    const gate = deferred()
    const writing = deferred()
    const holdWrite = async () => { writing.resolve(); await gate.promise }
    const commit = storeMocks.setSettings.getMockImplementation()!
    storeMocks.setSettings.mockImplementationOnce(async (values: Record<string, unknown>) => {
      await holdWrite()
      await commit(values)
    })
    try {
      await deleteProfile()
      const radio = screen.getByRole('radio', { name: /third-model/ }) as HTMLButtonElement
      expect(radio.disabled).toBe(true)
      await writing.promise
      fireEvent.click(radio)
      expect((screen.getByRole('button', { name: t('ai.testAll') }) as HTMLButtonElement).disabled).toBe(true)
    } finally {
      await act(async () => {
        gate.resolve()
        await profileStoreMocks.loadAiProfiles()
      })
    }
    await waitFor(() => expect(screen.queryByRole('radio', { name: /deepseek-v4-flash/ })).toBeNull())
    await waitFor(() => expect((screen.getByRole('radio', { name: /third-model/ }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('radio', { name: /third-model/ }))
    await waitFor(() => expect(screen.getByRole('radio', { name: /third-model/ }).getAttribute('aria-checked')).toBe('true'))
    expect((settings.get('cloudAi.profiles') as AiProfile[]).map((item) => item.id)).toEqual([first.id, third.id])
    expect(settings.get('cloudAi.activeProfileId')).toBe(third.id)
    expect(settings.get('cloudAi.model')).toBe('third-model')
  })

  it('keeps deletion busy through error reconciliation and allows retry after reconciliation finishes', async () => {
    render(<AIProviderSection />)
    await screen.findByRole('radio', { name: /third-model/ })
    const gate = deferred()
    const rereading = deferred()
    const read = storeMocks.getSetting.getMockImplementation()!
    storeMocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'cloudAi.profiles') {
        rereading.resolve()
        await gate.promise
      }
      return read(key, fallback)
    })
    storeMocks.setSettings.mockRejectedValueOnce(saveFailure)
    try {
      await deleteProfile()
      await rereading.promise
      expect((screen.getByRole('radio', { name: /third-model/ }) as HTMLButtonElement).disabled).toBe(true)
      expect((screen.getByLabelText(t('ai.deleteAria', { title: profile.model })) as HTMLButtonElement).disabled).toBe(true)
    } finally {
      await act(async () => {
        gate.resolve()
        await profileStoreMocks.loadAiProfiles()
      })
    }
    expect(await screen.findByText(deleteFailureText)).toBeTruthy()
    await waitFor(() => expect((screen.getByRole('radio', { name: /third-model/ }) as HTMLButtonElement).disabled).toBe(false))
    await deleteProfile()
    await waitFor(() => expect(screen.queryByRole('radio', { name: /deepseek-v4-flash/ })).toBeNull())
    expect((settings.get('cloudAi.profiles') as AiProfile[]).map((item) => item.id)).toEqual([first.id, third.id])
  })

  it('deleting the last profile clears the active selection and every runtime field', async () => {
    settings.set('cloudAi.profiles', [profile])
    settings.set('cloudAi.activeProfileId', profile.id)
    render(<AIProviderSection />)
    await deleteProfile()
    await waitFor(() => expect(screen.queryByRole('radio')).toBeNull())
    expect(settings.get('cloudAi.profiles')).toEqual([])
    for (const key of ['activeProfileId', 'provider', 'apiUrl', 'apiKey', 'model', 'reasoningEffort', 'serviceTier']) {
      expect(settings.get(`cloudAi.${key}`)).toBe('')
    }
  })
})

describe('AIProviderSection usage status', () => {
  const renderWithSettings = async (mode: string, source: string) => {
    storeMocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'workMode') return mode
      if (key === 'server.aiSource') return source
      return getDefault(key, fallback)
    })
    render(<AIProviderSection />)
    await screen.findByRole('radio')
  }

  beforeEach(async () => {
    storeMocks.getSetting.mockReset()
    storeMocks.setSetting.mockReset()
    profileStoreMocks.loadAiProfiles.mockReset()
    profileStoreMocks.saveAiProfiles.mockReset()
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [profile], activeId: '' })
    await setAiEnabled(false)
  })

  afterEach(async () => {
    await setAiEnabled(false)
  })

  it('explains that AI processing is off without blocking edits or tests', async () => {
    await renderWithSettings('server', 'managed')

    expect(await screen.findByText(t('ai.inactiveAiOff'))).toBeTruthy()
    expect((screen.getByRole('radio') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByRole('radio').closest('.group')?.className).toContain('opacity-60')
    expect((screen.getByRole('button', { name: /^new$/i }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('explains a server without AI processing in the switch description and status', async () => {
    await setAiEnabled(true)
    noteServerLlm(false)
    await renderWithSettings('server', 'managed')

    expect(await screen.findByText(t('ai.serverSource.descManagedNoAi'))).toBeTruthy()
    expect(await screen.findByText(t('ai.inactiveServerNoAi'))).toBeTruthy()
    expect(screen.queryByText(t('ai.serverSource.descManaged'))).toBeNull()
    expect(screen.queryByText(t('ai.inactiveServerManaged'))).toBeNull()

    act(() => {
      noteServerLlm(true)
    })
    await waitFor(() => expect(screen.getByText(t('ai.serverSource.descManaged'))).toBeTruthy())
    expect(screen.getByText(t('ai.inactiveServerManaged'))).toBeTruthy()
    expect(screen.queryByText(t('ai.serverSource.descManagedNoAi'))).toBeNull()
    expect(screen.queryByText(t('ai.inactiveServerNoAi'))).toBeNull()
  })

  it.each([
    { name: 'the server reports AI processing', llm: true },
    { name: 'the server capability is unknown', llm: null },
  ])('keeps the server-managed texts when $name', async ({ llm }) => {
    await setAiEnabled(true)
    noteServerLlm(llm)
    await renderWithSettings('server', 'managed')

    expect(await screen.findByText(t('ai.serverSource.descManaged'))).toBeTruthy()
    expect(await screen.findByText(t('ai.inactiveServerManaged'))).toBeTruthy()
    expect(screen.queryByText(t('ai.inactiveAiOff'))).toBeNull()
    expect(screen.queryByText(t('ai.serverSource.descManagedNoAi'))).toBeNull()
    expect(screen.queryByText(t('ai.inactiveServerNoAi'))).toBeNull()
  })

  it('keeps the custom-source description when the server has no AI processing', async () => {
    await setAiEnabled(true)
    noteServerLlm(false)
    await renderWithSettings('server', 'custom')

    const sourceSwitch = await screen.findByRole('switch', { name: t('ai.serverSource.title') })
    expect(sourceSwitch.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByText(t('ai.serverSource.descCustom'))).toBeTruthy()
    expect(screen.queryByText(t('ai.serverSource.descManagedNoAi'))).toBeNull()
    expect(screen.queryByText(t('ai.inactiveServerNoAi'))).toBeNull()
  })

  it('keeps AI off ahead of a server without AI processing', async () => {
    await setAiEnabled(false)
    noteServerLlm(false)
    await renderWithSettings('server', 'managed')

    expect(await screen.findByText(t('ai.inactiveAiOff'))).toBeTruthy()
    expect(screen.queryByText(t('ai.inactiveServerNoAi'))).toBeNull()
  })

  it('shows no status when saved services are used for dictation', async () => {
    await setAiEnabled(true)
    await renderWithSettings('server', 'custom')

    // The profile radio can load before the server source does. Wait for the source switch,
    // otherwise the negative assertion below would pass while the source is still unknown.
    const sourceSwitch = await screen.findByRole('switch', { name: t('ai.serverSource.title') })
    expect(sourceSwitch.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('radio').closest('.group')?.className).not.toContain('opacity-60')
    await waitFor(() => expect(screen.queryByText(t('ai.inactiveServerManaged'))).toBeNull())
    expect(screen.queryByText(t('ai.inactiveAiOff'))).toBeNull()
  })

  it('hides the status when there are no saved services left', async () => {
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [], activeId: '' })
    storeMocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'workMode') return 'cloud_api'
      if (key === 'server.aiSource') return 'managed'
      return getDefault(key, fallback)
    })
    render(<AIProviderSection />)

    expect(await screen.findByText(t('ai.empty'))).toBeTruthy()
    expect(screen.queryByText(t('ai.inactiveAiOff'))).toBeNull()
    expect(screen.queryByText(t('ai.inactiveServerManaged'))).toBeNull()
  })
})

describe('AIProviderSection batch test summary', () => {
  const okProfile: AiProfile = {
    ...blankProfile('deepseek'),
    id: 'p-batch-ok',
    model: 'batch-model-ok',
    apiKey: 'sk-ok',
  }
  const failProfile: AiProfile = {
    ...blankProfile('deepseek'),
    id: 'p-batch-fail',
    model: 'batch-model-fail',
    apiKey: 'sk-fail',
  }
  const skippedProfile: AiProfile = {
    ...blankProfile('deepseek'),
    id: 'p-batch-skipped',
    model: 'batch-model-skipped',
    apiKey: '',
  }

  beforeEach(() => {
    storeMocks.getSetting.mockReset()
    storeMocks.setSetting.mockReset()
    profileStoreMocks.loadAiProfiles.mockReset()
    profileStoreMocks.saveAiProfiles.mockReset()
    coreMocks.invoke.mockReset()
    storeMocks.getSetting.mockImplementation(async (key: string) => key === 'workMode' ? 'local' : 'managed')
    profileStoreMocks.loadAiProfiles.mockResolvedValue({
      profiles: [okProfile, failProfile, skippedProfile],
      activeId: okProfile.id,
    })
    profileStoreMocks.saveAiProfiles.mockResolvedValue(undefined)
  })

  it('summarizes one working, one failing, and one skipped profile', async () => {
    coreMocks.invoke.mockImplementation(async (command: string, payload: { config: { model: string } }) => {
      if (command !== 'test_ai_connection') return undefined
      if (payload.config.model === okProfile.model) {
        return { ok: true, message: '', elapsed_ms: 120 }
      }
      return { ok: false, message: 'boom', elapsed_ms: 0 }
    })
    render(<AIProviderSection />)

    fireEvent.click(await screen.findByRole('button', { name: t('ai.testAll') }))

    const expectedMessage = t('ai.msg.batchDone', {
      parts: [
        t('ai.msg.batchOk', { count: 1 }),
        t('ai.msg.batchFail', { count: 1 }),
        t('ai.msg.batchSkipped', { count: 1 }),
      ].join(t('asr.listSeparator')),
    })
    const expectedDetail = [
      t('ai.msg.batchLineOk', { model: okProfile.model, latency: formatLatency(120) }),
      t('ai.msg.batchLineFail', { model: failProfile.model, message: t('err.connectFailed') }),
      '',
      t('ai.msg.batchNote'),
    ].join('\n')

    const messageNode = await screen.findByText(expectedMessage)
    expect(messageNode.nextElementSibling?.textContent).toBe(expectedDetail)
    await waitFor(() => expect(coreMocks.invoke).toHaveBeenCalledTimes(2))
    expect(coreMocks.invoke.mock.calls.map(([, payload]) =>
      (payload as { config: { model: string } }).config.model,
    )).toEqual([okProfile.model, failProfile.model])
  })

  it('words an incomplete reply as a check failure in the batch detail', async () => {
    coreMocks.invoke.mockImplementation(async (command: string, payload: { config: { model: string } }) => {
      if (command !== 'test_ai_connection') return undefined
      if (payload.config.model === okProfile.model) {
        return { ok: true, message: '', elapsed_ms: 120 }
      }
      return {
        ok: false,
        message: 'sayit_error:truncated_completion:Connection works, but the model was cut off',
        elapsed_ms: 0,
      }
    })
    render(<AIProviderSection />)

    fireEvent.click(await screen.findByRole('button', { name: t('ai.testAll') }))

    const expectedMessage = t('ai.msg.batchDone', {
      parts: [
        t('ai.msg.batchOk', { count: 1 }),
        t('ai.msg.batchFail', { count: 1 }),
        t('ai.msg.batchSkipped', { count: 1 }),
      ].join(t('asr.listSeparator')),
    })
    const expectedDetail = [
      t('ai.msg.batchLineOk', { model: okProfile.model, latency: formatLatency(120) }),
      t('ai.msg.checkFailed', {
        model: failProfile.model,
        message: t('err.provider.truncatedCompletion'),
      }),
      '',
      t('ai.msg.batchNote'),
    ].join('\n')
    const oldLine = t('ai.msg.batchLineFail', {
      model: failProfile.model,
      message: t('err.provider.truncatedCompletion'),
    })

    const messageNode = await screen.findByText(expectedMessage)
    expect(messageNode.nextElementSibling?.textContent).toBe(expectedDetail)
    expect(messageNode.nextElementSibling?.textContent).not.toContain(oldLine)
    expect(messageNode.closest('[role="status"]')?.className).toContain('bg-warning/5')
  })

  it('summarizes one working profile without the concurrent note', async () => {
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [okProfile], activeId: okProfile.id })
    coreMocks.invoke.mockResolvedValue({ ok: true, message: '', elapsed_ms: 120 })
    render(<AIProviderSection />)

    fireEvent.click(await screen.findByRole('button', { name: t('ai.testAll') }))

    const expectedMessage = t('ai.msg.batchDone', {
      parts: t('ai.msg.batchOk', { count: 1 }),
    })
    const expectedDetail = t('ai.msg.batchLineOk', {
      model: okProfile.model,
      latency: formatLatency(120),
    })

    const messageNode = await screen.findByText(expectedMessage)
    expect(messageNode.nextElementSibling?.textContent).toBe(expectedDetail)
  })

  it('reports a save failure instead of the summary when the batch verdict cannot be stored', async () => {
    let rejectSave!: (reason: unknown) => void
    const savePending = new Promise<void>((_, reject) => { rejectSave = reject })
    profileStoreMocks.saveAiProfiles.mockReturnValue(savePending)
    coreMocks.invoke.mockImplementation(async (command: string) =>
      command === 'test_ai_connection' ? { ok: false, message: '', elapsed_ms: 0 } : undefined,
    )
    render(<AIProviderSection />)

    fireEvent.click(await screen.findByRole('button', { name: t('ai.testAll') }))

    const summaryMessage = t('ai.msg.batchDone', {
      parts: [
        t('ai.msg.batchOk', { count: 0 }),
        t('ai.msg.batchFail', { count: 2 }),
        t('ai.msg.batchSkipped', { count: 1 }),
      ].join(t('asr.listSeparator')),
    })
    // Both verdicts are in and the batch is writing them: the button shows the final
    // progress while the save is still pending.
    await waitFor(() => expect(profileStoreMocks.saveAiProfiles).toHaveBeenCalledTimes(1))
    await screen.findByText(t('ai.testingBatch', { done: 2, total: 2 }))
    expect(screen.queryByText(summaryMessage)).toBeNull()

    await act(async () => { rejectSave(saveFailure) })

    // The error is posted only after the runner has collected both verdicts and its
    // commit has failed, so finding it proves the run finished.
    expect(await screen.findByText(t('ai.err.saveFailed'))).toBeTruthy()
    expect(screen.queryByText(summaryMessage)).toBeNull()
    expect(coreMocks.invoke.mock.calls.filter(([command]) => command === 'test_ai_connection')).toHaveLength(2)
  })
})

describe('AIProviderSection blank keyless model labels', () => {
  const blankOllama = (id: string, apiUrl = 'http://127.0.0.1:11434'): AiProfile => ({
    ...blankProfile('ollama'),
    id,
    apiUrl,
  })

  async function openSavedCheck(profile: AiProfile): Promise<void> {
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [profile], activeId: profile.id })
    render(<AIProviderSection />)
    fireEvent.click(await screen.findByLabelText(t('ai.testAria', { title: t('aiProvider.noModel') })))
  }

  beforeEach(() => {
    storeMocks.getSetting.mockReset()
    storeMocks.setSetting.mockReset()
    profileStoreMocks.loadAiProfiles.mockReset()
    profileStoreMocks.saveAiProfiles.mockReset()
    coreMocks.invoke.mockReset()
    storeMocks.getSetting.mockImplementation(async (key: string) => key === 'workMode' ? 'local' : 'managed')
    profileStoreMocks.saveAiProfiles.mockResolvedValue(undefined)
  })

  it('shows the default-model label and detail in the saved card success notice', async () => {
    coreMocks.invoke.mockImplementation(async (command: string) => command === 'test_ai_connection'
      ? {
          ok: true,
          message: '',
          elapsed_ms: 120,
          detail: 'Elapsed: 120ms\nModel: qwen2.5:7b\nSent: "test"\nReply: OK',
        }
      : undefined)
    await openSavedCheck(blankOllama('p-blank-ok'))

    const message = await screen.findByText(t('ai.msg.ok', {
      model: t('ai.defaultModel'),
      latency: '120ms',
      grade: t('grade.instant'),
    }))
    const notice = message.closest('[role="status"]') as HTMLElement
    expect(notice.textContent).toContain(t('ai.detail.model', { value: t('ai.defaultModel') }))
    expect(notice.textContent).toContain(t('ai.detail.reply', { value: 'OK' }))
  })

  it.each([
    { ms: 1500, key: 'ai.msg.slow' },
    { ms: 2500, key: 'ai.msg.tooSlow' },
  ] as const)('labels a $ms ms blank-model check as default ($key)', async ({ ms, key }) => {
    coreMocks.invoke.mockImplementation(async (command: string) => command === 'test_ai_connection'
      ? { ok: true, message: '', elapsed_ms: ms, detail: '' }
      : undefined)
    await openSavedCheck(blankOllama('p-blank-slow'))

    await screen.findByText(t(key, {
      model: t('ai.defaultModel'),
      latency: formatLatency(ms),
    }))
  })

  it('treats a whitespace-only saved keyless model as blank', async () => {
    coreMocks.invoke.mockImplementation(async (command: string) => command === 'test_ai_connection'
      ? { ok: true, message: '', elapsed_ms: 120, detail: '' }
      : undefined)
    await openSavedCheck({ ...blankOllama('p-blank-spaces'), model: '   ' })

    await screen.findByText(t('ai.msg.ok', {
      model: t('ai.defaultModel'),
      latency: '120ms',
      grade: t('grade.instant'),
    }))
    const call = coreMocks.invoke.mock.calls.find(([command]) => command === 'test_ai_connection')
    expect((call?.[1] as { config: { model: string } }).config.model).toBe('')
  })

  it('shows the default-model label in a saved card failure notice', async () => {
    coreMocks.invoke.mockImplementation(async (command: string) => command === 'test_ai_connection'
      ? { ok: false, message: 'sayit_error:connect_failed:boom', elapsed_ms: 0, detail: '' }
      : undefined)
    await openSavedCheck(blankOllama('p-blank-fail'))

    await screen.findByText(t('ai.msg.modelFailed', {
      model: t('ai.defaultModel'),
      message: t('err.connectFailed'),
    }))
  })

  it('shows the default-model label in an incomplete-reply warning', async () => {
    coreMocks.invoke.mockImplementation(async (command: string) => command === 'test_ai_connection'
      ? { ok: false, message: 'sayit_error:empty_completion:The provider returned no reply', elapsed_ms: 0, detail: '' }
      : undefined)
    await openSavedCheck(blankOllama('p-blank-empty'))

    const message = await screen.findByText(t('ai.msg.checkFailed', {
      model: t('ai.defaultModel'),
      message: t('err.provider.emptyCompletion'),
    }))
    expect(message.closest('[role="status"]')?.className).toContain('bg-warning/5')
  })

  it('shows the default-model label in every batch row for blank keyless profiles', async () => {
    const okProfile = blankOllama('p-blank-batch-ok', 'http://127.0.0.1:11434/ok')
    const failProfile = blankOllama('p-blank-batch-fail', 'http://127.0.0.1:11434/fail')
    const emptyProfile = blankOllama('p-blank-batch-empty', 'http://127.0.0.1:11434/empty')
    profileStoreMocks.loadAiProfiles.mockResolvedValue({
      profiles: [okProfile, failProfile, emptyProfile],
      activeId: okProfile.id,
    })
    coreMocks.invoke.mockImplementation(async (command: string, payload: { config: { api_url: string } }) => {
      if (command !== 'test_ai_connection') return undefined
      if (payload.config.api_url.endsWith('/ok')) return { ok: true, message: '', elapsed_ms: 120 }
      if (payload.config.api_url.endsWith('/empty')) {
        return { ok: false, message: 'sayit_error:empty_completion:The provider returned no reply', elapsed_ms: 0 }
      }
      return { ok: false, message: 'sayit_error:connect_failed:boom', elapsed_ms: 0 }
    })
    render(<AIProviderSection />)
    await screen.findAllByRole('radio')

    fireEvent.click(screen.getByRole('button', { name: t('ai.testAll') }))

    const expectedMessage = t('ai.msg.batchDone', {
      parts: [
        t('ai.msg.batchOk', { count: 1 }),
        t('ai.msg.batchFail', { count: 2 }),
      ].join(t('asr.listSeparator')),
    })
    const model = t('ai.defaultModel')
    const expectedDetail = [
      t('ai.msg.batchLineOk', { model, latency: '120ms' }),
      t('ai.msg.batchLineFail', { model, message: t('err.connectFailed') }),
      t('ai.msg.checkFailed', { model, message: t('err.provider.emptyCompletion') }),
      '',
      t('ai.msg.batchNote'),
    ].join('\n')
    const messageNode = await screen.findByText(expectedMessage)
    expect(messageNode.nextElementSibling?.textContent).toBe(expectedDetail)
    expect(coreMocks.invoke.mock.calls
      .filter(([command]) => command === 'test_ai_connection')
      .map(([, payload]) => (payload as { config: { model: string } }).config.model))
      .toEqual(['', '', ''])
  })
})

describe('AIProviderSection incomplete-reply and reasoning checks', () => {
  beforeEach(setupGroqChecks)

  it('shows an incomplete-reply editor notice as a warning, not "isn\'t working"', async () => {
    coreMocks.invoke.mockResolvedValue({
      ok: false,
      message: 'sayit_error:truncated_completion:Connection works, but the model was cut off',
      elapsed_ms: 45,
    })
    const profile = groqProfile()
    const dialog = await openEdit(profile)

    fireEvent.click(within(dialog).getByRole('button', { name: t('ai.testConnection') }))

    const expected = t('ai.msg.checkFailed', {
      model: profile.model,
      message: t('err.provider.truncatedCompletion'),
    })
    const message = await within(dialog).findByText(expected)
    const feedback = message.closest('[role="status"]') as HTMLElement | null
    expect(feedback).toBeTruthy()
    expect(feedback?.className).toContain('bg-warning/5')
    expect(within(dialog).queryByText(t('ai.msg.modelFailed', {
      model: profile.model,
      message: t('err.provider.truncatedCompletion'),
    }))).toBeNull()
  })

  it('persists a truncated reply as a warning check instead of a connection failure', async () => {
    coreMocks.invoke.mockResolvedValue({
      ok: false,
      message: 'sayit_error:truncated_completion:Connection works, but the model was cut off',
      elapsed_ms: 45,
    })
    const profile = groqProfile()
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [profile], activeId: profile.id })
    render(<AIProviderSection />)

    fireEvent.click(await screen.findByLabelText(t('ai.testAria', { title: profile.model })))

    const chip = await screen.findByText(t('ai.status.truncated'))
    expect(chip.textContent).toBe(t('ai.status.truncated'))
    expect(chip.className).toContain('bg-warning/10')
    expect(chip.className).toContain('text-warning-strong')
    expect(screen.queryByText(t('ai.status.unavailable'))).toBeNull()
    expect(screen.queryByText(t('err.connectFailed'))).toBeNull()

    fireEvent.mouseEnter(chip.parentElement as HTMLElement)
    const hint = await screen.findByText((content) => content.includes(t('ai.status.verdictTruncated')))
    expect(hint.textContent).toContain(t('ai.status.verdictTruncated'))

    const notice = t('ai.msg.checkFailed', {
      model: profile.model,
      message: t('err.provider.truncatedCompletion'),
    })
    const noticeNode = await screen.findByText(notice)
    expect(noticeNode.closest('[role="status"]')?.className).toContain('bg-warning/5')
    expect(screen.queryByText(t('ai.msg.modelFailed', {
      model: profile.model,
      message: t('err.provider.truncatedCompletion'),
    }))).toBeNull()

    await waitFor(() => expect(profileStoreMocks.saveAiProfiles).toHaveBeenCalledTimes(1))
    const write = profileStoreMocks.saveAiProfiles.mock.calls[0][0] as { profiles: AiProfile[] }
    expect(write.profiles[0].check).toMatchObject({
      ok: false,
      code: 'truncated_completion',
      reason: t('err.provider.truncatedCompletion'),
    })
  })

  it('renders a persisted empty reply as a warning instead of an unavailable card', async () => {
    const profile = groqProfile({
      check: {
        ok: false,
        at: Date.now(),
        code: 'empty_completion',
        reason: t('err.provider.emptyCompletion'),
      },
    })
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [profile], activeId: profile.id })
    render(<AIProviderSection />)

    const chip = await screen.findByText(t('ai.status.empty'))
    expect(chip.textContent).toBe(t('ai.status.empty'))
    expect(chip.className).toContain('bg-warning/10')
    expect(chip.className).toContain('text-warning-strong')
    expect(screen.queryByText(t('ai.status.unavailable'))).toBeNull()

    fireEvent.mouseEnter(chip.parentElement as HTMLElement)
    const hint = await screen.findByText((content) => content.includes(t('ai.status.verdictEmpty')))
    expect(hint.textContent).toContain(t('ai.status.verdictEmpty'))
  })
})

describe('AIProviderSection reasoning level rejection', () => {
  beforeEach(setupGroqChecks)

  it('shows a rejected reasoning level as a red configuration error, not "isn\'t working"', async () => {
    coreMocks.invoke.mockResolvedValue({
      ok: false,
      message: 'sayit_error:connect_failed:API returned error 400 [http=400]: reasoning_effort must be one of low, medium, or high',
      elapsed_ms: 0,
    })
    const profile = groqProfile()
    const dialog = await openEdit(profile)

    fireEvent.click(within(dialog).getByRole('button', { name: t('ai.testConnection') }))

    const expected = t('err.provider.reasoningEffortInvalid', {
      levels: 'low, medium, high',
    })
    const message = await within(dialog).findByText(expected)
    const feedback = message.closest('[role="alert"]') as HTMLElement | null
    expect(feedback).toBeTruthy()
    expect(feedback?.className).toContain('bg-destructive/5')
    expect(within(dialog).queryByText(t('ai.msg.modelFailed', {
      model: profile.model,
      message: expected,
    }))).toBeNull()
    expect(within(dialog).queryByText(t('err.connectFailed'))).toBeNull()
  })
})

describe('AIProviderSection status chip colors', () => {
  const completeProfile: AiProfile = {
    ...blankProfile('deepseek'),
    id: 'p-status',
    model: 'deepseek-v4-flash',
    apiKey: 'sk-test',
  }

  const staleAt = () => Date.now() - CHECK_FRESH_MS - 60_000

  beforeEach(() => {
    storeMocks.getSetting.mockReset()
    storeMocks.setSetting.mockReset()
    profileStoreMocks.loadAiProfiles.mockReset()
    profileStoreMocks.saveAiProfiles.mockReset()
    coreMocks.invoke.mockReset()
    storeMocks.getSetting.mockImplementation(async (key: string) =>
      key === 'workMode' ? 'local' : 'managed',
    )
    profileStoreMocks.saveAiProfiles.mockResolvedValue(undefined)
  })

  async function renderProfile(profile: AiProfile) {
    profileStoreMocks.loadAiProfiles.mockResolvedValue({ profiles: [profile], activeId: '' })
    render(<AIProviderSection />)
    await screen.findByRole('radio')
  }

  async function expectChip(profile: AiProfile, text: string, classes: string[]) {
    await renderProfile(profile)
    const chip = screen.getByText(text)
    for (const className of classes) expect(chip.className).toContain(className)
  }

  it('shows an untested complete profile as neutral', async () => {
    await expectChip(completeProfile, t('ai.status.untested'), [
      'bg-muted',
      'text-muted-foreground',
    ])
  })

  it('shows an untested incomplete profile as neutral', async () => {
    await expectChip({ ...completeProfile, id: 'p-incomplete', apiKey: '' }, t('ai.status.incomplete'), [
      'bg-muted',
      'text-muted-foreground',
    ])
  })

  it('shows a fresh failure as danger', async () => {
    await expectChip(
      { ...completeProfile, check: { ok: false, at: Date.now(), reason: 'boom' } },
      t('ai.status.unavailable'),
      ['bg-destructive/10', 'text-destructive-strong'],
    )
  })

  it.each(['provider_unreachable', 'provider_bad_key'])(
    'keeps a persisted %s failure red instead of the incomplete-reply warning',
    async (code) => {
      await expectChip(
        { ...completeProfile, check: { ok: false, at: Date.now(), reason: 'boom', code } },
        t('ai.status.unavailable'),
        ['bg-destructive/10', 'text-destructive-strong'],
      )
    },
  )

  it('shows a stale failure as neutral', async () => {
    await expectChip(
      { ...completeProfile, check: { ok: false, at: staleAt(), reason: 'boom' } },
      t('ai.status.unavailable'),
      ['bg-muted', 'text-muted-foreground'],
    )
  })

  it.each(['truncated_completion', 'empty_completion'])(
    'shows a stale %s check as neutral, not warning',
    async (code) => {
      await expectChip(
        { ...completeProfile, check: { ok: false, at: staleAt(), reason: 'stale', code } },
        t(code === 'truncated_completion' ? 'ai.status.truncated' : 'ai.status.empty'),
        ['bg-muted', 'text-muted-foreground'],
      )
    },
  )

  it('shows a fresh successful check without latency as success', async () => {
    await expectChip(
      { ...completeProfile, check: { ok: true, at: Date.now() } },
      t('ai.status.available'),
      ['bg-success/10', 'text-success-strong'],
    )
  })

  it('shows a fresh ok latency as success', async () => {
    const ms = 100
    expect(gradeLatency(ms).tone).toBe('ok')
    await expectChip(
      { ...completeProfile, check: { ok: true, at: Date.now(), latencyMs: ms } },
      formatLatency(ms),
      ['bg-success/10', 'text-success-strong'],
    )
  })

  it('shows a fresh warn latency as warning', async () => {
    const ms = 1500
    expect(gradeLatency(ms).tone).toBe('warn')
    await expectChip(
      { ...completeProfile, check: { ok: true, at: Date.now(), latencyMs: ms } },
      formatLatency(ms),
      ['bg-warning/10', 'text-warning-strong'],
    )
  })

  it('shows a fresh bad latency as danger', async () => {
    const ms = 2500
    expect(gradeLatency(ms).tone).toBe('bad')
    await expectChip(
      { ...completeProfile, check: { ok: true, at: Date.now(), latencyMs: ms } },
      formatLatency(ms),
      ['bg-destructive/10', 'text-destructive-strong'],
    )
  })

  it('shows a stale latency as neutral', async () => {
    const ms = 100
    await expectChip(
      { ...completeProfile, check: { ok: true, at: staleAt(), latencyMs: ms } },
      formatLatency(ms),
      ['bg-muted', 'text-muted-foreground'],
    )
  })

  it('shows a running check as warning', async () => {
    let resolveTest!: (value: unknown) => void
    coreMocks.invoke.mockImplementation((command: string) => command === 'test_ai_connection'
      ? new Promise((resolve) => { resolveTest = resolve })
      : Promise.resolve(undefined))

    await renderProfile(completeProfile)
    fireEvent.click(screen.getByLabelText(t('ai.testAria', { title: completeProfile.model })))

    const chip = await screen.findByText(t('ai.status.testing'))
    expect(chip.className).toContain('bg-warning/10')
    expect(chip.className).toContain('text-warning-strong')

    await act(async () => {
      resolveTest({ ok: true, message: '', elapsed_ms: 120 })
    })
    await waitFor(() => expect(screen.queryByText(t('ai.status.testing'))).toBeNull())
  })
})
