use super::asr_deepgram_flux_protocol::{
    ParsedEvent, TurnTracker, close_error_message, is_expected_force_end_warning,
    parse_server_event, resolve_language_hint, resolve_model,
};
use super::asr_deepgram_live::{self, EventEmitter, WsSink, WsStream};
use super::diag;
use super::pcm_stream;
use super::types::{AsrProviderConfig, AsrWarningCode, TestResult};
use crate::error_protocol::ErrorCode;
use futures_util::StreamExt;
use futures_util::stream::SplitStream;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::{Mutex, Notify, oneshot};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite;

const SCOPE: &str = "deepgram/flux";
const FLUX_WS_BASE: &str = "wss://api.deepgram.com/v2/listen";
const FLUX_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const FLUX_PROBE_CLOSE_TIMEOUT: Duration = Duration::from_secs(10);

fn validate_sample_rate(sample_rate: u32) -> Result<(), String> {
    if sample_rate != pcm_stream::SAMPLE_RATE {
        return Err(diag::fail_code(
            SCOPE,
            "sample_rate",
            ErrorCode::ConnectFailed,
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
        return Err(diag::fail_code(
            SCOPE,
            "session_id",
            ErrorCode::ConnectFailed,
            "Deepgram Flux live commands require a tagged session id".to_string(),
        ));
    }
    Ok(())
}

fn owner_matches(owner: &str, requested: &str) -> bool {
    owner == requested
}

struct FluxControl {
    active: Arc<AtomicBool>,
    shutdown_requested: AtomicBool,
    terminal_error_emitted: AtomicBool,
}

impl FluxControl {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            active: Arc::new(AtomicBool::new(true)),
            shutdown_requested: AtomicBool::new(false),
            terminal_error_emitted: AtomicBool::new(false),
        })
    }

    fn request_shutdown(&self) {
        self.shutdown_requested.store(true, Ordering::SeqCst);
        self.active.store(false, Ordering::SeqCst);
    }

    /// Emits the one terminal error event. The message is built lazily, after the suppression
    /// checks, so a failure that is never reported writes no FAILED line to the diagnostics log
    /// and cannot add a false provider failure to the support bundle (#238).
    fn report_error(
        &self,
        emitter: &EventEmitter,
        session_id: &str,
        message: impl FnOnce() -> String,
    ) {
        self.active.store(false, Ordering::SeqCst);
        if self.shutdown_requested.load(Ordering::SeqCst) {
            return;
        }
        if self.terminal_error_emitted.swap(true, Ordering::SeqCst) {
            return;
        }
        emitter(
            asr_deepgram_live::DEEPGRAM_LIVE_ERROR_EVENT,
            serde_json::json!({ "sessionId": session_id, "message": message() }),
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

struct OpenReservationGuard {
    generation: u64,
    committed: bool,
}

impl OpenReservationGuard {
    fn new(generation: u64) -> Self {
        Self {
            generation,
            committed: false,
        }
    }

    fn commit(&mut self) {
        self.committed = true;
    }
}

impl Drop for OpenReservationGuard {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        let generation = self.generation;
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(clear_opening(generation));
        }
    }
}

type StartGate = asr_deepgram_live::TaskStartGate;

