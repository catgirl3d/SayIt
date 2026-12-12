use super::connection;
use super::diag;
use super::types::{AsrProviderConfig, AsrResult, TestResult};
use super::wav::pcm_to_wav;
use crate::error_protocol::ErrorCode;
use std::time::{Duration, Instant};

const API_URL: &str = "https://api.elevenlabs.io/v1/speech-to-text";
const DEFAULT_MODEL: &str = "scribe_v3";
const SCOPE: &str = "elevenlabs/asr";
const TEST_SCOPE: &str = "elevenlabs/asr-test";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
// ElevenLabs rejects audio shorter than 100 ms.
const MIN_AUDIO_MS: u64 = 100;

fn resolve_model(config: &AsrProviderConfig) -> String {
    config
        .extra
        .get("model")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .unwrap_or(DEFAULT_MODEL)
        .to_string()
}

fn resolve_language(config: &AsrProviderConfig) -> Option<String> {
    let language = config
        .extra
        .get("language")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|language| !language.is_empty())?;
    (language != "auto").then(|| language.to_string())
}

fn build_form(
    wav: Vec<u8>,
    model: &str,
    language: Option<&str>,
) -> Result<reqwest::multipart::Form, String> {
    let file = reqwest::multipart::Part::bytes(wav)
        .file_name("audio.wav")
        .mime_str("audio/wav")
        .map_err(|error| format!("Could not build ElevenLabs audio part: {}", error))?;
    let mut form = reqwest::multipart::Form::new()
        .part("file", file)
        .text("model_id", model.to_string())
        .text("tag_audio_events", "false");
    if let Some(language) = language {
        form = form.text("language_code", language.to_string());
    }
    Ok(form)
}

fn request_client() -> Result<&'static reqwest::Client, &'static str> {
    super::http_client::shared_no_redirect()
}

fn build_request_to(
    client: &reqwest::Client,
    endpoint: &str,
    api_key: &str,
    form: reqwest::multipart::Form,
    request_timeout: Duration,
) -> Result<reqwest::Request, String> {
    client
        .post(endpoint)
        .header("xi-api-key", api_key.trim())
        .multipart(form)
        .timeout(request_timeout)
        .build()
        .map_err(|_| "Could not construct ElevenLabs transcription request".to_string())
}

fn http_status_error(scope: &str, status: reqwest::StatusCode, summary: &str) -> String {
    let message = match status.as_u16() {
        401 => format!("ElevenLabs rejected the API key ({})", summary),
        402 => format!("ElevenLabs account has insufficient credits ({})", summary),
        403 => format!("ElevenLabs refused the transcription request ({})", summary),
        422 => format!(
            "ElevenLabs transcription request validation failed ({})",
            summary
        ),
        429 => format!(
            "ElevenLabs rate-limited the transcription request ({})",
            summary
        ),
        _ => format!(
            "ElevenLabs transcription request returned HTTP status {} ({})",
            status.as_u16(),
            summary
        ),
    };
    let code = diag::code_for_status(status.as_u16()).unwrap_or(ErrorCode::ConnectFailed);
    diag::fail_code(scope, "http_status", code, message)
}

fn sanitized_http_summary(
    status: reqwest::StatusCode,
    headers: &reqwest::header::HeaderMap,
    api_key: &str,
) -> String {
    let mut summary = diag::http_summary(status, headers);
    if !api_key.is_empty() {
        summary = summary.replace(api_key, "[redacted]");
    }
    summary
}

fn parse_response_body(body: &str, scope: &str, summary: &str) -> Result<String, String> {
    let data: serde_json::Value = serde_json::from_str(body).map_err(|error| {
        diag::fail_code(
            scope,
            "parse_json",
            ErrorCode::ConnectFailed,
            format!(
                "ElevenLabs returned malformed transcription JSON: {} ({})",
                error, summary
            ),
        )
    })?;
    data.get("text")
        .and_then(serde_json::Value::as_str)
        .map(|text| text.trim().to_string())
        .ok_or_else(|| {
            diag::fail_code(
                scope,
                "parse_response",
                ErrorCode::ConnectFailed,
                format!(
                    "ElevenLabs response is missing a string text field ({})",
                    summary
                ),
            )
        })
}

