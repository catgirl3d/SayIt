import { useCallback, useEffect, useRef, useState } from 'react'
import * as bridge from '@/services/bridge'
import { sameAccelerator } from '@/lib/shortcutKeys'
import { getPresetShortcuts, setPresetShortcuts } from '@/services/store'
import { createSerialQueue } from './serialQueue'

// Shared by all hook instances. A change must read the stored value after the previous one is saved, or it would undo it.
const enqueueChange = createSerialQueue()

export function usePresetShortcuts(): {
  presetShortcuts: Record<string, string>
  /** An empty accelerator clears the shortcut. */
  setPresetShortcut: (presetId: string, accelerator: string) => Promise<void>
} {
  const [presetShortcuts, setPresetShortcutsState] = useState<Record<string, string>>({})
  const changeVersion = useRef(0)

  useEffect(() => {
    let disposed = false
    const version = changeVersion.current
    void getPresetShortcuts().then((map) => {
      if (!disposed && version === changeVersion.current) setPresetShortcutsState(map)
    })
    return () => {
      disposed = true
    }
  }, [])

  const setPresetShortcut = useCallback((presetId: string, accelerator: string) => enqueueChange(async () => {
    const stored = await getPresetShortcuts()
    const next: Record<string, string> = { ...stored }
    if (!accelerator) {
      delete next[presetId]
    } else {
      // Keep each combination unique: if another preset already uses the same combination,
      // clear it first so the registration has no duplicate.
      for (const key of Object.keys(next)) {
        if (sameAccelerator(next[key], accelerator)) delete next[key]
      }
      next[presetId] = accelerator
    }
    await setPresetShortcuts(next)
    changeVersion.current += 1
    setPresetShortcutsState(next)
    bridge.notifyShortcutsChanged()
  }), [])

  return { presetShortcuts, setPresetShortcut }
}
