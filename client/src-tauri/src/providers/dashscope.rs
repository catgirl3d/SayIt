//! DashScope (Alibaba Model Studio) error tables shared by the Qwen providers.
//!
//! The codes come from the general error table published at
//! <https://www.alibabacloud.com/help/en/model-studio/error-code>, which the
//! WebSocket APIs reference for the errors they report in-band, plus
//! `invalid_value` from the realtime server-event examples. Only the
//! documented codes are mapped: an unknown code becomes `connect_failed`
//! instead of a guess from the message text, so a request ID or a word inside
//! a server message cannot invent a category.

use super::diag;
use crate::error_protocol::ErrorCode;
use tokio_tungstenite::tungstenite;

/// Maps a DashScope error code to the app's stable code.
///
/// The code is matched exactly after trimming, including its case: the table
/// uses the published spelling. `Throttling.` is a prefix family (for example
/// `Throttling.RateQuota`), but `ThrottlingX` is not a throttling code.
pub(super) fn error_code(code: &str) -> ErrorCode {
    match code.trim() {
        "InvalidApiKey" | "invalid_api_key" => ErrorCode::ProviderBadKey,
        "Arrearage"
        | "isv.OUT_OF_SERVICE"
        | "PrepaidBillOverdue"
        | "PostpaidBillOverdue"
        | "BudgetLimitExceeded" => ErrorCode::ProviderInsufficientBalance,
        "AccessDenied"
        | "access_denied"
        | "AccessDenied.Unpurchased"
        | "Model.AccessDenied"
        | "Workspace.AccessDenied"
        | "App.AccessDenied"
        | "Endpoint.AccessDenied" => ErrorCode::ProviderForbidden,
        "ModelNotFound" | "model_not_found" | "Model not exist." => ErrorCode::ProviderNoModel,
        "Throttling"
        | "insufficient_quota"
        | "LimitRequests"
        | "limit_requests"
        | "rate_limit_exceeded"
        | "AllocationQuota.FreeTierOnly" => ErrorCode::ProviderRateLimit,
        "InvalidParameter" | "invalid_value" => ErrorCode::ProviderBadRequest,
        "RequestTimeOut" => ErrorCode::ProviderTimeout,
        _ if code.trim().starts_with("Throttling.") => ErrorCode::ProviderRateLimit,
        _ => ErrorCode::ConnectFailed,
    }
}

/// Whether the server's message is the specific upload-speed rejection.
///
/// `1007` alone is the generic WebSocket "invalid frame payload data" code, so
/// it is not enough: a malformed frame must not be uploaded again for nothing.
/// We require either the server's exact wording or a 1007 whose reason mentions
/// traffic, a rate limit, or an exceeded rate. A bare "limit" is not enough:
/// payload-size failures also use that word.
pub(super) fn is_rate_limited(error: &str) -> bool {
    let lower = error.to_lowercase();
    if lower.contains("input traffic exceeds") {
        return true;
    }
    lower.contains("code=1007")
        && (lower.contains("traffic")
            || lower.contains("rate limit")
            || lower.contains("rate-limit")
            || lower.contains("rate exceeded"))
}

/// The close code and reason of a WebSocket close frame, rendered for a message.
pub(super) fn close_frame_reason(frame: Option<tungstenite::protocol::CloseFrame<'_>>) -> String {
    frame
        .as_ref()
        .map(render_close)
        .unwrap_or_else(|| "No details".to_string())
}

/// The `code=<N> reason=<R>` rendering shared by [`close_frame_reason`] and [`close_code`], so
/// the upload-speed check in a close code reads the same string as the message and the retry
/// decision built from `close_frame_reason`.
fn render_close(frame: &tungstenite::protocol::CloseFrame<'_>) -> String {
    format!(
        "code={} reason={}",
        frame.code,
        diag::truncate(&frame.reason, 200)
    )
}

