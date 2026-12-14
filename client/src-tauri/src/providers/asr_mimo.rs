// 小米 MiMo ASR — mimo-v2.5-asr
// OpenAI chat/completions 兼容接口，支持 Base64 data URL 音频（wav/mp3）。
// 与千问的差异：鉴权头是 `api-key`（非 Bearer）、无 app_id、body 为 OpenAI chat 结构、
// 响应为 choices[0].message.content（纯字符串）。

use super::diag;
use super::types::{AsrProviderConfig, AsrResult, TestResult};
use crate::error_protocol::ErrorCode;
use std::time::Instant;

const API_URL: &str = "https://api.xiaomimimo.com/v1/chat/completions";
const SCOPE: &str = "mimo/asr";

/// 将 PCM 封装为 WAV 容器（MiMo 只接受 wav/mp3，不接受裸 PCM）。公共实现在 wav.rs。
use super::wav::pcm_to_wav;

/// 从供应商额外配置读取识别语言（auto|zh|en），默认 auto。
fn resolve_language(config: &AsrProviderConfig) -> String {
    config
        .extra
        .get("language")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("auto")
        .to_string()
}

fn build_body(data_url: &str, language: &str) -> serde_json::Value {
    serde_json::json!({
        "model": "mimo-v2.5-asr",
        "messages": [
            {
                "role": "user",
                "content": [
                    { "type": "input_audio", "input_audio": { "data": data_url } }
                ]
            }
        ],
        "asr_options": { "language": language }
    })
}

/// Authenticated request builder shared by recognition and the connection probe. The key is
/// sent in a custom `api-key` header, which reqwest does not strip on a cross-host redirect,
/// so the builder is the place that pins the no-redirect client.
fn build_request(
    url: &str,
    config: &AsrProviderConfig,
) -> Result<reqwest::RequestBuilder, &'static str> {
    let client = super::http_client::shared_no_redirect()?;
    Ok(client
        .post(url)
        .header("api-key", &config.api_key)
        .header("Content-Type", "application/json"))
}

/// 解析 OpenAI chat 响应中的转写文本：choices[0].message.content。
/// content 可能是字符串，也可能是分段数组，两种都兼容。
fn extract_text(data: &serde_json::Value) -> String {
    let content = data
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"));
    match content {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Array(arr)) => arr
            .iter()
            .filter_map(|seg| {
                seg.get("text")
                    .and_then(|t| t.as_str())
                    .or_else(|| seg.as_str())
            })
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

pub async fn transcribe(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Option<std::time::Duration>,
) -> Result<AsrResult, String> {
    if !hotwords.is_empty() {
        diag::log(
            SCOPE,
            "hotwords_ignored",
            &format!("count={} reason=not_wired_up", hotwords.len()),
        );
    }

    let pcm = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, audio_pcm_b64)
        .map_err(|e| {
            diag::fail_code(
                SCOPE,
                "decode_b64",
                ErrorCode::ConnectFailed,
                format!("Failed to decode base64 audio: {}", e),
            )
        })?;

    if pcm.is_empty() {
        diag::empty_result(SCOPE, "Input audio was empty; provider request was skipped");
        return Ok(AsrResult {
            text: String::new(),
            elapsed_ms: 0,
        });
    }

    let wav = pcm_to_wav(&pcm, sample_rate);
    let wav_b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &wav);
    let data_url = format!("data:audio/wav;base64,{}", wav_b64);
    let language = resolve_language(config);
    let body = build_body(&data_url, &language);

    let audio_sec = pcm.len() as f64 / (sample_rate.max(1) as f64 * 2.0);
    diag::log(
        SCOPE,
        "start",
        &format!(
            "pcm_bytes={} audio_sec={:.1} rate={} language={}",
            pcm.len(),
            audio_sec,
            sample_rate,
            language
        ),
    );

    let request = build_request(API_URL, config).map_err(|error| {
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
                format!("Request failed: {}", e),
            )
        })?;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let http_summary = diag::http_summary(resp.status(), resp.headers());

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(diag::fail_http(
            SCOPE,
            "http_status",
            status.as_u16(),
            // 原来是 `&body[..body.len().min(300)]`，中文报错体会切在汉字中间 panic
            format!(
                "MiMo ASR error {} [{}]: {}",
                status,
                http_summary,
                diag::truncate(&body, 300)
            ),
        ));
    }

    let (body_text, data) = super::connection::read_json_body(resp, SCOPE, &http_summary).await?;

    let text = extract_text(&data);
    if text.is_empty() {
        diag::empty_result(
            SCOPE,
            &format!(
                "Response contained no transcript audio_sec={:.1} elapsed={}ms [{}] {}",
                audio_sec,
                elapsed_ms,
                http_summary,
                diag::describe_json(&body_text)
            ),
        );
    } else {
        diag::ok(SCOPE, elapsed_ms, text.chars().count());
    }

    Ok(AsrResult { text, elapsed_ms })
}

pub async fn test_connection(config: &AsrProviderConfig) -> TestResult {
    let silence = super::connection::silence_pcm();
    let wav = pcm_to_wav(&silence, 16000);
    let wav_b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &wav);
    let data_url = format!("data:audio/wav;base64,{}", wav_b64);
    let body = build_body(&data_url, "auto");

    let request = match build_request(API_URL, config) {
        Ok(request) => request,
        Err(error) => {
            return TestResult {
                ok: false,
                message: diag::fail_code(
                    "mimo/asr-test",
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
        Ok(resp) if resp.status().is_success() => {
            super::connection::success_result(elapsed_ms, String::new())
        }
        Ok(resp) => {
            let status = resp.status();
            let summary = diag::http_summary(status, resp.headers());
            let body = resp.text().await.unwrap_or_default();
            TestResult {
                ok: false,
                message: diag::fail_http(
                    "mimo/asr-test",
                    "http_status",
                    status.as_u16(),
                    format!(
                        "API error {} [{}]: {}",
                        status,
                        summary,
                        diag::truncate(&body, 100)
                    ),
                ),
                elapsed_ms,
                detail: String::new(),
            }
        }
        Err(e) => TestResult {
            ok: false,
            message: diag::fail_code(
                "mimo/asr-test",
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

    fn config(api_key: &str) -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "mimo".to_string(),
            api_key: api_key.to_string(),
            app_id: String::new(),
            extra: serde_json::Value::Null,
        }
    }

    /// The MiMo key travels in a custom `api-key` header, which reqwest does not strip on a
    /// cross-host redirect. The request must therefore use the no-redirect client: the source
    /// sees the key and the audio body, and the redirect target sees nothing.
    #[tokio::test]
    async fn request_does_not_follow_a_cross_origin_redirect() {
        let (url, source, destination) =
            super::super::http_client::test_support::spawn_redirect_fixture();
        let response = build_request(&url, &config("mimo-api-key-marker"))
            .expect("client builds")
            .json(&serde_json::json!({ "audio": "private-audio-marker" }))
            .send()
            .await
            .expect("request completes");
        let source_request = source.join().unwrap();
        let destination_request = destination.join().unwrap();

        assert!(
            destination_request.is_none(),
            "redirect received request: {:?}",
            destination_request
        );
        assert_eq!(response.status(), reqwest::StatusCode::TEMPORARY_REDIRECT);
        let source_request = String::from_utf8_lossy(&source_request).to_ascii_lowercase();
        assert!(source_request.contains("api-key: mimo-api-key-marker"));
        assert!(source_request.contains("private-audio-marker"));
    }
}
