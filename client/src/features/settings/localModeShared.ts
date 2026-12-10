// Shared local-mode types and helpers used by both the model catalog and the engine settings card.

import type { GgufDevice } from '@/services/localDiagnostics'
import { t } from '@/i18n'

/** Window event for a model storage location change: after the directory is changed in the
 *  engine settings card (LocalModeAdvancedSection), tell the model list card to refresh its
 *  downloaded state — the two cards hold their own state and are not in the same component tree. */
export const MODELS_DIR_CHANGED_EVENT = 'sayit:models-dir-changed'

function formatList(items: string[]): string {
  return items.join(t('common.listSeparator'))
}

/**
 * Names the GPUs among the local engine's devices for the hardware hints in local mode: CPU entries are
 * skipped, `(R)` / `(TM)` marks are dropped from names, and VRAM is appended when the engine reports it.
 * Empty when there is no GPU.
 */
export function formatGpuSummary(devices: GgufDevice[]): string {
  return formatList(
    devices
      .filter((d) => d.kind !== 'cpu')
      .map((d) => `${d.name.replace(/\((R|TM)\)/gi, '')}${d.memory_mb > 0 ? t('local.vram', { gb: (d.memory_mb / 1024).toFixed(0) }) : ''}`),
  )
}

export interface ModelFile {
  name: string
  url: string
  size_bytes: number
  sha256: string | null
}

export interface DownloadSource {
  source: string
  files: ModelFile[]
}

export interface ModelInfo {
  id: string
  name: string
  description: string
  model_type: string
  total_size_bytes: number
  languages: string[]
  sources: DownloadSource[]
  speed?: number
  accuracy?: number
  memory_mb?: number
  languages_label?: string
  quant?: string
}

export interface DownloadProgress {
  model_id: string
  file_name: string
  downloaded_bytes: number
  total_bytes: number
  percent: number
  file_index: number
  file_count: number
  status: string
  error: string | null
}

export interface ModelsDirInfo {
  current: string
  default_dir: string
  is_custom: boolean
}
