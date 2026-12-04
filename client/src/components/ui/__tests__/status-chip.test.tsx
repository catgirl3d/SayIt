// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { StatusChip, type StatusChipTone } from '../status-chip'

const TONES: Array<{ tone: StatusChipTone; background: string; text: string }> = [
  { tone: 'neutral', background: 'bg-muted', text: 'text-muted-foreground' },
  { tone: 'success', background: 'bg-success/10', text: 'text-success-strong' },
  { tone: 'warning', background: 'bg-warning/10', text: 'text-warning-strong' },
  { tone: 'danger', background: 'bg-destructive/10', text: 'text-destructive-strong' },
]

describe('StatusChip', () => {
  it.each(TONES)('renders the $tone tone with its background and text classes', ({ tone, background, text }) => {
    render(<StatusChip tone={tone}>Status</StatusChip>)

    const chip = screen.getByText('Status')
    expect(chip.className).toContain(background)
    expect(chip.className).toContain(text)
  })

  it('wraps a chip with a hint in a tooltip trigger with the help cursor', () => {
    render(<StatusChip tone="success" hint="Measured just now">1.2s</StatusChip>)

    const chip = screen.getByText('1.2s')
    expect(chip.className).toContain('cursor-help')
    expect(chip.className).not.toContain('shrink-0')

    const trigger = chip.parentElement
    expect(trigger).not.toBeNull()
    expect(trigger?.className).toContain('pointer-events-auto')
    expect(trigger?.className).toContain('relative')
    expect(trigger?.className).toContain('z-10')
    expect(trigger?.className).toContain('shrink-0')
  })

  it('renders a chip without a hint as the root element without the help cursor', () => {
    const { container } = render(<StatusChip tone="neutral">Untested</StatusChip>)

    const chip = screen.getByText('Untested')
    // Without a hint there must be no Tooltip wrapper: the chip itself is the root.
    expect(container.firstElementChild).toBe(chip)
    expect(chip.className).toContain('shrink-0')
    expect(chip.className).not.toContain('cursor-help')
  })
})
