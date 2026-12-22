# Upstream port tracker

Progress list for porting upstream `crosswk/SayIt` features into this fork.
Covers upstream 0.2.1 (`8687e9b`), 0.2.2 (`c704300`), the selected 0.2.3 ports tracked in #53, the selected 0.2.4–0.2.5 ports tracked in #101, and 0.2.6–0.2.7 tracked in #307, plus follow-up fixes.

- Detailed per-topic analysis lives in the git-ignored `dev-scripts/upstream-slices/` folder.
- The local `dev-scripts/upstream-decisions/` journal remains the authoritative record for accept/reject decisions on upstream commits; this file mirrors progress in one readable list.
- Update this file when a port lands or a decision changes. Keep one row per feature.

Last updated: 2026-12-22

- upstream 0.2.6 and 0.2.7 (`0e89d78..905125d`, tag `v0.2.7`, 24 commits) are triaged in #307: 20 commits declined (see Won't do), 1 ported (`fa5a2a0`, `e7cfaf18`, PR #309), and 3 replaced by our own implementations (`0e89122`, Ask AI, PR #312; `b946c56` and `905125d`, server without AI, PR #310). Nothing is queued.
- **2026-11-26:** #101 items 9–13 are done: custom words in built-in hotword categories (PR #108), custom overlay wave colors (PR #110), interface and overlay animations (PR #118), the small UI fixes (PR #115/#116), and the overlay AI processing label (PR #119). Follow-ups landed: Qwen realtime finish retry and language hint (PR #107), Select Escape inside a dialog (PR #111), overlay AI route/capability (PR #122), timeout warning (PR #123), and the sparkle color (PR #131). The native tray menu and the settings close-button hover stay declined.
- **2026-11-22:** #101 item 8 (native tray menu, `bd47feb`) is declined by measurement: the hidden webview tray menu costs about 16 MB, and the native menu does not justify the Tauri 2.11 update, losing the app theme, or Rust label codegen; `4fdeae9` is not taken. Item 5 (virtual default microphone, `243fc52`) is done in PR #106 (`7728e91`, merge `1ec4050`): native endpoint listing on Windows, one routing rule for dictation and the microphone test, explicit choices kept exact, and the picker cleanup `e0b376e` retained.
- **2026-11-21:**
  - upstream 0.2.4 and 0.2.5 (`f2d2921..4fdeae9`) are under review in #101; the macOS build, site, QR-code and release commits are declined (see Won't do). Item 1 (Doubao long recordings, `6c2ade0`) is done in PR #102 (`84aad5c`); Item 3 (server-mode start hang, `d380ce5`) is done in PR #103 (`3bc6334`); Item 2 (Qwen realtime one-shot, `daff313`) is done in PR #105 (`883fcf1`). Item 7 (context capture diagnostics, `e9d1c7f`) is done in PR #104 (`4a7b2a4`).
  - #53 is closed; item 15 is done via PRs #92/#93/#94 and the deferred `f38268d` parts via #61 (PRs #90/#91/#96), with the debug counter and WebView2 memory declined by measurement.
  - `c274583` dependency cleanup ported in PR #99 (`44e67e8`); the `72b2ee8` recorder split declined (see Won't do), with the History-write duplication removed in our own PR #100 (`3a19f02`).
- **2026-10-27:**
  - the full upstream `85c9e69` binary-IPC port is declined in #53 (see Won't do), and Blob playback is declined as well; the base64 cost is removed by the native `Uint8Array.toBase64` encoder (#87, merged via PR #88 as `3c387c5`), while the outcomes that mattered are covered by #84 and #86. The shipped #53 items and follow-ups are mirrored in Ported and Fork follow-ups.
  - #53 item 16 is done in PR #89 (`e282bcc`) — trusted-proxy XFF resolution, WS start limits, superseded sessions and bounded forwarded_for; the upstream usage quota was out of scope.
