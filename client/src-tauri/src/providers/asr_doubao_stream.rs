// 豆包流式语音识别 2.0 — 使用流式输入模式（bigmodel_nostream）
// 录完后一次性发送 PCM 音频，等最终结果返回

use super::diag;
use super::doubao_auth::{self, DoubaoAuth};
use super::doubao_protocol;
use super::types::{AsrProviderConfig, AsrResult, TestResult};
use crate::error_protocol::ErrorCode;
use futures_util::{SinkExt, StreamExt};
use std::time::Instant;
use tokio_tungstenite::tungstenite;

const WS_URL: &str = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream";
const SCOPE: &str = "doubao/nostream";

/// 建立 nostream 连接：按「小时版 → 并发版」依次试资源 ID。
///
/// 之前这里写死小时版，而双向流式路径早就在两者间兜底了 —— 于是只开通并发版的账号
/// 出现「实时字幕能用、普通录音识别连不上」这种自相矛盾的现象。两条路径口径统一。
async fn connect(
    auth: &DoubaoAuth<'_>,
    scope: &str,
) -> Result<
    (
        tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        &'static str,
    ),
    String,
> {
    let mut failures: Vec<tungstenite::Error> = Vec::new();
    for resource_id in doubao_auth::SAUC_RESOURCE_CANDIDATES {
        let mut builder = tungstenite::http::Request::builder()
            .uri(WS_URL)
            .header("Host", "openspeech.bytedance.com")
            .header("X-Api-Resource-Id", *resource_id)
            .header("X-Api-Connect-Id", uuid::Uuid::new_v4().to_string())
            .header(
                "Sec-WebSocket-Key",
                tungstenite::handshake::client::generate_key(),
            )
            .header("Sec-WebSocket-Version", "13")
            .header("Connection", "Upgrade")
            .header("Upgrade", "websocket");
        for (name, value) in auth.headers() {
            builder = builder.header(name, value);
        }
        let request = builder.body(()).map_err(|e| {
            diag::fail_code(
                scope,
                "build_request",
                ErrorCode::ConnectFailed,
                format!("Failed to build request: {}", e),
            )
        })?;

        match tokio_tungstenite::connect_async(request).await {
            Ok((ws, response)) => {
                doubao_auth::log_ws_logid(
                    &format!(
                        "{} resourceId={} auth={}",
                        scope,
                        resource_id,
                        auth.mode_name()
                    ),
                    &response,
                );
                return Ok((ws, resource_id));
            }
            Err(e) => {
                let text = e.to_string();
                // Log every resource attempt: an account that has only the concurrent edition
                // enabled fails once on the hourly-edition attempt and then succeeds. This line
                // does not mean the connection finally failed, but it is direct evidence of
                // which billing edition the account has.
                diag::log(
                    scope,
                    "connect_attempt_failed",
                    &format!(
                        "resourceId={} auth={} err={}",
                        resource_id,
                        auth.mode_name(),
                        diag::truncate(&text, 200)
                    ),
                );
                failures.push(e);
            }
        }
    }
    Err(final_connect_failure(scope, &failures))
}

/// Builds the terminal connect failure from the last attempted resource. A 403 on the first
/// resource is expected noise for accounts that only have one edition (see the attempt log),
/// so the final error must describe the last attempt, not the first one.
fn final_connect_failure(scope: &str, attempts: &[tungstenite::Error]) -> String {
    match attempts.last() {
        Some(error) => diag::fail_websocket(
            scope,
            "connect",
            error,
            format!("WebSocket connection failed: {}", error),
        ),
        None => diag::fail_code(
            scope,
            "connect",
            ErrorCode::ConnectFailed,
            String::from("WebSocket connection failed: Unknown error"),
        ),
    }
}

/// Builds the failure for an error frame. The stage and the prefix ("Server error" or
/// "Recognition error") keep the previous message text; only the code changes, and it comes from
/// [`doubao_auth::response_error_code`].
fn server_error_failure(
    stage: &str,
    prefix: &str,
    resp: &doubao_protocol::ServerResponse,
) -> String {
    diag::fail_code(
        SCOPE,
        stage,
        doubao_auth::response_error_code(resp),
        format!(
            "{}: {}{}",
            prefix,
            resp.payload,
            doubao_auth::explain_payload(&resp.payload)
        ),
    )
}

