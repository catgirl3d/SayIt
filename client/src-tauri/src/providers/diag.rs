// 各 ASR / AI 供应商的统一诊断日志。
//
// 为什么需要这个模块：有用户报「没有检测到有效声音」，而我们手上除了这句话什么都没有。
// 当时除两条 realtime 路径外，其余 provider 在失败点一条日志都不写，返回的 Err 里也没有
// 任何服务端信息（HTTP 状态、响应体、追踪 ID），空结果更是走成功路径、前后端都不留痕迹。
// 结果是排查只能靠猜和反复问用户，而真正的原因（额度耗尽、资源未开通、服务端提前关连接）
// 本来在响应里写得很清楚。
//
// 三条硬约束，改这里之前先读：
//
//   1. **只记文本长度，绝不记识别文本或校对文本。** 公开版不留「用户说了什么」的痕迹，
//      与审计只记长度的口径一致。想加 text=... 的时候请停手。
//   2. **绝不记密钥。** 只记鉴权模式名（如 api_key(new-console)）。
//   3. **截断按字符边界，不按字节。** 供应商的报错体基本都是中文，`&s[..n]` 落在多字节
//      字符中间会直接 panic —— 而这些截断只在出错路径上执行，等于「一出错就崩」，
//      把一个看得懂的错误变成一次没有日志的崩溃。

use crate::error_protocol::{self, ErrorCode};
use crate::logging::write_log_line;
use tokio_tungstenite::tungstenite;

/// 统一前缀。所有 provider 日志共用一个标签，排查时 `Select-String '\[provider\]'`
/// 一次就能把整条调用链捞出来，不必知道用户用的是哪家。
const TAG: &str = "[RUST] [provider]";

/// 按**字符**边界截断，超长补省略号；顺手把控制字符换成空格。
///
/// 压平换行是为了守住「一行一条」的结构：响应体里的换行会把一条日志拆成多行，
/// 之后按行 grep 就再也对不齐了。
pub fn truncate(s: &str, max_chars: usize) -> String {
    let mut out: String = s
        .chars()
        .take(max_chars)
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    // 只多走一个字符就能判断有没有被截断，不必再遍历整串
    if s.chars().nth(max_chars).is_some() {
        out.push('…');
    }
    out
}

/// Builds one plain line: `<TAG> <scope> <stage>[ <detail>]`.
fn log_line(scope: &str, stage: &str, detail: &str) -> String {
    if detail.is_empty() {
        format!("{} {} {}", TAG, scope, stage)
    } else {
        format!("{} {} {} {}", TAG, scope, stage, detail)
    }
}

/// Logs one ordinary event (a request was sent, a resource was hit, and so on).
pub fn log(scope: &str, stage: &str, detail: &str) {
    write_log_line(&log_line(scope, stage, detail));
}

/// Classifies a reqwest transport failure by the error kind, never by its text, so a failed
/// request keeps the UI's "unreachable" and "timed out" guidance instead of falling back to
/// `connect_failed`.
///
/// The connect phase is checked first: a connect timeout means the host was never reached, so
/// the failure stays `provider_unreachable` and a retry may help, instead of becoming a
/// non-retryable `provider_timeout`. A timeout after the connection exists (the request budget
/// or a body read) is `provider_timeout`. A request-phase failure is a network-path problem: it
/// covers an interrupted send on an established connection, an interrupted upload of the
/// request body, and a response whose start is not HTTP (for example a proxy speaking another
/// protocol). Everything else — builder, response body, decode and redirect errors — is
/// `connect_failed`.
pub fn reqwest_code(error: &reqwest::Error) -> ErrorCode {
    if error.is_connect() {
        ErrorCode::ProviderUnreachable
    } else if error.is_timeout() {
        ErrorCode::ProviderTimeout
    } else if error.is_request() {
        ErrorCode::ProviderUnreachable
    } else {
        ErrorCode::ConnectFailed
    }
}

