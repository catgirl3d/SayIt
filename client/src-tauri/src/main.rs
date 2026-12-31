// Prevents additional console window on Windows in release
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod context;
mod defaults;
mod error_protocol;
mod inject;
mod keyboard;
mod locale;
mod logging;
mod models;
mod net_policy;
mod path_guard;
mod providers;
#[cfg(windows)]
mod shortcut_icon;
mod storage;
mod tray_theme;
mod webview_permission;
mod window;
mod window_icon;

use context::ContextDetector;
use keyboard::KeyboardHookManager;
use std::thread;
use storage::Storage;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};
use window::WindowState;

fn browser_args_fingerprint(value: &str) -> String {
    // Stable FNV-1a fingerprint: enough to compare field reports without logging a
    // potentially sensitive inherited proxy argument verbatim.
    let mut hash = 0xcbf29ce484222325u64;
    for byte in value.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

/// Shows a blocking error box before the app exits. SayIt is a GUI app without a console,
/// so a silent `return` would leave the user with no explanation for why it did not start.
#[cfg(windows)]
fn show_unsafe_browser_args_dialog(error: &str) {
    use windows::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};
    use windows::core::HSTRING;

    let message = match locale::system_ui_lang() {
        locale::Lang::Uk => format!(
            "SayIt не може запуститися: змінна середовища WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS небезпечна або не читається:\n\n{error}\n\nВона може вимикати перевірку HTTPS-сертифікатів. Приберіть цю змінну або зайвий параметр і запустіть SayIt знову."
        ),
        locale::Lang::Fr => format!(
            "SayIt ne peut pas démarrer, car la variable d’environnement WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS est dangereuse ou illisible\u{a0}:\n\n{error}\n\nElle peut désactiver la vérification des certificats HTTPS. Supprimez cette variable ou le paramètre problématique, puis relancez SayIt."
        ),
        locale::Lang::En => format!(
            "SayIt cannot start because the WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS environment variable is unsafe or cannot be read:\n\n{error}\n\nIt may turn off HTTPS certificate checks. Remove the variable or the offending switch and start SayIt again."
        ),
    };
    let _ = unsafe {
        MessageBoxW(
            None,
            &HSTRING::from(message),
            &HSTRING::from("SayIt"),
            MB_OK | MB_ICONERROR,
        )
    };
}

#[cfg(not(windows))]
fn show_unsafe_browser_args_dialog(_error: &str) {}

/// Clean up expired audio files based on retention setting.
fn cleanup_expired_audio(storage: &Storage) {
    // The value lives in crate::defaults::AUDIO_RETENTION_DAYS; the
    // rust_defaults_match_frontend_defaults test fails when it drifts from `audioRetentionDays`
    // in the frontend defaults.ts (-1 = keep forever).
    // This used to be hardcoded to 30: when the user had never touched this setting, the UI
    // showed "forever" but recordings were silently deleted after 30 days, with no error and
    // no warning (that is largely why the "correct recognition" entries were disabled).
    let retention_val = storage.get(
        "audioRetentionDays",
        Some(&serde_json::json!(crate::defaults::AUDIO_RETENTION_DAYS)),
    );
    let retention_days = retention_val
        .as_i64()
        .unwrap_or(crate::defaults::AUDIO_RETENTION_DAYS);
    if retention_days < 0 {
        return; // -1 = keep forever
    }

    let cutoff_ms = chrono::Utc::now().timestamp_millis() - retention_days * 24 * 60 * 60 * 1000;
    let audio_dir = dirs::data_local_dir()
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("com.sayit.app")
        .join("audio");

    if !audio_dir.exists() {
        return;
    }

    let mut deleted = 0u32;
    if let Ok(entries) = std::fs::read_dir(&audio_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if let Ok(meta) = std::fs::metadata(&path) {
                if let Ok(modified) = meta.modified() {
                    let mtime_ms = modified
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis() as i64;
                    if mtime_ms < cutoff_ms {
                        if std::fs::remove_file(&path).is_ok() {
                            deleted += 1;
                        }
                    }
                }
            }
        }
    }

    if deleted > 0 {
        log::info!("Audio cleanup: deleted {} expired files", deleted);
    }
}

/// Clean up expired log files based on retention setting.
fn cleanup_expired_logs(storage: &Storage) {
    let retention_val = storage.get(
        "logRetentionDays",
        Some(&serde_json::json!(crate::defaults::LOG_RETENTION_DAYS)),
    );
    let retention_days = retention_val
        .as_i64()
        .unwrap_or(crate::defaults::LOG_RETENTION_DAYS);
    if retention_days <= 0 {
        return;
    }

    let cutoff = chrono::Utc::now() - chrono::Duration::days(retention_days);
    let cutoff_ts = cutoff.timestamp();

    let log_dir = dirs::data_local_dir()
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("com.sayit.app")
        .join("logs");

    if !log_dir.exists() {
        return;
    }

    let mut deleted = 0u32;
    if let Ok(entries) = std::fs::read_dir(&log_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            // 不删除当前日志文件
            if path.file_name().map(|n| n == "sayit.log").unwrap_or(false) {
                continue;
            }
            if let Ok(meta) = std::fs::metadata(&path) {
                if let Ok(modified) = meta.modified() {
                    let mtime = modified
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_secs() as i64;
                    if mtime < cutoff_ts {
                        if std::fs::remove_file(&path).is_ok() {
                            deleted += 1;
                        }
                    }
                }
            }
        }
    }

    if deleted > 0 {
        log::info!("Log cleanup: deleted {} expired files", deleted);
    }
}