pub async fn transcribe(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
) -> Result<AsrResult, String> {
    let pcm_data =
        base64::Engine::decode(&base64::engine::general_purpose::STANDARD, audio_pcm_b64).map_err(
            |e| {
                diag::fail_code(
                    SCOPE,
                    "decode_b64",
                    ErrorCode::ConnectFailed,
                    format!("Failed to decode base64 audio: {}", e),
                )
            },
        )?;

    if pcm_data.is_empty() {
        diag::empty_result(SCOPE, "Input audio was empty; provider request was skipped");
        return Ok(AsrResult {
            text: String::new(),
            elapsed_ms: 0,
        });
    }

    let auth = DoubaoAuth::from_config(config);
    if let Some(missing) = auth.missing_field() {
        return Err(diag::fail_code(
            SCOPE,
            "credentials",
            ErrorCode::ProviderBadKey,
            format!("Doubao ASR is missing {}; complete it in Settings", missing),
        ));
    }
    let uid = auth.uid().to_string();

    // 进门先记「送出去的是什么」：音频多长、采样率、几个热词、哪套鉴权。
    // 长音频失败而短音频正常这类问题，第一步要确认的就是客户端确实把整段音频发了出去。
    let audio_sec = pcm_data.len() as f64 / (sample_rate.max(1) as f64 * 2.0);
    diag::log(
        SCOPE,
        "start",
        &format!(
            "pcm_bytes={} audio_sec={:.1} rate={} hotwords={} auth={}",
            pcm_data.len(),
            audio_sec,
            sample_rate,
            hotwords.len(),
            auth.mode_name()
        ),
    );

    let start = Instant::now();

    let (mut ws, resource_id) = connect(&auth, SCOPE).await?;

    // 1. 发送 full client request
    let mut request_params = serde_json::json!({
        "model_name": "bigmodel",
        "enable_itn": true,
        "enable_punc": true,
        "result_type": "full",
        "show_utterances": true
    });
    // 注入热词（如果有）：流式接口热词须放在 request.corpus.context
    if let Some(ctx) = doubao_protocol::build_hotword_context(hotwords) {
        request_params["corpus"] = serde_json::json!({ "context": ctx });
    }

    let client_request = serde_json::json!({
        "user": { "uid": uid },
        "audio": {
            "format": "pcm",
            "rate": sample_rate,
            "bits": 16,
            "channel": 1
        },
        "request": request_params
    });

    let request_frame = doubao_protocol::build_full_client_request(
        &serde_json::to_string(&client_request).unwrap(),
    );
    ws.send(tungstenite::Message::Binary(request_frame.into()))
        .await
        .map_err(|e| {
            diag::fail_code(
                SCOPE,
                "send_request",
                diag::websocket_code(&e),
                format!("Failed to send request: {}", e),
            )
        })?;

    // Wait for the server acknowledgement.
    if let Some(msg) = ws.next().await {
        let msg = msg.map_err(|e| {
            diag::fail_code(
                SCOPE,
                "recv_ack",
                diag::websocket_code(&e),
                format!("Failed to receive acknowledgement: {}", e),
            )
        })?;
        if let tungstenite::Message::Binary(data) = msg {
            let resp = doubao_protocol::parse_server_response(&data)
                .map_err(|e| diag::fail_code(SCOPE, "parse_ack", ErrorCode::ConnectFailed, e))?;
            if resp.is_error {
                // The payload here is the server's error description (quota/resource/auth), not
                // recognized text.
                return Err(server_error_failure(
                    "server_error_on_ack",
                    "Server error",
                    &resp,
                ));
            }
        }
    }

    // 2. 发送音频数据（直接发 PCM，不转 WAV）
    // nostream 模式下服务端等最后一包才处理，一次性发完最快
    let audio_frame = doubao_protocol::build_audio_request(&pcm_data, true);
    ws.send(tungstenite::Message::Binary(audio_frame.into()))
        .await
        .map_err(|e| {
            diag::fail_code(
                SCOPE,
                "send_audio",
                diag::websocket_code(&e),
                format!("Failed to send audio: {}", e),
            )
        })?;

    // 3. 接收结果（bigmodel_async 双向流式：每包输入对应一包返回，取最终结果）
    let mut final_text = String::new();
    // 有没有收到「最后一包」标记。这个标记是区分下面两种情况的唯一依据：
    //   收到了 + 文本为空 = 服务端确实没听出内容（用户可能真的没说话）
    //   没收到 + 文本为空 = 这次调用失败了，服务端在给结果前就断开
    // 以前两种都返回 Ok(空文本)，于是失败被显示成「未检测到有效声音」，
    // 日志里一个字都没有 —— 排查一次要来回问用户好几轮。
    let mut saw_last = false;
    let mut last_payload_desc = String::from("(no result packet received)");

    while let Some(msg) = ws.next().await {
        let msg = msg.map_err(|e| {
            diag::fail_code(
                SCOPE,
                "recv",
                diag::websocket_code(&e),
                format!("Failed to receive result: {}", e),
            )
        })?;
        match msg {
            tungstenite::Message::Binary(data) => {
                let resp = doubao_protocol::parse_server_response(&data).map_err(|e| {
                    diag::fail_code(SCOPE, "parse_result", ErrorCode::ConnectFailed, e)
                })?;
                if resp.is_error {
                    return Err(server_error_failure(
                        "server_error",
                        "Recognition error",
                        &resp,
                    ));
                }

                last_payload_desc = diag::describe_json(&resp.payload);

                // 解析 JSON 结果，持续更新 final_text
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&resp.payload) {
                    if let Some(text) = json
                        .get("result")
                        .and_then(|r| r.get("text"))
                        .and_then(|t| t.as_str())
                    {
                        if !text.is_empty() {
                            final_text = text.to_string();
                        }
                    }
                }

                if resp.is_last {
                    saw_last = true;
                    break;
                }
            }
            tungstenite::Message::Close(frame) => {
                let reason = frame
                    .map(|f| format!("code={} reason={}", f.code, diag::truncate(&f.reason, 200)))
                    .unwrap_or_else(|| "No details".to_string());
                if !saw_last {
                    let _ = ws.close(None).await;
                    // The server closed the connection without a final result: an exhausted
                    // quota, a resource that is not enabled, and an exceeded limit all look like
                    // this. It must be an error, not a fake success with no text.
                    return Err(diag::fail_code(
                        SCOPE,
                        "closed_before_result",
                        ErrorCode::ConnectFailed,
                        format!(
                            "Doubao closed the connection before recognition completed ({})",
                            reason
                        ),
                    ));
                }
                diag::log(SCOPE, "close", &reason);
                break;
            }
            _ => {}
        }
    }

    // 关闭连接
    let _ = ws.close(None).await;

    let elapsed_ms = start.elapsed().as_millis() as u64;

    // The stream ended without ever seeing the last packet; this call did not complete either.
    if !saw_last {
        return Err(diag::fail_code(
            SCOPE,
            "stream_ended_without_result",
            ErrorCode::ConnectFailed,
            format!(
                "Doubao connection ended without a final result (received_chars={} elapsed={}ms)",
                final_text.chars().count(),
                elapsed_ms
            ),
        ));
    }

    if final_text.is_empty() {
        diag::empty_result(
            SCOPE,
            &format!(
                "Server returned a final result with an empty transcript resourceId={} audio_sec={:.1} elapsed={}ms {}",
                resource_id, audio_sec, elapsed_ms, last_payload_desc
            ),
        );
    } else {
        diag::ok(SCOPE, elapsed_ms, final_text.chars().count());
    }

    Ok(AsrResult {
        text: final_text,
        elapsed_ms,
    })
}

