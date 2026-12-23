import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { useT } from '@/i18n/useT'
import type { RecentRecordsState } from './useRecentRecords'

/** The recent records of one kind under their heading, with paging and a retry after a failed read. */
export function RecentRecords({
  title,
  loadFailedText,
  recent,
  children,
}: {
  title: string
  loadFailedText: string
  recent: Pick<RecentRecordsState, 'error' | 'hasMore' | 'loadMore' | 'reload'>
  children: ReactNode
}) {
  const t = useT()
  return (
    <section className="space-y-3">
      {recent.error ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-xs text-destructive">{loadFailedText}</p>
          <Button variant="outline" size="sm" onClick={recent.reload}>
            {t('common.retry')}
          </Button>
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between gap-4">
            <h2 className="text-lg font-semibold">{title}</h2>
            <Link to="/history" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
              {t('history.openAll')}
            </Link>
          </div>
          {children}
          {recent.hasMore && (
            <div className="flex justify-center">
              <Button variant="outline" size="sm" onClick={recent.loadMore}>
                {t('history.loadMore')}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  )
}