/// Classifies a WebSocket transport failure by its kind, never by its text. A connection the
/// peer dropped (an I/O error, or a close without the closing handshake) and a TLS failure (for
/// example an intercepting proxy) are network-path problems, so they are unreachable, and so is
/// a peer that closes TCP in the middle of the handshake, which tungstenite reports as
/// `HandshakeIncomplete`. Any other failure, including use of a socket that was already closed
/// normally, is connect_failed.
pub fn websocket_code(error: &tungstenite::Error) -> ErrorCode {
    match error {
        tungstenite::Error::Io(error) if error.kind() == std::io::ErrorKind::TimedOut => {
            ErrorCode::ProviderTimeout
        }
        tungstenite::Error::Io(_)
        | tungstenite::Error::Tls(_)
        | tungstenite::Error::Protocol(
            tungstenite::error::ProtocolError::ResetWithoutClosingHandshake,
        )
        | tungstenite::Error::Protocol(tungstenite::error::ProtocolError::HandshakeIncomplete) => {
            ErrorCode::ProviderUnreachable
        }
        _ => ErrorCode::ConnectFailed,
    }
}

/// Builds the one failure line format every path uses, so the diagnostics parser can read the
/// code token instead of guessing from the message text.
fn failure_line(scope: &str, stage: &str, code: ErrorCode, user_msg: &str) -> String {
    format!(
        "{} {} {} FAILED code={} {}",
        TAG,
        scope,
        stage,
        code.as_str(),
        truncate(user_msg, 400)
    )
}

/// Log a failure and return the **unchanged user-visible message** so `?` / `map_err` can use
/// it directly:
///
/// ```ignore
/// .map_err(|e| diag::fail(SCOPE, "send_audio", format!("Failed to send audio: {}", e)))?
/// ```
///
/// Deliberately "log and return the same string", so a missed log entry becomes impossible:
/// whenever this error is returned, it must have gone through the log. Otherwise logging would
/// always be partial coverage — some early return would be missed, and the missed one would be
/// exactly the branch that actually runs in production.
///
/// For an HTTP error response with a known status use [`fail_http`]; when the category is
/// known at the call site use [`fail_code`].
pub fn fail(scope: &str, stage: &str, user_msg: String) -> String {
    let code = classify_failure(stage, &user_msg);
    write_log_line(&failure_line(scope, stage, code, &user_msg));
    error_protocol::encode(code, user_msg)
}

/// Like `fail`, for an HTTP error response whose status is known: the status rules use
/// `status` instead of any three-digit number in the message, which also carries the
/// provider's body and trace headers.
pub fn fail_http(scope: &str, stage: &str, status: u16, user_msg: String) -> String {
    let code = classify_failure_with_status(stage, &user_msg, Some(status));
    write_log_line(&failure_line(scope, stage, code, &user_msg));
    error_protocol::encode(code, user_msg)
}

/// Explicit variant for failures whose semantic category is known at the call site.
pub fn fail_code(scope: &str, stage: &str, code: ErrorCode, user_msg: String) -> String {
    write_log_line(&failure_line(scope, stage, code, &user_msg));
    error_protocol::encode(code, user_msg)
}

/// Detail of a rejection line: the code and the unchanged user message, without the `FAILED`
/// marker, so the support bundle does not read the line as a provider failure.
fn rejection_detail(code: ErrorCode, user_msg: &str) -> String {
    format!(
        "rejected code={} {}",
        code.as_str(),
        truncate(user_msg, 400)
    )
}

/// The exact line [`reject`] writes. Split out so the diagnostics contract can be tested without
/// capturing the log file.
pub(crate) fn rejection_line(scope: &str, stage: &str, code: ErrorCode, user_msg: &str) -> String {
    log_line(scope, stage, &rejection_detail(code, user_msg))
}

/// Logs a call the application made into a live session that it cannot serve, and returns the
/// same envelope as [`fail_code`] with the same code and message. Such a call finds the session
/// not open, busy, owned by another caller, still closing, already open, or used in a way it does
/// not support (for example a cumulative finish on a subtitle stream).
///
/// This is not a provider failure: no request reached the provider, so the line deliberately
/// carries no `FAILED` marker and the support bundle does not count it. A rejection that first
/// reports a provider failure latched earlier is a real failure and keeps using [`fail_code`].
pub fn reject(scope: &str, stage: &str, code: ErrorCode, user_msg: String) -> String {
    write_log_line(&rejection_line(scope, stage, code, &user_msg));
    error_protocol::encode(code, user_msg)
}

/// Like [`fail`], for a failed WebSocket handshake or stream. A handshake rejection carries the
/// real HTTP response, so it goes through [`fail_http`] and the status rules; every other
/// tungstenite failure is classified by kind through [`websocket_code`].
pub fn fail_websocket(
    scope: &str,
    stage: &str,
    error: &tungstenite::Error,
    user_msg: String,
) -> String {
    match error {
        tungstenite::Error::Http(response) => {
            fail_http(scope, stage, response.status().as_u16(), user_msg)
        }
        _ => fail_code(scope, stage, websocket_code(error), user_msg),
    }
}

