import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, within } from 'storybook/test'
import { t } from '@/i18n'
import CloudAPISection from './CloudAPISection'
import type { AsrProfile } from '@/services/settings/asrProviderCatalog'

const configuredProfiles = [
  {
    id: 'asr-storybook-deepgram',
    provider: 'deepgram',
    model: 'nova-3',
    apiKey: 'dg-storybook-key',
    appId: '',
    console: 'new',
    otherKey: '',
    workspaceId: '',
    omniPrompt: '',
    deepgramKeytermsEnabled: true,
    check: {
      ok: true,
      at: Date.now() - 10 * 60 * 1000,
      latencyMs: 420,
      audioSec: 3.2,
    },
  },
  {
    id: 'asr-storybook-qwen-realtime',
    provider: 'qwen_realtime',
    model: 'qwen3-asr-flash-realtime',
    apiKey: 'sk-storybook-qwen',
    appId: '',
    console: 'new',
    otherKey: '',
    workspaceId: '',
    omniPrompt: '',
  },
  {
    id: 'asr-storybook-deepgram-flux',
    provider: 'deepgram_flux',
    model: 'flux-general-multi-v1.5',
    apiKey: '[redacted]',
    appId: '',
    console: 'new',
    otherKey: '',
    workspaceId: '',
    omniPrompt: '',
    check: {
      ok: true,
      at: Date.now() - 10 * 60 * 1000,
    },
  },
  {
    id: 'asr-storybook-qwen-omni',
    provider: 'qwen_omni_35_plus',
    model: 'qwen3.5-omni-plus-realtime',
    apiKey: 'sk-storybook-omni',
    appId: '',
    console: 'new',
    otherKey: '',
    workspaceId: '',
    omniPrompt: 'Keep the transcript concise, preserve the original language, and remove fillers.',
    check: {
      ok: false,
      at: Date.now() - 2 * 60 * 60 * 1000,
      reason: 'Quota is not available for this account',
    },
  },
  {
    id: 'asr-storybook-openai',
    provider: 'openai_transcribe',
    model: 'gpt-4o-mini-transcribe',
    apiKey: 'sk-storybook-openai',
    appId: '',
    console: 'new',
    otherKey: '',
    workspaceId: '',
    omniPrompt: '',
  },
  {
    id: 'asr-storybook-elevenlabs',
    provider: 'elevenlabs',
    model: 'scribe_v3',
    apiKey: '[redacted]',
    appId: '',
    console: 'new',
    otherKey: '',
    workspaceId: '',
    omniPrompt: '',
  },
  {
    id: 'asr-storybook-soniox',
    provider: 'soniox',
    model: 'stt-async-v6',
    apiKey: 'storybook-placeholder',
    appId: '',
    console: 'new',
    otherKey: '',
    workspaceId: '',
    omniPrompt: '',
    check: {
      ok: true,
      at: Date.now() - 15 * 60 * 1000,
      latencyMs: 780,
      audioSec: 3.2,
    },
  },
] satisfies AsrProfile[]

const emptyLegacyAsrSettings = {
  'cloudAsr.provider': 'deepgram',
  'cloudAsr.apiKey': 'dg-storybook-key',
  'cloudAsr.appId': '',
  'cloudAsr.doubao.console': 'new',
  'cloudAsr.doubao.consoleKey': '',
  'cloudAsr.doubao.apiKey': '',
  'cloudAsr.doubao.appId': '',
  'cloudAsr.omniSystemPrompt': '',
  'cloudAsr.qwen.apiKey': '',
  'cloudAsr.qwen.workspaceId': '',
  'cloudAsr.mimo.apiKey': '',
  'cloudAsr.groq.apiKey': '',
  'cloudAsr.openai.apiKey': '',
  'cloudAsr.gemini.apiKey': '',
  'cloudAsr.openrouter.apiKey': '',
  'cloudAsr.deepgram.apiKey': '',
  'cloudAsr.soniox.apiKey': '',
  'cloudAsr.custom.apiKey': '',
}

const settingsFor = (profiles: AsrProfile[], activeProfileId: string) => ({
  ...emptyLegacyAsrSettings,
  'cloudAsr.profiles': profiles,
  'cloudAsr.activeProfileId': activeProfileId,
  'cloudAsr.autoCreatedProviders': [],
})

const qwenRealtimeProfiles: AsrProfile[] = configuredProfiles.map((profile) => (
  profile.provider === 'qwen_realtime' ? { ...profile, workspaceId: 'ws-storybook' } : profile
))

const meta = {
  title: 'settings/CloudAPISection',
  component: CloudAPISection,
} satisfies Meta<typeof CloudAPISection>

export default meta
type Story = StoryObj<typeof meta>

