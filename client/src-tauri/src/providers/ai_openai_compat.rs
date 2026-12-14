// OpenAI 兼容 AI 供应商
// 覆盖所有支持 /v1/chat/completions 的服务：DeepSeek、通义、豆包（火山方舟）等

use super::diag;
use super::line_stream::LineStep;
use super::prompt::{DEFAULT_SYSTEM_PROMPT, wrap_user_text};
use super::reasoning::strip_thinking;
use super::types::{AiProviderConfig, AiResult, RemoteModelInfo, TestResult, TextContext};
use crate::error_protocol::ErrorCode;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

const SCOPE: &str = "ai/openai-compat";

/// Output budget for one cleanup request, shared by every profile regardless of the selected
/// reasoning level. Reasoning tokens are charged to the same budget on most providers, so 8K
/// leaves room for a high-effort thought plus the cleaned text; a response that reaches it
/// without a clean stop is still treated as truncated.
const POLISH_MAX_TOKENS: u64 = 8192;

/// Connection-test budget, shared by every profile, using the same 8K ceiling as cleanup.
/// It is large enough for gateways that enforce a minimum and for reasoning models whose
/// hidden thinking is charged to the same output budget, so the visible "OK" reply still has
/// room even when a model needs more than the previous 2K probe.
const TEST_MAX_TOKENS: u64 = 8192;

/// Lower output-token budgets tried only after a provider explicitly rejects the requested
/// cap as too large. Cleanup and the connection probe share the same ladder.
const TOKEN_CAP_FALLBACKS: &[u64] = &[4096, 1024];

/// Token budget fields used by OpenAI-compatible chat requests. A request must carry exactly
/// one of them; the fallback rewrites whichever field the body already uses.
const TOKEN_CAP_FIELDS: [&str; 2] = ["max_tokens", "max_completion_tokens"];

/// Credentialed client for this profile. MiMo sends its key in a custom `api-key` header,
/// which reqwest does not strip on a cross-host redirect, so that profile must not follow
/// redirects. Other OpenAI-compatible providers keep the redirect-following client because
/// user base URLs may legitimately redirect.
fn http(config: &AiProviderConfig) -> Result<&'static reqwest::Client, &'static str> {
    if config.provider == "mimo" {
        super::http_client::shared_no_redirect()
    } else {
        Ok(super::http_client::shared())
    }
}

const OPENCODE_SESSION_HEADER: &str = "x-opencode-session";

fn opencode_session_id() -> &'static str {
    static SESSION: once_cell::sync::Lazy<String> =
        once_cell::sync::Lazy::new(|| format!("sayit-{}", uuid::Uuid::new_v4()));
    SESSION.as_str()
}

fn is_opencode_host(api_url: &str) -> bool {
    reqwest::Url::parse(api_url.trim())
        .ok()
        .and_then(|url| {
            url.host_str().map(|host| {
                let host = host.to_ascii_lowercase();
                host == "opencode.ai" || host.ends_with(".opencode.ai")
            })
        })
        .unwrap_or(false)
}

/// Shared header builder for every OpenAI-compatible provider: Bearer auth,
/// the Xiaomi MiMo api-key header, and the OpenCode session routing header.
fn apply_provider_headers(
    mut req: reqwest::RequestBuilder,
    config: &AiProviderConfig,
    url: &str,
) -> reqwest::RequestBuilder {
    req = req.header("Authorization", format!("Bearer {}", config.api_key));
    if config.provider == "mimo" {
        req = req.header("api-key", config.api_key.clone());
    }
    // OpenCode Go rejects requests without this routing header with HTTP 400 MissingSessionID.
    // The explicit provider choice covers relays and proxies; the host check covers profiles
    // that reach opencode.ai through the generic OpenAI-compatible preset.
    if config.provider == "opencode_go" || is_opencode_host(url) {
        req = req.header(OPENCODE_SESSION_HEADER, opencode_session_id());
    }
    req
}

/// The reasoning effort selected for this profile, if any.
fn requested_reasoning_effort(config: &AiProviderConfig) -> Option<&str> {
    config
        .extra
        .get("reasoning_effort")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// Whether the request should ask the model to reason. `none` is the explicit off switch;
/// DeepSeek and Qwen disable their native thinking toggle instead of receiving a flat effort
/// (see [`configure_request_tuning`]).
fn reasoning_requested(config: &AiProviderConfig) -> bool {
    requested_reasoning_effort(config).is_some_and(|effort| !effort.eq_ignore_ascii_case("none"))
}

/// Keep proofreading fast by turning provider-specific thinking off unless the profile
/// selects an effort level.
fn configure_thinking(body: &mut serde_json::Value, config: &AiProviderConfig) {
    let Some(object) = body.as_object_mut() else {
        return;
    };
    let reasoning = reasoning_requested(config);

    // Qwen3 uses a dedicated toggle instead of the OpenAI effort field.
    if config.provider == "qwen" {
        object.insert(
            "enable_thinking".to_string(),
            serde_json::Value::Bool(reasoning),
        );
    }

    // DeepSeek, Xiaomi MiMo, and Zhipu GLM use thinking.type. Zhipu is recognized by its
    // official host so no other OpenAI-compatible endpoint receives an unknown field.
    if config.provider == "deepseek"
        || config.provider == "mimo"
        || is_zhipu_api_url(&config.api_url)
    {
        object.insert(
            "thinking".to_string(),
            serde_json::json!({"type": if reasoning { "enabled" } else { "disabled" }}),
        );
    }
}

fn is_zhipu_api_url(api_url: &str) -> bool {
    reqwest::Url::parse(api_url.trim())
        .ok()
        .and_then(|url| {
            url.host_str()
                .map(|host| host.eq_ignore_ascii_case("open.bigmodel.cn"))
        })
        .unwrap_or(false)
}

/// Providers whose endpoints accept the `reasoning_effort` request field.
///
/// OpenAI and OpenCode Zen/Go were probed live (2026-10-07); OpenRouter, Groq, DeepSeek,
/// and QwenCloud document the field. The generic OpenAI-compatible preset is opt-in: it
/// receives the field only when a profile actually carries a value.
///
/// Keep in sync with `supportsReasoningEffort` in
/// `client/src/features/settings/aiProviderCatalog.ts`. The frontend gates the editor and
/// `extra`; this list is the native wire guard for direct and test callers.
const REASONING_EFFORT_PROVIDERS: &[&str] = &[
    "openai",
    "opencode_go",
    "openai_compat",
    "openrouter",
    "groq",
    "deepseek",
    "qwen",
];

/// Providers whose endpoints accept the `service_tier` request field. OpenCode Zen/Go has no
/// tiers. Keep in sync with `supportsServiceTier` in
/// `client/src/features/settings/aiProviderCatalog.ts`.
const SERVICE_TIER_PROVIDERS: &[&str] = &["openai"];

/// Apply the request tuning (reasoning effort, service tier) per provider capability.
///
/// Values come from the profile's `extra` map and are sent as-is for the providers that
/// accept them: the valid set depends on the model and deployment (local Codex-style proxies
/// use `service_tier: "fast"`, which is not part of the official tier list). Each field is
/// added only for providers that expose it. The generic OpenAI-compatible preset is opt-in:
/// it receives reasoning effort only when a profile carries a value, so untouched profiles
/// keep their old body.
fn configure_request_tuning(body: &mut serde_json::Value, config: &AiProviderConfig) {
    let Some(object) = body.as_object_mut() else {
        return;
    };
    for (key, providers) in [
        ("reasoning_effort", REASONING_EFFORT_PROVIDERS),
        ("service_tier", SERVICE_TIER_PROVIDERS),
    ] {
        if !providers.contains(&config.provider.as_str()) {
            continue;
        }
        if let Some(value) = config.extra.get(key).and_then(|value| value.as_str()) {
            let value = value.trim();
            if value.is_empty() {
                continue;
            }
            // DeepSeek and Qwen express reasoning-off through their native thinking toggle
            // (configured above), so no flat effort literal is sent for `none`.
            if key == "reasoning_effort"
                && value.eq_ignore_ascii_case("none")
                && matches!(config.provider.as_str(), "deepseek" | "qwen")
            {
                continue;
            }
            object.insert(
                key.to_string(),
                serde_json::Value::String(value.to_string()),
            );
        }
    }
}

/// Accepted output-token cap per endpoint and model, learned from a rejected-cap response.
/// Memory only: provider limits change with upgrades and account tiers.
fn token_cap_memo() -> &'static Mutex<HashMap<String, u64>> {
    static MEMO: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    MEMO.get_or_init(|| Mutex::new(HashMap::new()))
}

fn token_cap_key(endpoint: &str, model: &str) -> String {
    format!("{endpoint}\n{model}")
}

fn initial_token_cap(endpoint: &str, model: &str, default_cap: u64) -> u64 {
    token_cap_memo()
        .lock()
        .ok()
        .and_then(|memo| memo.get(&token_cap_key(endpoint, model)).copied())
        .unwrap_or(default_cap)
}

fn remember_token_cap(endpoint: &str, model: &str, cap: u64) {
    if let Ok(mut memo) = token_cap_memo().lock() {
        memo.insert(token_cap_key(endpoint, model), cap);
    }
}

/// The token budget field already present in the request body, if any.
fn token_cap_field(body: &serde_json::Value) -> Option<&'static str> {
    TOKEN_CAP_FIELDS
        .iter()
        .copied()
        .find(|field| body.get(*field).is_some())
}

fn token_cap(body: &serde_json::Value) -> Option<u64> {
    token_cap_field(body).and_then(|field| body.get(field)?.as_u64())
}

/// Return a copy of the request with the token budget lowered to `cap`. Whichever token field
/// the body already uses is rewritten and the other alias is removed, so a request can never
/// carry both `max_tokens` and `max_completion_tokens`.
fn with_token_cap(body: &serde_json::Value, cap: u64) -> serde_json::Value {
    let mut body = body.clone();
    if let Some(object) = body.as_object_mut() {
        if let Some(field) = TOKEN_CAP_FIELDS
            .iter()
            .copied()
            .find(|field| object.contains_key(*field))
        {
            for other in TOKEN_CAP_FIELDS {
                if other != field {
                    object.remove(other);
                }
            }
            object.insert(field.to_string(), serde_json::json!(cap));
        }
    }
    body
}

/// The first fallback cap below the one that was just rejected.
fn next_lower_cap(current: u64, fallbacks: &[u64]) -> Option<u64> {
    fallbacks.iter().copied().filter(|cap| *cap < current).max()
}

