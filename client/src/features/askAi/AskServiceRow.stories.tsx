import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, within } from 'storybook/test'
import { t } from '@/i18n'
import type { RuntimeAiConfig } from '@/services/aiRuntimeConfig'
import { providerLabel } from '@/services/settings/aiProviderCatalog'
import AskServiceRow from './AskServiceRow'

const configured: RuntimeAiConfig = {
  provider: 'openai',
  apiUrl: 'https://api.openai.com',
  apiKey: '[redacted]',
  model: 'gpt-4o-mini',
  reasoningEffort: '',
  serviceTier: '',
}

const meta = {
  title: 'askAi/AskServiceRow',
  component: AskServiceRow,
  args: {
    config: configured,
  },
} satisfies Meta<typeof AskServiceRow>

export default meta
type Story = StoryObj<typeof meta>

export const Configured: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(`${providerLabel('openai')} · gpt-4o-mini`)).toBeVisible()
    await expect(canvas.getByRole('button', { name: t('askAi.serviceChange') })).toBeVisible()
  },
}

export const KeylessWithoutModel: Story = {
  args: {
    config: {
      ...configured,
      provider: 'ollama',
      apiUrl: 'http://127.0.0.1:11434',
      apiKey: '',
      model: '',
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(providerLabel('ollama'))).toBeVisible()
    await expect(canvas.queryByText(t('askAi.serviceMissing'))).toBeNull()
  },
}

export const Missing: Story = {
  args: {
    config: {
      ...configured,
      provider: 'openai_compat',
      apiUrl: '',
      apiKey: '',
      model: '',
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(t('askAi.serviceMissing'))).toBeVisible()
    await expect(canvas.getByRole('button', { name: t('askAi.serviceSetUp') })).toBeVisible()
  },
}
