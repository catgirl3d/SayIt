import { invoke } from '@tauri-apps/api/core'
import type { TextContext } from '@/types/appContext'
import type { buildAiProviderConfig } from '@/services/settings/aiProviderCatalog'

export interface CloudPolishRequest {
  text: string
  ai_config: ReturnType<typeof buildAiProviderConfig>
  system_prompt: string | null
  text_context: TextContext | null
  stream: boolean
  request_id: string | null
}

export interface CloudPolishResult {
  text: string
  elapsed_ms: number
}

export function invokeCloudPolish(request: CloudPolishRequest): Promise<CloudPolishResult> {
  return invoke<CloudPolishResult>('cloud_polish', { request })
}

/** A request that outlived the client-side wait limit. */
export class CloudPolishTimeoutError extends Error {}

/**
 * Gives up on a request after `timeoutMs`; `label` names the caller in the error message.
 * The native request keeps running, and its late result is ignored.
 */
export async function withCloudPolishTimeout(
  request: Promise<CloudPolishResult>,
  timeoutMs: number,
  label: string,
): Promise<CloudPolishResult> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new CloudPolishTimeoutError(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        )
      }),
    ])
  } finally {
    clearTimeout(timeoutId)
  }
}
