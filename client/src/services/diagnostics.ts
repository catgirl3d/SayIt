import * as bridge from './bridge'
import { invoke } from '@tauri-apps/api/core'
import { getSetting } from './store'
import { getSpeechInputLanguage } from './speechInputLanguage'
import { getWorkMode } from './transcription'
import { AI_PROVIDERS } from '@/services/settings/aiProviderCatalog'
import { ASR_PROVIDERS, buildAsrProviderConfig, type AsrProfile } from '@/services/settings/asrProviderCatalog'
import type { DiagnosticOccurrence, DiagnosticsPreview, PublicDiagnosticsEnvironment } from '@/types/appApi'

const WORK_MODES = new Set(['local', 'server', 'cloud_api'])
const ACCELERATORS = new Set(['cpu', 'cuda', 'vulkan', 'auto'])
/**
 * ASR ids that are no longer in ASR_PROVIDERS but can remain in a `cloudAsr.provider`
 * that has not been saved since an upgrade.
 */
const LEGACY_ASR_PROVIDER_IDS = ['qwen_omni_flash', 'qwen_omni_turbo', 'qwen_omni_plus'] as const
// Union of cloud ASR ids, legacy ASR ids, and AI ids. The AI ids classify
// `cloudAi.provider` when AI runs in local mode; the ASR ids are consulted only
// when the work mode is unknown. Kept as one set on purpose because some ids
// appear in both catalogs.
const CLOUD_PROVIDERS = new Set<string>([
  ...ASR_PROVIDERS.map((provider) => provider.id),
  ...LEGACY_ASR_PROVIDER_IDS,
  ...AI_PROVIDERS.map((provider) => provider.value),
])

function normalizeProvider(value: unknown, mode: string): 'local' | 'server' | 'cloud' | 'unknown' {
  if (mode === 'local') return 'local'
  if (mode === 'server') return 'server'
  if (mode === 'cloud_api') return 'cloud'
  if (value === 'local' || value === 'server' || value === 'cloud') return value
  if (typeof value === 'string' && CLOUD_PROVIDERS.has(value)) return 'cloud'
  return 'unknown'
}

function normalizeWorkMode(value: unknown): PublicDiagnosticsEnvironment['workMode'] {
  return typeof value === 'string' && WORK_MODES.has(value)
    ? (value as PublicDiagnosticsEnvironment['workMode'])
    : 'unknown'
}

function normalizeAccelerator(value: unknown): PublicDiagnosticsEnvironment['localAccelerator'] {
  return typeof value === 'string' && ACCELERATORS.has(value)
    ? (value as PublicDiagnosticsEnvironment['localAccelerator'])
    : 'unknown'
}

export async function collectPublicDiagnosticsEnvironment(): Promise<PublicDiagnosticsEnvironment> {
  const workMode = normalizeWorkMode(getWorkMode())
  const [speechInputLanguage, aiEnabledValue, asrProviderValue, aiProviderValue, acceleratorValue] = await Promise.all([
    getSpeechInputLanguage(),
    getSetting<boolean>('aiEnabled'),
    getSetting<string>('cloudAsr.provider'),
    getSetting<string>('cloudAi.provider'),
    getSetting<string>('localAsr.accelerator'),
  ])
  const aiEnabled = aiEnabledValue === true

  return {
    workMode,
    speechInputLanguage,
    aiEnabled,
    asrProvider: normalizeProvider(asrProviderValue, workMode),
    aiProvider: aiEnabled
      ? workMode === 'server'
        ? 'server'
        : workMode === 'cloud_api'
          ? 'cloud'
          : aiProviderValue === 'server'
            ? 'server'
            : typeof aiProviderValue === 'string' && CLOUD_PROVIDERS.has(aiProviderValue)
              ? 'cloud'
              : 'unknown'
      : 'none',
    localAccelerator: normalizeAccelerator(acceleratorValue),
  }
}

export async function testAsrConnection(
  profile: AsrProfile,
  language: Awaited<ReturnType<typeof getSpeechInputLanguage>>,
): Promise<{ ok: boolean; message: string }> {
  return invoke<{ ok: boolean; message: string }>('test_asr_connection', {
    config: buildAsrProviderConfig(profile, language),
  })
}

export async function getDiagnosticsPreview(issueOccurrence: DiagnosticOccurrence): Promise<DiagnosticsPreview> {
  const preview = await bridge.getDiagnosticsPreview(issueOccurrence)
  if (!preview) throw new Error('Failed to collect diagnostics preview')
  return preview
}

export async function createSupportBundle(issueOccurrence: DiagnosticOccurrence): Promise<string> {
  const environment = await collectPublicDiagnosticsEnvironment()
  const source = await bridge.createPublicDiagnosticsBundle({ issueOccurrence, environment })
  if (!source) throw new Error('Failed to create support bundle')
  return source
}

export async function saveSupportBundle(issueOccurrence: DiagnosticOccurrence, destination: string): Promise<string> {
  const source = await createSupportBundle(issueOccurrence)
  await bridge.copyDiagnosticsZip(source, destination)
  return destination
}
