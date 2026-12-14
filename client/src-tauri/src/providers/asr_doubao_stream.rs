// Doubao streaming speech recognition 2.0: streaming input mode (bigmodel_nostream).
// Sends the whole PCM audio once the recording ends and waits for the final result.
//
// This path is also the buffered fallback after a failed doubao_v2 stream, the settings-page
// recognition test, and file transcription, so every stage here is bounded as well: bounding the
// live stream alone would only move a hang into this fallback.

use super::diag;
use super::doubao_auth::{self, DoubaoAuth};
use super::doubao_protocol;
use super::types::{AsrProviderConfig, AsrResult, TestResult};
use super::ws_bounds::{self, WsBounds};
use crate::error_protocol::ErrorCode;
use futures_util::StreamExt;
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite;

const WS_URL: &str = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream";
const SCOPE: &str = "doubao/nostream";

/// Fixed part of the one-shot result budget: the audio send and the result wait share
/// `20 s + min(audio duration, 300 s)`, the same shape as the Qwen Audio collector, because the
/// audio goes out as one frame and long recordings take proportionally longer to recognize.
const RESULT_BUDGET_BASE: Duration = Duration::from_secs(20);
const RESULT_BUDGET_AUDIO_CAP_SECS: f64 = 300.0;

/// Establish a nostream connection: try the resource IDs in order, hourly edition first.
///
/// This used to be hard-coded to the hourly edition even though the bidirectional path already
/// fell back between both editions, so an account with only the concurrent edition saw the
/// contradictory "live captions work, ordinary recording does not connect". Both paths now use
/// the same candidates. All attempts share one budget of twice the connect limit; each attempt is
/// limited to the smaller of the connect limit and the remaining budget.
async fn connect(
    url: &str,
    auth: &DoubaoAuth<'_>,
    scope: &str,
    bounds: &WsBounds,
) -> Result<
    (
        tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        &'static str,
    ),
    String,
> {
    let budget = bounds.connect.saturating_mul(2);
    let deadline = Instant::now() + budget;
    let mut attempts = 0usize;
    let mut failures: Vec<tungstenite::Error> = Vec::new();
    let mut last_attempt_timed_out = false;
    for resource_id in doubao_auth::SAUC_RESOURCE_CANDIDATES {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        let mut builder = tungstenite::http::Request::builder()
            .uri(url)
            .header("Host", "openspeech.bytedance.com")
            .header("X-Api-Resource-Id", *resource_id)
            .header("X-Api-Connect-Id", uuid::Uuid::new_v4().to_string())
            .header(
                "Sec-WebSocket-Key",
                tungstenite::handshake::client::generate_key(),
            )
            .header("Sec-WebSocket-Version", "13")
            .header("Connection", "Upgrade")
            .header("Upgrade", "websocket");
        for (name, value) in auth.headers() {
            builder = builder.header(name, value);
        }
        let request = builder.body(()).map_err(|e| {
            diag::fail_code(
                scope,
                "build_request",
                ErrorCode::ConnectFailed,
                format!("Failed to build request: {}", e),
            )
        })?;

        attempts += 1;
        let attempt_limit = bounds.connect.min(remaining);
        match tokio::time::timeout(attempt_limit, tokio_tungstenite::connect_async(request)).await {
            Ok(Ok((ws, response))) => {
                doubao_auth::log_ws_logid(
                    &format!(
                        "{} resourceId={} auth={}",
                        scope,
                        resource_id,
                        auth.mode_name()
                    ),
                    &response,
                );
                return Ok((ws, resource_id));
            }
            Ok(Err(e)) => {
                let text = e.to_string();
                // Log every resource attempt: an account that has only the concurrent edition
                // enabled fails once on the hourly-edition attempt and then succeeds. This line
                // does not mean the connection finally failed, but it is direct evidence of
                // which billing edition the account has.
                diag::log(
                    scope,
                    "connect_attempt_failed",
                    &format!(
                        "resourceId={} auth={} err={}",
                        resource_id,
                        auth.mode_name(),
                        diag::truncate(&text, 200)
                    ),
                );
                failures.push(e);
                last_attempt_timed_out = false;
            }
            Err(_) => {
                diag::log(
                    scope,
                    "connect_attempt_timeout",
                    &format!(
                        "resourceId={} attempt={} limit={}ms",
                        resource_id,
                        attempts,
                        attempt_limit.as_millis()
                    ),
                );
                last_attempt_timed_out = true;
            }
        }
    }

    let remaining = deadline.saturating_duration_since(Instant::now());
    if last_attempt_timed_out || remaining.is_zero() {
        return Err(diag::fail_code(
            scope,
            "connect_timeout",
            ErrorCode::ProviderUnreachable,
            format!(
                "Doubao WebSocket connection timed out after {} attempt(s) within {}ms",
                attempts,
                budget.as_millis()
            ),
        ));
    }
    Err(final_connect_failure(scope, &failures))
}

