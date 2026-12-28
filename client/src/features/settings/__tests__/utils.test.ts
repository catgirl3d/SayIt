import { describe, expect, it } from 'vitest'
import { eventToAccelerator } from '../utils'

function keyEvent(
  key: string,
  code: string,
  modifiers: Partial<Pick<KeyboardEvent, 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>> = {},
): KeyboardEvent {
  return {
    key,
    code,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ...modifiers,
  } as KeyboardEvent
}

describe('eventToAccelerator', () => {
  it.each([
    {
      name: 'a Cyrillic letter on the physical K key with Ctrl',
      key: 'л',
      code: 'KeyK',
      modifiers: { ctrlKey: true },
      expected: 'CommandOrControl+K',
    },
    {
      name: 'a shifted digit whose character is punctuation',
      key: '!',
      code: 'Digit1',
      modifiers: { altKey: true, shiftKey: true },
      expected: 'Alt+Shift+1',
    },
    {
      name: 'a Latin letter on another physical key (AZERTY)',
      key: 'a',
      code: 'KeyQ',
      modifiers: { ctrlKey: true },
      expected: 'CommandOrControl+A',
    },
    {
      name: 'punctuation on a letter key (Dvorak)',
      key: "'",
      code: 'KeyQ',
      modifiers: { ctrlKey: true },
      expected: "CommandOrControl+'",
    },
    {
      name: 'a plain digit',
      key: '1',
      code: 'Digit1',
      modifiers: { altKey: true },
      expected: 'Alt+1',
    },
    {
      name: 'a bare modifier',
      key: 'Alt',
      code: 'AltLeft',
      modifiers: { altKey: true },
      expected: null,
    },
  ])('maps $name', ({ key, code, modifiers, expected }) => {
    expect(eventToAccelerator(keyEvent(key, code, modifiers))).toBe(expected)
  })
})
