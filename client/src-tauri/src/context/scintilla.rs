//! Reads the selection and the text around the caret from Scintilla, the editor control of
//! Notepad++. It exposes no text through UI Automation, but answers window messages from another
//! process: numbers come back as the message result, and Windows itself carries the text of
//! `WM_GETTEXT` across the process border.
//!
//! The whole document is fetched only to cut out the selection and its surroundings. It must not
//! leave this file or reach the log.

use super::{
    SELECTED_TEXT_LIMIT, TEXT_AFTER_LIMIT, TEXT_BEFORE_LIMIT, TextContext, sanitize_text,
    selection_text_outcome, tail_chars,
};
use std::ops::Range;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::UI::WindowsAndMessaging::{SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_GETTEXT};

const SCI_GETLENGTH: u32 = 2006;
const SCI_GETCURRENTPOS: u32 = 2008;
const SCI_GETCODEPAGE: u32 = 2137;
const SCI_GETREADONLY: u32 = 2140;
const SCI_GETSELECTIONS: u32 = 2570;
const SCI_GETSELECTIONNSTART: u32 = 2585;
const SCI_GETSELECTIONNEND: u32 = 2587;

const SOURCE: &str = "scintilla";
const UTF8_CODE_PAGE: usize = 65001;
/// One byte per character, in the code page of the system.
const SINGLE_BYTE_CODE_PAGE: usize = 0;

/// For all messages of one read together.
const READ_TIMEOUT: Duration = Duration::from_secs(2);
/// Each range costs two messages, about 150 us each in a real Notepad++.
const MAX_RANGES: usize = 500;
/// The character limit at up to 4 bytes per character. A longer selection is reported as too long
/// without fetching the text, so Ctrl+A in a huge file stays cheap.
const MAX_SELECTION_BYTES: usize = SELECTED_TEXT_LIMIT as usize * 4;
/// Notepad++ does not respond while it prepares the text: about 35 ms for 1 MB, 0.75 s for 60 MB.
/// That is acceptable for a command on selected text, but not for every dictation.
const MAX_DOCUMENT_BYTES_WITH_SELECTION: usize = 64 * 1024 * 1024;
const MAX_DOCUMENT_BYTES_WITHOUT_SELECTION: usize = 1_000_000;

// Codes for `TextContextDiag::result`, described there.
const REASON_NO_REPLY: &str = "scintilla_no_reply";
const REASON_CODE_PAGE: &str = "scintilla_code_page";
const REASON_TOO_LARGE: &str = "scintilla_too_large";
const REASON_TEXT_MISMATCH: &str = "scintilla_text_mismatch";
const REASON_EMPTY: &str = "empty";

/// Returns the text, or the reason code when nothing was read.
pub(super) fn read_scintilla_context(focus_hwnd: isize) -> Result<TextContext, &'static str> {
    let hwnd = HWND(focus_hwnd as *mut std::ffi::c_void);
    let deadline = Instant::now() + READ_TIMEOUT;
    read_with(
        // No pointer is passed, so the target has nothing to write through.
        |message, wparam| unsafe { send_message(hwnd, message, wparam, 0, deadline) },
        |length| fetch_document_text(hwnd, length, deadline),
    )
}

/// Sends one message within the time left until `deadline`. For a message that writes through
/// `lparam`, the caller must pass a buffer of the size that `wparam` states.
unsafe fn send_message(
    hwnd: HWND,
    message: u32,
    wparam: usize,
    lparam: isize,
    deadline: Instant,
) -> Result<usize, &'static str> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.as_millis() == 0 {
        return Err(REASON_NO_REPLY);
    }
    let mut reply = 0;
    let sent = SendMessageTimeoutW(
        hwnd,
        message,
        WPARAM(wparam),
        LPARAM(lparam),
        SMTO_ABORTIFHUNG,
        left.as_millis() as u32,
        Some(&mut reply),
    );
    if sent.0 == 0 {
        return Err(REASON_NO_REPLY);
    }
    Ok(reply)
}

