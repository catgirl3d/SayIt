use super::diag;
use super::types::{AsrProviderConfig, AsrResult, TestResult};
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite;
use tungstenite::client::IntoClientRequest;

const API_BASE: &str = "https://generativelanguage.googleapis.com/v1beta/models";
const DEFAULT_MODEL: &str = "gemini-3.5-transcribe";
const SCOPE: &str = "gemini/asr";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const TRANSCRIBE_PROMPT: &str = "Transcribe this audio verbatim. Output only the transcript text with natural punctuation. Do not add explanations, prefixes, quotation marks, timestamps, or speaker labels. If the audio contains no intelligible speech, output nothing at all.";
const HOTWORD_LIMIT: usize = 100;
const LIVE_DEFAULT_MODEL: &str = "gemini-3.5-transcribe-live";
const LIVE_WS_BASE: &str = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const LIVE_FRAME_BYTES: usize = 3200;
const LIVE_MAX_SEND_PCM_BYTES: usize = 384_000;
const LIVE_MAX_AUDIO_BYTES: usize = 19_200_000;
const LIVE_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const LIVE_SETUP_TIMEOUT: Duration = Duration::from_secs(15);
const LIVE_WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const LIVE_FINISH_TIMEOUT: Duration = Duration::from_secs(15);
const LIVE_POST_END_DRAIN_TIMEOUT: Duration = Duration::from_millis(750);
const LIVE_ONESHOT_DRAIN_TIMEOUT: Duration = Duration::from_secs(30);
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

fn build_live_setup(
    config: &AsrProviderConfig,
    hotwords: &[String],
    manual_vad: bool,
) -> serde_json::Value {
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

    let mut setup = serde_json::json!({
        "model": live_model_resource(&resolve_live_model(config)),
        "generationConfig": { "responseModalities": ["TEXT"] },
        "inputAudioTranscription": input_audio_transcription,
    });
    if manual_vad {
        setup["realtimeInputConfig"] = serde_json::json!({
            "automaticActivityDetection": { "disabled": true }
        });
    }
    serde_json::json!({ "setup": setup })
}

fn build_live_stream_setup(config: &AsrProviderConfig, hotwords: &[String]) -> serde_json::Value {
    build_live_setup(config, hotwords, true)
}

fn live_activity_start_payload() -> serde_json::Value {
    serde_json::json!({ "realtimeInput": { "activityStart": {} } })
}

fn live_activity_end_payload() -> serde_json::Value {
    serde_json::json!({ "realtimeInput": { "activityEnd": {} } })
}

fn live_request_url(api_key: &str) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(LIVE_WS_BASE)
        .map_err(|_| "Could not build the Gemini Live WebSocket URL".to_string())?;
    url.query_pairs_mut().append_pair("key", api_key.trim());
    Ok(url)
}

fn build_live_request(api_key: &str) -> Result<tungstenite::http::Request<()>, String> {
    let url = live_request_url(api_key)?;
    url.as_str()
        .into_client_request()
        .map_err(|_| "Could not build the Gemini Live WebSocket request".to_string())
}

fn redact_live_error(message: &str, api_key: &str) -> String {
    let mut redacted = message.to_string();
    let key = api_key.trim();
    if !key.is_empty() {
        if let Ok(url) = live_request_url(key) {
            redacted = redacted.replace(url.as_str(), "[redacted-url]");
            if let Some(query) = url.query() {
                if let Some(encoded_key) = query.strip_prefix("key=") {
                    redacted = redacted.replace(encoded_key, "[redacted]");
                }
            }
        }
        redacted = redacted.replace(key, "[redacted]");
    }
    redacted.replace(LIVE_WS_BASE, "[redacted-url]")
}

fn sanitize_live_server_error(_message: &str) -> String {
    "Gemini Live server error".to_string()
}

