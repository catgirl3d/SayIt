// 千问实时语音识别 — qwen3-asr-flash-realtime
// WebSocket 流式：边录边发，OpenAI Realtime 风格协议
//
// Three paths:
//  - Normal mode (realtime=false): send only sends audio; finish collects the full transcript (default).
//  - Live display mode (realtime=true): a background reader keeps reading recognition events and
//    pushes interim results to the frontend via `asr-partial` for the overlay; finish returns the
//    accumulated final text.
//  - One-shot path (`transcribe`): record first, then send the audio in one session.

use super::ws_bounds::FinishWrite;
use super::{
    asr_deepgram_live::EventEmitter,
    dashscope, diag,
    types::{AsrProviderConfig, AsrResult, TestResult},
    ws_bounds::{self, WsBounds},
};
use crate::error_protocol::ErrorCode;
use futures_util::StreamExt;
use futures_util::stream::{SplitSink, SplitStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite;
use tungstenite::client::IntoClientRequest;
use tungstenite::http::HeaderValue;
use tungstenite::http::header::{AUTHORIZATION, USER_AGENT};

// 用稳定版模型名（不带日期快照）：带日期的快照版免费额度可能已耗尽，
// 稳定版按账号额度计费，实测可正常建连并返回实时中间结果。
const MODEL: &str = "qwen3-asr-flash-realtime";

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
type WsSink = SplitSink<WsStream, tungstenite::Message>;

/// 普通模式会话：整条 WebSocket。
static SESSION: once_cell::sync::Lazy<Arc<Mutex<Option<WsStream>>>> =
    once_cell::sync::Lazy::new(|| Arc::new(Mutex::new(None)));

/// 实时模式：拆分后的发送端。
static RT_SINK: once_cell::sync::Lazy<Arc<Mutex<Option<WsSink>>>> =
    once_cell::sync::Lazy::new(|| Arc::new(Mutex::new(None)));

/// 实时模式后台 reader 任务句柄。
static RT_READER: once_cell::sync::Lazy<Arc<Mutex<Option<JoinHandle<()>>>>> =
    once_cell::sync::Lazy::new(|| Arc::new(Mutex::new(None)));

/// 实时模式共享状态。
/// committed：已确定分句拼接的最终文本；partial：当前进行中的增量缓冲。
#[derive(Default)]
struct RtState {
    committed: String,
    partial: String,
    finished: bool,
    /// The first failure the reader saw, with the code resolved where it was read: a server
    /// error event, or a connection that ended before session.finished.
    error: Option<(ErrorCode, String)>,
}

impl RtState {
    /// 实时展示用文本 = 已确定 + 进行中
    fn display(&self) -> String {
        if self.partial.is_empty() {
            self.committed.clone()
        } else if self.committed.is_empty() {
            self.partial.clone()
        } else {
            format!("{}{}", self.committed, self.partial)
        }
    }
}

static RT_STATE: once_cell::sync::Lazy<Arc<Mutex<RtState>>> =
    once_cell::sync::Lazy::new(|| Arc::new(Mutex::new(RtState::default())));

static RT_ACTIVE: AtomicBool = AtomicBool::new(false);

/// Build the `session.update` event for the realtime socket.
///
/// Fields follow the official SDK: modalities, audio format, sample rate, language, VAD.
/// The language is optional on the service side, so `None` / empty / "auto" omits the field
/// and lets the service identify the language itself.
fn build_session_update(
    language: Option<&str>,
    hotwords: Option<&[String]>,
    sample_rate: u32,
) -> serde_json::Value {
    let mut input_audio_transcription = serde_json::json!({});
    if let Some(language) = language
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.eq_ignore_ascii_case("auto"))
    {
        input_audio_transcription["language"] = serde_json::Value::String(language.to_string());
    }
    if let Some(ctx) = hotwords.and_then(super::asr_qwen::build_hotword_context_text) {
        input_audio_transcription["corpus"] = serde_json::json!({ "text": ctx });
    }

    serde_json::json!({
        "event_id": "init_session",
        "type": "session.update",
        "session": {
            "modalities": ["text"],
            "input_audio_format": "pcm",
            "sample_rate": sample_rate,
            "input_audio_transcription": input_audio_transcription,
            "turn_detection": {
                "type": "server_vad",
                "threshold": 0.0,
                "silence_duration_ms": 400
            }
        }
    })
}

/// Build the one-shot `session.update`: the stream's fields with server VAD turned off.
///
/// With server VAD on, a recording pushed in one go is cut along the audio timeline, and the
/// last sentence has no trailing silence, so VAD never closes it. Upstream measured a 3-second
/// recording that returned no text at all. With VAD off, one manual commit yields one completed
/// transcript for the whole recording, with punctuation (upstream: 89 seconds came back in
/// about 2.3 seconds).
fn build_oneshot_session_update(
    language: Option<&str>,
    hotwords: Option<&[String]>,
    sample_rate: u32,
) -> serde_json::Value {
    let mut update = build_session_update(language, hotwords, sample_rate);
    update["session"]["turn_detection"] = serde_json::Value::Null;
    update
}

/// The realtime endpoint for a workspace.
///
/// Real-time recognition needs the region-and-workspace endpoint (Beijing). When no WorkspaceId is
/// given, the generic endpoint is used instead (normally only for non-realtime use and tests).
fn realtime_url(workspace: &str) -> String {
    let workspace = workspace.trim();
    if workspace.is_empty() {
        format!(
            "wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model={}",
            MODEL
        )
    } else {
        format!(
            "wss://{}.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model={}",
            workspace, MODEL
        )
    }
}

/// Open the WebSocket and authenticate with the Bearer key. A connect timeout means the host
/// never answered, so it is reported as unreachable and a later retry may help.
async fn open_socket(url: &str, api_key: &str, bounds: &WsBounds) -> Result<WsStream, String> {
    let mut request = url.into_client_request().map_err(|e| {
        diag::fail_code(
            "qwen/realtime",
            "build_request",
            ErrorCode::ConnectFailed,
            format!("Failed to build request: {}", e),
        )
    })?;
    request.headers_mut().insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", api_key)).map_err(|e| {
            diag::fail_code(
                "qwen/realtime",
                "authorization_header",
                ErrorCode::ProviderBadKey,
                format!("Invalid Authorization header: {}", e),
            )
        })?,
    );
    request.headers_mut().insert(
        USER_AGENT,
        HeaderValue::from_static(concat!("SayIt/", env!("CARGO_PKG_VERSION"))),
    );

    let connected = ws_bounds::with_limit(
        bounds.connect,
        "qwen/realtime",
        "connect_timeout",
        ErrorCode::ProviderUnreachable,
        format!(
            "Qwen realtime WebSocket connection timed out after {}ms",
            bounds.connect.as_millis()
        ),
        tokio_tungstenite::connect_async(request),
    )
    .await?;
    let (ws, response) = connected.map_err(|e| {
        diag::fail_websocket(
            "qwen/realtime",
            "connect",
            &e,
            format!("WebSocket connection failed: {}", e),
        )
    })?;
    crate::logging::write_log_line(&format!(
        "[RUST] [qwen_stream] connected status={} model={}",
        response.status(),
        MODEL
    ));
    Ok(ws)
}

