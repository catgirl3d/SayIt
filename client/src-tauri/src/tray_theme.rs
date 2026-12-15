//! Tray icon that follows the Windows taskbar theme.
//!
//! The registry is read directly instead of asking Tauri for the theme. The taskbar color follows
//! `SystemUsesLightTheme` (the "Windows mode" setting), while Tauri's `theme()` and
//! `WindowEvent::ThemeChanged` follow `AppsUseLightTheme` (the "app mode" setting). In the Custom
//! color mode the two differ, and changing only the Windows mode raises no Tauri event.

use tauri::AppHandle;

pub const TRAY_ICON_ID: &str = "sayit-tray";

#[cfg(windows)]
const PERSONALIZE_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskbarTheme {
    Light,
    Dark,
}

impl TaskbarTheme {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Dark => "dark",
        }
    }
}

/// `None` means the value is missing: Windows versions without it only have a dark taskbar.
fn theme_for_value(value: Option<u32>) -> TaskbarTheme {
    match value {
        Some(0) | None => TaskbarTheme::Dark,
        Some(_) => TaskbarTheme::Light,
    }
}

pub fn icon_for(theme: TaskbarTheme, scale: f64) -> (&'static [u8], u32) {
    let (light_bytes, dark_bytes, size): (&'static [u8], &'static [u8], u32) = if scale >= 1.75 {
        (
            include_bytes!("../icons/tray-32-on-light.png"),
            include_bytes!("../icons/tray-32.png"),
            32,
        )
    } else if scale >= 1.375 {
        (
            include_bytes!("../icons/tray-24-on-light.png"),
            include_bytes!("../icons/tray-24.png"),
            24,
        )
    } else if scale >= 1.125 {
        (
            include_bytes!("../icons/tray-20-on-light.png"),
            include_bytes!("../icons/tray-20.png"),
            20,
        )
    } else {
        (
            include_bytes!("../icons/tray-16-on-light.png"),
            include_bytes!("../icons/tray-16.png"),
            16,
        )
    };
    match theme {
        TaskbarTheme::Light => (light_bytes, size),
        TaskbarTheme::Dark => (dark_bytes, size),
    }
}

pub fn read_current_theme() -> TaskbarTheme {
    #[cfg(windows)]
    {
        match open_registry_key(
            PERSONALIZE_KEY,
            windows::Win32::System::Registry::KEY_QUERY_VALUE,
        )
        .and_then(|key| read_theme_from_key(*key))
        {
            Ok(theme) => theme,
            Err(error) => {
                log::warn!(
                    "[tray] failed to read Windows taskbar theme, using the dark-taskbar \
                     icon: {error}"
                );
                TaskbarTheme::Dark
            }
        }
    }
    #[cfg(not(windows))]
    {
        TaskbarTheme::Dark
    }
}

#[cfg(windows)]
fn watch_taskbar_theme(
    subkey: &str,
    applied: TaskbarTheme,
    on_change: impl FnMut(TaskbarTheme),
) -> Result<(), String> {
    watch_taskbar_theme_inner(subkey, applied, on_change, |_| {})
}

