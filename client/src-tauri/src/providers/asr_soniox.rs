// Soniox async batch ASR (stt-async-v6).
//
// Soniox has no synchronous file-transcription endpoint. One recognition run
// uploads the WAV through the Files API, creates a transcription job, polls the
// job until it is terminal, and then fetches the transcript. This module owns
// the whole short-lived lifecycle, so the registry still exposes one awaited
// `transcribe` call.
//
// Cleanup runs in a detached task, not in the caller's future, so cancelling
// file transcription after the upload response still reaches the file and, once
// the job id is known, the transcription. After cancellation or a non-terminal
// failure the task first waits for the job to finish, because Soniox rejects
// deleting a transcription that is still running. Both resources are deleted
// best-effort. If an upload or create request succeeds remotely but its response
// is lost, the client never learns the resource id and cannot delete it; cleanup
// here is not a guarantee of remote erasure.

use super::diag;
use super::types::{AsrProviderConfig, AsrResult, TestResult};
use super::wav::pcm_to_wav;
use crate::error_protocol::ErrorCode;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

const API_BASE: &str = "https://api.soniox.com/v1";
const MODEL: &str = "stt-async-v6";
const SCOPE: &str = "soniox/asr";
const TEST_SCOPE: &str = "soniox/asr-test";
/// Overall recognition budget when the caller does not supply one. The desktop
/// recorder stops waiting at 90 seconds for cloud recognition, so there is no
/// reason for the transport to keep polling past that point.
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(90);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(3);
/// Below this remaining budget the request is treated as timed out instead of
/// being sent with a timer so short that the transport reports a generic send
/// failure.
const MIN_REQUEST_BUDGET: Duration = Duration::from_millis(100);
/// How long a detached cleanup task waits for a still-running job before it
/// gives up on the terminal status and deletes what it can. It matches the
/// longest file-transcription request budget; Soniox also removes leftover
/// resources after 30 days, so this is a best-effort bound.
const CLEANUP_WAIT: Duration = Duration::from_secs(300);
const CLEANUP_POLL_INTERVAL: Duration = Duration::from_secs(2);
const POLL_INTERVAL: Duration = Duration::from_millis(500);
const MAX_POLL_RETRIES: u32 = 3;
const MAX_ERROR_CHARS: usize = 300;
const MAX_REQUEST_ID_CHARS: usize = 80;

/// `auto` must omit `language_hints`; an empty or malformed hint is treated as auto.
fn resolve_language(config: &AsrProviderConfig) -> Option<String> {
    let raw = config
        .extra
        .get("language")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("auto");
    (raw != "auto").then(|| raw.to_string())
}

fn create_body(file_id: &str, language: Option<&str>) -> Value {
    let mut body = json!({
        "model": MODEL,
        "file_id": file_id,
    });
    if let Some(language) = language {
        body["language_hints"] = json!([language]);
    }
    body
}

fn validate_resource_id(id: &str) -> Result<String, String> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err(diag::fail_code(
            SCOPE,
            "parse_id",
            ErrorCode::ConnectFailed,
            "Soniox returned an invalid resource identifier".to_string(),
        ));
    }
    Ok(id.to_string())
}

fn parse_resource_id(data: &Value) -> Result<String, String> {
    data.get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            diag::fail_code(
                SCOPE,
                "parse_id",
                ErrorCode::ConnectFailed,
                "Soniox response is missing a resource id".to_string(),
            )
        })
        .and_then(validate_resource_id)
}

fn parse_transcript(data: &Value) -> Result<String, String> {
    data.get("text")
        .and_then(Value::as_str)
        .map(|text| text.trim().to_string())
        .ok_or_else(|| {
            diag::fail_code(
                SCOPE,
                "parse_transcript",
                ErrorCode::ConnectFailed,
                "Soniox returned a transcript without a text field".to_string(),
            )
        })
}

fn error_code_for_type(error_type: &str) -> Option<ErrorCode> {
    match error_type {
        "unauthenticated" => Some(ErrorCode::ProviderBadKey),
        "permission_denied" => Some(ErrorCode::ProviderForbidden),
        "model_not_available" => Some(ErrorCode::ProviderNoModel),
        "invalid_audio_file" => Some(ErrorCode::ProviderInvalidAudio),
        "organization_balance_exhausted"
        | "organization_monthly_budget_exhausted"
        | "project_monthly_budget_exhausted" => Some(ErrorCode::ProviderInsufficientBalance),
        "limit_exceeded" => Some(ErrorCode::ProviderRateLimit),
        _ => None,
    }
}

fn error_code_for_status(status: reqwest::StatusCode) -> ErrorCode {
    // This mapper also serves status polling and result downloads, where 404 means the job or
    // file is gone, not that the model is unavailable.
    if status.as_u16() == 404 {
        return ErrorCode::ConnectFailed;
    }
    diag::code_for_status(status.as_u16()).unwrap_or(ErrorCode::ConnectFailed)
}

fn parse_error_fields(body: &str) -> (Option<String>, Option<String>, Option<String>) {
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return (None, None, None);
    };
    let error_type = value
        .get("error_type")
        .and_then(Value::as_str)
        .map(str::to_string);
    let message = value
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| value.get("error_message").and_then(Value::as_str))
        .map(str::to_string);
    let request_id = value
        .get("request_id")
        .and_then(Value::as_str)
        .map(str::to_string);
    (error_type, message, request_id)
}

fn request_id_suffix(request_id: Option<&str>) -> String {
    request_id.map_or_else(String::new, |request_id| {
        format!(
            " [x-request-id={}]",
            diag::truncate(request_id, MAX_REQUEST_ID_CHARS)
        )
    })
}

async fn http_error(scope: &str, response: reqwest::Response) -> String {
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    let (error_type, message, request_id) = parse_error_fields(&body);
    let code = error_type
        .as_deref()
        .and_then(error_code_for_type)
        .unwrap_or_else(|| error_code_for_status(status));
    let kind = error_type.as_deref().unwrap_or("http_error");
    let message = message.unwrap_or_else(|| {
        status
            .canonical_reason()
            .unwrap_or("request failed")
            .to_string()
    });
    let mut detail = format!(
        "Soniox ASR error {}: {}: {}",
        status.as_u16(),
        kind,
        diag::truncate(&message, MAX_ERROR_CHARS)
    );
    detail.push_str(&request_id_suffix(request_id.as_deref()));
    diag::fail_code(scope, "http_status", code, detail)
}

async fn read_json(scope: &str, response: reqwest::Response, stage: &str) -> Result<Value, String> {
    let body = response.text().await.map_err(|error| {
        diag::fail_code(
            scope,
            "read_body",
            diag::reqwest_code(&error),
            format!("Failed to read the Soniox response: {}", error),
        )
    })?;
    serde_json::from_str(&body).map_err(|error| {
        diag::fail_code(
            scope,
            stage,
            ErrorCode::ConnectFailed,
            format!("Soniox returned malformed JSON: {}", error),
        )
    })
}

#[derive(Debug, PartialEq, Eq)]
enum JobState {
    Pending,
    Completed,
    Failed {
        error_type: String,
        error_message: String,
        request_id: Option<String>,
    },
}