fn contains_http_status(message: &str, expected: &[u16]) -> bool {
    message
        .split(|ch: char| !ch.is_ascii_digit())
        .filter_map(|part| {
            (part.len() == 3)
                .then(|| part.parse::<u16>().ok())
                .flatten()
        })
        .any(|status| expected.contains(&status))
}

fn status_matches(status: Option<u16>, message: &str, expected: u16) -> bool {
    match status {
        Some(status) => status == expected,
        None => contains_http_status(message, &[expected]),
    }
}

fn classify_failure(stage: &str, message: &str) -> ErrorCode {
    classify_failure_with_status(stage, message, None)
}

/// The one HTTP-status-to-code table shared by every provider and by `fail_http`. `None` means
/// the status has no fixed meaning on its own: `fail_http` then applies the text rules (but not
/// the stage rule, because a response did arrive), while callers that go through `fail_code`
/// choose their own fallback code. 422 is the provider's own rejection of the request as invalid
/// (a validation failure, such as a missing model or an unsupported language), so it is neither a
/// connection failure nor worth retrying with the same request.
pub fn code_for_status(status: u16) -> Option<ErrorCode> {
    match status {
        401 => Some(ErrorCode::ProviderBadKey),
        402 => Some(ErrorCode::ProviderInsufficientBalance),
        403 => Some(ErrorCode::ProviderForbidden),
        404 => Some(ErrorCode::ProviderNoModel),
        408 => Some(ErrorCode::ProviderTimeout),
        422 => Some(ErrorCode::ProviderBadRequest),
        429 => Some(ErrorCode::ProviderRateLimit),
        _ => None,
    }
}

/// Failure text that names a rejected key.
fn names_rejected_key(lower: &str, message: &str) -> bool {
    lower.contains("unauthorized")
        || lower.contains("invalid api key")
        || lower.contains("invalid_api_key")
        || message.contains("认证失败")
        || message.contains("鉴权")
}

/// Failure text that names an exhausted quota or a rate limit.
fn names_quota_or_rate_limit(lower: &str, message: &str) -> bool {
    lower.contains("rate limit")
        || lower.contains("quota")
        || message.contains("欠费")
        || message.contains("余额")
}

fn classify_failure_with_status(stage: &str, message: &str, status: Option<u16>) -> ErrorCode {
    let lower = message.to_ascii_lowercase();
    // A known status decides on its own, and the response body cannot reclassify it. 403 is the
    // one exception: its more common causes are "this request should never have reached here" —
    // the CDN rejects by IP region, the account does not have this model enabled, or a WAF
    // blocks the request — and the body says not a word about the key. A direct Groq connection
    // from mainland China (the Cloudflare edge rejects by IP and returns
    // 403 {"error":{"message":"Forbidden"}} without even reading the auth header) must not be
    // reported as "the key was rejected". So a 403 body that clearly names the key or a quota
    // still narrows the category.
    if let Some(code) = status.and_then(code_for_status) {
        if status != Some(403) {
            return code;
        }
        if names_rejected_key(&lower, message) {
            return ErrorCode::ProviderBadKey;
        }
        if names_quota_or_rate_limit(&lower, message) {
            return ErrorCode::ProviderRateLimit;
        }
        return code;
    }
    // A status outside the table, or no status at all: the text rules apply, and the stage rule
    // below applies only when no response arrived. Only 401, 403, 404 and 429 are read from
    // digits in the message; 402 and 408 never are, because a request ID or a body that happens
    // to contain those numbers must not invent a category (#224).
    if status_matches(status, message, 401) || names_rejected_key(&lower, message) {
        return ErrorCode::ProviderBadKey;
    }
    if status_matches(status, message, 429) || names_quota_or_rate_limit(&lower, message) {
        return ErrorCode::ProviderRateLimit;
    }
    // Ordered after the rate-limit rule: 403 plus the word "quota" is more likely a quota
    // problem than a permission problem.
    if status_matches(status, message, 403) {
        return ErrorCode::ProviderForbidden;
    }
    if status_matches(status, message, 404)
        || lower.contains("model not found")
        || lower.contains("model does not exist")
    {
        return ErrorCode::ProviderNoModel;
    }
    if lower.contains("timeout") || lower.contains("timed out") || message.contains("超时") {
        return ErrorCode::ProviderTimeout;
    }
    // The stage rule only describes a failure that happened before any HTTP response existed:
    // the request never left, or the connection dropped. A response that did arrive means the
    // provider was reached, so a known status left unclassified by the table and the text rules
    // is connect_failed instead of unreachable.
    if status.is_none()
        && matches!(
            stage,
            "http_send" | "connect" | "send_request" | "recv" | "recv_ack"
        )
    {
        return ErrorCode::ProviderUnreachable;
    }
    ErrorCode::ConnectFailed
}

