import { Copy } from 'lucide-react'
import { Tooltip } from '@/components/ui/tooltip'
import { SuccessCheck } from '@/components/ui/success-check'
import { useCopyText, type CopyTextState } from '@/hooks/useCopyText'
import { useT } from '@/i18n/useT'
import { cn } from '@/lib/utils'

interface CopyButtonProps {
  text: string
  /** Pass the state when something else copies the same text, so the check shows here too. */
  state?: CopyTextState
  /** 'sm' is for the icon row of a record. */
  size?: 'sm' | 'md'
}

export default function CopyButton({ text, state, size = 'md' }: CopyButtonProps) {
  const t = useT()
  const ownState = useCopyText()
  const { copied, copy } = state ?? ownState
  const Icon = copied ? SuccessCheck : Copy

  return (
    <Tooltip content={copied ? t('record.copied') : t('record.copyText')} forceVisible={copied}>
      <button
        type="button"
        onClick={() => { void copy(text) }}
        className={cn(
          'inline-flex items-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
          size === 'sm' ? 'p-1' : 'p-1.5',
        )}
        aria-label={t('record.copy')}
      >
        <Icon className={cn(size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4', copied && 'text-success')} />
      </button>
    </Tooltip>
  )
}
