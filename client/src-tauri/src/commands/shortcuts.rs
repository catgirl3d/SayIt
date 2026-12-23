use crate::keyboard::KeyboardHookManager;
use crate::storage::Storage;
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

#[tauri::command]
pub fn set_escape_action_mode(mode: String, token: u64) -> Result<(), String> {
    crate::keyboard::set_escape_action_mode(&mode, token)
}

#[tauri::command]
pub fn shortcuts_changed(
    app: AppHandle,
    storage: State<Storage>,
    hook: State<KeyboardHookManager>,
) {
    // Read settings
    let ptt_str = shortcut_setting(&storage, "shortcutPTT", crate::defaults::SHORTCUT_PTT);
    let hf_key = shortcut_setting(
        &storage,
        "shortcutHandsFree",
        crate::defaults::SHORTCUT_HANDS_FREE,
    );
    let ai_toggle_key = shortcut_setting(
        &storage,
        "shortcutToggleAi",
        crate::defaults::SHORTCUT_TOGGLE_AI,
    );

    // Reconfigure PTT + hands-free + AI cleanup single-key/mouse hook
    hook.reconfigure(&app, &ptt_str, &hf_key, &ai_toggle_key);

    // Re-register every global shortcut: hands-free combos, AI-cleanup toggle, Ask AI, translate
    // and presets.
    register_all_global_shortcuts(&app, storage.inner());
}

/// Reads a shortcut setting, falling back to its default.
/// Fallbacks are defined in crate::defaults.
fn shortcut_setting(storage: &Storage, key: &str, default: &str) -> String {
    storage
        .get(key, None)
        .as_str()
        .unwrap_or(default)
        .to_string()
}

/// Registers a global key combination that calls `handler` when it is pressed and when its main key
/// is released. An empty accelerator or one without `+` is skipped: single keys are handled by the
/// low-level keyboard hook.
fn register_combo(
    app: &AppHandle,
    accelerator: &str,
    name: &str,
    handler: impl Fn(&AppHandle, &Shortcut, ShortcutState) + Send + Sync + 'static,
) {
    if accelerator.is_empty() || !accelerator.contains('+') {
        return;
    }
    if let Err(e) = app
        .global_shortcut()
        .on_shortcut(accelerator, move |app, shortcut, key_event| {
            handler(app, shortcut, key_event.state)
        })
    {
        log::warn!(
            "Failed to register {} shortcut '{}': {}",
            name,
            accelerator,
            e
        );
    } else {
        log::info!("Registered {} shortcut: {}", name, accelerator);
    }
}

/// Handler for a combination that acts once per press.
fn emit_on_press(
    event: &'static str,
) -> impl Fn(&AppHandle, &Shortcut, ShortcutState) + Send + Sync + 'static {
    move |app, _shortcut, state| {
        if state == ShortcutState::Pressed {
            emit_global_shortcut(app, event);
        }
    }
}

/// Handler for the Ask AI combination, which records while its main key is held.
fn emit_ask_hold(app: &AppHandle, shortcut: &Shortcut, state: ShortcutState) {
    match state {
        ShortcutState::Pressed => {
            crate::keyboard::hold_combo_key(&shortcut.key.to_string());
            emit_global_shortcut(app, "ask-down");
        }
        ShortcutState::Released => {
            crate::keyboard::release_combo_key();
            emit_global_shortcut(app, "ask-up");
        }
    }
}

/// Handler for the translate combination, which acts once per press. Its main key is held until the
/// release too, so that letting go of Ctrl first cannot type over the selected text.
fn emit_translate_press(app: &AppHandle, shortcut: &Shortcut, state: ShortcutState) {
    match state {
        ShortcutState::Pressed => {
            crate::keyboard::hold_combo_key(&shortcut.key.to_string());
            emit_global_shortcut(app, "translate-selection");
        }
        ShortcutState::Released => crate::keyboard::release_combo_key(),
    }
}

