import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, waitFor, within } from 'storybook/test'
import SystemAudio from './SystemAudio'
import { systemAudioSession } from '@/services/systemAudio'
import { switchProvider, getWorkMode, type WorkMode } from '@/services/transcription'
import {
  beginRun,
  clearPipelineTrace,
  failRun,
  finishRun,
  markQueued,
  setPipelineDebugEnabled,
} from '@/services/pipelineTrace'

const asrProfile = {
  id: 'storybook-deepgram',
  provider: 'deepgram',
  model: 'nova-3',
  apiKey: 'storybook-key',
  appId: '',
  console: 'new',
  otherKey: '',
  workspaceId: '',
  omniPrompt: '',
  deepgramKeytermsEnabled: false,
}

const secondAsrProfile = {
  ...asrProfile,
  id: 'storybook-doubao',
  provider: 'doubao_v2',
  model: 'Doubao-Seed-ASR-2.0',
  apiKey: 'storybook-doubao-key',
}

const fluxAsrProfile = {
  ...asrProfile,
  id: 'storybook-deepgram-flux',
  provider: 'deepgram_flux',
  model: 'flux-general-multi-v1.5',
}

const incompleteAsrProfile = {
  ...asrProfile,
  id: 'storybook-incomplete-deepgram',
  apiKey: '',
}

const aiProfile = {
  id: 'storybook-openai',
  provider: 'openai',
  apiUrl: 'https://api.openai.com/v1',
  apiKey: 'storybook-openai-key',
  model: 'gpt-4o-mini',
  check: { ok: true, at: 1_700_000_000_000, latencyMs: 180 },
}

const secondAiProfile = {
  id: 'storybook-openrouter',
  provider: 'openrouter',
  apiUrl: 'https://openrouter.ai/api/v1',
  apiKey: 'storybook-openrouter-key',
  model: 'anthropic/claude-3.5-sonnet',
  check: { ok: true, at: 1_700_000_000_000, latencyMs: 210 },
}

const settings = {
  'systemAudio.deviceId': 'storybook-output',
  'systemAudio.sourceLanguage': 'en',
  'systemAudio.targetLanguage': 'uk',
  'systemAudio.maxSegmentSec': 8,
  'systemAudio.dualSubtitles': true,
  'systemAudio.liveRecognitionEnabled': false,
  'systemAudio.debugPipeline': false,
  'systemAudio.asrOnlyTest': false,
  'systemAudio.deepgramLeadingContext': false,
  'systemAudio.transcriptEnabled': true,
  'systemAudio.transcriptDir': 'C:\\Storybook\\Subtitles',
  promptPresets: [],
  'ai.builtinPromptLanguage': 'en',
  'cloudAsr.profiles': [asrProfile],
  'cloudAsr.activeProfileId': 'storybook-deepgram',
  'cloudAi.profiles': [aiProfile],
  'cloudAi.activeProfileId': aiProfile.id,
  'cloudAi.profilesMigrated': true,
  'cloudAsr.autoCreatedProviders': [],
  'cloudAsr.omniSystemPrompt': '',
  'cloudAsr.doubao.console': 'new',
  'cloudAsr.doubao.consoleKey': '',
  'cloudAsr.doubao.apiKey': '',
  'cloudAsr.doubao.appId': '',
  'cloudAsr.qwen.apiKey': '',
  'cloudAsr.qwen.workspaceId': '',
  'cloudAsr.mimo.apiKey': '',
  'cloudAsr.groq.apiKey': '',
  'cloudAsr.openai.apiKey': '',
  'cloudAsr.gemini.apiKey': '',
  'cloudAsr.openrouter.apiKey': '',
  'cloudAsr.deepgram.apiKey': '',
  'cloudAsr.custom.apiKey': '',
} as const