fn parse_job_state(data: &Value) -> Result<JobState, String> {
    let status = data
        .get("status")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|status| !status.is_empty())
        .ok_or_else(|| {
            diag::fail_code(
                SCOPE,
                "parse_status",
                ErrorCode::ConnectFailed,
                "Soniox transcription response is missing a status".to_string(),
            )
        })?;
    match status {
        "queued" | "processing" | "downloading" | "transcribing" => Ok(JobState::Pending),
        "completed" => Ok(JobState::Completed),
        "failed" | "error" => Ok(JobState::Failed {
            error_type: data
                .get("error_type")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string(),
            error_message: data
                .get("error_message")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            request_id: data
                .get("request_id")
                .and_then(Value::as_str)
                .map(str::to_string),
        }),
        other => Err(diag::fail_code(
            SCOPE,
            "parse_status",
            ErrorCode::ConnectFailed,
            format!(
                "Soniox returned an unexpected transcription status: {}",
                diag::truncate(other, 80)
            ),
        )),
    }
}

fn job_error(error_type: &str, error_message: &str, request_id: Option<&str>) -> String {
    let code = error_code_for_type(error_type).unwrap_or(ErrorCode::ConnectFailed);
    let message = if error_message.trim().is_empty() {
        "no error message"
    } else {
        error_message
    };
    let mut detail = format!(
        "Soniox transcription failed: {}: {}",
        error_type,
        diag::truncate(message, MAX_ERROR_CHARS)
    );
    detail.push_str(&request_id_suffix(request_id));
    diag::fail_code(SCOPE, "job_failed", code, detail)
}

fn timeout_error() -> String {
    diag::fail_code(
        SCOPE,
        "timeout",
        ErrorCode::ProviderTimeout,
        "Soniox ASR request timed out".to_string(),
    )
}

fn remaining(deadline: Instant) -> Result<Duration, String> {
    let now = Instant::now();
    if now >= deadline {
        Err(timeout_error())
    } else {
        Ok(deadline - now)
    }
}

fn request_budget(deadline: Instant) -> Result<Duration, String> {
    let remaining = remaining(deadline)?;
    if remaining < MIN_REQUEST_BUDGET {
        return Err(timeout_error());
    }
    Ok(remaining.min(REQUEST_TIMEOUT))
}

/// Uploads get the whole remaining deadline instead of the generic request cap:
/// a 300-second WAV is about 9.6 MB, which does not fit into 60 seconds on a
/// ~1 Mbit/s uplink, and the window would fail with an unrecoverable timeout.
fn upload_budget(deadline: Instant) -> Result<Duration, String> {
    let remaining = remaining(deadline)?;
    if remaining < MIN_REQUEST_BUDGET {
        return Err(timeout_error());
    }
    Ok(remaining)
}

fn is_transient_status(status: reqwest::StatusCode) -> bool {
    status.is_server_error() || status == reqwest::StatusCode::TOO_MANY_REQUESTS
}

/// Delay before retry `attempt` (1-based): `poll_interval * 2^attempt`, capped
/// by the remaining deadline. An expired deadline returns `provider_timeout`.
fn retry_delay(
    poll_interval: Duration,
    attempt: u32,
    deadline: Instant,
) -> Result<Duration, String> {
    let remaining = remaining(deadline)?;
    Ok(poll_interval.saturating_mul(1u32 << attempt).min(remaining))
}

/// Consecutive transient poll failures. A 2xx response resets the budget; the
/// fourth consecutive failure is returned to the caller instead of retried.
struct PollRetry {
    consecutive: u32,
}

impl PollRetry {
    fn new() -> Self {
        Self { consecutive: 0 }
    }

    fn reset(&mut self) {
        self.consecutive = 0;
    }

    /// Schedules the next retry. `None` means the retry budget is exhausted and
    /// the caller must return the failure it just received.
    fn next(
        &mut self,
        stage: &str,
        reason: &str,
        poll_interval: Duration,
        deadline: Instant,
    ) -> Option<Result<Duration, String>> {
        if self.consecutive >= MAX_POLL_RETRIES {
            return None;
        }
        self.consecutive += 1;
        let delay = retry_delay(poll_interval, self.consecutive, deadline);
        if delay.is_ok() {
            diag::log(
                SCOPE,
                "poll_retry",
                &format!(
                    "stage={} attempt={} reason={}",
                    stage, self.consecutive, reason
                ),
            );
        }
        Some(delay)
    }
}

fn request_failure(stage: &str, context: &str, error: reqwest::Error) -> String {
    let message = if error.is_timeout() {
        format!("{} timed out: {}", context, error)
    } else {
        format!("{}: {}", context, error)
    };
    diag::fail_code(SCOPE, stage, diag::reqwest_code(&error), message)
}

async fn upload_file(
    client: &reqwest::Client,
    base: &str,
    api_key: &str,
    wav: Vec<u8>,
    deadline: Instant,
) -> Result<String, String> {
    let part = reqwest::multipart::Part::bytes(wav)
        .file_name("audio.wav")
        .mime_str("audio/wav")
        .map_err(|error| {
            diag::fail_code(
                SCOPE,
                "build_form",
                ErrorCode::ConnectFailed,
                format!("Failed to build the audio part: {}", error),
            )
        })?;
    let form = reqwest::multipart::Form::new().part("file", part);
    let response = client
        .post(format!("{}/files", base))
        .bearer_auth(api_key)
        .multipart(form)
        .timeout(upload_budget(deadline)?)
        .send()
        .await
        .map_err(|error| request_failure("http_send", "Soniox file upload failed", error))?;
    if !response.status().is_success() {
        return Err(http_error(SCOPE, response).await);
    }
    let data = read_json(SCOPE, response, "parse_upload").await?;
    parse_resource_id(&data)
}

async fn create_transcription(
    client: &reqwest::Client,
    base: &str,
    api_key: &str,
    file_id: &str,
    language: Option<&str>,
    deadline: Instant,
) -> Result<String, String> {
    let response = client
        .post(format!("{}/transcriptions", base))
        .bearer_auth(api_key)
        .json(&create_body(file_id, language))
        .timeout(request_budget(deadline)?)
        .send()
        .await
        .map_err(|error| {
            request_failure("http_send", "Soniox transcription request failed", error)
        })?;
    if !response.status().is_success() {
        return Err(http_error(SCOPE, response).await);
    }
    let data = read_json(SCOPE, response, "parse_create").await?;
    parse_resource_id(&data)
}

/// Runs one GET with the shared poll retry policy. Returns a 2xx response;
/// transient failures are retried up to [`MAX_POLL_RETRIES`], while every other
/// failure is returned immediately.
async fn get_with_poll_retry(
    client: &reqwest::Client,
    url: &str,
    api_key: &str,
    deadline: Instant,
    poll_interval: Duration,
    retries: &mut PollRetry,
    stage: &str,
    context: &str,
) -> Result<reqwest::Response, String> {
    loop {
        let response = match client
            .get(url)
            .bearer_auth(api_key)
            .timeout(request_budget(deadline)?)
            .send()
            .await
        {
            Ok(response) => response,
            Err(error) => {
                let reason = if error.is_timeout() {
                    "timeout"
                } else {
                    "send_error"
                };
                let failure = request_failure("http_send", context, error);
                match retries.next(stage, reason, poll_interval, deadline) {
                    Some(Ok(delay)) => {
                        tokio::time::sleep(delay).await;
                        continue;
                    }
                    Some(Err(timeout)) => return Err(timeout),
                    None => return Err(failure),
                }
            }
        };
        let status = response.status();
        if status.is_success() {
            retries.reset();
            return Ok(response);
        }
        if !is_transient_status(status) {
            return Err(http_error(SCOPE, response).await);
        }
        let reason = format!("http_{}", status.as_u16());
        match retries.next(stage, &reason, poll_interval, deadline) {
            Some(Ok(delay)) => tokio::time::sleep(delay).await,
            Some(Err(timeout)) => return Err(timeout),
            None => return Err(http_error(SCOPE, response).await),
        }
    }
}

