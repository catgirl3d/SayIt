import { addRuntimeEvent } from '../debugLog'
import type { OverlayService } from './OverlayService'
import type { PasteService, ProbeResult } from './PasteService'
import type { RecorderSettings } from './recorderSettings'

export interface TextInsertionServices {
  overlay: Pick<OverlayService, 'disableEscapeAction'>
  paste: PasteService
  settings: Pick<RecorderSettings, 'current'>
}

export interface TextInsertionPorts {
  isRunCurrent: (runId: number) => boolean
  /** From here on Esc must not cancel the run: its paste is about to start, or its outcome is
   *  already on screen. */
  closeCancelWindow: () => void
  /** Resolves once the modifier keys of the push-to-talk shortcut have had time to settle. */
  waitForModifierRelease: () => Promise<void>
}

export type InsertionOutcome =
  | { status: 'inserted' }
  /** The text was not inserted; the caller shows it on the fallback card. */
  | { status: 'failed'; reason: string }
  /** The run ended while the insertion was waiting; someone else settled it. */
  | { status: 'stale' }

/**
 * Picks the probe the insertion decides with; see insertFinalText for the order. `waitedForFullProbe`
 * says that the full probe was awaited, and `probeWaitMs` how long that took: close to zero when
 * the full capture had already landed.
 */
async function chooseInsertionProbe(
  input: { probe: ProbeResult | null; probeReady?: Promise<ProbeResult | null> },
  services: Pick<TextInsertionServices, 'paste'>,
) {
  if (input.probe?.decisive) {
    return { probe: input.probe, usedCapturedProbe: true, waitedForFullProbe: false, probeWaitMs: 0 }
  }
  const waitStartedAt = Date.now()
  const fullProbe = input.probeReady ? await input.probeReady : null
  const probeWaitMs = Date.now() - waitStartedAt
  const waitedForFullProbe = input.probeReady !== undefined
  const captured = fullProbe ?? input.probe
  if (captured) return { probe: captured, usedCapturedProbe: true, waitedForFullProbe, probeWaitMs }
  return { probe: await services.paste.getProbeResult(), usedCapturedProbe: false, waitedForFullProbe, probeWaitMs }
}

/**
 * Inserts the final text into the window that was focused when the recording started: decides
 * whether that target is editable, then pastes through the native side. Shows no card and
 * settles no run; the caller acts on the outcome.
 *
 * The probe is chosen in this order. A decisive probe, one that Win32 data alone settled, is used
 * at once: UI Automation could not change its verdict. Otherwise the paste waits for the full
 * probe of the recording start, which may still be in flight when the target application is
 * busy, and uses it unless that capture failed. Last, the probe captured at the start is used if
 * there is one, else the target is probed now.
 */
export async function insertFinalText(
  input: {
    runId: number
    text: string
    /** The probe snapshot that came with this final. Never read the live one: the next recording
     *  may already have replaced it. Null makes the insertion probe the target now. */
    probe: ProbeResult | null
    /** Resolves with the full probe of the recording start, or null when that capture failed; it
     *  never rejects. Absent means that no full probe is pending. */
    probeReady?: Promise<ProbeResult | null>
    /** When the final arrived, for the timing logs. */
    receivedAt: number
  },
  services: TextInsertionServices,
  ports: TextInsertionPorts,
): Promise<InsertionOutcome> {
  const { runId, text, receivedAt } = input
  const insertionStartedAt = Date.now()
  const { probe, usedCapturedProbe, waitedForFullProbe, probeWaitMs } = await chooseInsertionProbe(input, services)
  if (!ports.isRunCurrent(runId)) return { status: 'stale' }

  const probeAgeMs = typeof probe.completedAt === 'number' ? Date.now() - probe.completedAt : undefined
  const probeDurationMs = (
    typeof probe.completedAt === 'number'
    && typeof probe.startedAt === 'number'
  )
    ? probe.completedAt - probe.startedAt
    : undefined
  addRuntimeEvent('info', 'recorder', 'Paste decision', {
    runId,
    probeId: probe.probeId,
    editable: probe.editable,
    hwnd: probe.hwnd,
    focusHwnd: probe.focusHwnd,
    pid: probe.pid,
    process: probe.process,
    verdict: probe.verdict,
    isCurrentAppProcess: probe.isCurrentAppProcess,
    windowClass: probe.windowClass,
    focusClass: probe.focusClass,
    usedCapturedProbe,
    waitedForFullProbe,
    probeWaitMs,
    probeAgeMs,
    probeDurationMs,
    finalToDecisionMs: insertionStartedAt - receivedAt,
    detail: probe.detail,
    textLen: text.length,
  })

  if (probe.isCurrentAppProcess) {
    // SayIt's own window is a Chromium window too, but inserting from the renderer does not work
    // for React controlled components: the DOM value is set while the React state stays out of
    // sync, so the next re-render overwrites it. SayIt is therefore pasted into like any external
    // window, through the Rust paste (Ctrl+V).
    addRuntimeEvent('info', 'recorder', 'Target is SayIt; using native paste instead of renderer insertion', {
      probeId: probe.probeId,
      editable: probe.editable,
      hwnd: probe.hwnd,
      focusHwnd: probe.focusHwnd,
    })
  }

  if (!probe.editable) {
    // A target that is not editable only gets the card with its explicit actions; the user's
    // clipboard is not overwritten in advance.
    addRuntimeEvent('info', 'recorder', 'Target is not editable; showing fallback card', {
      probeId: probe.probeId,
      pid: probe.pid,
      process: probe.process,
      verdict: probe.verdict,
      isCurrentAppProcess: probe.isCurrentAppProcess,
      detail: probe.detail,
    })
    return { status: 'failed', reason: 'not_editable' }
  }

  await ports.waitForModifierRelease()
  if (!ports.isRunCurrent(runId)) return { status: 'stale' }

  // Once pasteText reaches SendInput on the Rust side it cannot be undone. Close the local cancel
  // window first, then confirm that the native Esc mode is off, and check the run last; a cancel
  // that was already queued finds the window closed and is ignored.
  ports.closeCancelWindow()
  await services.overlay.disableEscapeAction()
  if (!ports.isRunCurrent(runId)) return { status: 'stale' }

  // Pass the captured probe so the native side pastes into the original window.
  const pasteStartedAt = Date.now()
  const result = await services.paste.pasteText(text, probe, services.settings.current.protectClipboard)
  if (!ports.isRunCurrent(runId)) return { status: 'stale' }

  const pasteTiming = {
    finalToPasteDoneMs: Date.now() - receivedAt,
    pasteExecMs: Date.now() - pasteStartedAt,
  }
  if (result.ok) {
    addRuntimeEvent('info', 'recorder', 'External text insertion succeeded', {
      strategy: result.strategy,
      detail: result.detail,
      attempts: result.attempts,
      ...pasteTiming,
    })
    return { status: 'inserted' }
  }

  // The paste command failed (SendInput error, timeout, etc.). The card lets the user copy or
  // dismiss the text explicitly; the clipboard is not overwritten automatically here.
  const level = result.reason === 'paste_exception' ? 'error' : 'warn'
  addRuntimeEvent(level, 'recorder', 'External text insertion failed; showing fallback card', {
    strategy: result.strategy,
    reason: result.reason,
    detail: result.detail,
    attempts: result.attempts,
    ...pasteTiming,
  })
  return { status: 'failed', reason: result.reason || 'paste_failed' }
}
