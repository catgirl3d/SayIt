import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import SpeechLanguageSelect from './SpeechLanguageSelect'

const meta = {
  title: 'components/SpeechLanguageSelect',
  component: SpeechLanguageSelect,
  parameters: { layout: 'centered' },
} satisfies Meta<typeof SpeechLanguageSelect>

export default meta
type Story = StoryObj<typeof meta>

export const Automatic: Story = {
  args: {
    value: 'auto',
    onChange: () => undefined,
  },
}

export const German: Story = {
  args: {
    value: 'de',
    onChange: fn(),
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.click(canvas.getByRole('button', { name: 'German' }))
    // The open list also contains the trigger, so take the option rendered last.
    const options = await body.findAllByRole('button', { name: 'German' })
    const option = options[options.length - 1]
    await expect(option).toBeVisible()
    await userEvent.click(option)
    await expect(args.onChange).toHaveBeenCalledWith('de')
  },
}

export const Chinese: Story = {
  args: {
    value: 'zh',
    onChange: () => undefined,
  },
}

export const Disabled: Story = {
  args: {
    value: 'en',
    onChange: () => undefined,
    disabled: true,
  },
}
