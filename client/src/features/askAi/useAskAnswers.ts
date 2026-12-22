import { useCallback, useEffect, useState } from 'react'
import * as bridge from '@/services/bridge'
import { listHistory, type HistoryRecord } from '@/services/store'

const ASK_ANSWERS_PAGE_SIZE = 20

interface AskAnswersState {
  records: HistoryRecord[]
  hasMore: boolean
  /** The first read has settled, in success or failure. Later reloads keep it true. */
  settled: boolean
  error: boolean
  loadMore: () => void
  reload: () => void
}

export function useAskAnswers(): AskAnswersState {
  const [records, setRecords] = useState<HistoryRecord[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [settled, setSettled] = useState(false)
  const [error, setError] = useState(false)
  const [visible, setVisible] = useState(ASK_ANSWERS_PAGE_SIZE)
  const [version, setVersion] = useState(0)

  useEffect(() => {
    let active = true
    listHistory({ answeredOnly: true, limit: visible + 1, offset: 0 }).then(
      (fetched) => {
        if (!active) return
        setRecords(fetched.slice(0, visible))
        setHasMore(fetched.length > visible)
        setError(false)
        setSettled(true)
      },
      () => {
        if (!active) return
        setRecords([])
        setHasMore(false)
        setError(true)
        setSettled(true)
      },
    )
    return () => { active = false }
  }, [visible, version])

  useEffect(() => {
    const unlisten = bridge.listen('history-updated', () => {
      setVersion((current) => current + 1)
    })
    return () => { void unlisten.then((fn) => fn()) }
  }, [])

  const reload = useCallback(() => {
    setVersion((current) => current + 1)
  }, [])
  const loadMore = useCallback(() => {
    setVisible((current) => current + ASK_ANSWERS_PAGE_SIZE)
  }, [])

  return { records, hasMore, settled, error, loadMore, reload }
}
