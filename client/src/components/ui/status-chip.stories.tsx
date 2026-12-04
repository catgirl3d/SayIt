import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, within } from 'storybook/test'
import { formatLatency } from '@/services/settings/aiProviderCatalog'
import { StatusChip } from './status-chip'

const meta = {
  title: 'ui/status-chip',
  component: StatusChip,
  args: {
    tone: 'neutral',
    children: 'Works',
  },
  parameters: {
    layout: 'centered',
  },
} satisfies Meta<typeof StatusChip>

export default meta
type Story = StoryObj<typeof meta>

export const Tones: Story = {
  render: () => (
    <div className="flex flex-wrap items-center gap-2">
      <StatusChip tone="neutral">Untested</StatusChip>
      <StatusChip tone="success">Works</StatusChip>
      <StatusChip tone="warning">Testing</StatusChip>
      <StatusChip tone="danger">Not working</StatusChip>
    </div>
  ),
}

export const WithHint: Story = {
  args: {
    tone: 'success',
    hint: 'Checked just now; green means the result is still fresh.',
    children: formatLatency(1234),
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.hover(within(canvasElement).getByText(formatLatency(1234)))
    await expect(
      await body.findByText('Checked just now; green means the result is still fresh.'),
    ).toBeVisible()
  },
}

export const Latency: Story = {
  args: {
    tone: 'success',
    children: formatLatency(1234),
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText(formatLatency(1234))).toBeVisible()
  },
}
