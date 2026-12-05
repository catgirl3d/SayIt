import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, within } from 'storybook/test'
import {
  availableModels,
  diagnosticsCpuOnly,
  diagnosticsWithGpu,
  diagnosticsWithTwoGpus,
  downloadedModels,
  primaryModelId,
  secondaryModelId,
} from '@/storybook/localModelFixtures'
import LocalModeSection, { LocalModeAdvancedSection } from './LocalModeSection'

const meta = {
  title: 'settings/LocalModeSection',
  component: LocalModeSection,
} satisfies Meta<typeof LocalModeSection>

export default meta
type Story = StoryObj<typeof meta>

export const ModelsReady: Story = {
  args: { speechLanguage: 'uk' },
  parameters: {
    tauri: {
      commands: {
        list_available_models: () => availableModels,
        list_downloaded_models: () => downloadedModels,
        gguf_asr_diagnostics: () => diagnosticsWithGpu,
      },
      settings: {
        'localAsr.modelId': primaryModelId,
        'localAsr.downloadSource': 'HuggingFace',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const label = await canvas.findByText('Hardware acceleration', { exact: true })
    const card = label.closest<HTMLElement>('div.rounded-lg')
    if (!card) throw new Error('Hardware acceleration card was not found')

    await expect(await within(card).findByText('NVIDIA RTX 4060 (8 GB VRAM)', { exact: true })).toBeVisible()
    await expect(within(card).getByText('GPU', { exact: true })).toBeVisible()
    await expect(card).not.toHaveTextContent(/CPU/)
    await expect(canvasElement).not.toHaveTextContent(/12th Gen Intel/)
  },
}

export const CatalogUnavailable: Story = {
  args: { speechLanguage: 'en' },
  parameters: {
    tauri: {
      commands: {
        list_available_models: () => { throw new Error('model catalog unavailable') },
        list_downloaded_models: () => [],
        gguf_asr_diagnostics: () => diagnosticsCpuOnly,
      },
      settings: {
        'localAsr.modelId': secondaryModelId,
        'localAsr.downloadSource': 'HuggingFace',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const label = await canvas.findByText('Hardware acceleration', { exact: true })
    const card = label.closest<HTMLElement>('div.rounded-lg')
    if (!card) throw new Error('Hardware acceleration card was not found')

    await expect(await within(card).findByText('Processor (CPU)', { exact: true })).toBeVisible()
    await expect(within(card).getByText('CPU', { exact: true })).toBeVisible()
  },
}

export const DiagnosticsUnavailable: Story = {
  args: { speechLanguage: 'en' },
  parameters: {
    tauri: {
      commands: {
        list_available_models: () => availableModels,
        list_downloaded_models: () => downloadedModels,
        gguf_asr_diagnostics: () => { throw new Error('diagnostics unavailable') },
      },
      settings: {
        'localAsr.modelId': primaryModelId,
        'localAsr.downloadSource': 'HuggingFace',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const label = await canvas.findByText('Current model', { exact: true })
    const card = label.closest<HTMLElement>('div.rounded-lg')
    if (!card) throw new Error('Current model card was not found')
    await within(card).findByText('Nemotron 3.5 ASR', { exact: true })
    await expect(canvas.queryByText('Hardware acceleration')).toBeNull()
  },
}

export const AdvancedEngineSettings: Story = {
  args: { speechLanguage: 'en' },
  render: () => <LocalModeAdvancedSection />,
  parameters: {
    tauri: {
      commands: {
        gguf_asr_diagnostics: () => diagnosticsWithTwoGpus,
        get_models_dir: () => ({
          current: 'D:/SayIt/models',
          default_dir: 'C:/Users/Storybook/AppData/Local/SayIt/models',
          is_custom: true,
        }),
      },
      settings: {
        'localAsr.modelId': primaryModelId,
        'localAsr.accelerator': 'gpu',
        'localAsr.unloadIdleMinutes': 30,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const prefix = 'Intel Arc Graphics, NVIDIA RTX 4060 (8 GB VRAM)'
    await expect(await canvas.findByText((_, el) => (el?.textContent ?? '').startsWith(prefix), { selector: 'p' })).toBeVisible()
    await expect(canvasElement).not.toHaveTextContent(/\(R\)/)
    await expect(canvasElement).not.toHaveTextContent(/\(TM\)/)
    await expect(canvasElement).not.toHaveTextContent(/12th Gen Intel/)
  },
}

export const AdvancedEngineSettingsDiagnosticsError: Story = {
  args: { speechLanguage: 'en' },
  render: () => <LocalModeAdvancedSection />,
  parameters: {
    tauri: {
      commands: {
        gguf_asr_diagnostics: () => { throw new Error('diagnostics unavailable') },
        get_models_dir: () => ({
          current: 'D:/SayIt/models',
          default_dir: 'C:/Users/Storybook/AppData/Local/SayIt/models',
          is_custom: true,
        }),
      },
      settings: {
        'localAsr.modelId': primaryModelId,
        'localAsr.accelerator': 'gpu',
        'localAsr.unloadIdleMinutes': 30,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText('Check failed', { exact: true })).toBeVisible()
    await expect(
      await canvas.findByText("Couldn't read the compute device status right now. Leave this on Auto and try again later.", { exact: true }),
    ).toBeVisible()
  },
}
