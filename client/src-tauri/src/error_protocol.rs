//! Stable error envelope shared by Rust commands and the web UI.
//!
//! Human-readable details are intentionally not the contract: providers may return them in
//! different languages, and our own diagnostics can be reworded. The frontend classifies by
//! `code` and only shows `detail` as secondary diagnostic text.

const PREFIX: &str = "sayit_error:";

/// How a code is consumed: a UI code, a raw control code, or a parallel-downloader internal code.
#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeKind {
    Native,
    Control,
    Internal,
}

/// Defines every wire code exactly once: its variant, its string, and (for tests) its kind.
/// Native codes must match `NATIVE_ERROR_CODES` in `client/src/lib/errorMessages.ts`.
macro_rules! error_codes {
    ($($variant:ident = $code:literal, $kind:ident;)+) => {
        /// A stable `sayit_error` code. Native codes are UI codes and must match the frontend list.
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub enum ErrorCode {
            $($variant,)+
        }

        impl ErrorCode {
            #[cfg(test)]
            pub const ALL: &'static [ErrorCode] = &[$(ErrorCode::$variant,)+];

            pub const fn as_str(self) -> &'static str {
                match self {
                    $(ErrorCode::$variant => $code,)+
                }
            }

            #[cfg(test)]
            pub const fn kind(self) -> CodeKind {
                match self {
                    $(ErrorCode::$variant => CodeKind::$kind,)+
                }
            }
        }
    };
}

error_codes! {
    ProviderTimeout = "provider_timeout", Native;
    ProviderUnreachable = "provider_unreachable", Native;
    ProviderBadKey = "provider_bad_key", Native;
    ProviderInsufficientBalance = "provider_insufficient_balance", Native;
    ProviderInvalidAudio = "provider_invalid_audio", Native;
    ProviderForbidden = "provider_forbidden", Native;
    ProviderRateLimit = "provider_rate_limit", Native;
    ProviderNoModel = "provider_no_model", Native;
    ProviderModelListUnavailable = "provider_model_list_unavailable", Native;
    TruncatedCompletion = "truncated_completion", Native;
    EmptyCompletion = "empty_completion", Native;
    DeepgramKeytermRetryFailed = "deepgram_keyterm_retry_failed", Native;
    DownloadNetwork = "download_network", Native;
    DownloadBusy = "download_busy", Native;
    DownloadSourceMismatch = "download_source_mismatch", Native;
    DownloadNoSpace = "download_no_space", Native;
    DownloadPermission = "download_permission", Native;
    DownloadChecksum = "download_checksum", Native;
    DownloadFailed = "download_failed", Native;
    ConnectFailed = "connect_failed", Native;

    AsrProtocolMismatch = "asr_protocol_mismatch", Control;

    DownloadRangeInvalid = "download_range_invalid", Internal;
    DownloadSourceChanged = "download_source_changed", Internal;
    DownloadParallelVerifyFailed = "download_parallel_verify_failed", Internal;
}

pub fn encode(code: ErrorCode, detail: impl AsRef<str>) -> String {
    format!("{}{}:{}", PREFIX, code.as_str(), detail.as_ref())
}

/// Splits `sayit_error:<code>:<detail>` back into its parts; `None` when the value is not an
/// envelope. This is the syntactic parse the web UI performs, not validation of a known code:
/// only a prefix at the start counts, the code ends at the first `:`, and the rest — including
/// further colons — is detail.
pub fn decode(message: &str) -> Option<(&str, &str)> {
    message.strip_prefix(PREFIX)?.split_once(':')
}

/// True when `message` is an envelope whose code equals `code` exactly.
pub fn has_code(message: &str, code: ErrorCode) -> bool {
    matches!(decode(message), Some((decoded, _)) if decoded == code.as_str())
}

