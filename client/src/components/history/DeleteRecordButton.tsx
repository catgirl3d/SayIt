import { Trash2 } from 'lucide-react'
import { Tooltip } from '@/components/ui/tooltip'
import { useT } from '@/i18n/useT'

/** The delete icon of one record in a list. */
export function DeleteRecordButton({ onClick }: { onClick: () => void }) {
  const t = useT()
  return (
    <Tooltip content={t('record.deleteRecord')}>
      <button
        type="button"
        onClick={onClick}
        className="inline-flex items-center rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-destructive"
        aria-label={t('record.delete')}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </Tooltip>
  )
}
