use super::diag;
use super::types::{AsrProviderConfig, AsrWarningCode, TestResult};
use futures_util::{SinkExt, StreamExt};
use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::{Mutex, Notify};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite;
use tungstenite::client::IntoClientRequest;
use tungstenite::http::HeaderValue;
use tungstenite::http::header::{AUTHORIZATION, USER_AGENT};

const SCOPE: &str = "deepgram/flux";
const FLUX_WS_BASE: &str = "wss://api.deepgram.com/v2/listen";
const FLUX_DEFAULT_MODEL: &str = "flux-general-multi";
const FLUX_EN_MODEL: &str = "flux-general-en";
const FLUX_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const FLUX_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const FLUX_PROBE_CLOSE_TIMEOUT: Duration = Duration::from_secs(10);
const FLUX_WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const FLUX_CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
const FLUX_TASK_RETIRE_TIMEOUT: Duration = Duration::from_secs(5);
const FLUX_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(4);
const MAX_LIVE_PCM_BYTES: usize = 384_000;
const MAX_LIVE_PCM_BASE64_BYTES: usize = ((MAX_LIVE_PCM_BYTES + 2) / 3) * 4;

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
type WsSink = futures_util::stream::SplitSink<WsStream, tungstenite::Message>;
type EventEmitter = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

fn encode_query_value(value: &str) -> String {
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

fn build_listen_url(base: &str, model: &str, sample_rate: u32, language_hints: &[&str]) -> String {
    let mut url = format!(
        "{}?model={}&encoding=linear16&sample_rate={}",
        base,
        encode_query_value(model),
        sample_rate
    );
    for language in language_hints
        .iter()
        .filter(|language| !language.is_empty())
    {
        url.push_str("&language_hint=");
        url.push_str(&encode_query_value(language));
    }
    url
}

fn resolve_model(config: &AsrProviderConfig) -> String {
    match config
        .extra
        .get("model")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
    {
        Some(FLUX_DEFAULT_MODEL) => FLUX_DEFAULT_MODEL.to_string(),
        Some(FLUX_EN_MODEL) => FLUX_EN_MODEL.to_string(),
        _ => FLUX_DEFAULT_MODEL.to_string(),
    }
}

fn resolve_language_hint(config: &AsrProviderConfig) -> Result<Option<&'static str>, String> {
    let Some(value) = config.extra.get("language") else {
        return Ok(None);
    };
    let Some(raw) = value.as_str() else {
        return Err(diag::fail(
            SCOPE,
            "language",
            "Deepgram Flux language must be a string".to_string(),
        ));
    };
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "auto" => Ok(None),
        "ru" => Ok(Some("ru")),
        "en" => Ok(Some("en")),
        "de" => Ok(Some("de")),
        "uk" | "zh" => Err(diag::fail(
            SCOPE,
            "language",
            format!(
                "Deepgram Flux does not support the explicit language hint {:?}; use auto, ru, en, or de",
                raw.trim()
            ),
        )),
        other => Err(diag::fail(
            SCOPE,
            "language",
            format!(
                "Deepgram Flux does not support the explicit language hint {:?}; use auto, ru, en, or de",
                other
            ),
        )),
    }
}

fn validate_model_language(model: &str, language_hint: Option<&str>) -> Result<(), String> {
    if model == FLUX_EN_MODEL && language_hint.is_some_and(|language| language != "en") {
        return Err(diag::fail(
            SCOPE,
            "language",
            "Deepgram Flux model flux-general-en only accepts the en language hint".to_string(),
        ));
    }
    Ok(())
}

fn validate_sample_rate(sample_rate: u32) -> Result<(), String> {
    if sample_rate != 16000 {
        return Err(diag::fail(
            SCOPE,
            "sample_rate",
            format!(
                "Deepgram Flux live audio must use 16000 Hz PCM16 mono; received {} Hz",
                sample_rate
            ),
        ));
    }
    Ok(())
}

fn require_session_id(session_id: &str) -> Result<(), String> {
    if session_id.trim().is_empty() {
        return Err(diag::fail(
            SCOPE,
            "session_id",
            "Deepgram Flux live commands require a tagged session id".to_string(),
        ));
    }
    Ok(())
}