/// Builds the terminal connect failure from the last attempted resource. A 403 on the first
/// resource is expected noise for accounts that only have one edition (see the attempt log),
/// so the final error must describe the last attempt, not the first one.
fn final_connect_failure(scope: &str, attempts: &[tungstenite::Error]) -> String {
    match attempts.last() {
        Some(error) => diag::fail_websocket(
            scope,
            "connect",
            error,
            format!("WebSocket connection failed: {}", error),
        ),
        None => diag::fail_code(
            scope,
            "connect",
            ErrorCode::ConnectFailed,
            String::from("WebSocket connection failed: Unknown error"),
        ),
    }
}

/// Builds the failure for an error frame. The stage and the prefix ("Server error" or
/// "Recognition error") keep the previous message text; only the code changes, and it comes from
/// [`doubao_auth::response_error_code`].
fn server_error_failure(
    stage: &str,
    prefix: &str,
    resp: &doubao_protocol::ServerResponse,
) -> String {
    diag::fail_code(
        SCOPE,
        stage,
        doubao_auth::response_error_code(resp),
        format!(
            "{}: {}{}",
            prefix,
            resp.payload,
            doubao_auth::explain_payload(&resp.payload)
        ),
    )
}

pub async fn transcribe(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
) -> Result<AsrResult, String> {
    transcribe_at(
        WS_URL,
        audio_pcm_b64,
        sample_rate,
        config,
        hotwords,
        RESULT_BUDGET_BASE,
        &WsBounds::PRODUCTION,
    )
    .await
}

