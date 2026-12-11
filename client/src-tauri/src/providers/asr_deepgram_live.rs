use futures_util::SinkExt;
use futures_util::stream::SplitSink;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, Notify};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite;
use tungstenite::client::IntoClientRequest;
use tungstenite::http::HeaderValue;
use tungstenite::http::header::{AUTHORIZATION, USER_AGENT};

use super::diag;
use super::pcm_stream;
use crate::error_protocol::ErrorCode;

pub(crate) type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
pub(crate) type WsSink = SplitSink<WsStream, tungstenite::Message>;
pub(crate) type EventEmitter = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

pub(crate) const DEEPGRAM_LIVE_RESULT_EVENT: &str = "deepgram-live-result";
pub(crate) const DEEPGRAM_LIVE_ERROR_EVENT: &str = "deepgram-live-error";
pub(crate) const ASR_PARTIAL_EVENT: &str = "asr-partial";

pub(crate) const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub(crate) const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const TASK_RETIRE_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(4);

pub(crate) struct TaskStartGate {
    started: AtomicBool,
    notify: Notify,
}

impl TaskStartGate {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            started: AtomicBool::new(false),
            notify: Notify::new(),
        })
    }

    pub(crate) fn start(&self) {
        self.started.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub(crate) async fn wait(&self) {
        loop {
            let notified = self.notify.notified();
            if self.started.load(Ordering::SeqCst) {
                return;
            }
            notified.await;
        }
    }
}

/// Percent-encode a query value without changing the existing Deepgram URL behavior.
pub(crate) fn encode_query_value(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char)
            }
            _ => encoded.push_str(&format!("%{:02X}", byte)),
        }
    }
    encoded
}

pub(crate) fn log_transport_error(scope: &str, stage: &str, detail: &str) {
    diag::log(scope, stage, &diag::truncate(detail, 400));
}

fn build_request(
    url: &str,
    api_key: &str,
    scope: &str,
) -> Result<tungstenite::http::Request<()>, String> {
    let mut request = url.into_client_request().map_err(|error| {
        log_transport_error(scope, "build_request_error", &error.to_string());
        diag::fail(
            scope,
            "build_request",
            "Failed to build WebSocket request".to_string(),
        )
    })?;
    request.headers_mut().insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Token {}", api_key)).map_err(|_| {
            diag::fail_code(
                scope,
                "authorization_header",
                ErrorCode::ProviderBadKey,
                "Invalid Authorization header".to_string(),
            )
        })?,
    );
    request.headers_mut().insert(
        USER_AGENT,
        HeaderValue::from_static(super::http_client::USER_AGENT),
    );
    Ok(request)
}

#[derive(Debug)]
pub(crate) enum ConnectFailure {
    Http { status: u16, body: Vec<u8> },
    Failed(String),
}

/// Connect to a Deepgram WebSocket while retaining HTTP rejection details for Nova retry logic.
pub(crate) async fn connect_websocket(
    url: &str,
    api_key: &str,
    scope: &str,
    provider_label: &str,
) -> Result<WsStream, ConnectFailure> {
    let request = build_request(url, api_key, scope).map_err(ConnectFailure::Failed)?;
    let result = tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(request))
        .await
        .map_err(|_| {
            ConnectFailure::Failed(diag::fail(
                scope,
                "connect",
                format!("{} WebSocket connection timed out", provider_label),
            ))
        })?;
    match result {
        Ok((ws, response)) => {
            diag::log(scope, "connected", &format!("status={}", response.status()));
            Ok(ws)
        }
        Err(tungstenite::Error::Http(response)) => Err(ConnectFailure::Http {
            status: response.status().as_u16(),
            body: response.body().clone().unwrap_or_default(),
        }),
        Err(error) => {
            log_transport_error(scope, "connect_error", &error.to_string());
            Err(ConnectFailure::Failed(diag::fail(
                scope,
                "connect",
                format!("{} WebSocket connection failed", provider_label),
            )))
        }
    }
}

pub(crate) fn connect_failure_error(
    scope: &str,
    provider_label: &str,
    failure: ConnectFailure,
) -> String {
    match failure {
        ConnectFailure::Failed(error) => error,
        ConnectFailure::Http { status, .. } if status == 401 => diag::fail_code(
            scope,
            "connect",
            ErrorCode::ProviderBadKey,
            format!("{} WebSocket connection failed: HTTP 401", provider_label),
        ),
        ConnectFailure::Http { status, .. } if status == 403 => diag::fail_code(
            scope,
            "connect",
            ErrorCode::ProviderForbidden,
            format!("{} WebSocket connection failed: HTTP 403", provider_label),
        ),
        ConnectFailure::Http { status, .. } => diag::fail(
            scope,
            "connect",
            format!(
                "{} WebSocket connection failed: HTTP {}",
                provider_label, status
            ),
        ),
    }
}

