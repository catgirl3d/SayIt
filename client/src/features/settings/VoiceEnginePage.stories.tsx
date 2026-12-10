import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, within } from 'storybook/test'
import { initProviderFromStore } from '@/services/transcription'
import {
  availableModels,
  diagnosticsWithGpu,
  downloadedModels,
  primaryModelId,
} from '@/storybook/localModelFixtures'
import VoiceEnginePage from './VoiceEnginePage'
import type { AsrProfile } from '@/services/settings/asrProviderCatalog'

const deepgramProfile = {
  id: 'asr-storybook-deepgram',
  provider: 'deepgram',
  model: 'nova-3',
  apiKey: 'dg-storybook-key',
  appId: '',
  console: 'new',
  otherKey: '',
  workspaceId: '',
  omniPrompt: '',
  deepgramKeytermsEnabled: false,
  check: {
    ok: true,
    at: Date.now() - 15 * 60 * 1000,
    latencyMs: 420,
    audioSec: 3.2,
  },
} satisfies AsrProfile

const meta = {
  title: 'settings/VoiceEnginePage',
  component: VoiceEnginePage,
  beforeEach: async () => {
    await initProviderFromStore()
  },
  parameters: {
    tauri: {
      settings: {
        workMode: 'cloud_api',
        'speechInput.language': 'en',
        'cloudAsr.profiles': [deepgramProfile],
        'cloudAsr.activeProfileId': deepgramProfile.id,
        'cloudAsr.autoCreatedProviders': [],
        'cloudAsr.omniSystemPrompt': '',
        'cloudAsr.provider': 'deepgram',
        'cloudAsr.apiKey': deepgramProfile.apiKey,
        'cloudAsr.appId': '',
        'cloudAsr.qwen.workspaceId': '',
        'cloudAsr.doubao.console': 'new',
        'cloudAsr.doubao.consoleKey': '',
        'cloudAsr.doubao.apiKey': '',
        'cloudAsr.doubao.appId': '',
        'cloudAsr.qwen.apiKey': '',
        'cloudAsr.mimo.apiKey': '',
        'cloudAsr.groq.apiKey': '',
        'cloudAsr.openai.apiKey': '',
        'cloudAsr.gemini.apiKey': '',
        'cloudAsr.openrouter.apiKey': '',
        'cloudAsr.deepgram.apiKey': '',
        'cloudAsr.custom.apiKey': '',
      },
    },
  },
} satisfies Meta<typeof VoiceEnginePage>

export default meta
type Story = StoryObj<typeof meta>

export const Configured: Story = {}

export const Local: Story = {
  parameters: {
    tauri: {
      settings: {
        workMode: 'local',
        'speechInput.language': 'en',
        'localAsr.modelId': primaryModelId,
        'localAsr.downloadSource': 'HuggingFace',
        'localAsr.accelerator': 'auto',
        'localAsr.unloadIdleMinutes': 0,
      },
      commands: {
        list_available_models: () => availableModels,
        list_downloaded_models: () => downloadedModels,
        gguf_asr_diagnostics: () => diagnosticsWithGpu,
        get_models_dir: () => ({
          current: 'C:/Users/Storybook/AppData/Local/SayIt/models',
          default_dir: 'C:/Users/Storybook/AppData/Local/SayIt/models',
          is_custom: false,
        }),
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const catalog = await canvas.findByRole('tabpanel')
    await expect(await within(catalog).findByText('Nemotron 3.5 ASR', { exact: true })).toBeVisible()

    const toggle = await canvas.findByRole('button', { name: /Engine & storage/ })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  },
}