/// Whether an error body rejects the requested output token budget because it is too large.
///
/// Deliberately strict: the body must name a token field and carry a size or value complaint.
/// Auth failures, missing models, and unrelated 400s must not trigger a retry, and a
/// "parameter not supported" error belongs to the field-name migration, not the cap fallback.
fn is_max_token_size_error(body: &str) -> bool {
    let lower = body.to_ascii_lowercase();
    if !lower.contains("max_tokens") && !lower.contains("max_completion_tokens") {
        return false;
    }
    [
        "too large",
        "too many tokens",
        "exceed",
        "at most",
        "less than or equal",
        "maximum",
        "max allowed",
        "max value",
        "out of range",
        "invalid value",
        "invalid max_tokens",
        "invalid max_completion_tokens",
        "max_tokens is invalid",
        "max_completion_tokens is invalid",
        "max_tokens: invalid",
        "max_completion_tokens: invalid",
        "not valid",
        "must be <=",
        "must be less than",
        "must be between",
        "range of max_tokens",
        "range of max_completion_tokens",
        "expected a value between",
        "greater than the maximum",
        "above the maximum",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
}

/// One request attempt that settled without a usable success response.
enum ChatSendError {
    /// The credential-safe client could not be initialized (TLS backend failure).
    ClientInit(&'static str),
    /// Transport-level failure; the caller formats it for its own scope.
    Send(reqwest::Error),
    /// Non-success HTTP response with the body already read for token-cap detection.
    Http {
        status: reqwest::StatusCode,
        summary: String,
        body: String,
    },
}

/// Format a settled send failure as the cleanup error string. Cleanup and the streamed
/// cleanup share the same transport and HTTP failure messages.
fn chat_send_failure(error: ChatSendError) -> String {
    match error {
        ChatSendError::ClientInit(error) => diag::fail_code(
            SCOPE,
            "http_client",
            ErrorCode::ConnectFailed,
            format!("Failed to initialize the HTTP client: {}", error),
        ),
        ChatSendError::Send(e) => diag::fail_code(
            SCOPE,
            "http_send",
            diag::reqwest_code(&e),
            format!("HTTP request failed: {}", describe_reqwest_error(&e)),
        ),
        ChatSendError::Http {
            status,
            summary,
            body,
        } => diag::fail_http(
            SCOPE,
            "http_status",
            status.as_u16(),
            format!(
                "API returned error {} [{}]: {}",
                status,
                summary,
                diag::truncate(&body, 200)
            ),
        ),
    }
}

/// A successful chat response and the output-token cap this request actually sent.
struct ChatResponse {
    response: reqwest::Response,
    max_tokens: u64,
}

/// Send one chat/completions request, lowering the output budget only when the provider
/// explicitly rejects the requested token cap as too large. The accepted cap is remembered per
/// endpoint and model so later requests start there instead of repeating the rejection.
async fn send_chat_with_token_fallback(
    url: &str,
    config: &AiProviderConfig,
    body: &serde_json::Value,
    fallback_caps: &[u64],
    timeout: std::time::Duration,
) -> Result<ChatResponse, ChatSendError> {
    let client = http(config).map_err(ChatSendError::ClientInit)?;
    let mut cap = initial_token_cap(url, &config.model, token_cap(body).unwrap_or(0));
    let mut adjusted = false;
    loop {
        let attempt_body = with_token_cap(body, cap);
        let req = apply_provider_headers(
            client.post(url).header("Content-Type", "application/json"),
            config,
            url,
        );
        let resp = req
            .json(&attempt_body)
            .timeout(timeout)
            .send()
            .await
            .map_err(ChatSendError::Send)?;

        if resp.status().is_success() {
            if adjusted {
                remember_token_cap(url, &config.model, cap);
            }
            return Ok(ChatResponse {
                response: resp,
                max_tokens: cap,
            });
        }

        let status = resp.status();
        let summary = diag::http_summary(status, resp.headers());
        let body_text = resp.text().await.unwrap_or_default();
        if status == reqwest::StatusCode::BAD_REQUEST && is_max_token_size_error(&body_text) {
            if let Some(next) = next_lower_cap(cap, fallback_caps) {
                diag::log(
                    SCOPE,
                    "token_cap_rejected",
                    &format!(
                        "Provider rejected the output token budget; retrying status={} model={} from={} to={}",
                        status.as_u16(),
                        config.model,
                        cap,
                        next
                    ),
                );
                cap = next;
                adjusted = true;
                continue;
            }
        }
        return Err(ChatSendError::Http {
            status,
            summary,
            body: body_text,
        });
    }
}

/// A response that hit the output cap without a clean stop is incomplete even when the
/// provider omits `finish_reason` — some gateways return null on a length stop. The cap is
/// the budget this request actually sent, not a global constant.
fn is_truncated_completion(
    finish_reason: Option<&str>,
    completion_tokens: Option<u64>,
    max_tokens: u64,
) -> bool {
    finish_reason == Some("length")
        || (finish_reason != Some("stop")
            && completion_tokens.is_some_and(|used| used >= max_tokens))
}

/// Call an OpenAI-compatible endpoint to proofread text.
pub async fn polish(
    text: &str,
    config: &AiProviderConfig,
    system_prompt: Option<&str>,
    text_context: Option<&TextContext>,
) -> Result<AiResult, String> {
    if text.trim().is_empty() {
        return Ok(AiResult {
            text: String::new(),
            elapsed_ms: 0,
        });
    }

    let url = chat_completion_url(&config.api_url);

    let sys_prompt = system_prompt.unwrap_or(DEFAULT_SYSTEM_PROMPT);
    let user_content = wrap_user_text(text, text_context);

    let mut body = serde_json::json!({
        "model": config.model,
        "temperature": 0.2,
        "max_tokens": POLISH_MAX_TOKENS,
        "messages": [
            { "role": "system", "content": sys_prompt },
            { "role": "user", "content": user_content },
        ]
    });
    configure_thinking(&mut body, config);
    configure_request_tuning(&mut body, config);

    let start = Instant::now();

    // Log only the length and model; never the text being proofread.
    diag::log(
        SCOPE,
        "start",
        &format!(
            "provider={} model={} chars={} url={}",
            config.provider,
            config.model,
            text.chars().count(),
            url
        ),
    );

    let sent = send_chat_with_token_fallback(
        &url,
        config,
        &body,
        TOKEN_CAP_FALLBACKS,
        std::time::Duration::from_secs(60),
    )
    .await
    .map_err(chat_send_failure)?;

    let elapsed_ms = start.elapsed().as_millis() as u64;
    let max_tokens = sent.max_tokens;
    let http_summary = diag::http_summary(sent.response.status(), sent.response.headers());
    let resp = sent.response;

    let (_, data) = super::connection::read_json_body(resp, SCOPE, &http_summary).await?;

    let finish_reason = data
        .pointer("/choices/0/finish_reason")
        .and_then(serde_json::Value::as_str);
    let completion_tokens = data
        .pointer("/usage/completion_tokens")
        .and_then(serde_json::Value::as_u64);
    if is_truncated_completion(finish_reason, completion_tokens, max_tokens) {
        return Err(super::truncated_completion_error(SCOPE));
    }

    // Missing content is a silent failure: returning ASR text makes users think
    // proofreading succeeded even though the AI step never ran. Report the failure
    // through diagnostics so it remains visible during investigation.
    let result_text = extract_chat_completion_text(&data).unwrap_or_default();

    // Remove <think>...</think> reasoning blocks emitted by models such as Qwen3.
    let cleaned = strip_thinking(&result_text);

    if cleaned.is_empty() {
        // Explicit stable code: the client tells an empty completion apart from other
        // provider failures, so it must not collapse into the generic connect_failed code.
        return Err(diag::fail_code(
            SCOPE,
            "empty_completion",
            ErrorCode::EmptyCompletion,
            "AI returned no usable completion text".to_string(),
        ));
    }

    diag::ok(SCOPE, elapsed_ms, cleaned.chars().count());

    Ok(AiResult {
        text: cleaned,
        elapsed_ms,
    })
}

/// Streamed variant of [`polish`]: the same request and final result, but the visible completion
/// text is passed to `on_delta` as it arrives, so live subtitles can show the translation while it
/// is written and never show reasoning blocks. Providers that ignore `stream` and answer with a
/// plain JSON body still produce the final result; they simply never call `on_delta`.
pub async fn polish_stream(
    text: &str,
    config: &AiProviderConfig,
    system_prompt: Option<&str>,
    text_context: Option<&TextContext>,
    on_delta: impl FnMut(&str),
) -> Result<AiResult, String> {
    if text.trim().is_empty() {
        return Ok(AiResult {
            text: String::new(),
            elapsed_ms: 0,
        });
    }

    let url = chat_completion_url(&config.api_url);
    let sys_prompt = system_prompt.unwrap_or(DEFAULT_SYSTEM_PROMPT);
    let user_content = wrap_user_text(text, text_context);

    let mut body = serde_json::json!({
        "model": config.model,
        "temperature": 0.2,
        "max_tokens": POLISH_MAX_TOKENS,
        "stream": true,
        "messages": [
            { "role": "system", "content": sys_prompt },
            { "role": "user", "content": user_content },
        ]
    });
    configure_thinking(&mut body, config);
    configure_request_tuning(&mut body, config);

    let start = Instant::now();

    diag::log(
        SCOPE,
        "stream_start",
        &format!(
            "provider={} model={} chars={} url={}",
            config.provider,
            config.model,
            text.chars().count(),
            url
        ),
    );

    let sent = send_chat_with_token_fallback(
        &url,
        config,
        &body,
        TOKEN_CAP_FALLBACKS,
        std::time::Duration::from_secs(60),
    )
    .await
    .map_err(chat_send_failure)?;

    let max_tokens = sent.max_tokens;
    let http_summary = diag::http_summary(sent.response.status(), sent.response.headers());
    let resp = sent.response;

    let event_stream = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.to_ascii_lowercase().contains("text/event-stream"))
        .unwrap_or(false);

    let (result_text, finish_reason, completion_tokens) = if event_stream {
        let streamed =
            super::line_stream::drain_text_stream(resp, SCOPE, sse_line_step, on_delta).await?;
        (streamed.text, streamed.finish_reason, None)
    } else {
        // Some gateways ignore `stream` and answer with one plain completion; keep the final result.
        let (_, data) = super::connection::read_json_body(resp, SCOPE, &http_summary).await?;
        (
            extract_chat_completion_text(&data).unwrap_or_default(),
            data.pointer("/choices/0/finish_reason")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string),
            data.pointer("/usage/completion_tokens")
                .and_then(serde_json::Value::as_u64),
        )
    };

    // A partial caption is worse than a failed translation: reject a length stop instead of
    // streaming and settling cut text. SSE usage is not requested (no `stream_options`), so
    // streamed truncation relies on the provider-reported finish_reason; the plain-JSON
    // fallback still carries token usage and checks it against the request budget.
    let truncated = if event_stream {
        finish_reason.as_deref() == Some("length")
    } else {
        is_truncated_completion(finish_reason.as_deref(), completion_tokens, max_tokens)
    };
    if truncated {
        return Err(super::truncated_completion_error(SCOPE));
    }

    // Remove  thinking...</think> reasoning blocks emitted by models such as Qwen3.
    let cleaned = strip_thinking(&result_text);

    if cleaned.is_empty() {
        // Explicit stable code: the client tells an empty completion apart from other
        // provider failures, so it must not collapse into the generic connect_failed code.
        return Err(diag::fail_code(
            SCOPE,
            "empty_completion",
            ErrorCode::EmptyCompletion,
            "AI returned no usable completion text".to_string(),
        ));
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;

    diag::ok(SCOPE, elapsed_ms, cleaned.chars().count());

    Ok(AiResult {
        text: cleaned,
        elapsed_ms,
    })
}

/// Test the AI connection: send a short chat request to verify the URL, key, and model.
pub async fn test_connection(config: &AiProviderConfig) -> TestResult {
    let url = chat_completion_url(&config.api_url);

    let system_prompt = "Reply with OK only. Do not output anything else.";
    let user_prompt = "Connection test";

    // Do not shave max_tokens down to the bare "OK":
    //   1) Some gateways enforce a hard minimum — a gpt-5 model behind an internal LiteLLM
    //      gateway returned HTTP 500 `integer_below_min_value ... Expected a value >= 16`
    //      for a value of 10, which looks like a broken service but is actually our cap
    //      being too low;
    //   2) Reasoning models spend part of the output budget thinking first (GPT-OSS always
    //      reasons, even with no selected level), so a tiny cap leaves content empty or cut
    //      off and the test shows "connection successful, reply: (empty)", which tests
    //      nothing.
    // One shared 8192 budget covers both cases for every profile, the same ceiling as
    // cleanup; the selected reasoning level no longer changes the probe cap.
    let mut body = serde_json::json!({
        "model": config.model,
        "temperature": 0,
        "max_tokens": TEST_MAX_TOKENS,
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": user_prompt }
        ]
    });
    configure_thinking(&mut body, config);
    configure_request_tuning(&mut body, config);

    let start = Instant::now();

    match send_chat_with_token_fallback(
        &url,
        config,
        &body,
        TOKEN_CAP_FALLBACKS,
        std::time::Duration::from_secs(30),
    )
    .await
    {
        Ok(sent) => {
            let body_text = match sent.response.text().await {
                Ok(body_text) => body_text,
                Err(e) => {
                    let elapsed_ms = start.elapsed().as_millis() as u64;
                    return TestResult {
                        ok: false,
                        message: diag::fail_code(
                            "ai/openai-compat-test",
                            "read_body",
                            diag::reqwest_code(&e),
                            format!("Failed to read response: {}", e),
                        ),
                        elapsed_ms,
                        detail: format!("Model: {}\nRequest URL: {}", config.model, url),
                    };
                }
            };
            // The elapsed time must include reading the body: a slow completion is still
            // connection latency, and the header-only measure understated it.
            let elapsed_ms = start.elapsed().as_millis() as u64;
            let data: serde_json::Value = match serde_json::from_str(&body_text) {
                Ok(data) => data,
                Err(_) => {
                    return TestResult {
                        ok: false,
                        message: diag::fail_code(
                            "ai/openai-compat-test",
                            "parse_json",
                            ErrorCode::ConnectFailed,
                            "OpenAI-compatible AI returned a reply that is not valid JSON"
                                .to_string(),
                        ),
                        elapsed_ms,
                        detail: format!("Model: {}\nRequest URL: {}", config.model, url),
                    };
                }
            };
            let choice = data.get("choices").and_then(|c| c.get(0));
            let raw_reply = choice
                .and_then(|c| c.get("message"))
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let reply = strip_thinking(&raw_reply);
            let finish_reason = choice
                .and_then(|c| c.get("finish_reason"))
                .and_then(|v| v.as_str());
            let detail = format!(
                "Elapsed: {}ms\nModel: {}\nSent: system=\"{}\" user=\"{}\"\nReply: {}",
                elapsed_ms,
                config.model,
                system_prompt,
                user_prompt,
                if reply.is_empty() { "(empty)" } else { &reply }
            );
            if finish_reason == Some("length") {
                return TestResult {
                    ok: false,
                    message: diag::fail_code(
                        "ai/openai-compat-test",
                        "truncated_reply",
                        ErrorCode::TruncatedCompletion,
                        "Connection works, but the model was cut off by the output token limit before finishing its answer".to_string(),
                    ),
                    elapsed_ms,
                    detail,
                };
            }
            if reply.is_empty() {
                return TestResult {
                    ok: false,
                    message: diag::fail_code(
                        "ai/openai-compat-test",
                        "empty_reply",
                        ErrorCode::EmptyCompletion,
                        "Connection works, but the model returned no visible answer".to_string(),
                    ),
                    elapsed_ms,
                    detail,
                };
            }
            super::connection::success_result(elapsed_ms, detail)
        }
        Err(ChatSendError::ClientInit(error)) => {
            let elapsed_ms = start.elapsed().as_millis() as u64;
            TestResult {
                ok: false,
                message: diag::fail_code(
                    "ai/openai-compat-test",
                    "http_client",
                    ErrorCode::ConnectFailed,
                    format!("Failed to initialize the HTTP client: {}", error),
                ),
                elapsed_ms,
                detail: String::new(),
            }
        }
        Err(ChatSendError::Http {
            status,
            summary,
            body,
        }) => {
            let elapsed_ms = start.elapsed().as_millis() as u64;
            TestResult {
                ok: false,
                message: diag::fail_http(
                    "ai/openai-compat-test",
                    "http_status",
                    status.as_u16(),
                    format!(
                        "API returned {} [{}]: {}",
                        status,
                        summary,
                        diag::truncate(&body, 100)
                    ),
                ),
                elapsed_ms,
                detail: format!("Model: {}\nRequest URL: {}", config.model, url),
            }
        }
        Err(ChatSendError::Send(e)) => {
            let elapsed_ms = start.elapsed().as_millis() as u64;
            TestResult {
                ok: false,
                message: diag::fail_code(
                    "ai/openai-compat-test",
                    "http_send",
                    diag::reqwest_code(&e),
                    format!("Connection failed: {}", describe_reqwest_error(&e)),
                ),
                elapsed_ms,
                detail: format!("Model: {}\nRequest URL: {}", config.model, url),
            }
        }
    }
}

