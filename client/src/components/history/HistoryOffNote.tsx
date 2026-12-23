import { Link } from 'react-router-dom'
import { History } from 'lucide-react'
import { useT } from '@/i18n/useT'

/** Says what a page misses while History is off, with the link to turn it on. */
export function HistoryOffNote({ text }: { text: string }) {
  const t = useT()
  return (
    <div className="flex items-start gap-2 rounded-xl border bg-muted/40 px-6 py-3 text-xs leading-relaxed text-muted-foreground">
      <History className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
      <p>
        {text}{' '}
        <Link to="/general" className="underline underline-offset-2 hover:text-foreground">
          {t('history.turnOn')}
        </Link>
      </p>
    </div>
  )
}
