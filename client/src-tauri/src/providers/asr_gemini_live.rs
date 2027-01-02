use super::asr_gemini::{SCOPE, TEST_SCOPE, normalize_hotwords, resolve_language};
use super::diag;
use super::pcm_stream;
use super::types::{AsrProviderConfig, TestResult};
use crate::error_protocol::ErrorCode;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::{Mutex, Notify};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite;
use tungstenite::client::IntoClientRequest;

const LIVE_DEFAULT_MODEL: &str = "gemini-transcribe-live-1";
const LIVE_WS_BASE: &str = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const LIVE_MAX_AUDIO_BYTES: usize = 19_200_000;
const LIVE_PCM_MIME_TYPE: &str = "audio/pcm;rate=16000";
const LIVE_SESSION_LIMIT_SECONDS: usize =
    LIVE_MAX_AUDIO_BYTES / (pcm_stream::SAMPLE_RATE as usize * 2);
const LIVE_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const LIVE_SETUP_TIMEOUT: Duration = Duration::from_secs(15);
const LIVE_WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const LIVE_STARTUP_CHECK_TIMEOUT: Duration = Duration::from_millis(100);
const LIVE_CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
const LIVE_TASK_RETIRE_TIMEOUT: Duration = Duration::from_secs(5);
const LIVE_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

type LiveWsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
type LiveWsSink = SplitSink<LiveWsStream, tungstenite::Message>;

fn resolve_live_model(config: &AsrProviderConfig) -> String {
    config
        .extra
        .get("model")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .unwrap_or(LIVE_DEFAULT_MODEL)
        .to_string()
}

fn live_model_resource(model: &str) -> String {
    if model.starts_with("models/") {
        model.to_string()
    } else {
        format!("models/{}", model)
    }
}

fn build_live_setup(config: &AsrProviderConfig, hotwords: &[String]) -> serde_json::Value {
    let mut input_audio_transcription = serde_json::Map::new();
    input_audio_transcription.insert("mode".to_string(), serde_json::json!("VERBATIM"));
    if let Some(language) = resolve_language(config) {
        input_audio_transcription
            .insert("languageCodes".to_string(), serde_json::json!([language]));
    }
    let vocabulary = normalize_hotwords(hotwords);
    if !vocabulary.is_empty() {
        input_audio_transcription.insert(
            "customVocabulary".to_string(),
            serde_json::json!(vocabulary),
        );
    }

    let setup = serde_json::json!({
        "model": live_model_resource(&resolve_live_model(config)),
        "generationConfig": { "responseModalities": ["TEXT"] },
        "inputAudioTranscription": input_audio_transcription,
        "realtimeInputConfig": {
            "automaticActivityDetection": { "disabled": true }
        },
    });
    serde_json::json!({ "setup": setup })
}

fn live_activity_start_payload() -> serde_json::Value {
    serde_json::json!({ "realtimeInput": { "activityStart": {} } })
}

fn live_activity_end_payload() -> serde_json::Value {
    serde_json::json!({ "realtimeInput": { "activityEnd": {} } })
}

fn live_request_url_at(base_url: &str, api_key: &str) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(base_url)
        .map_err(|_| "Could not build the Gemini Live WebSocket URL".to_string())?;
    url.query_pairs_mut().append_pair("key", api_key.trim());
    Ok(url)
}

