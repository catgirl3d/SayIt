import { Trash2 } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Tooltip } from '@/components/ui/tooltip'
import CopyButton from '@/components/CopyButton'
import { getLocale } from '@/i18n'
import { useT } from '@/i18n/useT'
import type { HistoryRecord } from '@/services/store'

export default function AskAnswerList({
  records,
  onDelete,
}: {
  records: HistoryRecord[]
  onDelete: (record: HistoryRecord) => void
}) {
  const t = useT()
  return (
    <Card>
      <CardContent className="divide-y p-0">
        {records.map((record) => {
          const question = record.llmText || record.asrText
          const answer = record.answerText ?? ''
          const timestamp = new Date(record.timestamp)
          return (
            <div key={record.id} className="px-6 py-4">
              <div className="flex items-start justify-between gap-4">
                <p className="min-w-0 break-words text-sm font-medium">{question}</p>
                <time
                  className="shrink-0 text-xs text-muted-foreground"
                  dateTime={timestamp.toISOString()}
                >
                  {timestamp.toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' })}
                </time>
              </div>
              <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground/75">
                {answer}
              </p>
              <div className="-ml-1.5 mt-3 flex items-center gap-1">
                <CopyButton text={answer} />
                <Tooltip content={t('record.deleteRecord')}>
                  <button
                    type="button"
                    onClick={() => onDelete(record)}
                    className="rounded p-1.5 hover:bg-accent"
                    aria-label={t('record.delete')}
                  >
                    <Trash2 className="h-4 w-4 text-destructive" />
                  </button>
                </Tooltip>
              </div>
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
}
