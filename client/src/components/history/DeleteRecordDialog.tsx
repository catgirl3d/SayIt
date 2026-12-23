import { useState } from 'react'
import { ConfirmDeleteModal } from '@/features/settings/ConfirmDeleteModal'
import { useT } from '@/i18n/useT'
import { deleteHistoryWithRecording, type HistoryRecord } from '@/services/store'

/**
 * Asks before one record is deleted, then deletes it. An answered question and a translation are
 * each a single record shown in two places: on their own page and in History.
 *
 * A failed deletion keeps the dialog open with the error: a message at the top of the page would be
 * out of sight when the list is scrolled.
 */
export function DeleteRecordDialog({
  record,
  onCancel,
  onDeleted,
}: {
  /** The whole record, not its id: the list can reload without it while the dialog is open, and its
      audio path is needed to delete the recording file. */
  record: HistoryRecord
  onCancel: () => void
  onDeleted: () => void
}) {
  const t = useT()
  const [failed, setFailed] = useState(false)
  const hasAudio = !!record.audioFilePath
  const body = record.intent === 'translate'
    ? t('record.deleteTranslationBody')
    : record.answerText
      ? t(hasAudio ? 'record.deleteAnswerBodyAudio' : 'record.deleteAnswerBody')
      : t(hasAudio ? 'record.deleteBodyAudio' : 'record.deleteBody')

  const handleConfirm = async () => {
    setFailed(false)
    try {
      await deleteHistoryWithRecording(record)
    } catch (error) {
      console.error('[history] Failed to delete a record:', error)
      setFailed(true)
      return
    }
    onDeleted()
  }

  // No close button: the first control takes the focus, and that has to be Cancel.
  return (
    <ConfirmDeleteModal
      title={t('record.deleteTitle')}
      body={(
        <>
          <p>{body}</p>
          {failed && <p role="alert" className="mt-3 text-destructive">{t('record.deleteFailed')}</p>}
        </>
      )}
      onCancel={onCancel}
      onConfirm={() => { void handleConfirm() }}
      danger
    />
  )
}