/// `on_iteration` runs after every read, so tests can tell that the watcher has seen a write.
#[cfg(windows)]
fn watch_taskbar_theme_inner(
    subkey: &str,
    mut applied: TaskbarTheme,
    mut on_change: impl FnMut(TaskbarTheme),
    mut on_iteration: impl FnMut(TaskbarTheme),
) -> Result<(), String> {
    use windows::Win32::Foundation::{ERROR_SUCCESS, HANDLE, WAIT_FAILED, WAIT_OBJECT_0};
    use windows::Win32::System::Registry::{
        KEY_NOTIFY, KEY_QUERY_VALUE, REG_NOTIFY_CHANGE_LAST_SET, RegNotifyChangeKeyValue,
    };
    use windows::Win32::System::Threading::{CreateEventW, INFINITE, WaitForSingleObject};
    use windows::core::Owned;

    let raw_event: HANDLE = unsafe { CreateEventW(None, false, false, None) }
        .map_err(|error| format!("CreateEventW failed: {error}"))?;
    let event = unsafe { Owned::new(raw_event) };
    let key = open_registry_key(subkey, KEY_QUERY_VALUE | KEY_NOTIFY)?;

    loop {
        // Arm before reading: a change that lands between arming and reading is
        // picked up by the read, and a change that lands before the watcher starts
        // is picked up by the first read after arming. Reading first would lose
        // a change that arrives between the read and the next arm.
        let status = unsafe {
            RegNotifyChangeKeyValue(*key, false, REG_NOTIFY_CHANGE_LAST_SET, *event, true)
        };
        if status != ERROR_SUCCESS {
            return Err(win32_failure("RegNotifyChangeKeyValue", status));
        }

        let theme = read_theme_from_key(*key)?;
        if theme != applied {
            applied = theme;
            on_change(theme);
        }
        on_iteration(theme);

        let wait = unsafe { WaitForSingleObject(*event, INFINITE) };
        if wait == WAIT_OBJECT_0 {
            continue;
        }
        if wait == WAIT_FAILED {
            let code = unsafe { windows::Win32::Foundation::GetLastError() };
            return Err(win32_failure("WaitForSingleObject", code));
        }
        return Err(format!(
            "WaitForSingleObject returned unexpected status {}",
            wait.0
        ));
    }
}

#[cfg(windows)]
fn open_registry_key(
    subkey: &str,
    access: windows::Win32::System::Registry::REG_SAM_FLAGS,
) -> Result<windows::core::Owned<windows::Win32::System::Registry::HKEY>, String> {
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{HKEY, HKEY_CURRENT_USER, RegOpenKeyExW};
    use windows::core::{HSTRING, Owned};

    let wide_subkey = HSTRING::from(subkey);
    let mut handle = HKEY::default();
    let status = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, &wide_subkey, 0, access, &mut handle) };
    if status != ERROR_SUCCESS {
        return Err(win32_failure("RegOpenKeyExW", status));
    }
    Ok(unsafe { Owned::new(handle) })
}

#[cfg(windows)]
fn read_theme_from_key(
    key: windows::Win32::System::Registry::HKEY,
) -> Result<TaskbarTheme, String> {
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows::Win32::System::Registry::{REG_DWORD, REG_NONE, RegQueryValueExW};
    use windows::core::HSTRING;

    let value_name = HSTRING::from("SystemUsesLightTheme");
    let mut value_type = REG_NONE;
    let mut data = [0u8; 4];
    let mut data_len = data.len() as u32;
    let status = unsafe {
        RegQueryValueExW(
            key,
            &value_name,
            None,
            Some(&mut value_type),
            Some(data.as_mut_ptr()),
            Some(&mut data_len),
        )
    };
    if status == ERROR_FILE_NOT_FOUND {
        return Ok(theme_for_value(None));
    }
    if status != ERROR_SUCCESS {
        return Err(win32_failure("RegQueryValueExW", status));
    }
    if value_type != REG_DWORD || data_len != data.len() as u32 {
        return Err(format!(
            "SystemUsesLightTheme has unexpected type {} and size {}",
            value_type.0, data_len
        ));
    }
    Ok(theme_for_value(Some(u32::from_le_bytes(data))))
}

