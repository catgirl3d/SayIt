// @vitest-environment jsdom
import { act, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
}))

vi.mock('@/services/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bridge')>()
  return {
    ...actual,
    listen: (event: string, handler: (event: { payload: unknown }) => void) => {
      mocks.handlers.set(event, handler)
      return Promise.resolve(() => {})
    },
    overlayReady: () => Promise.resolve(),
    overlayRenderAck: () => Promise.resolve(),
    hideOverlay: () => Promise.resolve(),
    copyText: () => Promise.resolve(),
    setEscapeActionMode: () => Promise.resolve(),
  }
})

import { t } from '@/i18n'
import Overlay from '../Overlay'

async function renderOverlay(): Promise<HTMLElement> {
  const { container } = render(<Overlay />)
  await waitFor(() => {
    expect(mocks.handlers.has('overlay-state')).toBe(true)
  })
  return container
}

function emitTranscriptCard(showId: number, fallbackReason?: string) {
  const handler = mocks.handlers.get('overlay-state')
  if (!handler) throw new Error('no listener registered for overlay-state')
  act(() => {
    handler({
      payload: {
        state: 'fallback',
        _overlayShowId: showId,
        _overlayGeneration: 0,
        _overlayProbe: false,
        animationsEnabled: true,
        fallbackText: 'Dictated words',
        ...(fallbackReason === undefined ? {} : { fallbackReason }),
      },
    })
  })
}

describe('Overlay transcript card', () => {
  beforeEach(() => {
    mocks.handlers.clear()
  })

  it('explains a too long selection, and does not repeat it on the next card', async () => {
    const container = await renderOverlay()

    emitTranscriptCard(5, 'selection_too_long')

    expect(container.textContent).toContain('Dictated words')
    expect(container.textContent).toContain(t('overlay.selectionTooLongHint'))
    expect(container.textContent).not.toContain(t('overlay.fallbackHint'))

    for (const [showId, reason] of [[6, 'not_editable'], [7, 'selection_too_long'], [8, undefined]] as const) {
      emitTranscriptCard(showId, reason)
      expect(container.textContent?.includes(t('overlay.selectionTooLongHint')), String(reason))
        .toBe(reason === 'selection_too_long')
    }
    expect(container.textContent).toContain(t('overlay.fallbackHint'))
  })
})
