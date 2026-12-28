//! SayIt custom tray menu window.
//!
//! Windows native menus have a system-level minimum width and will not shrink even with shorter labels.
//! We use a pre-created, hidden lightweight WebView window instead. On right-click, we only position
//! and display it, avoiding the latency of creating a WebView on each invocation.

use crate::storage::{BUILTIN_PROMPT_IDS, Storage};
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::Mutex;
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, Position, Size, State, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

pub const TRAY_MENU_LABEL: &str = "tray-menu";
const TRAY_MENU_WIDTH: f64 = 200.0;
/// Keep in sync with tray-menu.css: 2px window margin, 4px padding, 1px border on each side, 1px slack.
const TRAY_MENU_FRAME_HEIGHT: f64 = 15.0;
/// Keep in sync with the fixed 30px item height in tray-menu.css.
const TRAY_MENU_ITEM_HEIGHT: f64 = 30.0;
/// One 1px divider plus its 3px margins above and below.
const TRAY_MENU_DIVIDER_HEIGHT: f64 = 7.0;
/// More presets than this scroll inside the preset list instead of growing the window.
const TRAY_MENU_MAX_VISIBLE_PRESETS: usize = 8;

/// Tray-click position that opened the menu, reused to keep it anchored when switching views.
static TRAY_MENU_ANCHOR: Mutex<Option<(f64, f64)>> = Mutex::new(None);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayMenuPreset {
    id: String,
    name: String,
    builtin: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayMenuSnapshot {
    enabled: bool,
    presets: Vec<TrayMenuPreset>,
    active_preset_id: String,
}

/// Built-in presets live in the frontend, so the tray derives them from their stable ids.
/// Custom presets come from `promptPresets`; built-in prompt overrides do not add rows.
fn tray_presets(value: &Value) -> Vec<TrayMenuPreset> {
    let mut presets: Vec<TrayMenuPreset> = BUILTIN_PROMPT_IDS
        .iter()
        .map(|id| TrayMenuPreset {
            id: (*id).to_string(),
            name: String::new(),
            builtin: true,
        })
        .collect();
    if let Some(rows) = value.as_array() {
        for row in rows {
            let Some(object) = row.as_object() else {
                continue;
            };
            let Some(id) = object.get("id").and_then(Value::as_str) else {
                continue;
            };
            if BUILTIN_PROMPT_IDS.contains(&id) {
                continue;
            }
            let name = object
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default();
            presets.push(TrayMenuPreset {
                id: id.to_string(),
                name: name.to_string(),
                builtin: false,
            });
        }
    }
    presets
}

fn tray_root_menu_height() -> f64 {
    // Open SayIt, AI processing, preset picker, Quit; separated by two dividers.
    TRAY_MENU_FRAME_HEIGHT + TRAY_MENU_ITEM_HEIGHT * 4.0 + TRAY_MENU_DIVIDER_HEIGHT * 2.0
}

fn tray_presets_menu_height(preset_count: usize) -> f64 {
    // Back item, divider, scrollable preset list.
    TRAY_MENU_FRAME_HEIGHT
        + TRAY_MENU_ITEM_HEIGHT
        + TRAY_MENU_DIVIDER_HEIGHT
        + TRAY_MENU_ITEM_HEIGHT * preset_count.min(TRAY_MENU_MAX_VISIBLE_PRESETS) as f64
}

fn build_snapshot(storage: &Storage) -> TrayMenuSnapshot {
    let presets = tray_presets(&storage.get("promptPresets", None));
    let active_preset_id = storage
        .get("activePresetId", None)
        .as_str()
        .filter(|id| !id.is_empty())
        .unwrap_or("intent")
        .to_string();
    TrayMenuSnapshot {
        enabled: current_ai_enabled(storage),
        presets,
        active_preset_id,
    }
}

pub fn create_tray_menu_window(app: &AppHandle) -> tauri::Result<()> {
    if app.get_webview_window(TRAY_MENU_LABEL).is_some() {
        return Ok(());
    }

    let window = WebviewWindowBuilder::new(
        app,
        TRAY_MENU_LABEL,
        WebviewUrl::App("tray-menu.html".into()),
    )
    .title("SayIt")
    .inner_size(TRAY_MENU_WIDTH, tray_root_menu_height())
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .focused(false)
    .visible(false)
    .build()?;

    // Native menus automatically collapse on outside click; replicate this behavior on window blur.
    let window_to_hide = window.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Focused(false)) {
            let _ = window_to_hide.hide();
        }
    });

    Ok(())
}