/// Fetches the document as UTF-16. `length` is its length in bytes, and a document never has more
/// UTF-16 units than bytes.
fn fetch_document_text(
    hwnd: HWND,
    length: usize,
    deadline: Instant,
) -> Result<Vec<u16>, &'static str> {
    // Besides the terminating zero there is room for one unit too many. Without it, a document
    // that has grown since its length was read would be cut to the old length and pass the length
    // check in `DocumentText::decode`.
    let mut buffer = vec![0u16; length + 2];
    let copied = unsafe {
        send_message(
            hwnd,
            WM_GETTEXT,
            buffer.len(),
            buffer.as_mut_ptr() as isize,
            deadline,
        )?
    };
    buffer.truncate(copied);
    Ok(buffer)
}

/// The document text, in the units that Scintilla positions count.
enum DocumentText {
    /// Positions are byte offsets.
    Utf8(String),
    /// Positions are unit offsets: every byte of the document is one UTF-16 unit.
    SingleByte(Vec<u16>),
}

impl DocumentText {
    /// Returns `None` unless the text has exactly the `length` that Scintilla reported. A different
    /// length means invalid UTF-8, a zero byte in the file or an edit between the messages, and
    /// positions would then point at the wrong text.
    fn decode(units: Vec<u16>, code_page: usize, length: usize) -> Option<Self> {
        if code_page == SINGLE_BYTE_CODE_PAGE {
            return (units.len() == length).then_some(Self::SingleByte(units));
        }
        let text = String::from_utf16(&units).ok()?;
        (text.len() == length).then_some(Self::Utf8(text))
    }

    /// Here and in the two methods below `None` means a position inside a character or past the
    /// end.
    fn slice(&self, range: Range<usize>) -> Option<String> {
        match self {
            Self::Utf8(text) => text.get(range).map(str::to_string),
            Self::SingleByte(units) => String::from_utf16(units.get(range)?).ok(),
        }
    }

    fn text_before(&self, position: usize) -> Option<String> {
        let limit = TEXT_BEFORE_LIMIT as usize;
        let text = match self {
            Self::Utf8(text) => tail_chars(text.get(..position)?, limit),
            Self::SingleByte(_) => self.slice(position.saturating_sub(limit)..position)?,
        };
        Some(sanitize_text(&text))
    }

    fn text_after(&self, position: usize) -> Option<String> {
        let limit = TEXT_AFTER_LIMIT as usize;
        let text = match self {
            Self::Utf8(text) => text.get(position..)?.chars().take(limit).collect(),
            Self::SingleByte(units) => {
                self.slice(position..units.len().min(position.saturating_add(limit)))?
            }
        };
        Some(sanitize_text(&text))
    }
}

