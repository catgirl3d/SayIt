import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, spyOn, userEvent, within } from 'storybook/test'
import { t } from '@/i18n'
import type { HistoryRecord } from '@/services/store'
import TranslationList from './TranslationList'

function translation(
  id: string,
  timestamp: number,
  original: string,
  translated: string,
  processName?: string,
): HistoryRecord {
  return {
    id,
    timestamp,
    intent: 'translate',
    asrText: original,
    llmText: translated,
    asrMs: 0,
    llmMs: 640,
    durationSec: 0,
    charCount: translated.length,
    processName,
  }
}

// Relative to now: the story asserts the "today" and "yesterday" headings.
const today = new Date()
today.setHours(8, 11, 0, 0)
const yesterday = new Date(today)
yesterday.setDate(yesterday.getDate() - 1)

const LONG_MARKER = 'prompt cache'

function isJsdom(): boolean {
  return typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)
}

const meta = {
  title: 'translate/TranslationList',
  component: TranslationList,
  args: {
    onDelete: fn(),
    records: [
      translation('today', today.getTime(), 'Der Zug ist pünktlich.', 'Поїзд прибуває вчасно.', 'firefox.exe'),
      translation('yesterday', yesterday.getTime(), 'See you on Friday.', 'Побачимося в п’ятницю.', 'Telegram.exe'),
    ],
  },
} satisfies Meta<typeof TranslationList>

export default meta
type Story = StoryObj<typeof meta>

export const TwoDays: Story = {
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const headings = canvas.getAllByRole('heading', { level: 3 })
    await expect(headings[0]).toHaveTextContent(t('record.today'))
    await expect(headings[1]).toHaveTextContent(t('record.yesterday'))

    await userEvent.click(canvas.getAllByRole('button', { name: t('record.delete') })[1])
    await expect(args.onDelete).toHaveBeenCalledWith(args.records[1])
  },
}

export const LongText: Story = {
  args: {
    records: [translation(
      'long',
      new Date(2026, 2, 10, 8, 11).getTime(),
      `The ${LONG_MARKER} is dropped whenever the beginning of the request changes. ${'Every later token is then processed again, which costs both time and money. '.repeat(6)}`,
      `Кеш промпта скидається щоразу, коли змінюється початок запиту. ${'Тоді всі наступні токени обробляються знову, а це коштує і часу, і грошей. '.repeat(6)}`,
      'firefox.exe',
    )],
  },
  // jsdom has no layout, so nothing would ever be cut there; a real browser uses its real geometry.
  beforeEach: () => {
    if (!isJsdom()) return undefined
    const spy = spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(
      function (this: Element) {
        return this.textContent?.includes(LONG_MARKER) ? 1000 : 0
      },
    )
    return () => spy.mockRestore()
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const toggle = await canvas.findByRole('button', { name: t('common.expand') })

    await userEvent.click(toggle)
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(toggle).toHaveTextContent(t('common.collapse'))

    await userEvent.click(toggle)
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  },
}

export const LineBreaksAndLongWord: Story = {
  args: {
    records: [translation(
      'breaks',
      new Date(2026, 2, 10, 8, 11).getTime(),
      `Shopping list:\n- bread\n- ${'Donaudampfschifffahrtsgesellschaft'.repeat(4)}`,
      'Список покупок:\n- хліб\n- молоко',
      'notepad.exe',
    )],
  },
}

export const WithoutProcessName: Story = {
  args: {
    records: [translation('unknown', new Date(2026, 2, 10, 8, 11).getTime(), 'Guten Morgen.', 'Доброго ранку.')],
  },
  play: async ({ canvasElement }) => {
    const time = canvasElement.querySelector('time')!
    await expect(time.parentElement!.textContent).toBe(`${t('record.originalLabel')} · ${time.textContent}`)
  },
}