/// Predict whether the frontend will be in local mode once its startup migration has run.
///
/// Mirrors `DEFAULTS.workMode` in `services/defaults.ts`, `initProviderFromStore` in
/// `services/transcription/index.ts`, and the branches of `resolveDefaultServerMigration` in
/// `services/defaultServerMigration.ts`.
///
/// Rust starts before that migration, so an absent mode is not necessarily local. It is local
/// once the migration has completed or when onboarding never finished. An onboarded user
/// without a mode is a former default-server user: the migration moves them to server mode
/// (an address is present) or asks them to choose (no address). Both outcomes are non-local,
/// so the address does not matter here.
///
/// A stored mode other than `"server"` or `"cloud_api"` (`"local"`, but also any invalid
/// value) ends in local mode: the migration leaves it alone and `initProviderFromStore`
/// falls back to `DEFAULTS.workMode`.
fn should_preload_local_model(
    work_mode: &serde_json::Value,
    migration_done: &serde_json::Value,
    onboarding_version: &serde_json::Value,
) -> bool {
    if !work_mode.is_null() {
        return !matches!(work_mode.as_str(), Some("server" | "cloud_api"));
    }
    migration_done.as_bool() == Some(true) || !js_truthy(onboarding_version)
}

/// JavaScript truthiness for the values `onboardingVersion` can hold. The migration uses a
/// plain `if (!onboardingVersion)`, so false, 0, an empty string, null, and missing all mean
/// "not onboarded"; arrays and objects are truthy even when empty.
fn js_truthy(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::Null => false,
        serde_json::Value::Bool(value) => *value,
        serde_json::Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        serde_json::Value::String(value) => !value.is_empty(),
        serde_json::Value::Array(_) | serde_json::Value::Object(_) => true,
    }
}