function commands() {
  return {
    list_system_audio_devices: () => [
      { id: 'storybook-output', name: 'Storybook speakers', isDefault: true },
      { id: 'storybook-headphones', name: 'Storybook headphones', isDefault: false },
    ],
    list_downloaded_models: () => [
      { id: 'sensevoice-small-gguf', name: 'SenseVoice Small', complete: true },
      { id: 'nemotron-asr-streaming-0.6b-gguf', name: 'Nemotron ASR Streaming 0.6B', complete: true },
      { id: 'half-downloaded-model', name: 'Partial model', complete: false },
    ],
    list_available_models: () => [],
    start_system_audio_capture: () => undefined,
    stop_system_audio_capture: () => undefined,
    resolve_subtitle_transcript_dir: ({ dir }: { dir?: string | null }) => dir || 'C:\\Storybook\\Subtitles',
    set_escape_action_mode: () => undefined,
    hide_overlay: () => undefined,
    append_debug_log: () => undefined,
    doubao_stream_close: () => undefined,
    qwen_stream_close: () => undefined,
    qwen_audio_stream_close: () => undefined,
    deepgram_stream_close: () => undefined,
    unload_local_model: () => undefined,
  }
}

/** The settings dialogs are Modals portaled into document.body, outside the story canvas. */
function bodyOf(canvasElement: HTMLElement) {
  return within(canvasElement.ownerDocument.body)
}

async function openDiagnosticsDialog(canvasElement: HTMLElement) {
  await userEvent.click(await within(canvasElement).findByRole('button', { name: /^configure diagnostics$/i }))
  return bodyOf(canvasElement).findByRole('dialog', { name: /^diagnostics$/i })
}

const meta = {
  title: 'pages/SystemAudio',
  component: SystemAudio,
  beforeEach: async ({ parameters }) => {
    clearPipelineTrace()
    setPipelineDebugEnabled(false)

    const requestedMode = (parameters as { systemAudioMode?: string }).systemAudioMode
    const previousMode = getWorkMode()
    if (requestedMode && requestedMode !== previousMode) {
      await switchProvider(requestedMode as WorkMode)
    }

    if ((parameters as { systemAudioTrace?: boolean }).systemAudioTrace) {
      setPipelineDebugEnabled(true)
      const completedRun = beginRun({
        mode: 'cloud_api',
        speechMs: 1_800,
        closeReason: 'silence',
        recognitionKind: 'finished',
      })
      if (completedRun !== null) {
        markQueued(completedRun)
        finishRun(completedRun, {
          asrMs: 340,
          llmMs: 220,
          overlayMs: 16,
          asrEngine: 'deepgram',
          asrModel: 'nova-3',
          aiProvider: 'server',
          aiModel: 'subtitle-translation',
          asrChars: 38,
          captionChars: 42,
        })
      }

      const failedRun = beginRun({
        mode: 'cloud_api',
        speechMs: 2_400,
        closeReason: 'dropout',
        recognitionKind: 'live',
        asrOnly: true,
      })
      if (failedRun !== null) failRun(failedRun, 'timeout', 'The recognition provider timed out')
    }

    return () => {
      clearPipelineTrace()
      setPipelineDebugEnabled(false)
      void systemAudioCleanup(previousMode)
    }
  },
} satisfies Meta<typeof SystemAudio>

async function systemAudioCleanup(previousMode: ReturnType<typeof getWorkMode>) {
  if (getWorkMode() !== previousMode) await switchProvider(previousMode)
}

export default meta
type Story = StoryObj<typeof meta>

export const IdleConfigured: Story = {
  parameters: {
    tauri: {
      commands: commands(),
      settings,
    },
  },
}

