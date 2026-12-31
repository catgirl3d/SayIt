// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'

const mocks = vi.hoisted(() => ({
  copyText: vi.fn(),
  addRuntimeEvent: vi.fn(),
}))

vi.mock('@/services/bridge', () => ({
  copyText: mocks.copyText,
}))
vi.mock('@/services/debugLog', () => ({
  addRuntimeEvent: mocks.addRuntimeEvent,
}))

import OverlayAnswerCard from '../OverlayAnswerCard'

const question = 'What is the capital of France?'

describe('OverlayAnswerCard', () => {
  beforeEach(() => {
    mocks.copyText.mockReset().mockResolvedValue(undefined)
    mocks.addRuntimeEvent.mockReset()
  })

  it('copies the answer and leaves the card open', async () => {
    render(<OverlayAnswerCard phase="ready" question={question} answer="Paris." onDismiss={() => undefined} />)

    fireEvent.click(screen.getByRole('button', { name: t('overlay.copyText') }))

    await waitFor(() => expect(mocks.copyText).toHaveBeenCalledWith('Paris.'))
    expect(screen.getByText('Paris.')).toBeTruthy()
    expect(screen.getByRole('button', { name: t('overlay.copied') })).toBeTruthy()
  })

  it('keeps the card and normal copy button when copying fails', async () => {
    mocks.copyText.mockRejectedValue(new Error('clipboard locked'))
    render(<OverlayAnswerCard phase="ready" question={question} answer="Paris." onDismiss={() => undefined} />)

    fireEvent.click(screen.getByRole('button', { name: t('overlay.copyText') }))

    await waitFor(() => expect(mocks.addRuntimeEvent).toHaveBeenCalledWith('warn', 'overlay', 'Answer card copy failed', { kind: 'ask' }))
    expect(screen.getByText('Paris.')).toBeTruthy()
    expect(screen.getByRole('button', { name: t('overlay.copyText') })).toBeTruthy()
    expect(mocks.addRuntimeEvent.mock.calls.flat()).not.toContain('Paris.')
  })

  it('calls onDismiss from the close button', () => {
    const onDismiss = vi.fn()
    render(<OverlayAnswerCard phase="pending" question={question} onDismiss={onDismiss} />)

    fireEvent.click(screen.getByRole('button', { name: t('overlay.dismissAnswer') }))

    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('names the close button after the selection result', () => {
    render(<OverlayAnswerCard kind="selection" phase="ready" question="translate" answer="Paris." onDismiss={() => undefined} />)

    expect(screen.getByRole('button', { name: t('overlay.dismissSelectionResult') })).toBeTruthy()
    expect(screen.queryByRole('button', { name: t('overlay.dismissAnswer') })).toBeNull()
  })

  it('shows the error phase without a copy button', () => {
    render(
      <OverlayAnswerCard
        phase="error"
        question={question}
        errorTitle="Set up an AI provider"
        errorDetail="Add one and try again."
        onDismiss={() => undefined}
      />,
    )

    expect(screen.getByText('Set up an AI provider')).toBeTruthy()
    expect(screen.getByText('Add one and try again.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: t('overlay.copyText') })).toBeNull()
  })
})
