import { fireEvent } from '@testing-library/react'
import type { ReactNode } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, waitFor, within } from 'storybook/test'
import { t } from '@/i18n'
import { getTauriJournal } from '@/storybook/tauriMock'
import OverlayAnswerCard from './OverlayAnswerCard'

const LONG_ANSWER = [
  'Here is a short overview of how the process works.',
  '',
  '1. The microphone captures your question.',
  '2. Speech recognition turns it into text.',
  '3. The selected AI provider receives the question and returns an answer.',
  '4. The answer appears in this card, and nothing is typed into the target app.',
  '',
  'A longer answer keeps the header and the close button visible while this area scrolls.',
  'It can contain multiple line breaks and paragraphs without losing its formatting.',
].join('\n')

const LONG_UNBROKEN = `https://example.com/${'very-long-path-segment-'.repeat(12)}?query=${'value'.repeat(30)}`

const SELECTION_TRANSLATION = [
  'The quick brown fox jumps over the lazy dog.',
  '',
  'A second paragraph shows how a translation of several paragraphs keeps its layout.',
  '',
  'The last paragraph stays readable while the card scrolls.',
].join('\n')

function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="h-[244px] w-[600px] overflow-hidden bg-black">
      <div className="pointer-events-none flex h-full items-end justify-center pb-4">
        {children}
      </div>
    </div>
  )
}

const meta = {
  title: 'overlay/OverlayAnswerCard',
  component: OverlayAnswerCard,
  args: {
    phase: 'pending',
    question: 'What is the capital of France?',
    answer: '',
    errorTitle: '',
    errorDetail: '',
    onDismiss: fn(),
  },
  parameters: {
    layout: 'centered',
    tauri: {
      commands: {
        append_debug_log: () => undefined,
        copy_text: () => undefined,
      },
    },
  },
  render: (args) => (
    <Frame>
      <OverlayAnswerCard {...args} />
    </Frame>
  ),
} satisfies Meta<typeof OverlayAnswerCard>

export default meta
type Story = StoryObj<typeof meta>

export const Pending: Story = {}

export const ShortAnswer: Story = {
  args: {
    phase: 'ready',
    answer: 'Paris is the capital of France.',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    fireEvent.click(await canvas.findByRole('button', { name: t('overlay.copyText') }))

    await waitFor(() => {
      const call = getTauriJournal().calls.find((entry) => entry.command === 'copy_text')
      expect(call).toBeTruthy()
      expect((call?.args as { text?: string } | undefined)?.text).toBe('Paris is the capital of France.')
    })
    expect(await canvas.findByText('Paris is the capital of France.')).toBeTruthy()
    expect(await canvas.findByRole('button', { name: t('overlay.copied') })).toBeTruthy()
  },
}

export const LongAnswer: Story = {
  args: {
    phase: 'ready',
    answer: LONG_ANSWER,
  },
}

export const LongUnbrokenAnswer: Story = {
  args: {
    phase: 'ready',
    answer: LONG_UNBROKEN,
  },
}

export const SelectionResult: Story = {
  args: {
    kind: 'selection',
    phase: 'ready',
    question: 'translate',
    answer: SELECTION_TRANSLATION,
  },
}

export const Translation: Story = {
  args: {
    kind: 'translation',
    phase: 'ready',
    question: 'Der schnelle braune Fuchs springt über den faulen Hund.',
    answer: SELECTION_TRANSLATION,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('heading', { name: t('overlay.translationTitle') })).toBeTruthy()
    await expect(canvas.getByRole('button', { name: t('overlay.dismissTranslation') })).toBeTruthy()
  },
}

export const ErrorSetup: Story = {
  args: {
    phase: 'error',
    errorTitle: t('ask.setupTitle'),
    errorDetail: t('ask.setupDetail'),
  },
}

export const ErrorFailure: Story = {
  args: {
    phase: 'error',
    errorTitle: t('ask.failedTitle'),
    errorDetail: t('err.provider.emptyCompletion'),
  },
}

export const CopyFailed: Story = {
  args: {
    phase: 'ready',
    answer: 'Paris is the capital of France.',
  },
  parameters: {
    tauri: {
      commands: {
        append_debug_log: () => undefined,
        copy_text: () => {
          throw new Error('Clipboard unavailable')
        },
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    fireEvent.click(await canvas.findByRole('button', { name: t('overlay.copyText') }))

    await waitFor(() => {
      expect(getTauriJournal().calls.some((entry) => entry.command === 'append_debug_log')).toBe(true)
    })
    expect(await canvas.findByText('Paris is the capital of France.')).toBeTruthy()
    expect(await canvas.findByRole('button', { name: t('overlay.copyText') })).toBeTruthy()
  },
}

export const CloseAction: Story = {
  args: {
    phase: 'ready',
    answer: 'Paris is the capital of France.',
    onDismiss: fn(),
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    fireEvent.click(await canvas.findByRole('button', { name: t('overlay.dismissAnswer') }))

    await expect(args.onDismiss).toHaveBeenCalledTimes(1)
  },
}
