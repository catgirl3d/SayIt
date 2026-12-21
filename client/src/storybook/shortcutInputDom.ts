import { fireEvent, within } from '@testing-library/react'

/** The whole shortcut input, including its validation message, found from its label. */
export function shortcutInputRoot(labelNode: HTMLElement): HTMLElement {
  const row = labelNode.closest('.flex.items-center.justify-between')
  const root = row?.parentElement
  if (!root) throw new Error(`Could not find shortcut input root for ${labelNode.textContent}`)
  return root
}

export function shortcutRecordButton(root: HTMLElement): HTMLElement {
  return within(root).getAllByRole('button')[0]
}

/** Starts recording in the input and presses one key combination. */
export function recordShortcut(root: HTMLElement, key: string, code: string, options: KeyboardEventInit = {}): void {
  fireEvent.click(shortcutRecordButton(root))
  fireEvent.keyDown(window, { key, code, ...options })
  fireEvent.keyUp(window, { key, code, ...options })
}
