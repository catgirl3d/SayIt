import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, waitFor, within } from 'storybook/test'
import {
  diagnosticsWithGpu,
  diagnosticsWithTwoGpus,
  primaryModelId,
} from '@/storybook/localModelFixtures'
import { LocalModeAdvancedSection } from './LocalModeAdvancedSection'

const meta = {
  title: 'settings/LocalModeAdvancedSection',
  component: LocalModeAdvancedSection,
} satisfies Meta<typeof LocalModeAdvancedSection>

export default meta
type Story = StoryObj<typeof meta>

export const AdvancedEngineSettings: Story = {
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
