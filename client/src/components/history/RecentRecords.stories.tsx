import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { Card, CardContent } from '@/components/ui/card'
import { t } from '@/i18n'
import { RecentRecords } from './RecentRecords'

const recent = { error: false, hasMore: false, loadMore: fn(), reload: fn() }

const meta = {
  title: 'components/history/RecentRecords',
  component: RecentRecords,
  args: {
    title: 'Recent translations',
    loadFailedText: "Couldn't load your recent translations.",
    recent,
    children: (
      <Card>
        <CardContent className="px-6 py-4 text-sm">A record of the list</CardContent>
      </Card>
    ),
  },
} satisfies Meta<typeof RecentRecords>

export default meta
type Story = StoryObj<typeof meta>

export const List: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('link', { name: t('history.openAll') })).toHaveAttribute('href', '/history')
    await expect(canvas.queryByRole('button', { name: t('history.loadMore') })).toBeNull()
  },
}

export const MoreToLoad: Story = {
  args: { recent: { ...recent, hasMore: true } },
  play: async ({ args, canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: t('history.loadMore') }))
    await expect(args.recent.loadMore).toHaveBeenCalled()
  },
}

export const LoadFailed: Story = {
  args: { recent: { ...recent, error: true } },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('alert')).toHaveTextContent("Couldn't load your recent translations.")
    await userEvent.click(canvas.getByRole('button', { name: t('common.retry') }))
    await expect(args.recent.reload).toHaveBeenCalled()
  },
}