- **2026-10-25:**
  - #53 items 7a/7b, 12a and 12c declined, see Won't do; the local-mode timeout (7c) and keyboard hook recovery (12b) from the same upstream commits stay open in #53.
  - AI-off settings hints ported from upstream `1adfeb2`, #53 item 14; fork `93741f3` and `72b5044`, PR #67 merged as `915b0ec`.
- **2026-10-24:** Ditto clipboard-history exclusion ported from `c813028`, #53 item 9, fork `e581d6a`.
- **2026-10-18:** History AI policy unified with the live route, #33; journal decisions recorded: `8687e9b`/`c704300` partial/adapted, `9158443` and PR #78 `0ceba3e` rejected — no pending upstream commits. PR ports are final, no re-porting planned: #87 → fork PR #22 and #85 → fork PR #25 (both merged); #86 declined; #83 not ported; server reasoning config and a separate chat-audio route also declined; all four upstream PR heads are kept on local `pr/*` branches).

## Ported

| Feature | Fork commit |
| --- | --- |
| Buffered OpenAI, Gemini, OpenRouter ASR profiles | `a68104e`, `26d7add`, `e65cf5e` |
| Per-profile OpenAI-compatible endpoints (`transcriptions` / `chat`, opt-in Auto fallback) | `455ebc6` |
| Groq `whisper-large-v3` choice (turbo stays default) | `431d1d9` |
| Qwen Audio 3.1; Qwen Omni 3.8 WebSocket (buffered, no live captions) | `20d21d2`, `37211c3`, `6e5d5c4` |
| Weixin.exe editability allowlist | `6d5fe4b` |
| Runtime single-key modifier guard (native hook + webview fallback) | `509efa4` |
| Dismissible recognition failure cards (recognition / timeout / empty; failed recordings kept in History) | `1c87702` |
| ASR provenance bound to the request profile in History | `5bf02c8` |
| History/AI polish fixes: blank completion is an error, keyless providers via catalog, request-time attribution, blank keyed model guard; reprocessing now shares the live AI route and cleanup executor (#33) | `6a5bfc5` |
| Settings accessibility and AI state fixes | `2ad1715` |
| Hotword capability matrix (Rust) + dynamic Dictionary support table + ignored-hotword diagnostics | `df2ef41` |
| OpenRouter AI cleanup provider preset (upstream PR #87, via fork PR #22) | `f6275b9`, `3cef9c2` |
| Selected-text editing model override (upstream PR #85, via fork PR #25) | `1f5d99b`, `0baee8f` |
| Ditto clipboard-history exclusion via `Clipboard Viewer Ignore` (upstream `c813028`, #53 item 9) | `e581d6a` |
| AI-off settings hints: dim AI-dependent controls, preserve saved choices, explain the server-managed selected-text exception (upstream `1adfeb2`, #53 item 14) | `93741f3`, `72b5044` (PR #67) |
| Upstream `c405ccd` client hardening subset: audio path guard, CSP/capabilities, backup import, file IPC path checks, HTTPS validation | `cdb0267`, `4000c58`, `9900af5`, `4b8359c`, `d0b688b` |
| Server hardening: static-path traversal, request body limits, CORS and error responses (upstream `524d807`) | `57a9376`, `0323708`, `f93cd02` |
| Server guard from upstream `123e7c8` (#53 item 16): trusted-proxy XFF resolution, WS start-field limits, superseded sessions and bounded `forwarded_for` | `9ce2668`, `b95134d`, `8184701`, `2d581ef`, `120701d` (PR #89, merge `e282bcc`) |
| Qwen Omni long recordings: Qwen-only rate fix (upstream `a1aef44`) | `1282817` |
| Hotkey start lock released after a preparation failure (upstream `7c694e8`, #53 item 8) | `44e98e8` |
| History and favorites grouped by local day (upstream `6fe07be`, #53 item 11) | `f896796` |
| History reprocess failure reason (upstream `552e881`, #53 item 10) | `dad27da` |
| Resumable update download (upstream `3710ff9` subset, #53 item 13) | `cbe5211` |
| Small perf from upstream `f38268d` (#53 item 15, #61): AudioContext pause, history SQL order, fewer context events, server audio batching, overlay update dedupe, mouse hook on demand | `68fb888` (PR #90), `e61b578` (PR #91), `c72caac` (PR #92), `2ccecaa` (PR #93), `72e4233` (PR #94), `a750cc1` (PR #96); debug counter and WebView2 memory declined by measurement |
| Dependency cleanup and single-source Rust defaults (upstream `c274583`): unused Tauri plugins and npm packages dropped, dead tar.bz2 model download path removed, defaults in `defaults.rs` checked against `defaults.ts` | `3139e04`, `584b257`, `1112637` (PR #99, merge `44e67e8`) |
| Doubao long recordings: replies read during recording, an early close or no result 15 s after the last packet is an error, one buffered retry with the full recording (Doubao only), hints for codes 45000081/45000002/55000031 (upstream `6c2ade0`, #101 item 1) | `e1d49aa`, `9a11b0b` (PR #102, merge `84aad5c`) |
| Context capture diagnostics and cast fallback (upstream `e9d1c7f`, #101 item 7): `Recording started` records the result, counts, depth and elapsed time without editor text; a failed TextPattern2 cast keeps walking TextPattern and ValuePattern; a distinct `text_pattern2_cast_failed` reason | `a36b11e` (PR #104, merge `4a7b2a4`) |
| Server-mode start no longer hangs when the WebSocket closes before opening: `connect()` rejects, a new connect cancels a queued auto-reconnect, the recorder leaves socket errors to the auto-reconnect and waits for a still-opening microphone before stopping it (upstream `d380ce5`, #101 item 3) | `20adf1d` (PR #103, merge `3bc6334`) |
| Qwen realtime one-shot recognition: a buffered `qwen_realtime` request now uses the realtime endpoint (server VAD off, a single commit, upload pacing by recording length) instead of the hard-wired `qwen3-asr-flash`; "Test connection" checks the same endpoint (upstream `daff313`, #101 item 2) | `f7eb41d` (PR #105, merge `883fcf1`) |
| Virtual default input bypass on Windows (upstream `243fc52`, #101 item 5): active capture endpoints are listed natively (`ROOT` enumerator, console/communications roles); the shared `resolveMicPlan` is used by dictation and the Audio settings test, keeps every explicit ID exact, and only for a confirmed virtual system default prefers the last confirmed working physical input, then the physical communications default, then the first reliably matched physical input; at most one retry after a permissioned open; picker cleanup `e0b376e` retained. `MicLevelMonitor`, macOS and saved-ID migration excluded | `7728e91` (PR #106, merge `1ec4050`) |
| Built-in hotword categories accept user words (upstream `6bd4e89`, #101 item 9): extras live in `builtinSetExtraWords`, are never filtered against current defaults, persist extras-first, share `resolveBuiltinSetWords`, and Reset is a two-click icon | `7854967`, follow-up `e28cd39` (PR #108, merge `149501a`) |
| Custom overlay wave theme (upstream `118b3c4`, #101 item 11): preset swatches or a picker, one color or an OKLCH gradient, dark-color brightening, settings export; `customWave` in every common payload, debounced canonical `#rrggbb`, one `DEFAULT_WAVE_THEME` and shared `isOverlayWidthPreset`; the theme-card fix is not taken | `5b0ffd2`, `7c3b393`, `13f16d7`, `1b29ae6` (PR #110, merge `7479916`) |
| Interface and overlay animations (upstream `9e44d26`, #101 item 12): sliding selection highlights, dialog fades, a drawn check mark, overlay width ease and content crossfade, a creeping progress bar with shimmer, breathing warnings; the fork adds an **Interface animations** switch instead of OS reduce-motion and fades the last waveform frame in place | `80df106` (PR #118, merge `7456008`) |
| App prompt rules collapsed by default and built-in AI preset rows aligned with the drag-handle column (upstream `f1ca819`, `5a026af`, #101 item 13) | `c593581` (PR #115), `5534caf` (PR #116) |
| Overlay AI processing label (upstream `d26abab`, #101 item 10): a sparkle and **AI processing** when the start-frozen run uses AI and meets the minimum, plain **Processing** otherwise; the decision is frozen with the run options; the fork has no late-result variant; the animations switch disables the pulse | `658d1c1` (PR #119) |
| Completed fork follow-ups: raw PCM history reprocess, direct Downloads copy, native base64 encoder, Qwen realtime finish retry, dialog Escape, overlay AI capability, timeout warning, sparkle color | `711d32f`, `ed51441`, `3c387c5`, `9a835db`, `5448921`, `0f7b834`, `368f9cc6`, `780ead2` |
| Gemini Live ASR and file transcription (fork implementation, PR #205) | `4c3e96f4` |
| Empty `llm.desktop` disables server AI (upstream `fa5a2a0`, #307 item 2) | `e7cfaf18` (PR #309) |
| Ask AI (fork implementation instead of upstream `0e89122`, #307 item 4): a spoken question on its own shortcut, answered in an overlay card through the existing `cloud_polish` command and the selected AI service, from the model's own knowledge. Not taken: `ai_ask` with web search, voice translation, push-to-talk removal | `796cd4b9`, `4e185ed8`, `fcd7cd16` (PR #312, merge `c65eaee1`) |
| Server without AI processing (fork implementation instead of upstream `b946c56` and `905125d`, #307 item 3): when the server reports `llm: false`, a one-time toast after raw text is inserted, a dismissible Home banner, truthful AI services page text and the server flag in the `ai.outcome` log. Not taken: the automatic switch to the user's own AI | `a32935dd`, `259f7600` (PR #310, merge `6449a33a`) |

## Partial

| Feature | What is missing |
| --- | --- |
| Qwen models | Qwen Audio 3.0 selectable fallback; Omni HTTP/chat profile. Legacy Omni aliases already resolve at runtime and old check models are handled on profile parse; verify whether saved-profile migration is still needed. |
| Late ASR result | Opt-in suppression shipped in `02866a8` (+ `5faade0`): within the existing 15 s grace, no automatic insertion; History saves when enabled and successful, otherwise the text is discarded. Suppressed results do not update personalization statistics. Upstream per-run Esc abandonment remains unported. |
| Recorder failure lifecycle | Cards done; upstream stuck-insertion watchdog intentionally skipped so far |
| Overlay live captions | Unconfirmed flicker risk when warning payloads lack `streaming`; verify visually before treating as a bug |
| Documentation | README does not list all cloud ASR providers; hotword docs stay generic |

## Deferred

| Feature | Reason |
| --- | --- |
| GPU device selection | Deferred 2026-10-02: only useful with 2+ GPUs, selector hidden on single-GPU machines, no live validation possible here; upstream patch and crate support are ready when needed |
| Paste effect verification | Deferred 2026-10-04 by choice. `WM_PASTE` reports message delivery, not observed text insertion; do not port upstream retries without separate approval and Windows evidence. |
| OpenAI Realtime ASR | Not ported; no real-key validation, so the fork keeps buffered OpenAI routes. Gemini Live is a separate fork implementation (PR #205). |

## Won't do

| Feature | Decision |
| --- | --- |
| Zhipu/GLM preset and forced GLM thinking | Reachable manually via OpenAI-compatible; forced reasoning rejected as risky for all providers |
| ASR catalog redesign / one-card-per-platform UI | Fork keeps its service-profile model (deliberate UX choice) |
| Upstream release metadata (versions, changelogs, highlights files; incl. 0.2.4 `14d342d`, 0.2.5 `cf88873`) | Fork owns versioning and release tooling |
| Upstream-only docs and assets (community links, Chinese README images, WeChat QR updates `2f805da`, `090124f`) | No functional value for the fork |
| Standard `input_audio` chat protocol (PR #78, `0ceba3e`) | Already the fork's only custom chat format (`455ebc6`); the DashScope data-URL chat variant stays out — Qwen/DashScope goes through the native Qwen providers |
| GitHub contributors list on About (PR #86) | Declined: hardcodes the upstream repo/API, no functional value; not planned even if merged upstream |
| Server reasoning config (skip temperature / `reasoning_effort`) | Declined 2026-10-17: server AI keeps its fixed temperature; no reasoning settings are exposed |
| OpenAI Chat Audio as a separate route (distinct from the custom OpenAI-compatible `chat` protocol) | Declined 2026-10-17: the per-profile `chat` protocol and the native Qwen providers cover this path |
| Local ASR: split long recordings at pauses and fall back to CPU after a GPU error (upstream `97bf4e1`, #53 items 7a/7b) | Declined 2026-10-25: guards against an integrated-GPU driver reset (TDR) nobody has observed in logs or reports; a large change with high conflict against the fork's GGUF integration. Revisit only on a real GPU-reset report |
| Corrupted database recovery at startup (upstream `3710ff9` subset, #53 item 12a) | Declined 2026-10-25: a corrupted database has never been observed (SQLite in WAL mode, no `malformed`/`corrupt` in logs); replacing the database automatically at startup adds data risk for a failure we do not see |
| Main window recovery: main-webview crash handling and window recreation (upstream `3710ff9` subset, `3079d94`, #53 item 12c) | Declined 2026-10-25: the main window has never crashed or failed to create; no log evidence |
| Full binary-IPC port (upstream `85c9e69`, #53): framed request bodies, raw PCM save, raw local/cloud transcription, binary diagnostics | Declined 2026-10-27: the native `Uint8Array.toBase64` encoder (#87, merged via PR #88 as `3c387c5`) removes the base64 cost without changing the IPC protocol, and the Rust side was not the bottleneck (26 ms vs 6 ms for 300 s); the outcomes that mattered are covered separately by #84 (raw PCM read for history reprocessing) and #86 (direct recording copy to Downloads) |
| Blob playback from upstream `85c9e69` | Declined 2026-10-27: playback stays on data URLs from `read_audio_file`; Rust encodes once per play, and an object URL would add manual `revokeObjectURL` on track change and unmount. `read_audio_file` is still needed by `asrCorrection`. Revisit only on reports of slow playback start for long recordings |
| Updater hardening from upstream `c405ccd` | Declined: the fork keeps its pinned URL, mandatory SHA-512, in-memory auth and no install-on-exit; the manifest version/hash binding and hash-to-install race remain separate follow-ups |
| Upstream website redesign and site updates (`18165da`; `f09af4c` macOS downloads) | Declined: the fork does not take the upstream site generator (`server/site/`) or its new pages (the backend still serves an older `server/web/index.html`); no functional value for the desktop app |
| macOS build (upstream `e190fe7`) | Declined 2026-11-21: the fork builds and releases Windows only (`publish-windows-release.yml`). The macOS-only hunks of later upstream commits (`bd47feb`, `243fc52`, `e9d1c7f`) are out of scope with it |
| Native tray menu (upstream `bd47feb`, `4fdeae9`) | Declined 2026-11-22: the hidden webview tray menu costs about 16 MB; the native menu does not justify the Tauri 2.11 update, losing the app theme, or Rust label codegen. `4fdeae9` fixes a native-menu bug the fork does not have |
| Settings dialog close button hover (upstream `5459631`) | Declined 2026-11-25: the fork has no `SettingsDialog.tsx`; the shared `Modal` already uses `hover:bg-accent` on `bg-card`, and the global `:focus-visible` rule draws a focus ring |
| Server-mode settings ASR test (upstream `a785d5c`) | Not applicable: the fork's server has no admission guard; `start` does not require `client_meta` or restrict the source, so the rejection cannot occur |
| Home stats refresh after dictation (upstream `6a6fbbe`) | Already handled in the fork: usage totals live in `usage_events`, and Home refreshes on `stats-updated` from the recorder (since `025151b`) |
| Overlay waveform frame drops (upstream `7074435`) | Already solved in the fork: the `f38268d` port (`68fb888`, PR #90) gates the ticker on frame arrival, so the upstream regression never landed |
| Recorder split (upstream `72b2ee8`) | Declined 2026-11-21: the fork's `RecorderOrchestrator` has diverged and is refactored on its own terms when a change needs it. The duplicated History writes were merged into one writer in fork PR #100 (`3a19f02`), which also fixed the timeout record's missing reason and a timed-out recording lost by a new start during the grace period |
| Upstream 0.2.6–0.2.7 release metadata, README/site, QR and Baidu updates (`da0ce94`, `91e7039`, `b544580`, `7adbab6`, `bcbfd43`, `0e89d78`, `a953068`, `d3644fd`, `c7f1136`) | Declined 2026-12-21: the fork owns versioning and release notes and does not ship the upstream site; documentation and QR updates have no app value |
| DeepSeek ASR (`cbbaa53`) | Declined 2026-12-21: another ASR fallback is not needed; the port would add a provider and pause chunking (~900 lines) with no hotwords, language selection or streaming |
| DeepSeek model rename and compat thinking (`70d6687`) | Declined 2026-12-21: default model presets are removed in the fork and the rename premise is not verified; the startup migration and the DeepSeek-host thinking fix are not taken |
| Qwen HTTP Omni system prompt (`3f8befc`) | Declined 2026-12-21: the fork has no HTTP Omni runtime provider; `buildCloudAsrExtra` already centralizes Omni instructions |
| AI provider switch key (`da54a0a`) | Already handled by `applyProviderSwitch`/`blankProfile`; no confirmed bug remains |
| xAI Grok ASR (`303a7dd`) | Declined 2026-12-21: the provider is not needed; the live WebSocket path is unverified upstream and a REST-only port would leave unused surface |
| Update-card and Claude cleanup fixes (`f260b08`) | Declined as a bundle: the translucent update window does not exist in the fork, the custom-model reset is already covered, and the `temperature` retry is not taken |
| Push-to-talk restore (`2b86140`) | Declined 2026-12-21: the fork never removed push-to-talk; only the mutual shortcut-conflict check was noted |
| Cloud ASR language selector (`f3266de`) | Declined 2026-12-21: the fork already has one unified `speechInput.language`; a second cloud-only setting would duplicate the source of truth |
| Overlay monitor-follow, installer progress and compatibility bundle (`377dd56`) | Declined as a bundle; the useful lost-keyup, Ollama `think`, OpenAI-parameter and optional overlay/installer parts stay untaken |
| Updater downloaded-waiting state (consent-based updater card) | Declined: the fork updater intentionally has no ready/downloaded-waiting phase; `autoUpdate.ts` documents the decision and `UpdateDialog` shows only installing |
| Server hallucination guard and punctuation/repeat fix (upstream `be0905e`, #307 item 1) | Declined 2026-12-21: post-ASR VAD/text heuristics with unvalidated thresholds in the upstream-only Python server, which the fork does not develop; the punctuation regexes are server-only too and are not ported with it. A client-side speech gate stays a separate decision |
| Voice-action settings collapse (upstream `e1e6841`, #307 item 5) | Declined 2026-12-22: the fork has no voice-actions settings section; Ask AI has a single shortcut field, so there is nothing to collapse. The equal shortcut-input width is not taken either |
