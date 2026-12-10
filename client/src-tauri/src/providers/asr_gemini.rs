use super::diag;
use super::types::{AsrProviderConfig, AsrResult, TestResult};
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

const API_BASE: &str = "https://generativelanguage.googleapis.com/v1beta/models";
const DEFAULT_MODEL: &str = "gemini-3.5-transcribe";
const SCOPE: &str = "gemini/asr";
const TEST_SCOPE: &str = "gemini/asr-test";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const TRANSCRIBE_PROMPT: &str = "Transcribe this audio verbatim. Output only the transcript text with natural punctuation. Do not add explanations, prefixes, quotation marks, timestamps, or speaker labels. If the audio contains no intelligible speech, output nothing at all.";
const HOTWORD_LIMIT: usize = 100;
const LIVE_DEFAULT_MODEL: &str = "gemini-3.5-transcribe-live";
const LIVE_WS_BASE: &str = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const LIVE_FRAME_BYTES: usize = 3200;
const LIVE_MAX_SEND_PCM_BYTES: usize = 384_000;
const LIVE_MAX_AUDIO_BYTES: usize = 19_200_000;
const LIVE_SAMPLE_RATE: u32 = 16_000;
const LIVE_PCM_MIME_TYPE: &str = "audio/pcm;rate=16000";
const LIVE_SESSION_LIMIT_SECONDS: usize = LIVE_MAX_AUDIO_BYTES / (LIVE_SAMPLE_RATE as usize * 2);
const LIVE_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const LIVE_SETUP_TIMEOUT: Duration = Duration::from_secs(15);
const LIVE_WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const LIVE_STARTUP_CHECK_TIMEOUT: Duration = Duration::from_millis(100);
const LIVE_CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
const LIVE_TASK_RETIRE_TIMEOUT: Duration = Duration::from_secs(5);
const LIVE_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const LIVE_MAX_SEND_BASE64_BYTES: usize = ((LIVE_MAX_SEND_PCM_BYTES + 2) / 3) * 4;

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

