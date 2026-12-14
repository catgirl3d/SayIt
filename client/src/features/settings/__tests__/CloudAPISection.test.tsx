// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import CloudAPISection from '../CloudAPISection'
import { LANGUAGE_LABELS } from '@/components/SpeechLanguageSelect'
import { emptyAsrProfile, findAsrProvider, gradeAsrLatency } from '@/services/settings/asrProviderCatalog'
import { CHECK_FRESH_MS, formatLatency } from '@/services/settings/aiProviderCatalog'

const storeMocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
}))

const profileStoreMocks = vi.hoisted(() => ({
  loadAsrProfiles: vi.fn(),
  saveAsrProfiles: vi.fn(),
  saveAsrProfileChecks: vi.fn(),
}))

const coreMocks = vi.hoisted(() => ({ invoke: vi.fn() }))
const testAudioMocks = vi.hoisted(() => ({ prepareTestPcm: vi.fn() }))
const diagnosticsMocks = vi.hoisted(() => ({ testAsrConnection: vi.fn() }))
const asrModelMocks = vi.hoisted(() => ({ getCloudAsrSupportedLanguages: vi.fn() }))

vi.mock('@/services/store', () => ({
  getSetting: storeMocks.getSetting,
  setSetting: storeMocks.setSetting,
}))

vi.mock('@/services/settings/asrProfileStore', () => ({
  loadAsrProfiles: profileStoreMocks.loadAsrProfiles,
  saveAsrProfiles: profileStoreMocks.saveAsrProfiles,
  saveAsrProfileChecks: profileStoreMocks.saveAsrProfileChecks,
}))

vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tauri-apps/api/core')>()),
  invoke: coreMocks.invoke,
}))

vi.mock('../testAudio', () => ({
  prepareTestPcm: testAudioMocks.prepareTestPcm,
}))

vi.mock('@/services/diagnostics', () => ({
  testAsrConnection: diagnosticsMocks.testAsrConnection,
}))

vi.mock('@/lib/asrModels', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/asrModels')>()
  asrModelMocks.getCloudAsrSupportedLanguages.mockImplementation(actual.getCloudAsrSupportedLanguages)
  return { ...actual, getCloudAsrSupportedLanguages: asrModelMocks.getCloudAsrSupportedLanguages }
})

const profile = { ...emptyAsrProfile('mimo'), id: 'a-test', apiKey: 'test-key' }
const cardTitle = findAsrProvider('mimo')?.label ?? 'mimo'
const saveFailure = new Error('disk full')
const deleteFailureText = t('asr.msg.deleteFailed', { message: t('err.connectFailed') })
const saveFailureText = t('asr.msg.saveFailed', { message: t('err.connectFailed') })
const checkSaveFailureText = t('asr.msg.testSaveFailed', { message: t('err.connectFailed') })

describe('CloudAPISection language hints', () => {
  const geminiLiveProfile = {
    ...emptyAsrProfile('gemini_live'),
    id: 'gemini-live-language-hint',
    apiKey: 'test-key',
    model: 'gemini-3.5-transcribe-live',
  }

  beforeEach(() => {
    storeMocks.getSetting.mockReset()
    profileStoreMocks.loadAsrProfiles.mockReset()
    storeMocks.getSetting.mockImplementation(async (_key: string, fallback: unknown) => fallback)
    profileStoreMocks.loadAsrProfiles.mockResolvedValue({
      profiles: [geminiLiveProfile],
      activeId: geminiLiveProfile.id,
    })
  })

  it('uses the language-sent hint for Gemini Live', async () => {
    asrModelMocks.getCloudAsrSupportedLanguages.mockImplementationOnce(() => null)
    render(<CloudAPISection speechLanguage="uk" />)

    expect(await screen.findByText(t('asr.lang.hintSent'))).toBeTruthy()
    expect(screen.queryByText(t('asr.lang.autoOnly'))).toBeNull()
  })
})

