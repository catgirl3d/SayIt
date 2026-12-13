// Qwen Audio 3.1 streaming speech recognition: qwen-audio-3.1-asr-flash-streaming
//
// This protocol differs from asr_qwen_realtime.rs; changing only the model name
// is not enough to reuse that implementation:
//   - asr_qwen_realtime uses `/api-ws/v1/realtime` with OpenAI-Realtime events
//     (session.update / input_audio_buffer.append, with base64 audio in JSON).
//   - This provider uses `/api-ws/v1/inference` with DashScope native duplex
//     commands (run-task -> task-started -> binary audio frames ->
//     result-generated -> finish-task -> task-finished).
//
// Historical Qwen Audio 3.0 probe results (`dev-scripts/probe_qwen_audio30_stream.py`)
// are retained as protocol references; they are not a live check of 3.1:
//   - Both the generic `dashscope.aliyuncs.com` host and the workspace-specific
//     host worked for 3.0, so that version did not require a WorkspaceId.
//     Supplying one selected the dedicated host, which Alibaba describes as
//     more stable. `qwen3-asr-flash-realtime` does require a WorkspaceId.
//   - `sentence.text` in `result-generated` contains the full current sentence,
//     not a delta.
//   - The first dozen or so `result-generated` events have empty text while VAD has
//     not detected speech. Drop them to avoid briefly showing an empty caption.
//   - Sentences with `sentence_end=true` include trailing punctuation, so join
//     them without a separator. `asr_qwen_realtime` needs a comma because its
//     sentence events do not include punctuation.
//   - Audio works when sent faster than real time: a 10.84-second clip was sent
//     in one batch and returned in 2.6 seconds. The buffered path therefore
//     does not need sleeps to simulate real-time delivery.

use super::asr_deepgram_live::EventEmitter;
use super::pcm_stream;
use super::types::{AsrProviderConfig, AsrResult, TestResult};
use super::ws_bounds::{self, FinishWrite, WsBounds};
use super::{dashscope, diag};
use crate::error_protocol::ErrorCode;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{Sink, StreamExt};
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

const MODEL: &str = "qwen-audio-3.1-asr-flash-streaming";
const SCOPE: &str = "qwen/audio31";
const WS_PATH: &str = "/api-ws/v1/inference";
/// Generic host when no workspace ID is supplied. The historical 3.0 probe
/// confirmed it; 3.1 has not been live-tested.
const GENERIC_HOST: &str = "dashscope.aliyuncs.com";

/// 即时热词权重。文档区间 [1,5]，越大越倾向输出该词；50 是「超级热词」
/// （召回大幅提升但最多 50 个）。取 4 是要偏置效果又不想把普通词条推成超级热词。
const HOTWORD_WEIGHT: u32 = 4;

/// 即时热词条数上限。文档只对「超级热词」明确了 50 的上限，普通热词没给数字；
/// 这里自己设一个上限并记日志，避免词库很大时 run-task 被整条拒掉 ——
/// 那会让识别**完全不可用**，而不是"热词少生效几个"。
const HOTWORD_LIMIT: usize = 100;

#[cfg(test)]
pub fn hotword_limit_for_docs() -> usize {
    HOTWORD_LIMIT
}

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
type WsSink = SplitSink<WsStream, tungstenite::Message>;

// ─────────────────────────── 协议编解码 ───────────────────────────

fn ws_url(workspace: &str) -> String {
    let workspace = workspace.trim();
    if workspace.is_empty() {
        format!("wss://{}{}", GENERIC_HOST, WS_PATH)
    } else {
        format!(
            "wss://{}.cn-beijing.maas.aliyuncs.com{}",
            workspace, WS_PATH
        )
    }
}

/// 热词 → `parameters.vocabulary`（`{词: 权重}`）。
///
/// 与 asr_qwen.rs 的做法不同：那边只能把热词拼成一段上下文文本，这个模型有专门的
/// 即时热词字段，权重可控，也不存在「模型把整串热词当识别结果吐回来」的回显风险。
fn build_vocabulary(hotwords: &[String]) -> Option<(serde_json::Value, usize, usize)> {
    let mut seen = std::collections::HashSet::new();
    let words: Vec<&str> = hotwords
        .iter()
        .map(|w| w.trim())
        .filter(|w| !w.is_empty())
        .filter(|w| seen.insert(w.to_lowercase()))
        .collect();
    if words.is_empty() {
        return None;
    }
    let total = words.len();
    let mut map = serde_json::Map::new();
    for w in words.iter().take(HOTWORD_LIMIT) {
        map.insert((*w).to_string(), serde_json::json!(HOTWORD_WEIGHT));
    }
    let used = map.len();
    Some((serde_json::Value::Object(map), used, total))
}

fn run_task_payload(task_id: &str, sample_rate: u32, hotwords: &[String]) -> serde_json::Value {
    let mut parameters = serde_json::json!({
        "format": "pcm",
        "sample_rate": sample_rate,
    });
    if let Some((vocabulary, used, total)) = build_vocabulary(hotwords) {
        parameters["vocabulary"] = vocabulary;
        diag::log(
            SCOPE,
            "hotwords",
            &format!("vocabulary={} of={} weight={}", used, total, HOTWORD_WEIGHT),
        );
    }
    serde_json::json!({
        "header": { "action": "run-task", "task_id": task_id, "streaming": "duplex" },
        "payload": {
            "task_group": "audio",
            "task": "asr",
            "function": "recognition",
            "model": MODEL,
            "parameters": parameters,
            "input": {},
        }
    })
}

fn finish_task_payload(task_id: &str) -> serde_json::Value {
    serde_json::json!({
        "header": { "action": "finish-task", "task_id": task_id, "streaming": "duplex" },
        "payload": { "input": {} }
    })
}

fn event_name(ev: &serde_json::Value) -> &str {
    ev.get("header")
        .and_then(|h| h.get("event"))
        .and_then(|e| e.as_str())
        .unwrap_or("")
}

