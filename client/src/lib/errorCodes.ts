/**
 * Error codes shared with the Rust side.
 * A Rust test (`client/src-tauri/src/error_protocol.rs`) parses this file, and `ci-rust.yml`
 * runs Rust CI when it changes, so it holds only the Rust contract.
 */

/**
 * Error codes the native (Rust/Tauri) side sends in the `sayit_error:` envelope.
 * A Rust test (`client/src-tauri/src/error_protocol.rs`) parses this array, so keep one
 * `'code',` entry per line and close the list with `] as const`.
 */
export const NATIVE_ERROR_CODES = [
  'provider_timeout',
  'provider_unreachable',
  'provider_bad_key',
  'provider_insufficient_balance',
  'provider_invalid_audio',
  'provider_forbidden',
  'provider_rate_limit',
  'provider_no_model',
  'provider_model_list_unavailable',
  'truncated_completion',
  'empty_completion',
  'deepgram_keyterm_retry_failed',
  'download_network',
  'download_busy',
  'download_source_mismatch',
  'download_no_space',
  'download_permission',
  'download_checksum',
  'download_failed',
  'connect_failed',
] as const

/**
 * A control code, not a UI code: the frontend reads it raw via `errorProtocolCode`.
 * Must equal `ErrorCode::AsrProtocolMismatch` in Rust.
 */
export const ASR_PROTOCOL_MISMATCH_CODE = 'asr_protocol_mismatch'
