import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { Tooltip } from './tooltip'

export type StatusChipTone = 'neutral' | 'success' | 'warning' | 'danger'

// Full class names as literals: Tailwind's content scan does not see concatenated names.
const TONE_CLASSES: Record<StatusChipTone, string> = {
  neutral: 'bg-muted text-muted-foreground',
  success: 'bg-success/10 text-success-strong',
  warning: 'bg-warning/10 text-warning-strong',
  danger: 'bg-destructive/10 text-destructive-strong',
}

interface StatusChipProps {
  tone: StatusChipTone
  /** Shown in a light tooltip; the chip then gets the help cursor. */
  hint?: string
  children: ReactNode
}

/** A compact colored status label for settings cards. */
export function StatusChip({ tone, hint, children }: StatusChipProps) {
  const chip = (
    <span
      className={cn(
        'inline-flex items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium tabular-nums',
        TONE_CLASSES[tone],
        hint ? 'cursor-help' : 'shrink-0',
      )}
    >
      {children}
    </span>
  )
  if (!hint) return chip
  return (
    <Tooltip variant="light" className="pointer-events-auto relative z-10 shrink-0" content={hint}>
      {chip}
    </Tooltip>
  )
}