/// task-failed 的原因。错误码和文案都在 header 里，不在 payload。
fn task_failed_reason(ev: &serde_json::Value) -> String {
    let header = ev.get("header");
    let code = header
        .and_then(|h| h.get("error_code"))
        .and_then(|c| c.as_str())
        .unwrap_or("unknown");
    let message = header
        .and_then(|h| h.get("error_message"))
        .and_then(|m| m.as_str())
        .unwrap_or("Unknown error");
    format!("{}: {}", code, diag::truncate(message, 200))
}

/// The stable code of a failed task, resolved from its `header.error_code` at the
/// moment the event is applied; a missing or unknown code is `connect_failed`.
fn task_failed_code(ev: &serde_json::Value) -> ErrorCode {
    let code = ev
        .get("header")
        .and_then(|h| h.get("error_code"))
        .and_then(|c| c.as_str())
        .unwrap_or("");
    dashscope::error_code(code)
}

/// `payload.output.sentence` → (当前句文本, 是否已断句)
fn sentence_of(ev: &serde_json::Value) -> Option<(&str, bool)> {
    let sentence = ev.get("payload")?.get("output")?.get("sentence")?;
    let text = sentence.get("text").and_then(|t| t.as_str()).unwrap_or("");
    let ended = sentence
        .get("sentence_end")
        .and_then(|e| e.as_bool())
        .unwrap_or(false);
    Some((text, ended))
}

/// 一次会话累积到的文本。committed = 已断句的句子，partial = 进行中的那一句。
#[derive(Default)]
struct Transcript {
    committed: String,
    partial: String,
    finished: bool,
    /// Failure plus the code resolved where it was seen.
    error: Option<(ErrorCode, String)>,
    /// 收到过多少条带文本的中间结果，只用于日志
    partial_events: usize,
}

/// 一条事件对累积状态做了什么，调用方据此决定要不要上抛 / 退出循环。
enum Applied {
    /// 与文本无关的事件（task-started、空文本的中间结果等）
    Ignored,
    /// 可显示文本变了
    Updated,
    Finished,
    Failed,
}

impl Transcript {
    /// 实时展示用文本 = 已断句 + 进行中。分句自带标点，所以直接相接。
    fn display(&self) -> String {
        format!("{}{}", self.committed, self.partial)
    }

    fn apply(&mut self, ev: &serde_json::Value) -> Applied {
        match event_name(ev) {
            "result-generated" => {
                let Some((text, ended)) = sentence_of(ev) else {
                    return Applied::Ignored;
                };
                // 开头那十几条空文本的中间结果必须丢掉，否则悬浮窗先闪一下空字幕
                if text.is_empty() {
                    return Applied::Ignored;
                }
                if ended {
                    self.committed.push_str(text);
                    self.partial.clear();
                } else {
                    // text 是当前句的全量文本（不是增量），直接覆盖
                    self.partial.clear();
                    self.partial.push_str(text);
                }
                self.partial_events += 1;
                Applied::Updated
            }
            "task-finished" => {
                self.finished = true;
                Applied::Finished
            }
            "task-failed" => {
                self.error = Some((task_failed_code(ev), task_failed_reason(ev)));
                self.finished = true;
                Applied::Failed
            }
            _ => Applied::Ignored,
        }
    }
}

// ─────────────────────────── 建连与开任务 ───────────────────────────

struct Task {
    ws: WsStream,
    task_id: String,
}

/// Connect, send run-task, and wait for task-started. Audio can be sent only after the returned
/// Task exists. Each step is bounded: a connect timeout is unreachable, a run-task write timeout
/// or a missing task-started is a provider timeout.
async fn start_task(
    url: &str,
    workspace: &str,
    config: &AsrProviderConfig,
    sample_rate: u32,
    hotwords: &[String],
    bounds: &WsBounds,
) -> Result<Task, String> {
    if config.api_key.trim().is_empty() {
        return Err(diag::fail_code(
            SCOPE,
            "credentials",
            ErrorCode::ProviderBadKey,
            super::connection::missing_key_message("Qwen ASR"),
        ));
    }

    let mut request = url.into_client_request().map_err(|e| {
        diag::fail_code(
            SCOPE,
            "build_request",
            ErrorCode::ConnectFailed,
            format!("Failed to build request: {}", e),
        )
    })?;
    request.headers_mut().insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", config.api_key.trim())).map_err(|e| {
            diag::fail_code(
                SCOPE,
                "authorization_header",
                ErrorCode::ProviderBadKey,
                format!("Invalid Authorization header: {}", e),
            )
        })?,
    );
    // UA 不是这个端点的硬要求（实测不带也能连），但我们所有出网请求都带：
    // 自有 ALB 与第三方 nginx 网关会按「无 UA」直接 403，且报错里绝不提 UA。
    request.headers_mut().insert(
        USER_AGENT,
        HeaderValue::from_static(concat!("SayIt/", env!("CARGO_PKG_VERSION"))),
    );
    let workspace = workspace.trim();
    if !workspace.is_empty() {
        if let Ok(value) = HeaderValue::from_str(workspace) {
            request.headers_mut().insert("X-DashScope-WorkSpace", value);
        }
    }

    let connected = ws_bounds::with_limit(
        bounds.connect,
        SCOPE,
        "connect_timeout",
        ErrorCode::ProviderUnreachable,
        format!(
            "Qwen Audio WebSocket connection timed out after {}ms",
            bounds.connect.as_millis()
        ),
        tokio_tungstenite::connect_async(request),
    )
    .await?;
    let (mut ws, response) = connected.map_err(|e| {
        diag::fail_websocket(
            SCOPE,
            "connect",
            &e,
            format!("WebSocket connection failed: {}", e),
        )
    })?;

    let task_id = uuid::Uuid::new_v4().to_string();
    diag::log(
        SCOPE,
        "connected",
        &format!(
            "status={} model={} host={} rate={}",
            response.status(),
            MODEL,
            if workspace.is_empty() {
                GENERIC_HOST
            } else {
                "workspace"
            },
            sample_rate
        ),
    );

    let payload = run_task_payload(&task_id, sample_rate, hotwords);
    match ws_bounds::send_bounded(
        &mut ws,
        tungstenite::Message::Text(serde_json::to_string(&payload).unwrap().into()),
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
                "Timed out sending run-task".to_string(),
            ));
        }
        Err(ws_bounds::WriteError::Failed(e)) => {
            return Err(diag::fail_code(
                SCOPE,
                "send_run_task",
                diag::websocket_code(&e),
                format!("Failed to send run-task: {}", e),
            ));
        }
    }

    // Ready only after task-started. When the quota is exhausted or the model is not enabled,
    // the server answers task-failed or closes the connection; both must become Err here so the
    // caller falls back to another path instead of spinning.
    let deadline = bounds.first_reply;
    let started = tokio::time::timeout(deadline, async {
        while let Some(msg) = ws.next().await {
            let msg = msg.map_err(|e| {
                diag::fail_code(
                    SCOPE,
                    "recv_ack",
                    diag::websocket_code(&e),
                    format!("Failed to receive acknowledgement: {}", e),
                )
            })?;
            match msg {
                tungstenite::Message::Text(text) => {
                    let Ok(ev) = serde_json::from_str::<serde_json::Value>(&text) else {
                        continue;
                    };
                    match event_name(&ev) {
                        "task-started" => return Ok(true),
                        "task-failed" => {
                            return Err(diag::fail_code(
                                SCOPE,
                                "task_failed",
                                task_failed_code(&ev),
                                format!("Server rejected the task: {}", task_failed_reason(&ev)),
                            ));
                        }
                        _ => {}
                    }
                }
                tungstenite::Message::Close(frame) => {
                    let code = frame
                        .as_ref()
                        .map(dashscope::close_code)
                        .unwrap_or(ErrorCode::ConnectFailed);
                    let reason = frame
                        .map(|f| f.reason.to_string())
                        .unwrap_or_else(|| "No reason".to_string());
                    return Err(diag::fail_code(
                        SCOPE,
                        "closed_before_ready",
                        code,
                        format!("Server closed the session: {}", reason),
                    ));
                }
                _ => {}
            }
        }
        Ok(false)
    })
    .await
    .map_err(|_| {
        diag::fail_code(
            SCOPE,
            "task_started_timeout",
            ErrorCode::ProviderTimeout,
            "Timed out waiting for the task to start".to_string(),
        )
    })??;

    if !started {
        return Err(diag::fail_code(
            SCOPE,
            "closed_before_ready",
            ErrorCode::ConnectFailed,
            "WebSocket closed before the task started".to_string(),
        ));
    }
    diag::log(SCOPE, "task_started", "");
    Ok(Task { ws, task_id })
}

