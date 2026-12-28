//! SayIt custom tray menu window.
//!
//! Windows native menus have a system-level minimum width and will not shrink even with shorter labels.
//! We use a pre-created, hidden lightweight WebView window instead. On right-click, we only position
//! and display it, avoiding the latency of creating a WebView on each invocation.

use crate::storage::{BUILTIN_PROMPT_IDS, Storage};
use serde::Serialize;
use serde_json::{Value, json};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, Position, Size, State, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

pub const TRAY_MENU_LABEL: &str = "tray-menu";
const TRAY_MENU_WIDTH: f64 = 240.0;
/// Fixed height shared by both views; keep in sync with tray-menu.css. Chrome is 14px
/// (margin, border, padding), leaving 135px: root needs 4*30 + 2*7 + 1px slack, the compact
/// preset picker fits Back 26 + divider 5 + 4*26.
const TRAY_MENU_HEIGHT: f64 = 149.0;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayMenuPreset {
    id: String,
    name: String,
    builtin: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    shortcut: Option<String>,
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
fn tray_presets(value: &Value, preset_shortcuts: &Value) -> Vec<TrayMenuPreset> {
    let mut presets: Vec<TrayMenuPreset> = BUILTIN_PROMPT_IDS
        .iter()
        .map(|id| TrayMenuPreset {
            id: (*id).to_string(),
            name: String::new(),
            builtin: true,
            shortcut: tray_shortcut(preset_shortcuts, id),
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
                shortcut: tray_shortcut(preset_shortcuts, id),
            });
        }
    }
    presets
}

/// Matches the registration rule in `shortcuts.rs`: only non-empty combinations with a `+` exist
/// as registered accelerators.
fn tray_shortcut(preset_shortcuts: &Value, preset_id: &str) -> Option<String> {
    preset_shortcuts
        .get(preset_id)
        .and_then(Value::as_str)
        .filter(|accelerator| !accelerator.is_empty() && accelerator.contains('+'))
        .map(str::to_string)
}

/// Hidden ids come from the settings list; a missing or malformed list hides nothing. The active
/// preset always stays in the list so its check mark remains visible.
fn visible_tray_presets(
    presets: Vec<TrayMenuPreset>,
    hidden_preset_ids: &Value,
    active_preset_id: &str,
) -> Vec<TrayMenuPreset> {
    let Some(rows) = hidden_preset_ids.as_array() else {
        return presets;
    };
    if !rows.iter().all(Value::is_string) {
        return presets;
    }
    let hidden_ids: Vec<&str> = rows.iter().filter_map(Value::as_str).collect();
    presets
        .into_iter()
        .filter(|preset| preset.id == active_preset_id || !hidden_ids.contains(&preset.id.as_str()))
        .collect()
}

fn build_snapshot(storage: &Storage) -> TrayMenuSnapshot {
    let active_preset_id = storage
        .get("activePresetId", None)
        .as_str()
        .filter(|id| !id.is_empty())
        .unwrap_or("intent")
        .to_string();
    let presets = tray_presets(
        &storage.get("promptPresets", None),
        &storage.get("presetShortcuts", None),
    );
    let presets = visible_tray_presets(
        presets,
        &storage.get("trayHiddenPresetIds", None),
        &active_preset_id,
    );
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
    .inner_size(TRAY_MENU_WIDTH, TRAY_MENU_HEIGHT)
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
            hide_menu_window(&window_to_hide);
        }
    });

    Ok(())
}

/// Places the menu adjacent to the tray icon using its fixed size.
fn apply_tray_menu_geometry(app: &AppHandle, window: &WebviewWindow, anchor: (f64, f64)) {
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
    let height = TRAY_MENU_HEIGHT * scale;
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
        TRAY_MENU_HEIGHT,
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

    let snapshot = build_snapshot(app.state::<Storage>().inner());
    apply_tray_menu_geometry(app, &window, (position.x, position.y));
    let _ = window.show();
    let _ = window.set_always_on_top(true);
    let _ = window.set_focus();

    let _ = window.emit("tray-menu-open", snapshot);
}

fn current_ai_enabled(storage: &Storage) -> bool {
    storage.get("aiEnabled", None).as_bool().unwrap_or(true)
}

fn hide_menu_window(window: &WebviewWindow) {
    let _ = window.hide();
    let _ = window.emit("tray-menu-hidden", json!({}));
}

