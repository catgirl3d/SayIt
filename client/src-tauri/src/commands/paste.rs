use crate::context::{AppContext, TextContext};
use crate::inject;
use crate::window::WindowState;
use serde::Serialize;
use serde_json::Value;
use std::sync::{Mutex, MutexGuard, PoisonError};
use tauri::{AppHandle, Manager};

#[derive(Serialize)]
pub struct PasteResult {
    pub ok: bool,
    pub strategy: Option<String>,
    pub reason: Option<String>,
    pub detail: Option<String>,
    /// True when paste used SendInput on a Chromium window — can't verify success.
    #[serde(default)]
    pub uncertain: bool,
}

/// paste_text accepts optional pre-probed hwnd/focusHwnd from the frontend.
/// When provided, it uses inject_text_to_hwnd which skips re-capturing context
/// (avoids the stale-foreground-window problem after PTT release).
///
/// The paste runs off the main thread: WM_PASTE goes through SendMessageTimeoutW with a 2 s
/// timeout, so a busy target application would freeze the overlay and the microphone permission
/// callback if the paste ran inline in the WebView2 IPC callback.
#[tauri::command]
pub async fn paste_text(
    text: String,
    hwnd: Option<String>,
    focus_hwnd: Option<String>,
    restore_clipboard: Option<bool>,
    app: AppHandle,
) -> Result<PasteResult, String> {
    run_off_main_thread(move || {
        // Pastes must run one at a time, as they did when this command ran on the main thread.
        // The blocking pool runs them concurrently, and two overlapping pastes must never
        // interleave: each one saves and restores the clipboard around its own SendInput
        // sequence, so an interleaving would paste the wrong text or restore the wrong content.
        let _one_paste_at_a_time = lock_ignoring_poison(&PASTE_LOCK);
        let window_state = app.state::<WindowState>();
        let restore_clipboard = restore_clipboard.unwrap_or(false);
        let result = match hwnd.as_deref() {
            Some(h) if !h.is_empty() && h != "0" => {
                let target_val = h.parse::<isize>().unwrap_or(0);
                let focus_val = focus_hwnd
                    .as_deref()
                    .and_then(|f| f.parse::<isize>().ok())
                    .unwrap_or(0);
                crate::logging::write_log_line(&format!(
                    "[RUST] [paste] pre-probed hwnd target={} focus={}",
                    target_val, focus_val
                ));
                inject::inject_text_to_hwnd(&text, target_val, focus_val, restore_clipboard)
            }
            _ => {
                crate::logging::write_log_line(
                    "[RUST] [paste] no pre-probed hwnd, fallback to inject_text",
                );
                inject::inject_text(&text, restore_clipboard)
            }
        };

        // If injection failed because target is not editable, trigger overlay fallback
        if !result.ok {
            if result.reason.as_deref() == Some("not_editable") {
                let _ = inject_to_clipboard(&text);

                let fallback_data = serde_json::json!({
                    "state": "fallback",
                    "text": text,
                    "reason": "not_editable",
                });
                window_state.update_overlay_state(&app, &fallback_data);
            }
        }

        PasteResult {
            ok: result.ok,
            strategy: result.strategy,
            reason: result.reason,
            detail: result.detail,
            uncertain: result.uncertain,
        }
    })
    .await
}

#[tauri::command]
pub async fn get_probe_result() -> Result<Value, String> {
    let started_at = chrono::Utc::now().timestamp_millis();
    let ctx = run_off_main_thread(|| crate::context::capture_context("probe")).await?;
    let completed_at = chrono::Utc::now().timestamp_millis();

    Ok(probe_result_for_context(&ctx, started_at, completed_at))
}