export const ConfiguredProfiles: Story = {
  args: { speechLanguage: 'en' },
  parameters: {
    tauri: {
      settings: settingsFor(configuredProfiles, configuredProfiles[0].id),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText('qwen3.5-omni-plus-realtime', { exact: true })).toBeVisible()
    expect(canvas.queryByText('qwen3.5-omni-plus', { exact: true })).toBeNull()
    await expect(await canvas.findByRole('radio', {
      name: 'Qwen 3.5 Omni Plus (qwen3.5-omni-plus-realtime). Not working: Quota is not available for this account',
    })).toBeVisible()
  },
}

export const QwenRealtimeLanguageHint: Story = {
  args: { speechLanguage: 'uk' },
  parameters: {
    tauri: {
      settings: settingsFor(qwenRealtimeProfiles, 'asr-storybook-qwen-realtime'),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText(/selected language is sent as a hint/i)).toBeVisible()
    expect(canvas.queryByText(/setting is not sent/i)).toBeNull()
  },
}

export const FluxLiveOnly: Story = {
  args: { speechLanguage: 'en' },
  parameters: {
    tauri: {
      settings: settingsFor(configuredProfiles, 'asr-storybook-deepgram'),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText('OK', { exact: true })).toBeVisible()
    await expect(await canvas.findByText('Subtitles only', { exact: true })).toBeVisible()
    await userEvent.click(await canvas.findByRole('radio', { name: /Deepgram Flux/i }))
    await expect(await canvas.findByText(/cannot be selected for normal dictation/i)).toBeVisible()
  },
}

export const FluxTestRejectedKey: Story = {
  args: { speechLanguage: 'en' },
  parameters: {
    tauri: {
      commands: {
        test_asr_connection: () => ({
          ok: false,
          message: 'sayit_error:provider_bad_key:Deepgram Flux handshake rejected (HTTP 401)',
          elapsed_ms: 120,
          detail: '',
        }),
        // Saving a profile refreshes the mode status, which lists downloaded local models; this story has none.
        list_downloaded_models: () => [],
      },
      settings: settingsFor(configuredProfiles, 'asr-storybook-deepgram'),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByLabelText(t('asr.testAria', { title: 'Deepgram Flux' })))
    const badKeyMessages = await canvas.findAllByText(t('err.provider.badKey'), { exact: false })
    await expect(badKeyMessages[0]).toBeVisible()
    expect(canvasElement.textContent).not.toContain('sayit_error:')
  },
}

export const NewServiceProviderGroups: Story = {
  args: { speechLanguage: 'auto' },
  parameters: {
    tauri: {
      settings: settingsFor([], ''),
    },
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.click(await within(canvasElement).findByRole('button', { name: 'New' }))

    const dialog = await body.findByRole('dialog')
    await userEvent.click(within(dialog).getByRole('button', { name: /^Deepgram/ }))

    const globalHeading = await body.findByText('Global')
    const chinaHeading = await body.findByText('China')
    await expect(globalHeading).toBeVisible()
    await expect(chinaHeading).toBeVisible()
    await expect(await body.findByText('Custom endpoint')).toBeVisible()
    const elevenlabsOption = body.getByRole('button', { name: /^ElevenLabs Scribe · scribe_v3$/ })
    await expect(elevenlabsOption).toBeVisible()
    expect(globalHeading.compareDocumentPosition(elevenlabsOption) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(elevenlabsOption.compareDocumentPosition(chinaHeading) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    await userEvent.click(elevenlabsOption)
    await expect(within(dialog).getByRole('button', { name: /^ElevenLabs Scribe · scribe_v3$/ })).toBeVisible()
    await userEvent.click(within(dialog).getByRole('button', { name: /^ElevenLabs Scribe/ }))
    await userEvent.click(body.getByRole('button', { name: /^OpenAI · / }))
    await expect(within(dialog).getByRole('button', { name: /^OpenAI · / })).toBeVisible()
  },
}

export const SonioxKeyOnlyProvider: Story = {
  args: { speechLanguage: 'uk' },
  parameters: {
    tauri: {
      settings: settingsFor(configuredProfiles, 'asr-storybook-soniox'),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByRole('button', { name: 'Edit Soniox' }))
    const dialog = await within(canvasElement.ownerDocument.body).findByRole('dialog')

    const keyLabel = dialog.querySelector('label[for="asr-api-key"]')
    await expect(keyLabel?.textContent).toContain('API Key')
    expect(dialog.querySelector('#asr-app-id')).toBeNull()
    expect(within(dialog).queryByText('Console version')).toBeNull()
  },
}

export const EmptyState: Story = {
  args: { speechLanguage: 'auto' },
  parameters: {
    tauri: {
      settings: settingsFor([], ''),
    },
  },
}
