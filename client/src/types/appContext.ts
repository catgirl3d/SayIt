/** Editor text for one AI request. */
export interface TextContext {
  source: string
  textBefore: string
  selectedText: string
  textAfter: string
  selectionTruncated: boolean
}

/** Editor text as the native layer captured it. */
export interface CapturedTextContext extends TextContext {
  /** The result must not be pasted over the selection. Only the delivery of the result needs this,
   *  so it is not a part of the AI request. */
  selectionReadOnly?: boolean
}

/** Native capture diagnostics: a reason code and timings only, never editor text. */
export interface TextContextDiag {
  result: string
  depth?: number
  elapsedMs: number
}

export interface ActiveAppContext {
  reason?: string
  timestamp?: number
  hwnd?: string
  pid?: number
  tid?: number
  processName?: string
  exePath?: string
  windowTitle?: string
  windowClass?: string
  focusHwnd?: string
  caretHwnd?: string
  hasCaret?: boolean
  focusClass?: string
  controlType?: string
  automationId?: string
  focusedName?: string
  automationProcessId?: number
  isValuePatternAvailable?: boolean
  isTextPatternAvailable?: boolean
  isTextPattern2Available?: boolean
  isTextEditPatternAvailable?: boolean
  isKeyboardFocusable?: boolean
  hasKeyboardFocus?: boolean
  isEnabled?: boolean
  isOffscreen?: boolean
  isReadOnly?: boolean
  isPassword?: boolean
  isCurrentAppProcess?: boolean
  /** Only populated for a recording when context-aware writing is explicitly enabled. */
  textContext?: CapturedTextContext
  /** The selection is over the capture limit, so `textContext` was dropped. Not set by the native
   *  layer: it tells the delivery not to paste the dictated text over that selection. */
  selectionTooLong?: boolean
  /** Present when text capture was requested, whether it succeeded or not. */
  textContextDiag?: TextContextDiag
}
