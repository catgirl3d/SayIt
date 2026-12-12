// 豆包（火山引擎）ASR 供应商
// 使用大模型录音文件极速版 HTTP API：一次请求即返回结果
// 接口：POST https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash

use super::diag;
use super::doubao_auth::{self, DoubaoAuth};
use super::doubao_protocol;
use super::types::{AsrProviderConfig, AsrResult, TestResult};
use crate::error_protocol::ErrorCode;
use std::time::Instant;

const RECOGNIZE_URL: &str = "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash";
const RESOURCE_ID: &str = "volc.bigasr.auc_turbo";
const SCOPE: &str = "doubao/flash";

// WAV 封装（火山引擎需要 WAV/MP3/OGG 格式）。公共实现在 wav.rs。
use super::wav::pcm_to_wav;

/// Builds the failure for a non-success `X-Api-Status-Code`. It takes the header values instead
/// of the HTTP response so the status table can be tested without a server; the message text is
/// unchanged and only the code comes from [`doubao_auth::status_error_code`]. The message carries
/// a plain-language explanation of the status because it is shown to the user as the "reason"
/// in history.
fn api_status_failure(status_code: &str, api_message: &str, http_summary: &str) -> String {
    let hint = doubao_auth::explain_status_code(status_code)
        .map(|t| format!("（{}）", t))
        .unwrap_or_default();
    diag::fail_code(
        SCOPE,
        "api_status",
        doubao_auth::status_error_code(status_code).unwrap_or(ErrorCode::ConnectFailed),
        format!(
            "Doubao ASR error {}{}: {} [{}]",
            status_code, hint, api_message, http_summary
        ),
    )
}

/// 调用豆包极速版 ASR
pub async fn transcribe(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Option<std::time::Duration>,
) -> Result<AsrResult, String> {
    // 解码 base64 PCM 数据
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

    // 转换为 WAV 格式并 base64 编码
    let wav_data = pcm_to_wav(&pcm_data, sample_rate);
    let wav_b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &wav_data);

    let auth = DoubaoAuth::from_config(config);
    if let Some(missing) = auth.missing_field() {
        return Err(diag::fail_code(
            SCOPE,
            "credentials",
            ErrorCode::ProviderBadKey,
            format!("Doubao ASR is missing {}; complete it in Settings", missing),
        ));
    }

    let audio_sec = pcm_data.len() as f64 / (sample_rate.max(1) as f64 * 2.0);
    diag::log(
        SCOPE,
        "start",
        &format!(
            "pcm_bytes={} audio_sec={:.1} rate={} hotwords={} auth={} resourceId={}",
            pcm_data.len(),
            audio_sec,
            sample_rate,
            hotwords.len(),
            auth.mode_name(),
            RESOURCE_ID
        ),
    );

    let mut request_params = serde_json::json!({
        "model_name": "bigmodel"
    });
    // 注入热词（如果有）：热词须放在 request.corpus.context
    if let Some(ctx) = doubao_protocol::build_hotword_context(hotwords) {
        request_params["corpus"] = serde_json::json!({ "context": ctx });
    }

    let body = serde_json::json!({
        "user": {
            "uid": auth.uid()
        },
        "audio": {
            "data": wav_b64
        },
        "request": request_params
    });

    let client = super::http_client::shared();
    let start = Instant::now();

    let mut req = client
        .post(RECOGNIZE_URL)
        .header("X-Api-Resource-Id", RESOURCE_ID)
        .header("X-Api-Request-Id", uuid::Uuid::new_v4().to_string())
        .header("X-Api-Sequence", "-1")
        .header("Content-Type", "application/json");
    for (name, value) in auth.headers() {
        req = req.header(name, value);
    }

    let resp = req
        .json(&body)
        .timeout(request_timeout.unwrap_or(std::time::Duration::from_secs(60)))
        .send()
        .await
        .map_err(|e| {
            diag::fail_code(
                SCOPE,
                "http_send",
                diag::reqwest_code(&e),
                format!("HTTP request failed: {}", e),
            )
        })?;

    let elapsed_ms = start.elapsed().as_millis() as u64;
    let http_summary = diag::http_summary(resp.status(), resp.headers());
    doubao_auth::log_http_logid(&format!("flash auth={}", auth.mode_name()), resp.headers());

    // 检查响应头中的状态码
    let status_code = resp
        .headers()
        .get("X-Api-Status-Code")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let api_message = resp
        .headers()
        .get("X-Api-Message")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    if !resp.status().is_success() {
        let status = resp.status();
        let body_text = resp.text().await.unwrap_or_default();
        return Err(diag::fail_http(
            SCOPE,
            "http_status",
            status.as_u16(),
            format!(
                "Doubao ASR request failed with HTTP {} [{} status={} msg={}]: {}",
                status,
                http_summary,
                if status_code.is_empty() {
                    "-"
                } else {
                    &status_code
                },
                if api_message.is_empty() {
                    "-"
                } else {
                    &api_message
                },
                diag::truncate(&body_text, 200)
            ),
        ));
    }

    let (body_text, data) = super::connection::read_json_body(resp, SCOPE, &http_summary).await?;

    // Check the API status code.
    // The old form was `status_code != "20000000" && !status_code.is_empty()`: when the status
    // header was missing, the whole check was skipped and a response with no result went all the
    // way to "empty text", which the user saw as "no valid speech detected". Now a missing header
    // gets its own log line, and the outcome is decided by whether result is present.
    if !status_code.is_empty() && status_code != "20000000" {
        return Err(api_status_failure(
            &status_code,
            &api_message,
            &http_summary,
        ));
    }
    if status_code.is_empty() {
        diag::log(SCOPE, "missing_status_header", &http_summary);
    }

    // Extract the recognized text. A missing result object means this is not a normal success
    // response; it must not silently pass as "nothing was recognized".
    let Some(result) = data.get("result") else {
        return Err(diag::fail_code(
            SCOPE,
            "no_result_field",
            ErrorCode::ConnectFailed,
            format!(
                "Doubao response contained no recognition result [{} status={}] {}",
                http_summary,
                if status_code.is_empty() {
                    "-"
                } else {
                    &status_code
                },
                diag::describe_json(&body_text)
            ),
        ));
    };

    let text = result
        .get("text")
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .to_string();

    if text.is_empty() {
        diag::empty_result(
            SCOPE,
            &format!(
                "Result contained an empty transcript audio_sec={:.1} elapsed={}ms [{} status={} msg={}]",
                audio_sec,
                elapsed_ms,
                http_summary,
                if status_code.is_empty() {
                    "-"
                } else {
                    &status_code
                },
                if api_message.is_empty() {
                    "-"
                } else {
                    &api_message
                }
            ),
        );
    } else {
        diag::ok(SCOPE, elapsed_ms, text.chars().count());
    }

    Ok(AsrResult { text, elapsed_ms })
}

