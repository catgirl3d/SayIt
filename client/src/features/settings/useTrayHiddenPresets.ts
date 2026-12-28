import { useCallback, useEffect, useRef, useState } from 'react'
import { getTrayHiddenPresetIds, setTrayHiddenPresetIds } from '@/services/store'
import { createSerialQueue } from './serialQueue'

// Shared by all hook instances. A change must read the stored value after the previous one is saved, or it would undo it.
const enqueueChange = createSerialQueue()

export function useTrayHiddenPresets(): {
  trayHiddenPresetIds: string[]
  setPresetHiddenInTray: (presetId: string, hidden: boolean) => Promise<void>
} {
  const [trayHiddenPresetIds, setTrayHiddenPresetIdsState] = useState<string[]>([])
  const changeVersion = useRef(0)

  useEffect(() => {
    let disposed = false
    const version = changeVersion.current
    void getTrayHiddenPresetIds().then((ids) => {
      if (!disposed && version === changeVersion.current) setTrayHiddenPresetIdsState(ids)
    })
    return () => {
      disposed = true
    }
  }, [])

  // The tray re-reads this setting every time its menu opens, so no change event is needed.
  const setPresetHiddenInTray = useCallback((presetId: string, hidden: boolean) => enqueueChange(async () => {
    const stored = await getTrayHiddenPresetIds()
    const next = hidden
      ? (stored.includes(presetId) ? stored : [...stored, presetId])
      : stored.filter((id) => id !== presetId)
    await setTrayHiddenPresetIds(next)
    changeVersion.current += 1
    setTrayHiddenPresetIdsState(next)
  }), [])

  return { trayHiddenPresetIds, setPresetHiddenInTray }
}
