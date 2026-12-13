use crate::error_protocol::ErrorCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};

fn log_dir() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("com.sayit.app")
        .join("logs")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewRequest {
    #[serde(rename = "issueOccurrence")]
    issue_occurrence: String,
}

#[derive(Serialize)]
struct DiagnosticsPreview {
    #[serde(rename = "generatedAt")]
    generated_at: String,
    #[serde(rename = "retentionDays")]
    retention_days: i32,
    #[serde(rename = "filesScanned")]
    files_scanned: usize,
    #[serde(rename = "totalRawEvents")]
    total_raw_events: usize,
    #[serde(rename = "totalTimelineEntries")]
    total_timeline_entries: usize,
    #[serde(rename = "issueWindowLabel")]
    issue_window_label: String,
    #[serde(rename = "rangeStart", skip_serializing_if = "Option::is_none")]
    range_start: Option<String>,
    #[serde(rename = "rangeEnd", skip_serializing_if = "Option::is_none")]
    range_end: Option<String>,
    #[serde(rename = "systemInfo")]
    system_info: SystemInfo,
    summary: Summary,
    timeline: Vec<TimelineEntry>,
}

#[derive(Serialize)]
struct SystemInfo {
    platform: String,
    #[serde(rename = "appVersion")]
    app_version: String,
    #[serde(rename = "webviewVersion")]
    webview_version: String,
}

#[derive(Serialize)]
struct Summary {
    errors: usize,
    warnings: usize,
    modules: Vec<ModuleCount>,
    #[serde(rename = "lastError", skip_serializing_if = "Option::is_none")]
    last_error: Option<TimelineEntry>,
}

#[derive(Serialize, Clone)]
struct ModuleCount {
    module: String,
    count: usize,
}

#[derive(Serialize, Clone)]
struct TimelineEntry {
    ts: String,
    level: String,
    module: String,
    title: String,
    detail: Option<String>,
    #[serde(rename = "traceId")]
    trace_id: Option<String>,
}

fn parse_log_line(line: &str) -> Option<TimelineEntry> {
    let line = line.trim();
    if !line.starts_with('[') {
        return None;
    }
    let ts_end = line.find(']')?;
    let ts = line[1..ts_end].trim_start_matches('[').trim();
    if ts.is_empty() || !ts.as_bytes()[0].is_ascii_digit() {
        return None;
    }
    let rest = line[ts_end + 1..].trim_start();
    if !rest.starts_with('[') {
        return None;
    }
    let level_end = rest.find(']')?;
    let level = rest[1..level_end].trim().to_lowercase();
    let rest = rest[level_end + 1..].trim_start();
    let (module, title) = if rest.starts_with('[') {
        let end = rest.find(']')?;
        (
            rest[1..end].trim().to_string(),
            rest[end + 1..].trim().to_string(),
        )
    } else {
        ("unknown".to_string(), rest.to_string())
    };
    Some(TimelineEntry {
        ts: ts.to_string(),
        level,
        module,
        title,
        detail: None,
        trace_id: None,
    })
}

fn issue_window_label(occurrence: &str) -> &'static str {
    match occurrence {
        "just_now" => "Just now",
        "within_1h" => "Within 1 hour",
        "today" => "Today",
        "yesterday" => "Yesterday",
        "older" => "Earlier",
        _ => "Unknown",
    }
}

fn occurrence_cutoff(occurrence: &str) -> Option<chrono::DateTime<chrono::Local>> {
    let now = chrono::Local::now();
    match occurrence {
        "just_now" => Some(now - chrono::Duration::minutes(10)),
        "within_1h" => Some(now - chrono::Duration::hours(1)),
        "today" => now
            .date_naive()
            .and_hms_opt(0, 0, 0)
            .and_then(|v| v.and_local_timezone(chrono::Local).earliest()),
        "yesterday" => (now.date_naive() - chrono::Duration::days(1))
            .and_hms_opt(0, 0, 0)
            .and_then(|v| v.and_local_timezone(chrono::Local).earliest()),
        _ => None,
    }
}

fn filter_entries_by_occurrence(entries: &[TimelineEntry], occurrence: &str) -> Vec<TimelineEntry> {
    let Some(cutoff) = occurrence_cutoff(occurrence) else {
        return entries.to_vec();
    };
    entries
        .iter()
        .filter(|entry| {
            parse_timestamp_candidates(&entry.ts)
                .is_some_and(|candidates| candidates.any_at_or_after(cutoff))
        })
        .cloned()
        .collect()
}

fn read_and_parse_logs() -> (Vec<TimelineEntry>, usize) {
    let mut entries = Vec::new();
    let mut files_scanned = 0;
    for filename in ["sayit.log", "sayit.1.log", "sayit.2.log", "sayit.3.log"] {
        let path = log_dir().join(filename);
        if !path.exists() {
            continue;
        }
        files_scanned += 1;
        if let Ok(content) = std::fs::read_to_string(path) {
            entries.extend(content.lines().filter_map(parse_log_line));
        }
    }
    entries.sort_by(|a, b| a.ts.cmp(&b.ts));
    (entries, files_scanned)
}