fn build_live_request_at(
    base_url: &str,
    api_key: &str,
) -> Result<tungstenite::http::Request<()>, String> {
    let url = live_request_url_at(base_url, api_key)?;
    url.as_str()
        .into_client_request()
        .map_err(|_| "Could not build the Gemini Live WebSocket request".to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LiveErrorCategory {
    ApiKey,
    Permission,
    Model,
    Quota,
    Request,
    Unavailable,
    Generic,
}

fn live_error_message(category: LiveErrorCategory) -> String {
    match category {
        LiveErrorCategory::ApiKey => "Gemini Live rejected the API key".to_string(),
        LiveErrorCategory::Permission => "Gemini Live denied permission".to_string(),
        LiveErrorCategory::Model => "Gemini Live model error".to_string(),
        LiveErrorCategory::Quota => "Gemini Live quota exceeded".to_string(),
        LiveErrorCategory::Request => "Gemini Live request was rejected".to_string(),
        LiveErrorCategory::Unavailable => "Gemini Live service unavailable".to_string(),
        LiveErrorCategory::Generic => "Gemini Live server error".to_string(),
    }
}

/// The explicit code for an in-band server error. Every Gemini Live socket failure has an
/// explicit code, so a key revoked mid-session is not reported as a connection failure.
fn live_error_code(category: LiveErrorCategory) -> ErrorCode {
    match category {
        LiveErrorCategory::ApiKey => ErrorCode::ProviderBadKey,
        LiveErrorCategory::Permission => ErrorCode::ProviderForbidden,
        LiveErrorCategory::Model => ErrorCode::ProviderNoModel,
        LiveErrorCategory::Quota => ErrorCode::ProviderRateLimit,
        LiveErrorCategory::Request
        | LiveErrorCategory::Unavailable
        | LiveErrorCategory::Generic => ErrorCode::ConnectFailed,
    }
}

/// The explicit code for a finish failure. Server errors keep their category, a dropped
/// connection is unreachable, a timeout stays a timeout, and closes, malformed data and unmet
/// protocol expectations are failed connections.
fn live_finish_error_code(error: &LiveFinishError) -> ErrorCode {
    match error {
        LiveFinishError::Failure(LiveFailure::Server(category)) => live_error_code(*category),
        LiveFinishError::Failure(LiveFailure::Transport(_)) => ErrorCode::ProviderUnreachable,
        LiveFinishError::Failure(LiveFailure::Closed | LiveFailure::Malformed)
        | LiveFinishError::UnconfirmedInterim
        | LiveFinishError::NoTranscript => ErrorCode::ConnectFailed,
        LiveFinishError::Timeout => ErrorCode::ProviderTimeout,
    }
}

fn classify_live_status(status: u16) -> LiveErrorCategory {
    match status {
        401 => LiveErrorCategory::ApiKey,
        403 => LiveErrorCategory::Permission,
        404 => LiveErrorCategory::Model,
        429 => LiveErrorCategory::Quota,
        400..=499 => LiveErrorCategory::Request,
        500..=599 => LiveErrorCategory::Unavailable,
        _ => LiveErrorCategory::Generic,
    }
}

fn classify_live_server_error(error: &serde_json::Value) -> LiveErrorCategory {
    let code = error
        .get("code")
        .and_then(serde_json::Value::as_u64)
        .map(|code| code as u16);
    let status = error
        .get("status")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    if let Some(code) = code {
        if code != 0 {
            return classify_live_status(code);
        }
    }
    match status {
        "UNAUTHENTICATED" => LiveErrorCategory::ApiKey,
        "PERMISSION_DENIED" => LiveErrorCategory::Permission,
        "NOT_FOUND" => LiveErrorCategory::Model,
        "RESOURCE_EXHAUSTED" => LiveErrorCategory::Quota,
        "INVALID_ARGUMENT" | "FAILED_PRECONDITION" => LiveErrorCategory::Request,
        "UNAVAILABLE" | "DEADLINE_EXCEEDED" => LiveErrorCategory::Unavailable,
        _ => LiveErrorCategory::Generic,
    }
}

#[derive(Debug, PartialEq, Eq)]
enum LiveMessage {
    SetupComplete,
    Content {
        interim: Option<String>,
        final_text: Option<String>,
        turn_complete: bool,
        generation_complete: bool,
    },
    Error(LiveErrorCategory),
    Ignored,
    Malformed,
}

fn parse_live_message(raw: &str) -> LiveMessage {
    let Ok(data) = serde_json::from_str::<serde_json::Value>(raw) else {
        return LiveMessage::Malformed;
    };
    if data.get("setupComplete").is_some() {
        return LiveMessage::SetupComplete;
    }
    if let Some(error) = data.get("error") {
        return LiveMessage::Error(classify_live_server_error(error));
    }

    let Some(content) = data.get("serverContent") else {
        return LiveMessage::Ignored;
    };
    let Some(content) = content.as_object() else {
        return LiveMessage::Malformed;
    };
    let mut recognized = false;
    let interim = match content.get("interimInputTranscription") {
        Some(value) => {
            recognized = true;
            let Some(text) = value.get("text").and_then(serde_json::Value::as_str) else {
                return LiveMessage::Malformed;
            };
            Some(text.to_string())
        }
        None => None,
    };
    let final_text = match content.get("inputTranscription") {
        Some(value) => {
            recognized = true;
            let Some(text) = value.get("text").and_then(serde_json::Value::as_str) else {
                return LiveMessage::Malformed;
            };
            Some(text.to_string())
        }
        None => None,
    };
    let turn_complete = match content.get("turnComplete") {
        Some(value) => {
            recognized = true;
            let Some(turn_complete) = value.as_bool() else {
                return LiveMessage::Malformed;
            };
            turn_complete
        }
        None => false,
    };
    let generation_complete = match content.get("generationComplete") {
        Some(value) => {
            recognized = true;
            let Some(generation_complete) = value.as_bool() else {
                return LiveMessage::Malformed;
            };
            generation_complete
        }
        None => false,
    };
    if !recognized {
        LiveMessage::Ignored
    } else {
        LiveMessage::Content {
            interim,
            final_text,
            turn_complete,
            generation_complete,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum LiveFailure {
    Server(LiveErrorCategory),
    Transport(LiveErrorCategory),
    Closed,
    Malformed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum LiveFinishError {
    Failure(LiveFailure),
    UnconfirmedInterim,
    NoTranscript,
    Timeout,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct LiveFinishPolicy {
    completion_timeout: Duration,
    quiet_window: Duration,
    hard_cap: Duration,
}

impl LiveFinishPolicy {
    fn default() -> Self {
        Self {
            completion_timeout: Duration::from_secs(10),
            quiet_window: Duration::from_millis(500),
            hard_cap: Duration::from_secs(2),
        }
    }
}

async fn wait_for_live_finish(
    state: Arc<Mutex<LiveState>>,
    notify: Arc<Notify>,
    audio_bytes: usize,
    outer_deadline: Instant,
    policy: LiveFinishPolicy,
) -> Result<String, LiveFinishError> {
    let completion_deadline = {
        let state = state.lock().await;
        state
            .end_sent_at
            .unwrap_or_else(Instant::now)
            .checked_add(policy.completion_timeout)
            .unwrap_or(outer_deadline)
            .min(outer_deadline)
    };

    loop {
        let notified = notify.notified();
        let now = Instant::now();
        let decision = {
            let state = state.lock().await;
            if let Some(failure) = &state.failure {
                Err(LiveFinishError::Failure(failure.clone()))
            } else if audio_bytes == 0 {
                Ok(Some(String::new()))
            } else if now >= outer_deadline {
                Err(LiveFinishError::Timeout)
            } else if state.reader_closed_clean
                && state.confirmed
                && !state.committed.trim().is_empty()
                && state.interim.trim().is_empty()
            {
                Ok(Some(state.committed.clone()))
            } else if state.first_marker_at.is_none() {
                if now >= completion_deadline {
                    Err(LiveFinishError::Timeout)
                } else {
                    Ok(None)
                }
            } else {
                let first_marker_at = state.first_marker_at.expect("marker checked above");
                let quiet_base = state
                    .last_transcription_at
                    .map_or(first_marker_at, |last| last.max(first_marker_at));
                let quiet_deadline = quiet_base + policy.quiet_window;
                let hard_deadline = first_marker_at + policy.hard_cap;
                if quiet_deadline <= hard_deadline && now >= quiet_deadline {
                    if state.interim.trim().is_empty() {
                        if state.committed.trim().is_empty() {
                            Err(LiveFinishError::NoTranscript)
                        } else {
                            Ok(Some(state.committed.clone()))
                        }
                    } else if now >= hard_deadline {
                        Err(LiveFinishError::UnconfirmedInterim)
                    } else {
                        Ok(None)
                    }
                } else if now >= hard_deadline {
                    if state.interim.trim().is_empty() {
                        Err(LiveFinishError::Timeout)
                    } else {
                        Err(LiveFinishError::UnconfirmedInterim)
                    }
                } else {
                    Ok(None)
                }
            }
        };
        match decision {
            Err(error) => return Err(error),
            Ok(Some(text)) => return Ok(text),
            Ok(None) => {}
        }

        let now = Instant::now();
        let next_deadline = {
            let state = state.lock().await;
            if state.first_marker_at.is_none() {
                completion_deadline
            } else {
                let first_marker_at = state.first_marker_at.expect("marker checked above");
                let quiet_base = state
                    .last_transcription_at
                    .map_or(first_marker_at, |last| last.max(first_marker_at));
                (quiet_base + policy.quiet_window)
                    .min(first_marker_at + policy.hard_cap)
                    .min(outer_deadline)
            }
        };
        let wait_for = next_deadline.saturating_duration_since(now);
        if wait_for.is_zero() {
            continue;
        }
        tokio::select! {
            _ = notified => {},
            _ = tokio::time::sleep(wait_for) => {},
        }
    }
}

struct LiveState {
    committed: String,
    interim: String,
    separator: String,
    ending: bool,
    end_signal_sent: bool,
    completion_marker_during_end: Option<Instant>,
    confirmed: bool,
    first_marker_at: Option<Instant>,
    last_transcription_at: Option<Instant>,
    end_sent_at: Option<Instant>,
    reader_closed_during_end: bool,
    reader_closed_clean: bool,
    failure: Option<LiveFailure>,
}

impl LiveState {
    fn new(separator: &str) -> Self {
        Self {
            committed: String::new(),
            interim: String::new(),
            separator: separator.to_string(),
            ending: false,
            end_signal_sent: false,
            completion_marker_during_end: None,
            confirmed: false,
            first_marker_at: None,
            last_transcription_at: None,
            end_sent_at: None,
            reader_closed_during_end: false,
            reader_closed_clean: false,
            failure: None,
        }
    }

    fn display(&self) -> String {
        if self.interim.is_empty() {
            self.committed.clone()
        } else if self.committed.is_empty() {
            self.interim.clone()
        } else {
            format!("{}{}{}", self.committed, self.separator, self.interim)
        }
    }

    fn mark_ending(&mut self) {
        self.ending = true;
        self.end_signal_sent = false;
        self.completion_marker_during_end = None;
    }

    fn mark_end_sent(&mut self) {
        self.ending = false;
        self.end_signal_sent = true;
        self.end_sent_at = Some(Instant::now());
        if let Some(marker_at) = self.completion_marker_during_end.take() {
            self.confirmed = true;
            self.first_marker_at.get_or_insert(marker_at);
        }
        if self.reader_closed_during_end {
            self.resolve_reader_closed();
        }
    }

    fn apply_message(&mut self, message: LiveMessage) -> Option<String> {
        match message {
            LiveMessage::SetupComplete | LiveMessage::Ignored => None,
            LiveMessage::Content {
                interim,
                final_text,
                turn_complete,
                generation_complete,
            } => {
                let transcribed_at = Instant::now();
                if interim.is_some() || final_text.is_some() {
                    self.last_transcription_at = Some(transcribed_at);
                }
                if let Some(final_text) = final_text {
                    self.interim.clear();
                    let final_text = final_text.trim();
                    if !final_text.is_empty() {
                        if !self.committed.is_empty() {
                            self.committed.push_str(&self.separator);
                        }
                        self.committed.push_str(final_text);
                    }
                }
                if let Some(interim) = interim {
                    self.interim = interim;
                }
                if turn_complete || generation_complete {
                    if self.end_signal_sent {
                        self.confirmed = true;
                        self.first_marker_at.get_or_insert(transcribed_at);
                    } else if self.ending {
                        self.completion_marker_during_end
                            .get_or_insert(transcribed_at);
                    }
                }
                Some(self.display())
            }
            LiveMessage::Error(category) => {
                self.failure = Some(LiveFailure::Server(category));
                None
            }
            LiveMessage::Malformed => {
                self.failure = Some(LiveFailure::Malformed);
                None
            }
        }
    }

    fn mark_reader_closed(&mut self) {
        if self.ending {
            self.reader_closed_during_end = true;
            return;
        }
        self.resolve_reader_closed();
    }

    fn resolve_reader_closed(&mut self) {
        if self.confirmed && !self.committed.trim().is_empty() && self.interim.trim().is_empty() {
            self.reader_closed_clean = true;
        } else if self.failure.is_none() {
            self.failure = Some(LiveFailure::Closed);
        }
    }

    fn mark_reader_failure(&mut self, failure: LiveFailure) {
        if self.failure.is_none() {
            self.failure = Some(failure);
        }
    }
}

fn record_live_end_signal_result(
    state: &mut LiveState,
    result: Result<(), LiveCodedFailure>,
) -> Result<(), LiveCodedFailure> {
    if result.is_ok() {
        state.mark_end_sent();
    }
    result
}

async fn apply_live_end_write_result(
    state: &Arc<Mutex<LiveState>>,
    result: Result<(), LiveCodedFailure>,
) -> Result<(), LiveCodedFailure> {
    let result = {
        let mut state = state.lock().await;
        record_live_end_signal_result(&mut state, result)
    };
    match result {
        Ok(()) => Ok(()),
        Err(error) => {
            let mut state = state.lock().await;
            Err(live_end_write_failure(&mut state, error))
        }
    }
}

fn live_end_write_failure(
    state: &mut LiveState,
    write_error: LiveCodedFailure,
) -> LiveCodedFailure {
    if let Some(failure) = &state.failure {
        return LiveCodedFailure::from_finish(LiveFinishError::Failure(failure.clone()));
    }
    state.failure = Some(LiveFailure::Transport(LiveErrorCategory::Unavailable));
    write_error
}

fn log_live_cleanup_failure(error: &str) {
    diag::log(SCOPE, "cleanup_failed", error);
}

fn validate_live_sample_rate(sample_rate: u32) -> Result<(), String> {
    if sample_rate == pcm_stream::SAMPLE_RATE {
        Ok(())
    } else {
        Err("Gemini Live requires 16 kHz audio".to_string())
    }
}

fn validate_live_session_audio_length(
    sent_pcm_bytes: usize,
    incoming_pcm_bytes: usize,
) -> Result<(), String> {
    if sent_pcm_bytes <= LIVE_MAX_AUDIO_BYTES
        && incoming_pcm_bytes <= LIVE_MAX_AUDIO_BYTES - sent_pcm_bytes
    {
        Ok(())
    } else {
        Err(format!(
            "Gemini Live audio cannot exceed {} seconds",
            LIVE_SESSION_LIMIT_SECONDS
        ))
    }
}

fn validate_live_api_key(api_key: &str) -> Result<(), String> {
    if api_key.trim().is_empty() {
        Err(super::connection::missing_key_message(
            "Gemini Live transcription",
        ))
    } else {
        Ok(())
    }
}

fn build_live_audio_messages(pcm: &[u8]) -> Vec<serde_json::Value> {
    use base64::Engine;

    pcm.chunks(pcm_stream::FRAME_BYTES)
        .map(|frame| {
            serde_json::json!({
                "realtimeInput": {
                    "audio": {
                        "data": base64::engine::general_purpose::STANDARD.encode(frame),
                        "mimeType": LIVE_PCM_MIME_TYPE
                    }
                }
            })
        })
        .collect()
}

fn live_separator_for_language(language: Option<&str>) -> &'static str {
    let Some(language) = language else {
        return " ";
    };
    let base = language
        .split(['-', '_'])
        .next()
        .unwrap_or(language)
        .to_ascii_lowercase();
    if matches!(base.as_str(), "zh" | "ja" | "cmn") {
        ""
    } else {
        " "
    }
}

struct LiveSession {
    sink: Arc<Mutex<LiveWsSink>>,
    state: Arc<Mutex<LiveState>>,
    active: Arc<AtomicBool>,
    sent_pcm_bytes: usize,
    notify: Arc<Notify>,
    reader: Option<JoinHandle<()>>,
}

struct LiveReaderGuard(Option<JoinHandle<()>>);

impl LiveReaderGuard {
    fn new(reader: JoinHandle<()>) -> Self {
        Self(Some(reader))
    }

    fn from_option(reader: Option<JoinHandle<()>>) -> Self {
        Self(reader)
    }

    fn take(&mut self) -> Option<JoinHandle<()>> {
        self.0.take()
    }
}

impl Drop for LiveReaderGuard {
    fn drop(&mut self) {
        if let Some(reader) = self.0.take() {
            reader.abort();
        }
    }
}

static LIVE_LIFECYCLE: once_cell::sync::Lazy<Mutex<()>> =
    once_cell::sync::Lazy::new(|| Mutex::new(()));
static LIVE_SESSION: once_cell::sync::Lazy<Mutex<Option<LiveSession>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(None));

async fn connect_live_socket_at(base_url: &str, api_key: &str) -> Result<LiveWsStream, String> {
    let request = build_live_request_at(base_url, api_key).map_err(|message| {
        diag::fail_code(SCOPE, "build_request", ErrorCode::ConnectFailed, message)
    })?;
    tokio_tungstenite::connect_async(request)
        .await
        .map(|(stream, _)| stream)
        .map_err(|error| {
            if let tungstenite::Error::Http(response) = &error {
                let status = response.status().as_u16();
                return diag::fail_http(
                    SCOPE,
                    "connect",
                    status,
                    live_error_message(classify_live_status(status)),
                );
            }
            diag::fail_code(
                SCOPE,
                "connect",
                diag::websocket_code(&error),
                live_error_message(LiveErrorCategory::Unavailable),
            )
        })
}

async fn connect_live_socket(api_key: &str) -> Result<LiveWsStream, String> {
    connect_live_socket_at(LIVE_WS_BASE, api_key).await
}

fn message_text(message: tungstenite::Message) -> Result<Option<String>, LiveFailure> {
    match message {
        tungstenite::Message::Text(text) => Ok(Some(text.to_string())),
        tungstenite::Message::Binary(bytes) => String::from_utf8(bytes.to_vec())
            .map(Some)
            .map_err(|_| LiveFailure::Malformed),
        tungstenite::Message::Close(_) => Err(LiveFailure::Closed),
        tungstenite::Message::Ping(_) | tungstenite::Message::Pong(_) => Ok(None),
        tungstenite::Message::Frame(_) => Ok(None),
    }
}

async fn configure_live_socket(
    ws: &mut LiveWsStream,
    config: &AsrProviderConfig,
    hotwords: &[String],
) -> Result<(), String> {
    let setup_body = build_live_setup(config, hotwords);
    let setup = serde_json::to_string(&setup_body).map_err(|_| {
        diag::fail_code(
            SCOPE,
            "setup",
            ErrorCode::ConnectFailed,
            "Could not encode the Gemini Live setup message".to_string(),
        )
    })?;
    tokio::time::timeout(
        LIVE_WRITE_TIMEOUT,
        ws.send(tungstenite::Message::Text(setup.into())),
    )
    .await
    .map_err(|_| {
        diag::fail_code(
            SCOPE,
            "setup",
            ErrorCode::ProviderTimeout,
            "Timed out sending the Gemini Live setup message".to_string(),
        )
    })?
    .map_err(|error| {
        diag::fail_code(
            SCOPE,
            "setup",
            diag::websocket_code(&error),
            "Failed to send the Gemini Live setup message".to_string(),
        )
    })?;

    while let Some(message) = ws.next().await {
        let message = message.map_err(|error| {
            diag::fail_code(
                SCOPE,
                "setup",
                diag::websocket_code(&error),
                "Gemini Live failed while waiting for setup confirmation".to_string(),
            )
        })?;
        let Some(raw) = message_text(message).map_err(|failure| {
            diag::fail_code(
                SCOPE,
                "setup",
                ErrorCode::ConnectFailed,
                match failure {
                    LiveFailure::Closed => {
                        "Gemini Live closed before setup confirmation".to_string()
                    }
                    LiveFailure::Malformed => {
                        "Gemini Live returned malformed setup data".to_string()
                    }
                    LiveFailure::Server(_) | LiveFailure::Transport(_) => {
                        "Gemini Live failed while waiting for setup confirmation".to_string()
                    }
                },
            )
        })?
        else {
            continue;
        };
        match parse_live_message(&raw) {
            LiveMessage::SetupComplete => return Ok(()),
            LiveMessage::Error(category) => {
                return Err(diag::fail_code(
                    SCOPE,
                    "setup",
                    live_error_code(category),
                    live_error_message(category),
                ));
            }
            LiveMessage::Malformed => {
                return Err(diag::fail_code(
                    SCOPE,
                    "setup",
                    ErrorCode::ConnectFailed,
                    "Gemini Live returned malformed setup data".to_string(),
                ));
            }
            LiveMessage::Content { .. } | LiveMessage::Ignored => {}
        }
    }
    Err(diag::fail_code(
        SCOPE,
        "setup",
        ErrorCode::ConnectFailed,
        "Gemini Live closed before setup confirmation".to_string(),
    ))
}

/// A user-facing failure paired with an explicit code, so a path that already knows the category
/// wraps it exactly once through `diag::fail_code` and the text classifier never re-decides.
#[derive(Debug, PartialEq)]
struct LiveCodedFailure {
    code: ErrorCode,
    message: String,
}

impl LiveCodedFailure {
    fn new(code: ErrorCode, message: String) -> Self {
        Self { code, message }
    }

    fn from_finish(error: LiveFinishError) -> Self {
        Self::new(
            live_finish_error_code(&error),
            live_finish_error_message(error),
        )
    }

    fn into_envelope(self, scope: &str, stage: &str) -> String {
        diag::fail_code(scope, stage, self.code, self.message)
    }
}

async fn send_live_payload(
    sink: &Arc<Mutex<LiveWsSink>>,
    payload: serde_json::Value,
    stage: &str,
) -> Result<(), LiveCodedFailure> {
    let payload = serde_json::to_string(&payload).map_err(|_| {
        LiveCodedFailure::new(
            ErrorCode::ConnectFailed,
            format!("Could not encode the Gemini Live {} message", stage),
        )
    })?;
    tokio::time::timeout(LIVE_WRITE_TIMEOUT, async {
        let mut sink = sink.lock().await;
        sink.send(tungstenite::Message::Text(payload.into()))
            .await
            .map_err(|error| {
                LiveCodedFailure::new(
                    diag::websocket_code(&error),
                    format!("Failed to send the Gemini Live {} message", stage),
                )
            })
    })
    .await
    .map_err(|_| {
        LiveCodedFailure::new(
            ErrorCode::ProviderTimeout,
            format!("Timed out sending the Gemini Live {} message", stage),
        )
    })??;
    Ok(())
}

fn remaining_live_time(deadline: Instant) -> Duration {
    deadline.saturating_duration_since(Instant::now())
}

fn notify_live_progress(notify: &Notify) {
    notify.notify_one();
}

async fn run_live_reader(
    mut stream: SplitStream<LiveWsStream>,
    state: Arc<Mutex<LiveState>>,
    app: Option<AppHandle>,
    active: Arc<AtomicBool>,
    notify: Arc<Notify>,
) {
    let mut clean_close = false;
    while let Some(message) = stream.next().await {
        let parsed = match message {
            Ok(message) => match message_text(message) {
                Ok(Some(raw)) => parse_live_message(&raw),
                Ok(None) => continue,
                Err(failure) => {
                    if active.load(Ordering::SeqCst) {
                        if matches!(failure, LiveFailure::Closed) {
                            clean_close = true;
                        } else {
                            state.lock().await.mark_reader_failure(failure);
                        }
                        notify_live_progress(&notify);
                    }
                    break;
                }
            },
            Err(_) => {
                if active.load(Ordering::SeqCst) {
                    state
                        .lock()
                        .await
                        .mark_reader_failure(LiveFailure::Transport(
                            LiveErrorCategory::Unavailable,
                        ));
                    notify_live_progress(&notify);
                }
                break;
            }
        };

        let display = {
            let mut state = state.lock().await;
            state.apply_message(parsed)
        };
        notify_live_progress(&notify);
        if let (Some(app), Some(display)) = (&app, display) {
            if active.load(Ordering::SeqCst) {
                let _ = app.emit(
                    "asr-partial",
                    serde_json::json!({ "text": display, "provider": "gemini_live" }),
                );
            }
        }
        if state.lock().await.failure.is_some() {
            active.store(false, Ordering::SeqCst);
            break;
        }
    }

    if active.swap(false, Ordering::SeqCst) {
        let mut state = state.lock().await;
        if clean_close {
            state.mark_reader_closed();
        } else {
            state.mark_reader_failure(LiveFailure::Closed);
        }
    }
    notify_live_progress(&notify);
}

fn live_finish_error_message(error: LiveFinishError) -> String {
    match error {
        LiveFinishError::UnconfirmedInterim => {
            "Gemini Live ended with an unconfirmed interim transcript; retry the full recording"
                .to_string()
        }
        LiveFinishError::NoTranscript => {
            "Gemini Live returned no transcript; retry with buffered transcription".to_string()
        }
        LiveFinishError::Failure(LiveFailure::Server(category)) => live_error_message(category),
        LiveFinishError::Failure(LiveFailure::Transport(category)) => live_error_message(category),
        LiveFinishError::Failure(LiveFailure::Closed) => {
            "Gemini Live closed before turn completion".to_string()
        }
        LiveFinishError::Failure(LiveFailure::Malformed) => {
            "Gemini Live returned malformed server data".to_string()
        }
        LiveFinishError::Timeout => "Gemini Live transcription timed out".to_string(),
    }
}

fn live_startup_failure(state: &LiveState, active: bool) -> Option<LiveFailure> {
    state
        .failure
        .clone()
        .or_else(|| (!active).then_some(LiveFailure::Closed))
}

/// The outcome of closing the socket during cleanup.
enum LiveCloseOutcome<'a> {
    Closed,
    Failed(&'a tungstenite::Error),
    TimedOut,
}

/// The outcome of retiring the reader task during cleanup.
enum LiveReaderOutcome {
    Stopped,
    Cancelled,
    Failed,
    TimedOut,
}

/// The coded cleanup failure the close phase carries: a timeout keeps its timeout, a wire error
/// keeps the WebSocket kind rule, and a completed close is not a failure.
fn live_close_failure(outcome: LiveCloseOutcome<'_>) -> Option<LiveCodedFailure> {
    match outcome {
        LiveCloseOutcome::Closed => None,
        LiveCloseOutcome::Failed(error) => Some(LiveCodedFailure::new(
            diag::websocket_code(error),
            "Failed to close the Gemini Live connection".to_string(),
        )),
        LiveCloseOutcome::TimedOut => Some(LiveCodedFailure::new(
            ErrorCode::ProviderTimeout,
            "Timed out closing the Gemini Live connection".to_string(),
        )),
    }
}

/// The coded cleanup failure the reader phase carries: stopping the reader is expected (abort
/// cancels it), while a timeout stays a timeout and a crashed task is a failed connection.
fn live_reader_retire_failure(outcome: LiveReaderOutcome) -> Option<LiveCodedFailure> {
    match outcome {
        LiveReaderOutcome::Stopped | LiveReaderOutcome::Cancelled => None,
        LiveReaderOutcome::Failed => Some(LiveCodedFailure::new(
            ErrorCode::ConnectFailed,
            "Gemini Live reader failed during cleanup".to_string(),
        )),
        LiveReaderOutcome::TimedOut => Some(LiveCodedFailure::new(
            ErrorCode::ProviderTimeout,
            "Timed out retiring the Gemini Live reader".to_string(),
        )),
    }
}

async fn retire_live_parts(
    sink: Arc<Mutex<LiveWsSink>>,
    active: Arc<AtomicBool>,
    reader: &mut LiveReaderGuard,
    deadline: Option<Instant>,
) -> Result<(), LiveCodedFailure> {
    active.store(false, Ordering::SeqCst);
    let close_timeout = deadline
        .map(|deadline| std::cmp::min(remaining_live_time(deadline), LIVE_CLOSE_TIMEOUT))
        .unwrap_or(LIVE_CLOSE_TIMEOUT);
    let close_result = tokio::time::timeout(close_timeout, async {
        let mut sink = sink.lock().await;
        sink.close().await
    })
    .await;
    let close_failure = match &close_result {
        Ok(Ok(())) => live_close_failure(LiveCloseOutcome::Closed),
        Ok(Err(error)) => live_close_failure(LiveCloseOutcome::Failed(error)),
        Err(_) => live_close_failure(LiveCloseOutcome::TimedOut),
    };

    let reader_failure = if let Some(reader) = reader.take() {
        reader.abort();
        let reader_timeout = deadline
            .map(|deadline| std::cmp::min(remaining_live_time(deadline), LIVE_TASK_RETIRE_TIMEOUT))
            .unwrap_or(LIVE_TASK_RETIRE_TIMEOUT);
        let outcome = match tokio::time::timeout(reader_timeout, reader).await {
            Ok(Ok(())) => LiveReaderOutcome::Stopped,
            Ok(Err(error)) if error.is_cancelled() => LiveReaderOutcome::Cancelled,
            Ok(Err(_)) => LiveReaderOutcome::Failed,
            Err(_) => LiveReaderOutcome::TimedOut,
        };
        live_reader_retire_failure(outcome)
    } else {
        None
    };
    match close_failure.or(reader_failure) {
        Some(failure) => Err(failure),
        None => Ok(()),
    }
}

async fn retire_live_session() -> Result<(), LiveCodedFailure> {
    let session = LIVE_SESSION.lock().await.take();
    let Some(session) = session else {
        return Ok(());
    };
    let mut reader = LiveReaderGuard::from_option(session.reader);
    retire_live_parts(session.sink, session.active, &mut reader, None).await
}

pub async fn test_connection(config: &AsrProviderConfig) -> TestResult {
    if config.api_key.trim().is_empty() {
        return super::connection::missing_api_key(
            TEST_SCOPE,
            "Gemini Live ASR",
            format!("Model: {}", resolve_live_model(config)),
        );
    }
    let model = resolve_live_model(config);
    let start = Instant::now();
    let result = tokio::time::timeout(super::connection::TEST_TIMEOUT, async {
        let mut ws = connect_live_socket(&config.api_key).await?;
        configure_live_socket(&mut ws, config, &[]).await?;
        tokio::time::timeout(LIVE_CLOSE_TIMEOUT, ws.close(None))
            .await
            .map_err(|_| {
                diag::fail_code(
                    TEST_SCOPE,
                    "close",
                    ErrorCode::ProviderTimeout,
                    "Timed out closing the Gemini Live connection".to_string(),
                )
            })
            .and_then(|result| {
                result.map_err(|_| {
                    diag::fail_code(
                        TEST_SCOPE,
                        "close",
                        ErrorCode::ConnectFailed,
                        "Failed to close the Gemini Live connection".to_string(),
                    )
                })
            })?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|_| {
        diag::fail_code(
            TEST_SCOPE,
            "probe",
            ErrorCode::ProviderTimeout,
            "Timed out connecting to Gemini Live".to_string(),
        )
    })
    .and_then(|result| result);
    let elapsed_ms = start.elapsed().as_millis() as u64;
    match result {
        Ok(()) => super::connection::success_result(elapsed_ms, format!("Model: {}", model)),
        Err(message) => TestResult {
            ok: false,
            message,
            elapsed_ms,
            detail: format!("Model: {}", model),
        },
    }
}

async fn stream_open_core(
    base_url: &str,
    app: Option<AppHandle>,
    config: AsrProviderConfig,
    sample_rate: u32,
    hotwords: Option<Vec<String>>,
) -> Result<(), String> {
    validate_live_sample_rate(sample_rate).map_err(|message| {
        diag::fail_code(SCOPE, "sample_rate", ErrorCode::ConnectFailed, message)
    })?;
    validate_live_api_key(&config.api_key).map_err(|message| {
        diag::fail_code(SCOPE, "credentials", ErrorCode::ProviderBadKey, message)
    })?;

    let _lifecycle = LIVE_LIFECYCLE.lock().await;
    retire_live_session()
        .await
        .map_err(|failure| failure.into_envelope(SCOPE, "cleanup"))?;

    let hotwords = normalize_hotwords(hotwords.as_deref().unwrap_or(&[]));
    let mut ws = tokio::time::timeout(
        LIVE_CONNECT_TIMEOUT,
        connect_live_socket_at(base_url, &config.api_key),
    )
    .await
    .map_err(|_| {
        diag::fail_code(
            SCOPE,
            "connect_timeout",
            ErrorCode::ProviderTimeout,
            "Timed out connecting to Gemini Live".to_string(),
        )
    })??;
    let setup_result = tokio::time::timeout(
        LIVE_SETUP_TIMEOUT,
        configure_live_socket(&mut ws, &config, &hotwords),
    )
    .await;
    match setup_result {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            let _ = tokio::time::timeout(LIVE_CLOSE_TIMEOUT, ws.close(None)).await;
            return Err(error);
        }
        Err(_) => {
            let _ = tokio::time::timeout(LIVE_CLOSE_TIMEOUT, ws.close(None)).await;
            return Err(diag::fail_code(
                SCOPE,
                "setup_timeout",
                ErrorCode::ProviderTimeout,
                "Timed out waiting for Gemini Live setup confirmation".to_string(),
            ));
        }
    }

    let (sink, stream) = ws.split();
    let sink = Arc::new(Mutex::new(sink));
    let state = Arc::new(Mutex::new(LiveState::new(live_separator_for_language(
        resolve_language(&config).as_deref(),
    ))));
    let active = Arc::new(AtomicBool::new(true));
    let notify = Arc::new(Notify::new());
    let reader = tokio::spawn(run_live_reader(
        stream,
        state.clone(),
        app,
        active.clone(),
        notify.clone(),
    ));
    let mut reader = LiveReaderGuard::new(reader);
    let startup_notification = notify.notified();
    if let Err(failure) =
        send_live_payload(&sink, live_activity_start_payload(), "activity start").await
    {
        active.store(false, Ordering::SeqCst);
        let cleanup = retire_live_parts(sink, active, &mut reader, None).await;
        if let Err(error) = cleanup {
            log_live_cleanup_failure(&error.message);
        }
        return Err(failure.into_envelope(SCOPE, "activity_start"));
    }
    let _ = tokio::time::timeout(LIVE_STARTUP_CHECK_TIMEOUT, startup_notification).await;
    let startup_failure = {
        let current = state.lock().await;
        live_startup_failure(&current, active.load(Ordering::SeqCst))
    };
    if let Some(failure) = startup_failure {
        active.store(false, Ordering::SeqCst);
        let cleanup = retire_live_parts(sink, active, &mut reader, None).await;
        if let Err(error) = cleanup {
            log_live_cleanup_failure(&error.message);
        }
        return Err(
            LiveCodedFailure::from_finish(LiveFinishError::Failure(failure))
                .into_envelope(SCOPE, "activity_start"),
        );
    }
    *LIVE_SESSION.lock().await = Some(LiveSession {
        sink,
        state,
        active,
        sent_pcm_bytes: 0,
        notify,
        reader: reader.take(),
    });
    let registered_failure = {
        let current = LIVE_SESSION.lock().await;
        let session = current.as_ref().expect("live session was just stored");
        let state = session.state.lock().await;
        live_startup_failure(&state, session.active.load(Ordering::SeqCst))
    };
    if let Some(failure) = registered_failure {
        let cleanup = retire_live_session().await;
        if let Err(error) = cleanup {
            log_live_cleanup_failure(&error.message);
        }
        return Err(
            LiveCodedFailure::from_finish(LiveFinishError::Failure(failure))
                .into_envelope(SCOPE, "activity_start"),
        );
    }
    diag::log(
        SCOPE,
        "live_open",
        &format!(
            "model={} hotwords={}",
            resolve_live_model(&config),
            hotwords.len()
        ),
    );
    Ok(())
}

async fn stream_send_core(pcm_b64: String) -> Result<(), String> {
    if pcm_b64.len() > pcm_stream::MAX_LIVE_SEND_BASE64_BYTES {
        return Err(diag::fail_code(
            SCOPE,
            "audio_chunk_too_large",
            ErrorCode::ConnectFailed,
            format!(
                "Gemini Live audio chunk exceeds {} PCM bytes",
                pcm_stream::MAX_LIVE_SEND_PCM_BYTES
            ),
        ));
    }
    use base64::Engine;
    let pcm = base64::engine::general_purpose::STANDARD
        .decode(&pcm_b64)
        .map_err(|error| {
            diag::fail_code(
                SCOPE,
                "decode_b64",
                ErrorCode::ConnectFailed,
                format!("Failed to decode Gemini Live audio: {}", error),
            )
        })?;
    if pcm.len() > pcm_stream::MAX_LIVE_SEND_PCM_BYTES {
        return Err(diag::fail_code(
            SCOPE,
            "audio_chunk_too_large",
            ErrorCode::ConnectFailed,
            format!(
                "Gemini Live audio chunk exceeds {} PCM bytes",
                pcm_stream::MAX_LIVE_SEND_PCM_BYTES
            ),
        ));
    }
    if pcm.len() % 2 != 0 {
        return Err(diag::fail_code(
            SCOPE,
            "audio_alignment",
            ErrorCode::ConnectFailed,
            "Gemini Live PCM audio must contain complete 16-bit samples".to_string(),
        ));
    }

    let _lifecycle = LIVE_LIFECYCLE.try_lock().map_err(|_| {
        diag::reject(
            SCOPE,
            "send_busy",
            ErrorCode::ConnectFailed,
            "Another Gemini Live operation is still in progress".to_string(),
        )
    })?;
    let (sink, state, active, sent_pcm_bytes) = {
        let current = LIVE_SESSION.lock().await;
        let session = current.as_ref().ok_or_else(|| {
            diag::reject(
                SCOPE,
                "send_without_session",
                ErrorCode::ConnectFailed,
                "Gemini Live session is not open".to_string(),
            )
        })?;
        (
            session.sink.clone(),
            session.state.clone(),
            session.active.clone(),
            session.sent_pcm_bytes,
        )
    };
    // The latched failure is checked first: the reader clears `active` in the same step that
    // latches a server error, and nothing logged that error yet. Checking `active` first would
    // reject this call as a session that is merely not open, so the real failure would never
    // reach the caller or the FAILED log.
    if let Some(failure) = state.lock().await.failure.clone() {
        return Err(
            LiveCodedFailure::from_finish(LiveFinishError::Failure(failure))
                .into_envelope(SCOPE, "send_without_session"),
        );
    }
    if !active.load(Ordering::SeqCst) {
        return Err(diag::reject(
            SCOPE,
            "send_without_session",
            ErrorCode::ConnectFailed,
            "Gemini Live session is not open".to_string(),
        ));
    }
    validate_live_session_audio_length(sent_pcm_bytes, pcm.len()).map_err(|message| {
        diag::fail_code(SCOPE, "audio_length", ErrorCode::ConnectFailed, message)
    })?;
    for payload in build_live_audio_messages(&pcm) {
        if let Err(failure) = send_live_payload(&sink, payload, "audio").await {
            active.store(false, Ordering::SeqCst);
            state
                .lock()
                .await
                .mark_reader_failure(LiveFailure::Transport(LiveErrorCategory::Unavailable));
            return Err(failure.into_envelope(SCOPE, "send_audio"));
        }
    }
    if let Some(session) = LIVE_SESSION.lock().await.as_mut() {
        session.sent_pcm_bytes += pcm.len();
    }
    Ok(())
}

async fn stream_finish_core(
    outer_deadline: Instant,
    policy: LiveFinishPolicy,
) -> Result<String, String> {
    let _lifecycle = LIVE_LIFECYCLE.lock().await;
    let (sink, state, notify, audio_bytes) = {
        let current = LIVE_SESSION.lock().await;
        let session = current.as_ref().ok_or_else(|| {
            diag::reject(
                SCOPE,
                "finish_without_session",
                ErrorCode::ConnectFailed,
                "Gemini Live session is not open".to_string(),
            )
        })?;
        (
            session.sink.clone(),
            session.state.clone(),
            session.notify.clone(),
            session.sent_pcm_bytes,
        )
    };

    let should_send_end = state.lock().await.failure.is_none();
    let result = if !should_send_end {
        let failure = state
            .lock()
            .await
            .failure
            .clone()
            .expect("failure checked above");
        Err(LiveCodedFailure::from_finish(LiveFinishError::Failure(
            failure,
        )))
    } else {
        state.lock().await.mark_ending();
        let end_result =
            send_live_payload(&sink, live_activity_end_payload(), "activity end").await;
        match apply_live_end_write_result(&state, end_result).await {
            Ok(()) => wait_for_live_finish(state, notify, audio_bytes, outer_deadline, policy)
                .await
                .map_err(LiveCodedFailure::from_finish),
            Err(error) => Err(error),
        }
    };
    let cleanup = retire_live_session().await;
    if let Err(error) = &cleanup {
        log_live_cleanup_failure(&error.message);
    }
    match (result, cleanup) {
        (Ok(text), _) => Ok(text),
        (Err(error), _) => Err(error.into_envelope(SCOPE, "finish")),
    }
}

async fn stream_close_core() -> Result<(), LiveCodedFailure> {
    let _lifecycle = LIVE_LIFECYCLE.lock().await;
    retire_live_session().await
}

#[tauri::command]
pub async fn gemini_stream_open(
    app: AppHandle,
    config: AsrProviderConfig,
    sample_rate: u32,
    hotwords: Option<Vec<String>>,
) -> Result<(), String> {
    stream_open_core(LIVE_WS_BASE, Some(app), config, sample_rate, hotwords).await
}

#[tauri::command]
pub async fn gemini_stream_send(pcm_b64: String) -> Result<(), String> {
    stream_send_core(pcm_b64).await
}

#[tauri::command]
pub async fn gemini_stream_finish() -> Result<String, String> {
    stream_finish_core(
        Instant::now() + LIVE_REQUEST_TIMEOUT,
        LiveFinishPolicy::default(),
    )
    .await
}

#[tauri::command]
pub async fn gemini_stream_close() -> Result<(), String> {
    stream_close_core()
        .await
        .map_err(|failure| failure.into_envelope(SCOPE, "close"))
}

#[cfg(test)]
mod tests {
    use super::super::asr_gemini::{DEFAULT_MODEL, HOTWORD_LIMIT, resolve_model};
    use super::*;

    fn config(api_key: &str, extra: serde_json::Value) -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "gemini_transcribe".to_string(),
            api_key: api_key.to_string(),
            app_id: String::new(),
            extra,
        }
    }

    #[tokio::test]
    async fn live_connection_test_reports_selected_model_when_key_is_missing() {
        let result = test_connection(&live_config(
            "  ",
            serde_json::json!({ "model": "gemini-selected-live-model" }),
        ))
        .await;
        assert!(!result.ok);
        assert!(result.message.contains("API Key"));
        assert!(result.detail.contains("gemini-selected-live-model"));
    }

    fn live_config(api_key: &str, extra: serde_json::Value) -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "gemini_live".to_string(),
            api_key: api_key.to_string(),
            app_id: String::new(),
            extra,
        }
    }

    #[test]
    fn ts_gemini_live_model_matches_rust_default() {
        let source = include_str!("../../../src/lib/asrModels.ts");
        let expected = format!("export const GEMINI_LIVE_MODEL = '{LIVE_DEFAULT_MODEL}'");
        assert!(
            source.lines().any(|line| line == expected.as_str()),
            "asrModels.ts GEMINI_LIVE_MODEL must match Rust LIVE_DEFAULT_MODEL ({LIVE_DEFAULT_MODEL})"
        );
    }

    #[test]
    fn live_model_has_a_distinct_default_and_keeps_custom_override() {
        assert_eq!(
            resolve_model(&config("key", serde_json::json!({}))),
            DEFAULT_MODEL
        );
        assert_eq!(
            resolve_live_model(&live_config("key", serde_json::json!({}))),
            LIVE_DEFAULT_MODEL
        );
        assert_eq!(
            resolve_live_model(&live_config(
                "key",
                serde_json::json!({ "model": "models/custom-live" })
            )),
            "models/custom-live"
        );
    }

    #[test]
    fn live_setup_contains_text_verbatim_language_and_normalized_vocabulary() {
        let mut hotwords = vec![" Alpha ".to_string(), "alpha".to_string()];
        hotwords.extend((0..100).map(|index| format!("term-{index}")));
        let body = build_live_setup(
            &live_config("key", serde_json::json!({ "language": "zh" })),
            &hotwords,
        );

        assert_eq!(body["setup"]["model"], "models/gemini-transcribe-live-1");
        assert_eq!(
            body["setup"]["generationConfig"]["responseModalities"],
            serde_json::json!(["TEXT"])
        );
        assert_eq!(body["setup"]["inputAudioTranscription"]["mode"], "VERBATIM");
        assert_eq!(
            body["setup"]["inputAudioTranscription"]["languageCodes"],
            serde_json::json!(["cmn-Hans-CN"])
        );
        let vocabulary = body["setup"]["inputAudioTranscription"]["customVocabulary"]
            .as_array()
            .unwrap();
        assert_eq!(vocabulary.len(), HOTWORD_LIMIT);
        assert_eq!(vocabulary[0], "Alpha");
        assert_eq!(vocabulary[1], "term-0");
    }

    #[test]
    fn live_setup_omits_auto_language_and_empty_vocabulary() {
        let body = build_live_setup(
            &live_config("key", serde_json::json!({ "language": "auto" })),
            &["  ".to_string()],
        );
        let transcription = &body["setup"]["inputAudioTranscription"];
        assert!(transcription.get("languageCodes").is_none());
        assert!(transcription.get("customVocabulary").is_none());
        assert_eq!(
            body["setup"]["realtimeInputConfig"]["automaticActivityDetection"]["disabled"],
            true
        );
    }

    #[test]
    fn live_setup_uses_the_custom_model_as_a_resource_name() {
        let body = build_live_setup(
            &live_config("key", serde_json::json!({ "model": "custom-live" })),
            &[],
        );
        assert_eq!(body["setup"]["model"], "models/custom-live");
    }

    #[test]
    fn streaming_finish_uses_activity_end_and_not_audio_stream_end() {
        assert_eq!(
            live_activity_start_payload(),
            serde_json::json!({ "realtimeInput": { "activityStart": {} } })
        );
        let end = live_activity_end_payload();
        assert_eq!(
            end,
            serde_json::json!({ "realtimeInput": { "activityEnd": {} } })
        );
        assert!(end["realtimeInput"].get("audioStreamEnd").is_none());
    }

    #[test]
    fn generation_complete_is_a_live_completion_message() {
        assert!(!matches!(
            parse_live_message(r#"{"serverContent":{"generationComplete":true}}"#),
            LiveMessage::Ignored
        ));
    }

    #[test]
    fn live_finish_policy_has_the_approved_defaults() {
        assert_eq!(
            LiveFinishPolicy::default(),
            LiveFinishPolicy {
                completion_timeout: Duration::from_secs(10),
                quiet_window: Duration::from_millis(500),
                hard_cap: Duration::from_secs(2),
            }
        );
    }

    #[test]
    fn live_finish_errors_have_explicit_codes() {
        for (error, expected) in [
            (
                LiveFinishError::Failure(LiveFailure::Server(LiveErrorCategory::ApiKey)),
                ErrorCode::ProviderBadKey,
            ),
            (
                LiveFinishError::Failure(LiveFailure::Server(LiveErrorCategory::Permission)),
                ErrorCode::ProviderForbidden,
            ),
            (
                LiveFinishError::Failure(LiveFailure::Server(LiveErrorCategory::Model)),
                ErrorCode::ProviderNoModel,
            ),
            (
                LiveFinishError::Failure(LiveFailure::Server(LiveErrorCategory::Quota)),
                ErrorCode::ProviderRateLimit,
            ),
            (
                LiveFinishError::Failure(LiveFailure::Server(LiveErrorCategory::Request)),
                ErrorCode::ConnectFailed,
            ),
            (
                LiveFinishError::Failure(LiveFailure::Server(LiveErrorCategory::Unavailable)),
                ErrorCode::ConnectFailed,
            ),
            (
                LiveFinishError::Failure(LiveFailure::Server(LiveErrorCategory::Generic)),
                ErrorCode::ConnectFailed,
            ),
            (
                LiveFinishError::Failure(LiveFailure::Transport(LiveErrorCategory::Unavailable)),
                ErrorCode::ProviderUnreachable,
            ),
            (
                LiveFinishError::Failure(LiveFailure::Closed),
                ErrorCode::ConnectFailed,
            ),
            (
                LiveFinishError::Failure(LiveFailure::Malformed),
                ErrorCode::ConnectFailed,
            ),
            (
                LiveFinishError::UnconfirmedInterim,
                ErrorCode::ConnectFailed,
            ),
            (LiveFinishError::NoTranscript, ErrorCode::ConnectFailed),
            (LiveFinishError::Timeout, ErrorCode::ProviderTimeout),
        ] {
            assert_eq!(live_finish_error_code(&error), expected, "{error:?}");
        }
    }

    #[tokio::test]
    async fn live_finish_waiter_returns_empty_without_submitted_audio() {
        let state = Arc::new(Mutex::new(LiveState::new(" ")));
        let notify = Arc::new(Notify::new());
        let result = wait_for_live_finish(
            state,
            notify,
            0,
            Instant::now() + Duration::from_secs(1),
            LiveFinishPolicy::default(),
        )
        .await;
        assert_eq!(result, Ok(String::new()));
    }

    #[tokio::test]
    async fn live_reader_progress_keeps_a_pre_notified_permit() {
        let notify = Notify::new();
        notify_live_progress(&notify);
        tokio::time::timeout(Duration::from_millis(50), notify.notified())
            .await
            .expect("reader progress notification must not be lost");
    }

    #[derive(Clone)]
    enum MockAction {
        Send {
            delay: Duration,
            payload: serde_json::Value,
        },
        SendAfterStart {
            delay: Duration,
            payload: serde_json::Value,
        },
        CloseClean,
        Drop,
    }

    #[derive(Debug)]
    struct MockReport {
        messages: Vec<serde_json::Value>,
    }

    static LIVE_TEST_SESSION_LOCK: once_cell::sync::Lazy<Mutex<()>> =
        once_cell::sync::Lazy::new(|| Mutex::new(()));

    async fn spawn_mock_live_server(
        actions: Vec<MockAction>,
    ) -> (String, tokio::task::JoinHandle<MockReport>) {
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut report = MockReport {
                messages: Vec::new(),
            };
            let setup = socket.next().await.unwrap().unwrap();
            let setup = match setup {
                tungstenite::Message::Text(text) => {
                    serde_json::from_str::<serde_json::Value>(&text).unwrap()
                }
                other => panic!("unexpected setup message: {other:?}"),
            };
            report.messages.push(setup);
            socket
                .send(tungstenite::Message::Text(
                    serde_json::json!({ "setupComplete": {} })
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
            while let Some(message) = socket.next().await {
                let message = message.unwrap();
                let text = match message {
                    tungstenite::Message::Text(text) => text.to_string(),
                    tungstenite::Message::Close(_) => break,
                    _ => continue,
                };
                let value = serde_json::from_str::<serde_json::Value>(&text).unwrap();
                let is_start = value["realtimeInput"].get("activityStart").is_some();
                let is_end = value["realtimeInput"].get("activityEnd").is_some();
                report.messages.push(value);
                if is_start {
                    for action in &actions {
                        if let MockAction::SendAfterStart { delay, payload } = action.clone() {
                            tokio::time::sleep(delay).await;
                            socket
                                .send(tungstenite::Message::Text(payload.to_string().into()))
                                .await
                                .unwrap();
                        }
                    }
                }
                if is_end {
                    for action in &actions {
                        match action.clone() {
                            MockAction::Send { delay, payload } => {
                                tokio::time::sleep(delay).await;
                                socket
                                    .send(tungstenite::Message::Text(payload.to_string().into()))
                                    .await
                                    .unwrap();
                            }
                            MockAction::SendAfterStart { .. } => {}
                            MockAction::CloseClean => {
                                socket.close(None).await.unwrap();
                                return report;
                            }
                            MockAction::Drop => return report,
                        }
                    }
                }
            }
            report
        });
        (format!("ws://{}", address), handle)
    }

    fn short_live_finish_policy() -> LiveFinishPolicy {
        LiveFinishPolicy {
            completion_timeout: Duration::from_millis(100),
            quiet_window: Duration::from_millis(50),
            hard_cap: Duration::from_millis(150),
        }
    }

    async fn run_mock_stream(
        actions: Vec<MockAction>,
        audio_bytes: usize,
    ) -> (Result<String, String>, MockReport) {
        use base64::Engine;

        let (url, server) = spawn_mock_live_server(actions).await;
        stream_open_core(
            &url,
            None,
            live_config("mock-secret", serde_json::json!({})),
            16_000,
            None,
        )
        .await
        .unwrap();
        if audio_bytes > 0 {
            stream_send_core(
                base64::engine::general_purpose::STANDARD.encode(vec![0u8; audio_bytes]),
            )
            .await
            .unwrap();
        }
        let result = stream_finish_core(
            Instant::now() + Duration::from_secs(1),
            short_live_finish_policy(),
        )
        .await;
        let _ = stream_close_core().await;
        let report = server.await.unwrap();
        (result, report)
    }

    #[tokio::test]
    async fn stream_open_rejects_startup_server_failure_before_registering_session() {
        let _guard = LIVE_TEST_SESSION_LOCK.lock().await;
        let (url, server) = spawn_mock_live_server(vec![MockAction::SendAfterStart {
            delay: Duration::from_millis(0),
            payload: serde_json::json!({
                "error": {"code": 429, "message": "private-startup-marker"}
            }),
        }])
        .await;
        let result = stream_open_core(
            &url,
            None,
            live_config("mock-secret", serde_json::json!({})),
            16_000,
            None,
        )
        .await;
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("quota"));
        assert!(LIVE_SESSION.lock().await.is_none());
        assert_eq!(stream_close_core().await, Ok(()));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn loopback_in_band_server_error_after_setup_keeps_its_code_on_activity_start() {
        let _guard = LIVE_TEST_SESSION_LOCK.lock().await;
        let (url, server) = spawn_mock_live_server(vec![MockAction::SendAfterStart {
            delay: Duration::from_millis(0),
            payload: serde_json::json!({
                "error": {"code": 401, "message": "private-live-marker"}
            }),
        }])
        .await;
        let error = stream_open_core(
            &url,
            None,
            live_config("mock-secret", serde_json::json!({})),
            16_000,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(
            crate::error_protocol::decode(&error).map(|(code, _)| code),
            Some("provider_bad_key"),
            "{error}"
        );
        assert!(!error.contains("private-live-marker"));
        assert!(LIVE_SESSION.lock().await.is_none());
        assert_eq!(stream_close_core().await, Ok(()));
        server.await.unwrap();
    }

    /// A server error that arrives after the session opened is latched by the reader, which also
    /// clears `active`. The next audio send must report that failure with its own code, not
    /// reject the call as a session that is merely not open.
    #[tokio::test]
    async fn loopback_latched_server_error_is_reported_by_the_next_send() {
        use base64::Engine;

        let _guard = LIVE_TEST_SESSION_LOCK.lock().await;
        let (url, server) = spawn_mock_live_server(vec![MockAction::SendAfterStart {
            delay: Duration::from_secs(1),
            payload: serde_json::json!({
                "error": {"code": 401, "message": "private-live-marker"}
            }),
        }])
        .await;
        stream_open_core(
            &url,
            None,
            live_config("mock-secret", serde_json::json!({})),
            16_000,
            None,
        )
        .await
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let active = LIVE_SESSION
                .lock()
                .await
                .as_ref()
                .is_some_and(|session| session.active.load(Ordering::SeqCst));
            if !active {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "the reader never latched the server error"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let error =
            stream_send_core(base64::engine::general_purpose::STANDARD.encode(vec![0u8; 3200]))
                .await
                .unwrap_err();
        assert_eq!(
            crate::error_protocol::decode(&error).map(|(code, _)| code),
            Some("provider_bad_key"),
            "{error}"
        );
        assert!(!error.contains("private-live-marker"));
        let _ = stream_close_core().await;
        server.await.unwrap();
    }

    #[tokio::test]
    async fn loopback_in_band_server_error_after_setup_keeps_its_code_on_finish() {
        let _guard = LIVE_TEST_SESSION_LOCK.lock().await;
        let (result, _report) = run_mock_stream(
            vec![MockAction::Send {
                delay: Duration::from_millis(0),
                payload: serde_json::json!({
                    "error": {"code": 401, "message": "private-live-marker"}
                }),
            }],
            3200,
        )
        .await;
        let error = result.unwrap_err();
        assert_eq!(
            crate::error_protocol::decode(&error).map(|(code, _)| code),
            Some("provider_bad_key"),
            "{error}"
        );
        assert!(!error.contains("private-live-marker"));
    }

    #[tokio::test]
    async fn loopback_stream_core_collects_late_finals_and_manual_vad_messages() {
        let _guard = LIVE_TEST_SESSION_LOCK.lock().await;
        let (result, report) = run_mock_stream(
            vec![
                MockAction::Send {
                    delay: Duration::from_millis(5),
                    payload: serde_json::json!({
                        "serverContent": {"inputTranscription": {"text": "first"}}
                    }),
                },
                MockAction::Send {
                    delay: Duration::from_millis(5),
                    payload: serde_json::json!({
                        "serverContent": {"turnComplete": true}
                    }),
                },
                MockAction::Send {
                    delay: Duration::from_millis(15),
                    payload: serde_json::json!({
                        "serverContent": {"inputTranscription": {"text": "second"}}
                    }),
                },
            ],
            3200,
        )
        .await;
        assert_eq!(result.unwrap(), "first second");
        assert_eq!(
            report.messages[0]["setup"]["realtimeInputConfig"]["automaticActivityDetection"]["disabled"],
            true
        );
        assert_eq!(report.messages[1], live_activity_start_payload());
        assert!(
            report
                .messages
                .iter()
                .any(|message| message["realtimeInput"].get("audio").is_some())
        );
        assert!(
            report
                .messages
                .iter()
                .any(|message| message["realtimeInput"].get("activityEnd").is_some())
        );
        assert!(
            !report
                .messages
                .iter()
                .any(|message| message["realtimeInput"].get("audioStreamEnd").is_some())
        );
    }

    #[tokio::test]
    async fn loopback_generation_complete_alone_confirms_final_transcript() {
        let _guard = LIVE_TEST_SESSION_LOCK.lock().await;
        let (result, _) = run_mock_stream(
            vec![
                MockAction::Send {
                    delay: Duration::from_millis(5),
                    payload: serde_json::json!({
                        "serverContent": {"inputTranscription": {"text": "spoken"}}
                    }),
                },
                MockAction::Send {
                    delay: Duration::from_millis(5),
                    payload: serde_json::json!({
                        "serverContent": {"generationComplete": true}
                    }),
                },
            ],
            3200,
        )
        .await;
        assert_eq!(result.unwrap(), "spoken");
    }

    #[tokio::test]
    async fn loopback_finish_rejects_missing_marker_interim_and_no_transcript() {
        let _guard = LIVE_TEST_SESSION_LOCK.lock().await;
        let (missing_marker, _) = run_mock_stream(Vec::new(), 3200).await;
        assert!(missing_marker.is_err());

        let (interim, _) = run_mock_stream(
            vec![
                MockAction::Send {
                    delay: Duration::from_millis(5),
                    payload: serde_json::json!({
                        "serverContent": {"interimInputTranscription": {"text": "speculative"}}
                    }),
                },
                MockAction::Send {
                    delay: Duration::from_millis(5),
                    payload: serde_json::json!({
                        "serverContent": {"turnComplete": true}
                    }),
                },
                MockAction::Drop,
            ],
            3200,
        )
        .await;
        assert!(interim.is_err());

        let (no_transcript, _) = run_mock_stream(
            vec![MockAction::Send {
                delay: Duration::from_millis(5),
                payload: serde_json::json!({
                    "serverContent": {"generationComplete": true}
                }),
            }],
            3200,
        )
        .await;
        assert!(no_transcript.is_err());
    }

    #[tokio::test]
    async fn loopback_zero_audio_returns_empty_and_clean_close_preserves_final() {
        let _guard = LIVE_TEST_SESSION_LOCK.lock().await;
        let (empty, _) = run_mock_stream(Vec::new(), 0).await;
        assert_eq!(empty.unwrap(), "");

        let (clean_close, _) = run_mock_stream(
            vec![
                MockAction::Send {
                    delay: Duration::from_millis(5),
                    payload: serde_json::json!({
                        "serverContent": {"inputTranscription": {"text": "closed"}}
                    }),
                },
                MockAction::Send {
                    delay: Duration::from_millis(5),
                    payload: serde_json::json!({
                        "serverContent": {"turnComplete": true}
                    }),
                },
                MockAction::CloseClean,
            ],
            3200,
        )
        .await;
        assert_eq!(clean_close.unwrap(), "closed");
    }

    async fn spawn_http_error_server(status: u16) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0u8; 4096];
            let _ = stream.read(&mut request).await;
            let response = format!(
                "HTTP/1.1 {status} Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        });
        (format!("ws://{}", address), handle)
    }

    async fn spawn_setup_error_server(
        payload: serde_json::Value,
    ) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let _ = socket.next().await;
            socket
                .send(tungstenite::Message::Text(payload.to_string().into()))
                .await
                .unwrap();
            let _ = socket.close(None).await;
        });
        (format!("ws://{}", address), handle)
    }

    #[tokio::test]
    async fn loopback_handshake_statuses_return_safe_fixed_categories() {
        let _guard = LIVE_TEST_SESSION_LOCK.lock().await;
        for (status, code) in [
            (400, "connect_failed"),
            (401, "provider_bad_key"),
            (403, "provider_forbidden"),
            (404, "provider_no_model"),
            (429, "provider_rate_limit"),
            (500, "connect_failed"),
        ] {
            let (url, server) = spawn_http_error_server(status).await;
            let error = stream_open_core(
                &url,
                None,
                live_config("mock-secret", serde_json::json!({})),
                16_000,
                None,
            )
            .await
            .unwrap_err();
            assert_eq!(
                crate::error_protocol::decode(&error).map(|(code, _)| code),
                Some(code),
                "status {status}: {error}"
            );
            assert!(!error.contains("mock-secret"));
            assert!(!error.contains(&url));
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn loopback_setup_errors_map_structured_codes_without_raw_messages() {
        let _guard = LIVE_TEST_SESSION_LOCK.lock().await;
        for (payload, code) in [
            (
                serde_json::json!({"error":{"code":401,"message":"private-key-marker"}}),
                "provider_bad_key",
            ),
            (
                serde_json::json!({"error":{"code":403,"message":"private-permission-marker"}}),
                "provider_forbidden",
            ),
            (
                serde_json::json!({"error":{"status":"PERMISSION_DENIED","message":"private-denied-marker"}}),
                "provider_forbidden",
            ),
            (
                serde_json::json!({"error":{"code":404,"message":"private-model-marker"}}),
                "provider_no_model",
            ),
            (
                serde_json::json!({"error":{"status":"RESOURCE_EXHAUSTED","message":"private-quota-marker"}}),
                "provider_rate_limit",
            ),
            (
                serde_json::json!({"error":{"code":503,"message":"private-outage-marker"}}),
                "connect_failed",
            ),
        ] {
            let (url, server) = spawn_setup_error_server(payload).await;
            let error = stream_open_core(
                &url,
                None,
                live_config("mock-secret", serde_json::json!({})),
                16_000,
                None,
            )
            .await
            .unwrap_err();
            assert_eq!(
                crate::error_protocol::decode(&error).map(|(code, _)| code),
                Some(code),
                "{error}"
            );
            assert!(!error.contains("private-"));
            assert!(!error.contains("mock-secret"));
            assert!(!error.contains(&url));
            server.await.unwrap();
        }

        let (url, server) = spawn_setup_error_server(serde_json::json!({"ignored": true})).await;
        let error = stream_open_core(
            &url,
            None,
            live_config("mock-secret", serde_json::json!({})),
            16_000,
            None,
        )
        .await
        .unwrap_err();
        assert!(error.starts_with("sayit_error:"), "{error}");
        assert!(!error.contains("mock-secret"));
        assert!(!error.contains(&url));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn loopback_reopen_after_finish_has_no_stale_reader_or_session() {
        let _guard = LIVE_TEST_SESSION_LOCK.lock().await;
        let (first, _) = run_mock_stream(
            vec![MockAction::Send {
                delay: Duration::from_millis(5),
                payload: serde_json::json!({
                    "serverContent": {"inputTranscription": {"text": "first"}, "turnComplete": true}
                }),
            }],
            3200,
        )
        .await;
        assert_eq!(first.unwrap(), "first");

        let (second, _) = run_mock_stream(
            vec![MockAction::Send {
                delay: Duration::from_millis(5),
                payload: serde_json::json!({
                    "serverContent": {"inputTranscription": {"text": "second"}, "generationComplete": true}
                }),
            }],
            3200,
        )
        .await;
        assert_eq!(second.unwrap(), "second");
    }

    #[test]
    fn live_parser_handles_generation_complete_and_safe_error_categories() {
        assert_eq!(
            parse_live_message(r#"{"serverContent":{"generationComplete":true}}"#),
            LiveMessage::Content {
                interim: None,
                final_text: None,
                turn_complete: false,
                generation_complete: true,
            }
        );
        assert_eq!(
            parse_live_message(r#"{"error":{"code":429,"message":"secret"}}"#),
            LiveMessage::Error(LiveErrorCategory::Quota)
        );
        assert_eq!(
            parse_live_message(r#"{"error":{"status":"PERMISSION_DENIED","message":"secret"}}"#),
            LiveMessage::Error(LiveErrorCategory::Permission)
        );
        assert_eq!(
            parse_live_message(r#"{"error":{"status":"UNAUTHENTICATED","message":"secret"}}"#),
            LiveMessage::Error(LiveErrorCategory::ApiKey)
        );
    }

    #[test]
    fn live_state_ignores_pre_end_markers_latches_during_end_and_confirms_after_end_write() {
        let mut state = LiveState::new(" ");
        state.apply_message(LiveMessage::Content {
            interim: None,
            final_text: Some("before".to_string()),
            turn_complete: true,
            generation_complete: false,
        });
        assert!(!state.confirmed);

        state.mark_ending();
        state.apply_message(LiveMessage::Content {
            interim: None,
            final_text: Some("during".to_string()),
            turn_complete: true,
            generation_complete: false,
        });
        assert!(!state.confirmed);
        state.mark_end_sent();
        assert!(state.confirmed);

        state.apply_message(LiveMessage::Content {
            interim: None,
            final_text: Some("after".to_string()),
            turn_complete: false,
            generation_complete: true,
        });
        assert!(state.confirmed);
        assert_eq!(state.committed, "before during after");
    }

    #[tokio::test]
    async fn live_end_write_failure_never_promotes_a_latched_marker() {
        let state = Arc::new(Mutex::new(LiveState::new(" ")));
        state.lock().await.mark_ending();
        state.lock().await.apply_message(LiveMessage::Content {
            interim: None,
            final_text: Some("pending".to_string()),
            turn_complete: true,
            generation_complete: false,
        });
        let result = apply_live_end_write_result(
            &state,
            Err(LiveCodedFailure::new(
                ErrorCode::ProviderUnreachable,
                "wire write failed".to_string(),
            )),
        )
        .await;
        assert!(result.is_err());
        let state = state.lock().await;
        assert!(!state.confirmed);
        assert!(state.failure.is_some());
    }

    /// Cleanup must keep the explicit codes: a close timeout is a provider timeout, a wire close
    /// error keeps the WebSocket kind rule, and a reader that crashes is a failed connection.
    #[test]
    fn live_cleanup_outcomes_map_to_explicit_codes() {
        assert_eq!(live_close_failure(LiveCloseOutcome::Closed), None);
        assert_eq!(
            live_close_failure(LiveCloseOutcome::TimedOut),
            Some(LiveCodedFailure::new(
                ErrorCode::ProviderTimeout,
                "Timed out closing the Gemini Live connection".to_string(),
            ))
        );
        let reset = tungstenite::Error::Io(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "reset",
        ));
        assert_eq!(
            live_close_failure(LiveCloseOutcome::Failed(&reset)),
            Some(LiveCodedFailure::new(
                ErrorCode::ProviderUnreachable,
                "Failed to close the Gemini Live connection".to_string(),
            ))
        );

        assert_eq!(live_reader_retire_failure(LiveReaderOutcome::Stopped), None);
        assert_eq!(
            live_reader_retire_failure(LiveReaderOutcome::Cancelled),
            None
        );
        assert_eq!(
            live_reader_retire_failure(LiveReaderOutcome::TimedOut),
            Some(LiveCodedFailure::new(
                ErrorCode::ProviderTimeout,
                "Timed out retiring the Gemini Live reader".to_string(),
            ))
        );
        assert_eq!(
            live_reader_retire_failure(LiveReaderOutcome::Failed),
            Some(LiveCodedFailure::new(
                ErrorCode::ConnectFailed,
                "Gemini Live reader failed during cleanup".to_string(),
            ))
        );
    }

    /// A request that cannot be built must still leave through the coded envelope, so the UI
    /// sees connect_failed instead of a bare message.
    #[tokio::test]
    async fn build_request_failure_is_wrapped_with_connect_failed() {
        let error = connect_live_socket_at("not a url", "key")
            .await
            .err()
            .expect("an invalid base URL must fail before connecting");
        assert_eq!(
            crate::error_protocol::decode(&error).map(|(code, _)| code),
            Some("connect_failed"),
            "{error}"
        );
        assert!(
            error.contains("Could not build the Gemini Live WebSocket URL"),
            "{error}"
        );
    }

    #[tokio::test]
    async fn live_finish_waiter_reports_timeout_interim_and_no_transcript() {
        let policy = short_live_finish_policy();
        let state = Arc::new(Mutex::new(LiveState::new(" ")));
        state.lock().await.mark_end_sent();
        let timeout = wait_for_live_finish(
            state,
            Arc::new(Notify::new()),
            3200,
            Instant::now() + Duration::from_millis(300),
            policy,
        )
        .await;
        assert_eq!(timeout, Err(LiveFinishError::Timeout));

        let state = Arc::new(Mutex::new(LiveState::new(" ")));
        state.lock().await.mark_end_sent();
        state.lock().await.apply_message(LiveMessage::Content {
            interim: Some("pending".to_string()),
            final_text: None,
            turn_complete: true,
            generation_complete: false,
        });
        let interim = wait_for_live_finish(
            state,
            Arc::new(Notify::new()),
            3200,
            Instant::now() + Duration::from_millis(300),
            policy,
        )
        .await;
        assert_eq!(interim, Err(LiveFinishError::UnconfirmedInterim));

        let state = Arc::new(Mutex::new(LiveState::new(" ")));
        state.lock().await.mark_end_sent();
        state.lock().await.apply_message(LiveMessage::Content {
            interim: None,
            final_text: None,
            turn_complete: true,
            generation_complete: false,
        });
        let no_transcript = wait_for_live_finish(
            state,
            Arc::new(Notify::new()),
            3200,
            Instant::now() + Duration::from_millis(100),
            policy,
        )
        .await;
        assert_eq!(no_transcript, Err(LiveFinishError::NoTranscript));
    }

    #[test]
    fn live_websocket_request_puts_the_fake_key_in_the_query_only() {
        let request = build_live_request_at(LIVE_WS_BASE, "fake/key?value&more").unwrap();
        let url = reqwest::Url::parse(request.uri().to_string().as_str()).unwrap();
        assert_eq!(url.host_str(), Some("generativelanguage.googleapis.com"));
        assert_eq!(
            url.path(),
            "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
        );
        assert_eq!(
            url.query_pairs()
                .find(|(key, _)| key == "key")
                .map(|(_, value)| value),
            Some("fake/key?value&more".into())
        );
        assert!(url.path().contains("BidiGenerateContent"));
    }

    #[test]
    fn live_validation_rejects_wrong_rate_and_missing_key() {
        assert!(validate_live_sample_rate(16_000).is_ok());
        assert!(validate_live_sample_rate(8_000).is_err());
        assert!(validate_live_api_key("  ").is_err());
        assert!(validate_live_api_key("fake-key").is_ok());
        assert_eq!(pcm_stream::FRAME_BYTES, 3200);
        assert_eq!(pcm_stream::MAX_LIVE_SEND_PCM_BYTES, 384_000);
    }

    #[test]
    fn live_session_audio_limit_is_cumulative_and_allows_exact_boundary() {
        assert!(validate_live_session_audio_length(0, LIVE_MAX_AUDIO_BYTES).is_ok());
        assert!(validate_live_session_audio_length(0, LIVE_MAX_AUDIO_BYTES + 2).is_err());
        assert!(validate_live_session_audio_length(LIVE_MAX_AUDIO_BYTES - 2, 2).is_ok());
        assert!(validate_live_session_audio_length(LIVE_MAX_AUDIO_BYTES - 1, 2).is_err());
    }

    #[test]
    fn live_audio_messages_use_3200_byte_pcm_frames_and_keep_the_short_tail() {
        use base64::Engine;

        let pcm: Vec<u8> = (0..3201).map(|value| (value % 251) as u8).collect();
        let messages = build_live_audio_messages(&pcm);

        assert_eq!(messages.len(), 2);
        assert_eq!(
            messages[0]["realtimeInput"]["audio"]["mimeType"],
            "audio/pcm;rate=16000"
        );
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(
                    messages[0]["realtimeInput"]["audio"]["data"]
                        .as_str()
                        .unwrap()
                )
                .unwrap()
                .len(),
            3200
        );
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(
                    messages[1]["realtimeInput"]["audio"]["data"]
                        .as_str()
                        .unwrap()
                )
                .unwrap()
                .len(),
            1
        );
    }
}