async fn request_transcription(
    endpoint: &str,
    api_key: &str,
    form: reqwest::multipart::Form,
    request_timeout: Duration,
    scope: &str,
) -> Result<(String, String), String> {
    let client = request_client().map_err(|error| {
        diag::fail_code(
            scope,
            "client",
            ErrorCode::ConnectFailed,
            format!(
                "Could not initialize the no-redirect HTTP client: {}",
                error
            ),
        )
    })?;
    let request =
        build_request_to(&client, endpoint, api_key, form, request_timeout).map_err(|error| {
            diag::fail_code(scope, "build_request", ErrorCode::ConnectFailed, error)
        })?;
    let response = client.execute(request).await.map_err(|error| {
        let message = if error.is_timeout() {
            format!("Request failed: timed out ({})", error)
        } else {
            format!("Request failed: {}", error)
        };
        diag::fail_code(scope, "http_send", diag::reqwest_code(&error), message)
    })?;
    let status = response.status();
    let headers = response.headers().clone();
    let summary = sanitized_http_summary(status, &headers, api_key);
    if !status.is_success() {
        return Err(http_status_error(scope, status, &summary));
    }
    let body = response.text().await.map_err(|error| {
        let message = if error.is_timeout() {
            format!(
                "Failed to read response: timed out ({}) ({})",
                error, summary
            )
        } else {
            format!("Failed to read response: {} ({})", error, summary)
        };
        diag::fail_code(scope, "read_body", diag::reqwest_code(&error), message)
    })?;
    let text = parse_response_body(&body, scope, &summary)?;
    Ok((text, body))
}

fn is_below_minimum_duration(pcm_bytes: usize, sample_rate: u32) -> bool {
    (pcm_bytes as u128) * 1000 < u128::from(sample_rate) * 2 * u128::from(MIN_AUDIO_MS)
}

async fn transcribe_to_endpoint(
    endpoint: &str,
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Option<Duration>,
) -> Result<AsrResult, String> {
    let api_key = config.api_key.trim();
    if api_key.is_empty() {
        return Err(diag::fail_code(
            SCOPE,
            "credentials",
            ErrorCode::ProviderBadKey,
            connection::missing_key_message("ElevenLabs transcription"),
        ));
    }

    let pcm = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, audio_pcm_b64)
        .map_err(|error| {
            diag::fail_code(
                SCOPE,
                "decode_b64",
                ErrorCode::ConnectFailed,
                format!("Failed to decode base64 audio: {}", error),
            )
        })?;
    if pcm.is_empty() {
        diag::empty_result(SCOPE, "Input audio was empty; provider request was skipped");
        return Ok(AsrResult {
            text: String::new(),
            elapsed_ms: 0,
        });
    }
    if is_below_minimum_duration(pcm.len(), sample_rate) {
        diag::empty_result(
            SCOPE,
            &format!(
                "Input audio was shorter than the provider minimum of {}ms; provider request was skipped",
                MIN_AUDIO_MS
            ),
        );
        return Ok(AsrResult {
            text: String::new(),
            elapsed_ms: 0,
        });
    }

    let model = resolve_model(config);
    let language = resolve_language(config);
    let audio_seconds = pcm.len() as f64 / (sample_rate.max(1) as f64 * 2.0);
    let wav = pcm_to_wav(&pcm, sample_rate);
    let wav_bytes = wav.len();
    if !hotwords.is_empty() {
        diag::log(
            SCOPE,
            "hotwords_ignored",
            &format!("count={} reason=keyterms_not_wired_up", hotwords.len()),
        );
    }
    diag::log(
        SCOPE,
        "start",
        &format!(
            "model={} wav_bytes={} audio_sec={:.1} rate={} language={}",
            model,
            wav_bytes,
            audio_seconds,
            sample_rate,
            language.as_deref().unwrap_or("auto(omitted)")
        ),
    );

    let form = build_form(wav, &model, language.as_deref())
        .map_err(|error| diag::fail_code(SCOPE, "build_form", ErrorCode::ConnectFailed, error))?;
    let start = Instant::now();
    let (text, body) = request_transcription(
        endpoint,
        api_key,
        form,
        request_timeout.unwrap_or(REQUEST_TIMEOUT),
        SCOPE,
    )
    .await?;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    if text.is_empty() {
        diag::empty_result(
            SCOPE,
            &format!(
                "Response contained no transcript model={} audio_sec={:.1} elapsed={}ms {}",
                model,
                audio_seconds,
                elapsed_ms,
                diag::describe_json(&body)
            ),
        );
    } else {
        diag::ok(SCOPE, elapsed_ms, text.chars().count());
    }
    Ok(AsrResult { text, elapsed_ms })
}

