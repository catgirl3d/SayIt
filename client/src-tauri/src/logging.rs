use std::io::Write;
use std::sync::Mutex;

/// Persistent log file writer — opened once, reused across calls.
static LOG_FILE: std::sync::LazyLock<Mutex<Option<std::fs::File>>> =
    std::sync::LazyLock::new(|| {
        let file = open_log_file();
        Mutex::new(file)
    });

/// Max log file size before rotation (5 MB)
const MAX_LOG_SIZE: u64 = 5 * 1024 * 1024;
/// Number of rotated files to keep
const ROTATED_FILES_KEEP: usize = 3;

#[cfg(not(test))]
fn log_dir() -> std::path::PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("com.sayit.app")
        .join("logs")
}

#[cfg(test)]
fn log_dir() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("sayit-test-logs-{}", std::process::id()))
}

fn log_file_path() -> std::path::PathBuf {
    log_dir().join("sayit.log")
}

fn open_log_file() -> Option<std::fs::File> {
    let dir = log_dir();
    if let Err(e) = std::fs::create_dir_all(&dir) {
        eprintln!("[log] failed to create log dir {:?}: {}", dir, e);
        return None;
    }
    let path = log_file_path();
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .ok()
}

fn rotate_if_needed(file: &mut Option<std::fs::File>) {
    let path = log_file_path();
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    if size < MAX_LOG_SIZE {
        return;
    }

    // Windows refuses to rename a log file still open by this process. Release the handle
    // first; otherwise rotation fails silently and a long-running release install lets
    // sayit.log grow without bound.
    *file = None;

    // Rotate: sayit.log -> sayit.1.log, sayit.1.log -> sayit.2.log, etc.
    let dir = log_dir();
    for i in (1..ROTATED_FILES_KEEP).rev() {
        let from = dir.join(format!("sayit.{}.log", i));
        let to = dir.join(format!("sayit.{}.log", i + 1));
        let _ = std::fs::rename(&from, &to);
    }
    let rotated = dir.join("sayit.1.log");
    let _ = std::fs::rename(&path, &rotated);
    *file = open_log_file();
}

/// Collapses every embedded carriage return or newline to a space, so one call writes exactly
/// one physical log line. A detail that carries log-shaped text cannot forge a second line.
fn single_log_line(line: &str) -> std::borrow::Cow<'_, str> {
    if line.contains(['\r', '\n']) {
        std::borrow::Cow::Owned(line.replace(['\r', '\n'], " "))
    } else {
        std::borrow::Cow::Borrowed(line)
    }
}

pub(crate) fn write_log_line(line: &str) {
    // Use unwrap_or_else instead of unwrap(): a mutex poisoned by a panic must not permanently
    // disable logging. Otherwise one unexpected panic cascades into losing every later
    // diagnostic line — exactly what makes intermittent issues hardest to debug.
    let mut guard = LOG_FILE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    // Rotate check — reopen file if needed
    rotate_if_needed(&mut guard);
    if guard.is_none() {
        *guard = open_log_file();
    }
    if let Some(ref mut f) = *guard {
        let line = single_log_line(line);
        let ts = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        let _ = writeln!(f, "[{}] {}", ts, line);
        let _ = f.flush();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_call_writes_exactly_one_physical_line() {
        let forged = "detail\n[RUST] [provider] deepgram/asr recv FAILED code=provider_bad_key";
        let line = single_log_line(forged);
        assert_eq!(
            line,
            "detail [RUST] [provider] deepgram/asr recv FAILED code=provider_bad_key"
        );
        assert_eq!(line.lines().count(), 1);
        assert_eq!(single_log_line("plain line"), "plain line");
        assert_eq!(single_log_line("a\r\nb\nc\rd"), "a  b c d");
    }
}