#[derive(Debug, PartialEq, Eq)]
enum LiveMessage {
    SetupComplete,
    Content {
        interim: Option<String>,
        final_text: Option<String>,
        turn_complete: bool,
    },
    Error(String),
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
        let message = error
            .get("message")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("Gemini Live server error")
            .to_string();
        return LiveMessage::Error(message);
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
    if !recognized {
        LiveMessage::Ignored
    } else {
        LiveMessage::Content {
            interim,
            final_text,
            turn_complete,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum LiveFailure {
    Server(String),
    Transport(String),
    Closed,
    Malformed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum LiveFinishError {
    Failure(LiveFailure),
    UnconfirmedInterim,
    Timeout,
}

struct LiveState {
    committed: String,
    interim: String,
    separator: String,
    end_sent: bool,
    confirmed: bool,
    confirmed_at: Option<Instant>,
    finalized_since_end: bool,
    interim_seen_since_end: bool,
    failure: Option<LiveFailure>,
}

impl LiveState {
    fn new(separator: &str) -> Self {
        Self {
            committed: String::new(),
            interim: String::new(),
            separator: separator.to_string(),
            end_sent: false,
            confirmed: false,
            confirmed_at: None,
            finalized_since_end: false,
            interim_seen_since_end: false,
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

    fn mark_end_sent(&mut self) {
        self.end_sent = true;
        self.interim_seen_since_end = false;
    }

    fn apply_message(&mut self, message: LiveMessage, _api_key: &str) -> Option<String> {
        match message {
            LiveMessage::SetupComplete | LiveMessage::Ignored => None,
            LiveMessage::Content {
                interim,
                final_text,
                turn_complete,
            } => {
                if let Some(final_text) = final_text {
                    if self.end_sent {
                        self.finalized_since_end = true;
                    }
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
                    if self.end_sent && !interim.trim().is_empty() {
                        self.interim_seen_since_end = true;
                    }
                    self.interim = interim;
                }
                if turn_complete {
                    if self.end_sent {
                        self.confirmed = true;
                        self.confirmed_at = Some(Instant::now());
                    }
                }
                Some(self.display())
            }
            LiveMessage::Error(message) => {
                self.failure = Some(LiveFailure::Server(sanitize_live_server_error(&message)));
                None
            }
            LiveMessage::Malformed => {
                self.failure = Some(LiveFailure::Malformed);
                None
            }
        }
    }

    fn finish(&self, timed_out: bool) -> Result<Option<String>, LiveFinishError> {
        self.finish_after_end(timed_out, false)
    }

    fn finish_after_end(
        &self,
        timed_out: bool,
        allow_late_final: bool,
    ) -> Result<Option<String>, LiveFinishError> {
        if let Some(failure) = &self.failure {
            return Err(LiveFinishError::Failure(failure.clone()));
        }
        if self.confirmed {
            return Ok(Some(self.committed.clone()));
        }
        if allow_late_final && self.finalized_since_end && self.interim.is_empty() {
            return Ok(Some(self.committed.clone()));
        }
        if timed_out {
            if !self.interim.is_empty() {
                return Err(LiveFinishError::UnconfirmedInterim);
            }
            return Ok(Some(self.committed.clone()));
        }
        Ok(None)
    }

    fn finish_before(&self, deadline: Instant) -> Result<Option<String>, LiveFinishError> {
        if let Some(failure) = &self.failure {
            return Err(LiveFinishError::Failure(failure.clone()));
        }
        if self
            .confirmed_at
            .is_some_and(|confirmed_at| confirmed_at <= deadline)
        {
            return Ok(Some(self.committed.clone()));
        }
        Err(LiveFinishError::Timeout)
    }
}

fn live_finish_timeout(interim_empty: bool) -> Duration {
    if interim_empty {
        LIVE_POST_END_DRAIN_TIMEOUT
    } else {
        LIVE_FINISH_TIMEOUT
    }
}

fn preserve_live_recognition_result(
    recognition: Result<String, String>,
    _cleanup: Result<(), String>,
) -> Result<String, String> {
    recognition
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

fn live_drain_is_strict_after_interim(_interim_seen_since_end: bool) -> bool {
    _interim_seen_since_end
}

fn live_end_write_failure_message(state: &mut LiveState, write_error: String) -> String {
    if let Some(failure) = &state.failure {
        return live_finish_error_message(LiveFinishError::Failure(failure.clone()));
    }
    state.failure = Some(LiveFailure::Transport(
        "Gemini Live audio end write failed".to_string(),
    ));
    write_error
}

fn log_live_cleanup_failure(error: &str) {
    diag::log(SCOPE, "cleanup_failed", &redact_live_error(error, ""));
}

fn validate_live_sample_rate(sample_rate: u32) -> Result<(), String> {
    if sample_rate == 16_000 {
        Ok(())
    } else {
        Err("Gemini Live requires 16 kHz audio".to_string())
    }
}

fn validate_live_audio_length(pcm_bytes: usize) -> Result<(), String> {
    if pcm_bytes <= LIVE_MAX_AUDIO_BYTES {
        Ok(())
    } else {
        Err("Gemini Live audio cannot exceed 600 seconds".to_string())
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
        Err("Gemini Live audio cannot exceed 600 seconds".to_string())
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
                        "mimeType": "audio/pcm;rate=16000"
                    }
                }
            })
        })
        .collect()
}

async fn transcribe_live(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Option<Duration>,
) -> Result<AsrResult, String> {
    validate_live_api_key(&config.api_key)
        .map_err(|message| diag::fail_code(SCOPE, "credentials", "provider_bad_key", message))?;
    validate_live_sample_rate(sample_rate)
        .map_err(|message| diag::fail(SCOPE, "sample_rate", message))?;

    use base64::Engine;
    let pcm = base64::engine::general_purpose::STANDARD
        .decode(audio_pcm_b64)
        .map_err(|error| {
            diag::fail(
                SCOPE,
                "decode_b64",
                format!("Failed to decode Gemini Live audio: {}", error),
            )
        })?;
    if pcm.is_empty() {
        diag::empty_result(
            SCOPE,
            "Gemini Live input audio was empty; provider request was skipped",
        );
        return Ok(AsrResult {
            text: String::new(),
            elapsed_ms: 0,
        });
    }
    if pcm.len() % 2 != 0 {
        return Err(diag::fail(
            SCOPE,
            "audio_alignment",
            "Gemini Live PCM audio must contain complete 16-bit samples".to_string(),
        ));
    }
    validate_live_audio_length(pcm.len())
        .map_err(|message| diag::fail(SCOPE, "audio_length", message))?;

    let model = resolve_live_model(config);
    let audio_seconds = pcm.len() as f64 / 32_000.0;
    let normalized_hotwords = normalize_hotwords(hotwords);
    diag::log(
        SCOPE,
        "live_start",
        &format!(
            "model={} audio_sec={:.1} hotwords={}",
            model,
            audio_seconds,
            normalized_hotwords.len()
        ),
    );

    let start = Instant::now();
    let request_deadline = Instant::now() + request_timeout.unwrap_or(LIVE_REQUEST_TIMEOUT);
    let text = live_oneshot_exchange(&pcm, config, &normalized_hotwords, request_deadline)
        .await
        .map_err(|message| diag::fail(SCOPE, "live_exchange", message))?;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    diag::log(
        SCOPE,
        "live_complete",
        &format!(
            "model={} audio_sec={:.1} hotwords={}",
            model,
            audio_seconds,
            normalized_hotwords.len()
        ),
    );
    Ok(AsrResult { text, elapsed_ms })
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

async fn connect_live_socket(api_key: &str) -> Result<LiveWsStream, String> {
    let request = build_live_request(api_key)?;
    tokio_tungstenite::connect_async(request)
        .await
        .map(|(stream, _)| stream)
        .map_err(|_| {
            diag::fail(
                SCOPE,
                "connect",
                "Failed to connect to Gemini Live".to_string(),
            )
        })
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
    manual_vad: bool,
) -> Result<(), String> {
    let setup_body = if manual_vad {
        build_live_stream_setup(config, hotwords)
    } else {
        build_live_setup(config, hotwords, false)
    };
    let setup = serde_json::to_string(&setup_body)
        .map_err(|_| "Could not encode the Gemini Live setup message".to_string())?;
    tokio::time::timeout(
        LIVE_WRITE_TIMEOUT,
        ws.send(tungstenite::Message::Text(setup.into())),
    )
    .await
    .map_err(|_| "Timed out sending the Gemini Live setup message".to_string())?
    .map_err(|_| "Failed to send the Gemini Live setup message".to_string())?;

    while let Some(message) = ws.next().await {
        let message = message
            .map_err(|_| "Gemini Live failed while waiting for setup confirmation".to_string())?;
        let Some(raw) = message_text(message).map_err(|failure| match failure {
            LiveFailure::Closed => "Gemini Live closed before setup confirmation".to_string(),
            LiveFailure::Malformed => "Gemini Live returned malformed setup data".to_string(),
            LiveFailure::Server(_) | LiveFailure::Transport(_) => {
                "Gemini Live failed while waiting for setup confirmation".to_string()
            }
        })?
        else {
            continue;
        };
        match parse_live_message(&raw) {
            LiveMessage::SetupComplete => return Ok(()),
            LiveMessage::Error(message) => {
                return Err(diag::fail(
                    SCOPE,
                    "setup",
                    sanitize_live_server_error(&message),
                ));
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
    Err("Gemini Live closed before setup confirmation".to_string())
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

fn live_request_timeout_error() -> String {
    "Gemini Live transcription timed out".to_string()
}

fn remaining_live_time(deadline: Instant) -> Duration {
    deadline.saturating_duration_since(Instant::now())
}

async fn send_live_payload_until(
    sink: &Arc<Mutex<LiveWsSink>>,
    payload: serde_json::Value,
    stage: &str,
    deadline: Instant,
) -> Result<(), String> {
    tokio::time::timeout(
        remaining_live_time(deadline),
        send_live_payload(sink, payload, stage),
    )
    .await
    .map_err(|_| live_request_timeout_error())??;
    Ok(())
}

async fn run_live_reader(
    mut stream: SplitStream<LiveWsStream>,
    state: Arc<Mutex<LiveState>>,
    api_key: String,
    app: Option<AppHandle>,
    active: Arc<AtomicBool>,
) {
    while let Some(message) = stream.next().await {
        let parsed = match message {
            Ok(message) => match message_text(message) {
                Ok(Some(raw)) => parse_live_message(&raw),
                Ok(None) => continue,
                Err(failure) => {
                    let mut state = state.lock().await;
                    if active.load(Ordering::SeqCst) {
                        state.failure = Some(failure);
                    }
                    break;
                }
            },
            Err(_) => {
                let mut state = state.lock().await;
                if active.load(Ordering::SeqCst) {
                    state.failure = Some(LiveFailure::Transport(
                        "Gemini Live WebSocket reader failed".to_string(),
                    ));
                }
                break;
            }
        };

        let (display, should_stop) = {
            let mut state = state.lock().await;
            let display = state.apply_message(parsed, &api_key);
            let should_stop = state.failure.is_some() || state.confirmed;
            (display, should_stop)
        };
        if let (Some(app), Some(display)) = (&app, display) {
            if active.load(Ordering::SeqCst) {
                let _ = app.emit(
                    "asr-partial",
                    serde_json::json!({ "text": display, "provider": "gemini_live" }),
                );
            }
        }
        if should_stop {
            active.store(false, Ordering::SeqCst);
            break;
        }
    }

    if active.swap(false, Ordering::SeqCst) {
        let mut state = state.lock().await;
        if state.failure.is_none() && !state.confirmed {
            state.failure = Some(LiveFailure::Closed);
        }
    }
}

fn live_finish_error_message(error: LiveFinishError) -> String {
    match error {
        LiveFinishError::UnconfirmedInterim => {
            "Gemini Live ended with an unconfirmed interim transcript; retry the full recording"
                .to_string()
        }
        LiveFinishError::Failure(LiveFailure::Server(message)) => message,
        LiveFinishError::Failure(LiveFailure::Transport(_)) => {
            "Gemini Live transport failed before turn completion".to_string()
        }
        LiveFinishError::Failure(LiveFailure::Closed) => {
            "Gemini Live closed before turn completion".to_string()
        }
        LiveFinishError::Failure(LiveFailure::Malformed) => {
            "Gemini Live returned malformed server data".to_string()
        }
        LiveFinishError::Timeout => "Gemini Live transcription timed out".to_string(),
    }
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

async fn live_oneshot_exchange(
    pcm: &[u8],
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_deadline: Instant,
) -> Result<String, String> {
    let mut ws = tokio::time::timeout(
        remaining_live_time(request_deadline),
        connect_live_socket(&config.api_key),
    )
    .await
    .map_err(|_| live_request_timeout_error())??;
    let setup_result = tokio::time::timeout(
        remaining_live_time(request_deadline),
        configure_live_socket(&mut ws, config, hotwords, true),
    )
    .await;
    match setup_result {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            let _ = tokio::time::timeout(
                std::cmp::min(remaining_live_time(request_deadline), LIVE_CLOSE_TIMEOUT),
                ws.close(None),
            )
            .await;
            return Err(error);
        }
        Err(_) => {
            let _ = tokio::time::timeout(
                std::cmp::min(remaining_live_time(request_deadline), LIVE_CLOSE_TIMEOUT),
                ws.close(None),
            )
            .await;
            return Err(live_request_timeout_error());
        }
    }

    let (sink, stream) = ws.split();
    let sink = Arc::new(Mutex::new(sink));
    let state = Arc::new(Mutex::new(LiveState::new(live_separator_for_language(
        resolve_language(config).as_deref(),
    ))));
    let active = Arc::new(AtomicBool::new(true));
    let reader = tokio::spawn(run_live_reader(
        stream,
        state.clone(),
        config.api_key.trim().to_string(),
        None,
        active.clone(),
    ));
    let mut reader = LiveReaderGuard::new(reader);

    let exchange = async {
        send_live_payload_until(
            &sink,
            live_activity_start_payload(),
            "activity start",
            request_deadline,
        )
        .await?;
        for audio in build_live_audio_messages(pcm) {
            if let Some(failure) = state.lock().await.failure.clone() {
                return Err(live_finish_error_message(LiveFinishError::Failure(failure)));
            }
            send_live_payload_until(&sink, audio, "audio", request_deadline).await?;
        }
        state.lock().await.mark_end_sent();
        let end_result = send_live_payload_until(
            &sink,
            live_activity_end_payload(),
            "activity end",
            request_deadline,
        )
        .await;
        record_live_end_signal_result(&mut *state.lock().await, end_result)?;
        let end_sent_at = Instant::now();
        let one_shot_deadline = end_sent_at + LIVE_ONESHOT_DRAIN_TIMEOUT;
        let drain_deadline = std::cmp::min(request_deadline, one_shot_deadline);
        let request_deadline_is_first = request_deadline <= one_shot_deadline;

        loop {
            let decision = {
                let current = state.lock().await;
                if Instant::now() >= drain_deadline {
                    if request_deadline_is_first {
                        current
                            .finish_before(request_deadline)
                            .map(|text| Some(text.unwrap_or_default()))
                            .map_err(live_finish_error_message)
                    } else {
                        current
                            .finish(true)
                            .map(|text| Some(text.unwrap_or_default()))
                            .map_err(live_finish_error_message)
                    }
                } else {
                    current.finish(false).map_err(live_finish_error_message)
                }
            };
            match decision {
                Ok(Some(text)) => return Ok(text),
                Ok(None) => {
                    let sleep_for = std::cmp::min(
                        Duration::from_millis(20),
                        remaining_live_time(drain_deadline),
                    );
                    tokio::time::sleep(sleep_for).await;
                }
                Err(error) => return Err(error),
            }
        }
    }
    .await;
    let cleanup = retire_live_parts(sink, active, &mut reader, Some(request_deadline)).await;
    if let Err(error) = &cleanup {
        log_live_cleanup_failure(error);
    }
    preserve_live_recognition_result(exchange, cleanup)
}

async fn test_live_connection(config: &AsrProviderConfig) -> TestResult {
    if config.api_key.trim().is_empty() {
        return super::connection::missing_api_key(
            SCOPE,
            "Gemini Live ASR",
            format!("Model: {}", resolve_live_model(config)),
        );
    }
    let model = resolve_live_model(config);
    let start = Instant::now();
    let result = tokio::time::timeout(super::connection::TEST_TIMEOUT, async {
        let mut ws = connect_live_socket(&config.api_key).await?;
        configure_live_socket(&mut ws, config, &[], true).await?;
        tokio::time::timeout(LIVE_CLOSE_TIMEOUT, ws.close(None))
            .await
            .map_err(|_| "Timed out closing the Gemini Live connection".to_string())?
            .map_err(|_| "Failed to close the Gemini Live connection".to_string())?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|_| "Timed out connecting to Gemini Live".to_string())
    .and_then(|result| result);
    let elapsed_ms = start.elapsed().as_millis() as u64;
    match result {
        Ok(()) => super::connection::success_result(elapsed_ms, format!("Model: {}", model)),
        Err(message) => TestResult {
            ok: false,
            message,
            elapsed_ms,
            detail: String::new(),
        },
    }
}

#[tauri::command]
pub async fn gemini_stream_open(
    app: AppHandle,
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
    let mut ws = tokio::time::timeout(LIVE_CONNECT_TIMEOUT, connect_live_socket(&config.api_key))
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
        configure_live_socket(&mut ws, &config, &hotwords, true),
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
    let reader = tokio::spawn(run_live_reader(
        stream,
        state.clone(),
        config.api_key.trim().to_string(),
        Some(app),
        active.clone(),
    ));
    let mut reader = LiveReaderGuard::new(reader);
    let session_sink = sink.clone();
    let mut current = LIVE_SESSION.lock().await;
    *current = Some(LiveSession {
        sink,
        state,
        active,
        sent_pcm_bytes: 0,
        reader: reader.take(),
    });
    drop(current);
    if let Err(error) = send_live_payload(
        &session_sink,
        live_activity_start_payload(),
        "activity start",
    )
    .await
    {
        let cleanup = retire_live_session().await;
        if let Err(cleanup_error) = cleanup {
            log_live_cleanup_failure(&cleanup_error);
        }
        return Err(diag::fail(SCOPE, "activity_start", error));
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

#[tauri::command]
pub async fn gemini_stream_send(pcm_b64: String) -> Result<(), String> {
    if pcm_b64.len() > LIVE_MAX_SEND_BASE64_BYTES {
        return Err(diag::fail(
            SCOPE,
            "audio_chunk_too_large",
            "Gemini Live audio chunk exceeds 384000 PCM bytes".to_string(),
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
            "Gemini Live audio chunk exceeds 384000 PCM bytes".to_string(),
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
    let mut current = LIVE_SESSION.lock().await;
    let session = current.as_ref().ok_or_else(|| {
        diag::fail(
            SCOPE,
            "send_without_session",
            "Gemini Live session is not open".to_string(),
        )
    })?;
    if !session.active.load(Ordering::SeqCst) {
        return Err(diag::fail(
            SCOPE,
            "send_without_session",
            "Gemini Live session is not open".to_string(),
        ));
    }
    if let Some(failure) = session.state.lock().await.failure.clone() {
        return Err(diag::fail(
            SCOPE,
            "send_without_session",
            live_finish_error_message(LiveFinishError::Failure(failure)),
        ));
    }
    validate_live_session_audio_length(session.sent_pcm_bytes, pcm.len())
        .map_err(|message| diag::fail(SCOPE, "audio_length", message))?;
    for payload in build_live_audio_messages(&pcm) {
        if let Err(error) = send_live_payload(&session.sink, payload, "audio").await {
            session.active.store(false, Ordering::SeqCst);
            session.state.lock().await.failure = Some(LiveFailure::Transport(
                "Gemini Live audio write failed".to_string(),
            ));
            return Err(diag::fail(SCOPE, "send_audio", error));
        }
    }
    let session = current.as_mut().expect("session checked above");
    session.sent_pcm_bytes += pcm.len();
    Ok(())
}

#[tauri::command]
pub async fn gemini_stream_finish() -> Result<String, String> {
    let _lifecycle = LIVE_LIFECYCLE.lock().await;
    let (sink, state, active) = {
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
            session.active.clone(),
        )
    };

    let should_send_end = {
        let state = state.lock().await;
        if state.failure.is_some() { false } else { true }
    };
    let mut verdict = if !should_send_end {
        let failure = state
            .lock()
            .await
            .failure
            .clone()
            .expect("failure checked above");
        Some(Err(live_finish_error_message(LiveFinishError::Failure(
            failure,
        ))))
    } else {
        let end_result =
            send_live_payload(&sink, live_activity_end_payload(), "activity end").await;
        match apply_live_end_write_result(&state, end_result).await {
            Ok(()) => None,
            Err(error) => {
                active.store(false, Ordering::SeqCst);
                Some(Err(error))
            }
        }
    };

    if verdict.is_none() {
        let end_sent_at = Instant::now();
        let initial_interim_empty = {
            let current = state.lock().await;
            current.interim.is_empty()
                && !live_drain_is_strict_after_interim(current.interim_seen_since_end)
        };
        let mut short_phase = initial_interim_empty;
        let mut deadline = end_sent_at + live_finish_timeout(initial_interim_empty);
        loop {
            let (decision, strict_interim_seen) = {
                let current = state.lock().await;
                (
                    current.finish_after_end(false, short_phase),
                    current.interim_seen_since_end,
                )
            };
            if short_phase && live_drain_is_strict_after_interim(strict_interim_seen) {
                short_phase = false;
                deadline = end_sent_at + LIVE_FINISH_TIMEOUT;
                continue;
            }
            match decision {
                Ok(Some(text)) => {
                    verdict = Some(Ok(text));
                    break;
                }
                Ok(None) if Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Ok(None) => {
                    verdict = Some(
                        state
                            .lock()
                            .await
                            .finish(true)
                            .map(|text| text.unwrap_or_default())
                            .map_err(live_finish_error_message),
                    );
                    break;
                }
                Err(error) => {
                    verdict = Some(Err(live_finish_error_message(error)));
                    break;
                }
            }
        }
    }

    let result = verdict.expect("finish verdict");
    let cleanup = retire_live_session().await;
    if let Err(error) = &cleanup {
        log_live_cleanup_failure(error);
    }
    preserve_live_recognition_result(result, cleanup)
        .map_err(|error| diag::fail(SCOPE, "finish", error))
}

#[tauri::command]
pub async fn gemini_stream_close() -> Result<(), String> {
    let _lifecycle = LIVE_LIFECYCLE.lock().await;
    retire_live_session().await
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
        return transcribe_live(
            audio_pcm_b64,
            sample_rate,
            config,
            hotwords,
            request_timeout,
        )
        .await;
    }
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
            "gemini/asr-test",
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
            message: diag::fail("gemini/asr-test", "probe", message),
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
            false,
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
            false,
        );
        let transcription = &body["setup"]["inputAudioTranscription"];
        assert!(transcription.get("languageCodes").is_none());
        assert!(transcription.get("customVocabulary").is_none());
        assert!(body["setup"].get("realtimeInputConfig").is_none());
    }

    #[test]
    fn live_setup_uses_the_custom_model_as_a_resource_name() {
        let body = build_live_setup(
            &live_config("key", serde_json::json!({ "model": "custom-live" })),
            &[],
            false,
        );
        assert_eq!(body["setup"]["model"], "models/custom-live");
    }

    #[test]
    fn one_shot_setup_disables_automatic_vad() {
        let body = build_live_setup(&live_config("key", serde_json::json!({})), &[], true);
        assert_eq!(
            body["setup"]["realtimeInputConfig"]["automaticActivityDetection"]["disabled"],
            true
        );
    }

    #[test]
    fn streaming_setup_disables_automatic_vad() {
        let body = build_live_stream_setup(&live_config("key", serde_json::json!({})), &[]);
        assert_eq!(
            body["setup"]["realtimeInputConfig"]["automaticActivityDetection"]["disabled"],
            true
        );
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
    fn live_error_redaction_removes_key_and_handshake_url() {
        let key = "fake/key?value&more";
        let url = build_live_request(key).unwrap().uri().to_string();
        let message = format!("handshake failed for {url}; key={key}");
        let redacted = redact_live_error(&message, key);

        assert!(!redacted.contains(key));
        assert!(!redacted.contains(&url));
        assert!(redacted.contains("redacted"));
    }

    #[test]
    fn live_server_errors_do_not_expose_provider_message_bodies() {
        let sanitized = sanitize_live_server_error("quota; transcript=private marker");
        assert_eq!(sanitized, "Gemini Live server error");
        assert!(!sanitized.contains("private marker"));
    }

    #[test]
    fn live_parser_and_state_handle_setup_interim_final_separator_and_turn_boundary() {
        assert_eq!(
            parse_live_message(r#"{"setupComplete":{}}"#),
            LiveMessage::SetupComplete
        );
        assert_eq!(
            parse_live_message(
                r#"{"serverContent":{"interimInputTranscription":{"text":"hello"}}}"#
            ),
            LiveMessage::Content {
                interim: Some("hello".to_string()),
                final_text: None,
                turn_complete: false,
            }
        );

        let mut state = LiveState::new("");
        assert_eq!(
            state.apply_message(
                parse_live_message(r#"{"serverContent":{"inputTranscription":{"text":"你"}}}"#),
                "key",
            ),
            Some("你".to_string())
        );
        assert_eq!(
            state.apply_message(
                parse_live_message(r#"{"serverContent":{"inputTranscription":{"text":"好"}}}"#),
                "key",
            ),
            Some("你好".to_string())
        );
        state.mark_end_sent();
        state.apply_message(
            parse_live_message(r#"{"serverContent":{"turnComplete":true}}"#),
            "key",
        );
        assert_eq!(state.finish(false), Ok(Some("你好".to_string())));
    }

    #[test]
    fn live_interim_is_a_snapshot_and_final_clears_it_before_displaying() {
        let mut state = LiveState::new(" ");
        state.apply_message(
            LiveMessage::Content {
                interim: Some("first".to_string()),
                final_text: None,
                turn_complete: false,
            },
            "key",
        );
        assert_eq!(
            state.apply_message(
                LiveMessage::Content {
                    interim: Some("second".to_string()),
                    final_text: None,
                    turn_complete: false,
                },
                "key",
            ),
            Some("second".to_string())
        );
        assert_eq!(
            state.apply_message(
                LiveMessage::Content {
                    interim: None,
                    final_text: Some("final".to_string()),
                    turn_complete: false,
                },
                "key",
            ),
            Some("final".to_string())
        );
        assert_eq!(state.finish(true), Ok(Some("final".to_string())));
    }

    #[test]
    fn live_parser_rejects_malformed_messages_and_preserves_server_errors_and_close() {
        assert_eq!(parse_live_message("not-json"), LiveMessage::Malformed);
        assert_eq!(
            parse_live_message(r#"{"serverContent":{"inputTranscription":{"text":7}}}"#),
            LiveMessage::Malformed
        );
        assert_eq!(
            parse_live_message(r#"{"error":{"message":"quota"}}"#),
            LiveMessage::Error("quota".to_string())
        );

        let mut state = LiveState::new(" ");
        state.apply_message(LiveMessage::Error("server failure".to_string()), "key");
        assert_eq!(
            state.finish(false),
            Err(LiveFinishError::Failure(LiveFailure::Server(
                "Gemini Live server error".to_string()
            )))
        );
        let mut closed = LiveState::new(" ");
        closed.apply_message(
            LiveMessage::Content {
                interim: None,
                final_text: Some("committed".to_string()),
                turn_complete: false,
            },
            "key",
        );
        closed.failure = Some(LiveFailure::Closed);
        assert_eq!(
            closed.finish(false),
            Err(LiveFinishError::Failure(LiveFailure::Closed))
        );
    }

    #[test]
    fn live_finish_timeout_returns_only_committed_text_without_partial() {
        let mut state = LiveState::new(" ");
        state.apply_message(
            LiveMessage::Content {
                interim: None,
                final_text: Some("committed".to_string()),
                turn_complete: false,
            },
            "key",
        );
        assert_eq!(state.finish(true), Ok(Some("committed".to_string())));

        let mut partial = LiveState::new(" ");
        partial.apply_message(
            LiveMessage::Content {
                interim: Some("unconfirmed".to_string()),
                final_text: None,
                turn_complete: false,
            },
            "key",
        );
        assert_eq!(
            partial.finish(true),
            Err(LiveFinishError::UnconfirmedInterim)
        );
    }

    #[test]
    fn live_turn_boundary_before_end_does_not_confirm_finish() {
        let mut state = LiveState::new(" ");
        state.apply_message(
            LiveMessage::Content {
                interim: None,
                final_text: Some("before".to_string()),
                turn_complete: true,
            },
            "key",
        );
        assert_eq!(state.finish(false), Ok(None));
        state.mark_end_sent();
        state.apply_message(
            LiveMessage::Content {
                interim: None,
                final_text: Some("after".to_string()),
                turn_complete: true,
            },
            "key",
        );
        assert_eq!(state.finish(false), Ok(Some("before after".to_string())));
    }

    #[test]
    fn live_turn_complete_after_end_write_confirms_finish() {
        let mut state = LiveState::new(" ");
        record_live_end_signal_result(&mut state, Ok(())).unwrap();
        state.apply_message(
            LiveMessage::Content {
                interim: None,
                final_text: Some("after".to_string()),
                turn_complete: true,
            },
            "key",
        );
        assert_eq!(state.finish(false), Ok(Some("after".to_string())));
    }

    #[test]
    fn live_finish_latches_short_or_strict_post_end_drain_and_accepts_a_late_final() {
        assert_eq!(live_finish_timeout(true), LIVE_POST_END_DRAIN_TIMEOUT);
        assert_eq!(live_finish_timeout(false), LIVE_FINISH_TIMEOUT);
        assert_eq!(LIVE_ONESHOT_DRAIN_TIMEOUT, Duration::from_secs(30));

        let mut state = LiveState::new(" ");
        state.mark_end_sent();
        state.apply_message(
            LiveMessage::Content {
                interim: None,
                final_text: Some("late final".to_string()),
                turn_complete: false,
            },
            "key",
        );
        assert_eq!(
            state.finish_after_end(false, true),
            Ok(Some("late final".to_string()))
        );
    }

    #[test]
    fn live_end_boundary_is_recorded_only_after_a_successful_end_write() {
        let mut state = LiveState::new(" ");
        state.apply_message(
            LiveMessage::Content {
                interim: None,
                final_text: Some("before".to_string()),
                turn_complete: true,
            },
            "key",
        );
        assert_eq!(
            record_live_end_signal_result(&mut state, Err("write failed".to_string())),
            Err("write failed".to_string())
        );
        assert_eq!(state.finish(false), Ok(None));

        record_live_end_signal_result(&mut state, Ok(())).unwrap();
        state.apply_message(
            LiveMessage::Content {
                interim: None,
                final_text: Some("after".to_string()),
                turn_complete: true,
            },
            "key",
        );
        assert_eq!(state.finish(false), Ok(Some("before after".to_string())));
    }

    #[test]
    fn live_turn_complete_during_end_write_is_ignored_even_after_write_succeeds() {
        let mut state = LiveState::new(" ");
        state.apply_message(
            LiveMessage::Content {
                interim: None,
                final_text: Some("pending".to_string()),
                turn_complete: true,
            },
            "key",
        );
        assert_eq!(state.finish(false), Ok(None));

        record_live_end_signal_result(&mut state, Ok(())).unwrap();
        assert_eq!(state.finish(false), Ok(None));
    }

    #[test]
    fn live_deadline_rejects_confirmation_recorded_after_the_deadline() {
        let mut state = LiveState::new(" ");
        state.mark_end_sent();
        state.apply_message(
            LiveMessage::Content {
                interim: None,
                final_text: Some("late".to_string()),
                turn_complete: true,
            },
            "key",
        );
        let deadline = state.confirmed_at.unwrap() - Duration::from_millis(1);
        assert_eq!(state.finish_before(deadline), Err(LiveFinishError::Timeout));
    }

    #[test]
    fn live_recognition_result_survives_cleanup_failure_but_recognition_error_wins() {
        assert_eq!(
            preserve_live_recognition_result(
                Ok("recognized".to_string()),
                Err("cleanup failed".to_string()),
            ),
            Ok("recognized".to_string())
        );
        assert_eq!(
            preserve_live_recognition_result(
                Err("recognition failed".to_string()),
                Err("cleanup failed".to_string()),
            ),
            Err("recognition failed".to_string())
        );
    }

    #[test]
    fn live_interim_seen_after_end_keeps_the_strict_drain_phase() {
        assert!(live_drain_is_strict_after_interim(true));
        assert!(!live_drain_is_strict_after_interim(false));
    }

    #[test]
    fn live_server_failure_wins_over_a_later_end_write_failure() {
        let mut state = LiveState::new(" ");
        state.failure = Some(LiveFailure::Server("Gemini Live server error".to_string()));
        assert_eq!(
            live_end_write_failure_message(&mut state, "wire write failed".to_string()),
            "Gemini Live server error"
        );
        assert_eq!(
            state.failure,
            Some(LiveFailure::Server("Gemini Live server error".to_string()))
        );
    }

    #[tokio::test]
    async fn live_end_write_failure_can_reinspect_state_without_deadlocking() {
        let state = Arc::new(Mutex::new(LiveState::new(" ")));
        let result = tokio::time::timeout(
            Duration::from_millis(100),
            apply_live_end_write_result(&state, Err("wire write failed".to_string())),
        )
        .await
        .expect("end write error handling must release the state lock");
        assert_eq!(result, Err("wire write failed".to_string()));
    }

    #[test]
    fn live_validation_rejects_wrong_rate_oversized_send_and_audio_over_600_seconds() {
        assert!(validate_live_sample_rate(16_000).is_ok());
        assert!(validate_live_sample_rate(8_000).is_err());
        assert!(validate_live_audio_length(LIVE_MAX_AUDIO_BYTES).is_ok());
        assert!(validate_live_audio_length(LIVE_MAX_AUDIO_BYTES + 2).is_err());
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
    async fn live_missing_key_and_invalid_limits_fail_before_connecting() {
        use base64::Engine;

        let missing_key = transcribe(
            "AQID",
            16_000,
            &live_config("  ", serde_json::json!({})),
            &[],
            Some(Duration::from_millis(100)),
        )
        .await
        .unwrap_err();
        assert!(missing_key.contains("API Key"));

        let wrong_rate = transcribe(
            "AQID",
            8_000,
            &live_config("fake-key", serde_json::json!({})),
            &[],
            Some(Duration::from_millis(100)),
        )
        .await
        .unwrap_err();
        assert!(wrong_rate.contains("16 kHz"));

        let too_long =
            base64::engine::general_purpose::STANDARD.encode(vec![0u8; LIVE_MAX_AUDIO_BYTES + 2]);
        let too_long = transcribe(
            &too_long,
            16_000,
            &live_config("fake-key", serde_json::json!({})),
            &[],
            Some(Duration::from_millis(100)),
        )
        .await
        .unwrap_err();
        assert!(too_long.contains("600 seconds"));
    }

    #[tokio::test]
    async fn live_empty_audio_returns_without_connecting() {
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

    /// Live verification, ignored by default because it uses provider credit.
    ///
    ///     $env:SAYIT_GEMINI_KEY=...
    ///     $env:SAYIT_LONG_WAV=<16 kHz mono s16 WAV with a 44-byte header>
    ///     cargo test --bins live_gemini_oneshot_against_the_real_endpoint -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn live_gemini_oneshot_against_the_real_endpoint() {
        use base64::Engine;

        let key = std::env::var("SAYIT_GEMINI_KEY").expect("SAYIT_GEMINI_KEY");
        let wav = std::fs::read(std::env::var("SAYIT_LONG_WAV").expect("SAYIT_LONG_WAV"))
            .expect("read wav");
        let pcm = wav.get(44..).expect("wav has a 44-byte header");
        let config = live_config(&key, serde_json::json!({}));
        let audio_b64 = base64::engine::general_purpose::STANDARD.encode(pcm);
        let result = transcribe(&audio_b64, 16_000, &config, &[], None)
            .await
            .expect("Gemini Live transcription");
        assert!(!result.text.trim().is_empty());
    }
}
