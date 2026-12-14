// Bundled recognition test clips and the ASR speed benchmark.
//
// The Settings recognition test and its playback use a clip that matches the
// selected speech language. A clip in the wrong language makes a healthy engine
// look broken — an English-only or Russian-only model returns nothing — and the
// old fixed Chinese clip did exactly that outside Chinese. English is the
// fallback for Auto and for anything the app has no clip for: every engine in
// the catalog recognizes English, and Deepgram's multilingual mode includes it,
// unlike Chinese.

use crate::error_protocol::ErrorCode;
use crate::providers::wav::pcm16le_to_f32;
use serde::Serialize;
use tauri::Manager;

#[derive(Debug, Clone, Serialize)]
pub struct AsrBenchmarkResult {
    pub text: String,
    pub elapsed_ms: u64,
    pub audio_duration_sec: f64,
    pub model_id: String,
    pub rtf: f64, // Real-Time Factor: elapsed / audio_duration (lower is faster)
}

/// Bundled clip for the selected speech language (Auto included).
///
/// Keep in sync with `SpeechInputLanguage` in the frontend; unknown values are
/// treated as Auto and fall back to the English clip.
fn test_audio_resource(language: &str) -> &'static str {
    match language {
        "zh" => "resources/test_zh.wav",
        "ru" => "resources/test_ru.wav",
        "uk" => "resources/test_uk.wav",
        "de" => "resources/test_de.wav",
        _ => "resources/test_en.wav",
    }
}

/// Resolve the selected language's clip inside the app's resource directory.
fn resolve_test_audio(
    app_handle: &tauri::AppHandle,
    language: &str,
) -> Result<std::path::PathBuf, String> {
    app_handle
        .path()
        .resolve(
            test_audio_resource(language),
            tauri::path::BaseDirectory::Resource,
        )
        .map_err(|e| format!("Could not locate test audio: {}", e))
}

/// Wrap one benchmark failure in the local recognition error envelope and log it.
fn benchmark_failure(stage: &str, detail: String) -> String {
    crate::providers::diag::fail_code("local/asr-test", stage, ErrorCode::LocalAsrFailed, detail)
}

/// Run the ASR speed benchmark (Tauri command).
///
/// Uses the caller-provided audio when present, otherwise the bundled clip for
/// the selected language. The caller passes the accelerator from the local
/// recognition settings (`auto` when absent), so the test loads and measures
/// the same engine as dictation.
#[tauri::command]
pub async fn run_asr_benchmark(
    app_handle: tauri::AppHandle,
    model_id: String,
    language: Option<String>,
    accelerator: Option<String>,
    audio_b64: Option<String>,
) -> Result<AsrBenchmarkResult, String> {
    let language = language.unwrap_or_else(|| "auto".into());
    let accelerator = accelerator.unwrap_or_else(|| "auto".to_string());

    let pcm_bytes = if let Some(b64) = audio_b64 {
        base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &b64).map_err(|e| {
            benchmark_failure(
                "decode_b64",
                format!("Failed to decode base64 audio: {}", e),
            )
        })?
    } else {
        let resource_path = resolve_test_audio(&app_handle, &language)
            .map_err(|e| benchmark_failure("test_audio", e))?;
        let wav_bytes = std::fs::read(&resource_path).map_err(|e| {
            benchmark_failure("test_audio", format!("Failed to read test audio: {}", e))
        })?;
        // Skip the WAV header (44 bytes); the engine expects raw PCM.
        if wav_bytes.len() > 44 {
            wav_bytes[44..].to_vec()
        } else {
            return Err(benchmark_failure(
                "test_audio",
                "The test audio file is invalid".into(),
            ));
        }
    };

    let audio_duration_sec = (pcm_bytes.len() as f64) / 2.0 / 16000.0;

    let samples: Vec<f32> = pcm16le_to_f32(&pcm_bytes).collect();

    let lang = language;

    tokio::task::spawn_blocking(move || {
        // Load the model before the timer starts: this benchmark times pure
        // decoding, without model loading.
        super::gguf_asr::preload(&model_id, &accelerator)
            .map_err(|e| benchmark_failure("preload", e))?;

        let start = std::time::Instant::now();
        let text = super::gguf_asr::transcribe(&model_id, &lang, &accelerator, &samples, 16000)
            .map_err(|e| benchmark_failure("transcribe", e))?;
        let elapsed_ms = start.elapsed().as_millis() as u64;
        let rtf = if audio_duration_sec > 0.0 {
            (elapsed_ms as f64 / 1000.0) / audio_duration_sec
        } else {
            0.0
        };

        Ok(AsrBenchmarkResult {
            text,
            elapsed_ms,
            audio_duration_sec,
            model_id,
            rtf,
        })
    })
    .await
    .map_err(|e| benchmark_failure("join", format!("Test failed: {}", e)))?
}

