import { addRuntimeEvent } from '../debugLog'
import { dismissNotice, isNoticeDismissed } from '../notice'
import type { ServerAiSource } from './serverAiSource'

/** Fixed id for the server-without-AI banner, kept apart from server-sent notice ids by the `client:` prefix. */
export const SERVER_AI_NOTICE_ID = 'client:server-ai-unavailable'

export interface ServerAiNoticeState {
  /** The `llm` flag of the latest `ready` message; null before one arrives and after a disconnect. */
  serverLlm: boolean | null
  /** The saved banner dismissal; null until it has been read. */
  dismissed: boolean | null
}

const initialState: ServerAiNoticeState = { serverLlm: null, dismissed: null }
let state = initialState
const listeners = new Set<() => void>()
let dismissalReadStarted = false
let readGeneration = 0

function notify() {
  for (const listener of [...listeners]) listener()
}

function update(patch: Partial<ServerAiNoticeState>): void {
  const next = { ...state, ...patch }
  if (next.serverLlm === state.serverLlm && next.dismissed === state.dismissed) return
  state = next
  notify()
}

export function getServerAiNoticeState(): ServerAiNoticeState {
  return state
}

export function subscribeServerAiNotice(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function readDismissal(): void {
  if (dismissalReadStarted) return
  dismissalReadStarted = true
  const generation = readGeneration
  void isNoticeDismissed(SERVER_AI_NOTICE_ID).then(
    (dismissed) => {
      if (generation !== readGeneration) return
      // A dismissal made while the read was in flight wins over the saved value.
      if (state.dismissed === true) return
      update({ dismissed })
    },
    () => {
      if (generation !== readGeneration) return
      addRuntimeEvent('warn', 'server', 'Could not read the server AI notice dismissal')
      if (state.dismissed === true) return
      update({ dismissed: false })
    },
  )
}

export function noteServerLlm(llm: boolean | null): void {
  update({ serverLlm: llm })
  // The banner is relevant only when the server reports no AI; the saved dismissal is read lazily.
  if (llm === false) readDismissal()
}

export async function dismissServerAiNotice(): Promise<void> {
  update({ dismissed: true })
  try {
    await dismissNotice(SERVER_AI_NOTICE_ID)
  } catch {
    addRuntimeEvent('warn', 'server', 'Could not save the server AI notice dismissal')
  }
}

export function isServerAiBannerVisible(input: {
  aiEnabled: boolean
  aiSource: ServerAiSource
  state: ServerAiNoticeState
}): boolean {
  return input.aiEnabled
    && input.aiSource === 'managed'
    && input.state.serverLlm === false
    && input.state.dismissed === false
}

/** Test and Storybook helper: back to the initial state, with no read in flight. */
export function resetServerAiNoticeState(): void {
  readGeneration += 1
  dismissalReadStarted = false
  update(initialState)
}