fn owner_matches(owner: &str, requested: &str) -> bool {
    owner == requested
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TurnEventKind {
    Update,
    StartOfTurn,
    EagerEndOfTurn,
    TurnResumed,
    EndOfTurn,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TurnInfo {
    kind: TurnEventKind,
    turn_index: u64,
    audio_start_ms: u64,
    audio_end_ms: u64,
    transcript: String,
}

impl TurnInfo {
    fn is_final(&self) -> bool {
        self.kind == TurnEventKind::EndOfTurn
    }

    fn speech_final(&self) -> bool {
        self.is_final()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ParsedEvent {
    Connected,
    Turn(TurnInfo),
    Warning { code: String, description: String },
    Error(String),
    Other,
}

fn parse_u64(value: Option<&serde_json::Value>) -> Option<u64> {
    value.and_then(serde_json::Value::as_u64).or_else(|| {
        value
            .and_then(serde_json::Value::as_str)
            .and_then(|text| text.parse::<u64>().ok())
    })
}

fn parse_seconds(value: Option<&serde_json::Value>) -> Option<u64> {
    let seconds = value.and_then(serde_json::Value::as_f64).or_else(|| {
        value
            .and_then(serde_json::Value::as_str)
            .and_then(|text| text.parse::<f64>().ok())
    })?;
    if !seconds.is_finite() || seconds < 0.0 {
        return None;
    }
    Some((seconds * 1000.0).round() as u64)
}

fn parse_server_event(raw: &str) -> ParsedEvent {
    let Ok(data) = serde_json::from_str::<serde_json::Value>(raw) else {
        return ParsedEvent::Other;
    };
    match data.get("type").and_then(serde_json::Value::as_str) {
        Some("Connected") => ParsedEvent::Connected,
        Some("TurnInfo") => {
            let Some(kind) = data
                .get("event")
                .and_then(serde_json::Value::as_str)
                .and_then(|event| match event {
                    "Update" => Some(TurnEventKind::Update),
                    "StartOfTurn" => Some(TurnEventKind::StartOfTurn),
                    "EagerEndOfTurn" => Some(TurnEventKind::EagerEndOfTurn),
                    "TurnResumed" => Some(TurnEventKind::TurnResumed),
                    "EndOfTurn" => Some(TurnEventKind::EndOfTurn),
                    _ => None,
                })
            else {
                return ParsedEvent::Other;
            };
            let Some(turn_index) = parse_u64(data.get("turn_index")) else {
                return ParsedEvent::Other;
            };
            let Some(audio_start_ms) = parse_seconds(data.get("audio_window_start")) else {
                return ParsedEvent::Other;
            };
            let Some(audio_end_ms) = parse_seconds(data.get("audio_window_end")) else {
                return ParsedEvent::Other;
            };
            if audio_end_ms < audio_start_ms {
                return ParsedEvent::Other;
            }
            ParsedEvent::Turn(TurnInfo {
                kind,
                turn_index,
                audio_start_ms,
                audio_end_ms,
                transcript: data
                    .get("transcript")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
            })
        }
        Some("Warning") => ParsedEvent::Warning {
            code: data
                .get("code")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("UNKNOWN_WARNING")
                .to_string(),
            description: data
                .get("description")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("Deepgram Flux warning")
                .to_string(),
        },
        Some("Error") => {
            let description = data
                .get("description")
                .and_then(serde_json::Value::as_str)
                .or_else(|| data.get("err_msg").and_then(serde_json::Value::as_str))
                .unwrap_or("Deepgram Flux returned an error");
            let code = data
                .get("code")
                .and_then(serde_json::Value::as_str)
                .or_else(|| data.get("err_code").and_then(serde_json::Value::as_str))
                .unwrap_or_default();
            if code.is_empty() {
                ParsedEvent::Error(description.to_string())
            } else {
                ParsedEvent::Error(format!("{} ({})", description, code))
            }
        }
        Some("ConfigureSuccess") | Some("ConfigureFailure") => ParsedEvent::Other,
        _ => ParsedEvent::Other,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct EmittedResult {
    result_id: u64,
    audio_start_ms: u64,
    audio_end_ms: u64,
    text: String,
    is_final: bool,
    speech_final: bool,
    from_finalize: bool,
}

#[derive(Default)]
struct TurnTracker {
    next_result_id: u64,
    finalized_turns: HashSet<u64>,
}

impl TurnTracker {
    fn accept(&mut self, turn: TurnInfo) -> Option<EmittedResult> {
        if self.finalized_turns.contains(&turn.turn_index) {
            return None;
        }
        let is_final = turn.is_final();
        if !is_final && turn.transcript.trim().is_empty() {
            return None;
        }
        if is_final && !self.finalized_turns.insert(turn.turn_index) {
            return None;
        }
        self.next_result_id += 1;
        let speech_final = turn.speech_final();
        Some(EmittedResult {
            result_id: self.next_result_id,
            audio_start_ms: turn.audio_start_ms,
            audio_end_ms: turn.audio_end_ms,
            text: turn.transcript,
            is_final,
            speech_final,
            from_finalize: false,
        })
    }
}

fn is_expected_force_end_warning(code: &str) -> bool {
    code == "FORCE_END_TURN_NO_ACTIVE_TURN"
}

fn close_error_message(shutdown_requested: bool) -> Option<&'static str> {
    (!shutdown_requested).then_some("Deepgram Flux closed the live stream unexpectedly")
}

struct FluxControl {
    active: AtomicBool,
    shutdown_requested: AtomicBool,
    terminal_error_emitted: AtomicBool,
}

impl FluxControl {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            active: AtomicBool::new(true),
            shutdown_requested: AtomicBool::new(false),
            terminal_error_emitted: AtomicBool::new(false),
        })
    }

    fn request_shutdown(&self) {
        self.shutdown_requested.store(true, Ordering::SeqCst);
        self.active.store(false, Ordering::SeqCst);
    }

    fn report_error(&self, emitter: &EventEmitter, session_id: &str, message: &str) {
        self.active.store(false, Ordering::SeqCst);
        if self.shutdown_requested.load(Ordering::SeqCst)
            || self.terminal_error_emitted.swap(true, Ordering::SeqCst)
        {
            return;
        }
        emitter(
            "deepgram-live-error",
            serde_json::json!({ "sessionId": session_id, "message": message }),
        );
    }
}

struct OpenCancellation {
    requested: AtomicBool,
    notify: Notify,
}

impl OpenCancellation {
    fn new() -> Self {
        Self {
            requested: AtomicBool::new(false),
            notify: Notify::new(),
        }
    }

    fn request(&self) {
        self.requested.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    fn is_requested(&self) -> bool {
        self.requested.load(Ordering::SeqCst)
    }

    async fn wait(&self) {
        let notified = self.notify.notified();
        if self.is_requested() {
            return;
        }
        notified.await;
    }
}

struct StartGate {
    started: AtomicBool,
    notify: Notify,
}

impl StartGate {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            started: AtomicBool::new(false),
            notify: Notify::new(),
        })
    }

    fn start(&self) {
        self.started.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    async fn wait(&self) {
        loop {
            let notified = self.notify.notified();
            if self.started.load(Ordering::SeqCst) {
                return;
            }
            notified.await;
        }
    }
}

#[derive(Clone)]
struct OpeningSession {
    generation: u64,
    session_id: String,
    cancel: Arc<OpenCancellation>,
}

struct FluxSession {
    generation: u64,
    session_id: String,
    sink: Arc<Mutex<WsSink>>,
    control: Arc<FluxControl>,
    last_audio_at: Arc<Mutex<Instant>>,
    emitter: EventEmitter,
    reader: Option<JoinHandle<()>>,
    ping: Option<JoinHandle<()>>,
}

struct ClosingSession {
    generation: u64,
    session_id: String,
}

enum FluxSlot {
    Opening(OpeningSession),
    Live(FluxSession),
    Closing(ClosingSession),
}

static FLUX_LIFECYCLE: once_cell::sync::Lazy<Mutex<()>> =
    once_cell::sync::Lazy::new(|| Mutex::new(()));
static FLUX_SESSION: once_cell::sync::Lazy<Mutex<Option<FluxSlot>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(None));
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