/// 测试豆包 ASR 连接（发送一段极短的静音音频）
pub async fn test_connection(config: &AsrProviderConfig) -> TestResult {
    // Half a second of silent PCM (16 kHz, 16-bit).
    let silence = super::connection::silence_pcm();
    let wav = pcm_to_wav(&silence, 16000);
    let wav_b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &wav);

    let auth = DoubaoAuth::from_config(config);
    if let Some(missing) = auth.missing_field() {
        return TestResult {
            ok: false,
            message: format!("{} has not been configured", missing),
            elapsed_ms: 0,
            detail: String::new(),
        };
    }

    let body = serde_json::json!({
        "user": { "uid": auth.uid() },
        "audio": { "data": wav_b64 },
        "request": { "model_name": "bigmodel" }
    });

    let client = super::http_client::shared();
    let start = Instant::now();

    let mut req = client
        .post(RECOGNIZE_URL)
        .header("X-Api-Resource-Id", RESOURCE_ID)
        .header("X-Api-Request-Id", uuid::Uuid::new_v4().to_string())
        .header("X-Api-Sequence", "-1")
        .header("Content-Type", "application/json");
    for (name, value) in auth.headers() {
        req = req.header(name, value);
    }

    let result = req
        .json(&body)
        .timeout(super::connection::TEST_TIMEOUT)
        .send()
        .await;

    let elapsed_ms = start.elapsed().as_millis() as u64;

    match result {
        Ok(resp) => {
            doubao_auth::log_http_logid(
                &format!("flash test auth={}", auth.mode_name()),
                resp.headers(),
            );
            let status_code = resp
                .headers()
                .get("X-Api-Status-Code")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();

            if status_code == "20000000" || status_code == "20000003" {
                // 20000003 = silent audio, which still counts as a successful connection.
                super::connection::success_result(elapsed_ms, String::new())
            } else if resp.status().is_success() {
                TestResult {
                    ok: true,
                    message: format!(
                        "Connection successful ({}ms), status code: {}",
                        elapsed_ms, status_code
                    ),
                    elapsed_ms,
                    detail: String::new(),
                }
            } else {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                TestResult {
                    ok: false,
                    message: diag::fail_http(
                        "doubao/flash-test",
                        "http_status",
                        status.as_u16(),
                        format!("API error {}: {}", status, diag::truncate(&body, 100)),
                    ),
                    elapsed_ms,
                    detail: String::new(),
                }
            }
        }
        Err(e) => TestResult {
            ok: false,
            message: diag::fail_code(
                "doubao/flash-test",
                "http_send",
                diag::reqwest_code(&e),
                format!("Connection failed: {}", e),
            ),
            elapsed_ms,
            detail: String::new(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn envelope(message: &str) -> (String, String) {
        let (code, detail) = crate::error_protocol::decode(message)
            .unwrap_or_else(|| panic!("not an envelope: {}", message));
        (code.to_string(), detail.to_string())
    }

    /// A rejected resource used to be reported as a rate limit because its hint contains the
    /// word "quota"; the status table now decides, and 45000030 is forbidden.
    #[test]
    fn forbidden_status_is_not_reported_as_a_rate_limit() {
        let failure = api_status_failure(
            "45000030",
            "requested resource not granted",
            "http=200 x-tt-logid=20261213401",
        );
        assert_eq!(envelope(&failure).0, "provider_forbidden", "{failure}");
    }

    /// An unsupported audio format is a request problem, not a rate limit.
    #[test]
    fn unsupported_audio_status_is_invalid_audio() {
        let failure = api_status_failure("45000151", "unsupported audio format", "http=200");
        assert_eq!(envelope(&failure).0, "provider_invalid_audio", "{failure}");
    }

    /// The server-busy code has no dedicated category, so it stays connect_failed, and its hint
    /// text is unchanged.
    #[test]
    fn overloaded_status_stays_connect_failed_with_its_hint() {
        let failure = api_status_failure("55000031", "server busy", "http=200");
        assert_eq!(envelope(&failure).0, "connect_failed", "{failure}");
        assert!(
            failure.contains("Volcengine is overloaded; try again later"),
            "{failure}"
        );
    }
}