/// Send `session.update` and wait for `session.updated`, which means the configuration was
/// accepted and the model is usable. The write and the wait are each bounded: a server that
/// accepts the connection and then goes silent must not leave the command pending.
///
/// If the quota is exhausted or access is denied, the server closes the connection right after
/// `session.created` and gives the reason. The loop then never sees `session.updated` and returns
/// an error; the streaming caller falls back to one-shot recognition.
async fn configure_session(
    ws: &mut WsStream,
    update: serde_json::Value,
    bounds: &WsBounds,
) -> Result<(), String> {
    match ws_bounds::send_bounded(
        ws,
        tungstenite::Message::Text(serde_json::to_string(&update).unwrap().into()),
        bounds.write,
    )
    .await
    {
        Ok(()) => {}
        Err(ws_bounds::WriteError::TimedOut) => {
            return Err(diag::fail_code(
                "qwen/realtime",
                "send_timeout",
                ErrorCode::ProviderTimeout,
                "Timed out sending session.update".to_string(),
            ));
        }
        Err(ws_bounds::WriteError::Failed(e)) => {
            return Err(diag::fail_code(
                "qwen/realtime",
                "send_session_update",
                diag::websocket_code(&e),
                format!("Failed to send session.update: {}", e),
            ));
        }
    }

    ws_bounds::with_limit(
        bounds.first_reply,
        "qwen/realtime",
        "session_updated_timeout",
        ErrorCode::ProviderTimeout,
        "Timed out waiting for session.updated".to_string(),
        async {
            while let Some(msg) = ws.next().await {
                let msg = msg.map_err(|e| {
                    diag::fail_code(
                        "qwen/realtime",
                        "recv_ack",
                        diag::websocket_code(&e),
                        format!("Failed to receive acknowledgement: {}", e),
                    )
                })?;
                match msg {
                    tungstenite::Message::Text(text) => {
                        if let Ok(data) = serde_json::from_str::<serde_json::Value>(&text) {
                            let event_type =
                                data.get("type").and_then(|t| t.as_str()).unwrap_or("");
                            if event_type == "session.updated" {
                                crate::logging::write_log_line(
                                    "[RUST] [qwen_stream] session updated",
                                );
                                return Ok(());
                            }
                            if event_type == "error" {
                                return Err(diag::fail_code(
                                    "qwen/realtime",
                                    "server_error",
                                    dashscope::error_code(event_error_code(&data)),
                                    format!("Server error: {}", event_error_message(&data)),
                                ));
                            }
                        }
                    }
                    tungstenite::Message::Close(frame) => {
                        let code = frame
                            .as_ref()
                            .map(dashscope::close_code)
                            .unwrap_or(ErrorCode::ConnectFailed);
                        let reason = dashscope::close_frame_reason(frame);
                        crate::logging::write_log_line(&format!(
                            "[RUST] [qwen_stream] closed before ready: {}",
                            reason
                        ));
                        return Err(diag::fail_code(
                            "qwen/realtime",
                            "closed_before_ready",
                            code,
                            format!("Server closed the session: {}", reason),
                        ));
                    }
                    _ => {}
                }
            }
            Err(diag::fail_code(
                "qwen/realtime",
                "closed_before_ready",
                ErrorCode::ConnectFailed,
                "WebSocket closed before the session became ready".to_string(),
            ))
        },
    )
    .await?
}

/// The message of a server `error` event, or a placeholder when the server sent none.
fn event_error_message(data: &serde_json::Value) -> String {
    data.get("error")
        .and_then(|e| e.get("message"))
        .and_then(|m| m.as_str())
        .unwrap_or("Unknown error")
        .to_string()
}

/// The code of a server `error` event, or an empty string when the server sent none.
fn event_error_code(data: &serde_json::Value) -> &str {
    data.get("error")
        .and_then(|e| e.get("code"))
        .and_then(|c| c.as_str())
        .unwrap_or("")
}

/// The stable code and the provider's message of a
/// `conversation.item.input_audio_transcription.failed` event.
fn segment_failure(data: &serde_json::Value) -> (ErrorCode, String) {
    (
        dashscope::error_code(event_error_code(data)),
        event_error_message(data),
    )
}

/// One append event carries at most one second of 16 kHz mono 16-bit PCM; at another sample rate
/// the same size is a fixed byte cap. The frame size does not change the upload pacing (measured on
/// Omni); it only changes how many events are sent.
const ONESHOT_CHUNK_BYTES: usize = 32_000;