async fn reserve_open(session_id: String) -> Result<OpeningSession, String> {
    let _lifecycle = FLUX_LIFECYCLE.lock().await;
    let mut slot = FLUX_SESSION.lock().await;
    if slot.is_some() {
        return Err(diag::fail(
            SCOPE,
            "session_owner_mismatch",
            "A Deepgram Flux live session already exists; close it before opening another"
                .to_string(),
        ));
    }
    let reservation = OpeningSession {
        generation: NEXT_GENERATION.fetch_add(1, Ordering::Relaxed),
        session_id,
        cancel: Arc::new(OpenCancellation::new()),
    };
    *slot = Some(FluxSlot::Opening(reservation.clone()));
    Ok(reservation)
}

async fn clear_opening(generation: u64) {
    let _lifecycle = FLUX_LIFECYCLE.lock().await;
    let mut slot = FLUX_SESSION.lock().await;
    if matches!(slot.as_ref(), Some(FluxSlot::Opening(opening)) if opening.generation == generation)
    {
        *slot = None;
    }
}

async fn install_live(session: FluxSession) -> Result<(), FluxSession> {
    let _lifecycle = FLUX_LIFECYCLE.lock().await;
    let mut slot = FLUX_SESSION.lock().await;
    let can_install = matches!(
        slot.as_ref(),
        Some(FluxSlot::Opening(opening))
            if opening.generation == session.generation && !opening.cancel.is_requested()
    );
    if can_install {
        *slot = Some(FluxSlot::Live(session));
        Ok(())
    } else {
        Err(session)
    }
}

enum CloseAction {
    NoSession,
    Opening(Arc<OpenCancellation>),
    Live(FluxSession),
    Closing,
}

async fn prepare_close(session_id: &str) -> Result<CloseAction, String> {
    let _lifecycle = FLUX_LIFECYCLE.lock().await;
    let mut slot = FLUX_SESSION.lock().await;
    let Some(current) = slot.as_ref() else {
        return Ok(CloseAction::NoSession);
    };
    match current {
        FluxSlot::Opening(opening) => {
            if !owner_matches(&opening.session_id, session_id) {
                return Err(diag::fail(
                    SCOPE,
                    "session_owner_mismatch",
                    "Deepgram Flux close does not own the opening session".to_string(),
                ));
            }
            let cancel = opening.cancel.clone();
            cancel.request();
            *slot = None;
            Ok(CloseAction::Opening(cancel))
        }
        FluxSlot::Live(live) => {
            if !owner_matches(&live.session_id, session_id) {
                return Err(diag::fail(
                    SCOPE,
                    "session_owner_mismatch",
                    "Deepgram Flux close does not own the active session".to_string(),
                ));
            }
            live.control.request_shutdown();
            let Some(FluxSlot::Live(session)) = slot.take() else {
                unreachable!("Flux slot changed while lifecycle lock was held");
            };
            let generation = session.generation;
            let session_id = session.session_id.clone();
            *slot = Some(FluxSlot::Closing(ClosingSession {
                generation,
                session_id,
            }));
            Ok(CloseAction::Live(session))
        }
        FluxSlot::Closing(closing) => {
            if !owner_matches(&closing.session_id, session_id) {
                return Err(diag::fail(
                    SCOPE,
                    "session_owner_mismatch",
                    "Deepgram Flux close does not own the closing session".to_string(),
                ));
            }
            Ok(CloseAction::Closing)
        }
    }
}

async fn clear_closing(generation: u64) {
    let _lifecycle = FLUX_LIFECYCLE.lock().await;
    let mut slot = FLUX_SESSION.lock().await;
    if matches!(slot.as_ref(), Some(FluxSlot::Closing(closing)) if closing.generation == generation)
    {
        *slot = None;
    }
}

fn build_request(url: &str, api_key: &str) -> Result<tungstenite::http::Request<()>, String> {
    let mut request = url.into_client_request().map_err(|error| {
        diag::fail(
            SCOPE,
            "build_request",
            format!("Failed to build Deepgram Flux WebSocket request: {}", error),
        )
    })?;
    request.headers_mut().insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Token {}", api_key.trim())).map_err(|_| {
            diag::fail(
                SCOPE,
                "authorization_header",
                "Invalid Deepgram Authorization header".to_string(),
            )
        })?,
    );
    request.headers_mut().insert(
        USER_AGENT,
        HeaderValue::from_static(super::http_client::USER_AGENT),
    );
    Ok(request)
}

async fn connect_socket(
    request: tungstenite::http::Request<()>,
    cancel: Option<&OpenCancellation>,
) -> Result<WsStream, String> {
    let connection = tokio_tungstenite::connect_async(request);
    let outcome = match cancel {
        Some(cancel) => {
            tokio::select! {
                result = tokio::time::timeout(FLUX_CONNECT_TIMEOUT, connection) => result,
                _ = cancel.wait() => return Err("Deepgram Flux open was cancelled".to_string()),
            }
        }
        None => tokio::time::timeout(FLUX_CONNECT_TIMEOUT, connection).await,
    };
    let result = outcome.map_err(|_| {
        diag::fail(
            SCOPE,
            "connect_timeout",
            "Deepgram Flux WebSocket connection timed out".to_string(),
        )
    })?;
    match result {
        Ok((ws, response)) => {
            diag::log(SCOPE, "connected", &format!("status={}", response.status()));
            Ok(ws)
        }
        Err(tungstenite::Error::Http(response)) => Err(diag::fail(
            SCOPE,
            "connect",
            format!(
                "Deepgram Flux WebSocket connection failed: HTTP {}",
                response.status().as_u16()
            ),
        )),
        Err(error) => {
            diag::log(
                SCOPE,
                "connect_error",
                &diag::truncate(&error.to_string(), 400),
            );
            Err(diag::fail(
                SCOPE,
                "connect",
                "Deepgram Flux WebSocket connection failed".to_string(),
            ))
        }
    }
}