async fn wait_for_completion(
    client: &reqwest::Client,
    base: &str,
    api_key: &str,
    transcription_id: &str,
    deadline: Instant,
    poll_interval: Duration,
) -> Result<(), String> {
    let mut retries = PollRetry::new();
    let url = format!("{}/transcriptions/{}", base, transcription_id);
    loop {
        let response = get_with_poll_retry(
            client,
            &url,
            api_key,
            deadline,
            poll_interval,
            &mut retries,
            "status",
            "Soniox transcription status request failed",
        )
        .await?;
        let data = read_json(SCOPE, response, "parse_status").await?;
        match parse_job_state(&data)? {
            JobState::Pending => {
                let remaining = remaining(deadline)?;
                tokio::time::sleep(poll_interval.min(remaining)).await;
            }
            JobState::Completed => return Ok(()),
            JobState::Failed {
                error_type,
                error_message,
                request_id,
            } => {
                return Err(job_error(
                    &error_type,
                    &error_message,
                    request_id.as_deref(),
                ));
            }
        }
    }
}

async fn fetch_transcript(
    client: &reqwest::Client,
    base: &str,
    api_key: &str,
    transcription_id: &str,
    deadline: Instant,
    poll_interval: Duration,
) -> Result<String, String> {
    let mut retries = PollRetry::new();
    let url = format!("{}/transcriptions/{}/transcript", base, transcription_id);
    let response = get_with_poll_retry(
        client,
        &url,
        api_key,
        deadline,
        poll_interval,
        &mut retries,
        "transcript",
        "Soniox transcript request failed",
    )
    .await?;
    let data = read_json(SCOPE, response, "parse_transcript").await?;
    parse_transcript(&data)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CleanupMode {
    /// The job is already terminal (or never existed): delete both resources.
    DeleteNow,
    /// The job may still be running: wait for a terminal status before deleting.
    WaitForTerminal,
}

/// Owns a detached cleanup task and the latest transcription id.
///
/// Dropping this guard (for example when file transcription cancels the provider
/// future) closes the signal channel. The task then treats that as cancellation
/// and waits for the remote job to become terminal before deleting it. The task
/// owns cloned HTTP client and credentials, so it does not borrow the caller.
struct CleanupTask {
    transcription_id: Arc<Mutex<Option<String>>>,
    signal: Option<oneshot::Sender<CleanupMode>>,
    handle: tokio::task::JoinHandle<()>,
}

impl CleanupTask {
    fn set_transcription_id(&self, id: &str) {
        *self.transcription_id.lock().unwrap() = Some(id.to_string());
    }

    fn trigger(mut self, mode: CleanupMode) -> tokio::task::JoinHandle<()> {
        if let Some(signal) = self.signal.take() {
            let _ = signal.send(mode);
        }
        self.handle
    }
}

fn spawn_cleanup_task(
    client: &reqwest::Client,
    base: &str,
    api_key: &str,
    file_id: &str,
    cleanup_wait: Duration,
) -> CleanupTask {
    let transcription_id = Arc::new(Mutex::new(None));
    let shared_id = Arc::clone(&transcription_id);
    let (signal, receiver) = oneshot::channel();
    let client = client.clone();
    let base = base.to_string();
    let api_key = api_key.to_string();
    let file_id = file_id.to_string();
    let handle = tokio::spawn(async move {
        let mode = receiver.await.unwrap_or(CleanupMode::WaitForTerminal);
        let transcription_id = shared_id.lock().unwrap().clone();
        cleanup_remote(
            &client,
            &base,
            &api_key,
            transcription_id.as_deref(),
            &file_id,
            mode,
            cleanup_wait,
        )
        .await;
    });
    CleanupTask {
        transcription_id,
        signal: Some(signal),
        handle,
    }
}

async fn delete_resource(
    client: &reqwest::Client,
    url: String,
    api_key: &str,
) -> Result<reqwest::Response, reqwest::Error> {
    client
        .delete(url)
        .bearer_auth(api_key)
        .timeout(CLEANUP_TIMEOUT)
        .send()
        .await
}

fn log_cleanup_result(resource: &str, result: Result<reqwest::Response, reqwest::Error>) {
    match result {
        Ok(response)
            if response.status().is_success()
                || response.status() == reqwest::StatusCode::NOT_FOUND => {}
        Ok(response) => diag::log(
            SCOPE,
            "cleanup_failed",
            &format!("resource={} http={}", resource, response.status().as_u16()),
        ),
        Err(error) => diag::log(
            SCOPE,
            "cleanup_failed",
            &format!("resource={} error={}", resource, error),
        ),
    }
}

/// Polls a still-running job until it reaches a terminal status or the cleanup
/// budget expires. Soniox rejects deleting a transcription while it is running,
/// so an immediate delete would only log a 409 and leave the job behind.
async fn wait_for_terminal_for_cleanup(
    client: &reqwest::Client,
    base: &str,
    api_key: &str,
    transcription_id: &str,
    cleanup_wait: Duration,
) {
    let deadline = Instant::now() + cleanup_wait;
    loop {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let timeout = (deadline - now).min(REQUEST_TIMEOUT);
        let result = client
            .get(format!("{}/transcriptions/{}", base, transcription_id))
            .bearer_auth(api_key)
            .timeout(timeout)
            .send()
            .await;
        if let Ok(response) = result {
            if response.status().is_success() {
                match response.text().await {
                    Ok(body) => match serde_json::from_str::<Value>(&body) {
                        Ok(data) => match parse_job_state(&data) {
                            Ok(JobState::Completed) | Ok(JobState::Failed { .. }) => return,
                            _ => {}
                        },
                        Err(error) => diag::log(
                            SCOPE,
                            "cleanup_status_unparsed",
                            &format!("ignored parse error: {}", error),
                        ),
                    },
                    Err(error) => diag::log(
                        SCOPE,
                        "cleanup_status_unread",
                        &format!("ignored read error: {}", error),
                    ),
                }
            } else if matches!(
                response.status(),
                reqwest::StatusCode::UNAUTHORIZED
                    | reqwest::StatusCode::FORBIDDEN
                    | reqwest::StatusCode::NOT_FOUND
            ) {
                // The credentials are gone or the job no longer exists; polling
                // cannot improve the cleanup outcome.
                break;
            }
        }
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        tokio::time::sleep(CLEANUP_POLL_INTERVAL.min(deadline - now)).await;
    }
    diag::log(
        SCOPE,
        "cleanup_job_still_active",
        "cleanup continues with best-effort deletes",
    );
}

async fn cleanup_remote(
    client: &reqwest::Client,
    base: &str,
    api_key: &str,
    transcription_id: Option<&str>,
    file_id: &str,
    mode: CleanupMode,
    cleanup_wait: Duration,
) {
    if mode == CleanupMode::WaitForTerminal {
        if let Some(transcription_id) = transcription_id {
            wait_for_terminal_for_cleanup(client, base, api_key, transcription_id, cleanup_wait)
                .await;
        }
    }
    let delete_transcription = async {
        if let Some(transcription_id) = transcription_id {
            let result = delete_resource(
                client,
                format!("{}/transcriptions/{}", base, transcription_id),
                api_key,
            )
            .await;
            log_cleanup_result("transcription", result);
        }
    };
    let delete_file = async {
        let result = delete_resource(client, format!("{}/files/{}", base, file_id), api_key).await;
        log_cleanup_result("file", result);
    };
    let _ = tokio::join!(delete_transcription, delete_file);
}

pub async fn transcribe(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Option<std::time::Duration>,
) -> Result<AsrResult, String> {
    transcribe_with_base(
        API_BASE,
        audio_pcm_b64,
        sample_rate,
        config,
        hotwords,
        request_timeout,
        POLL_INTERVAL,
        CLEANUP_WAIT,
    )
    .await
}

async fn transcribe_with_base(
    base: &str,
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Option<Duration>,
    poll_interval: Duration,
    cleanup_wait: Duration,
) -> Result<AsrResult, String> {
    if !hotwords.is_empty() {
        diag::log(
            SCOPE,
            "hotwords_ignored",
            &format!("count={} reason=not_wired_up", hotwords.len()),
        );
    }
    if config.api_key.trim().is_empty() {
        return Err(diag::fail_code(
            SCOPE,
            "credentials",
            ErrorCode::ProviderBadKey,
            super::connection::missing_key_message("Soniox ASR"),
        ));
    }

    let pcm = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, audio_pcm_b64)
        .map_err(|error| {
            diag::fail_code(
                SCOPE,
                "decode_b64",
                ErrorCode::ConnectFailed,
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

    let audio_sec = pcm.len() as f64 / (sample_rate.max(1) as f64 * 2.0);
    let wav = pcm_to_wav(&pcm, sample_rate);
    let language = resolve_language(config);
    diag::log(
        SCOPE,
        "start",
        &format!(
            "model={} wav_bytes={} audio_sec={:.1} rate={} language={}",
            MODEL,
            wav.len(),
            audio_sec,
            sample_rate,
            language.as_deref().unwrap_or("auto(omitted)")
        ),
    );

    let client = super::http_client::shared_no_redirect().map_err(|error| {
        diag::fail_code(
            SCOPE,
            "client",
            ErrorCode::ConnectFailed,
            format!("Could not initialize the provider HTTP client: {}", error),
        )
    })?;
    let api_key = config.api_key.trim();
    let started = Instant::now();
    let deadline = started + request_timeout.unwrap_or(DEFAULT_TIMEOUT);

    let file_id = upload_file(client, base, api_key, wav, deadline).await?;
    let cleanup = spawn_cleanup_task(client, base, api_key, &file_id, cleanup_wait);
    let transcription_id = match create_transcription(
        client,
        base,
        api_key,
        &file_id,
        language.as_deref(),
        deadline,
    )
    .await
    {
        Ok(transcription_id) => {
            cleanup.set_transcription_id(&transcription_id);
            transcription_id
        }
        Err(error) => {
            let _ = cleanup.trigger(CleanupMode::DeleteNow);
            return Err(error);
        }
    };

    let result = async {
        wait_for_completion(
            client,
            base,
            api_key,
            &transcription_id,
            deadline,
            poll_interval,
        )
        .await?;
        fetch_transcript(
            client,
            base,
            api_key,
            &transcription_id,
            deadline,
            poll_interval,
        )
        .await
    }
    .await;
    let elapsed_ms = started.elapsed().as_millis() as u64;

    let text = match result {
        Ok(text) => {
            let _ = cleanup.trigger(CleanupMode::DeleteNow);
            text
        }
        Err(error) => {
            // The job may still be running after a timeout or a network error.
            // The detached task waits for a terminal status before deleting;
            // like the success path, it never delays the transcript or the
            // error returned to the user.
            let _ = cleanup.trigger(CleanupMode::WaitForTerminal);
            return Err(error);
        }
    };
    if text.is_empty() {
        diag::empty_result(
            SCOPE,
            &format!(
                "Response contained an empty transcript audio_sec={:.1} elapsed={}ms",
                audio_sec, elapsed_ms
            ),
        );
    } else {
        diag::ok(SCOPE, elapsed_ms, text.chars().count());
    }

    Ok(AsrResult { text, elapsed_ms })
}

pub async fn test_connection(config: &AsrProviderConfig) -> TestResult {
    test_connection_with_base(API_BASE, config).await
}

async fn test_connection_with_base(base: &str, config: &AsrProviderConfig) -> TestResult {
    let detail = format!("Model: {}", MODEL);
    if config.api_key.trim().is_empty() {
        return super::connection::missing_api_key(TEST_SCOPE, "Soniox ASR", detail);
    }

    let started = Instant::now();
    let result = probe_models(base, config).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match result {
        Ok(()) => super::connection::success_result(elapsed_ms, detail),
        Err(message) => TestResult {
            ok: false,
            message,
            elapsed_ms,
            detail,
        },
    }
}

async fn probe_models(base: &str, config: &AsrProviderConfig) -> Result<(), String> {
    let client = super::http_client::shared_no_redirect().map_err(|error| {
        diag::fail_code(
            TEST_SCOPE,
            "client",
            ErrorCode::ConnectFailed,
            format!("Could not initialize the provider HTTP client: {}", error),
        )
    })?;
    let response = client
        .get(format!("{}/models", base))
        .bearer_auth(config.api_key.trim())
        .timeout(super::connection::TEST_TIMEOUT)
        .send()
        .await
        .map_err(|error| request_failure("http_send", "Connection failed", error))?;
    if !response.status().is_success() {
        return Err(http_error(TEST_SCOPE, response).await);
    }
    let data = read_json(TEST_SCOPE, response, "parse_models").await?;
    let models = data
        .get("models")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            diag::fail_code(
                TEST_SCOPE,
                "parse_models",
                ErrorCode::ConnectFailed,
                "Soniox returned an invalid model list".to_string(),
            )
        })?;
    if !models
        .iter()
        .any(|model| model.get("id").and_then(Value::as_str) == Some(MODEL))
    {
        return Err(diag::fail_code(
            TEST_SCOPE,
            "model_missing",
            ErrorCode::ProviderNoModel,
            format!("Soniox model {} is not available for this account", MODEL),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    fn config(extra: Value) -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "soniox".to_string(),
            api_key: "soniox-test-key".to_string(),
            app_id: String::new(),
            extra,
        }
    }

    fn keyless_config() -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "soniox".to_string(),
            api_key: String::new(),
            app_id: String::new(),
            extra: json!({}),
        }
    }

    #[test]
    fn auto_language_is_omitted_and_an_explicit_hint_is_sent() {
        assert_eq!(resolve_language(&config(json!({}))), None);
        assert_eq!(
            resolve_language(&config(json!({ "language": "auto" }))),
            None
        );
        assert_eq!(resolve_language(&config(json!({ "language": "  " }))), None);
        assert_eq!(
            resolve_language(&config(json!({ "language": "uk" }))),
            Some("uk".to_string())
        );
        assert_eq!(
            create_body("file-1", Some("uk")),
            json!({
                "model": "stt-async-v6",
                "file_id": "file-1",
                "language_hints": ["uk"],
            })
        );
        assert_eq!(
            create_body("file-1", None),
            json!({ "model": "stt-async-v6", "file_id": "file-1" })
        );
    }

    #[test]
    fn transcript_parser_trims_text_and_rejects_a_missing_field() {
        assert_eq!(
            parse_transcript(&json!({ "text": "  hello  " })),
            Ok("hello".to_string())
        );
        assert_eq!(parse_transcript(&json!({ "text": "" })), Ok(String::new()));
        let error = parse_transcript(&json!({ "tokens": [] })).unwrap_err();
        assert!(error.starts_with("sayit_error:connect_failed:"));
        assert!(error.contains("without a text field"));
    }

    #[test]
    fn resource_ids_are_limited_to_single_safe_path_segments() {
        assert_eq!(
            validate_resource_id("84c32fc6-4fb5-4e7a-b656-b5ec70493753"),
            Ok("84c32fc6-4fb5-4e7a-b656-b5ec70493753".to_string())
        );
        for invalid in ["", "../files", "a/b", "a?b", "a b", "a#b"] {
            let error = validate_resource_id(invalid).unwrap_err();
            assert!(error.contains("invalid resource identifier"), "{invalid}");
        }
    }

    #[test]
    fn job_state_cover_pending_completed_and_both_terminal_error_names() {
        for pending in ["queued", "processing", "downloading", "transcribing"] {
            assert_eq!(
                parse_job_state(&json!({ "status": pending })),
                Ok(JobState::Pending),
                "{pending}"
            );
        }
        assert_eq!(
            parse_job_state(&json!({ "status": "completed" })),
            Ok(JobState::Completed)
        );
        for failed in ["failed", "error"] {
            assert_eq!(
                parse_job_state(&json!({
                    "status": failed,
                    "error_type": "invalid_audio_file",
                    "error_message": "audio is broken",
                    "request_id": "rid",
                })),
                Ok(JobState::Failed {
                    error_type: "invalid_audio_file".to_string(),
                    error_message: "audio is broken".to_string(),
                    request_id: Some("rid".to_string()),
                }),
                "{failed}"
            );
        }
    }

    #[test]
    fn job_state_rejects_missing_and_unknown_statuses() {
        let missing = parse_job_state(&json!({})).unwrap_err();
        assert!(missing.contains("missing a status"));

        let unknown = parse_job_state(&json!({ "status": "mystery" })).unwrap_err();
        assert!(unknown.contains("unexpected transcription status"));
        assert!(unknown.contains("mystery"));
    }

    /// An unknown status is a malformed response, not a classification hint: the provider
    /// status value below contains 401, "timed out" and "model not found", and the failure
    /// stays a failed connection.
    #[test]
    fn unknown_job_status_with_misleading_text_is_connect_failed() {
        let error =
            parse_job_state(&json!({ "status": "401 timed out model not found" })).unwrap_err();

        assert!(error.starts_with("sayit_error:connect_failed:"), "{error}");
        assert!(error.contains("unexpected transcription status"), "{error}");
    }

    #[test]
    fn structured_errors_map_to_the_standard_provider_codes() {
        assert_eq!(
            error_code_for_type("unauthenticated"),
            Some(ErrorCode::ProviderBadKey)
        );
        assert_eq!(
            error_code_for_type("permission_denied"),
            Some(ErrorCode::ProviderForbidden)
        );
        assert_eq!(
            error_code_for_type("model_not_available"),
            Some(ErrorCode::ProviderNoModel)
        );
        for exhausted in [
            "organization_balance_exhausted",
            "organization_monthly_budget_exhausted",
            "project_monthly_budget_exhausted",
        ] {
            assert_eq!(
                error_code_for_type(exhausted),
                Some(ErrorCode::ProviderInsufficientBalance),
                "{exhausted}"
            );
        }
        assert_eq!(
            error_code_for_type("limit_exceeded"),
            Some(ErrorCode::ProviderRateLimit)
        );
        assert_eq!(
            error_code_for_type("invalid_audio_file"),
            Some(ErrorCode::ProviderInvalidAudio)
        );
        assert_eq!(
            error_code_for_status(reqwest::StatusCode::UNAUTHORIZED),
            ErrorCode::ProviderBadKey
        );
        assert_eq!(
            error_code_for_status(reqwest::StatusCode::PAYMENT_REQUIRED),
            ErrorCode::ProviderInsufficientBalance
        );
        assert_eq!(
            error_code_for_status(reqwest::StatusCode::TOO_MANY_REQUESTS),
            ErrorCode::ProviderRateLimit
        );
        assert_eq!(
            error_code_for_status(reqwest::StatusCode::REQUEST_TIMEOUT),
            ErrorCode::ProviderTimeout
        );
        assert_eq!(
            error_code_for_status(reqwest::StatusCode::NOT_FOUND),
            ErrorCode::ConnectFailed
        );
    }

    #[test]
    fn job_error_keeps_the_safe_error_fields_and_ignores_unrelated_payload() {
        let (error_type, message, request_id) = parse_error_fields(
            r#"{"error_type":"unauthenticated","message":"Incorrect API key","request_id":"rid-1","details":{"text":"secret transcript"}}"#,
        );
        assert_eq!(error_type.as_deref(), Some("unauthenticated"));
        assert_eq!(message.as_deref(), Some("Incorrect API key"));
        assert_eq!(request_id.as_deref(), Some("rid-1"));

        let error = job_error("limit_exceeded", "quota reached", Some("rid-2"));
        assert!(error.starts_with("sayit_error:provider_rate_limit:"));
        assert!(error.contains("limit_exceeded"));
        assert!(error.contains("x-request-id=rid-2"));
    }

    #[tokio::test]
    async fn missing_api_key_is_reported_before_audio_is_decoded() {
        let error = transcribe("%%%not-base64%%%", 16000, &keyless_config(), &[], None)
            .await
            .unwrap_err();

        assert!(error.starts_with("sayit_error:provider_bad_key:"));
        assert!(error.contains("Soniox ASR is missing the API Key"));
    }

    #[tokio::test]
    async fn empty_audio_succeeds_without_contacting_the_provider() {
        let result = transcribe("", 16000, &config(json!({})), &[], None)
            .await
            .unwrap();

        assert_eq!(result.text, "");
        assert_eq!(result.elapsed_ms, 0);
    }

    #[test]
    fn upload_budget_uses_the_remaining_deadline_beyond_the_request_cap() {
        let deadline = Instant::now() + Duration::from_secs(200);
        let upload = upload_budget(deadline).unwrap();
        assert!(upload >= Duration::from_secs(199), "{upload:?}");
        assert!(upload <= Duration::from_secs(200), "{upload:?}");
        assert_eq!(request_budget(deadline).unwrap(), REQUEST_TIMEOUT);

        assert!(upload_budget(Instant::now()).is_err());
        assert!(upload_budget(Instant::now() + Duration::from_millis(50)).is_err());
    }

    #[tokio::test]
    async fn connection_probe_accepts_the_exact_async_model_only() {
        let (endpoint, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            r#"{"models":[{"id":"stt-async-v6"}]}"#.to_string(),
        );
        let result = test_connection_with_base(&endpoint, &config(json!({}))).await;
        let request = String::from_utf8_lossy(&server.join().unwrap()).to_string();

        assert!(result.ok);
        assert!(result.detail.contains(MODEL));
        assert!(
            request.starts_with("GET /response/models HTTP/1.1"),
            "{request}"
        );
        assert!(!request.to_ascii_lowercase().contains("multipart/form-data"));
        assert!(!request.contains("RIFF"));
    }

    #[tokio::test]
    async fn connection_probe_reports_a_missing_model_without_sending_audio() {
        let (endpoint, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            r#"{"models":[{"id":"stt-async-v5"}]}"#.to_string(),
        );
        let result = test_connection_with_base(&endpoint, &config(json!({}))).await;
        server.join().unwrap();

        assert!(!result.ok);
        assert!(result.message.starts_with("sayit_error:provider_no_model:"));
        assert!(result.message.contains(MODEL));
    }

    #[tokio::test]
    async fn connection_probe_rejects_a_malformed_model_list() {
        let (endpoint, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            r#"{"models":"not-a-list"}"#.to_string(),
        );
        let result = test_connection_with_base(&endpoint, &config(json!({}))).await;
        server.join().unwrap();

        assert!(!result.ok);
        assert!(result.message.contains("invalid model list"));
    }

    #[tokio::test]
    async fn connection_probe_does_not_request_the_network_for_a_missing_key() {
        let result = test_connection_with_base("http://127.0.0.1:1/v1", &keyless_config()).await;

        assert!(!result.ok);
        assert_eq!(result.elapsed_ms, 0);
        assert!(result.message.starts_with("sayit_error:provider_bad_key:"));
    }

    struct Fixture {
        base: String,
        requests: Arc<Mutex<Vec<String>>>,
        stop: Arc<AtomicBool>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl Fixture {
        fn stop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }

        fn request_texts(&self) -> Vec<String> {
            self.requests.lock().unwrap().clone()
        }

        fn has_request(&self, needle: &str) -> bool {
            self.requests
                .lock()
                .unwrap()
                .iter()
                .any(|request| request.contains(needle))
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
        }
    }

    fn spawn_soniox_server<F>(handler: F) -> Fixture
    where
        F: Fn(&str, &str) -> (u16, String) + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let captured = Arc::clone(&requests);
        let thread_stop = Arc::clone(&stop);
        let server = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !thread_stop.load(Ordering::SeqCst) && Instant::now() < deadline {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream.set_nonblocking(false).unwrap();
                        stream
                            .set_write_timeout(Some(Duration::from_secs(5)))
                            .unwrap();
                        let request =
                            super::super::http_client::test_support::read_request(&mut stream)
                                .unwrap_or_default();
                        let request_text = String::from_utf8_lossy(&request).to_string();
                        let first_line = request_text.lines().next().unwrap_or("");
                        let mut parts = first_line.split_whitespace();
                        let method = parts.next().unwrap_or("");
                        let path = parts.next().unwrap_or("");
                        let (status, body) = handler(method, path);
                        captured.lock().unwrap().push(request_text);
                        if status == 0 {
                            continue;
                        }
                        let response = format!(
                            "HTTP/1.1 {} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            status,
                            body.len(),
                            body
                        );
                        if stream.write_all(response.as_bytes()).is_err() {
                            continue;
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => return,
                }
            }
        });
        Fixture {
            base: format!("http://{}/v1", address),
            requests,
            stop,
            handle: Some(server),
        }
    }

    async fn wait_for_request(fixture: &Fixture, needle: &str, timeout: Duration) {
        let started = Instant::now();
        while started.elapsed() < timeout {
            if fixture.has_request(needle) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("missing request containing {needle}");
    }

    fn happy_response(method: &str, path: &str, polls: &Mutex<u32>) -> (u16, String) {
        match (method, path) {
            ("POST", "/v1/files") => (201, r#"{"id":"file-1"}"#.to_string()),
            ("POST", "/v1/transcriptions") => {
                (201, r#"{"id":"tr-1","status":"queued"}"#.to_string())
            }
            ("GET", "/v1/transcriptions/tr-1") => {
                let mut polls = polls.lock().unwrap();
                *polls += 1;
                if *polls == 1 {
                    (200, r#"{"id":"tr-1","status":"processing"}"#.to_string())
                } else {
                    (200, r#"{"id":"tr-1","status":"completed"}"#.to_string())
                }
            }
            ("GET", "/v1/transcriptions/tr-1/transcript") => (
                200,
                r#"{"id":"tr-1","text":"  hello soniox  ","tokens":[]}"#.to_string(),
            ),
            _ => (
                404,
                r#"{"error_type":"invalid_request","message":"unknown fixture path"}"#.to_string(),
            ),
        }
    }

    fn happy_fixture(delete_status: u16) -> Fixture {
        let polls = Arc::new(Mutex::new(0));
        spawn_soniox_server(move |method, path| {
            if method == "DELETE" {
                return (delete_status, String::new());
            }
            happy_response(method, path, &polls)
        })
    }

    #[tokio::test]
    async fn full_pipeline_uploads_polls_fetches_and_cleans_up_without_dictionary_terms() {
        let mut fixture = happy_fixture(204);
        let audio =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, vec![1, 2, 3, 4]);

        let result = transcribe_with_base(
            &fixture.base,
            &audio,
            16000,
            &config(json!({ "language": "uk" })),
            &["Alpha".to_string(), "Beta".to_string()],
            Some(Duration::from_secs(5)),
            Duration::from_millis(1),
            Duration::from_millis(50),
        )
        .await
        .unwrap();
        wait_for_request(
            &fixture,
            "DELETE /v1/transcriptions/tr-1 HTTP/1.1",
            Duration::from_secs(2),
        )
        .await;
        wait_for_request(
            &fixture,
            "DELETE /v1/files/file-1 HTTP/1.1",
            Duration::from_secs(2),
        )
        .await;
        fixture.stop();

        assert_eq!(result.text, "hello soniox");
        let requests = fixture.request_texts();
        assert_eq!(requests.len(), 7);

        let upload = &requests[0];
        let create = &requests[1];
        assert!(upload.starts_with("POST /v1/files HTTP/1.1"));
        assert!(
            upload
                .to_ascii_lowercase()
                .contains("authorization: bearer soniox-test-key")
        );
        assert!(upload.contains("filename=\"audio.wav\""));
        assert!(upload.contains("Content-Type: audio/wav"));
        assert!(upload.as_bytes().windows(4).any(|part| part == b"RIFF"));

        assert!(create.starts_with("POST /v1/transcriptions HTTP/1.1"));
        assert!(create.contains(&format!("\"model\":\"{}\"", MODEL)));
        assert!(create.contains("\"file_id\":\"file-1\""));
        assert!(create.contains("\"language_hints\":[\"uk\"]"));
        assert!(!create.contains("\"context\""));

        let positions = |needle: &str| {
            requests
                .iter()
                .position(|request| request.contains(needle))
                .unwrap_or_else(|| panic!("missing request containing {needle}"))
        };
        let first_status = positions("GET /v1/transcriptions/tr-1 HTTP/1.1");
        let transcript = positions("GET /v1/transcriptions/tr-1/transcript HTTP/1.1");
        assert!(first_status < transcript);
        assert!(positions("DELETE /v1/transcriptions/tr-1 HTTP/1.1") > transcript);
        assert!(positions("DELETE /v1/files/file-1 HTTP/1.1") > transcript);
    }

    #[tokio::test]
    async fn create_failure_deletes_the_uploaded_file_only() {
        let mut fixture = spawn_soniox_server(|method, path| {
            match (method, path) {
            ("POST", "/v1/files") => (201, r#"{"id":"file-1"}"#.to_string()),
            ("POST", "/v1/transcriptions") => (
                402,
                r#"{"error_type":"organization_balance_exhausted","message":"No balance left","request_id":"rid-402"}"#
                    .to_string(),
            ),
            ("DELETE", "/v1/files/file-1") => (204, String::new()),
            _ => (
                404,
                r#"{"error_type":"invalid_request","message":"unknown fixture path"}"#.to_string(),
            ),
        }
        });
        let audio =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, vec![1, 2, 3, 4]);

        let error = transcribe_with_base(
            &fixture.base,
            &audio,
            16000,
            &config(json!({})),
            &[],
            None,
            Duration::from_millis(1),
            Duration::from_millis(10),
        )
        .await
        .unwrap_err();
        wait_for_request(
            &fixture,
            "DELETE /v1/files/file-1 HTTP/1.1",
            Duration::from_secs(2),
        )
        .await;
        fixture.stop();

        assert!(
            error.starts_with("sayit_error:provider_insufficient_balance:"),
            "{error}"
        );
        let requests = fixture.request_texts();
        assert_eq!(requests.len(), 3);
        assert!(
            requests
                .iter()
                .any(|request| request.starts_with("DELETE /v1/files/file-1 HTTP/1.1"))
        );
        assert!(
            !requests
                .iter()
                .any(|request| request.starts_with("DELETE /v1/transcriptions/"))
        );
    }

    #[tokio::test]
    async fn failed_job_maps_to_invalid_audio_and_cleans_both_resources_later() {
        let mut fixture = spawn_soniox_server(|method, path| {
            match (method, path) {
            ("POST", "/v1/files") => (201, r#"{"id":"file-1"}"#.to_string()),
            ("POST", "/v1/transcriptions") => (
                201,
                r#"{"id":"tr-1","status":"queued"}"#.to_string(),
            ),
            ("GET", "/v1/transcriptions/tr-1") => (
                200,
                r#"{"id":"tr-1","status":"failed","error_type":"invalid_audio_file","error_message":"broken audio","request_id":"rid-job"}"#
                    .to_string(),
            ),
            ("DELETE", "/v1/transcriptions/tr-1") => (204, String::new()),
            ("DELETE", "/v1/files/file-1") => (204, String::new()),
            _ => (
                404,
                r#"{"error_type":"invalid_request","message":"unknown fixture path"}"#.to_string(),
            ),
        }
        });
        let audio =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, vec![1, 2, 3, 4]);

        let error = transcribe_with_base(
            &fixture.base,
            &audio,
            16000,
            &config(json!({})),
            &[],
            Some(Duration::from_secs(5)),
            Duration::from_millis(1),
            Duration::from_millis(50),
        )
        .await
        .unwrap_err();

        assert!(
            error.starts_with("sayit_error:provider_invalid_audio:"),
            "{error}"
        );
        wait_for_request(
            &fixture,
            "DELETE /v1/transcriptions/tr-1 HTTP/1.1",
            Duration::from_secs(2),
        )
        .await;
        wait_for_request(
            &fixture,
            "DELETE /v1/files/file-1 HTTP/1.1",
            Duration::from_secs(2),
        )
        .await;
        fixture.stop();
    }

    #[tokio::test]
    async fn timeout_returns_provider_timeout_and_cleanup_waits_for_terminal_state() {
        let mut fixture = spawn_soniox_server(|method, path| match (method, path) {
            ("POST", "/v1/files") => (201, r#"{"id":"file-1"}"#.to_string()),
            ("POST", "/v1/transcriptions") => {
                (201, r#"{"id":"tr-1","status":"queued"}"#.to_string())
            }
            ("GET", "/v1/transcriptions/tr-1") => {
                (200, r#"{"id":"tr-1","status":"processing"}"#.to_string())
            }
            ("DELETE", "/v1/transcriptions/tr-1") => (204, String::new()),
            ("DELETE", "/v1/files/file-1") => (204, String::new()),
            _ => (
                404,
                r#"{"error_type":"invalid_request","message":"unknown fixture path"}"#.to_string(),
            ),
        });
        let audio =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, vec![1, 2, 3, 4]);

        let error = transcribe_with_base(
            &fixture.base,
            &audio,
            16000,
            &config(json!({})),
            &[],
            Some(Duration::from_millis(500)),
            Duration::from_millis(1),
            Duration::from_millis(30),
        )
        .await
        .unwrap_err();

        assert!(
            error.starts_with("sayit_error:provider_timeout:"),
            "{error}"
        );
        wait_for_request(
            &fixture,
            "DELETE /v1/transcriptions/tr-1 HTTP/1.1",
            Duration::from_secs(2),
        )
        .await;
        wait_for_request(
            &fixture,
            "DELETE /v1/files/file-1 HTTP/1.1",
            Duration::from_secs(2),
        )
        .await;
        fixture.stop();
    }

    #[tokio::test]
    async fn cancelling_the_parent_future_still_cleans_up_remote_resources() {
        let mut fixture = spawn_soniox_server(|method, path| match (method, path) {
            ("POST", "/v1/files") => (201, r#"{"id":"file-1"}"#.to_string()),
            ("POST", "/v1/transcriptions") => {
                (201, r#"{"id":"tr-1","status":"queued"}"#.to_string())
            }
            ("GET", "/v1/transcriptions/tr-1") => {
                (200, r#"{"id":"tr-1","status":"processing"}"#.to_string())
            }
            ("DELETE", "/v1/transcriptions/tr-1") => (204, String::new()),
            ("DELETE", "/v1/files/file-1") => (204, String::new()),
            _ => (
                404,
                r#"{"error_type":"invalid_request","message":"unknown fixture path"}"#.to_string(),
            ),
        });
        let audio =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, vec![1, 2, 3, 4]);
        let config = config(json!({}));
        let mut future = Box::pin(transcribe_with_base(
            &fixture.base,
            &audio,
            16000,
            &config,
            &[],
            Some(Duration::from_secs(5)),
            Duration::from_millis(1),
            Duration::from_millis(50),
        ));

        tokio::select! {
            _ = wait_for_request(
                &fixture,
                "GET /v1/transcriptions/tr-1 HTTP/1.1",
                Duration::from_secs(2),
            ) => {}
            _ = future.as_mut() => panic!("future completed before cancellation"),
        }
        drop(future);

        wait_for_request(
            &fixture,
            "DELETE /v1/transcriptions/tr-1 HTTP/1.1",
            Duration::from_secs(2),
        )
        .await;
        wait_for_request(
            &fixture,
            "DELETE /v1/files/file-1 HTTP/1.1",
            Duration::from_secs(2),
        )
        .await;
        fixture.stop();
    }

    #[tokio::test]
    async fn cleanup_failure_does_not_replace_a_successful_transcript() {
        let mut fixture = happy_fixture(500);
        let audio =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, vec![1, 2, 3, 4]);

        let result = transcribe_with_base(
            &fixture.base,
            &audio,
            16000,
            &config(json!({})),
            &[],
            Some(Duration::from_secs(5)),
            Duration::from_millis(1),
            Duration::from_millis(50),
        )
        .await
        .unwrap();
        wait_for_request(
            &fixture,
            "DELETE /v1/transcriptions/tr-1 HTTP/1.1",
            Duration::from_secs(2),
        )
        .await;
        wait_for_request(
            &fixture,
            "DELETE /v1/files/file-1 HTTP/1.1",
            Duration::from_secs(2),
        )
        .await;
        fixture.stop();

        assert_eq!(result.text, "hello soniox");
        let requests = fixture.request_texts();
        assert!(
            requests
                .iter()
                .any(|request| request.starts_with("DELETE /v1/transcriptions/tr-1 HTTP/1.1"))
        );
        assert!(
            requests
                .iter()
                .any(|request| request.starts_with("DELETE /v1/files/file-1 HTTP/1.1"))
        );
    }

    #[tokio::test]
    async fn successful_transcript_does_not_wait_for_cleanup() {
        let mut fixture = spawn_soniox_server(|method, path| match (method, path) {
            ("POST", "/v1/files") => (201, r#"{"id":"file-1"}"#.to_string()),
            ("POST", "/v1/transcriptions") => {
                (201, r#"{"id":"tr-1","status":"queued"}"#.to_string())
            }
            ("GET", "/v1/transcriptions/tr-1") => {
                (200, r#"{"id":"tr-1","status":"completed"}"#.to_string())
            }
            ("GET", "/v1/transcriptions/tr-1/transcript") => (
                200,
                r#"{"id":"tr-1","text":"  hello soniox  "}"#.to_string(),
            ),
            ("DELETE", _) => {
                std::thread::sleep(Duration::from_secs(2));
                (204, String::new())
            }
            _ => (
                404,
                r#"{"error_type":"invalid_request","message":"unknown fixture path"}"#.to_string(),
            ),
        });
        let audio =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, vec![1, 2, 3, 4]);

        let started = Instant::now();
        let result = transcribe_with_base(
            &fixture.base,
            &audio,
            16000,
            &config(json!({})),
            &[],
            Some(Duration::from_secs(5)),
            Duration::from_millis(1),
            Duration::from_millis(50),
        )
        .await
        .unwrap();
        let elapsed = started.elapsed();

        assert_eq!(result.text, "hello soniox");
        assert!(
            elapsed < Duration::from_secs(1),
            "transcribe waited for cleanup: {elapsed:?}"
        );

        wait_for_request(
            &fixture,
            "DELETE /v1/transcriptions/tr-1 HTTP/1.1",
            Duration::from_secs(8),
        )
        .await;
        wait_for_request(
            &fixture,
            "DELETE /v1/files/file-1 HTTP/1.1",
            Duration::from_secs(8),
        )
        .await;
        fixture.stop();
    }

    type Fault = (u16, &'static str);

    fn soniox_test_audio() -> String {
        base64::Engine::encode(&base64::engine::general_purpose::STANDARD, vec![1, 2, 3, 4])
    }

    const SONIOX_TRANSCRIPT_BODY: &str = r#"{"id":"tr-1","text":"  hello soniox  "}"#;

    fn poll_fault_fixture(status_fault: Option<Fault>, transcript_fault: Option<Fault>) -> Fixture {
        let status_polls = Arc::new(Mutex::new(0u32));
        let transcript_polls = Arc::new(Mutex::new(0u32));
        spawn_soniox_server(move |method, path| {
            if method == "DELETE" {
                return (204, String::new());
            }
            match (method, path) {
                ("POST", "/v1/files") => (201, r#"{"id":"file-1"}"#.to_string()),
                ("POST", "/v1/transcriptions") => {
                    (201, r#"{"id":"tr-1","status":"queued"}"#.to_string())
                }
                ("GET", "/v1/transcriptions/tr-1") => {
                    let mut polls = status_polls.lock().unwrap();
                    *polls += 1;
                    if *polls == 1 {
                        status_fault.map_or_else(
                            || (200, r#"{"id":"tr-1","status":"completed"}"#.to_string()),
                            |(status, body)| (status, body.to_string()),
                        )
                    } else {
                        (200, r#"{"id":"tr-1","status":"completed"}"#.to_string())
                    }
                }
                ("GET", "/v1/transcriptions/tr-1/transcript") => {
                    let mut polls = transcript_polls.lock().unwrap();
                    *polls += 1;
                    if *polls == 1 {
                        transcript_fault.map_or_else(
                            || (200, SONIOX_TRANSCRIPT_BODY.to_string()),
                            |(status, body)| (status, body.to_string()),
                        )
                    } else {
                        (200, SONIOX_TRANSCRIPT_BODY.to_string())
                    }
                }
                _ => (
                    404,
                    r#"{"error_type":"invalid_request","message":"unknown fixture path"}"#
                        .to_string(),
                ),
            }
        })
    }

    async fn assert_poll_fault_is_retried(
        status_fault: Option<Fault>,
        transcript_fault: Option<Fault>,
    ) {
        let mut fixture = poll_fault_fixture(status_fault, transcript_fault);
        let audio = soniox_test_audio();

        let result = transcribe_with_base(
            &fixture.base,
            &audio,
            16000,
            &config(json!({})),
            &[],
            Some(Duration::from_secs(5)),
            Duration::from_millis(1),
            Duration::from_millis(50),
        )
        .await
        .unwrap();
        wait_for_request(
            &fixture,
            "DELETE /v1/transcriptions/tr-1 HTTP/1.1",
            Duration::from_secs(2),
        )
        .await;
        wait_for_request(
            &fixture,
            "DELETE /v1/files/file-1 HTTP/1.1",
            Duration::from_secs(2),
        )
        .await;
        fixture.stop();

        assert_eq!(result.text, "hello soniox");
        let requests = fixture.request_texts();
        assert_eq!(
            requests
                .iter()
                .filter(|request| request.starts_with("POST /v1/files HTTP/1.1"))
                .count(),
            1
        );
        assert_eq!(
            requests
                .iter()
                .filter(|request| request.starts_with("POST /v1/transcriptions HTTP/1.1"))
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn status_502_is_retried_before_the_job_completes() {
        assert_poll_fault_is_retried(Some((502, r#"{"message":"bad gateway"}"#)), None).await;
    }

    #[tokio::test]
    async fn status_connection_drop_is_retried_before_the_job_completes() {
        assert_poll_fault_is_retried(Some((0, "")), None).await;
    }

    #[tokio::test]
    async fn status_429_is_retried_before_the_job_completes() {
        assert_poll_fault_is_retried(
            Some((
                429,
                r#"{"error_type":"limit_exceeded","message":"quota exceeded"}"#,
            )),
            None,
        )
        .await;
    }

    #[tokio::test]
    async fn transcript_503_is_retried_after_completed_status() {
        assert_poll_fault_is_retried(None, Some((503, r#"{"message":"service unavailable"}"#)))
            .await;
    }

    #[tokio::test]
    async fn status_502_fails_after_four_consecutive_polls() {
        let mut fixture = spawn_soniox_server(|method, path| match (method, path) {
            ("POST", "/v1/files") => (201, r#"{"id":"file-1"}"#.to_string()),
            ("POST", "/v1/transcriptions") => {
                (201, r#"{"id":"tr-1","status":"queued"}"#.to_string())
            }
            ("GET", "/v1/transcriptions/tr-1") => (502, r#"{"message":"bad gateway"}"#.to_string()),
            _ => (
                404,
                r#"{"error_type":"invalid_request","message":"unknown fixture path"}"#.to_string(),
            ),
        });
        let audio =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, vec![1, 2, 3, 4]);

        let started = Instant::now();
        let error = transcribe_with_base(
            &fixture.base,
            &audio,
            16000,
            &config(json!({})),
            &[],
            Some(Duration::from_secs(5)),
            Duration::from_millis(1),
            Duration::from_millis(50),
        )
        .await
        .unwrap_err();
        let elapsed = started.elapsed();
        let requests = fixture.request_texts();
        let status_polls = requests
            .iter()
            .filter(|request| request.starts_with("GET /v1/transcriptions/tr-1 HTTP/1.1"))
            .count();

        assert!(error.starts_with("sayit_error:connect_failed:"), "{error}");
        assert_eq!(status_polls, 4);
        assert!(elapsed < Duration::from_secs(2), "{elapsed:?}");

        fixture.stop();
    }

    #[tokio::test]
    async fn status_401_fails_without_a_retry() {
        let mut fixture = spawn_soniox_server(|method, path| match (method, path) {
            ("POST", "/v1/files") => (201, r#"{"id":"file-1"}"#.to_string()),
            ("POST", "/v1/transcriptions") => {
                (201, r#"{"id":"tr-1","status":"queued"}"#.to_string())
            }
            ("GET", "/v1/transcriptions/tr-1") => (
                401,
                r#"{"error_type":"unauthenticated","message":"Incorrect API key"}"#.to_string(),
            ),
            _ => (
                404,
                r#"{"error_type":"invalid_request","message":"unknown fixture path"}"#.to_string(),
            ),
        });
        let audio =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, vec![1, 2, 3, 4]);

        let error = transcribe_with_base(
            &fixture.base,
            &audio,
            16000,
            &config(json!({})),
            &[],
            Some(Duration::from_secs(5)),
            Duration::from_millis(1),
            Duration::from_millis(50),
        )
        .await
        .unwrap_err();
        let requests = fixture.request_texts();
        let status_polls = requests
            .iter()
            .filter(|request| request.starts_with("GET /v1/transcriptions/tr-1 HTTP/1.1"))
            .count();

        assert!(
            error.starts_with("sayit_error:provider_bad_key:"),
            "{error}"
        );
        assert_eq!(status_polls, 1);

        fixture.stop();
    }
}