/// Decides what to read and how to report it. `send` asks Scintilla for a number, and
/// `fetch_text` takes the document length in bytes and gives the text as UTF-16.
fn read_with(
    send: impl Fn(u32, usize) -> Result<usize, &'static str>,
    fetch_text: impl FnOnce(usize) -> Result<Vec<u16>, &'static str>,
) -> Result<TextContext, &'static str> {
    let range_count = send(SCI_GETSELECTIONS, 0)?;
    let length = send(SCI_GETLENGTH, 0)?;
    let code_page = send(SCI_GETCODEPAGE, 0)?;
    let file_read_only = send(SCI_GETREADONLY, 0)? != 0;

    // Without a selection Scintilla still reports one range, an empty one at the caret.
    if range_count == 0 {
        return Err(REASON_NO_REPLY);
    }
    if code_page != UTF8_CODE_PAGE && code_page != SINGLE_BYTE_CODE_PAGE {
        return Err(REASON_CODE_PAGE);
    }
    if length == 0 {
        return Err(REASON_EMPTY);
    }
    if range_count > MAX_RANGES {
        return Ok(selection_too_long());
    }

    let ranges = read_ranges(&send, range_count, length)?;
    let selected_bytes: usize = ranges.iter().map(Range::len).sum();
    if selected_bytes > MAX_SELECTION_BYTES {
        return Ok(selection_too_long());
    }
    let document_limit = if selected_bytes > 0 {
        MAX_DOCUMENT_BYTES_WITH_SELECTION
    } else {
        MAX_DOCUMENT_BYTES_WITHOUT_SELECTION
    };
    if length > document_limit {
        return Err(REASON_TOO_LARGE);
    }

    let document =
        DocumentText::decode(fetch_text(length)?, code_page, length).ok_or(REASON_TEXT_MISMATCH)?;
    let pieces: Option<Vec<String>> = ranges
        .iter()
        .map(|range| document.slice(range.clone()))
        .collect();
    let selection = selection_text_outcome(&pieces.ok_or(REASON_TEXT_MISMATCH)?.join("\n"));
    let has_selection = !selection.selected_text.is_empty();

    let (before_end, after_start) = match (ranges.first(), ranges.last()) {
        (Some(first), Some(last)) if has_selection => (first.start, last.end),
        _ => {
            let caret = send(SCI_GETCURRENTPOS, 0)?;
            (caret, caret)
        }
    };

    Ok(TextContext {
        source: SOURCE.to_string(),
        text_before: document
            .text_before(before_end)
            .ok_or(REASON_TEXT_MISMATCH)?,
        selected_text: selection.selected_text,
        text_after: document
            .text_after(after_start)
            .ok_or(REASON_TEXT_MISMATCH)?,
        selection_truncated: selection.selection_truncated,
        // A paste would turn letters outside the system code page into question marks, put the
        // whole result into every range, or do nothing.
        selection_read_only: has_selection
            && (code_page == SINGLE_BYTE_CODE_PAGE || ranges.len() > 1 || file_read_only),
    })
}

/// Reads the selected ranges from the top of the document to the bottom. They are read one by one
/// because for a column `SCI_GETSELECTIONSTART` and `SCI_GETSELECTIONEND` give the whole block
/// between its corners, including text that is not selected.
fn read_ranges(
    send: &impl Fn(u32, usize) -> Result<usize, &'static str>,
    count: usize,
    length: usize,
) -> Result<Vec<Range<usize>>, &'static str> {
    let mut ranges = Vec::with_capacity(count);
    for index in 0..count {
        let range = send(SCI_GETSELECTIONNSTART, index)?..send(SCI_GETSELECTIONNEND, index)?;
        if range.start > range.end || range.end > length {
            return Err(REASON_TEXT_MISMATCH);
        }
        ranges.push(range);
    }
    // For a column dragged upwards Scintilla reports the ranges from the bottom up.
    ranges.sort_by_key(|range| range.start);
    Ok(ranges)
}