/// Why a frame upload stopped. A timed-out write ends a streaming session; the one-shot path
/// fails either way, so both variants carry the finished failure envelope.
enum FrameWriteError {
    TimedOut(String),
    Failed(String),
}

/// Split PCM into 100 ms frames and send each one under the write limit.
async fn send_frames<S>(
    sink: &mut S,
    pcm: &[u8],
    stage: &'static str,
    bounds: &WsBounds,
) -> Result<(), FrameWriteError>
where
    S: Sink<tungstenite::Message, Error = tungstenite::Error> + Unpin,
{
    // 3200 bytes is exactly 100 ms of 16 kHz mono 16-bit audio. The official example
    // uses this frame size, and the probe script was verified live with it. The
    // one-shot path is not changed to send the whole recording as one large frame,
    // because that shape has not been verified, while this one has.
    for frame in pcm.chunks(pcm_stream::FRAME_BYTES) {
        match ws_bounds::send_bounded(
            sink,
            tungstenite::Message::Binary(frame.to_vec().into()),
            bounds.write,
        )
        .await
        {
            Ok(()) => {}
            Err(ws_bounds::WriteError::TimedOut) => {
                return Err(FrameWriteError::TimedOut(diag::fail_code(
                    SCOPE,
                    "send_timeout",
                    ErrorCode::ProviderTimeout,
                    "Timed out sending audio".to_string(),
                )));
            }
            Err(ws_bounds::WriteError::Failed(e)) => {
                return Err(FrameWriteError::Failed(diag::fail_code(
                    SCOPE,
                    stage,
                    diag::websocket_code(&e),
                    format!("Failed to send audio: {}", e),
                )));
            }
        }
    }
    Ok(())
}

// ─────────────────────────── one-shot recognition ───────────────────────────

/// Record first, then send: push the whole PCM, finish-task, and collect the full text.
///
/// The settings-page recognition test and recording with live captions disabled
/// use this route without a workspace ID. The generic-host fallback was live-
/// probed with 3.0 only; 3.1 has not been live-tested.
pub async fn transcribe(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
) -> Result<AsrResult, String> {
    let workspace = config
        .extra
        .get("workspaceId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    transcribe_at(
        &ws_url(workspace),
        workspace,
        audio_pcm_b64,
        sample_rate,
        config,
        hotwords,
        &WsBounds::PRODUCTION,
    )
    .await
}