/// Fetch the model catalog corresponding to the configured chat endpoint.
///
/// For example, `.../v1/chat/completions` maps to `.../v1/models`.
/// The chat endpoint itself is never used for model discovery because it requires
/// a model ID and accepts POST requests, while the catalog uses GET.
///
/// OpenAI-compatible catalogs carry optional display names and per-token prices
/// (OpenRouter does), so each usable entry is returned with whatever metadata is
/// present; malformed metadata never removes a model from the catalog.
pub async fn list_models(config: &AiProviderConfig) -> Result<Vec<RemoteModelInfo>, String> {
    let url = models_url(&config.api_url);

    diag::log(
        SCOPE,
        "list_start",
        &format!("provider={} url={}", config.provider, url),
    );

    let client = http(config).map_err(|error| {
        diag::fail_code(
            SCOPE,
            "http_client",
            ErrorCode::ConnectFailed,
            format!("Failed to initialize the HTTP client: {}", error),
        )
    })?;
    let req = apply_provider_headers(client.get(&url), config, &url)
        .timeout(std::time::Duration::from_secs(30));

    let start = Instant::now();

    let resp = req.send().await.map_err(|e| {
        diag::fail_code(
            SCOPE,
            "list_http_send",
            diag::reqwest_code(&e),
            format!("HTTP request failed: {}", describe_reqwest_error(&e)),
        )
    })?;

    let elapsed_ms = start.elapsed().as_millis() as u64;

    if !resp.status().is_success() {
        let status = resp.status();
        let summary = diag::http_summary(status, resp.headers());
        let body_text = resp.text().await.unwrap_or_default();
        let message = format!(
            "API returned error {} [{}]: {}",
            status,
            summary,
            diag::truncate(&body_text, 200)
        );
        let failure = if status == reqwest::StatusCode::NOT_FOUND {
            diag::fail_code(
                SCOPE,
                "list_http_status",
                ErrorCode::ProviderModelListUnavailable,
                message,
            )
        } else {
            diag::fail_http(SCOPE, "list_http_status", status.as_u16(), message)
        };
        return Err(failure);
    }

    let body_text = resp.text().await.map_err(|e| {
        diag::fail_code(
            SCOPE,
            "list_read_body",
            diag::reqwest_code(&e),
            format!("Failed to read response: {}", e),
        )
    })?;
    let data: serde_json::Value = serde_json::from_str(&body_text).map_err(|e| {
        diag::fail_code(
            SCOPE,
            "list_parse_json",
            ErrorCode::ConnectFailed,
            format!(
                "Failed to parse response: {} response excerpt: {}",
                e,
                diag::truncate(&body_text, 200)
            ),
        )
    })?;

    let models = extract_models(&data);
    diag::ok(SCOPE, elapsed_ms, models.len());
    Ok(models)
}

/// Extract model entries from an OpenAI-compatible GET /models response.
///
/// Only entries with a non-empty string `data[].id` are returned. The optional
/// `data[].name` and `data[].pricing.{prompt,completion}` fields are parsed
/// independently, so one malformed field never drops the model itself.
fn extract_models(data: &serde_json::Value) -> Vec<RemoteModelInfo> {
    let Some(items) = data.get("data").and_then(|d| d.as_array()) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let id = item.get("id").and_then(|id| id.as_str())?.trim();
            if id.is_empty() {
                return None;
            }
            let name = item
                .get("name")
                .and_then(|name| name.as_str())
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_string);
            let pricing = item.get("pricing");
            Some(RemoteModelInfo {
                id: id.to_string(),
                name,
                input_price_per_million: pricing
                    .and_then(|pricing| price_per_million(pricing.get("prompt"))),
                output_price_per_million: pricing
                    .and_then(|pricing| price_per_million(pricing.get("completion"))),
            })
        })
        .collect()
}

/// Convert one provider price field to USD per million tokens.
///
/// OpenRouter sends prices as decimal strings, while other compatible gateways
/// may send JSON numbers. Dynamic routers report negative sentinel values such as
/// "-1", and garbage ("NaN", "inf", arbitrary text) is treated as missing. The
/// conversion is validated on both sides of the multiplication so no non-finite
/// value ever reaches the IPC payload.
fn price_per_million(value: Option<&serde_json::Value>) -> Option<f64> {
    let per_token = match value? {
        serde_json::Value::String(text) => text.trim().parse::<f64>().ok()?,
        serde_json::Value::Number(number) => number.as_f64()?,
        _ => return None,
    };
    if !per_token.is_finite() || per_token < 0.0 {
        return None;
    }
    let per_million = per_token * 1_000_000.0;
    per_million.is_finite().then_some(per_million)
}

/// Convert reqwest errors into concise diagnostic details.
fn describe_reqwest_error(e: &reqwest::Error) -> String {
    let raw = format!("{}", e);
    if e.is_timeout() {
        return "Request timed out; check the network connection and API URL".to_string();
    }
    if e.is_connect() {
        // 尝试区分 DNS / TLS / 连接拒绝
        let lower = raw.to_lowercase();
        if lower.contains("dns") || lower.contains("resolve") || lower.contains("getaddrinfo") {
            return format!(
                "DNS lookup failed; the host may not exist or the network may be unavailable: {}",
                raw
            );
        }
        if lower.contains("ssl")
            || lower.contains("tls")
            || lower.contains("certificate")
            || lower.contains("handshake")
            || lower.contains("schannel")
        {
            return format!("TLS/SSL handshake failed; check the certificate: {}", raw);
        }
        if lower.contains("refused") {
            return format!(
                "Connection refused; the service may not be running: {}",
                raw
            );
        }
        return format!("Could not connect to the server: {}", raw);
    }
    raw
}

const CHAT_COMPLETIONS_SUFFIX: &str = "/chat/completions";

/// Return the exact configured chat endpoint when it is already complete.
/// Legacy base URLs still use the previous normalization fallback.
fn chat_completion_url(url: &str) -> String {
    let trimmed = url.trim();
    if reqwest::Url::parse(trimmed)
        .ok()
        .is_some_and(|parsed| is_chat_completion_endpoint(&parsed))
    {
        return trimmed.to_string();
    }

    format!("{}/chat/completions", normalize_base_url(trimmed))
}

