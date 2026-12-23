import { useCallback, useEffect, useRef, useState } from 'react'
import * as bridge from '@/services/bridge'

const COPIED_MS = 1500

export interface CopyTextState {
  /** True for a moment after a successful copy, to show a check mark. */
  copied: boolean
  copy: (text: string) => Promise<void>
}

export function useCopyText(): CopyTextState {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => () => window.clearTimeout(timerRef.current), [])

  const copy = useCallback(async (text: string) => {
    try {
      await bridge.copyText(text)
    } catch {
      // The native clipboard can be held by another app; the browser one is a second chance.
      await navigator.clipboard.writeText(text)
    }
    setCopied(true)
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setCopied(false), COPIED_MS)
  }, [])

  return { copied, copy }
}