/// One-shot recognition over `url`; tests pass a loopback fixture URL. `result_budget_base` is
/// the fixed part of the result budget (20 s in production); the audio duration adds up to
/// `RESULT_BUDGET_AUDIO_CAP_SECS` seconds on top. Both the one-frame audio send and the result
/// wait share that budget, because the write limit alone cannot fit a 5-minute recording sent as
/// one frame.
async fn transcribe_at(
    url: &str,
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    result_budget_base: Duration,
    bounds: &WsBounds,
) -> Result<AsrResult, String> {
    let pcm_data =
        base64::Engine::decode(&base64::engine::general_purpose::STANDARD, audio_pcm_b64).map_err(
            |e| {
                diag::fail_code(
                    SCOPE,
                    "decode_b64",
                    ErrorCode::ConnectFailed,
                    format!("Failed to decode base64 audio: {}", e),
                )
            },
        )?;

    if pcm_data.is_empty() {
        diag::empty_result(SCOPE, "Input audio was empty; provider request was skipped");
        return Ok(AsrResult {
            text: String::new(),
            elapsed_ms: 0,
        });
    }

    let auth = DoubaoAuth::from_config(config);
    if let Some(missing) = auth.missing_field() {
        return Err(diag::fail_code(
            SCOPE,
            "credentials",
            ErrorCode::ProviderBadKey,
            format!("Doubao ASR is missing {}; complete it in Settings", missing),
        ));
    }
    let uid = auth.uid().to_string();

    // Log what is being sent first: audio length, sample rate, hotword count and the
    // authentication mode. For a long recording that fails while a short one works, the first
    // thing to confirm is that the client really sent the whole recording.
    let audio_sec = pcm_data.len() as f64 / (sample_rate.max(1) as f64 * 2.0);
    diag::log(
        SCOPE,
        "start",
        &format!(
            "pcm_bytes={} audio_sec={:.1} rate={} hotwords={} auth={}",
            pcm_data.len(),
            audio_sec,
            sample_rate,
            hotwords.len(),
            auth.mode_name()
        ),
    );

    let start = Instant::now();

    let (mut ws, resource_id) = connect(url, &auth, SCOPE, bounds).await?;

    // 1. Send the full client request.
    let mut request_params = serde_json::json!({
        "model_name": "bigmodel",
        "enable_itn": true,
        "enable_punc": true,
        "result_type": "full",
        "show_utterances": true
    });
    // Inject hotwords (when present): the streaming endpoints require them under
    // request.corpus.context.
    if let Some(ctx) = doubao_protocol::build_hotword_context(hotwords) {
        request_params["corpus"] = serde_json::json!({ "context": ctx });
    }

    let client_request = serde_json::json!({
        "user": { "uid": uid },
        "audio": {
            "format": "pcm",
            "rate": sample_rate,
            "bits": 16,
            "channel": 1
        },
        "request": request_params
    });

    let request_frame = doubao_protocol::build_full_client_request(
        &serde_json::to_string(&client_request).unwrap(),
    );
    match ws_bounds::send_bounded(
        &mut ws,
        tungstenite::Message::Binary(request_frame.into()),
        bounds.write,
    )
    .await
    {
        Ok(()) => {}
        Err(ws_bounds::WriteError::TimedOut) => {
            return Err(diag::fail_code(
                SCOPE,
                "send_timeout",
                ErrorCode::ProviderTimeout,
                "Timed out sending the request".to_string(),
            ));
        }
        Err(ws_bounds::WriteError::Failed(e)) => {
            return Err(diag::fail_code(
                SCOPE,
                "send_request",
                diag::websocket_code(&e),
                format!("Failed to send request: {}", e),
            ));
        }
    }

    // Wait for the server acknowledgement: the first binary frame within the first-reply limit.
    // Text, ping and pong frames keep the same deadline; a close or the end of the stream before
    // any binary frame is a failed connection, not a successful open.
    let ack = ws_bounds::with_limit(
        bounds.first_reply,
        SCOPE,
        "ack_timeout",
        ErrorCode::ProviderTimeout,
        "Timed out waiting for the server acknowledgement".to_string(),
        async {
            loop {
                match ws.next().await {
                    Some(Ok(tungstenite::Message::Binary(data))) => return Ok(data),
                    Some(Ok(tungstenite::Message::Close(frame))) => {
                        let reason = frame
                            .map(|f| {
                                format!("code={} reason={}", f.code, diag::truncate(&f.reason, 200))
                            })
                            .unwrap_or_else(|| "No details".to_string());
                        return Err(diag::fail_code(
                            SCOPE,
                            "closed_before_ack",
                            ErrorCode::ConnectFailed,
                            format!(
                                "Doubao closed the connection before the server acknowledgement ({})",
                                reason
                            ),
                        ));
                    }
                    Some(Ok(_)) => continue,
                    Some(Err(e)) => {
                        return Err(diag::fail_code(
                            SCOPE,
                            "recv_ack",
                            diag::websocket_code(&e),
                            format!("Failed to receive acknowledgement: {}", e),
                        ));
                    }
                    None => {
                        return Err(diag::fail_code(
                            SCOPE,
                            "closed_before_ack",
                            ErrorCode::ConnectFailed,
                            "The connection ended before the server acknowledgement".to_string(),
                        ));
                    }
                }
            }
        },
    )
    .await??;

    let resp = doubao_protocol::parse_server_response(&ack)
        .map_err(|e| diag::fail_code(SCOPE, "parse_ack", ErrorCode::ConnectFailed, e))?;
    if resp.is_error {
        // The payload here is the server's error description (quota/resource/auth), not
        // recognized text.
        return Err(server_error_failure(
            "server_error_on_ack",
            "Server error",
            &resp,
        ));
    }

    // 2. Send the audio as one frame (raw PCM, no WAV). In nostream mode the server processes it
    // only after the last packet, so sending everything at once is fastest.
    let result_deadline = Instant::now()
        + result_budget_base
        + Duration::from_secs_f64(audio_sec.min(RESULT_BUDGET_AUDIO_CAP_SECS));
    let audio_frame = doubao_protocol::build_audio_request(&pcm_data, true);
    match ws_bounds::send_bounded(
        &mut ws,
        tungstenite::Message::Binary(audio_frame.into()),
        result_deadline.saturating_duration_since(Instant::now()),
    )
    .await
    {
        Ok(()) => {}
        Err(ws_bounds::WriteError::Failed(e)) => {
            return Err(diag::fail_code(
                SCOPE,
                "send_audio",
                diag::websocket_code(&e),
                format!("Failed to send audio: {}", e),
            ));
        }
        Err(ws_bounds::WriteError::TimedOut) => {
            return Err(diag::fail_code(
                SCOPE,
                "result_timeout",
                ErrorCode::ProviderTimeout,
                "Timed out sending the audio".to_string(),
            ));
        }
    }

    // 3. Receive the result. bigmodel_async answers every input packet with a packet; the final
    // result is the one flagged as the last packet. The audio send above and this wait share the
    // same budget.
    let mut final_text = String::new();
    // Whether the "last packet" flag arrived. That flag is the only way to tell these apart:
    //   flag received + empty text = the server genuinely heard nothing (the user may be silent)
    //   no flag + empty text = the call failed, and the server disconnected before any result
    // Both used to return Ok with an empty transcript, so a failure was shown as "no valid speech
    // detected" with nothing at all in the log, and troubleshooting one such case took several
    // rounds of questions to the user.
    let mut saw_last = false;
    let mut last_payload_desc = String::from("(no result packet received)");

    loop {
        let remaining = result_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(diag::fail_code(
                SCOPE,
                "result_timeout",
                ErrorCode::ProviderTimeout,
                "Timed out waiting for the recognition result".to_string(),
            ));
        }
        let msg = match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(msg)) => msg,
            Ok(None) => break,
            Err(_) => {
                return Err(diag::fail_code(
                    SCOPE,
                    "result_timeout",
                    ErrorCode::ProviderTimeout,
                    "Timed out waiting for the recognition result".to_string(),
                ));
            }
        };
        let msg = msg.map_err(|e| {
            diag::fail_code(
                SCOPE,
                "recv",
                diag::websocket_code(&e),
                format!("Failed to receive result: {}", e),
            )
        })?;
        match msg {
            tungstenite::Message::Binary(data) => {
                let resp = doubao_protocol::parse_server_response(&data).map_err(|e| {
                    diag::fail_code(SCOPE, "parse_result", ErrorCode::ConnectFailed, e)
                })?;
                if resp.is_error {
                    return Err(server_error_failure(
                        "server_error",
                        "Recognition error",
                        &resp,
                    ));
                }

                last_payload_desc = diag::describe_json(&resp.payload);

                // Parse the JSON result and keep updating the final text.
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&resp.payload) {
                    if let Some(text) = json
                        .get("result")
                        .and_then(|r| r.get("text"))
                        .and_then(|t| t.as_str())
                    {
                        if !text.is_empty() {
                            final_text = text.to_string();
                        }
                    }
                }

                if resp.is_last {
                    saw_last = true;
                    break;
                }
            }
            tungstenite::Message::Close(frame) => {
                let reason = frame
                    .map(|f| format!("code={} reason={}", f.code, diag::truncate(&f.reason, 200)))
                    .unwrap_or_else(|| "No details".to_string());
                if !saw_last {
                    ws_bounds::close_ws(&mut ws, SCOPE, bounds.close).await;
                    // The server closed the connection without a final result: an exhausted
                    // quota, a resource that is not enabled, and an exceeded limit all look like
                    // this. It must be an error, not a fake success with no text.
                    return Err(diag::fail_code(
                        SCOPE,
                        "closed_before_result",
                        ErrorCode::ConnectFailed,
                        format!(
                            "Doubao closed the connection before recognition completed ({})",
                            reason
                        ),
                    ));
                }
                diag::log(SCOPE, "close", &reason);
                break;
            }
            _ => {}
        }
    }

    // Close the connection.
    ws_bounds::close_ws(&mut ws, SCOPE, bounds.close).await;

    let elapsed_ms = start.elapsed().as_millis() as u64;

    // The stream ended without ever seeing the last packet; this call did not complete either.
    if !saw_last {
        return Err(diag::fail_code(
            SCOPE,
            "stream_ended_without_result",
            ErrorCode::ConnectFailed,
            format!(
                "Doubao connection ended without a final result (received_chars={} elapsed={}ms)",
                final_text.chars().count(),
                elapsed_ms
            ),
        ));
    }

    if final_text.is_empty() {
        diag::empty_result(
            SCOPE,
            &format!(
                "Server returned a final result with an empty transcript resourceId={} audio_sec={:.1} elapsed={}ms {}",
                resource_id, audio_sec, elapsed_ms, last_payload_desc
            ),
        );
    } else {
        diag::ok(SCOPE, elapsed_ms, final_text.chars().count());
    }

    Ok(AsrResult {
        text: final_text,
        elapsed_ms,
    })
}

