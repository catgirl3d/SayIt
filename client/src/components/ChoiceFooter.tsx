import { useId, type ReactNode } from 'react'
import { Select, type SelectOption } from '@/components/ui/select'

/**
 * Quiet card footer for choices that are made once and rarely changed: they stay readable but out of
 * the way of the settings above. Notices go under the choices.
 */
export function ChoiceFooter({ children, notices }: { children: ReactNode; notices?: ReactNode }) {
  return (
    <div className="space-y-1 rounded-b-xl bg-background/50 px-6 py-2.5 text-xs leading-relaxed text-muted-foreground">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1">{children}</div>
      {notices}
    </div>
  )
}

/** One choice of the footer: a label and a dropdown that read as a line of text. */
export function InlineChoice({
  label,
  value,
  options,
  onChange,
  disabled = false,
  instead,
}: {
  label: string
  value: string
  options: SelectOption[]
  onChange: (value: string) => void
  disabled?: boolean
  /** Replaces the dropdown, for example while there is nothing to choose from. */
  instead?: ReactNode
}) {
  const labelId = useId()
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1">
      <span><span id={labelId}>{label}</span>:</span>
      {instead ?? (
        <Select
          variant="inline"
          value={value}
          onChange={onChange}
          options={options}
          labelledBy={labelId}
          disabled={disabled}
          placeholder="…"
          className="font-medium"
          listClassName="min-w-80"
        />
      )}
    </div>
  )
}