async fn wait_for_connected(
    ws: &mut WsStream,
    cancel: Option<&OpenCancellation>,
) -> Result<(), String> {
    let deadline = Instant::now() + FLUX_HANDSHAKE_TIMEOUT;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(diag::fail(
                SCOPE,
                "handshake_timeout",
                "Deepgram Flux did not send Connected before the handshake timeout".to_string(),
            ));
        }
        let next = match cancel {
            Some(cancel) => {
                tokio::select! {
                    result = tokio::time::timeout(remaining, ws.next()) => result,
                    _ = cancel.wait() => return Err("Deepgram Flux open was cancelled".to_string()),
                }
            }
            None => tokio::time::timeout(remaining, ws.next()).await,
        };
        let message = next.map_err(|_| {
            diag::fail(
                SCOPE,
                "handshake_timeout",
                "Deepgram Flux did not send Connected before the handshake timeout".to_string(),
            )
        })?;
        let Some(message) = message else {
            return Err(diag::fail(
                SCOPE,
                "handshake_eof",
                "Deepgram Flux closed before sending Connected".to_string(),
            ));
        };
        match message {
            Ok(tungstenite::Message::Text(text)) => match parse_server_event(text.as_ref()) {
                ParsedEvent::Connected => return Ok(()),
                ParsedEvent::Error(message) => {
                    return Err(diag::fail(
                        SCOPE,
                        "handshake_error",
                        format!("Deepgram Flux handshake failed: {}", message),
                    ));
                }
                ParsedEvent::Other | ParsedEvent::Turn(_) | ParsedEvent::Warning { .. } => {}
            },
            Ok(tungstenite::Message::Close(_)) => {
                return Err(diag::fail(
                    SCOPE,
                    "handshake_close",
                    "Deepgram Flux closed before sending Connected".to_string(),
                ));
            }
            Err(error) => {
                return Err(diag::fail(
                    SCOPE,
                    "handshake_recv",
                    format!("Deepgram Flux handshake read failed: {}", error),
                ));
            }
            Ok(_) => {}
        }
    }
}

async fn connect_and_wait_ready(
    config: &AsrProviderConfig,
    sample_rate: u32,
    cancel: Option<&OpenCancellation>,
) -> Result<WsStream, String> {
    let model = resolve_model(config);
    let hint = resolve_language_hint(config)?;
    validate_model_language(&model, hint)?;
    let language_hints = hint.into_iter().collect::<Vec<_>>();
    let url = build_listen_url(FLUX_WS_BASE, &model, sample_rate, &language_hints);
    let request = build_request(&url, &config.api_key)?;
    let mut ws = connect_socket(request, cancel).await?;
    if let Err(error) = wait_for_connected(&mut ws, cancel).await {
        let _ = tokio::time::timeout(FLUX_CLOSE_TIMEOUT, ws.close(None)).await;
        return Err(error);
    }
    Ok(ws)
}

fn close_stream_message() -> tungstenite::Message {
    tungstenite::Message::Text(
        serde_json::json!({ "type": "CloseStream" })
            .to_string()
            .into(),
    )
}

fn force_end_turn_message() -> tungstenite::Message {
    tungstenite::Message::Text(
        serde_json::json!({ "type": "ForceEndTurn" })
            .to_string()
            .into(),
    )
}

fn spawn_ping_task(
    sink: Arc<Mutex<WsSink>>,
    control: Arc<FluxControl>,
    last_audio_at: Arc<Mutex<Instant>>,
    start_gate: Arc<StartGate>,
    emitter: EventEmitter,
    session_id: String,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        start_gate.wait().await;
        if !control.active.load(Ordering::SeqCst) {
            return;
        }
        let mut interval = tokio::time::interval(FLUX_KEEPALIVE_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        interval.tick().await;
        loop {
            interval.tick().await;
            if !control.active.load(Ordering::SeqCst) {
                break;
            }
            if last_audio_at.lock().await.elapsed() < FLUX_KEEPALIVE_INTERVAL {
                continue;
            }
            let outcome = tokio::time::timeout(FLUX_WRITE_TIMEOUT, async {
                let mut sink = sink.lock().await;
                if !control.active.load(Ordering::SeqCst) {
                    return Ok(false);
                }
                sink.send(tungstenite::Message::Ping(Vec::new().into()))
                    .await
                    .map(|_| true)
            })
            .await;
            match outcome {
                Ok(Ok(true)) => {}
                Ok(Ok(false)) => break,
                Ok(Err(error)) => {
                    control.report_error(
                        &emitter,
                        &session_id,
                        &format!("Deepgram Flux WebSocket ping failed: {}", error),
                    );
                    break;
                }
                Err(_) => {
                    control.report_error(
                        &emitter,
                        &session_id,
                        "Deepgram Flux WebSocket ping timed out",
                    );
                    break;
                }
            }
        }
    })
}

async fn run_flux_reader(
    mut stream: futures_util::stream::SplitStream<WsStream>,
    control: Arc<FluxControl>,
    start_gate: Arc<StartGate>,
    session_id: String,
    emitter: EventEmitter,
) {
    start_gate.wait().await;
    if !control.active.load(Ordering::SeqCst) {
        return;
    }
    let mut tracker = TurnTracker::default();
    while let Some(message) = stream.next().await {
        if !control.active.load(Ordering::SeqCst) {
            break;
        }
        match message {
            Ok(tungstenite::Message::Text(text)) => match parse_server_event(text.as_ref()) {
                ParsedEvent::Turn(turn) => {
                    if let Some(result) = tracker.accept(turn) {
                        emitter(
                            "deepgram-live-result",
                            serde_json::json!({
                                "sessionId": session_id,
                                "resultId": result.result_id,
                                "audioStartMs": result.audio_start_ms,
                                "audioEndMs": result.audio_end_ms,
                                "text": result.text,
                                "isFinal": result.is_final,
                                "speechFinal": result.speech_final,
                                "fromFinalize": result.from_finalize,
                            }),
                        );
                    }
                }
                ParsedEvent::Warning { code, description } => {
                    if !is_expected_force_end_warning(&code) {
                        diag::log(
                            SCOPE,
                            "warning",
                            &format!("{}: {}", code, diag::truncate(&description, 300)),
                        );
                    }
                }
                ParsedEvent::Error(message) => {
                    control.report_error(&emitter, &session_id, &message);
                    break;
                }
                ParsedEvent::Connected | ParsedEvent::Other => {}
            },
            Ok(tungstenite::Message::Close(_)) => break,
            Ok(tungstenite::Message::Ping(_)) | Ok(tungstenite::Message::Pong(_)) => {}
            Ok(tungstenite::Message::Binary(_)) => {}
            Err(error) => {
                control.report_error(
                    &emitter,
                    &session_id,
                    &format!("Deepgram Flux WebSocket reader failed: {}", error),
                );
                break;
            }
            Ok(_) => {}
        }
    }
    if let Some(message) = close_error_message(control.shutdown_requested.load(Ordering::SeqCst)) {
        control.report_error(&emitter, &session_id, message);
    }
    control.active.store(false, Ordering::SeqCst);
}

