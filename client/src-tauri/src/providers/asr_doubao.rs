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

/// Builds the failure for a rejected `X-Api-Status-Code`, in recognition and in the connection
/// test. It takes the header values instead of the HTTP response so the status table can be
/// tested without a server. The code comes from [`doubao_auth::status_error_code`], and the
/// message carries the plain-language hint from [`doubao_auth::explain_status_code`] because the
/// user sees it as the failure reason, in history or in the settings test. The caller passes its
/// log scope, so a rejection in the settings test is not logged as a failed recognition.
fn api_status_failure(
    scope: &str,
    status_code: &str,
    api_message: &str,
    http_summary: &str,
) -> String {
    let hint = doubao_auth::explain_status_code(status_code)
        .map(|t| format!("（{}）", t))
        .unwrap_or_default();
    diag::fail_code(
        scope,
        "api_status",
        doubao_auth::status_error_code(status_code).unwrap_or(ErrorCode::ConnectFailed),
        format!(
            "Doubao ASR error {}{}: {} [{}]",
            status_code, hint, api_message, http_summary
        ),
    )
}

/// How the `X-Api-Status-Code` header decides the outcome of an HTTP-2xx response.
#[derive(Clone, Copy, PartialEq, Eq)]
enum FlashStatus {
    Success,
    SilentAudio,
    Missing,
    Rejected,
}

fn flash_status(status_code: &str) -> FlashStatus {
    match status_code.trim() {
        "20000000" => FlashStatus::Success,
        "20000003" => FlashStatus::SilentAudio,
        "" => FlashStatus::Missing,
        _ => FlashStatus::Rejected,
    }
}

/// Authenticated request builder shared by recognition and the connection probe. Legacy
/// credentials travel in custom `X-Api-App-Key` / `X-Api-Access-Key` headers, and the current
/// console in `X-Api-Key`; reqwest strips none of them on a cross-host redirect, so the builder
/// pins the no-redirect client.
fn build_request(
    url: &str,
    auth: &DoubaoAuth<'_>,
) -> Result<reqwest::RequestBuilder, &'static str> {
    let client = super::http_client::shared_no_redirect()?;
    let mut request = client
        .post(url)
        .header("X-Api-Resource-Id", RESOURCE_ID)
        .header("X-Api-Request-Id", uuid::Uuid::new_v4().to_string())
        .header("X-Api-Sequence", "-1")
        .header("Content-Type", "application/json");
    for (name, value) in auth.headers() {
        request = request.header(name, value);
    }
    Ok(request)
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

    let request = build_request(RECOGNIZE_URL, &auth).map_err(|error| {
        diag::fail_code(
            SCOPE,
            "http_client",
            ErrorCode::ConnectFailed,
            format!("Failed to initialize the HTTP client: {}", error),
        )
    })?;
    let start = Instant::now();

    let resp = request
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

    // Read the status headers before the body: on HTTP 2xx the API status decides the outcome.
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

    recognition_outcome(
        resp,
        &status_code,
        &api_message,
        &http_summary,
        audio_sec,
        elapsed_ms,
    )
    .await
}

/// Handles an HTTP-2xx flash response. The status header is checked before the body is parsed:
/// silent audio (20000003) gives an empty result even when its undocumented body is not JSON, and
/// a rejected status is reported with its own code and hint instead of a body parse error.
async fn recognition_outcome(
    resp: reqwest::Response,
    status_code: &str,
    api_message: &str,
    http_summary: &str,
    audio_sec: f64,
    elapsed_ms: u64,
) -> Result<AsrResult, String> {
    let status = flash_status(status_code);
    match status {
        FlashStatus::SilentAudio => {
            diag::empty_result(
                SCOPE,
                &format!(
                    "Volcengine classified the audio as silent audio_sec={:.1} elapsed={}ms [{} status={}]",
                    audio_sec, elapsed_ms, http_summary, status_code
                ),
            );
            return Ok(AsrResult {
                text: String::new(),
                elapsed_ms,
            });
        }
        FlashStatus::Rejected => {
            return Err(api_status_failure(
                SCOPE,
                status_code,
                api_message,
                http_summary,
            ));
        }
        FlashStatus::Success | FlashStatus::Missing => {}
    }

    // Without the header the body decides: a result object means success, and a missing one fails
    // below. The connection test does not read the body and fails closed instead.
    if status == FlashStatus::Missing {
        diag::log(SCOPE, "missing_status_header", http_summary);
    }

    let (body_text, data) = super::connection::read_json_body(resp, SCOPE, http_summary).await?;

    // A missing result object means this is not a normal success response; it must not silently
    // pass as "nothing was recognized".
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
                    status_code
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
                    status_code
                },
                if api_message.is_empty() {
                    "-"
                } else {
                    api_message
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
            message: diag::fail_code(
                SCOPE,
                "credentials",
                ErrorCode::ProviderBadKey,
                format!("{} has not been configured", missing),
            ),
            elapsed_ms: 0,
            detail: String::new(),
        };
    }

    let body = serde_json::json!({
        "user": { "uid": auth.uid() },
        "audio": { "data": wav_b64 },
        "request": { "model_name": "bigmodel" }
    });

    let request = match build_request(RECOGNIZE_URL, &auth) {
        Ok(request) => request,
        Err(error) => {
            return TestResult {
                ok: false,
                message: diag::fail_code(
                    "doubao/flash-test",
                    "http_client",
                    ErrorCode::ConnectFailed,
                    format!("Failed to initialize the HTTP client: {}", error),
                ),
                elapsed_ms: 0,
                detail: String::new(),
            };
        }
    };
    let start = Instant::now();

    let result = request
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
            let api_message = resp
                .headers()
                .get("X-Api-Message")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let http_summary = diag::http_summary(resp.status(), resp.headers());
            connection_outcome(resp, &status_code, &api_message, &http_summary, elapsed_ms).await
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