pub async fn test_connection(config: &AsrProviderConfig) -> TestResult {
    let auth = DoubaoAuth::from_config(config);
    if let Some(missing) = auth.missing_field() {
        return TestResult {
            ok: false,
            message: format!("{} has not been configured", missing),
            elapsed_ms: 0,
            detail: String::new(),
        };
    }

    let start = Instant::now();

    match connect(&auth, "doubao/nostream-test").await {
        Ok((mut ws, resource_id)) => {
            let _ = ws.close(None).await;
            let elapsed_ms = start.elapsed().as_millis() as u64;
            // The resource ID decides billing (duration vs concurrency); report which one matched.
            super::connection::success_result(elapsed_ms, format!("Resource: {}", resource_id))
        }
        Err(e) => {
            let elapsed_ms = start.elapsed().as_millis() as u64;
            TestResult {
                ok: false,
                message: e,
                elapsed_ms,
                detail: String::new(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn http_error(status: u16) -> tungstenite::Error {
        let response = tungstenite::http::Response::builder()
            .status(status)
            .body(Some(Vec::new()))
            .unwrap();
        tungstenite::Error::Http(response)
    }

    fn envelope_code(message: &str) -> &str {
        crate::error_protocol::decode(message)
            .unwrap_or_else(|| panic!("not an envelope: {}", message))
            .0
    }

    #[test]
    fn final_connect_failure_describes_the_last_attempt() {
        let attempts = vec![http_error(403), http_error(403)];
        assert_eq!(
            envelope_code(&final_connect_failure(SCOPE, &attempts)),
            "provider_forbidden"
        );

        // The first resource can be rejected with 403 for accounts that only have one edition;
        // a later transport failure must not be reported as that first 403.
        let attempts = vec![
            http_error(403),
            tungstenite::Error::Io(std::io::Error::new(
                std::io::ErrorKind::ConnectionRefused,
                "refused",
            )),
        ];
        assert_eq!(
            envelope_code(&final_connect_failure(SCOPE, &attempts)),
            "provider_unreachable"
        );
    }

    /// Builds a raw error frame: 4 header bytes, the error code, the message size and the
    /// message, in the layout `parse_server_response` reads.
    fn error_frame(error_code: u32, message: &str) -> doubao_protocol::ServerResponse {
        let mut frame = vec![0x11, 0xF0, 0x00, 0x00];
        frame.extend_from_slice(&error_code.to_be_bytes());
        frame.extend_from_slice(&(message.len() as u32).to_be_bytes());
        frame.extend_from_slice(message.as_bytes());
        doubao_protocol::parse_server_response(&frame).expect("error frame must parse")
    }

    /// An error frame's own code decides the category. The old text scan saw "quota" in the
    /// hint and reported an unsupported format as a rate limit.
    #[test]
    fn server_error_frame_uses_its_status_code() {
        let resp = error_frame(
            45000151,
            r#"{"code":45000151,"message":"unsupported audio format"}"#,
        );
        let failure = server_error_failure("server_error", "Recognition error", &resp);
        assert_eq!(
            envelope_code(&failure),
            "provider_invalid_audio",
            "{failure}"
        );
        let (_, detail) = crate::error_protocol::decode(&failure).expect("envelope");
        assert!(detail.starts_with("Recognition error: "), "{failure}");
    }

    /// When the frame carries no usable code, the JSON code in the payload is the fallback.
    #[test]
    fn server_error_frame_falls_back_to_the_json_code() {
        let resp = error_frame(0, r#"{"code":"45000001"}"#);
        let failure = server_error_failure("server_error_on_ack", "Server error", &resp);
        assert_eq!(envelope_code(&failure), "provider_bad_request", "{failure}");
    }

    /// Neither place has a known code: the failure stays connect_failed.
    #[test]
    fn unknown_server_error_code_stays_connect_failed() {
        let resp = error_frame(987654321, r#"{"message":"boom"}"#);
        let failure = server_error_failure("server_error", "Recognition error", &resp);
        assert_eq!(envelope_code(&failure), "connect_failed", "{failure}");
    }

    /// The frame's field is the documented location of the code, so it wins over a different
    /// code in the JSON payload.
    #[test]
    fn frame_error_code_wins_over_the_json_code() {
        let resp = error_frame(45000151, r#"{"code":"45000001"}"#);
        assert_eq!(
            doubao_auth::response_error_code(&resp),
            ErrorCode::ProviderInvalidAudio
        );
    }
}
