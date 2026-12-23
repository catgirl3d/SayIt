import { useLayoutEffect, useRef, useState } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import CopyButton from '@/components/CopyButton'
import { DeleteRecordButton } from '@/components/history/DeleteRecordButton'
import { groupByDay } from '@/components/history/dayGroups'
import { dayLabel, timeLabel } from '@/components/history/recordTime'
import { useT } from '@/i18n/useT'
import { cn } from '@/lib/utils'
import type { HistoryRecord } from '@/services/store'

const TEXT_CLASS = 'mt-1 whitespace-pre-line break-words text-sm leading-relaxed'
const HEAD_CLASS = 'flex min-h-6 items-center text-xs text-muted-foreground'

function isCut(element: Element | null): boolean {
  return element !== null && element.scrollHeight > element.clientHeight + 1
}

function TranslationItem({ record, onDelete }: { record: HistoryRecord; onDelete: () => void }) {
  const t = useT()
  const originalRef = useRef<HTMLParagraphElement>(null)
  const translationRef = useRef<HTMLParagraphElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [cut, setCut] = useState(false)
  const app = record.processName?.replace(/\.exe$/i, '')

  useLayoutEffect(() => {
    // An expanded text always fits, so measuring it would take away the toggle that collapses it.
    if (expanded) return
    const texts = [originalRef.current, translationRef.current]
    const measure = () => setCut(texts.some(isCut))
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    for (const text of texts) {
      if (text) observer.observe(text)
    }
    return () => observer.disconnect()
  }, [expanded, record.asrText, record.llmText])

  return (
    // No line between the stacked texts: it would look like the line between two records.
    <div className="grid lg:grid-cols-2 lg:divide-x">
      <div className="min-w-0 px-6 pt-3 lg:pb-3">
        <div className={HEAD_CLASS}>
          <p className="min-w-0 break-words">
            {t('record.originalLabel')}{' · '}{app && `${app}, `}
            <time dateTime={new Date(record.timestamp).toISOString()}>{timeLabel(record.timestamp)}</time>
          </p>
        </div>
        <p ref={originalRef} className={cn(TEXT_CLASS, 'text-muted-foreground', !expanded && 'line-clamp-3')}>
          {record.asrText}
        </p>
        {cut && (
          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
            className="mt-1 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          >
            {expanded ? t('common.collapse') : t('common.expand')}
          </button>
        )}
      </div>
      <div className="min-w-0 px-6 py-3">
        <div className={cn(HEAD_CLASS, 'justify-between gap-2')}>
          <p>{t('translate.translationLabel')}</p>
          {/* The negative margin takes back the last icon's padding, so the icon ends where the text column does. */}
          <div className="-mr-1 flex shrink-0 items-center gap-0.5">
            <CopyButton text={record.llmText} size="sm" />
            <DeleteRecordButton onClick={onDelete} />
          </div>
        </div>
        <p ref={translationRef} className={cn(TEXT_CLASS, !expanded && 'line-clamp-3')}>
          {record.llmText}
        </p>
      </div>
    </div>
  )
}

export default function TranslationList({
  records,
  onDelete,
}: {
  records: HistoryRecord[]
  onDelete: (record: HistoryRecord) => void
}) {
  // The day labels are translated: this re-renders them when the interface language changes.
  useT()
  const groups = groupByDay(records, dayLabel)

  return (
    <div className="space-y-5">
      {groups.map((group) => (
        <div key={group.dayStart} className="space-y-2">
          <h3 className="text-xs font-semibold text-muted-foreground">{group.label}</h3>
          <Card>
            <CardContent className="divide-y p-0">
              {group.records.map((record) => (
                <TranslationItem key={record.id} record={record} onDelete={() => onDelete(record)} />
              ))}
            </CardContent>
          </Card>
        </div>
      ))}
    </div>
  )
}