describe('CloudAPISection persistence failures', () => {
  beforeEach(() => {
    storeMocks.getSetting.mockReset()
    storeMocks.setSetting.mockReset()
    profileStoreMocks.loadAsrProfiles.mockReset()
    profileStoreMocks.saveAsrProfiles.mockReset()
    profileStoreMocks.saveAsrProfileChecks.mockReset()
    coreMocks.invoke.mockReset()
    testAudioMocks.prepareTestPcm.mockReset()
    storeMocks.getSetting.mockImplementation(async (_key: string, fallback: unknown) => fallback)
    profileStoreMocks.loadAsrProfiles.mockResolvedValue({ profiles: [profile], activeId: profile.id })
  })

  it('warns that MiMo supports only Chinese and English when German is selected', async () => {
    render(<CloudAPISection speechLanguage="de" />)

    const supportedOnly = t('asr.lang.supportedOnly', {
      langs: [t(LANGUAGE_LABELS.zh), t(LANGUAGE_LABELS.en)].join(t('common.listSeparator')),
    })
    expect(await screen.findByText(supportedOnly)).toBeTruthy()
  })

  it('keeps the card and reports the failure when deletion cannot be saved', async () => {
    profileStoreMocks.saveAsrProfiles.mockRejectedValue(saveFailure)
    render(<CloudAPISection speechLanguage="zh" />)

    fireEvent.click(await screen.findByLabelText(t('asr.deleteAria', { title: cardTitle })))
    fireEvent.click(await screen.findByRole('button', { name: t('common.delete') }))

    expect(await screen.findByText(deleteFailureText)).toBeTruthy()
    expect(screen.getByText('disk full')).toBeTruthy()
    // The confirmation dialog must not stay open after the failed attempt.
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('radio')).toBeTruthy()
  })

  it('reports a failed save inside the editor and keeps the draft open', async () => {
    profileStoreMocks.saveAsrProfiles.mockRejectedValue(saveFailure)
    render(<CloudAPISection speechLanguage="zh" />)

    fireEvent.click(await screen.findByLabelText(t('asr.editAria', { title: cardTitle })))
    fireEvent.change(await screen.findByLabelText('API Key'), { target: { value: 'another-key' } })
    fireEvent.click(screen.getByRole('button', { name: t('common.save') }))

    expect(await screen.findByText(saveFailureText)).toBeTruthy()
    expect(screen.getByText('disk full')).toBeTruthy()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('reports a save failure, not a missed test, when the verdict cannot be stored', async () => {
    coreMocks.invoke.mockResolvedValue({ text: 'hello world', elapsed_ms: 5 })
    testAudioMocks.prepareTestPcm.mockResolvedValue({ pcmB64: 'AA==', pcmBytes: new Uint8Array(), audioSec: 1 })
    profileStoreMocks.saveAsrProfileChecks.mockRejectedValue(saveFailure)
    render(<CloudAPISection speechLanguage="zh" />)

    const testAria = t('asr.testAria', { title: cardTitle })
    fireEvent.click(await screen.findByLabelText(testAria))

    expect(await screen.findByText(checkSaveFailureText)).toBeTruthy()
    // The recognition did run and was billed; claiming it never ran would invite a second paid run.
    expect(screen.queryByText(t('asr.msg.testCrashed', { label: cardTitle, message: t('err.connectFailed') }))).toBeNull()
    await waitFor(() => {
      expect((screen.getByLabelText(testAria) as HTMLButtonElement).disabled).toBe(false)
    })
  })
})

describe('CloudAPISection batch test summary', () => {
  const audioSec = 1
  const okProfile = { ...emptyAsrProfile('mimo'), id: 'a-batch-ok', apiKey: 'ok-key' }
  const failProfile = { ...emptyAsrProfile('groq_whisper'), id: 'a-batch-fail', apiKey: 'fail-key' }
  const skippedProfile = { ...emptyAsrProfile('deepgram'), id: 'a-batch-skipped' }
  const okLabel = findAsrProvider(okProfile.provider)?.label ?? okProfile.provider
  const failLabel = findAsrProvider(failProfile.provider)?.label ?? failProfile.provider

  beforeEach(() => {
    storeMocks.getSetting.mockReset()
    storeMocks.setSetting.mockReset()
    profileStoreMocks.loadAsrProfiles.mockReset()
    profileStoreMocks.saveAsrProfiles.mockReset()
    profileStoreMocks.saveAsrProfileChecks.mockReset()
    coreMocks.invoke.mockReset()
    testAudioMocks.prepareTestPcm.mockReset()
    storeMocks.getSetting.mockImplementation(async (_key: string, fallback: unknown) => fallback)
    profileStoreMocks.loadAsrProfiles.mockResolvedValue({
      profiles: [okProfile, failProfile, skippedProfile],
      activeId: okProfile.id,
    })
    profileStoreMocks.saveAsrProfileChecks.mockImplementation(async () => ({
      profiles: [okProfile, failProfile, skippedProfile],
      activeId: okProfile.id,
    }))
    testAudioMocks.prepareTestPcm.mockResolvedValue({
      pcmB64: 'AA==',
      pcmBytes: new Uint8Array(),
      audioSec,
    })
    vi.spyOn(performance, 'now').mockReturnValue(1000)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('summarizes one working, one failing, and one skipped profile', async () => {
    coreMocks.invoke.mockImplementation(async (
      command: string,
      payload: { request: { asr_config: { provider: string } } },
    ) => {
      if (command !== 'cloud_transcribe') return undefined
      if (payload.request.asr_config.provider === failProfile.provider) {
        throw new Error('boom')
      }
      return { text: 'hello world', elapsed_ms: 5 }
    })
    render(<CloudAPISection speechLanguage="zh" />)

    fireEvent.click(await screen.findByRole('button', { name: t('asr.testAll') }))

    // Both performance.now() reads are pinned to the same value, so the success line has zero latency.
    const grade = gradeAsrLatency(0, audioSec)
    const expectedMessage = t('asr.msg.batchDone', {
      parts: [
        t('asr.msg.batchOk', { count: 1 }),
        t('asr.msg.batchFail', { count: 1 }),
        t('asr.msg.batchSkipped', { count: 1 }),
      ].join(t('asr.listSeparator')),
    })
    const expectedDetail = [
      t('asr.msg.batchLine', { label: okLabel, latency: formatLatency(0), grade: grade.label }),
      `${failLabel}: ${t('asr.msg.testFailed', { message: t('err.connectFailed') })}`,
      '',
      t('asr.msg.batchNote'),
    ].join('\n')

    const messageNode = await screen.findByText(expectedMessage)
    expect(messageNode.nextElementSibling?.textContent).toBe(expectedDetail)
    const transcriptions = coreMocks.invoke.mock.calls.filter(([command]) => command === 'cloud_transcribe')
    expect(transcriptions.map(([, payload]) =>
      (payload as { request: { asr_config: { provider: string } } }).request.asr_config.provider,
    )).toEqual([okProfile.provider, failProfile.provider])
  })

  it('summarizes one working profile without the concurrent note', async () => {
    profileStoreMocks.loadAsrProfiles.mockResolvedValue({ profiles: [okProfile], activeId: okProfile.id })
    profileStoreMocks.saveAsrProfileChecks.mockImplementation(async () => ({
      profiles: [okProfile],
      activeId: okProfile.id,
    }))
    coreMocks.invoke.mockResolvedValue({ text: 'hello world', elapsed_ms: 5 })
    render(<CloudAPISection speechLanguage="zh" />)

    fireEvent.click(await screen.findByRole('button', { name: t('asr.testAll') }))

    const grade = gradeAsrLatency(0, audioSec)
    const expectedMessage = t('asr.msg.batchDone', {
      parts: t('asr.msg.batchOk', { count: 1 }),
    })
    const expectedDetail = t('asr.msg.batchLine', {
      label: okLabel,
      latency: formatLatency(0),
      grade: grade.label,
    })

    const messageNode = await screen.findByText(expectedMessage)
    expect(messageNode.nextElementSibling?.textContent).toBe(expectedDetail)
  })

  it('reports a crash instead of the summary when the batch verdict cannot be stored', async () => {
    let rejectSave!: (reason: unknown) => void
    const savePending = new Promise<void>((_, reject) => { rejectSave = reject })
    profileStoreMocks.saveAsrProfileChecks.mockReturnValue(savePending)
    coreMocks.invoke.mockResolvedValue({ text: 'hello world', elapsed_ms: 5 })
    render(<CloudAPISection speechLanguage="zh" />)

    fireEvent.click(await screen.findByRole('button', { name: t('asr.testAll') }))

    const summaryMessage = t('asr.msg.batchDone', {
      parts: [
        t('asr.msg.batchOk', { count: 2 }),
        t('asr.msg.batchSkipped', { count: 1 }),
      ].join(t('asr.listSeparator')),
    })
    // Both verdicts are in and the batch is writing them: the button shows the final
    // progress while the save is still pending.
    await waitFor(() => expect(profileStoreMocks.saveAsrProfileChecks).toHaveBeenCalledTimes(1))
    await screen.findByText(t('asr.testingBatch', { done: 2, total: 2 }))
    expect(screen.queryByText(summaryMessage)).toBeNull()

    await act(async () => { rejectSave(saveFailure) })

    // handleTestAll reports the rejected commit with the same friendly text as a
    // generic provider error; reaching it proves the batch runner has finished.
    expect(await screen.findByText(t('asr.msg.batchCrashed', { message: t('err.connectFailed') }))).toBeTruthy()
    expect(screen.queryByText(summaryMessage)).toBeNull()
  })
})

describe('CloudAPISection status chip tones', () => {
  const completeProfile = {
    ...emptyAsrProfile('mimo'),
    id: 'a-status',
    apiKey: 'test-key',
  }

  const staleAt = () => Date.now() - CHECK_FRESH_MS - 60_000

  beforeEach(() => {
    storeMocks.getSetting.mockReset()
    storeMocks.setSetting.mockReset()
    profileStoreMocks.loadAsrProfiles.mockReset()
    profileStoreMocks.saveAsrProfiles.mockReset()
    profileStoreMocks.saveAsrProfileChecks.mockReset()
    coreMocks.invoke.mockReset()
    testAudioMocks.prepareTestPcm.mockReset()
    storeMocks.getSetting.mockImplementation(async (_key: string, fallback: unknown) => fallback)
  })

  async function renderProfile(profile: typeof completeProfile) {
    profileStoreMocks.loadAsrProfiles.mockResolvedValue({ profiles: [profile], activeId: profile.id })
    render(<CloudAPISection speechLanguage="zh" />)
    await screen.findByRole('radio')
  }

  async function expectChip(profile: typeof completeProfile, text: string, classes: string[]) {
    await renderProfile(profile)
    const chip = screen.getByText(text)
    for (const className of classes) expect(chip.className).toContain(className)
  }

  it('shows a profile with missing settings as warning', async () => {
    await expectChip(
      { ...completeProfile, id: 'a-missing', apiKey: '' },
      t('asr.status.needsSetup'),
      ['bg-warning/10', 'text-warning-strong'],
    )
  })

  it('shows an untested profile as neutral', async () => {
    await expectChip(completeProfile, t('asr.status.untested'), [
      'bg-muted',
      'text-muted-foreground',
    ])
  })

  it('shows a fresh failure as danger', async () => {
    await expectChip(
      { ...completeProfile, check: { ok: false, at: Date.now(), reason: 'boom' } },
      t('asr.status.unavailable'),
      ['bg-destructive/10', 'text-destructive-strong'],
    )
  })

  it('keeps a stale failure as danger', async () => {
    await expectChip(
      { ...completeProfile, check: { ok: false, at: staleAt(), reason: 'boom' } },
      t('asr.status.unavailable'),
      ['bg-destructive/10', 'text-destructive-strong'],
    )
  })

  it('shows a fresh successful check without latency as success', async () => {
    await expectChip(
      { ...completeProfile, check: { ok: true, at: Date.now() } },
      t('asr.status.available'),
      ['bg-success/10', 'text-success-strong'],
    )
  })

  it('shows a fresh ok latency as success', async () => {
    const latencyMs = 300
    const audioSec = 1
    expect(gradeAsrLatency(latencyMs, audioSec).tone).toBe('ok')
    await expectChip(
      { ...completeProfile, check: { ok: true, at: Date.now(), latencyMs, audioSec } },
      formatLatency(latencyMs),
      ['bg-success/10', 'text-success-strong'],
    )
  })

  it('shows a fresh bad latency as danger', async () => {
    const latencyMs = 1200
    const audioSec = 1
    expect(gradeAsrLatency(latencyMs, audioSec).tone).toBe('bad')
    await expectChip(
      { ...completeProfile, check: { ok: true, at: Date.now(), latencyMs, audioSec } },
      formatLatency(latencyMs),
      ['bg-destructive/10', 'text-destructive-strong'],
    )
  })

  it('shows a stale latency as neutral', async () => {
    const latencyMs = 300
    const audioSec = 1
    await expectChip(
      { ...completeProfile, check: { ok: true, at: staleAt(), latencyMs, audioSec } },
      formatLatency(latencyMs),
      ['bg-muted', 'text-muted-foreground'],
    )
  })
})

describe('CloudAPISection Deepgram Flux', () => {
  const fluxProfile = {
    ...emptyAsrProfile('deepgram_flux'),
    id: 'flux-profile',
    provider: 'deepgram_flux',
    model: 'flux-general-multi',
    apiKey: 'flux-key',
  }

  beforeEach(() => {
    profileStoreMocks.loadAsrProfiles.mockReset()
    profileStoreMocks.saveAsrProfiles.mockReset()
    profileStoreMocks.saveAsrProfileChecks.mockReset()
    diagnosticsMocks.testAsrConnection.mockReset()
    testAudioMocks.prepareTestPcm.mockReset()
    profileStoreMocks.loadAsrProfiles.mockResolvedValue({ profiles: [profile, fluxProfile], activeId: profile.id })
    profileStoreMocks.saveAsrProfileChecks.mockResolvedValue({ profiles: [profile, fluxProfile], activeId: profile.id })
  })

  it('refuses activation while keeping the Flux card available for editing and testing', async () => {
    render(<CloudAPISection speechLanguage="en" />)

    const fluxCard = await screen.findByRole('radio', { name: /Deepgram Flux/i })
    fireEvent.click(fluxCard)

    expect(screen.getByText(t('asr.liveOnlyBadge'), { exact: true })).toBeTruthy()
    expect(screen.getByText(t('asr.msg.liveOnlyActivation', { label: 'Deepgram Flux' }))).toBeTruthy()
    expect(profileStoreMocks.saveAsrProfiles).not.toHaveBeenCalled()

    fireEvent.click(await screen.findByLabelText(t('asr.editAria', { title: 'Deepgram Flux' })))
    expect(screen.queryByText(t('asr.deepgramKeyterms'))).toBeNull()
  })

  it('tests Flux with the connection handshake without preparing or transcribing audio', async () => {
    diagnosticsMocks.testAsrConnection.mockResolvedValue({ ok: true })

    render(<CloudAPISection speechLanguage="en" />)
    const testButton = await screen.findByLabelText(t('asr.testAria', { title: 'Deepgram Flux' }))
    fireEvent.click(testButton)

    await screen.findByText(/live connection verified/i)
    expect(diagnosticsMocks.testAsrConnection).toHaveBeenCalledWith(fluxProfile, 'en')
    expect(testAudioMocks.prepareTestPcm).not.toHaveBeenCalled()
    expect(coreMocks.invoke).not.toHaveBeenCalledWith('cloud_transcribe', expect.anything())
  })

  it('shows the friendly reason instead of the raw envelope when the Flux handshake is rejected', async () => {
    diagnosticsMocks.testAsrConnection.mockResolvedValue({
      ok: false,
      message: 'sayit_error:provider_bad_key:Deepgram Flux handshake rejected (HTTP 401)',
    })

    render(<CloudAPISection speechLanguage="en" />)
    fireEvent.click(await screen.findByLabelText(t('asr.testAria', { title: 'Deepgram Flux' })))

    await waitFor(() => expect(document.body.textContent).toContain(t('err.provider.badKey')))
    expect(document.body.textContent).not.toContain('sayit_error:')
    expect(profileStoreMocks.saveAsrProfileChecks).toHaveBeenCalledWith([
      { profile: fluxProfile, check: { ok: false, at: expect.any(Number), reason: t('err.provider.badKey') } },
    ])
  })

  it('runs Test all for a Flux-only list without preparing audio', async () => {
    profileStoreMocks.loadAsrProfiles.mockResolvedValue({ profiles: [fluxProfile], activeId: '' })
    profileStoreMocks.saveAsrProfileChecks.mockResolvedValue({ profiles: [fluxProfile], activeId: '' })
    diagnosticsMocks.testAsrConnection.mockResolvedValue({ ok: true })

    render(<CloudAPISection speechLanguage="en" />)
    fireEvent.click(await screen.findByRole('button', { name: t('asr.testAll') }))

    await screen.findByText(/live connection verified/i)
    expect(diagnosticsMocks.testAsrConnection).toHaveBeenCalledWith(fluxProfile, 'en')
    expect(testAudioMocks.prepareTestPcm).not.toHaveBeenCalled()
  })

  it('still runs the Flux handshake when mixed Test all audio preparation fails', async () => {
    const novaProfile = { ...profile, id: 'nova-profile', check: { ok: true, at: 1, latencyMs: 20, audioSec: 1 } }
    profileStoreMocks.loadAsrProfiles.mockResolvedValue({ profiles: [novaProfile, fluxProfile], activeId: novaProfile.id })
    diagnosticsMocks.testAsrConnection.mockResolvedValue({ ok: true })
    testAudioMocks.prepareTestPcm.mockRejectedValue(new Error('decode failed'))

    render(<CloudAPISection speechLanguage="en" />)
    fireEvent.click(await screen.findByRole('button', { name: t('asr.testAll') }))

    await screen.findByText(/live connection verified/i)
    expect(diagnosticsMocks.testAsrConnection).toHaveBeenCalledWith(fluxProfile, 'en')
    expect(profileStoreMocks.saveAsrProfileChecks).toHaveBeenCalledWith([
      { profile: fluxProfile, check: { ok: true, at: expect.any(Number) } },
    ])
  })

  it('shows that a new Flux profile was saved without activating it', async () => {
    profileStoreMocks.loadAsrProfiles.mockResolvedValue({ profiles: [profile], activeId: profile.id })
    profileStoreMocks.saveAsrProfiles.mockImplementation(async ({ profiles }: { profiles: typeof profile[] }) => ({
      profiles,
      activeId: profile.id,
    }))

    render(<CloudAPISection speechLanguage="en" />)
    fireEvent.click(await screen.findByRole('button', { name: t('common.new') }))

    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { expanded: false }))
    fireEvent.click(screen.getByRole('button', { name: /Deepgram Flux/ }))
    fireEvent.change(await screen.findByLabelText('API Key'), { target: { value: 'flux-key' } })
    fireEvent.click(dialog.getByRole('button', { name: t('common.save') }))

    expect(await screen.findByText(t('asr.msg.liveOnlySavedNotActivated', { label: 'Deepgram Flux' }))).toBeTruthy()
    const fluxRadio = screen.getAllByRole('radio').find((radio) => radio.getAttribute('aria-label')?.includes('Deepgram Flux'))
    expect(fluxRadio?.getAttribute('aria-checked')).toBe('false')
  })

  it('explains that editing the active dictation profile into Flux switched the active service', async () => {
    const activeNova = { ...emptyAsrProfile('deepgram'), id: 'active-nova', apiKey: 'nova-key' }
    profileStoreMocks.loadAsrProfiles.mockResolvedValue({ profiles: [activeNova], activeId: activeNova.id })
    profileStoreMocks.saveAsrProfiles.mockImplementation(async ({ profiles }: { profiles: typeof activeNova[] }) => ({
      profiles,
      activeId: '',
    }))

    render(<CloudAPISection speechLanguage="en" />)
    fireEvent.click(await screen.findByLabelText(t('asr.editAria', { title: 'Deepgram' })))

    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { expanded: false }))
    fireEvent.click(screen.getByRole('button', { name: /Deepgram Flux/ }))
    fireEvent.click(dialog.getByRole('button', { name: t('common.save') }))

    expect(await screen.findByText(t('asr.msg.liveOnlySavedReplacedActive', { label: 'Deepgram Flux' }))).toBeTruthy()
    expect(screen.getAllByRole('radio')[0]?.getAttribute('aria-checked')).toBe('false')
  })

  it('shows the short OK chip for a freshly verified Flux profile and speaks the full status', async () => {
    profileStoreMocks.loadAsrProfiles.mockResolvedValue({
      profiles: [{ ...fluxProfile, check: { ok: true, at: Date.now() } }],
      activeId: '',
    })

    render(<CloudAPISection speechLanguage="en" />)
    const chip = await screen.findByText(t('asr.status.liveVerified'))
    expect(chip.className).toContain('bg-success/10')
    expect(chip.className).toContain('text-success-strong')
    expect(screen.getByRole('radio', { name: new RegExp(t('asr.status.liveVerifiedSpoken')) })).toBeTruthy()
    expect(screen.getByText(t('asr.liveOnlyBadge'), { exact: true })).toBeTruthy()
  })

  it('keeps the subtitles-only badge on a Flux card that still needs its API key', async () => {
    profileStoreMocks.loadAsrProfiles.mockResolvedValue({
      profiles: [{ ...fluxProfile, apiKey: '' }],
      activeId: '',
    })

    render(<CloudAPISection speechLanguage="en" />)
    expect(await screen.findByText(t('asr.status.needsSetup'))).toBeTruthy()
    expect(screen.getByText(t('asr.liveOnlyBadge'), { exact: true })).toBeTruthy()
  })
})