#[tauri::command]
pub fn get_diagnostics_preview(data: Value) -> Result<Value, String> {
    let req: PreviewRequest = serde_json::from_value(data).map_err(|e| e.to_string())?;
    let (all_entries, files_scanned) = read_and_parse_logs();
    let entries = filter_entries_by_occurrence(&all_entries, &req.issue_occurrence);
    let errors = entries.iter().filter(|e| e.level == "error").count();
    let warnings = entries
        .iter()
        .filter(|e| e.level == "warn" || e.level == "warning")
        .count();
    let mut module_map = std::collections::HashMap::new();
    for entry in &entries {
        *module_map.entry(entry.module.clone()).or_insert(0usize) += 1;
    }
    let mut modules: Vec<ModuleCount> = module_map
        .into_iter()
        .map(|(module, count)| ModuleCount { module, count })
        .collect();
    modules.sort_by(|a, b| b.count.cmp(&a.count));
    let last_error = entries.iter().rev().find(|e| e.level == "error").cloned();
    let timeline = entries
        .iter()
        .rev()
        .take(200)
        .rev()
        .cloned()
        .collect::<Vec<_>>();
    let preview = DiagnosticsPreview {
        generated_at: chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        retention_days: 7,
        files_scanned,
        total_raw_events: all_entries.len(),
        total_timeline_entries: timeline.len(),
        issue_window_label: issue_window_label(&req.issue_occurrence).to_string(),
        range_start: entries.first().map(|e| e.ts.clone()),
        range_end: entries.last().map(|e| e.ts.clone()),
        system_info: SystemInfo {
            platform: std::env::consts::OS.to_string(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            webview_version: "WebView2".to_string(),
        },
        summary: Summary {
            errors,
            warnings,
            modules,
            last_error,
        },
        timeline,
    };
    serde_json::to_value(preview).map_err(|e| e.to_string())
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct PublicBundleRequest {
    #[serde(rename = "issueOccurrence")]
    issue_occurrence: String,
    environment: PublicEnvironmentInput,
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct PublicEnvironmentInput {
    #[serde(rename = "workMode")]
    work_mode: String,
    #[serde(rename = "speechInputLanguage")]
    speech_input_language: String,
    #[serde(rename = "aiEnabled")]
    ai_enabled: bool,
    #[serde(rename = "asrProvider")]
    asr_provider: String,
    #[serde(rename = "aiProvider")]
    ai_provider: String,
    #[serde(rename = "localAccelerator")]
    local_accelerator: String,
}

#[derive(Serialize)]
struct PublicEnvironment {
    #[serde(rename = "workMode")]
    work_mode: &'static str,
    #[serde(rename = "speechInputLanguage")]
    speech_input_language: &'static str,
    #[serde(rename = "aiEnabled")]
    ai_enabled: bool,
    #[serde(rename = "asrProvider")]
    asr_provider: &'static str,
    #[serde(rename = "aiProvider")]
    ai_provider: &'static str,
    #[serde(rename = "localAccelerator")]
    local_accelerator: &'static str,
}

#[derive(Serialize)]
struct PublicEvent {
    #[serde(rename = "ageMinutes")]
    age_minutes: u64,
    severity: &'static str,
    category: &'static str,
    #[serde(rename = "eventKind")]
    event_kind: &'static str,
    #[serde(rename = "errorCode", skip_serializing_if = "Option::is_none")]
    error_code: Option<&'static str>,
}

const MAX_LOG_BYTES: usize = 512 * 1024;
const MAX_LINE_BYTES: usize = 4096;
const MAX_LINES: usize = 10_000;
const MAX_EVENTS: usize = 500;
const MAX_ARCHIVE_BYTES: usize = 512 * 1024;

/// Counts what the report shows apart: `errorCount` covers only the frontend log events the
/// user could have seen at error severity, while a provider failure line is a diagnostic
/// duplicate of the same failure and gets its own `providerFailureCount`.
fn public_event_counts(events: &[PublicEvent]) -> (usize, usize) {
    let errors = events
        .iter()
        .filter(|event| event.severity == "error" && event.event_kind == "log_event")
        .count();
    let provider_failures = events
        .iter()
        .filter(|event| event.event_kind == "provider_failure")
        .count();
    (errors, provider_failures)
}

fn normalize_enum(value: &str, allowed: &[&'static str]) -> &'static str {
    allowed
        .iter()
        .copied()
        .find(|candidate| *candidate == value)
        .unwrap_or("unknown")
}

fn normalize_language(value: &str) -> &'static str {
    [
        "auto", "en", "zh", "zh-CN", "ja", "ko", "ru", "uk", "de", "fr", "es", "pt", "it",
    ]
    .iter()
    .copied()
    .find(|v| *v == value)
    .unwrap_or("unknown")
}

fn normalize_occurrence(value: &str) -> &'static str {
    match value {
        "just_now" => "just_now",
        "within_1h" => "within_1h",
        "today" => "today",
        "yesterday" => "yesterday",
        "older" => "older",
        "not_sure" => "not_sure",
        _ => "not_sure",
    }
}

fn normalize_environment(input: &PublicEnvironmentInput) -> PublicEnvironment {
    PublicEnvironment {
        work_mode: normalize_enum(&input.work_mode, &["local", "server", "cloud_api"]),
        speech_input_language: normalize_language(&input.speech_input_language),
        ai_enabled: input.ai_enabled,
        asr_provider: normalize_enum(&input.asr_provider, &["local", "server", "cloud"]),
        ai_provider: normalize_enum(&input.ai_provider, &["none", "server", "cloud"]),
        local_accelerator: normalize_enum(
            &input.local_accelerator,
            &["cpu", "cuda", "vulkan", "auto"],
        ),
    }
}

/// Instants an offset-less local timestamp can denote. During the repeated hour
/// when daylight saving time ends the same local time exists twice, so a
/// caller that filters by time must consider both occurrences.
#[derive(Clone, Copy)]
struct TimestampCandidates {
    first: chrono::DateTime<chrono::Local>,
    second: Option<chrono::DateTime<chrono::Local>>,
}

impl TimestampCandidates {
    /// Whether at least one occurrence is at or after `cutoff`. Comparing the
    /// first occurrence alone would still drop entries from the second
    /// occurrence of a repeated hour.
    fn any_at_or_after(self, cutoff: chrono::DateTime<chrono::Local>) -> bool {
        self.first >= cutoff || self.second.is_some_and(|second| second >= cutoff)
    }

    /// The occurrence closest to `now`, so an event from the second occurrence
    /// is not reported an hour older than it is.
    fn closest_to(self, now: chrono::DateTime<chrono::Local>) -> chrono::DateTime<chrono::Local> {
        match self.second {
            Some(second)
                if now.signed_duration_since(second).num_seconds().abs()
                    < now.signed_duration_since(self.first).num_seconds().abs() =>
            {
                second
            }
            _ => self.first,
        }
    }
}

fn parse_timestamp_candidates(value: &str) -> Option<TimestampCandidates> {
    for format in ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%d %H:%M:%S"] {
        if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(value, format) {
            return match naive.and_local_timezone(chrono::Local) {
                chrono::LocalResult::Single(local) => Some(TimestampCandidates {
                    first: local,
                    second: None,
                }),
                chrono::LocalResult::Ambiguous(first, second) => Some(TimestampCandidates {
                    first,
                    second: Some(second),
                }),
                chrono::LocalResult::None => None,
            };
        }
    }
    None
}

fn safe_category(module: &str) -> &'static str {
    let marker = module.to_ascii_lowercase();
    // Exact frontend module names that the broad markers below do not cover. Every name the
    // frontend logs under must land here or in a marker branch: an "unknown" category drops the
    // event from the bundle.
    let exact = match marker.as_str() {
        "backend" | "websocket" => Some("network"),
        "cloud_api" | "local" | "transcription" => Some("asr"),
        // The push-to-talk hotkey starts and stops recording, like the recorder module.
        "ptt" => Some("audio"),
        // Updater events and unhandled promise rejections are app-level, not tied to a feature.
        "update" | "promise" => Some("system"),
        "webdav" | "history" => Some("storage"),
        // The personalization module logs usage-profile writes and reads (the persisted usage
        // event log) and prompt routing; its reported failures are persistence failures.
        "personalization" => Some("storage"),
        _ => None,
    };
    if let Some(category) = exact {
        return category;
    }
    if marker.contains("asr") || marker.contains("speech") || marker.contains("transcrib") {
        "asr"
    } else if marker.contains("ai") || marker.contains("llm") || marker.contains("cleanup") {
        "ai"
    } else if marker.contains("network")
        || marker.contains("http")
        || marker.contains("provider")
        || marker.contains("server")
    {
        "network"
    } else if marker.contains("audio") || marker.contains("record") {
        "audio"
    } else if marker.contains("storage") || marker.contains("database") {
        "storage"
    } else if marker.contains("ui") || marker.contains("window") || marker.contains("overlay") {
        "ui"
    } else if marker.contains("system") || marker.contains("rust") {
        "system"
    } else {
        "unknown"
    }
}

/// Code carried by the first `sayit_error:<code>:` envelope in a frontend log line. The first
/// envelope is authoritative even when its code is unknown: the line then has no error code.
fn envelope_error_code(message: &str) -> Option<&'static str> {
    let rest = message.split_once("sayit_error:")?.1;
    let (code, _) = rest.split_once(':')?;
    ErrorCode::parse(code).map(ErrorCode::as_str)
}

/// Text after the `FAILED` marker of a Rust provider failure line. The marker must follow the
/// `<scope> <stage>` pair and be a whole token, so a detail that begins with `FAILED_...`
/// (for example `FAILED_PRECONDITION`) or `FAILED:` is not a failure line.
fn provider_failure_tail(message: &str) -> Option<&str> {
    let (head, tail) = message.split_once(" FAILED")?;
    if !(tail.is_empty() || tail.starts_with(' ')) {
        return None;
    }
    (head.split_whitespace().count() == 2).then_some(tail)
}

