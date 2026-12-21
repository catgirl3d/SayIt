//! Microphone permission of the main WebView2 window.
//!
//! Every `getUserMedia` raises WebView2 `PermissionRequested`, and the event is answered on the
//! Tauri main thread. The main thread is the one that shows the overlay, so a recording start waited
//! for it: the answer cost 28 ms median and 236 ms at worst before the microphone could open.
//!
//! The fix is to save the grant in the WebView2 profile once, so the request never has to be
//! answered again:
//!
//! 1. The per-request handler in `main.rs` is attached at startup, as before. Until the grant is
//!    confirmed it keeps answering, so no permission prompt can ever reach the user.
//! 2. When the main window's page has finished loading, `ICoreWebView2Profile4::SetPermissionState`
//!    writes an Allow for the microphone under the origin the page actually reports.
//! 3. Only when that write completes successfully is the handler removed. Any failure keeps it,
//!    and the app behaves as it did before this module existed.
//!
//! The origin is never derived from the configuration: a release build serves the app from
//! `http://tauri.localhost` and a dev build from the dev server, and a grant written for another
//! origin would leave the request unanswered and bring the prompt back.
//!
//! The handler is removed from a worker thread that posts to the main thread. Calling
//! `with_webview` on the main thread would run the closure inline, that is inside the WebView2
//! completion callback that decided to remove it.

// The WebView2 code is Windows-only; the pure helpers stay portable and are exercised by tests.
#![cfg_attr(not(windows), allow(dead_code))]

use std::sync::{Arc, Mutex, PoisonError};

use reqwest::Url;

/// What to do with the per-request PermissionRequested handler once the profile write has
/// completed.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum HandlerAction {
    Remove,
    Keep,
}

/// Only a successful completion proves that the grant is stored, so only it may remove the
/// handler. A failed or missing completion leaves the handler in place: removing it anyway would
/// show the user a permission prompt.
pub(crate) fn handler_action<E>(completion: &Result<(), E>) -> HandlerAction {
    match completion {
        Ok(()) => HandlerAction::Remove,
        Err(_) => HandlerAction::Keep,
    }
}

/// The permission origin of a page URL: scheme, host and a non-default port, without path, query,
/// fragment or credentials. Only http and https pages have one that WebView2 can store a grant
/// under. `about:`, `data:`, `file:` and `blob:` pages, and anything that does not parse, have none:
/// their origin serializes to "null" or to the origin of another page.
pub(crate) fn permission_origin(source: &str) -> Option<String> {
    let url = Url::parse(source).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

/// The registration token of the per-request handler, shared between the startup code that
/// attaches the handler and the code that removes it after the grant is saved.
///
/// `ICoreWebView2` is not `Send`, so the interface itself cannot travel between threads; the
/// token is a plain `i64`, and the removal looks the interface up again.
#[derive(Clone, Default)]
pub(crate) struct HandlerSlot(Arc<Mutex<Option<i64>>>);

impl HandlerSlot {
    pub(crate) fn store(&self, token: i64) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = Some(token);
    }

    /// Hands the token out once, so a handler is never removed twice (a page reload writes the
    /// grant again and reaches the removal again).
    pub(crate) fn take(&self) -> Option<i64> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).take()
    }
}

/// Asks WebView2 to keep an allowed microphone request in the profile. The caller has already
/// set the state to Allow, so a failure here is only logged: it must never turn the request into
/// a prompt.
#[cfg(windows)]
pub(crate) fn save_request_in_profile(
    args: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2PermissionRequestedEventArgs,
) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2PermissionRequestedEventArgs3;
    use windows_core::Interface;

    match args.cast::<ICoreWebView2PermissionRequestedEventArgs3>() {
        Ok(args3) => {
            if let Err(error) = unsafe { args3.SetSavesInProfile(true) } {
                log::warn!("failed to set SavesInProfile on the microphone request: {error:?}");
            }
        }
        Err(error) => log::warn!(
            "WebView2 has no ICoreWebView2PermissionRequestedEventArgs3; the microphone request is not marked as saved: {error:?}"
        ),
    }
}

/// Writes the microphone grant for the origin of the page that is loaded in `webview`, then
/// removes the per-request handler once the write has completed successfully. Every failure is
/// logged and keeps the handler. Safe to call on every page load: the write is idempotent and the
/// handler is removed only once.
#[cfg(windows)]
pub(crate) fn persist_microphone_grant(webview: &tauri::Webview<tauri::Wry>, slot: &HandlerSlot) {
    let completion_webview = webview.clone();
    let completion_slot = slot.clone();
    let dispatched = webview.with_webview(move |platform| {
        if let Err(error) = begin_grant_write(&platform, completion_webview, completion_slot) {
            log::warn!(
                "Microphone permission was not saved in the WebView2 profile; the per-request handler stays: {error}"
            );
        }
    });
    if let Err(error) = dispatched {
        log::warn!(
            "Microphone permission was not saved in the WebView2 profile; the per-request handler stays: failed to reach the webview: {error}"
        );
    }
}

