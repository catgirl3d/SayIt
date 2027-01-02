import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, waitFor, within } from 'storybook/test'
import {
  availableModels,
  diagnosticsCpuOnly,
  diagnosticsWithGpu,
  downloadedModels,
  gigaamDownloadedModels,
  gigaamVariantModels,
  mixedLanguageModels,
  primaryModelId,
  secondaryModelId,
} from '@/storybook/localModelFixtures'
import LocalModeSection from './LocalModeSection'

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

    await userEvent.click(within(catalog).getByRole('button', { name: 'Delete' }))
    const dialog = await within(canvasElement.ownerDocument.body).findByRole('dialog')
    await expect(within(dialog).getByText(/Nemotron 3\.5 ASR/)).toBeVisible()
    await expect(within(dialog).queryByText(/Nemotron ASR Streaming/)).toBeNull()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() =>
      expect(within(canvasElement.ownerDocument.body).queryByRole('dialog')).toBeNull(),
    )
  },
}

const bothModelsDownloaded = [
  ...downloadedModels,
  {
    id: secondaryModelId,
    name: 'SenseVoice Small',
    model_type: 'gguf',
    total_size_bytes: 310 * 1024 * 1024,
    path: 'C:/Users/Storybook/AppData/Local/SayIt/models/sensevoice',
    complete: true,
  },
]

// The preload never settles, so the status banner stays on screen for the assertions.
export const PreloadingModel: Story = {
  args: { speechLanguage: 'en' },
  parameters: {
    tauri: {
      commands: {
        list_available_models: () => availableModels,
        list_downloaded_models: () => bothModelsDownloaded,
        gguf_asr_diagnostics: () => diagnosticsWithGpu,
        preload_local_model: () => new Promise<string>(() => undefined),
      },
      settings: {
        'localAsr.modelId': secondaryModelId,
        'localAsr.downloadSource': 'HuggingFace',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const catalog = await canvas.findByRole('tabpanel')
    await userEvent.click(await within(catalog).findByText('Nemotron 3.5 ASR', { exact: true }))

    const banner = await canvas.findByText(/Loading "Nemotron 3\.5 ASR"…/)
    await expect(banner).toBeVisible()
    await expect(banner).not.toHaveTextContent('Nemotron ASR Streaming')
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
    await expect(within(tablist).getByRole('tab', { name: 'Multilingual v2' })).toBeVisible()
    await expect(within(tablist).getByRole('tab', { name: 'Multilingual v2 Fast' })).toBeVisible()

    await userEvent.click(within(tablist).getByRole('tab', { name: 'Multilingual v2' }))
    await waitFor(() => {
      expect(within(tablist).getByRole('tab', { name: 'Multilingual v2' })).toHaveAttribute(
        'aria-selected',
        'true',
      )
    })
    const multilingualCatalog = await canvas.findByRole('tabpanel')
    await expect(within(multilingualCatalog).getByText('789 MB', { exact: true })).toBeVisible()

    await userEvent.click(within(tablist).getByRole('tab', { name: 'Multilingual v2 Fast' }))
    await waitFor(() => {
      expect(within(tablist).getByRole('tab', { name: 'Multilingual v2 Fast' })).toHaveAttribute(
        'aria-selected',
        'true',
      )
    })
    const multilingualFastCatalog = await canvas.findByRole('tabpanel')
    await expect(within(multilingualFastCatalog).getByText('444 MB', { exact: true })).toBeVisible()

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
