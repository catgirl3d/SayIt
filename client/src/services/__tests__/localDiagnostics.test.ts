import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockInvoke = vi.hoisted(() => vi.fn())

vi.mock('@tauri-apps/api/core', () => ({ invoke: mockInvoke }))

import { loadGgufDiagnostics } from '../localDiagnostics'

describe('loadGgufDiagnostics', () => {
  beforeEach(() => {
    mockInvoke.mockReset()
  })

  it('returns the diagnostics from the native command unchanged', async () => {
    const diag = {
      devices: [],
      current_backend: null,
      loading_model: null,
      native_version: '1.2.0',
      process_memory_mb: 1240,
    }
    mockInvoke.mockResolvedValue(diag)

    await expect(loadGgufDiagnostics()).resolves.toBe(diag)
    expect(mockInvoke.mock.calls).toStrictEqual([['gguf_asr_diagnostics']])
  })

  it('propagates the native command error unchanged', async () => {
    const error = new Error('diagnostics unavailable')
    mockInvoke.mockRejectedValue(error)

    await expect(loadGgufDiagnostics()).rejects.toBe(error)
  })
})
