import { Trash2 } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Tooltip } from '@/components/ui/tooltip'
import { AnswerText } from '@/components/AnswerText'
import CopyButton from '@/components/CopyButton'
import { AudioProgressBar } from '@/components/history/AudioProgressBar'
import { RecordingPlayButton } from '@/components/history/RecordingPlayButton'
import { useRecordingPlayback } from '@/components/history/useRecordingPlayback'
import { getLocale } from '@/i18n'
import { useT } from '@/i18n/useT'
import type { HistoryRecord } from '@/services/store'

function AskAnswer({ record, onDelete }: { record: HistoryRecord; onDelete: () => void }) {
  const t = useT()
  const playback = useRecordingPlayback(record)
  const question = record.llmText || record.asrText
  const answer = record.answerText ?? ''
  const timestamp = new Date(record.timestamp)

  return (
    <div className="px-6 py-4">
      <div className="flex items-start justify-between gap-4">
        <p className="min-w-0 break-words text-sm font-medium">{question}</p>
        {/* The negative margin takes back the last icon's padding, so the icon ends where the text column does. */}
        <div className="-mr-1 flex shrink-0 items-center gap-0.5">
          <time
            className="mr-1.5 text-xs text-muted-foreground"
            dateTime={timestamp.toISOString()}
          >
            {timestamp.toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' })}
          </time>
          <CopyButton text={answer} size="sm" />
          <Tooltip content={t('record.deleteRecord')}>
            <button
              type="button"
              onClick={onDelete}
              className="inline-flex items-center rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-destructive"
              aria-label={t('record.delete')}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>
      </div>
      <div className="mt-1.5 max-w-[80ch] text-sm leading-relaxed text-foreground/75">
        <AnswerText text={answer} />
      </div>
      {record.audioFilePath && (
        <div className="mt-3">
          <RecordingPlayButton playback={playback} />
        </div>
      )}
      {playback.ready && <AudioProgressBar playback={playback} className="mt-2" />}
    </div>
  )
}

export default function AskAnswerList({
  records,
  onDelete,
}: {
  records: HistoryRecord[]
  onDelete: (record: HistoryRecord) => void
}) {
  return (
    <Card>
      <CardContent className="divide-y p-0">
        {records.map((record) => (
          <AskAnswer key={record.id} record={record} onDelete={() => onDelete(record)} />
        ))}
      </CardContent>
    </Card>
  )
}