/// Wraps the detail of an envelope while keeping its code string exactly as decoded, including
/// codes this crate does not know. A plain message is wrapped whole.
pub fn map_detail(message: &str, wrap: impl FnOnce(&str) -> String) -> String {
    match decode(message) {
        Some((code, detail)) => format!("{}{}:{}", PREFIX, code, wrap(detail)),
        None => wrap(message),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frontend_native_codes() -> Vec<String> {
        let source = include_str!("../../src/lib/errorMessages.ts");
        let mut lines = source.lines();
        let mut codes = Vec::new();
        let mut found_header = false;
        let mut found_end = false;

        for line in lines.by_ref() {
            if line == "export const NATIVE_ERROR_CODES = [" {
                found_header = true;
                break;
            }
        }
        assert!(found_header, "NATIVE_ERROR_CODES header not found");

        for line in lines {
            if line == "] as const" {
                found_end = true;
                break;
            }
            let trimmed = line.trim();
            let Some(quoted) = trimmed
                .strip_prefix('\'')
                .and_then(|rest| rest.strip_suffix("',"))
            else {
                panic!("unexpected NATIVE_ERROR_CODES line: {line}");
            };
            assert!(
                !quoted.contains('\'') && !quoted.contains(','),
                "unexpected NATIVE_ERROR_CODES line: {line}"
            );
            codes.push(quoted.to_string());
        }
        assert!(
            found_end,
            "NATIVE_ERROR_CODES terminator `] as const` not found"
        );

        let mut sorted = codes.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(
            sorted.len(),
            codes.len(),
            "NATIVE_ERROR_CODES has duplicates"
        );

        codes
    }

    #[test]
    fn native_codes_match_frontend() {
        // The frontend list must stay exactly in sync with the Native codes Rust can send.
        let mut frontend = frontend_native_codes();
        frontend.sort();

        let mut native: Vec<&str> = ErrorCode::ALL
            .iter()
            .filter(|code| code.kind() == CodeKind::Native)
            .map(|code| code.as_str())
            .collect();
        native.sort();

        assert_eq!(frontend, native);
    }

    #[test]
    fn control_code_matches_frontend_consumer() {
        let source = include_str!("../../src/services/transcription/customAsrRequest.ts");
        let line = source
            .lines()
            .find(|line| line.starts_with("const AUTO_PROTOCOL_MISMATCH_CODE = '"))
            .expect("AUTO_PROTOCOL_MISMATCH_CODE declaration not found");
        let value = line
            .strip_prefix("const AUTO_PROTOCOL_MISMATCH_CODE = '")
            .and_then(|rest| rest.strip_suffix('\''))
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| panic!("malformed AUTO_PROTOCOL_MISMATCH_CODE line: {line}"));
        assert_eq!(value, ErrorCode::AsrProtocolMismatch.as_str());
    }

    #[test]
    fn code_strings_are_unique() {
        for (index, code) in ErrorCode::ALL.iter().enumerate() {
            for other in ErrorCode::ALL.iter().skip(index + 1) {
                assert_ne!(
                    code.as_str(),
                    other.as_str(),
                    "duplicate error code string: {}",
                    code.as_str()
                );
            }
        }
    }

    #[test]
    fn has_code_matches_only_the_exact_code() {
        assert!(has_code(
            "sayit_error:download_network: connection reset",
            ErrorCode::DownloadNetwork
        ));
        assert!(!has_code("plain failure", ErrorCode::DownloadNetwork));
        assert!(!has_code(
            "sayit_error:download_checksum: mismatch",
            ErrorCode::DownloadNetwork
        ));
        assert!(!has_code(
            "sayit_error:download_network_x: prefix only",
            ErrorCode::DownloadNetwork
        ));
    }

    #[test]
    fn map_detail_keeps_the_code_and_wraps_only_the_detail() {
        assert_eq!(
            map_detail("sayit_error:provider_bad_key:HTTP 401", |detail| format!(
                "context: {detail}"
            )),
            "sayit_error:provider_bad_key:context: HTTP 401"
        );
        assert_eq!(
            map_detail("sayit_error:unknown_future_code:detail", |detail| format!(
                "wrapped {detail}"
            )),
            "sayit_error:unknown_future_code:wrapped detail"
        );
        assert_eq!(
            map_detail("plain failure", |message| format!("wrapped {message}")),
            "wrapped plain failure"
        );
        assert_eq!(
            map_detail("sayit_error:code:first:second", |detail| detail.to_string()),
            "sayit_error:code:first:second"
        );
    }

    #[test]
    fn keeps_colons_and_unicode_in_detail() {
        assert_eq!(
            encode(ErrorCode::ProviderBadKey, "HTTP 401: 密钥无效"),
            "sayit_error:provider_bad_key:HTTP 401: 密钥无效"
        );
    }

    #[test]
    fn decode_mirrors_the_encode_format() {
        assert_eq!(
            decode("sayit_error:provider_bad_key:HTTP 401: 密钥无效"),
            Some(("provider_bad_key", "HTTP 401: 密钥无效"))
        );
        assert_eq!(decode("sayit_error:code:"), Some(("code", "")));
        assert_eq!(decode("sayit_error::detail"), Some(("", "detail")));
        assert_eq!(decode("sayit_error:missing-separator"), None);
        assert_eq!(decode("prefix sayit_error:code:detail"), None);
    }
}
