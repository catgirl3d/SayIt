//! Reads the selection of a VS Code-like editor by copying it.
//!
//! VS Code and its forks empty the accessible text of their document editor unless a screen reader
//! mode is on, so UI Automation reports no selection there. The editor's own copy still works, and
//! says on the clipboard whether anything was selected.

use super::{make_key_input, native_get_clipboard_text, set_clipboard_with_retry};
use crate::context::{TextContext, selection_text_outcome};
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HGLOBAL, HWND};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
    CoUninitialize,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, GetClipboardData, GetClipboardSequenceNumber, IsClipboardFormatAvailable,
    OpenClipboard, RegisterClipboardFormatW,
};
use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, INPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, SendInput,
    VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
use windows::core::w;

const CF_UNICODETEXT: u32 = 13;
const POLL_INTERVAL: Duration = Duration::from_millis(10);
/// Generous, because people hold the shortcut until something happens; one second was too short in
/// live use.
const KEY_RELEASE_TIMEOUT: Duration = Duration::from_secs(5);
const COPY_TIMEOUT: Duration = Duration::from_millis(500);

/// What the editor says about its own copy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CopyMark {
    /// False when the editor copied the whole line because nothing was selected.
    from_selection: bool,
    single_cursor: bool,
}

/// The selection of the focused VS Code-like editor in the window `target`, or `None` when the
/// focus is elsewhere or the copy fails. Uses the clipboard, so the caller must not run it next to
/// a paste.
pub fn copy_editor_selection(target: isize) -> Option<TextContext> {
    if !unsafe { focused_element_is_editor() } {
        return None;
    }
    let started = Instant::now();
    let (result, context) = match unsafe { copy_from_editor(target) } {
        Ok(context) => ("copied", Some(context)),
        Err(code) => (code, None),
    };
    crate::logging::write_log_line(&format!(
        "[RUST] [inject] editor copy result={} elapsedMs={}",
        result,
        started.elapsed().as_millis()
    ));
    context
}

fn is_editor_class(class_name: &str) -> bool {
    class_name
        .split_whitespace()
        .any(|token| token == "native-edit-context" || token == "inputarea")
}

unsafe fn focused_element_is_editor() -> bool {
    // Only an init that succeeded is balanced; see `populate_uia_fields` in the context module.
    let need_co_uninit = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
    let is_editor = focused_class_name().is_some_and(|name| is_editor_class(&name));
    if need_co_uninit {
        CoUninitialize();
    }
    is_editor
}

unsafe fn focused_class_name() -> Option<String> {
    let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
    let focused = uia.GetFocusedElement().ok()?;
    focused.CurrentClassName().ok().map(|name| name.to_string())
}

/// The errors are the result codes of the log line.
unsafe fn copy_from_editor(target: isize) -> Result<TextContext, &'static str> {
    // The modifiers of the shortcut are still held at this moment and would turn Ctrl+Insert into
    // another command. Wait for the user to let go instead of calling `release_modifiers`: after it,
    // a held main key whose repeats the keyboard hook does not drop (see `hold_combo_key`) would
    // type over the selection.
    if !wait_for_modifiers_up() {
        return Err("modifiers_held");
    }
    if GetForegroundWindow() != HWND(target as *mut _) {
        return Err("focus_changed");
    }

    let old_text = native_get_clipboard_text();
    // `None` also means the clipboard could not be opened; the copy would destroy unsaved text.
    if old_text.is_none() && IsClipboardFormatAvailable(CF_UNICODETEXT).is_ok() {
        return Err("no_copy");
    }
    // An empty text counts as none: there is nothing to put back.
    let old_text = old_text.filter(|text| !text.is_empty());
    // Read after the text: rendering delayed data can change the number.
    let sequence = GetClipboardSequenceNumber();

    let copied = send_copy_and_read(sequence);

    if GetClipboardSequenceNumber() == sequence {
        return Err("no_copy");
    }
    if let Some(text) = &old_text {
        set_clipboard_with_retry(text, 5, 30);
    }
    copied
        .and_then(|(text, mark)| context_from_copy(&text, mark))
        .ok_or("nothing_selected")
}