pub async fn transcribe(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Option<Duration>,
) -> Result<AsrResult, String> {
    transcribe_to_endpoint(
        API_URL,
        audio_pcm_b64,
        sample_rate,
        config,
        hotwords,
        request_timeout,
    )
    .await
}

async fn test_connection_to_endpoint(endpoint: &str, config: &AsrProviderConfig) -> TestResult {
    let model = resolve_model(config);
    if config.api_key.trim().is_empty() {
        return connection::missing_api_key(
            TEST_SCOPE,
            "ElevenLabs transcription",
            format!("Model: {}", model),
        );
    }

    let silence = connection::silence_pcm();
    let wav = pcm_to_wav(&silence, 16_000);
    let form = match build_form(wav, &model, resolve_language(config).as_deref()) {
        Ok(form) => form,
        Err(message) => {
            return TestResult {
                ok: false,
                message: diag::fail_code(
                    TEST_SCOPE,
                    "build_form",
                    ErrorCode::ConnectFailed,
                    message,
                ),
                elapsed_ms: 0,
                detail: format!("Model: {}", model),
            };
        }
    };
    let start = Instant::now();
    let result = request_transcription(
        endpoint,
        config.api_key.trim(),
        form,
        connection::TEST_TIMEOUT,
        TEST_SCOPE,
    )
    .await;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    match result {
        Ok((_text, _body)) => connection::success_result(elapsed_ms, format!("Model: {}", model)),
        Err(message) => TestResult {
            ok: false,
            message,
            elapsed_ms,
            detail: format!("Model: {}", model),
        },
    }
}

