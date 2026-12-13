// Doubao streaming speech recognition 2.0: session management for sending audio while it is being recorded
// Connects on start, streams audio in real time on send, and on finish sends the last packet and waits for the result
//
// Two modes:
//  - Normal mode (realtime=false): bigmodel_nostream endpoint, higher accuracy (default).
//  - Live display mode (realtime=true): bigmodel(_async) bidirectional streaming endpoints, return interim results while
//    the user is speaking, emitted to the frontend as `asr-partial` events for live display in the overlay.
//
// **Both modes must read while sending** (official docs: both endpoints return one packet for every input packet).
// Before this change, normal mode did not read a single frame during recording. Upstream measured on 2026-10-27: a
// 120-second recording got 605 frames and 4.76 MB back from the server, all piled up in the receive buffer. Once a
// buffer somewhere on the user's network path filled up, flow control stalled the connection, and the server ended
// the session after 5 seconds without a packet (45000081, packet-wait timeout). The client did not notice
// until the key was released (an upstream diagnostic bundle: recordings over 90 seconds failed 4 times out of 10).
// So normal mode is also split into a write half and a background reader, which simply does not emit.

use super::asr_deepgram_live::EventEmitter;
use super::diag;
use super::doubao_auth::{self, DoubaoAuth};
use super::doubao_protocol;
use super::types::AsrProviderConfig;
use super::ws_bounds::{self, WsBounds};
use crate::error_protocol::ErrorCode;
use futures_util::StreamExt;
use futures_util::stream::{SplitSink, SplitStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite;

// Streaming input mode (not realtime; higher accuracy).
const WS_URL_NOSTREAM: &str = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream";
// Bidirectional streaming mode (realtime; text appears while speaking).
const WS_URL_STREAM: &str = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel";
// Optimized bidirectional streaming (recommended by Volcengine, lower latency, returns a new
// packet only when the result changes).
const WS_URL_STREAM_ASYNC: &str = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async";
// Doubao Seed-ASR 2.0 resource IDs: hourly (time-based) and concurrent (usage-based).
// The bidirectional endpoints are stricter about resource authorization, and an account may
// have only one of them enabled, so a realtime connection tries them in order.
const RESOURCE_ID_DURATION: &str = "volc.seedasr.sauc.duration";
const RESOURCE_ID_CONCURRENT: &str = "volc.seedasr.sauc.concurrent";

/// Upper bound for the whole finish command: taking the send lock, sending the last packet and
/// waiting for the final result. Measured on nostream: the full text arrives 0.6 to 1.3 seconds
/// after the key is released.
const FINISH_TIMEOUT: Duration = Duration::from_secs(15);

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
type WsSink = SplitSink<WsStream, tungstenite::Message>;

/// Send side (the write half) of the session. The read half is handed to the background reader.
static SINK: once_cell::sync::Lazy<Arc<Mutex<Option<WsSink>>>> =
    once_cell::sync::Lazy::new(|| Arc::new(Mutex::new(None)));

/// Handle of the background reader task, used to abort it.
static READER: once_cell::sync::Lazy<Arc<Mutex<Option<JoinHandle<()>>>>> =
    once_cell::sync::Lazy::new(|| Arc::new(Mutex::new(None)));

/// Shared session state: accumulated text, whether the session has finished, and any error.
#[derive(Default)]
struct SessionState {
    text: String,
    finished: bool,
    error: Option<(ErrorCode, String)>,
}

static STATE: once_cell::sync::Lazy<Arc<Mutex<SessionState>>> =
    once_cell::sync::Lazy::new(|| Arc::new(Mutex::new(SessionState::default())));

/// Whether a session is currently active.
static ACTIVE: AtomicBool = AtomicBool::new(false);

// ── Send pacing bookkeeping: when diagnosing a server packet-wait timeout, we need to know whether we stopped sending ourselves ──
static OPENED_AT_MS: AtomicU64 = AtomicU64::new(0);
static LAST_SEND_MS: AtomicU64 = AtomicU64::new(0);
static MAX_SEND_GAP_MS: AtomicU64 = AtomicU64::new(0);
static SENT_PACKETS: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn reset_send_stats() {
    let now = now_ms();
    OPENED_AT_MS.store(now, Ordering::SeqCst);
    LAST_SEND_MS.store(now, Ordering::SeqCst);
    MAX_SEND_GAP_MS.store(0, Ordering::SeqCst);
    SENT_PACKETS.store(0, Ordering::SeqCst);
}

fn record_send() {
    let now = now_ms();
    let last = LAST_SEND_MS.swap(now, Ordering::SeqCst);
    MAX_SEND_GAP_MS.fetch_max(now.saturating_sub(last), Ordering::SeqCst);
    SENT_PACKETS.fetch_add(1, Ordering::SeqCst);
}

fn send_stats() -> String {
    let opened = OPENED_AT_MS.load(Ordering::SeqCst);
    format!(
        "packets={} max_send_gap_ms={} since_last_send_ms={} session_ms={}",
        SENT_PACKETS.load(Ordering::SeqCst),
        MAX_SEND_GAP_MS.load(Ordering::SeqCst),
        now_ms().saturating_sub(LAST_SEND_MS.load(Ordering::SeqCst)),
        now_ms().saturating_sub(opened)
    )
}

fn build_client_request_json(
    uid: &str,
    sample_rate: u32,
    hotwords: &Option<Vec<String>>,
) -> String {
    let mut request_params = serde_json::json!({
        "model_name": "bigmodel",
        "enable_itn": true,
        "enable_punc": true,
        "result_type": "full",
        "show_utterances": true
    });
    if let Some(words) = hotwords {
        if let Some(ctx) = doubao_protocol::build_hotword_context(words) {
            // 热词须放在 request.corpus.context（非 request.context），否则流式接口不生效。
            // 注意：双向流式模式 context 上限约 100 tokens，超出会被服务端截断。
            request_params["corpus"] = serde_json::json!({ "context": ctx });
        }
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
    serde_json::to_string(&client_request).unwrap()
}

fn build_handshake_request(
    url: &str,
    auth: &DoubaoAuth<'_>,
    resource_id: &str,
) -> Result<tungstenite::http::Request<()>, String> {
    let mut builder = tungstenite::http::Request::builder()
        .uri(url)
        .header("Host", "openspeech.bytedance.com")
        .header("X-Api-Resource-Id", resource_id)
        // 双向流式端点(bigmodel)要求带 X-Api-Request-Id，否则网关直接 400（nostream 不带也能过）
        .header("X-Api-Request-Id", uuid::Uuid::new_v4().to_string())
        .header("X-Api-Connect-Id", uuid::Uuid::new_v4().to_string())
        .header(
            "Sec-WebSocket-Key",
            tungstenite::handshake::client::generate_key(),
        )
        .header("Sec-WebSocket-Version", "13")
        .header("Connection", "Upgrade")
        .header("Upgrade", "websocket");
    // 鉴权头按控制台代次不同：新版只有 X-Api-Key，旧版是 App Key + Access Key
    for (name, value) in auth.headers() {
        builder = builder.header(name, value);
    }
    builder
        .body(())
        .map_err(|e| format!("Failed to build request: {}", e))
}

/// 把 WebSocket 握手错误展开成可读字符串；HTTP 错误会带上状态码和响应体，方便定位 400 的真实原因。
fn describe_ws_error(err: &tungstenite::Error) -> String {
    match err {
        tungstenite::Error::Http(resp) => {
            let status = resp.status();
            let body = resp
                .body()
                .as_ref()
                .map(|b| String::from_utf8_lossy(b).trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "<empty body>".to_string());
            format!("HTTP {} body={}", status, body)
        }
        other => other.to_string(),
    }
}

/// Builds the terminal connect failure. A failed handshake is classified from the last attempt's
/// error through [`diag::fail_websocket`], so an HTTP rejection keeps its real status and a
/// transport failure keeps its error kind. With no attempts at all, it is a failed connection.
fn final_connect_error(
    scope: &str,
    last_error: Option<&tungstenite::Error>,
    message: String,
) -> String {
    match last_error {
        Some(error) => diag::fail_websocket(scope, "connect", error, message),
        None => diag::fail_code(scope, "connect", ErrorCode::ConnectFailed, message),
    }
}

/// Opens a Doubao streaming ASR session: connects and sends the client request.
///
/// hotwords: the hotword list, passed straight to the server in the request.corpus.context field
/// (streaming input mode allows up to 5000 words)
/// realtime: whether live display is enabled (bidirectional streaming plus interim results)
#[tauri::command]
pub async fn doubao_stream_open(
    app: AppHandle,
    config: AsrProviderConfig,
    sample_rate: u32,
    hotwords: Option<Vec<String>>,
    realtime: Option<bool>,
) -> Result<(), String> {
    let emitter: EventEmitter = Arc::new(move |event, payload| {
        let _ = app.emit(event, payload);
    });
    let realtime = realtime.unwrap_or(false);

    // Realtime: try the endpoint/resource combinations in order, preferring the recommended
    // async endpoint with the user's duration resource.
    // Not realtime: keep the always-available nostream endpoint and fall back between the hourly
    // and concurrent editions there too.
    let candidates: &[(&str, &str)] = if realtime {
        &[
            (WS_URL_STREAM_ASYNC, RESOURCE_ID_DURATION),
            (WS_URL_STREAM, RESOURCE_ID_DURATION),
            (WS_URL_STREAM_ASYNC, RESOURCE_ID_CONCURRENT),
            (WS_URL_STREAM, RESOURCE_ID_CONCURRENT),
        ]
    } else {
        &[
            (WS_URL_NOSTREAM, RESOURCE_ID_DURATION),
            (WS_URL_NOSTREAM, RESOURCE_ID_CONCURRENT),
        ]
    };

    open_session(
        candidates,
        config,
        sample_rate,
        hotwords,
        realtime,
        emitter,
        &WsBounds::PRODUCTION,
    )
    .await
}

/// Connects and opens a streaming session. `candidates` pairs each endpoint with a resource ID;
/// tests pass a loopback endpoint. `emitter` replaces the AppHandle so tests can observe interim
/// results.
///
/// All connect attempts share one budget of twice the connect limit, and each attempt is limited
/// to the smaller of the connect limit and the remaining budget. A refusal moves on to the next
/// candidate and keeps the last error, as before. The trade-off is deliberate:
///  - an account that has only the concurrent edition gets two or three quick refusals, which fit
///    in the budget;
///  - one silent endpoint can consume up to a full connect limit of the shared budget.
/// When the budget expires, the error is `provider_unreachable` (the host never answered) and its
/// detail names the number of attempts.
async fn open_session(
    candidates: &[(&str, &str)],
    config: AsrProviderConfig,
    sample_rate: u32,
    hotwords: Option<Vec<String>>,
    realtime: bool,
    emitter: EventEmitter,
    bounds: &WsBounds,
) -> Result<(), String> {
    // Close the session left over from before
    cleanup_session(bounds).await;

    let auth = DoubaoAuth::from_config(&config);
    if let Some(missing) = auth.missing_field() {
        return Err(diag::fail_code(
            "doubao/realtime",
            "credentials",
            ErrorCode::ProviderBadKey,
            format!("Doubao ASR is missing {}; complete it in Settings", missing),
        ));
    }
    let uid = auth.uid().to_string();

    let budget = bounds.connect.saturating_mul(2);
    let deadline = Instant::now() + budget;
    let mut attempts = 0usize;
    let mut connected: Option<WsStream> = None;
    let mut chosen_url = WS_URL_NOSTREAM;
    let mut last_error: Option<tungstenite::Error> = None;
    let mut last_attempt_timed_out = false;
    for (url, resource_id) in candidates {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        let request = build_handshake_request(url, &auth, resource_id).map_err(|e| {
            diag::fail_code(
                "doubao/realtime",
                "build_request",
                ErrorCode::ConnectFailed,
                e,
            )
        })?;
        attempts += 1;
        let attempt_limit = bounds.connect.min(remaining);
        match tokio::time::timeout(attempt_limit, tokio_tungstenite::connect_async(request)).await {
            Ok(Ok((sock, response))) => {
                doubao_auth::log_ws_logid(
                    &format!(
                        "stream realtime={} url={} resourceId={} auth={}",
                        realtime,
                        url,
                        resource_id,
                        auth.mode_name()
                    ),
                    &response,
                );
                connected = Some(sock);
                chosen_url = url;
                break;
            }
            Ok(Err(e)) => {
                let text = describe_ws_error(&e);
                crate::logging::write_log_line(&format!(
                    "[RUST] [doubao_stream] connect FAILED realtime={} url={} resourceId={} err={}",
                    realtime, url, resource_id, text
                ));
                last_error = Some(e);
                last_attempt_timed_out = false;
            }
            Err(_) => {
                crate::logging::write_log_line(&format!(
                    "[RUST] [doubao_stream] connect TIMEOUT realtime={} url={} resourceId={} attempt={} limit={}ms",
                    realtime,
                    url,
                    resource_id,
                    attempts,
                    attempt_limit.as_millis()
                ));
                last_attempt_timed_out = true;
            }
        }
    }
    let mut ws = match connected {
        Some(ws) => ws,
        None => {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if last_attempt_timed_out || remaining.is_zero() {
                return Err(diag::fail_code(
                    "doubao/realtime",
                    "connect_timeout",
                    ErrorCode::ProviderUnreachable,
                    format!(
                        "Doubao WebSocket connection timed out after {} attempt(s) within {}ms",
                        attempts,
                        budget.as_millis()
                    ),
                ));
            }
            let message = match &last_error {
                Some(error) => {
                    format!("WebSocket connection failed: {}", describe_ws_error(error))
                }
                None => String::from("WebSocket connection failed: Unknown error"),
            };
            return Err(final_connect_error(
                "doubao/realtime",
                last_error.as_ref(),
                message,
            ));
        }
    };

    // Send the full client request.
    let client_request = build_client_request_json(&uid, sample_rate, &hotwords);
    let frame = doubao_protocol::build_full_client_request(&client_request);
    match ws_bounds::send_bounded(
        &mut ws,
        tungstenite::Message::Binary(frame.into()),
        bounds.write,
    )
    .await
    {
        Ok(()) => {}
        Err(ws_bounds::WriteError::TimedOut) => {
            return Err(diag::fail_code(
                "doubao/realtime",
                "send_timeout",
                ErrorCode::ProviderTimeout,
                "Timed out sending the Doubao request".to_string(),
            ));
        }
        Err(ws_bounds::WriteError::Failed(e)) => {
            return Err(diag::fail_code(
                "doubao/realtime",
                "send_request",
                diag::websocket_code(&e),
                format!("Failed to send request: {}", e),
            ));
        }
    }

    // Wait for the server acknowledgement: the first binary frame within the first-reply limit.
    // Text, ping and pong frames do not count and keep the same deadline; a close or the end of
    // the stream before any binary frame is a failed connection, not a successful open.
    let ack = ws_bounds::with_limit(
        bounds.first_reply,
        "doubao/realtime",
        "ack_timeout",
        ErrorCode::ProviderTimeout,
        "Timed out waiting for the Doubao acknowledgement".to_string(),
        async {
            loop {
                match ws.next().await {
                    Some(Ok(tungstenite::Message::Binary(data))) => return Ok(data),
                    Some(Ok(tungstenite::Message::Close(frame))) => {
                        let reason = frame
                            .map(|f| format!("code={} reason={}", u16::from(f.code), f.reason))
                            .unwrap_or_else(|| "no close frame".to_string());
                        return Err(diag::fail_code(
                            "doubao/realtime",
                            "closed_before_ack",
                            ErrorCode::ConnectFailed,
                            format!(
                                "Doubao closed the connection before the acknowledgement ({})",
                                reason
                            ),
                        ));
                    }
                    Some(Ok(_)) => continue,
                    Some(Err(e)) => {
                        return Err(diag::fail_code(
                            "doubao/realtime",
                            "recv_ack",
                            diag::websocket_code(&e),
                            format!("Failed to receive acknowledgement: {}", e),
                        ));
                    }
                    None => {
                        return Err(diag::fail_code(
                            "doubao/realtime",
                            "closed_before_ack",
                            ErrorCode::ConnectFailed,
                            "The connection ended before the acknowledgement".to_string(),
                        ));
                    }
                }
            }
        },
    )
    .await??;

    let resp = doubao_protocol::parse_server_response(&ack).map_err(|e| {
        diag::fail_code("doubao/realtime", "parse_ack", ErrorCode::ConnectFailed, e)
    })?;
    if resp.is_error {
        return Err(diag::fail_code(
            "doubao/realtime",
            "server_error_on_ack",
            doubao_auth::response_error_code(&resp),
            format!("Server error: {}", resp.payload),
        ));
    }

    // Split into a write half and a read half: the write half is kept for send/finish, and the read half goes to the
    // background reader, which keeps reading.
    let (sink, stream) = ws.split();
    *STATE.lock().await = SessionState::default();
    *SINK.lock().await = Some(sink);
    reset_send_stats();
    let handle = tokio::spawn(run_reader(stream, emitter, STATE.clone(), realtime));
    *READER.lock().await = Some(handle);
    ACTIVE.store(true, Ordering::SeqCst);
    crate::logging::write_log_line(&format!(
        "[RUST] [doubao_stream] session open realtime={} endpoint={} reader spawned",
        realtime, chosen_url
    ));

    Ok(())
}

/// Decides what an error frame means for the reader. The "last packet has been received" race is
/// benign: the server already ended the session (negative packet or VAD), so the accumulated text
/// is completed normally instead of failing the whole recognition. Every other frame keeps its
/// previous text and takes its code from [`doubao_auth::response_error_code`].
fn reader_server_error(resp: &doubao_protocol::ServerResponse) -> Option<(ErrorCode, String)> {
    if resp.payload.contains("last packet has been received")
        || resp.payload.contains("last package has been received")
    {
        return None;
    }
    Some((
        doubao_auth::response_error_code(resp),
        format!("server error: {}", resp.payload),
    ))
}

/// Background reader: keeps reading the server's replies and updates the accumulated text; in live display mode it
/// emits interim results.
///
/// If the connection drops **before** the last result packet arrives, it is always recorded as an error. Previously
/// it was recorded as a normal end, so finish returned success with partial or even empty text. On an error the
/// frontend re-recognizes once from the full audio it still holds.
async fn run_reader(
    mut stream: SplitStream<WsStream>,
    emitter: EventEmitter,
    state: Arc<Mutex<SessionState>>,
    emit_partials: bool,
) {
    let mut frame_count = 0usize;
    let mut emit_count = 0usize;
    let mut ended_cleanly = false;
    let mut abnormal: Option<(ErrorCode, String)> = None;
    while let Some(msg) = stream.next().await {
        match msg {
            Ok(tungstenite::Message::Binary(data)) => {
                frame_count += 1;
                let resp = match doubao_protocol::parse_server_response(&data) {
                    Ok(r) => r,
                    Err(_) => continue, // 忽略无法解析的帧，等下一包
                };

                if resp.is_error {
                    match reader_server_error(&resp) {
                        Some(error) => abnormal = Some(error),
                        None => {
                            crate::logging::write_log_line(
                                "[RUST] [doubao_stream] benign end: last packet already received",
                            );
                            ended_cleanly = true;
                        }
                    }
                    break;
                }

                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&resp.payload) {
                    if let Some(text) = json
                        .get("result")
                        .and_then(|r| r.get("text"))
                        .and_then(|t| t.as_str())
                    {
                        if !text.is_empty() {
                            state.lock().await.text = text.to_string();
                            if emit_partials {
                                emit_count += 1;
                                if emit_count == 1 {
                                    crate::logging::write_log_line(
                                        "[RUST] [doubao_stream] emitted first asr-partial",
                                    );
                                }
                                emitter(
                                    "asr-partial",
                                    serde_json::json!({ "text": text, "provider": "doubao" }),
                                );
                            }
                        }
                    }
                }

                if resp.is_last {
                    ended_cleanly = true;
                    break;
                }
            }
            Ok(tungstenite::Message::Close(frame)) => {
                let reason = frame
                    .map(|f| format!("code={} reason={}", u16::from(f.code), f.reason))
                    .unwrap_or_else(|| "no close frame".to_string());
                abnormal = Some((
                    ErrorCode::ConnectFailed,
                    format!(
                        "server closed the connection before the final result ({})",
                        reason
                    ),
                ));
                break;
            }
            Err(e) => {
                abnormal = Some((
                    diag::websocket_code(&e),
                    format!("connection dropped before the final result: {}", e),
                ));
                break;
            }
            Ok(_) => {}
        }
    }
    if !ended_cleanly && abnormal.is_none() {
        abnormal = Some((
            ErrorCode::ConnectFailed,
            "connection ended before the final result".to_string(),
        ));
    }
    // This line is the only evidence of who dropped the connection and when: session_ms is the time from connect to
    // this moment. A large since_last_send_ms means we stopped sending ourselves; a small one means the server or the
    // network cut it off.
    crate::logging::write_log_line(&format!(
        "[RUST] [doubao_stream] reader stopped clean={} frames={} emits={} {}{}",
        ended_cleanly,
        frame_count,
        emit_count,
        send_stats(),
        abnormal
            .as_ref()
            .map(|(_, text)| format!(" err={}", text))
            .unwrap_or_default()
    ));
    let mut s = state.lock().await;
    if s.error.is_none() {
        s.error = abnormal;
    }
    s.finished = true;
}

/// Cleans up session resources: closes the send side, aborts the reader and resets the state.
/// The closing handshake is bounded and only logged on a timeout: the recognition outcome is
/// already decided by the time cleanup runs.
async fn cleanup_session(bounds: &WsBounds) {
    ACTIVE.store(false, Ordering::SeqCst);
    // Take the send half out of the lock before closing it, so the closing handshake does not
    // block a concurrent send.
    let half = SINK.lock().await.take();
    if let Some(mut sink) = half {
        ws_bounds::close_split(&mut sink, "doubao/realtime", bounds.close).await;
    }
    if let Some(handle) = READER.lock().await.take() {
        handle.abort();
    }
    *STATE.lock().await = SessionState::default();
}

/// Sends one audio packet (not the last one).
///
/// A write that times out ends the session: the send half is dropped without a closing
/// handshake, the reader is aborted and the session is marked inactive, so the next send and
/// finish fail at once with "Session is not open" instead of waiting again. Other write
/// failures keep the previous behavior.
#[tauri::command]
pub async fn doubao_stream_send(pcm_b64: String) -> Result<(), String> {
    let pcm = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &pcm_b64)
        .map_err(|e| {
            diag::fail_code(
                "doubao/realtime",
                "decode_b64",
                ErrorCode::ConnectFailed,
                format!("Failed to decode base64 audio: {}", e),
            )
        })?;

    let frame = doubao_protocol::build_audio_request(&pcm, false);

    let mut sink = SINK.lock().await;
    let s = sink.as_mut().ok_or_else(|| {
        diag::reject(
            "doubao/realtime",
            "send_without_session",
            ErrorCode::ConnectFailed,
            "Session is not open".to_string(),
        )
    })?;
    match ws_bounds::send_bounded(
        s,
        tungstenite::Message::Binary(frame.into()),
        WsBounds::PRODUCTION.write,
    )
    .await
    {
        Ok(()) => {
            record_send();
            Ok(())
        }
        Err(ws_bounds::WriteError::Failed(e)) => Err(diag::fail_code(
            "doubao/realtime",
            "send_audio",
            diag::websocket_code(&e),
            format!("Failed to send audio: {}", e),
        )),
        Err(ws_bounds::WriteError::TimedOut) => {
            // `s` is not used after the send, so the option can be taken now.
            drop(sink.take());
            if let Some(handle) = READER.lock().await.take() {
                handle.abort();
            }
            ACTIVE.store(false, Ordering::SeqCst);
            Err(diag::fail_code(
                "doubao/realtime",
                "send_timeout",
                ErrorCode::ProviderTimeout,
                "Timed out sending audio; the streaming session was closed".to_string(),
            ))
        }
    }
}