fn emit_global_shortcut(app: &AppHandle, event: &str) {
    let _ = app.emit(event, serde_json::json!({ "source": "globalShortcut" }));
}

/// Centrally registers every global shortcut: hands-free combos, the AI-cleanup toggle, Ask AI,
/// translation of the selection and prompt-preset switches.
///
/// `unregister_all` clears every registered global shortcut, so all of these must be
/// re-registered together in one place; otherwise one group silently wipes out another.
/// Single-key PTT and hands-free bindings do not pass through here; the low-level keyboard
/// hook handles them.
pub fn register_all_global_shortcuts(app: &AppHandle, storage: &Storage) {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    // Hands-free key combination
    let hf_key = shortcut_setting(
        storage,
        "shortcutHandsFree",
        crate::defaults::SHORTCUT_HANDS_FREE,
    );
    register_combo(
        app,
        &hf_key,
        "hands-free",
        emit_on_press("toggle-hands-free"),
    );

    // The AI-cleanup toggle shortcut is registered only when it is non-empty. The empty default
    // means an upgrade never grabs a global combo the user already owns; see
    // crate::defaults::SHORTCUT_TOGGLE_AI.
    let ai_toggle_key = shortcut_setting(
        storage,
        "shortcutToggleAi",
        crate::defaults::SHORTCUT_TOGGLE_AI,
    );
    register_combo(
        app,
        &ai_toggle_key,
        "AI cleanup",
        emit_on_press("toggle-ai-cleanup"),
    );

    // Ask AI shortcut: like the AI-cleanup toggle, it stays unregistered until the user sets a
    // non-empty key combination.
    let ask_key = shortcut_setting(storage, "shortcutAsk", crate::defaults::SHORTCUT_ASK);
    register_combo(app, &ask_key, "Ask AI", emit_ask_hold);

    // Translate shortcut: unregistered until the user sets it, like the Ask AI one.
    let translate_key = shortcut_setting(
        storage,
        "shortcutTranslate",
        crate::defaults::SHORTCUT_TRANSLATE,
    );
    register_combo(app, &translate_key, "translate", emit_translate_press);

    // Prompt-preset switches: presetShortcuts = { presetId: accelerator }
    let preset_map = storage.get("presetShortcuts", None);
    if let Some(obj) = preset_map.as_object() {
        for (preset_id, val) in obj {
            let accel = match val.as_str() {
                Some(s) if !s.is_empty() && s.contains('+') => s.to_string(),
                _ => continue,
            };
            let pid = preset_id.clone();
            let accel_for_log = accel.clone();
            if let Err(e) = gs.on_shortcut(accel.as_str(), move |app, _shortcut, event| {
                // 只在按下时触发一次，避免松开时重复触发
                if event.state == ShortcutState::Pressed {
                    let _ = app.emit(
                        "switch-preset",
                        serde_json::json!({ "presetId": pid.clone() }),
                    );
                }
            }) {
                log::warn!(
                    "Failed to register preset shortcut '{}' for '{}': {}",
                    accel_for_log,
                    preset_id,
                    e
                );
            }
        }
    }
}

/// 探测快捷键是否可用。
/// - 单键（不含 '+'）由底层键盘钩子处理，任意单键都可用 → 返回 true。
/// - 组合键通过 global_shortcut 试注册探测：注册成功说明系统未被其他
///   （使用 RegisterHotKey 的）程序占用，随即注销并返回 true；失败返回 false。
///
/// 注意：此探测只能发现"用 RegisterHotKey 注册的程序"造成的冲突，
/// 无法发现用底层键盘钩子（如本应用自身、部分输入法/工具）占用的键——
/// 这是 Windows API 的固有限制。
#[tauri::command]
pub fn get_ptt_physical_key_states(codes: Vec<String>) -> Vec<bool> {
    crate::keyboard::ptt_physical_key_states(&codes)
}