/// `url` is the prepared inference endpoint; tests pass a loopback fixture URL. Every stage is
/// bounded through `bounds`: connect, run-task, each audio frame, finish-task and close. The
/// result collection keeps its own budget, which grows with the audio length.
async fn transcribe_at(
    url: &str,
    workspace: &str,
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    bounds: &WsBounds,
) -> Result<AsrResult, String> {
    let pcm = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, audio_pcm_b64)
        .map_err(|e| {
            diag::fail_code(
                SCOPE,
                "decode_b64",
                ErrorCode::ConnectFailed,
                format!("Failed to decode base64 audio: {}", e),
            )
        })?;
    if pcm.is_empty() {
        diag::empty_result(SCOPE, "Input audio was empty; provider request was skipped");
        return Ok(AsrResult {
            text: String::new(),
            elapsed_ms: 0,
        });
    }

    let audio_sec = pcm.len() as f64 / (sample_rate.max(1) as f64 * 2.0);
    diag::log(
        SCOPE,
        "start",
        &format!(
            "pcm_bytes={} audio_sec={:.1} rate={} hotwords={}",
            pcm.len(),
            audio_sec,
            sample_rate,
            hotwords.len()
        ),
    );

    let start = Instant::now();
    let Task { mut ws, task_id } =
        start_task(url, workspace, config, sample_rate, hotwords, bounds).await?;
    match send_frames(&mut ws, &pcm, "send_audio", bounds).await {
        Ok(()) => {}
        Err(FrameWriteError::TimedOut(error) | FrameWriteError::Failed(error)) => {
            return Err(error);
        }
    }
    match ws_bounds::send_bounded(
        &mut ws,
        tungstenite::Message::Text(
            serde_json::to_string(&finish_task_payload(&task_id))
                .unwrap()
                .into(),
        ),
        bounds.write,
    )
    .await
    {
        Ok(()) => {}
        Err(ws_bounds::WriteError::TimedOut) => {
            return Err(diag::fail_code(
                SCOPE,
                "finish_send_timeout",
                ErrorCode::ProviderTimeout,
                "Timed out sending finish-task".to_string(),
            ));
        }
        Err(ws_bounds::WriteError::Failed(e)) => {
            return Err(diag::fail_code(
                SCOPE,
                "send_finish",
                diag::websocket_code(&e),
                format!("Failed to send finish-task: {}", e),
            ));
        }
    }

    let mut transcript = Transcript::default();
    // The historical 3.0 probe collected a 10.84-second clip in 2.6 seconds.
    // Allow proportionally more time for longer recordings; this is not a 3.1
    // live measurement.
    let collect_budget = Duration::from_secs(20) + Duration::from_secs_f64(audio_sec.min(300.0));
    // `Some(code)` when the stream ended before task-finished: the close frame's code, or
    // connect_failed when the stream ended without one.
    let early_close = tokio::time::timeout(collect_budget, async {
        while let Some(msg) = ws.next().await {
            let msg = msg.map_err(|e| {
                diag::fail_code(
                    SCOPE,
                    "recv",
                    diag::websocket_code(&e),
                    format!("Failed to receive result: {}", e),
                )
            })?;
            match msg {
                tungstenite::Message::Text(text) => {
                    let Ok(ev) = serde_json::from_str::<serde_json::Value>(&text) else {
                        continue;
                    };
                    match transcript.apply(&ev) {
                        Applied::Finished => return Ok(None),
                        Applied::Failed => {
                            let (code, reason) = transcript
                                .error
                                .clone()
                                .unwrap_or_else(|| (ErrorCode::ConnectFailed, String::new()));
                            return Err(diag::fail_code(
                                SCOPE,
                                "task_failed",
                                code,
                                format!("Recognition failed: {}", reason),
                            ));
                        }
                        _ => {}
                    }
                }
                // The server closed the connection early: the protocol did not finish, so this
                // must not be reported as a successful recognition, even when partial text has
                // already arrived. Otherwise the real cause (quota, permissions, a protocol error)
                // would be hidden behind a cut-off transcript, or behind "no valid speech
                // detected" when no text has arrived.
                tungstenite::Message::Close(frame) => {
                    let code = frame
                        .as_ref()
                        .map(dashscope::close_code)
                        .unwrap_or(ErrorCode::ConnectFailed);
                    let reason = frame
                        .map(|f| f.reason.to_string())
                        .unwrap_or_else(|| "No reason".to_string());
                    diag::log(SCOPE, "closed_before_finished", &reason);
                    return Ok(Some(code));
                }
                _ => {}
            }
        }
        Ok(Some(ErrorCode::ConnectFailed))
    })
    .await
    .map_err(|_| {
        diag::fail_code(
            SCOPE,
            "collect_timeout",
            ErrorCode::ProviderTimeout,
            "Timed out waiting for the recognition result".to_string(),
        )
    })??;

    ws_bounds::close_ws(&mut ws, SCOPE, bounds.close).await;
    let text = transcript.display().trim().to_string();
    let elapsed_ms = start.elapsed().as_millis() as u64;

    if let Some(code) = early_close {
        return Err(diag::fail_code(
            SCOPE,
            "closed_before_finished",
            code,
            format!(
                "The server closed the connection before task-finished (partial_chars={})",
                text.chars().count()
            ),
        ));
    }
    if text.is_empty() {
        diag::empty_result(
            SCOPE,
            &format!(
                "Task finished with no transcript audio_sec={:.1} elapsed={}ms events={}",
                audio_sec, elapsed_ms, transcript.partial_events
            ),
        );
    } else {
        diag::ok(SCOPE, elapsed_ms, text.chars().count());
    }
    Ok(AsrResult { text, elapsed_ms })
}