#[derive(Clone)]
struct OpeningSession {
    generation: u64,
    session_id: String,
    cancel: Arc<OpenCancellation>,
    error: Option<String>,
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
    error: Option<String>,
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
        return Err(diag::reject(
            SCOPE,
            "session_already_open",
            ErrorCode::ConnectFailed,
            "A Deepgram Flux live session already exists; close it before opening another"
                .to_string(),
        ));
    }
    let reservation = OpeningSession {
        generation: NEXT_GENERATION.fetch_add(1, Ordering::Relaxed),
        session_id,
        cancel: Arc::new(OpenCancellation::new()),
        error: None,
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

async fn request_live_generation_cleanup(generation: u64) {
    let session = {
        let _lifecycle = FLUX_LIFECYCLE.lock().await;
        let mut slot = FLUX_SESSION.lock().await;
        if !matches!(
            slot.as_ref(),
            Some(FluxSlot::Live(session)) if session.generation == generation
        ) {
            None
        } else {
            let Some(FluxSlot::Live(session)) = slot.take() else {
                unreachable!("Flux slot changed while lifecycle lock was held");
            };
            let session_id = session.session_id.clone();
            *slot = Some(FluxSlot::Closing(ClosingSession {
                generation,
                session_id,
                error: None,
            }));
            Some(session)
        }
    };
    if let Some(session) = session {
        let _ = spawn_flux_cleanup(session, generation, FluxCleanupRelease::Closing);
    }
}

fn spawn_flux_install(
    session: FluxSession,
    generation: u64,
    start_gate: Arc<StartGate>,
) -> (oneshot::Receiver<Result<(), String>>, oneshot::Sender<()>) {
    let (sender, receiver) = oneshot::channel();
    let (ack_sender, ack_receiver) = oneshot::channel();
    tokio::spawn(async move {
        let result = match install_live(session).await {
            Ok(()) => {
                start_gate.start();
                if sender.send(Ok(())).is_err() {
                    request_live_generation_cleanup(generation).await;
                    return;
                }
                match tokio::time::timeout(asr_deepgram_live::CONNECT_TIMEOUT, ack_receiver).await {
                    Ok(Ok(())) => return,
                    Ok(Err(_)) | Err(_) => {
                        request_live_generation_cleanup(generation).await;
                        return;
                    }
                }
            }
            Err(session) => {
                let _ = spawn_flux_cleanup(session, generation, FluxCleanupRelease::Opening);
                Err("Deepgram Flux open was cancelled".to_string())
            }
        };
        let _ = sender.send(result);
    });
    (receiver, ack_sender)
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
                return Err(diag::reject(
                    SCOPE,
                    "session_owner_mismatch",
                    ErrorCode::ConnectFailed,
                    "Deepgram Flux close does not own the opening session".to_string(),
                ));
            }
            if let Some(error) = &opening.error {
                return Err(error.clone());
            }
            let cancel = opening.cancel.clone();
            cancel.request();
            Ok(CloseAction::Opening(cancel))
        }
        FluxSlot::Live(live) => {
            if !owner_matches(&live.session_id, session_id) {
                return Err(diag::reject(
                    SCOPE,
                    "session_owner_mismatch",
                    ErrorCode::ConnectFailed,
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
                error: None,
            }));
            Ok(CloseAction::Live(session))
        }
        FluxSlot::Closing(closing) => {
            if !owner_matches(&closing.session_id, session_id) {
                return Err(diag::reject(
                    SCOPE,
                    "session_owner_mismatch",
                    ErrorCode::ConnectFailed,
                    "Deepgram Flux close does not own the closing session".to_string(),
                ));
            }
            if let Some(error) = &closing.error {
                return Err(error.clone());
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

async fn mark_cleanup_failed(generation: u64, release: FluxCleanupRelease, error: String) {
    let _lifecycle = FLUX_LIFECYCLE.lock().await;
    let mut slot = FLUX_SESSION.lock().await;
    match (release, slot.as_mut()) {
        (FluxCleanupRelease::Opening, Some(FluxSlot::Opening(opening)))
            if opening.generation == generation =>
        {
            opening.error = Some(error);
        }
        (FluxCleanupRelease::Closing, Some(FluxSlot::Closing(closing)))
            if closing.generation == generation =>
        {
            closing.error = Some(error);
        }
        _ => {}
    }
}

/// Renders a server-reported error as "description (CODE)", or the description alone when the
/// provider sent no code. Deepgram documents no Flux error codes, so the code stays in the text
/// for diagnostics while the category is always connect_failed.
fn server_error_text(code: Option<&str>, description: &str) -> String {
    match code {
        Some(code) if !code.is_empty() => format!("{} ({})", description, code),
        _ => description.to_string(),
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
            return Err(diag::fail_code(
                SCOPE,
                "handshake_timeout",
                ErrorCode::ProviderTimeout,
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
            diag::fail_code(
                SCOPE,
                "handshake_timeout",
                ErrorCode::ProviderTimeout,
                "Deepgram Flux did not send Connected before the handshake timeout".to_string(),
            )
        })?;
        let Some(message) = message else {
            return Err(diag::fail_code(
                SCOPE,
                "handshake_eof",
                ErrorCode::ConnectFailed,
                "Deepgram Flux closed before sending Connected".to_string(),
            ));
        };
        match message {
            Ok(tungstenite::Message::Text(text)) => match parse_server_event(text.as_ref()) {
                ParsedEvent::Connected => return Ok(()),
                ParsedEvent::Error { code, description } => {
                    return Err(diag::fail_code(
                        SCOPE,
                        "handshake_error",
                        ErrorCode::ConnectFailed,
                        format!(
                            "Deepgram Flux handshake failed: {}",
                            server_error_text(code.as_deref(), &description)
                        ),
                    ));
                }
                ParsedEvent::Other | ParsedEvent::Turn(_) | ParsedEvent::Warning { .. } => {}
            },
            Ok(tungstenite::Message::Close(_)) => {
                return Err(diag::fail_code(
                    SCOPE,
                    "handshake_close",
                    ErrorCode::ConnectFailed,
                    "Deepgram Flux closed before sending Connected".to_string(),
                ));
            }
            Err(error) => {
                return Err(diag::fail_code(
                    SCOPE,
                    "handshake_recv",
                    diag::websocket_code(&error),
                    format!("Deepgram Flux handshake read failed: {}", error),
                ));
            }
            Ok(_) => {}
        }
    }
}

async fn connect_and_wait_ready(
    base: &str,
    config: &AsrProviderConfig,
    sample_rate: u32,
    cancel: Option<&OpenCancellation>,
) -> Result<WsStream, String> {
    let model = resolve_model(config);
    let hint = resolve_flux_language_hint(config)?;
    let language_hints = hint.into_iter().collect::<Vec<_>>();
    let url = super::asr_deepgram_flux_protocol::build_listen_url(
        base,
        &model,
        sample_rate,
        &language_hints,
    );
    let connection =
        asr_deepgram_live::connect_websocket(&url, config.api_key.trim(), SCOPE, "Deepgram Flux");
    let mut ws = match cancel {
        Some(cancel) => tokio::select! {
            result = connection => result,
            _ = cancel.wait() => return Err("Deepgram Flux open was cancelled".to_string()),
        },
        None => connection.await,
    }
    .map_err(|failure| asr_deepgram_live::connect_failure_error(SCOPE, "Deepgram Flux", failure))?;
    if let Err(error) = wait_for_connected(&mut ws, cancel).await {
        let _ = asr_deepgram_live::close_stream(&mut ws).await;
        return Err(error);
    }
    Ok(ws)
}

fn resolve_flux_language_hint(config: &AsrProviderConfig) -> Result<Option<&'static str>, String> {
    resolve_language_hint(config)
        .map_err(|error| diag::fail_code(SCOPE, "language", ErrorCode::ConnectFailed, error))
}

fn close_stream_message() -> String {
    serde_json::json!({ "type": "CloseStream" }).to_string()
}

fn force_end_turn_message() -> String {
    serde_json::json!({ "type": "ForceEndTurn" }).to_string()
}

fn spawn_ping_task(
    sink: Arc<Mutex<WsSink>>,
    control: Arc<FluxControl>,
    last_audio_at: Arc<Mutex<Instant>>,
    start_gate: Arc<StartGate>,
    emitter: EventEmitter,
    session_id: String,
) -> JoinHandle<()> {
    let active = control.active.clone();
    let on_error: Arc<dyn Fn(asr_deepgram_live::KeepAliveError) + Send + Sync> =
        Arc::new(move |failure| {
            control.report_error(&emitter, &session_id, || match failure {
                asr_deepgram_live::KeepAliveError::Write(error) => diag::fail_code(
                    SCOPE,
                    "ping",
                    diag::websocket_code(&error),
                    format!("Deepgram Flux WebSocket ping failed: {}", error),
                ),
                asr_deepgram_live::KeepAliveError::TimedOut => diag::fail_code(
                    SCOPE,
                    "ping_timeout",
                    ErrorCode::ProviderTimeout,
                    "Deepgram Flux WebSocket ping timed out".to_string(),
                ),
            });
        });
    asr_deepgram_live::spawn_keepalive_task(
        sink,
        active,
        last_audio_at,
        Some(start_gate),
        asr_deepgram_live::KeepAliveFrame::Ping,
        on_error,
    )
}

async fn run_flux_reader(
    mut stream: SplitStream<WsStream>,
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
                            asr_deepgram_live::DEEPGRAM_LIVE_RESULT_EVENT,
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
                ParsedEvent::Error { code, description } => {
                    let message = server_error_text(code.as_deref(), &description);
                    control.report_error(&emitter, &session_id, || {
                        diag::fail_code(SCOPE, "server_error", ErrorCode::ConnectFailed, message)
                    });
                    break;
                }
                ParsedEvent::Connected | ParsedEvent::Other => {}
            },
            Ok(tungstenite::Message::Close(_)) => break,
            Ok(tungstenite::Message::Ping(_)) | Ok(tungstenite::Message::Pong(_)) => {}
            Ok(tungstenite::Message::Binary(_)) => {}
            Err(error) => {
                control.report_error(&emitter, &session_id, || {
                    diag::fail_code(
                        SCOPE,
                        "reader",
                        diag::websocket_code(&error),
                        format!("Deepgram Flux WebSocket reader failed: {}", error),
                    )
                });
                break;
            }
            Ok(_) => {}
        }
    }
    if let Some(message) = close_error_message(control.shutdown_requested.load(Ordering::SeqCst)) {
        control.report_error(&emitter, &session_id, || {
            diag::fail_code(
                SCOPE,
                "close",
                ErrorCode::ConnectFailed,
                message.to_string(),
            )
        });
    }
    control.active.store(false, Ordering::SeqCst);
}