#[tauri::command]
pub fn test_shortcut(
    app: AppHandle,
    storage: State<Storage>,
    accelerator: String,
) -> Result<bool, String> {
    if !accelerator.contains('+') {
        return Ok(true);
    }

    let gs = app.global_shortcut();

    // 先清空本应用自己的全部注册，避免把“自己已占用同一组合键”误判成冲突。
    // （直接用 is_registered 判断不可靠：字符串与内部 Shortcut 可能不一致。）
    let _ = gs.unregister_all();

    let available = match gs.register(accelerator.as_str()) {
        Ok(_) => {
            let _ = gs.unregister(accelerator.as_str());
            true
        }
        Err(e) => {
            log::info!(
                "[shortcut] Failed to register '{}'; another app may already use it: {}",
                accelerator,
                e
            );
            false
        }
    };

    // Restore all of this app's own registrations (hands-free, AI toggle, Ask AI, translate and
    // presets).
    register_all_global_shortcuts(&app, storage.inner());

    Ok(available)
}

/// 打开"录制捕获"模式：设置页开始录制快捷键时调用。开启后：
/// - 底层鼠标钩子把下一个侧键按下吞掉（避免 webview 把它当"后退"导航）并通过
///   `mouse-shortcut-captured` 事件回报给前端用于绑定；
/// - 键盘钩子放行 PTT/免提单键，不再触发录音（否则按到已绑定的键会直接开始口述）；
/// - 注销全部 global_shortcut。RegisterHotKey 注册的组合键会被系统直接吞掉、送不到
///   webview，不注销的话按已绑定的组合键只会触发它自己，永远录不进新设置。
#[tauri::command]
pub fn begin_shortcut_capture(app: AppHandle) {
    crate::keyboard::set_shortcut_capture(true);
    let _ = app.global_shortcut().unregister_all();
}

/// 关闭录制捕获模式（录制结束/取消时调用），并恢复全部 global_shortcut 注册。
#[tauri::command]
pub fn end_shortcut_capture(app: AppHandle, storage: State<Storage>) {
    crate::keyboard::set_shortcut_capture(false);
    register_all_global_shortcuts(&app, storage.inner());
}

