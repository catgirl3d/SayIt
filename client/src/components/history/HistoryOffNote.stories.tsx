import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, within } from 'storybook/test'
import { t } from '@/i18n'
import { HistoryOffNote } from './HistoryOffNote'

const meta = {
  title: 'components/history/HistoryOffNote',
  component: HistoryOffNote,
  args: { text: 'History is off, so new translations are not saved.' },
} satisfies Meta<typeof HistoryOffNote>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  play: async ({ canvasElement }) => {
    const link = within(canvasElement).getByRole('link', { name: t('history.turnOn') })
    await expect(link).toHaveAttribute('href', '/general')
  },
}