/// Derive the model catalog URL from a complete chat endpoint.
/// Only the terminal `/chat/completions` path is replaced; query and fragment
/// components are retained by `Url::set_path`.
fn models_url(url: &str) -> String {
    let trimmed = url.trim();
    if let Ok(mut parsed) = reqwest::Url::parse(trimmed) {
        let path = parsed.path().trim_end_matches('/');
        if path.ends_with(CHAT_COMPLETIONS_SUFFIX) {
            let base_path = &path[..path.len() - CHAT_COMPLETIONS_SUFFIX.len()];
            parsed.set_path(&format!("{}/models", base_path));
            return parsed.to_string();
        }
    }

    format!("{}/models", normalize_base_url(trimmed))
}

fn is_chat_completion_endpoint(url: &reqwest::Url) -> bool {
    url.path()
        .trim_end_matches('/')
        .ends_with(CHAT_COMPLETIONS_SUFFIX)
}

/// Normalize a legacy base URL.
fn normalize_base_url(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    let has_version_suffix = trimmed
        .rsplit('/')
        .next()
        .and_then(|segment| segment.strip_prefix('v'))
        .is_some_and(|version| !version.is_empty() && version.chars().all(|c| c.is_ascii_digit()));

    // 已经以 /v1、/v3、/v4 等版本路径结尾时直接使用
    if has_version_suffix {
        trimmed.to_string()
    } else if trimmed.ends_with("/api") {
        // 豆包等：https://ark.cn-beijing.volces.com/api → 加 /v3
        format!("{}/v3", trimmed)
    } else {
        format!("{}/v1", trimmed)
    }
}

/// 从 chat completion 响应中提取文本
fn extract_chat_completion_text(data: &serde_json::Value) -> Option<String> {
    let content = data
        .get("choices")?
        .get(0)?
        .get("message")?
        .get("content")?;

    match content {
        serde_json::Value::String(s) => Some(s.trim().to_string()),
        serde_json::Value::Array(arr) => {
            let text: String = arr
                .iter()
                .filter_map(|item| {
                    if item.get("type")?.as_str()? == "text" {
                        item.get("text")?.as_str().map(String::from)
                    } else {
                        None
                    }
                })
                .collect::<Vec<_>>()
                .join("");
            Some(text.trim().to_string())
        }
        _ => None,
    }
}

/// One OpenAI-compatible SSE line: `data:` payloads carry `choices[0].delta.content`,
/// and `[DONE]` ends the stream.
fn sse_line_step(line: &str) -> LineStep {
    let Some(payload) = line.strip_prefix("data:") else {
        return LineStep::default();
    };
    let payload = payload.trim();
    if payload.is_empty() {
        return LineStep::default();
    }
    if payload == "[DONE]" {
        return LineStep {
            delta: None,
            done: true,
            finish_reason: None,
        };
    }
    let (delta, finish_reason) = extract_stream_event(payload);
    LineStep {
        delta,
        done: false,
        finish_reason,
    }
}

