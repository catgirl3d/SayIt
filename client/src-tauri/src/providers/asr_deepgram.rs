// Deepgram Nova-3 speech recognition.
// Completed recordings use POST /v1/listen with raw PCM. Live captions use a
// WebSocket with a background reader that emits `asr-partial` while recording.
// Computer subtitles supplies completed segments, not a live microphone stream;
// using the WebSocket for those segments added several seconds in live probes.
// The prerecorded endpoint processed the same 3-second clip in about 0.8 seconds.
//
// Protocol verified live on 2026-10-07 against the real service (test key, 16 kHz
// mono PCM16 sample):
//  - Auth: `Authorization: Token <API key>` on the WebSocket handshake.
//  - Query: model=nova-3, language=multi|ru|en, interim_results=true,
//    smart_format=true, encoding=linear16, sample_rate=<rate>, channels=1,
//    endpointing=500. Deepgram's default endpointing is 10 ms, which ends an
//    utterance at the slightest pause and turns single words into phrases for
//    computer subtitles; 500 ms groups speech between natural pauses.
//  - Results: {"type":"Results","is_final":bool,"speech_final":bool,
//    "channel":{"alternatives":[{"transcript":"..."}]}}. Interim transcripts are
//    per-segment (not cumulative across segments), so the display text is
//    committed finals + current interim.
//  - After {"type":"CloseStream"} the server flushes two EMPTY final Results, sends
//    {"type":"Metadata"}, and closes the connection. Empty finals must not be
//    appended to the transcript, and Metadata is the reliable end-of-stream marker.

use super::asr_deepgram_live;
use super::asr_deepgram_live::{
    ASR_PARTIAL_EVENT, DEEPGRAM_LIVE_ERROR_EVENT, DEEPGRAM_LIVE_RESULT_EVENT, EventEmitter, WsSink,
    WsStream, encode_query_value,
};
use super::diag;
use super::pcm_stream;
use super::types::{
    AsrProviderConfig, AsrResult, AsrWarningCode, CloudTranscribeResult, TestResult,
};
use crate::error_protocol::ErrorCode;
use futures_util::StreamExt;
use futures_util::stream::SplitStream;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite;
#[cfg(test)]
use tungstenite::http::header::AUTHORIZATION;

const SCOPE: &str = "deepgram/asr";
const WS_BASE: &str = "wss://api.deepgram.com/v1/listen";
const BATCH_URL: &str = "https://api.deepgram.com/v1/listen";
const DEFAULT_MODEL: &str = "nova-3";
/// "multi" enables Nova-3 multilingual code-switching; it is also the fallback
/// when the app sends no language or an "auto" marker.
const MULTILINGUAL_LANGUAGE: &str = "multi";
const FINISH_TIMEOUT: Duration = Duration::from_secs(15);
const HOTWORD_LIMIT: usize = 100;
/// Lowercase marker inside Deepgram's `err_msg` that identifies the keyterm-overflow
/// rejection. Matching the marker instead of the full sentence keeps the recovery path
/// working when Deepgram adds context around it; the HTTP 400 gate, the non-empty
/// keyterm check and the bounded body read still keep unrelated rejections out of it.
const KEYTERM_LIMIT_MARKER: &str = "keyterm limit exceeded";
const MAX_KEYTERM_ERROR_BODY_BYTES: usize = 16 * 1024;

#[cfg(test)]
pub fn hotword_limit_for_docs() -> usize {
    HOTWORD_LIMIT
}

/// Realtime mode shared state.
#[derive(Default)]
struct RtState {
    transcript: Transcript,
    finished: bool,
    /// Server-reported error (an Error message on the wire).
    error: Option<String>,
    /// Transport failure (the socket died mid-read); kept apart from `error` so
    /// the two map to different failure codes for the UI. The code is captured
    /// where the error is seen so `finish` can report it instead of re-guessing.
    transport_error: Option<(ErrorCode, String)>,
    /// Whether Deepgram's Metadata end-of-stream marker was seen. Without it an
    /// empty transcript means the stream failed, not that nobody spoke.
    saw_metadata: bool,
}

struct RealtimeSession {
    session_id: Option<String>,
    sink: Arc<Mutex<WsSink>>,
    state: Arc<Mutex<RtState>>,
    active: Arc<AtomicBool>,
    last_audio_at: Arc<Mutex<Instant>>,
    reader: Option<JoinHandle<()>>,
    keepalive: Option<JoinHandle<()>>,
    emitter: EventEmitter,
}

static RT_LIFECYCLE: once_cell::sync::Lazy<Mutex<()>> =
    once_cell::sync::Lazy::new(|| Mutex::new(()));
static RT_SESSION: once_cell::sync::Lazy<Mutex<Option<RealtimeSession>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(None));

// ─────────────────────────── protocol helpers ───────────────────────────

/// Committed final segments plus the current interim hypothesis.
struct Transcript {
    committed: String,
    interim: String,
    /// Separator between segments. Deepgram writes Chinese and Japanese without
    /// word spacing, so joining their segments with an ASCII space corrupts the
    /// text; the session's language decides the separator up front.
    separator: &'static str,
}

impl Default for Transcript {
    fn default() -> Self {
        Self {
            committed: String::new(),
            interim: String::new(),
            separator: " ",
        }
    }
}

/// Segment separator for a resolved language code ("zh", "zh-CN", "ja-JP", ...).
fn separator_for_language(language: &str) -> &'static str {
    let base = language.split(['-', '_']).next().unwrap_or(language);
    if base == "zh" || base == "ja" {
        ""
    } else {
        " "
    }
}

impl Transcript {
    /// Text shown to the user: committed segments plus the in-progress one.
    fn display(&self) -> String {
        if self.interim.is_empty() {
            self.committed.clone()
        } else if self.committed.is_empty() {
            self.interim.clone()
        } else {
            format!("{}{}{}", self.committed, self.separator, self.interim)
        }
    }

    /// Interim results carry the full current segment, not a delta, so this
    /// replaces rather than appends.
    fn apply_interim(&mut self, text: &str) {
        self.interim = text.to_string();
    }

    /// Final segments are joined with the session separator. Empty finals arrive
    /// during the CloseStream flush and must not add separators or clear a
    /// pending interim.
    fn apply_final(&mut self, text: &str) {
        let text = text.trim();
        if text.is_empty() {
            return;
        }
        if !self.committed.is_empty() {
            self.committed.push_str(self.separator);
        }
        self.committed.push_str(text);
        self.interim.clear();
    }
}

/// One parsed server message.
#[derive(Debug, PartialEq, Eq)]
enum ServerEvent {
    Results(DeepgramResult),
    Metadata,
    Error(String),
    Other,
}

#[derive(Debug, PartialEq, Eq)]
struct DeepgramResult {
    audio_start_ms: u64,
    audio_end_ms: u64,
    text: String,
    is_final: bool,
    speech_final: bool,
    from_finalize: bool,
}

fn parse_event(raw: &str) -> ServerEvent {
    let Ok(data) = serde_json::from_str::<serde_json::Value>(raw) else {
        return ServerEvent::Other;
    };
    match data.get("type").and_then(|t| t.as_str()).unwrap_or("") {
        "Results" => {
            let text = data
                .get("channel")
                .and_then(|channel| channel.get("alternatives"))
                .and_then(|alternatives| alternatives.get(0))
                .and_then(|alternative| alternative.get("transcript"))
                .and_then(|text| text.as_str())
                .unwrap_or("");
            let start = data
                .get("start")
                .and_then(|value| value.as_f64())
                .unwrap_or(0.0)
                .max(0.0);
            let duration = data
                .get("duration")
                .and_then(|value| value.as_f64())
                .unwrap_or(0.0)
                .max(0.0);
            ServerEvent::Results(DeepgramResult {
                audio_start_ms: (start * 1000.0).round() as u64,
                audio_end_ms: ((start + duration) * 1000.0).round() as u64,
                text: text.to_string(),
                is_final: data
                    .get("is_final")
                    .and_then(|value| value.as_bool())
                    .unwrap_or(false),
                speech_final: data
                    .get("speech_final")
                    .and_then(|value| value.as_bool())
                    .unwrap_or(false),
                from_finalize: data
                    .get("from_finalize")
                    .and_then(|value| value.as_bool())
                    .unwrap_or(false),
            })
        }
        "Metadata" => ServerEvent::Metadata,
        "Error" => {
            let message = data
                .get("err_msg")
                .and_then(|m| m.as_str())
                .unwrap_or("Unknown error");
            let code = data.get("err_code").and_then(|c| c.as_str()).unwrap_or("");
            if code.is_empty() {
                ServerEvent::Error(message.to_string())
            } else {
                ServerEvent::Error(format!("{} ({})", message, code))
            }
        }
        _ => ServerEvent::Other,
    }
}

fn parse_batch_transcript(body: &str) -> Result<String, String> {
    let data: serde_json::Value = serde_json::from_str(body).map_err(|error| {
        diag::fail_code(
            SCOPE,
            "parse_response",
            ErrorCode::ConnectFailed,
            format!("Invalid Deepgram batch JSON: {}", error),
        )
    })?;
    let text = data
        .pointer("/results/channels/0/alternatives/0/transcript")
        .and_then(|value| value.as_str())
        .ok_or_else(|| {
            diag::fail_code(
                SCOPE,
                "parse_response",
                ErrorCode::ConnectFailed,
                "Deepgram batch response is missing the transcript".to_string(),
            )
        })?;
    Ok(text.trim().to_string())
}

/// Transcript of the words that begin after the leading context. Deepgram word timings are relative to the submitted
/// audio, so a word belongs to the context when its midpoint lies before `leading_context_ms`. A word that straddles
/// the boundary by its midpoint stays with the piece, which starts at that boundary.
fn parse_batch_transcript_after_context(
    body: &str,
    leading_context_ms: u32,
    language: &str,
) -> Result<String, String> {
    if leading_context_ms == 0 {
        return parse_batch_transcript(body);
    }
    let data: serde_json::Value = serde_json::from_str(body).map_err(|error| {
        diag::fail_code(
            SCOPE,
            "parse_response",
            ErrorCode::ConnectFailed,
            format!("Invalid Deepgram batch JSON: {}", error),
        )
    })?;
    let words = data
        .pointer("/results/channels/0/alternatives/0/words")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| {
            diag::fail_code(
                SCOPE,
                "parse_response",
                ErrorCode::ConnectFailed,
                "Deepgram batch response is missing the word timings needed for leading context"
                    .to_string(),
            )
        })?;
    let boundary_seconds = f64::from(leading_context_ms) / 1000.0;
    let mut kept = Vec::new();
    for word in words {
        let start = word.get("start").and_then(serde_json::Value::as_f64);
        let end = word.get("end").and_then(serde_json::Value::as_f64);
        let (Some(start), Some(end)) = (start, end) else {
            return Err(diag::fail_code(
                SCOPE,
                "parse_response",
                ErrorCode::ConnectFailed,
                "Deepgram word is missing its timing".to_string(),
            ));
        };
        if (start + end) / 2.0 < boundary_seconds {
            continue;
        }
        let text = word
            .get("punctuated_word")
            .and_then(serde_json::Value::as_str)
            .or_else(|| word.get("word").and_then(serde_json::Value::as_str))
            .ok_or_else(|| {
                diag::fail_code(
                    SCOPE,
                    "parse_response",
                    ErrorCode::ConnectFailed,
                    "Deepgram word is missing its text".to_string(),
                )
            })?;
        kept.push(text);
    }
    Ok(join_batch_words(&kept, language))
}

/// Characters of scripts written without word spacing: Han (including extension A and the compatibility ideographs),
/// Hiragana, Katakana, CJK symbols and punctuation, and the full-width forms block (which holds half-width Katakana).
fn is_unspaced_script_char(character: char) -> bool {
    matches!(
        character,
        '\u{3400}'..='\u{4DBF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{F900}'..='\u{FAFF}'
            | '\u{3040}'..='\u{309F}'
            | '\u{30A0}'..='\u{30FF}'
            | '\u{3000}'..='\u{303F}'
            | '\u{FF00}'..='\u{FFEF}'
    )
}

/// Joins batch words into text. Explicit Chinese and Japanese never get spaces. Every other language, including the
/// "multi" code-switching mode that can return Japanese, uses a single space between words, except between two words
/// that meet at CJK characters, so mixed Latin and Japanese text keeps the spaces only where a Latin word is involved.
fn join_batch_words(words: &[&str], language: &str) -> String {
    let spaced = !separator_for_language(language).is_empty();
    let mut joined = String::new();
    for word in words {
        let needs_space = spaced
            && match (joined.chars().next_back(), word.chars().next()) {
                (Some(previous), Some(next)) => {
                    !(is_unspaced_script_char(previous) && is_unspaced_script_char(next))
                }
                _ => false,
            };
        if needs_space {
            joined.push(' ');
        }
        joined.push_str(word);
    }
    joined.trim().to_string()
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

fn resolve_language(config: &AsrProviderConfig) -> String {
    let raw = config
        .extra
        .get("language")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|language| !language.is_empty())
        .unwrap_or(MULTILINGUAL_LANGUAGE);
    if raw == "auto" {
        MULTILINGUAL_LANGUAGE.to_string()
    } else {
        raw.to_string()
    }
}

fn resolve_keyterms(config: &AsrProviderConfig, hotwords: &[String]) -> Vec<String> {
    if config
        .extra
        .get("keyterms_enabled")
        .and_then(serde_json::Value::as_bool)
        != Some(true)
    {
        return Vec::new();
    }

    let mut seen = std::collections::HashSet::new();
    let mut keyterms: Vec<String> = hotwords
        .iter()
        .map(|term| term.trim())
        .filter(|term| !term.is_empty())
        .filter(|term| seen.insert(term.to_lowercase()))
        .map(ToString::to_string)
        .collect();
    let unique = keyterms.len();
    if unique > HOTWORD_LIMIT {
        let dropped = unique - HOTWORD_LIMIT;
        diag::log(
            SCOPE,
            "keyterms_truncated",
            &format!(
                "input={} unique={} kept={} dropped={}",
                hotwords.len(),
                unique,
                HOTWORD_LIMIT,
                dropped
            ),
        );
        keyterms.truncate(HOTWORD_LIMIT);
    }
    keyterms
}

fn build_listen_url(
    base: &str,
    model: &str,
    language: &str,
    sample_rate: u32,
    keyterms: &[String],
) -> String {
    let mut url = format!(
        "{}?model={}&language={}&interim_results=true&smart_format=true&encoding=linear16&sample_rate={}&channels=1&endpointing=500",
        base,
        encode_query_value(model),
        encode_query_value(language),
        sample_rate
    );
    for term in keyterms.iter().filter(|term| !term.is_empty()) {
        url.push_str("&keyterm=");
        url.push_str(&encode_query_value(term));
    }
    url
}

fn missing_api_key(config: &AsrProviderConfig) -> bool {
    config.api_key.trim().is_empty()
}

fn missing_key_error() -> String {
    diag::fail_code(
        SCOPE,
        "credentials",
        ErrorCode::ProviderBadKey,
        super::connection::missing_key_message("Deepgram ASR"),
    )
}

fn has_keyterm_limit_message(body: &[u8]) -> bool {
    if body.len() > MAX_KEYTERM_ERROR_BODY_BYTES {
        return false;
    }
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else {
        return false;
    };
    value
        .get("err_msg")
        .and_then(serde_json::Value::as_str)
        .map(|message| message.to_ascii_lowercase().contains(KEYTERM_LIMIT_MARKER))
        .unwrap_or(false)
}

enum WsConnectFailure {
    KeytermLimit,
    Failed(String),
}

async fn connect_attempt(
    url: &str,
    config: &AsrProviderConfig,
    keyterms: &[String],
) -> Result<WsStream, WsConnectFailure> {
    match asr_deepgram_live::connect_websocket(url, config.api_key.trim(), SCOPE, "Deepgram").await
    {
        Ok(ws) => Ok(ws),
        Err(failure @ asr_deepgram_live::ConnectFailure::Http { status, .. }) => {
            let keyterm_limit = match &failure {
                asr_deepgram_live::ConnectFailure::Http { body, .. } => {
                    status == 400 && !keyterms.is_empty() && has_keyterm_limit_message(body)
                }
                asr_deepgram_live::ConnectFailure::Failed(_) => false,
            };
            if keyterm_limit {
                return Err(WsConnectFailure::KeytermLimit);
            }
            Err(WsConnectFailure::Failed(
                asr_deepgram_live::connect_failure_error(SCOPE, "Deepgram", failure),
            ))
        }
        Err(asr_deepgram_live::ConnectFailure::Failed(error)) => {
            Err(WsConnectFailure::Failed(error))
        }
    }
}

fn keyterm_retry_failed() -> String {
    diag::fail_code(
        SCOPE,
        "keyterm_retry",
        ErrorCode::DeepgramKeytermRetryFailed,
        "Deepgram retry without keyterms failed after an explicit keyterm limit rejection"
            .to_string(),
    )
}

async fn connect_for_stream(
    base: &str,
    model: &str,
    language: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    keyterms: &[String],
) -> Result<(WsStream, Option<AsrWarningCode>), String> {
    let url = build_listen_url(base, model, language, sample_rate, keyterms);
    match connect_attempt(&url, config, keyterms).await {
        Ok(ws) => Ok((ws, None)),
        Err(WsConnectFailure::Failed(error)) => Err(error),
        Err(WsConnectFailure::KeytermLimit) => {
            let retry_url = build_listen_url(base, model, language, sample_rate, &[]);
            let ws = connect_attempt(&retry_url, config, &[])
                .await
                .map_err(|_| keyterm_retry_failed())?;
            Ok((ws, Some(AsrWarningCode::DeepgramKeytermLimit)))
        }
    }
}

fn close_stream_text() -> String {
    serde_json::json!({ "type": "CloseStream" }).to_string()
}

/// Read Results until Metadata, an error, or a close; returns whether Metadata
/// (the reliable end-of-stream marker) was seen.
async fn collect_results(ws: &mut WsStream, transcript: &mut Transcript) -> Result<bool, String> {
    while let Some(message) = ws.next().await {
        let message = message.map_err(|e| {
            diag::fail_code(
                SCOPE,
                "recv",
                diag::websocket_code(&e),
                format!("Failed to receive result: {}", e),
            )
        })?;
        match message {
            tungstenite::Message::Text(text) => match parse_event(&text) {
                ServerEvent::Results(result) if result.is_final => {
                    transcript.apply_final(&result.text)
                }
                ServerEvent::Results(result) => transcript.apply_interim(&result.text),
                ServerEvent::Metadata => return Ok(true),
                ServerEvent::Error(message) => {
                    return Err(diag::fail_code(
                        SCOPE,
                        "recognition_error",
                        ErrorCode::ConnectFailed,
                        format!("Recognition error: {}", message),
                    ));
                }
                ServerEvent::Other => {}
            },
            tungstenite::Message::Close(_) => break,
            _ => {}
        }
    }
    Ok(false)
}

