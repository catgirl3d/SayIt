import { useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, waitFor, within } from 'storybook/test'
import { Card, CardContent } from '@/components/ui/card'
import { ChoiceFooter, InlineChoice } from './ChoiceFooter'

const engines = [
  { value: '', label: 'Auto (Deepgram)' },
  { value: 'local', label: 'SenseVoice Small', group: 'Local models' },
  { value: 'cloud', label: 'Deepgram', secondary: 'nova-3', group: 'Cloud services' },
]
const providers = [
  { value: '', label: 'Active (deepseek-v4.1-flash)', secondary: 'gateway.models.example.com' },
  { value: 'other', label: 'gpt-5-mini', secondary: 'OpenAI' },
]

function FooterDemo({ locked = false, notice }: { locked?: boolean; notice?: string }) {
  const [engine, setEngine] = useState('')
  const [provider, setProvider] = useState('')
  return (
    <Card>
      <CardContent className="divide-y p-0">
        {/* Stands for the settings above the footer. */}
        <div className="h-20" />
        <ChoiceFooter notices={notice && <p role="alert" className="text-destructive">{notice}</p>}>
          <InlineChoice label="Recognition" value={engine} options={engines} onChange={setEngine} disabled={locked} />
          <InlineChoice label="Translation" value={provider} options={providers} onChange={setProvider} disabled={locked} />
        </ChoiceFooter>
      </CardContent>
    </Card>
  )
}

const meta = {
  title: 'components/ChoiceFooter',
  component: FooterDemo,
} satisfies Meta<typeof FooterDemo>

export default meta
type Story = StoryObj<typeof meta>

export const TwoChoices: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const engine = canvas.getByRole('button', { name: 'Recognition' })
    await userEvent.click(engine)
    await userEvent.click(within(document.body).getByRole('button', { name: 'SenseVoice Small' }))
    await waitFor(() => expect(engine).toHaveTextContent('SenseVoice Small'))
    await expect(canvas.getByRole('button', { name: 'Translation' })).toHaveTextContent('Active (deepseek-v4.1-flash)')
  },
}

export const Locked: Story = {
  args: { locked: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('button', { name: 'Recognition' })).toBeDisabled()
    await expect(canvas.getByRole('button', { name: 'Translation' })).toBeDisabled()
  },
}

export const WithNotice: Story = {
  args: { notice: 'This model is not downloaded.' },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('alert')).toHaveTextContent('This model is not downloaded.')
  },
}