/// Code token immediately after the first `FAILED code=` marker. Provider details may contain
/// their own `code=...` text later in the line; it is ignored.
fn provider_failure_code(message: &str) -> Option<&'static str> {
    let tail = provider_failure_tail(message)?;
    let token = tail.strip_prefix(" code=")?.split_whitespace().next()?;
    ErrorCode::parse(token).map(ErrorCode::as_str)
}

/// Category for a Rust provider failure, taken from its scope only: `ai/...` is an AI call and
/// every other provider scope is speech recognition. The scope and stage never reach the report.
fn provider_failure_category(message: &str) -> &'static str {
    let scope = message.split_whitespace().next().unwrap_or_default();
    if scope.starts_with("ai/") {
        "ai"
    } else {
        "asr"
    }
}

fn public_events_from_bytes(
    bytes: &[u8],
    occurrence: &str,
    now: chrono::DateTime<chrono::Local>,
) -> Vec<PublicEvent> {
    let cutoff = occurrence_cutoff(occurrence);
    // A line terminator is not an extra empty line: without this, a file of exactly MAX_LINES
    // lines ending in '\n' splits into MAX_LINES + 1 chunks and the drain below drops the
    // oldest real line instead of the empty tail.
    let bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    // The tail of the file is the most recent part, so when the bundle keeps fewer lines than
    // the file holds, the newest lines are the ones that survive.
    let mut lines: Vec<&[u8]> = bytes.split(|byte| *byte == b'\n').collect();
    if lines.len() > MAX_LINES {
        lines.drain(..lines.len() - MAX_LINES);
    }
    let mut events = Vec::new();
    for raw_line in lines {
        if raw_line.len() > MAX_LINE_BYTES {
            continue;
        }
        let Ok(line) = std::str::from_utf8(raw_line).map(|line| line.trim_end_matches('\r')) else {
            continue;
        };
        let Some(parsed) = parse_public_line(line) else {
            continue;
        };
        if cutoff.is_some_and(|cutoff| !parsed.timestamps.any_at_or_after(cutoff)) {
            continue;
        }
        let timestamp = parsed.timestamps.closest_to(now);
        let age_minutes = now.signed_duration_since(timestamp).num_minutes().max(0) as u64;
        events.push(PublicEvent {
            age_minutes,
            severity: parsed.severity,
            category: parsed.category,
            event_kind: parsed.event_kind,
            error_code: parsed.error_code,
        });
    }
    events
}

struct PublicLine {
    timestamps: TimestampCandidates,
    severity: &'static str,
    category: &'static str,
    event_kind: &'static str,
    error_code: Option<&'static str>,
}

fn parse_public_line(line: &str) -> Option<PublicLine> {
    let start = line.strip_prefix('[')?;
    let end = start.find(']')?;
    let timestamp = parse_timestamp_candidates(start[..end].trim_start_matches('[').trim())?;
    let rest = start[end + 1..].trim_start();
    let rest = rest.strip_prefix('[')?;
    let level_end = rest.find(']')?;
    let level = rest[..level_end].trim().to_ascii_lowercase();
    let rest = rest[level_end + 1..].trim_start();
    let rest = rest.strip_prefix('[')?;
    let module_end = rest.find(']')?;
    let module = rest[..module_end].trim();
    let message = rest[module_end + 1..].trim();

    // Rust provider failures are logged as "[RUST] [provider] <scope> <stage> FAILED ...".
    // Other [RUST] lines (ok, EMPTY_RESULT, other modules) stay out of the bundle.
    if level == "rust" {
        if !module.eq_ignore_ascii_case("provider") {
            return None;
        }
        if provider_failure_tail(message).is_none() {
            return None;
        }
        return Some(PublicLine {
            timestamps: timestamp,
            severity: "error",
            category: provider_failure_category(message),
            event_kind: "provider_failure",
            error_code: provider_failure_code(message),
        });
    }

    let severity = match level.as_str() {
        "error" => "error",
        "warn" | "warning" => "warning",
        "info" => "info",
        _ => return None,
    };
    let category = safe_category(module);
    if category == "unknown" {
        return None;
    }
    Some(PublicLine {
        timestamps: timestamp,
        severity,
        category,
        event_kind: "log_event",
        error_code: envelope_error_code(message),
    })
}

/// Combines per-file event lists into one chronological list of at most `MAX_EVENTS` events.
///
/// `per_file` arrives newest file first and every inner list is chronological. When the window
/// overflows, the oldest `info` events are dropped first: recorder and push-to-talk progress
/// must not push errors, warnings and provider failures (which carry `error` severity) out of
/// the bundle. Only then are the oldest of the remaining events dropped. The surviving timeline
/// keeps its chronological order.
fn bounded_public_events(per_file: Vec<Vec<PublicEvent>>) -> Vec<PublicEvent> {
    let mut events: Vec<PublicEvent> = per_file.into_iter().rev().flatten().collect();
    if events.len() <= MAX_EVENTS {
        return events;
    }
    let mut excess = events.len() - MAX_EVENTS;
    events.retain(|event| {
        if excess > 0 && event.severity == "info" {
            excess -= 1;
            false
        } else {
            true
        }
    });
    if excess > 0 {
        events.drain(..excess);
    }
    events
}

fn read_public_events(occurrence: &str) -> (Vec<PublicEvent>, usize) {
    let mut per_file: Vec<Vec<PublicEvent>> = Vec::new();
    let mut files_scanned = 0;
    let now = chrono::Local::now();
    for filename in ["sayit.log", "sayit.1.log", "sayit.2.log", "sayit.3.log"] {
        let path = log_dir().join(filename);
        if !path.exists() {
            continue;
        }
        files_scanned += 1;
        let Ok(mut file) = std::fs::File::open(path) else {
            continue;
        };
        if let Ok(metadata) = file.metadata() {
            if metadata.len() > MAX_LOG_BYTES as u64
                && file
                    .seek(std::io::SeekFrom::End(-(MAX_LOG_BYTES as i64)))
                    .is_err()
            {
                continue;
            }
        }
        let mut bytes = Vec::new();
        Read::by_ref(&mut file)
            .take(MAX_LOG_BYTES as u64)
            .read_to_end(&mut bytes)
            .ok();
        per_file.push(public_events_from_bytes(&bytes, occurrence, now));
    }
    (bounded_public_events(per_file), files_scanned)
}

fn write_json_entry<W: Write + Seek>(
    zip: &mut zip::ZipWriter<W>,
    name: &str,
    value: &impl Serialize,
    options: zip::write::FileOptions,
) -> Result<(), String> {
    zip.start_file(name, options).map_err(|e| e.to_string())?;
    let bytes = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_ARCHIVE_BYTES {
        return Err("Diagnostics entry exceeds size limit".to_string());
    }
    zip.write_all(&bytes).map_err(|e| e.to_string())
}