fn main() {
    // Mirror the Rust log facade to sayit.log as well as stderr. This is essential on
    // Windows release builds (`windows_subsystem = "windows"`), where stderr is invisible.
    // It also captures tauri-runtime-wry errors such as the original WebView2 HRESULT.
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info"))
        .format(|buf, record| {
            use std::io::Write;
            let line = format!(
                "[RUST-LOG] level={} target={} {}",
                record.level(),
                record.target(),
                record.args()
            );
            crate::logging::write_log_line(&line);
            writeln!(buf, "{line}")
        })
        .init();

    // ── 全局 panic 钩子（悬浮窗/热键间歇性失效排查埋点）──
    // 生产环境用 windows_subsystem="windows"，没有控制台窗口，任何线程 panic 的
    // 默认输出（stderr）都会直接丢失、无迹可寻。键盘钩子回调、dispatcher 线程等
    // 一旦 panic，对应线程直接退出但主进程不受影响——表现出来就是"Alt 键突然
    // 没反应了，但软件看起来还在正常运行"，与用户反馈的现象高度吻合。
    // 这里把所有 panic 信息（发生位置、线程名、payload）写入 sayit.log，
    // 下次复现后可以直接搜索 "[PANIC]" 定位是哪个线程挂了。
    {
        let default_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |panic_info| {
            let thread = thread::current();
            let thread_name = thread.name().unwrap_or("<unnamed>");
            let location = panic_info
                .location()
                .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
                .unwrap_or_else(|| "<unknown>".to_string());
            let payload = panic_info.payload();
            let msg = if let Some(s) = payload.downcast_ref::<&str>() {
                s.to_string()
            } else if let Some(s) = payload.downcast_ref::<String>() {
                s.clone()
            } else {
                "<non-string panic payload>".to_string()
            };
            crate::logging::write_log_line(&format!(
                "[PANIC] thread={} at={} msg={}",
                thread_name, location, msg,
            ));
            default_hook(panic_info);
        }));
    }

    log::info!(
        "SayIt starting version={} profile={} pid={}",
        env!("CARGO_PKG_VERSION"),
        if cfg!(debug_assertions) {
            "debug"
        } else {
            "release"
        },
        std::process::id(),
    );
    log::info!(
        "Log file: {:?}",
        dirs::data_local_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("."))
            .join("com.sayit.app")
            .join("logs")
            .join("sayit.log")
    );

    // Validate inherited WebView2 arguments before any WebView2 instance is created.
    // Also disable Chromium's background tab/window throttling: SayIt keeps a long-lived
    // WebSocket connection alive via a 30s JS heartbeat even when the window is minimized
    // or not focused. Without these flags, WebView2 throttles setInterval timers in the
    // background, delaying the heartbeat well past the server's idle timeout and causing
    // spurious "idle timeout" disconnects while the app is just sitting idle in the tray.
    let (browser_args_source, browser_args) = match net_policy::browser_args_from_environment() {
        Ok(args) => args,
        Err(error) => {
            log::error!("Unsafe WebView2 browser arguments rejected: {error}");
            show_unsafe_browser_args_dialog(&error);
            return;
        }
    };
    std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", &browser_args);
    log::info!(
        "WebView2 environment userDataDir={:?} argsSource={} argsLen={} argsFingerprint={}",
        dirs::data_local_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("."))
            .join("com.sayit.app")
            .join("EBWebView"),
        browser_args_source,
        browser_args.len(),
        browser_args_fingerprint(&browser_args),
    );

    let db_path = dirs::data_local_dir()
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("com.sayit.app")
        .join("sayit.db");

    let storage = Storage::new(db_path).expect("failed to initialize SQLite storage");

    // One-time migration from Electron app's SQLite database
    if let Err(e) = storage.migrate_from_electron() {
        log::error!("Electron data migration failed: {}", e);
    }

    // Clean up expired audio files on startup
    cleanup_expired_audio(&storage);

    // Clean up expired log files on startup
    cleanup_expired_logs(&storage);

    // Remove temp directories left by a file transcription that crashed before cleanup
    commands::file_transcription::cleanup_stale_temp_directories();

    // Only the explicitly saved backend URL can activate the native TLS exception.
    let backend_url_setting = storage.get("backendBaseUrl", None);
    let tls_policy = net_policy::TlsPolicyState::new(backend_url_setting.as_str());

    // Read PTT setting before moving storage into managed state
    let ptt_setting_val = storage.get("shortcutPTT", None);
    // Fallbacks are defined in crate::defaults.
    let ptt_str = ptt_setting_val
        .as_str()
        .unwrap_or(crate::defaults::SHORTCUT_PTT)
        .to_string();
    let hf_setting_val = storage.get("shortcutHandsFree", None);
    let hf_str = hf_setting_val
        .as_str()
        .unwrap_or(crate::defaults::SHORTCUT_HANDS_FREE)
        .to_string();
    let ai_toggle_setting_val = storage.get("shortcutToggleAi", None);
    let ai_toggle_str = ai_toggle_setting_val
        .as_str()
        .unwrap_or(crate::defaults::SHORTCUT_TOGGLE_AI)
        .to_string();
    log::info!(
        "PTT setting from DB: raw={:?} parsed={:?}",
        ptt_setting_val,
        ptt_str
    );
    log::info!(
        "HF setting from DB: raw={:?} parsed={:?}",
        hf_setting_val,
        hf_str
    );

    // 自定义模型存储目录：启动时读回并设为进程内生效路径（空串 = 用默认）。
    // 必须在任何取模型路径的调用之前设定，且要在 storage 被 move 进 manage 之前读。
    let models_dir_val = storage.get("localAsr.modelsDir", None);
    if let Some(custom_dir) = models_dir_val
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        models::downloader::set_custom_models_dir(Some(std::path::PathBuf::from(custom_dir)));
        log::info!("Custom models dir from DB: {}", custom_dir);
    }

    // 注册 ggml 计算后端（GGUF 本地 ASR 用）。dynamic-backends 构建下不先注册就
    // 加载模型会直接失败，所以必须在任何模型加载之前跑。
    models::gguf_asr::init_backends();

    // 回收上一代 sherpa-onnx 时期的模型权重（新引擎读不了，只白占几百 MB ~ 1 GB）。
    // 放后台线程，不让删除卡住启动。
    models::local_asr::spawn_legacy_reclaim();

    // Local mode: warm the model in the background at startup instead of making the
    // first hotkey press wait hundreds of milliseconds to a few seconds.
    //
    // This predicate mirrors DEFAULTS.workMode in services/defaults.ts and the branches in
    // resolveDefaultServerMigration (services/defaultServerMigration.ts). Rust runs before
    // that migration, so an absent workMode is not necessarily local. A surplus preload is
    // not released later: the frontend unloads the model only when it leaves local mode.
    // Keep this predicate, the frontend default, and the migration branches in sync.
    let work_mode = storage.get("workMode", None);
    let migration_done = storage.get("migration.builtinServerRemoved", None);
    let onboarding_version = storage.get("onboardingVersion", None);
    let preload_local =
        should_preload_local_model(&work_mode, &migration_done, &onboarding_version);
    if preload_local {
        // Fallback lives in crate::defaults::LOCAL_ASR_MODEL_ID; the
        // rust_defaults_match_frontend_defaults test fails when it drifts from
        // DEFAULTS['localAsr.modelId'] in services/defaults.ts. An absent or blank stored
        // value means "the default model", exactly like getSelectedLocalModelId() on the
        // JS side.
        let model_id = storage
            .get("localAsr.modelId", None)
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(crate::defaults::LOCAL_ASR_MODEL_ID)
            .to_string();
        let accelerator = storage
            .get("localAsr.accelerator", None)
            .as_str()
            .unwrap_or(crate::defaults::LOCAL_ASR_ACCELERATOR)
            .to_string();
        std::thread::spawn(move || {
            match models::gguf_asr::preload(&model_id, &accelerator) {
                Ok(()) => log::info!("Startup local model warm-up completed: {}", model_id),
                // 模型没下载是正常情况（新装用户），不当错误刷日志
                Err(e) => log::info!("Startup local model warm-up skipped ({}): {}", model_id, e),
            }
        });
    }

    // Idle-timeout unload: by default the local model stays resident, and the user can pick
    // 10 / 30 / 60 minutes in settings. Exactly one guard thread is always started; 0 means
    // it only watches dynamic configuration and never unloads.
    let idle_minutes = storage
        .get("localAsr.unloadIdleMinutes", None)
        .as_u64()
        .unwrap_or(crate::defaults::LOCAL_ASR_UNLOAD_IDLE_MINUTES);
    models::gguf_asr::spawn_idle_unloader(idle_minutes);

    let window_state = WindowState::new();
    let keyboard_hook = KeyboardHookManager::new();
    let context_detector = ContextDetector::new();
    // Shared by the startup code that attaches the WebView2 PermissionRequested handler and by the
    // page-load hook that removes it once the microphone grant is saved in the WebView2 profile.
    #[cfg(windows)]
    let mic_handler_slot = webview_permission::HandlerSlot::default();
    #[cfg(windows)]
    let page_load_handler_slot = mic_handler_slot.clone();

    tauri::Builder::default()
        // 单实例锁：必须作为第一个插件注册。第二次启动时不新开进程，
        // 而是唤起已有窗口，避免两个客户端同时收全局热键、各插一份文本。
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
                if args.iter().any(|a| a == "--open-about") {
                    let _ = w.emit("open-about", ());
                }
            }
        }))
        .manage(storage)
        .manage(tls_policy.clone())
        .manage(window_state)
        .manage(keyboard_hook)
        .manage(context_detector)
        .manage(commands::system_audio::SystemAudioCaptureState::default())
        .manage(commands::subtitle_transcript::SubtitleTranscriptState::default())
        .on_page_load(move |webview, payload| {
            // Written on every load of the main page: the grant is idempotent, and the page
            // reports the origin it was actually served from.
            #[cfg(windows)]
            if webview.label() == "main"
                && matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
            {
                webview_permission::persist_microphone_grant(webview, &page_load_handler_slot);
            }
            #[cfg(not(windows))]
            let _ = (webview, payload);
        })
        .setup(move |app| {
            // SayIt's main window and lazy overlay share one WebView2 user-data directory.
            // Per-window browser arguments violate WebView2's environment compatibility
            // contract. Fail loudly during startup instead of leaving a half-working app
            // whose main window works but whose overlay can never be created.
            let unsafe_windows = app
                .config()
                .app
                .windows
                .iter()
                .filter_map(|window| {
                    window
                        .additional_browser_args
                        .as_ref()
                        .map(|args| format!("{}(argsLen={})", window.label, args.len()))
                })
                .collect::<Vec<_>>();
            if !unsafe_windows.is_empty() {
                let message = format!(
                    "per-window additionalBrowserArgs is forbidden for shared WebView2 data: {}",
                    unsafe_windows.join(", ")
                );
                log::error!("WebView2 configuration invariant failed: {message}");
                return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, message).into());
            }

            let hook: tauri::State<KeyboardHookManager> = app.state();
            hook.start(app.handle(), &ptt_str, &hf_str, &ai_toggle_str);

            // 每 60s 记录一次键盘钩子健康快照（[ptt-watchdog] 日志行），
            // 用于排查"过一段时间后 Alt 说话没反应"这类间歇性问题：
            // 复现后翻 sayit.log 找最后一次正常快照和第一次异常快照之间的时间窗。
            keyboard::spawn_health_watchdog();

            // Apply the saved window icon, then decide whether to show the main window based on
            // how the app was launched: autostart passes --minimized, so it stays hidden in the
            // tray; a manual launch shows the window (configured visible:false, so it needs an
            // explicit show).
            let launched_minimized = std::env::args().any(|arg| arg == "--minimized");
            // After an automatic update install, the watchdog process relaunches the app with
            // --open-about so it opens on the About page and the user can confirm the update
            // took effect.
            let launched_open_about = std::env::args().any(|arg| arg == "--open-about");
            if let Some(main_window) = app.get_webview_window("main") {
                let storage: tauri::State<Storage> = app.state();
                let variant = window_icon::variant_from_storage(storage.inner());
                if let Err(error) = window_icon::apply_to_window(&main_window, variant) {
                    log::warn!(
                        "[window-icon] failed to set the startup {} icon: {error}",
                        variant.as_str()
                    );
                } else {
                    log::info!("[window-icon] startup icon={}", variant.as_str());
                }
                // The shortcuts may still have the built-in icon although another one is chosen:
                // the choice was made in a version that did not change them, or the installer has
                // created them again.
                #[cfg(windows)]
                {
                    let spawned = std::thread::Builder::new()
                        .name("shortcut-icon".into())
                        .spawn(move || {
                            if let Err(error) = shortcut_icon::apply(variant) {
                                log::warn!(
                                    "[window-icon] failed to update the shortcuts at startup: {error}"
                                );
                            }
                        });
                    if let Err(error) = spawned {
                        log::warn!("[window-icon] failed to start the shortcut thread: {error}");
                    }
                }

                #[cfg(target_os = "windows")]
                {
                    let tls_policy = tls_policy.clone();
                    let dispatch_failure_policy = tls_policy.clone();
                    let initial_snapshot = tls_policy.initial_snapshot();
                    let with_webview_result = main_window.with_webview(move |webview| {
                        use webview2_com::Microsoft::Web::WebView2::Win32::{
                            COREWEBVIEW2_PERMISSION_KIND_CAMERA,
                            COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
                            COREWEBVIEW2_PERMISSION_STATE_ALLOW,
                            COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_ALWAYS_ALLOW,
                            COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_CANCEL,
                            ICoreWebView2_14,
                        };
                        use webview2_com::{
                            PermissionRequestedEventHandler,
                            ServerCertificateErrorDetectedEventHandler,
                        };
                        use windows_core::{Interface, PWSTR};

                        unsafe {
                            let controller = webview.controller();
                            let core = match controller.CoreWebView2() {
                                Ok(core) => core,
                                Err(error) => {
                                    let message =
                                        format!("failed to retrieve WebView2 core interface: {error:?}");
                                    log::error!("{message}");
                                    tls_policy.fail_startup(message);
                                    return;
                                }
                            };

                            // Microphone/camera permission: --auto-accept-camera-and-microphone-capture
                            // only lets capture through; it never makes the permission a persistent
                            // grant, so newer WebView2 builds hide device names and deviceIds from
                            // enumerateDevices (the microphone list in Settings collapses to a single
                            // generic entry). Explicitly allow PermissionRequested so the permission
                            // becomes granted and full device enumeration and selection are restored.
                            // This handler is the guarantee that no permission prompt can appear
                            // before the grant is confirmed. Once the main page has loaded, the
                            // grant is also written into the WebView2 profile
                            // (webview_permission::persist_microphone_grant), and when that write
                            // succeeds this handler is removed: it is answered on the Tauri main
                            // thread, so every getUserMedia waited for it. Any failure of the write
                            // keeps the handler. A failure here is only logged and does not affect
                            // other features; it is independent of TLS readiness.
                            let permission_handler = PermissionRequestedEventHandler::create(
                                Box::new(|_sender, args| {
                                    if let Some(args) = args {
                                        let mut kind = Default::default();
                                        args.PermissionKind(&mut kind)?;
                                        if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                                            || kind == COREWEBVIEW2_PERMISSION_KIND_CAMERA
                                        {
                                            args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                                            if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                                                webview_permission::save_request_in_profile(&args);
                                            }
                                            log::info!(
                                                "WebView2 permission allowed: kind={:?}",
                                                kind
                                            );
                                        }
                                    }
                                    Ok(())
                                }),
                            );
                            let mut permission_token = Default::default();
                            match core.add_PermissionRequested(
                                &permission_handler,
                                &mut permission_token,
                            ) {
                                Ok(_) => {
                                    mic_handler_slot.store(permission_token);
                                    log::info!("WebView2 PermissionRequested handler attached")
                                }
                                Err(error) => log::error!(
                                    "failed to attach PermissionRequested handler: {error:?}"
                                ),
                            }

                            let core14 = match core.cast::<ICoreWebView2_14>() {
                                Ok(core14) => core14,
                                Err(error) => {
                                    let message = format!(
                                        "failed to cast WebView2 core to ICoreWebView2_14: {error:?}"
                                    );
                                    log::error!("{message}");
                                    tls_policy.fail_startup(message);
                                    return;
                                }
                            };

                            let callback_policy = tls_policy.clone();
                            let certificate_handler =
                                ServerCertificateErrorDetectedEventHandler::create(Box::new(
                                    move |_sender, args| {
                                        let Some(args) = args else {
                                            log::error!(
                                                "WebView2 certificate callback received no event args"
                                            );
                                            return Ok(());
                                        };

                                        // Cancel before every fallible operation. An affirmative
                                        // policy decision is the only path that promotes it.
                                        args.SetAction(
                                            COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_CANCEL,
                                        )?;
                                        let mut request_uri = PWSTR::null();
                                        let request_result = args.RequestUri(&mut request_uri);
                                        let request_uri = webview2_com::take_pwstr(request_uri);
                                        let request_uri = match request_result {
                                            Ok(()) => request_uri,
                                            Err(error) => {
                                                log::error!(
                                                    "failed to read WebView2 certificate request URI: {error:?}"
                                                );
                                                return Err(error);
                                            }
                                        };
                                        match callback_policy.with_request_decision(
                                            &request_uri,
                                            |allowed| {
                                                if allowed {
                                                    args.SetAction(
                                                        COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_ALWAYS_ALLOW,
                                                    )
                                                } else {
                                                    Ok(())
                                                }
                                            },
                                        ) {
                                            Some(result) => result,
                                            None => {
                                                log::error!(
                                                    "TLS policy snapshot is unavailable; certificate request denied"
                                                );
                                                Ok(())
                                            }
                                        }
                                    },
                                ));
                            let mut certificate_token = Default::default();
                            if let Err(error) = core14.add_ServerCertificateErrorDetected(
                                &certificate_handler,
                                &mut certificate_token,
                            ) {
                                let message = format!(
                                    "failed to attach WebView2 certificate handler: {error:?}"
                                );
                                log::error!("{message}");
                                tls_policy.fail_startup(message);
                                return;
                            }

                            let startup_policy = tls_policy.clone();
                            if let Err(error) = net_policy::begin_clear_server_certificate_error_actions(
                                core14,
                                move |result| match result {
                                    Ok(()) => {
                                        if let Err(error) = startup_policy
                                            .complete_startup_success(initial_snapshot)
                                        {
                                            log::error!(
                                                "failed to activate saved WebView2 TLS policy: {error}"
                                            );
                                        }
                                    }
                                    Err(error) => {
                                        log::error!("{error}");
                                        startup_policy.fail_startup(error);
                                    }
                                },
                            ) {
                                log::error!("{error}");
                                tls_policy.fail_startup(error);
                            }
                        }
                    });
                    if let Err(error) = with_webview_result {
                        let message = format!("failed to dispatch WebView2 TLS setup: {error}");
                        log::error!("{message}");
                        dispatch_failure_policy.fail_startup(message);
                    }
                }

                if !launched_minimized {
                    // show() 只清 SW_HIDE，不解除最小化（iconic）状态：窗口若以
                    // 最小化状态诞生，只 show 会停在 -32000 的停车位上，看起来"没启动"。
                    // 托盘/单实例路径都是 show + unminimize，这里保持一致。
                    let _ = main_window.show();
                    let _ = main_window.unminimize();
                    let _ = main_window.set_focus();
                    log::info!(
                        "Main window shown (minimized={:?} visible={:?})",
                        main_window.is_minimized().ok(),
                        main_window.is_visible().ok()
                    );
                } else {
                    log::info!("Launched with --minimized, staying hidden in tray");
                }
                if launched_open_about {
                    let _ = main_window.emit("open-about", ());
                }
            } else {
                #[cfg(target_os = "windows")]
                tls_policy.fail_startup("main WebView window is unavailable".to_owned());
            }

            // System tray icon
            {
                // The custom menu window is pre-created and hidden at startup; on
                // right click it is only positioned and shown, so there is no
                // first-open delay.
                commands::tray::create_tray_menu_window(app.handle())?;

                // Each tray image is generated directly from the full-size logo to avoid a second
                // resize (256px -> 32px -> the actual system size). Pick the size closest to the
                // Windows tray slot from the scale factor of the window's monitor. Sources:
                // client/src/assets/999.png (dark taskbar) and client/src/assets/999_dark.png
                // (light taskbar).
                let tray_scale = app
                    .get_webview_window("main")
                    .and_then(|window| window.scale_factor().ok())
                    .unwrap_or(1.0);
                let taskbar_theme = tray_theme::read_current_theme();
                let (tray_icon_bytes, tray_icon_size) =
                    tray_theme::icon_for(taskbar_theme, tray_scale);
                log::info!(
                    "[tray] icon size={}px for scale factor {:.2} theme={}",
                    tray_icon_size,
                    tray_scale,
                    taskbar_theme.as_str()
                );
                let icon = tauri::image::Image::from_bytes(tray_icon_bytes)
                    .expect("failed to load tray icon");

                let _tray = TrayIconBuilder::with_id(tray_theme::TRAY_ICON_ID)
                    .icon(icon)
                    .tooltip("SayIt")
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button,
                            button_state: MouseButtonState::Up,
                            position,
                            ..
                        } = event
                        {
                            match button {
                                MouseButton::Left => {
                                    commands::tray::hide_tray_menu(tray.app_handle().clone());
                                    if let Some(w) = tray.app_handle().get_webview_window("main") {
                                        let _ = w.show();
                                        let _ = w.unminimize();
                                        let _ = w.set_focus();
                                    }
                                }
                                MouseButton::Right => {
                                    commands::tray::show_tray_menu(tray.app_handle(), position);
                                }
                                _ => {}
                            }
                        }
                    })
                    .build(app)?;

                tray_theme::spawn(app.handle().clone(), taskbar_theme, tray_scale);
            }

            // Start WinEvent hook for foreground window monitoring
            let detector: tauri::State<ContextDetector> = app.state();
            detector.start_winevent_hook(app.handle());

            // Register all global shortcuts (hands-free combo + preset-switch shortcuts).
            // Single keys are handled by the keyboard hook, not here.
            {
                let storage: tauri::State<Storage> = app.state();
                commands::shortcuts::register_all_global_shortcuts(app.handle(), storage.inner());
            }

            // 把首次 overlay WebView 的创建成本挪到启动后的空闲时段。延迟执行避免与主窗
            // 首屏、托盘和键盘钩子争抢启动资源；用户若在此之前已开始口述，预热会看到
            // overlay 已存在或正在显示并安全跳过。
            {
                let overlay_app = app.handle().clone();
                let _ = thread::Builder::new()
                    .name("overlay-prewarm".to_string())
                    .spawn(move || {
                        thread::sleep(std::time::Duration::from_millis(1_500));
                        let window_state = overlay_app.state::<WindowState>();
                        window_state.prewarm_overlay(&overlay_app);
                    });
            }

            // 首次安装时自动启用开机自启（仅执行一次）
            {
                use tauri_plugin_autostart::ManagerExt;
                let storage: tauri::State<Storage> = app.state();
                let autostart = app.autolaunch();
                let already_set = storage.get("autoLaunchInitialized", None);
                if already_set.is_null() || already_set.as_str() == Some("") {
                    // 首次运行，注册开机自启并标记（新注册已带 --minimized 参数）
                    let _ = autostart.enable();
                    let flag = serde_json::json!("true");
                    let _ = storage.set("autoLaunchInitialized", &flag);
                    let _ = storage.set("autoLaunchArgsMigrated", &flag);
                    log::info!("Auto-launch enabled on first run");
                } else {
                    // 老用户迁移：旧自启项不带 --minimized 参数，重新注册一次以写入新参数
                    let migrated = storage.get("autoLaunchArgsMigrated", None);
                    if migrated.as_str() != Some("true") {
                        if autostart.is_enabled().unwrap_or(false) {
                            let _ = autostart.disable();
                            let _ = autostart.enable();
                            log::info!("Auto-launch re-registered with --minimized arg");
                        }
                        let _ = storage.set("autoLaunchArgsMigrated", &serde_json::json!("true"));
                    }
                }
            }

            Ok(())
        })
        // Only the plugins the app actually uses are registered. The frontend
        // calls shell (open) and dialog (open/save), granted in
        // capabilities/main.json; global-shortcut, autostart and single-instance
        // are used from Rust. App updates go through our own update commands in
        // commands/updater.rs, not the Tauri updater plugin.
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .invoke_handler(tauri::generate_handler![
            // Store
            commands::storage::store_get,
            commands::storage::store_set,
            commands::storage::store_set_app_settings,
            commands::storage::store_delete,
            commands::storage::store_set_backend_url,
            commands::storage::store_delete_backend_url,
            commands::storage::wait_for_backend_tls_ready,
            commands::storage::usage_record,
            commands::storage::usage_summary,
            commands::storage::usage_clear,
            // History
            commands::storage::history_list,
            commands::storage::history_count,
            commands::storage::history_add,
            commands::storage::history_update,
            commands::storage::history_delete,
            commands::storage::history_set_favorite,
            commands::storage::history_clear,
            // Window
            commands::window::present_overlay,
            commands::window::show_overlay,
            commands::window::hide_overlay,
            commands::window::update_overlay_state,
            commands::window::overlay_ready,
            commands::window::overlay_render_ack,
            commands::window::get_overlay_health,
            commands::window::overlay_pong,
            commands::window::refresh_main_window_icon,
            // Paste / Context
            commands::paste::paste_text,
            commands::paste::get_probe_result,
            commands::paste::get_recording_context,
            commands::paste::copy_editor_selection,
            commands::paste::get_recording_window,
            commands::paste::get_active_app_context,
            commands::paste::copy_text,
            // System
            commands::system::get_client_runtime_info,
            commands::system::get_system_ui_language,
            commands::system::get_auto_launch,
            commands::system::set_auto_launch,
            commands::updater::install_downloaded_update,
            commands::updater::download_update,
            commands::updater::check_update_manifest,
            commands::updater::clear_legacy_update_artifacts,
            commands::system::append_debug_log,
            commands::system::reveal_file_in_folder,
            commands::system::open_folder,
            // Tray
            commands::tray::set_tray_ai_enabled,
            commands::tray::get_tray_menu_snapshot,
            commands::tray::toggle_tray_ai_enabled,
            commands::tray::tray_switch_preset,
            commands::tray::show_main_from_tray,
            commands::tray::hide_tray_menu,
            commands::tray::quit_from_tray,
            // Audio
            commands::audio::save_pcm_as_wav,
            commands::audio::save_recording_to_downloads,
            commands::audio::read_audio_file,
            commands::audio::read_audio_pcm,
            commands::audio::audio_file_exists,
            commands::audio::delete_audio_file,
            // Audio output mute (录音期间静音系统输出，防回采)
            commands::audio_mute::mute_system_output,
            commands::audio_mute::restore_system_output,
            commands::audio_mute::get_mic_mute_state,
            commands::audio_mute::list_capture_endpoints,
            commands::mic_keeper::mic_keeper_hold,
            commands::mic_keeper::mic_keeper_release,
            commands::system_audio::list_system_audio_devices,
            commands::system_audio::start_system_audio_capture,
            commands::system_audio::stop_system_audio_capture,
            // Subtitle transcript journal
            commands::subtitle_transcript::resolve_subtitle_transcript_dir,
            commands::subtitle_transcript::create_subtitle_transcript,
            commands::subtitle_transcript::append_subtitle_transcript,
            commands::subtitle_transcript::close_subtitle_transcript,
            commands::subtitle_transcript::open_subtitle_transcript_folder,
            // Shortcuts
            commands::shortcuts::shortcuts_changed,
            commands::shortcuts::test_shortcut,
            commands::shortcuts::get_ptt_physical_key_states,
            commands::shortcuts::set_escape_action_mode,
            commands::shortcuts::set_ptt_lab_config,
            commands::shortcuts::begin_shortcut_capture,
            commands::shortcuts::end_shortcut_capture,
            // Export
            commands::export::save_text_export,
            commands::export::save_full_export,
            // Backup / Restore (配置与全部数据的导入导出)
            commands::backup::get_backup_directory,
            commands::backup::export_config,
            commands::backup::export_full,
            commands::backup::inspect_config_import,
            commands::backup::import_config,
            commands::backup::import_full,
            commands::backup::restart_app,
            // WebDAV 备份（配置必备，历史/音频可选）
            commands::webdav::webdav_test,
            commands::webdav::webdav_list,
            commands::webdav::webdav_backup_now,
            commands::webdav::webdav_restore,
            // Diagnostics
            commands::diagnostics::get_diagnostics_preview,
            commands::diagnostics::create_public_diagnostics_bundle,
            commands::diagnostics::copy_diagnostics_zip,
            commands::diagnostics::read_log_file,
            commands::diagnostics::open_log_folder,
            // Providers (cloud ASR / AI)
            providers::registry::cloud_polish,
            providers::registry::cloud_transcribe,
            providers::capabilities::asr_hotword_capability_matrix,
            providers::registry::test_ai_connection,
            providers::registry::test_asr_connection,
            providers::registry::list_remote_models,
            // Doubao realtime streaming ASR
            providers::asr_doubao_realtime::doubao_stream_open,
            providers::asr_doubao_realtime::doubao_stream_send,
            providers::asr_doubao_realtime::doubao_stream_finish,
            providers::asr_doubao_realtime::doubao_stream_close,
            // Qwen realtime streaming ASR
            providers::asr_qwen_realtime::qwen_stream_open,
            providers::asr_qwen_realtime::qwen_stream_send,
            providers::asr_qwen_realtime::qwen_stream_finish,
            providers::asr_qwen_realtime::qwen_stream_close,
            // Qwen-Audio-3.0 streaming ASR (DashScope duplex protocol)
            providers::asr_qwen_audio_stream::qwen_audio_stream_open,
            providers::asr_qwen_audio_stream::qwen_audio_stream_send,
            providers::asr_qwen_audio_stream::qwen_audio_stream_finish,
            providers::asr_qwen_audio_stream::qwen_audio_stream_close,
            // Deepgram Nova-3 streaming ASR
            providers::asr_deepgram::deepgram_stream_open,
            providers::asr_deepgram::deepgram_stream_send,
            providers::asr_deepgram::deepgram_stream_finalize,
            providers::asr_deepgram::deepgram_stream_finish,
            providers::asr_deepgram::deepgram_stream_close,
            // Deepgram Flux v2 streaming ASR
            providers::asr_deepgram_flux::deepgram_flux_stream_open,
            providers::asr_deepgram_flux::deepgram_flux_stream_send,
            providers::asr_deepgram_flux::deepgram_flux_stream_finalize,
            providers::asr_deepgram_flux::deepgram_flux_stream_close,
            // Gemini 3.5 Transcribe Live streaming ASR
            providers::asr_gemini_live::gemini_stream_open,
            providers::asr_gemini_live::gemini_stream_send,
            providers::asr_gemini_live::gemini_stream_finish,
            providers::asr_gemini_live::gemini_stream_close,
            // Models (local model management)
            models::registry::list_available_models,
            models::registry::list_downloaded_models,
            models::registry::download_model,
            models::registry::delete_model,
            models::registry::open_models_folder,
            models::registry::open_model_folder,
            models::registry::get_models_dir,
            models::registry::set_models_dir,
            models::local_asr::local_transcribe,
            models::local_asr::preload_local_model,
            models::local_asr::unload_local_model,
            models::local_asr::set_local_model_idle_unload,
            models::local_asr::legacy_models_reclaimed_bytes,
            models::gguf_asr::gguf_asr_diagnostics,
            models::test_audio::run_asr_benchmark,
            models::test_audio::get_test_audio_b64,
            // File transcription
            commands::file_transcription::inspect_transcription_file,
            commands::file_transcription::detect_ffmpeg_directory,
            commands::file_transcription::get_file_transcription_cloud_window_options,
            commands::file_transcription::start_file_transcription,
            commands::file_transcription::get_file_transcription_state,
            commands::file_transcription::cancel_file_transcription,
            commands::file_transcription::retry_file_transcription_export,
        ])
        .on_window_event(|window, event| {
            // 点击关闭按钮时隐藏到托盘，而不是退出
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        // build + run (not plain run): the closure below handles the exit events.
        // ExitRequested can be canceled, which file transcription does to stop its work
        // first. The system output is restored on Exit: it comes only when the app really
        // quits, and it is the only one of the two that a Windows shutdown sends.
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| match event {
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                commands::file_transcription::handle_exit_requested(app_handle, &api, code);
            }
            tauri::RunEvent::Exit => {
                if let Err(error) = commands::audio_mute::restore_system_output() {
                    log::error!("Failed to restore system output on exit: {error}");
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod config_tests {
    use serde_json::Value;

    #[test]
    fn configured_windows_do_not_override_webview2_browser_args() {
        let config: Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("tauri.conf.json must be valid JSON");
        let windows = config
            .pointer("/app/windows")
            .and_then(Value::as_array)
            .expect("tauri.conf.json must define app.windows");

        let offenders = windows
            .iter()
            .filter_map(|window| {
                window
                    .get("additionalBrowserArgs")
                    .filter(|value| !value.is_null())
                    .map(|_| {
                        window
                            .get("label")
                            .and_then(Value::as_str)
                            .unwrap_or("<unknown>")
                    })
            })
            .collect::<Vec<_>>();

        assert!(
            offenders.is_empty(),
            "WebView2 args must be global; per-window overrides found on: {offenders:?}"
        );
    }
}

#[cfg(test)]
mod local_preload_tests {
    use super::should_preload_local_model;
    use serde_json::{Value, json};

    fn preload(work_mode: &Value, migration_done: &Value, onboarding_version: &Value) -> bool {
        should_preload_local_model(work_mode, migration_done, onboarding_version)
    }

    #[test]
    fn explicit_local_mode_preloads() {
        assert!(preload(&json!("local"), &json!(false), &json!(null)));
        assert!(preload(&json!("local"), &json!(true), &json!("1.0.0")));
    }

    #[test]
    fn server_and_cloud_modes_do_not_preload() {
        for mode in [json!("server"), json!("cloud_api")] {
            for migration_done in [json!(null), json!(false), json!(true)] {
                for onboarding in [json!(null), json!(false), json!("1.0.0")] {
                    assert!(!preload(&mode, &migration_done, &onboarding));
                }
            }
        }
    }

    #[test]
    fn invalid_stored_modes_fall_back_to_local() {
        for mode in [json!(""), json!("senior"), json!(false), json!(0)] {
            assert!(preload(&mode, &json!(false), &json!("1.0.0")));
        }
    }

    #[test]
    fn completed_migration_defaults_to_local() {
        assert!(preload(&json!(null), &json!(true), &json!(false)));
        assert!(preload(&json!(null), &json!(true), &json!("1.0.0")));
    }

    #[test]
    fn not_onboarded_defaults_to_local() {
        for onboarding in [json!(null), json!(false), json!(0), json!("")] {
            assert!(preload(&json!(null), &json!(false), &onboarding));
        }
    }

    #[test]
    fn onboarded_user_without_a_mode_waits_for_the_migration() {
        for onboarding in [json!("1.0.0"), json!(1)] {
            assert!(!preload(&json!(null), &json!(false), &onboarding));
        }
    }

    #[test]
    fn migration_flag_must_be_json_true() {
        assert!(!preload(&json!(null), &json!("true"), &json!("1.0.0")));
    }
}

#[cfg(test)]
mod browser_args_fingerprint_tests {
    use super::{browser_args_fingerprint, net_policy};

    #[test]
    fn legacy_browser_args_fingerprint_matches_field_logs() {
        assert_eq!(
            browser_args_fingerprint(net_policy::LEGACY_WEBVIEW2_BROWSER_ARGS),
            "65b8595454e41c50"
        );
        assert_eq!(
            browser_args_fingerprint(net_policy::DEFAULT_WEBVIEW2_BROWSER_ARGS),
            "65d528c5d5fd2796"
        );
    }
}
