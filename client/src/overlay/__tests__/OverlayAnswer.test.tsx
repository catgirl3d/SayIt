// @vitest-environment jsdom
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
  dismissOverlayCard: vi.fn(),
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
    dismissOverlayCard: mocks.dismissOverlayCard,
    copyText: () => Promise.resolve(),
    setEscapeActionMode: () => Promise.resolve(),
  }
})

import { t } from '@/i18n'
import Overlay from '../Overlay'

function emitState(payload: Record<string, unknown>) {
  const handler = mocks.handlers.get('overlay-state')
  if (!handler) throw new Error('no listener registered for overlay-state')
  act(() => {
    handler({ payload })
  })
}

function emitHidden(showId: number) {
  const handler = mocks.handlers.get('overlay-hidden')
  if (!handler) throw new Error('no listener registered for overlay-hidden')
  act(() => {
    handler({ payload: { showId } })
  })
}

async function renderOverlay(): Promise<HTMLElement> {
  const { container } = render(<Overlay />)
  await waitFor(() => {
    expect(mocks.handlers.has('overlay-state')).toBe(true)
    expect(mocks.handlers.has('overlay-hidden')).toBe(true)
  })
  const root = container.firstElementChild
  if (!(root instanceof HTMLElement)) throw new Error('overlay root element is missing')
  return root
}

describe('Overlay answer card', () => {
  beforeEach(() => {
    mocks.handlers.clear()
    mocks.dismissOverlayCard.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    delete document.documentElement.dataset.motion
    vi.restoreAllMocks()
  })

  it('renders an answer payload and dismisses with the payload card token', async () => {
    await renderOverlay()

    emitState({
      state: 'answer',
      _overlayShowId: 5,
      _overlayGeneration: 0,
      _overlayProbe: false,
      animationsEnabled: true,
      cardToken: 77,
      answerPhase: 'ready',
      answerQuestion: 'What is the capital of France?',
      answerText: 'Paris.',
    })

    expect(await waitFor(() => document.body.textContent)).toContain('Paris.')
    expect(document.body.textContent).toContain(t('overlay.answerTitle'))
    const content = document.querySelector('[data-overlay-content]')
    expect(content?.classList.contains('pointer-events-auto')).toBe(true)

    fireEvent.click(await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(
        `button[aria-label="${t('overlay.dismissAnswer')}"]`,
      )
      if (!button) throw new Error('answer close button is missing')
      return button
    }))

    expect(mocks.dismissOverlayCard).toHaveBeenCalledWith(77)
  })

  it('shows the selection result title and returns to the ask title when answerKind is missing', async () => {
    await renderOverlay()

    emitState({
      state: 'answer',
      _overlayShowId: 5,
      _overlayGeneration: 0,
      _overlayProbe: false,
      animationsEnabled: true,
      cardToken: 78,
      answerPhase: 'ready',
      answerQuestion: 'translate',
      answerKind: 'selection',
      answerText: 'Переклад',
    })

    expect(await waitFor(() => document.body.textContent)).toContain('Переклад')
    expect(document.body.textContent).toContain(t('overlay.selectionResultTitle'))
    expect(document.body.textContent).not.toContain(t('overlay.answerTitle'))

    emitState({
      state: 'answer',
      _overlayShowId: 5,
      _overlayGeneration: 0,
      _overlayProbe: false,
      animationsEnabled: true,
      cardToken: 79,
      answerPhase: 'ready',
      answerQuestion: 'What is the capital of France?',
      answerText: 'Paris.',
    })

    expect(await waitFor(() => document.body.textContent)).toContain('Paris.')
    expect(document.body.textContent).toContain(t('overlay.answerTitle'))
    expect(document.body.textContent).not.toContain(t('overlay.selectionResultTitle'))
  })

  it('titles a translation card and its close button', async () => {
    await renderOverlay()

    emitState({
      state: 'answer',
      _overlayShowId: 5,
      _overlayGeneration: 0,
      _overlayProbe: false,
      animationsEnabled: true,
      cardToken: 80,
      answerPhase: 'ready',
      answerQuestion: 'Hallo',
      answerKind: 'translation',
      answerText: 'Hello',
    })

    expect(await waitFor(() => document.body.textContent)).toContain('Hello')
    expect(document.body.textContent).toContain(t('overlay.translationTitle'))
    expect(document.body.querySelector(`button[aria-label="${t('overlay.dismissTranslation')}"]`)).not.toBeNull()
  })

  it('does not wake the hidden page for an answer payload with show id 0', async () => {
    await renderOverlay()
    emitState({
      state: 'waiting',
      _overlayShowId: 5,
      _overlayGeneration: 0,
      _overlayProbe: false,
      animationsEnabled: true,
    })
    emitHidden(5)

    emitState({
      state: 'answer',
      _overlayShowId: 0,
      _overlayGeneration: 0,
      _overlayProbe: false,
      animationsEnabled: true,
      cardToken: 77,
      answerPhase: 'ready',
      answerQuestion: 'What is the capital of France?',
      answerText: 'Paris.',
    })

    expect(document.querySelector('[data-overlay-content]')).toBeNull()
    expect(document.body.textContent).not.toContain('Paris.')
  })
})