pub async fn test_connection(config: &AsrProviderConfig) -> TestResult {
    let start = Instant::now();
    // Handshake, start a task, and finish it at once: if a task can be opened, the key, model,
    // and region all match. No audio is sent (this command only answers "can it connect"; the
    // settings-page recognition test covers real transcription).
    let result = async {
        let workspace = config
            .extra
            .get("workspaceId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let url = ws_url(workspace);
        let bounds = WsBounds::PRODUCTION;
        let Task { mut ws, task_id } = start_task(
            &url,
            workspace,
            config,
            pcm_stream::SAMPLE_RATE,
            &[],
            &bounds,
        )
        .await?;
        let _ = ws_bounds::send_bounded(
            &mut ws,
            tungstenite::Message::Text(
                serde_json::to_string(&finish_task_payload(&task_id))
                    .unwrap()
                    .into(),
            ),
            bounds.write,
        )
        .await;
        ws_bounds::close_ws(&mut ws, SCOPE, bounds.close).await;
        Ok::<(), String>(())
    }
    .await;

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

// ─────────────────────────── streaming session ───────────────────────────

static SINK: once_cell::sync::Lazy<Arc<Mutex<Option<WsSink>>>> =
    once_cell::sync::Lazy::new(|| Arc::new(Mutex::new(None)));
static READER: once_cell::sync::Lazy<Arc<Mutex<Option<JoinHandle<()>>>>> =
    once_cell::sync::Lazy::new(|| Arc::new(Mutex::new(None)));
static STATE: once_cell::sync::Lazy<Arc<Mutex<Transcript>>> =
    once_cell::sync::Lazy::new(|| Arc::new(Mutex::new(Transcript::default())));
static TASK_ID: once_cell::sync::Lazy<Arc<Mutex<String>>> =
    once_cell::sync::Lazy::new(|| Arc::new(Mutex::new(String::new())));
static ACTIVE: AtomicBool = AtomicBool::new(false);

/// Open a streaming session.
///
/// Unlike asr_qwen_realtime, this provider has no separate live / buffered code paths: whether or
/// not interim results are emitted, a background reader must always drain the stream. The
/// protocol pushes a result-generated event about every 100 ms while audio is sent, and an unread
/// connection stalls; realtime only decides whether events are emitted.
#[tauri::command]
pub async fn qwen_audio_stream_open(
    app: AppHandle,
    config: AsrProviderConfig,
    hotwords: Option<Vec<String>>,
    realtime: Option<bool>,
    workspace_id: Option<String>,
) -> Result<(), String> {
    let emitter: EventEmitter = Arc::new(move |event, payload| {
        let _ = app.emit(event, payload);
    });
    let workspace = workspace_id.unwrap_or_default();
    let url = ws_url(&workspace);
    open_stream(
        &url,
        &workspace,
        config,
        hotwords.unwrap_or_default(),
        realtime.unwrap_or(false),
        emitter,
        &WsBounds::PRODUCTION,
    )
    .await
}

async fn open_stream(
    url: &str,
    workspace: &str,
    config: AsrProviderConfig,
    hotwords: Vec<String>,
    realtime: bool,
    emitter: EventEmitter,
    bounds: &WsBounds,
) -> Result<(), String> {
    cleanup(bounds).await;

    let Task { ws, task_id } = start_task(
        url,
        workspace,
        &config,
        pcm_stream::SAMPLE_RATE,
        &hotwords,
        bounds,
    )
    .await?;

    let (sink, stream) = ws.split();
    *STATE.lock().await = Transcript::default();
    *TASK_ID.lock().await = task_id;
    *SINK.lock().await = Some(sink);
    let handle = tokio::spawn(run_reader(stream, emitter, STATE.clone(), realtime));
    *READER.lock().await = Some(handle);
    ACTIVE.store(true, Ordering::SeqCst);
    diag::log(SCOPE, "stream_open", &format!("realtime={}", realtime));
    Ok(())
}

async fn run_reader(
    mut stream: SplitStream<WsStream>,
    emitter: EventEmitter,
    state: Arc<Mutex<Transcript>>,
    realtime: bool,
) {
    let mut emitted = 0usize;
    let mut ended_cleanly = false;
    let mut close_reason = String::new();
    let mut close_code: Option<ErrorCode> = None;
    while let Some(msg) = stream.next().await {
        let text = match msg {
            Ok(tungstenite::Message::Text(t)) => t,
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
            Err(e) => {
                close_code = Some(diag::websocket_code(&e));
                close_reason = e.to_string();
                break;
            }
            Ok(_) => continue,
        };
        let Ok(ev) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };

        let (applied, display) = {
            let mut s = state.lock().await;
            let applied = s.apply(&ev);
            (applied, s.display())
        };
        match applied {
            Applied::Updated => {
                if realtime {
                    emitted += 1;
                    if emitted == 1 {
                        diag::log(SCOPE, "first_partial", "");
                    }
                    emitter(
                        "asr-partial",
                        serde_json::json!({ "text": display, "provider": "qwen_audio_stream" }),
                    );
                }
            }
            Applied::Finished | Applied::Failed => {
                ended_cleanly = true;
                break;
            }
            Applied::Ignored => {}
        }
    }
    let mut s = state.lock().await;
    s.finished = true;
    // Record a disconnect before the protocol finished. Without it, a cut-off stream would look
    // like a successful result: truncated text, or an empty transcript shown as "no valid speech
    // detected", which sends the user to check the microphone. The real cause (quota,
    // authentication, network) would be lost. See pitfall 15.
    if !ended_cleanly && s.error.is_none() {
        s.error = Some((
            close_code.unwrap_or(ErrorCode::ConnectFailed),
            format!(
                "connection closed before task-finished: {}",
                diag::truncate(&close_reason, 200)
            ),
        ));
    }
    diag::log(
        SCOPE,
        "reader_stopped",
        &format!(
            "emits={} events={} clean={}",
            emitted, s.partial_events, ended_cleanly
        ),
    );
}

async fn cleanup(bounds: &WsBounds) {
    ACTIVE.store(false, Ordering::SeqCst);
    // Take the send half out of the lock before closing it, so the closing handshake does not
    // block a concurrent send. The close is bounded and only logged on a timeout.
    let half = SINK.lock().await.take();
    if let Some(mut sink) = half {
        ws_bounds::close_split(&mut sink, SCOPE, bounds.close).await;
    }
    // Take the handle first so the READER lock is not held while the reader winds down.
    let reader = READER.lock().await.take();
    if let Some(handle) = reader {
        handle.abort();
        // Wait for the reader to stop so it cannot write into the state of the next session.
        let _ = handle.await;
    }
    *STATE.lock().await = Transcript::default();
    TASK_ID.lock().await.clear();
}

/// Sends recorded audio as 100 ms frames.
///
/// A write that times out ends the session: the send half is dropped without a closing
/// handshake, the reader is aborted and the session is marked inactive, so the next send and
/// finish fail at once with "Session is not open" instead of waiting again. Other write
/// failures keep the previous behavior.
#[tauri::command]
pub async fn qwen_audio_stream_send(pcm_b64: String) -> Result<(), String> {
    if !ACTIVE.load(Ordering::SeqCst) {
        return Err(diag::reject(
            SCOPE,
            "send_without_session",
            ErrorCode::ConnectFailed,
            "Session is not open".to_string(),
        ));
    }
    let pcm = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &pcm_b64)
        .map_err(|e| {
            diag::fail_code(
                SCOPE,
                "decode_b64",
                ErrorCode::ConnectFailed,
                format!("Failed to decode base64 audio: {}", e),
            )
        })?;
    let bounds = WsBounds::PRODUCTION;
    let mut sink = SINK.lock().await;
    let s = sink.as_mut().ok_or_else(|| {
        diag::reject(
            SCOPE,
            "send_without_session",
            ErrorCode::ConnectFailed,
            "Session is not open".to_string(),
        )
    })?;
    match send_frames(s, &pcm, "send_audio", &bounds).await {
        Ok(()) => Ok(()),
        Err(FrameWriteError::Failed(error)) => Err(error),
        Err(FrameWriteError::TimedOut(error)) => {
            // `s` is not used after `send_frames`, so the option can be taken now.
            drop(sink.take());
            if let Some(handle) = READER.lock().await.take() {
                handle.abort();
            }
            ACTIVE.store(false, Ordering::SeqCst);
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn qwen_audio_stream_finish() -> Result<String, String> {
    finish_stream(Duration::from_secs(20), &WsBounds::PRODUCTION).await
}

/// Waits for task-finished and returns the final transcript. `finish_timeout` keeps the test seam
/// short without waiting the production 20 seconds.
///
/// The whole command runs under one deadline from its start: taking the send lock, sending
/// finish-task and waiting for task-finished all share it. The send itself is limited to the
/// smaller of the write limit and the remaining time, and its timeout returns at once. Cleanup
/// closes the socket under its own close limit, so the worst case is the finish deadline plus
/// one close limit.
async fn finish_stream(finish_timeout: Duration, bounds: &WsBounds) -> Result<String, String> {
    if !ACTIVE.load(Ordering::SeqCst) {
        return Err(diag::reject(
            SCOPE,
            "finish_without_session",
            ErrorCode::ConnectFailed,
            "Session is not open".to_string(),
        ));
    }
    let deadline = Instant::now() + finish_timeout;
    let task_id = TASK_ID.lock().await.clone();
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        cleanup(bounds).await;
        return Err(diag::fail_code(
            SCOPE,
            "finish_send_timeout",
            ErrorCode::ProviderTimeout,
            "Timed out sending finish-task".to_string(),
        ));
    }
    let write_limit = bounds.write.min(remaining);
    let outcome = tokio::time::timeout(remaining, async {
        let mut sink = SINK.lock().await;
        let Some(s) = sink.as_mut() else {
            return FinishWrite::NotOpen;
        };
        // A failed send is not fatal: task-finished may already have arrived, so keep reading for
        // the final verdict.
        match ws_bounds::send_bounded(
            s,
            tungstenite::Message::Text(
                serde_json::to_string(&finish_task_payload(&task_id))
                    .unwrap()
                    .into(),
            ),
            write_limit,
        )
        .await
        {
            Ok(()) => FinishWrite::Sent,
            Err(ws_bounds::WriteError::TimedOut) => FinishWrite::TimedOut,
            Err(ws_bounds::WriteError::Failed(e)) => FinishWrite::Failed(e),
        }
    })
    .await;
    match outcome {
        Ok(FinishWrite::Sent) => {}
        Ok(FinishWrite::NotOpen) => {
            return Err(diag::reject(
                SCOPE,
                "finish_without_session",
                ErrorCode::ConnectFailed,
                "Session is not open".to_string(),
            ));
        }
        Ok(FinishWrite::Failed(e)) => {
            diag::log(SCOPE, "finish_send_err_ignored", &e.to_string());
        }
        Ok(FinishWrite::TimedOut) | Err(_) => {
            cleanup(bounds).await;
            return Err(diag::fail_code(
                SCOPE,
                "finish_send_timeout",
                ErrorCode::ProviderTimeout,
                "Timed out sending finish-task".to_string(),
            ));
        }
    }

    loop {
        let outcome = {
            let st = STATE.lock().await;
            if st.finished {
                Some((
                    st.error.clone(),
                    st.display().trim().to_string(),
                    st.partial_events,
                    true,
                ))
            } else if Instant::now() >= deadline {
                Some((
                    st.error.clone(),
                    st.display().trim().to_string(),
                    st.partial_events,
                    false,
                ))
            } else {
                None
            }
        };
        if let Some((error, text, events, finished)) = outcome {
            cleanup(bounds).await;
            // A recorded failure is an error even when text was already recognized: keeping only
            // that text would present a cut-off transcript as a complete dictation.
            if let Some((code, err)) = error {
                return Err(diag::fail_code(
                    SCOPE,
                    "task_failed",
                    code,
                    format!(
                        "Recognition failed: {} (partial_chars={})",
                        err,
                        text.chars().count()
                    ),
                ));
            }
            if finished {
                if !text.is_empty() {
                    return Ok(text);
                }
                diag::empty_result(
                    SCOPE,
                    &format!("Task finished with no transcript events={}", events),
                );
                return Ok(String::new());
            }
            return Err(diag::fail_code(
                SCOPE,
                "finish_timeout",
                ErrorCode::ProviderTimeout,
                format!(
                    "Timed out waiting for a final result (partial_chars={})",
                    text.chars().count()
                ),
            ));
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

#[tauri::command]
pub async fn qwen_audio_stream_close() -> Result<(), String> {
    cleanup(&WsBounds::PRODUCTION).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::SinkExt;

    /// 没配业务空间也要能工作：设置页的识别测试就不传它。
    #[test]
    fn ws_url_falls_back_to_the_generic_host() {
        assert_eq!(
            ws_url(""),
            "wss://dashscope.aliyuncs.com/api-ws/v1/inference"
        );
        assert_eq!(
            ws_url("  "),
            "wss://dashscope.aliyuncs.com/api-ws/v1/inference"
        );
        assert_eq!(
            ws_url("ws-abc"),
            "wss://ws-abc.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference"
        );
    }

    #[test]
    fn run_task_payload_matches_the_documented_shape() {
        let payload = run_task_payload("tid", 16000, &[]);
        assert_eq!(payload["header"]["action"], "run-task");
        assert_eq!(payload["header"]["task_id"], "tid");
        assert_eq!(payload["header"]["streaming"], "duplex");
        assert_eq!(payload["payload"]["task_group"], "audio");
        assert_eq!(payload["payload"]["task"], "asr");
        assert_eq!(payload["payload"]["function"], "recognition");
        assert_eq!(
            payload["payload"]["model"],
            "qwen-audio-3.1-asr-flash-streaming"
        );
        assert_eq!(payload["payload"]["parameters"]["format"], "pcm");
        assert_eq!(payload["payload"]["parameters"]["sample_rate"], 16000);
        // input 是必填，没有上下文时也要是一个空对象
        assert!(payload["payload"]["input"].is_object());
        assert!(payload["payload"]["parameters"].get("vocabulary").is_none());
    }

    #[test]
    fn hotwords_become_weighted_instant_vocabulary() {
        let words = vec!["SayIt".to_string(), " Kiro ".to_string()];
        let payload = run_task_payload("tid", 16000, &words);
        let vocab = &payload["payload"]["parameters"]["vocabulary"];
        assert_eq!(vocab["SayIt"], HOTWORD_WEIGHT);
        assert_eq!(vocab["Kiro"], HOTWORD_WEIGHT);
    }

    #[test]
    fn hotwords_are_deduped_and_capped() {
        let (_, used, total) = build_vocabulary(&[
            "SayIt".to_string(),
            "sayit".to_string(),
            "".to_string(),
            "  ".to_string(),
        ])
        .unwrap();
        assert_eq!((used, total), (1, 1));

        let many: Vec<String> = (0..HOTWORD_LIMIT + 20).map(|i| format!("w{}", i)).collect();
        let (_, used, total) = build_vocabulary(&many).unwrap();
        assert_eq!(used, HOTWORD_LIMIT);
        assert_eq!(total, HOTWORD_LIMIT + 20);

        assert!(build_vocabulary(&[]).is_none());
        assert!(build_vocabulary(&["   ".to_string()]).is_none());
    }

    fn result_event(text: &str, ended: bool) -> serde_json::Value {
        serde_json::json!({
            "header": { "event": "result-generated" },
            "payload": { "output": { "sentence": { "text": text, "sentence_end": ended } } }
        })
    }

    /// 实测形状：中间结果是**当前句的全量文本**，不是增量。
    /// 按增量累加过一次就会得到「语音输入语音输入法语音输入法测试」这种叠字。
    #[test]
    fn partials_replace_rather_than_append() {
        let mut t = Transcript::default();
        t.apply(&result_event("语音输入", false));
        t.apply(&result_event("语音输入法测试", false));
        assert_eq!(t.display(), "语音输入法测试");
    }

    /// 开头那批空文本的中间结果不能产生一次「更新」，否则悬浮窗会先闪一下空字幕。
    #[test]
    fn empty_partials_are_ignored() {
        let mut t = Transcript::default();
        assert!(matches!(
            t.apply(&result_event("", false)),
            Applied::Ignored
        ));
        assert_eq!(t.partial_events, 0);
        assert_eq!(t.display(), "");
    }

    /// 分句自带句尾标点，所以拼接不补分隔符。
    #[test]
    fn finished_sentences_are_joined_without_a_separator() {
        let mut t = Transcript::default();
        t.apply(&result_event("The quick brown fox. ", true));
        t.apply(&result_event("Second one", false));
        assert_eq!(t.display(), "The quick brown fox. Second one");
        t.apply(&result_event("Second one here.", true));
        assert_eq!(t.display(), "The quick brown fox. Second one here.");
        assert_eq!(t.partial, "");
    }

    #[test]
    fn task_finished_and_failed_are_terminal() {
        let mut t = Transcript::default();
        assert!(matches!(
            t.apply(&serde_json::json!({ "header": { "event": "task-finished" } })),
            Applied::Finished
        ));
        assert!(t.finished);

        let mut t = Transcript::default();
        let failed = serde_json::json!({
            "header": { "event": "task-failed", "error_code": "InvalidParameter", "error_message": "bad model" }
        });
        assert!(matches!(t.apply(&failed), Applied::Failed));
        assert!(t.finished);
        assert_eq!(
            t.error.as_ref().map(|(_, text)| text.as_str()),
            Some("InvalidParameter: bad model")
        );
    }

    #[test]
    fn a_throttled_task_failure_keeps_the_rate_limit_code() {
        let mut t = Transcript::default();
        let failed = serde_json::json!({
            "header": {
                "event": "task-failed",
                "error_code": "Throttling.RateQuota",
                "error_message": "Requests rate limit exceeded"
            }
        });
        assert!(matches!(t.apply(&failed), Applied::Failed));
        assert_eq!(
            t.error.as_ref().map(|(code, text)| (*code, text.as_str())),
            Some((
                ErrorCode::ProviderRateLimit,
                "Throttling.RateQuota: Requests rate limit exceeded"
            ))
        );
    }

    /// task-started 之类的事件不该被当成文本更新。
    #[test]
    fn unrelated_events_are_ignored() {
        let mut t = Transcript::default();
        assert!(matches!(
            t.apply(&serde_json::json!({ "header": { "event": "task-started" } })),
            Applied::Ignored
        ));
        assert!(!t.finished);
        assert_eq!(t.display(), "");
    }

    static AUDIO_TEST_LOCK: once_cell::sync::Lazy<std::sync::Mutex<()>> =
        once_cell::sync::Lazy::new(|| std::sync::Mutex::new(()));

    fn test_config() -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "qwen_audio_stream".to_string(),
            api_key: "test-key".to_string(),
            app_id: String::new(),
            extra: serde_json::json!({}),
        }
    }

    enum AudioTerminal {
        TaskFinished,
        TaskFailed,
        Close,
        Hold,
    }

    /// Loopback Qwen Audio fixture: answers run-task with task-started and sends `texts`
    /// immediately, so they precede the terminal event in stream order. On finish-task it sends
    /// the terminal event the test needs.
    async fn spawn_audio_fixture(
        texts: &'static [&'static str],
        terminal: AudioTerminal,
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
                match value["header"]["action"].as_str().unwrap_or("") {
                    "run-task" => {
                        ws.send(tungstenite::Message::Text(
                            serde_json::json!({ "header": { "event": "task-started" } })
                                .to_string()
                                .into(),
                        ))
                        .await
                        .unwrap();
                        for text in texts {
                            ws.send(tungstenite::Message::Text(
                                result_event(text, true).to_string().into(),
                            ))
                            .await
                            .unwrap();
                        }
                    }
                    "finish-task" => match terminal {
                        AudioTerminal::TaskFinished => {
                            ws.send(tungstenite::Message::Text(
                                serde_json::json!({ "header": { "event": "task-finished" } })
                                    .to_string()
                                    .into(),
                            ))
                            .await
                            .unwrap();
                        }
                        AudioTerminal::TaskFailed => {
                            ws.send(tungstenite::Message::Text(
                                serde_json::json!({
                                    "header": {
                                        "event": "task-failed",
                                        "error_code": "Arrearage",
                                        "error_message": "account is overdue"
                                    }
                                })
                                .to_string()
                                .into(),
                            ))
                            .await
                            .unwrap();
                        }
                        AudioTerminal::Close => {
                            ws.send(tungstenite::Message::Close(Some(
                                tungstenite::protocol::CloseFrame {
                                    code: 1007.into(),
                                    reason: "Model not found".into(),
                                },
                            )))
                            .await
                            .unwrap();
                            break;
                        }
                        AudioTerminal::Hold => {}
                    },
                    _ => {}
                }
            }
        });
        format!("ws://{}/api-ws/v1/inference", address)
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
                "",
                test_config(),
                Vec::new(),
                realtime,
                emitter,
                &WsBounds::PRODUCTION,
            ),
        )
        .await
        .expect("the fixture must answer task-started")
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
    async fn audio_stream_finish_fails_with_the_dashscope_code_after_a_task_failure() {
        let _guard = AUDIO_TEST_LOCK.lock().unwrap();
        let url = spawn_audio_fixture(&["hello"], AudioTerminal::TaskFailed).await;
        open_test_session(&url, false, Arc::new(|_, _| {}))
            .await
            .unwrap();

        let error = finish_stream(Duration::from_secs(2), &WsBounds::PRODUCTION)
            .await
            .expect_err("a failed task must not return partial text");
        assert_eq!(
            decode_error_code(&error),
            Some("provider_insufficient_balance".to_string())
        );
    }

    #[tokio::test]
    async fn audio_stream_finish_fails_when_the_server_closes_before_task_finished() {
        let _guard = AUDIO_TEST_LOCK.lock().unwrap();
        let url = spawn_audio_fixture(&["hello"], AudioTerminal::Close).await;
        open_test_session(&url, false, Arc::new(|_, _| {}))
            .await
            .unwrap();

        let error = finish_stream(Duration::from_secs(2), &WsBounds::PRODUCTION)
            .await
            .expect_err("a close before task-finished must not return partial text");
        assert_eq!(
            decode_error_code(&error),
            Some("provider_no_model".to_string())
        );
    }

    #[tokio::test]
    async fn audio_stream_finish_reports_a_timeout_instead_of_partial_text() {
        let _guard = AUDIO_TEST_LOCK.lock().unwrap();
        let url = spawn_audio_fixture(&["hello"], AudioTerminal::Hold).await;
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
    async fn audio_stream_finish_returns_the_transcript_after_task_finished() {
        let _guard = AUDIO_TEST_LOCK.lock().unwrap();
        let url = spawn_audio_fixture(&["hello"], AudioTerminal::TaskFinished).await;
        open_test_session(&url, false, Arc::new(|_, _| {}))
            .await
            .unwrap();

        let text = finish_stream(Duration::from_secs(2), &WsBounds::PRODUCTION)
            .await
            .unwrap();
        assert_eq!(text, "hello");
    }

    #[tokio::test]
    async fn audio_stream_finish_returns_empty_text_after_an_empty_task_finished() {
        let _guard = AUDIO_TEST_LOCK.lock().unwrap();
        let url = spawn_audio_fixture(&[], AudioTerminal::TaskFinished).await;
        open_test_session(&url, false, Arc::new(|_, _| {}))
            .await
            .unwrap();

        let text = finish_stream(Duration::from_secs(2), &WsBounds::PRODUCTION)
            .await
            .unwrap();
        assert_eq!(text, "");
    }

    #[tokio::test]
    async fn audio_oneshot_fails_when_the_server_closes_before_task_finished() {
        let url = spawn_audio_fixture(&["hello"], AudioTerminal::Close).await;
        let pcm = vec![0u8; pcm_stream::FRAME_BYTES];
        let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &pcm);
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            transcribe_at(
                &url,
                "",
                &b64,
                pcm_stream::SAMPLE_RATE,
                &test_config(),
                &[],
                &WsBounds::PRODUCTION,
            ),
        )
        .await
        .expect("the fixture must complete the exchange");

        let error = result.expect_err("a close before task-finished must not return partial text");
        assert_eq!(
            decode_error_code(&error),
            Some("provider_no_model".to_string())
        );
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
        format!("ws://{}/api-ws/v1/inference", address)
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
        format!("ws://{}/api-ws/v1/inference", address)
    }

    /// The upgrade never completes: the connect limit must end the open with the unreachable
    /// code instead of waiting forever like the old code did.
    #[tokio::test]
    async fn open_reports_an_unreachable_provider_when_the_handshake_times_out() {
        let _guard = AUDIO_TEST_LOCK.lock().unwrap();
        let url = spawn_silent_upgrade_server().await;
        let bounds = WsBounds::test_limits(150, 150, 100, 100);
        let start = std::time::Instant::now();
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            open_stream(
                &url,
                "",
                test_config(),
                Vec::new(),
                false,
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

    /// The socket opens but task-started never arrives: the first-reply limit must end the open
    /// with a timeout instead of waiting forever.
    #[tokio::test]
    async fn open_reports_a_timeout_when_task_started_never_arrives() {
        let _guard = AUDIO_TEST_LOCK.lock().unwrap();
        let url = spawn_silent_ws_server().await;
        let bounds = WsBounds::test_limits(300, 150, 100, 100);
        let start = std::time::Instant::now();
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            open_stream(
                &url,
                "",
                test_config(),
                Vec::new(),
                false,
                Arc::new(|_, _| {}),
                &bounds,
            ),
        )
        .await
        .expect("the first-reply limit must fire")
        .expect_err("a missing task-started must fail");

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