#[cfg(windows)]
fn begin_grant_write(
    platform: &tauri::webview::PlatformWebview,
    webview: tauri::Webview<tauri::Wry>,
    slot: HandlerSlot,
) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
        ICoreWebView2_13, ICoreWebView2Profile4,
    };
    use webview2_com::SetPermissionStateCompletedHandler;
    use windows_core::{HSTRING, Interface, PWSTR};

    unsafe {
        let core = platform
            .controller()
            .CoreWebView2()
            .map_err(|error| format!("failed to retrieve the WebView2 core: {error:?}"))?;

        let mut source = PWSTR::null();
        core.Source(&mut source)
            .map_err(|error| format!("failed to read the page source: {error:?}"))?;
        let source = webview2_com::take_pwstr(source);
        let origin = permission_origin(&source)
            .ok_or_else(|| format!("the page {source:?} has no http(s) origin"))?;

        let profile = core
            .cast::<ICoreWebView2_13>()
            .map_err(|error| format!("ICoreWebView2_13 is unavailable: {error:?}"))?
            .Profile()
            .map_err(|error| format!("failed to retrieve the WebView2 profile: {error:?}"))?;
        let profile4 = profile
            .cast::<ICoreWebView2Profile4>()
            .map_err(|error| format!("ICoreWebView2Profile4 is unavailable: {error:?}"))?;

        let completion_origin = origin.clone();
        let completion = SetPermissionStateCompletedHandler::create(Box::new(move |result| {
            match handler_action(&result) {
                HandlerAction::Remove => schedule_handler_removal(webview, slot, completion_origin),
                HandlerAction::Keep => log::warn!(
                    "Microphone permission was not saved in the WebView2 profile; the per-request handler stays: {result:?}"
                ),
            }
            Ok(())
        }));
        profile4
            .SetPermissionState(
                COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
                &HSTRING::from(origin.as_str()),
                COREWEBVIEW2_PERMISSION_STATE_ALLOW,
                &completion,
            )
            .map_err(|error| format!("SetPermissionState failed for {origin}: {error:?}"))
    }
}

/// Posts the removal to the main thread from a worker, after the completion callback returns.
#[cfg(windows)]
fn schedule_handler_removal(
    webview: tauri::Webview<tauri::Wry>,
    slot: HandlerSlot,
    origin: String,
) {
    tauri::async_runtime::spawn(async move {
        let posted = webview.with_webview(move |platform| {
            let Some(token) = slot.take() else {
                log::debug!("no PermissionRequested handler is left to remove origin={origin}");
                return;
            };
            let removed = unsafe {
                platform
                    .controller()
                    .CoreWebView2()
                    .and_then(|core| core.remove_PermissionRequested(token))
            };
            match removed {
                Ok(()) => log::info!(
                    "Microphone permission saved in the WebView2 profile; per-request handler removed origin={origin}"
                ),
                Err(error) => log::warn!(
                    "failed to remove the PermissionRequested handler after saving the grant origin={origin}: {error:?}"
                ),
            }
        });
        if let Err(error) = posted {
            log::warn!("failed to post the PermissionRequested handler removal: {error}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_origin_is_the_scheme_host_and_port_of_the_page() {
        for (source, expected) in [
            ("http://tauri.localhost/", "http://tauri.localhost"),
            (
                "http://tauri.localhost/index.html?x=1#y",
                "http://tauri.localhost",
            ),
            ("http://localhost:1420/", "http://localhost:1420"),
            ("https://tauri.localhost/", "https://tauri.localhost"),
            ("http://tauri.localhost:80/", "http://tauri.localhost"),
            (
                "http://user:secret@tauri.localhost/path",
                "http://tauri.localhost",
            ),
        ] {
            assert_eq!(
                permission_origin(source).as_deref(),
                Some(expected),
                "source {source:?}"
            );
        }
    }

    #[test]
    fn permission_origin_rejects_pages_without_a_network_origin() {
        for source in [
            "about:blank",
            "data:text/html,<p>hello</p>",
            "file:///C:/app/index.html",
            "blob:http://tauri.localhost/6a0c7bd4",
            "javascript:void(0)",
            "ftp://example.com/",
            "http://",
            "not a url",
            "",
        ] {
            assert_eq!(permission_origin(source), None, "source {source:?}");
        }
    }

    #[test]
    fn only_a_successful_completion_removes_the_handler() {
        assert_eq!(handler_action(&Ok::<(), &str>(())), HandlerAction::Remove);
        assert_eq!(
            handler_action(&Err::<(), &str>("E_FAIL")),
            HandlerAction::Keep
        );
    }

    #[test]
    fn the_slot_hands_out_the_token_once() {
        let slot = HandlerSlot::default();
        assert_eq!(slot.take(), None, "nothing is attached yet");

        slot.store(42);
        let shared = slot.clone();
        assert_eq!(shared.take(), Some(42));
        assert_eq!(slot.take(), None, "a handler is removed at most once");
    }

    #[test]
    fn the_handler_is_removed_only_from_the_success_arm() {
        const SOURCE: &str = include_str!("webview_permission.rs");
        let production = SOURCE
            .split("#[cfg(test)]")
            .next()
            .expect("the production part must exist");

        assert_eq!(
            production.matches(".remove_PermissionRequested(").count(),
            1,
            "exactly one place may remove the PermissionRequested handler"
        );
        let removal = "schedule_handler_removal(";
        let calls: Vec<usize> = production
            .match_indices(removal)
            .map(|(index, _)| index)
            .filter(|index| !production[..*index].ends_with("fn "))
            .collect();
        assert_eq!(calls.len(), 1, "the removal has exactly one caller");

        let remove_arm = production
            .find("HandlerAction::Remove =>")
            .expect("the completion must branch on HandlerAction");
        let keep_arm = production
            .find("HandlerAction::Keep =>")
            .expect("the completion must keep the handler on failure");
        assert!(
            remove_arm < calls[0] && calls[0] < keep_arm,
            "the removal must be called from the Remove arm only"
        );
    }
}