/// The recording start captures the foreground window once and returns both the full context
/// needed for prompt routing and the insertion probe. The frontend used to call
/// get_active_app_context and then get_probe_result, so UI Automation scanned the same window
/// twice: more hotkey latency, plus a window for focus changes between the two captures.
///
/// Recording start runs this full capture in parallel with `get_recording_window` and waits for
/// it only when it needs what that one lacks: the text context or the automationId for a rule.
///
/// The capture runs off the main thread because UI Automation and the Scintilla read wait on the
/// target application. Inline in the WebView2 IPC callback that wait would freeze the overlay and
/// the microphone permission callback.
#[tauri::command]
pub async fn get_recording_context(include_text_context: Option<bool>) -> Result<Value, String> {
    let started_at = chrono::Utc::now().timestamp_millis();
    let include_text_context = include_text_context.unwrap_or(false);
    let ctx = run_off_main_thread(move || {
        crate::context::capture_context_with_text("recording_start", include_text_context)
    })
    .await?;
    let completed_at = chrono::Utc::now().timestamp_millis();
    crate::logging::write_log_line(&recording_context_log_line(
        completed_at - started_at,
        &ctx.process_name,
        include_text_context,
    ));
    recording_capture_value(&ctx, started_at, completed_at)
}

/// What recording start waits for: the Win32 part of the recording target capture, without UI
/// Automation. Prompt routing matches process name, window title and window class, which all
/// come from this capture, and the paste needs only the editability verdict. The full
/// capture of `get_recording_context` runs in parallel and is awaited only where its fields are
/// needed: the text context, the selection-AI lookup and automationId prompt rules.
///
/// The probe has the same shape as the one from `get_recording_context`, plus `decisive`. When
/// `decisive` is false, the probe's `editable` may come from the process-name fallback only, so
/// the frontend must not act on it and waits for the full probe instead.
///
/// The capture runs off the main thread like the other capture commands: the Win32 queries do not
/// wait on the target, but the process queries are still blocking system calls that must not run
/// inline in the WebView2 IPC callback.
#[tauri::command]
pub async fn get_recording_window() -> Result<Value, String> {
    let started_at = chrono::Utc::now().timestamp_millis();
    let ctx =
        run_off_main_thread(|| crate::context::capture_window_context("recording_window")).await?;
    let completed_at = chrono::Utc::now().timestamp_millis();

    recording_capture_value(&ctx, started_at, completed_at)
}

fn recording_capture_value(
    ctx: &AppContext,
    started_at: i64,
    completed_at: i64,
) -> Result<Value, String> {
    let app_context = serde_json::to_value(ctx).map_err(|e| e.to_string())?;
    let probe = probe_result_for_context(ctx, started_at, completed_at);

    Ok(serde_json::json!({
        "appContext": app_context,
        "probe": probe,
    }))
}

fn probe_result_for_context(ctx: &AppContext, started_at: i64, completed_at: i64) -> Value {
    // Determine editability using the same heuristic as inject
    let editable = crate::inject::is_likely_editable_pub(ctx);

    // Check if the target is our own process
    let is_current_app_process = {
        let self_pid = std::process::id();
        ctx.pid == self_pid
    };

    // Build a verdict string
    let verdict = if is_current_app_process {
        "self_process"
    } else if editable {
        "editable"
    } else {
        "not_editable"
    };

    let probe_id = started_at; // use timestamp as probe ID

    serde_json::json!({
        "editable": editable,
        // True when Win32 data alone settled `editable`, so UI Automation fields cannot change it.
        "decisive": crate::inject::win32_editable_verdict(ctx).is_some(),
        "hwnd": &ctx.hwnd,
        "focusHwnd": &ctx.focus_hwnd,
        "pid": ctx.pid,
        "tid": ctx.tid,
        "process": &ctx.process_name,
        "detail": format!("class={} focusClass={} hasCaret={}", ctx.window_class, ctx.focus_class, ctx.has_caret),
        "hasCaret": ctx.has_caret,
        "windowClass": &ctx.window_class,
        "focusClass": &ctx.focus_class,
        "controlType": &ctx.control_type,
        "automationId": &ctx.automation_id,
        "isValuePatternAvailable": ctx.is_value_pattern_available,
        "isTextPatternAvailable": ctx.is_text_pattern_available,
        "isTextPattern2Available": ctx.is_text_pattern2_available,
        "isKeyboardFocusable": ctx.is_keyboard_focusable,
        "isEnabled": ctx.is_enabled,
        "isReadOnly": ctx.is_read_only,
        "verdict": verdict,
        "probeId": probe_id,
        "startedAt": started_at,
        "completedAt": completed_at,
        "isCurrentAppProcess": is_current_app_process,
    })
}