/// Sends the last packet and waits for the final recognition result.
///
/// Failures (a server error, the connection dropping early, or a timeout) always return Err, **never partial text**:
/// the frontend still holds the complete recording and re-recognizes it through a one-shot upload. Previously a timeout
/// returned the text accumulated so far as a success, so the user got text with its latter part cut off and no
/// warning at all.
///
/// The whole command runs under one deadline from its start: taking the send lock, sending the
/// last packet and waiting for the result all share `finish_timeout`. The send itself is limited
/// to the smaller of the write limit and the remaining time, and its timeout returns at once.
/// Cleanup closes the socket under its own close limit, so the worst case is `finish_timeout`
/// plus one close limit.
#[tauri::command]
pub async fn doubao_stream_finish() -> Result<String, String> {
    finish_session(FINISH_TIMEOUT, &WsBounds::PRODUCTION).await
}

fn finish_send_timeout(finish_timeout: Duration) -> String {
    diag::fail_code(
        "doubao/realtime",
        "finish_send_timeout",
        ErrorCode::ProviderTimeout,
        format!(
            "Timed out sending the last packet within {}ms",
            finish_timeout.as_millis()
        ),
    )
}

async fn finish_session(finish_timeout: Duration, bounds: &WsBounds) -> Result<String, String> {
    if !ACTIVE.load(Ordering::SeqCst) {
        return Err(diag::reject(
            "doubao/realtime",
            "finish_without_session",
            ErrorCode::ConnectFailed,
            "Session is not open".to_string(),
        ));
    }
    let deadline = Instant::now() + finish_timeout;
    crate::logging::write_log_line(&format!(
        "[RUST] [doubao_stream] finish start {}",
        send_stats()
    ));

    // If the reader has already finished on its own (VAD or the server ended the session), do not send the
    // negative-sequence packet again, to avoid a duplicate last-packet error.
    let already_finished = { STATE.lock().await.finished };
    if !already_finished {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            cleanup_session(bounds).await;
            return Err(finish_send_timeout(finish_timeout));
        }
        let write_limit = bounds.write.min(remaining);
        let outcome = tokio::time::timeout(remaining, async {
            let mut sink = SINK.lock().await;
            let Some(s) = sink.as_mut() else {
                return ws_bounds::FinishWrite::NotOpen;
            };
            let frame = doubao_protocol::build_audio_request(&[], true);
            match ws_bounds::send_bounded(
                s,
                tungstenite::Message::Binary(frame.into()),
                write_limit,
            )
            .await
            {
                Ok(()) => ws_bounds::FinishWrite::Sent,
                Err(ws_bounds::WriteError::TimedOut) => ws_bounds::FinishWrite::TimedOut,
                Err(ws_bounds::WriteError::Failed(error)) => ws_bounds::FinishWrite::Failed(error),
            }
        })
        .await;
        match outcome {
            Ok(ws_bounds::FinishWrite::Sent) => {}
            Ok(ws_bounds::FinishWrite::NotOpen) => {
                return Err(diag::reject(
                    "doubao/realtime",
                    "finish_without_session",
                    ErrorCode::ConnectFailed,
                    "Session is not open".to_string(),
                ));
            }
            Ok(ws_bounds::FinishWrite::Failed(e)) => {
                // A send failure is not treated as fatal here: if the connection has dropped, the reader records the cause
                // and the error is returned below.
                crate::logging::write_log_line(&format!(
                    "[RUST] [doubao_stream] finish send last-packet err={}",
                    e
                ));
            }
            Ok(ws_bounds::FinishWrite::TimedOut) | Err(_) => {
                cleanup_session(bounds).await;
                return Err(finish_send_timeout(finish_timeout));
            }
        }
    }

    loop {
        {
            let st = STATE.lock().await;
            if st.finished {
                let outcome = match st.error.clone() {
                    Some(error) => Err(error),
                    None => Ok(st.text.clone()),
                };
                drop(st);
                cleanup_session(bounds).await;
                return outcome.map_err(|(code, err)| {
                    diag::fail_code(
                        "doubao/realtime",
                        "recognition_error",
                        code,
                        format!("Recognition error: {}", err),
                    )
                });
            }
        }
        if Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }

    cleanup_session(bounds).await;
    Err(diag::fail_code(
        "doubao/realtime",
        "finish_timeout",
        ErrorCode::ProviderTimeout,
        format!(
            "Timed out waiting for the final result within {}ms",
            finish_timeout.as_millis()
        ),
    ))
}

