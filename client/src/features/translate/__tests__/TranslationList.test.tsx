// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocale, t } from '@/i18n'
import type { HistoryRecord } from '@/services/store'
import TranslationList from '../TranslationList'

const { copyTextMock } = vi.hoisted(() => ({ copyTextMock: vi.fn() }))
vi.mock('@/services/bridge', () => ({ copyText: copyTextMock }))

function record(id: string, overrides: Partial<HistoryRecord> = {}): HistoryRecord {
  return {
    id,
    timestamp: new Date(2026, 2, 10, 8, 11).getTime(),
    intent: 'translate',
    asrText: `Original ${id}`,
    llmText: `Translation ${id}`,
    asrMs: 0,
    llmMs: 400,
    durationSec: 0,
    charCount: 10,
    processName: 'Firefox.EXE',
    ...overrides,
  }
}

/** jsdom has no layout: texts that contain the marker report more content than they show. */
function cutTextsContaining(marker: string) {
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    return this.textContent?.includes(marker) ? 100 : 0
  })
}

const noop = () => undefined

beforeEach(() => {
  setLocale('en')
  copyTextMock.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('TranslationList', () => {
  it('groups the translations by day, newest day first', () => {
    render(
      <TranslationList
        records={[record('a'), record('b', { timestamp: new Date(2026, 2, 9, 12, 0).getTime() }), record('c')]}
        onDelete={noop}
      />,
    )

    expect(screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent))
      .toEqual(['March 10, 2026', 'March 9, 2026'])
  })

  it('says which app the original came from and when', () => {
    const { container } = render(<TranslationList records={[record('a')]} onDelete={noop} />)

    const time = container.querySelector('time')!
    expect(time.getAttribute('datetime')).toBe(new Date(2026, 2, 10, 8, 11).toISOString())
    expect(time.parentElement!.textContent).toBe(`Original · Firefox, ${time.textContent}`)
    expect(screen.getByText('Original a')).toBeTruthy()
    expect(screen.getByText('Translation a')).toBeTruthy()
  })

  it('shows only the time for a record without a process name', () => {
    const { container } = render(
      <TranslationList records={[record('a', { processName: undefined })]} onDelete={noop} />,
    )

    const time = container.querySelector('time')!
    expect(time.parentElement!.textContent).toBe(`Original · ${time.textContent}`)
  })

  it('copies the translation, not the original', async () => {
    render(<TranslationList records={[record('a')]} onDelete={noop} />)
    fireEvent.click(screen.getByRole('button', { name: t('record.copy') }))

    await waitFor(() => expect(copyTextMock).toHaveBeenCalledWith('Translation a'))
  })

  it('passes the record to delete', () => {
    const onDelete = vi.fn()
    const second = record('b')
    render(<TranslationList records={[record('a'), second]} onDelete={onDelete} />)
    fireEvent.click(screen.getAllByRole('button', { name: t('record.delete') })[1])

    expect(onDelete).toHaveBeenCalledWith(second)
  })

  it.each([
    { side: 'original', marker: 'Original a' },
    { side: 'translation', marker: 'Translation a' },
  ])('expands both texts from one toggle when the $side is cut', ({ marker }) => {
    cutTextsContaining(marker)
    render(<TranslationList records={[record('a')]} onDelete={noop} />)
    const texts = () => [screen.getByText('Original a'), screen.getByText('Translation a')]
    const clamped = () => texts().map((text) => text.classList.contains('line-clamp-3'))
    const toggle = screen.getByRole('button', { name: t('common.expand') })

    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(clamped()).toEqual([true, true])

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.textContent).toBe(t('common.collapse'))
    expect(clamped()).toEqual([false, false])

    fireEvent.click(toggle)
    expect(clamped()).toEqual([true, true])
  })

  it('has no toggle when both texts fit', () => {
    cutTextsContaining('nothing is cut')
    render(<TranslationList records={[record('a')]} onDelete={noop} />)

    expect(screen.getByText('Original a')).toBeTruthy()
    expect(screen.queryByRole('button', { name: t('common.expand') })).toBeNull()
  })
})
