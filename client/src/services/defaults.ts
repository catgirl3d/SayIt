/**
 * Centralized default configuration
 *
 * Every getSetting() default is defined here.
 * Changing a default means editing this one file — no global search-and-replace.
 * Values mirrored in Rust (src-tauri/src/defaults.rs) must be updated there too;
 * `rust_defaults_match_frontend_defaults` fails when the two sides drift.
 *
 * Prompt-related configuration (kept separately because it is long):
 *   - Built-in polish presets → BUILTIN_PRESETS in src/services/store/prompts.ts
 *   - App prompt rules → BUILTIN_APP_RULES in src/services/personalization/defaults.ts
 */

import { DEFAULT_CUSTOM_WAVE, DEFAULT_WAVE_THEME } from '@/lib/overlayWaveColors'

// Microphone boost is stored as a string: 'auto' (browser AGC) or a fixed linear gain such
// as '3' or '7.5'. The string form predates the slider (the old picker saved '1' | '2' |
// '3' | '5' | 'auto'), so every previously saved value still resolves to the same gain
// without a migration. 1x leaves the signal untouched; the ceiling is 20x (about +26 dB),
// beyond which even a very quiet microphone only gains noise and hard clipping.
export const MIC_BOOST_AUTO = 'auto'
export const MIC_BOOST_MIN = 1
export const MIC_BOOST_MAX = 20
export const MIC_BOOST_STEP = 0.5
export type MicBoostSetting = typeof MIC_BOOST_AUTO | `${number}`
export const DEFAULT_MIC_BOOST: MicBoostSetting = '3'
export const DEFAULT_BUILTIN_PROMPT_LANGUAGE = 'en'
export const LEGACY_BUILTIN_PROMPT_LANGUAGE = 'zh-CN'

export interface MicBoostConfig {
  setting: MicBoostSetting
  gain: number
  autoGainControl: boolean
}

/** Plain decimal only: rejects '', ' ', '0x10', '1e3', '-2' and 'NaN', which Number() would otherwise coerce. */
const MIC_BOOST_NUMBER = /^\d+(?:\.\d+)?$/

/** Clamp to the supported range and snap to the slider step; multiples of 0.5 are exact in binary, so the string form stays clean. */
export function normalizeMicBoostGain(gain: number): number {
  const clamped = Math.min(MIC_BOOST_MAX, Math.max(MIC_BOOST_MIN, gain))
  return Math.round(clamped / MIC_BOOST_STEP) * MIC_BOOST_STEP
}

export function resolveMicBoost(value: unknown): MicBoostConfig {
  if (value === MIC_BOOST_AUTO) {
    return { setting: MIC_BOOST_AUTO, gain: 1, autoGainControl: true }
  }
  if (typeof value !== 'string' || !MIC_BOOST_NUMBER.test(value)) {
    return resolveMicBoost(DEFAULT_MIC_BOOST)
  }

  const gain = normalizeMicBoostGain(Number(value))
  return { setting: String(gain) as MicBoostSetting, gain, autoGainControl: false }
}