/// 记一条「服务端返回了空结果」。
///
/// 空结果走的是成功路径 —— 前端只会显示「未检测到有效声音」，然后什么都不记。
/// 用户明明说了两分钟话却看到这句提示时，这条日志是唯一的线索，所以务必带上服务端
/// 给的全部上下文（状态码、响应体摘要、追踪 ID）。
pub fn empty_result(scope: &str, detail: &str) {
    write_log_line(&format!("{} {} EMPTY_RESULT {}", TAG, scope, detail));
}

/// 记一次成功。**只记字符数，不记内容**（见文件头约束 1）。
pub fn ok(scope: &str, elapsed_ms: u64, text_chars: usize) {
    write_log_line(&format!(
        "{} {} ok elapsed={}ms chars={}",
        TAG, scope, elapsed_ms, text_chars
    ));
}

/// 出错时值得记下来的字段名。全是「服务端在解释为什么不行」的字段
/// （额度、资源未开通、限流、截断原因都在这里），不含任何识别内容。
const SAFE_FIELDS: &[&str] = &[
    "code",
    "error_code",
    "message",
    "msg",
    "status",
    "request_id",
    "finish_reason",
];

/// 明确排除的字段名：这些装的是识别文本 / 校对文本，一个都不能进日志。
const TEXT_FIELDS: &[&str] = &["text", "content", "transcript", "delta", "utterances"];

fn collect_safe_fields(value: &serde_json::Value, depth: usize, out: &mut Vec<String>) {
    // 限深既防御深层嵌套的大响应，也让日志长度可控
    if depth > 4 || out.len() >= 6 {
        return;
    }
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                if TEXT_FIELDS.iter().any(|t| k.eq_ignore_ascii_case(t)) {
                    continue;
                }
                // 只收标量。这一条是关键：OpenAI 兼容响应里的 `message` 是个**对象**，
                // 里面装着 content（识别/校对文本）—— 只收标量就自动把它挡在外面，
                // 同时保留 `message: "资源未开通"` 这种真正有用的字符串。
                let is_scalar = v.is_string() || v.is_number() || v.is_boolean();
                if is_scalar && SAFE_FIELDS.iter().any(|s| k.eq_ignore_ascii_case(s)) {
                    let raw = match v {
                        serde_json::Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
                    if !raw.is_empty() {
                        out.push(format!("{}={}", k, truncate(&raw, 120)));
                    }
                }
                collect_safe_fields(v, depth + 1, out);
            }
        }
        serde_json::Value::Array(items) => {
            for v in items.iter().take(3) {
                collect_safe_fields(v, depth + 1, out);
            }
        }
        _ => {}
    }
}

/// 描述一个 JSON 响应体，用于「拿到空结果」时留证。
///
/// **只取结构与错误字段，绝不取识别文本**（见文件头约束 1）。排查空结果要知道的是
/// 「服务端回了个什么形状、有没有说明原因」，而不是用户说了什么。
pub fn describe_json(raw: &str) -> String {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(raw) else {
        return format!("body_bytes={} (non-JSON)", raw.len());
    };
    let mut parts = vec![format!("body_bytes={}", raw.len())];
    if let Some(obj) = json.as_object() {
        let keys: Vec<&str> = obj.keys().map(|k| k.as_str()).collect();
        parts.push(format!("keys=[{}]", keys.join(",")));
    }
    let mut fields = Vec::new();
    collect_safe_fields(&json, 0, &mut fields);
    parts.extend(fields);
    parts.join(" ")
}

/// 供应商常用的服务端追踪 ID 头。用户报问题时带着它才能找供应商定位，没有就只能猜。
const TRACE_HEADERS: &[&str] = &[
    "X-Tt-Logid",    // 火山引擎（豆包）
    "x-request-id",  // 阿里云 DashScope / OpenAI 兼容服务通用
    "x-trace-id",    // ElevenLabs
    "x-ds-trace-id", // DeepSeek
    "req-id",
];