async fn retire_task(task: Option<JoinHandle<()>>, label: &str) -> Result<(), String> {
    let Some(mut task) = task else {
        return Ok(());
    };
    task.abort();
    match tokio::time::timeout(FLUX_TASK_RETIRE_TIMEOUT, &mut task).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) if error.is_cancelled() => Ok(()),
        Ok(Err(error)) => Err(diag::fail(
            SCOPE,
            "task_cleanup",
            format!(
                "Deepgram Flux {} task failed during cleanup: {}",
                label, error
            ),
        )),
        Err(_) => Err(diag::fail(
            SCOPE,
            "task_cleanup_timeout",
            format!("Deepgram Flux {} task did not retire before timeout", label),
        )),
    }
}

async fn cleanup_flux_session(mut session: FluxSession) -> Result<(), String> {
    session.control.request_shutdown();
    let close_write = tokio::time::timeout(FLUX_WRITE_TIMEOUT, async {
        let mut sink = session.sink.lock().await;
        sink.send(close_stream_message()).await
    })
    .await;
    match close_write {
        Err(error) => diag::log(SCOPE, "close_write_timeout", &error.to_string()),
        Ok(Err(error)) => diag::log(SCOPE, "close_write_error", &error.to_string()),
        Ok(Ok(())) => {}
    }

    let ping_result = retire_task(session.ping.take(), "ping").await;
    let reader_result = retire_task(session.reader.take(), "reader").await;
    let socket_result = tokio::time::timeout(FLUX_CLOSE_TIMEOUT, async {
        let mut sink = session.sink.lock().await;
        sink.close().await
    })
    .await;
    match socket_result {
        Err(error) => diag::log(SCOPE, "socket_close_timeout", &error.to_string()),
        Ok(Err(error)) => diag::log(SCOPE, "socket_close_error", &error.to_string()),
        Ok(Ok(())) => {}
    }
    ping_result.and(reader_result)
}

fn missing_api_key_error() -> String {
    diag::fail_code(
        SCOPE,
        "credentials",
        "provider_bad_key",
        super::connection::missing_key_message("Deepgram Flux ASR"),
    )
}

fn test_failure(start: Instant, message: String) -> TestResult {
    TestResult {
        ok: false,
        message,
        elapsed_ms: start.elapsed().as_millis() as u64,
        detail: String::new(),
    }
}

async fn finish_probe(mut ws: WsStream) -> Result<(), String> {
    tokio::time::timeout(FLUX_WRITE_TIMEOUT, ws.send(close_stream_message()))
        .await
        .map_err(|_| {
            diag::fail(
                SCOPE,
                "probe_close_timeout",
                "Deepgram Flux probe CloseStream write timed out".to_string(),
            )
        })?
        .map_err(|error| {
            diag::fail(
                SCOPE,
                "probe_close",
                format!("Deepgram Flux probe CloseStream failed: {}", error),
            )
        })?;

    let drain = async {
        while let Some(message) = ws.next().await {
            match message {
                Ok(tungstenite::Message::Text(text)) => {
                    if let ParsedEvent::Error(error) = parse_server_event(text.as_ref()) {
                        return Err(diag::fail(
                            SCOPE,
                            "probe_error",
                            format!("Deepgram Flux probe failed: {}", error),
                        ));
                    }
                }
                Ok(tungstenite::Message::Close(_)) => return Ok(()),
                Err(error) => {
                    return Err(diag::fail(
                        SCOPE,
                        "probe_read",
                        format!("Deepgram Flux probe read failed during close: {}", error),
                    ));
                }
                Ok(_) => {}
            }
        }
        Ok(())
    };
    tokio::time::timeout(FLUX_PROBE_CLOSE_TIMEOUT, drain)
        .await
        .map_err(|_| {
            diag::fail(
                SCOPE,
                "probe_close_timeout",
                "Deepgram Flux probe did not close before timeout".to_string(),
            )
        })??;
    let _ = tokio::time::timeout(FLUX_CLOSE_TIMEOUT, ws.close(None)).await;
    Ok(())
}

/// Open the tagged Deepgram Flux v2 stream used by live system-audio captions.
#[tauri::command]
pub async fn deepgram_flux_stream_open(
    app: AppHandle,
    config: AsrProviderConfig,
    sample_rate: u32,
    session_id: String,
) -> Result<Option<AsrWarningCode>, String> {
    require_session_id(&session_id)?;
    validate_sample_rate(sample_rate)?;
    if config.api_key.trim().is_empty() {
        return Err(missing_api_key_error());
    }
    let _ = resolve_model(&config);
    resolve_language_hint(&config)?;
    let reservation = reserve_open(session_id.clone()).await?;
    let emitter: EventEmitter = Arc::new(move |event, payload| {
        let _ = app.emit(event, payload);
    });
    let ws = match connect_and_wait_ready(&config, sample_rate, Some(&reservation.cancel)).await {
        Ok(ws) => ws,
        Err(error) => {
            clear_opening(reservation.generation).await;
            return Err(error);
        }
    };
    if reservation.cancel.is_requested() {
        let mut ws = ws;
        let _ = tokio::time::timeout(FLUX_CLOSE_TIMEOUT, ws.close(None)).await;
        clear_opening(reservation.generation).await;
        return Err("Deepgram Flux open was cancelled".to_string());
    }

    let (sink, stream) = ws.split();
    let sink = Arc::new(Mutex::new(sink));
    let control = FluxControl::new();
    let last_audio_at = Arc::new(Mutex::new(Instant::now()));
    let start_gate = StartGate::new();
    let reader = tokio::spawn(run_flux_reader(
        stream,
        control.clone(),
        start_gate.clone(),
        session_id.clone(),
        emitter.clone(),
    ));
    let ping = spawn_ping_task(
        sink.clone(),
        control.clone(),
        last_audio_at.clone(),
        start_gate.clone(),
        emitter.clone(),
        session_id.clone(),
    );
    let session = FluxSession {
        generation: reservation.generation,
        session_id,
        sink,
        control,
        last_audio_at,
        emitter,
        reader: Some(reader),
        ping: Some(ping),
    };
    if let Err(session) = install_live(session).await {
        start_gate.start();
        let _ = cleanup_flux_session(session).await;
        clear_opening(reservation.generation).await;
        return Err("Deepgram Flux open was cancelled".to_string());
    }
    start_gate.start();
    Ok(None)
}

