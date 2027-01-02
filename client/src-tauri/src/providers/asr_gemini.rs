use super::diag;
use super::types::{AsrProviderConfig, AsrResult, TestResult};
use crate::error_protocol::ErrorCode;
use std::time::{Duration, Instant};

const API_BASE: &str = "https://generativelanguage.googleapis.com/v1beta/models";
pub(crate) const DEFAULT_MODEL: &str = "gemini-transcribe-1";
pub(crate) const SCOPE: &str = "gemini/asr";
pub(crate) const TEST_SCOPE: &str = "gemini/asr-test";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const TRANSCRIBE_PROMPT: &str = "Transcribe this audio verbatim. Output only the transcript text with natural punctuation. Do not add explanations, prefixes, quotation marks, timestamps, or speaker labels. If the audio contains no intelligible speech, output nothing at all.";
pub(crate) const HOTWORD_LIMIT: usize = 100;

fn batch_config_for_live(config: &AsrProviderConfig) -> AsrProviderConfig {
    let mut batch = config.clone();
    if let Some(extra) = batch.extra.as_object_mut() {
        extra.remove("model");
    }
    batch
}

#[cfg(test)]
pub fn hotword_limit_for_docs() -> usize {
    HOTWORD_LIMIT
}

pub(crate) fn resolve_model(config: &AsrProviderConfig) -> String {
    config
        .extra
        .get("model")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .unwrap_or(DEFAULT_MODEL)
        .to_string()
}

pub(crate) fn resolve_language(config: &AsrProviderConfig) -> Option<String> {
    let raw = config
        .extra
        .get("language")
        .and_then(|value| value.as_str())
        .unwrap_or("auto");
    if raw.trim().is_empty() {
        return None;
    }

    match raw {
        "auto" => None,
        "ru" => Some("ru-RU".to_string()),
        "uk" => Some("uk-UA".to_string()),
        "en" => Some("en-US".to_string()),
        "de" => Some("de-DE".to_string()),
        "zh" => Some("cmn-Hans-CN".to_string()),
        _ => Some(raw.to_string()),
    }
}

pub(crate) fn normalize_hotwords(hotwords: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    hotwords
        .iter()
        .map(|word| word.trim())
        .filter(|word| !word.is_empty())
        .filter(|word| seen.insert(word.to_lowercase()))
        .take(HOTWORD_LIMIT)
        .map(str::to_string)
        .collect()
}

fn build_body(
    config: &AsrProviderConfig,
    hotwords: &[String],
    wav_b64: String,
) -> serde_json::Value {
    let mut audio_transcription_config = serde_json::Map::new();
    let custom_vocabulary = normalize_hotwords(hotwords);
    if !custom_vocabulary.is_empty() {
        audio_transcription_config.insert(
            "customVocabulary".to_string(),
            serde_json::json!(custom_vocabulary),
        );
    }
    if let Some(language) = resolve_language(config) {
        audio_transcription_config
            .insert("languageCodes".to_string(), serde_json::json!([language]));
    }

    let mut generation_config = serde_json::Map::new();
    generation_config.insert("temperature".to_string(), serde_json::json!(0));
    if !audio_transcription_config.is_empty() {
        generation_config.insert(
            "audioTranscriptionConfig".to_string(),
            serde_json::Value::Object(audio_transcription_config),
        );
    }

    serde_json::json!({
        "contents": [{
            "role": "user",
            "parts": [
                { "text": TRANSCRIBE_PROMPT },
                { "inline_data": { "mime_type": "audio/wav", "data": wav_b64 } }
            ]
        }],
        "generationConfig": generation_config
    })
}

fn safe_response_code(value: &str) -> Option<&str> {
    matches!(
        value,
        "STOP"
            | "MAX_TOKENS"
            | "SAFETY"
            | "RECITATION"
            | "LANGUAGE"
            | "OTHER"
            | "BLOCKLIST"
            | "PROHIBITED_CONTENT"
            | "SPII"
            | "IMAGE_SAFETY"
            | "MALFORMED_FUNCTION_CALL"
            | "UNEXPECTED_TOOL_CALL"
            | "FINISH_REASON_UNSPECIFIED"
    )
    .then_some(value)
}

fn status_error_message(status: reqwest::StatusCode) -> String {
    format!(
        "Gemini transcription request returned HTTP status {}",
        status.as_u16()
    )
}