/// HTTP 响应里对排查有用的那部分：状态码 + 追踪 ID。
pub fn http_summary(status: reqwest::StatusCode, headers: &reqwest::header::HeaderMap) -> String {
    let mut parts = vec![format!("http={}", status.as_u16())];
    for name in TRACE_HEADERS {
        if let Some(v) = headers.get(*name).and_then(|v| v.to_str().ok()) {
            parts.push(format!("{}={}", name, v));
        }
    }
    parts.join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An internal rejection must return exactly the envelope of the failure path it replaced:
    /// the frontend contract (code and message) does not change, only the log line does.
    #[test]
    fn reject_returns_the_same_envelope_as_fail_code() {
        let message = "Session is not open".to_string();
        assert_eq!(
            reject(
                "deepgram/asr",
                "send_without_session",
                ErrorCode::ConnectFailed,
                message.clone()
            ),
            fail_code(
                "deepgram/asr",
                "send_without_session",
                ErrorCode::ConnectFailed,
                message
            )
        );
    }

    /// Every failure path logs through `failure_line`, so the diagnostics parser can rely on
    /// the `FAILED code=<code>` token instead of scanning the message.
    #[test]
    fn failure_line_carries_the_code_for_all_failure_paths() {
        for code in [
            ErrorCode::ConnectFailed,
            ErrorCode::ProviderRateLimit,
            ErrorCode::ProviderBadKey,
        ] {
            assert_eq!(
                failure_line("deepgram/asr", "recv", code, "detail"),
                format!(
                    "[RUST] [provider] deepgram/asr recv FAILED code={} detail",
                    code.as_str()
                )
            );
        }
    }

    /// The transport rule must key off the reqwest error kind, because reqwest's Display for a
    /// timeout carries no "timed out" text and the stage rule would otherwise report an
    /// unreachable provider.
    #[tokio::test]
    async fn reqwest_failures_are_classified_by_kind() {
        use super::super::http_client::test_support;

        // Generous margins: the server delay stays an order of magnitude above the client
        // timeout, so a loaded CI machine cannot turn the timeout case into a fast response.
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_millis(200))
            .no_proxy()
            .build()
            .unwrap();

        let (endpoint, server) = test_support::spawn_delayed_response_server(
            std::time::Duration::from_secs(2),
            200,
            "{}".to_string(),
        );
        let error = client.get(&endpoint).send().await.unwrap_err();
        server.join().unwrap();
        assert_eq!(reqwest_code(&error), ErrorCode::ProviderTimeout);

        // The headers arrive before this client's 1 s timeout; only the body arrives too late.
        let body_client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(1))
            .no_proxy()
            .build()
            .unwrap();
        let (endpoint, server) = test_support::spawn_response_server_with_delayed_body(
            std::time::Duration::from_secs(3),
            200,
            "{}".to_string(),
        );
        let response = body_client.get(&endpoint).send().await.unwrap();
        let error = response.text().await.unwrap_err();
        server.join().unwrap();
        assert_eq!(reqwest_code(&error), ErrorCode::ProviderTimeout);

        // The long timeout gives the cases below, which must not fail by timeout (a closed
        // connection and an invalid header), room on a slow CI machine; it is not reused for
        // the deliberately delayed cases.
        let patient_client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(5))
            .no_proxy()
            .build()
            .unwrap();

        // The server accepts the connection and closes it without answering: the connect phase
        // succeeded, so the failure happens while sending the request.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let close_server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            drop(stream);
        });
        let error = patient_client
            .get(format!("http://{}/response", address))
            .send()
            .await
            .unwrap_err();
        close_server.join().unwrap();
        assert!(error.is_request(), "unexpected error: {}", error);
        assert!(!error.is_connect(), "unexpected error: {}", error);
        assert_eq!(reqwest_code(&error), ErrorCode::ProviderUnreachable);

        // An invalid header value fails while building the request, before any connection.
        let error = patient_client
            .get("http://127.0.0.1:1/")
            .header("x-test", "bad\nvalue")
            .send()
            .await
            .unwrap_err();
        assert!(error.is_builder(), "unexpected error: {}", error);
        assert_eq!(reqwest_code(&error), ErrorCode::ConnectFailed);

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        // A refused loopback connection is immediate; the short timeout client is not reused here
        // so a slow accept can never turn this case into a timeout.
        let unreachable_client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(5))
            .no_proxy()
            .build()
            .unwrap();
        let error = unreachable_client
            .get(format!("http://{}/response", address))
            .send()
            .await
            .unwrap_err();
        assert_eq!(reqwest_code(&error), ErrorCode::ProviderUnreachable);
    }

    #[test]
    fn websocket_failures_are_classified_by_kind() {
        let timed_out = tungstenite::Error::Io(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "operation timed out",
        ));
        assert_eq!(websocket_code(&timed_out), ErrorCode::ProviderTimeout);

        let reset = tungstenite::Error::Io(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "connection reset",
        ));
        assert_eq!(websocket_code(&reset), ErrorCode::ProviderUnreachable);

        assert_eq!(
            websocket_code(&tungstenite::Error::ConnectionClosed),
            ErrorCode::ConnectFailed
        );
        assert_eq!(
            websocket_code(&tungstenite::Error::Protocol(
                tungstenite::error::ProtocolError::ResetWithoutClosingHandshake
            )),
            ErrorCode::ProviderUnreachable
        );
        assert_eq!(
            websocket_code(&tungstenite::Error::Protocol(
                tungstenite::error::ProtocolError::HandshakeIncomplete
            )),
            ErrorCode::ProviderUnreachable
        );
    }

    /// A server that accepts the TCP connection and closes it before the upgrade response is
    /// complete: depending on the OS, tungstenite reports `HandshakeIncomplete` or an I/O reset,
    /// and both must reach the user as an unreachable provider, not a failed connection.
    #[tokio::test]
    async fn websocket_handshake_closed_by_the_peer_is_unreachable() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let close_server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            drop(stream);
        });
        let error = tokio_tungstenite::connect_async(format!("ws://{}/", address))
            .await
            .unwrap_err();
        close_server.join().unwrap();
        let failure = fail_websocket("test/ws", "connect", &error, "failed".to_string());
        assert_eq!(envelope_code(&failure), "provider_unreachable", "{failure}");
    }

    #[test]
    fn classifies_provider_failures_before_the_detail_is_translated() {
        assert_eq!(
            classify_failure("http_status", "HTTP 401 Unauthorized"),
            ErrorCode::ProviderBadKey
        );
        assert_eq!(
            classify_failure("http_status", "HTTP 429 Too Many Requests"),
            ErrorCode::ProviderRateLimit
        );
        assert_eq!(
            classify_failure("connect", "Deepgram WebSocket connection timed out"),
            ErrorCode::ProviderTimeout
        );
        assert_eq!(
            classify_failure("http_send", "request timed out"),
            ErrorCode::ProviderTimeout
        );
        assert_eq!(
            classify_failure("connect", "socket closed"),
            ErrorCode::ProviderUnreachable
        );
    }

    /// 关键回归：403 不许再报成「密钥被拒绝」。
    ///
    /// 实测 Groq 在中国大陆 IP 上的响应就是这一行，且假密钥、真密钥、完全不带鉴权头
    /// 三种情况返回的内容**完全相同** —— 说明请求在边缘节点就被拒了，密钥从未被验证。
    /// 归成密钥问题会把用户引去反复重建密钥。
    #[test]
    fn forbidden_is_not_reported_as_a_bad_key() {
        assert_eq!(
            classify_failure(
                "http_status",
                r#"API error 403 Forbidden [http=403]: {"error":{"message":"Forbidden"}}"#
            ),
            ErrorCode::ProviderForbidden
        );
        // 403 但服务端明确提了密钥无效，仍然算密钥问题
        assert_eq!(
            classify_failure("http_status", "HTTP 403: Invalid API Key"),
            ErrorCode::ProviderBadKey
        );
        // 403 但说的是配额，归到限流而不是权限
        assert_eq!(
            classify_failure("http_status", "HTTP 403: quota exceeded"),
            ErrorCode::ProviderRateLimit
        );
    }

    fn envelope_code(message: &str) -> &str {
        error_protocol::decode(message)
            .unwrap_or_else(|| panic!("not an envelope: {}", message))
            .0
    }

    /// Regression for the text-scanning bug: the real HTTP status wins over any three-digit
    /// number that the provider's request ID or body happens to contain.
    #[test]
    fn fail_http_uses_the_real_status_not_numbers_in_the_message() {
        let message = "API returned error 500 [http=500 x-request-id=req-401-abc]: boom";
        assert_eq!(
            envelope_code(&fail_http(
                "test/http",
                "http_status",
                500,
                message.to_string()
            )),
            "connect_failed"
        );
        // The old heuristic reads the request ID, which documents the bug being fixed.
        assert_eq!(
            classify_failure("http_status", message),
            ErrorCode::ProviderBadKey
        );

        let message = "API returned error 500 [http=500 x-request-id=a404b]: boom";
        assert_eq!(
            envelope_code(&fail_http(
                "test/http",
                "http_status",
                500,
                message.to_string()
            )),
            "connect_failed"
        );
    }

    #[test]
    fn code_for_status_is_the_one_status_table() {
        for (status, expected) in [
            (401, ErrorCode::ProviderBadKey),
            (402, ErrorCode::ProviderInsufficientBalance),
            (403, ErrorCode::ProviderForbidden),
            (404, ErrorCode::ProviderNoModel),
            (408, ErrorCode::ProviderTimeout),
            (422, ErrorCode::ProviderBadRequest),
            (429, ErrorCode::ProviderRateLimit),
        ] {
            assert_eq!(code_for_status(status), Some(expected), "status={status}");
        }
        for status in [400, 409, 500] {
            assert_eq!(code_for_status(status), None, "status={status}");
        }
    }

    #[test]
    fn digits_in_text_never_infer_402_or_408() {
        assert_eq!(
            classify_failure("http_status", "HTTP 402 Payment Required"),
            ErrorCode::ConnectFailed
        );
        // The number alone must not count; the word "timeout" would, so it stays out of this probe.
        assert_eq!(
            classify_failure("http_status", "HTTP 408"),
            ErrorCode::ConnectFailed
        );
    }

    #[test]
    fn fail_http_classifies_http_error_responses_by_status() {
        for (status, message, expected) in [
            (
                401,
                "API returned error 401 [http=401]: nope",
                "provider_bad_key",
            ),
            (
                429,
                "API returned error 429 [http=429]: slow down",
                "provider_rate_limit",
            ),
            (
                403,
                "API returned error 403 [http=403]: Forbidden",
                "provider_forbidden",
            ),
            (
                403,
                "API returned error 403 [http=403]: quota exceeded",
                "provider_rate_limit",
            ),
            (
                403,
                "API returned error 403 [http=403]: Invalid API Key",
                "provider_bad_key",
            ),
            (
                404,
                "API returned error 404 [http=404]: missing",
                "provider_no_model",
            ),
            (
                402,
                "API returned error 402 [http=402]: Payment Required",
                "provider_insufficient_balance",
            ),
            (
                408,
                "API returned error 408 [http=408]: Request Timeout",
                "provider_timeout",
            ),
            (
                404,
                "API returned error 404 [http=404]: quota exceeded",
                "provider_no_model",
            ),
            (
                429,
                "API returned error 429 [http=429]: Invalid API Key",
                "provider_rate_limit",
            ),
            (
                400,
                "API returned error 400 [http=400]: model not found",
                "provider_no_model",
            ),
            (
                500,
                "API returned error 500 [http=500]: timed out",
                "provider_timeout",
            ),
            (
                502,
                "API returned error 502 [http=502]: gateway",
                "connect_failed",
            ),
        ] {
            let failure = fail_http("test/http", "http_status", status, message.to_string());
            assert_eq!(
                envelope_code(&failure),
                expected,
                "status={} message={}",
                status,
                message
            );
        }
    }

    /// A 422 is the provider's validation rejection, and the shared status table decides on its
    /// own: words in the response such as "model not found" or "timed out" cannot reclassify it.
    #[test]
    fn fail_http_maps_422_to_provider_bad_request_before_any_text_rule() {
        for message in [
            "API returned error 422 [http=422]: model not found",
            "API returned error 422 [http=422]: request timed out",
            "API returned error 422 [http=422]: request validation failed",
        ] {
            let failure = fail_http("test/http", "http_status", 422, message.to_string());
            assert_eq!(
                envelope_code(&failure),
                "provider_bad_request",
                "{message}: {failure}"
            );
            assert!(failure.contains(message), "{failure}");
        }
    }

    /// A known status means the provider answered, so the transport-stage rule no longer
    /// applies: a handshake 400 or 5xx is a failed connection, not an unreachable provider.
    #[test]
    fn fail_http_does_not_apply_the_stage_rule_when_a_status_arrived() {
        for status in [400, 500] {
            let failure = fail_http(
                "test/ws",
                "connect",
                status,
                format!("WebSocket connection failed: HTTP {status}"),
            );
            assert_eq!(
                envelope_code(&failure),
                "connect_failed",
                "status={status} failure={failure}"
            );
        }
        // A text rule still narrows the category after a response arrived.
        let failure = fail_http(
            "test/ws",
            "connect",
            503,
            "WebSocket connection failed: upstream timed out".to_string(),
        );
        assert_eq!(envelope_code(&failure), "provider_timeout");
    }

    fn http_websocket_error(status: u16) -> tungstenite::Error {
        let response = tungstenite::http::Response::builder()
            .status(status)
            .body(Some(Vec::new()))
            .unwrap();
        tungstenite::Error::Http(response)
    }

    #[test]
    fn fail_websocket_uses_the_handshake_status_and_the_error_kind() {
        for (error, expected) in [
            (http_websocket_error(401), "provider_bad_key"),
            (http_websocket_error(402), "provider_insufficient_balance"),
            (http_websocket_error(503), "connect_failed"),
            (
                tungstenite::Error::Io(std::io::Error::new(
                    std::io::ErrorKind::ConnectionRefused,
                    "refused",
                )),
                "provider_unreachable",
            ),
        ] {
            let failure = fail_websocket("test/ws", "connect", &error, "failed".to_string());
            assert_eq!(envelope_code(&failure), expected, "{failure}");
        }
    }

    /// 关键回归：按字节切中文会 panic。历史上 doubao / ollama / qwen / mimo 四处
    /// 各有一份 `&s[..n]` 的实现，只要供应商回一段中文报错就崩 —— 而那正是出错的时刻。
    #[test]
    fn truncates_multibyte_without_panicking() {
        let body = "请求失败：资源未开通，请到控制台确认";
        // 若按字节切，7 会落在某个汉字中间
        let out = truncate(body, 7);
        assert_eq!(out, "请求失败：资源…");
    }

    #[test]
    fn keeps_short_strings_intact() {
        assert_eq!(truncate("abc", 10), "abc");
        assert_eq!(truncate("", 10), "");
    }

    /// 恰好等长时不该加省略号。
    #[test]
    fn no_ellipsis_at_exact_length() {
        assert_eq!(truncate("abcd", 4), "abcd");
        assert_eq!(truncate("abcde", 4), "abcd…");
    }

    /// 换行必须压平，否则一条日志会被拆成多行、破坏按行 grep。
    #[test]
    fn flattens_newlines() {
        assert_eq!(truncate("a\nb\r\nc", 20), "a b  c");
    }

    /// 关键隐私回归：OpenAI 兼容响应里 `message` 是对象、`content` 装着文本，
    /// 描述响应体时一个字都不能带出来。
    #[test]
    fn describe_json_never_leaks_recognized_text() {
        let body = r#"{"choices":[{"message":{"content":"我的银行卡密码是一二三四"},
            "finish_reason":"stop"}],"request_id":"req-42"}"#;
        let out = describe_json(body);
        assert!(!out.contains("银行卡"), "识别文本泄漏进日志: {}", out);
        assert!(!out.contains("密码"), "识别文本泄漏进日志: {}", out);
        // 该带的诊断信息要带上
        assert!(out.contains("request_id=req-42"), "{}", out);
        assert!(out.contains("finish_reason=stop"), "{}", out);
    }

    /// `message` 是字符串时它就是服务端的错误说明，这种要保留。
    #[test]
    fn describe_json_keeps_scalar_message() {
        let out = describe_json(r#"{"code":45000030,"message":"资源未开通"}"#);
        assert!(out.contains("code=45000030"), "{}", out);
        assert!(out.contains("message=资源未开通"), "{}", out);
    }

    /// 顶层 text / utterances 一律不取。
    #[test]
    fn describe_json_skips_text_fields() {
        let out = describe_json(r#"{"result":{"text":"这是识别出来的句子"}}"#);
        assert!(!out.contains("识别出来"), "{}", out);
        assert!(out.contains("keys=[result]"), "{}", out);
    }

    #[test]
    fn describe_json_handles_non_json() {
        let out = describe_json("<html>502 Bad Gateway</html>");
        assert!(out.contains("non-JSON"), "{}", out);
    }
}