fn create_public_bundle_at(req: &PublicBundleRequest, zip_path: &Path) -> Result<(), String> {
    let occurrence = normalize_occurrence(&req.issue_occurrence);
    let environment = normalize_environment(&req.environment);
    let (events, files_scanned) = read_public_events(occurrence);
    let (errors, provider_failures) = public_event_counts(&events);
    let warnings = events
        .iter()
        .filter(|event| event.severity == "warning")
        .count();
    let manifest = serde_json::json!({ "formatVersion": 1, "appVersion": env!("CARGO_PKG_VERSION"), "platform": std::env::consts::OS });
    let summary = serde_json::json!({ "occurrenceCategory": occurrence, "filesScanned": files_scanned, "eventCount": events.len(), "errorCount": errors, "providerFailureCount": provider_failures, "warningCount": warnings });
    let file = std::fs::File::create(zip_path).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipWriter::new(file);
    let options =
        zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    if let Err(error) = (|| {
        write_json_entry(&mut zip, "manifest.json", &manifest, options)?;
        write_json_entry(&mut zip, "environment.json", &environment, options)?;
        write_json_entry(&mut zip, "summary.json", &summary, options)?;
        write_json_entry(&mut zip, "events.json", &events, options)?;
        zip.finish().map_err(|e| e.to_string())
    })() {
        let _ = std::fs::remove_file(zip_path);
        return Err(error);
    }
    Ok(())
}

fn diagnostics_dir() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("com.sayit.app")
        .join("diagnostics")
}