async fn send_batch(
    base: &str,
    pcm: &[u8],
    sample_rate: u32,
    config: &AsrProviderConfig,
    keyterms: &[String],
    request_timeout: Duration,
) -> Result<reqwest::Response, String> {
    let model = resolve_model(config);
    let language = resolve_language(config);
    let client = super::http_client::shared_no_redirect().map_err(|error| {
        diag::fail_code(
            SCOPE,
            "http_client",
            ErrorCode::ConnectFailed,
            format!("HTTP client unavailable: {}", error),
        )
    })?;
    let mut request = client.post(base).query(&[
        ("model", model),
        ("language", language),
        ("smart_format", "true".to_string()),
        ("encoding", "linear16".to_string()),
        ("sample_rate", sample_rate.to_string()),
        ("channels", "1".to_string()),
    ]);
    let keyterm_parameters = keyterms
        .iter()
        .filter(|term| !term.is_empty())
        .map(|term| ("keyterm", term.as_str()))
        .collect::<Vec<_>>();
    if !keyterm_parameters.is_empty() {
        request = request.query(&keyterm_parameters);
    }
    request
        .header("Authorization", format!("Token {}", config.api_key.trim()))
        .header("Content-Type", "audio/raw")
        .timeout(request_timeout)
        .body(pcm.to_vec())
        .send()
        .await
        .map_err(|error| {
            let code = diag::reqwest_code(&error);
            asr_deepgram_live::log_transport_error(
                SCOPE,
                "http_send_error",
                &error.without_url().to_string(),
            );
            diag::fail_code(
                SCOPE,
                "http_send",
                code,
                "Deepgram batch request failed".to_string(),
            )
        })
}

fn batch_http_error(status: reqwest::StatusCode, headers: &reqwest::header::HeaderMap) -> String {
    let code = diag::code_for_status(status.as_u16()).unwrap_or(ErrorCode::ConnectFailed);
    diag::fail_code(
        SCOPE,
        "http_status",
        code,
        format!(
            "Deepgram batch request failed: {}",
            diag::http_summary(status, headers)
        ),
    )
}

async fn is_keyterm_limit_response(mut response: reqwest::Response) -> bool {
    let mut body = Vec::with_capacity(MAX_KEYTERM_ERROR_BODY_BYTES);
    while body.len() < MAX_KEYTERM_ERROR_BODY_BYTES {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                let remaining = MAX_KEYTERM_ERROR_BODY_BYTES - body.len();
                let chunk_len = chunk.len();
                body.extend_from_slice(&chunk[..chunk_len.min(remaining)]);
                if chunk_len > remaining {
                    break;
                }
            }
            Ok(None) => break,
            Err(error) => {
                asr_deepgram_live::log_transport_error(
                    SCOPE,
                    "http_body_error",
                    &error.without_url().to_string(),
                );
                break;
            }
        }
    }
    if body.len() == MAX_KEYTERM_ERROR_BODY_BYTES {
        return false;
    }
    has_keyterm_limit_message(&body)
}

async fn parse_batch_response(
    response: reqwest::Response,
    leading_context_ms: u32,
    language: &str,
) -> Result<String, String> {
    let body = response.text().await.map_err(|error| {
        let code = diag::reqwest_code(&error);
        asr_deepgram_live::log_transport_error(
            SCOPE,
            "http_body_error",
            &error.without_url().to_string(),
        );
        diag::fail_code(
            SCOPE,
            "http_body",
            code,
            "Failed to read Deepgram batch response".to_string(),
        )
    })?;
    parse_batch_transcript_after_context(&body, leading_context_ms, language)
}

/// Completed audio uses the prerecorded endpoint; `base` allows local HTTP fixtures.
#[cfg(test)]
async fn run_batch(
    base: &str,
    pcm: &[u8],
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Duration,
) -> Result<CloudTranscribeResult, String> {
    run_batch_with_context(base, pcm, sample_rate, config, hotwords, request_timeout, 0).await
}

/// `leading_context_ms` is the offset where the piece's own audio starts; zero keeps the plain transcript.
async fn run_batch_with_context(
    base: &str,
    pcm: &[u8],
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Duration,
    leading_context_ms: u32,
) -> Result<CloudTranscribeResult, String> {
    let start = Instant::now();
    let language = resolve_language(config);
    let keyterms = resolve_keyterms(config, hotwords);
    let response = send_batch(base, pcm, sample_rate, config, &keyterms, request_timeout).await?;
    let status = response.status();
    let headers = response.headers().clone();
    let (text, warning) = if status.as_u16() == 400 && !keyterms.is_empty() {
        if is_keyterm_limit_response(response).await {
            let retry = match send_batch(base, pcm, sample_rate, config, &[], request_timeout).await
            {
                Ok(response) => response,
                Err(_) => return Err(keyterm_retry_failed()),
            };
            if !retry.status().is_success() {
                return Err(keyterm_retry_failed());
            }
            let text = match parse_batch_response(retry, leading_context_ms, &language).await {
                Ok(text) => text,
                Err(_) => return Err(keyterm_retry_failed()),
            };
            (text, Some(AsrWarningCode::DeepgramKeytermLimit))
        } else {
            return Err(batch_http_error(status, &headers));
        }
    } else if !status.is_success() {
        return Err(batch_http_error(status, &headers));
    } else {
        (
            parse_batch_response(response, leading_context_ms, &language).await?,
            None,
        )
    };
    let elapsed_ms = start.elapsed().as_millis() as u64;

    if text.is_empty() {
        diag::empty_result(
            SCOPE,
            &format!(
                "Batch endpoint returned an empty transcript audio_sec={:.1} elapsed={}ms",
                pcm.len() as f64 / (sample_rate.max(1) as f64 * 2.0),
                elapsed_ms
            ),
        );
    } else {
        diag::ok(SCOPE, elapsed_ms, text.chars().count());
    }

    Ok(CloudTranscribeResult {
        result: AsrResult { text, elapsed_ms },
        warning,
    })
}

// ─────────────────────────── public entry points ───────────────────────────

/// Buffered transcription (settings test / recognition with live captions off).
pub async fn transcribe(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Option<Duration>,
) -> Result<CloudTranscribeResult, String> {
    transcribe_batch(
        audio_pcm_b64,
        sample_rate,
        config,
        hotwords,
        request_timeout,
        0,
    )
    .await
}

/// Buffered transcription of a piece whose first `leading_context_ms` were already transcribed as the previous piece;
/// the words inside that context are dropped from the returned transcript.
pub async fn transcribe_leading_context(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    leading_context_ms: u32,
) -> Result<CloudTranscribeResult, String> {
    transcribe_batch(
        audio_pcm_b64,
        sample_rate,
        config,
        hotwords,
        None,
        leading_context_ms,
    )
    .await
}

async fn transcribe_batch(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Option<Duration>,
    leading_context_ms: u32,
) -> Result<CloudTranscribeResult, String> {
    if missing_api_key(config) {
        return Err(missing_key_error());
    }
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
        }
        .into());
    }
    diag::log(
        SCOPE,
        "start",
        &format!(
            "pcm_bytes={} audio_sec={:.1} rate={} hotwords={}",
            pcm.len(),
            pcm.len() as f64 / (sample_rate.max(1) as f64 * 2.0),
            sample_rate,
            hotwords.len()
        ),
    );
    run_batch_with_context(
        BATCH_URL,
        &pcm,
        sample_rate,
        config,
        hotwords,
        request_timeout.unwrap_or(Duration::from_secs(60)),
        leading_context_ms,
    )
    .await
}

/// Connection test for the settings page: handshake, then a short silent stream
/// through CloseStream so the check covers auth, model, and language in one go.
pub async fn test_connection(config: &AsrProviderConfig) -> TestResult {
    if missing_api_key(config) {
        return super::connection::missing_api_key(SCOPE, "Deepgram ASR", String::new());
    }

    let start = Instant::now();
    let model = resolve_model(config);
    let language = resolve_language(config);

    let mut ws = match connect_for_stream(
        WS_BASE,
        &model,
        &language,
        pcm_stream::SAMPLE_RATE,
        config,
        &[],
    )
    .await
    {
        Ok((ws, _)) => ws,
        Err(e) => {
            return TestResult {
                ok: false,
                message: e,
                elapsed_ms: start.elapsed().as_millis() as u64,
                detail: String::new(),
            };
        }
    };

    async fn probe(ws: &mut WsStream) -> Result<bool, String> {
        // 3200 bytes is 100 ms of 16 kHz mono PCM16: this frame size matches the
        // app's send cadence and Deepgram's recommended chunk size.
        let silence = vec![0u8; pcm_stream::FRAME_BYTES];
        match asr_deepgram_live::send_stream_binary(ws, silence).await {
            asr_deepgram_live::WriteOutcome::Sent => {}
            asr_deepgram_live::WriteOutcome::Failed(error) => {
                return Err(diag::fail_code(
                    SCOPE,
                    "send_audio",
                    diag::websocket_code(&error),
                    format!("Failed to send audio: {}", error),
                ));
            }
            asr_deepgram_live::WriteOutcome::TimedOut => {
                return Err(diag::fail_code(
                    SCOPE,
                    "send_audio_timeout",
                    ErrorCode::ProviderTimeout,
                    "Deepgram audio write timed out".to_string(),
                ));
            }
            asr_deepgram_live::WriteOutcome::Skipped => {
                unreachable!("Deepgram probe sends audio without an active-state gate")
            }
        }
        match asr_deepgram_live::send_stream_text(ws, close_stream_text()).await {
            asr_deepgram_live::WriteOutcome::Sent => {}
            asr_deepgram_live::WriteOutcome::Failed(error) => {
                return Err(diag::fail_code(
                    SCOPE,
                    "send_finish",
                    diag::websocket_code(&error),
                    format!("Failed to send CloseStream: {}", error),
                ));
            }
            asr_deepgram_live::WriteOutcome::TimedOut => {
                return Err(diag::fail_code(
                    SCOPE,
                    "send_finish_timeout",
                    ErrorCode::ProviderTimeout,
                    "Deepgram CloseStream write timed out".to_string(),
                ));
            }
            asr_deepgram_live::WriteOutcome::Skipped => {
                unreachable!("Deepgram probe sends CloseStream without an active-state gate")
            }
        }
        let mut transcript = Transcript::default();
        collect_results(ws, &mut transcript).await
    }

    let outcome = tokio::time::timeout(Duration::from_secs(10), probe(&mut ws)).await;
    let _ = asr_deepgram_live::close_stream(&mut ws).await;
    let elapsed_ms = start.elapsed().as_millis() as u64;

    match outcome {
        Ok(Ok(true)) => super::connection::success_result(
            elapsed_ms,
            format!("Model: {}, language: {}", model, language),
        ),
        Ok(Ok(false)) => TestResult {
            ok: false,
            message: diag::fail_code(
                SCOPE,
                "probe_closed",
                ErrorCode::ConnectFailed,
                "Deepgram closed the stream before completing the probe".to_string(),
            ),
            elapsed_ms,
            detail: String::new(),
        },
        Ok(Err(e)) => TestResult {
            ok: false,
            message: e,
            elapsed_ms,
            detail: String::new(),
        },
        Err(_) => TestResult {
            ok: false,
            message: diag::fail_code(
                SCOPE,
                "probe_timeout",
                ErrorCode::ProviderTimeout,
                "Deepgram did not respond in time".to_string(),
            ),
            elapsed_ms,
            detail: String::new(),
        },
    }
}

// ─────────────────────────── realtime session commands ───────────────────────────

/// Open a Deepgram streaming session.
///
/// Keyterms are sent only when the provider config explicitly enables them.
#[tauri::command]
pub async fn deepgram_stream_open(
    app: AppHandle,
    config: AsrProviderConfig,
    sample_rate: u32,
    hotwords: Option<Vec<String>>,
    session_id: Option<String>,
) -> Result<Option<AsrWarningCode>, String> {
    let emitter: EventEmitter = Arc::new(move |event, payload| {
        let _ = app.emit(event, payload);
    });
    open_realtime_session(WS_BASE, config, sample_rate, hotwords, session_id, emitter).await
}

async fn open_realtime_session(
    base: &str,
    config: AsrProviderConfig,
    sample_rate: u32,
    hotwords: Option<Vec<String>>,
    session_id: Option<String>,
    emitter: EventEmitter,
) -> Result<Option<AsrWarningCode>, String> {
    let mut lifecycle = RT_LIFECYCLE.lock().await;
    if let Some(current) = RT_SESSION.lock().await.as_ref() {
        match (session_id.as_deref(), current.session_id.as_deref()) {
            (None, Some(_)) => {
                return Err(diag::reject(
                    SCOPE,
                    "session_owner_mismatch",
                    ErrorCode::ConnectFailed,
                    "An untagged microphone operation cannot replace a live subtitle session"
                        .to_string(),
                ));
            }
            (Some(_), Some(_)) => {
                return Err(diag::reject(
                    SCOPE,
                    "session_owner_mismatch",
                    ErrorCode::ConnectFailed,
                    "A live subtitle session still owns Deepgram; close it before opening another"
                        .to_string(),
                ));
            }
            _ => {}
        }
    }
    cleanup_realtime(&mut lifecycle).await.into_result()?;

    if missing_api_key(&config) {
        return Err(missing_key_error());
    }
    let model = resolve_model(&config);
    let language = resolve_language(&config);
    let keyterms = resolve_keyterms(&config, hotwords.as_deref().unwrap_or(&[]));
    let (ws, warning) =
        connect_for_stream(base, &model, &language, sample_rate, &config, &keyterms).await?;
    crate::logging::write_log_line(&format!(
        "[RUST] [deepgram_stream] connected model={} language={}",
        model, language
    ));

    let (sink, stream) = ws.split();
    let sink = Arc::new(Mutex::new(sink));
    let state = Arc::new(Mutex::new(RtState::default()));
    {
        state.lock().await.transcript.separator = separator_for_language(&language);
    }
    let active = Arc::new(AtomicBool::new(true));
    let last_audio_at = Arc::new(Mutex::new(Instant::now()));
    let reader = tokio::spawn(run_realtime_reader(
        stream,
        state.clone(),
        session_id.clone(),
        emitter.clone(),
        active.clone(),
    ));
    let keepalive = if session_id.is_some() {
        let keepalive_active = active.clone();
        let keepalive_emitter = emitter.clone();
        let keepalive_session_id = session_id.clone().unwrap();
        let on_error: Arc<dyn Fn(asr_deepgram_live::KeepAliveError) + Send + Sync> =
            Arc::new(move |failure| {
                keepalive_active.store(false, Ordering::SeqCst);
                let failure = match failure {
                    asr_deepgram_live::KeepAliveError::Write(error) => diag::fail_code(
                        SCOPE,
                        "keepalive",
                        diag::websocket_code(&error),
                        format!("Deepgram KeepAlive write failed: {}", error),
                    ),
                    asr_deepgram_live::KeepAliveError::TimedOut => diag::fail_code(
                        SCOPE,
                        "keepalive_timeout",
                        ErrorCode::ProviderTimeout,
                        "Deepgram KeepAlive write timed out".to_string(),
                    ),
                };
                keepalive_emitter(
                    asr_deepgram_live::DEEPGRAM_LIVE_ERROR_EVENT,
                    serde_json::json!({
                        "sessionId": keepalive_session_id,
                        "message": failure,
                    }),
                );
            });
        Some(asr_deepgram_live::spawn_keepalive_task(
            sink.clone(),
            active.clone(),
            last_audio_at.clone(),
            None,
            asr_deepgram_live::KeepAliveFrame::Json(
                serde_json::json!({ "type": "KeepAlive" }).to_string(),
            ),
            on_error,
        ))
    } else {
        None
    };
    *RT_SESSION.lock().await = Some(RealtimeSession {
        session_id,
        sink,
        state,
        active,
        last_audio_at,
        reader: Some(reader),
        keepalive,
        emitter,
    });

    Ok(warning)
}

