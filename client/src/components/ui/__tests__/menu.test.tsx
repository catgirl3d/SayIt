// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { Pencil, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { MenuButton, type MenuItem } from '../menu'

function Harness({ items }: { items: MenuItem[] }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <MenuButton label="More actions" items={items} open={open} onOpenChange={setOpen}>
        <span>dots</span>
      </MenuButton>
      <p>outside</p>
    </>
  )
}

function item(key: string, overrides: Partial<MenuItem> = {}): MenuItem {
  return { key, label: key, icon: Pencil, onSelect: () => undefined, ...overrides }
}

function openMenu(): HTMLElement {
  const trigger = screen.getByRole('button', { name: 'More actions' })
  fireEvent.click(trigger)
  return trigger
}

describe('MenuButton', () => {
  it('announces a closed menu and opens it with the first enabled item focused', () => {
    render(<Harness items={[item('Edit', { disabled: true }), item('Download')]} />)
    const trigger = screen.getByRole('button', { name: 'More actions' })
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('menu')).toBeNull()

    openMenu()

    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('menu', { name: 'More actions' })).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Download' }))
  })

  it('returns focus to the trigger and closes before the action runs', () => {
    const seen: { focused: Element | null }[] = []
    const onSelect = vi.fn(() => { seen.push({ focused: document.activeElement }) })
    render(<Harness items={[item('Edit', { onSelect })]} />)
    const trigger = openMenu()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))

    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(seen[0].focused).toBe(trigger)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('moves through enabled items with the arrows, Home and End, and wraps around', () => {
    render(<Harness items={[item('One'), item('Two', { disabled: true }), item('Three'), item('Four')]} />)
    openMenu()
    const press = (key: string) => {
      fireEvent.keyDown(document.activeElement!, { key })
      return document.activeElement?.textContent
    }

    expect(press('ArrowDown')).toBe('Three')
    expect(press('End')).toBe('Four')
    expect(press('ArrowDown')).toBe('One')
    expect(press('ArrowUp')).toBe('Four')
    expect(press('Home')).toBe('One')
  })

  it.each(['Escape', 'Tab'])('closes on %s and leaves focus on the trigger', (key) => {
    render(<Harness items={[item('Edit')]} />)
    const trigger = openMenu()

    fireEvent.keyDown(document.activeElement!, { key })

    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('closes on a press outside without running an action', () => {
    const onSelect = vi.fn()
    render(<Harness items={[item('Edit', { onSelect })]} />)
    openMenu()

    fireEvent.mouseDown(screen.getByText('outside'))

    expect(screen.queryByRole('menu')).toBeNull()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('separates the destructive item from the others, but draws no line when it is alone', () => {
    const remove = item('Delete', { icon: Trash2, destructive: true })
    const first = render(<Harness items={[item('Edit'), remove]} />)
    openMenu()
    expect(screen.getAllByRole('separator')).toHaveLength(1)
    first.unmount()

    render(<Harness items={[remove]} />)
    openMenu()
    expect(screen.queryByRole('separator')).toBeNull()
  })
})