/// One OpenAI-compatible stream event: visible `choices[0].delta.content` and the
/// terminal `choices[0].finish_reason`, when the event carries either.
fn extract_stream_event(payload: &str) -> (Option<String>, Option<String>) {
    let Ok(data) = serde_json::from_str::<serde_json::Value>(payload) else {
        return (None, None);
    };
    let choice = data.get("choices").and_then(|choices| choices.get(0));
    let delta = choice
        .and_then(|choice| choice.get("delta"))
        .and_then(|delta| delta.get("content"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    let finish_reason = choice
        .and_then(|choice| choice.get("finish_reason"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    (delta, finish_reason)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_INPUT: &str = "spoken transcript marker";
    const RESPONSE_MARKER: &str = "completion-payload-marker";
    const SAFE_COMPLETION_ERROR: &str =
        "sayit_error:empty_completion:AI returned no usable completion text";

    /// Stream chunks split lines and multi-byte characters at arbitrary points; only complete
    /// `data:` lines may be parsed, and the accumulated text must survive the split.
    #[test]
    fn sse_stream_assembles_text_across_chunk_boundaries() {
        let body = "data: {\"choices\":[{\"delta\":{\"content\":\"Привет, \"}}]}\n\n\
                    data: {\"choices\":[{\"delta\":{\"content\":\"мир\"}}]}\n\n\
                    data: [DONE]\n\n";
        let mut stream = super::super::line_stream::LineTextStream::new(sse_line_step);
        let mut deltas = Vec::new();
        for chunk in body.as_bytes().chunks(7) {
            stream.push(chunk, &mut |text| deltas.push(text.to_string()));
        }

        assert_eq!(stream.text, "Привет, мир");
        assert_eq!(
            deltas,
            vec!["Привет, ".to_string(), "Привет, мир".to_string()]
        );
        assert!(stream.done);
    }

    /// Heartbeats, named events and CRLF endings are not part of the completion text.
    #[test]
    fn sse_stream_ignores_heartbeats_and_handles_crlf() {
        let body = ": keep-alive\r\nevent: message\r\n\
                    data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\r\n\r\n\
                    data: [DONE]\r\n\r\n";
        let mut stream = super::super::line_stream::LineTextStream::new(sse_line_step);
        let mut emitted = 0;

        stream.push(body.as_bytes(), &mut |_| emitted += 1);

        assert_eq!(emitted, 1);
        assert_eq!(stream.text, "ok");
        assert!(stream.done);
    }

    /// A stream that ends without a trailing newline still delivers its last line through `finish`.
    #[test]
    fn sse_stream_finishes_a_trailing_line_without_a_newline() {
        let mut stream = super::super::line_stream::LineTextStream::new(sse_line_step);
        let mut emitted = Vec::new();

        stream.push(
            b"data: {\"choices\":[{\"delta\":{\"content\":\"tail\"}}]}",
            &mut |text| emitted.push(text.to_string()),
        );
        assert!(emitted.is_empty());
        stream.finish(&mut |text| emitted.push(text.to_string()));
        assert_eq!(emitted, vec!["tail".to_string()]);
        assert_eq!(stream.text, "tail");
    }

    /// One event may carry the last visible delta and the terminal finish reason together.
    #[test]
    fn extract_stream_event_reads_content_and_finish_reason_from_one_event() {
        let (delta, finish_reason) = extract_stream_event(
            r#"{"choices":[{"delta":{"content":"final"},"finish_reason":"stop"}]}"#,
        );

        assert_eq!(delta.as_deref(), Some("final"));
        assert_eq!(finish_reason.as_deref(), Some("stop"));
    }

    #[tokio::test]
    async fn streamed_polish_emits_partials_and_returns_the_final_text() {
        let sse_body = "data: {\"choices\":[{\"delta\":{\"content\":\"partial \"}}]}\n\n\
                        data: {\"choices\":[{\"delta\":{\"content\":\"translation\"}}]}\n\n\
                        data: [DONE]\n\n";
        let (api_url, server) =
            super::super::http_client::test_support::spawn_response_server_with_content_type(
                200,
                "text/event-stream",
                sse_body.to_string(),
            );
        let mut deltas = Vec::new();

        let result = polish_stream(TEST_INPUT, &polish_config(&api_url), None, None, |text| {
            deltas.push(text.to_string())
        })
        .await
        .expect("streamed completion succeeds");

        assert_eq!(result.text, "partial translation");
        assert_eq!(
            deltas,
            vec!["partial".to_string(), "partial translation".to_string()]
        );
        let request =
            String::from_utf8_lossy(&server.join().expect("loopback server completed")).to_string();
        assert!(request.contains(r#""stream":true"#));
    }

    /// A streamed `length` stop must fail instead of letting live subtitles settle cut text.
    #[tokio::test]
    async fn streamed_length_stop_is_a_safe_failure() {
        let sse_body = "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n\
                        data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}]}\n\n\
                        data: [DONE]\n\n";
        let (api_url, server) =
            super::super::http_client::test_support::spawn_response_server_with_content_type(
                200,
                "text/event-stream",
                sse_body.to_string(),
            );

        let error = polish_stream(TEST_INPUT, &polish_config(&api_url), None, None, |_| {})
            .await
            .unwrap_err();

        assert!(
            error.starts_with("sayit_error:truncated_completion:"),
            "{error}"
        );
        assert!(error.contains("truncated"), "{error}");
        server.join().expect("loopback server completed");
    }

    /// Live subtitles must never receive reasoning: while the model is inside a `<think>` block the
    /// deltas stay empty, and only the visible answer streams after the closing tag.
    #[tokio::test]
    async fn streamed_polish_hides_reasoning_from_live_deltas() {
        let sse_body = "data: {\"choices\":[{\"delta\":{\"content\":\"<think>\"}}]}\n\n\
                        data: {\"choices\":[{\"delta\":{\"content\":\"secret\"}}]}\n\n\
                        data: {\"choices\":[{\"delta\":{\"content\":\"</think>ok\"}}]}\n\n\
                        data: {\"choices\":[{\"delta\":{\"content\":\" done\"}}]}\n\n\
                        data: [DONE]\n\n";
        let (api_url, server) =
            super::super::http_client::test_support::spawn_response_server_with_content_type(
                200,
                "text/event-stream",
                sse_body.to_string(),
            );
        let mut deltas = Vec::new();

        let result = polish_stream(TEST_INPUT, &polish_config(&api_url), None, None, |text| {
            deltas.push(text.to_string())
        })
        .await
        .expect("streamed completion succeeds");

        assert_eq!(result.text, "ok done");
        assert_eq!(deltas, vec!["ok".to_string(), "ok done".to_string()]);
        server.join().expect("loopback server completed");
    }

    /// Reasoning cut off before its closing tag (token limit or a dropped connection) must not be
    /// treated as a usable completion.
    #[tokio::test]
    async fn unclosed_reasoning_completion_is_a_safe_failure() {
        let response_body = format!(
            r#"{{"choices":[{{"message":{{"content":"<think>{}"}}}}]}}"#,
            RESPONSE_MARKER
        );
        let error = polish_response(&response_body, TEST_INPUT)
            .await
            .unwrap_err();

        assert_safe_completion_error(&error);
    }

    #[tokio::test]
    async fn streamed_polish_falls_back_when_the_provider_ignores_stream() {
        let response_body = format!(
            r#"{{"choices":[{{"message":{{"content":"{}"}}}}]}}"#,
            RESPONSE_MARKER
        );
        let (api_url, server) =
            super::super::http_client::test_support::spawn_response_server(200, response_body);
        let mut delta_count = 0;

        let result = polish_stream(TEST_INPUT, &polish_config(&api_url), None, None, |_| {
            delta_count += 1
        })
        .await
        .expect("a usable completion succeeds without streaming");

        assert_eq!(result.text, RESPONSE_MARKER);
        assert_eq!(delta_count, 0);
        server.join().expect("loopback server completed");
    }

    /// A gateway that ignores `stream` answers with one plain JSON body; the fallback must use
    /// the same truncation rules: a provider-reported length stop fails, and so does a null stop
    /// that used the whole default output budget.
    #[tokio::test]
    async fn streamed_fallback_rejects_truncated_json_completions() {
        for (label, finish_reason, completion_tokens) in [
            ("length", Some("length"), None),
            ("null at cap", None, Some(POLISH_MAX_TOKENS)),
        ] {
            let mut response = serde_json::json!({
                "choices": [{
                    "message": { "content": RESPONSE_MARKER },
                    "finish_reason": finish_reason
                        .map_or(serde_json::Value::Null, |reason| serde_json::json!(reason)),
                }],
            });
            if let Some(tokens) = completion_tokens {
                response["usage"] = serde_json::json!({ "completion_tokens": tokens });
            }
            let (api_url, server) = super::super::http_client::test_support::spawn_response_server(
                200,
                response.to_string(),
            );

            let error = polish_stream(TEST_INPUT, &polish_config(&api_url), None, None, |_| {})
                .await
                .unwrap_err();

            assert!(
                error.starts_with("sayit_error:truncated_completion:"),
                "{label}: {error}"
            );
            assert!(!error.contains(RESPONSE_MARKER), "{label}: {error}");
            server.join().expect("loopback server completed");
        }
    }

    /// MiMo AI sends its key in a custom `api-key` header in addition to Bearer, so reqwest
    /// would forward it to a redirect target. The MiMo profile must use the no-redirect client:
    /// the 307 surfaces as an HTTP error and the redirect target receives nothing.
    #[tokio::test]
    async fn mimo_polish_does_not_follow_a_cross_origin_redirect() {
        let (api_url, source, destination) =
            super::super::http_client::test_support::spawn_redirect_fixture();
        let mut config = polish_config(&api_url);
        config.provider = "mimo".to_string();
        config.api_key = "mimo-api-key-marker".to_string();

        let error = polish(TEST_INPUT, &config, None, None).await.unwrap_err();
        let source_request = source.join().unwrap();
        let destination_request = destination.join().unwrap();

        assert!(
            destination_request.is_none(),
            "redirect received request: {:?}",
            destination_request
        );
        assert!(error.contains("307"), "{error}");
        let source_request = String::from_utf8_lossy(&source_request).to_ascii_lowercase();
        let expected_api_key_header = format!("api-key: {}", config.api_key).to_ascii_lowercase();
        assert!(source_request.contains(&expected_api_key_header));
        assert!(source_request.contains(TEST_INPUT));
    }

    /// A non-MiMo OpenAI-compatible profile has no custom credential header, and its user base
    /// URL may legitimately redirect; it must keep the redirect-following client.
    #[tokio::test]
    async fn non_mimo_polish_still_follows_a_legitimate_redirect() {
        let (api_url, source, destination) =
            super::super::http_client::test_support::spawn_redirect_fixture();

        let _ = polish(TEST_INPUT, &polish_config(&api_url), None, None).await;
        let _ = source.join().unwrap();
        let destination_request = destination.join().unwrap();

        assert!(
            destination_request.is_some(),
            "a non-MiMo profile no longer follows redirects"
        );
    }

    /// Model discovery sends the same MiMo `api-key` header as cleanup, so the MiMo profile
    /// must use the no-redirect client here too.
    #[tokio::test]
    async fn mimo_model_listing_does_not_follow_a_cross_origin_redirect() {
        let (api_url, source, destination) =
            super::super::http_client::test_support::spawn_redirect_fixture();
        let mut config = polish_config(&api_url);
        config.provider = "mimo".to_string();
        config.api_key = "mimo-api-key-marker".to_string();

        let error = list_models(&config).await.unwrap_err();
        let source_request = source.join().unwrap();
        let destination_request = destination.join().unwrap();

        assert!(
            destination_request.is_none(),
            "redirect received request: {:?}",
            destination_request
        );
        assert!(error.contains("307"), "{error}");
        let source_request = String::from_utf8_lossy(&source_request).to_ascii_lowercase();
        let expected_api_key_header = format!("api-key: {}", config.api_key).to_ascii_lowercase();
        assert!(source_request.contains(&expected_api_key_header));
    }

    fn polish_config(api_url: &str) -> AiProviderConfig {
        AiProviderConfig {
            provider: "openai_compat".to_string(),
            api_url: api_url.to_string(),
            api_key: String::new(),
            model: "fixture-model".to_string(),
            extra: serde_json::Value::Null,
        }
    }

    fn tuning_config(api_url: &str, provider: &str) -> AiProviderConfig {
        AiProviderConfig {
            provider: provider.to_string(),
            api_url: api_url.to_string(),
            api_key: String::new(),
            model: "fixture-model".to_string(),
            extra: serde_json::json!({ "service_tier": "fast", "reasoning_effort": "low" }),
        }
    }

    /// Tuning fields may reach the wire only through providers whose endpoints accept them:
    /// openai gets both knobs, every other supported preset gets reasoning effort only
    /// (none of them exposes service tiers), and providers without a verified field get
    /// neither. DeepSeek and Qwen also enable their provider-native thinking flag when a
    /// level is selected; the generic compatible preset is opt-in.
    #[tokio::test]
    async fn polish_sends_tuning_only_for_the_providers_that_accept_it() {
        let response_body = format!(
            r#"{{"choices":[{{"message":{{"content":"{}"}}}}]}}"#,
            RESPONSE_MARKER
        );
        for (provider, expect_reasoning, expect_tier) in [
            ("openai", true, true),
            ("opencode_go", true, false),
            ("openai_compat", true, false),
            ("openrouter", true, false),
            ("groq", true, false),
            ("deepseek", true, false),
            ("qwen", true, false),
            ("doubao", false, false),
        ] {
            let (api_url, server) = super::super::http_client::test_support::spawn_response_server(
                200,
                response_body.clone(),
            );
            let result = polish(TEST_INPUT, &tuning_config(&api_url, provider), None, None)
                .await
                .expect("a usable completion succeeds");
            assert_eq!(result.text, RESPONSE_MARKER);

            let request =
                String::from_utf8_lossy(&server.join().expect("loopback server completed"))
                    .to_string();
            assert_eq!(
                request.contains(r#""reasoning_effort":"low""#),
                expect_reasoning,
                "{provider} reasoning effort mismatch: {request}"
            );
            assert_eq!(
                request.contains(r#""service_tier":"fast""#),
                expect_tier,
                "{provider} service tier mismatch: {request}"
            );
            if provider == "deepseek" {
                assert!(
                    request.contains(r#""thinking":{"type":"enabled"}"#),
                    "deepseek thinking was not enabled: {request}"
                );
            } else if provider == "qwen" {
                assert!(
                    request.contains(r#""enable_thinking":true"#),
                    "qwen thinking was not enabled: {request}"
                );
            }
        }
    }

    /// `none` disables reasoning on DeepSeek and Qwen through their own native thinking
    /// toggles instead of sending a flat effort literal; OpenAI-style providers receive the
    /// documented `none` value.
    #[tokio::test]
    async fn reasoning_none_uses_the_provider_native_off_switch() {
        let response_body = format!(
            r#"{{"choices":[{{"message":{{"content":"{}"}}}}]}}"#,
            RESPONSE_MARKER
        );
        for (provider, expect_effort) in [
            ("deepseek", false),
            ("qwen", false),
            ("openai", true),
            ("openai_compat", true),
            ("openrouter", true),
        ] {
            let (api_url, server) = super::super::http_client::test_support::spawn_response_server(
                200,
                response_body.clone(),
            );
            let mut config = tuning_config(&api_url, provider);
            config.extra = serde_json::json!({ "reasoning_effort": "none" });
            let result = polish(TEST_INPUT, &config, None, None)
                .await
                .expect("a usable completion succeeds");
            assert_eq!(result.text, RESPONSE_MARKER);

            let request =
                String::from_utf8_lossy(&server.join().expect("loopback server completed"))
                    .to_string();
            assert_eq!(
                request.contains(r#""reasoning_effort":"none""#),
                expect_effort,
                "{provider} reasoning effort mismatch: {request}"
            );
            if provider == "deepseek" {
                assert!(
                    request.contains(r#""thinking":{"type":"disabled"}"#),
                    "deepseek thinking was not disabled: {request}"
                );
            } else if provider == "qwen" {
                assert!(
                    request.contains(r#""enable_thinking":false"#),
                    "qwen thinking was not disabled: {request}"
                );
            }
        }
    }

    /// Without a selected level every reasoning-capable provider gets the shared 8192 cleanup
    /// budget. DeepSeek and Qwen disable their native thinking toggle; the other providers
    /// receive no thinking field at all.
    #[tokio::test]
    async fn no_reasoning_level_uses_the_shared_budget_and_disables_thinking() {
        let response_body = format!(
            r#"{{"choices":[{{"message":{{"content":"{}"}}}}]}}"#,
            RESPONSE_MARKER
        );
        for provider in [
            "openai",
            "opencode_go",
            "openai_compat",
            "openrouter",
            "groq",
            "deepseek",
            "qwen",
        ] {
            let (api_url, server) = super::super::http_client::test_support::spawn_response_server(
                200,
                response_body.clone(),
            );
            let mut config = polish_config(&api_url);
            config.provider = provider.to_string();

            let result = polish(TEST_INPUT, &config, None, None)
                .await
                .expect("a usable completion succeeds");
            assert_eq!(result.text, RESPONSE_MARKER);

            let request =
                String::from_utf8_lossy(&server.join().expect("loopback server completed"))
                    .to_string();
            assert!(
                request.contains(r#""max_tokens":8192"#),
                "{provider} cleanup budget mismatch: {request}"
            );
            assert!(
                !request.contains(r#""reasoning_effort""#),
                "{provider} sent reasoning effort without a selected level: {request}"
            );
            match provider {
                "deepseek" => assert!(
                    request.contains(r#""thinking":{"type":"disabled"}"#),
                    "deepseek thinking was not disabled: {request}"
                ),
                "qwen" => assert!(
                    request.contains(r#""enable_thinking":false"#),
                    "qwen thinking was not disabled: {request}"
                ),
                _ => {
                    assert!(
                        !request.contains(r#""thinking":"#),
                        "{provider} received an unexpected thinking field: {request}"
                    );
                    assert!(
                        !request.contains(r#""enable_thinking":"#),
                        "{provider} received an unexpected thinking toggle: {request}"
                    );
                }
            }
        }
    }

    /// A selected level uses the same shared cleanup budget as an unset level; the level no
    /// longer changes the cap.
    #[tokio::test]
    async fn selected_reasoning_level_uses_the_shared_budget() {
        let response_body = format!(
            r#"{{"choices":[{{"message":{{"content":"{}"}}}}]}}"#,
            RESPONSE_MARKER
        );
        let (api_url, server) =
            super::super::http_client::test_support::spawn_response_server(200, response_body);

        let result = polish(TEST_INPUT, &tuning_config(&api_url, "openai"), None, None)
            .await
            .expect("a usable completion succeeds");
        assert_eq!(result.text, RESPONSE_MARKER);

        let request =
            String::from_utf8_lossy(&server.join().expect("loopback server completed")).to_string();
        assert!(
            request.contains(r#""max_tokens":8192"#),
            "reasoning budget missing: {request}"
        );
    }

    /// The generic OpenAI-compatible preset is opt-in: no value sends no field, and a chosen
    /// level is sent.
    #[tokio::test]
    async fn generic_openai_compat_reasoning_effort_is_opt_in() {
        let response_body = format!(
            r#"{{"choices":[{{"message":{{"content":"{}"}}}}]}}"#,
            RESPONSE_MARKER
        );
        for (label, extra, expect_field) in [
            ("unset", serde_json::Value::Null, false),
            (
                "selected",
                serde_json::json!({ "reasoning_effort": "low" }),
                true,
            ),
        ] {
            let (api_url, server) = super::super::http_client::test_support::spawn_response_server(
                200,
                response_body.clone(),
            );
            let mut config = polish_config(&api_url);
            config.extra = extra;

            polish(TEST_INPUT, &config, None, None)
                .await
                .expect("a usable completion succeeds");

            let request =
                String::from_utf8_lossy(&server.join().expect("loopback server completed"))
                    .to_string();
            assert_eq!(
                request.contains(r#""reasoning_effort":"low""#),
                expect_field,
                "{label} reasoning effort mismatch: {request}"
            );
        }
    }

    /// The connection test must exercise the same body the polish request sends.
    #[tokio::test]
    async fn connection_test_mirrors_openai_tuning_for_the_openai_provider() {
        let (api_url, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            r#"{"choices":[{"message":{"content":"OK"}}]}"#.to_string(),
        );

        let result = test_connection(&tuning_config(&api_url, "openai")).await;
        assert!(result.ok, "connection test failed: {}", result.message);

        let request =
            String::from_utf8_lossy(&server.join().expect("loopback server completed")).to_string();
        assert!(
            request.contains(r#""service_tier":"fast""#),
            "service tier missing: {request}"
        );
        assert!(
            request.contains(r#""reasoning_effort":"low""#),
            "reasoning effort missing: {request}"
        );
    }

    /// A probe without a selected level sends the shared 8192-token budget and no reasoning
    /// effort, so the provider default applies.
    #[tokio::test]
    async fn connection_test_without_reasoning_uses_the_probe_budget() {
        let (api_url, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            r#"{"choices":[{"message":{"content":"OK"},"finish_reason":"stop"}]}"#.to_string(),
        );

        let result = test_connection(&polish_config(&api_url)).await;
        assert!(result.ok, "connection test failed: {}", result.message);

        let request =
            String::from_utf8_lossy(&server.join().expect("loopback server completed")).to_string();
        assert!(
            request.contains(r#""max_tokens":8192"#),
            "probe budget missing: {request}"
        );
        assert!(
            !request.contains(r#""reasoning_effort""#),
            "probe sent reasoning effort without a selected level: {request}"
        );
    }

    /// An empty visible reply is not a successful connection test.
    #[tokio::test]
    async fn connection_test_rejects_an_empty_visible_reply() {
        let (api_url, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            r#"{"choices":[{"message":{"content":""},"finish_reason":"stop"}]}"#.to_string(),
        );

        let result = test_connection(&polish_config(&api_url)).await;

        assert!(!result.ok);
        assert!(
            result.message.starts_with("sayit_error:empty_completion:"),
            "{}",
            result.message
        );
        assert!(
            result.message.contains("returned no visible answer"),
            "{}",
            result.message
        );
        server.join().expect("loopback server completed");
    }

    /// A successful status with a body that is not JSON is a failed connection test, not an
    /// empty completion.
    #[tokio::test]
    async fn connection_test_rejects_a_reply_that_is_not_json() {
        let (api_url, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            "not json".to_string(),
        );

        let result = test_connection(&polish_config(&api_url)).await;
        server.join().expect("loopback server completed");

        assert!(!result.ok);
        assert_eq!(
            crate::error_protocol::decode(&result.message).map(|(code, _)| code),
            Some("connect_failed"),
            "{}",
            result.message
        );
        assert!(
            result.message.contains("not valid JSON"),
            "{}",
            result.message
        );
    }

    /// A reported length stop is a probe failure even when the body contains text, and a
    /// selected level does not change the shared probe budget.
    #[tokio::test]
    async fn connection_test_with_reasoning_rejects_a_length_stop() {
        let response_body = format!(
            r#"{{"choices":[{{"message":{{"content":"{}"}},"finish_reason":"length"}}]}}"#,
            RESPONSE_MARKER
        );
        let (api_url, server) =
            super::super::http_client::test_support::spawn_response_server(200, response_body);

        let mut config = polish_config(&api_url);
        config.extra = serde_json::json!({ "reasoning_effort": "low" });
        let result = test_connection(&config).await;

        assert!(!result.ok);
        assert!(
            result
                .message
                .starts_with("sayit_error:truncated_completion:"),
            "{}",
            result.message
        );
        assert!(
            result.message.contains("cut off by the output token limit"),
            "{}",
            result.message
        );

        let request =
            String::from_utf8_lossy(&server.join().expect("loopback server completed")).to_string();
        assert!(
            request.contains(r#""max_tokens":8192"#),
            "probe budget missing: {request}"
        );
        assert!(
            request.contains(r#""reasoning_effort":"low""#),
            "selected reasoning effort was not sent: {request}"
        );
    }

    fn accept_within(
        listener: &std::net::TcpListener,
        timeout: std::time::Duration,
    ) -> Option<std::net::TcpStream> {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            match listener.accept() {
                Ok((stream, _)) => return Some(stream),
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    if std::time::Instant::now() >= deadline {
                        return None;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                Err(_) => return None,
            }
        }
    }

    /// Scripted loopback server for the token-cap fallback. It answers requests in order and
    /// keeps every request it saw. When the client stops early (the expected no-retry case),
    /// the remaining script is dropped and the collected requests are returned.
    fn spawn_scripted_chat_server(
        responses: Vec<(u16, String)>,
    ) -> (String, std::thread::JoinHandle<Vec<String>>) {
        use std::io::Write;
        use std::net::TcpListener;
        use std::time::Duration;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for (status, body) in responses {
                let Some(mut stream) = accept_within(&listener, Duration::from_secs(10)) else {
                    break;
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_write_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let request = super::super::http_client::test_support::read_request(&mut stream)
                    .expect("scripted server reads a request");
                requests.push(String::from_utf8_lossy(&request).to_string());
                let response = format!(
                    "HTTP/1.1 {} Scripted Response\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    body.len(),
                    body
                );
                stream
                    .write_all(response.as_bytes())
                    .expect("scripted server writes a response");
            }
            requests
        });
        (format!("http://{}/response", address), handle)
    }

    fn success_body() -> String {
        format!(
            r#"{{"choices":[{{"message":{{"content":"{}"}},"finish_reason":"stop"}}]}}"#,
            RESPONSE_MARKER
        )
    }

    fn assert_request_cap(request: &str, cap: u64) {
        assert!(
            request.contains(&format!(r#""max_tokens":{cap}"#)),
            "expected max_tokens {cap}: {request}"
        );
    }

    const TOKEN_SIZE_ERROR: &str = r#"{"error":{"message":"max_tokens must be less than or equal to 4096","type":"invalid_request_error","param":"max_tokens","code":"invalid_value"}}"#;

    /// A cleanup request lowers the output budget step by step (8192 -> 4096 -> 1024) only
    /// when the provider explicitly rejects the cap as too large.
    #[tokio::test]
    async fn polish_lowers_the_token_cap_step_by_step_on_a_size_error() {
        let (api_url, server) = spawn_scripted_chat_server(vec![
            (400, TOKEN_SIZE_ERROR.to_string()),
            (400, TOKEN_SIZE_ERROR.to_string()),
            (200, success_body()),
        ]);

        let result = polish(TEST_INPUT, &polish_config(&api_url), None, None)
            .await
            .expect("the third attempt fits the provider limit");
        assert_eq!(result.text, RESPONSE_MARKER);

        let requests = server.join().expect("scripted server completed");
        assert_eq!(requests.len(), 3, "{requests:?}");
        for (request, cap) in requests.iter().zip([8192, 4096, 1024]) {
            assert_request_cap(request, cap);
        }
    }

    /// The connection probe starts at the shared 8192 ceiling and follows the same
    /// 8192 -> 4096 -> 1024 ladder as cleanup. The errors may name either token field alias.
    #[tokio::test]
    async fn connection_probe_follows_the_shared_token_cap_ladder() {
        let error = r#"{"error":{"message":"max_completion_tokens must be at most 4096","type":"invalid_request_error","param":"max_completion_tokens"}}"#;
        let (api_url, server) = spawn_scripted_chat_server(vec![
            (400, TOKEN_SIZE_ERROR.to_string()),
            (400, error.to_string()),
            (
                200,
                r#"{"choices":[{"message":{"content":"OK"},"finish_reason":"stop"}]}"#.to_string(),
            ),
        ]);

        let result = test_connection(&polish_config(&api_url)).await;
        assert!(result.ok, "connection test failed: {}", result.message);

        let requests = server.join().expect("scripted server completed");
        assert_eq!(requests.len(), 3, "{requests:?}");
        for (request, cap) in requests.iter().zip([8192, 4096, 1024]) {
            assert_request_cap(request, cap);
        }
    }

    /// The cap that succeeded is remembered per endpoint and model, so the next cleanup on the
    /// same endpoint starts there instead of repeating the rejected 8192 request.
    #[tokio::test]
    async fn accepted_token_cap_is_remembered_for_the_same_endpoint_and_model() {
        let (api_url, server) = spawn_scripted_chat_server(vec![
            (400, TOKEN_SIZE_ERROR.to_string()),
            (400, TOKEN_SIZE_ERROR.to_string()),
            (200, success_body()),
            (200, success_body()),
        ]);
        let config = polish_config(&api_url);

        polish(TEST_INPUT, &config, None, None)
            .await
            .expect("the first cleanup settles on a lower cap");
        polish(TEST_INPUT, &config, None, None)
            .await
            .expect("the second cleanup reuses the remembered cap");

        let requests = server.join().expect("scripted server completed");
        assert_eq!(requests.len(), 4, "{requests:?}");
        assert_request_cap(&requests[3], 1024);
    }

    /// The cap memo is scoped to one endpoint and model: a learned cap must not leak to
    /// another endpoint or to another model on the same endpoint.
    #[tokio::test]
    async fn accepted_token_cap_is_isolated_by_endpoint_and_model() {
        let (api_url, server) = spawn_scripted_chat_server(vec![
            (400, TOKEN_SIZE_ERROR.to_string()),
            (400, TOKEN_SIZE_ERROR.to_string()),
            (200, success_body()),
            (200, success_body()),
        ]);
        let mut config_x = polish_config(&api_url);
        config_x.model = "model-x".to_string();
        let mut config_y = polish_config(&api_url);
        config_y.model = "model-y".to_string();

        polish(TEST_INPUT, &config_x, None, None)
            .await
            .expect("model x learns the lower cap");
        polish(TEST_INPUT, &config_y, None, None)
            .await
            .expect("model y starts at the shared default cap");

        let requests = server.join().expect("scripted server completed");
        assert_eq!(requests.len(), 4, "{requests:?}");
        assert_request_cap(&requests[2], 1024);
        assert_request_cap(&requests[3], 8192);

        let (other_api_url, other_server) = spawn_scripted_chat_server(vec![(200, success_body())]);
        let mut other_x = polish_config(&other_api_url);
        other_x.model = "model-x".to_string();

        polish(TEST_INPUT, &other_x, None, None)
            .await
            .expect("another endpoint starts at the shared default cap");

        let other_requests = other_server.join().expect("scripted server completed");
        assert_eq!(other_requests.len(), 1, "{other_requests:?}");
        assert_request_cap(&other_requests[0], 8192);
    }

    fn truncated_json_body(completion_tokens: u64) -> String {
        serde_json::json!({
            "choices": [{
                "message": { "content": RESPONSE_MARKER },
                "finish_reason": null,
            }],
            "usage": { "completion_tokens": completion_tokens },
        })
        .to_string()
    }

    /// After a fallback the truncation check must use the cap this request actually sent, not
    /// the original 8192: a null stop that used the 4096 fallback cap is truncated.
    #[tokio::test]
    async fn fallback_truncation_uses_the_intermediate_fallback_cap() {
        let (api_url, server) = spawn_scripted_chat_server(vec![
            (400, TOKEN_SIZE_ERROR.to_string()),
            (200, truncated_json_body(4096)),
        ]);

        let error = polish(TEST_INPUT, &polish_config(&api_url), None, None)
            .await
            .unwrap_err();

        assert!(
            error.starts_with("sayit_error:truncated_completion:"),
            "{error}"
        );
        let requests = server.join().expect("scripted server completed");
        assert_eq!(requests.len(), 2, "{requests:?}");
        assert_request_cap(&requests[0], 8192);
        assert_request_cap(&requests[1], 4096);
    }

    /// The same check at the end of the ladder: the final request sends 1024 and a null stop
    /// that used all 1024 tokens is truncated.
    #[tokio::test]
    async fn fallback_truncation_uses_the_actual_final_cap() {
        let (api_url, server) = spawn_scripted_chat_server(vec![
            (400, TOKEN_SIZE_ERROR.to_string()),
            (400, TOKEN_SIZE_ERROR.to_string()),
            (200, truncated_json_body(1024)),
        ]);

        let error = polish(TEST_INPUT, &polish_config(&api_url), None, None)
            .await
            .unwrap_err();

        assert!(
            error.starts_with("sayit_error:truncated_completion:"),
            "{error}"
        );
        let requests = server.join().expect("scripted server completed");
        assert_eq!(requests.len(), 3, "{requests:?}");
        for (request, cap) in requests.iter().zip([8192, 4096, 1024]) {
            assert_request_cap(request, cap);
        }
    }

    /// The streamed caller accepts a plain JSON reply when the provider ignores `stream`; its
    /// truncation check must also use the cap that the fallback settled on.
    #[tokio::test]
    async fn streamed_json_fallback_truncation_uses_the_actual_fallback_cap() {
        let (api_url, server) = spawn_scripted_chat_server(vec![
            (400, TOKEN_SIZE_ERROR.to_string()),
            (400, TOKEN_SIZE_ERROR.to_string()),
            (200, truncated_json_body(1024)),
        ]);

        let error = polish_stream(TEST_INPUT, &polish_config(&api_url), None, None, |_| {})
            .await
            .unwrap_err();

        assert!(
            error.starts_with("sayit_error:truncated_completion:"),
            "{error}"
        );
        let requests = server.join().expect("scripted server completed");
        assert_eq!(requests.len(), 3, "{requests:?}");
        for (request, cap) in requests.iter().zip([8192, 4096, 1024]) {
            assert_request_cap(request, cap);
        }
    }

    /// A failed streamed request reports the provider status and the body excerpt, using the
    /// same mapping as the non-streamed cleanup.
    #[tokio::test]
    async fn streamed_polish_reports_the_provider_error_body() {
        let error_body = r#"{"error":{"message":"stream-body-marker"}}"#;
        let (api_url, server) = spawn_scripted_chat_server(vec![(400, error_body.to_string())]);

        let error = polish_stream(TEST_INPUT, &polish_config(&api_url), None, None, |_| {})
            .await
            .unwrap_err();

        assert!(error.contains("API returned error 400"), "{error}");
        assert!(error.contains("stream-body-marker"), "{error}");
        let requests = server.join().expect("scripted server completed");
        assert_eq!(requests.len(), 1, "{requests:?}");
    }

    /// Auth failures, missing models, rate limits, and unrelated 400s must not spend an extra
    /// request on the fallback; a "parameter not supported" error is not a size error either.
    #[tokio::test]
    async fn auth_missing_model_and_unrelated_errors_are_not_retried() {
        for (label, status, error_body) in [
            ("401", 401, r#"{"error":{"message":"Invalid API key"}}"#),
            ("403", 403, r#"{"error":{"message":"Access denied"}}"#),
            (
                "404",
                404,
                r#"{"error":{"message":"The model does not exist"}}"#,
            ),
            ("429", 429, r#"{"error":{"message":"Rate limit reached"}}"#),
            (
                "429 with a size-like body",
                429,
                r#"{"error":{"message":"max_tokens must be less than or equal to 4096"}}"#,
            ),
            (
                "401 with a size-like body",
                401,
                r#"{"error":{"message":"max_tokens must be less than or equal to 4096"}}"#,
            ),
            (
                "unrelated 400",
                400,
                r#"{"error":{"message":"Unsupported value: 'temperature'","param":"temperature"}}"#,
            ),
            (
                "unsupported token parameter",
                400,
                r#"{"error":{"message":"max_tokens is not supported with this model","param":"max_tokens"}}"#,
            ),
        ] {
            let (api_url, server) =
                spawn_scripted_chat_server(vec![(status, error_body.to_string())]);

            let error = polish(TEST_INPUT, &polish_config(&api_url), None, None)
                .await
                .unwrap_err();
            // A wrongly retried request cannot reach the scripted response and surfaces as a
            // transport failure instead of the provider status, so this also catches retries.
            assert!(
                error.contains(&format!("API returned error {status}")),
                "{label}: {error}"
            );

            let requests = server.join().expect("scripted server completed");
            assert_eq!(
                requests.len(),
                1,
                "{label}: an unexpected extra request was sent: {requests:?}"
            );
        }
    }

    /// The token-size detector is strict: the field must be named together with a size or
    /// value complaint.
    #[test]
    fn token_size_error_detection_requires_a_named_field_and_a_size_complaint() {
        for body in [
            r#"{"error":{"message":"max_tokens must be less than or equal to 4096"}}"#,
            r#"{"error":{"message":"Invalid value for max_completion_tokens: maximum is 8192"}}"#,
            r#"{"error":{"message":"max_tokens exceeds the model limit"}}"#,
            r#"{"error":{"message":"max_completion_tokens must be at most 1024"}}"#,
            "The parameter `max_tokens` specified in the request is not valid: expected a value between 1 and 4096, but got 8192",
            "Range of max_tokens should be [1, 4096]",
            "max_tokens must be <= 4096",
        ] {
            assert!(is_max_token_size_error(body), "{body}");
        }
        for body in [
            r#"{"error":{"message":"Invalid API key"}}"#,
            r#"{"error":{"message":"The model does not exist"}}"#,
            r#"{"error":{"message":"Unsupported value: 'temperature'","param":"temperature"}}"#,
            r#"{"error":{"message":"max_tokens is not supported with this model","param":"max_tokens"}}"#,
        ] {
            assert!(!is_max_token_size_error(body), "{body}");
        }
    }

    /// The fallback rewrites whichever token-budget alias the body already carries and never
    /// leaves both aliases in one request.
    #[test]
    fn token_cap_rewrite_keeps_exactly_one_token_field() {
        let completion_alias = serde_json::json!({
            "max_completion_tokens": 8192,
            "messages": [],
        });
        let rewritten = with_token_cap(&completion_alias, 1024);
        assert_eq!(rewritten["max_completion_tokens"], serde_json::json!(1024));
        assert!(rewritten.get("max_tokens").is_none());

        let both_aliases = serde_json::json!({
            "max_tokens": 8192,
            "max_completion_tokens": 8192,
        });
        let rewritten = with_token_cap(&both_aliases, 4096);
        assert_eq!(rewritten["max_tokens"], serde_json::json!(4096));
        assert!(rewritten.get("max_completion_tokens").is_none());
    }

    /// `elapsed_ms` must be measured after the response body is read, not after the headers:
    /// a delayed body is part of the connection latency the user sees.
    #[tokio::test]
    async fn connection_probe_elapsed_includes_reading_the_response_body() {
        let (api_url, server) =
            super::super::http_client::test_support::spawn_response_server_with_delayed_body(
                std::time::Duration::from_millis(300),
                200,
                r#"{"choices":[{"message":{"content":"OK"},"finish_reason":"stop"}]}"#.to_string(),
            );

        let result = test_connection(&polish_config(&api_url)).await;

        assert!(result.ok, "connection test failed: {}", result.message);
        assert!(
            result.elapsed_ms >= 250,
            "elapsed_ms={} did not include the delayed body",
            result.elapsed_ms
        );
        server.join().expect("loopback server completed");
    }

    async fn polish_response(response_body: &str, text: &str) -> Result<AiResult, String> {
        let (api_url, server) = super::super::http_client::test_support::spawn_response_server(
            200,
            response_body.to_string(),
        );
        let result = polish(text, &polish_config(&api_url), None, None).await;
        let request = server.join().expect("loopback response server completed");
        assert!(String::from_utf8_lossy(&request).starts_with("POST "));
        result
    }

    fn assert_safe_completion_error(error: &str) {
        assert_eq!(error, SAFE_COMPLETION_ERROR);
        assert!(!error.contains(TEST_INPUT));
        assert!(!error.contains(RESPONSE_MARKER));
    }

    #[tokio::test]
    async fn missing_completion_is_a_safe_failure() {
        let error = polish_response(
            &format!(
                r#"{{"choices":[{{"message":{{"role":"assistant"}}}}],"marker":"{}"}}"#,
                RESPONSE_MARKER
            ),
            TEST_INPUT,
        )
        .await
        .unwrap_err();

        assert_safe_completion_error(&error);
    }

    /// A length stop, or a response that used the whole output budget without a clean
    /// stop, must not be inserted as cleaned text. Some gateways leave `finish_reason`
    /// null on a length stop, so the usage cap is the second signal.
    #[tokio::test]
    async fn truncated_completions_are_safe_failures() {
        for (label, finish_reason, completion_tokens) in [
            ("length", serde_json::json!("length"), 512),
            ("null at cap", serde_json::json!(null), POLISH_MAX_TOKENS),
        ] {
            let response_body = serde_json::json!({
                "choices": [{
                    "message": { "content": RESPONSE_MARKER },
                    "finish_reason": finish_reason,
                }],
                "usage": { "completion_tokens": completion_tokens },
            })
            .to_string();

            let error = polish_response(&response_body, TEST_INPUT)
                .await
                .unwrap_err();
            assert!(
                error.starts_with("sayit_error:truncated_completion:"),
                "{label}: {error}"
            );
            assert!(error.contains("truncated"), "{label}: {error}");
        }
    }

    /// Reaching the cap with an explicit clean stop is still a complete response; only a
    /// missing or non-clean stop at the cap signals truncation.
    #[tokio::test]
    async fn clean_stop_at_the_cap_is_not_truncation() {
        let response_body = serde_json::json!({
            "choices": [{
                "message": { "content": RESPONSE_MARKER },
                "finish_reason": "stop",
            }],
            "usage": { "completion_tokens": POLISH_MAX_TOKENS },
        })
        .to_string();

        let result = polish_response(&response_body, TEST_INPUT)
            .await
            .expect("a clean stop at the cap is complete");

        assert_eq!(result.text, RESPONSE_MARKER);
    }

    #[tokio::test]
    async fn empty_and_whitespace_completions_are_safe_failures() {
        let mut unexpected_successes = Vec::new();
        for (label, content) in [("empty", ""), ("whitespace", " \t\n")] {
            let response_body = serde_json::json!({
                "choices": [{ "message": { "content": content } }],
                "marker": RESPONSE_MARKER,
            })
            .to_string();
            match polish_response(&response_body, TEST_INPUT).await {
                Err(error) => assert_safe_completion_error(&error),
                Ok(result) => unexpected_successes.push(format!("{label}: {:?}", result.text)),
            }
        }

        assert!(
            unexpected_successes.is_empty(),
            "empty completions were treated as successful: {unexpected_successes:?}"
        );
    }

    #[tokio::test]
    async fn reasoning_only_completion_is_a_safe_failure() {
        let response_body = format!(
            r#"{{"choices":[{{"message":{{"content":"<think>{}</think>"}}}}]}}"#,
            RESPONSE_MARKER
        );
        let error = polish_response(&response_body, TEST_INPUT)
            .await
            .unwrap_err();

        assert_safe_completion_error(&error);
    }

    #[tokio::test]
    async fn nonempty_completion_equal_to_input_succeeds() {
        let response_body = format!(
            r#"{{"choices":[{{"message":{{"content":"{}"}}}}]}}"#,
            TEST_INPUT
        );
        let result = polish_response(&response_body, TEST_INPUT)
            .await
            .expect("a usable completion equal to the input is still success");

        assert_eq!(result.text, TEST_INPUT);
    }

    fn model_ids(models: &[RemoteModelInfo]) -> Vec<&str> {
        models.iter().map(|model| model.id.as_str()).collect()
    }

    fn assert_price(actual: Option<f64>, expected: f64) {
        let actual = actual.expect("price must be parsed");
        assert!(
            (actual - expected).abs() < 1e-9,
            "expected {expected}, got {actual}"
        );
    }

    /// A standard response returns every data[].id value in server order.
    #[test]
    fn extracts_models_from_openai_list_response() {
        let data: serde_json::Value = serde_json::json!({
            "object": "list",
            "data": [
                { "id": "gpt-4o-mini", "object": "model", "created": 1700000000 },
                { "id": "gpt-4o", "object": "model", "created": 1700000001 }
            ]
        });
        assert_eq!(
            model_ids(&extract_models(&data)),
            vec!["gpt-4o-mini", "gpt-4o"]
        );
    }

    /// A missing data array (for example, an HTML gateway page, an error body,
    /// or a non-OpenAI-compatible endpoint) returns an empty catalog.
    #[test]
    fn missing_data_yields_empty_list() {
        let data: serde_json::Value = serde_json::json!({ "error": { "message": "not found" } });
        assert!(extract_models(&data).is_empty());
    }

    /// Non-string and empty IDs in data are discarded.
    #[test]
    fn skips_non_string_or_empty_ids() {
        let data: serde_json::Value = serde_json::json!({
            "data": [
                { "id": "ok-model" },
                { "id": 42 },
                { "id": "" },
                { "id": "  " },
                { "name": "no-id-field" }
            ]
        });
        assert_eq!(model_ids(&extract_models(&data)), vec!["ok-model"]);
    }

    /// OpenRouter reports prices as per-token decimal strings; the IPC contract
    /// exposes USD per million tokens.
    #[test]
    fn extracts_openrouter_names_and_scales_string_prices_per_million() {
        let data = serde_json::json!({
            "data": [{
                "id": "deepseek/deepseek-v4.1-flash",
                "name": "DeepSeek: DeepSeek V4.1 Flash",
                "pricing": { "prompt": "0.00000015", "completion": "0.0000006" }
            }]
        });
        let models = extract_models(&data);

        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "deepseek/deepseek-v4.1-flash");
        assert_eq!(
            models[0].name.as_deref(),
            Some("DeepSeek: DeepSeek V4.1 Flash")
        );
        assert_price(models[0].input_price_per_million, 0.15);
        assert_price(models[0].output_price_per_million, 0.6);
    }

    /// Some compatible gateways send JSON numbers instead of decimal strings.
    #[test]
    fn accepts_numeric_prices() {
        let data = serde_json::json!({
            "data": [{
                "id": "numeric-model",
                "pricing": { "prompt": 0.000003, "completion": 0.000015 }
            }]
        });
        let models = extract_models(&data);

        assert_eq!(models.len(), 1);
        assert_eq!(models[0].name, None);
        assert_price(models[0].input_price_per_million, 3.0);
        assert_price(models[0].output_price_per_million, 15.0);
    }

    /// Dynamic routers report "-1"; other unusable values are reported as text.
    /// Each malformed field becomes None, but the model stays in the catalog.
    #[test]
    fn malformed_prices_become_none_without_dropping_the_model() {
        let data = serde_json::json!({
            "data": [
                { "id": "dynamic", "pricing": { "prompt": "-1", "completion": "NaN" } },
                { "id": "infinite", "pricing": { "prompt": "inf", "completion": "junk" } },
                { "id": "wrong-types", "pricing": { "prompt": true, "completion": { "value": 1 } } }
            ]
        });
        let models = extract_models(&data);

        assert_eq!(
            model_ids(&models),
            vec!["dynamic", "infinite", "wrong-types"]
        );
        for model in &models {
            assert_eq!(model.input_price_per_million, None, "{}", model.id);
            assert_eq!(model.output_price_per_million, None, "{}", model.id);
        }
    }

    /// Missing metadata is not an error: both fields simply stay absent.
    #[test]
    fn missing_name_and_pricing_become_none_fields() {
        let data = serde_json::json!({ "data": [{ "id": "plain-model" }] });
        let models = extract_models(&data);

        assert_eq!(models.len(), 1);
        assert_eq!(models[0].name, None);
        assert_eq!(models[0].input_price_per_million, None);
        assert_eq!(models[0].output_price_per_million, None);
    }

    /// IDs are trimmed, and an id that is only whitespace is dropped.
    #[test]
    fn trims_ids_and_drops_whitespace_only_entries() {
        let data = serde_json::json!({
            "data": [{ "id": "  spaced-model  " }, { "id": "   " }]
        });

        assert_eq!(model_ids(&extract_models(&data)), vec!["spaced-model"]);
    }

    /// The frontend reads these exact snake_case field names, and absent metadata
    /// must be omitted rather than serialized as null.
    #[test]
    fn remote_model_info_serialization_keeps_contract_field_names_and_omits_none() {
        let data = serde_json::json!({
            "data": [{
                "id": "priced-model",
                "name": "Priced Model",
                "pricing": { "prompt": 0.000001, "completion": 0.000002 }
            }, { "id": "plain-model" }]
        });
        let json = serde_json::to_value(extract_models(&data)).unwrap();

        let priced = json[0].as_object().unwrap();
        assert_eq!(
            priced.get("id").and_then(|value| value.as_str()),
            Some("priced-model")
        );
        assert_eq!(
            priced.get("name").and_then(|value| value.as_str()),
            Some("Priced Model")
        );
        assert!(priced.contains_key("input_price_per_million"));
        assert!(priced.contains_key("output_price_per_million"));
        assert_eq!(priced.len(), 4);
        assert_eq!(json[1], serde_json::json!({ "id": "plain-model" }));
    }

    #[test]
    fn preserves_a_complete_chat_endpoint() {
        let endpoint = " https://opencode.ai/zen/v1/chat/completions ";
        assert_eq!(chat_completion_url(endpoint), endpoint.trim());
    }

    #[test]
    fn derives_models_url_from_a_complete_chat_endpoint() {
        assert_eq!(
            models_url("https://opencode.ai/zen/v1/chat/completions"),
            "https://opencode.ai/zen/v1/models"
        );
        assert_eq!(
            models_url("https://opencode.ai/zen/v1/chat/completions/"),
            "https://opencode.ai/zen/v1/models"
        );
        assert_eq!(
            models_url("https://opencode.ai/zen/v1/chat/completions?region=global"),
            "https://opencode.ai/zen/v1/models?region=global"
        );
    }

    #[test]
    fn retains_legacy_base_url_support() {
        assert_eq!(
            chat_completion_url("https://api.openai.com"),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            models_url("https://api.openai.com"),
            "https://api.openai.com/v1/models"
        );
    }

    #[test]
    fn detects_opencode_hosts() {
        assert!(is_opencode_host(
            "https://opencode.ai/zen/go/v1/chat/completions"
        ));
        assert!(is_opencode_host("https://api.opencode.ai/v1"));
        assert!(is_opencode_host("https://OPENCODE.AI/zen/v1"));
        assert!(!is_opencode_host("https://opencode.ai.evil.com/v1"));
        assert!(!is_opencode_host("https://api.openai.com"));
        assert!(!is_opencode_host("https://example.com/opencode.ai"));
        assert!(!is_opencode_host("not a url"));
    }

    #[test]
    fn opencode_session_id_is_stable_and_opaque() {
        let first = opencode_session_id();
        let second = opencode_session_id();
        assert_eq!(first, second);
        assert!(!first.is_empty());
        assert!(first.starts_with("sayit-"));
    }

    fn opencode_header_config(provider: &str) -> AiProviderConfig {
        AiProviderConfig {
            provider: provider.to_string(),
            api_url: String::new(),
            api_key: "test-key".to_string(),
            model: "test-model".to_string(),
            extra: serde_json::Value::Null,
        }
    }

    #[test]
    fn sends_session_header_for_the_opencode_go_choice_through_a_relay() {
        let url = "https://relay.example.com/v1/chat/completions";
        let config = opencode_header_config("opencode_go");
        let request = apply_provider_headers(http(&config).unwrap().post(url), &config, url)
            .build()
            .expect("request builds");
        assert_eq!(
            request
                .headers()
                .get(OPENCODE_SESSION_HEADER)
                .and_then(|value| value.to_str().ok()),
            Some(opencode_session_id())
        );
    }

    #[test]
    fn sends_session_header_for_an_opencode_host_with_the_generic_preset() {
        let url = "https://opencode.ai/zen/go/v1/chat/completions";
        let config = opencode_header_config("openai_compat");
        let request = apply_provider_headers(http(&config).unwrap().post(url), &config, url)
            .build()
            .expect("request builds");
        assert!(request.headers().contains_key(OPENCODE_SESSION_HEADER));
    }

    #[test]
    fn omits_session_header_for_other_providers_and_hosts() {
        let url = "https://api.deepseek.com/v1/chat/completions";
        let config = opencode_header_config("deepseek");
        let request = apply_provider_headers(http(&config).unwrap().post(url), &config, url)
            .build()
            .expect("request builds");
        assert!(!request.headers().contains_key(OPENCODE_SESSION_HEADER));
    }

    #[test]
    fn derives_go_endpoints_from_the_preset_url() {
        assert_eq!(
            chat_completion_url("https://opencode.ai/zen/go/v1"),
            "https://opencode.ai/zen/go/v1/chat/completions"
        );
        assert_eq!(
            models_url("https://opencode.ai/zen/go/v1"),
            "https://opencode.ai/zen/go/v1/models"
        );
        assert_eq!(
            models_url("https://opencode.ai/zen/go/v1/chat/completions"),
            "https://opencode.ai/zen/go/v1/models"
        );
    }

    #[test]
    fn derives_openrouter_endpoints_from_the_preset_url() {
        assert_eq!(
            chat_completion_url("https://openrouter.ai/api/v1"),
            "https://openrouter.ai/api/v1/chat/completions"
        );
        assert_eq!(
            models_url("https://openrouter.ai/api/v1"),
            "https://openrouter.ai/api/v1/models"
        );
        assert_eq!(
            models_url("https://openrouter.ai/api/v1/chat/completions"),
            "https://openrouter.ai/api/v1/models"
        );
    }
}