/// Background reader: accumulate transcripts and emit interim updates.
async fn run_realtime_reader(
    mut stream: SplitStream<WsStream>,
    state: Arc<Mutex<RtState>>,
    session_id: Option<String>,
    emitter: EventEmitter,
    active: Arc<AtomicBool>,
) {
    let mut emit_count = 0usize;
    let mut result_id = 0u64;
    let mut terminal_error_emitted = false;
    while let Some(message) = stream.next().await {
        let text = match message {
            Ok(tungstenite::Message::Text(text)) => text,
            Ok(tungstenite::Message::Close(_)) => {
                let mut s = state.lock().await;
                s.finished = true;
                drop(s);
                if active.load(Ordering::SeqCst) {
                    if let Some(session_id) = &session_id {
                        let failure = diag::fail_code(
                            SCOPE,
                            "closed_unexpectedly",
                            ErrorCode::ConnectFailed,
                            "Deepgram closed the live stream unexpectedly".to_string(),
                        );
                        emitter(
                            DEEPGRAM_LIVE_ERROR_EVENT,
                            serde_json::json!({
                                "sessionId": session_id,
                                "message": failure,
                            }),
                        );
                        terminal_error_emitted = true;
                    }
                }
                break;
            }
            Err(error) => {
                let code = diag::websocket_code(&error);
                let mut s = state.lock().await;
                s.transport_error = Some((code, error.to_string()));
                s.finished = true;
                drop(s);
                if active.load(Ordering::SeqCst) {
                    if let Some(session_id) = &session_id {
                        let failure = diag::fail_code(
                            SCOPE,
                            "reader",
                            code,
                            format!("Deepgram WebSocket reader failed: {}", error),
                        );
                        emitter(
                            DEEPGRAM_LIVE_ERROR_EVENT,
                            serde_json::json!({
                                "sessionId": session_id,
                                "message": failure,
                            }),
                        );
                        terminal_error_emitted = true;
                    }
                }
                break;
            }
            _ => continue,
        };

        let event = parse_event(&text);
        if let Some(session_id) = &session_id {
            match event {
                ServerEvent::Results(result) => {
                    result_id += 1;
                    emitter(
                        DEEPGRAM_LIVE_RESULT_EVENT,
                        serde_json::json!({
                            "sessionId": session_id,
                            "resultId": result_id,
                            "audioStartMs": result.audio_start_ms,
                            "audioEndMs": result.audio_end_ms,
                            "text": result.text,
                            "isFinal": result.is_final,
                            "speechFinal": result.speech_final,
                            "fromFinalize": result.from_finalize,
                        }),
                    );
                }
                ServerEvent::Metadata => {
                    if active.load(Ordering::SeqCst) {
                        let failure = diag::fail_code(
                            SCOPE,
                            "ended_unexpectedly",
                            ErrorCode::ConnectFailed,
                            "Deepgram ended the live stream unexpectedly".to_string(),
                        );
                        emitter(
                            DEEPGRAM_LIVE_ERROR_EVENT,
                            serde_json::json!({
                                "sessionId": session_id,
                                "message": failure,
                            }),
                        );
                        terminal_error_emitted = true;
                    }
                    break;
                }
                ServerEvent::Error(message) => {
                    // A stopped session reports nothing, like the close branches above: after a
                    // stop, or after another path already reported the session's failure, a late
                    // server error is not a new failure.
                    if active.load(Ordering::SeqCst) {
                        let failure = diag::fail_code(
                            SCOPE,
                            "server_error",
                            ErrorCode::ConnectFailed,
                            message,
                        );
                        emitter(
                            DEEPGRAM_LIVE_ERROR_EVENT,
                            serde_json::json!({ "sessionId": session_id, "message": failure }),
                        );
                        terminal_error_emitted = true;
                    }
                    break;
                }
                ServerEvent::Other => {}
            }
            continue;
        }

        let (display, done) = {
            let mut s = state.lock().await;
            match &event {
                ServerEvent::Results(result) if !result.is_final => {
                    let segment = &result.text;
                    if segment.is_empty() {
                        (None, false)
                    } else {
                        s.transcript.apply_interim(segment);
                        (Some(s.transcript.display()), false)
                    }
                }
                ServerEvent::Results(result) => {
                    let segment = &result.text;
                    if segment.trim().is_empty() {
                        (None, false)
                    } else {
                        s.transcript.apply_final(segment);
                        (Some(s.transcript.display()), false)
                    }
                }
                // `finished` is set under the same lock as the verdict inputs (`saw_metadata`,
                // `error`), so `finish` never sees them without it. A deadline that fell
                // between this lock and the end of the reader would otherwise report a
                // timeout for an answer Deepgram did give: an empty recognition or an error.
                ServerEvent::Metadata => {
                    s.saw_metadata = true;
                    s.finished = true;
                    (None, true)
                }
                ServerEvent::Error(message) => {
                    s.error = Some(message.clone());
                    s.finished = true;
                    (None, true)
                }
                ServerEvent::Other => (None, false),
            }
        };

        if let Some(display) = display {
            if !display.is_empty() {
                emit_count += 1;
                if emit_count == 1 {
                    crate::logging::write_log_line(
                        "[RUST] [deepgram_stream] emitted first asr-partial",
                    );
                }
                emitter(
                    ASR_PARTIAL_EVENT,
                    serde_json::json!({ "text": display, "provider": "deepgram" }),
                );
            }
        }

        if done {
            break;
        }
    }
    crate::logging::write_log_line(&format!(
        "[RUST] [deepgram_stream] reader stopped emits={}",
        emit_count
    ));
    if !terminal_error_emitted && active.load(Ordering::SeqCst) {
        if let Some(session_id) = &session_id {
            let failure = diag::fail_code(
                SCOPE,
                "ended_unexpectedly",
                ErrorCode::ConnectFailed,
                "Deepgram ended the live stream unexpectedly".to_string(),
            );
            emitter(
                DEEPGRAM_LIVE_ERROR_EVENT,
                serde_json::json!({
                    "sessionId": session_id,
                    "message": failure,
                }),
            );
        }
    }
    active.store(false, Ordering::SeqCst);
    let mut s = state.lock().await;
    s.finished = true;
}