fn build_live_request(api_key: &str) -> Result<tungstenite::http::Request<()>, String> {
    build_live_request_at(LIVE_WS_BASE, api_key)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LiveErrorCategory {
    Credentials,
    Model,
    Quota,
    Request,
    Unavailable,
    Generic,
}

fn live_error_message(category: LiveErrorCategory) -> String {
    match category {
        LiveErrorCategory::Credentials => "Gemini Live API key or permission error".to_string(),
        LiveErrorCategory::Model => "Gemini Live model error".to_string(),
        LiveErrorCategory::Quota => "Gemini Live quota exceeded".to_string(),
        LiveErrorCategory::Request => "Gemini Live request was rejected".to_string(),
        LiveErrorCategory::Unavailable => "Gemini Live service unavailable".to_string(),
        LiveErrorCategory::Generic => "Gemini Live server error".to_string(),
    }
}

fn classify_live_status(status: u16) -> LiveErrorCategory {
    match status {
        401 | 403 => LiveErrorCategory::Credentials,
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
        "UNAUTHENTICATED" | "PERMISSION_DENIED" => LiveErrorCategory::Credentials,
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

fn batch_config_for_live(config: &AsrProviderConfig) -> AsrProviderConfig {
    let mut batch = config.clone();
    if let Some(extra) = batch.extra.as_object_mut() {
        extra.remove("model");
    }
    batch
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
    result: Result<(), String>,
) -> Result<(), String> {
    if result.is_ok() {
        state.mark_end_sent();
    }
    result
}

async fn apply_live_end_write_result(
    state: &Arc<Mutex<LiveState>>,
    result: Result<(), String>,
) -> Result<(), String> {
    let result = {
        let mut state = state.lock().await;
        record_live_end_signal_result(&mut state, result)
    };
    match result {
        Ok(()) => Ok(()),
        Err(error) => {
            let mut state = state.lock().await;
            Err(live_end_write_failure_message(&mut state, error))
        }
    }
}

fn live_end_write_failure_message(state: &mut LiveState, write_error: String) -> String {
    if let Some(failure) = &state.failure {
        return live_finish_error_message(LiveFinishError::Failure(failure.clone()));
    }
    state.failure = Some(LiveFailure::Transport(LiveErrorCategory::Unavailable));
    write_error
}

fn log_live_cleanup_failure(error: &str) {
    diag::log(SCOPE, "cleanup_failed", error);
}

fn validate_live_sample_rate(sample_rate: u32) -> Result<(), String> {
    if sample_rate == LIVE_SAMPLE_RATE {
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

    pcm.chunks(LIVE_FRAME_BYTES)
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

#[cfg(test)]
pub fn hotword_limit_for_docs() -> usize {
    HOTWORD_LIMIT
}

fn resolve_model(config: &AsrProviderConfig) -> String {
    config
        .extra
        .get("model")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .unwrap_or(DEFAULT_MODEL)
        .to_string()
}

fn resolve_language(config: &AsrProviderConfig) -> Option<String> {
    let raw = config
        .extra
        .get("language")
        .and_then(|value| value.as_str())
        .unwrap_or("auto");
    if raw.trim().is_empty() {
        return None;
    }

    match raw {
        "auto" => None,
        "ru" => Some("ru-RU".to_string()),
        "uk" => Some("uk-UA".to_string()),
        "en" => Some("en-US".to_string()),
        "de" => Some("de-DE".to_string()),
        "zh" => Some("cmn-Hans-CN".to_string()),
        _ => Some(raw.to_string()),
    }
}

fn normalize_hotwords(hotwords: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    hotwords
        .iter()
        .map(|word| word.trim())
        .filter(|word| !word.is_empty())
        .filter(|word| seen.insert(word.to_lowercase()))
        .take(HOTWORD_LIMIT)
        .map(str::to_string)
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
    let request = build_live_request_at(base_url, api_key)?;
    tokio_tungstenite::connect_async(request)
        .await
        .map(|(stream, _)| stream)
        .map_err(|error| {
            let category = match &error {
                tungstenite::Error::Http(response) => {
                    classify_live_status(response.status().as_u16())
                }
                _ => LiveErrorCategory::Unavailable,
            };
            diag::fail(SCOPE, "connect", live_error_message(category))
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
        diag::fail(
            SCOPE,
            "setup",
            "Could not encode the Gemini Live setup message".to_string(),
        )
    })?;
    tokio::time::timeout(
        LIVE_WRITE_TIMEOUT,
        ws.send(tungstenite::Message::Text(setup.into())),
    )
    .await
    .map_err(|_| {
        diag::fail(
            SCOPE,
            "setup",
            "Timed out sending the Gemini Live setup message".to_string(),
        )
    })?
    .map_err(|_| {
        diag::fail(
            SCOPE,
            "setup",
            "Failed to send the Gemini Live setup message".to_string(),
        )
    })?;

    while let Some(message) = ws.next().await {
        let message = message.map_err(|_| {
            diag::fail(
                SCOPE,
                "setup",
                "Gemini Live failed while waiting for setup confirmation".to_string(),
            )
        })?;
        let Some(raw) = message_text(message).map_err(|failure| {
            diag::fail(
                SCOPE,
                "setup",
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
                return Err(diag::fail(SCOPE, "setup", live_error_message(category)));
            }
            LiveMessage::Malformed => {
                return Err(diag::fail(
                    SCOPE,
                    "setup",
                    "Gemini Live returned malformed setup data".to_string(),
                ));
            }
            LiveMessage::Content { .. } | LiveMessage::Ignored => {}
        }
    }
    Err(diag::fail(
        SCOPE,
        "setup",
        "Gemini Live closed before setup confirmation".to_string(),
    ))
}

async fn send_live_payload(
    sink: &Arc<Mutex<LiveWsSink>>,
    payload: serde_json::Value,
    stage: &str,
) -> Result<(), String> {
    let payload = serde_json::to_string(&payload)
        .map_err(|_| format!("Could not encode the Gemini Live {} message", stage))?;
    tokio::time::timeout(LIVE_WRITE_TIMEOUT, async {
        let mut sink = sink.lock().await;
        sink.send(tungstenite::Message::Text(payload.into()))
            .await
            .map_err(|_| format!("Failed to send the Gemini Live {} message", stage))
    })
    .await
    .map_err(|_| format!("Timed out sending the Gemini Live {} message", stage))??;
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

async fn retire_live_parts(
    sink: Arc<Mutex<LiveWsSink>>,
    active: Arc<AtomicBool>,
    reader: &mut LiveReaderGuard,
    deadline: Option<Instant>,
) -> Result<(), String> {
    active.store(false, Ordering::SeqCst);
    let close_timeout = deadline
        .map(|deadline| std::cmp::min(remaining_live_time(deadline), LIVE_CLOSE_TIMEOUT))
        .unwrap_or(LIVE_CLOSE_TIMEOUT);
    let close_result = tokio::time::timeout(close_timeout, async {
        let mut sink = sink.lock().await;
        sink.close().await
    })
    .await;
    let close_error = match close_result {
        Ok(Ok(())) => None,
        Ok(Err(_)) => Some("Failed to close the Gemini Live connection".to_string()),
        Err(_) => Some("Timed out closing the Gemini Live connection".to_string()),
    };

    let reader_error = if let Some(reader) = reader.take() {
        reader.abort();
        let reader_timeout = deadline
            .map(|deadline| std::cmp::min(remaining_live_time(deadline), LIVE_TASK_RETIRE_TIMEOUT))
            .unwrap_or(LIVE_TASK_RETIRE_TIMEOUT);
        match tokio::time::timeout(reader_timeout, reader).await {
            Ok(Ok(())) => None,
            Ok(Err(error)) if error.is_cancelled() => None,
            Ok(Err(_)) => Some("Gemini Live reader failed during cleanup".to_string()),
            Err(_) => Some("Timed out retiring the Gemini Live reader".to_string()),
        }
    } else {
        None
    };
    close_error.or(reader_error).map(Err).unwrap_or(Ok(()))
}

async fn retire_live_session() -> Result<(), String> {
    let session = LIVE_SESSION.lock().await.take();
    let Some(session) = session else {
        return Ok(());
    };
    let mut reader = LiveReaderGuard::from_option(session.reader);
    retire_live_parts(session.sink, session.active, &mut reader, None).await
}

async fn test_live_connection(config: &AsrProviderConfig) -> TestResult {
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
                diag::fail(
                    TEST_SCOPE,
                    "close",
                    "Timed out closing the Gemini Live connection".to_string(),
                )
            })
            .and_then(|result| {
                result.map_err(|_| {
                    diag::fail(
                        TEST_SCOPE,
                        "close",
                        "Failed to close the Gemini Live connection".to_string(),
                    )
                })
            })?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|_| {
        diag::fail(
            TEST_SCOPE,
            "probe",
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
    validate_live_sample_rate(sample_rate)
        .map_err(|message| diag::fail(SCOPE, "sample_rate", message))?;
    validate_live_api_key(&config.api_key)
        .map_err(|message| diag::fail_code(SCOPE, "credentials", "provider_bad_key", message))?;

    let _lifecycle = LIVE_LIFECYCLE.lock().await;
    retire_live_session().await?;

    let hotwords = normalize_hotwords(hotwords.as_deref().unwrap_or(&[]));
    let mut ws = tokio::time::timeout(
        LIVE_CONNECT_TIMEOUT,
        connect_live_socket_at(base_url, &config.api_key),
    )
    .await
    .map_err(|_| {
        diag::fail(
            SCOPE,
            "connect_timeout",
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
            return Err(diag::fail(
                SCOPE,
                "setup_timeout",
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
    if let Err(error) =
        send_live_payload(&sink, live_activity_start_payload(), "activity start").await
    {
        active.store(false, Ordering::SeqCst);
        let cleanup = retire_live_parts(sink, active, &mut reader, None).await;
        if let Err(cleanup_error) = cleanup {
            log_live_cleanup_failure(&cleanup_error);
        }
        return Err(diag::fail(SCOPE, "activity_start", error));
    }
    let _ = tokio::time::timeout(LIVE_STARTUP_CHECK_TIMEOUT, startup_notification).await;
    let startup_failure = {
        let current = state.lock().await;
        live_startup_failure(&current, active.load(Ordering::SeqCst))
    };
    if let Some(failure) = startup_failure {
        active.store(false, Ordering::SeqCst);
        let cleanup = retire_live_parts(sink, active, &mut reader, None).await;
        if let Err(cleanup_error) = cleanup {
            log_live_cleanup_failure(&cleanup_error);
        }
        return Err(diag::fail(
            SCOPE,
            "activity_start",
            live_finish_error_message(LiveFinishError::Failure(failure)),
        ));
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
        if let Err(cleanup_error) = cleanup {
            log_live_cleanup_failure(&cleanup_error);
        }
        return Err(diag::fail(
            SCOPE,
            "activity_start",
            live_finish_error_message(LiveFinishError::Failure(failure)),
        ));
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
    if pcm_b64.len() > LIVE_MAX_SEND_BASE64_BYTES {
        return Err(diag::fail(
            SCOPE,
            "audio_chunk_too_large",
            format!(
                "Gemini Live audio chunk exceeds {} PCM bytes",
                LIVE_MAX_SEND_PCM_BYTES
            ),
        ));
    }
    use base64::Engine;
    let pcm = base64::engine::general_purpose::STANDARD
        .decode(&pcm_b64)
        .map_err(|error| {
            diag::fail(
                SCOPE,
                "decode_b64",
                format!("Failed to decode Gemini Live audio: {}", error),
            )
        })?;
    if pcm.len() > LIVE_MAX_SEND_PCM_BYTES {
        return Err(diag::fail(
            SCOPE,
            "audio_chunk_too_large",
            format!(
                "Gemini Live audio chunk exceeds {} PCM bytes",
                LIVE_MAX_SEND_PCM_BYTES
            ),
        ));
    }
    if pcm.len() % 2 != 0 {
        return Err(diag::fail(
            SCOPE,
            "audio_alignment",
            "Gemini Live PCM audio must contain complete 16-bit samples".to_string(),
        ));
    }

    let _lifecycle = LIVE_LIFECYCLE.try_lock().map_err(|_| {
        diag::fail(
            SCOPE,
            "send_busy",
            "Another Gemini Live operation is still in progress".to_string(),
        )
    })?;
    let (sink, state, active, sent_pcm_bytes) = {
        let current = LIVE_SESSION.lock().await;
        let session = current.as_ref().ok_or_else(|| {
            diag::fail(
                SCOPE,
                "send_without_session",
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
    if !active.load(Ordering::SeqCst) {
        return Err(diag::fail(
            SCOPE,
            "send_without_session",
            "Gemini Live session is not open".to_string(),
        ));
    }
    if let Some(failure) = state.lock().await.failure.clone() {
        return Err(diag::fail(
            SCOPE,
            "send_without_session",
            live_finish_error_message(LiveFinishError::Failure(failure)),
        ));
    }
    validate_live_session_audio_length(sent_pcm_bytes, pcm.len())
        .map_err(|message| diag::fail(SCOPE, "audio_length", message))?;
    for payload in build_live_audio_messages(&pcm) {
        if let Err(error) = send_live_payload(&sink, payload, "audio").await {
            active.store(false, Ordering::SeqCst);
            state
                .lock()
                .await
                .mark_reader_failure(LiveFailure::Transport(LiveErrorCategory::Unavailable));
            return Err(diag::fail(SCOPE, "send_audio", error));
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
            diag::fail(
                SCOPE,
                "finish_without_session",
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
        Err(live_finish_error_message(LiveFinishError::Failure(failure)))
    } else {
        state.lock().await.mark_ending();
        let end_result =
            send_live_payload(&sink, live_activity_end_payload(), "activity end").await;
        match apply_live_end_write_result(&state, end_result).await {
            Ok(()) => wait_for_live_finish(state, notify, audio_bytes, outer_deadline, policy)
                .await
                .map_err(live_finish_error_message),
            Err(error) => Err(error),
        }
    };
    let cleanup = retire_live_session().await;
    if let Err(error) = &cleanup {
        log_live_cleanup_failure(error);
    }
    match (result, cleanup) {
        (Ok(text), _) => Ok(text),
        (Err(error), _) => Err(diag::fail(SCOPE, "finish", error)),
    }
}

async fn stream_close_core() -> Result<(), String> {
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
        .map_err(|error| diag::fail(SCOPE, "close", error))
}

fn build_body(
    config: &AsrProviderConfig,
    hotwords: &[String],
    wav_b64: String,
) -> serde_json::Value {
    let mut audio_transcription_config = serde_json::Map::new();
    let custom_vocabulary = normalize_hotwords(hotwords);
    if !custom_vocabulary.is_empty() {
        audio_transcription_config.insert(
            "customVocabulary".to_string(),
            serde_json::json!(custom_vocabulary),
        );
    }
    if let Some(language) = resolve_language(config) {
        audio_transcription_config
            .insert("languageCodes".to_string(), serde_json::json!([language]));
    }

    let mut generation_config = serde_json::Map::new();
    generation_config.insert("temperature".to_string(), serde_json::json!(0));
    if !audio_transcription_config.is_empty() {
        generation_config.insert(
            "audioTranscriptionConfig".to_string(),
            serde_json::Value::Object(audio_transcription_config),
        );
    }

    serde_json::json!({
        "contents": [{
            "role": "user",
            "parts": [
                { "text": TRANSCRIBE_PROMPT },
                { "inline_data": { "mime_type": "audio/wav", "data": wav_b64 } }
            ]
        }],
        "generationConfig": generation_config
    })
}

fn safe_response_code(value: &str) -> Option<&str> {
    matches!(
        value,
        "STOP"
            | "MAX_TOKENS"
            | "SAFETY"
            | "RECITATION"
            | "LANGUAGE"
            | "OTHER"
            | "BLOCKLIST"
            | "PROHIBITED_CONTENT"
            | "SPII"
            | "IMAGE_SAFETY"
            | "MALFORMED_FUNCTION_CALL"
            | "UNEXPECTED_TOOL_CALL"
            | "FINISH_REASON_UNSPECIFIED"
    )
    .then_some(value)
}

fn status_error_message(status: reqwest::StatusCode) -> String {
    format!(
        "Gemini transcription request returned HTTP status {}",
        status.as_u16()
    )
}

fn status_error(scope: &str, status: reqwest::StatusCode) -> String {
    diag::fail(scope, "http_status", status_error_message(status))
}

fn endpoint(model: &str) -> String {
    let mut url = reqwest::Url::parse(API_BASE).expect("Gemini API base URL must be valid");
    url.path_segments_mut()
        .expect("Gemini API base URL must support path segments")
        .push(&format!("{}:generateContent", model));
    url.to_string()
}

fn build_request(
    api_key: &str,
    model: &str,
    body: &serde_json::Value,
    request_timeout: Duration,
) -> Result<reqwest::Request, String> {
    let client = super::http_client::shared_no_redirect().map_err(str::to_string)?;
    client
        .post(endpoint(model))
        .header("x-goog-api-key", api_key.trim())
        .json(body)
        .timeout(request_timeout)
        .build()
        .map_err(|error| error.to_string())
}

fn parse_response(data: &serde_json::Value) -> Result<String, String> {
    if let Some(reason) = data
        .pointer("/promptFeedback/blockReason")
        .and_then(serde_json::Value::as_str)
    {
        return Err(match safe_response_code(reason) {
            Some(code) => format!("Gemini blocked the request: {}", code),
            None => "Gemini blocked the request".to_string(),
        });
    }

    let candidates = data
        .get("candidates")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "Gemini response has no candidates".to_string())?;
    let candidate = candidates
        .first()
        .ok_or_else(|| "Gemini response has no candidates".to_string())?;
    let finish_reason = candidate
        .get("finishReason")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "Gemini candidate has no finishReason".to_string())?;
    if finish_reason != "STOP" {
        return Err(match safe_response_code(finish_reason) {
            Some(code) => format!("Gemini transcription ended with {}", code),
            None => "Gemini transcription ended with an unsupported finish reason".to_string(),
        });
    }

    let parts = candidate
        .pointer("/content/parts")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "Gemini candidate has no content parts".to_string())?;
    if parts.is_empty() {
        return Err("Gemini candidate returned no content parts".to_string());
    }

    let mut found_transcript_field = false;
    let mut text = String::new();
    for part in parts {
        let transcript = part
            .pointer("/audioTranscription/text")
            .and_then(serde_json::Value::as_str)
            .or_else(|| part.get("text").and_then(serde_json::Value::as_str));
        if let Some(transcript) = transcript {
            found_transcript_field = true;
            text.push_str(transcript);
        }
    }
    if !found_transcript_field {
        return Err(format!(
            "Gemini response parts contain no recognized transcript field"
        ));
    }
    Ok(text.trim().to_string())
}

pub async fn transcribe(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Option<Duration>,
) -> Result<AsrResult, String> {
    if config.provider == "gemini_live" {
        let batch_config = batch_config_for_live(config);
        return transcribe_batch(
            audio_pcm_b64,
            sample_rate,
            &batch_config,
            hotwords,
            request_timeout,
        )
        .await;
    }

    transcribe_batch(
        audio_pcm_b64,
        sample_rate,
        config,
        hotwords,
        request_timeout,
    )
    .await
}

async fn transcribe_batch(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Option<Duration>,
) -> Result<AsrResult, String> {
    if config.api_key.trim().is_empty() {
        return Err(diag::fail_code(
            SCOPE,
            "credentials",
            "provider_bad_key",
            super::connection::missing_key_message("Gemini transcription"),
        ));
    }

    let pcm = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, audio_pcm_b64)
        .map_err(|error| {
            diag::fail(
                SCOPE,
                "decode_b64",
                format!("Failed to decode base64 audio: {}", error),
            )
        })?;
    if pcm.is_empty() {
        diag::empty_result(SCOPE, "Input audio was empty; provider request was skipped");
        return Ok(AsrResult {
            text: String::new(),
            elapsed_ms: 0,
        });
    }

    let model = resolve_model(config);
    let wav = super::wav::pcm_to_wav(&pcm, sample_rate);
    let wav_b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &wav);
    let audio_seconds = pcm.len() as f64 / (sample_rate.max(1) as f64 * 2.0);
    diag::log(
        SCOPE,
        "start",
        &format!(
            "model={} wav_bytes={} audio_sec={:.1} rate={} hotwords={}",
            model,
            wav.len(),
            audio_seconds,
            sample_rate,
            hotwords.len()
        ),
    );

    let body = build_body(config, hotwords, wav_b64);
    let client = super::http_client::shared_no_redirect().map_err(|error| {
        diag::fail(
            SCOPE,
            "client",
            format!(
                "Could not initialize the no-redirect HTTP client: {}",
                error
            ),
        )
    })?;
    let request = build_request(
        &config.api_key,
        &model,
        &body,
        request_timeout.unwrap_or(REQUEST_TIMEOUT),
    )
    .map_err(|error| {
        diag::fail(
            SCOPE,
            "build_request",
            format!("Could not construct Gemini request: {}", error),
        )
    })?;
    let start = Instant::now();
    let response = client
        .execute(request)
        .await
        .map_err(|error| diag::fail(SCOPE, "http_send", format!("Request failed: {}", error)))?;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let status = response.status();
    let http_summary = format!("http={}", status.as_u16());
    if !status.is_success() {
        return Err(status_error(SCOPE, status));
    }

    let response_body = response.text().await.map_err(|error| {
        diag::fail(
            SCOPE,
            "read_body",
            format!("Failed to read response: {}", error),
        )
    })?;
    let data: serde_json::Value = serde_json::from_str(&response_body).map_err(|error| {
        diag::fail(
            SCOPE,
            "parse_json",
            format!("Gemini returned malformed transcription JSON: {}", error),
        )
    })?;
    let text =
        parse_response(&data).map_err(|message| diag::fail(SCOPE, "parse_response", message))?;
    if text.is_empty() {
        diag::empty_result(
            SCOPE,
            &format!(
                "Valid Gemini response contained no transcript model={} audio_sec={:.1} elapsed={}ms [{}] response_bytes={}",
                model,
                audio_seconds,
                elapsed_ms,
                http_summary,
                response_body.len()
            ),
        );
    } else {
        diag::ok(SCOPE, elapsed_ms, text.chars().count());
    }
    Ok(AsrResult { text, elapsed_ms })
}

pub async fn test_connection(config: &AsrProviderConfig) -> TestResult {
    if config.provider == "gemini_live" {
        return test_live_connection(config).await;
    }
    let model = resolve_model(config);
    if config.api_key.trim().is_empty() {
        return super::connection::missing_api_key(
            TEST_SCOPE,
            "Gemini transcription",
            format!("Model: {}", model),
        );
    }

    let silence = super::connection::silence_pcm();
    let wav = super::wav::pcm_to_wav(&silence, 16000);
    let wav_b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &wav);
    let body = build_body(config, &[], wav_b64);
    let start = Instant::now();
    let result = async {
        let client = super::http_client::shared_no_redirect().map_err(|error| {
            format!(
                "Could not initialize the no-redirect HTTP client: {}",
                error
            )
        })?;
        let request = build_request(&config.api_key, &model, &body, REQUEST_TIMEOUT)
            .map_err(|error| format!("Could not construct Gemini request: {}", error))?;
        let response = client
            .execute(request)
            .await
            .map_err(|error| format!("Connection failed: {}", error))?;
        let status = response.status();
        if !status.is_success() {
            return Err(status_error_message(status));
        }
        let body = response
            .text()
            .await
            .map_err(|error| format!("Failed to read response: {}", error))?;
        let data: serde_json::Value = serde_json::from_str(&body)
            .map_err(|error| format!("Gemini returned malformed transcription JSON: {}", error))?;
        parse_response(&data)?;
        Ok::<(), String>(())
    }
    .await;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    match result {
        Ok(()) => super::connection::success_result(elapsed_ms, format!("Model: {}", model)),
        Err(message) => TestResult {
            ok: false,
            message: diag::fail(TEST_SCOPE, "probe", message),
            elapsed_ms,
            detail: format!("Model: {}", model),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(api_key: &str, extra: serde_json::Value) -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "gemini_transcribe".to_string(),
            api_key: api_key.to_string(),
            app_id: String::new(),
            extra,
        }
    }

    #[test]
    fn selected_model_and_fixed_generate_content_endpoint_are_used() {
        assert_eq!(
            resolve_model(&config("key", serde_json::json!({}))),
            DEFAULT_MODEL
        );
        assert_eq!(
            resolve_model(&config(
                "key",
                serde_json::json!({ "model": "gemini-custom-selection" })
            )),
            "gemini-custom-selection"
        );
        assert_eq!(
            endpoint("gemini-3.5-transcribe"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-transcribe:generateContent"
        );
    }

    #[test]
    fn request_places_key_in_header_and_audio_in_inline_wav_json() {
        let request = build_request(
            "secret-gemini-key",
            "gemini-3.5-transcribe",
            &build_body(
                &config("key", serde_json::json!({ "language": "zh" })),
                &[
                    "SayIt".to_string(),
                    " sayit ".to_string(),
                    "Kiro".to_string(),
                ],
                "QUJD".to_string(),
            ),
            REQUEST_TIMEOUT,
        )
        .unwrap();
        assert_eq!(
            request.url().path(),
            "/v1beta/models/gemini-3.5-transcribe:generateContent"
        );
        assert!(!request.url().as_str().contains("secret-gemini-key"));
        assert_eq!(request.headers()["x-goog-api-key"], "secret-gemini-key");
        let body: serde_json::Value =
            serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
        let parts = &body["contents"][0]["parts"];
        assert_eq!(parts.as_array().unwrap().len(), 2);
        assert_eq!(parts[0]["text"], TRANSCRIBE_PROMPT);
        assert_eq!(parts[1]["inline_data"]["mime_type"], "audio/wav");
        assert_eq!(parts[1]["inline_data"]["data"], "QUJD");
        assert_eq!(body["generationConfig"]["temperature"], 0);
        assert_eq!(
            body["generationConfig"]["audioTranscriptionConfig"]["customVocabulary"],
            serde_json::json!(["SayIt", "Kiro"])
        );
        assert_eq!(
            body["generationConfig"]["audioTranscriptionConfig"]["languageCodes"],
            serde_json::json!(["cmn-Hans-CN"])
        );
    }

    #[test]
    fn selected_model_is_encoded_as_a_path_segment_not_a_query_or_custom_url() {
        let model = "gemini-3.5-transcribe?untrusted=value";
        let request =
            build_request("secret-key", model, &serde_json::json!({}), REQUEST_TIMEOUT).unwrap();
        assert!(request.url().query().is_none());
        assert_eq!(
            request.url().host_str(),
            Some("generativelanguage.googleapis.com")
        );
        assert!(request.url().path().contains("%3Funtrusted=value"));
    }

    #[test]
    fn hotwords_are_trimmed_deduplicated_case_insensitively_and_capped() {
        let mut hotwords = vec![" Alpha ".to_string(), "alpha".to_string()];
        hotwords.extend((0..100).map(|index| format!("term-{}", index)));

        let body = build_body(
            &config("key", serde_json::json!({ "language": "auto" })),
            &hotwords,
            "QUJD".to_string(),
        );
        let vocabulary = body["generationConfig"]["audioTranscriptionConfig"]["customVocabulary"]
            .as_array()
            .unwrap();
        let expected = std::iter::once(serde_json::json!("Alpha"))
            .chain((0..99).map(|index| serde_json::json!(format!("term-{}", index))))
            .collect::<Vec<_>>();

        assert_eq!(vocabulary, &expected);
        assert_eq!(vocabulary.len(), HOTWORD_LIMIT);
        assert!(
            body["generationConfig"]["audioTranscriptionConfig"]
                .get("languageCodes")
                .is_none()
        );
    }

    #[test]
    fn empty_hotwords_omit_custom_vocabulary() {
        let body = build_body(
            &config("key", serde_json::json!({ "language": "en" })),
            &["".to_string(), "   ".to_string()],
            "QUJD".to_string(),
        );

        assert_eq!(
            body["generationConfig"]["audioTranscriptionConfig"]["languageCodes"],
            serde_json::json!(["en-US"])
        );
        assert!(
            body["generationConfig"]["audioTranscriptionConfig"]
                .get("customVocabulary")
                .is_none()
        );
    }

    #[test]
    fn language_codes_map_known_values_and_omit_auto_or_empty_values() {
        let cases = [
            ("ru", Some("ru-RU")),
            ("uk", Some("uk-UA")),
            ("en", Some("en-US")),
            ("de", Some("de-DE")),
            ("zh", Some("cmn-Hans-CN")),
            ("auto", None),
            ("", None),
            ("   ", None),
            (" auto ", Some(" auto ")),
            (" en ", Some(" en ")),
            (" pt-BR ", Some(" pt-BR ")),
        ];

        for (language, expected) in cases {
            let body = build_body(
                &config("key", serde_json::json!({ "language": language })),
                &[],
                "QUJD".to_string(),
            );
            let actual = body["generationConfig"]["audioTranscriptionConfig"]
                .get("languageCodes")
                .cloned();
            let expected = expected.map(|language| serde_json::json!([language]));

            assert_eq!(actual, expected, "language input: {language:?}");
        }
    }

    #[test]
    fn response_parser_accepts_dedicated_and_ordinary_text_parts() {
        let dedicated = serde_json::json!({
            "candidates": [{ "finishReason": "STOP", "content": { "parts": [
                { "audioTranscription": { "text": "  hello " } },
                { "audioTranscription": { "text": "world  " } }
            ] } }]
        });
        assert_eq!(parse_response(&dedicated).unwrap(), "hello world");
        let ordinary = serde_json::json!({
            "candidates": [{ "finishReason": "STOP", "content": { "parts": [{ "text": " spoken text " }] } }]
        });
        assert_eq!(parse_response(&ordinary).unwrap(), "spoken text");
    }

    #[test]
    fn a_recognized_empty_transcript_is_genuine_silence() {
        let silent = serde_json::json!({
            "candidates": [{ "finishReason": "STOP", "content": { "parts": [
                { "audioTranscription": { "text": "" } }
            ] } }]
        });
        assert_eq!(parse_response(&silent).unwrap(), "");
    }

    #[test]
    fn safety_blocks_and_unrecognized_or_malformed_responses_are_errors_not_silence() {
        let blocked = serde_json::json!({ "promptFeedback": { "blockReason": "SAFETY" } });
        assert!(parse_response(&blocked).unwrap_err().contains("SAFETY"));
        let unknown = serde_json::json!({
            "candidates": [{ "finishReason": "STOP", "content": { "parts": [{ "unexpected": "shape" }] } }]
        });
        assert!(
            parse_response(&unknown)
                .unwrap_err()
                .contains("no recognized transcript field")
        );
        assert!(parse_response(&serde_json::json!({})).is_err());
        let truncated = serde_json::json!({
            "candidates": [{ "finishReason": "MAX_TOKENS", "content": { "parts": [{ "text": "partial" }] } }]
        });
        assert!(
            parse_response(&truncated)
                .unwrap_err()
                .contains("MAX_TOKENS")
        );
    }

    #[test]
    fn provider_controlled_block_and_finish_reasons_are_not_returned_as_error_text() {
        let marker = "private-transcript-marker";
        let blocked = serde_json::json!({
            "promptFeedback": { "blockReason": marker }
        });
        let error = parse_response(&blocked).unwrap_err();
        assert!(!error.contains(marker));

        let unusual_finish_reason = serde_json::json!({
            "candidates": [{
                "finishReason": marker,
                "content": { "parts": [{ "text": "" }] }
            }]
        });
        let error = parse_response(&unusual_finish_reason).unwrap_err();
        assert!(!error.contains(marker));
    }

    #[tokio::test]
    async fn missing_api_key_fails_before_request() {
        let error = transcribe(
            "AQID",
            16000,
            &config("  ", serde_json::json!({})),
            &[],
            None,
        )
        .await
        .unwrap_err();
        assert!(error.contains("API Key"));
    }

    #[tokio::test]
    async fn connection_test_reports_the_selected_model_when_key_is_missing() {
        let result = test_connection(&config(
            "  ",
            serde_json::json!({ "model": "gemini-selected-model" }),
        ))
        .await;
        assert!(!result.ok);
        assert!(result.message.contains("API Key"));
        assert!(result.detail.contains("gemini-selected-model"));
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

    #[tokio::test]
    async fn synthetic_http_error_body_is_not_exposed_in_gemini_error() {
        let marker = "server-echoed-private-transcript-marker";
        let (url, server) =
            super::super::http_client::test_support::spawn_response_server(401, marker.to_string());
        let response = super::super::http_client::shared_no_redirect()
            .unwrap()
            .get(url)
            .send()
            .await
            .unwrap();
        let status = response.status();
        let response_body = response.text().await.unwrap();
        let error = status_error(SCOPE, status);
        let _request = server.join().unwrap();
        assert!(response_body.contains(marker));
        assert!(error.contains("401"));
        assert!(!error.contains(marker));
        assert!(!error.contains("response-header-marker"));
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

        assert_eq!(body["setup"]["model"], "models/gemini-3.5-transcribe-live");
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

    #[test]
    fn gemini_live_ready_recordings_remove_the_live_model_override_for_batch() {
        let config = live_config(
            "key",
            serde_json::json!({ "model": "custom-live", "language": "ru" }),
        );
        let batch = batch_config_for_live(&config);
        assert_eq!(batch.provider, "gemini_live");
        assert_eq!(batch.extra["language"], "ru");
        assert!(batch.extra.get("model").is_none());
        assert_eq!(resolve_model(&batch), DEFAULT_MODEL);
        let body = build_body(&batch, &[], "wav-data".to_string());
        let request =
            build_request("key", &resolve_model(&batch), &body, Duration::from_secs(5)).unwrap();
        assert_eq!(
            request.url().as_str(),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-transcribe:generateContent"
        );
        assert!(!request.url().as_str().contains("BidiGenerateContent"));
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
        for (status, category) in [
            (400, "request"),
            (401, "API key or permission"),
            (403, "API key or permission"),
            (404, "model"),
            (429, "quota"),
            (500, "unavailable"),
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
            assert!(
                error
                    .to_ascii_lowercase()
                    .contains(&category.to_ascii_lowercase()),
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
        for (payload, category) in [
            (
                serde_json::json!({"error":{"code":401,"message":"private-key-marker"}}),
                "API key or permission",
            ),
            (
                serde_json::json!({"error":{"code":404,"message":"private-model-marker"}}),
                "model",
            ),
            (
                serde_json::json!({"error":{"status":"RESOURCE_EXHAUSTED","message":"private-quota-marker"}}),
                "quota",
            ),
            (
                serde_json::json!({"error":{"code":503,"message":"private-outage-marker"}}),
                "unavailable",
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
            assert!(
                error
                    .to_ascii_lowercase()
                    .contains(&category.to_ascii_lowercase())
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
            LiveMessage::Error(LiveErrorCategory::Credentials)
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
        let result =
            apply_live_end_write_result(&state, Err("wire write failed".to_string())).await;
        assert!(result.is_err());
        let state = state.lock().await;
        assert!(!state.confirmed);
        assert!(state.failure.is_some());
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
        let request = build_live_request("fake/key?value&more").unwrap();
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
        assert_eq!(LIVE_FRAME_BYTES, 3200);
        assert_eq!(LIVE_MAX_SEND_PCM_BYTES, 384_000);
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

    #[tokio::test]
    async fn live_batch_empty_audio_returns_without_connecting() {
        let result = transcribe(
            "",
            16_000,
            &live_config("fake-key", serde_json::json!({})),
            &[],
            Some(Duration::from_millis(100)),
        )
        .await
        .unwrap();
        assert_eq!(result.text, "");
        assert_eq!(result.elapsed_ms, 0);
    }
}