/// One-shot recognition for a recording that is sent after it ends.
///
/// This runs when live captions are off, when the stream did not open, and for History
/// reprocessing and file transcription. The route used to go to `asr_qwen`, which hard-codes
/// `qwen3-asr-flash`: the user had selected the realtime model, but another model recognized and
/// billed the audio, and nothing in the UI showed it. Do not merge this route back into `asr_qwen`.
///
/// Server VAD is off and the audio is committed once (see `build_oneshot_session_update`). The
/// upload is read while it is being sent: the server keeps pushing `.text` events during the
/// upload, and a 5-minute upload was dropped mid-send when it was not read (upstream, 2026-10-27).
/// Errors and close reasons the server sends during the upload can only be seen this way. A close
/// before `completed` is an error, not an empty result.
pub async fn transcribe(
    audio_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Option<Duration>,
) -> Result<AsrResult, String> {
    use base64::Engine;

    let pcm = base64::engine::general_purpose::STANDARD
        .decode(audio_b64)
        .map_err(|e| {
            diag::fail_code(
                "qwen/realtime",
                "decode_b64",
                ErrorCode::ConnectFailed,
                format!("Failed to decode base64 audio: {}", e),
            )
        })?;
    if pcm.is_empty() {
        diag::empty_result(
            "qwen/realtime",
            "Input audio was empty; provider request was skipped",
        );
        return Ok(AsrResult {
            text: String::new(),
            elapsed_ms: 0,
        });
    }
    let audio_sec = pcm.len() as f64 / (sample_rate.max(1) as f64 * 2.0);
    diag::log(
        "qwen/realtime",
        "oneshot_start",
        &format!(
            "pcm_bytes={} audio_sec={:.1} hotwords={}",
            pcm.len(),
            audio_sec,
            hotwords.len()
        ),
    );

    let start = Instant::now();
    let workspace = config
        .extra
        .get("workspaceId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let url = realtime_url(workspace);
    let bounds = WsBounds::PRODUCTION;
    let exchange = oneshot_exchange(
        &url,
        &pcm,
        sample_rate,
        config,
        hotwords,
        audio_sec,
        &bounds,
    );
    let text = match request_timeout {
        Some(limit) => tokio::time::timeout(limit, exchange).await.map_err(|_| {
            diag::fail_code(
                "qwen/realtime",
                "request_timeout",
                ErrorCode::ProviderTimeout,
                format!("Timed out after {}ms", limit.as_millis()),
            )
        })??,
        None => exchange.await?,
    };
    let elapsed_ms = start.elapsed().as_millis() as u64;

    if text.is_empty() {
        diag::empty_result(
            "qwen/realtime",
            &format!(
                "Commit completed with no transcript audio_sec={:.1} elapsed={}ms",
                audio_sec, elapsed_ms
            ),
        );
    } else {
        diag::ok("qwen/realtime", elapsed_ms, text.chars().count());
    }
    Ok(AsrResult { text, elapsed_ms })
}

/// One connection for `transcribe`: connect and configure under the connect budget, upload the
/// audio while reading events, commit once, and collect the transcript. `url` is the prepared
/// realtime endpoint; tests pass a loopback fixture URL. The outer `TEST_TIMEOUT` stays; each
/// stage below it also has its own limit, so a silent server cannot hold the command open.
async fn oneshot_exchange(
    url: &str,
    pcm: &[u8],
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    audio_sec: f64,
    bounds: &WsBounds,
) -> Result<String, String> {
    use base64::Engine;
    use futures_util::FutureExt;

    let language = config.extra.get("language").and_then(|v| v.as_str());

    let mut ws = tokio::time::timeout(super::connection::TEST_TIMEOUT, async {
        let mut ws = open_socket(url, &config.api_key, bounds).await?;
        configure_session(
            &mut ws,
            build_oneshot_session_update(language, Some(hotwords), sample_rate),
            bounds,
        )
        .await?;
        Ok::<WsStream, String>(ws)
    })
    .await
    .map_err(|_| {
        diag::fail_code(
            "qwen/realtime",
            "open_timeout",
            ErrorCode::ProviderTimeout,
            "Timed out opening the Qwen realtime session".to_string(),
        )
    })??;

    // Pacing follows Omni's rule, because it is the same endpoint limit: recordings up to 55
    // seconds are sent at once, longer ones at one steady rate. Reading continues while sending
    // (see `transcribe`).
    let send_start = Instant::now();
    let total_chunks = pcm.len().div_ceil(ONESHOT_CHUNK_BYTES);
    let mut wire_sent: u64 = 0;
    let mut waits: u32 = 0;
    for (idx, chunk) in pcm.chunks(ONESHOT_CHUNK_BYTES).enumerate() {
        let frame = serde_json::json!({
            "type": "input_audio_buffer.append",
            "audio": base64::engine::general_purpose::STANDARD.encode(chunk),
        })
        .to_string();
        let frame_len = frame.len() as u64;
        if let Some(due) = super::asr_qwen_omni::upload_due(wire_sent, frame_len, audio_sec) {
            let deadline = send_start + due;
            if deadline > Instant::now() {
                waits += 1;
                tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)).await;
            }
        }
        match ws_bounds::send_bounded(
            &mut ws,
            tungstenite::Message::Text(frame.into()),
            bounds.write,
        )
        .await
        {
            Ok(()) => {}
            Err(ws_bounds::WriteError::TimedOut) => {
                return Err(diag::fail_code(
                    "qwen/realtime",
                    "send_timeout",
                    ErrorCode::ProviderTimeout,
                    format!(
                        "Timed out sending audio chunk {}/{} (wire_bytes={})",
                        idx + 1,
                        total_chunks,
                        wire_sent
                    ),
                ));
            }
            Err(ws_bounds::WriteError::Failed(e)) => {
                return Err(diag::fail_code(
                    "qwen/realtime",
                    "send_audio",
                    diag::websocket_code(&e),
                    format!(
                        "Failed to send audio chunk {}/{} (wire_bytes={}): {}",
                        idx + 1,
                        total_chunks,
                        wire_sent,
                        e
                    ),
                ));
            }
        }
        wire_sent += frame_len;

        while let Some(message) = ws.next().now_or_never().flatten() {
            match message {
                Ok(tungstenite::Message::Text(text)) => {
                    let Ok(data) = serde_json::from_str::<serde_json::Value>(&text) else {
                        continue;
                    };
                    if data.get("type").and_then(|t| t.as_str()) == Some("error") {
                        ws_bounds::close_ws(&mut ws, "qwen/realtime", bounds.close).await;
                        return Err(diag::fail_code(
                            "qwen/realtime",
                            "server_error_while_sending",
                            dashscope::error_code(event_error_code(&data)),
                            format!(
                                "Recognition error while sending chunk {}/{}: {}",
                                idx + 1,
                                total_chunks,
                                event_error_message(&data)
                            ),
                        ));
                    }
                    if data.get("type").and_then(|t| t.as_str())
                        == Some("conversation.item.input_audio_transcription.failed")
                    {
                        let (code, message) = segment_failure(&data);
                        ws_bounds::close_ws(&mut ws, "qwen/realtime", bounds.close).await;
                        return Err(diag::fail_code(
                            "qwen/realtime",
                            "segment_failed",
                            code,
                            format!("Recognition segment failed: {}", message),
                        ));
                    }
                }
                Ok(tungstenite::Message::Close(close_frame)) => {
                    let code = close_frame
                        .as_ref()
                        .map(dashscope::close_code)
                        .unwrap_or(ErrorCode::ConnectFailed);
                    return Err(diag::fail_code(
                        "qwen/realtime",
                        "closed_while_sending",
                        code,
                        format!(
                            "Server closed the connection while sending chunk {}/{} (audio={:.1}s): {}",
                            idx + 1,
                            total_chunks,
                            audio_sec,
                            dashscope::close_frame_reason(close_frame)
                        ),
                    ));
                }
                Ok(_) => {}
                Err(e) => {
                    return Err(diag::fail_code(
                        "qwen/realtime",
                        "recv_while_sending",
                        diag::websocket_code(&e),
                        format!(
                            "Read failed while sending chunk {}/{}: {}",
                            idx + 1,
                            total_chunks,
                            e
                        ),
                    ));
                }
            }
        }
    }
    // Evidence that pacing took effect: when debugging, first check that this line is present
    // and that waits is above 0.
    diag::log(
        "qwen/realtime",
        "oneshot_pacing",
        &format!(
            "wire_bytes={} chunks={} waits={} send_ms={}",
            wire_sent,
            total_chunks,
            waits,
            send_start.elapsed().as_millis()
        ),
    );

    match ws_bounds::send_bounded(
        &mut ws,
        tungstenite::Message::Text(
            serde_json::json!({ "type": "input_audio_buffer.commit" })
                .to_string()
                .into(),
        ),
        bounds.write,
    )
    .await
    {
        Ok(()) => {}
        Err(ws_bounds::WriteError::TimedOut) => {
            return Err(diag::fail_code(
                "qwen/realtime",
                "send_timeout",
                ErrorCode::ProviderTimeout,
                "Timed out committing the audio".to_string(),
            ));
        }
        Err(ws_bounds::WriteError::Failed(e)) => {
            return Err(diag::fail_code(
                "qwen/realtime",
                "send_commit",
                diag::websocket_code(&e),
                format!("Failed to commit audio: {}", e),
            ));
        }
    }

    // The audio duration used in the budget is capped at 600 seconds, so the collection budget is
    // at most 320 seconds (20 + 300). An 89-second recording returned its full text about 1.5
    // seconds after the commit, and longer audio takes roughly proportionally longer.
    let collect_budget =
        Duration::from_secs(20) + Duration::from_secs_f64(audio_sec.min(600.0) / 2.0);
    let text = tokio::time::timeout(collect_budget, async {
        while let Some(msg) = ws.next().await {
            let msg = msg.map_err(|e| {
                diag::fail_code(
                    "qwen/realtime",
                    "recv",
                    diag::websocket_code(&e),
                    format!("Failed to receive result: {}", e),
                )
            })?;
            match msg {
                tungstenite::Message::Text(text) => {
                    let Ok(data) = serde_json::from_str::<serde_json::Value>(&text) else {
                        continue;
                    };
                    match data.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                        "conversation.item.input_audio_transcription.completed" => {
                            return Ok(data
                                .get("transcript")
                                .and_then(|t| t.as_str())
                                .unwrap_or("")
                                .trim()
                                .to_string());
                        }
                        // Turn detection is off here, so the commit produces one item: a failed
                        // segment means the recording was not recognized.
                        "conversation.item.input_audio_transcription.failed" => {
                            let (code, message) = segment_failure(&data);
                            return Err(diag::fail_code(
                                "qwen/realtime",
                                "segment_failed",
                                code,
                                format!("Recognition segment failed: {}", message),
                            ));
                        }
                        "error" => {
                            return Err(diag::fail_code(
                                "qwen/realtime",
                                "recognition_error",
                                dashscope::error_code(event_error_code(&data)),
                                format!("Recognition error: {}", event_error_message(&data)),
                            ));
                        }
                        _ => {}
                    }
                }
                // The protocol did not finish before the close. This is an error, not a successful
                // empty result.
                tungstenite::Message::Close(close_frame) => {
                    let code = close_frame
                        .as_ref()
                        .map(dashscope::close_code)
                        .unwrap_or(ErrorCode::ConnectFailed);
                    return Err(diag::fail_code(
                        "qwen/realtime",
                        "closed_before_completed",
                        code,
                        format!(
                            "The server closed the connection before returning a result: {}",
                            dashscope::close_frame_reason(close_frame)
                        ),
                    ));
                }
                _ => {}
            }
        }
        Err(diag::fail_code(
            "qwen/realtime",
            "closed_before_completed",
            ErrorCode::ConnectFailed,
            "The connection ended before returning a result".to_string(),
        ))
    })
    .await
    .map_err(|_| {
        diag::fail_code(
            "qwen/realtime",
            "collect_timeout",
            ErrorCode::ProviderTimeout,
            "Timed out waiting for the recognition result".to_string(),
        )
    })??;

    // The result is already in hand, so a failure while closing does not change this recognition.
    let _ = ws_bounds::send_bounded(
        &mut ws,
        tungstenite::Message::Text(
            serde_json::json!({ "event_id": "finish", "type": "session.finish" })
                .to_string()
                .into(),
        ),
        bounds.write,
    )
    .await;
    ws_bounds::close_ws(&mut ws, "qwen/realtime", bounds.close).await;
    Ok(text)
}