struct FluxCleanupOutcome {
    session: FluxSession,
    error: Option<String>,
    pending: bool,
}

#[derive(Clone, Copy)]
enum FluxCleanupRelease {
    Opening,
    Closing,
}

fn cleanup_requires_background(
    ping_result: Option<&asr_deepgram_live::TaskRetirement>,
    reader_result: Option<&asr_deepgram_live::TaskRetirement>,
    socket_timed_out: bool,
) -> bool {
    socket_timed_out
        || matches!(
            ping_result,
            Some(asr_deepgram_live::TaskRetirement::TimedOut)
        )
        || matches!(
            reader_result,
            Some(asr_deepgram_live::TaskRetirement::TimedOut)
        )
}

async fn cleanup_flux_session(mut session: FluxSession) -> FluxCleanupOutcome {
    let mut cleanup_error = None;
    session.control.request_shutdown();
    match asr_deepgram_live::send_text(session.sink.clone(), close_stream_message(), None).await {
        asr_deepgram_live::WriteOutcome::TimedOut => diag::log(
            SCOPE,
            "close_write_timeout",
            "Deepgram Flux CloseStream write timed out",
        ),
        asr_deepgram_live::WriteOutcome::Failed(error) => {
            diag::log(SCOPE, "close_write_error", &error.to_string())
        }
        asr_deepgram_live::WriteOutcome::Sent => {}
        asr_deepgram_live::WriteOutcome::Skipped => {
            unreachable!("Deepgram Flux cleanup sends CloseStream without an active-state gate")
        }
    }

    let mut ping_task = session.ping.take();
    let ping_result = match ping_task.as_mut() {
        Some(task) => Some(asr_deepgram_live::retire_task(task, true).await),
        None => None,
    };
    if matches!(
        ping_result.as_ref(),
        Some(asr_deepgram_live::TaskRetirement::TimedOut)
    ) {
        session.ping = ping_task;
    }
    let mut reader_task = session.reader.take();
    let reader_result = match reader_task.as_mut() {
        Some(task) => Some(asr_deepgram_live::retire_task(task, true).await),
        None => None,
    };
    if matches!(
        reader_result.as_ref(),
        Some(asr_deepgram_live::TaskRetirement::TimedOut)
    ) {
        session.reader = reader_task;
    }
    let socket_result = asr_deepgram_live::close_socket(session.sink.clone()).await;
    let socket_timed_out = matches!(&socket_result, asr_deepgram_live::CloseOutcome::TimedOut);
    match socket_result {
        asr_deepgram_live::CloseOutcome::TimedOut => {
            cleanup_error = Some(diag::fail_code(
                SCOPE,
                "socket_close_timeout",
                ErrorCode::ProviderTimeout,
                "Deepgram Flux socket close timed out".to_string(),
            ));
        }
        asr_deepgram_live::CloseOutcome::Failed(error) => {
            cleanup_error = Some(diag::fail_code(
                SCOPE,
                "socket_close",
                ErrorCode::ConnectFailed,
                format!("Deepgram Flux socket close failed: {}", error),
            ));
        }
        asr_deepgram_live::CloseOutcome::Closed => {}
    }
    if let Some(asr_deepgram_live::TaskRetirement::Failed(error)) = ping_result.as_ref() {
        // `fail_code` logs each failure when it is built, so building it eagerly records every
        // cleanup failure; only the first one is kept.
        cleanup_error.get_or_insert(diag::fail_code(
            SCOPE,
            "task_cleanup",
            ErrorCode::ConnectFailed,
            format!("Deepgram Flux task failed during cleanup: {}", error),
        ));
    }
    if let Some(asr_deepgram_live::TaskRetirement::Failed(error)) = reader_result.as_ref() {
        cleanup_error.get_or_insert(diag::fail_code(
            SCOPE,
            "task_cleanup",
            ErrorCode::ConnectFailed,
            format!("Deepgram Flux task failed during cleanup: {}", error),
        ));
    }
    let cleanup_pending = cleanup_requires_background(
        ping_result.as_ref(),
        reader_result.as_ref(),
        socket_timed_out,
    );
    if cleanup_pending && cleanup_error.is_none() {
        cleanup_error = Some(diag::fail_code(
            SCOPE,
            "task_cleanup_timeout",
            ErrorCode::ConnectFailed,
            "Deepgram Flux task did not retire before timeout".to_string(),
        ));
    }
    FluxCleanupOutcome {
        session,
        error: cleanup_error,
        pending: cleanup_pending,
    }
}

