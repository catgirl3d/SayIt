import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, within } from 'storybook/test'
import { t } from '@/i18n'
import type { RuntimeAiConfig } from '@/services/aiRuntimeConfig'
import TranslateServiceRow from './TranslateServiceRow'

const configured: RuntimeAiConfig = {
  provider: 'openai',
  apiUrl: 'https://api.openai.com',
  apiKey: '[redacted]',
  model: 'gpt-4o-mini',
  reasoningEffort: '',
  serviceTier: '',
}

const meta = {
  title: 'translate/TranslateServiceRow',
  component: TranslateServiceRow,
  args: {
    config: configured,
    dedicated: false,
  },
} satisfies Meta<typeof TranslateServiceRow>

export default meta
type Story = StoryObj<typeof meta>

export const ActiveService: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(t('translate.service', { service: 'OpenAI · gpt-4o-mini' }))).toBeVisible()
    await expect(canvas.getByRole('link', { name: t('translate.serviceChange') })).toHaveAttribute('href', '/ai-service')
  },
}

export const SelectionEditService: Story = {
  args: {
    dedicated: true,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('link', { name: t('translate.serviceChange') }))
      .toHaveAttribute('href', '/ai-instructions')
  },
}

export const Missing: Story = {
  args: {
    config: { ...configured, apiKey: '' },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(t('translate.serviceMissing'))).toBeVisible()
    await expect(canvas.getByRole('link', { name: t('translate.serviceSetUp') })).toBeVisible()
  },
}