pub fn spawn(app: AppHandle, initial: TaskbarTheme, scale: f64) {
    #[cfg(windows)]
    {
        let thread_result = std::thread::Builder::new()
            .name("tray-theme".to_string())
            .spawn(move || {
                // The tray is looked up and updated only on the main thread: a tray handle wraps
                // an Rc, so cloning or dropping one on this thread would race with the clones
                // Tauri makes on the main thread for every tray event. Also, no handle may stay
                // alive in this watcher: at exit Tauri removes the icon by dropping its stored
                // handles in cleanup_before_exit, and a leftover clone would keep a ghost icon in
                // the tray.
                let result = watch_taskbar_theme(PERSONALIZE_KEY, initial, |theme| {
                    let tray_app = app.clone();
                    if let Err(error) =
                        app.run_on_main_thread(move || update_tray_icon(&tray_app, theme, scale))
                    {
                        log::warn!(
                            "[tray] failed to schedule the {} taskbar icon: {error}",
                            theme.as_str()
                        );
                    }
                });
                if let Err(error) = result {
                    log::warn!("[tray] taskbar theme watcher stopped: {error}");
                }
            });
        if let Err(error) = thread_result {
            log::warn!("[tray] failed to start taskbar theme watcher: {error}");
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (app, initial, scale);
    }
}

#[cfg(windows)]
fn update_tray_icon(app: &AppHandle, theme: TaskbarTheme, scale: f64) {
    use tauri::image::Image;

    let Some(tray) = app.tray_by_id(TRAY_ICON_ID) else {
        return;
    };
    let (bytes, size) = icon_for(theme, scale);
    let image = match Image::from_bytes(bytes) {
        Ok(image) => image,
        Err(error) => {
            log::warn!(
                "[tray] failed to decode {} taskbar icon: {error}",
                theme.as_str()
            );
            return;
        }
    };
    match tray.set_icon(Some(image)) {
        Ok(()) => log::info!(
            "[tray] taskbar theme changed to {} (icon size={}px)",
            theme.as_str(),
            size
        ),
        Err(error) => log::warn!(
            "[tray] failed to set {} taskbar icon: {error}",
            theme.as_str()
        ),
    }
}

#[cfg(windows)]
fn win32_failure(operation: &str, code: windows::Win32::Foundation::WIN32_ERROR) -> String {
    format!(
        "{operation} failed: Windows error {} ({})",
        code.0,
        windows::core::Error::from(code)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_registry_value_to_taskbar_theme() {
        assert_eq!(theme_for_value(Some(0)), TaskbarTheme::Dark);
        assert_eq!(theme_for_value(Some(1)), TaskbarTheme::Light);
        assert_eq!(theme_for_value(None), TaskbarTheme::Dark);
    }

    #[test]
    fn picks_tray_icon_size_for_scale_for_both_themes() {
        let cases = [
            (1.0, 16u32),
            (1.12, 16),
            (1.125, 20),
            (1.37, 20),
            (1.375, 24),
            (1.74, 24),
            (1.75, 32),
            (2.0, 32),
        ];
        for theme in [TaskbarTheme::Light, TaskbarTheme::Dark] {
            for (scale, expected_size) in cases {
                let (bytes, size) = icon_for(theme, scale);
                assert_eq!(
                    size, expected_size,
                    "announced size for {theme:?} at scale {scale}"
                );
                let image = tauri::image::Image::from_bytes(bytes).unwrap_or_else(|error| {
                    panic!("icon for {theme:?} at scale {scale} must decode: {error}")
                });
                assert_eq!(
                    image.width(),
                    expected_size,
                    "width for {theme:?} at scale {scale}"
                );
                assert_eq!(
                    image.height(),
                    expected_size,
                    "height for {theme:?} at scale {scale}"
                );
            }
        }
    }

    #[test]
    fn light_theme_icon_is_dark_and_dark_theme_icon_is_light() {
        for scale in [1.0, 1.2, 1.4, 1.8] {
            for theme in [TaskbarTheme::Light, TaskbarTheme::Dark] {
                let (bytes, size) = icon_for(theme, scale);
                let image = tauri::image::Image::from_bytes(bytes).expect("tray icon must decode");
                assert_eq!(image.width(), size);
                assert_eq!(image.height(), size);
                let rgba = image.rgba();
                let center = ((size / 2) * size + (size / 2)) as usize * 4;
                assert!(
                    rgba[center + 3] > 0,
                    "center pixel must be visible for {theme:?} at scale {scale}"
                );
                let gray = (u32::from(rgba[center])
                    + u32::from(rgba[center + 1])
                    + u32::from(rgba[center + 2]))
                    / 3;
                match theme {
                    TaskbarTheme::Light => assert!(
                        gray < 128,
                        "light taskbar icon must have a dark center bar, got gray {gray} \
                         at scale {scale}"
                    ),
                    TaskbarTheme::Dark => assert!(
                        gray > 128,
                        "dark taskbar icon must have a light center bar, got gray {gray} \
                         at scale {scale}"
                    ),
                }
            }
        }
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use std::sync::mpsc::{self, Receiver, TryRecvError};
    use std::thread::JoinHandle;
    use std::time::Duration;
    use windows::Win32::Foundation::{ERROR_SUCCESS, WIN32_ERROR};
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_NOTIFY, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_DWORD,
        REG_OPTION_VOLATILE, RegCreateKeyExW, RegDeleteKeyW, RegSetValueExW,
    };
    use windows::core::{HSTRING, Owned, PCWSTR};

    const TIMEOUT: Duration = Duration::from_secs(3);
    const THEME_VALUE: &str = "SystemUsesLightTheme";

    struct TestKey {
        path: String,
        handle: Option<Owned<HKEY>>,
    }

    impl TestKey {
        fn create(test_name: &str) -> Self {
            let path = format!(
                r"Software\SayItTrayThemeTest-{}-{test_name}",
                std::process::id()
            );
            let wide_path = HSTRING::from(path.as_str());
            let mut handle = HKEY::default();
            let status = unsafe {
                RegCreateKeyExW(
                    HKEY_CURRENT_USER,
                    &wide_path,
                    0,
                    PCWSTR::null(),
                    REG_OPTION_VOLATILE,
                    KEY_QUERY_VALUE | KEY_SET_VALUE | KEY_NOTIFY,
                    None,
                    &mut handle,
                    None,
                )
            };
            assert!(
                status.is_ok(),
                "RegCreateKeyExW failed: {}",
                win32_failure("RegCreateKeyExW", status)
            );
            Self {
                path,
                handle: Some(unsafe { Owned::new(handle) }),
            }
        }

        fn set_dword(&self, name: &str, value: u32) {
            let key: HKEY = **self.handle.as_ref().expect("test key is closed");
            let wide_name = HSTRING::from(name);
            let bytes = value.to_le_bytes();
            let status =
                unsafe { RegSetValueExW(key, &wide_name, 0, REG_DWORD, Some(bytes.as_slice())) };
            assert!(
                status.is_ok(),
                "RegSetValueExW({name}) failed: {}",
                win32_failure("RegSetValueExW", status)
            );
        }

        fn set_theme(&self, value: u32) {
            self.set_dword(THEME_VALUE, value);
        }

        /// Closes the test handle and deletes the key. Deleting a key that is already gone just
        /// returns `ERROR_FILE_NOT_FOUND`.
        fn delete(&mut self) -> WIN32_ERROR {
            self.handle.take();
            let wide_path = HSTRING::from(self.path.as_str());
            unsafe { RegDeleteKeyW(HKEY_CURRENT_USER, &wide_path) }
        }
    }

    impl Drop for TestKey {
        fn drop(&mut self) {
            let _ = self.delete();
        }
    }

    struct WatchFixture {
        key: TestKey,
        callbacks: Receiver<TaskbarTheme>,
        iterations: Receiver<TaskbarTheme>,
        done: Receiver<Result<(), String>>,
        thread: Option<JoinHandle<()>>,
    }

    impl WatchFixture {
        fn new(test_name: &str, initial_theme_value: u32, applied: TaskbarTheme) -> Self {
            let key = TestKey::create(test_name);
            key.set_theme(initial_theme_value);
            let path = key.path.clone();
            let (callback_tx, callbacks) = mpsc::channel();
            let (iteration_tx, iterations) = mpsc::channel();
            let (done_tx, done) = mpsc::channel();
            let thread = std::thread::Builder::new()
                .name("tray-theme-test".to_string())
                .spawn(move || {
                    let result = watch_taskbar_theme_inner(
                        &path,
                        applied,
                        |theme| {
                            let _ = callback_tx.send(theme);
                        },
                        |theme| {
                            let _ = iteration_tx.send(theme);
                        },
                    );
                    let _ = done_tx.send(result);
                })
                .expect("failed to spawn watcher test thread");
            Self {
                key,
                callbacks,
                iterations,
                done,
                thread: Some(thread),
            }
        }

        fn expect_callback(&self, expected: TaskbarTheme) {
            let received = self.callbacks.recv_timeout(TIMEOUT);
            assert!(
                received.is_ok(),
                "expected {expected:?} callback, timed out: {received:?}"
            );
            assert_eq!(received.unwrap(), expected, "unexpected callback theme");
        }

        fn expect_iteration(&self, expected: TaskbarTheme) {
            let received = self.iterations.recv_timeout(TIMEOUT);
            assert!(
                received.is_ok(),
                "expected {expected:?} iteration, timed out: {received:?}"
            );
            assert_eq!(received.unwrap(), expected, "unexpected observed theme");
        }

        fn expect_no_extra_callback(&self) {
            match self.callbacks.try_recv() {
                Err(TryRecvError::Empty) => {}
                other => panic!("expected no extra callback, got {other:?}"),
            }
        }

        fn finish(mut self) -> Result<(), String> {
            let status = self.key.delete();
            assert_eq!(
                status,
                ERROR_SUCCESS,
                "RegDeleteKeyW failed: {}",
                win32_failure("RegDeleteKeyW", status)
            );
            let result = self
                .done
                .recv_timeout(TIMEOUT)
                .expect("watcher did not return after the key was deleted");
            if let Some(thread) = self.thread.take() {
                thread.join().expect("watcher test thread panicked");
            }
            result
        }
    }

    impl Drop for WatchFixture {
        fn drop(&mut self) {
            let _ = self.key.delete();
            if self.thread.is_some() && self.done.recv_timeout(TIMEOUT).is_ok() {
                if let Some(thread) = self.thread.take() {
                    let _ = thread.join();
                }
            }
        }
    }

    #[test]
    fn watcher_reports_existing_light_theme_as_soon_as_it_starts() {
        let fixture = WatchFixture::new("existing-light", 1, TaskbarTheme::Dark);
        fixture.expect_callback(TaskbarTheme::Light);
        fixture.expect_iteration(TaskbarTheme::Light);
        fixture.expect_no_extra_callback();
        let result = fixture.finish();
        assert!(
            result.is_err(),
            "deleting the key must end the watcher with an error"
        );
    }

    #[test]
    fn watcher_reports_only_theme_changes() {
        let fixture = WatchFixture::new("only-changes", 0, TaskbarTheme::Dark);
        fixture.expect_iteration(TaskbarTheme::Dark);
        fixture.expect_no_extra_callback();

        fixture.key.set_theme(1);
        fixture.expect_callback(TaskbarTheme::Light);
        fixture.expect_iteration(TaskbarTheme::Light);
        fixture.expect_no_extra_callback();

        fixture.key.set_dword("UnrelatedTrayThemeTestValue", 42);
        fixture.expect_iteration(TaskbarTheme::Light);
        fixture.expect_no_extra_callback();

        fixture.key.set_theme(1);
        fixture.key.set_theme(0);
        fixture.expect_callback(TaskbarTheme::Dark);
        loop {
            let received = fixture.iterations.recv_timeout(TIMEOUT);
            assert!(
                received.is_ok(),
                "timed out waiting for dark iteration: {received:?}"
            );
            if received.unwrap() == TaskbarTheme::Dark {
                break;
            }
        }
        fixture.expect_no_extra_callback();
        let result = fixture.finish();
        assert!(
            result.is_err(),
            "deleting the key must end the watcher with an error"
        );
    }

    #[test]
    fn deleting_the_watched_key_makes_the_watcher_return_an_error() {
        let fixture = WatchFixture::new("delete-key", 0, TaskbarTheme::Dark);
        fixture.expect_iteration(TaskbarTheme::Dark);
        let result = fixture.finish();
        assert!(
            result.is_err(),
            "deleting the watched key must return an error"
        );
        let error = result.unwrap_err();
        assert!(
            error.contains("1018"),
            "expected Windows error 1018, got: {error}"
        );
    }
}