export const DEFAULTS: Record<string, unknown> = {

  // ── UI language ──
  // Governs **UI text only**; it does not change the recognition language. The settings
  // layer already has several "language" keys (`speechInput.language` is the ASR speech
  // language, Preset decides the output language), so this key must carry the `ui.` prefix
  // and must not be named just `language`.
  'ui.language': 'auto', // 'auto' follows the system locale; otherwise 'en' | 'uk' | 'fr'

  // ── Work mode ──
  workMode: 'local', // Options: 'server' | 'cloud_api' | 'local'

  // ── Shortcuts ──
  // Push-to-talk. Legacy single keys keep the DOM code; combos use the physical code
  // format, e.g. 'ControlLeft+MetaLeft' or 'ControlLeft+KeyK'.
  // ⚠️ The default key must not be Shift: holding the right Shift for ~8 seconds trips
  // Windows FilterKeys, so recording never stops on key release (see PTT_FORBIDDEN_CODES
  // in lib/shortcutKeys.ts). This used to be 'ShiftRight', which bound every fresh install
  // to that key out of the box. Right Ctrl is nearby, has no accessibility trap, and does
  // not collide with the hands-free default (right Alt).
  // ⚠️ Changing this must be mirrored in src-tauri/src/defaults.rs (SHORTCUT_PTT). Its
  // reconciliation test fails until this file and that constant agree. Keep this entry a
  // single-line literal: the test parses it line by line.
  shortcutPTT: 'ControlRight',
  shortcutHandsFree: 'AltRight', // Hands-free mode. Defaults to the right Alt single key. Also accepts combos like 'Control+Shift+S'
  // AI-cleanup master shortcut. Empty = not registered, so an upgrade never silently
  // grabs a global combo the user already owns.
  shortcutToggleAi: '',
  // Ask AI shortcut. Empty = feature off; only key combinations are accepted.
  shortcutAsk: '',
  // Empty = Ask AI uses the active AI provider; otherwise an AiProfile id.
  'ask.aiProfileId': '',
  // Shortcut that translates the selected text. Empty = feature off; only key combinations are accepted.
  shortcutTranslate: '',
  // Translate into the main language; text already written in it goes into the other one.
  'translate.mainLanguage': 'uk',
  'translate.altLanguage': 'en',
  // Empty = the translate shortcut uses the active AI provider; otherwise an AiProfile id.
  'translate.aiProfileId': '',

  // ── Microphone ──
  selectedMic: '', // Device ID; empty string = system default
  muteSystemAudioWhileRecording: false, // Mute other system audio while push-to-talk is held (prevents speaker bleed into the mic). Off by default
  // Browser noise suppression. On by default (machines with a high noise floor need it);
  // suppression is tuned for "comfortable to a human ear" and may shave off detail ASR
  // wants, so users with a clean mic environment can turn it off to compare accuracy.
  micNoiseSuppression: true,
  micBoost: DEFAULT_MIC_BOOST, // 'auto' = browser AGC; otherwise a fixed gain from '1' (off) to '20' in 0.5 steps

  // System-audio subtitles reuse the active ASR/AI profiles, not dictation presets.
  'systemAudio.deviceId': '',
  'systemAudio.sourceLanguage': 'auto',
  'systemAudio.maxSegmentSec': 6,
  'systemAudio.dualSubtitles': false,
  'systemAudio.liveRecognitionEnabled': false,
  'systemAudio.debugPipeline': false,
  'systemAudio.asrOnlyTest': false,
  'systemAudio.deepgramLeadingContext': false, // Experimental: Deepgram batch pieces also carry the last second of the previous piece
  'systemAudio.transcriptEnabled': false,
  'systemAudio.transcriptDir': '', // Empty = the default Documents/SayIt/Subtitles folder, resolved by the backend
  // Empty = follow the active Voice engine profile / AI provider, as before these per-page choices existed.
  'systemAudio.asrProfileId': '',
  'systemAudio.aiProfileId': '',
  // '' follows the Voice engine; 'local' or 'cloud' force computer subtitles onto the saved
  // local model or cloud profile. Kept separate from asrProfileId so an old saved profile
  // never moves Local/Server users to the cloud on its own.
  'systemAudio.asrEngine': '',
  'systemAudio.localModelId': '',
  // systemAudio.targetLanguage intentionally has no static default: it follows the interface locale (see SystemAudio.tsx).

  // ── Text insertion ──
  protectClipboard: true, // After inserting text, restore the clipboard to its pre-insert content so the user's clipboard is not occupied. On by default

  // ── AI cleanup ──
  aiEnabled: true, // Whether AI cleanup is enabled. Options: true | false
  // 0 = clean every utterance; greater than 0 = call the AI only when the recording
  // reaches that many seconds (max 300 seconds).
  aiMinDurationSec: 0,
  // Read text around the cursor / the selection and hand it to the AI for context-aware
  // continuation and voice editing. Reads document content, so it is off by default.
  contextAwareWritingEnabled: false,
  // Empty = selection edits run on the same AI as dictation; otherwise an AiProfile id.
  contextSelectionAiProfileId: '',
  aiPromptAppend: '', // Global appended prompt
  'ai.builtinPromptLanguage': DEFAULT_BUILTIN_PROMPT_LANGUAGE, // First-run default follows the UI locale; saved choices remain independent.

  // ── AI providers ──
  // These four are **the copy that is live at runtime**; the recording pipeline, history
  // re-runs, the diagnostics page, and feedback reporting all read only them. The "AI
  // Service" page writes them as one whole block on enable/save — never change one of them
  // individually elsewhere (a historical bug: the model was switched but the URL and key
  // still belonged to the previous provider).
  'cloudAi.provider': 'openai_compat', // Allowed values come from AI_PROVIDERS in services/settings/aiProviderCatalog.ts.
  'cloudAi.apiUrl': '',
  'cloudAi.apiKey': '',
  'cloudAi.model': '',
  // Request tuning mirrored from the active profile when the selected provider accepts it. Empty means "send nothing";
  // allowed values live in REASONING_EFFORT_OPTIONS / SERVICE_TIER_OPTIONS in aiProviderCatalog.ts.
  'cloudAi.reasoningEffort': '',
  'cloudAi.serviceTier': '',
  // The "AI providers" list itself: one entry = provider + URL + key + model, read and written only by the settings page.
  'cloudAi.profiles': [],
  'cloudAi.activeProfileId': '',
  // The old "one config per provider" keys (cloudAi.<provider>.*) are flattened exactly
  // once. Without this marker, deleting all entries would let the next visit "rescue" them
  // back. The old keys are never deleted, so downgrades keep working.
  'cloudAi.profilesMigrated': false,

  // ── ASR (cloud API) ──
  // Allowed values are the cloud ASR ids from ASR_PROVIDERS in
  // services/settings/asrProviderCatalog.ts.
  'cloudAsr.provider': 'doubao_v2',
  // Runtime mirror of the credentials that are in effect this run. Doubao computes its
  // console generation and writes these two keys: the new console has only an API Key and
  // appId is necessarily an empty string (Rust uses it to pick between the two auth
  // header generations).
  'cloudAsr.apiKey': '',
  'cloudAsr.appId': '', // Only needed by the legacy Doubao console
  // Doubao console generation and its own keys (the two generations do not share a key;
  // stored separately so switching back does not lose either)
  'cloudAsr.doubao.console': 'new', // 'new' = API Key only | 'legacy' = App ID + Access Token
  'cloudAsr.doubao.consoleKey': '', // API Key of the new console
  'cloudAsr.omniSystemPrompt': '', // System prompt for Qwen Omni mode
  // Service list: one card = one full configuration (provider + that platform's credentials); the same provider can be stored multiple times
  'cloudAsr.profiles': [],
  'cloudAsr.activeProfileId': '',
  // Which services have already been auto-created. Deliberately not a boolean
  // "migration done" marker — remembering "who was patched" both self-heals after logic
  // fixes and refuses to resurrect cards the user deleted on purpose.
  'cloudAsr.autoCreatedProviders': [],

  // ── Speech input language ──
  // Shared preferred speech language for every recognition mode (local, server,
  // cloud_api). Input side only: the UI locale and each preset's output language
  // are separate concerns.
  'speechInput.language': 'auto',

  // ── ASR (local) ──
  // Allowed values are the model ids in catalog.rs; 'nemotron-asr-streaming-0.6b-gguf' is the
  // default (multilingual including Ukrainian and Russian). The settings UI lists every
  // available model with its trade-offs, so keep this value to an id the user can select there.
  // ⚠️ Changing the default must be mirrored in src-tauri/src/defaults.rs, the Rust mirror
  // for the startup warm-up; `rust_defaults_match_frontend_defaults` fails on any drift.
  'localAsr.modelId': 'nemotron-asr-streaming-0.6b-gguf',
  // GGUF weights are published on HuggingFace. The value must match a catalog source.
  'localAsr.downloadSource': 'HuggingFace', // optional: 'HuggingFace'
  'localAsr.model': '',
  // Compute backend preference for the GGUF engine. 'auto' = use the GPU when there is
  // one, otherwise the CPU. Machines without the GPU acceleration pack are always on CPU;
  // this value does not affect functionality, only speed.
  'localAsr.accelerator': 'auto', // Options: 'auto' | 'cpu' | 'gpu'
  // Unload the local model after this many idle minutes (measured release: 350 MB to
  // 2.6 GB of memory). 0 = never unload. The default keeps it resident so the next
  // recognition does not pay the "load + warm-up" wait again; memory-tight users can
  // choose to release it after 10 / 30 / 60 idle minutes in the local mode settings.
  'localAsr.unloadIdleMinutes': 0,

  // ── File transcription page (per-job selection) ──
  // Last used setup of the Files page. These are page-level defaults only; the global
  // dictation settings (localAsr.modelId, speechInput.language) are never written by
  // the Files page. Empty string means "not chosen yet": loadJobOptions then falls
  // back to the global selection (model, language) or the active cloud profile.
  'fileTranscription.engine': 'local', // Options: 'local' | 'cloud'
  'fileTranscription.modelId': '',
  'fileTranscription.cloudProfileId': '',
  'fileTranscription.cloudWindowSeconds': null,
  'fileTranscription.language': '',

  // ── Server ──
  // The speech language is not a server setting: each recognition sends
  // `speechInput.language` with the session, and the server decides whether its engine
  // can apply it. `server.language` is a legacy key read only by the one-time migration.
  // AI source in server mode. managed = built into the server; custom = the server only
  // does ASR and the client calls the current AI profile.
  'server.aiSource': 'managed', // Options: 'managed' | 'custom'

  // ── Interface motion ──
  // Off disables the interface motion (overlay pill, waveform snapshot and processing bar,
  // dialog enter/exit, sliding selection highlights, success check). Loading spinners keep
  // running, and the OS reduce-motion setting is not consulted. Options: true | false
  'ui.animations': true,

  // ── App icon ──
  // Icon of the running main window and of the app's shortcuts (Start menu, desktop, pinned
  // to the taskbar). The icon embedded in the executable does not change.
  // Options: 'square' | 'plain'
  'ui.windowIcon': 'square',

  // ── Overlay window ──
  overlayWaveTheme: DEFAULT_WAVE_THEME, // Options: 'black-rainbow' | 'black-blue' | 'black-white' | 'custom'
  // Colors used when overlayWaveTheme is 'custom': { mode: 'solid' | 'gradient', from: '#rrggbb', to: '#rrggbb' }.
  // Colors too dark for the black overlay capsule are brightened automatically; see lib/overlayWaveColors.ts.
  overlayWaveCustom: DEFAULT_CUSTOM_WAVE,
  overlayShowDuration: true, // Whether to show the recording duration. Options: true | false
  overlayWidth: 'short', // Options: 'short' | 'medium' | 'long'

  // ── Streaming live display ──
  // When on, streaming-capable ASR models (Doubao, Qwen realtime) show live text in the
  // overlay during recognition. The finished text is still handed to the AI as usual.
  // Options: true | false
  streamingDisplayEnabled: false,

  // ── Hotword injection into the AI prompt ──
  // When on, AI cleanup receives your hotword list to help correct/keep proper nouns.
  // Off by default. Options: true | false
  injectHotwordsToPrompt: false,

  // ── Chimes ──
  readySoundEnabled: true, // Recording-ready chime. Options: true | false

  // Keep the capture endpoint of the last dictation initialized in Windows so the next
  // recording starts about 0.1 s sooner. Off by default; no audio is read while idle.
  micKeepReady: false,

  // ── App settings ──
  // autoCheckUpdate controls ONLY the automatic metadata check (a small manifest GET
  // at startup and every six hours). Downloading and installing always require the
  // user's explicit "Download and install" action, so this switch cannot cause an
  // install — it only decides whether the app notices new releases on its own.
  autoCheckUpdate: true, // Whether to check for updates. Options: true | false
  // pendingUpdate existed for the pre-fork install-on-exit flow; that flow is gone
  // (see commands/updater.rs clear_legacy_update_artifacts, which deletes any value
  // left behind by older versions). Do not add a default for it back.
  historyEnabled: true, // Save history (text + audio). When off, no new entries are stored — useful on shared computers. Options: true | false
  suppressLateFinalInsertion: false, // Save late processing results to History without automatic insertion. Options: true | false
  audioRetentionEnabled: true, // Keep recording files. Options: true | false
  audioRetentionDays: -1, // Recording retention in days. Options: 7 | 30 | 90 | -1 (forever)
  logRetentionDays: 30, // Log retention in days. Options: 7 | 15 | 30 | 90

  // ── WebDAV backup ──
  // A backup always contains configuration; history and recordings are optional. Both
  // default to false: a recording library can be several GB, and cloud drives
  // (especially the free Nutstore tier) have monthly traffic quotas — enabling them by
  // default would make an expensive decision on the user's behalf.
  // ⚠️ The Rust copies of these defaults live in src-tauri/src/defaults.rs. Changing one side
  // requires changing the other; the reconciliation test in that file fails when they disagree,
  // because otherwise what the UI shows and what actually gets uploaded would not be the same
  // thing. Keep these entries single-line literals: the test parses them line by line.
  'webdav.enabled': false, // Automatic periodic backup. Options: true | false
  'webdav.url': '', // Directory URL; HTTPS only (Basic auth means the password travels in clear text otherwise)
  'webdav.username': '',
  'webdav.password': '', // Nutstore requires an "app password", not the login password
  'webdav.includeHistory': false, // Back up history
  'webdav.includeAudio': false, // Back up recording files (large; warns when enabled)
  'webdav.intervalHours': 24, // Backup interval in hours. Options: 24 | 72 | 168
  'webdav.keepCount': 5, // Copies kept on the server. Options: 3 | 5 | 10
  'webdav.lastBackupAt': 0, // Time of the last **successful** backup (ms). The interval check reads only this
  'webdav.lastAttemptAt': 0, // Time of the last attempt (ms), used for failure backoff
  // Last backup result { at, ok, fileName, bytes, includeHistory, includeAudio, error }.
  // Failures are recorded too: a backup that silently failed for months looks exactly
  // like a healthy one in the UI.
  'webdav.lastResult': null,

  // ── Text post-processing (client-side normalization that does not need AI) ──
  textPostProcess: {
    autoSegment: true, // Smart segmentation (fast mode only), on by default
    normalizeNumbers: true, // Number normalization: percents/decimals/fractions/structured integers, on by default
    stripTrailingPunctuation: false, // Strip sentence-final punctuation
    punctuationToSpace: false, // Replace punctuation with spaces
  },

  // ── Hotwords ──
  hotwordLearning: null,

  // ── Onboarding ──
  onboardingVersion: '', // Version whose onboarding was completed; empty string = not completed

  // ── Remote notices ──
  dismissedNoticeIds: [], // Ids of notices the user dismissed
}

/**
 * Get the default value for a key.
 * If the key is not in DEFAULTS, returns the provided fallback.
 */
export function getDefault<T>(key: string, fallback?: T): T {
  if (key in DEFAULTS) {
    return DEFAULTS[key] as T
  }
  return fallback as T
}