fn status_error(scope: &str, status: reqwest::StatusCode) -> String {
    diag::fail_http(
        scope,
        "http_status",
        status.as_u16(),
        status_error_message(status),
    )
}

/// Picks the final probe failure. An explicitly recorded transport failure keeps its code; a
/// rejected HTTP response goes through `fail_http` with the real status, like the transcription
/// path, so 402 and 408 are not left to the text classifier; everything else (client setup,
/// request construction, or a reply that is not valid JSON or has no usable transcript) is
/// `connect_failed`.
fn probe_failure(
    message: String,
    transport_code: Option<ErrorCode>,
    http_status: Option<u16>,
) -> String {
    match (transport_code, http_status) {
        (Some(code), _) => diag::fail_code(TEST_SCOPE, "probe", code, message),
        (None, Some(status)) => diag::fail_http(TEST_SCOPE, "probe", status, message),
        (None, None) => diag::fail_code(TEST_SCOPE, "probe", ErrorCode::ConnectFailed, message),
    }
}

fn endpoint(model: &str) -> String {
    let mut url = reqwest::Url::parse(API_BASE).expect("Gemini API base URL must be valid");
    url.path_segments_mut()
        .expect("Gemini API base URL must support path segments")
        .push(&format!("{}:generateContent", model));
    url.to_string()
}

fn build_request(
    api_key: &str,
    model: &str,
    body: &serde_json::Value,
    request_timeout: Duration,
) -> Result<reqwest::Request, String> {
    let client = super::http_client::shared_no_redirect().map_err(str::to_string)?;
    client
        .post(endpoint(model))
        .header("x-goog-api-key", api_key.trim())
        .json(body)
        .timeout(request_timeout)
        .build()
        .map_err(|error| error.to_string())
}

fn parse_response(data: &serde_json::Value) -> Result<String, String> {
    if let Some(reason) = data
        .pointer("/promptFeedback/blockReason")
        .and_then(serde_json::Value::as_str)
    {
        return Err(match safe_response_code(reason) {
            Some(code) => format!("Gemini blocked the request: {}", code),
            None => "Gemini blocked the request".to_string(),
        });
    }

    let candidates = data
        .get("candidates")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "Gemini response has no candidates".to_string())?;
    let candidate = candidates
        .first()
        .ok_or_else(|| "Gemini response has no candidates".to_string())?;
    let finish_reason = candidate
        .get("finishReason")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "Gemini candidate has no finishReason".to_string())?;
    if finish_reason != "STOP" {
        return Err(match safe_response_code(finish_reason) {
            Some(code) => format!("Gemini transcription ended with {}", code),
            None => "Gemini transcription ended with an unsupported finish reason".to_string(),
        });
    }

    let parts = candidate
        .pointer("/content/parts")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "Gemini candidate has no content parts".to_string())?;
    if parts.is_empty() {
        return Err("Gemini candidate returned no content parts".to_string());
    }

    let mut found_transcript_field = false;
    let mut text = String::new();
    for part in parts {
        let transcript = part
            .pointer("/audioTranscription/text")
            .and_then(serde_json::Value::as_str)
            .or_else(|| part.get("text").and_then(serde_json::Value::as_str));
        if let Some(transcript) = transcript {
            found_transcript_field = true;
            text.push_str(transcript);
        }
    }
    if !found_transcript_field {
        return Err(format!(
            "Gemini response parts contain no recognized transcript field"
        ));
    }
    Ok(text.trim().to_string())
}

pub async fn transcribe(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Option<Duration>,
) -> Result<AsrResult, String> {
    if config.provider == "gemini_live" {
        let batch_config = batch_config_for_live(config);
        return transcribe_batch(
            audio_pcm_b64,
            sample_rate,
            &batch_config,
            hotwords,
            request_timeout,
        )
        .await;
    }

    transcribe_batch(
        audio_pcm_b64,
        sample_rate,
        config,
        hotwords,
        request_timeout,
    )
    .await
}