/// Places the menu adjacent to the tray icon and resizes it for the current view.
fn apply_tray_menu_geometry(
    app: &AppHandle,
    window: &WebviewWindow,
    anchor: (f64, f64),
    menu_height: f64,
) {
    let (anchor_x, anchor_y) = anchor;
    let monitor = app
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .find(|monitor| {
            let origin = monitor.position();
            let size = monitor.size();
            anchor_x >= origin.x as f64
                && anchor_x < (origin.x as f64 + size.width as f64)
                && anchor_y >= origin.y as f64
                && anchor_y < (origin.y as f64 + size.height as f64)
        })
        .or_else(|| app.primary_monitor().ok().flatten());

    let (left, top, right, bottom, scale) = monitor
        .as_ref()
        .map(|monitor| {
            let origin = monitor.position();
            let size = monitor.size();
            (
                origin.x as f64,
                origin.y as f64,
                origin.x as f64 + size.width as f64,
                origin.y as f64 + size.height as f64,
                monitor.scale_factor(),
            )
        })
        .unwrap_or((0.0, 0.0, 1920.0, 1080.0, 1.0));

    let width = TRAY_MENU_WIDTH * scale;
    let height = menu_height * scale;
    let gap = 8.0 * scale;
    let edge = 8.0 * scale;
    let monitor_width = right - left;
    let monitor_height = bottom - top;

    // Compatible with taskbars docked at top, bottom, left, or right. For the common bottom taskbar,
    // the menu's right edge extends slightly past the cursor center, matching the visual anchor
    // of native Windows menus expanding leftward from the tray icon.
    let (mut x, mut y) = if anchor_y >= top + monitor_height * 0.75 {
        (anchor_x - width + 22.0 * scale, anchor_y - height - gap)
    } else if anchor_y <= top + monitor_height * 0.25 {
        (anchor_x - width + 22.0 * scale, anchor_y + gap)
    } else if anchor_x <= left + monitor_width * 0.25 {
        (anchor_x + gap, anchor_y - height / 2.0)
    } else {
        (anchor_x - width - gap, anchor_y - height / 2.0)
    };
    x = x.clamp(left + edge, (right - width - edge).max(left + edge));
    y = y.clamp(top + edge, (bottom - height - edge).max(top + edge));

    let _ = window.set_size(Size::Logical(LogicalSize::new(
        TRAY_MENU_WIDTH,
        menu_height,
    )));
    let _ = window.set_position(Position::Physical(PhysicalPosition::new(
        x.round() as i32,
        y.round() as i32,
    )));
}

/// Display menu adjacent to tray icon. `position` is the global physical coordinates from Tauri.
pub fn show_tray_menu(app: &AppHandle, position: PhysicalPosition<f64>) {
    let Some(window) = app.get_webview_window(TRAY_MENU_LABEL) else {
        log::warn!("[tray-menu] window is missing");
        return;
    };

    let anchor = (position.x, position.y);
    if let Ok(mut last_anchor) = TRAY_MENU_ANCHOR.lock() {
        *last_anchor = Some(anchor);
    }

    let snapshot = build_snapshot(app.state::<Storage>().inner());
    apply_tray_menu_geometry(app, &window, anchor, tray_root_menu_height());
    let _ = window.show();
    let _ = window.set_always_on_top(true);
    let _ = window.set_focus();

    let _ = window.emit("tray-menu-open", snapshot);
}

fn current_ai_enabled(storage: &Storage) -> bool {
    storage.get("aiEnabled", None).as_bool().unwrap_or(true)
}

fn hide_menu(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(TRAY_MENU_LABEL) {
        let _ = window.hide();
    }
}

