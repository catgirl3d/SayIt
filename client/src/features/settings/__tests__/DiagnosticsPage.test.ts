import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  testAsrConnection: vi.fn(),
  getSetting: vi.fn(),
  getSpeechInputLanguage: vi.fn(),
}))

vi.mock('@/services/diagnostics', () => ({
  getDiagnosticsPreview: vi.fn(),
  saveSupportBundle: vi.fn(),
  testAsrConnection: (...args: unknown[]) => mocks.testAsrConnection(...args),
}))
vi.mock('@/services/store', () => ({ getSetting: (...args: unknown[]) => mocks.getSetting(...args) }))
vi.mock('@/services/transcription', () => ({ getWorkMode: vi.fn(() => 'cloud_api') }))
vi.mock('@/services/speechInputLanguage', () => ({
  getSpeechInputLanguage: (...args: unknown[]) => mocks.getSpeechInputLanguage(...args),
}))
vi.mock('@/services/settings/asrProfileStore', () => ({ loadActiveAsrProfile: vi.fn() }))
vi.mock('@/features/settings/DiagnosticsReportPanel', () => ({ default: () => null }))

import * as diagnosticsPage from '../DiagnosticsPage'
import { t } from '@/i18n'
import { ASR_PROVIDERS, emptyAsrProfile } from '@/services/settings/asrProviderCatalog'

const checkCloudAsrHealth = Reflect.get(diagnosticsPage, 'checkCloudAsrHealth') as (
  profile: ReturnType<typeof emptyAsrProfile>,
) => Promise<{ status: string; detail: string; rawDetail?: string }>

describe('passive cloud ASR diagnostics', () => {
  beforeEach(() => {
    mocks.testAsrConnection.mockReset()
    mocks.getSetting.mockReset()
    mocks.getSpeechInputLanguage.mockReset()
    mocks.testAsrConnection.mockResolvedValue({ ok: true, message: '' })
    mocks.getSpeechInputLanguage.mockResolvedValue('uk')
  })

  it('does not send audio for manual-only providers checked by mount or Refresh', async () => {
    const manualOnly = ASR_PROVIDERS.filter((p) => p.manualTestOnly)
    expect(manualOnly.length).toBeGreaterThan(0)
    for (const provider of manualOnly) {
      const item = await checkCloudAsrHealth({ ...emptyAsrProfile(provider.id), apiKey: 'test-key' })
      expect(item.status).toBe('unknown')
      expect(item.detail).toBe(t('diagnostics.asrManualOnly'))
    }
    expect(mocks.testAsrConnection).not.toHaveBeenCalled()
  })

  it('treats a valid keyless custom endpoint as unknown without sending billable audio', async () => {
    const profile = {
      ...emptyAsrProfile('openai_compat'),
      baseUrl: 'http://localhost:8090/v1',
      model: 'local-model',
      apiKey: '',
    }

    await expect(checkCloudAsrHealth(profile)).resolves.toMatchObject({
      status: 'unknown',
      detail: expect.stringContaining('Test from ASR settings'),
    })
    expect(mocks.testAsrConnection).not.toHaveBeenCalled()
  })

  it('keeps existing automatic checks and missing-key errors', async () => {
    const soniox = { ...emptyAsrProfile('soniox'), apiKey: 'soniox-key' }
    await expect(checkCloudAsrHealth(soniox)).resolves.toMatchObject({ status: 'ok' })
    expect(mocks.testAsrConnection).toHaveBeenCalledWith(soniox, 'uk')

    for (const provider of ASR_PROVIDERS.filter((p) => !p.manualTestOnly && !p.customEndpoint)) {
      mocks.testAsrConnection.mockClear()
      const profile = { ...emptyAsrProfile(provider.id), apiKey: 'test-key' }
      await checkCloudAsrHealth(profile)
      expect(mocks.testAsrConnection).toHaveBeenCalledTimes(1)
      expect(mocks.testAsrConnection).toHaveBeenCalledWith(profile, 'uk')
    }

    mocks.testAsrConnection.mockClear()
    const missingKey = await checkCloudAsrHealth(emptyAsrProfile('openai_transcribe'))
    expect(missingKey.status).toBe('error')
    expect(mocks.testAsrConnection).not.toHaveBeenCalled()
  })

  it('shows a readable reason and keeps the provider text below it when a rejected key fails the check', async () => {
    const soniox = { ...emptyAsrProfile('soniox'), apiKey: 'soniox-key' }
    mocks.testAsrConnection.mockResolvedValueOnce({
      ok: false,
      message: 'sayit_error:provider_bad_key:Soniox rejected the key (HTTP 401)',
    })

    const item = await checkCloudAsrHealth(soniox)
    expect(item.status).toBe('error')
    expect(item.detail).toContain(t('err.provider.badKey'))
    expect(item.detail).not.toContain('sayit_error:')
    expect(item.rawDetail).toBe('Soniox rejected the key (HTTP 401)')
  })

  it('shows a readable reason when the connection check itself throws a provider timeout', async () => {
    const soniox = { ...emptyAsrProfile('soniox'), apiKey: 'soniox-key' }
    mocks.testAsrConnection.mockRejectedValueOnce('sayit_error:provider_timeout:Soniox request timed out')

    const item = await checkCloudAsrHealth(soniox)
    expect(item.status).toBe('error')
    expect(item.detail).toContain(t('err.provider.timeout'))
    expect(item.detail).not.toContain('sayit_error:')
  })
})