/// Send one raw PCM16 audio frame to the tagged Flux stream.
#[tauri::command]
pub async fn deepgram_flux_stream_send(pcm_b64: String, session_id: String) -> Result<(), String> {
    require_session_id(&session_id)?;
    if pcm_b64.len() > MAX_LIVE_PCM_BASE64_BYTES {
        return Err(diag::fail(
            SCOPE,
            "audio_chunk_too_large",
            format!(
                "Deepgram Flux PCM chunk exceeds {} bytes",
                MAX_LIVE_PCM_BYTES
            ),
        ));
    }
    let pcm = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &pcm_b64)
        .map_err(|error| {
            diag::fail(
                SCOPE,
                "decode_b64",
                format!("Failed to decode Deepgram Flux audio: {}", error),
            )
        })?;
    if pcm.len() > MAX_LIVE_PCM_BYTES {
        return Err(diag::fail(
            SCOPE,
            "audio_chunk_too_large",
            format!(
                "Deepgram Flux PCM chunk exceeds {} bytes",
                MAX_LIVE_PCM_BYTES
            ),
        ));
    }
    if pcm.len() % 2 != 0 {
        return Err(diag::fail(
            SCOPE,
            "audio_chunk_alignment",
            "Deepgram Flux PCM16 chunks must contain an even number of bytes".to_string(),
        ));
    }
    let _lifecycle = FLUX_LIFECYCLE.lock().await;
    let current = FLUX_SESSION.lock().await;
    let FluxSlot::Live(session) = current.as_ref().ok_or_else(|| {
        diag::fail(
            SCOPE,
            "send_without_session",
            "Deepgram Flux session is not open".to_string(),
        )
    })?
    else {
        return Err(diag::fail(
            SCOPE,
            "send_without_session",
            "Deepgram Flux session is not open".to_string(),
        ));
    };
    if !owner_matches(&session.session_id, &session_id) {
        return Err(diag::fail(
            SCOPE,
            "session_owner_mismatch",
            "Deepgram Flux audio send does not own the active session".to_string(),
        ));
    }
    let sink = session.sink.clone();
    let control = session.control.clone();
    let last_audio_at = session.last_audio_at.clone();
    let emitter = session.emitter.clone();
    drop(current);
    drop(_lifecycle);
    if !control.active.load(Ordering::SeqCst) {
        return Err(diag::fail(
            SCOPE,
            "send_without_session",
            "Deepgram Flux session is not open".to_string(),
        ));
    }
    let result = tokio::time::timeout(FLUX_WRITE_TIMEOUT, async {
        let mut sink = sink.lock().await;
        if !control.active.load(Ordering::SeqCst) {
            return Ok(false);
        }
        sink.send(tungstenite::Message::Binary(pcm.into()))
            .await
            .map(|_| true)
    })
    .await;
    match result {
        Ok(Ok(true)) => {
            *last_audio_at.lock().await = Instant::now();
            Ok(())
        }
        Ok(Ok(false)) => Err(diag::fail(
            SCOPE,
            "send_without_session",
            "Deepgram Flux session stopped before the audio write began".to_string(),
        )),
        Ok(Err(error)) => {
            control.report_error(
                &emitter,
                &session_id,
                &format!("Deepgram Flux audio write failed: {}", error),
            );
            Err(diag::fail(
                SCOPE,
                "send_audio",
                format!("Failed to send Deepgram Flux audio: {}", error),
            ))
        }
        Err(_) => {
            control.report_error(&emitter, &session_id, "Deepgram Flux audio write timed out");
            Err(diag::fail(
                SCOPE,
                "send_audio_timeout",
                "Deepgram Flux audio write timed out".to_string(),
            ))
        }
    }
}

/// Request best-effort natural turn completion without waiting for TurnInfo.
#[tauri::command]
pub async fn deepgram_flux_stream_finalize(session_id: String) -> Result<(), String> {
    require_session_id(&session_id)?;
    let _lifecycle = FLUX_LIFECYCLE.lock().await;
    let current = FLUX_SESSION.lock().await;
    let FluxSlot::Live(session) = current.as_ref().ok_or_else(|| {
        diag::fail(
            SCOPE,
            "finalize_without_session",
            "Deepgram Flux session is not open".to_string(),
        )
    })?
    else {
        return Err(diag::fail(
            SCOPE,
            "finalize_without_session",
            "Deepgram Flux session is not open".to_string(),
        ));
    };
    if !owner_matches(&session.session_id, &session_id) {
        return Err(diag::fail(
            SCOPE,
            "session_owner_mismatch",
            "Deepgram Flux finalize does not own the active session".to_string(),
        ));
    }
    let sink = session.sink.clone();
    let control = session.control.clone();
    let emitter = session.emitter.clone();
    drop(current);
    drop(_lifecycle);
    if !control.active.load(Ordering::SeqCst) {
        return Err(diag::fail(
            SCOPE,
            "finalize_without_session",
            "Deepgram Flux session is not open".to_string(),
        ));
    }
    let result = tokio::time::timeout(FLUX_WRITE_TIMEOUT, async {
        let mut sink = sink.lock().await;
        if !control.active.load(Ordering::SeqCst) {
            return Ok(false);
        }
        sink.send(force_end_turn_message()).await.map(|_| true)
    })
    .await;
    match result {
        Ok(Ok(true)) => Ok(()),
        Ok(Ok(false)) => Err(diag::fail(
            SCOPE,
            "finalize_without_session",
            "Deepgram Flux session stopped before ForceEndTurn could be sent".to_string(),
        )),
        Ok(Err(error)) => {
            control.report_error(
                &emitter,
                &session_id,
                &format!("Deepgram Flux ForceEndTurn write failed: {}", error),
            );
            Err(diag::fail(
                SCOPE,
                "finalize",
                format!("Failed to send Deepgram Flux ForceEndTurn: {}", error),
            ))
        }
        Err(_) => {
            control.report_error(
                &emitter,
                &session_id,
                "Deepgram Flux ForceEndTurn write timed out",
            );
            Err(diag::fail(
                SCOPE,
                "finalize_timeout",
                "Deepgram Flux ForceEndTurn write timed out".to_string(),
            ))
        }
    }
}

