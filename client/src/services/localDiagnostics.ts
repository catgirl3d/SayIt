import { invoke } from '@tauri-apps/api/core'

/** One compute device the local GGUF engine can use. Mirrors `GgufDevice` in `models/gguf_asr.rs`. */
export interface GgufDevice {
  /** Device kind as the engine reports it, e.g. 'cpu' or 'vulkan'. */
  kind: string
  name: string
  /** Available memory in MB: system memory for the CPU, video memory for a GPU. */
  memory_mb: number
}

/** Live state of the local GGUF engine. Mirrors `GgufDiagnostics` in `models/gguf_asr.rs`. */
export interface GgufDiagnostics {
  devices: GgufDevice[]
  current_backend: string | null
  /** Id of the model that is loading right now. While it is non-null, `current_backend` is always null. */
  loading_model: string | null
  native_version: string
  /** Working set of the app process in MB. */
  process_memory_mb: number
}

/**
 * Reads the local engine state through the `gguf_asr_diagnostics` command. A failure is not caught here:
 * each caller decides what it means for its own UI.
 */
export function loadGgufDiagnostics(): Promise<GgufDiagnostics> {
  return invoke<GgufDiagnostics>('gguf_asr_diagnostics')
}