/// Classifies a server close frame by its number and reason.
///
/// The upload-speed close is recognized by the same predicate as the retry
/// decision in Qwen Omni, applied to the same rendered `code=<N> reason=<R>`
/// text that `close_frame_reason` produces. `1007` with a "model not found"
/// reason means the model name is wrong or the service is not enabled
/// (`10070` is a different number). Everything else is `connect_failed`.
pub(super) fn close_code(frame: &tungstenite::protocol::CloseFrame<'_>) -> ErrorCode {
    if is_rate_limited(&render_close(frame)) {
        return ErrorCode::ProviderRateLimit;
    }
    if u16::from(frame.code) == 1007
        && frame
            .reason
            .to_ascii_lowercase()
            .contains("model not found")
    {
        return ErrorCode::ProviderNoModel;
    }
    ErrorCode::ConnectFailed
}

#[cfg(test)]
mod tests {
    use super::{close_code, error_code};
    use crate::error_protocol::ErrorCode;
    use tokio_tungstenite::tungstenite::protocol::CloseFrame;

    fn close(code: u16, reason: &str) -> ErrorCode {
        close_code(&CloseFrame {
            code: code.into(),
            reason: reason.into(),
        })
    }

    #[test]
    fn every_documented_code_maps_to_its_category() {
        for code in ["InvalidApiKey", "invalid_api_key"] {
            assert_eq!(error_code(code), ErrorCode::ProviderBadKey, "code={code}");
        }
        for code in [
            "Arrearage",
            "isv.OUT_OF_SERVICE",
            "PrepaidBillOverdue",
            "PostpaidBillOverdue",
            "BudgetLimitExceeded",
        ] {
            assert_eq!(
                error_code(code),
                ErrorCode::ProviderInsufficientBalance,
                "code={code}"
            );
        }
        for code in [
            "AccessDenied",
            "access_denied",
            "AccessDenied.Unpurchased",
            "Model.AccessDenied",
            "Workspace.AccessDenied",
            "App.AccessDenied",
            "Endpoint.AccessDenied",
        ] {
            assert_eq!(
                error_code(code),
                ErrorCode::ProviderForbidden,
                "code={code}"
            );
        }
        for code in ["ModelNotFound", "model_not_found", "Model not exist."] {
            assert_eq!(error_code(code), ErrorCode::ProviderNoModel, "code={code}");
        }
        for code in [
            "Throttling",
            "Throttling.RateQuota",
            "Throttling.AllocationQuota",
            "insufficient_quota",
            "LimitRequests",
            "limit_requests",
            "rate_limit_exceeded",
            "AllocationQuota.FreeTierOnly",
        ] {
            assert_eq!(
                error_code(code),
                ErrorCode::ProviderRateLimit,
                "code={code}"
            );
        }
        for code in ["InvalidParameter", "invalid_value"] {
            assert_eq!(
                error_code(code),
                ErrorCode::ProviderBadRequest,
                "code={code}"
            );
        }
        assert_eq!(error_code("RequestTimeOut"), ErrorCode::ProviderTimeout);
        assert_eq!(error_code(" InvalidApiKey "), ErrorCode::ProviderBadKey);
    }

    #[test]
    fn unknown_codes_are_connect_failed_instead_of_guessed_from_text() {
        for code in [
            "ThrottlingX",
            "throttling",
            "InternalError",
            "CLIENT_ERROR",
            "",
        ] {
            assert_eq!(error_code(code), ErrorCode::ConnectFailed, "code={code}");
        }
    }

    #[test]
    fn closes_are_classified_by_number_and_reason() {
        assert_eq!(close(1007, "Model not found"), ErrorCode::ProviderNoModel);
        assert_eq!(
            close(1007, "Input traffic exceeds the limit of 2560KB/s"),
            ErrorCode::ProviderRateLimit
        );
        assert_eq!(close(10070, "Model not found"), ErrorCode::ConnectFailed);
        assert_eq!(close(1011, "internal"), ErrorCode::ConnectFailed);
    }
}