/// Result of tearing down the active realtime session.
///
/// A released slot is a success even when cleanup hit an error: the frontend's
/// `closeLiveOwner` treats a resolved close as confirmation that the native session is
/// gone, and every cleanup failure is already written through `fail_code` as it happens.
/// Only a reserved owner means the native session may still be there.
enum CleanupOutcome {
    /// The session was retired cleanly.
    Released,
    /// The session was retired, but cleanup hit a logged, non-reserving failure. The payload
    /// exists only for tests: production logs the error when it is built and drops it here.
    ReleasedWithError(#[cfg(test)] String),
    /// A timeout left the owner reserved because the socket may still be alive.
    Reserved(String),
}

impl CleanupOutcome {
    /// Only a reserved owner is an error; a released slot is a success, see the enum.
    fn into_result(self) -> Result<(), String> {
        match self {
            Self::Released | Self::ReleasedWithError(..) => Ok(()),
            Self::Reserved(error) => Err(error),
        }
    }
}

async fn cleanup_realtime(_lifecycle: &mut tokio::sync::MutexGuard<'_, ()>) -> CleanupOutcome {
    // Only a timeout keeps the owner reserved: the socket may still be alive. Any other
    // cleanup error releases the slot. A failed close especially: the socket is already
    // dead, and every later close resends the same queued Close frame and fails again.
    let mut current = RT_SESSION.lock().await;
    let Some(session) = current.as_mut() else {
        return CleanupOutcome::Released;
    };

    session.active.store(false, Ordering::SeqCst);
    // `fail_code` logs each failure when it is built, so building it eagerly records every
    // cleanup failure; only the first one becomes the outcome.
    let mut first_error = None;

    if let Some(keepalive) = session.keepalive.as_mut() {
        match asr_deepgram_live::retire_task(keepalive, true).await {
            asr_deepgram_live::TaskRetirement::Completed
            | asr_deepgram_live::TaskRetirement::Cancelled => session.keepalive = None,
            asr_deepgram_live::TaskRetirement::Failed(error) => {
                session.keepalive = None;
                first_error.get_or_insert(diag::fail_code(
                    SCOPE,
                    "keepalive_cleanup",
                    ErrorCode::ConnectFailed,
                    format!("Deepgram KeepAlive task did not retire cleanly: {}", error),
                ));
            }
            asr_deepgram_live::TaskRetirement::TimedOut => {
                return CleanupOutcome::Reserved(diag::fail_code(
                    SCOPE,
                    "keepalive_cleanup_timeout",
                    ErrorCode::ProviderTimeout,
                    "Deepgram KeepAlive task did not retire before timeout".to_string(),
                ));
            }
        }
    }

    let close_failed = match asr_deepgram_live::close_socket(session.sink.clone()).await {
        asr_deepgram_live::CloseOutcome::Closed => false,
        asr_deepgram_live::CloseOutcome::Failed(error) => {
            first_error.get_or_insert(diag::fail_code(
                SCOPE,
                "close_stream",
                ErrorCode::ConnectFailed,
                format!("Failed to close Deepgram stream: {}", error),
            ));
            true
        }
        asr_deepgram_live::CloseOutcome::TimedOut => {
            return CleanupOutcome::Reserved(diag::fail_code(
                SCOPE,
                "close_stream_timeout",
                ErrorCode::ProviderTimeout,
                "Deepgram stream close timed out; owner remains reserved".to_string(),
            ));
        }
    };

    // A failed close means no reply to the Close frame will come. A reader that is still
    // running would wait for that reply and end in a timeout, which would reserve the slot
    // again, so abort it; a reader that has already stopped retires at once. A Cancelled
    // retirement after an explicit abort is expected, not a failure.
    if let Some(reader) = session.reader.as_mut() {
        match asr_deepgram_live::retire_task(reader, close_failed).await {
            asr_deepgram_live::TaskRetirement::Completed => session.reader = None,
            asr_deepgram_live::TaskRetirement::Cancelled if close_failed => {
                session.reader = None;
            }
            asr_deepgram_live::TaskRetirement::Cancelled
            | asr_deepgram_live::TaskRetirement::Failed(_) => {
                session.reader = None;
                first_error.get_or_insert(diag::fail_code(
                    SCOPE,
                    "reader_cleanup",
                    ErrorCode::ConnectFailed,
                    "Deepgram reader task failed during cleanup".to_string(),
                ));
            }
            asr_deepgram_live::TaskRetirement::TimedOut => {
                return CleanupOutcome::Reserved(diag::fail_code(
                    SCOPE,
                    "reader_cleanup_timeout",
                    ErrorCode::ProviderTimeout,
                    "Deepgram reader did not retire before timeout; owner remains reserved"
                        .to_string(),
                ));
            }
        }
    }

    *current = None;
    match first_error {
        #[cfg(test)]
        Some(error) => CleanupOutcome::ReleasedWithError(error),
        #[cfg(not(test))]
        Some(_) => CleanupOutcome::ReleasedWithError(),
        None => CleanupOutcome::Released,
    }
}

/// Send one audio frame (raw PCM16, base64-encoded by the caller).
#[tauri::command]
pub async fn deepgram_stream_send(
    pcm_b64: String,
    session_id: Option<String>,
) -> Result<(), String> {
    let pcm = asr_deepgram_live::decode_live_pcm(SCOPE, &pcm_b64, "Deepgram", "base64 audio")?;

    let _lifecycle = RT_LIFECYCLE.try_lock().map_err(|_| {
        diag::reject(
            SCOPE,
            "send_busy",
            ErrorCode::ConnectFailed,
            "Another Deepgram operation is still in progress".to_string(),
        )
    })?;
    let current = RT_SESSION.lock().await;
    let session = current.as_ref().ok_or_else(|| {
        diag::reject(
            SCOPE,
            "send_without_session",
            ErrorCode::ConnectFailed,
            "Session is not open".to_string(),
        )
    })?;
    if session.session_id != session_id {
        return Err(diag::reject(
            SCOPE,
            "session_owner_mismatch",
            ErrorCode::ConnectFailed,
            "Deepgram audio send does not own the active session".to_string(),
        ));
    }
    if !session.active.load(Ordering::SeqCst) {
        return Err(diag::reject(
            SCOPE,
            "send_without_session",
            ErrorCode::ConnectFailed,
            "Session is not open".to_string(),
        ));
    }
    let sink = session.sink.clone();
    let active = session.active.clone();
    let last_audio_at = session.last_audio_at.clone();
    let emitter = session.emitter.clone();
    let owner_id = session.session_id.clone();
    match asr_deepgram_live::send_binary(sink, pcm, Some(active.clone())).await {
        asr_deepgram_live::WriteOutcome::Sent => {
            *last_audio_at.lock().await = Instant::now();
        }
        asr_deepgram_live::WriteOutcome::Skipped => {
            return Err(diag::reject(
                SCOPE,
                "send_without_session",
                ErrorCode::ConnectFailed,
                "Session stopped before the audio write began".to_string(),
            ));
        }
        asr_deepgram_live::WriteOutcome::Failed(error) => {
            active.store(false, Ordering::SeqCst);
            let failure = diag::fail_code(
                SCOPE,
                "send_audio",
                diag::websocket_code(&error),
                format!("Failed to send audio: {}", error),
            );
            if let Some(session_id) = owner_id {
                emitter(
                    asr_deepgram_live::DEEPGRAM_LIVE_ERROR_EVENT,
                    serde_json::json!({
                        "sessionId": session_id,
                        "message": failure.clone(),
                    }),
                );
            }
            return Err(failure);
        }
        asr_deepgram_live::WriteOutcome::TimedOut => {
            active.store(false, Ordering::SeqCst);
            let failure = diag::fail_code(
                SCOPE,
                "send_audio_timeout",
                ErrorCode::ProviderTimeout,
                "Deepgram audio write timed out; owner remains reserved".to_string(),
            );
            if let Some(session_id) = owner_id {
                emitter(
                    asr_deepgram_live::DEEPGRAM_LIVE_ERROR_EVENT,
                    serde_json::json!({
                        "sessionId": session_id,
                        "message": failure.clone(),
                    }),
                );
            }
            return Err(failure);
        }
    }
    Ok(())
}

/// Request Deepgram to finalize its current recognition buffer without waiting for a response.
#[tauri::command]
pub async fn deepgram_stream_finalize(session_id: String) -> Result<(), String> {
    let _lifecycle = RT_LIFECYCLE.lock().await;
    let current = RT_SESSION.lock().await;
    let session = current.as_ref().ok_or_else(|| {
        diag::reject(
            SCOPE,
            "finalize_without_session",
            ErrorCode::ConnectFailed,
            "Session is not open".to_string(),
        )
    })?;
    if session.session_id.as_deref() != Some(session_id.as_str()) {
        return Err(diag::reject(
            SCOPE,
            "session_owner_mismatch",
            ErrorCode::ConnectFailed,
            "Deepgram finalize does not own the active session".to_string(),
        ));
    }
    if !session.active.load(Ordering::SeqCst) {
        return Err(diag::reject(
            SCOPE,
            "finalize_without_session",
            ErrorCode::ConnectFailed,
            "Session is not open".to_string(),
        ));
    }
    let sink = session.sink.clone();
    let active = session.active.clone();
    let emitter = session.emitter.clone();
    match asr_deepgram_live::send_text(
        sink,
        serde_json::json!({ "type": "Finalize" }).to_string(),
        Some(active.clone()),
    )
    .await
    {
        asr_deepgram_live::WriteOutcome::Sent => Ok(()),
        asr_deepgram_live::WriteOutcome::Skipped => Err(diag::reject(
            SCOPE,
            "finalize_without_session",
            ErrorCode::ConnectFailed,
            "Session stopped before Finalize could be sent".to_string(),
        )),
        asr_deepgram_live::WriteOutcome::Failed(error) => {
            active.store(false, Ordering::SeqCst);
            let failure = diag::fail_code(
                SCOPE,
                "finalize",
                diag::websocket_code(&error),
                format!("Failed to send Deepgram Finalize: {}", error),
            );
            emitter(
                asr_deepgram_live::DEEPGRAM_LIVE_ERROR_EVENT,
                serde_json::json!({
                    "sessionId": session_id,
                    "message": failure.clone(),
                }),
            );
            Err(failure)
        }
        asr_deepgram_live::WriteOutcome::TimedOut => {
            active.store(false, Ordering::SeqCst);
            let failure = diag::fail_code(
                SCOPE,
                "finalize_timeout",
                ErrorCode::ProviderTimeout,
                "Deepgram Finalize write timed out; owner remains reserved".to_string(),
            );
            emitter(
                asr_deepgram_live::DEEPGRAM_LIVE_ERROR_EVENT,
                serde_json::json!({
                    "sessionId": session_id,
                    "message": failure.clone(),
                }),
            );
            Err(failure)
        }
    }
}

/// Why a finished realtime session has no usable result.
#[derive(Debug, PartialEq, Eq)]
enum RealtimeFailure {
    /// Deepgram reported an error on the wire.
    Recognition(String),
    /// The socket died while reading results.
    Transport(ErrorCode, String),
    /// The stream ended before Deepgram's Metadata marker with no text — a
    /// failed stream, not an empty recognition.
    ClosedBeforeResult,
}

/// Verdict for a finished realtime session.
///
/// Mirrors the buffered collector's completion rule: a server error or a socket
/// error is a failure, a stream that closed before Metadata with no text is a
/// failure, and a close after text (or after Metadata) keeps the salvaged transcript.
fn realtime_finish_result(state: &RtState) -> Result<String, RealtimeFailure> {
    if let Some(error) = &state.error {
        return Err(RealtimeFailure::Recognition(error.clone()));
    }
    if let Some((code, error)) = &state.transport_error {
        return Err(RealtimeFailure::Transport(*code, error.clone()));
    }
    let text = state.transcript.display();
    if !state.saw_metadata && text.is_empty() {
        return Err(RealtimeFailure::ClosedBeforeResult);
    }
    Ok(text)
}

/// Finish the session: send CloseStream, wait for the final transcript.
#[tauri::command]
pub async fn deepgram_stream_finish(session_id: Option<String>) -> Result<String, String> {
    finish_stream(session_id, FINISH_TIMEOUT).await
}

async fn finish_stream(
    session_id: Option<String>,
    finish_timeout: Duration,
) -> Result<String, String> {
    let mut lifecycle = RT_LIFECYCLE.lock().await;
    let (state, sink, active) = {
        let current = RT_SESSION.lock().await;
        let session = current.as_ref().ok_or_else(|| {
            diag::reject(
                SCOPE,
                "finish_without_session",
                ErrorCode::ConnectFailed,
                "Session is not open".to_string(),
            )
        })?;
        if session.session_id != session_id {
            return Err(diag::reject(
                SCOPE,
                "session_owner_mismatch",
                ErrorCode::ConnectFailed,
                "Deepgram finish does not own the active microphone session".to_string(),
            ));
        }
        if session.session_id.is_some() {
            return Err(diag::reject(
                SCOPE,
                "live_finish_unsupported",
                ErrorCode::ConnectFailed,
                "Live subtitle streams use Finalize and close, not cumulative finish".to_string(),
            ));
        }
        (
            session.state.clone(),
            session.sink.clone(),
            session.active.clone(),
        )
    };

    if !state.lock().await.finished {
        match asr_deepgram_live::send_text(sink, close_stream_text(), None).await {
            asr_deepgram_live::WriteOutcome::Sent => active.store(false, Ordering::SeqCst),
            asr_deepgram_live::WriteOutcome::Failed(error) => {
                active.store(false, Ordering::SeqCst);
                crate::logging::write_log_line(&format!(
                    "[RUST] [deepgram_stream] finish send CloseStream failed: {}",
                    error
                ));
            }
            asr_deepgram_live::WriteOutcome::TimedOut => {
                active.store(false, Ordering::SeqCst);
                crate::logging::write_log_line(
                    "[RUST] [deepgram_stream] finish send CloseStream timed out",
                );
            }
            asr_deepgram_live::WriteOutcome::Skipped => {
                unreachable!("Deepgram finish sends CloseStream without an active-state gate")
            }
        }
    }

    enum FinishVerdict {
        Finished(Result<String, RealtimeFailure>),
        TimedOut(String),
    }

    let deadline = Instant::now() + finish_timeout;
    let verdict = loop {
        // The verdict and the timeout snapshot are taken under one state lock, so a result
        // that lands at the deadline is either finished or part of the timeout text.
        let outcome = {
            let state = state.lock().await;
            if state.finished {
                Some(FinishVerdict::Finished(realtime_finish_result(&state)))
            } else if Instant::now() >= deadline {
                Some(FinishVerdict::TimedOut(state.transcript.display()))
            } else {
                None
            }
        };
        match outcome {
            Some(FinishVerdict::Finished(Ok(text))) => break Ok(text),
            Some(FinishVerdict::Finished(Err(RealtimeFailure::Recognition(message)))) => {
                break Err(diag::fail_code(
                    SCOPE,
                    "recognition_error",
                    ErrorCode::ConnectFailed,
                    format!("Recognition error: {}", message),
                ));
            }
            Some(FinishVerdict::Finished(Err(RealtimeFailure::Transport(code, message)))) => {
                break Err(diag::fail_code(
                    SCOPE,
                    "recv",
                    code,
                    format!("Failed to receive result: {}", message),
                ));
            }
            Some(FinishVerdict::Finished(Err(RealtimeFailure::ClosedBeforeResult))) => {
                break Err(diag::fail_code(
                    SCOPE,
                    "closed_before_result",
                    ErrorCode::ConnectFailed,
                    "Deepgram closed the connection before recognition completed".to_string(),
                ));
            }
            Some(FinishVerdict::TimedOut(text)) if text.is_empty() => {
                break Err(diag::fail_code(
                    SCOPE,
                    "finish_timeout",
                    ErrorCode::ProviderTimeout,
                    format!(
                        "Timed out waiting for the final result within {}ms",
                        finish_timeout.as_millis()
                    ),
                ));
            }
            Some(FinishVerdict::TimedOut(text)) => {
                diag::log(
                    SCOPE,
                    "finish_timeout",
                    "Timed out waiting for the final result; returning the partial transcript without the end-of-stream marker",
                );
                break Ok(text);
            }
            None => tokio::time::sleep(Duration::from_millis(30)).await,
        }
    };
    let cleanup = cleanup_realtime(&mut lifecycle).await.into_result();
    let text = verdict?;
    cleanup?;
    Ok(text)
}

/// Close the session without waiting for results (interrupted recording).
#[tauri::command]
pub async fn deepgram_stream_close(session_id: Option<String>) -> Result<(), String> {
    let mut lifecycle = RT_LIFECYCLE.lock().await;
    if let Some(session) = RT_SESSION.lock().await.as_ref() {
        if session.session_id != session_id {
            return Err(diag::reject(
                SCOPE,
                "session_owner_mismatch",
                ErrorCode::ConnectFailed,
                "Deepgram close does not own the active session".to_string(),
            ));
        }
    }
    cleanup_realtime(&mut lifecycle).await.into_result()
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::SinkExt;
    use std::sync::Mutex as StdMutex;

    static REALTIME_TEST_LOCK: once_cell::sync::Lazy<StdMutex<()>> =
        once_cell::sync::Lazy::new(|| StdMutex::new(()));

    struct TaskRetirementSignal(Option<tokio::sync::oneshot::Sender<()>>);

    impl Drop for TaskRetirementSignal {
        fn drop(&mut self) {
            if let Some(sender) = self.0.take() {
                let _ = sender.send(());
            }
        }
    }

    fn test_config(extra: serde_json::Value) -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "deepgram".to_string(),
            api_key: "fixture-key".to_string(),
            app_id: String::new(),
            extra,
        }
    }

    const TEST_BATCH_TIMEOUT: Duration = Duration::from_secs(60);

    #[test]
    fn listen_url_carries_the_verified_parameters() {
        let url = build_listen_url(
            "wss://api.deepgram.com/v1/listen",
            "nova-3",
            "multi",
            16000,
            &[],
        );
        assert_eq!(
            url,
            "wss://api.deepgram.com/v1/listen?model=nova-3&language=multi&interim_results=true&smart_format=true&encoding=linear16&sample_rate=16000&channels=1&endpointing=500"
        );
    }

    #[test]
    fn listen_url_encodes_config_values() {
        let url = build_listen_url(
            "wss://api.deepgram.com/v1/listen",
            "nova&keyterm=x",
            "ru",
            16000,
            &[],
        );
        assert!(url.contains("model=nova%26keyterm%3Dx"), "url={}", url);
        assert!(!url.contains("&keyterm="), "url={}", url);
    }

    #[test]
    fn model_and_language_default_to_nova3_multilingual() {
        let config = test_config(serde_json::json!({}));
        assert_eq!(resolve_model(&config), "nova-3");
        assert_eq!(resolve_language(&config), "multi");

        let config = test_config(serde_json::json!({ "model": "custom-model", "language": "ru" }));
        assert_eq!(resolve_model(&config), "custom-model");
        assert_eq!(resolve_language(&config), "ru");

        // "auto" means "let the model handle mixed speech" for this provider.
        let config = test_config(serde_json::json!({ "language": "auto" }));
        assert_eq!(resolve_language(&config), "multi");

        let config = test_config(serde_json::json!({ "language": "  " }));
        assert_eq!(resolve_language(&config), "multi");
    }

    #[test]
    fn parse_event_reads_results_metadata_and_errors() {
        assert_eq!(
            parse_event(
                r#"{"type":"Results","is_final":false,"speech_final":false,"channel":{"alternatives":[{"transcript":"The quick brown fod"}]}}"#
            ),
            ServerEvent::Results(DeepgramResult {
                audio_start_ms: 0,
                audio_end_ms: 0,
                text: "The quick brown fod".to_string(),
                is_final: false,
                speech_final: false,
                from_finalize: false,
            })
        );
        assert_eq!(
            parse_event(
                r#"{"type":"Results","is_final":true,"speech_final":true,"channel":{"alternatives":[{"transcript":"The quick brown fox jumps over the lazy dog."}]}}"#
            ),
            ServerEvent::Results(DeepgramResult {
                audio_start_ms: 0,
                audio_end_ms: 0,
                text: "The quick brown fox jumps over the lazy dog.".to_string(),
                is_final: true,
                speech_final: true,
                from_finalize: false,
            })
        );
        assert_eq!(
            parse_event(r#"{"type":"Metadata","request_id":"req-1"}"#),
            ServerEvent::Metadata
        );
        assert_eq!(
            parse_event(
                r#"{"type":"Error","err_code":"INVALID_AUTH","err_msg":"Invalid credentials."}"#
            ),
            ServerEvent::Error("Invalid credentials. (INVALID_AUTH)".to_string())
        );
        assert_eq!(
            parse_event(r#"{"type":"SpeechStarted"}"#),
            ServerEvent::Other
        );
        assert_eq!(parse_event("not json"), ServerEvent::Other);
    }

    #[test]
    fn live_result_parser_distinguishes_empty_boundaries_and_ranges() {
        let empty_boundary = parse_event(
            r#"{"type":"Results","is_final":true,"speech_final":true,"start":1.25,"duration":0.0,"from_finalize":true,"channel":{"alternatives":[{"transcript":""}]}}"#,
        );
        let empty_non_boundary = parse_event(
            r#"{"type":"Results","is_final":true,"speech_final":false,"start":1.25,"duration":0.0,"from_finalize":false,"channel":{"alternatives":[{"transcript":""}]}}"#,
        );
        let repeated_text_later = parse_event(
            r#"{"type":"Results","is_final":true,"speech_final":false,"start":2.0,"duration":0.5,"channel":{"alternatives":[{"transcript":"again"}]}}"#,
        );
        let repeated_text_earlier = parse_event(
            r#"{"type":"Results","is_final":true,"speech_final":false,"start":0.5,"duration":0.5,"channel":{"alternatives":[{"transcript":"again"}]}}"#,
        );

        for (actual, audio_start_ms, audio_end_ms, text, speech_final, from_finalize) in [
            (empty_boundary, 1250, 1250, "", true, true),
            (empty_non_boundary, 1250, 1250, "", false, false),
            (repeated_text_later, 2000, 2500, "again", false, false),
            (repeated_text_earlier, 500, 1000, "again", false, false),
        ] {
            assert_eq!(
                actual,
                ServerEvent::Results(DeepgramResult {
                    audio_start_ms,
                    audio_end_ms,
                    text: text.to_string(),
                    is_final: true,
                    speech_final,
                    from_finalize,
                })
            );
        }
    }

    #[test]
    fn batch_response_returns_recognized_text_and_distinguishes_empty_from_malformed() {
        let response = r#"{"metadata":{"request_id":"fixture"},"results":{"channels":[{"alternatives":[{"transcript":"Hello world.","confidence":0.99}]}]}}"#;
        assert_eq!(parse_batch_transcript(response).unwrap(), "Hello world.");
        assert_eq!(
            parse_batch_transcript(
                r#"{"results":{"channels":[{"alternatives":[{"transcript":""}]}]}}"#
            )
            .unwrap(),
            ""
        );
        for malformed in [
            "not json",
            r#"{"results":{}}"#,
            r#"{"results":{"channels":[{"alternatives":[{"transcript":null}]}]}}"#,
        ] {
            assert!(parse_batch_transcript(malformed).is_err());
        }
    }

    #[test]
    fn transcript_joins_final_segments_and_ignores_empty_finals() {
        let mut transcript = Transcript::default();
        transcript.apply_final("The quick brown fox jumps over the lazy dog.");
        transcript.apply_final("");
        transcript.apply_final("Please transcribe this sentence with punctuation.");
        assert_eq!(
            transcript.display(),
            "The quick brown fox jumps over the lazy dog. Please transcribe this sentence with punctuation."
        );

        // Interim replaces (per-segment full text); display appends it to committed.
        transcript.apply_interim("Numbers like");
        assert_eq!(
            transcript.display(),
            "The quick brown fox jumps over the lazy dog. Please transcribe this sentence with punctuation. Numbers like"
        );
        transcript.apply_interim("Numbers like twenty twenty six.");
        assert!(
            transcript
                .display()
                .ends_with("Numbers like twenty twenty six.")
        );

        // A final clears the interim and commits the segment.
        transcript.apply_final("Numbers like twenty twenty six.");
        assert_eq!(transcript.interim, "");
        assert!(
            transcript
                .display()
                .ends_with("Numbers like twenty twenty six.")
        );
    }

    #[derive(Default)]
    struct FixtureCapture {
        uri: String,
        authorization: Option<String>,
        audio_bytes: usize,
        close_stream: bool,
    }

    async fn spawn_fixture(messages: Vec<&'static str>) -> (String, JoinHandle<FixtureCapture>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let captured = Arc::new(StdMutex::new(FixtureCapture::default()));
            let capture = captured.clone();
            let mut ws = tokio_tungstenite::accept_hdr_async(
                stream,
                move |request: &tungstenite::handshake::server::Request,
                      response: tungstenite::handshake::server::Response| {
                    let mut c = capture.lock().unwrap();
                    c.uri = request.uri().to_string();
                    c.authorization = request
                        .headers()
                        .get(AUTHORIZATION)
                        .and_then(|value| value.to_str().ok())
                        .map(str::to_string);
                    Ok(response)
                },
            )
            .await
            .unwrap();

            while let Some(message) = ws.next().await {
                match message.unwrap() {
                    tungstenite::Message::Binary(data) => {
                        captured.lock().unwrap().audio_bytes += data.len()
                    }
                    tungstenite::Message::Text(text) => {
                        if text.contains("CloseStream") {
                            captured.lock().unwrap().close_stream = true;
                            break;
                        }
                    }
                    tungstenite::Message::Close(_) => break,
                    _ => {}
                }
            }
            for message in messages {
                let _ = ws
                    .send(tungstenite::Message::Text(message.to_string().into()))
                    .await;
            }
            let _ = ws.close(None).await;
            let result = std::mem::take(&mut *captured.lock().unwrap());
            result
        });
        (format!("ws://{}/v1/listen", address), handle)
    }

    async fn spawn_live_results_fixture(messages: Vec<&'static str>) -> (String, JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            for message in messages {
                ws.send(tungstenite::Message::Text(message.to_string().into()))
                    .await
                    .unwrap();
            }
            let _ = ws.close(None).await;
        });
        (format!("ws://{}/v1/listen", address), server)
    }

    /// Accepts the WebSocket handshake, then drops the TCP connection without a close frame.
    async fn spawn_dropped_socket_fixture() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            drop(ws);
        });
        format!("ws://{}/v1/listen", address)
    }

    /// Accepts the handshake and resets the TCP connection (RST) on the test's signal.
    /// A plain drop (FIN) does not make the close fail, while RST does. The signal is
    /// sent only after the client has read the handshake response; an RST right after
    /// 101 can discard that response.
    async fn spawn_reset_socket_fixture()
    -> (String, tokio::sync::oneshot::Sender<()>, JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (reset_tx, reset_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            reset_rx.await.unwrap();
            ws.get_ref().set_zero_linger().unwrap();
            drop(ws);
        });
        (format!("ws://{}/v1/listen", address), reset_tx, server)
    }

    async fn spawn_command_fixture() -> (String, JoinHandle<Vec<serde_json::Value>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut received = Vec::new();
            while let Some(message) = ws.next().await {
                match message.unwrap() {
                    tungstenite::Message::Binary(audio) => {
                        received.push(serde_json::json!({ "binary": Vec::from(audio) }));
                    }
                    tungstenite::Message::Text(text) => {
                        received.push(serde_json::from_str(&text).unwrap());
                    }
                    tungstenite::Message::Close(_) => {
                        let _ = ws.close(None).await;
                        break;
                    }
                    _ => {}
                }
            }
            received
        });
        (format!("ws://{}/v1/listen", address), server)
    }

    async fn spawn_finish_fixture() -> (String, JoinHandle<Vec<serde_json::Value>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut received = Vec::new();
            while let Some(message) = ws.next().await {
                match message.unwrap() {
                    tungstenite::Message::Text(text) => {
                        let value: serde_json::Value = serde_json::from_str(&text).unwrap();
                        if value["type"] == "CloseStream" {
                            received.push(value);
                            ws.send(tungstenite::Message::Text(
                                r#"{"type":"Results","is_final":true,"channel":{"alternatives":[{"transcript":"microphone result"}]}}"#.into(),
                            ))
                            .await
                            .unwrap();
                            ws.send(tungstenite::Message::Text(r#"{"type":"Metadata"}"#.into()))
                                .await
                                .unwrap();
                        }
                    }
                    tungstenite::Message::Close(_) => {
                        let _ = ws.close(None).await;
                        break;
                    }
                    _ => {}
                }
            }
            received
        });
        (format!("ws://{}/v1/listen", address), server)
    }

    /// Answers the client's Close frame but never answers CloseStream, so a finish
    /// deadline elapses while the reader can still retire. `initial_message` delivers a
    /// final result before the wait starts.
    async fn spawn_finish_timeout_fixture(
        initial_message: Option<&'static str>,
    ) -> (String, JoinHandle<Vec<serde_json::Value>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            if let Some(message) = initial_message {
                ws.send(tungstenite::Message::Text(message.into()))
                    .await
                    .unwrap();
            }
            let mut received = Vec::new();
            while let Some(message) = ws.next().await {
                match message.unwrap() {
                    tungstenite::Message::Text(text) => {
                        received.push(serde_json::from_str(&text).unwrap());
                    }
                    tungstenite::Message::Close(_) => {
                        let _ = ws.close(None).await;
                        break;
                    }
                    _ => {}
                }
            }
            received
        });
        (format!("ws://{}/v1/listen", address), server)
    }

    async fn spawn_keepalive_fixture() -> (
        String,
        JoinHandle<Vec<serde_json::Value>>,
        tokio::sync::oneshot::Receiver<Instant>,
    ) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (keepalive_tx, keepalive_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut received = Vec::new();
            let mut keepalive_tx = Some(keepalive_tx);
            ws.send(tungstenite::Message::Text(
                r#"{"type":"Results","is_final":false,"start":0.5,"duration":0.25,"channel":{"alternatives":[{"transcript":"before keepalive"}]}}"#.into(),
            ))
            .await
            .unwrap();
            while let Some(message) = ws.next().await {
                match message.unwrap() {
                    tungstenite::Message::Text(text) => {
                        let value: serde_json::Value = serde_json::from_str(&text).unwrap();
                        if value["type"] == "KeepAlive" {
                            received.push(value);
                            if let Some(keepalive_tx) = keepalive_tx.take() {
                                let _ = keepalive_tx.send(Instant::now());
                            }
                            ws.send(tungstenite::Message::Text(
                                r#"{"type":"Results","is_final":false,"start":1.0,"duration":0.25,"channel":{"alternatives":[{"transcript":"after keepalive"}]}}"#.into(),
                            ))
                            .await
                            .unwrap();
                        } else {
                            received.push(value);
                        }
                    }
                    tungstenite::Message::Binary(audio) => {
                        received.push(serde_json::json!({ "binary": Vec::from(audio) }));
                    }
                    tungstenite::Message::Close(_) => {
                        let _ = ws.close(None).await;
                        break;
                    }
                    _ => {}
                }
            }
            received
        });
        (format!("ws://{}/v1/listen", address), server, keepalive_rx)
    }

    async fn spawn_delayed_open_fixture() -> (
        String,
        tokio::sync::oneshot::Receiver<()>,
        tokio::sync::oneshot::Sender<()>,
        JoinHandle<Vec<serde_json::Value>>,
    ) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (accepted_tx, accepted_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let _ = accepted_tx.send(());
            release_rx.await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut received = Vec::new();
            while let Some(message) = ws.next().await {
                match message.unwrap() {
                    tungstenite::Message::Text(text) => {
                        received.push(serde_json::from_str(&text).unwrap());
                    }
                    tungstenite::Message::Close(_) => {
                        let _ = ws.close(None).await;
                        break;
                    }
                    _ => {}
                }
            }
            received
        });
        (
            format!("ws://{}/v1/listen", address),
            accepted_rx,
            release_tx,
            server,
        )
    }

    async fn install_fixture_owner(
        base: &str,
        session_id: &str,
    ) -> (
        tokio::sync::oneshot::Receiver<()>,
        tokio::sync::mpsc::UnboundedReceiver<(String, serde_json::Value)>,
    ) {
        let (ws, _) = connect_for_stream(
            base,
            "nova-3",
            "en",
            16000,
            &test_config(serde_json::json!({})),
            &[],
        )
        .await
        .unwrap();
        let (sink, stream) = ws.split();
        let sink = Arc::new(Mutex::new(sink));
        let state = Arc::new(Mutex::new(RtState::default()));
        let active = Arc::new(AtomicBool::new(true));
        let last_audio_at = Arc::new(Mutex::new(Instant::now()));
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<(String, serde_json::Value)>();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });
        let reader = tokio::spawn(run_realtime_reader(
            stream,
            state.clone(),
            Some(session_id.to_string()),
            emitter.clone(),
            active.clone(),
        ));
        let (retirement_tx, retirement_rx) = tokio::sync::oneshot::channel();
        let keepalive = tokio::spawn(async move {
            let _retirement_signal = TaskRetirementSignal(Some(retirement_tx));
            std::future::pending::<()>().await;
        });
        tokio::task::yield_now().await;
        *RT_SESSION.lock().await = Some(RealtimeSession {
            session_id: Some(session_id.to_string()),
            sink,
            state,
            active,
            last_audio_at,
            reader: Some(reader),
            keepalive: Some(keepalive),
            emitter,
        });
        (retirement_rx, rx)
    }

    #[tokio::test]
    async fn live_reader_routes_every_result_with_its_range_and_boundary_flags() {
        let (base, server) = spawn_live_results_fixture(vec![
            r#"{"type":"Results","is_final":false,"speech_final":false,"start":0.1,"duration":0.3,"channel":{"alternatives":[{"transcript":"hello wor"}]}}"#,
            r#"{"type":"Results","is_final":false,"speech_final":false,"start":0.1,"duration":0.4,"channel":{"alternatives":[{"transcript":"hello world"}]}}"#,
            r#"{"type":"Results","is_final":true,"speech_final":false,"start":0.5,"duration":0.3,"channel":{"alternatives":[{"transcript":"again"}]}}"#,
            r#"{"type":"Results","is_final":true,"speech_final":false,"start":1.5,"duration":0.3,"channel":{"alternatives":[{"transcript":"again"}]}}"#,
            r#"{"type":"KeepAlive"}"#,
            r#"{"type":"Results","is_final":true,"speech_final":true,"start":1.8,"duration":0.0,"from_finalize":true,"channel":{"alternatives":[{"transcript":""}]}}"#,
            r#"{"type":"Metadata"}"#,
        ])
        .await;
        let (ws, _) = connect_for_stream(
            &base,
            "nova-3",
            "en",
            16000,
            &test_config(serde_json::json!({})),
            &[],
        )
        .await
        .unwrap();
        let (_, stream) = ws.split();
        let state = Arc::new(Mutex::new(RtState::default()));
        let observed_state = state.clone();
        let active = Arc::new(AtomicBool::new(false));
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });

        run_realtime_reader(
            stream,
            state,
            Some("session-live".to_string()),
            emitter,
            active,
        )
        .await;
        server.await.unwrap();

        let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
        assert_eq!(events.len(), 5);
        assert!(
            events
                .iter()
                .all(|(event, _)| event == "deepgram-live-result")
        );
        assert_eq!(
            events[0].1,
            serde_json::json!({
                "sessionId": "session-live",
                "resultId": 1,
                "audioStartMs": 100,
                "audioEndMs": 400,
                "text": "hello wor",
                "isFinal": false,
                "speechFinal": false,
                "fromFinalize": false,
            })
        );
        assert_eq!(events[1].1["text"], "hello world");
        assert_eq!(events[2].1["text"], "again");
        assert_eq!(events[3].1["text"], "again");
        assert_eq!(events[3].1["audioStartMs"], 1500);
        assert_eq!(events[4].1["resultId"], 5);
        assert_eq!(events[4].1["text"], "");
        assert_eq!(events[4].1["audioStartMs"], 1800);
        assert_eq!(events[4].1["speechFinal"], true);
        assert_eq!(events[4].1["fromFinalize"], true);
        assert!(observed_state.lock().await.transcript.display().is_empty());
    }

    #[tokio::test]
    async fn untagged_reader_keeps_cumulative_microphone_events_and_ignores_empty_final() {
        let (base, server) = spawn_live_results_fixture(vec![
            r#"{"type":"Results","is_final":false,"start":0.0,"duration":0.2,"channel":{"alternatives":[{"transcript":"hello"}]}}"#,
            r#"{"type":"Results","is_final":true,"start":0.0,"duration":0.4,"channel":{"alternatives":[{"transcript":"hello there"}]}}"#,
            r#"{"type":"Results","is_final":true,"speech_final":true,"start":0.4,"duration":0.0,"channel":{"alternatives":[{"transcript":""}]}}"#,
            r#"{"type":"Metadata"}"#,
        ])
        .await;
        let (ws, _) = connect_for_stream(
            &base,
            "nova-3",
            "en",
            16000,
            &test_config(serde_json::json!({})),
            &[],
        )
        .await
        .unwrap();
        let (_, stream) = ws.split();
        let state = Arc::new(Mutex::new(RtState::default()));
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });

        run_realtime_reader(
            stream,
            state.clone(),
            None,
            emitter,
            Arc::new(AtomicBool::new(true)),
        )
        .await;
        server.await.unwrap();

        let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].0, "asr-partial");
        assert_eq!(events[0].1["text"], "hello");
        assert_eq!(events[1].1["text"], "hello there");
        let state = state.lock().await;
        assert_eq!(state.transcript.display(), "hello there");
        assert!(state.finished);
    }

    #[tokio::test]
    async fn live_reader_emits_provider_errors_immediately_with_captured_owner() {
        let (base, server) = spawn_live_results_fixture(vec![
            r#"{"type":"Error","err_code":"BAD_REQUEST","err_msg":"Invalid stream"}"#,
        ])
        .await;
        let (ws, _) = connect_for_stream(
            &base,
            "nova-3",
            "en",
            16000,
            &test_config(serde_json::json!({})),
            &[],
        )
        .await
        .unwrap();
        let (_, stream) = ws.split();
        let state = Arc::new(Mutex::new(RtState::default()));
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });

        run_realtime_reader(
            stream,
            state,
            Some("captured-owner".to_string()),
            emitter,
            Arc::new(AtomicBool::new(true)),
        )
        .await;
        server.await.unwrap();

        assert_eq!(
            rx.try_recv().unwrap(),
            (
                "deepgram-live-error".to_string(),
                serde_json::json!({
                    "sessionId": "captured-owner",
                    "message": "sayit_error:connect_failed:Invalid stream (BAD_REQUEST)",
                })
            )
        );
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn live_reader_reports_unexpected_socket_close_with_captured_owner() {
        let (base, server) = spawn_live_results_fixture(Vec::new()).await;
        let (ws, _) = connect_for_stream(
            &base,
            "nova-3",
            "en",
            16000,
            &test_config(serde_json::json!({})),
            &[],
        )
        .await
        .unwrap();
        let (_, stream) = ws.split();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });

        run_realtime_reader(
            stream,
            Arc::new(Mutex::new(RtState::default())),
            Some("closed-owner".to_string()),
            emitter,
            Arc::new(AtomicBool::new(true)),
        )
        .await;
        server.await.unwrap();

        assert_eq!(
            rx.try_recv().unwrap(),
            (
                "deepgram-live-error".to_string(),
                serde_json::json!({
                    "sessionId": "closed-owner",
                    "message": "sayit_error:connect_failed:Deepgram closed the live stream unexpectedly",
                })
            )
        );
        assert!(rx.try_recv().is_err());
    }

    /// A socket that dies without a close frame must keep the transport code the reader
    /// recorded into the finish verdict, instead of leaving finish only the error text.
    #[tokio::test]
    async fn realtime_finish_keeps_the_transport_code_when_the_socket_drops() {
        let base = spawn_dropped_socket_fixture().await;
        let (ws, _) = connect_for_stream(
            &base,
            "nova-3",
            "en",
            16000,
            &test_config(serde_json::json!({})),
            &[],
        )
        .await
        .unwrap();
        let (_, stream) = ws.split();
        let state = Arc::new(Mutex::new(RtState::default()));
        let emitter: EventEmitter = Arc::new(|_, _| {});
        run_realtime_reader(
            stream,
            state.clone(),
            None,
            emitter,
            Arc::new(AtomicBool::new(true)),
        )
        .await;

        let state = state.lock().await;
        match realtime_finish_result(&state) {
            Err(RealtimeFailure::Transport(code, message)) => {
                assert_eq!(code, ErrorCode::ProviderUnreachable, "{message}");
                assert!(!message.is_empty());
            }
            other => panic!("unexpected finish verdict: {other:?}"),
        }
    }

    /// A subtitle reader that loses the socket without a close frame reports one coded
    /// event, using the transport code instead of guessing from the error text.
    #[tokio::test]
    async fn live_reader_reports_a_dropped_socket_with_its_transport_code() {
        let base = spawn_dropped_socket_fixture().await;
        let (ws, _) = connect_for_stream(
            &base,
            "nova-3",
            "en",
            16000,
            &test_config(serde_json::json!({})),
            &[],
        )
        .await
        .unwrap();
        let (_, stream) = ws.split();
        let state = Arc::new(Mutex::new(RtState::default()));
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });

        run_realtime_reader(
            stream,
            state.clone(),
            Some("dropped-owner".to_string()),
            emitter,
            Arc::new(AtomicBool::new(true)),
        )
        .await;

        let (event, payload) = rx.try_recv().unwrap();
        assert_eq!(event, "deepgram-live-error");
        assert_eq!(payload["sessionId"], "dropped-owner");
        let message = payload["message"].as_str().unwrap();
        assert_eq!(
            crate::error_protocol::decode(message).map(|(code, _)| code),
            Some("provider_unreachable"),
            "{message}"
        );
        assert!(message.contains("Deepgram WebSocket reader failed"));
        assert!(rx.try_recv().is_err());

        let state = state.lock().await;
        assert_eq!(
            state.transport_error.as_ref().map(|(code, _)| *code),
            Some(ErrorCode::ProviderUnreachable)
        );
    }

    /// A normal stop marks the session inactive before the server's last messages arrive, so
    /// the reader reports neither a late server error nor the close that follows it.
    #[tokio::test]
    async fn live_reader_does_not_report_a_normal_stop() {
        let (base, server) = spawn_live_results_fixture(vec![
            r#"{"type":"Error","err_code":"BAD_REQUEST","err_msg":"Invalid stream"}"#,
        ])
        .await;
        let (ws, _) = connect_for_stream(
            &base,
            "nova-3",
            "en",
            16000,
            &test_config(serde_json::json!({})),
            &[],
        )
        .await
        .unwrap();
        let (_, stream) = ws.split();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });

        run_realtime_reader(
            stream,
            Arc::new(Mutex::new(RtState::default())),
            Some("stopped-owner".to_string()),
            emitter,
            Arc::new(AtomicBool::new(false)),
        )
        .await;
        server.await.unwrap();

        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn live_commands_fence_stale_owner_and_order_audio_finalize_and_close() {
        let _test_guard = REALTIME_TEST_LOCK.lock().unwrap();
        let (base, server) = spawn_command_fixture().await;
        let (keepalive_retired, _events) = install_fixture_owner(&base, "current-owner").await;

        let stale_audio = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [9u8]);
        assert!(
            deepgram_stream_send(stale_audio, Some("old-owner".to_string()))
                .await
                .is_err()
        );
        assert!(
            deepgram_stream_finalize("old-owner".to_string())
                .await
                .is_err()
        );
        assert!(
            deepgram_stream_close(Some("old-owner".to_string()))
                .await
                .is_err()
        );
        let untagged_audio =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [8u8]);
        assert!(deepgram_stream_send(untagged_audio, None).await.is_err());
        assert!(deepgram_stream_close(None).await.is_err());
        let oversized_pcm = vec![0u8; pcm_stream::MAX_LIVE_SEND_PCM_BYTES + 1];
        let oversized_audio =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, oversized_pcm);
        assert!(
            deepgram_stream_send(oversized_audio, Some("current-owner".to_string()))
                .await
                .is_err()
        );

        let first_audio =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [1u8, 2]);
        let second_audio =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [3u8, 4]);
        deepgram_stream_send(first_audio, Some("current-owner".to_string()))
            .await
            .unwrap();
        deepgram_stream_finalize("current-owner".to_string())
            .await
            .unwrap();
        deepgram_stream_send(second_audio, Some("current-owner".to_string()))
            .await
            .unwrap();
        deepgram_stream_close(Some("current-owner".to_string()))
            .await
            .unwrap();
        keepalive_retired.await.unwrap();

        let received = server.await.unwrap();
        assert_eq!(
            received,
            vec![
                serde_json::json!({ "binary": [1, 2] }),
                serde_json::json!({ "type": "Finalize" }),
                serde_json::json!({ "binary": [3, 4] }),
            ]
        );
        assert!(RT_SESSION.lock().await.is_none());
    }

    /// A failed subtitle audio write reports one coded failure: the event carries the
    /// same envelope string that the command returns.
    #[tokio::test]
    async fn live_send_write_failure_emits_the_same_coded_error() {
        let _test_guard = REALTIME_TEST_LOCK.lock().unwrap();
        let (base, server) = spawn_command_fixture().await;
        let (keepalive_retired, mut events) =
            install_fixture_owner(&base, "write-fail-owner").await;

        // The fixture answers a close frame, and the session's reader would report that answer
        // as an unexpected close before the write fails (and then mark the session inactive, so
        // the write would be skipped). Retire the reader first so the only event is the write's.
        let reader = RT_SESSION.lock().await.as_mut().unwrap().reader.take();
        if let Some(reader) = reader {
            reader.abort();
            let _ = reader.await;
        }
        // Closing the shared sink first makes the next audio write fail deterministically
        // instead of depending on how the peer tears the TCP connection down.
        let sink = RT_SESSION.lock().await.as_ref().unwrap().sink.clone();
        assert_eq!(
            asr_deepgram_live::close_socket(sink).await,
            asr_deepgram_live::CloseOutcome::Closed
        );

        let audio = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [1u8, 2]);
        let error = deepgram_stream_send(audio, Some("write-fail-owner".to_string()))
            .await
            .unwrap_err();

        let (event, payload) = events.recv().await.expect("a live error event");
        assert_eq!(event, "deepgram-live-error");
        assert_eq!(payload["sessionId"], "write-fail-owner");
        assert_eq!(payload["message"], error);
        assert_eq!(
            crate::error_protocol::decode(&error).map(|(code, _)| code),
            Some("connect_failed"),
            "{error}"
        );

        let mut current = RT_SESSION.lock().await;
        if let Some(session) = current.as_mut() {
            session.active.store(false, Ordering::SeqCst);
            if let Some(handle) = session.keepalive.take() {
                handle.abort();
            }
            if let Some(handle) = session.reader.take() {
                handle.abort();
            }
        }
        *current = None;
        drop(current);
        let _ = keepalive_retired.await;
        server.abort();
    }

    #[tokio::test]
    async fn production_open_sends_idle_keepalive_without_advancing_provider_audio_time() {
        let _test_guard = REALTIME_TEST_LOCK.lock().unwrap();
        let (base, server, keepalive_observed) = spawn_keepalive_fixture().await;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });
        let opened_at = Instant::now();

        open_realtime_session(
            &base,
            test_config(serde_json::json!({})),
            16000,
            None,
            Some("keepalive-owner".to_string()),
            emitter,
        )
        .await
        .unwrap();

        let first = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .unwrap()
            .1;
        assert_eq!(first["resultId"], 1);
        assert_eq!(first["audioStartMs"], 500);
        assert_eq!(first["audioEndMs"], 750);

        let keepalive_at = tokio::time::timeout(Duration::from_secs(5), keepalive_observed)
            .await
            .unwrap()
            .unwrap();
        let idle_elapsed = keepalive_at.duration_since(opened_at);
        assert!(idle_elapsed >= Duration::from_secs(3));
        assert!(idle_elapsed <= Duration::from_secs(5));

        let after_keepalive = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .unwrap()
            .1;
        assert_eq!(after_keepalive["resultId"], 2);
        assert_eq!(after_keepalive["audioStartMs"], 1000);
        assert_eq!(after_keepalive["audioEndMs"], 1250);

        deepgram_stream_close(Some("keepalive-owner".to_string()))
            .await
            .unwrap();
        assert_eq!(
            server.await.unwrap(),
            vec![serde_json::json!({ "type": "KeepAlive" })]
        );
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn close_waits_for_delayed_production_open_then_retires_its_socket_and_tasks() {
        let _test_guard = REALTIME_TEST_LOCK.lock().unwrap();
        let (base, accepted, release_handshake, server) = spawn_delayed_open_fixture().await;
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });
        let emitter_weak = Arc::downgrade(&emitter);
        let open_base = base.clone();
        let open_emitter = emitter.clone();
        let open = tokio::spawn(async move {
            open_realtime_session(
                &open_base,
                test_config(serde_json::json!({})),
                16000,
                None,
                Some("racing-owner".to_string()),
                open_emitter,
            )
            .await
        });
        accepted.await.unwrap();

        let (close_started_tx, close_started_rx) = tokio::sync::oneshot::channel();
        let (close_tx, mut close_rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let _ = close_started_tx.send(());
            let _ = close_tx.send(deepgram_stream_close(Some("racing-owner".to_string())).await);
        });
        close_started_rx.await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(100), &mut close_rx)
                .await
                .is_err()
        );
        assert!(RT_SESSION.lock().await.is_none());

        release_handshake.send(()).unwrap();
        open.await.unwrap().unwrap();
        close_rx.await.unwrap().unwrap();
        assert!(RT_SESSION.lock().await.is_none());
        assert!(server.await.unwrap().is_empty());
        drop(emitter);
        assert!(emitter_weak.upgrade().is_none());
    }

    async fn wait_until_reader_finished(state: &Arc<Mutex<RtState>>) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if state.lock().await.finished {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the reset must finish the session reader");
    }

    #[tokio::test]
    async fn close_releases_a_live_session_whose_socket_was_reset() {
        let _test_guard = REALTIME_TEST_LOCK.lock().unwrap();
        let (base, reset, reset_server) = spawn_reset_socket_fixture().await;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });
        open_realtime_session(
            &base,
            test_config(serde_json::json!({})),
            16000,
            None,
            Some("reset-owner".to_string()),
            emitter,
        )
        .await
        .unwrap();
        reset.send(()).unwrap();

        let payload = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let (event, payload) = rx.recv().await.unwrap();
                if event == "deepgram-live-error" && payload["sessionId"] == "reset-owner" {
                    return payload;
                }
            }
        })
        .await
        .expect("a reset socket reports its owner");
        assert_eq!(
            crate::error_protocol::decode(payload["message"].as_str().unwrap())
                .map(|(code, _)| code),
            Some("provider_unreachable"),
            "{payload}"
        );

        deepgram_stream_close(Some("reset-owner".to_string()))
            .await
            .unwrap();
        assert!(RT_SESSION.lock().await.is_none());

        let (healthy_base, healthy_server) = spawn_command_fixture().await;
        open_realtime_session(
            &healthy_base,
            test_config(serde_json::json!({})),
            16000,
            None,
            Some("next-owner".to_string()),
            Arc::new(|_, _| {}),
        )
        .await
        .unwrap();
        deepgram_stream_close(Some("next-owner".to_string()))
            .await
            .unwrap();
        assert!(RT_SESSION.lock().await.is_none());
        reset_server.await.unwrap();
        let _ = healthy_server.await.unwrap();
    }

    #[tokio::test]
    async fn cleanup_releases_after_a_failed_close_and_aborts_a_running_reader() {
        let _test_guard = REALTIME_TEST_LOCK.lock().unwrap();
        let (base, reset, reset_server) = spawn_reset_socket_fixture().await;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });
        open_realtime_session(
            &base,
            test_config(serde_json::json!({})),
            16000,
            None,
            Some("abort-owner".to_string()),
            emitter,
        )
        .await
        .unwrap();
        reset.send(()).unwrap();

        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let (event, payload) = rx.recv().await.unwrap();
                if event == "deepgram-live-error" && payload["sessionId"] == "abort-owner" {
                    break;
                }
            }
        })
        .await
        .expect("a reset socket reports its owner");

        let (retirement_tx, retirement_rx) = tokio::sync::oneshot::channel();
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let mut lifecycle = RT_LIFECYCLE.lock().await;
        {
            let mut current = RT_SESSION.lock().await;
            let previous = current
                .as_mut()
                .unwrap()
                .reader
                .replace(tokio::spawn(async move {
                    let _retirement_signal = TaskRetirementSignal(Some(retirement_tx));
                    let _ = ready_tx.send(());
                    std::future::pending::<()>().await;
                }));
            drop(previous);
        }
        ready_rx.await.expect("the replacement reader must start");

        let error = match cleanup_realtime(&mut lifecycle).await {
            CleanupOutcome::ReleasedWithError(error) => error,
            CleanupOutcome::Released => {
                panic!("cleanup released the slot without the close error")
            }
            CleanupOutcome::Reserved(error) => panic!("cleanup reserved the slot: {error}"),
        };
        drop(lifecycle);
        let (code, detail) = crate::error_protocol::decode(&error).unwrap();
        assert_eq!(code, "connect_failed", "{error}");
        assert!(
            detail.starts_with("Failed to close Deepgram stream"),
            "detail={detail}"
        );
        assert!(RT_SESSION.lock().await.is_none());
        retirement_rx
            .await
            .expect("the pending reader task must be aborted");
        reset_server.await.unwrap();
    }

    #[tokio::test]
    async fn open_replaces_a_dictation_session_whose_socket_was_reset() {
        let _test_guard = REALTIME_TEST_LOCK.lock().unwrap();
        let (base, reset, reset_server) = spawn_reset_socket_fixture().await;
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });
        open_realtime_session(
            &base,
            test_config(serde_json::json!({})),
            16000,
            None,
            None,
            emitter,
        )
        .await
        .unwrap();
        reset.send(()).unwrap();

        let state = RT_SESSION.lock().await.as_ref().unwrap().state.clone();
        wait_until_reader_finished(&state).await;
        assert!(
            state.lock().await.transport_error.is_some(),
            "the reset must be reported as a transport failure"
        );

        let (healthy_base, healthy_server) = spawn_command_fixture().await;
        open_realtime_session(
            &healthy_base,
            test_config(serde_json::json!({})),
            16000,
            None,
            None,
            Arc::new(|_, _| {}),
        )
        .await
        .unwrap();
        deepgram_stream_close(None).await.unwrap();
        assert!(RT_SESSION.lock().await.is_none());
        reset_server.await.unwrap();
        let _ = healthy_server.await.unwrap();
    }

    #[tokio::test]
    async fn finish_reports_the_reset_and_releases_the_session() {
        let _test_guard = REALTIME_TEST_LOCK.lock().unwrap();
        let (base, reset, reset_server) = spawn_reset_socket_fixture().await;
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });
        open_realtime_session(
            &base,
            test_config(serde_json::json!({})),
            16000,
            None,
            None,
            emitter,
        )
        .await
        .unwrap();
        reset.send(()).unwrap();

        let state = RT_SESSION.lock().await.as_ref().unwrap().state.clone();
        wait_until_reader_finished(&state).await;

        let error = deepgram_stream_finish(None).await.unwrap_err();
        let (code, detail) = crate::error_protocol::decode(&error).unwrap();
        assert_eq!(code, "provider_unreachable", "{error}");
        assert!(
            detail.starts_with("Failed to receive result"),
            "detail={detail}"
        );
        assert!(RT_SESSION.lock().await.is_none());
        reset_server.await.unwrap();
    }

    #[tokio::test]
    async fn untagged_finish_sends_close_stream_and_returns_cumulative_microphone_text() {
        let _test_guard = REALTIME_TEST_LOCK.lock().unwrap();
        let (base, server) = spawn_finish_fixture().await;
        let (ws, _) = connect_for_stream(
            &base,
            "nova-3",
            "en",
            16000,
            &test_config(serde_json::json!({})),
            &[],
        )
        .await
        .unwrap();
        let (sink, stream) = ws.split();
        let state = Arc::new(Mutex::new(RtState::default()));
        let active = Arc::new(AtomicBool::new(true));
        let (tx, _) = tokio::sync::mpsc::unbounded_channel::<(String, serde_json::Value)>();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });
        let reader = tokio::spawn(run_realtime_reader(
            stream,
            state.clone(),
            None,
            emitter.clone(),
            active.clone(),
        ));
        *RT_SESSION.lock().await = Some(RealtimeSession {
            session_id: None,
            sink: Arc::new(Mutex::new(sink)),
            state,
            active,
            last_audio_at: Arc::new(Mutex::new(Instant::now())),
            reader: Some(reader),
            keepalive: None,
            emitter,
        });

        let transcript = deepgram_stream_finish(None).await.unwrap();

        assert_eq!(transcript, "microphone result");
        assert_eq!(
            server.await.unwrap(),
            vec![serde_json::json!({ "type": "CloseStream" })]
        );
        assert!(RT_SESSION.lock().await.is_none());
    }

    #[tokio::test]
    async fn finish_timeout_without_text_is_a_provider_timeout() {
        let _test_guard = REALTIME_TEST_LOCK.lock().unwrap();
        let (base, server) = spawn_finish_timeout_fixture(None).await;
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });
        open_realtime_session(
            &base,
            test_config(serde_json::json!({})),
            16000,
            None,
            None,
            emitter,
        )
        .await
        .unwrap();

        let error = finish_stream(None, Duration::from_millis(200))
            .await
            .unwrap_err();
        let (code, detail) = crate::error_protocol::decode(&error).unwrap();
        assert_eq!(code, "provider_timeout", "{error}");
        assert!(
            detail.contains("Timed out waiting for the final result"),
            "detail={detail}"
        );
        assert!(RT_SESSION.lock().await.is_none());
        let received = server.await.unwrap();
        assert!(
            received.iter().any(|value| value["type"] == "CloseStream"),
            "received={received:?}"
        );
    }

    #[tokio::test]
    async fn finish_timeout_keeps_the_partial_text() {
        let _test_guard = REALTIME_TEST_LOCK.lock().unwrap();
        let (base, server) = spawn_finish_timeout_fixture(Some(
            r#"{"type":"Results","is_final":true,"channel":{"alternatives":[{"transcript":"partial microphone text"}]}}"#,
        ))
        .await;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });
        open_realtime_session(
            &base,
            test_config(serde_json::json!({})),
            16000,
            None,
            None,
            emitter,
        )
        .await
        .unwrap();

        let partial = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let (event, payload) = rx.recv().await.unwrap();
                if event == "asr-partial" {
                    return payload["text"].as_str().unwrap().to_string();
                }
            }
        })
        .await
        .expect("the final result must be emitted before finish");
        assert_eq!(partial, "partial microphone text");

        let text = finish_stream(None, Duration::from_millis(200))
            .await
            .unwrap();
        assert_eq!(text, "partial microphone text");
        assert!(RT_SESSION.lock().await.is_none());
        let received = server.await.unwrap();
        assert!(
            received.iter().any(|value| value["type"] == "CloseStream"),
            "received={received:?}"
        );
    }

    // Exercise the same collector used by buffered session finish and connection probes.
    async fn collect_fixture_result(
        base: &str,
        pcm: &[u8],
        config: &AsrProviderConfig,
    ) -> Result<(String, bool), String> {
        let (mut ws, _) = connect_for_stream(
            base,
            &resolve_model(config),
            &resolve_language(config),
            16000,
            config,
            &[],
        )
        .await?;
        ws.send(tungstenite::Message::Binary(pcm.to_vec().into()))
            .await
            .unwrap();
        ws.send(tungstenite::Message::Text(close_stream_text().into()))
            .await
            .unwrap();
        let mut transcript = Transcript::default();
        let result = collect_results(&mut ws, &mut transcript).await;
        let _ = ws.close(None).await;
        Ok((transcript.display(), result?))
    }

    #[tokio::test]
    async fn socket_collector_authenticates_sends_audio_and_accumulates_final_text() {
        let (base, server) = spawn_fixture(vec![
            r#"{"type":"Results","is_final":false,"channel":{"alternatives":[{"transcript":"Hello wor"}]}}"#,
            r#"{"type":"Results","is_final":true,"speech_final":true,"channel":{"alternatives":[{"transcript":"Hello world."}]}}"#,
            r#"{"type":"Results","is_final":true,"speech_final":true,"channel":{"alternatives":[{"transcript":""}]}}"#,
            r#"{"type":"Metadata","request_id":"fixture-request"}"#,
        ])
        .await;

        let pcm = vec![7u8; pcm_stream::FRAME_BYTES * 2];
        let (text, metadata) =
            collect_fixture_result(&base, &pcm, &test_config(serde_json::json!({})))
                .await
                .unwrap();
        let captured = server.await.unwrap();

        assert_eq!(text, "Hello world.");
        assert!(metadata);
        assert_eq!(captured.authorization.as_deref(), Some("Token fixture-key"));
        assert!(
            captured.uri.contains("model=nova-3"),
            "uri={}",
            captured.uri
        );
        assert!(
            captured.uri.contains("language=multi"),
            "uri={}",
            captured.uri
        );
        assert!(
            captured.uri.contains("interim_results=true"),
            "uri={}",
            captured.uri
        );
        assert!(
            captured.uri.contains("smart_format=true"),
            "uri={}",
            captured.uri
        );
        assert!(
            captured.uri.contains("encoding=linear16"),
            "uri={}",
            captured.uri
        );
        assert!(
            captured.uri.contains("sample_rate=16000"),
            "uri={}",
            captured.uri
        );
        assert!(captured.uri.contains("channels=1"), "uri={}", captured.uri);
        assert!(
            captured.uri.contains("endpointing=500"),
            "uri={}",
            captured.uri
        );
        assert!(captured.close_stream);
        assert_eq!(captured.audio_bytes, pcm.len());
    }

    #[tokio::test]
    async fn socket_collector_reports_server_errors() {
        let (base, server) = spawn_fixture(vec![
            r#"{"type":"Error","err_code":"INVALID_AUTH","err_msg":"Invalid credentials."}"#,
        ])
        .await;

        let error = collect_fixture_result(
            &base,
            &[1u8; pcm_stream::FRAME_BYTES],
            &test_config(serde_json::json!({})),
        )
        .await
        .unwrap_err();
        let _ = server.await.unwrap();

        assert!(error.contains("Invalid credentials."), "error={}", error);
    }

    #[tokio::test]
    async fn socket_collector_keeps_text_and_reports_missing_metadata_on_close() {
        let (base, server) = spawn_fixture(vec![
            r#"{"type":"Results","is_final":true,"speech_final":true,"channel":{"alternatives":[{"transcript":"Salvaged text."}]}}"#,
        ])
        .await;

        let (text, metadata) = collect_fixture_result(
            &base,
            &[1u8; pcm_stream::FRAME_BYTES],
            &test_config(serde_json::json!({})),
        )
        .await
        .unwrap();
        let _ = server.await.unwrap();

        assert_eq!(text, "Salvaged text.");
        assert!(!metadata);
    }

    #[tokio::test]
    async fn socket_collector_does_not_confirm_completion_on_an_empty_close() {
        let (base, server) = spawn_fixture(Vec::new()).await;

        let (text, metadata) = collect_fixture_result(
            &base,
            &[1u8; pcm_stream::FRAME_BYTES],
            &test_config(serde_json::json!({})),
        )
        .await
        .unwrap();
        let _ = server.await.unwrap();

        assert!(text.is_empty());
        assert!(!metadata);
    }

    #[tokio::test]
    async fn batch_posts_exact_pcm_with_selected_model_language_and_authentication() {
        let (base, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            r#"{"metadata":{"request_id":"fixture"},"results":{"channels":[{"alternatives":[{"transcript":"Hello world."}]}]}}"#.to_string(),
        );
        let pcm = vec![7u8; pcm_stream::FRAME_BYTES * 2];
        let config =
            test_config(serde_json::json!({ "model": "nova&keyterm=x", "language": "uk" }));
        let result = run_batch(
            &base,
            &pcm,
            16000,
            &config,
            &["not-opted-in".to_string()],
            TEST_BATCH_TIMEOUT,
        )
        .await
        .unwrap();
        let request = server.join().unwrap();
        let header_end = request
            .windows(4)
            .position(|part| part == b"\r\n\r\n")
            .unwrap();
        let headers = String::from_utf8_lossy(&request[..header_end]).to_ascii_lowercase();
        assert_eq!(result.result.text, "Hello world.");
        assert_eq!(result.warning, None);
        assert!(headers.starts_with("post /response?"));
        for parameter in [
            "model=nova%26keyterm%3dx",
            "language=uk",
            "smart_format=true",
            "encoding=linear16",
            "sample_rate=16000",
            "channels=1",
        ] {
            assert!(
                headers.contains(parameter),
                "missing {parameter}: {headers}"
            );
        }
        assert!(!headers.contains("&keyterm="));
        assert!(!headers.contains("interim_results="));
        assert!(headers.contains("authorization: token fixture-key"));
        assert!(headers.contains("content-type: audio/raw"));
        assert!(headers.contains(&super::super::http_client::USER_AGENT.to_ascii_lowercase()));
        assert_eq!(&request[header_end + 4..], pcm.as_slice());
    }

    #[tokio::test]
    async fn batch_empty_transcript_is_a_valid_empty_result() {
        let (base, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            r#"{"results":{"channels":[{"alternatives":[{"transcript":""}]}]}}"#.to_string(),
        );
        let result = run_batch(
            &base,
            &[0u8; pcm_stream::FRAME_BYTES],
            16000,
            &test_config(serde_json::json!({})),
            &[],
            TEST_BATCH_TIMEOUT,
        )
        .await
        .unwrap();
        server.join().unwrap();
        assert!(result.result.text.is_empty());
    }

    /// A malformed success is connect_failed even when the parser's message contains a
    /// status-like number: the padded body puts the JSON error at column 401, which the text
    /// rules would have read as a rejected key.
    #[tokio::test]
    async fn batch_malformed_success_is_connect_failed_not_text_classified() {
        let padded = format!("{}x", " ".repeat(400));
        for body in [
            r#"{"results": 401}"#,
            "<html>401 timed out model not found</html>",
            padded.as_str(),
        ] {
            let (base, server) = super::super::http_client::test_support::spawn_response_server(
                200,
                body.to_string(),
            );
            let error = run_batch(
                &base,
                &[1u8; pcm_stream::FRAME_BYTES],
                16000,
                &test_config(serde_json::json!({})),
                &[],
                TEST_BATCH_TIMEOUT,
            )
            .await
            .unwrap_err();
            server.join().unwrap();

            assert!(
                error.starts_with("sayit_error:connect_failed:"),
                "body={body}: {error}"
            );
            if body == padded {
                assert!(error.contains("column 401"), "{error}");
            }
        }
    }

    #[tokio::test]
    async fn batch_send_and_body_timeouts_report_provider_timeout_with_phase_details() {
        let response_body =
            r#"{"results":{"channels":[{"alternatives":[{"transcript":"late"}]}]}}"#;
        for (phase, delay_body, expected_detail) in [
            ("send", false, "Deepgram batch request failed"),
            ("body", true, "Failed to read Deepgram batch response"),
        ] {
            let spawn_server = if delay_body {
                super::super::http_client::test_support::spawn_response_server_with_delayed_body
            } else {
                super::super::http_client::test_support::spawn_delayed_response_server
            };
            let (endpoint, server) =
                spawn_server(Duration::from_millis(500), 200, response_body.to_string());
            let base = format!(
                "{}/deepgram-private-endpoint-marker",
                endpoint.trim_end_matches("/response")
            );
            let result = run_batch(
                &base,
                &[1u8; pcm_stream::FRAME_BYTES],
                16000,
                &test_config(serde_json::json!({})),
                &[],
                Duration::from_millis(100),
            )
            .await;
            let _request = server.join().unwrap();
            let error = result.unwrap_err();

            assert_eq!(
                crate::error_protocol::decode(&error),
                Some(("provider_timeout", expected_detail)),
                "phase={phase}: error={error}"
            );
            assert!(
                !error.contains("fixture-key"),
                "phase={phase}: error leaked the API key: {error}"
            );
            assert!(
                !error.contains("deepgram-private-endpoint-marker"),
                "phase={phase}: error leaked the endpoint: {error}"
            );
        }
    }

    #[test]
    fn payment_required_is_an_insufficient_balance_failure() {
        let error = batch_http_error(
            reqwest::StatusCode::PAYMENT_REQUIRED,
            &reqwest::header::HeaderMap::new(),
        );
        assert!(error.starts_with("sayit_error:provider_insufficient_balance:"));
    }

    #[tokio::test]
    async fn batch_rejects_http_errors_and_redirects_without_exposing_provider_body() {
        for (status, code) in [
            (307, "connect_failed"),
            (401, "provider_bad_key"),
            (403, "provider_forbidden"),
            (429, "provider_rate_limit"),
            (500, "connect_failed"),
        ] {
            let marker = "private-provider-body-marker";
            let (base, server) = super::super::http_client::test_support::spawn_response_server(
                status,
                format!(r#"{{"error":"{marker}"}}"#),
            );
            let error = run_batch(
                &base,
                &[1u8; pcm_stream::FRAME_BYTES],
                16000,
                &test_config(serde_json::json!({})),
                &[],
                TEST_BATCH_TIMEOUT,
            )
            .await
            .unwrap_err();
            server.join().unwrap();
            assert!(
                error.starts_with(&format!("sayit_error:{code}:")),
                "{error}"
            );
            assert!(error.contains(&format!("http={status}")), "{error}");
            assert!(!error.contains(marker));
        }
    }

    const KEYTERM_LIMIT_BODY: &str = r#"{"err_code":"Bad Request","err_msg":"Bad Request: Keyterm limit exceeded. The maximum number of tokens across all keyterms is 500."}"#;

    fn spawn_sequence_server(
        responses: Vec<(u16, String)>,
    ) -> (String, std::thread::JoinHandle<Vec<Vec<u8>>>) {
        use std::io::Write;
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let mut requests = Vec::new();
            let deadline = std::time::Instant::now() + Duration::from_secs(3);
            while requests.len() < responses.len() && std::time::Instant::now() < deadline {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream.set_nonblocking(false).unwrap();
                        stream
                            .set_read_timeout(Some(Duration::from_secs(2)))
                            .unwrap();
                        let request =
                            super::super::http_client::test_support::read_request(&mut stream)
                                .unwrap();
                        let (status, body) = &responses[requests.len()];
                        let location = if *status == 307 {
                            "Location: http://127.0.0.1:1/redirect\r\n"
                        } else {
                            ""
                        };
                        std::thread::sleep(Duration::from_millis(40));
                        write!(
                            stream,
                            "HTTP/1.1 {} Test Response\r\n{}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            status,
                            location,
                            body.len(),
                            body
                        )
                        .unwrap();
                        requests.push(request);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("HTTP fixture failed: {}", error),
                }
            }
            requests
        });
        (format!("http://{}/response", address), server)
    }

    fn request_query(request: &[u8]) -> Vec<(String, String)> {
        let request = String::from_utf8_lossy(request);
        let target = request
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap();
        reqwest::Url::parse(&format!("http://fixture{}", target))
            .unwrap()
            .query_pairs()
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect()
    }

    #[test]
    fn keyterms_require_the_literal_boolean_opt_in_and_sanitize_terms() {
        let hotwords = vec![
            " First ".to_string(),
            "first".to_string(),
            " \t".to_string(),
            " Second ".to_string(),
            "SECOND".to_string(),
        ];
        for extra in [
            serde_json::json!({}),
            serde_json::json!({ "keyterms_enabled": false }),
            serde_json::json!({ "keyterms_enabled": "false" }),
            serde_json::json!({ "keyterms_enabled": "true" }),
        ] {
            assert!(resolve_keyterms(&test_config(extra), &hotwords).is_empty());
        }

        assert_eq!(
            resolve_keyterms(
                &test_config(serde_json::json!({ "keyterms_enabled": true })),
                &hotwords
            ),
            vec!["First".to_string(), "Second".to_string()]
        );
    }

    #[test]
    fn keyterms_are_capped_at_100_in_input_order() {
        let hotwords: Vec<String> = (0..101).map(|index| format!("term-{index}")).collect();
        let resolved = resolve_keyterms(
            &test_config(serde_json::json!({ "keyterms_enabled": true })),
            &hotwords,
        );

        assert_eq!(resolved.len(), 100);
        assert_eq!(resolved, hotwords[..100].to_vec());
    }

    #[test]
    fn keyterm_url_contains_the_first_100_resolved_terms_in_input_order() {
        let hotwords: Vec<String> = (0..101).map(|index| format!("term-{index}")).collect();
        let resolved = resolve_keyterms(
            &test_config(serde_json::json!({ "keyterms_enabled": true })),
            &hotwords,
        );
        let url = build_listen_url(
            "wss://api.deepgram.com/v1/listen",
            "nova-3",
            "multi",
            16000,
            &resolved,
        );
        let keyterms: Vec<String> = reqwest::Url::parse(&url)
            .unwrap()
            .query_pairs()
            .filter_map(|(key, value)| (key == "keyterm").then(|| value.into_owned()))
            .collect();

        assert_eq!(keyterms.len(), 100);
        assert_eq!(keyterms, hotwords[..100].to_vec());
    }

    #[test]
    fn keyterms_deduplicate_case_insensitively_preserving_first_spelling_and_order() {
        let hotwords = vec![
            "Alpha".to_string(),
            " beta ".to_string(),
            "ALPHA".to_string(),
            "Beta".to_string(),
            "gamma".to_string(),
            "GAMMA".to_string(),
        ];

        assert_eq!(
            resolve_keyterms(
                &test_config(serde_json::json!({ "keyterms_enabled": true })),
                &hotwords
            ),
            vec!["Alpha".to_string(), "beta".to_string(), "gamma".to_string()]
        );
    }

    #[test]
    fn keyterm_limit_detection_matches_the_err_msg_marker_and_bounds_the_body() {
        assert!(has_keyterm_limit_message(br#"{"err_code":"Bad Request","err_msg":"Bad Request: Keyterm limit exceeded. The maximum number of tokens across all keyterms is 500."}"#));
        assert!(has_keyterm_limit_message(KEYTERM_LIMIT_BODY.as_bytes()));
        // Wording drift around the marker must not send an over-limit dictionary down
        // the generic 400 path.
        assert!(has_keyterm_limit_message(br#"{"err_msg":"Keyterm limit exceeded. The maximum number of tokens across all keyterms is 500. Please retry."}"#));
        assert!(has_keyterm_limit_message(
            br#"{"err_msg":"KEYTERM LIMIT EXCEEDED"}"#
        ));
        // Only `err_msg` counts, and other rejections must not trigger a retry.
        assert!(!has_keyterm_limit_message(br#"{"message":"Keyterm limit exceeded. The maximum number of tokens across all keyterms is 500."}"#));
        assert!(!has_keyterm_limit_message(
            br#"{"err_msg":"Invalid keyterm parameter"}"#
        ));
        assert!(!has_keyterm_limit_message(
            br#"{"err_msg":"invalid request"}"#
        ));

        let oversized = format!(
            "{}{}",
            KEYTERM_LIMIT_BODY,
            " ".repeat(MAX_KEYTERM_ERROR_BODY_BYTES)
        );
        assert!(!has_keyterm_limit_message(oversized.as_bytes()));
    }

    fn word_json(word: &str, punctuated: &str, start: f64, end: f64) -> serde_json::Value {
        serde_json::json!({ "word": word, "punctuated_word": punctuated, "start": start, "end": end })
    }

    fn context_body() -> String {
        serde_json::json!({ "results": { "channels": [{ "alternatives": [{
            "transcript": "Old boundary, world.",
            "words": [
                word_json("old", "Old", 0.2, 0.9),
                word_json("boundary", "boundary,", 0.5, 1.5),
                word_json("world", "world.", 1.6, 2.0)
            ]
        }] }] } })
        .to_string()
    }

    #[test]
    fn leading_context_keeps_words_whose_midpoint_is_at_or_after_the_boundary() {
        assert_eq!(
            parse_batch_transcript_after_context(&context_body(), 1000, "en").unwrap(),
            "boundary, world."
        );
    }

    #[test]
    fn zero_leading_context_returns_the_plain_transcript() {
        let body =
            r#"{"results":{"channels":[{"alternatives":[{"transcript":"  Plain text.  "}]}]}}"#;
        assert_eq!(
            parse_batch_transcript_after_context(body, 0, "en").unwrap(),
            "Plain text."
        );
    }

    #[test]
    fn leading_context_requires_word_timings() {
        let body = r#"{"results":{"channels":[{"alternatives":[{"transcript":"Plain text."}]}]}}"#;
        let error = parse_batch_transcript_after_context(body, 1000, "en").unwrap_err();
        assert!(error.contains("word timings"), "{error}");
    }

    #[test]
    fn leading_context_joins_chinese_and_japanese_words_without_spaces() {
        let body = serde_json::json!({ "results": { "channels": [{ "alternatives": [{
            "transcript": "",
            "words": [word_json("你", "你", 1.2, 1.4), word_json("好", "好。", 1.4, 1.6)]
        }] }] } })
        .to_string();
        assert_eq!(
            parse_batch_transcript_after_context(&body, 1000, "zh-CN").unwrap(),
            "你好。"
        );
        assert_eq!(
            parse_batch_transcript_after_context(&body, 1000, "ja-JP").unwrap(),
            "你好。"
        );
    }

    fn timed_words_body(words: &[&str]) -> String {
        let words: Vec<serde_json::Value> = words
            .iter()
            .enumerate()
            .map(|(index, word)| {
                let start = 1.2 + 0.2 * index as f64;
                word_json(word, word, start, start + 0.2)
            })
            .collect();
        serde_json::json!({ "results": { "channels": [{ "alternatives": [{
            "transcript": "",
            "words": words
        }] }] } })
        .to_string()
    }

    #[test]
    fn leading_context_joins_japanese_words_without_spaces_in_multi_language_mode() {
        let body = timed_words_body(&[
            "\u{3053}\u{3093}\u{306b}\u{3061}\u{306f}",
            "\u{4e16}\u{754c}\u{3002}",
        ]);
        assert_eq!(
            parse_batch_transcript_after_context(&body, 1000, "multi").unwrap(),
            "\u{3053}\u{3093}\u{306b}\u{3061}\u{306f}\u{4e16}\u{754c}\u{3002}"
        );
    }

    #[test]
    fn leading_context_puts_one_space_where_japanese_and_latin_words_meet_in_multi() {
        let body = timed_words_body(&[
            "\u{65e5}\u{672c}\u{8a9e}\u{3002}",
            "Hello",
            "\u{4e16}\u{754c}",
        ]);
        assert_eq!(
            parse_batch_transcript_after_context(&body, 1000, "multi").unwrap(),
            "\u{65e5}\u{672c}\u{8a9e}\u{3002} Hello \u{4e16}\u{754c}"
        );
    }

    #[test]
    fn leading_context_joins_adjacent_cjk_words_without_spaces_in_any_spaced_language() {
        let body = timed_words_body(&["\u{4f60}", "\u{597d}\u{3002}"]);
        for language in ["en", "ru", "multi"] {
            assert_eq!(
                parse_batch_transcript_after_context(&body, 1000, language).unwrap(),
                "\u{4f60}\u{597d}\u{3002}",
                "{language}"
            );
        }
    }

    #[test]
    fn leading_context_joins_english_words_with_spaces() {
        let body = timed_words_body(&["Hello", "there."]);
        assert_eq!(
            parse_batch_transcript_after_context(&body, 1000, "en").unwrap(),
            "Hello there."
        );
    }

    #[test]
    fn leading_context_never_adds_spaces_for_explicit_chinese_or_japanese() {
        let body = timed_words_body(&["Hello", "\u{4e16}\u{754c}", "ok"]);
        for language in ["zh", "zh-CN", "ja", "ja-JP"] {
            assert_eq!(
                parse_batch_transcript_after_context(&body, 1000, language).unwrap(),
                "Hello\u{4e16}\u{754c}ok",
                "{language}"
            );
        }
    }

    #[test]
    fn leading_context_word_join_recognizes_the_unspaced_script_ranges() {
        for character in [
            '\u{3400}', '\u{4dbf}', '\u{4e00}', '\u{9fff}', '\u{f900}', '\u{faff}', '\u{3040}',
            '\u{309f}', '\u{30a0}', '\u{30ff}', '\u{3000}', '\u{303f}', '\u{ff00}', '\u{ff66}',
            '\u{ff9f}', '\u{ffef}',
        ] {
            assert!(
                is_unspaced_script_char(character),
                "U+{:04X}",
                character as u32
            );
        }
        for character in [
            'a', 'Z', '7', ' ', '.', '\u{0416}', '\u{ac00}', '\u{33ff}', '\u{2fff}', '\u{fb00}',
        ] {
            assert!(
                !is_unspaced_script_char(character),
                "U+{:04X}",
                character as u32
            );
        }
    }

    #[test]
    fn leading_context_falls_back_to_the_plain_word_when_no_punctuated_word_is_present() {
        let body = serde_json::json!({ "results": { "channels": [{ "alternatives": [{
            "transcript": "",
            "words": [{ "word": "plain", "start": 1.2, "end": 1.4 }]
        }] }] } })
        .to_string();
        assert_eq!(
            parse_batch_transcript_after_context(&body, 1000, "en").unwrap(),
            "plain"
        );
    }

    #[tokio::test]
    async fn batch_leading_context_filters_the_normal_response() {
        let (base, server) = spawn_sequence_server(vec![(200, context_body())]);
        let config = test_config(serde_json::json!({}));
        let result = run_batch_with_context(
            &base,
            &[3u8; pcm_stream::FRAME_BYTES],
            16000,
            &config,
            &[],
            TEST_BATCH_TIMEOUT,
            1000,
        )
        .await
        .unwrap();
        server.join().unwrap();
        assert_eq!(result.result.text, "boundary, world.");
        assert!(result.warning.is_none());
    }

    #[tokio::test]
    async fn batch_leading_context_is_applied_on_the_keyterm_retry_path() {
        let (base, server) = spawn_sequence_server(vec![
            (400, KEYTERM_LIMIT_BODY.to_string()),
            (200, context_body()),
        ]);
        let config = test_config(serde_json::json!({ "keyterms_enabled": true }));
        let terms = ["Ada".to_string()];
        let result = run_batch_with_context(
            &base,
            &[3u8; pcm_stream::FRAME_BYTES],
            16000,
            &config,
            &terms,
            TEST_BATCH_TIMEOUT,
            1000,
        )
        .await
        .unwrap();
        let requests = server.join().unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(result.result.text, "boundary, world.");
        assert_eq!(
            result.warning,
            Some(super::super::types::AsrWarningCode::DeepgramKeytermLimit)
        );
    }

    #[tokio::test]
    async fn batch_leading_context_rejects_a_response_without_word_timings() {
        let (base, server) = spawn_sequence_server(vec![(
            200,
            r#"{"results":{"channels":[{"alternatives":[{"transcript":"plain"}]}]}}"#.to_string(),
        )]);
        let config = test_config(serde_json::json!({}));
        let error = run_batch_with_context(
            &base,
            &[3u8; pcm_stream::FRAME_BYTES],
            16000,
            &config,
            &[],
            TEST_BATCH_TIMEOUT,
            1000,
        )
        .await
        .unwrap_err();
        server.join().unwrap();
        assert!(error.contains("word timings"), "{error}");
    }

    #[tokio::test]
    async fn batch_retries_limit_marker_without_keyterms_and_returns_warning() {
        let (base, server) = spawn_sequence_server(vec![
            (400, KEYTERM_LIMIT_BODY.to_string()),
            (
                200,
                r#"{"results":{"channels":[{"alternatives":[{"transcript":"retried transcript"}]}]}}"#.to_string(),
            ),
        ]);
        let config = test_config(serde_json::json!({ "keyterms_enabled": true }));
        let hotwords = [
            "Ada Lovelace".to_string(),
            String::new(),
            "C++ & Rust".to_string(),
            "東京".to_string(),
        ];

        let result = run_batch(
            &base,
            &[3u8; pcm_stream::FRAME_BYTES],
            16000,
            &config,
            &hotwords,
            TEST_BATCH_TIMEOUT,
        )
        .await
        .unwrap();
        let requests = server.join().unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(result.result.text, "retried transcript");
        assert_eq!(
            result.warning,
            Some(super::super::types::AsrWarningCode::DeepgramKeytermLimit)
        );
        assert!(
            result.result.elapsed_ms >= 60,
            "elapsed_ms={}",
            result.result.elapsed_ms
        );

        let first_query = request_query(&requests[0]);
        assert_eq!(
            first_query,
            vec![
                ("model".to_string(), "nova-3".to_string()),
                ("language".to_string(), "multi".to_string()),
                ("smart_format".to_string(), "true".to_string()),
                ("encoding".to_string(), "linear16".to_string()),
                ("sample_rate".to_string(), "16000".to_string()),
                ("channels".to_string(), "1".to_string()),
                ("keyterm".to_string(), "Ada Lovelace".to_string()),
                ("keyterm".to_string(), "C++ & Rust".to_string()),
                ("keyterm".to_string(), "東京".to_string()),
            ]
        );
        let first_line = String::from_utf8_lossy(&requests[0]);
        let first_target = first_line.lines().next().unwrap();
        assert!(first_target.contains("Ada+Lovelace"), "{first_target}");
        assert!(first_target.contains("C%2B%2B+%26+Rust"), "{first_target}");
        assert!(
            first_target.contains("%E6%9D%B1%E4%BA%AC"),
            "{first_target}"
        );
        assert!(!first_target.contains("keyterm=&"), "{first_target}");

        let second_query = request_query(&requests[1]);
        assert_eq!(
            second_query,
            vec![
                ("model".to_string(), "nova-3".to_string()),
                ("language".to_string(), "multi".to_string()),
                ("smart_format".to_string(), "true".to_string()),
                ("encoding".to_string(), "linear16".to_string()),
                ("sample_rate".to_string(), "16000".to_string()),
                ("channels".to_string(), "1".to_string()),
            ]
        );
        for request in &requests {
            let header_end = request
                .windows(4)
                .position(|part| part == b"\r\n\r\n")
                .unwrap();
            let headers = String::from_utf8_lossy(&request[..header_end]).to_ascii_lowercase();
            assert!(headers.contains("authorization: token fixture-key"));
        }
        let first_body_start = requests[0]
            .windows(4)
            .position(|part| part == b"\r\n\r\n")
            .unwrap()
            + 4;
        let second_body_start = requests[1]
            .windows(4)
            .position(|part| part == b"\r\n\r\n")
            .unwrap()
            + 4;
        assert_eq!(
            &requests[0][first_body_start..],
            &requests[1][second_body_start..]
        );
    }

    #[tokio::test]
    async fn batch_does_not_retry_generic_400_authentication_failures_or_redirects() {
        for (status, body) in [
            (400, r#"{"err_msg":"invalid request"}"#),
            (401, KEYTERM_LIMIT_BODY),
            (307, KEYTERM_LIMIT_BODY),
            (500, KEYTERM_LIMIT_BODY),
        ] {
            let (base, server) = spawn_sequence_server(vec![(status, body.to_string())]);
            let config = test_config(serde_json::json!({ "keyterms_enabled": true }));
            let error = run_batch(
                &base,
                &[3u8; pcm_stream::FRAME_BYTES],
                16000,
                &config,
                &["private term".to_string()],
                TEST_BATCH_TIMEOUT,
            )
            .await
            .unwrap_err();
            let requests = server.join().unwrap();

            assert_eq!(requests.len(), 1);
            assert!(error.contains(&format!("http={status}")), "{error}");
            assert!(!error.contains("private term"));
            assert!(!error.contains("fixture-key"));
        }
    }

    #[tokio::test]
    async fn batch_does_not_retry_the_limit_marker_when_the_request_had_no_keyterms() {
        for (extra, hotwords) in [
            (serde_json::json!({}), vec!["term".to_string()]),
            (
                serde_json::json!({ "keyterms_enabled": false }),
                vec!["term".to_string()],
            ),
            (serde_json::json!({ "keyterms_enabled": true }), Vec::new()),
        ] {
            let (base, server) = spawn_sequence_server(vec![(400, KEYTERM_LIMIT_BODY.to_string())]);
            let error = run_batch(
                &base,
                &[3u8; pcm_stream::FRAME_BYTES],
                16000,
                &test_config(extra),
                &hotwords,
                TEST_BATCH_TIMEOUT,
            )
            .await
            .unwrap_err();
            let requests = server.join().unwrap();

            assert!(error.contains("http=400"), "{error}");
            assert_eq!(requests.len(), 1);
            assert!(
                request_query(&requests[0])
                    .iter()
                    .all(|(key, _)| key != "keyterm")
            );
        }
    }

    #[tokio::test]
    async fn batch_does_not_retry_when_the_limit_marker_body_exceeds_the_read_cap() {
        let body = format!(
            "{}{}",
            KEYTERM_LIMIT_BODY,
            " ".repeat(MAX_KEYTERM_ERROR_BODY_BYTES)
        );
        let (base, server) = spawn_sequence_server(vec![(400, body)]);
        let error = run_batch(
            &base,
            &[3u8; pcm_stream::FRAME_BYTES],
            16000,
            &test_config(serde_json::json!({ "keyterms_enabled": true })),
            &["term".to_string()],
            TEST_BATCH_TIMEOUT,
        )
        .await
        .unwrap_err();
        let requests = server.join().unwrap();

        assert!(error.contains("http=400"), "{error}");
        assert_eq!(requests.len(), 1);
    }

    #[tokio::test]
    async fn batch_retry_failure_uses_the_terminal_keyterm_error_code() {
        let (base, server) = spawn_sequence_server(vec![
            (400, KEYTERM_LIMIT_BODY.to_string()),
            (401, r#"{"err_msg":"private provider details"}"#.to_string()),
        ]);
        let error = run_batch(
            &base,
            &[3u8; pcm_stream::FRAME_BYTES],
            16000,
            &test_config(serde_json::json!({ "keyterms_enabled": true })),
            &["private term".to_string()],
            TEST_BATCH_TIMEOUT,
        )
        .await
        .unwrap_err();
        let requests = server.join().unwrap();

        assert!(
            error.starts_with("sayit_error:deepgram_keyterm_retry_failed:"),
            "{error}"
        );
        assert!(!error.contains("private provider details"));
        assert!(!error.contains("private term"));
        assert!(!error.contains("fixture-key"));
        assert_eq!(requests.len(), 2);
        assert!(
            request_query(&requests[1])
                .iter()
                .all(|(key, _)| key != "keyterm")
        );
    }

    async fn spawn_ws_handshake_sequence(
        responses: Vec<Option<(u16, String)>>,
    ) -> (String, JoinHandle<Vec<String>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut uris = Vec::new();
            for response in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut buffer = [0u8; 1024];
                while !request.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
                    let count = stream.read(&mut buffer).await.unwrap();
                    assert_ne!(
                        count, 0,
                        "WebSocket client closed before sending a handshake"
                    );
                    request.extend_from_slice(&buffer[..count]);
                }
                let request = String::from_utf8_lossy(&request);
                uris.push(
                    request
                        .lines()
                        .next()
                        .unwrap()
                        .split_whitespace()
                        .nth(1)
                        .unwrap()
                        .to_string(),
                );

                if let Some((status, body)) = response {
                    let reason = if status == 400 {
                        "Bad Request"
                    } else {
                        "Unauthorized"
                    };
                    let response = format!(
                        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        status,
                        reason,
                        body.len(),
                        body
                    );
                    stream.write_all(response.as_bytes()).await.unwrap();
                } else {
                    // The handshake bytes were already read above; accepting a
                    // second handshake on this socket would wait forever.
                    let key = request
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("sec-websocket-key")
                                .then(|| value.trim())
                        })
                        .unwrap();
                    let accept = tungstenite::handshake::derive_accept_key(key.as_bytes());
                    stream.write_all(format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n").as_bytes()).await.unwrap();
                    let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                        stream,
                        tungstenite::protocol::Role::Server,
                        None,
                    )
                    .await;
                    let _ = ws.close(None).await;
                }
            }
            uris
        });
        (format!("ws://{}/v1/listen", address), server)
    }

    #[tokio::test]
    async fn live_handshake_limit_retries_once_without_keyterms_before_audio() {
        let (base, server) =
            spawn_ws_handshake_sequence(vec![Some((400, KEYTERM_LIMIT_BODY.to_string())), None])
                .await;
        let config = test_config(serde_json::json!({ "keyterms_enabled": true }));
        let keyterms = resolve_keyterms(&config, &["C++ & Rust".to_string()]);

        let (mut ws, warning) =
            connect_for_stream(&base, "nova-3", "multi", 16000, &config, &keyterms)
                .await
                .unwrap();
        let _ = ws.close(None).await;
        let uris = server.await.unwrap();

        assert_eq!(
            warning,
            Some(super::super::types::AsrWarningCode::DeepgramKeytermLimit)
        );
        assert_eq!(uris.len(), 2);
        assert!(
            uris[0].contains("keyterm=C%2B%2B%20%26%20Rust"),
            "{}",
            uris[0]
        );
        assert!(!uris[1].contains("keyterm="), "{}", uris[1]);
    }

    #[tokio::test]
    async fn live_handshake_second_failure_is_terminal_and_safe() {
        let (base, server) = spawn_ws_handshake_sequence(vec![
            Some((400, KEYTERM_LIMIT_BODY.to_string())),
            Some((401, r#"{"err_msg":"private provider details"}"#.to_string())),
        ])
        .await;
        let config = test_config(serde_json::json!({ "keyterms_enabled": true }));
        let keyterms = resolve_keyterms(&config, &["private term".to_string()]);

        let error =
            match connect_for_stream(&base, "nova-3", "multi", 16000, &config, &keyterms).await {
                Ok((mut ws, _)) => {
                    let _ = ws.close(None).await;
                    panic!("second WebSocket handshake unexpectedly succeeded");
                }
                Err(error) => error,
            };
        let uris = server.await.unwrap();

        assert!(
            error.starts_with("sayit_error:deepgram_keyterm_retry_failed:"),
            "{error}"
        );
        assert!(!error.contains("private provider details"));
        assert!(!error.contains("private term"));
        assert!(!error.contains("fixture-key"));
        assert_eq!(uris.len(), 2);
        assert!(!uris[1].contains("keyterm="), "{}", uris[1]);
    }

    #[tokio::test]
    async fn live_handshake_only_retries_the_limit_marker_on_http_400() {
        for (status, body) in [
            (400, r#"{"err_msg":"invalid request"}"#),
            (401, KEYTERM_LIMIT_BODY),
        ] {
            let (base, server) =
                spawn_ws_handshake_sequence(vec![Some((status, body.to_string()))]).await;
            let config = test_config(serde_json::json!({ "keyterms_enabled": true }));
            let keyterms = resolve_keyterms(&config, &["private term".to_string()]);

            let error =
                match connect_for_stream(&base, "nova-3", "multi", 16000, &config, &keyterms).await
                {
                    Ok((mut ws, _)) => {
                        let _ = ws.close(None).await;
                        panic!("HTTP {status} unexpectedly opened the WebSocket");
                    }
                    Err(error) => error,
                };
            let uris = server.await.unwrap();

            assert!(error.contains(&format!("HTTP {status}")), "{error}");
            assert!(!error.contains("invalid request"));
            assert!(!error.contains("private term"));
            assert_eq!(uris.len(), 1);
        }
    }

    #[tokio::test]
    async fn live_handshake_does_not_retry_limit_marker_without_keyterms() {
        let (base, server) =
            spawn_ws_handshake_sequence(vec![Some((400, KEYTERM_LIMIT_BODY.to_string()))]).await;
        let config = test_config(serde_json::json!({ "keyterms_enabled": false }));
        let error = match connect_for_stream(&base, "nova-3", "multi", 16000, &config, &[]).await {
            Ok((mut ws, _)) => {
                let _ = ws.close(None).await;
                panic!("a rejected keyterm-free handshake unexpectedly succeeded");
            }
            Err(error) => error,
        };
        let uris = server.await.unwrap();

        assert!(error.contains("HTTP 400"), "{error}");
        assert_eq!(uris.len(), 1);
        assert!(!uris[0].contains("keyterm="), "{}", uris[0]);
    }

    /// Extract the PCM payload from a RIFF/WAVE file (test helper).
    fn pcm_from_wav(bytes: &[u8]) -> Option<Vec<u8>> {
        if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
            return None;
        }
        let mut offset = 12usize;
        while offset + 8 <= bytes.len() {
            let id = &bytes[offset..offset + 4];
            let size = u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().ok()?) as usize;
            if id == b"data" {
                let end = (offset + 8 + size).min(bytes.len());
                return Some(bytes[offset + 8..end].to_vec());
            }
            offset += 8 + size + (size & 1);
        }
        None
    }

    /// Live end-to-end check through the real transport. Ignored by default:
    /// run with DEEPGRAM_API_KEY set, e.g.
    /// `cargo test --offline deepgram_live -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore]
    async fn deepgram_live_transcription_of_the_bundled_english_sample() {
        run_live("test_en.wav", serde_json::json!({}), "quick brown fox").await;
    }

    /// Russian live check with the language pinned to `ru` (the monolingual
    /// Nova-3 model). The clip text comes from dev-scripts/generate-test-audio.py;
    /// keep the expected word in sync with that script.
    #[tokio::test]
    #[ignore]
    async fn deepgram_live_transcription_of_the_bundled_russian_sample() {
        run_live(
            "test_ru.wav",
            serde_json::json!({ "language": "ru" }),
            "распознавание",
        )
        .await;
    }

    /// Ukrainian live check with the language pinned to `uk`.
    #[tokio::test]
    #[ignore]
    async fn deepgram_live_transcription_of_the_bundled_ukrainian_sample() {
        run_live(
            "test_uk.wav",
            serde_json::json!({ "language": "uk" }),
            "розпізнавання",
        )
        .await;
    }

    /// German live check with the language pinned to `de`.
    #[tokio::test]
    #[ignore]
    async fn deepgram_live_transcription_of_the_bundled_german_sample() {
        run_live(
            "test_de.wav",
            serde_json::json!({ "language": "de" }),
            "erkennung",
        )
        .await;
    }

    /// Shared real-service helper: reads the key, posts the bundled clip through the
    /// real service, and asserts a keyword. `extra` becomes the provider config
    /// language payload; an empty object leaves the default multilingual mode.
    /// `expected` must be lowercase — it is matched against a lowercased result.
    async fn run_live(wav_name: &str, extra: serde_json::Value, expected: &str) {
        let key =
            std::env::var("DEEPGRAM_API_KEY").expect("set DEEPGRAM_API_KEY to run this live test");
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join(wav_name);
        let wav = std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        let pcm = pcm_from_wav(&wav).expect("bundled clip must contain a data chunk");
        let mut config = test_config(extra);
        config.api_key = key;

        let result = run_batch(BATCH_URL, &pcm, 16000, &config, &[], TEST_BATCH_TIMEOUT)
            .await
            .unwrap();
        println!(
            "Deepgram batch {wav_name}: audio_ms={} request_ms={} chars={}",
            pcm.len() / 32,
            result.result.elapsed_ms,
            result.result.text.chars().count()
        );

        assert!(
            result.result.text.to_lowercase().contains(expected),
            "unexpected live transcript for {wav_name}: {}",
            result.result.text
        );
    }

    #[test]
    fn chinese_and_japanese_segments_join_without_spaces() {
        assert_eq!(separator_for_language("zh"), "");
        assert_eq!(separator_for_language("zh-CN"), "");
        assert_eq!(separator_for_language("ja-JP"), "");
        assert_eq!(separator_for_language("ru"), " ");
        assert_eq!(separator_for_language("multi"), " ");

        let mut chinese = Transcript {
            separator: separator_for_language("zh"),
            ..Transcript::default()
        };
        chinese.apply_final("今天天气很好。");
        chinese.apply_final("我们去公园吧。");
        assert_eq!(chinese.display(), "今天天气很好。我们去公园吧。");

        let mut english = Transcript::default();
        english.apply_final("Hello there.");
        english.apply_final("General Kenobi.");
        assert_eq!(english.display(), "Hello there. General Kenobi.");
    }

    /// The realtime finish verdict must not treat a dead transport as an empty
    /// recognition: without Deepgram's Metadata marker an empty transcript is a
    /// failure, matching the buffered collector.
    #[test]
    fn realtime_finish_rejects_incomplete_streams() {
        let finished_empty = RtState {
            finished: true,
            ..RtState::default()
        };
        assert_eq!(
            realtime_finish_result(&finished_empty),
            Err(RealtimeFailure::ClosedBeforeResult)
        );

        let with_text = RtState {
            transcript: {
                let mut transcript = Transcript::default();
                transcript.apply_final("Salvaged text.");
                transcript
            },
            finished: true,
            ..RtState::default()
        };
        assert_eq!(
            realtime_finish_result(&with_text),
            Ok("Salvaged text.".to_string())
        );

        let with_metadata = RtState {
            saw_metadata: true,
            finished: true,
            ..RtState::default()
        };
        assert_eq!(realtime_finish_result(&with_metadata), Ok(String::new()));

        let server_error = RtState {
            error: Some("Invalid credentials.".to_string()),
            finished: true,
            ..RtState::default()
        };
        assert_eq!(
            realtime_finish_result(&server_error),
            Err(RealtimeFailure::Recognition(
                "Invalid credentials.".to_string()
            ))
        );

        let transport_error = RtState {
            transport_error: Some((ErrorCode::ConnectFailed, "connection reset".to_string())),
            finished: true,
            ..RtState::default()
        };
        assert_eq!(
            realtime_finish_result(&transport_error),
            Err(RealtimeFailure::Transport(
                ErrorCode::ConnectFailed,
                "connection reset".to_string()
            ))
        );
    }

    #[tokio::test]
    #[ignore = "requires DEEPGRAM_API_KEY and calls the real service"]
    async fn deepgram_live_keyterms_batch_preserves_text_and_reports_limit_fallback() {
        let mut config =
            test_config(serde_json::json!({ "language": "en", "keyterms_enabled": true }));
        config.api_key = std::env::var("DEEPGRAM_API_KEY").expect("set DEEPGRAM_API_KEY");
        let wav = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/resources/test_en.wav"
        ))
        .unwrap();
        let pcm = pcm_from_wav(&wav).unwrap();
        let terms = vec!["SayIt".to_string(), "quick brown fox".to_string()];
        let regular = run_batch(BATCH_URL, &pcm, 16000, &config, &terms, TEST_BATCH_TIMEOUT)
            .await
            .unwrap();
        assert!(
            regular
                .result
                .text
                .to_lowercase()
                .contains("quick brown fox")
        );
        assert_eq!(regular.warning, None);
        let excessive: Vec<String> = (0..140)
            .map(|index| format!("lexicography vocabulary specification {index}"))
            .collect();
        let snapshot = config.extra.clone();
        let recovered = run_batch(
            BATCH_URL,
            &pcm,
            16000,
            &config,
            &excessive,
            TEST_BATCH_TIMEOUT,
        )
        .await
        .unwrap();
        assert!(
            recovered
                .result
                .text
                .to_lowercase()
                .contains("quick brown fox")
        );
        assert_eq!(
            recovered.warning,
            Some(AsrWarningCode::DeepgramKeytermLimit)
        );
        assert_eq!(config.extra, snapshot);
        println!(
            "Deepgram keyterms batch: normal={}ms recovered={}ms warning={:?}",
            regular.result.elapsed_ms, recovered.result.elapsed_ms, recovered.warning
        );
    }

    #[tokio::test]
    #[ignore = "requires DEEPGRAM_API_KEY and calls the real service"]
    async fn deepgram_live_keyterms_handshake_retries_before_audio() {
        let mut config =
            test_config(serde_json::json!({ "language": "en", "keyterms_enabled": true }));
        config.api_key = std::env::var("DEEPGRAM_API_KEY").expect("set DEEPGRAM_API_KEY");
        let excessive: Vec<String> = (0..140)
            .map(|index| format!("lexicography vocabulary specification {index}"))
            .collect();
        let (mut ws, warning) =
            connect_for_stream(WS_BASE, "nova-3", "en", 16000, &config, &excessive)
                .await
                .unwrap();
        assert_eq!(warning, Some(AsrWarningCode::DeepgramKeytermLimit));
        let wav = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/resources/test_en.wav"
        ))
        .unwrap();
        let pcm = pcm_from_wav(&wav).unwrap();
        for frame in pcm.chunks(pcm_stream::FRAME_BYTES) {
            ws.send(tungstenite::Message::Binary(frame.to_vec().into()))
                .await
                .unwrap();
        }
        ws.send(tungstenite::Message::Text(close_stream_text().into()))
            .await
            .unwrap();
        let mut transcript = Transcript::default();
        let metadata = tokio::time::timeout(
            Duration::from_secs(25),
            collect_results(&mut ws, &mut transcript),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(metadata);
        assert!(
            transcript
                .display()
                .to_lowercase()
                .contains("quick brown fox")
        );
        ws.close(None).await.unwrap();
        println!(
            "Deepgram keyterms socket recovered before audio, completed recognition: warning={:?} chars={}",
            warning,
            transcript.display().chars().count()
        );
    }

    #[tokio::test]
    async fn live_connection_does_not_wait_forever_for_a_silent_handshake() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("ws://{}/v1/listen", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (_stream, _) = listener.accept().await.unwrap();
            std::future::pending::<()>().await;
        });
        let outcome = tokio::time::timeout(
            Duration::from_secs(11),
            connect_for_stream(
                &base,
                "nova-3",
                "en",
                16000,
                &test_config(serde_json::json!({})),
                &[],
            ),
        )
        .await;
        server.abort();
        assert!(
            matches!(outcome, Ok(Err(_))),
            "the provider must return a bounded connection error"
        );
    }
}
