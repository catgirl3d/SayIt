import { describe, expect, it } from 'vitest'
import { RecorderOrchestrator } from '../RecorderOrchestrator'

function cachedLanguage(recorder: RecorderOrchestrator): string {
  return recorder.settings.current.language
}

describe('speech language cache', () => {
  it('updates the next recording language without a full settings refresh', () => {
    const recorder = new RecorderOrchestrator()

    recorder.settings.setSpeechLanguage('ru')

    expect(cachedLanguage(recorder)).toBe('ru')
  })

  it('keeps auto as an explicit snapshot value', () => {
    const recorder = new RecorderOrchestrator()

    recorder.settings.setSpeechLanguage('ru')
    recorder.settings.setSpeechLanguage('auto')

    expect(cachedLanguage(recorder)).toBe('auto')
  })
})
