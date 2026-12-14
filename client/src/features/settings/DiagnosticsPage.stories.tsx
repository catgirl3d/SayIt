import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, within } from 'storybook/test'
import { t } from '@/i18n'
import { setSetting } from '@/services/store'
import { initProviderFromStore } from '@/services/transcription'
import type { AsrProfile } from '@/services/settings/asrProviderCatalog'
import DiagnosticsPage from './DiagnosticsPage'
import { diagnosticsPreviewFixture } from './diagnosticsPreviewFixture'

const groqWhisperProfile = {
  id: 'asr-storybook-groq-whisper',
  provider: 'groq_whisper',
  model: 'whisper-large-v3-turbo',
  apiKey: '[redacted]',
  appId: '',
  console: 'new',
  otherKey: '',
  workspaceId: '',
  omniPrompt: '',
} satisfies AsrProfile

const sonioxProfile = {
  id: 'asr-storybook-soniox',
  provider: 'soniox',
  model: 'stt-async-v6',
  apiKey: 'storybook-placeholder',
  appId: '',
  console: 'new',
  otherKey: '',
  workspaceId: '',
  omniPrompt: '',
} satisfies AsrProfile

const meta = {
  title: 'settings/DiagnosticsPage',
  component: DiagnosticsPage,
  beforeEach: async () => {
    await initProviderFromStore()
  },
  parameters: {
    tauri: {
      commands: {
        read_log_file: () => '[INFO] recorder ready\n[WARN] remote check took longer than expected',
        get_diagnostics_preview: () => diagnosticsPreviewFixture,
      },
      settings: {
        workMode: 'server',
        aiEnabled: false,
        'speechInput.language': 'en',
      },
    },
  },
} satisfies Meta<typeof DiagnosticsPage>

export default meta
type Story = StoryObj<typeof meta>

export const HealthyServer: Story = {}

export const CloudAsrManualOnly: Story = {
  parameters: {
    tauri: {
      settings: {
        workMode: 'cloud_api',
        aiEnabled: false,
        'speechInput.language': 'en',
        'cloudAsr.profiles': [groqWhisperProfile],
        'cloudAsr.activeProfileId': groqWhisperProfile.id,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const asrLabel = await canvas.findByText(t('diagnostics.health.asr'))
    const asrRow = asrLabel.closest('div')
    expect(asrRow).not.toBeNull()
    const manualOnlyDetail = await within(asrRow as HTMLElement).findByText(/Not checked automatically/)
    await expect(manualOnlyDetail).toBeVisible()
  },
  afterEach: async () => {
    // Leave the shared provider in the suite's default Server mode. A CloudAPIProvider
    // left behind by this story would close its streams through unmocked commands when
    // a later story reconnects.
    await setSetting('workMode', 'server')
    await initProviderFromStore()
  },
}

export const CloudAsrRejectedKey: Story = {
  parameters: {
    tauri: {
      commands: {
        test_asr_connection: () => ({
          ok: false,
          message: 'sayit_error:provider_bad_key:Soniox rejected the key (HTTP 401)',
          elapsed_ms: 120,
          detail: '',
        }),
      },
      settings: {
        workMode: 'cloud_api',
        aiEnabled: false,
        'speechInput.language': 'en',
        'cloudAsr.profiles': [sonioxProfile],
        'cloudAsr.activeProfileId': sonioxProfile.id,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const asrLabel = await canvas.findByText(t('diagnostics.health.asr'))
    const asrRow = within(asrLabel.closest('div') as HTMLElement)
    // The readable reason is the row headline; the provider's own text sits below it.
    await expect(await asrRow.findByText(t('err.provider.badKey'), { exact: false })).toBeVisible()
    await expect(await asrRow.findByText('Soniox rejected the key (HTTP 401)')).toBeVisible()
    expect(canvasElement.textContent).not.toContain('sayit_error:')
  },
  afterEach: async () => {
    // Same reset as CloudAsrManualOnly: leave the shared provider in Server mode.
    await setSetting('workMode', 'server')
    await initProviderFromStore()
  },
}
