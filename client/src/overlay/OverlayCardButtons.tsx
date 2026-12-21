import { Copy, X } from 'lucide-react'
import { SuccessCheck } from '@/components/ui/success-check'
import { useT } from '@/i18n/useT'

export function OverlayCardCloseButton({
  onClick,
  ariaLabel,
  className = '',
}: {
  onClick: () => void
  ariaLabel: string
  className?: string
}) {
  const t = useT()
  return (
    <button
      type="button"
      onClick={onClick}
      title={t('window.close')}
      aria-label={ariaLabel}
      className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-white/60 transition-colors hover:bg-white/15 hover:text-white${className ? ` ${className}` : ''}`}
    >
      <X className="h-4 w-4" />
    </button>
  )
}

export function OverlayCardCopyButton({ copied, onClick }: { copied: boolean; onClick: () => void }) {
  const t = useT()
  const label = copied ? t('overlay.copied') : t('overlay.copyText')
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className={`inline-flex h-8 w-8 items-center justify-center rounded-lg border transition-colors ${copied
        ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200'
        : 'border-white/10 bg-white/10 text-white/90 hover:bg-white/20'
        }`}
    >
      {copied ? <SuccessCheck className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
    </button>
  )
}
