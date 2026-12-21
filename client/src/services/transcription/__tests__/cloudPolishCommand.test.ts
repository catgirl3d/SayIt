import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CloudPolishTimeoutError, withCloudPolishTimeout } from '../cloudPolishCommand'

describe('withCloudPolishTimeout', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('passes the result through and leaves no timer behind', async () => {
    const result = { text: 'Paris.', elapsed_ms: 10 }

    await expect(withCloudPolishTimeout(Promise.resolve(result), 1000, 'Ask AI')).resolves.toBe(result)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('passes a request failure through and leaves no timer behind', async () => {
    const error = new Error('request failed')

    await expect(withCloudPolishTimeout(Promise.reject(error), 1000, 'Ask AI')).rejects.toBe(error)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects with CloudPolishTimeoutError when the request outlives the limit', async () => {
    const pending = withCloudPolishTimeout(new Promise(() => {}), 1000, 'Ask AI')
    const rejection = expect(pending).rejects.toSatisfy((error: unknown) => (
      error instanceof CloudPolishTimeoutError
      && String(error) === 'Error: Ask AI timed out after 1000ms'
    ))

    await vi.advanceTimersByTimeAsync(1000)
    await rejection
  })
})