pub(crate) fn decode_live_pcm(
    scope: &str,
    pcm_b64: &str,
    provider_label: &str,
    decode_label: &str,
) -> Result<Vec<u8>, String> {
    if pcm_b64.len() > pcm_stream::MAX_LIVE_SEND_BASE64_BYTES {
        return Err(diag::fail(
            scope,
            "audio_chunk_too_large",
            format!(
                "{} PCM chunk exceeds {} bytes",
                provider_label,
                pcm_stream::MAX_LIVE_SEND_PCM_BYTES
            ),
        ));
    }
    let pcm = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, pcm_b64).map_err(
        |error| {
            diag::fail(
                scope,
                "decode_b64",
                format!("Failed to decode {}: {}", decode_label, error),
            )
        },
    )?;
    if pcm.len() > pcm_stream::MAX_LIVE_SEND_PCM_BYTES {
        return Err(diag::fail(
            scope,
            "audio_chunk_too_large",
            format!(
                "{} PCM chunk exceeds {} bytes",
                provider_label,
                pcm_stream::MAX_LIVE_SEND_PCM_BYTES
            ),
        ));
    }
    if pcm.len() % 2 != 0 {
        return Err(diag::fail(
            scope,
            "audio_chunk_alignment",
            format!(
                "{} PCM16 chunks must contain an even number of bytes",
                provider_label
            ),
        ));
    }
    Ok(pcm)
}

#[derive(Debug)]
pub(crate) enum WriteOutcome {
    Sent,
    Skipped,
    Failed(tungstenite::Error),
    TimedOut,
}

async fn send_message(
    sink: Arc<Mutex<WsSink>>,
    message: tungstenite::Message,
    active: Option<Arc<AtomicBool>>,
) -> WriteOutcome {
    match tokio::time::timeout(WRITE_TIMEOUT, async move {
        let mut sink = sink.lock().await;
        if let Some(active) = active.as_ref() {
            if !active.load(Ordering::SeqCst) {
                return WriteOutcome::Skipped;
            }
        }
        sink.send(message)
            .await
            .map(|_| WriteOutcome::Sent)
            .unwrap_or_else(WriteOutcome::Failed)
    })
    .await
    {
        Ok(outcome) => outcome,
        Err(_) => WriteOutcome::TimedOut,
    }
}

pub(crate) async fn send_binary(
    sink: Arc<Mutex<WsSink>>,
    pcm: Vec<u8>,
    active: Option<Arc<AtomicBool>>,
) -> WriteOutcome {
    send_message(sink, tungstenite::Message::Binary(pcm.into()), active).await
}

pub(crate) async fn send_stream_binary(ws: &mut WsStream, pcm: Vec<u8>) -> WriteOutcome {
    match tokio::time::timeout(
        WRITE_TIMEOUT,
        ws.send(tungstenite::Message::Binary(pcm.into())),
    )
    .await
    {
        Ok(Ok(())) => WriteOutcome::Sent,
        Ok(Err(error)) => WriteOutcome::Failed(error),
        Err(_) => WriteOutcome::TimedOut,
    }
}

pub(crate) async fn send_text(
    sink: Arc<Mutex<WsSink>>,
    text: String,
    active: Option<Arc<AtomicBool>>,
) -> WriteOutcome {
    send_message(sink, tungstenite::Message::Text(text.into()), active).await
}

pub(crate) async fn send_stream_text(ws: &mut WsStream, text: String) -> WriteOutcome {
    match tokio::time::timeout(
        WRITE_TIMEOUT,
        ws.send(tungstenite::Message::Text(text.into())),
    )
    .await
    {
        Ok(Ok(())) => WriteOutcome::Sent,
        Ok(Err(error)) => WriteOutcome::Failed(error),
        Err(_) => WriteOutcome::TimedOut,
    }
}

pub(crate) async fn send_ping(
    sink: Arc<Mutex<WsSink>>,
    active: Option<Arc<AtomicBool>>,
) -> WriteOutcome {
    send_message(sink, tungstenite::Message::Ping(Vec::new().into()), active).await
}

#[derive(Debug)]
pub(crate) enum KeepAliveError {
    Write(String),
    TimedOut,
}

#[derive(Clone)]
pub(crate) enum KeepAliveFrame {
    Json(String),
    Ping,
}

pub(crate) fn spawn_keepalive_task(
    sink: Arc<Mutex<WsSink>>,
    active: Arc<AtomicBool>,
    last_audio_at: Arc<Mutex<Instant>>,
    start_gate: Option<Arc<TaskStartGate>>,
    frame: KeepAliveFrame,
    on_error: Arc<dyn Fn(KeepAliveError) + Send + Sync>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        if let Some(start_gate) = start_gate {
            start_gate.wait().await;
        }
        let mut interval = tokio::time::interval(KEEPALIVE_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        interval.tick().await;
        loop {
            interval.tick().await;
            if !active.load(Ordering::SeqCst) {
                break;
            }
            if last_audio_at.lock().await.elapsed() < KEEPALIVE_INTERVAL {
                continue;
            }
            let outcome = match &frame {
                KeepAliveFrame::Json(text) => {
                    send_text(sink.clone(), text.clone(), Some(active.clone())).await
                }
                KeepAliveFrame::Ping => send_ping(sink.clone(), Some(active.clone())).await,
            };
            match outcome {
                WriteOutcome::Sent => {}
                WriteOutcome::Skipped => break,
                WriteOutcome::Failed(error) => {
                    on_error(KeepAliveError::Write(error.to_string()));
                    break;
                }
                WriteOutcome::TimedOut => {
                    on_error(KeepAliveError::TimedOut);
                    break;
                }
            }
        }
    })
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CloseOutcome {
    Closed,
    Failed(String),
    TimedOut,
}

