import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, within } from 'storybook/test'
import { AnswerText } from './AnswerText'

const meta = {
  title: 'components/AnswerText',
  component: AnswerText,
  decorators: [
    (Story) => (
      <div className="max-w-xl p-6 text-sm leading-relaxed text-foreground/75">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AnswerText>

export default meta
type Story = StoryObj<typeof meta>

export const Paragraphs: Story = {
  args: {
    text: 'Paris is the capital of France.\nIt is also the largest city in the country.\n\nIt has held that role for most of the last thousand years.',
  },
}

export const NumberedList: Story = {
  args: {
    text: `The best time depends on what you want to see:

1. Spring: mild weather, parks in bloom and fewer people in the museums than in summer, so it suits a first visit.

2. Summer: long evenings and open-air events, but also the highest prices and the longest queues of the year.

10. Winter: short days, low prices.

Tell me your dates and I can be more specific.`,
  },
  play: async ({ canvasElement }) => {
    const items = within(canvasElement).getAllByRole('listitem')
    await expect(items).toHaveLength(3)
    await expect(items[2]).toHaveTextContent('10. Winter: short days, low prices.')
  },
}

export const NestedBullets: Story = {
  args: {
    text: '1. Tea\n   - green, brewed for two or three minutes in water that is no longer boiling\n   - black\n2. Coffee',
  },
}

export const UnrecognizedText: Story = {
  args: {
    text: `**Bold** and \`code\` stay as they came.\n\n${'pneumonoultramicroscopicsilicovolcanoconiosis'.repeat(3)}`,
  },
}