fn spawn_flux_teardown(mut session: FluxSession, generation: u64, release: FluxCleanupRelease) {
    tokio::spawn(async move {
        if let Some(task) = session.ping.take() {
            await_background_task(task, generation, release, "ping").await;
        }
        if let Some(task) = session.reader.take() {
            await_background_task(task, generation, release, "reader").await;
        }
        let close_result = asr_deepgram_live::close_socket(session.sink.clone()).await;
        drop(session);
        if !matches!(close_result, asr_deepgram_live::CloseOutcome::Closed) {
            diag::log(
                SCOPE,
                "background_socket_close",
                "Deepgram Flux background socket close did not complete cleanly",
            );
        }
        match release {
            FluxCleanupRelease::Opening => clear_opening(generation).await,
            FluxCleanupRelease::Closing => clear_closing(generation).await,
        }
    });
}

async fn await_background_task(
    mut task: JoinHandle<()>,
    generation: u64,
    release: FluxCleanupRelease,
    label: &str,
) {
    task.abort();
    if tokio::time::timeout(asr_deepgram_live::TASK_RETIRE_TIMEOUT, &mut task)
        .await
        .is_err()
    {
        mark_cleanup_failed(
            generation,
            release,
            diag::fail_code(
                SCOPE,
                "background_task_timeout",
                ErrorCode::ConnectFailed,
                format!(
                    "Deepgram Flux {} task did not retire in the background",
                    label
                ),
            ),
        )
        .await;
        let _ = task.await;
    }
}

