import { Fragment, useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { LucideIcon } from 'lucide-react'
import { Tooltip } from '@/components/ui/tooltip'
import { usePopover } from '@/hooks/usePopover'
import type { PlacementOptions } from '@/lib/popoverPlacement'
import { cn } from '@/lib/utils'

export interface MenuItem {
  key: string
  label: string
  icon: LucideIcon
  iconClassName?: string
  onSelect: () => void
  disabled?: boolean
  /** Drawn in the destructive color, behind a line that separates it from the items above. */
  destructive?: boolean
}

export interface MenuButtonProps {
  /** Accessible name of the trigger and of the menu, and the trigger's tooltip. */
  label: string
  items: MenuItem[]
  /** Controlled, because an owner that hides the trigger must keep it visible while the menu is open. */
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The trigger's icon. */
  children: ReactNode
}

const MENU_PLACEMENT: PlacementOptions = { align: 'end', gap: 4 }

/** Icon button that opens a menu of actions. */
export function MenuButton({ label, items, open, onOpenChange, children }: MenuButtonProps) {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const { panelRef, panelStyle } = usePopover({
    open,
    onDismiss: () => onOpenChange(false),
    anchorRef: triggerRef,
    returnFocusRef: triggerRef,
    placement: MENU_PLACEMENT,
  })

  const enabledItems = () => Array.from(
    panelRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
  )

  useEffect(() => {
    if (!open) return
    panelRef.current
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
      ?.focus({ preventScroll: true })
  }, [open, panelRef])

  const closeToTrigger = () => {
    triggerRef.current?.focus({ preventScroll: true })
    onOpenChange(false)
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    // The panel lives at the end of <body>. Moving focus to the trigger first lets the browser's
    // own Tab continue from there.
    if (event.key === 'Tab') {
      closeToTrigger()
      return
    }
    const targets = enabledItems()
    if (targets.length === 0) return
    const current = targets.indexOf(document.activeElement as HTMLButtonElement)
    let next: number
    if (event.key === 'ArrowDown') next = (current + 1) % targets.length
    else if (event.key === 'ArrowUp') next = current <= 0 ? targets.length - 1 : current - 1
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = targets.length - 1
    else return
    event.preventDefault()
    targets[next].focus({ preventScroll: true })
  }

  const firstDestructive = items.findIndex((item) => item.destructive)

  return (
    <>
      {/* The tooltip wraps the button only: React sends a portal's mouse events to its React
          parents, so a menu inside the tooltip would keep showing it. */}
      <Tooltip content={label}>
        <button
          ref={triggerRef}
          type="button"
          onClick={() => onOpenChange(!open)}
          className={cn('rounded p-1 hover:bg-accent', open && 'bg-accent')}
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
        >
          {children}
        </button>
      </Tooltip>
      {open && createPortal(
        <div
          ref={panelRef}
          role="menu"
          aria-label={label}
          onKeyDown={handleKeyDown}
          className="fixed z-[9999] min-w-44 rounded-lg border border-border bg-popover p-1 text-sm text-foreground shadow-xl"
          style={panelStyle}
        >
          {items.map(({ key, label: itemLabel, icon: Icon, iconClassName, onSelect, disabled, destructive }, index) => (
            <Fragment key={key}>
              {index > 0 && index === firstDestructive && (
                <div role="separator" className="mx-1 my-1 h-px bg-border" />
              )}
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={disabled}
                onClick={() => {
                  // The trigger takes focus back before the action runs, so an action that opens
                  // an editor or a dialog keeps the focus it asks for.
                  closeToTrigger()
                  onSelect()
                }}
                className={cn(
                  'flex w-full items-center gap-2.5 whitespace-nowrap rounded-md px-2.5 py-1.5 text-left transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50',
                  destructive && 'text-destructive',
                )}
              >
                <Icon
                  className={cn('h-3.5 w-3.5 shrink-0', iconClassName ?? (destructive ? undefined : 'text-muted-foreground'))}
                  aria-hidden
                />
                {itemLabel}
              </button>
            </Fragment>
          ))}
        </div>,
        document.body,
      )}
    </>
  )
}