/// Connection probe used by diagnostics: handshake, then a `session.update` the server must accept.
///
/// Tests the realtime endpoint that `qwen_realtime` profiles use. It used to call
/// `asr_qwen::test_connection`, which checks the HTTP API of `qwen3-asr-flash`.
pub async fn test_connection(config: &AsrProviderConfig) -> TestResult {
    if config.api_key.trim().is_empty() {
        return super::connection::missing_api_key(
            "qwen/realtime",
            "Qwen realtime ASR",
            format!("Model: {}", MODEL),
        );
    }

    let workspace = config
        .extra
        .get("workspaceId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let language = config.extra.get("language").and_then(|v| v.as_str());
    let bounds = WsBounds::PRODUCTION;
    let start = Instant::now();
    let result = tokio::time::timeout(super::connection::TEST_TIMEOUT, async {
        let mut ws = open_socket(&realtime_url(workspace), &config.api_key, &bounds).await?;
        configure_session(
            &mut ws,
            build_oneshot_session_update(language, None, 16_000),
            &bounds,
        )
        .await?;
        ws_bounds::close_ws(&mut ws, "qwen/realtime", bounds.close).await;
        Ok::<(), String>(())
    })
    .await
    .unwrap_or_else(|_| {
        Err(diag::fail_code(
            "qwen/realtime",
            "open_timeout",
            ErrorCode::ProviderTimeout,
            "Timed out opening the Qwen realtime session".to_string(),
        ))
    });
    let elapsed_ms = start.elapsed().as_millis() as u64;
    match result {
        Ok(()) => super::connection::success_result(elapsed_ms, format!("model: {}", MODEL)),
        Err(message) => TestResult {
            ok: false,
            message,
            elapsed_ms,
            detail: String::new(),
        },
    }
}

/// Open a Qwen realtime ASR session.
///
/// hotwords: bias terms sent as session.input_audio_transcription.corpus.text (up to 10000 tokens)
/// realtime: whether interim results are emitted for live captions
/// language: the app's speech-input language; `None` / empty / "auto" lets the service identify it
#[tauri::command]
pub async fn qwen_stream_open(
    app: AppHandle,
    config: AsrProviderConfig,
    hotwords: Option<Vec<String>>,
    realtime: Option<bool>,
    workspace_id: Option<String>,
    language: Option<String>,
) -> Result<(), String> {
    let emitter: EventEmitter = Arc::new(move |event, payload| {
        let _ = app.emit(event, payload);
    });
    let workspace = workspace_id.unwrap_or_default();
    let url = realtime_url(&workspace);
    open_stream(
        &url,
        config,
        hotwords,
        realtime.unwrap_or(false),
        language,
        emitter,
        &WsBounds::PRODUCTION,
    )
    .await
}

async fn open_stream(
    url: &str,
    config: AsrProviderConfig,
    hotwords: Option<Vec<String>>,
    realtime: bool,
    language: Option<String>,
    emitter: EventEmitter,
    bounds: &WsBounds,
) -> Result<(), String> {
    // Close any session left over from a previous run
    cleanup_realtime(bounds).await;
    {
        let mut session = SESSION.lock().await;
        if let Some(mut ws) = session.take() {
            ws_bounds::close_ws(&mut ws, "qwen/realtime", bounds.close).await;
        }
    }

    let mut ws = open_socket(url, &config.api_key, bounds).await?;
    crate::logging::write_log_line(&format!("[RUST] [qwen_stream] realtime={}", realtime));

    // Send the session.update configuration.
    // The live stream contract uses 16 kHz audio.
    let session_update = build_session_update(language.as_deref(), hotwords.as_deref(), 16_000);
    configure_session(&mut ws, session_update, bounds).await?;

    if realtime {
        let (sink, stream) = ws.split();
        {
            let mut st = RT_STATE.lock().await;
            *st = RtState::default();
        }
        *RT_SINK.lock().await = Some(sink);
        let handle = tokio::spawn(run_realtime_reader(stream, emitter, RT_STATE.clone()));
        *RT_READER.lock().await = Some(handle);
        RT_ACTIVE.store(true, Ordering::SeqCst);
    } else {
        RT_ACTIVE.store(false, Ordering::SeqCst);
        *SESSION.lock().await = Some(ws);
    }

    Ok(())
}

/// Background reader: reads recognition events, accumulates text, and emits interim results.
async fn run_realtime_reader(
    mut stream: SplitStream<WsStream>,
    emitter: EventEmitter,
    state: Arc<Mutex<RtState>>,
) {
    crate::logging::write_log_line("[RUST] [qwen_stream] realtime reader spawned");
    let mut emit_count = 0usize;
    let mut finished_by_server = false;
    let mut close_code: Option<ErrorCode> = None;
    let mut close_reason = String::new();
    while let Some(msg) = stream.next().await {
        let text = match msg {
            Ok(tungstenite::Message::Text(text)) => text,
            Ok(tungstenite::Message::Close(frame)) => {
                close_code = Some(
                    frame
                        .as_ref()
                        .map(dashscope::close_code)
                        .unwrap_or(ErrorCode::ConnectFailed),
                );
                close_reason = frame
                    .map(|f| f.reason.to_string())
                    .unwrap_or_else(|| "no reason".to_string());
                break;
            }
            Err(error) => {
                close_code = Some(diag::websocket_code(&error));
                close_reason = error.to_string();
                break;
            }
            Ok(_) => continue,
        };

        let data = match serde_json::from_str::<serde_json::Value>(&text) {
            Ok(d) => d,
            Err(_) => continue,
        };
        let event_type = data.get("type").and_then(|t| t.as_str()).unwrap_or("");

        match event_type {
            // Qwen realtime interim result: `text` is the current sentence so far and `stash` is
            // the unstable prediction tail. This is the incremental event that
            // qwen3-asr-flash-realtime actually uses (not an OpenAI-style `.delta`).
            "conversation.item.input_audio_transcription.text" => {
                let cur = data.get("text").and_then(|t| t.as_str()).unwrap_or("");
                let stash = data.get("stash").and_then(|t| t.as_str()).unwrap_or("");
                if !cur.is_empty() || !stash.is_empty() {
                    let display = {
                        let mut s = state.lock().await;
                        // `text` is the full current sentence (not a delta), so it replaces `partial`.
                        s.partial = format!("{}{}", cur, stash);
                        s.display()
                    };
                    emit_count += 1;
                    if emit_count == 1 {
                        crate::logging::write_log_line(
                            "[RUST] [qwen_stream] emitted first asr-partial (text)",
                        );
                    }
                    emitter(
                        "asr-partial",
                        serde_json::json!({ "text": display, "provider": "qwen" }),
                    );
                }
            }
            // OpenAI-style incremental events (some snapshots or models may use them).
            "conversation.item.input_audio_transcription.delta" => {
                if let Some(delta) = data.get("delta").and_then(|t| t.as_str()) {
                    if !delta.is_empty() {
                        let display = {
                            let mut s = state.lock().await;
                            s.partial.push_str(delta);
                            s.display()
                        };
                        emitter(
                            "asr-partial",
                            serde_json::json!({ "text": display, "provider": "qwen" }),
                        );
                    }
                }
            }
            // A completed sentence: append it to `committed`, clear `partial`, and emit.
            "conversation.item.input_audio_transcription.completed" => {
                if let Some(transcript) = data.get("transcript").and_then(|t| t.as_str()) {
                    if !transcript.is_empty() {
                        let display = {
                            let mut s = state.lock().await;
                            if !s.committed.is_empty() {
                                s.committed.push_str("，");
                            }
                            s.committed.push_str(transcript);
                            s.partial.clear();
                            s.display()
                        };
                        emitter(
                            "asr-partial",
                            serde_json::json!({ "text": display, "provider": "qwen" }),
                        );
                    }
                }
            }
            // Log every failed segment, record the first one, and keep reading: session.finished is
            // still the end of the protocol, and finish reports the recorded failure once. The log
            // is a plain line, not a FAILED line, or the support bundle would count the same
            // failure twice.
            "conversation.item.input_audio_transcription.failed" => {
                let (code, message) = segment_failure(&data);
                diag::log(
                    "qwen/realtime",
                    "segment_failed",
                    &format!("code={} {}", code.as_str(), diag::truncate(&message, 200)),
                );
                let mut s = state.lock().await;
                if s.error.is_none() {
                    s.error = Some((code, message));
                }
            }
            "session.finished" => {
                finished_by_server = true;
                break;
            }
            "error" => {
                let err_msg = data
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(|m| m.as_str())
                    .unwrap_or("Unknown error")
                    .to_string();
                let code = dashscope::error_code(event_error_code(&data));
                let mut s = state.lock().await;
                if s.error.is_none() {
                    s.error = Some((code, err_msg));
                }
                break;
            }
            _ => {}
        }
    }
    {
        let mut s = state.lock().await;
        // Record a disconnect before the protocol finished, unless a more specific failure was
        // already recorded. Finish reports this as an error even when text has arrived, so a
        // dropped connection cannot look like a complete recognition.
        if !finished_by_server && s.error.is_none() {
            let reason = if close_reason.is_empty() {
                "the stream ended".to_string()
            } else {
                diag::truncate(&close_reason, 200)
            };
            s.error = Some((
                close_code.unwrap_or(ErrorCode::ConnectFailed),
                format!("connection closed before session.finished: {}", reason),
            ));
        }
        s.finished = true;
    }
    crate::logging::write_log_line(&format!(
        "[RUST] [qwen_stream] reader stopped emits={}",
        emit_count
    ));
}

async fn cleanup_realtime(bounds: &WsBounds) {
    RT_ACTIVE.store(false, Ordering::SeqCst);
    // Take the send half out of the lock before closing it, so the closing handshake does not
    // block a concurrent send. The close itself is bounded and only logged on a timeout: the
    // recognition outcome is already decided by now.
    let half = RT_SINK.lock().await.take();
    if let Some(mut sink) = half {
        ws_bounds::close_split(&mut sink, "qwen/realtime", bounds.close).await;
    }
    // Take the handle first so the RT_READER lock is not held while the reader winds down.
    let reader = RT_READER.lock().await.take();
    if let Some(handle) = reader {
        handle.abort();
        // Wait for the reader to stop so it cannot write into the state of the next session.
        let _ = handle.await;
    }
    let mut st = RT_STATE.lock().await;
    *st = RtState::default();
}

/// Sends audio data.
///
/// A write that times out ends the session: the send half is dropped without a closing
/// handshake, the reader is aborted and the session is marked inactive, so the next send and
/// finish fail at once with "Session is not open" instead of waiting again. Other write
/// failures keep the previous behavior.
#[tauri::command]
pub async fn qwen_stream_send(pcm_b64: String) -> Result<(), String> {
    let event = serde_json::json!({
        "event_id": format!("audio_{}", std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis()),
        "type": "input_audio_buffer.append",
        "audio": pcm_b64
    });
    let payload = serde_json::to_string(&event).unwrap();

    if RT_ACTIVE.load(Ordering::SeqCst) {
        let mut sink = RT_SINK.lock().await;
        let s = sink.as_mut().ok_or_else(|| {
            diag::reject(
                "qwen/realtime",
                "send_without_session",
                ErrorCode::ConnectFailed,
                "Session is not open".to_string(),
            )
        })?;
        match ws_bounds::send_bounded(
            s,
            tungstenite::Message::Text(payload.into()),
            WsBounds::PRODUCTION.write,
        )
        .await
        {
            Ok(()) => return Ok(()),
            Err(ws_bounds::WriteError::Failed(e)) => {
                return Err(diag::fail_code(
                    "qwen/realtime",
                    "send_audio",
                    diag::websocket_code(&e),
                    format!("Failed to send audio: {}", e),
                ));
            }
            Err(ws_bounds::WriteError::TimedOut) => {
                // `s` is not used after the send, so the option can be taken now.
                drop(sink.take());
                if let Some(handle) = RT_READER.lock().await.take() {
                    handle.abort();
                }
                RT_ACTIVE.store(false, Ordering::SeqCst);
                return Err(diag::fail_code(
                    "qwen/realtime",
                    "send_timeout",
                    ErrorCode::ProviderTimeout,
                    "Timed out sending audio; the streaming session was closed".to_string(),
                ));
            }
        }
    }

    let mut session = SESSION.lock().await;
    let ws = session.as_mut().ok_or_else(|| {
        diag::reject(
            "qwen/realtime",
            "send_without_session",
            ErrorCode::ConnectFailed,
            "Session is not open".to_string(),
        )
    })?;
    match ws_bounds::send_bounded(
        ws,
        tungstenite::Message::Text(payload.into()),
        WsBounds::PRODUCTION.write,
    )
    .await
    {
        Ok(()) => Ok(()),
        Err(ws_bounds::WriteError::Failed(e)) => Err(diag::fail_code(
            "qwen/realtime",
            "send_audio",
            diag::websocket_code(&e),
            format!("Failed to send audio: {}", e),
        )),
        Err(ws_bounds::WriteError::TimedOut) => {
            // Drop the whole socket without a closing handshake so later calls fail at once.
            *session = None;
            Err(diag::fail_code(
                "qwen/realtime",
                "send_timeout",
                ErrorCode::ProviderTimeout,
                "Timed out sending audio; the streaming session was closed".to_string(),
            ))
        }
    }
}

/// Ends the session and waits for the final result.
#[tauri::command]
pub async fn qwen_stream_finish() -> Result<String, String> {
    finish_stream(Duration::from_secs(15), &WsBounds::PRODUCTION).await
}

fn finish_send_timeout(finish_timeout: Duration) -> String {
    diag::fail_code(
        "qwen/realtime",
        "finish_send_timeout",
        ErrorCode::ProviderTimeout,
        format!(
            "Timed out sending the finish event within {}ms",
            finish_timeout.as_millis()
        ),
    )
}

fn finish_wait_timeout(finish_timeout: Duration) -> String {
    diag::fail_code(
        "qwen/realtime",
        "finish_timeout",
        ErrorCode::ProviderTimeout,
        format!(
            "Timed out waiting for the recognition result within {}ms",
            finish_timeout.as_millis()
        ),
    )
}

/// Waits for the final result. `finish_timeout` keeps the test seam short without waiting the
/// production 15 seconds.
///
/// The whole command runs under one deadline from its start: taking the send lock, sending
/// `session.finish` and waiting for the result all share it. The send itself is limited to the
/// smaller of the write limit and the remaining time, and its timeout returns at once. Cleanup
/// closes the socket under its own close limit, so the worst case is the finish deadline plus
/// one close limit.
async fn finish_stream(finish_timeout: Duration, bounds: &WsBounds) -> Result<String, String> {
    let finish_event = serde_json::json!({
        "event_id": "finish",
        "type": "session.finish"
    });
    let finish_payload = serde_json::to_string(&finish_event).unwrap();
    let deadline = Instant::now() + finish_timeout;

    // Realtime mode: send finish through the sender and wait for the background reader to wrap up.
    if RT_ACTIVE.load(Ordering::SeqCst) {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            cleanup_realtime(bounds).await;
            return Err(finish_send_timeout(finish_timeout));
        }
        let write_limit = bounds.write.min(remaining);
        let outcome = tokio::time::timeout(remaining, async {
            let mut sink = RT_SINK.lock().await;
            let Some(s) = sink.as_mut() else {
                return FinishWrite::NotOpen;
            };
            match ws_bounds::send_bounded(
                s,
                tungstenite::Message::Text(finish_payload.into()),
                write_limit,
            )
            .await
            {
                Ok(()) => FinishWrite::Sent,
                Err(ws_bounds::WriteError::TimedOut) => FinishWrite::TimedOut,
                Err(ws_bounds::WriteError::Failed(error)) => FinishWrite::Failed(error),
            }
        })
        .await;
        match outcome {
            Ok(FinishWrite::Sent) => {}
            Ok(FinishWrite::NotOpen) => {
                return Err(diag::reject(
                    "qwen/realtime",
                    "finish_without_session",
                    ErrorCode::ConnectFailed,
                    "Session is not open".to_string(),
                ));
            }
            Ok(FinishWrite::Failed(e)) => {
                return Err(diag::fail_code(
                    "qwen/realtime",
                    "send_finish",
                    diag::websocket_code(&e),
                    format!("Failed to send finish event: {}", e),
                ));
            }
            Ok(FinishWrite::TimedOut) | Err(_) => {
                cleanup_realtime(bounds).await;
                return Err(finish_send_timeout(finish_timeout));
            }
        }

        loop {
            {
                let st = RT_STATE.lock().await;
                if st.finished {
                    if let Some((code, err)) = st.error.clone() {
                        drop(st);
                        cleanup_realtime(bounds).await;
                        return Err(diag::fail_code(
                            "qwen/realtime",
                            "recognition_error",
                            code,
                            format!("Recognition error: {}", err),
                        ));
                    }
                    // display() = committed sentences plus the current sentence that has not
                    // completed yet, so the last sentence is not lost.
                    let text = st.display();
                    drop(st);
                    cleanup_realtime(bounds).await;
                    return Ok(text);
                }
                if Instant::now() >= deadline {
                    let error = st.error.clone();
                    let partial_chars = st.display().chars().count();
                    drop(st);
                    cleanup_realtime(bounds).await;
                    // A failure the reader already recorded (a failed segment or a dropped
                    // connection) keeps its code; otherwise the finish itself timed out.
                    let (code, reason) = error.unwrap_or((
                        ErrorCode::ProviderTimeout,
                        "Timed out waiting for the recognition result".to_string(),
                    ));
                    return Err(diag::fail_code(
                        "qwen/realtime",
                        "finish_timeout",
                        code,
                        format!("{} (partial_chars={})", reason, partial_chars),
                    ));
                }
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    }

    // Normal mode: collect the result of the whole session synchronously. The lock, the finish
    // send and the read loop share the same deadline as the realtime branch.
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(finish_send_timeout(finish_timeout));
    }
    let mut session = match tokio::time::timeout(remaining, SESSION.lock()).await {
        Ok(session) => session,
        Err(_) => return Err(finish_send_timeout(finish_timeout)),
    };
    let ws = session.as_mut().ok_or_else(|| {
        diag::reject(
            "qwen/realtime",
            "finish_without_session",
            ErrorCode::ConnectFailed,
            "Session is not open".to_string(),
        )
    })?;

    let write_limit = bounds
        .write
        .min(deadline.saturating_duration_since(Instant::now()));
    match ws_bounds::send_bounded(
        ws,
        tungstenite::Message::Text(finish_payload.into()),
        write_limit,
    )
    .await
    {
        Ok(()) => {}
        Err(ws_bounds::WriteError::TimedOut) => {
            *session = None;
            return Err(finish_send_timeout(finish_timeout));
        }
        Err(ws_bounds::WriteError::Failed(e)) => {
            return Err(diag::fail_code(
                "qwen/realtime",
                "send_finish",
                diag::websocket_code(&e),
                format!("Failed to send finish event: {}", e),
            ));
        }
    }

    let mut final_text = String::new();
    let mut completed_count = 0usize;
    let mut session_finished = false;
    let mut close_code: Option<ErrorCode> = None;
    let mut close_reason = String::new();

    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            ws_bounds::close_ws(ws, "qwen/realtime", bounds.close).await;
            *session = None;
            return Err(finish_wait_timeout(finish_timeout));
        }
        let msg = match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(msg)) => msg,
            Ok(None) => break,
            Err(_) => {
                ws_bounds::close_ws(ws, "qwen/realtime", bounds.close).await;
                *session = None;
                return Err(finish_wait_timeout(finish_timeout));
            }
        };
        let msg = msg.map_err(|e| {
            diag::fail_code(
                "qwen/realtime",
                "recv",
                diag::websocket_code(&e),
                format!("Failed to receive result: {}", e),
            )
        })?;
        match msg {
            tungstenite::Message::Text(text) => {
                if let Ok(data) = serde_json::from_str::<serde_json::Value>(&text) {
                    let event_type = data.get("type").and_then(|t| t.as_str()).unwrap_or("");

                    match event_type {
                        "conversation.item.input_audio_transcription.completed" => {
                            if let Some(transcript) =
                                data.get("transcript").and_then(|t| t.as_str())
                            {
                                if !transcript.is_empty() {
                                    completed_count += 1;
                                    if !final_text.is_empty() {
                                        final_text.push_str("，");
                                    }
                                    final_text.push_str(transcript);
                                }
                            }
                        }
                        "session.finished" => {
                            session_finished = true;
                            break;
                        }
                        "conversation.item.input_audio_transcription.failed" => {
                            let (code, message) = segment_failure(&data);
                            ws_bounds::close_ws(ws, "qwen/realtime", bounds.close).await;
                            *session = None;
                            return Err(diag::fail_code(
                                "qwen/realtime",
                                "segment_failed",
                                code,
                                format!("Recognition segment failed: {}", message),
                            ));
                        }
                        "error" => {
                            let err_msg = data
                                .get("error")
                                .and_then(|e| e.get("message"))
                                .and_then(|m| m.as_str())
                                .unwrap_or("Unknown error");
                            let code = dashscope::error_code(event_error_code(&data));
                            ws_bounds::close_ws(ws, "qwen/realtime", bounds.close).await;
                            *session = None;
                            return Err(diag::fail_code(
                                "qwen/realtime",
                                "recognition_error",
                                code,
                                format!("Recognition error: {}", err_msg),
                            ));
                        }
                        _ => {}
                    }
                }
            }
            // The server closed the session before session.finished: this is an error even when
            // completed segments have already arrived.
            tungstenite::Message::Close(frame) => {
                close_code = Some(
                    frame
                        .as_ref()
                        .map(dashscope::close_code)
                        .unwrap_or(ErrorCode::ConnectFailed),
                );
                close_reason = dashscope::close_frame_reason(frame);
                break;
            }
            _ => {}
        }
    }

    ws_bounds::close_ws(ws, "qwen/realtime", bounds.close).await;
    *session = None;

    if !session_finished {
        let code = close_code.unwrap_or(ErrorCode::ConnectFailed);
        let reason = if close_reason.is_empty() {
            "the stream ended".to_string()
        } else {
            diag::truncate(&close_reason, 200)
        };
        return Err(diag::fail_code(
            "qwen/realtime",
            "closed_before_finished",
            code,
            format!("connection closed before session.finished: {}", reason),
        ));
    }

    crate::logging::write_log_line(&format!(
        "[RUST] [qwen_stream] finished completedSegments={} utf8Len={} utf16Len={}",
        completed_count,
        final_text.len(),
        final_text.encode_utf16().count()
    ));

    Ok(final_text)
}