async fn transcribe_batch(
    audio_pcm_b64: &str,
    sample_rate: u32,
    config: &AsrProviderConfig,
    hotwords: &[String],
    request_timeout: Option<Duration>,
) -> Result<AsrResult, String> {
    if config.api_key.trim().is_empty() {
        return Err(diag::fail_code(
            SCOPE,
            "credentials",
            ErrorCode::ProviderBadKey,
            super::connection::missing_key_message("Gemini transcription"),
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

    let model = resolve_model(config);
    let wav = super::wav::pcm_to_wav(&pcm, sample_rate);
    let wav_b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &wav);
    let audio_seconds = pcm.len() as f64 / (sample_rate.max(1) as f64 * 2.0);
    diag::log(
        SCOPE,
        "start",
        &format!(
            "model={} wav_bytes={} audio_sec={:.1} rate={} hotwords={}",
            model,
            wav.len(),
            audio_seconds,
            sample_rate,
            hotwords.len()
        ),
    );

    let body = build_body(config, hotwords, wav_b64);
    let client = super::http_client::shared_no_redirect().map_err(|error| {
        diag::fail_code(
            SCOPE,
            "client",
            ErrorCode::ConnectFailed,
            format!(
                "Could not initialize the no-redirect HTTP client: {}",
                error
            ),
        )
    })?;
    let request = build_request(
        &config.api_key,
        &model,
        &body,
        request_timeout.unwrap_or(REQUEST_TIMEOUT),
    )
    .map_err(|error| {
        diag::fail_code(
            SCOPE,
            "build_request",
            ErrorCode::ConnectFailed,
            format!("Could not construct Gemini request: {}", error),
        )
    })?;
    let start = Instant::now();
    let response = client.execute(request).await.map_err(|error| {
        diag::fail_code(
            SCOPE,
            "http_send",
            diag::reqwest_code(&error),
            format!("Request failed: {}", error),
        )
    })?;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let status = response.status();
    let http_summary = format!("http={}", status.as_u16());
    if !status.is_success() {
        return Err(status_error(SCOPE, status));
    }

    let response_body = response.text().await.map_err(|error| {
        diag::fail_code(
            SCOPE,
            "read_body",
            diag::reqwest_code(&error),
            format!("Failed to read response: {}", error),
        )
    })?;
    let data: serde_json::Value = serde_json::from_str(&response_body).map_err(|error| {
        diag::fail_code(
            SCOPE,
            "parse_json",
            ErrorCode::ConnectFailed,
            format!("Gemini returned malformed transcription JSON: {}", error),
        )
    })?;
    let text = parse_response(&data).map_err(|message| {
        diag::fail_code(SCOPE, "parse_response", ErrorCode::ConnectFailed, message)
    })?;
    if text.is_empty() {
        diag::empty_result(
            SCOPE,
            &format!(
                "Valid Gemini response contained no transcript model={} audio_sec={:.1} elapsed={}ms [{}] response_bytes={}",
                model,
                audio_seconds,
                elapsed_ms,
                http_summary,
                response_body.len()
            ),
        );
    } else {
        diag::ok(SCOPE, elapsed_ms, text.chars().count());
    }
    Ok(AsrResult { text, elapsed_ms })
}

fn probe_request(config: &AsrProviderConfig, model: &str) -> Result<reqwest::Request, String> {
    let silence = super::connection::silence_pcm();
    let wav = super::wav::pcm_to_wav(&silence, 16000);
    let wav_b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &wav);
    let body = build_body(config, &[], wav_b64);
    build_request(
        &config.api_key,
        model,
        &body,
        super::connection::TEST_TIMEOUT,
    )
}

pub async fn test_connection(config: &AsrProviderConfig) -> TestResult {
    let model = resolve_model(config);
    if config.api_key.trim().is_empty() {
        return super::connection::missing_api_key(
            TEST_SCOPE,
            "Gemini transcription",
            format!("Model: {}", model),
        );
    }

    let start = Instant::now();
    // Set when sending the request or reading its body fails, so the final match can use the
    // transport code instead of letting the text classifier guess.
    let mut transport_code = None;
    // Set when the provider rejects the probe with a non-success status, so the final match can
    // classify by that status instead of scanning the message.
    let mut http_status = None;
    let result = async {
        let client = super::http_client::shared_no_redirect().map_err(|error| {
            format!(
                "Could not initialize the no-redirect HTTP client: {}",
                error
            )
        })?;
        let request = probe_request(config, &model)
            .map_err(|error| format!("Could not construct Gemini request: {}", error))?;
        let response = client.execute(request).await.map_err(|error| {
            transport_code = Some(diag::reqwest_code(&error));
            format!("Connection failed: {}", error)
        })?;
        let status = response.status();
        if !status.is_success() {
            http_status = Some(status.as_u16());
            return Err(status_error_message(status));
        }
        let body = response.text().await.map_err(|error| {
            transport_code = Some(diag::reqwest_code(&error));
            format!("Failed to read response: {}", error)
        })?;
        let data: serde_json::Value = serde_json::from_str(&body)
            .map_err(|error| format!("Gemini returned malformed transcription JSON: {}", error))?;
        parse_response(&data)?;
        Ok::<(), String>(())
    }
    .await;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    match result {
        Ok(()) => super::connection::success_result(elapsed_ms, format!("Model: {}", model)),
        Err(message) => TestResult {
            ok: false,
            message: probe_failure(message, transport_code, http_status),
            elapsed_ms,
            detail: format!("Model: {}", model),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(api_key: &str, extra: serde_json::Value) -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "gemini_transcribe".to_string(),
            api_key: api_key.to_string(),
            app_id: String::new(),
            extra,
        }
    }

    #[test]
    fn ts_gemini_batch_model_matches_rust_default() {
        let source = include_str!("../../../src/lib/asrModels.ts");
        let expected = format!("export const GEMINI_BATCH_MODEL = '{DEFAULT_MODEL}'");
        assert!(
            source.lines().any(|line| line == expected.as_str()),
            "asrModels.ts GEMINI_BATCH_MODEL must match Rust DEFAULT_MODEL ({DEFAULT_MODEL})"
        );
    }

    #[test]
    fn selected_model_and_fixed_generate_content_endpoint_are_used() {
        assert_eq!(
            resolve_model(&config("key", serde_json::json!({}))),
            DEFAULT_MODEL
        );
        assert_eq!(
            resolve_model(&config(
                "key",
                serde_json::json!({ "model": "gemini-custom-selection" })
            )),
            "gemini-custom-selection"
        );
        assert_eq!(
            endpoint(DEFAULT_MODEL),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent"
        );
        assert_eq!(
            endpoint("gemini-3.5-transcribe"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-transcribe:generateContent"
        );
    }

    #[test]
    fn request_places_key_in_header_and_audio_in_inline_wav_json() {
        let request = build_request(
            "secret-gemini-key",
            "gemini-3.5-transcribe",
            &build_body(
                &config("key", serde_json::json!({ "language": "zh" })),
                &[
                    "SayIt".to_string(),
                    " sayit ".to_string(),
                    "Kiro".to_string(),
                ],
                "QUJD".to_string(),
            ),
            REQUEST_TIMEOUT,
        )
        .unwrap();
        assert_eq!(
            request.url().path(),
            "/v1beta/models/gemini-3.5-transcribe:generateContent"
        );
        assert!(!request.url().as_str().contains("secret-gemini-key"));
        assert_eq!(request.headers()["x-goog-api-key"], "secret-gemini-key");
        let body: serde_json::Value =
            serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
        let parts = &body["contents"][0]["parts"];
        assert_eq!(parts.as_array().unwrap().len(), 2);
        assert_eq!(parts[0]["text"], TRANSCRIBE_PROMPT);
        assert_eq!(parts[1]["inline_data"]["mime_type"], "audio/wav");
        assert_eq!(parts[1]["inline_data"]["data"], "QUJD");
        assert_eq!(body["generationConfig"]["temperature"], 0);
        assert_eq!(
            body["generationConfig"]["audioTranscriptionConfig"]["customVocabulary"],
            serde_json::json!(["SayIt", "Kiro"])
        );
        assert_eq!(
            body["generationConfig"]["audioTranscriptionConfig"]["languageCodes"],
            serde_json::json!(["cmn-Hans-CN"])
        );
    }

    #[test]
    fn selected_model_is_encoded_as_a_path_segment_not_a_query_or_custom_url() {
        let model = "gemini-3.5-transcribe?untrusted=value";
        let request =
            build_request("secret-key", model, &serde_json::json!({}), REQUEST_TIMEOUT).unwrap();
        assert!(request.url().query().is_none());
        assert_eq!(
            request.url().host_str(),
            Some("generativelanguage.googleapis.com")
        );
        assert!(request.url().path().contains("%3Funtrusted=value"));
    }

    #[test]
    fn hotwords_are_trimmed_deduplicated_case_insensitively_and_capped() {
        let mut hotwords = vec![" Alpha ".to_string(), "alpha".to_string()];
        hotwords.extend((0..100).map(|index| format!("term-{}", index)));

        let body = build_body(
            &config("key", serde_json::json!({ "language": "auto" })),
            &hotwords,
            "QUJD".to_string(),
        );
        let vocabulary = body["generationConfig"]["audioTranscriptionConfig"]["customVocabulary"]
            .as_array()
            .unwrap();
        let expected = std::iter::once(serde_json::json!("Alpha"))
            .chain((0..99).map(|index| serde_json::json!(format!("term-{}", index))))
            .collect::<Vec<_>>();

        assert_eq!(vocabulary, &expected);
        assert_eq!(vocabulary.len(), HOTWORD_LIMIT);
        assert!(
            body["generationConfig"]["audioTranscriptionConfig"]
                .get("languageCodes")
                .is_none()
        );
    }

    #[test]
    fn empty_hotwords_omit_custom_vocabulary() {
        let body = build_body(
            &config("key", serde_json::json!({ "language": "en" })),
            &["".to_string(), "   ".to_string()],
            "QUJD".to_string(),
        );

        assert_eq!(
            body["generationConfig"]["audioTranscriptionConfig"]["languageCodes"],
            serde_json::json!(["en-US"])
        );
        assert!(
            body["generationConfig"]["audioTranscriptionConfig"]
                .get("customVocabulary")
                .is_none()
        );
    }

    #[test]
    fn language_codes_map_known_values_and_omit_auto_or_empty_values() {
        let cases = [
            ("ru", Some("ru-RU")),
            ("uk", Some("uk-UA")),
            ("en", Some("en-US")),
            ("de", Some("de-DE")),
            ("zh", Some("cmn-Hans-CN")),
            ("auto", None),
            ("", None),
            ("   ", None),
            (" auto ", Some(" auto ")),
            (" en ", Some(" en ")),
            (" pt-BR ", Some(" pt-BR ")),
        ];

        for (language, expected) in cases {
            let body = build_body(
                &config("key", serde_json::json!({ "language": language })),
                &[],
                "QUJD".to_string(),
            );
            let actual = body["generationConfig"]["audioTranscriptionConfig"]
                .get("languageCodes")
                .cloned();
            let expected = expected.map(|language| serde_json::json!([language]));

            assert_eq!(actual, expected, "language input: {language:?}");
        }
    }

    #[test]
    fn response_parser_accepts_dedicated_and_ordinary_text_parts() {
        let dedicated = serde_json::json!({
            "candidates": [{ "finishReason": "STOP", "content": { "parts": [
                { "audioTranscription": { "text": "  hello " } },
                { "audioTranscription": { "text": "world  " } }
            ] } }]
        });
        assert_eq!(parse_response(&dedicated).unwrap(), "hello world");
        let ordinary = serde_json::json!({
            "candidates": [{ "finishReason": "STOP", "content": { "parts": [{ "text": " spoken text " }] } }]
        });
        assert_eq!(parse_response(&ordinary).unwrap(), "spoken text");
    }

    #[test]
    fn a_recognized_empty_transcript_is_genuine_silence() {
        let silent = serde_json::json!({
            "candidates": [{ "finishReason": "STOP", "content": { "parts": [
                { "audioTranscription": { "text": "" } }
            ] } }]
        });
        assert_eq!(parse_response(&silent).unwrap(), "");
    }

    #[test]
    fn safety_blocks_and_unrecognized_or_malformed_responses_are_errors_not_silence() {
        let blocked = serde_json::json!({ "promptFeedback": { "blockReason": "SAFETY" } });
        assert!(parse_response(&blocked).unwrap_err().contains("SAFETY"));
        let unknown = serde_json::json!({
            "candidates": [{ "finishReason": "STOP", "content": { "parts": [{ "unexpected": "shape" }] } }]
        });
        assert!(
            parse_response(&unknown)
                .unwrap_err()
                .contains("no recognized transcript field")
        );
        assert!(parse_response(&serde_json::json!({})).is_err());
        let truncated = serde_json::json!({
            "candidates": [{ "finishReason": "MAX_TOKENS", "content": { "parts": [{ "text": "partial" }] } }]
        });
        assert!(
            parse_response(&truncated)
                .unwrap_err()
                .contains("MAX_TOKENS")
        );
    }

    #[test]
    fn provider_controlled_block_and_finish_reasons_are_not_returned_as_error_text() {
        let marker = "private-transcript-marker";
        let blocked = serde_json::json!({
            "promptFeedback": { "blockReason": marker }
        });
        let error = parse_response(&blocked).unwrap_err();
        assert!(!error.contains(marker));

        let unusual_finish_reason = serde_json::json!({
            "candidates": [{
                "finishReason": marker,
                "content": { "parts": [{ "text": "" }] }
            }]
        });
        let error = parse_response(&unusual_finish_reason).unwrap_err();
        assert!(!error.contains(marker));
    }

    #[tokio::test]
    async fn missing_api_key_fails_before_request() {
        let error = transcribe(
            "AQID",
            16000,
            &config("  ", serde_json::json!({})),
            &[],
            None,
        )
        .await
        .unwrap_err();
        assert!(error.contains("API Key"));
    }

    #[tokio::test]
    async fn connection_test_reports_the_selected_model_when_key_is_missing() {
        let result = test_connection(&config(
            "  ",
            serde_json::json!({ "model": "gemini-selected-model" }),
        ))
        .await;
        assert!(!result.ok);
        assert!(result.message.contains("API Key"));
        assert!(result.detail.contains("gemini-selected-model"));
    }

    #[test]
    fn gemini_connection_probe_uses_the_settings_test_timeout() {
        let request = probe_request(&config("key", serde_json::json!({})), DEFAULT_MODEL).unwrap();

        assert_eq!(
            request.timeout(),
            Some(&super::super::connection::TEST_TIMEOUT)
        );
    }

    #[tokio::test]
    async fn synthetic_http_error_body_is_not_exposed_in_gemini_error() {
        let marker = "server-echoed-private-transcript-marker";
        let (url, server) =
            super::super::http_client::test_support::spawn_response_server(401, marker.to_string());
        let response = super::super::http_client::shared_no_redirect()
            .unwrap()
            .get(url)
            .send()
            .await
            .unwrap();
        let status = response.status();
        let response_body = response.text().await.unwrap();
        let error = status_error(SCOPE, status);
        let _request = server.join().unwrap();
        assert!(response_body.contains(marker));
        assert!(error.contains("401"));
        assert!(!error.contains(marker));
        assert!(!error.contains("response-header-marker"));
    }

    /// The probe used to turn a rejected status into text and let the text rules guess, so a
    /// 402 or a 408 became connect_failed. The real status must decide, and the message text
    /// stays the same.
    #[test]
    fn probe_failure_classifies_a_rejected_status_by_the_real_status() {
        for (status, expected) in [
            (401, "provider_bad_key"),
            (402, "provider_insufficient_balance"),
            (408, "provider_timeout"),
            (500, "connect_failed"),
        ] {
            let status_code = reqwest::StatusCode::from_u16(status).unwrap();
            let message = status_error_message(status_code);
            let failure = probe_failure(message.clone(), None, Some(status));
            assert_eq!(
                crate::error_protocol::decode(&failure),
                Some((expected, message.as_str())),
                "status={status} failure={failure}"
            );
        }
    }

    #[test]
    fn probe_failure_keeps_an_explicit_transport_code_over_the_status() {
        let failure = probe_failure(
            "Connection failed: timed out".to_string(),
            Some(ErrorCode::ProviderTimeout),
            Some(500),
        );
        assert_eq!(
            crate::error_protocol::decode(&failure).map(|(code, _)| code),
            Some("provider_timeout"),
            "{failure}"
        );
    }

    fn live_config(api_key: &str, extra: serde_json::Value) -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "gemini_live".to_string(),
            api_key: api_key.to_string(),
            app_id: String::new(),
            extra,
        }
    }

    #[test]
    fn gemini_live_ready_recordings_remove_the_live_model_override_for_batch() {
        let config = live_config(
            "key",
            serde_json::json!({ "model": "custom-live", "language": "ru" }),
        );
        let batch = batch_config_for_live(&config);
        assert_eq!(batch.provider, "gemini_live");
        assert_eq!(batch.extra["language"], "ru");
        assert!(batch.extra.get("model").is_none());
        assert_eq!(resolve_model(&batch), DEFAULT_MODEL);
        let body = build_body(&batch, &[], "wav-data".to_string());
        let request =
            build_request("key", &resolve_model(&batch), &body, Duration::from_secs(5)).unwrap();
        assert_eq!(
            request.url().as_str(),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent"
        );
        assert!(!request.url().as_str().contains("BidiGenerateContent"));
    }

    #[tokio::test]
    async fn live_batch_empty_audio_returns_without_connecting() {
        let result = transcribe(
            "",
            16_000,
            &live_config("fake-key", serde_json::json!({})),
            &[],
            Some(Duration::from_millis(100)),
        )
        .await
        .unwrap();
        assert_eq!(result.text, "");
        assert_eq!(result.elapsed_ms, 0);
    }
}