pub async fn test_connection(config: &AsrProviderConfig) -> TestResult {
    let auth = DoubaoAuth::from_config(config);
    if let Some(missing) = auth.missing_field() {
        return TestResult {
            ok: false,
            message: diag::fail_code(
                SCOPE,
                "credentials",
                ErrorCode::ProviderBadKey,
                format!("{} has not been configured", missing),
            ),
            elapsed_ms: 0,
            detail: String::new(),
        };
    }

    let start = Instant::now();
    let bounds = WsBounds::PRODUCTION;

    match connect(WS_URL, &auth, "doubao/nostream-test", &bounds).await {
        Ok((mut ws, resource_id)) => {
            ws_bounds::close_ws(&mut ws, "doubao/nostream-test", bounds.close).await;
            let elapsed_ms = start.elapsed().as_millis() as u64;
            // The resource ID decides billing (duration vs concurrency); report which one matched.
            super::connection::success_result(elapsed_ms, format!("Resource: {}", resource_id))
        }
        Err(e) => {
            let elapsed_ms = start.elapsed().as_millis() as u64;
            TestResult {
                ok: false,
                message: e,
                elapsed_ms,
                detail: String::new(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::SinkExt;

    fn http_error(status: u16) -> tungstenite::Error {
        let response = tungstenite::http::Response::builder()
            .status(status)
            .body(Some(Vec::new()))
            .unwrap();
        tungstenite::Error::Http(response)
    }

    fn envelope_code(message: &str) -> &str {
        crate::error_protocol::decode(message)
            .unwrap_or_else(|| panic!("not an envelope: {}", message))
            .0
    }

    #[test]
    fn final_connect_failure_describes_the_last_attempt() {
        let attempts = vec![http_error(403), http_error(403)];
        assert_eq!(
            envelope_code(&final_connect_failure(SCOPE, &attempts)),
            "provider_forbidden"
        );

        // The first resource can be rejected with 403 for accounts that only have one edition;
        // a later transport failure must not be reported as that first 403.
        let attempts = vec![
            http_error(403),
            tungstenite::Error::Io(std::io::Error::new(
                std::io::ErrorKind::ConnectionRefused,
                "refused",
            )),
        ];
        assert_eq!(
            envelope_code(&final_connect_failure(SCOPE, &attempts)),
            "provider_unreachable"
        );
    }

    /// Builds a raw error frame: 4 header bytes, the error code, the message size and the
    /// message, in the layout `parse_server_response` reads.
    fn error_frame(error_code: u32, message: &str) -> doubao_protocol::ServerResponse {
        let mut frame = vec![0x11, 0xF0, 0x00, 0x00];
        frame.extend_from_slice(&error_code.to_be_bytes());
        frame.extend_from_slice(&(message.len() as u32).to_be_bytes());
        frame.extend_from_slice(message.as_bytes());
        doubao_protocol::parse_server_response(&frame).expect("error frame must parse")
    }

    /// An error frame's own code decides the category. The old text scan saw "quota" in the
    /// hint and reported an unsupported format as a rate limit.
    #[test]
    fn server_error_frame_uses_its_status_code() {
        let resp = error_frame(
            45000151,
            r#"{"code":45000151,"message":"unsupported audio format"}"#,
        );
        let failure = server_error_failure("server_error", "Recognition error", &resp);
        assert_eq!(
            envelope_code(&failure),
            "provider_invalid_audio",
            "{failure}"
        );
        let (_, detail) = crate::error_protocol::decode(&failure).expect("envelope");
        assert!(detail.starts_with("Recognition error: "), "{failure}");
    }

    /// When the frame carries no usable code, the JSON code in the payload is the fallback.
    #[test]
    fn server_error_frame_falls_back_to_the_json_code() {
        let resp = error_frame(0, r#"{"code":"45000001"}"#);
        let failure = server_error_failure("server_error_on_ack", "Server error", &resp);
        assert_eq!(envelope_code(&failure), "provider_bad_request", "{failure}");
    }

    /// Neither place has a known code: the failure stays connect_failed.
    #[test]
    fn unknown_server_error_code_stays_connect_failed() {
        let resp = error_frame(987654321, r#"{"message":"boom"}"#);
        let failure = server_error_failure("server_error", "Recognition error", &resp);
        assert_eq!(envelope_code(&failure), "connect_failed", "{failure}");
    }

    /// The frame's field is the documented location of the code, so it wins over a different
    /// code in the JSON payload.
    #[test]
    fn frame_error_code_wins_over_the_json_code() {
        let resp = error_frame(45000151, r#"{"code":"45000001"}"#);
        assert_eq!(
            doubao_auth::response_error_code(&resp),
            ErrorCode::ProviderInvalidAudio
        );
    }

    fn test_bounds() -> WsBounds {
        WsBounds::test_limits(200, 150, 100, 100)
    }

    fn test_config() -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "doubao_v2".to_string(),
            api_key: "test-key".to_string(),
            app_id: String::new(),
            extra: serde_json::Value::Null,
        }
    }

    /// A missing credential fails before any network I/O, and carries the provider_bad_key code.
    #[tokio::test]
    async fn missing_credential_is_reported_with_an_error_code() {
        let config = AsrProviderConfig {
            api_key: String::new(),
            ..test_config()
        };

        let result = test_connection(&config).await;

        assert!(!result.ok);
        assert_eq!(
            envelope_code(&result.message),
            "provider_bad_key",
            "{}",
            result.message
        );
        assert_eq!(result.elapsed_ms, 0);
    }

    fn decode_error_code(error: &str) -> Option<String> {
        crate::error_protocol::decode(error).map(|(code, _)| code.to_string())
    }

    /// 0.2 seconds of 16 kHz mono 16-bit silence.
    fn test_audio_b64() -> String {
        base64::Engine::encode(&base64::engine::general_purpose::STANDARD, vec![0u8; 6_400])
    }

    /// A server response frame: version/header byte, message type 0x90 with no flags, JSON
    /// serialization without compression, then the payload size and the payload.
    fn server_response_frame(payload: &str) -> Vec<u8> {
        let mut frame = vec![0x11, 0x90, 0x10, 0x00];
        frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        frame.extend_from_slice(payload.as_bytes());
        frame
    }

    /// A TCP listener that accepts connections and never answers the WebSocket upgrade.
    async fn spawn_silent_upgrade_server() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((stream, _)) = listener.accept().await {
                held.push(stream);
            }
        });
        format!("ws://{}/", address)
    }

    /// A server that answers the WebSocket upgrade and then never sends a frame.
    async fn spawn_silent_ws_server() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            tokio::time::sleep(Duration::from_secs(30)).await;
            drop(ws);
        });
        format!("ws://{}/", address)
    }

    enum DoubaoServer {
        AckThenSilent,
        CloseBeforeAck,
    }

    /// Loopback Doubao server: either closes right after the upgrade, or acknowledges the client
    /// request with one valid binary frame and then stays silent.
    async fn spawn_doubao_server(behavior: DoubaoServer) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            if matches!(behavior, DoubaoServer::CloseBeforeAck) {
                // Read the client request first, so the client is waiting for the reply when the
                // close arrives instead of racing it with the request write.
                let _ = ws.next().await;
                let _ = ws
                    .send(tungstenite::Message::Close(Some(
                        tungstenite::protocol::CloseFrame {
                            code: 1000.into(),
                            reason: "bye".into(),
                        },
                    )))
                    .await;
                return;
            }
            let mut acked = false;
            while let Some(message) = ws.next().await {
                let Ok(message) = message else { break };
                match message {
                    tungstenite::Message::Binary(_) if !acked => {
                        acked = true;
                        ws.send(tungstenite::Message::Binary(
                            server_response_frame(r#"{"result":{"text":""}}"#).into(),
                        ))
                        .await
                        .unwrap();
                    }
                    tungstenite::Message::Close(_) => break,
                    _ => {}
                }
            }
        });
        format!("ws://{}/", address)
    }

    /// The upgrade never completes: every resource attempt must give up at the connect limit and
    /// the call must end with the unreachable code. The old code had no limit and would hang.
    #[tokio::test]
    async fn transcribe_reports_an_unreachable_provider_when_the_handshake_times_out() {
        let url = spawn_silent_upgrade_server().await;
        let bounds = test_bounds();
        let audio = test_audio_b64();
        let start = Instant::now();
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            transcribe_at(
                &url,
                &audio,
                16_000,
                &test_config(),
                &[],
                Duration::from_millis(150),
                &bounds,
            ),
        )
        .await
        .expect("the connect budget must fire");
        let error = result.expect_err("a silent upgrade must fail");

        assert!(
            start.elapsed() < Duration::from_millis(650),
            "elapsed={:?}",
            start.elapsed()
        );
        assert_eq!(
            decode_error_code(&error),
            Some("provider_unreachable".to_string())
        );
        let (_, detail) = crate::error_protocol::decode(&error).expect("envelope");
        assert!(detail.contains("2 attempt(s)"), "{detail}");
    }

    /// The upgrade succeeds but the acknowledgement never arrives: the first-reply limit must end
    /// the call with a timeout instead of waiting forever.
    #[tokio::test]
    async fn transcribe_reports_a_timeout_when_the_acknowledgement_never_arrives() {
        let url = spawn_silent_ws_server().await;
        let bounds = test_bounds();
        let audio = test_audio_b64();
        let start = Instant::now();
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            transcribe_at(
                &url,
                &audio,
                16_000,
                &test_config(),
                &[],
                Duration::from_millis(150),
                &bounds,
            ),
        )
        .await
        .expect("the first-reply limit must fire");
        let error = result.expect_err("a missing acknowledgement must fail");

        assert!(
            start.elapsed() < Duration::from_millis(550),
            "elapsed={:?}",
            start.elapsed()
        );
        assert_eq!(
            decode_error_code(&error),
            Some("provider_timeout".to_string())
        );
    }

    /// The server closes the connection before any acknowledgement. It must fail at the
    /// acknowledgement stage, not continue to the audio send.
    #[tokio::test]
    async fn transcribe_fails_when_the_server_closes_before_the_acknowledgement() {
        let url = spawn_doubao_server(DoubaoServer::CloseBeforeAck).await;
        let bounds = test_bounds();
        let audio = test_audio_b64();
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            transcribe_at(
                &url,
                &audio,
                16_000,
                &test_config(),
                &[],
                Duration::from_millis(150),
                &bounds,
            ),
        )
        .await
        .expect("the close must be observed");
        let error = result.expect_err("a close before the acknowledgement must fail");

        assert_eq!(
            decode_error_code(&error),
            Some("connect_failed".to_string())
        );
        let (_, detail) = crate::error_protocol::decode(&error).expect("envelope");
        assert!(
            detail.contains("before the server acknowledgement"),
            "{detail}"
        );
    }

    /// The server acknowledges the request, the audio is sent, and no result ever arrives: the
    /// shared result budget must end the call within its limit.
    #[tokio::test]
    async fn transcribe_reports_a_result_timeout_when_no_result_arrives() {
        let url = spawn_doubao_server(DoubaoServer::AckThenSilent).await;
        let bounds = test_bounds();
        let audio = test_audio_b64();
        let start = Instant::now();
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            transcribe_at(
                &url,
                &audio,
                16_000,
                &test_config(),
                &[],
                Duration::from_millis(150),
                &bounds,
            ),
        )
        .await
        .expect("the result budget must fire");
        let error = result.expect_err("a missing result must fail");

        assert!(
            start.elapsed() < Duration::from_millis(1000),
            "elapsed={:?}",
            start.elapsed()
        );
        assert_eq!(
            decode_error_code(&error),
            Some("provider_timeout".to_string())
        );
        let (_, detail) = crate::error_protocol::decode(&error).expect("envelope");
        assert!(detail.contains("recognition result"), "{detail}");
    }
}
