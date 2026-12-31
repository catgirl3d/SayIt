import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, waitFor, within } from 'storybook/test'
import { Card, CardContent } from '@/components/ui/card'
import { t } from '@/i18n'
import { getTauriJournal } from '@/storybook/tauriMock'
import AiServiceRow from './AiServiceRow'
import { useAiServiceChoice } from './useAiServiceChoice'

const SETTING_KEY = 'ask.aiProfileId'

const profiles = [
  // A long model name and host, to show how much room the footer line needs.
  { id: 'ai-active', provider: 'openai_compat', apiUrl: 'https://gateway.models.example.com/v1', apiKey: '[redacted]', model: 'deepseek-v4.1-flash' },
  { id: 'ai-other', provider: 'openai', apiUrl: 'https://api.openai.com/v1', apiKey: '[redacted]', model: 'gpt-5-mini' },
  { id: 'ai-incomplete', provider: 'openai', apiUrl: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o' },
]

const services = {
  'cloudAi.profiles': profiles,
  'cloudAi.activeProfileId': 'ai-active',
  'cloudAi.profilesMigrated': true,
}

function SavedChoiceRow() {
  const choice = useAiServiceChoice(SETTING_KEY)
  if (choice.loading) return null
  return (
    <Card>
      <CardContent className="divide-y p-0">
        {/* Stands for the settings above the footer. */}
        <div className="h-20" />
        <AiServiceRow choice={choice} missingText={t('askAi.serviceMissing')} />
      </CardContent>
    </Card>
  )
}

const meta = {
  title: 'aiService/AiServiceRow',
  component: SavedChoiceRow,
  parameters: { tauri: { settings: services } },
} satisfies Meta<typeof SavedChoiceRow>

export default meta
type Story = StoryObj<typeof meta>

const trigger = (canvasElement: HTMLElement) => (
  within(canvasElement).findByRole('button', { name: t('aiChoice.label') })
)

export const FollowsActiveService: Story = {
  play: async ({ canvasElement }) => {
    await expect(await trigger(canvasElement)).toHaveTextContent(t('aiChoice.followNamed', { name: 'deepseek-v4.1-flash' }))
  },
}

export const OwnService: Story = {
  parameters: { tauri: { settings: { ...services, [SETTING_KEY]: 'ai-other' } } },
  play: async ({ canvasElement }) => {
    await expect(await trigger(canvasElement)).toHaveTextContent('gpt-5-mini')
  },
}

export const ChooseService: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(await trigger(canvasElement))
    const body = within(document.body)
    // A provider that cannot run yet is not offered.
    await expect(body.queryByRole('button', { name: /^gpt-4o/ })).toBeNull()
    await userEvent.click(body.getByRole('button', { name: /^gpt-5-mini/ }))

    await waitFor(() => {
      const write = getTauriJournal().calls.find((call) => call.command === 'store_set')
      expect(write?.args).toEqual({ key: SETTING_KEY, value: 'ai-other' })
    })
    await expect(await trigger(canvasElement)).toHaveTextContent('gpt-5-mini')
  },
}

export const NoServices: Story = {
  parameters: {
    tauri: { settings: { ...services, 'cloudAi.profiles': [], 'cloudAi.activeProfileId': '' } },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText(t('askAi.serviceMissing'))).toBeVisible()
    await expect(canvas.getByRole('link', { name: t('aiChoice.setUp') })).toHaveAttribute('href', '/ai-service')
  },
}

export const Incomplete: Story = {
  parameters: { tauri: { settings: { ...services, [SETTING_KEY]: 'ai-incomplete' } } },
  play: async ({ canvasElement }) => {
    await expect(await within(canvasElement).findByText(t('aiChoice.incomplete'))).toBeVisible()
  },
}

export const Removed: Story = {
  parameters: { tauri: { settings: { ...services, [SETTING_KEY]: 'ai-removed' } } },
  play: async ({ canvasElement }) => {
    await expect(await within(canvasElement).findByText(t('aiChoice.removed'))).toBeVisible()
  },
}

export const LoadFailed: Story = {
  parameters: {
    tauri: {
      commands: {
        store_get: (args: unknown) => {
          if ((args as { key?: string } | undefined)?.key === SETTING_KEY) throw new Error('store read failed')
          return null
        },
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByRole('alert')).toHaveTextContent(t('aiChoice.loadError'))
    await expect(canvas.getByRole('button', { name: t('common.retry') })).toBeVisible()
  },
}

export const SaveFailed: Story = {
  parameters: {
    tauri: { commands: { store_set: () => { throw new Error('store write failed') } }, settings: services },
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(await trigger(canvasElement))
    await userEvent.click(within(document.body).getByRole('button', { name: /^gpt-5-mini/ }))

    await expect(await within(canvasElement).findByRole('alert')).toHaveTextContent(t('aiChoice.saveError'))
    await expect(await trigger(canvasElement)).toHaveTextContent(t('aiChoice.followNamed', { name: 'deepseek-v4.1-flash' }))
  },
}
