import { describe, expect, it, vi } from 'vitest'
import { ASK_SYSTEM_PROMPT_TEMPLATE, buildAskSystemPrompt, localDateString } from '../askPrompt'

describe('ask prompt', () => {
  it('fills the local date, not the UTC date', () => {
    // CI runs in UTC, where both dates are equal, so the local getters are stubbed to a zone
    // that is already past midnight.
    const now = new Date('2026-02-28T22:30:00Z')
    vi.spyOn(now, 'getFullYear').mockReturnValue(2026)
    vi.spyOn(now, 'getMonth').mockReturnValue(2)
    vi.spyOn(now, 'getDate').mockReturnValue(1)
    const expectedLocal = '2026-03-01'

    expect(localDateString(now)).toBe(expectedLocal)
    expect(ASK_SYSTEM_PROMPT_TEMPLATE).toContain('{date}')
    const prompt = buildAskSystemPrompt(expectedLocal)
    expect(prompt).toContain('Today is 2026-03-01 (the user\'s local date).')
    expect(prompt).not.toContain('{date}')
  })

  it('keeps the no-internet and plain-text rules', () => {
    const prompt = buildAskSystemPrompt('2026-03-01')

    expect(prompt).toContain('You have no internet access and no live data.')
    expect(prompt).toContain(
      'Plain text only. Paragraphs and "1. 2. 3." lists are fine; no Markdown headings, tables, bold, or code fences.',
    )
    expect(prompt).toContain('Reply in the language of the question.')
    expect(prompt).toContain('<asr_text>')
  })
})
