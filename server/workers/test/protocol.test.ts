import { describe, expect, it } from 'vitest'
import {
  buildFinal,
  buildSilentFinal,
  commandName,
  normalizeTextContext,
  validateStart,
} from '../src/protocol'

describe('protocol validation', () => {
  it('accepts cmd and event starts while ignoring non-array hotwords', () => {
    expect(commandName({ event: 'start' })).toBe('start')
    expect(validateStart({ cmd: 'start', hotwords: 'not-an-array' })).toMatchObject({
      ok: true,
      options: { hotwords: [] },
    })
  })

  it('rejects start fields above their protocol limits', () => {
    expect(validateStart({ system_prompt: 'x'.repeat(32_001) })).toMatchObject({
      ok: false,
      code: 'system_prompt_too_long',
    })
    expect(validateStart({ hotwords: Array.from({ length: 2_001 }, () => 'x') })).toMatchObject({
      ok: false,
      code: 'too_many_hotwords',
    })
    expect(validateStart({ language: 'x'.repeat(65) })).toMatchObject({
      ok: false,
      code: 'language_too_long',
    })
  })

  it('normalizes truncated and NUL-containing text context with caps', () => {
    expect(normalizeTextContext({
      selection_truncated: true,
      selected_text: 'should be discarded',
    })).toBeNull()

    expect(normalizeTextContext({
      text_before: 'a\x00'.repeat(300),
      selected_text: 'selected\x00',
      text_after: 'after',
    })).toEqual({
      source: '',
      text_before: 'a'.repeat(300),
      selected_text: 'selected',
      text_after: 'after',
    })

    expect(normalizeTextContext({ source: 'only metadata' })).toBeNull()
  })

  it('uses selected text as ASR-only final output without an AI stage', () => {
    expect(buildFinal('recognized', 42, 0.75, {
      source: 'editor',
      text_before: 'before',
      selected_text: 'selected',
      text_after: 'after',
    }, { engine: 'deepgram', model: 'nova-3' })).toEqual({
      type: 'final',
      asr_text: 'recognized',
      llm_text: 'selected',
      asr_ms: 42,
      llm_ms: 0,
      duration_sec: 0.75,
      asr_engine: 'deepgram',
      asr_model: 'nova-3',
      llm_debug: { skipped: true, selected_edit_skipped: true },
      context_applied: false,
    })
  })

  it('uses the caller engine/model metadata without changing other fields', () => {
    expect(buildFinal('recognized', 42, 0.75, null, {
      engine: 'groq',
      model: 'whisper-large-v3-turbo',
    })).toEqual({
      type: 'final',
      asr_text: 'recognized',
      llm_text: 'recognized',
      asr_ms: 42,
      llm_ms: 0,
      duration_sec: 0.75,
      asr_engine: 'groq',
      asr_model: 'whisper-large-v3-turbo',
      llm_debug: { skipped: true },
      context_applied: null,
    })
  })

  it('uses a silent final with an empty debug object', () => {
    expect(buildSilentFinal(0.5, { engine: 'deepgram', model: 'nova-3' })).toEqual({
      type: 'final',
      asr_text: '',
      llm_text: '',
      asr_ms: 0,
      llm_ms: 0,
      duration_sec: 0.5,
      asr_engine: 'deepgram',
      asr_model: 'nova-3',
      llm_debug: {},
      context_applied: null,
    })
    expect(buildSilentFinal(0.5, { engine: 'deepgram', model: 'nova-3' }))
      .toMatchObject({ llm_debug: {}, context_applied: null })
    expect(buildSilentFinal(0.5, { engine: 'groq', model: 'whisper-large-v3-turbo' }))
      .toMatchObject({ asr_engine: 'groq', asr_model: 'whisper-large-v3-turbo' })
  })

  it('rejects malformed surrogate hotwords before a run can be charged', () => {
    expect(validateStart({ hotwords: ['\ud800'] })).toMatchObject({
      ok: false,
      code: 'invalid_hotword',
    })
  })
})