pub(crate) async fn close_stream(ws: &mut WsStream) -> CloseOutcome {
    match tokio::time::timeout(CLOSE_TIMEOUT, ws.close(None)).await {
        Ok(Ok(())) => CloseOutcome::Closed,
        Ok(Err(error)) => CloseOutcome::Failed(error.to_string()),
        Err(_) => CloseOutcome::TimedOut,
    }
}

pub(crate) async fn close_socket(sink: Arc<Mutex<WsSink>>) -> CloseOutcome {
    match tokio::time::timeout(CLOSE_TIMEOUT, async {
        let mut sink = sink.lock().await;
        sink.close().await
    })
    .await
    {
        Ok(Ok(())) => CloseOutcome::Closed,
        Ok(Err(error)) => CloseOutcome::Failed(error.to_string()),
        Err(_) => CloseOutcome::TimedOut,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TaskRetirement {
    Completed,
    Cancelled,
    Failed(String),
    TimedOut,
}

pub(crate) async fn retire_task(task: &mut JoinHandle<()>, abort: bool) -> TaskRetirement {
    if abort {
        task.abort();
    }
    match tokio::time::timeout(TASK_RETIRE_TIMEOUT, task).await {
        Ok(Ok(())) => TaskRetirement::Completed,
        Ok(Err(error)) if error.is_cancelled() => TaskRetirement::Cancelled,
        Ok(Err(error)) => TaskRetirement::Failed(error.to_string()),
        Err(_) => TaskRetirement::TimedOut,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_encoding_matches_the_live_provider_contract() {
        assert_eq!(encode_query_value("a&b=c/é"), "a%26b%3Dc%2F%C3%A9");
    }

    #[test]
    fn http_status_mapping_uses_explicit_provider_codes() {
        let unauthorized = connect_failure_error(
            "deepgram/flux",
            "Deepgram Flux",
            ConnectFailure::Http {
                status: 401,
                body: Vec::new(),
            },
        );
        assert_eq!(
            crate::error_protocol::decode(&unauthorized).map(|(code, _)| code),
            Some("provider_bad_key")
        );

        let forbidden = connect_failure_error(
            "deepgram/flux",
            "Deepgram Flux",
            ConnectFailure::Http {
                status: 403,
                body: Vec::new(),
            },
        );
        assert_eq!(
            crate::error_protocol::decode(&forbidden).map(|(code, _)| code),
            Some("provider_forbidden")
        );

        let other = connect_failure_error(
            "deepgram/flux",
            "Deepgram Flux",
            ConnectFailure::Http {
                status: 500,
                body: Vec::new(),
            },
        );
        assert_eq!(
            crate::error_protocol::decode(&other).map(|(code, _)| code),
            Some("provider_unreachable")
        );
    }

    #[test]
    fn malformed_authorization_is_reported_as_a_bad_key() {
        let error = build_request(
            "wss://api.deepgram.com/v1/listen",
            "invalid\nkey",
            "deepgram/asr",
        )
        .unwrap_err();
        assert_eq!(
            crate::error_protocol::decode(&error).map(|(code, _)| code),
            Some("provider_bad_key")
        );
    }

    #[test]
    fn pcm_validation_covers_exact_limit_and_odd_decoded_length() {
        let exact = vec![0u8; pcm_stream::MAX_LIVE_SEND_PCM_BYTES];
        let exact_b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &exact);
        assert_eq!(
            decode_live_pcm(
                "deepgram/flux",
                &exact_b64,
                "Deepgram Flux",
                "Deepgram Flux audio"
            )
            .unwrap()
            .len(),
            pcm_stream::MAX_LIVE_SEND_PCM_BYTES
        );

        let odd_b64 =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [1u8, 2, 3]);
        let error = decode_live_pcm(
            "deepgram/flux",
            &odd_b64,
            "Deepgram Flux",
            "Deepgram Flux audio",
        )
        .unwrap_err();
        assert_eq!(
            crate::error_protocol::decode(&error).map(|(code, _)| code),
            Some("connect_failed")
        );
        assert!(error.contains("even number of bytes"));

        let oversized = "A".repeat(pcm_stream::MAX_LIVE_SEND_BASE64_BYTES + 1);
        assert!(
            decode_live_pcm(
                "deepgram/flux",
                &oversized,
                "Deepgram Flux",
                "Deepgram Flux audio",
            )
            .is_err()
        );
    }

    #[tokio::test]
    async fn aborted_task_is_retired_as_cancelled() {
        let mut task = tokio::spawn(async {
            std::future::pending::<()>().await;
        });
        assert_eq!(
            retire_task(&mut task, true).await,
            TaskRetirement::Cancelled
        );
    }
}