/// Runs Flux session cleanup.
///
/// The receiver gets an error only when the cleanup keeps the slot reserved (a timeout
/// moved the teardown to the background). A cleanup that released the slot reports success
/// even if it hit an error: the frontend's `closeLiveOwner` treats a resolved close as
/// confirmation that the native session is gone, and every cleanup failure is already
/// logged by `diag::fail_code`. This is the same rule as Deepgram Nova's `CleanupOutcome`.
fn spawn_flux_cleanup(
    session: FluxSession,
    generation: u64,
    release: FluxCleanupRelease,
) -> oneshot::Receiver<Option<String>> {
    let (sender, receiver) = oneshot::channel();
    tokio::spawn(async move {
        let cleanup = cleanup_flux_session(session).await;
        if cleanup.pending {
            let error = cleanup.error.unwrap_or_else(|| {
                diag::fail_code(
                    SCOPE,
                    "task_cleanup_timeout",
                    ErrorCode::ConnectFailed,
                    "Deepgram Flux cleanup is continuing in the background".to_string(),
                )
            });
            spawn_flux_teardown(cleanup.session, generation, release);
            let _ = sender.send(Some(error));
            return;
        }
        drop(cleanup.session);
        match release {
            FluxCleanupRelease::Opening => clear_opening(generation).await,
            FluxCleanupRelease::Closing => clear_closing(generation).await,
        }
        let _ = sender.send(None);
    });
    receiver
}

