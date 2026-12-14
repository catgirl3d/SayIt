/**
 * Error codes shared with the Rust side.
 * A Rust test (`client/src-tauri/src/error_protocol.rs`) parses this file, and `ci-rust.yml`
 * runs Rust CI when it changes, so it holds only the Rust contract.
 */

/**
 * Codes the native (Rust/Tauri) side sends in the `sayit_error:` envelope. Keep one `'code',`
 * per line and close with `] as const`: the Rust test parses this layout.
 */
export const NATIVE_ERROR_CODES = [
  'provider_timeout',
  'provider_unreachable',
  'provider_bad_key',
  'provider_insufficient_balance',
  'provider_invalid_audio',
  'provider_bad_request',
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
  'local_asr_failed',
  'connect_failed',
] as const

/**
 * A control code, not a UI code: the frontend reads it raw via `hasErrorCode`.
 * Must equal `ErrorCode::AsrProtocolMismatch` in Rust.
 */
export const ASR_PROTOCOL_MISMATCH_CODE = 'asr_protocol_mismatch'