fn show_main(app: &AppHandle) {
    hide_menu(app);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[tauri::command]
pub fn set_tray_ai_enabled(app: AppHandle, enabled: bool) -> Result<(), String> {
    // The main window toggle handles persistence; here we only push the latest state to the independent tray WebView.
    let _ = app.emit_to(
        TRAY_MENU_LABEL,
        "tray-ai-state",
        json!({ "enabled": enabled }),
    );
    Ok(())
}

#[tauri::command]
pub fn get_tray_menu_snapshot(storage: State<'_, Storage>) -> TrayMenuSnapshot {
    build_snapshot(storage.inner())
}

#[tauri::command]
pub fn tray_set_menu_view(
    app: AppHandle,
    view: String,
    storage: State<'_, Storage>,
) -> Result<(), String> {
    let menu_height = match view.as_str() {
        "root" => tray_root_menu_height(),
        "presets" => {
            let preset_count = tray_presets(&storage.get("promptPresets", None)).len();
            tray_presets_menu_height(preset_count)
        }
        other => return Err(format!("unknown tray menu view: {other}")),
    };
    let anchor = TRAY_MENU_ANCHOR
        .lock()
        .ok()
        .and_then(|anchor| *anchor)
        .ok_or_else(|| "tray menu is not open".to_string())?;
    let window = app
        .get_webview_window(TRAY_MENU_LABEL)
        .ok_or_else(|| "tray menu window is missing".to_string())?;
    apply_tray_menu_geometry(&app, &window, anchor, menu_height);
    Ok(())
}

#[tauri::command]
pub fn tray_switch_preset(app: AppHandle, preset_id: String) -> Result<(), String> {
    if preset_id.trim().is_empty() {
        return Err("preset id is required".to_string());
    }
    hide_menu(&app);
    app.emit("switch-preset", json!({ "presetId": preset_id }))
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn toggle_tray_ai_enabled(app: AppHandle, storage: State<'_, Storage>) -> Result<bool, String> {
    let next = !current_ai_enabled(storage.inner());
    storage
        .set("aiEnabled", &json!(next))
        .map_err(|error| error.to_string())?;

    // The main store synchronizes in-memory and recorder cache; the tray window also immediately refreshes its own UI.
    let _ = app.emit("ai-cleanup-changed", json!({ "enabled": next }));
    let _ = app.emit_to(TRAY_MENU_LABEL, "tray-ai-state", json!({ "enabled": next }));
    log::info!("[tray-menu] AI cleanup toggled to {next}");
    Ok(next)
}

#[tauri::command]
pub fn show_main_from_tray(app: AppHandle) {
    show_main(&app);
}

#[tauri::command]
pub fn hide_tray_menu(app: AppHandle) {
    hide_menu(&app);
}

#[tauri::command]
pub fn quit_from_tray(app: AppHandle) {
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tray_presets_lists_builtins_first_and_skips_builtin_overrides() {
        let presets = json!([
            { "id": "intent", "name": "Intent", "systemPrompt": "en override", "builtinPromptLanguage": "en" },
            { "id": "intent", "name": "Intent", "systemPrompt": "uk override", "builtinPromptLanguage": "uk" },
            { "id": "custom-one", "name": "Meeting notes", "systemPrompt": "Custom prompt" }
        ]);

        let list = tray_presets(&presets);

        assert_eq!(list.len(), BUILTIN_PROMPT_IDS.len() + 1);
        assert_eq!(list[0].id, "intent");
        assert!(list[0].builtin);
        assert_eq!(
            list.last().map(|preset| preset.id.as_str()),
            Some("custom-one")
        );
        assert_eq!(
            list.last().map(|preset| preset.name.as_str()),
            Some("Meeting notes")
        );
        assert!(!list.last().expect("custom preset").builtin);
    }

    #[test]
    fn tray_presets_tolerates_missing_or_malformed_collection() {
        for value in [
            Value::Null,
            json!({}),
            json!("broken"),
            json!([1, null, { "name": "missing id" }]),
        ] {
            let list = tray_presets(&value);

            assert_eq!(list.len(), BUILTIN_PROMPT_IDS.len());
            assert!(list.iter().all(|preset| preset.builtin));
        }
    }

    #[test]
    fn tray_menu_heights_keep_the_root_compact_and_cap_the_preset_list() {
        assert_eq!(tray_root_menu_height(), 149.0);
        assert_eq!(tray_presets_menu_height(0), 52.0);
        assert_eq!(tray_presets_menu_height(6), 232.0);
        assert_eq!(tray_presets_menu_height(7), 262.0);
        assert_eq!(tray_presets_menu_height(8), 292.0);
        assert_eq!(tray_presets_menu_height(30), 292.0);
    }
}