/// Return the selected language's clip as base64 WAV (for playback and for
/// callers that need the audio; the frontend strips the 44-byte header to get
/// raw PCM).
#[tauri::command]
pub async fn get_test_audio_b64(
    app_handle: tauri::AppHandle,
    language: Option<String>,
) -> Result<String, String> {
    let language = language.unwrap_or_else(|| "auto".into());
    let resource_path = resolve_test_audio(&app_handle, &language)?;
    let wav_bytes =
        std::fs::read(&resource_path).map_err(|e| format!("Failed to read test audio: {}", e))?;
    Ok(base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        &wav_bytes,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn benchmark_failure_builds_a_decodable_local_asr_envelope() {
        let message = benchmark_failure("transcribe", "The model has not been downloaded".into());
        let (code, detail) = crate::error_protocol::decode(&message)
            .unwrap_or_else(|| panic!("not an envelope: {message}"));
        assert_eq!(code, "local_asr_failed", "{message}");
        assert_eq!(detail, "The model has not been downloaded");
    }

    #[test]
    fn every_speech_language_maps_to_its_own_clip() {
        assert_eq!(test_audio_resource("ru"), "resources/test_ru.wav");
        assert_eq!(test_audio_resource("uk"), "resources/test_uk.wav");
        assert_eq!(test_audio_resource("zh"), "resources/test_zh.wav");
        assert_eq!(test_audio_resource("de"), "resources/test_de.wav");
        assert_eq!(test_audio_resource("en"), "resources/test_en.wav");
    }

    /// Auto and unknown values fall back to English: every engine in the catalog
    /// recognizes it, so a healthy provider cannot look broken merely because the
    /// clip was in a language it never supported.
    #[test]
    fn auto_and_unknown_languages_fall_back_to_english() {
        assert_eq!(test_audio_resource("auto"), "resources/test_en.wav");
        assert_eq!(test_audio_resource("ja"), "resources/test_en.wav");
        assert_eq!(test_audio_resource(""), "resources/test_en.wav");
    }

    /// Locates a RIFF chunk and returns its payload offset and length.
    fn riff_chunk(bytes: &[u8], id: &[u8; 4]) -> Option<(usize, usize)> {
        if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
            return None;
        }
        let mut offset = 12;
        while offset + 8 <= bytes.len() {
            let chunk_id = bytes.get(offset..offset + 4)?;
            let size =
                u32::from_le_bytes(bytes.get(offset + 4..offset + 8)?.try_into().ok()?) as usize;
            let payload = offset + 8;
            if chunk_id == id.as_slice() {
                return (payload + size <= bytes.len()).then_some((payload, size));
            }
            offset = payload.checked_add(size)? + (size & 1);
        }
        None
    }

    /// Every mapped clip must be real 16 kHz mono PCM16 speech, not just a RIFF file
    /// with more than a second of bytes: a typo'd path, silence, a truncated file or a
    /// different sample format would otherwise surface only as a failed Settings test
    /// on a user's machine (the paid live tests are ignored by default).
    #[test]
    fn every_mapped_clip_exists_with_real_speech() {
        for language in ["ru", "uk", "zh", "de", "en", "auto"] {
            let relative = test_audio_resource(language);
            let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(relative);
            let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("{relative}: {e}"));

            let (fmt, fmt_size) = riff_chunk(&bytes, b"fmt ")
                .unwrap_or_else(|| panic!("{relative}: missing fmt chunk"));
            assert!(fmt_size >= 16, "{relative}: truncated fmt chunk");
            let audio_format = u16::from_le_bytes(bytes[fmt..fmt + 2].try_into().unwrap());
            let channels = u16::from_le_bytes(bytes[fmt + 2..fmt + 4].try_into().unwrap());
            let sample_rate = u32::from_le_bytes(bytes[fmt + 4..fmt + 8].try_into().unwrap());
            let bits_per_sample = u16::from_le_bytes(bytes[fmt + 14..fmt + 16].try_into().unwrap());
            assert_eq!(audio_format, 1, "{relative}: not PCM");
            assert_eq!(channels, 1, "{relative}: not mono");
            assert_eq!(sample_rate, 16000, "{relative}: not 16 kHz");
            assert_eq!(bits_per_sample, 16, "{relative}: not 16-bit PCM");

            let (data, data_size) = riff_chunk(&bytes, b"data")
                .unwrap_or_else(|| panic!("{relative}: missing data chunk"));
            // At least a second of 16 kHz PCM16 after the header; an accidentally
            // truncated or placeholder file must not silently pass.
            assert!(
                data_size > 16000 * 2,
                "{relative} is suspiciously short ({data_size} bytes)"
            );
            assert_eq!(data_size % 2, 0, "{relative}: odd PCM16 byte count");
            let samples = bytes[data..data + data_size].chunks_exact(2);
            let peak = samples
                .clone()
                .map(|pair| i16::from_le_bytes([pair[0], pair[1]]).unsigned_abs())
                .max()
                .unwrap_or(0);
            let sum_squares: i64 = samples
                .map(|pair| {
                    let sample = i16::from_le_bytes([pair[0], pair[1]]) as i64;
                    sample * sample
                })
                .sum();
            let rms = (sum_squares as f64 / (data_size / 2) as f64).sqrt();
            assert!(
                peak > 200 && rms > 50.0,
                "{relative} contains no audible speech (peak {peak}, rms {rms:.1})"
            );
        }
    }
}
