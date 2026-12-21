/**
 * The `get_recording_window` answer that matches a test's `get_recording_context` answer: the
 * same target without the UI Automation text fields, and a probe that is not decisive, so the
 * full capture still settles the insertion verdict like before the window capture existed.
 *
 * Call it when the command is answered, not when the harness is built: tests reassign their
 * recording context. A null app context stays null.
 */
export function recordingWindowAnswer(context: { appContext: object | null; probe: object }) {
  let appContext: object | null = null
  if (context.appContext) {
    const windowContext = { ...(context.appContext as Record<string, unknown>) }
    delete windowContext.textContext
    delete windowContext.textContextDiag
    appContext = windowContext
  }
  return { appContext, probe: { ...context.probe, decisive: false } }
}
