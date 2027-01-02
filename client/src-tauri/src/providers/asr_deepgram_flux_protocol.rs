use super::asr_deepgram_live::encode_query_value;
use super::types::AsrProviderConfig;
use std::collections::HashSet;

// Pinned to v1.5: the bare flux-general-multi alias still serves v1.0, which rejects uk and zh-CN.
const FLUX_DEFAULT_MODEL: &str = "flux-general-multi-v1.5";

pub(crate) fn build_listen_url(
    base: &str,
    model: &str,
    sample_rate: u32,
    language_hints: &[&str],
) -> String {
    let mut url = format!(
        "{}?model={}&encoding=linear16&sample_rate={}",
        base,
        encode_query_value(model),
        sample_rate
    );
    for language in language_hints
        .iter()
        .filter(|language| !language.is_empty())
    {
        url.push_str("&language_hint=");
        url.push_str(&encode_query_value(language));
    }
    url
}

pub(crate) fn resolve_model(_config: &AsrProviderConfig) -> String {
    FLUX_DEFAULT_MODEL.to_string()
}

pub(crate) fn resolve_language_hint(
    config: &AsrProviderConfig,
) -> Result<Option<&'static str>, String> {
    let Some(value) = config.extra.get("language") else {
        return Ok(None);
    };
    let Some(raw) = value.as_str() else {
        return Err("Deepgram Flux language must be a string".to_string());
    };
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "auto" => Ok(None),
        "ru" => Ok(Some("ru")),
        "uk" => Ok(Some("uk")),
        "en" => Ok(Some("en")),
        "de" => Ok(Some("de")),
        "zh-cn" => Ok(Some("zh-CN")),
        other => Err(format!(
            "Deepgram Flux does not support the explicit language hint {:?}; use auto, ru, uk, en, de, or zh-CN",
            other
        )),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TurnEventKind {
    Update,
    StartOfTurn,
    EagerEndOfTurn,
    TurnResumed,
    EndOfTurn,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TurnInfo {
    pub(crate) kind: TurnEventKind,
    pub(crate) turn_index: u64,
    pub(crate) audio_start_ms: u64,
    pub(crate) audio_end_ms: u64,
    pub(crate) transcript: String,
}

impl TurnInfo {
    pub(crate) fn is_final(&self) -> bool {
        self.kind == TurnEventKind::EndOfTurn
    }

    pub(crate) fn speech_final(&self) -> bool {
        self.is_final()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ParsedEvent {
    Connected,
    Turn(TurnInfo),
    Warning {
        code: String,
        description: String,
    },
    Error {
        code: Option<String>,
        description: String,
    },
    Other,
}

fn parse_u64(value: Option<&serde_json::Value>) -> Option<u64> {
    value.and_then(serde_json::Value::as_u64).or_else(|| {
        value
            .and_then(serde_json::Value::as_str)
            .and_then(|text| text.parse::<u64>().ok())
    })
}

fn parse_seconds(value: Option<&serde_json::Value>) -> Option<u64> {
    let seconds = value.and_then(serde_json::Value::as_f64).or_else(|| {
        value
            .and_then(serde_json::Value::as_str)
            .and_then(|text| text.parse::<f64>().ok())
    })?;
    if !seconds.is_finite() || seconds < 0.0 {
        return None;
    }
    Some((seconds * 1000.0).round() as u64)
}

pub(crate) fn parse_server_event(raw: &str) -> ParsedEvent {
    let Ok(data) = serde_json::from_str::<serde_json::Value>(raw) else {
        return ParsedEvent::Other;
    };
    match data.get("type").and_then(serde_json::Value::as_str) {
        Some("Connected") => ParsedEvent::Connected,
        Some("TurnInfo") => {
            let Some(kind) = data
                .get("event")
                .and_then(serde_json::Value::as_str)
                .and_then(|event| match event {
                    "Update" => Some(TurnEventKind::Update),
                    "StartOfTurn" => Some(TurnEventKind::StartOfTurn),
                    "EagerEndOfTurn" => Some(TurnEventKind::EagerEndOfTurn),
                    "TurnResumed" => Some(TurnEventKind::TurnResumed),
                    "EndOfTurn" => Some(TurnEventKind::EndOfTurn),
                    _ => None,
                })
            else {
                return ParsedEvent::Other;
            };
            let Some(turn_index) = parse_u64(data.get("turn_index")) else {
                return ParsedEvent::Other;
            };
            let Some(audio_start_ms) = parse_seconds(data.get("audio_window_start")) else {
                return ParsedEvent::Other;
            };
            let Some(audio_end_ms) = parse_seconds(data.get("audio_window_end")) else {
                return ParsedEvent::Other;
            };
            if audio_end_ms < audio_start_ms {
                return ParsedEvent::Other;
            }
            ParsedEvent::Turn(TurnInfo {
                kind,
                turn_index,
                audio_start_ms,
                audio_end_ms,
                transcript: data
                    .get("transcript")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
            })
        }
        Some("Warning") => ParsedEvent::Warning {
            code: data
                .get("code")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("UNKNOWN_WARNING")
                .to_string(),
            description: data
                .get("description")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("Deepgram Flux warning")
                .to_string(),
        },
        Some("Error") => {
            let description = data
                .get("description")
                .and_then(serde_json::Value::as_str)
                .or_else(|| data.get("err_msg").and_then(serde_json::Value::as_str))
                .unwrap_or("Deepgram Flux returned an error");
            let code = data
                .get("code")
                .and_then(serde_json::Value::as_str)
                .or_else(|| data.get("err_code").and_then(serde_json::Value::as_str))
                .filter(|code| !code.is_empty())
                .map(str::to_string);
            ParsedEvent::Error {
                code,
                description: description.to_string(),
            }
        }
        _ => ParsedEvent::Other,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct EmittedResult {
    pub(crate) result_id: u64,
    pub(crate) audio_start_ms: u64,
    pub(crate) audio_end_ms: u64,
    pub(crate) text: String,
    pub(crate) is_final: bool,
    pub(crate) speech_final: bool,
    pub(crate) from_finalize: bool,
}

#[derive(Default)]
pub(crate) struct TurnTracker {
    pub(crate) next_result_id: u64,
    finalized_turns: HashSet<u64>,
}

impl TurnTracker {
    pub(crate) fn accept(&mut self, turn: TurnInfo) -> Option<EmittedResult> {
        if self.finalized_turns.contains(&turn.turn_index) {
            return None;
        }
        let is_final = turn.is_final();
        if !is_final && turn.transcript.trim().is_empty() {
            return None;
        }
        if is_final && !self.finalized_turns.insert(turn.turn_index) {
            return None;
        }
        self.next_result_id += 1;
        let speech_final = turn.speech_final();
        Some(EmittedResult {
            result_id: self.next_result_id,
            audio_start_ms: turn.audio_start_ms,
            audio_end_ms: turn.audio_end_ms,
            text: turn.transcript,
            is_final,
            speech_final,
            from_finalize: false,
        })
    }
}

pub(crate) fn is_expected_force_end_warning(code: &str) -> bool {
    code == "FORCE_END_TURN_NO_ACTIVE_TURN"
}

pub(crate) fn close_error_message(shutdown_requested: bool) -> Option<&'static str> {
    (!shutdown_requested).then_some("Deepgram Flux closed the live stream unexpectedly")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_config(extra: serde_json::Value) -> AsrProviderConfig {
        AsrProviderConfig {
            provider: "deepgram_flux".to_string(),
            api_key: "fixture-key".to_string(),
            app_id: String::new(),
            extra,
        }
    }

    fn turn_fixture(
        event: &str,
        turn_index: u64,
        transcript: &str,
        start: serde_json::Value,
        end: serde_json::Value,
    ) -> String {
        serde_json::json!({
            "type": "TurnInfo",
            "event": event,
            "turn_index": turn_index,
            "audio_window_start": start,
            "audio_window_end": end,
            "transcript": transcript,
        })
        .to_string()
    }

    #[test]
    fn listen_url_contains_only_flux_parameters_and_repeated_language_hints() {
        let url = build_listen_url(
            "wss://api.deepgram.com/v2/listen",
            "flux-general-multi-v1.5",
            16000,
            &["de", "en"],
        );

        assert_eq!(
            url,
            "wss://api.deepgram.com/v2/listen?model=flux-general-multi-v1.5&encoding=linear16&sample_rate=16000&language_hint=de&language_hint=en"
        );
        for forbidden in [
            "language=",
            "interim_results",
            "smart_format",
            "endpointing",
            "channels",
            "punctuate",
            "diarize",
            "multichannel",
            "utterance_end_ms",
        ] {
            assert!(!url.contains(forbidden), "unexpected {forbidden} in {url}");
        }
    }

    #[test]
    fn resolved_v15_request_uses_pinned_model_and_zh_cn_language_hint() {
        let config = test_config(serde_json::json!({ "language": "zh-CN" }));
        let model = resolve_model(&config);
        let hint = resolve_language_hint(&config).unwrap().unwrap();
        let url = build_listen_url("wss://api.deepgram.com/v2/listen", &model, 16000, &[hint]);

        assert_eq!(
            url,
            "wss://api.deepgram.com/v2/listen?model=flux-general-multi-v1.5&encoding=linear16&sample_rate=16000&language_hint=zh-CN"
        );
    }

    #[test]
    fn ts_flux_model_matches_rust_default() {
        let source = include_str!("../../../src/lib/asrModels.ts");
        let expected = format!("export const DEEPGRAM_FLUX_MODEL = '{FLUX_DEFAULT_MODEL}'");
        assert!(
            source
                .lines()
                .any(|line| { line.trim().trim_end_matches(';').trim_end() == expected.as_str() }),
            "asrModels.ts DEEPGRAM_FLUX_MODEL must match Rust FLUX_DEFAULT_MODEL ({FLUX_DEFAULT_MODEL})"
        );
    }

    #[test]
    fn ts_flux_language_hints_match_rust_resolution() {
        let source = include_str!("../../../src/lib/asrModels.ts");
        let block = source
            .split("const DEEPGRAM_FLUX_LANGUAGE_HINTS = {")
            .nth(1)
            .and_then(|rest| rest.split("} as const").next())
            .expect("DEEPGRAM_FLUX_LANGUAGE_HINTS block in asrModels.ts");
        let pairs = block
            .lines()
            .filter_map(|line| {
                let line = line.trim();
                if line.starts_with("//") {
                    return None;
                }
                let line = line.trim_end_matches(',').trim_end();
                let (language, code) = line.split_once(':')?;
                let code = code.trim().trim_matches('\'');
                (!language.trim().is_empty() && !code.is_empty())
                    .then(|| (language.trim().to_string(), code.to_string()))
            })
            .collect::<Vec<_>>();
        assert!(
            !pairs.is_empty(),
            "no Flux language hints parsed from asrModels.ts"
        );
        for (language, code) in pairs {
            let config = test_config(serde_json::json!({ "language": code }));
            assert_eq!(
                resolve_language_hint(&config).unwrap(),
                Some(code.as_str()),
                "TS hint {language} -> {code} must be accepted by Rust"
            );
        }
    }

    #[test]
    fn model_resolution_pins_flux_v15_and_ignores_unsupported_selected_values() {
        for extra in [
            serde_json::json!({}),
            serde_json::json!({ "model": "flux-general-multi" }),
            serde_json::json!({ "model": "flux-general-en" }),
            serde_json::json!({ "model": "nova-3" }),
        ] {
            assert_eq!(
                resolve_model(&test_config(extra)),
                "flux-general-multi-v1.5"
            );
        }
    }

    #[test]
    fn language_resolution_omits_auto_and_accepts_flux_v15_languages() {
        for (extra, expected) in [
            (serde_json::json!({}), None),
            (serde_json::json!({ "language": "auto" }), None),
            (serde_json::json!({ "language": "ru" }), Some("ru")),
            (serde_json::json!({ "language": "uk" }), Some("uk")),
            (serde_json::json!({ "language": "en" }), Some("en")),
            (serde_json::json!({ "language": "de" }), Some("de")),
            (serde_json::json!({ "language": "zh-CN" }), Some("zh-CN")),
            (serde_json::json!({ "language": " ZH-cn " }), Some("zh-CN")),
        ] {
            assert_eq!(
                resolve_language_hint(&test_config(extra)).unwrap(),
                expected
            );
        }
        for language in ["zh", "fr"] {
            let error = resolve_language_hint(&test_config(serde_json::json!({
                "language": language
            })))
            .unwrap_err();
            assert!(error.contains(language), "{error}");
        }
        assert_eq!(
            resolve_language_hint(&test_config(serde_json::json!({ "language": 5 }))).unwrap_err(),
            "Deepgram Flux language must be a string"
        );
    }

    #[test]
    fn parser_ignores_v15_word_languages_and_model_info() {
        assert_eq!(
            parse_server_event(
                r#"{"type":"Connected","model_info":{"model":"flux-general-multi-v1.5"}}"#
            ),
            ParsedEvent::Connected
        );
        let raw = serde_json::json!({
            "type": "TurnInfo",
            "event": "EndOfTurn",
            "turn_index": 1,
            "audio_window_start": 0.0,
            "audio_window_end": 1.0,
            "transcript": "привіт",
            "languages": ["uk"],
            "languages_hinted": ["uk"],
            "words": [{ "word": "привіт", "language": "uk" }],
        })
        .to_string();
        let ParsedEvent::Turn(turn) = parse_server_event(&raw) else {
            panic!("expected TurnInfo");
        };
        assert_eq!(turn.transcript, "привіт");
        assert!(turn.is_final());
    }

    #[test]
    fn parser_maps_turn_events_and_converts_seconds_to_milliseconds() {
        let cases = [
            ("Update", false, false),
            ("StartOfTurn", false, false),
            ("EagerEndOfTurn", false, false),
            ("TurnResumed", false, false),
            ("EndOfTurn", true, true),
        ];

        for (event, is_final, speech_final) in cases {
            let parsed = parse_server_event(&turn_fixture(
                event,
                7,
                "hello",
                serde_json::json!(0.125),
                serde_json::json!(1.875),
            ));
            let ParsedEvent::Turn(turn) = parsed else {
                panic!("expected TurnInfo for {event}");
            };
            assert_eq!(turn.turn_index, 7);
            assert_eq!(turn.audio_start_ms, 125);
            assert_eq!(turn.audio_end_ms, 1875);
            assert_eq!(turn.transcript, "hello");
            assert_eq!(turn.is_final(), is_final);
            assert_eq!(turn.speech_final(), speech_final);
        }
    }

    #[test]
    fn parser_accepts_string_audio_windows_from_deterministic_fixture() {
        let parsed = parse_server_event(&turn_fixture(
            "Update",
            1,
            "text",
            serde_json::json!("2.5"),
            serde_json::json!(3.25),
        ));
        let ParsedEvent::Turn(turn) = parsed else {
            panic!("expected TurnInfo");
        };
        assert_eq!(turn.audio_start_ms, 2500);
        assert_eq!(turn.audio_end_ms, 3250);
    }

    #[test]
    fn empty_interim_is_suppressed_but_empty_end_of_turn_is_authoritative() {
        let mut tracker = TurnTracker::default();
        let interim = parse_turn_for_test("Update", 3, "previous text");
        assert_eq!(tracker.accept(interim).unwrap().text, "previous text");

        let empty_interim = parse_turn_for_test("Update", 3, "");
        assert_eq!(tracker.accept(empty_interim), None);

        let empty_final = parse_turn_for_test("EndOfTurn", 3, "");
        let result = tracker.accept(empty_final).unwrap();
        assert_eq!(result.text, "");
        assert!(result.is_final);
        assert!(result.speech_final);
        assert!(!result.from_finalize);

        let repeated_final = parse_turn_for_test("EndOfTurn", 3, "previous text");
        assert_eq!(tracker.accept(repeated_final), None);
    }

    #[test]
    fn final_turns_are_deduplicated_by_turn_index_without_affecting_new_turns() {
        let mut tracker = TurnTracker::default();
        assert!(
            tracker
                .accept(parse_turn_for_test("EndOfTurn", 10, "first"))
                .is_some()
        );
        assert!(
            tracker
                .accept(parse_turn_for_test("EndOfTurn", 10, "duplicate"))
                .is_none()
        );
        assert!(
            tracker
                .accept(parse_turn_for_test("EndOfTurn", 11, "second"))
                .is_some()
        );
        assert_eq!(tracker.next_result_id, 2);
    }

    #[test]
    fn error_warning_and_connection_messages_have_distinct_handling() {
        assert_eq!(
            parse_server_event(
                r#"{"type":"Error","code":"BAD_MODEL","description":"model rejected"}"#
            ),
            ParsedEvent::Error {
                code: Some("BAD_MODEL".to_string()),
                description: "model rejected".to_string(),
            }
        );
        assert_eq!(
            parse_server_event(r#"{"type":"Error","err_msg":"boom"}"#),
            ParsedEvent::Error {
                code: None,
                description: "boom".to_string(),
            }
        );
        assert_eq!(
            parse_server_event(
                r#"{"type":"Warning","code":"FORCE_END_TURN_NO_ACTIVE_TURN","description":"no active turn"}"#
            ),
            ParsedEvent::Warning {
                code: "FORCE_END_TURN_NO_ACTIVE_TURN".to_string(),
                description: "no active turn".to_string(),
            }
        );
        assert!(is_expected_force_end_warning(
            "FORCE_END_TURN_NO_ACTIVE_TURN"
        ));
        assert!(!is_expected_force_end_warning("OTHER_WARNING"));
        assert_eq!(
            parse_server_event(r#"{"type":"Connected"}"#),
            ParsedEvent::Connected
        );
    }

    #[test]
    fn expected_close_does_not_create_terminal_error() {
        assert_eq!(close_error_message(true), None);
        assert_eq!(
            close_error_message(false),
            Some("Deepgram Flux closed the live stream unexpectedly")
        );
    }

    fn parse_turn_for_test(event: &str, turn_index: u64, transcript: &str) -> TurnInfo {
        let ParsedEvent::Turn(turn) = parse_server_event(&turn_fixture(
            event,
            turn_index,
            transcript,
            serde_json::json!(0.0),
            serde_json::json!(1.0),
        )) else {
            panic!("expected TurnInfo");
        };
        turn
    }
}
