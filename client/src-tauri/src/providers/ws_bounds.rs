// Shared time limits for the WebSocket stages of the streaming ASR providers.
//
// Each stage needs its own limit because the right reaction differs. A connect timeout means the
// host never answered, so it is reported as an unreachable provider and a later retry (for
// example, a buffered file transcription) may help. A first-reply, write or finish timeout is a
// provider timeout. A close timeout is not a failure at all: by the time cleanup runs the
// recognition outcome is already decided, so it is only logged.
//
// Tests shorten these limits through `WsBounds` on the same internal functions the commands
// use, so a regression fails within the test budget instead of waiting the production 10 s.

use futures_util::{Sink, SinkExt};
use std::future::Future;
use std::time::Duration;
use tokio_tungstenite::tungstenite;

use super::asr_deepgram_live::{CLOSE_TIMEOUT, CONNECT_TIMEOUT, WRITE_TIMEOUT, WsSink, WsStream};
use super::diag;
use crate::error_protocol::ErrorCode;

/// The first server reply after a request: an acknowledgement, `session.updated` or
/// `task-started`. 15 s matches the existing wait for task-started in Qwen Audio.
pub(crate) const FIRST_REPLY_TIMEOUT: Duration = Duration::from_secs(15);

/// Per-stage limits of one streaming provider session.
#[derive(Clone, Copy, Debug)]
pub(crate) struct WsBounds {
    /// The WebSocket handshake. For Doubao, the overall connect budget is twice this value.
    pub(crate) connect: Duration,
    /// The first reply the protocol requires before audio can be sent.
    pub(crate) first_reply: Duration,
    /// One write of a complete WebSocket message.
    pub(crate) write: Duration,
    /// The closing handshake during cleanup.
    pub(crate) close: Duration,
}

impl WsBounds {
    /// The limits used by every command and by one-shot transcription.
    pub(crate) const PRODUCTION: Self = Self {
        connect: CONNECT_TIMEOUT,
        first_reply: FIRST_REPLY_TIMEOUT,
        write: WRITE_TIMEOUT,
        close: CLOSE_TIMEOUT,
    };
}

/// Runs `future` under `limit`. On expiry it returns the failure envelope for `stage`, so every
/// bounded stage reports the same way the provider failures do.
pub(crate) async fn with_limit<F, T>(
    limit: Duration,
    scope: &str,
    stage: &'static str,
    code: ErrorCode,
    message: String,
    future: F,
) -> Result<T, String>
where
    F: Future<Output = T>,
{
    match tokio::time::timeout(limit, future).await {
        Ok(value) => Ok(value),
        Err(_) => Err(diag::fail_code(scope, stage, code, message)),
    }
}

/// Outcome of one bounded write.
#[derive(Debug)]
pub(crate) enum WriteError {
    TimedOut,
    Failed(tungstenite::Error),
}

/// What one attempt to send the finish event under the finish deadline produced. `NotOpen` means
/// the session disappeared between the activity check and the send.
pub(crate) enum FinishWrite {
    Sent,
    NotOpen,
    TimedOut,
    Failed(tungstenite::Error),
}

/// Sends one WebSocket message, giving up after `limit`. This is the one write helper all four
/// modules use, both on a whole socket and on an already split send half, so a stuck write cannot
/// be bounded differently in one module than in another.
pub(crate) async fn send_bounded<S>(
    sink: &mut S,
    message: tungstenite::Message,
    limit: Duration,
) -> Result<(), WriteError>
where
    S: Sink<tungstenite::Message, Error = tungstenite::Error> + Unpin,
{
    match tokio::time::timeout(limit, sink.send(message)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => Err(WriteError::Failed(error)),
        Err(_) => Err(WriteError::TimedOut),
    }
}

/// Closes the send half of a split socket within `limit`. A timeout is only logged: the
/// recognition outcome is already decided, so a missing closing handshake is not a failure.
pub(crate) async fn close_split(sink: &mut WsSink, scope: &str, limit: Duration) {
    if tokio::time::timeout(limit, sink.close()).await.is_err() {
        diag::log(scope, "close_timeout", "the closing handshake timed out");
    }
}

/// Closes a whole socket within `limit`, with the same log-only treatment as [`close_split`].
pub(crate) async fn close_ws(ws: &mut WsStream, scope: &str, limit: Duration) {
    if tokio::time::timeout(limit, ws.close(None)).await.is_err() {
        diag::log(scope, "close_timeout", "the closing handshake timed out");
    }
}

#[cfg(test)]
impl WsBounds {
    /// Short limits for loopback tests: every stage is kept well under a second.
    pub(crate) fn test_limits(
        connect_ms: u64,
        first_reply_ms: u64,
        write_ms: u64,
        close_ms: u64,
    ) -> Self {
        Self {
            connect: Duration::from_millis(connect_ms),
            first_reply: Duration::from_millis(first_reply_ms),
            write: Duration::from_millis(write_ms),
            close: Duration::from_millis(close_ms),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    /// The wrapper must turn a future that never completes into the failure of the requested
    /// stage, with the requested code, no earlier than its limit.
    #[tokio::test]
    async fn a_pending_future_reports_the_stage_code_at_the_limit() {
        let limit = Duration::from_millis(50);
        let start = Instant::now();
        let result: Result<(), String> = with_limit(
            limit,
            "test/ws",
            "send_timeout",
            ErrorCode::ProviderTimeout,
            "Timed out sending".to_string(),
            std::future::pending(),
        )
        .await;

        let error = result.expect_err("a pending future must not complete");
        assert!(start.elapsed() >= limit);
        let (code, message) = crate::error_protocol::decode(&error).expect("failure envelope");
        assert_eq!(code, "provider_timeout");
        assert_eq!(message, "Timed out sending");
    }
}
