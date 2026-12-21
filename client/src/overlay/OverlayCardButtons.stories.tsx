import { fireEvent } from '@testing-library/react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, within } from 'storybook/test'
import { t } from '@/i18n'
import { OverlayCardCloseButton, OverlayCardCopyButton } from './OverlayCardButtons'

const meta = {
  title: 'overlay/OverlayCardButtons',
  component: OverlayCardCopyButton,
  args: {
    copied: false,
    onClick: fn(),
  },
  parameters: {
    layout: 'centered',
  },
  decorators: [
    (Story) => (
      <div className="bg-black p-4">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof OverlayCardCopyButton>

export default meta
type Story = StoryObj<typeof meta>

export const Close: Story = {
  render: (args) => (
    <OverlayCardCloseButton onClick={args.onClick} ariaLabel={t('overlay.dismissAnswer')} />
  ),
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    fireEvent.click(await canvas.findByRole('button', { name: t('overlay.dismissAnswer') }))

    await expect(args.onClick).toHaveBeenCalledTimes(1)
  },
}

export const Copy: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    fireEvent.click(await canvas.findByRole('button', { name: t('overlay.copyText') }))

    await expect(args.onClick).toHaveBeenCalledTimes(1)
  },
}

export const Copied: Story = {
  args: {
    copied: true,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    expect(await canvas.findByRole('button', { name: t('overlay.copied') })).toBeTruthy()
  },
}