fn missing_api_key_error() -> String {
    diag::fail_code(
        SCOPE,
        "credentials",
        ErrorCode::ProviderBadKey,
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

async fn finish_probe(ws: WsStream) -> Result<(), String> {
    let (sink, mut stream) = ws.split();
    let sink = Arc::new(Mutex::new(sink));
    match asr_deepgram_live::send_text(sink.clone(), close_stream_message(), None).await {
        asr_deepgram_live::WriteOutcome::Sent => {}
        asr_deepgram_live::WriteOutcome::TimedOut => {
            return Err(diag::fail_code(
                SCOPE,
                "probe_close_timeout",
                ErrorCode::ProviderTimeout,
                "Deepgram Flux probe CloseStream write timed out".to_string(),
            ));
        }
        asr_deepgram_live::WriteOutcome::Failed(error) => {
            return Err(diag::fail_code(
                SCOPE,
                "probe_close",
                diag::websocket_code(&error),
                format!("Deepgram Flux probe CloseStream failed: {}", error),
            ));
        }
        asr_deepgram_live::WriteOutcome::Skipped => {
            unreachable!("Deepgram Flux probe sends CloseStream without an active-state gate")
        }
    }

    let drain = async {
        while let Some(message) = stream.next().await {
            match message {
                Ok(tungstenite::Message::Text(text)) => {
                    if let ParsedEvent::Error { code, description } =
                        parse_server_event(text.as_ref())
                    {
                        return Err(diag::fail_code(
                            SCOPE,
                            "probe_error",
                            ErrorCode::ConnectFailed,
                            format!(
                                "Deepgram Flux probe failed: {}",
                                server_error_text(code.as_deref(), &description)
                            ),
                        ));
                    }
                }
                Ok(tungstenite::Message::Close(_)) => return Ok(()),
                Err(error) => {
                    return Err(diag::fail_code(
                        SCOPE,
                        "probe_read",
                        diag::websocket_code(&error),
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
            diag::fail_code(
                SCOPE,
                "probe_close_timeout",
                ErrorCode::ProviderTimeout,
                "Deepgram Flux probe did not close before timeout".to_string(),
            )
        })??;
    let _ = asr_deepgram_live::close_socket(sink).await;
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
    let emitter: EventEmitter = Arc::new(move |event, payload| {
        let _ = app.emit(event, payload);
    });
    open_live_session(FLUX_WS_BASE, config, sample_rate, session_id, emitter).await
}

async fn open_live_session(
    base: &str,
    config: AsrProviderConfig,
    sample_rate: u32,
    session_id: String,
    emitter: EventEmitter,
) -> Result<Option<AsrWarningCode>, String> {
    require_session_id(&session_id)?;
    validate_sample_rate(sample_rate)?;
    if config.api_key.trim().is_empty() {
        return Err(missing_api_key_error());
    }
    resolve_flux_language_hint(&config)?;
    let reservation = reserve_open(session_id.clone()).await?;
    let mut reservation_guard = OpenReservationGuard::new(reservation.generation);
    let ws =
        match connect_and_wait_ready(base, &config, sample_rate, Some(&reservation.cancel)).await {
            Ok(ws) => ws,
            Err(error) => {
                clear_opening(reservation.generation).await;
                reservation_guard.commit();
                return Err(error);
            }
        };
    if reservation.cancel.is_requested() {
        let mut ws = ws;
        let _ = asr_deepgram_live::close_stream(&mut ws).await;
        drop(ws);
        clear_opening(reservation.generation).await;
        reservation_guard.commit();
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
    let (receiver, ack_sender) = spawn_flux_install(session, reservation.generation, start_gate);
    reservation_guard.commit();
    match receiver.await {
        Ok(Ok(())) => {
            let _ = ack_sender.send(());
            Ok(None)
        }
        Ok(Err(error)) => Err(error),
        Err(_) => {
            request_live_generation_cleanup(reservation.generation).await;
            Err(diag::fail_code(
                SCOPE,
                "install_worker",
                ErrorCode::ConnectFailed,
                "Deepgram Flux install worker stopped unexpectedly".to_string(),
            ))
        }
    }
}

/// Send one raw PCM16 audio frame to the tagged Flux stream.
#[tauri::command]
pub async fn deepgram_flux_stream_send(pcm_b64: String, session_id: String) -> Result<(), String> {
    require_session_id(&session_id)?;
    let pcm = asr_deepgram_live::decode_live_pcm(
        SCOPE,
        &pcm_b64,
        "Deepgram Flux",
        "Deepgram Flux audio",
    )?;
    let _lifecycle = FLUX_LIFECYCLE.lock().await;
    let current = FLUX_SESSION.lock().await;
    let FluxSlot::Live(session) = current.as_ref().ok_or_else(|| {
        diag::reject(
            SCOPE,
            "send_without_session",
            ErrorCode::ConnectFailed,
            "Deepgram Flux session is not open".to_string(),
        )
    })?
    else {
        return Err(diag::reject(
            SCOPE,
            "send_without_session",
            ErrorCode::ConnectFailed,
            "Deepgram Flux session is not open".to_string(),
        ));
    };
    if !owner_matches(&session.session_id, &session_id) {
        return Err(diag::reject(
            SCOPE,
            "session_owner_mismatch",
            ErrorCode::ConnectFailed,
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
        return Err(diag::reject(
            SCOPE,
            "send_without_session",
            ErrorCode::ConnectFailed,
            "Deepgram Flux session is not open".to_string(),
        ));
    }
    match asr_deepgram_live::send_binary(sink, pcm, Some(control.active.clone())).await {
        asr_deepgram_live::WriteOutcome::Sent => {
            *last_audio_at.lock().await = Instant::now();
            Ok(())
        }
        asr_deepgram_live::WriteOutcome::Skipped => Err(diag::reject(
            SCOPE,
            "send_without_session",
            ErrorCode::ConnectFailed,
            "Deepgram Flux session stopped before the audio write began".to_string(),
        )),
        asr_deepgram_live::WriteOutcome::Failed(error) => {
            let message = diag::fail_code(
                SCOPE,
                "send_audio",
                diag::websocket_code(&error),
                format!("Failed to send Deepgram Flux audio: {}", error),
            );
            control.report_error(&emitter, &session_id, || message.clone());
            Err(message)
        }
        asr_deepgram_live::WriteOutcome::TimedOut => {
            let message = diag::fail_code(
                SCOPE,
                "send_audio_timeout",
                ErrorCode::ProviderTimeout,
                "Deepgram Flux audio write timed out".to_string(),
            );
            control.report_error(&emitter, &session_id, || message.clone());
            Err(message)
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
        diag::reject(
            SCOPE,
            "finalize_without_session",
            ErrorCode::ConnectFailed,
            "Deepgram Flux session is not open".to_string(),
        )
    })?
    else {
        return Err(diag::reject(
            SCOPE,
            "finalize_without_session",
            ErrorCode::ConnectFailed,
            "Deepgram Flux session is not open".to_string(),
        ));
    };
    if !owner_matches(&session.session_id, &session_id) {
        return Err(diag::reject(
            SCOPE,
            "session_owner_mismatch",
            ErrorCode::ConnectFailed,
            "Deepgram Flux finalize does not own the active session".to_string(),
        ));
    }
    let sink = session.sink.clone();
    let control = session.control.clone();
    let emitter = session.emitter.clone();
    drop(current);
    drop(_lifecycle);
    if !control.active.load(Ordering::SeqCst) {
        return Err(diag::reject(
            SCOPE,
            "finalize_without_session",
            ErrorCode::ConnectFailed,
            "Deepgram Flux session is not open".to_string(),
        ));
    }
    let message = force_end_turn_message();
    match asr_deepgram_live::send_text(sink, message, Some(control.active.clone())).await {
        asr_deepgram_live::WriteOutcome::Sent => Ok(()),
        asr_deepgram_live::WriteOutcome::Skipped => Err(diag::reject(
            SCOPE,
            "finalize_without_session",
            ErrorCode::ConnectFailed,
            "Deepgram Flux session stopped before ForceEndTurn could be sent".to_string(),
        )),
        asr_deepgram_live::WriteOutcome::Failed(error) => {
            let message = diag::fail_code(
                SCOPE,
                "finalize",
                diag::websocket_code(&error),
                format!("Failed to send Deepgram Flux ForceEndTurn: {}", error),
            );
            control.report_error(&emitter, &session_id, || message.clone());
            Err(message)
        }
        asr_deepgram_live::WriteOutcome::TimedOut => {
            let message = diag::fail_code(
                SCOPE,
                "finalize_timeout",
                ErrorCode::ProviderTimeout,
                "Deepgram Flux ForceEndTurn write timed out".to_string(),
            );
            control.report_error(&emitter, &session_id, || message.clone());
            Err(message)
        }
    }
}

/// Close the tagged Flux stream and retire its reader and ping tasks.
#[tauri::command]
pub async fn deepgram_flux_stream_close(session_id: String) -> Result<(), String> {
    require_session_id(&session_id)?;
    match prepare_close(&session_id).await? {
        CloseAction::NoSession => Ok(()),
        CloseAction::Closing => Err(diag::reject(
            SCOPE,
            "close_in_progress",
            ErrorCode::ConnectFailed,
            "Deepgram Flux cleanup is still in progress".to_string(),
        )),
        CloseAction::Opening(cancel) => {
            cancel.request();
            Ok(())
        }
        CloseAction::Live(session) => {
            let generation = session.generation;
            let receiver = spawn_flux_cleanup(session, generation, FluxCleanupRelease::Closing);
            match receiver.await {
                Ok(Some(error)) => Err(error),
                Ok(None) => Ok(()),
                Err(_) => Err(diag::fail_code(
                    SCOPE,
                    "task_cleanup_worker",
                    ErrorCode::ConnectFailed,
                    "Deepgram Flux cleanup worker stopped unexpectedly".to_string(),
                )),
            }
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
    if let Err(error) = resolve_flux_language_hint(config) {
        return test_failure(start, error);
    }
    let ws = match connect_and_wait_ready(FLUX_WS_BASE, config, pcm_stream::SAMPLE_RATE, None).await
    {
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
    use futures_util::SinkExt;
    use std::sync::Mutex as StdMutex;

    static FLUX_TEST_LOCK: once_cell::sync::Lazy<StdMutex<()>> =
        once_cell::sync::Lazy::new(|| StdMutex::new(()));

    /// Accepts the handshake and resets the TCP connection (RST) on the test's signal.
    /// A plain drop (FIN) does not make the close fail, while RST does. The signal is
    /// sent only after the client has read the handshake response and the first Connected
    /// frame; an RST right after 101 can discard that response.
    async fn spawn_reset_socket_fixture()
    -> (String, tokio::sync::oneshot::Sender<()>, JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (reset_tx, reset_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            ws.send(tungstenite::Message::Text(r#"{"type":"Connected"}"#.into()))
                .await
                .unwrap();
            reset_rx.await.unwrap();
            ws.get_ref().set_zero_linger().unwrap();
            drop(ws);
        });
        (format!("ws://{}/v2/listen", address), reset_tx, server)
    }

    /// Accepts the handshake, sends the Connected frame, then reads until the client's
    /// Close frame or the end of the stream so a normal client close completes.
    async fn spawn_connected_fixture() -> (String, JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            ws.send(tungstenite::Message::Text(r#"{"type":"Connected"}"#.into()))
                .await
                .unwrap();
            while let Some(message) = ws.next().await {
                if let Ok(tungstenite::Message::Close(_)) = message {
                    break;
                }
            }
        });
        (format!("ws://{}/v2/listen", address), server)
    }

    fn flux_test_config() -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "deepgram_flux".to_string(),
            api_key: "fixture-key".to_string(),
            app_id: String::new(),
            extra: serde_json::json!({}),
        }
    }

    #[test]
    fn terminal_error_guard_emits_once_and_suppresses_shutdown_errors() {
        let events = Arc::new(StdMutex::new(Vec::new()));
        let captured = events.clone();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            captured.lock().unwrap().push((event.to_string(), payload));
        });
        let builds = Arc::new(StdMutex::new(0usize));
        let build = |builds: &Arc<StdMutex<usize>>| {
            let builds = builds.clone();
            move || {
                *builds.lock().unwrap() += 1;
                diag::fail_code(
                    SCOPE,
                    "reader",
                    ErrorCode::ConnectFailed,
                    "Deepgram Flux WebSocket reader failed".to_string(),
                )
            }
        };

        let control = FluxControl::new();
        control.report_error(&emitter, "session", build(&builds));
        assert_eq!(events.lock().unwrap().len(), 1);
        assert_eq!(*builds.lock().unwrap(), 1);
        {
            let events = events.lock().unwrap();
            let (event, payload) = &events[0];
            assert_eq!(event, asr_deepgram_live::DEEPGRAM_LIVE_ERROR_EVENT);
            assert_eq!(payload["sessionId"], "session");
            let message = payload["message"].as_str().unwrap();
            assert_eq!(
                crate::error_protocol::decode(message).map(|(code, _)| code),
                Some("connect_failed")
            );
        }

        control.report_error(&emitter, "session", build(&builds));
        assert_eq!(events.lock().unwrap().len(), 1);
        assert_eq!(*builds.lock().unwrap(), 1);

        let shutdown_control = FluxControl::new();
        shutdown_control.request_shutdown();
        shutdown_control.report_error(&emitter, "session", build(&builds));
        assert_eq!(events.lock().unwrap().len(), 1);
        assert_eq!(*builds.lock().unwrap(), 1);
    }

    #[tokio::test]
    async fn wait_for_connected_maps_an_in_band_error_to_connect_failed() {
        use futures_util::SinkExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            ws.send(tungstenite::Message::Text(
                r#"{"type":"Error","code":"INTERNAL_SERVER_ERROR","description":"boom"}"#.into(),
            ))
            .await
            .unwrap();
        });

        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{}/", address))
            .await
            .unwrap();
        let error = wait_for_connected(&mut ws, None).await.unwrap_err();
        assert_eq!(
            crate::error_protocol::decode(&error).map(|(code, _)| code),
            Some("connect_failed"),
            "{error}"
        );
        assert!(error.contains("boom (INTERNAL_SERVER_ERROR)"), "{error}");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn wait_for_connected_maps_a_close_to_connect_failed() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            ws.close(None).await.unwrap();
        });

        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{}/", address))
            .await
            .unwrap();
        let error = wait_for_connected(&mut ws, None).await.unwrap_err();
        assert_eq!(
            crate::error_protocol::decode(&error).map(|(code, _)| code),
            Some("connect_failed"),
            "{error}"
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn finish_probe_maps_an_in_band_error_to_connect_failed() {
        use futures_util::SinkExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let _ = ws.next().await;
            ws.send(tungstenite::Message::Text(
                r#"{"type":"Error","code":"INTERNAL_SERVER_ERROR","description":"boom"}"#.into(),
            ))
            .await
            .unwrap();
        });

        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{}/", address))
            .await
            .unwrap();
        let error = finish_probe(ws).await.unwrap_err();
        assert_eq!(
            crate::error_protocol::decode(&error).map(|(code, _)| code),
            Some("connect_failed"),
            "{error}"
        );
        assert!(error.contains("boom (INTERNAL_SERVER_ERROR)"), "{error}");
        server.await.unwrap();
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

        let error = match reserve_open("second".to_string()).await {
            Ok(_) => panic!("a cancelled opening generation must retain ownership"),
            Err(error) => error,
        };
        assert!(error.contains("already exists"), "{error}");
        clear_opening(first.generation).await;
        let second = reserve_open("second".to_string()).await.unwrap();
        assert!(matches!(
            FLUX_SESSION.lock().await.as_ref(),
            Some(FluxSlot::Opening(opening)) if opening.generation == second.generation
        ));
        clear_opening(second.generation).await;
    }

    #[tokio::test]
    async fn repeated_close_does_not_report_a_teardown_in_progress_as_success() {
        let _test_lock = FLUX_TEST_LOCK.lock().unwrap();
        *FLUX_SESSION.lock().await = Some(FluxSlot::Closing(ClosingSession {
            generation: 900,
            session_id: "closing-owner".to_string(),
            error: None,
        }));

        let error = deepgram_flux_stream_close("closing-owner".to_string())
            .await
            .unwrap_err();
        assert!(error.contains("cleanup is still in progress"), "{error}");

        *FLUX_SESSION.lock().await = None;
    }

    #[tokio::test]
    async fn close_releases_a_live_session_whose_socket_was_reset() {
        let _test_lock = FLUX_TEST_LOCK.lock().unwrap();
        *FLUX_SESSION.lock().await = None;

        let (reset_url, reset, reset_server) = spawn_reset_socket_fixture().await;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let emitter: EventEmitter = Arc::new(move |event, payload| {
            let _ = tx.send((event.to_string(), payload));
        });
        open_live_session(
            &reset_url,
            flux_test_config(),
            16000,
            "reset-owner".to_string(),
            emitter,
        )
        .await
        .unwrap();
        reset.send(()).unwrap();

        let payload = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let (event, payload) = rx.recv().await.unwrap();
                if event == asr_deepgram_live::DEEPGRAM_LIVE_ERROR_EVENT
                    && payload["sessionId"] == "reset-owner"
                {
                    return payload;
                }
            }
        })
        .await
        .expect("a reset socket reports its owner");
        let decoded = crate::error_protocol::decode(payload["message"].as_str().unwrap());
        assert!(
            decoded.is_some(),
            "the live error must be an envelope: {payload}"
        );
        assert!(
            matches!(
                FLUX_SESSION.lock().await.as_ref(),
                Some(FluxSlot::Live(session)) if session.session_id == "reset-owner"
            ),
            "the reset must leave the live owner installed"
        );

        deepgram_flux_stream_close("reset-owner".to_string())
            .await
            .unwrap();
        assert!(FLUX_SESSION.lock().await.is_none());

        let (healthy_url, healthy_server) = spawn_connected_fixture().await;
        open_live_session(
            &healthy_url,
            flux_test_config(),
            16000,
            "next-owner".to_string(),
            Arc::new(|_, _| {}),
        )
        .await
        .unwrap();
        deepgram_flux_stream_close("next-owner".to_string())
            .await
            .unwrap();
        assert!(FLUX_SESSION.lock().await.is_none());
        reset_server.await.unwrap();
        healthy_server.await.unwrap();
    }

    #[test]
    fn any_timed_out_task_keeps_background_cleanup_owned() {
        let failed = asr_deepgram_live::TaskRetirement::Failed("reader panic".to_string());
        let timed_out = asr_deepgram_live::TaskRetirement::TimedOut;

        assert!(cleanup_requires_background(
            Some(&failed),
            Some(&timed_out),
            false
        ));
        assert!(cleanup_requires_background(
            Some(&timed_out),
            Some(&failed),
            false
        ));
    }

    #[test]
    fn client_control_messages_use_only_flux_v2_operations() {
        assert_eq!(close_stream_message(), r#"{"type":"CloseStream"}"#);
        assert_eq!(force_end_turn_message(), r#"{"type":"ForceEndTurn"}"#);
    }
}
