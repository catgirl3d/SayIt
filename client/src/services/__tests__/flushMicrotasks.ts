// Captured when the module loads, because vi.useFakeTimers() replaces the global one. Import this
// module statically: loaded under fake timers, it would capture the fake.
const realSetImmediate = Reflect.get(globalThis, 'setImmediate') as (callback: () => void) => void

/**
 * Lets every queued promise callback run, however long the chain is: microtasks drain before the
 * next macrotask. Fake timers do not advance, so work behind a timer stays pending.
 */
export function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => { realSetImmediate(resolve) })
}