pub async fn test_connection(config: &AsrProviderConfig) -> TestResult {
    test_connection_to_endpoint(API_URL, config).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};

    fn config(api_key: &str, extra: serde_json::Value) -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "elevenlabs".to_string(),
            api_key: api_key.to_string(),
            app_id: String::new(),
            extra,
        }
    }

    fn audio_b64(length: usize) -> String {
        base64::Engine::encode(
            &base64::engine::general_purpose::STANDARD,
            vec![0x2a; length],
        )
    }

    fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
        haystack
            .windows(needle.len())
            .any(|window| window == needle)
    }

    fn spawn_request_observer() -> (String, JoinHandle<Option<Vec<u8>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_millis(300);
            loop {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        return super::super::http_client::test_support::read_request(&mut stream)
                            .ok();
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        if Instant::now() >= deadline {
                            return None;
                        }
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => return None,
                }
            }
        });
        (format!("http://{address}/fixture"), server)
    }

    fn spawn_trace_response_server(status: u16, body: String) -> (String, JoinHandle<Vec<u8>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let request =
                super::super::http_client::test_support::read_request(&mut stream).unwrap();
            let headers = format!(
                "HTTP/1.1 {} Test Response\r\nContent-Type: application/json\r\nx-trace-id: elevenlabs-trace-marker\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                status,
                body.len(),
            );
            stream.write_all(headers.as_bytes()).unwrap();
            stream.write_all(body.as_bytes()).unwrap();
            request
        });
        (format!("http://{address}/response"), server)
    }

    #[test]
    fn constants_pin_the_elevenlabs_batch_contract() {
        assert_eq!(API_URL, "https://api.elevenlabs.io/v1/speech-to-text");
        assert_eq!(DEFAULT_MODEL, "scribe_v3");
        assert_eq!(SCOPE, "elevenlabs/asr");
        assert_eq!(REQUEST_TIMEOUT, Duration::from_secs(120));
        assert_eq!(MIN_AUDIO_MS, 100);
    }

    #[test]
    fn selected_model_uses_the_trimmed_value_or_the_scribe_default() {
        assert_eq!(
            resolve_model(&config("key", serde_json::json!({}))),
            DEFAULT_MODEL
        );
        assert_eq!(
            resolve_model(&config("key", serde_json::json!({ "model": "  " }))),
            DEFAULT_MODEL
        );
        assert_eq!(
            resolve_model(&config(
                "key",
                serde_json::json!({ "model": "  scribe-custom  " })
            )),
            "scribe-custom"
        );
    }

    #[test]
    fn language_resolution_omits_auto_and_blank_values_and_trims_explicit_codes() {
        for value in [
            serde_json::json!({}),
            serde_json::json!({ "language": "auto" }),
        ] {
            assert_eq!(resolve_language(&config("key", value)), None);
        }
        assert_eq!(
            resolve_language(&config("key", serde_json::json!({ "language": "  " }))),
            None
        );
        for language in ["ru", "uk", "en", "de", "zh"] {
            assert_eq!(
                resolve_language(&config(
                    "key",
                    serde_json::json!({ "language": format!("  {language}  ") }),
                )),
                Some(language.to_string())
            );
        }
    }

    #[tokio::test]
    async fn multipart_request_contains_only_the_supported_elevenlabs_fields() {
        let (endpoint, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            r#"{"text":""}"#.to_string(),
        );
        transcribe_to_endpoint(
            &endpoint,
            &audio_b64(3200),
            16_000,
            &config(
                "fixture-api-key",
                serde_json::json!({ "model": "scribe-custom", "language": "uk" }),
            ),
            &["private-hotword-marker".to_string()],
            Some(Duration::from_secs(2)),
        )
        .await
        .unwrap();
        let body = server.join().unwrap();

        assert!(contains_bytes(&body, br#"name="model_id""#));
        assert!(contains_bytes(&body, b"scribe-custom"));
        assert!(contains_bytes(&body, br#"name="language_code""#));
        assert!(contains_bytes(&body, b"uk"));
        assert!(contains_bytes(&body, br#"name="tag_audio_events""#));
        assert!(contains_bytes(&body, b"false"));
        assert!(contains_bytes(&body, br#"filename="audio.wav""#));
        assert!(contains_bytes(&body, b"Content-Type: audio/wav"));
        assert!(contains_bytes(&body, b"RIFF"));
        assert!(contains_bytes(&body, b"WAVE"));
        assert!(!contains_bytes(&body, b"keyterms"));
        assert!(!contains_bytes(&body, b"private-hotword-marker"));
    }

    #[tokio::test]
    async fn automatic_and_blank_languages_are_omitted_from_multipart() {
        for language in [None, Some("auto"), Some("  ")] {
            let (endpoint, server) = super::super::http_client::test_support::spawn_response_server(
                200,
                r#"{"text":""}"#.to_string(),
            );
            let extra = match language {
                Some(language) => serde_json::json!({ "language": language }),
                None => serde_json::json!({}),
            };
            transcribe_to_endpoint(
                &endpoint,
                &audio_b64(3200),
                16_000,
                &config("fixture-api-key", extra),
                &[],
                Some(Duration::from_secs(2)),
            )
            .await
            .unwrap();
            let body = server.join().unwrap();
            assert!(!contains_bytes(&body, br#"name="language_code""#));
        }
    }

    #[test]
    fn no_redirect_client_is_the_shared_provider_client() {
        assert!(std::ptr::eq(
            request_client().unwrap(),
            super::super::http_client::shared_no_redirect().unwrap()
        ));
    }

    #[tokio::test]
    async fn multipart_wire_request_trims_credentials_and_does_not_send_hotwords() {
        let (endpoint, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            r#"{"text":"  wire transcript  "}"#.to_string(),
        );
        let result = transcribe_to_endpoint(
            &endpoint,
            &audio_b64(3200),
            16_000,
            &config(
                "  fixture-api-key  ",
                serde_json::json!({ "model": "  custom-model  ", "language": "zh" }),
            ),
            &["private-hotword-marker".to_string()],
            Some(Duration::from_secs(2)),
        )
        .await
        .unwrap();
        let request = server.join().unwrap();
        let request_text = String::from_utf8_lossy(&request);

        assert_eq!(result.text, "wire transcript");
        assert!(request_text.contains("xi-api-key: fixture-api-key"));
        assert!(contains_bytes(&request, br#"name="model_id""#));
        assert!(contains_bytes(&request, b"custom-model"));
        assert!(contains_bytes(&request, br#"name="language_code""#));
        assert!(contains_bytes(&request, b"zh"));
        assert!(contains_bytes(&request, br#"name="tag_audio_events""#));
        assert!(!contains_bytes(&request, b"keyterms"));
        assert!(!contains_bytes(&request, b"private-hotword-marker"));
        assert!(contains_bytes(&request, b"RIFF"));
    }

    #[tokio::test]
    async fn empty_and_sub_minimum_pcm_skip_the_network() {
        for pcm_length in [0, 3198] {
            let (endpoint, observer) = spawn_request_observer();
            let result = transcribe_to_endpoint(
                &endpoint,
                &audio_b64(pcm_length),
                16_000,
                &config("fixture-api-key", serde_json::json!({})),
                &[],
                Some(Duration::from_secs(1)),
            )
            .await
            .unwrap();

            assert!(result.text.is_empty(), "pcm_length={pcm_length}");
            assert!(
                observer.join().unwrap().is_none(),
                "pcm_length={pcm_length} unexpectedly sent a request"
            );
        }
    }

    #[tokio::test]
    async fn exactly_one_hundred_milliseconds_is_sent() {
        let (endpoint, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            r#"{"text":""}"#.to_string(),
        );
        let result = transcribe_to_endpoint(
            &endpoint,
            &audio_b64(3200),
            16_000,
            &config("fixture-api-key", serde_json::json!({})),
            &[],
            Some(Duration::from_secs(2)),
        )
        .await
        .unwrap();
        let request = server.join().unwrap();

        assert!(result.text.is_empty());
        assert!(contains_bytes(&request, b"RIFF"));
    }

    #[tokio::test]
    async fn empty_text_is_a_success_but_missing_or_non_string_text_is_an_error() {
        let (endpoint, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            r#"{"text":"  "}"#.to_string(),
        );
        let empty = transcribe_to_endpoint(
            &endpoint,
            &audio_b64(3200),
            16_000,
            &config("fixture-api-key", serde_json::json!({})),
            &[],
            Some(Duration::from_secs(2)),
        )
        .await
        .unwrap();
        server.join().unwrap();
        assert!(empty.text.is_empty());

        for (body, expected_detail) in [
            (
                r#"{"marker":"private-missing-text-marker"}"#,
                "missing a string text field",
            ),
            (
                r#"{"text":7,"marker":"private-non-string-marker"}"#,
                "missing a string text field",
            ),
            (r#"{"text":"unterminated}"#, "malformed transcription JSON"),
        ] {
            let (endpoint, server) = super::super::http_client::test_support::spawn_response_server(
                200,
                body.to_string(),
            );
            let error = transcribe_to_endpoint(
                &endpoint,
                &audio_b64(3200),
                16_000,
                &config("fixture-api-key", serde_json::json!({})),
                &[],
                Some(Duration::from_secs(2)),
            )
            .await
            .unwrap_err();
            server.join().unwrap();

            assert!(error.starts_with("sayit_error:connect_failed:"));
            assert!(error.contains(expected_detail));
            assert!(error.contains("http=200"));
            assert!(error.contains("x-request-id=response-header-marker"));
            assert!(!error.contains("private-"));
        }
    }

    #[tokio::test]
    async fn http_statuses_use_their_fixed_codes_without_reading_error_bodies() {
        for (status, code) in [
            (401, "provider_bad_key"),
            (403, "provider_forbidden"),
            (404, "provider_no_model"),
            (408, "provider_timeout"),
            (422, "provider_bad_request"),
            (402, "provider_insufficient_balance"),
            (429, "provider_rate_limit"),
            (500, "connect_failed"),
        ] {
            let marker = format!("private-error-body-marker-{status}");
            let (endpoint, server) = super::super::http_client::test_support::spawn_response_server(
                status,
                marker.clone(),
            );
            let error = transcribe_to_endpoint(
                &endpoint,
                &audio_b64(3200),
                16_000,
                &config("fixture-api-key", serde_json::json!({})),
                &[],
                Some(Duration::from_secs(2)),
            )
            .await
            .unwrap_err();
            server.join().unwrap();

            assert_eq!(
                crate::error_protocol::decode(&error).map(|(actual, _)| actual),
                Some(code),
                "status={status}: {error}"
            );
            assert!(error.contains(&format!("http={status}")));
            assert!(error.contains("x-request-id=response-header-marker"));
            assert!(!error.contains(&marker));
            if status == 422 {
                assert!(error.contains("validation"));
            }
            if status == 402 {
                assert!(error.contains("insufficient credits"));
            }
        }
    }

    #[tokio::test]
    async fn status_errors_preserve_elevenlabs_trace_id_without_body_leakage() {
        let body_marker = "private-elevenlabs-error-body-marker";
        let (endpoint, server) = spawn_trace_response_server(500, body_marker.to_string());
        let error = transcribe_to_endpoint(
            &endpoint,
            &audio_b64(3200),
            16_000,
            &config("fixture-api-key", serde_json::json!({})),
            &[],
            Some(Duration::from_secs(2)),
        )
        .await
        .unwrap_err();
        server.join().unwrap();

        assert!(error.starts_with("sayit_error:connect_failed:"));
        assert!(error.contains("http=500"));
        assert!(error.contains("x-trace-id=elevenlabs-trace-marker"));
        assert!(!error.contains(body_marker));
    }

    #[tokio::test]
    async fn non_success_status_returns_before_a_delayed_body_is_read() {
        let marker = "private-delayed-error-body-marker";
        let (endpoint, server) =
            super::super::http_client::test_support::spawn_response_server_with_delayed_body(
                Duration::from_millis(600),
                401,
                marker.to_string(),
            );
        let started = Instant::now();
        let error = transcribe_to_endpoint(
            &endpoint,
            &audio_b64(3200),
            16_000,
            &config("fixture-api-key", serde_json::json!({})),
            &[],
            Some(Duration::from_secs(2)),
        )
        .await
        .unwrap_err();
        let elapsed = started.elapsed();
        server.join().unwrap();

        assert!(
            elapsed < Duration::from_millis(400),
            "status path took {elapsed:?}"
        );
        assert!(error.starts_with("sayit_error:provider_bad_key:"));
        assert!(!error.contains(marker));
    }

    #[tokio::test]
    async fn status_errors_redact_a_reflected_api_key_without_body_leakage() {
        let body_marker = "private-error-body-marker";
        let api_key = "response-header-marker";
        let (endpoint, server) = super::super::http_client::test_support::spawn_response_server(
            500,
            body_marker.to_string(),
        );
        let error = transcribe_to_endpoint(
            &endpoint,
            &audio_b64(3200),
            16_000,
            &config(api_key, serde_json::json!({})),
            &[],
            Some(Duration::from_secs(2)),
        )
        .await
        .unwrap_err();
        server.join().unwrap();

        assert!(error.starts_with("sayit_error:connect_failed:"));
        assert!(error.contains("http=500"));
        assert!(error.contains("x-request-id=[redacted]"));
        assert!(!error.contains(api_key));
        assert!(!error.contains(body_marker));
    }

    #[tokio::test]
    async fn request_and_body_timeouts_are_classified_as_provider_timeouts() {
        for (delay_body, expected_detail) in
            [(false, "Request failed"), (true, "Failed to read response")]
        {
            let spawn_server = if delay_body {
                super::super::http_client::test_support::spawn_response_server_with_delayed_body
            } else {
                super::super::http_client::test_support::spawn_delayed_response_server
            };
            let (endpoint, server) = spawn_server(
                Duration::from_millis(500),
                200,
                r#"{"text":"late"}"#.to_string(),
            );
            let error = transcribe_to_endpoint(
                &endpoint,
                &audio_b64(3200),
                16_000,
                &config("fixture-api-key", serde_json::json!({})),
                &[],
                Some(Duration::from_millis(100)),
            )
            .await
            .unwrap_err();
            server.join().unwrap();

            assert_eq!(
                crate::error_protocol::decode(&error).map(|(code, _)| code),
                Some("provider_timeout"),
                "delay_body={delay_body}: {error}"
            );
            assert!(error.contains(expected_detail));
            if delay_body {
                assert!(error.contains("http=200"));
                assert!(error.contains("x-request-id=response-header-marker"));
            }
        }
    }

    #[tokio::test]
    async fn missing_key_is_rejected_before_invalid_base64_or_network() {
        let error = transcribe_to_endpoint(
            "http://127.0.0.1:1/unused",
            "%%%not-base64%%%",
            16_000,
            &config("  ", serde_json::json!({})),
            &[],
            Some(Duration::from_secs(1)),
        )
        .await
        .unwrap_err();

        assert!(error.starts_with("sayit_error:provider_bad_key:"));
        assert!(error.contains("ElevenLabs transcription is missing the API Key"));
    }

    /// A refused connection fails while sending the request, and its code comes from the
    /// reqwest error kind instead of the message text: the URL below, which reqwest repeats in
    /// the message, contains 401 and "timeout", so a code read from the text would be a rejected
    /// key or a timeout.
    #[tokio::test]
    async fn a_refused_connection_is_a_provider_unreachable_failure() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);

        let error = transcribe_to_endpoint(
            &format!("http://{}/401/timeout", address),
            &audio_b64(16_000),
            16_000,
            &config("fixture-api-key", serde_json::json!({})),
            &[],
            Some(Duration::from_secs(5)),
        )
        .await
        .unwrap_err();

        assert_eq!(
            crate::error_protocol::decode(&error).map(|(code, _)| code),
            Some("provider_unreachable"),
            "{error}"
        );
        assert!(error.contains("Request failed"), "{error}");
        assert!(error.contains("/401/"), "{error}");
    }

    #[tokio::test]
    async fn connection_probe_uses_the_same_multipart_request_and_accepts_empty_text() {
        let (endpoint, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            r#"{"text":""}"#.to_string(),
        );
        let result = test_connection_to_endpoint(
            &endpoint,
            &config(
                "  fixture-api-key  ",
                serde_json::json!({ "model": "probe-model", "language": "en" }),
            ),
        )
        .await;
        let request = server.join().unwrap();

        assert!(result.ok, "{}", result.message);
        assert!(result.message.starts_with("Connection successful ("));
        assert_eq!(result.detail, "Model: probe-model");
        assert!(String::from_utf8_lossy(&request).contains("xi-api-key: fixture-api-key"));
        assert!(contains_bytes(&request, b"probe-model"));
        assert!(contains_bytes(&request, b"RIFF"));
        assert_eq!(connection::silence_pcm().len(), 16_000);
    }

    #[tokio::test]
    async fn connection_probe_maps_status_errors_without_provider_body() {
        let marker = "private-connection-error-body-marker";
        let (endpoint, server) =
            super::super::http_client::test_support::spawn_response_server(401, marker.to_string());
        let result = test_connection_to_endpoint(
            &endpoint,
            &config(
                "fixture-api-key",
                serde_json::json!({ "model": "probe-model" }),
            ),
        )
        .await;
        server.join().unwrap();

        assert!(!result.ok);
        assert!(result.message.starts_with("sayit_error:provider_bad_key:"));
        assert!(result.message.contains("http=401"));
        assert!(
            result
                .message
                .contains("x-request-id=response-header-marker")
        );
        assert!(!result.message.contains(marker));
        assert_eq!(result.detail, "Model: probe-model");
    }

    #[tokio::test]
    async fn connection_probe_rejects_malformed_success_without_body_leakage() {
        let marker = "private-connection-malformed-marker";
        let (endpoint, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            format!(r#"{{"text":7,"marker":"{marker}"}}"#),
        );
        let result = test_connection_to_endpoint(
            &endpoint,
            &config(
                "fixture-api-key",
                serde_json::json!({ "model": "probe-model" }),
            ),
        )
        .await;
        server.join().unwrap();

        assert!(!result.ok);
        assert!(result.message.contains("missing a string text field"));
        assert!(!result.message.contains(marker));
        assert_eq!(result.detail, "Model: probe-model");
    }

    #[tokio::test]
    async fn public_connection_test_reports_a_missing_key_with_the_selected_model() {
        let result = test_connection(&config(
            "  ",
            serde_json::json!({ "model": "selected-probe-model" }),
        ))
        .await;

        assert!(!result.ok);
        assert!(
            result
                .message
                .contains("ElevenLabs transcription is missing the API Key")
        );
        assert_eq!(result.detail, "Model: selected-probe-model");
    }
}