export const SourceDeviceDialog: Story = {
  parameters: {
    tauri: {
      commands: commands(),
      settings,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const row = await canvas.findByRole('button', { name: /^output device$/i })
    await waitFor(() => expect(row).toHaveTextContent('Storybook speakers'))
    await expect(bodyOf(canvasElement).queryByRole('dialog')).toBeNull()

    await userEvent.click(row)
    const body = bodyOf(canvasElement)
    const dialog = within(await body.findByRole('dialog', { name: /^output device$/i }))
    const device = await dialog.findByRole('button', { name: /^output device$/i })
    await waitFor(() => expect(device).toHaveTextContent('Storybook speakers'))
    await userEvent.click(device)
    await userEvent.click(await body.findByRole('button', { name: /^Storybook headphones$/ }))
    await waitFor(() => expect(device).toHaveTextContent('Storybook headphones'))

    await userEvent.click(dialog.getByRole('button', { name: /^close$/i }))
    await waitFor(() => expect(body.queryByRole('dialog')).toBeNull())
    await expect(row).toHaveTextContent('Storybook headphones')
  },
}

export const ProviderPickers: Story = {
  parameters: {
    systemAudioMode: 'cloud_api',
    tauri: {
      commands: commands(),
      settings: {
        ...settings,
        'cloudAsr.profiles': [asrProfile, secondAsrProfile],
        'cloudAsr.activeProfileId': asrProfile.id,
        'cloudAi.profiles': [aiProfile, secondAiProfile],
        'cloudAi.activeProfileId': aiProfile.id,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const body = bodyOf(canvasElement)
    const asr = await canvas.findByRole('button', { name: /^recognition$/i })
    // Following the Voice engine names it.
    await waitFor(() => expect(asr).toHaveTextContent('Auto (Deepgram)'))
    await waitFor(() => expect(asr).toBeEnabled())
    await userEvent.click(asr)
    await userEvent.click(await body.findByRole('button', { name: /Doubao ASR/ }))
    await waitFor(() => expect(asr).toHaveTextContent(/Doubao ASR/))

    const ai = await canvas.findByRole('button', { name: /^translation$/i })
    await userEvent.click(ai)
    await userEvent.click(await body.findByRole('button', { name: /claude-3\.5-sonnet/i }))
    await waitFor(() => expect(ai).toHaveTextContent(/claude-3\.5-sonnet/i))
  },
}

export const IncompleteSavedRecognitionProfile: Story = {
  parameters: {
    systemAudioMode: 'cloud_api',
    tauri: {
      commands: commands(),
      settings: {
        ...settings,
        'systemAudio.asrProfileId': incompleteAsrProfile.id,
        'cloudAsr.profiles': [asrProfile, incompleteAsrProfile],
        'cloudAsr.activeProfileId': asrProfile.id,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText('This recognition service is incomplete: no API key yet.')).toBeVisible()
    await expect(await canvas.findByRole('button', { name: /^start subtitles$/i })).toBeDisabled()
  },
}

export const CloudConfigured: Story = {
  parameters: {
    systemAudioMode: 'cloud_api',
    tauri: {
      commands: commands(),
      settings: {
        ...settings,
        'systemAudio.liveRecognitionEnabled': true,
      },
    },
  },
}

export const FluxLiveOnlyUkrainianSource: Story = {
  parameters: {
    systemAudioMode: 'cloud_api',
    tauri: {
      commands: commands(),
      settings: {
        ...settings,
        'systemAudio.sourceLanguage': 'uk',
        'systemAudio.liveRecognitionEnabled': false,
        'systemAudio.asrProfileId': fluxAsrProfile.id,
        'cloudAsr.profiles': [asrProfile, fluxAsrProfile],
        'cloudAsr.activeProfileId': asrProfile.id,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const start = await canvas.findByRole('button', { name: /^start subtitles$/i })
    await waitFor(() => expect(start).toBeEnabled())
    await expect(canvas.queryByText(/Deepgram Flux live subtitles support only Russian/i)).toBeNull()

    const captions = await canvas.findByRole('button', { name: /^configure captions$/i })
    await userEvent.click(captions)
    const body = bodyOf(canvasElement)
    const dialog = within(await body.findByRole('dialog', { name: /^captions$/i }))
    await expect(await dialog.findByRole('switch', { name: /^live computer-audio recognition$/i })).toBeDisabled()
    await expect(await dialog.findByText(/Deepgram Flux is for live subtitles only/i)).toBeVisible()
  },
}

export const PipelineDiagnostics: Story = {
  parameters: {
    systemAudioMode: 'cloud_api',
    systemAudioTrace: true,
    tauri: {
      commands: commands(),
      settings: {
        ...settings,
        'systemAudio.debugPipeline': true,
        'systemAudio.asrOnlyTest': true,
        'systemAudio.deepgramLeadingContext': true,
      },
    },
  },
  play: async ({ canvasElement }) => {
    // The saved switches show in the row summary with the dialog closed.
    const row = await within(canvasElement).findByRole('button', { name: /^configure diagnostics$/i })
    await waitFor(() => expect(row).toHaveTextContent('Pipeline debug · Recognition-only test · Deepgram overlap'))
    await expect(bodyOf(canvasElement).queryByRole('dialog')).toBeNull()

    // Every diagnostics switch keeps its own explanation next to it; the story protects all three pairs.
    const dialog = within(await openDiagnosticsDialog(canvasElement))
    const debug = dialog.getByRole('switch', { name: /^pipeline debug$/i })
    await expect(debug).toBeChecked()
    await expect(debug).toBeEnabled()
    await expect(dialog.getByText(/records each processing run/i)).toBeVisible()

    const asrOnly = dialog.getByRole('switch', { name: /^recognition-only test mode$/i })
    await expect(asrOnly).toBeChecked()
    await expect(dialog.getByText(/subtitles show raw recognition without translation/i)).toBeVisible()

    const overlap = dialog.getByRole('switch', { name: /^experimental: deepgram overlap$/i })
    await waitFor(() => expect(overlap).toBeChecked())
    await expect(overlap).toBeEnabled()
    await expect(dialog.getByText(/deepgram only: each fragment also gets the last second/i)).toBeVisible()
  },
}

export const DiagnosticsDialog: Story = {
  parameters: {
    systemAudioMode: 'cloud_api',
    tauri: {
      commands: commands(),
      settings,
    },
  },
  play: async ({ canvasElement }) => {
    const row = await within(canvasElement).findByRole('button', { name: /^configure diagnostics$/i })
    await waitFor(() => expect(row).toHaveTextContent(/Off$/))

    const dialogElement = await openDiagnosticsDialog(canvasElement)
    const dialog = within(dialogElement)
    const overlap = await dialog.findByRole('switch', { name: /^experimental: deepgram overlap$/i })
    await expect(overlap).not.toBeChecked()
    await userEvent.click(overlap)
    await waitFor(() => expect(overlap).toBeChecked())

    await userEvent.click(dialog.getByRole('button', { name: /^close$/i }))
    await waitFor(() => expect(bodyOf(canvasElement).queryByRole('dialog')).toBeNull())
    await expect(row).toHaveTextContent('Deepgram overlap')
  },
}

export const DiagnosticsOtherEngine: Story = {
  parameters: {
    systemAudioMode: 'cloud_api',
    tauri: {
      commands: commands(),
      settings: {
        ...settings,
        'systemAudio.debugPipeline': true,
        'cloudAsr.profiles': [{ ...asrProfile, id: 'storybook-doubao', provider: 'doubao_v2', model: 'Doubao-Seed-ASR-2.0' }],
        'cloudAsr.activeProfileId': 'storybook-doubao',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const dialog = within(await openDiagnosticsDialog(canvasElement))
    // The trace switch is saved on; only the Deepgram experiment is absent from the dialog.
    await expect(await dialog.findByRole('switch', { name: /^pipeline debug$/i })).toBeChecked()
    await expect(dialog.getByRole('switch', { name: /^recognition-only test mode$/i })).toBeVisible()
    await expect(dialog.queryByRole('switch', { name: /experimental: deepgram overlap/i })).toBeNull()
    await expect(dialog.queryByText(/deepgram only: each fragment also gets the last second/i)).toBeNull()
  },
}

export const LocalModelChoice: Story = {
  parameters: {
    systemAudioMode: 'cloud_api',
    tauri: {
      commands: commands(),
      settings: {
        ...settings,
        'systemAudio.liveRecognitionEnabled': true,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const body = bodyOf(canvasElement)
    const asr = await canvas.findByRole('button', { name: /^recognition$/i })
    await waitFor(() => expect(asr).toBeEnabled())
    await userEvent.click(asr)
    await expect(await body.findByText('Local models')).toBeVisible()
    await expect(body.getByText('Cloud services')).toBeVisible()
    await userEvent.click(body.getByRole('button', { name: /^SenseVoice Small$/ }))
    await waitFor(() => expect(asr).toHaveTextContent(/SenseVoice Small/))

    // Picking a local model moves the session's effective engine off the cloud.
    const captions = await canvas.findByRole('button', { name: /^configure captions$/i })
    await userEvent.click(captions)
    const dialog = within(await body.findByRole('dialog', { name: /^captions$/i }))
    await expect(await dialog.findByRole('switch', { name: /^show original and translation$/i })).toBeVisible()
    expect(dialog.queryByRole('switch', { name: /^live computer-audio recognition$/i })).toBeNull()
  },
}

export const SavedLocalModelMissing: Story = {
  parameters: {
    systemAudioMode: 'cloud_api',
    tauri: {
      commands: {
        ...commands(),
        list_downloaded_models: () => [
          { id: 'nemotron-asr-streaming-0.6b-gguf', name: 'Nemotron ASR Streaming 0.6B', complete: true },
        ],
      },
      settings: {
        ...settings,
        'systemAudio.asrEngine': 'local',
        'systemAudio.localModelId': 'sensevoice-small-gguf',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const asr = await canvas.findByRole('button', { name: /^recognition$/i })
    await waitFor(() => expect(asr).toHaveTextContent(/SenseVoice Small/))
    await expect(await canvas.findByText(/This model is not downloaded/)).toBeVisible()
    await expect(await canvas.findByRole('button', { name: /^start subtitles$/i })).toBeDisabled()
  },
}

export const LocalModelsListFailed: Story = {
  parameters: {
    systemAudioMode: 'cloud_api',
    tauri: {
      commands: {
        ...commands(),
        list_downloaded_models: () => { throw new Error('model list unavailable') },
      },
      settings: {
        ...settings,
        'systemAudio.asrEngine': 'local',
        'systemAudio.localModelId': 'sensevoice-small-gguf',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const asr = await canvas.findByRole('button', { name: /^recognition$/i })
    await waitFor(() => expect(asr).toHaveTextContent(/SenseVoice Small/))
    await expect(await canvas.findByText(/Could not check the downloaded models/)).toBeVisible()
    await expect(await canvas.findByRole('button', { name: /^start subtitles$/i })).toBeDisabled()
    await expect(await canvas.findByRole('button', { name: /^retry$/i })).toBeVisible()
  },
}

export const ServerLocalChoiceNeedsAi: Story = {
  parameters: {
    systemAudioMode: 'server',
    tauri: {
      commands: commands(),
      settings: {
        ...settings,
        'systemAudio.asrEngine': 'local',
        'systemAudio.localModelId': 'sensevoice-small-gguf',
        'cloudAi.profiles': [],
        'cloudAi.activeProfileId': '',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText(/translation runs through your own AI provider/)).toBeVisible()
    await expect(await canvas.findByRole('button', { name: /^start subtitles$/i })).toBeDisabled()
  },
}

export const OnlyAutoOffered: Story = {
  parameters: {
    systemAudioMode: 'server',
    tauri: {
      commands: { ...commands(), list_downloaded_models: () => [] },
      settings: {
        ...settings,
        'cloudAsr.profiles': [],
        'cloudAsr.activeProfileId': '',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText(/to choose another engine/i)).toBeVisible()
    await expect(canvas.getByRole('link', { name: /^voice engine$/i })).toHaveAttribute('href', '/voice-engine')
  },
}

export const SessionRunning: Story = {
  // The session outlives the page, so it is stopped here and not at the end of the play function.
  beforeEach: () => () => systemAudioSession.stop(),
  parameters: {
    systemAudioMode: 'cloud_api',
    tauri: {
      commands: {
        ...commands(),
        // The session waits for the id of the overlay it has shown.
        present_overlay: () => 1,
        update_overlay_state: () => undefined,
        // Stopping the session gets the microphone ready for dictation again.
        list_capture_endpoints: () => [],
      },
      settings,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const start = await canvas.findByRole('button', { name: /^start subtitles$/i })
    await waitFor(() => expect(start).toBeEnabled())
    await userEvent.click(start)

    await expect(await canvas.findByRole('button', { name: /^pause$/i })).toBeVisible()
    await expect(canvas.getByRole('button', { name: /^recognition$/i })).toBeDisabled()
    await expect(canvas.getByRole('button', { name: /^translation$/i })).toBeDisabled()
  },
}