#[tauri::command]
pub async fn get_active_app_context() -> Result<Option<Value>, String> {
    let ctx = run_off_main_thread(|| crate::context::capture_context("query")).await?;
    let val = serde_json::to_value(&ctx).map_err(|e| e.to_string())?;
    Ok(Some(val))
}

/// Reads the selection of a VS Code-like editor in the window `hwnd` by copying it, for when
/// `get_recording_context` found none.
#[tauri::command]
pub async fn copy_editor_selection(hwnd: String) -> Result<Option<TextContext>, String> {
    let target = hwnd
        .parse::<isize>()
        .map_err(|error| format!("invalid window handle: {error}"))?;
    run_off_main_thread(move || {
        // It saves and restores the clipboard, as a paste does.
        let _one_clipboard_user_at_a_time = lock_ignoring_poison(&PASTE_LOCK);
        inject::copy_editor_selection(target)
    })
    .await
}

#[tauri::command]
pub fn copy_text(text: String) -> Result<(), String> {
    inject_to_clipboard(&text).map_err(|e| e.to_string())
}

fn inject_to_clipboard(text: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        unsafe {
            if crate::inject::set_clipboard_with_retry_pub(text, 5, 30) {
                Ok(())
            } else {
                Err("clipboard write failed".to_string())
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = text;
        Err("not implemented on this platform".to_string())
    }
}

/// Serializes the blocking parts of `paste_text` and `copy_editor_selection`, which both save and
/// restore the clipboard; see the comment in `paste_text`.
static PASTE_LOCK: Mutex<()> = Mutex::new(());

/// Takes the lock even when an earlier holder panicked: the lock only orders clipboard users and
/// guards no data, so a paste that panicked must not make every later paste fail.
fn lock_ignoring_poison(lock: &Mutex<()>) -> MutexGuard<'_, ()> {
    lock.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Runs blocking work on the blocking pool, off the main thread and off the async workers.
///
/// Captures wait on the target application through UI Automation, and the paste waits on it
/// through SendMessageTimeoutW, so neither may run inline in a WebView2 IPC callback: the main
/// thread also drives the overlay and the microphone permission callback. Async commands such as
/// present_overlay share the async workers, so a multi-second wait must not pin one of those
/// either.
async fn run_off_main_thread<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| format!("blocking task failed: {error}"))
}

