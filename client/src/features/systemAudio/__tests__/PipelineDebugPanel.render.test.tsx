// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { setLocale } from '@/i18n'
import { beginRun, clearPipelineTrace, finishRun, setPipelineDebugEnabled } from '@/services/pipelineTrace'
import PipelineDebugPanel from '../PipelineDebugPanel'

describe('pipeline debug panel audio gap reason', () => {
  afterEach(() => {
    setPipelineDebugEnabled(false)
    clearPipelineTrace()
    setLocale('en')
  })

  it('shows the audio gap label with the problem class', () => {
    setLocale('en')
    setPipelineDebugEnabled(true)
    const runId = beginRun({ mode: 'local', speechMs: 640, closeReason: 'discontinuity' })
    finishRun(runId, { asrMs: 5, llmMs: 5, asrChars: 10, captionChars: 10 })

    render(<PipelineDebugPanel />)

    const labels = screen.getAllByText('Audio gap')
    expect(labels.some((label) => label.className.includes('text-amber-600'))).toBe(true)
  })
})
