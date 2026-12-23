import { useCallback, useEffect, useState } from 'react'
import * as bridge from '@/services/bridge'
import { listHistory, type HistoryRecord } from '@/services/store'

const RECENT_PAGE_SIZE = 20

/** Which History records a page lists as its recent ones. */
export type RecentRecordsFilter = 'answeredOnly' | 'translationsOnly'

export interface RecentRecordsState {
  records: HistoryRecord[]
  hasMore: boolean
  /** The first read has settled, in success or failure. Later reloads keep it true. */
  settled: boolean
  error: boolean
  loadMore: () => void
  reload: () => void
}

export function useRecentRecords(filter: RecentRecordsFilter): RecentRecordsState {
  const [records, setRecords] = useState<HistoryRecord[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [settled, setSettled] = useState(false)
  const [error, setError] = useState(false)
  const [visible, setVisible] = useState(RECENT_PAGE_SIZE)
  const [version, setVersion] = useState(0)

  useEffect(() => {
    let active = true
    listHistory({ [filter]: true, limit: visible + 1, offset: 0 }).then(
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
  }, [filter, visible, version])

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
    setVisible((current) => current + RECENT_PAGE_SIZE)
  }, [])

  return { records, hasMore, settled, error, loadMore, reload }
}