/// Close the session
#[tauri::command]
pub async fn qwen_stream_close() -> Result<(), String> {
    let bounds = WsBounds::PRODUCTION;
    if RT_ACTIVE.load(Ordering::SeqCst) {
        cleanup_realtime(&bounds).await;
        return Ok(());
    }
    let mut session = SESSION.lock().await;
    if let Some(mut ws) = session.take() {
        ws_bounds::close_ws(&mut ws, "qwen/realtime", bounds.close).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        EventEmitter, MODEL, WsBounds, build_oneshot_session_update, build_session_update,
        event_error_code, finish_stream, oneshot_exchange, open_stream, transcribe,
    };
    use crate::error_protocol::ErrorCode;
    use crate::providers::dashscope;
    use crate::providers::types::AsrProviderConfig;
    use base64::Engine;
    use futures_util::{SinkExt, StreamExt};
    use std::sync::Arc;
    use std::time::{Duration, Instant};
    use tokio_tungstenite::tungstenite;

    #[test]
    fn session_update_uses_the_explicit_language() {
        let update = build_session_update(Some("uk"), None, 16_000);
        assert_eq!(
            update["session"]["input_audio_transcription"]["language"],
            serde_json::json!("uk")
        );
    }

    #[test]
    fn session_update_leaves_auto_language_to_the_service() {
        for language in [None, Some(""), Some("  "), Some("auto"), Some("AUTO")] {
            let update = build_session_update(language, None, 16_000);
            assert!(
                update["session"]["input_audio_transcription"]
                    .get("language")
                    .is_none(),
                "language {:?} must not be sent",
                language
            );
        }
    }

    #[test]
    fn session_update_keeps_hotwords_alongside_the_language() {
        let words = vec!["SayIt".to_string()];
        let update = build_session_update(Some("en"), Some(&words), 16_000);
        let transcription = &update["session"]["input_audio_transcription"];
        assert_eq!(transcription["language"], serde_json::json!("en"));
        assert!(
            transcription["corpus"]["text"]
                .as_str()
                .expect("corpus text")
                .contains("SayIt")
        );
    }

    #[test]
    fn oneshot_session_update_turns_server_vad_off() {
        let words = vec!["SayIt".to_string()];
        let update = build_oneshot_session_update(Some("uk"), Some(&words), 16_000);
        assert!(update["session"]["turn_detection"].is_null());
        let transcription = &update["session"]["input_audio_transcription"];
        assert_eq!(transcription["language"], serde_json::json!("uk"));
        assert!(
            transcription["corpus"]["text"]
                .as_str()
                .expect("corpus text")
                .contains("SayIt")
        );
    }

    #[test]
    fn session_update_builders_use_the_passed_sample_rate() {
        let stream_update = build_session_update(None, None, 8_000);
        let oneshot_update = build_oneshot_session_update(None, None, 48_000);

        assert_eq!(
            stream_update["session"]["sample_rate"],
            serde_json::json!(8_000)
        );
        assert_eq!(
            oneshot_update["session"]["sample_rate"],
            serde_json::json!(48_000)
        );
    }

    #[test]
    fn a_server_error_event_uses_the_dashscope_code() {
        let event = serde_json::json!({
            "type": "error",
            "error": {
                "code": "Arrearage",
                "message": "Access denied, please make sure your account is in good standing."
            }
        });
        assert_eq!(
            dashscope::error_code(event_error_code(&event)),
            ErrorCode::ProviderInsufficientBalance
        );
    }

    #[test]
    fn a_server_error_code_wins_over_numbers_and_words_in_the_message() {
        let event = serde_json::json!({
            "type": "error",
            "error": {
                "code": "InternalError",
                "message": "upstream returned 401 and the request timed out"
            }
        });
        assert_eq!(
            dashscope::error_code(event_error_code(&event)),
            ErrorCode::ConnectFailed
        );
    }

    /// PCM after a plain 44-byte WAV header, cut to `seconds` of 16 kHz mono 16-bit audio.
    fn wav_pcm_prefix(wav: &[u8], seconds: usize) -> &[u8] {
        let pcm = wav.get(44..).expect("wav has a 44-byte header");
        let wanted = seconds * 32_000;
        assert!(
            pcm.len() >= wanted,
            "wav is shorter than requested: {} < {} bytes",
            pcm.len(),
            wanted
        );
        &pcm[..wanted]
    }

    /// Live verification, ignored by default (needs a key and costs provider credit).
    ///
    ///     $env:SAYIT_QWEN_KEY=...
    ///     $env:SAYIT_QWEN_WORKSPACE=...  (optional; without it the generic endpoint is used)
    ///     $env:SAYIT_QWEN_LANGUAGE=zh    (optional; empty or auto lets the service decide)
    ///     $env:SAYIT_LONG_WAV=<16 kHz mono s16 WAV with a 44-byte header>
    ///     $env:SAYIT_LONG_SECONDS=89     (optional; default 99)
    ///     cargo test --bins live_oneshot_against_the_real_endpoint -- --ignored --nocapture
    ///
    /// Check `sayit.log` for `[provider] qwen/realtime oneshot_pacing` to confirm the upload
    /// pacing ran.
    #[tokio::test(flavor = "current_thread")]
    #[ignore]
    async fn live_oneshot_against_the_real_endpoint() {
        let key = std::env::var("SAYIT_QWEN_KEY").expect("SAYIT_QWEN_KEY");
        let wav = std::fs::read(std::env::var("SAYIT_LONG_WAV").expect("SAYIT_LONG_WAV"))
            .expect("read wav");
        let seconds: usize = std::env::var("SAYIT_LONG_SECONDS")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(99);
        let workspace = std::env::var("SAYIT_QWEN_WORKSPACE").unwrap_or_default();
        let language = std::env::var("SAYIT_QWEN_LANGUAGE").unwrap_or_default();

        let pcm = wav_pcm_prefix(&wav, seconds);
        let config = AsrProviderConfig {
            provider: "qwen_realtime".to_string(),
            api_key: key,
            app_id: String::new(),
            extra: serde_json::json!({ "workspaceId": workspace, "language": language }),
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(pcm);
        let result = transcribe(&b64, 16000, &config, &[], None).await;
        match &result {
            Ok(result) => println!(
                "LIVE seconds={} model={} chars={} elapsed_ms={}",
                seconds,
                MODEL,
                result.text.chars().count(),
                result.elapsed_ms
            ),
            Err(error) => println!("LIVE seconds={} model={} error={}", seconds, MODEL, error),
        }
        let result = result.expect("long audio must transcribe");
        assert!(!result.text.trim().is_empty());
    }

    static REALTIME_TEST_LOCK: once_cell::sync::Lazy<std::sync::Mutex<()>> =
        once_cell::sync::Lazy::new(|| std::sync::Mutex::new(()));

    fn test_config() -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "qwen_realtime".to_string(),
            api_key: "test-key".to_string(),
            app_id: String::new(),
            extra: serde_json::json!({}),
        }
    }

    fn text_event(text: &str) -> serde_json::Value {
        serde_json::json!({
            "type": "conversation.item.input_audio_transcription.text",
            "text": text,
            "stash": ""
        })
    }

    fn completed_event(text: &str) -> serde_json::Value {
        serde_json::json!({
            "type": "conversation.item.input_audio_transcription.completed",
            "transcript": text
        })
    }

    fn failed_event(code: &str, message: &str) -> serde_json::Value {
        serde_json::json!({
            "type": "conversation.item.input_audio_transcription.failed",
            "item_id": "item-1",
            "content_index": 0,
            "error": { "code": code, "message": message, "param": null }
        })
    }

    enum RealtimeTerminal {
        Hold,
        Close,
        DropSocket,
    }

    /// Loopback Qwen realtime fixture: answers session.update with session.updated and sends
    /// `events` right away. When the client asks for the finish, the terminal decides what the
    /// server does next: hold the socket open, close it with a DashScope close code, or drop TCP.
    async fn spawn_realtime_fixture(
        events: Vec<serde_json::Value>,
        terminal: RealtimeTerminal,
    ) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut sent = false;
            while let Some(message) = ws.next().await {
                let message = match message {
                    Ok(message) => message,
                    Err(_) => break,
                };
                let text = match message {
                    tungstenite::Message::Text(text) => text,
                    tungstenite::Message::Close(_) => break,
                    _ => continue,
                };
                let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
                    continue;
                };
                match value.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                    "session.update" => {
                        ws.send(tungstenite::Message::Text(
                            serde_json::json!({ "type": "session.updated" })
                                .to_string()
                                .into(),
                        ))
                        .await
                        .unwrap();
                        if !sent {
                            sent = true;
                            for event in &events {
                                ws.send(tungstenite::Message::Text(event.to_string().into()))
                                    .await
                                    .unwrap();
                            }
                        }
                    }
                    "session.finish" => match terminal {
                        RealtimeTerminal::Hold => {}
                        RealtimeTerminal::Close => {
                            let _ = ws
                                .send(tungstenite::Message::Close(Some(
                                    tungstenite::protocol::CloseFrame {
                                        code: 1007.into(),
                                        reason: "Model not found".into(),
                                    },
                                )))
                                .await;
                            break;
                        }
                        RealtimeTerminal::DropSocket => {
                            drop(ws);
                            return;
                        }
                    },
                    _ => {}
                }
            }
        });
        format!("ws://{}/api-ws/v1/realtime", address)
    }

    /// Loopback one-shot fixture: answers session.update with session.updated and sends
    /// `on_update` events, then answers input_audio_buffer.commit with `on_commit` events. Sends
    /// after the first failure event are best-effort because the client closes as soon as it
    /// reads the failed segment.
    async fn spawn_oneshot_fixture(
        on_update: Vec<serde_json::Value>,
        on_commit: Vec<serde_json::Value>,
    ) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(message) = ws.next().await {
                let message = match message {
                    Ok(message) => message,
                    Err(_) => break,
                };
                let text = match message {
                    tungstenite::Message::Text(text) => text,
                    tungstenite::Message::Close(_) => break,
                    _ => continue,
                };
                let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
                    continue;
                };
                match value.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                    "session.update" => {
                        ws.send(tungstenite::Message::Text(
                            serde_json::json!({ "type": "session.updated" })
                                .to_string()
                                .into(),
                        ))
                        .await
                        .unwrap();
                        for event in &on_update {
                            let _ = ws
                                .send(tungstenite::Message::Text(event.to_string().into()))
                                .await;
                        }
                    }
                    "input_audio_buffer.commit" => {
                        for event in &on_commit {
                            let _ = ws
                                .send(tungstenite::Message::Text(event.to_string().into()))
                                .await;
                        }
                    }
                    _ => {}
                }
            }
        });
        format!("ws://{}/api-ws/v1/realtime", address)
    }

    async fn open_test_session(
        url: &str,
        realtime: bool,
        emitter: EventEmitter,
    ) -> Result<(), String> {
        tokio::time::timeout(
            Duration::from_secs(5),
            open_stream(
                url,
                test_config(),
                None,
                realtime,
                None,
                emitter,
                &WsBounds::PRODUCTION,
            ),
        )
        .await
        .expect("the fixture must answer session.update")
    }

    fn partial_emitter() -> (
        EventEmitter,
        tokio::sync::mpsc::UnboundedReceiver<(String, serde_json::Value)>,
    ) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });
        (emitter, rx)
    }

    fn decode_error_code(error: &str) -> Option<String> {
        crate::error_protocol::decode(error).map(|(code, _)| code.to_string())
    }

    #[tokio::test]
    async fn realtime_finish_reports_a_timeout_instead_of_partial_text() {
        let _guard = REALTIME_TEST_LOCK.lock().unwrap();
        let url = spawn_realtime_fixture(vec![text_event("hello")], RealtimeTerminal::Hold).await;
        let (emitter, mut rx) = partial_emitter();
        open_test_session(&url, true, emitter).await.unwrap();
        let (event, payload) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("the partial must arrive before finish")
            .expect("the emitter channel must stay open");
        assert_eq!(event, "asr-partial");
        assert_eq!(payload["text"], "hello");

        let error = finish_stream(Duration::from_millis(200), &WsBounds::PRODUCTION)
            .await
            .expect_err("a finish timeout must not return partial text");
        assert_eq!(
            decode_error_code(&error),
            Some("provider_timeout".to_string())
        );
    }

    #[tokio::test]
    async fn realtime_finish_returns_the_transcript_after_session_finished() {
        let _guard = REALTIME_TEST_LOCK.lock().unwrap();
        let url = spawn_realtime_fixture(
            vec![
                text_event("hello"),
                serde_json::json!({ "type": "session.finished" }),
            ],
            RealtimeTerminal::Hold,
        )
        .await;
        open_test_session(&url, true, Arc::new(|_, _| {}))
            .await
            .unwrap();

        let text = finish_stream(Duration::from_secs(2), &WsBounds::PRODUCTION)
            .await
            .unwrap();
        assert_eq!(text, "hello");
    }

    #[tokio::test]
    async fn realtime_finish_fails_with_the_transport_code_when_the_socket_drops() {
        let _guard = REALTIME_TEST_LOCK.lock().unwrap();
        let url =
            spawn_realtime_fixture(vec![text_event("hello")], RealtimeTerminal::DropSocket).await;
        open_test_session(&url, true, Arc::new(|_, _| {}))
            .await
            .unwrap();

        let error = finish_stream(Duration::from_secs(2), &WsBounds::PRODUCTION)
            .await
            .expect_err("a dropped connection must not return partial text");
        assert_eq!(
            decode_error_code(&error),
            Some("provider_unreachable".to_string())
        );
    }

    #[tokio::test]
    async fn realtime_finish_fails_with_the_close_code_before_session_finished() {
        let _guard = REALTIME_TEST_LOCK.lock().unwrap();
        let url = spawn_realtime_fixture(vec![text_event("hello")], RealtimeTerminal::Close).await;
        open_test_session(&url, true, Arc::new(|_, _| {}))
            .await
            .unwrap();

        let error = finish_stream(Duration::from_secs(2), &WsBounds::PRODUCTION)
            .await
            .expect_err("a close before session.finished must not return partial text");
        assert_eq!(
            decode_error_code(&error),
            Some("provider_no_model".to_string())
        );
    }

    #[tokio::test]
    async fn realtime_finish_fails_before_session_finished_without_text() {
        let _guard = REALTIME_TEST_LOCK.lock().unwrap();
        let url = spawn_realtime_fixture(Vec::new(), RealtimeTerminal::Close).await;
        open_test_session(&url, true, Arc::new(|_, _| {}))
            .await
            .unwrap();

        let error = finish_stream(Duration::from_secs(2), &WsBounds::PRODUCTION)
            .await
            .expect_err("a close before session.finished must not return an empty success");
        assert_eq!(
            decode_error_code(&error),
            Some("provider_no_model".to_string())
        );
    }

    #[tokio::test]
    async fn normal_mode_finish_fails_when_the_server_closes_before_session_finished() {
        let _guard = REALTIME_TEST_LOCK.lock().unwrap();
        let url =
            spawn_realtime_fixture(vec![completed_event("hello")], RealtimeTerminal::Close).await;
        open_test_session(&url, false, Arc::new(|_, _| {}))
            .await
            .unwrap();

        let error = finish_stream(Duration::from_secs(2), &WsBounds::PRODUCTION)
            .await
            .expect_err("a close before session.finished must not return completed text");
        assert_eq!(
            decode_error_code(&error),
            Some("provider_no_model".to_string())
        );
    }

    fn oneshot_pcm() -> Vec<u8> {
        vec![0u8; 6_400]
    }

    /// The failed segment arrives before the commit. The upload loop catches it when it is
    /// already buffered at a drain, otherwise the result loop does; either way it is an error.
    #[tokio::test]
    async fn oneshot_transcription_fails_on_a_failed_segment_sent_before_the_commit() {
        let url = spawn_oneshot_fixture(
            vec![failed_event("InvalidParameter", "bad segment")],
            vec![
                completed_event("hello"),
                serde_json::json!({ "type": "session.finished" }),
            ],
        )
        .await;
        let pcm = oneshot_pcm();
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            oneshot_exchange(
                &url,
                &pcm,
                16_000,
                &test_config(),
                &[],
                0.2,
                &WsBounds::PRODUCTION,
            ),
        )
        .await
        .expect("the fixture must answer the upload and the commit");

        let error = result.expect_err("a failed segment must not return completed text");
        assert_eq!(
            decode_error_code(&error),
            Some("provider_bad_request".to_string())
        );
    }

    #[tokio::test]
    async fn oneshot_transcription_fails_on_a_failed_segment() {
        let url = spawn_oneshot_fixture(
            Vec::new(),
            vec![
                failed_event("InvalidParameter", "bad segment"),
                completed_event("hello"),
                serde_json::json!({ "type": "session.finished" }),
            ],
        )
        .await;
        let pcm = oneshot_pcm();
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            oneshot_exchange(
                &url,
                &pcm,
                16_000,
                &test_config(),
                &[],
                0.2,
                &WsBounds::PRODUCTION,
            ),
        )
        .await
        .expect("the fixture must answer the upload and the commit");

        let error = result.expect_err("a failed segment must not return completed text");
        assert_eq!(
            decode_error_code(&error),
            Some("provider_bad_request".to_string())
        );
    }

    #[tokio::test]
    async fn realtime_finish_fails_with_the_segment_code_after_a_failed_segment() {
        let _guard = REALTIME_TEST_LOCK.lock().unwrap();
        let url = spawn_realtime_fixture(
            vec![
                failed_event("InvalidParameter", "bad segment"),
                completed_event("hello"),
                serde_json::json!({ "type": "session.finished" }),
            ],
            RealtimeTerminal::Hold,
        )
        .await;
        let (emitter, mut rx) = partial_emitter();
        open_test_session(&url, true, emitter).await.unwrap();
        // The completed segment proves the reader kept going after the failed one.
        let (event, payload) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("the completed segment must be emitted")
            .expect("the emitter channel must stay open");
        assert_eq!(event, "asr-partial");
        assert_eq!(payload["text"], "hello");

        let error = finish_stream(Duration::from_secs(2), &WsBounds::PRODUCTION)
            .await
            .expect_err("a failed segment must not return completed text");
        assert_eq!(
            decode_error_code(&error),
            Some("provider_bad_request".to_string())
        );
    }

    #[tokio::test]
    async fn realtime_finish_keeps_the_first_segment_failure() {
        let _guard = REALTIME_TEST_LOCK.lock().unwrap();
        let url = spawn_realtime_fixture(
            vec![
                failed_event("InvalidParameter", "first failure"),
                failed_event("Arrearage", "second failure"),
                completed_event("hello"),
                serde_json::json!({ "type": "session.finished" }),
            ],
            RealtimeTerminal::Hold,
        )
        .await;
        let (emitter, mut rx) = partial_emitter();
        open_test_session(&url, true, emitter).await.unwrap();
        let (_, payload) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("the completed segment must be emitted")
            .expect("the emitter channel must stay open");
        assert_eq!(payload["text"], "hello");

        let error = finish_stream(Duration::from_secs(2), &WsBounds::PRODUCTION)
            .await
            .expect_err("a failed segment must not return completed text");
        assert_eq!(
            decode_error_code(&error),
            Some("provider_bad_request".to_string())
        );
    }

    #[tokio::test]
    async fn realtime_finish_fails_when_only_the_segment_failure_arrives() {
        let _guard = REALTIME_TEST_LOCK.lock().unwrap();
        let url = spawn_realtime_fixture(
            vec![
                failed_event("InvalidParameter", "bad segment"),
                serde_json::json!({ "type": "session.finished" }),
            ],
            RealtimeTerminal::Hold,
        )
        .await;
        open_test_session(&url, true, Arc::new(|_, _| {}))
            .await
            .unwrap();

        let error = finish_stream(Duration::from_secs(2), &WsBounds::PRODUCTION)
            .await
            .expect_err("a failed segment must not return an empty success");
        assert_eq!(
            decode_error_code(&error),
            Some("provider_bad_request".to_string())
        );
    }

    #[tokio::test]
    async fn normal_mode_finish_fails_on_a_failed_segment() {
        let _guard = REALTIME_TEST_LOCK.lock().unwrap();
        let url = spawn_realtime_fixture(
            vec![
                failed_event("InvalidParameter", "bad segment"),
                completed_event("hello"),
                serde_json::json!({ "type": "session.finished" }),
            ],
            RealtimeTerminal::Hold,
        )
        .await;
        open_test_session(&url, false, Arc::new(|_, _| {}))
            .await
            .unwrap();

        let error = finish_stream(Duration::from_secs(2), &WsBounds::PRODUCTION)
            .await
            .expect_err("a failed segment must not return completed text");
        assert_eq!(
            decode_error_code(&error),
            Some("provider_bad_request".to_string())
        );
    }

    /// A TCP listener that accepts connections and never answers the WebSocket upgrade, so the
    /// client waits for the handshake response.
    async fn spawn_silent_upgrade_server() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((stream, _)) = listener.accept().await {
                held.push(stream);
            }
        });
        format!("ws://{}/api-ws/v1/realtime", address)
    }

    /// A server that answers the WebSocket upgrade and then never sends a frame.
    async fn spawn_silent_realtime_server() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            tokio::time::sleep(Duration::from_secs(30)).await;
            drop(ws);
        });
        format!("ws://{}/api-ws/v1/realtime", address)
    }

    /// The upgrade never completes: the connect limit must end the open with the unreachable
    /// code, not wait forever. The old code had no limit and would hang.
    #[tokio::test]
    async fn open_reports_an_unreachable_provider_when_the_handshake_times_out() {
        let _guard = REALTIME_TEST_LOCK.lock().unwrap();
        let url = spawn_silent_upgrade_server().await;
        let bounds = WsBounds::test_limits(150, 150, 100, 100);
        let start = Instant::now();
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            open_stream(
                &url,
                test_config(),
                None,
                true,
                None,
                Arc::new(|_, _| {}),
                &bounds,
            ),
        )
        .await
        .expect("the connect limit must fire")
        .expect_err("a silent upgrade must fail");

        assert!(
            start.elapsed() < Duration::from_millis(550),
            "elapsed={:?}",
            start.elapsed()
        );
        assert_eq!(
            decode_error_code(&error),
            Some("provider_unreachable".to_string())
        );
    }

    /// The socket opens but `session.updated` never arrives: the first-reply limit must end the
    /// open with a timeout. The old code waited without a limit.
    #[tokio::test]
    async fn open_reports_a_timeout_when_session_updated_never_arrives() {
        let _guard = REALTIME_TEST_LOCK.lock().unwrap();
        let url = spawn_silent_realtime_server().await;
        let bounds = WsBounds::test_limits(300, 150, 100, 100);
        let start = Instant::now();
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            open_stream(
                &url,
                test_config(),
                None,
                true,
                None,
                Arc::new(|_, _| {}),
                &bounds,
            ),
        )
        .await
        .expect("the first-reply limit must fire")
        .expect_err("a missing session.updated must fail");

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
}
