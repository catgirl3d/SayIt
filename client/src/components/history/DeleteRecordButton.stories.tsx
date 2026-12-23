import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { t } from '@/i18n'
import { DeleteRecordButton } from './DeleteRecordButton'

const meta = {
  title: 'components/history/DeleteRecordButton',
  component: DeleteRecordButton,
  args: { onClick: fn() },
} satisfies Meta<typeof DeleteRecordButton>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  play: async ({ args, canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: t('record.delete') }))
    await expect(args.onClick).toHaveBeenCalledTimes(1)
  },
}