/// PTT Lab: start/stop a dedicated keyboard hook for the lab test key (right Ctrl).
/// Completely independent from the main PTT hook — does not interfere with recording.
#[tauri::command]
pub fn set_ptt_lab_config(data: Value, app: AppHandle) -> Result<(), String> {
    let enabled = data
        .get("enabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    log::info!(
        "[ptt-lab] set_ptt_lab_config called, enabled={}, data={}",
        enabled,
        data
    );

    #[cfg(windows)]
    {
        use std::sync::Mutex;
        use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
        use std::thread;

        // Static state for the lab hook thread
        static LAB_RUNNING: AtomicBool = AtomicBool::new(false);
        static LAB_THREAD_ID: AtomicU32 = AtomicU32::new(0);
        static LAB_APP: Mutex<Option<AppHandle>> = Mutex::new(None);

        // Stop existing lab hook if running
        if LAB_RUNNING.load(Ordering::SeqCst) {
            let tid = LAB_THREAD_ID.load(Ordering::SeqCst);
            if tid != 0 {
                unsafe {
                    use windows::Win32::Foundation::{LPARAM, WPARAM};
                    use windows::Win32::UI::WindowsAndMessaging::PostThreadMessageW;
                    const WM_QUIT: u32 = 0x0012;
                    let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
                }
            }
            LAB_RUNNING.store(false, Ordering::SeqCst);
            LAB_THREAD_ID.store(0, Ordering::SeqCst);
            *LAB_APP.lock().unwrap() = None;
            // Small delay to let old thread exit
            thread::sleep(std::time::Duration::from_millis(100));
            log::info!("[ptt-lab] stopped lab hook");
        }

        if !enabled {
            return Ok(());
        }

        // Parse the VK code — default to right Ctrl (0xA3)
        let vk_code: u32 = data
            .get("vkCode")
            .and_then(|v| v.as_u64())
            .map(|v| v as u32)
            .unwrap_or(0xA3); // VK_RCONTROL

        *LAB_APP.lock().unwrap() = Some(app.clone());
        LAB_RUNNING.store(true, Ordering::SeqCst);

        thread::spawn(move || {
            use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
            use windows::Win32::System::Threading::GetCurrentThreadId;
            use windows::Win32::UI::WindowsAndMessaging::{
                CallNextHookEx, DispatchMessageW, GetMessageW, KBDLLHOOKSTRUCT, MSG,
                SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx, WH_KEYBOARD_LL,
                WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP,
            };

            // Thread-local state
            thread_local! {
                static LAB_VK: std::cell::Cell<u32> = std::cell::Cell::new(0xA3);
                static LAB_KEY_DOWN: std::cell::Cell<bool> = std::cell::Cell::new(false);
            }

            LAB_VK.with(|v| v.set(vk_code));

            unsafe extern "system" fn lab_keyboard_proc(
                n_code: i32,
                w_param: WPARAM,
                l_param: LPARAM,
            ) -> LRESULT {
                if n_code >= 0 {
                    let kb = &*(l_param.0 as *const KBDLLHOOKSTRUCT);
                    let vk = kb.vkCode;
                    let msg = w_param.0 as u32;

                    let is_lab_key = LAB_VK.with(|v| vk == v.get());
                    if is_lab_key {
                        let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
                        let is_up = msg == WM_KEYUP || msg == WM_SYSKEYUP;

                        if is_down && !LAB_KEY_DOWN.with(|v| v.get()) {
                            LAB_KEY_DOWN.with(|v| v.set(true));
                            if let Some(app) = LAB_APP.lock().ok().and_then(|g| g.clone()) {
                                let _ = app.emit(
                                    "ptt-lab-event",
                                    serde_json::json!({
                                        "phase": "down",
                                        "vk": vk,
                                        "timestamp": chrono::Utc::now().timestamp_millis(),
                                    }),
                                );
                            }
                            return LRESULT(1); // consume
                        }

                        if is_up && LAB_KEY_DOWN.with(|v| v.get()) {
                            LAB_KEY_DOWN.with(|v| v.set(false));
                            if let Some(app) = LAB_APP.lock().ok().and_then(|g| g.clone()) {
                                let _ = app.emit(
                                    "ptt-lab-event",
                                    serde_json::json!({
                                        "phase": "up",
                                        "vk": vk,
                                        "timestamp": chrono::Utc::now().timestamp_millis(),
                                    }),
                                );
                            }
                            return LRESULT(1); // consume
                        }

                        // Consume repeat downs too
                        if is_down || is_up {
                            return LRESULT(1);
                        }
                    }
                }
                CallNextHookEx(None, n_code, w_param, l_param)
            }

            unsafe {
                let tid = GetCurrentThreadId();
                LAB_THREAD_ID.store(tid, Ordering::SeqCst);
                log::info!(
                    "[ptt-lab] hook thread started, tid={}, vk=0x{:X}",
                    tid,
                    vk_code
                );

                let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(lab_keyboard_proc), None, 0);
                let hook = match hook {
                    Ok(h) => h,
                    Err(e) => {
                        log::error!("[ptt-lab] SetWindowsHookExW failed: {}", e);
                        LAB_RUNNING.store(false, Ordering::SeqCst);
                        return;
                    }
                };

                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }

                let _ = UnhookWindowsHookEx(hook);
                LAB_RUNNING.store(false, Ordering::SeqCst);
                LAB_THREAD_ID.store(0, Ordering::SeqCst);
                log::info!("[ptt-lab] hook thread exited");
            }
        });
    }

    Ok(())
}