/// Close the tagged Flux stream and retire its reader and ping tasks.
#[tauri::command]
pub async fn deepgram_flux_stream_close(session_id: String) -> Result<(), String> {
    require_session_id(&session_id)?;
    match prepare_close(&session_id).await? {
        CloseAction::NoSession | CloseAction::Closing => Ok(()),
        CloseAction::Opening(cancel) => {
            cancel.request();
            Ok(())
        }
        CloseAction::Live(session) => {
            let generation = session.generation;
            let result = cleanup_flux_session(session).await;
            if result.is_ok() {
                clear_closing(generation).await;
            }
            result
        }
    }
}

/// Probe a private Flux v2 socket without taking the global live-session owner.
pub async fn test_connection(config: &AsrProviderConfig) -> TestResult {
    let start = Instant::now();
    if config.api_key.trim().is_empty() {
        return super::connection::missing_api_key(SCOPE, "Deepgram Flux ASR", String::new());
    }
    let model = resolve_model(config);
    if let Err(error) = resolve_language_hint(config) {
        return test_failure(start, error);
    }
    let ws = match connect_and_wait_ready(config, 16000, None).await {
        Ok(ws) => ws,
        Err(error) => return test_failure(start, error),
    };
    let probe = finish_probe(ws).await;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    match probe {
        Ok(()) => super::connection::success_result(
            elapsed_ms,
            format!("Model: {}, raw PCM16: 16000 Hz mono", model),
        ),
        Err(error) => TestResult {
            ok: false,
            message: error,
            elapsed_ms,
            detail: String::new(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    static FLUX_TEST_LOCK: once_cell::sync::Lazy<StdMutex<()>> =
        once_cell::sync::Lazy::new(|| StdMutex::new(()));

    fn test_config(extra: serde_json::Value) -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "deepgram_flux".to_string(),
            api_key: "fixture-key".to_string(),
            app_id: String::new(),
            extra,
        }
    }

    fn turn_fixture(
        event: &str,
        turn_index: u64,
        transcript: &str,
        start: serde_json::Value,
        end: serde_json::Value,
    ) -> String {
        serde_json::json!({
            "type": "TurnInfo",
            "event": event,
            "turn_index": turn_index,
            "audio_window_start": start,
            "audio_window_end": end,
            "transcript": transcript,
        })
        .to_string()
    }

    #[test]
    fn listen_url_contains_only_flux_parameters_and_repeated_language_hints() {
        let url = build_listen_url(FLUX_WS_BASE, "flux-general-multi", 16000, &["de", "en"]);

        assert_eq!(
            url,
            "wss://api.deepgram.com/v2/listen?model=flux-general-multi&encoding=linear16&sample_rate=16000&language_hint=de&language_hint=en"
        );
        for forbidden in [
            "language=",
            "interim_results",
            "smart_format",
            "endpointing",
            "channels",
            "punctuate",
            "diarize",
            "multichannel",
            "utterance_end_ms",
        ] {
            assert!(!url.contains(forbidden), "unexpected {forbidden} in {url}");
        }
    }

    #[test]
    fn model_resolution_keeps_supported_flux_models_and_defaults_other_values() {
        assert_eq!(
            resolve_model(&test_config(serde_json::json!({}))),
            FLUX_DEFAULT_MODEL
        );
        assert_eq!(
            resolve_model(&test_config(
                serde_json::json!({ "model": "flux-general-en" })
            )),
            "flux-general-en"
        );
        assert_eq!(
            resolve_model(&test_config(serde_json::json!({ "model": "nova-3" }))),
            FLUX_DEFAULT_MODEL
        );
    }

    #[test]
    fn language_resolution_omits_auto_and_rejects_unsupported_explicit_languages() {
        assert_eq!(
            resolve_language_hint(&test_config(serde_json::json!({}))).unwrap(),
            None
        );
        assert_eq!(
            resolve_language_hint(&test_config(serde_json::json!({ "language": "auto" }))).unwrap(),
            None
        );
        assert_eq!(
            resolve_language_hint(&test_config(serde_json::json!({ "language": "ru" }))).unwrap(),
            Some("ru")
        );
        for language in ["uk", "zh"] {
            let error = resolve_language_hint(&test_config(serde_json::json!({
                "language": language
            })))
            .unwrap_err();
            assert!(error.contains(language), "{error}");
        }
    }

    #[test]
    fn parser_maps_turn_events_and_converts_seconds_to_milliseconds() {
        let cases = [
            ("Update", false, false),
            ("StartOfTurn", false, false),
            ("EagerEndOfTurn", false, false),
            ("TurnResumed", false, false),
            ("EndOfTurn", true, true),
        ];

        for (event, is_final, speech_final) in cases {
            let parsed = parse_server_event(&turn_fixture(
                event,
                7,
                "hello",
                serde_json::json!(0.125),
                serde_json::json!(1.875),
            ));
            let ParsedEvent::Turn(turn) = parsed else {
                panic!("expected TurnInfo for {event}");
            };
            assert_eq!(turn.turn_index, 7);
            assert_eq!(turn.audio_start_ms, 125);
            assert_eq!(turn.audio_end_ms, 1875);
            assert_eq!(turn.transcript, "hello");
            assert_eq!(turn.is_final(), is_final);
            assert_eq!(turn.speech_final(), speech_final);
        }
    }

    #[test]
    fn parser_accepts_string_audio_windows_from_deterministic_fixture() {
        let parsed = parse_server_event(&turn_fixture(
            "Update",
            1,
            "text",
            serde_json::json!("2.5"),
            serde_json::json!(3.25),
        ));
        let ParsedEvent::Turn(turn) = parsed else {
            panic!("expected TurnInfo");
        };
        assert_eq!(turn.audio_start_ms, 2500);
        assert_eq!(turn.audio_end_ms, 3250);
    }

    #[test]
    fn empty_interim_is_suppressed_but_empty_end_of_turn_is_authoritative() {
        let mut tracker = TurnTracker::default();
        let interim = parse_turn_for_test("Update", 3, "previous text");
        assert_eq!(tracker.accept(interim).unwrap().text, "previous text");

        let empty_interim = parse_turn_for_test("Update", 3, "");
        assert_eq!(tracker.accept(empty_interim), None);

        let empty_final = parse_turn_for_test("EndOfTurn", 3, "");
        let result = tracker.accept(empty_final).unwrap();
        assert_eq!(result.text, "");
        assert!(result.is_final);
        assert!(result.speech_final);
        assert!(!result.from_finalize);

        let repeated_final = parse_turn_for_test("EndOfTurn", 3, "previous text");
        assert_eq!(tracker.accept(repeated_final), None);
    }

    #[test]
    fn final_turns_are_deduplicated_by_turn_index_without_affecting_new_turns() {
        let mut tracker = TurnTracker::default();
        assert!(
            tracker
                .accept(parse_turn_for_test("EndOfTurn", 10, "first"))
                .is_some()
        );
        assert!(
            tracker
                .accept(parse_turn_for_test("EndOfTurn", 10, "duplicate"))
                .is_none()
        );
        assert!(
            tracker
                .accept(parse_turn_for_test("EndOfTurn", 11, "second"))
                .is_some()
        );
        assert_eq!(tracker.next_result_id, 2);
    }

    #[test]
    fn error_warning_and_connection_messages_have_distinct_handling() {
        assert_eq!(
            parse_server_event(
                r#"{"type":"Error","code":"BAD_MODEL","description":"model rejected"}"#
            ),
            ParsedEvent::Error("model rejected (BAD_MODEL)".to_string())
        );
        assert_eq!(
            parse_server_event(
                r#"{"type":"Warning","code":"FORCE_END_TURN_NO_ACTIVE_TURN","description":"no active turn"}"#
            ),
            ParsedEvent::Warning {
                code: "FORCE_END_TURN_NO_ACTIVE_TURN".to_string(),
                description: "no active turn".to_string(),
            }
        );
        assert!(is_expected_force_end_warning(
            "FORCE_END_TURN_NO_ACTIVE_TURN"
        ));
        assert!(!is_expected_force_end_warning("OTHER_WARNING"));
        assert_eq!(
            parse_server_event(r#"{"type":"Connected"}"#),
            ParsedEvent::Connected
        );
    }

    #[test]
    fn expected_close_does_not_create_terminal_error() {
        assert_eq!(close_error_message(true), None);
        assert_eq!(
            close_error_message(false),
            Some("Deepgram Flux closed the live stream unexpectedly")
        );
    }

    #[test]
    fn terminal_error_guard_emits_once_and_suppresses_shutdown_errors() {
        let events = Arc::new(StdMutex::new(Vec::new()));
        let captured = events.clone();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            captured.lock().unwrap().push((event.to_string(), payload));
        });
        let control = FluxControl::new();
        control.report_error(&emitter, "session", "first");
        control.report_error(&emitter, "session", "second");
        assert_eq!(events.lock().unwrap().len(), 1);

        let shutdown_control = FluxControl::new();
        shutdown_control.request_shutdown();
        shutdown_control.report_error(&emitter, "session", "ignored");
        assert_eq!(events.lock().unwrap().len(), 1);
    }

    #[test]
    fn session_ids_must_be_tagged_and_mismatches_are_rejected() {
        assert!(require_session_id("").is_err());
        assert!(require_session_id("  ").is_err());
        assert!(require_session_id("caption-1").is_ok());
        assert!(owner_matches("caption-1", "caption-1"));
        assert!(!owner_matches("caption-1", "caption-2"));
    }

    #[tokio::test]
    async fn opening_close_cannot_clear_a_newer_generation() {
        let _test_lock = FLUX_TEST_LOCK.lock().unwrap();
        *FLUX_SESSION.lock().await = None;

        let first = reserve_open("first".to_string()).await.unwrap();
        let mismatch = prepare_close("other").await;
        assert!(matches!(mismatch, Err(message) if message.contains("does not own")));
        let CloseAction::Opening(cancel) = prepare_close("first").await.unwrap() else {
            panic!("expected opening close");
        };
        cancel.request();

        let second = reserve_open("second".to_string()).await.unwrap();
        clear_opening(first.generation).await;
        assert!(matches!(
            FLUX_SESSION.lock().await.as_ref(),
            Some(FluxSlot::Opening(opening)) if opening.generation == second.generation
        ));
        clear_opening(second.generation).await;
    }

    #[test]
    fn client_control_messages_use_only_flux_v2_operations() {
        assert_eq!(
            close_stream_message().into_text().unwrap().to_string(),
            r#"{"type":"CloseStream"}"#
        );
        assert_eq!(
            force_end_turn_message().into_text().unwrap().to_string(),
            r#"{"type":"ForceEndTurn"}"#
        );
    }

    fn parse_turn_for_test(event: &str, turn_index: u64, transcript: &str) -> TurnInfo {
        let ParsedEvent::Turn(turn) = parse_server_event(&turn_fixture(
            event,
            turn_index,
            transcript,
            serde_json::json!(0.0),
            serde_json::json!(1.0),
        )) else {
            panic!("expected TurnInfo");
        };
        turn
    }
}
