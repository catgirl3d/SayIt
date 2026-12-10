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