unsafe fn wait_for_modifiers_up() -> bool {
    // Shift, Ctrl, Alt, left Win, right Win.
    const MODIFIERS: [i32; 5] = [0x10, 0x11, 0x12, 0x5B, 0x5C];
    let started = Instant::now();
    // The sign bit is "down now"; the low bit is history.
    while MODIFIERS.iter().any(|&key| GetAsyncKeyState(key) < 0) {
        if started.elapsed() >= KEY_RELEASE_TIMEOUT {
            return false;
        }
        thread::sleep(POLL_INTERVAL);
    }
    true
}

/// Sends Ctrl+Insert and waits for the editor's copy. Ctrl+Insert rather than Ctrl+C: it never
/// interrupts a command if a terminal has the focus after all.
unsafe fn send_copy_and_read(sequence: u32) -> Option<(String, CopyMark)> {
    let ctrl = VIRTUAL_KEY(0x11);
    let insert = VIRTUAL_KEY(0x2D);
    let inputs = [
        make_key_input(ctrl, KEYBD_EVENT_FLAGS(0)),
        make_key_input(insert, KEYEVENTF_EXTENDEDKEY),
        make_key_input(insert, KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP),
        make_key_input(ctrl, KEYEVENTF_KEYUP),
    ];
    if SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) != inputs.len() as u32 {
        return None;
    }

    let custom_format = RegisterClipboardFormatW(w!("Chromium Web Custom MIME Data Format"));
    let started = Instant::now();
    while started.elapsed() < COPY_TIMEOUT {
        thread::sleep(POLL_INTERVAL);
        // Opening the clipboard before the copy could block the editor's own write.
        if GetClipboardSequenceNumber() == sequence {
            continue;
        }
        if let Some(copy) = read_copy(custom_format) {
            return Some(copy);
        }
    }
    None
}

/// The text and the editor's mark from one clipboard session, or `None` while they are not there.
unsafe fn read_copy(custom_format: u32) -> Option<(String, CopyMark)> {
    OpenClipboard(HWND(std::ptr::null_mut())).ok()?;
    let text = clipboard_bytes(CF_UNICODETEXT);
    let custom = clipboard_bytes(custom_format);
    let _ = CloseClipboard();

    let mark = read_copy_mark(&custom?)?;
    let text = decode_utf16(&text?);
    Some((text.split('\0').next().unwrap_or_default().to_owned(), mark))
}

/// The clipboard must be open.
unsafe fn clipboard_bytes(format: u32) -> Option<Vec<u8>> {
    let memory = HGLOBAL(GetClipboardData(format).ok()?.0);
    let locked = GlobalLock(memory);
    if locked.is_null() {
        return None;
    }
    let bytes = std::slice::from_raw_parts(locked as *const u8, GlobalSize(memory)).to_vec();
    let _ = GlobalUnlock(memory);
    Some(bytes)
}

fn decode_utf16(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    String::from_utf16_lossy(&units)
}