fn selection_too_long() -> TextContext {
    TextContext {
        source: SOURCE.to_string(),
        selection_truncated: true,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE, WINDOW_STYLE,
    };
    use windows::core::{HSTRING, w};

    /// Answers like Scintilla and records the messages it was sent.
    struct FakeEditor {
        text: String,
        code_page: usize,
        length: usize,
        read_only: bool,
        caret: usize,
        ranges: Vec<(usize, usize)>,
        silent_on: Option<u32>,
        sent: RefCell<Vec<u32>>,
    }

    impl FakeEditor {
        fn utf8(text: &str) -> Self {
            Self {
                text: text.to_string(),
                code_page: UTF8_CODE_PAGE,
                length: text.len(),
                read_only: false,
                caret: 0,
                ranges: vec![(0, 0)],
                silent_on: None,
                sent: RefCell::default(),
            }
        }

        fn single_byte(text: &str) -> Self {
            Self {
                code_page: SINGLE_BYTE_CODE_PAGE,
                length: text.chars().count(),
                ..Self::utf8(text)
            }
        }

        fn answer(&self, message: u32, reply: Option<usize>) -> Result<usize, &'static str> {
            self.sent.borrow_mut().push(message);
            reply
                .filter(|_| self.silent_on != Some(message))
                .ok_or(REASON_NO_REPLY)
        }

        fn read(&self) -> Result<TextContext, &'static str> {
            read_with(
                |message, wparam| {
                    let reply = match message {
                        SCI_GETSELECTIONS => Some(self.ranges.len()),
                        SCI_GETLENGTH => Some(self.length),
                        SCI_GETCODEPAGE => Some(self.code_page),
                        SCI_GETREADONLY => Some(self.read_only as usize),
                        SCI_GETCURRENTPOS => Some(self.caret),
                        SCI_GETSELECTIONNSTART => self.ranges.get(wparam).map(|range| range.0),
                        SCI_GETSELECTIONNEND => self.ranges.get(wparam).map(|range| range.1),
                        _ => None,
                    };
                    self.answer(message, reply)
                },
                |_length| {
                    self.answer(WM_GETTEXT, Some(0))?;
                    Ok(self.text.encode_utf16().collect())
                },
            )
        }

        fn text_was_fetched(&self) -> bool {
            self.sent.borrow().contains(&WM_GETTEXT)
        }
    }

    /// A window with this text, to run the real `WM_GETTEXT` against.
    struct TextWindow(HWND);

    impl TextWindow {
        fn new(text: &str) -> Self {
            let window = unsafe {
                CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    w!("STATIC"),
                    &HSTRING::from(text),
                    WINDOW_STYLE(0),
                    0,
                    0,
                    0,
                    0,
                    None,
                    None,
                    None,
                    None,
                )
            };
            Self(window.expect("the window must be created"))
        }

        fn fetch(&self, length: usize) -> Vec<u16> {
            fetch_document_text(self.0, length, Instant::now() + READ_TIMEOUT)
                .expect("the window must answer")
        }
    }

    impl Drop for TextWindow {
        fn drop(&mut self) {
            unsafe { DestroyWindow(self.0) }.expect("the window must be destroyed");
        }
    }

    #[test]
    fn utf8_text_with_cyrillic_cjk_and_emoji_is_cut_exactly() {
        let (before, selected, after) = ("До 漢字 😀 ", "Обрано 漢字 😀", " Після 😀 漢字");
        let end = before.len() + selected.len();

        let context = FakeEditor {
            ranges: vec![(before.len(), end)],
            ..FakeEditor::utf8(&format!("{before}{selected}{after}"))
        }
        .read()
        .unwrap();

        assert_eq!(context.source, "scintilla");
        assert_eq!(context.text_before, before);
        assert_eq!(context.selected_text, selected);
        assert_eq!(context.text_after, after);
        assert!(!context.selection_truncated);
        assert!(!context.selection_read_only);
    }

    #[test]
    fn single_byte_text_is_cut_exactly_and_must_not_be_pasted_over() {
        let context = FakeEditor {
            ranges: vec![(5, 9)],
            ..FakeEditor::single_byte("café déjà vu")
        }
        .read()
        .unwrap();

        assert_eq!(context.text_before, "café ");
        assert_eq!(context.selected_text, "déjà");
        assert_eq!(context.text_after, " vu");
        assert!(context.selection_read_only);
    }

    #[test]
    fn without_a_selection_500_characters_before_the_caret_and_300_after_are_read() {
        let (before, after) = ("é".repeat(600), "ü".repeat(400));
        let text = format!("{before}{after}");
        let editors = [
            (before.len(), FakeEditor::utf8(&text)),
            (600, FakeEditor::single_byte(&text)),
        ];
        for (caret, editor) in editors {
            let code_page = editor.code_page;
            let context = FakeEditor {
                caret,
                ranges: vec![(caret, caret)],
                ..editor
            }
            .read()
            .unwrap();

            assert_eq!(context.selected_text, "", "code page {code_page}");
            assert_eq!(
                context.text_before,
                "é".repeat(500),
                "code page {code_page}"
            );
            assert_eq!(context.text_after, "ü".repeat(300), "code page {code_page}");
            assert!(!context.selection_read_only, "code page {code_page}");
        }
    }

    #[test]
    fn column_dragged_upwards_is_joined_from_top_to_bottom_and_must_not_be_pasted_over() {
        let context = FakeEditor {
            ranges: vec![(14, 16), (8, 10), (2, 4)],
            ..FakeEditor::utf8("a-11-\nb-22-\nc-33-")
        }
        .read()
        .unwrap();

        assert_eq!(context.selected_text, "11\n22\n33");
        assert_eq!(context.text_before, "a-");
        assert_eq!(context.text_after, "-");
        assert!(context.selection_read_only);
    }

    #[test]
    fn several_carets_give_the_text_around_the_current_one() {
        let context = FakeEditor {
            caret: 6,
            ranges: vec![(1, 1), (6, 6), (9, 9)],
            ..FakeEditor::utf8("hello world")
        }
        .read()
        .unwrap();

        assert_eq!(context.selected_text, "");
        assert_eq!(context.text_before, "hello ");
        assert_eq!(context.text_after, "world");
        assert!(!context.selection_read_only);
    }

    #[test]
    fn selection_in_a_read_only_file_must_not_be_pasted_over() {
        let context = FakeEditor {
            read_only: true,
            ranges: vec![(6, 11)],
            ..FakeEditor::utf8("hello world")
        }
        .read()
        .unwrap();

        assert_eq!(context.selected_text, "world");
        assert!(context.selection_read_only);
    }

    #[test]
    fn whitespace_only_selection_gives_the_text_around_the_caret() {
        let context = FakeEditor {
            caret: 2,
            ranges: vec![(1, 4)],
            ..FakeEditor::utf8("a   b")
        }
        .read()
        .unwrap();

        assert_eq!(context.selected_text, "");
        assert_eq!(context.text_before, "a ");
        assert_eq!(context.text_after, "  b");
    }

    #[test]
    fn selection_at_every_limit_is_read() {
        let four_byte_characters = "😀".repeat(6000);
        let ranges = (0..500).map(|index| (index, index + 1)).collect();
        let cases = [
            (
                vec![(0, four_byte_characters.len())],
                four_byte_characters.as_str(),
                four_byte_characters.clone(),
            ),
            (ranges, &"a".repeat(500), vec!["a"; 500].join("\n")),
        ];
        for (ranges, text, expected) in cases {
            let context = FakeEditor {
                ranges,
                ..FakeEditor::utf8(text)
            }
            .read()
            .unwrap();

            assert!(!context.selection_truncated);
            assert_eq!(context.selected_text, expected);
        }
    }

    #[test]
    fn selection_over_a_limit_is_reported_as_too_long() {
        let ranges = (0..501).map(|index| (index, index + 1)).collect();
        // Only the character limit needs the text: the other two exist to avoid fetching it.
        let cases = [
            ("6001 characters", vec![(0, 6001)], true),
            ("24001 bytes", vec![(0, 24_001)], false),
            ("501 ranges", ranges, false),
        ];
        for (name, ranges, fetched) in cases {
            let editor = FakeEditor {
                ranges,
                ..FakeEditor::utf8(&"a".repeat(30_000))
            };
            let context = editor.read().unwrap();

            assert!(context.selection_truncated, "{name}");
            assert_eq!(context.selected_text, "", "{name}");
            assert_eq!(editor.text_was_fetched(), fetched, "{name}");
        }
    }

    #[test]
    fn text_of_a_document_over_the_size_limit_is_not_fetched() {
        const MIB_64: usize = 64 * 1024 * 1024;
        let cases = [
            ("caret, at the limit", (0, 0), 1_000_000, true),
            ("caret, over the limit", (0, 0), 1_000_001, false),
            ("selection, at the limit", (0, 1), MIB_64, true),
            ("selection, over the limit", (0, 1), MIB_64 + 1, false),
        ];
        for (name, range, length, fetched) in cases {
            let editor = FakeEditor {
                length,
                ranges: vec![range],
                ..FakeEditor::utf8("a")
            };
            // The fake holds one character, so a fetched text never has the reported length.
            let reason = if fetched {
                "scintilla_text_mismatch"
            } else {
                "scintilla_too_large"
            };

            assert_eq!(editor.read().unwrap_err(), reason, "{name}");
            assert_eq!(editor.text_was_fetched(), fetched, "{name}");
        }
    }

    #[test]
    fn text_that_does_not_match_the_positions_is_rejected() {
        let utf8 = || FakeEditor::utf8("aé");
        let single_byte = || FakeEditor::single_byte("aé");
        #[rustfmt::skip]
        let cases = [
            ("UTF-8, other length", FakeEditor { length: 4, ..utf8() }),
            ("UTF-8, range inside a character", FakeEditor { ranges: vec![(0, 2)], ..utf8() }),
            ("UTF-8, caret inside a character", FakeEditor { caret: 2, ..utf8() }),
            ("UTF-8, range past the end", FakeEditor { ranges: vec![(0, 4)], ..utf8() }),
            ("UTF-8, caret past the end", FakeEditor { caret: 4, ..utf8() }),
            ("single-byte, other length", FakeEditor { length: 3, ..single_byte() }),
            ("single-byte, caret past the end", FakeEditor { caret: 3, ..single_byte() }),
        ];
        for (name, editor) in cases {
            let reason = editor.read().unwrap_err();
            assert_eq!(reason, "scintilla_text_mismatch", "{name}");
        }
    }

    #[test]
    fn unsupported_document_is_rejected_without_fetching_the_text() {
        let japanese = FakeEditor {
            code_page: 932,
            ..FakeEditor::utf8("a")
        };
        let no_ranges = FakeEditor {
            ranges: vec![],
            ..FakeEditor::utf8("a")
        };
        let cases = [
            (japanese, "scintilla_code_page"),
            (no_ranges, "scintilla_no_reply"),
            (FakeEditor::utf8(""), "empty"),
        ];
        for (editor, reason) in cases {
            assert_eq!(editor.read().unwrap_err(), reason);
            assert!(!editor.text_was_fetched(), "{reason}");
        }
    }

    #[test]
    fn nothing_is_sent_after_a_message_without_a_reply() {
        let messages = [
            SCI_GETSELECTIONS,
            SCI_GETLENGTH,
            SCI_GETCODEPAGE,
            SCI_GETREADONLY,
            SCI_GETSELECTIONNSTART,
            SCI_GETSELECTIONNEND,
            WM_GETTEXT,
            SCI_GETCURRENTPOS,
        ];
        for (index, message) in messages.into_iter().enumerate() {
            let editor = FakeEditor {
                silent_on: Some(message),
                ..FakeEditor::utf8("a")
            };

            assert_eq!(editor.read().unwrap_err(), "scintilla_no_reply");
            assert_eq!(*editor.sent.borrow(), messages[..=index]);
        }
    }

    #[test]
    fn window_text_is_fetched_whole() {
        let text = "Привіт 😀";
        let units: Vec<u16> = text.encode_utf16().collect();

        // The tightest case is a text with as many bytes as units.
        assert_eq!(
            TextWindow::new("hello").fetch(5),
            "hello".encode_utf16().collect::<Vec<_>>()
        );
        assert_eq!(TextWindow::new(text).fetch(text.len()), units);
    }

    #[test]
    fn text_that_grew_after_its_length_was_read_is_rejected() {
        let window = TextWindow::new("hello, world");
        for code_page in [UTF8_CODE_PAGE, SINGLE_BYTE_CODE_PAGE] {
            let document = DocumentText::decode(window.fetch(5), code_page, 5);
            assert!(document.is_none(), "code page {code_page}");
        }
    }

    #[test]
    fn nothing_is_sent_after_the_deadline() {
        let window = TextWindow::new("hello");

        let fetched = fetch_document_text(window.0, 5, Instant::now());

        assert_eq!(fetched, Err("scintilla_no_reply"));
    }
}