#[tauri::command]
pub fn create_public_diagnostics_bundle(data: Value) -> Result<String, String> {
    let req: PublicBundleRequest = serde_json::from_value(data).map_err(|e| e.to_string())?;
    let dir = diagnostics_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name = format!(
        "diagnostics-{}.zip",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
    );
    let path = dir.join(name);
    create_public_bundle_at(&req, &path)?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn copy_diagnostics_zip(source: String, destination: String) -> Result<(), String> {
    copy_diagnostics_zip_in(&source, &destination, &diagnostics_dir())
}

/// The support archive is always a `.zip` created by
/// `create_public_diagnostics_bundle` directly in the diagnostics directory.
/// Copying and reading must not accept any other path: the source path arrives
/// from the frontend, and the save operation deletes the source after copying.
fn diagnostics_zip_in_dir(path: &str, dir: &Path) -> Option<PathBuf> {
    let path = Path::new(path);
    if !crate::path_guard::has_extension(path, &["zip"]) {
        return None;
    }
    if !source_matches_diagnostics_root(path, dir) {
        return None;
    }
    crate::path_guard::existing_file_in_dir(path, dir)
}

/// Whether `path` may name an archive in `dir` without resolving an unrelated
/// location first.
///
/// A local diagnostics directory only accepts local absolute paths, so a
/// crafted UNC or device path cannot trigger a network or device lookup just by
/// being canonicalized. When the directory itself is not local, only a path
/// inside that same root is accepted: the archive was created by the app
/// there, while another share would still be an arbitrary lookup.
fn source_matches_diagnostics_root(path: &Path, dir: &Path) -> bool {
    if crate::path_guard::is_local_absolute_path(dir) {
        crate::path_guard::is_local_absolute_path(path)
    } else {
        path.starts_with(dir)
    }
}

fn copy_diagnostics_zip_in(
    source: &str,
    destination: &str,
    diagnostics_dir: &Path,
) -> Result<(), String> {
    if !crate::path_guard::has_extension(Path::new(destination), &["zip"]) {
        return Err("The diagnostics file must be saved as a .zip".to_string());
    }
    let Some(src) = diagnostics_zip_in_dir(source, diagnostics_dir) else {
        return Err("The diagnostics file does not exist".to_string());
    };
    std::fs::copy(&src, destination)
        .map_err(|e| format!("Failed to copy diagnostics file: {}", e))?;
    let _ = std::fs::remove_file(&src);
    Ok(())
}

#[tauri::command]
pub fn read_log_file(log_type: String) -> Result<Option<String>, String> {
    let filename = match log_type.as_str() {
        "current" | "" | "frontend" | "ptt" => "sayit.log",
        "1" => "sayit.1.log",
        "2" => "sayit.2.log",
        "3" => "sayit.3.log",
        _ => "sayit.log",
    };
    let path = log_dir().join(filename);
    if !path.exists() {
        return Ok(None);
    }
    const MAX_READ: u64 = 200 * 1024;
    let size = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
    if size <= MAX_READ {
        return Ok(Some(
            String::from_utf8_lossy(&std::fs::read(path).map_err(|e| e.to_string())?).into_owned(),
        ));
    }
    use std::io::SeekFrom;
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    file.seek(SeekFrom::End(-(MAX_READ as i64)))
        .map_err(|e| e.to_string())?;
    let mut bytes = Vec::with_capacity(MAX_READ as usize);
    file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    let mut content = String::from_utf8_lossy(&bytes).into_owned();
    if let Some(pos) = content.find('\n') {
        content = content[pos + 1..].to_string();
    }
    Ok(Some(format!("... (showing last ~200KB) ...\n{}", content)))
}

#[tauri::command]
pub fn open_log_folder() -> Result<(), String> {
    let dir = log_dir();
    if !dir.exists() {
        let _ = std::fs::create_dir_all(&dir);
    }
    #[cfg(target_os = "windows")]
    std::process::Command::new("explorer")
        .arg(dir.to_string_lossy().to_string())
        .spawn()
        .map_err(|e| format!("Failed to open folder: {}", e))?;
    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .arg(dir.to_string_lossy().to_string())
        .spawn()
        .map_err(|e| format!("Failed to open folder: {}", e))?;
    #[cfg(target_os = "linux")]
    std::process::Command::new("xdg-open")
        .arg(dir.to_string_lossy().to_string())
        .spawn()
        .map_err(|e| format!("Failed to open folder: {}", e))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_values_normalize_to_safe_enums() {
        assert_eq!(normalize_occurrence("evil"), "not_sure");
        assert_eq!(normalize_language("../../secret"), "unknown");
        assert_eq!(
            normalize_enum("https://api.example", &["local", "server"]),
            "unknown"
        );
    }

    /// The client sends `speechInput.language` verbatim, so every selectable code must
    /// survive normalization; a missing code would be reported as `unknown` in the
    /// diagnostics bundle.
    #[test]
    fn every_client_speech_language_code_normalizes_to_itself() {
        for language in ["auto", "ru", "uk", "en", "de", "zh"] {
            assert_eq!(normalize_language(language), language);
        }
    }

    #[test]
    fn public_parser_drops_malformed_non_utf8_and_oversized_lines() {
        let now = chrono::Local::now();
        let mut bytes = b"[2026-01-01 00:00:00] [error] [provider] sayit_error:provider_timeout:https://api.example/token C:\\Users\\Alice\\prompt\n".to_vec();
        bytes.extend_from_slice(&[0xff, b'\n']);
        bytes.extend(std::iter::repeat(b'x').take(MAX_LINE_BYTES + 1));
        bytes.push(b'\n');
        bytes.extend_from_slice(b"not a log line\n");
        let events = public_events_from_bytes(&bytes, "older", now);
        assert_eq!(events.len(), 1);
        let json = serde_json::to_string(&events).unwrap();
        assert!(!json.contains("api.example"));
        assert!(!json.contains("Alice"));
        assert!(json.contains("provider_timeout"));
    }

    #[test]
    fn public_parser_drops_unrecognized_sources() {
        let now = chrono::Local::now();
        let line = format!(
            "[{}] [INFO] [custom-private-source] timeout",
            now.format("%Y-%m-%d %H:%M:%S")
        );

        assert!(public_events_from_bytes(line.as_bytes(), "older", now).is_empty());
    }

    /// Every module name the frontend actually logs under must reach the bundle under a
    /// category; an unmapped name is dropped as "unknown".
    #[test]
    fn every_frontend_module_name_has_a_category() {
        let now = chrono::Local::now();
        for (module, expected) in [
            ("recorder", "audio"),
            ("cloud_api", "asr"),
            ("websocket", "network"),
            ("audio", "audio"),
            ("ptt", "audio"),
            ("update", "system"),
            ("system-audio", "audio"),
            ("local", "asr"),
            ("webdav", "storage"),
            ("overlay", "ui"),
            ("transcription", "asr"),
            ("personalization", "storage"),
            ("server", "network"),
            ("backend", "network"),
            ("ai", "ai"),
            ("window", "ui"),
            ("promise", "system"),
            ("overlay-ipc", "ui"),
            ("history", "storage"),
        ] {
            assert_eq!(safe_category(module), expected, "module={module}");
            let line = format!(
                "[{}] [WARN] [{}] module event",
                now.format("%Y-%m-%d %H:%M:%S"),
                module
            );
            let events = public_events_from_bytes(line.as_bytes(), "older", now);
            assert_eq!(events.len(), 1, "module={module}");
            assert_eq!(events[0].category, expected, "module={module}");
        }
        assert_eq!(safe_category("custom-private-source"), "unknown");
    }

    /// The report carries the category but never the raw frontend module name from the line.
    #[test]
    fn frontend_module_names_do_not_reach_the_report() {
        let now = chrono::Local::now();
        let line = format!(
            "[{}] [ERROR] [websocket] Connection error",
            now.format("%Y-%m-%d %H:%M:%S")
        );
        let events = public_events_from_bytes(line.as_bytes(), "older", now);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].category, "network");
        let json = serde_json::to_string(&events[0]).unwrap();
        assert!(!json.contains("websocket"), "{json}");
    }

    #[test]
    fn known_failures_emit_only_stable_code_and_category() {
        let now = chrono::Local::now();
        let line = format!(
            "[{}] [ERROR] [backend] sayit_error:provider_bad_key:OpenAI transcription request returned HTTP status 401",
            now.format("%Y-%m-%d %H:%M:%S")
        );
        let events = public_events_from_bytes(line.as_bytes(), "older", now);
        assert_eq!(events.len(), 1);
        let value = serde_json::to_value(&events[0]).unwrap();
        assert_eq!(value["category"], "network");
        assert_eq!(value["eventKind"], "log_event");
        assert_eq!(value["errorCode"], "provider_bad_key");
        assert_eq!(value.as_object().unwrap().len(), 5);
    }

    #[test]
    fn insufficient_balance_emits_stable_code() {
        let now = chrono::Local::now();
        let line = format!(
            "[{}] [RUST] [provider] openrouter_transcribe http_status FAILED code=provider_insufficient_balance OpenRouter transcription request returned HTTP status 402",
            now.format("%Y-%m-%d %H:%M:%S")
        );
        let events = public_events_from_bytes(line.as_bytes(), "older", now);
        assert_eq!(events.len(), 1);
        let value = serde_json::to_value(&events[0]).unwrap();
        assert_eq!(value["severity"], "error");
        assert_eq!(value["category"], "asr");
        assert_eq!(value["eventKind"], "provider_failure");
        assert_eq!(value["errorCode"], "provider_insufficient_balance");
        assert_eq!(value.as_object().unwrap().len(), 5);
    }

    #[test]
    fn invalid_audio_emits_stable_code() {
        let now = chrono::Local::now();
        let line = format!(
            "[{}] [RUST] [provider] soniox/asr http_status FAILED code=provider_invalid_audio Soniox ASR error 400: invalid_audio_file: broken audio",
            now.format("%Y-%m-%d %H:%M:%S")
        );
        let events = public_events_from_bytes(line.as_bytes(), "older", now);
        assert_eq!(events.len(), 1);
        let value = serde_json::to_value(&events[0]).unwrap();
        assert_eq!(value["severity"], "error");
        assert_eq!(value["category"], "asr");
        assert_eq!(value["eventKind"], "provider_failure");
        assert_eq!(value["errorCode"], "provider_invalid_audio");
        assert_eq!(value.as_object().unwrap().len(), 5);
    }

    #[test]
    fn recorder_progress_lines_have_no_error_code() {
        let now = chrono::Local::now();
        let lines = [
            format!(
                "[{}] [INFO] [recorder] Entered processing {{\"audioSec\":6.432,\"timeoutMs\":30000}}",
                now.format("%Y-%m-%d %H:%M:%S")
            ),
            format!(
                "[{}] [WARN] [recorder] Processing timed out; returning to idle",
                now.format("%Y-%m-%d %H:%M:%S")
            ),
        ];

        for line in lines {
            let events = public_events_from_bytes(line.as_bytes(), "older", now);
            assert_eq!(events.len(), 1, "{line}");
            let value = serde_json::to_value(&events[0]).unwrap();
            assert!(value.get("errorCode").is_none(), "{line}");
        }
    }

    #[test]
    fn frontend_error_lines_take_the_code_from_their_envelope() {
        let now = chrono::Local::now();
        let line = format!(
            "[{}] [ERROR] [cloud_api] Processing failed {{\"error\":\"sayit_error:provider_unreachable:Deepgram batch request failed\"}}",
            now.format("%Y-%m-%d %H:%M:%S")
        );
        let events = public_events_from_bytes(line.as_bytes(), "older", now);
        assert_eq!(events.len(), 1);
        let value = serde_json::to_value(&events[0]).unwrap();
        assert_eq!(value["category"], "asr");
        assert_eq!(value["errorCode"], "provider_unreachable");
        assert_eq!(value["eventKind"], "log_event");
    }

    #[test]
    fn frontend_lines_with_unknown_and_non_native_codes_have_no_error_code() {
        let now = chrono::Local::now();
        for message in [
            "sayit_error:server_quota_exceeded:Free server quota is exhausted.",
            "sayit_error:unknown_future_code:x",
        ] {
            let line = format!(
                "[{}] [ERROR] [backend] {}",
                now.format("%Y-%m-%d %H:%M:%S"),
                message
            );
            let events = public_events_from_bytes(line.as_bytes(), "older", now);
            assert_eq!(events.len(), 1, "{message}");
            let value = serde_json::to_value(&events[0]).unwrap();
            assert!(value.get("errorCode").is_none(), "{message}");
        }
    }

    #[test]
    fn rust_provider_failure_uses_only_the_first_failed_code_token() {
        let now = chrono::Local::now();
        let line = format!(
            "[{}] [RUST] [provider] deepgram/asr recv FAILED code=connect_failed Deepgram error code=InvalidParameter",
            now.format("%Y-%m-%d %H:%M:%S")
        );
        let events = public_events_from_bytes(line.as_bytes(), "older", now);
        assert_eq!(events.len(), 1);
        let value = serde_json::to_value(&events[0]).unwrap();
        assert_eq!(value["severity"], "error");
        assert_eq!(value["category"], "asr");
        assert_eq!(value["eventKind"], "provider_failure");
        assert_eq!(value["errorCode"], "connect_failed");
    }

    #[test]
    fn legacy_rust_provider_failure_without_a_code_still_becomes_an_event() {
        let now = chrono::Local::now();
        let line = format!(
            "[{}] [RUST] [provider] deepgram/asr recv FAILED request failed",
            now.format("%Y-%m-%d %H:%M:%S")
        );
        let events = public_events_from_bytes(line.as_bytes(), "older", now);
        assert_eq!(events.len(), 1);
        let value = serde_json::to_value(&events[0]).unwrap();
        assert_eq!(value["severity"], "error");
        assert_eq!(value["category"], "asr");
        assert_eq!(value["eventKind"], "provider_failure");
        assert!(value.get("errorCode").is_none());
    }

    /// Only a whole `FAILED` token marks a provider failure: a detail that starts with
    /// `FAILED_SOMETHING` (a server close reason such as FAILED_PRECONDITION) or with
    /// `FAILED:` is ordinary text, not a second failure.
    #[test]
    fn provider_failed_marker_must_be_a_whole_token() {
        let now = chrono::Local::now();
        let ts = now.format("%Y-%m-%d %H:%M:%S");
        for detail in [
            "closed_before_finished FAILED_PRECONDITION: x",
            "FAILED_PRECONDITION: x",
            "FAILED: quota",
        ] {
            let line = format!("[{ts}] [RUST] [provider] deepgram/asr recv {detail}");
            assert!(
                public_events_from_bytes(line.as_bytes(), "older", now).is_empty(),
                "{line}"
            );
        }

        for detail in ["FAILED code=provider_bad_key x", "FAILED"] {
            let line = format!("[{ts}] [RUST] [provider] deepgram/asr recv {detail}");
            let events = public_events_from_bytes(line.as_bytes(), "older", now);
            assert_eq!(events.len(), 1, "{line}");
            assert_eq!(events[0].event_kind, "provider_failure", "{line}");
        }
        assert_eq!(
            provider_failure_code("deepgram/asr recv FAILED code=provider_bad_key x"),
            Some("provider_bad_key")
        );
    }

    /// An application call rejected by a live provider session (not open, busy or foreign) is
    /// not a provider failure: the exact line `diag::reject` writes must produce no event at all,
    /// so a stop race cannot push real failures out of the window.
    #[test]
    fn provider_rejection_lines_are_not_provider_failures() {
        let now = chrono::Local::now();
        for (stage, message) in [
            ("send_without_session", "Session is not open"),
            (
                "send_busy",
                "Another Deepgram operation is still in progress",
            ),
            (
                "session_owner_mismatch",
                "Deepgram audio send does not own the active session",
            ),
        ] {
            let line = format!(
                "[{}] {}",
                now.format("%Y-%m-%d %H:%M:%S"),
                crate::providers::diag::rejection_line(
                    "deepgram/asr",
                    stage,
                    ErrorCode::ConnectFailed,
                    message
                )
            );
            assert!(provider_failure_tail(&line).is_none(), "{line}");
            assert!(
                public_events_from_bytes(line.as_bytes(), "older", now).is_empty(),
                "{line}"
            );
        }
    }

    #[test]
    fn provider_failure_category_comes_from_the_scope() {
        let now = chrono::Local::now();
        for (scope, expected) in [
            ("ai/openai-compat", "ai"),
            ("ai/ollama-test", "ai"),
            ("deepgram/asr", "asr"),
            ("doubao/realtime", "asr"),
            ("qwen/realtime", "asr"),
            ("local/asr", "asr"),
        ] {
            let line = format!(
                "[{}] [RUST] [provider] {} http_send FAILED code=provider_unreachable detail",
                now.format("%Y-%m-%d %H:%M:%S"),
                scope
            );
            let events = public_events_from_bytes(line.as_bytes(), "older", now);
            assert_eq!(events.len(), 1, "{scope}");
            let value = serde_json::to_value(&events[0]).unwrap();
            assert_eq!(value["category"], expected, "{scope}");
            assert_eq!(value["eventKind"], "provider_failure", "{scope}");
        }
    }

    #[test]
    fn one_provider_failure_yields_one_flagged_event_among_three_lines() {
        let now = chrono::Local::now();
        let timestamp = now.format("%Y-%m-%d %H:%M:%S");
        let lines = [
            format!(
                "[{timestamp}] [RUST] [provider] deepgram/asr http_send FAILED code=provider_unreachable Deepgram batch request failed"
            ),
            format!(
                "[{timestamp}] [ERROR] [cloud_api] Processing failed {{\"error\":\"sayit_error:provider_unreachable:Deepgram batch request failed\"}}"
            ),
            format!(
                "[{timestamp}] [ERROR] [backend] sayit_error:provider_unreachable:Deepgram batch request failed"
            ),
        ];
        let events = public_events_from_bytes(lines.join("\n").as_bytes(), "older", now);
        assert_eq!(events.len(), 3);

        let flagged: Vec<&PublicEvent> = events
            .iter()
            .filter(|event| event.event_kind == "provider_failure")
            .collect();
        assert_eq!(flagged.len(), 1);
        assert_eq!(flagged[0].category, "asr");
        assert_eq!(flagged[0].error_code, Some("provider_unreachable"));
    }

    #[test]
    fn provider_failure_event_does_not_expose_scope_stage_or_message() {
        let now = chrono::Local::now();
        let line = format!(
            "[{}] [RUST] [provider] deepgram/asr http_send FAILED code=provider_unreachable Deepgram batch request failed",
            now.format("%Y-%m-%d %H:%M:%S")
        );
        let events = public_events_from_bytes(line.as_bytes(), "older", now);
        assert_eq!(events.len(), 1);

        let json = serde_json::to_string(&events[0]).unwrap();
        assert!(!json.contains("deepgram"), "{json}");
        assert!(!json.contains("http_send"), "{json}");
        assert!(!json.contains("Deepgram batch request failed"), "{json}");
    }

    #[test]
    fn rust_lines_without_a_provider_failure_are_ignored() {
        let now = chrono::Local::now();
        let lines = [
            format!(
                "[{}] [RUST] [provider] deepgram/asr ok elapsed=120ms chars=10",
                now.format("%Y-%m-%d %H:%M:%S")
            ),
            format!(
                "[{}] [RUST] [inject] anything",
                now.format("%Y-%m-%d %H:%M:%S")
            ),
        ];

        for line in lines {
            assert!(
                public_events_from_bytes(line.as_bytes(), "older", now).is_empty(),
                "{line}"
            );
        }
    }

    #[test]
    fn public_events_are_bounded() {
        let now = chrono::Local::now();
        let line = format!(
            "[{}] [INFO] [system] event\n",
            now.format("%Y-%m-%d %H:%M:%S")
        );
        let input = line.repeat(MAX_LINES + 100);
        let events = public_events_from_bytes(input.as_bytes(), "older", now);
        assert_eq!(bounded_public_events(vec![events]).len(), MAX_EVENTS);
    }

    /// When the window holds more events than the bundle keeps, the newest events survive in
    /// chronological order instead of the oldest ones.
    #[test]
    fn public_events_keep_the_newest_when_the_window_overflows() {
        let now = chrono::Local::now();
        let total = MAX_EVENTS + 5;
        let mut input = String::new();
        for index in 0..total {
            let timestamp = now - chrono::Duration::minutes((total - 1 - index) as i64);
            input.push_str(&format!(
                "[{}] [INFO] [system] event {}\n",
                timestamp.format("%Y-%m-%d %H:%M:%S"),
                index
            ));
        }
        let events = public_events_from_bytes(input.as_bytes(), "older", now);
        let events = bounded_public_events(vec![events]);
        assert_eq!(events.len(), MAX_EVENTS);
        assert_eq!(events.first().unwrap().age_minutes, 499);
        assert_eq!(events.last().unwrap().age_minutes, 0);
    }

    /// Across rotated files an overflow of info events drops the oldest events overall: the older
    /// file keeps only the events directly before the rotation, and the combined timeline stays
    /// chronological.
    #[test]
    fn bounded_public_events_keeps_the_newest_across_file_boundaries() {
        fn event(age_minutes: u64) -> PublicEvent {
            PublicEvent {
                age_minutes,
                severity: "info",
                category: "system",
                event_kind: "log_event",
                error_code: None,
            }
        }

        // Old file: 1000 events in event order, index 0 is the oldest. Newest file: 100 events.
        let older: Vec<PublicEvent> = (0..1000u64).map(|index| event(10_000 - index)).collect();
        let newest: Vec<PublicEvent> = (0..100u64).map(|index| event(500 - index)).collect();

        let events = bounded_public_events(vec![newest, older]);

        assert_eq!(events.len(), MAX_EVENTS);
        // The newest 400 events of the old file (index 600..999) plus the whole newest file.
        assert_eq!(events.first().unwrap().age_minutes, 10_000 - 600);
        assert_eq!(events.last().unwrap().age_minutes, 500 - 99);
        assert!(
            events
                .windows(2)
                .all(|pair| pair[0].age_minutes >= pair[1].age_minutes),
            "the combined timeline must be chronological"
        );
    }

    /// The oldest errors and warnings survive a window full of newer info events: important
    /// events are never pushed out of the bundle by recorder or hotkey progress.
    #[test]
    fn bounded_public_events_keeps_old_errors_and_warnings_over_newer_info() {
        fn event(age_minutes: u64, severity: &'static str) -> PublicEvent {
            PublicEvent {
                age_minutes,
                severity,
                category: "system",
                event_kind: "log_event",
                error_code: None,
            }
        }

        // Old file, oldest first: the four important events are the oldest events overall,
        // followed by info progress; the newest file holds 600 info events.
        let mut old_file = vec![
            event(2000, "error"),
            event(1999, "error"),
            event(1998, "error"),
            event(1997, "warning"),
        ];
        for age in (1500..1997).rev() {
            old_file.push(event(age, "info"));
        }
        let newest_file: Vec<PublicEvent> =
            (0..600u64).rev().map(|age| event(age, "info")).collect();

        let events = bounded_public_events(vec![newest_file, old_file]);

        assert_eq!(events.len(), MAX_EVENTS);
        let important: Vec<&PublicEvent> = events
            .iter()
            .filter(|event| event.severity != "info")
            .collect();
        assert_eq!(important.len(), 4);
        assert_eq!(important[0].severity, "error");
        assert_eq!(important[0].age_minutes, 2000);
        assert_eq!(important[3].severity, "warning");
        assert_eq!(important[3].age_minutes, 1997);
        assert!(
            events
                .windows(2)
                .all(|pair| pair[0].age_minutes >= pair[1].age_minutes),
            "the combined timeline must be chronological"
        );
        assert!(!events.iter().any(|event| event.age_minutes == 1996));
        assert!(!events.iter().any(|event| event.age_minutes == 599));
    }

    /// When every info event is gone and the window is still too large, the oldest of the
    /// remaining errors and warnings are dropped, so the newest important events survive. The
    /// info events are the newest here, so a plain oldest-first trim would keep them.
    #[test]
    fn bounded_public_events_drops_all_info_before_the_oldest_important_events() {
        fn event(age_minutes: u64, severity: &'static str) -> PublicEvent {
            PublicEvent {
                age_minutes,
                severity,
                category: "system",
                event_kind: "log_event",
                error_code: None,
            }
        }

        let mut per_file = Vec::new();
        for (index, age) in (101..=700u64).rev().enumerate() {
            per_file.push(event(age, if index % 2 == 0 { "error" } else { "warning" }));
        }
        for age in (1..=100).rev() {
            per_file.push(event(age, "info"));
        }

        let events = bounded_public_events(vec![per_file]);

        assert_eq!(events.len(), MAX_EVENTS);
        assert!(
            events.iter().all(|event| event.severity != "info"),
            "all info events must be dropped before any important event"
        );
        assert_eq!(events.first().unwrap().age_minutes, 600);
        assert_eq!(events.last().unwrap().age_minutes, 101);
        assert!(
            events
                .windows(2)
                .all(|pair| pair[0].age_minutes >= pair[1].age_minutes),
            "the surviving timeline must be chronological"
        );
    }

    /// A file of exactly MAX_LINES lines that ends with a newline must keep its first line: the
    /// trailing terminator is not an extra empty line, so the oldest-line drain must not run.
    #[test]
    fn public_events_do_not_lose_the_first_line_at_the_line_limit() {
        let now = chrono::Local::now();
        let mut input = format!(
            "[{}] [INFO] [system] first\n",
            now.format("%Y-%m-%d %H:%M:%S")
        );
        for _ in 1..MAX_LINES {
            input.push_str("not a log line\n");
        }
        let events = public_events_from_bytes(input.as_bytes(), "older", now);
        assert_eq!(events.len(), 1);
    }

    /// The Rust failure line duplicates the error the user already saw on the frontend, so the
    /// user-visible error count excludes it and the provider count carries it instead.
    #[test]
    fn summary_counts_provider_failures_apart_from_user_visible_errors() {
        let now = chrono::Local::now();
        let timestamp = now.format("%Y-%m-%d %H:%M:%S");
        let lines = [
            format!(
                "[{timestamp}] [RUST] [provider] deepgram/asr http_send FAILED code=provider_unreachable Deepgram batch request failed"
            ),
            format!(
                "[{timestamp}] [ERROR] [cloud_api] Processing failed {{\"error\":\"sayit_error:provider_unreachable:Deepgram batch request failed\"}}"
            ),
            format!(
                "[{timestamp}] [ERROR] [backend] sayit_error:provider_unreachable:Deepgram batch request failed"
            ),
        ];
        let events = public_events_from_bytes(lines.join("\n").as_bytes(), "older", now);
        assert_eq!(public_event_counts(&events), (2, 1));
    }

    #[test]
    fn ambiguous_local_timestamps_are_kept() {
        // Zones without daylight saving time (for example UTC CI) have no
        // ambiguous local time, so the check has nothing to exercise there.
        let Some(naive) = find_ambiguous_local_time() else {
            return;
        };
        let text = naive.format("%Y-%m-%d %H:%M:%S").to_string();
        let candidates =
            parse_timestamp_candidates(&text).expect("an ambiguous local timestamp must parse");
        let second = candidates
            .second
            .expect("the ambiguous timestamp must keep its second occurrence");

        assert_eq!(
            Some(candidates.first),
            naive.and_local_timezone(chrono::Local).earliest(),
            "an ambiguous local timestamp must resolve to its first occurrence instead of being dropped"
        );
        assert_eq!(
            Some(second),
            naive.and_local_timezone(chrono::Local).latest(),
            "the second occurrence of a repeated hour must be kept as well"
        );
        assert!(
            candidates.any_at_or_after(second),
            "a cutoff equal to the second occurrence must keep the entry"
        );
        assert_eq!(
            candidates.closest_to(second),
            second,
            "an event reported at the second occurrence must use that occurrence"
        );
    }

    #[test]
    fn repeated_hour_occurrences_are_both_considered() {
        // Deterministic counterpart to the timezone-dependent check above:
        // machines and CI without daylight saving time never reach it.
        let first = chrono::Local::now();
        let second = first + chrono::Duration::hours(1);
        let candidates = TimestampCandidates {
            first,
            second: Some(second),
        };

        assert!(
            candidates.any_at_or_after(second),
            "a cutoff equal to the second occurrence must keep the entry"
        );
        assert!(
            !candidates.any_at_or_after(second + chrono::Duration::minutes(1)),
            "a cutoff after both occurrences must not keep the entry"
        );
        assert_eq!(
            candidates.closest_to(second),
            second,
            "the occurrence closest to now must be used for the reported age"
        );
    }

    fn find_ambiguous_local_time() -> Option<chrono::NaiveDateTime> {
        let start = chrono::NaiveDate::from_ymd_opt(2024, 1, 1)?.and_hms_opt(0, 0, 0)?;
        (0..(366 * 24 * 4)).find_map(|step| {
            let naive = start + chrono::Duration::minutes(step * 15);
            matches!(
                naive.and_local_timezone(chrono::Local),
                chrono::LocalResult::Ambiguous(_, _)
            )
            .then_some(naive)
        })
    }

    #[test]
    fn archive_has_exactly_four_safe_entries() {
        let temp = std::env::temp_dir().join(format!(
            "sayit-diagnostics-test-{}.zip",
            uuid::Uuid::new_v4()
        ));
        let request: PublicBundleRequest = serde_json::from_value(serde_json::json!({
            "issueOccurrence": "not_sure",
            "environment": {
                "workMode": "malicious-mode",
                "speechInputLanguage": "../../secret",
                "aiEnabled": true,
                "asrProvider": "unknown-provider",
                "aiProvider": "server",
                "localAccelerator": "C:\\Users\\Alice\\models"
            }
        }))
        .unwrap();
        create_public_bundle_at(&request, &temp).unwrap();
        let file = std::fs::File::open(&temp).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut names = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().to_string())
            .collect::<Vec<_>>();
        names.sort();
        assert_eq!(
            names,
            vec![
                "environment.json",
                "events.json",
                "manifest.json",
                "summary.json"
            ]
        );
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).unwrap();
            let mut content = String::new();
            entry.read_to_string(&mut content).unwrap();
            assert!(!content.contains("Alice"));
            assert!(!content.contains("secret"));
            assert!(!content.contains("models"));
            assert!(!content.contains("http"));
        }
        let _ = std::fs::remove_file(temp);
    }

    fn copy_temp_root() -> PathBuf {
        std::env::temp_dir().join(format!("sayit-diagnostics-copy-{}", uuid::Uuid::new_v4()))
    }

    #[test]
    fn copy_diagnostics_rejects_a_source_outside_the_diagnostics_directory() {
        let root = copy_temp_root();
        let diagnostics = root.join("diagnostics");
        std::fs::create_dir_all(&diagnostics).unwrap();
        let source = diagnostics.join("..").join("secret.zip");
        let destination = root.join("saved.zip");
        std::fs::write(&source, b"private").unwrap();

        let result = copy_diagnostics_zip_in(
            &source.to_string_lossy(),
            &destination.to_string_lossy(),
            &diagnostics,
        );
        let copied = destination.exists();
        let source_survived = source.exists();

        let _ = std::fs::remove_dir_all(&root);

        assert!(
            result.is_err(),
            "a source outside the diagnostics directory must be rejected"
        );
        assert!(!copied, "an arbitrary file was copied to the destination");
        assert!(source_survived, "the arbitrary source file was deleted");
    }

    #[test]
    fn copy_diagnostics_rejects_a_non_zip_destination() {
        let root = copy_temp_root();
        let diagnostics = root.join("diagnostics");
        std::fs::create_dir_all(&diagnostics).unwrap();
        let source = diagnostics.join("archive.zip");
        let destination = root.join("saved.bat");
        std::fs::write(&source, b"archive").unwrap();

        let result = copy_diagnostics_zip_in(
            &source.to_string_lossy(),
            &destination.to_string_lossy(),
            &diagnostics,
        );
        let copied = destination.exists();
        let source_survived = source.exists();

        let _ = std::fs::remove_dir_all(&root);

        assert!(result.is_err(), "a non-zip destination must be rejected");
        assert!(
            !copied,
            "the diagnostics archive was written with a non-zip extension"
        );
        assert!(
            source_survived,
            "the diagnostics archive was deleted on a rejected destination"
        );
    }

    #[test]
    fn copy_diagnostics_saves_an_archive_created_in_the_diagnostics_directory() {
        let root = copy_temp_root();
        let diagnostics = root.join("diagnostics");
        std::fs::create_dir_all(&diagnostics).unwrap();
        let source = diagnostics.join("archive.zip");
        let destination = root.join("saved.zip");
        std::fs::write(&source, b"archive").unwrap();

        copy_diagnostics_zip_in(
            &source.to_string_lossy(),
            &destination.to_string_lossy(),
            &diagnostics,
        )
        .unwrap();
        let copied = std::fs::read(&destination).unwrap();
        let source_deleted = !source.exists();

        let _ = std::fs::remove_dir_all(&root);

        assert_eq!(copied, b"archive");
        assert!(
            source_deleted,
            "the temporary diagnostics archive must be removed after saving"
        );
    }

    #[test]
    fn diagnostics_source_must_be_a_zip_directly_in_the_directory() {
        let root = copy_temp_root();
        let diagnostics = root.join("diagnostics");
        let nested = diagnostics.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        let nested_zip = nested.join("archive.zip");
        std::fs::write(&nested_zip, b"archive").unwrap();

        let nested_rejected =
            diagnostics_zip_in_dir(&nested_zip.to_string_lossy(), &diagnostics).is_none();
        let network_rejected =
            diagnostics_zip_in_dir(r"\\server\share\archive.zip", &diagnostics).is_none();
        let wrong_extension_rejected = diagnostics_zip_in_dir(
            &diagnostics.join("archive.txt").to_string_lossy(),
            &diagnostics,
        )
        .is_none();
        let missing_rejected = diagnostics_zip_in_dir(
            &diagnostics.join("missing.zip").to_string_lossy(),
            &diagnostics,
        )
        .is_none();

        let _ = std::fs::remove_dir_all(&root);

        assert!(nested_rejected, "a nested archive must be rejected");
        assert!(network_rejected, "a network archive path must be rejected");
        assert!(
            wrong_extension_rejected,
            "a non-zip source must be rejected"
        );
        assert!(missing_rejected, "a missing archive must be rejected");
    }

    #[test]
    fn diagnostics_root_accepts_only_paths_of_its_own_class() {
        let local_root = Path::new(r"C:\Users\alina\AppData\Local\com.sayit.app\diagnostics");
        let local_source = local_root.join("archive.zip");
        let redirected_root =
            Path::new(r"\\server\profiles\alina\AppData\Local\com.sayit.app\diagnostics");
        let redirected_source = redirected_root.join("archive.zip");
        let fallback_root = Path::new(".").join("com.sayit.app").join("diagnostics");
        let fallback_source = fallback_root.join("archive.zip");
        let other_share = Path::new(r"\\elsewhere\share\archive.zip");

        assert!(
            source_matches_diagnostics_root(&local_source, local_root),
            "a local archive in the local diagnostics root must be accepted"
        );
        assert!(
            !source_matches_diagnostics_root(other_share, local_root),
            "a network path must not be resolved when the root is local"
        );
        assert!(
            source_matches_diagnostics_root(&redirected_source, redirected_root),
            "an archive created under a redirected root must be accepted"
        );
        assert!(
            !source_matches_diagnostics_root(other_share, redirected_root),
            "an unrelated share must not be accepted under a redirected root"
        );
        assert!(
            source_matches_diagnostics_root(&fallback_source, &fallback_root),
            "the relative fallback root must keep accepting its own archive"
        );
    }
}
