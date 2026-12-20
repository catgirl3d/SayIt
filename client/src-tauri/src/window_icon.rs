//! App icon chosen in Appearance, as applied to the running main window.
//!
//! The icon embedded in the executable is fixed at build time, so the setting switches the icon
//! of the window through `set_icon`. That is enough only while no shortcut launches the
//! executable: in an installed build the taskbar shows the shortcut's icon instead, see
//! `shortcut_icon`.

use crate::storage::Storage;

const WINDOW_ICON_SETTING_KEY: &str = "ui.windowIcon";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowIconVariant {
    Square,
    Plain,
}

impl WindowIconVariant {
    /// Reads the stored value, falling back to `crate::defaults::WINDOW_ICON` for a missing or
    /// unknown value.
    pub fn from_setting(value: Option<&str>) -> Self {
        let raw = value.unwrap_or(crate::defaults::WINDOW_ICON);
        Self::parse(raw).unwrap_or_else(|| {
            log::warn!(
                "[window-icon] unsupported {WINDOW_ICON_SETTING_KEY} value {raw:?}; using {}",
                crate::defaults::WINDOW_ICON
            );
            Self::parse(crate::defaults::WINDOW_ICON)
                .expect("crate::defaults::WINDOW_ICON must name a supported window icon")
        })
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "square" => Some(Self::Square),
            "plain" => Some(Self::Plain),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Square => "square",
            Self::Plain => "plain",
        }
    }

    pub fn bytes(self) -> &'static [u8] {
        match self {
            Self::Square => include_bytes!("../icons/icon.ico"),
            Self::Plain => include_bytes!("../icons/icon-plain.ico"),
        }
    }
}

pub fn variant_from_storage(storage: &Storage) -> WindowIconVariant {
    let value = storage.get(WINDOW_ICON_SETTING_KEY, None);
    WindowIconVariant::from_setting(value.as_str())
}

pub fn apply_to_window(
    window: &tauri::WebviewWindow,
    variant: WindowIconVariant,
) -> Result<(), String> {
    let icon = tauri::image::Image::from_bytes(variant.bytes()).map_err(|error| {
        format!(
            "failed to decode the {} window icon: {error}",
            variant.as_str()
        )
    })?;
    window.set_icon(icon).map_err(|error| {
        format!(
            "failed to set the {} window icon: {error}",
            variant.as_str()
        )
    })
}

pub fn apply_saved_icon(
    app: &tauri::AppHandle,
    storage: &Storage,
) -> Result<WindowIconVariant, String> {
    use tauri::Manager;

    let variant = variant_from_storage(storage);
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window is unavailable".to_string())?;
    apply_to_window(&window, variant)?;
    Ok(variant)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_known_variants_and_falls_back_to_the_default() {
        assert_eq!(
            WindowIconVariant::from_setting(Some("square")),
            WindowIconVariant::Square
        );
        assert_eq!(
            WindowIconVariant::from_setting(Some("plain")),
            WindowIconVariant::Plain
        );
        assert_eq!(
            WindowIconVariant::from_setting(None),
            WindowIconVariant::from_setting(Some(crate::defaults::WINDOW_ICON))
        );
        assert_eq!(
            WindowIconVariant::from_setting(Some("")),
            WindowIconVariant::from_setting(None)
        );
        assert_eq!(
            WindowIconVariant::from_setting(Some("transparent")),
            WindowIconVariant::from_setting(None)
        );
    }

    #[test]
    fn default_setting_names_a_known_variant() {
        assert_eq!(
            WindowIconVariant::from_setting(Some(crate::defaults::WINDOW_ICON)).as_str(),
            crate::defaults::WINDOW_ICON
        );
    }

    #[test]
    fn both_icons_decode_and_differ() {
        let square = tauri::image::Image::from_bytes(WindowIconVariant::Square.bytes())
            .expect("square window icon must decode");
        let plain = tauri::image::Image::from_bytes(WindowIconVariant::Plain.bytes())
            .expect("plain window icon must decode");
        assert_ne!(square.rgba(), plain.rgba());
    }
}