/// Finds the editor's JSON in the custom format. The framing around it is Chromium's own, so the
/// decoded string is searched as it is; a copied text that quotes these keys has its quotes
/// escaped and does not match.
fn read_copy_mark(custom_data: &[u8]) -> Option<CopyMark> {
    let data = decode_utf16(custom_data);
    data.contains(r#""isFromEmptySelection":"#)
        .then(|| CopyMark {
            from_selection: data.contains(r#""isFromEmptySelection":false"#),
            single_cursor: data.contains(r#""multicursorText":null"#),
        })
}

fn context_from_copy(text: &str, mark: CopyMark) -> Option<TextContext> {
    if !mark.from_selection {
        return None;
    }
    let outcome = selection_text_outcome(text);
    if outcome.selected_text.is_empty() && !outcome.selection_truncated {
        return None;
    }
    Some(TextContext {
        source: "editor_copy".to_string(),
        selected_text: outcome.selected_text,
        selection_truncated: outcome.selection_truncated,
        // Pasting one text into several cursors would repeat it in each.
        selection_read_only: !mark.single_cursor,
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::{CopyMark, context_from_copy, is_editor_class, read_copy_mark};

    const ONE: &str = r#"{"version":1,"id":"a","isFromEmptySelection":false,"isBlock":false,"multicursorText":null,"mode":null}"#;
    const NOTHING: &str = r#"{"version":1,"id":"a","isFromEmptySelection":true,"isBlock":false,"multicursorText":null,"mode":null}"#;
    const SEVERAL: &str = r#"{"version":1,"id":"a","isFromEmptySelection":false,"isBlock":false,"multicursorText":["First probe line","Second probe line"],"mode":null}"#;

    /// Length-prefixed, 4-byte aligned UTF-16 strings, as Chromium frames its custom data.
    fn framed(json: &str) -> Vec<u8> {
        let mut bytes = 1u32.to_le_bytes().to_vec();
        for value in ["vscode-editor-data", json] {
            let units: Vec<u16> = value.encode_utf16().collect();
            bytes.extend((units.len() as u32).to_le_bytes());
            bytes.extend(units.iter().flat_map(|unit| unit.to_le_bytes()));
            bytes.resize(bytes.len().next_multiple_of(4), 0);
        }
        bytes
    }

    fn mark(from_selection: bool, single_cursor: bool) -> Option<CopyMark> {
        Some(CopyMark {
            from_selection,
            single_cursor,
        })
    }

    #[test]
    fn only_the_document_editors_have_an_editor_class() {
        assert!(is_editor_class("native-edit-context"));
        assert!(is_editor_class("inputarea monaco-mouse-cursor-text"));
        for other in ["xterm-helper-textarea", "prompt-input", "", "my-inputarea"] {
            assert!(!is_editor_class(other), "{other:?}");
        }
    }

    #[test]
    fn reads_the_mark_of_the_editor_from_the_custom_data() {
        assert_eq!(read_copy_mark(&framed(ONE)), mark(true, true));
        assert_eq!(read_copy_mark(&framed(NOTHING)), mark(false, true));
        assert_eq!(read_copy_mark(&framed(SEVERAL)), mark(true, false));
        assert_eq!(read_copy_mark(&framed(r#"{"version":1}"#)), None);
        assert_eq!(read_copy_mark(&[]), None);
    }

    #[test]
    fn a_copied_text_that_quotes_the_keys_does_not_count() {
        let quoting = r#"{"version":1,"isFromEmptySelection":true,"multicursorText":["\"isFromEmptySelection\":false","\"multicursorText\":null"],"mode":null}"#;
        assert_eq!(read_copy_mark(&framed(quoting)), mark(false, false));
    }

    #[test]
    fn only_a_real_selection_becomes_a_context() {
        let selection = |text: &str, from_selection, single_cursor| {
            context_from_copy(
                text,
                CopyMark {
                    from_selection,
                    single_cursor,
                },
            )
        };

        let one = selection("one\r\ntwo", true, true).expect("a selection");
        assert_eq!(one.source, "editor_copy");
        assert_eq!(one.selected_text, "one\ntwo");
        assert!(!one.selection_read_only);
        assert!(one.text_before.is_empty() && one.text_after.is_empty());

        let several = selection("one\ntwo", true, false).expect("a selection");
        assert!(several.selection_read_only);

        let too_long = selection(&"x".repeat(6001), true, true).expect("a truncated selection");
        assert!(too_long.selection_truncated && too_long.selected_text.is_empty());

        assert!(selection("the whole line", false, true).is_none());
        assert!(selection(" \n", true, true).is_none());
    }
}