fn hide_menu(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(TRAY_MENU_LABEL) {
        hide_menu_window(&window);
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
    use std::path::PathBuf;

    #[test]
    fn snapshot_reads_shortcuts_and_hidden_presets_from_the_settings() {
        let storage = Storage::new(PathBuf::from(":memory:")).expect("in-memory storage");
        for (key, value) in [
            ("presetShortcuts", json!({ "intent": "Alt+1" })),
            ("trayHiddenPresetIds", json!(["faithful", "casual"])),
            ("activePresetId", json!("casual")),
        ] {
            storage.set(key, &value).expect("save setting");
        }

        let snapshot = build_snapshot(&storage);

        let find = |id: &str| snapshot.presets.iter().find(|preset| preset.id == id);
        let intent = find("intent").expect("visible preset");
        assert_eq!(intent.shortcut.as_deref(), Some("Alt+1"));
        assert!(find("faithful").is_none());
        assert!(find("casual").is_some());
    }

    #[test]
    fn tray_presets_lists_builtins_first_and_skips_builtin_overrides() {
        let presets = json!([
            { "id": "intent", "name": "Intent", "systemPrompt": "en override", "builtinPromptLanguage": "en" },
            { "id": "intent", "name": "Intent", "systemPrompt": "uk override", "builtinPromptLanguage": "uk" },
            { "id": "custom-one", "name": "Meeting notes", "systemPrompt": "Custom prompt" }
        ]);

        let list = tray_presets(&presets, &Value::Null);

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
            let list = tray_presets(&value, &Value::Null);

            assert_eq!(list.len(), BUILTIN_PROMPT_IDS.len());
            assert!(list.iter().all(|preset| preset.builtin));
        }
    }

    #[test]
    fn tray_presets_attach_shortcuts_to_builtin_and_custom_presets() {
        let presets = json!([
            { "id": "custom-one", "name": "Meeting notes", "systemPrompt": "Custom prompt" }
        ]);
        let shortcuts = json!({
            "intent": "Alt+1",
            "custom-one": "Ctrl+Shift+2"
        });

        let list = tray_presets(&presets, &shortcuts);

        assert_eq!(list[0].id, "intent");
        assert_eq!(list[0].shortcut.as_deref(), Some("Alt+1"));
        let custom = list.last().expect("custom preset");
        assert_eq!(custom.id, "custom-one");
        assert_eq!(custom.shortcut.as_deref(), Some("Ctrl+Shift+2"));
        assert!(
            list.iter()
                .filter(|preset| preset.id != "intent" && preset.id != "custom-one")
                .all(|preset| preset.shortcut.is_none())
        );

        let with_shortcut = serde_json::to_value(&list[0]).expect("serialize preset");
        assert_eq!(with_shortcut.get("shortcut"), Some(&json!("Alt+1")));
        let without_shortcut = serde_json::to_value(&list[1]).expect("serialize preset");
        assert!(without_shortcut.get("shortcut").is_none());
    }

    #[test]
    fn tray_presets_ignore_empty_and_single_key_shortcuts() {
        let presets = json!([
            { "id": "custom-one", "name": "Meeting notes", "systemPrompt": "Custom prompt" }
        ]);
        let shortcuts = json!({ "intent": "", "custom-one": "Alt" });

        let list = tray_presets(&presets, &shortcuts);

        assert!(list.iter().all(|preset| preset.shortcut.is_none()));
    }

    #[test]
    fn tray_presets_ignore_malformed_shortcut_maps() {
        let presets = json!([
            { "id": "custom-one", "name": "Meeting notes", "systemPrompt": "Custom prompt" }
        ]);
        for shortcuts in [
            json!(["Alt+1"]),
            json!("broken"),
            Value::Null,
            json!({ "intent": 42 }),
            json!({ "custom-one": { "keys": "Alt+1" } }),
        ] {
            let list = tray_presets(&presets, &shortcuts);
            assert!(list.iter().all(|preset| preset.shortcut.is_none()));
        }
    }

    #[test]
    fn visible_tray_presets_hides_listed_presets_except_the_active_one() {
        let presets = vec![
            TrayMenuPreset {
                id: "intent".to_string(),
                name: String::new(),
                builtin: true,
                shortcut: None,
            },
            TrayMenuPreset {
                id: "faithful".to_string(),
                name: String::new(),
                builtin: true,
                shortcut: None,
            },
            TrayMenuPreset {
                id: "custom-one".to_string(),
                name: "Meeting notes".to_string(),
                builtin: false,
                shortcut: None,
            },
        ];
        let hidden = json!(["faithful", "custom-one"]);

        let visible = visible_tray_presets(presets.clone(), &hidden, "faithful");
        let ids: Vec<&str> = visible.iter().map(|preset| preset.id.as_str()).collect();
        assert_eq!(ids, vec!["intent", "faithful"]);

        let visible = visible_tray_presets(presets.clone(), &hidden, "intent");
        let ids: Vec<&str> = visible.iter().map(|preset| preset.id.as_str()).collect();
        assert_eq!(ids, vec!["intent"]);
    }

    #[test]
    fn visible_tray_presets_ignores_missing_or_malformed_hidden_lists() {
        let presets = vec![
            TrayMenuPreset {
                id: "intent".to_string(),
                name: String::new(),
                builtin: true,
                shortcut: None,
            },
            TrayMenuPreset {
                id: "faithful".to_string(),
                name: String::new(),
                builtin: true,
                shortcut: None,
            },
        ];
        for hidden in [
            Value::Null,
            json!({}),
            json!("broken"),
            json!(["faithful", 1]),
        ] {
            let visible = visible_tray_presets(presets.clone(), &hidden, "intent");
            assert_eq!(visible.len(), presets.len());
        }
    }
}