/// Maps a flash response to the connection-test result. A non-2xx response fails on its HTTP
/// status even when it carries a success status header. A 2xx response succeeds only for 20000000
/// or 20000003 (silent audio, the expected answer to the silent test sample); a missing status
/// header fails closed because a bare HTTP 200 does not prove the resource works.
async fn connection_outcome(
    resp: reqwest::Response,
    status_code: &str,
    api_message: &str,
    http_summary: &str,
    elapsed_ms: u64,
) -> TestResult {
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return TestResult {
            ok: false,
            message: diag::fail_http(
                "doubao/flash-test",
                "http_status",
                status.as_u16(),
                format!("API error {}: {}", status, diag::truncate(&body, 100)),
            ),
            elapsed_ms,
            detail: String::new(),
        };
    }

    match flash_status(status_code) {
        FlashStatus::Success | FlashStatus::SilentAudio => {
            super::connection::success_result(elapsed_ms, String::new())
        }
        FlashStatus::Missing => TestResult {
            ok: false,
            message: diag::fail_code(
                "doubao/flash-test",
                "missing_status_header",
                ErrorCode::ConnectFailed,
                format!(
                    "Doubao response missing X-Api-Status-Code [{}]",
                    http_summary
                ),
            ),
            elapsed_ms,
            detail: String::new(),
        },
        FlashStatus::Rejected => TestResult {
            ok: false,
            message: api_status_failure(
                "doubao/flash-test",
                status_code,
                api_message,
                http_summary,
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
            SCOPE,
            "45000030",
            "requested resource not granted",
            "http=200 x-tt-logid=20261213401",
        );
        assert_eq!(envelope(&failure).0, "provider_forbidden", "{failure}");
    }

    /// An unsupported audio format is a request problem, not a rate limit.
    #[test]
    fn unsupported_audio_status_is_invalid_audio() {
        let failure = api_status_failure(SCOPE, "45000151", "unsupported audio format", "http=200");
        assert_eq!(envelope(&failure).0, "provider_invalid_audio", "{failure}");
    }

    /// The server-busy code has no dedicated category, so it stays connect_failed, and its hint
    /// text is unchanged.
    #[test]
    fn overloaded_status_stays_connect_failed_with_its_hint() {
        let failure = api_status_failure(SCOPE, "55000031", "server busy", "http=200");
        assert_eq!(envelope(&failure).0, "connect_failed", "{failure}");
        assert!(
            failure.contains("Volcengine is overloaded; try again later"),
            "{failure}"
        );
    }

    fn response(status: u16, body: &str) -> reqwest::Response {
        tokio_tungstenite::tungstenite::http::Response::builder()
            .status(status)
            .body(body.to_string())
            .unwrap()
            .into()
    }

    /// A 2xx response with a rejected API status fails the connection test.
    #[tokio::test]
    async fn rejected_status_fails_the_connection_test() {
        let result = connection_outcome(
            response(200, ""),
            "45000030",
            "requested resource not granted",
            "http=200",
            7,
        )
        .await;

        assert!(!result.ok);
        assert_eq!(envelope(&result.message).0, "provider_forbidden");
        assert!(result.message.contains("requested resource not granted"));
        assert_eq!(result.elapsed_ms, 7);
    }

    /// Both documented success statuses prove a working connection; 20000003 means silence.
    #[tokio::test]
    async fn accepted_statuses_are_successful_connections() {
        for status_code in ["20000000", "20000003"] {
            let result =
                connection_outcome(response(200, ""), status_code, "", "http=200", 5).await;
            assert!(result.ok, "{status_code}: {}", result.message);
        }
    }

    /// An HTTP error must fail even when it carries a success status header.
    #[tokio::test]
    async fn non_success_http_fails_even_with_a_success_status_header() {
        let result = connection_outcome(response(500, "boom"), "20000000", "", "http=500", 9).await;

        assert!(!result.ok);
        assert!(result.message.contains("500"), "{}", result.message);
    }

    /// Without a status header a bare HTTP 200 does not prove the provider works.
    #[tokio::test]
    async fn missing_status_header_fails_the_connection_test() {
        let result = connection_outcome(response(200, "{}"), "", "", "http=200", 3).await;

        assert!(!result.ok);
        assert_eq!(envelope(&result.message).0, "connect_failed");
        assert!(
            result.message.contains("X-Api-Status-Code"),
            "{}",
            result.message
        );
    }

    /// 20000003 is documented as silent audio; the status decides before the body is parsed, so
    /// an undocumented non-JSON body still yields an empty result rather than an error.
    #[tokio::test]
    async fn silent_audio_status_returns_an_empty_result() {
        let result = recognition_outcome(
            response(200, "not-json"),
            "20000003",
            "",
            "http=200",
            1.5,
            42,
        )
        .await
        .expect("silent audio is not a failure");

        assert_eq!(result.text, "");
        assert_eq!(result.elapsed_ms, 42);
    }

    /// Recognition reports a rejected status with its code and hint, even with an empty body.
    #[tokio::test]
    async fn recognition_reports_a_rejected_status_with_the_shared_failure() {
        let error = recognition_outcome(
            response(200, ""),
            "45000030",
            "requested resource not granted",
            "http=200",
            1.5,
            11,
        )
        .await
        .unwrap_err();

        assert_eq!(envelope(&error).0, "provider_forbidden");
        assert!(error.contains("requested resource not granted"), "{error}");
    }

    /// A normal success still reads the transcript from the result object.
    #[tokio::test]
    async fn success_status_returns_the_recognized_text() {
        let result = recognition_outcome(
            response(200, r#"{"result":{"text":"hello"}}"#),
            "20000000",
            "",
            "http=200",
            1.5,
            12,
        )
        .await
        .unwrap();

        assert_eq!(result.text, "hello");
    }

    /// A missing credential fails before any network I/O, and carries the provider_bad_key code.
    #[tokio::test]
    async fn missing_credential_is_reported_with_an_error_code() {
        let config = AsrProviderConfig {
            provider: "doubao".to_string(),
            api_key: String::new(),
            app_id: String::new(),
            extra: serde_json::Value::Null,
        };

        let result = test_connection(&config).await;

        assert!(!result.ok);
        assert_eq!(
            envelope(&result.message).0,
            "provider_bad_key",
            "{}",
            result.message
        );
        assert_eq!(result.elapsed_ms, 0);
    }

    fn batch_config(app_id: &str, api_key: &str) -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "doubao".to_string(),
            api_key: api_key.to_string(),
            app_id: app_id.to_string(),
            extra: serde_json::Value::Null,
        }
    }

    /// Both console generations send credentials in custom headers that reqwest does not strip
    /// on a cross-host redirect. Each authenticated batch request must therefore use the
    /// no-redirect client, keeping the credentials and the audio body on the source origin.
    #[tokio::test]
    async fn batch_request_does_not_follow_a_cross_origin_redirect() {
        for (label, app_id, api_key, expected_headers) in [
            (
                "legacy console",
                "legacy-app-id-marker",
                "legacy-access-key-marker",
                vec![
                    "x-api-app-key: legacy-app-id-marker",
                    "x-api-access-key: legacy-access-key-marker",
                ],
            ),
            (
                "current console",
                "",
                "current-api-key-marker",
                vec!["x-api-key: current-api-key-marker"],
            ),
        ] {
            let (url, source, destination) =
                super::super::http_client::test_support::spawn_redirect_fixture();
            let config = batch_config(app_id, api_key);
            let auth = DoubaoAuth::from_config(&config);
            let response = build_request(&url, &auth)
                .expect("client builds")
                .json(&serde_json::json!({ "audio": { "data": "private-audio-marker" } }))
                .send()
                .await
                .expect("request completes");
            let source_request = source.join().unwrap();
            let destination_request = destination.join().unwrap();

            assert!(
                destination_request.is_none(),
                "{label}: redirect received request: {:?}",
                destination_request
            );
            assert_eq!(response.status(), reqwest::StatusCode::TEMPORARY_REDIRECT);
            let source_request = String::from_utf8_lossy(&source_request).to_ascii_lowercase();
            for header in expected_headers {
                assert!(source_request.contains(header), "{label}: missing {header}");
            }
            assert!(
                source_request.contains("private-audio-marker"),
                "{label}: audio body missing from the source request"
            );
        }
    }
}
