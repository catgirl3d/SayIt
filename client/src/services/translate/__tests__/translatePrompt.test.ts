import { describe, expect, it } from 'vitest'
import { buildTranslatePrompt } from '../translatePrompt'

describe('buildTranslatePrompt', () => {
  it('names both languages by their English names', () => {
    const prompt = buildTranslatePrompt({ main: 'uk', alt: 'de' })
    expect(prompt).toContain('into Ukrainian. If it is already written in Ukrainian, translate it into German instead.')
  })

  it('names the tags the native side wraps the text in', () => {
    const prompt = buildTranslatePrompt({ main: 'en', alt: 'uk' })
    for (const tag of ['<asr_text>', '<text_context>', '<text_before>', '<text_after>']) {
      expect(prompt).toContain(tag)
    }
  })
})