/// Closes the session (called on an abnormal interruption).
#[tauri::command]
pub async fn doubao_stream_close() -> Result<(), String> {
    cleanup_session(&WsBounds::PRODUCTION).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};

    fn http_error(status: u16, body: &str) -> tungstenite::Error {
        let response = tungstenite::http::Response::builder()
            .status(status)
            .body(Some(body.as_bytes().to_vec()))
            .unwrap();
        tungstenite::Error::Http(response)
    }

    fn terminal_error(error: &tungstenite::Error) -> String {
        final_connect_error(
            "doubao/realtime",
            Some(error),
            format!("WebSocket connection failed: {}", describe_ws_error(error)),
        )
    }

    #[test]
    fn handshake_rejection_uses_the_real_status_not_numbers_in_the_body() {
        for (error, expected) in [
            (http_error(401, "request-id=429"), "provider_bad_key"),
            (http_error(429, "request-id=401"), "provider_rate_limit"),
            (
                http_error(403, r#"{"error":"requested resource not granted"}"#),
                "provider_forbidden",
            ),
        ] {
            let failure = terminal_error(&error);
            assert_eq!(
                crate::error_protocol::decode(&failure).map(|(code, _)| code),
                Some(expected),
                "{failure}"
            );
        }
    }

    /// A failed handshake without an HTTP response is classified by its transport error kind:
    /// `ConnectionClosed` is a failed connection.
    #[test]
    fn connection_closed_without_http_response_is_connect_failed() {
        let failure = terminal_error(&tungstenite::Error::ConnectionClosed);
        assert_eq!(
            crate::error_protocol::decode(&failure).map(|(code, _)| code),
            Some("connect_failed"),
            "{failure}"
        );
    }

    fn error_frame(error_code: u32, message: &str) -> doubao_protocol::ServerResponse {
        let mut frame = vec![0x11, 0xF0, 0x00, 0x00];
        frame.extend_from_slice(&error_code.to_be_bytes());
        frame.extend_from_slice(&(message.len() as u32).to_be_bytes());
        frame.extend_from_slice(message.as_bytes());
        doubao_protocol::parse_server_response(&frame).expect("error frame must parse")
    }

    /// The benign "last packet has been received" race ends the session normally.
    #[test]
    fn benign_last_packet_error_is_not_an_abnormal_end() {
        let resp = error_frame(45000081, "last packet has been received already");
        assert_eq!(reader_server_error(&resp), None);
    }

    /// A real error frame keeps its previous text and takes the code from its status code.
    #[test]
    fn reader_server_error_keeps_the_text_and_uses_the_status_code() {
        let resp = error_frame(45000001, r#"{"code":45000001,"message":"invalid request"}"#);
        let (code, text) = reader_server_error(&resp).expect("must be abnormal");
        assert_eq!(code, ErrorCode::ProviderBadRequest);
        assert_eq!(
            text,
            r#"server error: {"code":45000001,"message":"invalid request"}"#
        );
    }

    #[test]
    fn handshake_rejection_keeps_the_status_and_body_in_the_text() {
        let failure = terminal_error(&http_error(401, r#"{"request_id":"429"}"#));
        assert!(failure.contains("HTTP 401"), "{failure}");
        assert!(failure.contains(r#"{"request_id":"429"}"#), "{failure}");
    }

    /// The session state is global, so the loopback tests must not run at the same time.
    static SESSION_TEST_LOCK: once_cell::sync::Lazy<std::sync::Mutex<()>> =
        once_cell::sync::Lazy::new(|| std::sync::Mutex::new(()));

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

    fn decode_error_code(error: &str) -> Option<String> {
        crate::error_protocol::decode(error).map(|(code, _)| code.to_string())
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
                // Read the client request first, so the open is waiting for the reply when the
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

    /// The upgrade never completes: the connect budget must end the open with the unreachable
    /// code. The old code had no limit and would hang.
    #[tokio::test]
    async fn open_reports_an_unreachable_provider_when_the_handshake_times_out() {
        let _guard = SESSION_TEST_LOCK.lock().unwrap();
        let url = spawn_silent_upgrade_server().await;
        let bounds = test_bounds();
        let start = Instant::now();
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            open_session(
                &[(url.as_str(), "volc.test")],
                test_config(),
                16_000,
                None,
                false,
                Arc::new(|_, _| {}),
                &bounds,
            ),
        )
        .await
        .expect("the connect budget must fire")
        .expect_err("a silent upgrade must fail");

        assert!(
            start.elapsed() < Duration::from_millis(650),
            "elapsed={:?}",
            start.elapsed()
        );
        assert_eq!(
            decode_error_code(&error),
            Some("provider_unreachable".to_string())
        );
    }

    /// The upgrade succeeds but the acknowledgement never arrives: the first-reply limit must end
    /// the open with a timeout instead of waiting forever.
    #[tokio::test]
    async fn open_reports_a_timeout_when_the_acknowledgement_never_arrives() {
        let _guard = SESSION_TEST_LOCK.lock().unwrap();
        let url = spawn_silent_ws_server().await;
        let bounds = test_bounds();
        let start = Instant::now();
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            open_session(
                &[(url.as_str(), "volc.test")],
                test_config(),
                16_000,
                None,
                false,
                Arc::new(|_, _| {}),
                &bounds,
            ),
        )
        .await
        .expect("the first-reply limit must fire")
        .expect_err("a missing acknowledgement must fail");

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

    /// Every candidate points at the same silent listener: the whole connect stage must give up
    /// after one shared budget, not after a full limit per candidate. With four candidates the
    /// per-attempt behavior would take at least twice as long.
    #[tokio::test]
    async fn open_spends_one_shared_budget_across_all_candidates() {
        let _guard = SESSION_TEST_LOCK.lock().unwrap();
        let url = spawn_silent_upgrade_server().await;
        let bounds = test_bounds();
        let candidates = [
            (url.as_str(), "volc.test.duration"),
            (url.as_str(), "volc.test.stream"),
            (url.as_str(), "volc.test.concurrent.async"),
            (url.as_str(), "volc.test.concurrent"),
        ];
        let start = Instant::now();
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            open_session(
                &candidates,
                test_config(),
                16_000,
                None,
                true,
                Arc::new(|_, _| {}),
                &bounds,
            ),
        )
        .await
        .expect("the shared budget must fire")
        .expect_err("silent candidates must fail");

        let elapsed = start.elapsed();
        // Two connect limits are the shared budget; four separate attempts would take twice that.
        assert!(
            elapsed >= Duration::from_millis(390),
            "elapsed={:?}",
            elapsed
        );
        assert!(
            elapsed < Duration::from_millis(800),
            "elapsed={:?}",
            elapsed
        );
        assert_eq!(
            decode_error_code(&error),
            Some("provider_unreachable".to_string())
        );
        let (_, detail) = crate::error_protocol::decode(&error).expect("envelope");
        assert!(detail.contains("attempt"), "{detail}");
    }

    /// The server closes the connection before any acknowledgement. The old code treated a
    /// missing binary frame as a successful open; it must be a connection failure.
    #[tokio::test]
    async fn open_fails_when_the_server_closes_before_the_acknowledgement() {
        let _guard = SESSION_TEST_LOCK.lock().unwrap();
        let url = spawn_doubao_server(DoubaoServer::CloseBeforeAck).await;
        let bounds = test_bounds();
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            open_session(
                &[(url.as_str(), "volc.test")],
                test_config(),
                16_000,
                None,
                false,
                Arc::new(|_, _| {}),
                &bounds,
            ),
        )
        .await
        .expect("the close must be observed")
        .expect_err("a close before the acknowledgement must fail");

        assert_eq!(
            decode_error_code(&error),
            Some("connect_failed".to_string())
        );
        let (_, detail) = crate::error_protocol::decode(&error).expect("envelope");
        assert!(detail.contains("before the acknowledgement"), "{detail}");
    }

    /// The session opens, the last packet is sent, and the server never returns a result: finish
    /// must give up within its deadline, not wait the production 15 seconds.
    #[tokio::test]
    async fn finish_reports_a_timeout_when_the_server_never_sends_the_result() {
        let _guard = SESSION_TEST_LOCK.lock().unwrap();
        let url = spawn_doubao_server(DoubaoServer::AckThenSilent).await;
        let bounds = test_bounds();
        tokio::time::timeout(
            Duration::from_secs(5),
            open_session(
                &[(url.as_str(), "volc.test")],
                test_config(),
                16_000,
                None,
                false,
                Arc::new(|_, _| {}),
                &bounds,
            ),
        )
        .await
        .expect("the fixture must acknowledge the open")
        .expect("the fixture must acknowledge the open");

        let start = Instant::now();
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            finish_session(Duration::from_millis(250), &bounds),
        )
        .await
        .expect("the finish deadline must fire")
        .expect_err("a missing result must fail");

        assert!(
            start.elapsed() < Duration::from_millis(750),
            "elapsed={:?}",
            start.elapsed()
        );
        assert_eq!(
            decode_error_code(&error),
            Some("provider_timeout".to_string())
        );
        let (_, detail) = crate::error_protocol::decode(&error).expect("envelope");
        assert!(detail.contains("final result"), "{detail}");
    }
}
