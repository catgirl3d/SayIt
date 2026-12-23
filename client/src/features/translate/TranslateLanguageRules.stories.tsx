import { useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { t } from '@/i18n'
import type { TranslateLanguages } from '@/services/translate/translateLanguages'
import TranslateLanguageRules from './TranslateLanguageRules'

function Controlled({ languages, onChange }: {
  languages: TranslateLanguages
  onChange: (languages: TranslateLanguages) => void
}) {
  const [current, setCurrent] = useState(languages)
  return (
    <TranslateLanguageRules
      languages={current}
      onChange={(next) => {
        setCurrent(next)
        onChange(next)
      }}
    />
  )
}

const meta = {
  title: 'translate/TranslateLanguageRules',
  component: TranslateLanguageRules,
  args: {
    languages: { main: 'uk', alt: 'en' },
    onChange: fn(),
  },
  render: (args) => <Controlled {...args} />,
} satisfies Meta<typeof TranslateLanguageRules>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}

export const OtherPair: Story = {
  args: {
    languages: { main: 'de', alt: 'pl' },
  },
}

export const PickingTheOtherLanguageSwaps: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: t('translate.otherLanguages') }))
    const options = within(document.body).getAllByRole('button', { name: t('local.lang.en') })
    await userEvent.click(options[options.length - 1])

    await expect(args.onChange).toHaveBeenCalledWith({ main: 'en', alt: 'uk' })
    await expect(canvas.getByRole('button', { name: t('local.lang.en') }).textContent).toContain(t('local.lang.uk'))
  },
}