fn recording_context_log_line(
    elapsed_ms: i64,
    process_name: &str,
    include_text_context: bool,
) -> String {
    format!(
        "[context] recording_start ms={} process={} text={}",
        elapsed_ms, process_name, include_text_context
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocking_work_runs_off_the_calling_thread_and_returns_its_value() {
        let caller_thread = std::thread::current().id();
        let result = tauri::async_runtime::block_on(run_off_main_thread(move || {
            (std::thread::current().id(), 41u32)
        }))
        .expect("the blocking task must succeed");

        assert_ne!(
            result.0, caller_thread,
            "the closure must not run on the calling thread"
        );
        assert_eq!(result.1, 41);
    }

    #[test]
    fn blocking_work_turns_a_panic_into_an_error() {
        let result = tauri::async_runtime::block_on(run_off_main_thread(|| {
            panic!("blocking work failed");
        }));

        assert!(
            result.is_err(),
            "a panicking task must return an error instead of panicking the caller"
        );
    }

    #[test]
    fn blocking_commands_are_async_and_share_the_off_main_thread_helper() {
        const SOURCE: &str = include_str!("paste.rs");
        for command in [
            "paste_text",
            "get_recording_context",
            "get_recording_window",
            "get_probe_result",
            "get_active_app_context",
            "copy_editor_selection",
        ] {
            let marker = format!("pub async fn {command}(");
            let start = SOURCE.find(&marker).unwrap_or_else(|| {
                panic!(
                    "{command} must be declared `pub async fn`; a sync command runs on the main thread"
                )
            });
            let body = SOURCE[start..]
                .split("#[tauri::command]")
                .next()
                .expect("the command body must exist");

            assert!(
                body.contains("run_off_main_thread"),
                "{command} must run its work through run_off_main_thread"
            );
            if command == "paste_text" || command == "copy_editor_selection" {
                assert!(
                    body.contains("lock_ignoring_poison(&PASTE_LOCK)"),
                    "{command} must hold PASTE_LOCK: it saves and restores the clipboard, and on the blocking pool two of those can overlap"
                );
            }
        }
    }

    #[test]
    fn recording_window_capture_never_waits_on_the_target_application() {
        const SOURCE: &str = include_str!("../context/mod.rs");
        let function = "capture_window_context";
        let marker = format!("pub(crate) fn {function}(");
        let start = SOURCE
            .find(&marker)
            .unwrap_or_else(|| panic!("{function} must exist in context/mod.rs"));
        let body = SOURCE[start..]
            .split("\n}\n")
            .next()
            .expect("the function body must exist");

        assert!(
            body.contains("GetGUIThreadInfo"),
            "the body slice must reach the Win32 capture, or this test proves nothing"
        );
        assert!(
            !body.contains("populate_uia_fields"),
            "{function} must not call UI Automation: it exists so that recording start never waits on the target application"
        );
        assert!(
            !body.to_lowercase().contains("scintilla"),
            "{function} must not read Scintilla: it exists so that recording start never waits on the target application"
        );
    }

    #[test]
    fn probe_marks_win32_only_verdicts_as_decisive() {
        let with_caret = AppContext {
            process_name: "app.exe".to_string(),
            has_caret: true,
            ..Default::default()
        };
        let chromium = AppContext {
            process_name: "chrome.exe".to_string(),
            focus_class: "Chrome_WidgetWin_1".to_string(),
            ..Default::default()
        };

        let decisive = probe_result_for_context(&with_caret, 1, 2);
        let undecided = probe_result_for_context(&chromium, 1, 2);

        assert_eq!(decisive["decisive"], serde_json::json!(true));
        assert_eq!(decisive["editable"], serde_json::json!(true));
        assert_eq!(undecided["decisive"], serde_json::json!(false));
    }

    #[test]
    fn paste_lock_makes_a_second_acquire_wait_until_the_first_guard_is_dropped() {
        let lock = std::sync::Arc::new(Mutex::new(()));
        let first = lock_ignoring_poison(&lock);
        let (acquired, acquired_receiver) = std::sync::mpsc::channel();
        let contender = {
            let lock = std::sync::Arc::clone(&lock);
            std::thread::spawn(move || {
                let _second = lock_ignoring_poison(&lock);
                acquired.send(()).expect("the test must still be listening");
            })
        };

        assert!(
            acquired_receiver
                .recv_timeout(std::time::Duration::from_millis(200))
                .is_err(),
            "a second paste must wait while the first one holds the lock"
        );
        drop(first);
        acquired_receiver
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("the second paste must proceed once the first guard is dropped");
        contender.join().expect("the contender must not panic");
    }

    #[test]
    fn paste_lock_recovers_after_a_paste_panicked_while_holding_it() {
        let lock = std::sync::Arc::new(Mutex::new(()));
        let poisoner = {
            let lock = std::sync::Arc::clone(&lock);
            std::thread::spawn(move || {
                let _guard = lock.lock().expect("a fresh lock must not be poisoned");
                panic!("paste panicked while holding the lock");
            })
        };
        assert!(poisoner.join().is_err());
        assert!(lock.is_poisoned(), "the setup must have poisoned the lock");

        let guard = lock_ignoring_poison(&lock);

        drop(guard);
    }

    #[test]
    fn recording_context_log_line_reports_timing_process_and_text_flag_only() {
        assert_eq!(
            recording_context_log_line(123, "T3 Code (Beta).exe", true),
            "[context] recording_start ms=123 process=T3 Code (Beta).exe text=true"
        );
        assert_eq!(
            recording_context_log_line(0, "", false),
            "[context] recording_start ms=0 process= text=false"
        );
    }
}
