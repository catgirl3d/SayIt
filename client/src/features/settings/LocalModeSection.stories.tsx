import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, waitFor, within } from 'storybook/test'
import {
  availableModels,
  diagnosticsCpuOnly,
  diagnosticsWithGpu,
  diagnosticsWithTwoGpus,
  downloadedModels,
  gigaamDownloadedModels,
  gigaamVariantModels,
  mixedLanguageModels,
  primaryModelId,
  secondaryModelId,
} from '@/storybook/localModelFixtures'
import LocalModeSection from './LocalModeSection'
import { LocalModeAdvancedSection } from './LocalModeAdvancedSection'

const meta = {
  title: 'settings/LocalModeSection',
  component: LocalModeSection,
} satisfies Meta<typeof LocalModeSection>

export default meta
type Story = StoryObj<typeof meta>

export const ModelsReady: Story = {
  args: { speechLanguage: 'en' },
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

    const catalog = await canvas.findByRole('tabpanel')
    await expect(await within(catalog).findByText('Nemotron 3.5 ASR', { exact: true })).toBeVisible()
    await expect(await within(catalog).findByText('SenseVoice Small', { exact: true })).toBeVisible()
  },
}

export const FamilyVariantSwitcher: Story = {
  args: { speechLanguage: 'ru' },
  parameters: {
    tauri: {
      commands: {
        list_available_models: () => gigaamVariantModels,
        list_downloaded_models: () => gigaamDownloadedModels,
        gguf_asr_diagnostics: () => diagnosticsWithGpu,
      },
      settings: {
        'localAsr.modelId': 'gigaam-v3-e2e-rnnt-gguf',
        'localAsr.downloadSource': 'HuggingFace',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const tablist = await canvas.findByRole('tablist', { name: 'GigaAM variants' })
    await waitFor(() => {
      expect(within(tablist).getByRole('tab', { name: 'v3' })).toHaveAttribute('aria-selected', 'true')
    })

    await userEvent.click(within(tablist).getByRole('tab', { name: 'v4' }))
    await waitFor(() => {
      expect(within(tablist).getByRole('tab', { name: 'v4' })).toHaveAttribute('aria-selected', 'true')
    })

    const catalog = await canvas.findByRole('tabpanel')
    await expect(within(catalog).getByText('New', { exact: true })).toBeVisible()
    await expect(within(catalog).getByRole('button', { name: 'Download' })).toBeVisible()
    await expect(within(catalog).getByText('Active: v3', { exact: true })).toBeVisible()
  },
}

export const FamilyFilteredToOneVariant: Story = {
  args: { speechLanguage: 'ru' },
  parameters: {
    tauri: {
      commands: {
        list_available_models: () => gigaamVariantModels,
        list_downloaded_models: () => gigaamDownloadedModels,
        gguf_asr_diagnostics: () => diagnosticsWithGpu,
      },
      settings: {
        'localAsr.modelId': 'gigaam-v3-e2e-rnnt-gguf',
        'localAsr.downloadSource': 'HuggingFace',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByRole('tablist', { name: 'GigaAM variants' })

    await userEvent.type(canvas.getByRole('textbox', { name: 'Search model or language…' }), 'CTC')
    await waitFor(() => {
      expect(canvas.queryByRole('tablist', { name: 'GigaAM variants' })).toBeNull()
    })

    const catalog = await canvas.findByRole('tabpanel')
    await expect(within(catalog).getByText('GigaAM v3 CTC', { exact: true })).toBeVisible()
    await expect(within(catalog).queryByText('GigaAM', { exact: true })).toBeNull()
  },
}

export const FamilyVariantSelectionSurvivesFilter: Story = {
  args: { speechLanguage: 'ru' },
  parameters: {
    tauri: {
      commands: {
        list_available_models: () => gigaamVariantModels,
        list_downloaded_models: () => gigaamDownloadedModels,
        gguf_asr_diagnostics: () => diagnosticsWithGpu,
      },
      settings: {
        'localAsr.modelId': 'gigaam-v3-e2e-rnnt-gguf',
        'localAsr.downloadSource': 'HuggingFace',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const tablist = await canvas.findByRole('tablist', { name: 'GigaAM variants' })
    await userEvent.click(within(tablist).getByRole('tab', { name: 'v4' }))
    await waitFor(() => {
      expect(within(tablist).getByRole('tab', { name: 'v4' })).toHaveAttribute('aria-selected', 'true')
    })
    await expect(canvas.getByText('Active: v3', { exact: true })).toBeVisible()

    const search = canvas.getByRole('textbox', { name: 'Search model or language…' })
    await userEvent.type(search, 'CTC')
    await waitFor(() => {
      expect(canvas.queryByRole('tablist', { name: 'GigaAM variants' })).toBeNull()
    })
    const catalog = await canvas.findByRole('tabpanel')
    await expect(within(catalog).getByText('GigaAM v3 CTC', { exact: true })).toBeVisible()

    await userEvent.clear(search)
    const tablistAfterClear = await canvas.findByRole('tablist', { name: 'GigaAM variants' })
    await waitFor(() => {
      expect(within(tablistAfterClear).getByRole('tab', { name: 'v4' })).toHaveAttribute('aria-selected', 'true')
    })
    await expect(canvas.getByText('Active: v3', { exact: true })).toBeVisible()
  },
}

export const OtherLanguageSection: Story = {
  args: { speechLanguage: 'uk' },
  parameters: {
    tauri: {
      commands: {
        list_available_models: () => mixedLanguageModels,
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
    const catalog = await canvas.findByRole('tabpanel')
    await expect(await within(catalog).findByText('Supports Ukrainian', { exact: true })).toBeVisible()
    await expect(await within(catalog).findByText('Nemotron 3.5 ASR', { exact: true })).toBeVisible()
    await expect(within(catalog).queryByText('GigaAM', { exact: true })).toBeNull()
    await expect(within(catalog).queryByText('SenseVoice Small', { exact: true })).toBeNull()

    const toggle = await within(catalog).findByRole('button', { name: /Other languages/ })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(toggle)
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(await within(catalog).findByText('GigaAM', { exact: true })).toBeVisible()
    await expect(await within(catalog).findByText('SenseVoice Small', { exact: true })).toBeVisible()
  },
}

export const OtherLanguageSectionSelected: Story = {
  args: { speechLanguage: 'uk' },
  parameters: {
    tauri: {
      commands: {
        list_available_models: () => mixedLanguageModels,
        list_downloaded_models: () => gigaamDownloadedModels,
        gguf_asr_diagnostics: () => diagnosticsWithGpu,
      },
      settings: {
        'localAsr.modelId': 'gigaam-v3-e2e-rnnt-gguf',
        'localAsr.downloadSource': 'HuggingFace',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const catalog = await canvas.findByRole('tabpanel')
    await expect(await within(catalog).findByText('GigaAM', { exact: true })).toBeVisible()
    await expect(await within(catalog).findByText('Nemotron 3.5 ASR', { exact: true })).toBeVisible()
    await expect(within(catalog).queryByRole('button', { name: /Other languages/ })).toBeNull()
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
    const toggle = await canvas.findByRole('button', { name: /Engine & storage/ })
    await userEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'))

    const prefix = 'Intel Arc Graphics, NVIDIA RTX 4060 (8 GB VRAM)'
    await expect(await canvas.findByText((_, el) => (el?.textContent ?? '').startsWith(prefix), { selector: 'p' })).toBeVisible()
    await expect(canvasElement).not.toHaveTextContent(/\(R\)/)
    await expect(canvasElement).not.toHaveTextContent(/\(TM\)/)
    await expect(canvasElement).not.toHaveTextContent(/12th Gen Intel/)
  },
}

export const AdvancedEngineSettingsCollapsed: Story = {
  args: { speechLanguage: 'en' },
  render: () => <LocalModeAdvancedSection />,
  parameters: {
    tauri: {
      commands: {
        gguf_asr_diagnostics: () => diagnosticsWithGpu,
        get_models_dir: () => ({
          current: 'D:/Profiles/Storybook/Data/SayIt/models',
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
    const toggle = await canvas.findByRole('button', { name: /Engine & storage/ })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await waitFor(() => expect(toggle).toHaveTextContent('…/SayIt/models'))
    await expect(toggle).toHaveTextContent(/GPU · 30 minutes/)
    await expect(canvas.queryByRole('heading', { name: 'Compute backend' })).toBeNull()

    await userEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'))
    await expect(await canvas.findByRole('heading', { name: 'Compute backend' })).toBeVisible()
    await expect(await canvas.findByRole('heading', { name: 'Keep the model loaded' })).toBeVisible()
    await expect(await canvas.findByRole('heading', { name: 'Model storage location' })).toBeVisible()
    await expect(await canvas.findByText('D:/Profiles/Storybook/Data/SayIt/models', { exact: true })).toBeVisible()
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
    const toggle = await canvas.findByRole('button', { name: /Engine & storage/ })
    await userEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'))

    await expect(await canvas.findByText('Check failed', { exact: true })).toBeVisible()
    await expect(
      await canvas.findByText("Couldn't read the compute device status right now. Leave this on Auto and try again later.", { exact: true }),
    ).toBeVisible()
  },
}
