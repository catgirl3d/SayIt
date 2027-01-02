# SayIt Changelog

Release history and notable changes for SayIt.
Sections are ordered by version, newest first.
Ukrainian translation: [CHANGELOG.uk.md](CHANGELOG.uk.md).

## v0.4.4 (unreleased)

### Added
#### Interface
- French interface language: choose Français in Settings → General, or let SayIt follow a French system language.

#### Ask AI and Translation
- Ask AI and Translate can each use their own AI provider: pick one on the feature's page. By default, both use your active AI provider, and the page shows its model. Translate no longer changes together with the custom model for selected text. If you had set that model, Translate keeps using it until you choose another.

#### Speech Recognition and Models
- OpenRouter transcription now includes MAI-Transcribe 2.5 and Fish Audio Transcribe 2 Pro (free). The retired MAI-Transcribe 1.5 and Fish Audio Transcribe 1 are gone; a profile that used one of them switches to OpenAI GPT-Transcribe and needs to be tested again.
- GigaAM Multilingual v2 is now available for local dictation in 21 languages, including Russian, English and German. Choose between two download sizes, 444 MB and 789 MB, both with built-in punctuation.

### Changed
#### Ask AI
- The Ask AI page now explains in plain words what the model may not know, since it answers without searching the web.

#### Computer subtitles
- The Computer subtitles page is simpler. The recognition engine and the translation provider are now two dropdowns in one line under the languages. The engine list shows your downloaded models and cloud services together, and "Auto" names the engine it follows.
- Deepgram Flux live subtitles now use Flux STT v1.5, which adds Ukrainian and Chinese to Russian, English, and German, at the same price. Existing Deepgram Flux services switch to v1.5, and their previous connection test results are cleared.

#### AI Providers
- The app now says "AI provider" everywhere. Before, some pages and messages called the same thing an "AI service".

#### Speech Recognition and Models
- Gemini transcription now uses Gemini Transcribe 1 by default. Gemini 3.5 Transcribe remains available as another model in the settings, and existing selections of it are kept.
- Gemini Live now uses Gemini Transcribe Live 1. Existing Gemini Live services switch to the new model, and their previous connection test results are cleared.

## v0.4.3 — 2026-12-28

### Added
#### AI Processing
- In Server mode, when the server doesn't provide AI processing but AI processing is on, SayIt now says so: a short notice after the text is inserted and a banner on Home that leads to AI services. The AI services page no longer claims that the server does the AI processing in that case.
- Context awareness now works in Notepad++. When you dictate, SayIt takes the text around the cursor into account. If you select text and say a command such as "translate", SayIt replaces the selection with the result. For column selections, multiple selections, read-only files or ANSI-encoded files, SayIt shows the result in a card instead.
- The tray menu now shows the active AI processing preset; click it to pick another from a compact list, for example to switch from cleanup to translation without opening the main window. Presets that have a shortcut show it in the list. The eye button next to a preset on the AI processing page hides it from the tray menu unless it is the active preset, and hidden presets keep their shortcuts.

#### Computer subtitles
- Computer subtitles can use their own speech recognition, separate from dictation: choose Auto (follow the Voice engine), a downloaded local model, or a cloud service in the new Recognition engine selector. Auto shows the engine that subtitles will follow.
- Computer subtitle diagnostics now record why a phrase was dropped or shown untranslated, including audio gaps and recognition failures.

#### Ask AI
- The new Ask AI page lets you ask a question by voice with a shortcut. You hold the shortcut while you speak, then release it, and SayIt shows the answer from your AI service in a card with formatted paragraphs and lists, without typing anything into the app you're using. The question and answer are saved in History, and the page lists your recent answers. If a recording was saved, a play button next to the answer shows the recording length. The model answers using its own knowledge, without searching the web.

#### Translation
- The new Translate page translates selected text in any app with a shortcut, using your AI service without needing to speak. You can choose a target language and a second language for text that is already in the target language. SayIt replaces the selection with the translation or shows it in a card when the text can't be edited. The original and the translation are saved in History, and the page lists your recent translations.

### Changed
#### AI Processing
- Shortcuts that switch AI presets are now easy to find: set them right in the preset list on the AI processing page, or on the Shortcuts page. Before, the field was hidden in the preset editor.

#### Computer subtitles
- The output device for computer subtitles is now chosen in the page's Settings card instead of the main start row.

#### Speech Recognition and Models
- Canary 1B v2 is now recommended for Ukrainian.

#### History
- Opened History entries are easier to read. Less common actions, including Delete, are now in the "More actions" menu. SayIt shows the raw transcript only when it differs from the entry's final text. The play button shows the length of the recording.
- SayIt now asks for confirmation before it deletes a History record, and tells you if the deletion fails.

### Fixed
#### AI Processing
- When your AI service fails to edit selected text, the notice now says that the selected text was left unchanged. Before, it claimed that unprocessed text had been inserted.
- Commands for selected text, such as "translate", now also work on text you can't edit, for example on web pages and in chats. The result appears in a card that stays until you close it. Before, SayIt often missed such a selection, and nothing visible happened.
- Commands for selected text are now always processed by AI, even when "Skip AI processing for short speech" is on.
- With context awareness on, SayIt no longer types over a selection of more than 6,000 characters, which is too long for a command such as "translate". The selected text stays as it is, and a card shows what you said, so you can copy it.
- The notice about a switched AI preset now shows the preset's name in your interface language, and says so when AI processing is off.
- SayIt now warns you when the shortcut you choose for an AI preset is already used for push to talk or for turning AI processing on or off.
- The tray menu now keeps a fixed size while switching between its views, follows the "Interface animations" setting, and uses the app's scrollbar.

#### Computer subtitles
- When Windows reports a brief audio glitch, computer subtitles no longer flicker or drop the phrase in progress. If no audio was lost, SayIt ignores the report and doesn't restart live subtitles. If there was a gap in the audio, SayIt still shows subtitles for what was said before the gap.

#### Self-hosted Server
- A server with an empty AI provider setting now reports AI as unavailable instead of enabling it from API keys found in the server environment. An explicitly disabled AI setting stays disabled.

#### Desktop Client
- The icon chosen in Appearance now also works in the installed app: before, the taskbar kept showing the icon with the dark square. The choice applies to the Start menu, desktop and pinned taskbar shortcuts too.
- Dictation starts faster even when the app you're dictating into is busy. The overlay appears and the ready tone plays right away. SayIt keeps your first words and starts recognition as soon as it has the app context it needs.
- Shortcuts with a letter can now be set while a Ukrainian or another non-Latin keyboard layout is on, and so can shortcuts with Shift and a digit. Before, SayIt said that another program may already use the combination.
- Holding a registered shortcut no longer keeps a CPU core busy.
- When usage statistics are restored or rebuilt from History, saved translations are no longer counted as dictations.

## v0.4.2 — 2026-12-19

### Added
#### Computer subtitles
- Deepgram Flux is now available for live computer-audio subtitles in Russian, English, and German.

#### Speech Recognition and Models
- ElevenLabs Scribe v3 is now available for cloud transcription of recorded audio.
- Soniox is now available as a cloud speech recognition service for dictation and file transcription. It supports automatic language detection (Auto), Russian, Ukrainian, English, German, and Chinese. All you need is a Soniox API key. On the Files page, SayIt sends audio to Soniox in 5-minute fragments by default. You can choose a shorter duration in the Fragment duration selector.
- Local speech recognition now uses transcribe.cpp 0.6.0, which adds support for five newer GGUF model checkpoints.
- The new GigaAM v4 model recognizes Russian and English and makes fewer errors than GigaAM v3. Like its predecessor, it automatically adds punctuation.
- Parakeet Ultra is a retrained Parakeet TDT v3 with lower error rates across the same 25 European languages; it is the better choice in the Parakeet family.
- Nemotron Labs Unified 0.6B is a new NVIDIA model for 25 European languages with higher English accuracy than Nemotron 3.5. It is an addition rather than a replacement: Nemotron 3.5 still covers more languages.
- Canary 1B v2 is a new model that supports 25 European languages.
- Cohere Transcribe 2 Nano is a new compact model that supports 14 languages. It offers high recognition accuracy for English and supports Chinese, Japanese, and Korean.
- The older GigaAM v3, Parakeet TDT v3, and Nemotron 3.5 models remain available.

#### Desktop Client
- You can now use Gemini Live for live captions. Text appears as you speak.
- In Appearance, you can now choose a dark square background or no background for the running app's taskbar icon. The Start menu and desktop shortcuts still use the built-in icon.

### Changed
#### Desktop Client
- The Diagnostics page no longer checks Groq Whisper, MiMo, Qwen3-ASR-Flash, or Deepgram automatically when it opens or refreshes, because each check sent a short audio clip that the provider may bill. Run their connection test from the ASR settings instead.

#### AI Providers
- The AI service editor now shows recommended models even before you enter an API key. Once the service address and key are available, SayIt loads the model list automatically and remembers it the next time you open the editor. Each model now appears in a compact row showing both prices. You can still refresh the list manually from its header.
- The AI service editor now shows a small result indicator next to the connection test button. Click the indicator to see the details. Save remains disabled until the settings or the test result changes.

#### Speech Recognition and Models
- For transcription through OpenRouter, you can now choose xAI Grok STT 2.0 (`x-ai/grok-stt-2.0`), NVIDIA Nemotron 3.5 Transcribe (`nvidia/nemotron-3.5-transcribe`), Qwen Audio 3.1 ASR Flash (`qwen/qwen-audio-3.1-asr-flash`), and Google Gemini 3.5 Transcribe (`google/gemini-3.5-transcribe`). SayIt no longer lists Qwen ASR Flash 2026-02-10 (`qwen/qwen3-asr-flash-2026-02-10`) or xAI Grok STT 1.0 (`x-ai/grok-stt-1.0`) because OpenRouter no longer offers them.
- Local speech recognition now uses one CPU thread per physical core, and while a local model is loaded SayIt runs on one logical processor per core. This speeds up local models that do part of their work on the CPU on processors with Hyper-Threading, such as 4-core/8-thread CPUs.
- Local speech-recognition models are now grouped into families with compact variant selectors and language-support badges, so the expanded model list is easier to browse.

#### Hotwords
- Dictionary terms now reach Grok STT 2.0, Nemotron 3.5 Transcribe, and Gemini 3.5 Transcribe through OpenRouter. Qwen Audio 3.1 ASR Flash transcribes without dictionary terms.

### Fixed
#### Computer subtitles
- If a network problem interrupts live speech recognition for computer subtitles, SayIt now reconnects automatically without ending the session. Speech during reconnection is skipped.
- After a Deepgram Flux connection drops, live computer-audio subtitles can be stopped and started again without restarting SayIt.
- If live recognition for computer subtitles fails during a session or cannot start because of a specific provider error, the subtitles window now explains the problem in your interface language. For example, it can tell you that the API key was rejected, the provider is unreachable, or the request timed out, instead of showing a raw technical error or a generic "not ready" message.
- Computer subtitles with Doubao or a streaming Qwen model no longer open an extra, unused connection to the provider for every phrase.

#### Desktop Client
- The tray icon now follows the Windows taskbar theme, so it stays readable on a light taskbar and switches as soon as the theme changes.
- The app icon on the taskbar, in the Start menu and on shortcuts is now on a dark rounded square, so it stays readable on both light and dark themes.
- The support bundle no longer marks every recording as a provider timeout. Each provider failure now has a separate entry with its error code and an indication of whether it occurred during speech recognition or AI processing. The summary counts these failures separately from errors shown in the app. Even long logs retain the latest events without letting routine activity push out older errors and warnings. The bundle also includes events related to the recording hotkey, connections, updates, WebDAV sync, local recognition, and history.
- In server mode, the speech recognition test now explains why the connection failed. If the server does not respond in time, SayIt reports a timeout. If the WebSocket connection fails, it reports that the server is unreachable. These messages replace the generic "Connection failed." message in all interface languages.
- When a speech recognition or AI connection check fails on the Diagnostics page, it now shows a readable reason with the provider's original message below it, instead of an internal code such as `sayit_error:provider_bad_key`.
- If speech recognition fails on the server during dictation, SayIt now reports the recognition failure instead of "Connection failed." History keeps the same reason. If speech recognition is unavailable on a self-hosted server, SayIt now reports that explicitly.
- The microphone test in Audio settings now opens the microphone with the same input settings as dictation. With a fixed boost level it no longer adds the browser's automatic gain and echo cancellation, so it can report a quieter signal than before — the one SayIt actually records.
- Changing the microphone boost while the test in Audio settings is running now takes effect right away, and the test's level bars show how loud the signal is instead of stretching every signal to a similar height.
- In server mode, SayIt no longer disconnects from the server if recording fails to start, for example because the microphone cannot be opened. Pressing the hotkey again starts a recording instead of showing a server disconnection message.
- With "Mute system audio while recording" on, the computer no longer stays muted after you quit SayIt or shut down Windows during a recording, or after the output device changes during one.
- If a hands-free recording fails to start, for example while a local model is transcribing a file, the push-to-talk key now keeps working. Previously, SayIt ignored it until the next hands-free recording.
- If the microphone is disconnected or access to it is blocked, SayIt now tells you that the microphone is unavailable when you try to record. Previously, it only showed "Recording couldn't start".
- A provider error that arrives after a dictation has already settled no longer replaces the inserted text or the "No speech detected" result, and no longer creates a duplicate failure record.
- Usage statistics now attribute a completed dictation to the processing mode used for that recording, even if you switch modes before a delayed result arrives.

#### AI Providers
- You can now test a local Ollama service in the AI service editor before saving it, even without entering a model name. Saving no longer triggers a missing-model warning. Connection test results, including those from "Test all", show "Default model" instead of a blank name.
- Switching an AI provider in the service editor no longer clears the model ID you entered.
- Connection tests for reasoning models such as Groq GPT-OSS and Muse no longer fail with a truncated-answer error. SayIt now requests a higher output limit to allow for reasoning before the answer. If the provider rejects that limit, SayIt retries with a lower one.
- The default output limit for AI cleanup has been increased, so responses to long dictations are less likely to be cut short.
- An AI profile card now says when the provider replied but the answer was cut short or empty, instead of presenting it as a connection failure.
- If a model rejects the selected reasoning level, SayIt now says which levels the provider accepts instead of showing a connection failure.
- If the server returns invalid JSON, such as a proxy's web page, the Ollama or OpenAI-compatible connection test now fails instead of reporting success or an empty answer. If an Ollama model returns no visible answer or only its reasoning, SayIt now warns that the answer is empty, just as it already does for OpenAI-compatible services.
- The details of a successful AI connection test show the model's reply again.

#### Speech Recognition and Models
- If local speech recognition fails during dictation, computer subtitles, or a recognition test in Settings, SayIt now reports the local recognition failure instead of "Connection failed." It suggests choosing another local model or changing the hardware acceleration settings. History shows the same reason for failed local dictations.
- The local recognition test in Settings now runs with the selected hardware acceleration, as dictation does, instead of always choosing it automatically.
- If a speech recognition or AI provider rejects an invalid request (HTTP 422), SayIt now explains the error and suggests checking the model, language, and other settings instead of reporting a connection failure. During file transcription, SayIt no longer resends the same fragment twice.
- If a cloud speech recognition or AI provider returns HTTP 402, SayIt now reports insufficient credit. During file transcription, it no longer resends the affected fragment twice. A provider's HTTP 408 response is now identified as a request timeout, and an ElevenLabs "not found" response indicates that the model could not be found. Previously, all three cases were reported as connection failures.
- If Gemini Live rejects an API key, denies access, or cannot find a model, SayIt now reports the specific cause instead of saying that the service is unreachable or the connection failed.
- SayIt now accepts only complete transcription results from Gemini Live. If the session ends without a complete result, SayIt transcribes the full recording with Gemini 3.5 Transcribe instead of returning partial or empty text.
- If a cloud speech recognition or AI provider does not respond in time, SayIt now reports a timeout instead of saying the service is unreachable. During file transcription, SayIt no longer resends the affected fragment twice.
- When a live speech recognition service rejects the connection with an HTTP error that does not name a specific cause, such as a server error, SayIt now reports a failed connection instead of suggesting a network or proxy problem.
- Errors from cloud speech recognition and AI providers are no longer shown as a rejected key, a missing model, a timeout, or a rate limit just because the provider's request ID or reply contains a number such as 401, 404, or 429, or a word such as "quota", "unauthorized", or "timeout". SayIt now goes by the HTTP status the provider actually returned and the error type it has already identified, and reads the wording of the reply only when the status alone does not settle the cause.
- If a model download fails and you choose another source for the retry, SayIt now uses the newly selected source instead of the previous one.
- When SayIt re-downloads a model file automatically after a failed integrity check, the model card no longer shows a download error with Retry buttons while the new download starts.
- If an error occurs during Qwen streaming recognition (Qwen3-ASR realtime, Qwen Audio streaming, or Qwen-Omni realtime), SayIt now reports the specific cause instead of a connection failure. This includes overdue payments, rate limits, exhausted quotas, missing or disabled models, and rejected settings.
- SayIt now explains why Doubao rejected a request: invalid parameters, empty audio, an unsupported audio format, or a resource that is not enabled for the account. Previously, these errors appeared as rate limits or connection failures. File transcription now stops without retrying in these cases.
- If Qwen3-ASR realtime or Qwen Audio streaming returns some text and then fails, disconnects, or times out, SayIt no longer saves the partial text as a complete dictation. The same applies when Qwen3-ASR realtime cannot recognize part of the speech. SayIt resends the entire recording and shows an error if that attempt also fails. File transcription no longer accepts incomplete Qwen results for individual fragments either.
- Streaming recognition with Doubao and Qwen (Qwen3-ASR realtime or Qwen Audio streaming) now has separate time limits for connecting, sending audio, and finishing recognition. If the service stops responding during dictation, SayIt submits the entire recording for recognition instead. Streaming remains available for subsequent dictations without having to switch modes. The same per-step time limits also apply when processing a complete recording, testing recognition in Settings, or transcribing files.
- If Volcengine rejects a request, for example because a resource is not enabled for the account, the Doubao flash connection test now fails with the same explanation as speech recognition instead of reporting success. If Volcengine identifies a recording as silent, SayIt shows "No speech detected" during dictation and skips the silent fragment during file transcription without reporting an error.
- If the Deepgram Nova connection drops, for example because of a network interruption, live subtitles now stop without an error and can be started again without restarting SayIt. Subsequent dictations with Deepgram use streaming again instead of uploading the entire recording.
- If a Deepgram request times out before any text arrives during dictation, SayIt now reports a timeout instead of showing "No speech detected".
- When Qwen-Omni recognition loses its connection before it finishes its answer, SayIt now reports the error instead of keeping the text recognized so far as if the whole recording had been recognized.
- The Qwen 3.5 Omni Plus and Omni Flash service cards now show the same model ID that SayIt sends in recognition requests and saves in History.
- The connection tests for Gemini transcription and OpenAI-compatible speech recognition now give up after 15 seconds, like the other providers, instead of waiting up to two minutes for a server that does not answer.

#### Security
- SayIt now ignores HTTP redirects for MiMo speech recognition, Doubao batch transcription, and MiMo AI requests. This prevents redirects from forwarding the provider's API key and the submitted audio or text to another server. For other AI providers, SayIt still follows redirects from the configured service addresses.

## v0.4.1 — 2026-12-09

### Added
#### Desktop Client
- German is now available as a speech language for dictation, file transcription, computer subtitles, and the recognition test, alongside Auto, Russian, Ukrainian, English, and Chinese.
- The About page now lets you browse the release notes of earlier versions, including offline.
- No background recording: the new "Faster recording start" option in Audio settings keeps the microphone ready in Windows after your first dictation, so later recordings start about 0.1 s sooner. It is off by default; SayIt receives no sound until you press the hotkey, and Windows does not show the microphone as in use. Bluetooth headsets are left alone, so their sound quality does not change.

#### Computer subtitles
- Computer subtitles can use their own recognition and translation services instead of the current Voice engine and active AI service. Both choices stay locked for the session and apply from the next start.

#### AI Providers
- Reasoning effort is now selectable for the generic OpenAI-compatible preset, OpenRouter, Groq, DeepSeek, and Qwen, in addition to OpenAI and OpenCode Go. No reasoning effort is sent until a level is chosen, so an untouched generic preset behaves as before; DeepSeek and Qwen enable thinking for a selected level and keep it off when "none" is chosen.

### Changed
#### Desktop Client
- With the ready chime on, the first dictation after SayIt starts no longer waits up to about a second before the overlay appears and recording begins: the chime's audio output is now prepared in the background shortly after launch.

#### Hotwords
- Dictionary terms now reach supported speech providers through their native vocabulary and keyword features: Gemini 3.5 Transcribe custom vocabulary, OpenAI `gpt-transcribe` keyword hints, and keyterms for supported OpenRouter models, instead of relying on AI processing to correct them.
- Deepgram dictionary terms are now capped at 100 terms, and the Dictionary blocks changes that would exceed the shared 500-token budget; its support table lists both limits.
- Groq Whisper now sends dictionary terms in a prompt hint kept under Whisper's 224-token prompt limit; the hint can improve spelling but does not guarantee it, and terms that do not fit are skipped.

### Fixed
#### Desktop Client
- In the model picker, the sort bar now appears only when the loaded provider reports output token prices. For providers without prices the list stays in name order instead of offering price buttons that changed nothing.
- The "Interface animations" switch now also turns off the fade-in of the overlay and the import-complete notice.
- When a specific USB microphone is selected, or SayIt picks one instead of a virtual default input, and it is muted in Windows, the overlay now shows "Microphone is muted". The browser adds a hardware ID to such device names, so SayIt could not find the device and skipped the check.
- The overlay no longer jumps up or to the side for a moment when the Live captions bubble or the microphone name appears, when recording stops, or when an error or recognized-text card replaces processing. The overlay window now keeps one size for the whole dictation.
- Server announcements on Home are now shown only in Server mode, not in Local or Cloud API modes.
- An existing Doubao profile now infers the correct console from its saved App ID during migration, so its key keeps working after the update.

#### AI Providers
- Custom AI cleanup and live subtitle translation now reject a response that the provider reports was cut off by the output token limit, instead of inserting or settling partial text. Reasoning tokens can consume the same output budget on providers that count them against it, so a truncated cleanup no longer replaces the raw recognition text: the truncation is reported and the original text is kept.

#### Security
- After an in-app update from an earlier version, SayIt no longer stops on its first start with an error about `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` and `ignore-certificate-errors`. Earlier versions passed that switch on to the updated app; SayIt now recognizes this leftover and starts with certificate checks on. Any other value with that switch still stops SayIt with the error.

## v0.4.0 — 2026-11-26

### Added
#### Desktop Client
- The overlay waveform has a new "Custom" theme in Settings → Appearance: pick a color from the presets or with the color picker, as one color or a two-color gradient. The colors are included in the settings export. Colors too dark for the black overlay are brightened, and the settings page shows the brightened color.
- When AI processing is on for a dictation, the overlay's processing circle shows a small sparkle instead of the three dots. Recordings skipped by "Skip AI processing for short speech" keep the dots, and Server mode keeps them when the server reports that its AI is off.

#### Hotwords
- Built-in hotword categories now accept your own terms. An add field appears under each enabled built-in category, the terms follow that category's switch, survive restarts, and are included in the hotword export.

### Changed
#### Desktop Client
- SayIt no longer ships with a built-in server. Earlier builds sent speech, announcement requests and recognition corrections to the upstream author's trial server (`sayitapp.site`) by default, which this fork does not run or control. Fresh installs now start in Local mode, and the welcome guide has a new step to choose and set up Local mode (including the model download), Cloud API, or your own server; its test step now works in any mode once that mode is ready.
- If you used the default server, or saved an address on its domain, SayIt removes that address. In Server mode, SayIt then asks you once to choose Local or Cloud API and opens Voice engine settings to finish the setup; dictation may not work until you choose. In Local or Cloud API mode nothing else changes. If you entered your own server address, SayIt stays in Server mode and nothing changes. You can still enter any server address in Settings → Voice engine.
- Without a server address, announcements and recognition-correction submissions are turned off and SayIt sends no requests to a SayIt server. This includes Local and Cloud API modes, which used to fetch announcements from the trial server. In the server settings, "Restore default" becomes "Clear address" when the build has no default address. A saved address on the former trial server's domain is removed at every launch, and that domain can no longer be saved in the settings.
- Clicking the mode indicator at the bottom of the sidebar now opens Voice engine settings for the current mode.
- The Nunito font used by the title bar, the welcome guide and the About page is now bundled with the app instead of being fetched from Google Fonts. The interface keeps its font offline, and starting the main window no longer sends a request to Google.
- Selection highlights now slide between options in radio groups and the History All/Starred filter, the sidebar marks the current page with an accent bar, and a page you open slides in slightly from below or above, depending on whether it is lower or higher in the sidebar. Dialogs fade in and out, and the "copied" check mark draws itself. In the overlay, the pill eases to its new width while its content crossfades, and the processing progress no longer stops full and frozen when processing takes longer than estimated. Recording warnings breathe instead of flashing.
- Appearance has a new "Interface animations" switch that turns these animations off; loading spinners keep spinning. The Windows "Animation effects" setting no longer turns off SayIt's animations; use this switch instead.
- When a recording starts, the overlay now fades in as a small circle that smoothly stretches into the pill with its outline intact, instead of popping in and snapping open. It no longer flashes the previous recording's pill or the processing label first. With "Interface animations" off, the pill appears at full width right away.
- When you stop, the pill closes back into the circle and a ring around it shows the processing progress. A notice such as "No speech detected" stretches out of the circle, and once the text is inserted the ring closes and the circle fades away. The overlay no longer jumps sideways when a notice replaces processing or when a new recording starts while a notice is shown. With "Interface animations" off, the overlay hides at once.

#### Hotwords
- The Reset button of each built-in hotword category is now a small icon that asks for a second click and only appears while the category's list differs from the defaults.

#### AI Processing
- Settings now dim AI-dependent controls when AI processing is off and explain why. "Send hotwords to the AI prompt" and context awareness keep their saved choice but are disabled; presets and per-app rules stay editable; the AI providers page explains that saved services are not used for automatic processing while keeping them editable and testable. In Server mode, the note makes clear that a service chosen for selection editing can still be used.
- Per-app prompt rules on the AI processing page now start collapsed: they no longer expand when the page opens or when a rule's switch is turned on or off; click a rule's header to expand it.

### Fixed
#### Desktop Client
- Dictation hotkeys no longer stop responding until restart when setting up a recording fails. The recorder shows "Recording couldn't start", returns to idle and releases its start lock, so the next press begins a new recording. If part of the keyboard hook crashes, it now recovers instead of breaking every later shortcut.
- In Server mode, a recording no longer gets stuck on "waiting" with the microphone open when the connection to the server drops right as you press the hotkey. The start now fails with "Recording couldn't start", hotkeys keep working, and SayIt keeps reconnecting in the background.
- If SayIt uses the Windows default microphone and sees that it is a virtual device, dictation and the microphone test now switch to a real microphone, if SayIt can find one. It tries the last real microphone that worked, then the Windows communications microphone, then any other real one. The overlay and the Audio & Mic page tell you when this happens. A microphone you chose yourself is never replaced, and a silent virtual microphone gets its own warning.
- Context awareness now finds the editor text in more applications. When an application advertises a text interface that cannot actually be used, SayIt tries simpler ones on the field and its parent elements instead of giving up. The recording log now records whether context was captured or why it was not; the editor text itself is still never logged.
- Inserted text no longer shows up in Ditto's clipboard history. The clipboard write now also carries the "Clipboard Viewer Ignore" format that Ditto honors, alongside the existing Microsoft markers, and restoring the previous clipboard after a paste gets the same treatment.
- An interrupted update download can now be retried without starting over. The partial package is kept for the current session and the next attempt resumes it with an HTTP Range request; a package that fails its SHA-512 check is discarded.
- If you stop a recording within a few seconds after the maximum-duration warning appears, the overlay no longer switches back to the recording display during processing.
- Pressing Esc while a dropdown is open inside a settings dialog (the AI provider and cloud recognition service editors) now closes only the dropdown. Before, it closed the whole dialog and discarded the unsaved changes.
- In dark themes, a switch that is off no longer blends into the card behind it: its track is now lighter. This applies to the switches in Settings, the AI toggle in the title bar and the tray menu.
- Diagnostics no longer drop log entries from the repeated hour when daylight saving time ends. An ambiguous local timestamp is kept and compared using either occurrence, so the support bundle keeps the whole hour and recent events are not reported an hour older than they are.

#### AI Processing
- Drag handles are now always visible in the AI presets list, and built-in rows line up with custom rows when custom presets can be reordered.

#### Speech Recognition and Models
- Long Doubao recordings no longer fail or come back cut short. SayIt now reads Doubao's replies while it is still recording, so they no longer pile up and stall the connection. If the stream still breaks before the final result, or no result arrives within 15 seconds after the recording ends, the full recording is sent again once instead of returning partial text, so you no longer have to retry from History. The resend uploads the audio again, so the provider may bill it twice. Volcengine error codes 45000081 (stalled upload), 45000002 (empty audio) and 55000031 (overloaded) now get specific explanations.
- Long Qwen Omni recordings no longer fail when the upload exceeds the provider's realtime speed limit. Recordings up to about 55 seconds are still sent immediately; longer ones are sent at a steady 2 MB/s from the first byte (about 2 extra seconds for 99 seconds and about 4 seconds for 3 minutes), and a speed-limited upload is retried once at the steady rate. The retry never concatenates transcripts and reports a speed-limited cut-off as an error instead of returning truncated text. A retry sends the audio again, so the provider may bill that request twice.
- Qwen `qwen3-asr-flash-realtime` profiles are now always recognized by the realtime model. With live captions off, when the live connection did not open, and in History reprocessing or file transcription, the recording used to be sent to `qwen3-asr-flash` instead, and the connection test also checked that model. The recording is now sent to the realtime endpoint after it ends, using the speech language and WorkspaceId from the profile, and the connection test checks the realtime endpoint. If a live Qwen session fails when it finishes, the complete recording is sent once to the same realtime endpoint instead of losing the result; the provider may bill that resend as a second request.
- Downloading Fun-ASR MLT Nano and Whisper Large v3 Turbo no longer stops with a size or checksum mismatch. Upstream re-exported both files (metadata refresh), and the catalog now pins the current sizes and SHA-256 values, so these downloads verify again.

#### History
- Starting a new recording within 15 seconds of a processing timeout no longer discards the timed-out recording. It used to be lost without a card or a History entry; it is now kept in History for retry.
- A recording whose processing timed out now shows "Recognition took too long" as its reason in History. The entry used to have no reason and looked like a plain "No speech detected".
- A failed "Transcribe again" attempt in History now shows the reason on the entry instead of silently stopping, and says when the recording file is gone.
- History reprocessing now reads the recording's WAV file properly instead of assuming a fixed header layout, and reports a damaged, unsupported or empty recording before anything is sent to the speech engine.
- History now lists day groups newest first by the real date, under both All and Starred. The groups used to be sorted by their translated labels, so after a month change an older day could sit above the newest one, English months followed alphabetical order, and days within a month could be out of order ("October 9" above "October 13").
- Downloading a recording from History now copies the file straight to Downloads, and a file with the same name already there is reported instead of overwritten. Downloaded files keep their `sayit_<date>.wav` names.

#### Performance
- Long dictations now freeze the window much less and paste sooner. SayIt converts each recording before saving it to History, and also before transcription in Local mode and in Cloud API engines that upload the whole recording. For a 2.5-minute recording, each conversion took about 900 ms and now takes a few milliseconds. Older WebView2 versions use a slower method that is still much faster than before.
- Saving a dictation to history and deleting a history record no longer rewrite the older records. With thousands of saved records, saving used to add tens to hundreds of milliseconds before the text was inserted (about 90 ms at 5,000 records and 650 ms at 20,000 in a benchmark) and megabytes of database writes per dictation; it now takes a few milliseconds even at 20,000 records.
- The hidden recording overlay no longer keeps animating while SayIt sits in the tray. From launch until the first dictation, the overlay's waiting dots kept running in the hidden window and used about 15% of a CPU core in a measurement (about 3.5% in the overlay and 12% in the graphics process). Animations now pause while the overlay is hidden and resume when it appears.
- SayIt no longer runs a mouse hook when none of its shortcuts uses a mouse button. The hook saw every mouse movement: at 1,000 movements per second, the rate of a typical gaming mouse, it used about 1–2.5% of a CPU core in a benchmark while the mouse was moving. It is now installed only when push-to-talk, hands-free or the AI toggle is bound to the middle or a side mouse button, and when you record a shortcut in Settings.
- SayIt no longer keeps an audio context running after the ready sound. From the first recording until exit it used about 1% of a CPU core while idle; the context is now suspended once the tone has played and woken when the next recording attempt starts, so the sound is not delayed. If you record repeatedly, nothing else changes.
- SayIt no longer reads the focused control of other applications every time focus moves between controls. It now reacts only to foreground window changes, and only while the overlay is visible, to keep the overlay above other always-on-top windows.

#### Security
- HTTPS and secure WebSocket requests from the desktop now validate server certificates instead of bypassing checks globally. A saved custom HTTPS server can still use a self-signed certificate: the exception covers its hostname on any port. The exception does not authenticate the server, so an invalid or substituted certificate on that hostname can still be accepted.
- If the `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` environment variable contains a switch that turns certificate checks off, such as `--ignore-certificate-errors`, SayIt now shows an error and does not start.
- The desktop window now runs under a Content Security Policy, and its frontend permissions are reduced to the events and main-window actions it actually uses: window controls, dialogs and opening links. File, clipboard-manager, autostart and global-shortcut permissions are no longer exposed to the WebView; those features keep working through Rust and the WebView clipboard.
- Recording commands now accept only local absolute paths to `.wav` files directly inside the app's audio folder. A crafted recording id or a history path can no longer create, read, or delete files outside that folder; a path outside, including UNC, device, verbatim, or relative paths, is reported as missing, and deleting it does nothing.
- Saving a support bundle now copies only a `.zip` that exists directly in the app's diagnostics folder and only to a `.zip` destination. The command no longer accepts an arbitrary source file, so it cannot be used to copy and then delete an unrelated file, and it cannot write the archive under an executable extension.
- Export commands now accept only the formats they actually produce: `json`/`csv` for text exports and `zip` for archive exports. An unsupported extension is rejected before any folder or file is created, so an export cannot be used to place a `.bat`, `.exe`, or other executable file.

#### Backup and Restore
- SayIt now restores a full backup only if it holds `backup.json` and, optionally, plain `.wav` recordings. An archive with anything else (executables, nested folders, `../` paths, duplicate entries) is rejected before anything is written. A backup without a format version, or with a history record that points to an unsafe audio file name, is rejected too. New backups no longer include non-`.wav` files from the audio folder.
- Restoring a backup from another PC no longer overwrites this PC's own data: the device ID, the WebDAV backup status (times of the last backup and the last attempt) and SayIt's note that start-with-Windows was already set up on this PC stay local. They are also left out of new backups and settings exports. Your other settings are still backed up and restored, including the update-check preference, microphone and system-audio choices, the local model folder and compute backend, and the subtitle folder, so restoring on the same PC brings your setup back. Whether SayIt starts with Windows is still not part of the backup.

#### Self-hosted Server
- Per-IP limits now resolve clients through `server.trusted_proxies`; forged `X-Forwarded-For` and `X-Real-IP` values from untrusted peers are ignored, and ALB/reverse-proxy deployments must configure trusted proxy networks or all clients share one IP. The server logs a warning at startup for overly broad trusted ranges and when a trusted proxy forwards an unparsable `X-Forwarded-For` entry. Uvicorn now runs with `--no-proxy-headers`, so its HTTP access log records the proxy address; use the ALB or gateway access logs for HTTP client addresses.
- WebSocket start requests now cap client-supplied system prompts, hotwords, and the language override to protect downstream LLM and ASR context limits.
- A usage session abandoned by a new start before stop is now closed with the `superseded` status instead of staying in `recording` forever.
- The optional HTTPS gateway (`server/gateway`) no longer serves files outside its web folder. A path with `..` (including backslash and percent-encoded forms), or a link that points outside, now gets 404 instead of the file. A static file requested with a query string, such as `/app.js?v=2`, is now served instead of the start page. The Docker setup does not run this gateway and was not affected.
- The server now limits HTTP request bodies by the bytes actually received: an ASR correction upload over 11 MiB, or any other request over 1 MiB, gets 413, and nothing from the rejected request is kept on disk or stored. Chunked uploads and requests with a wrong Content-Length are covered too. The limits can be changed under `server.body_limits` in `config.yaml`; WebSocket dictation audio is not affected.
- Rate-limit (429) and size-limit (413) responses now carry CORS headers, so the desktop app shows the real error instead of a network error. CORS no longer allows credentials; requests from any origin are still accepted.
- Dictation errors from the server no longer include internal exception text. The app gets "Internal server error (ref: …)" or "Server processing timed out (ref: …)", and the full error with the same reference goes to the server log. A failed AI processing step reports only the error type.

### Removed
#### Self-hosted Server
- Removed the feedback endpoint (`POST /api/feedback`) and the diagnostics upload endpoints (`/api/diagnostics` and the WebSocket `request_upload_token` command). The desktop app stopped calling them when GitHub Issue reporting replaced them. Existing feedback rows stay in the database; reports already saved under `runtime/diagnostics_reports` are no longer served and can be deleted.

## v0.3.1 — 2026-10-24

### Added
#### File Transcription
- The Files page now uses hotwords. A file job starts without hotwords and sends them only when you turn them on in the page's Hotwords control: use the active hotword list, or send only the categories you pick for that file. The control appears only when the selected engine and cloud provider use hotwords; when a Deepgram profile has not opted in or the list exceeds Deepgram's 500-token limit, the page says the terms will not be sent. If Deepgram still rejects the terms at runtime (keyterm limit), the job shows right away that the hotwords were not applied, and the notice stays if the job later fails or is cancelled.

#### AI Processing
- Added OpenRouter as a ready AI processing provider preset with a link to its key page; the API URL is optional, and a blank field uses the official endpoint. The fetched model list can be searched by typing in the model field, sorted by name or output price, shows input / output prices per million tokens, and opens scrolled to the chosen model. Two curated models — DeepSeek V4.1 Flash 1017 and Claude Haiku 5.5 — are offered as one-click picks under the model field.
- The fetched model list now leaves out models that cannot process text: batch variants, speech (TTS, transcription, realtime, audio), embedding, rerank, moderation/safety and image- and video-generation models. A model already saved in a service is kept even if the list leaves it out.
- The model field of the AI service editor is reworked. A new service starts without a preselected model instead of an outdated preset, shows the chosen models as chips inside the field, and, when more than one card will be created, the Save button says how many. An existing card shows its single model as plain text; Load models lets you pick a replacement from the list. Test connection tests exactly what is in the field, and a model removed before saving does not come back when the list is loaded.
- Selection editing can now use a separate saved AI service: pick it in the Context awareness card on the AI processing page (default: the dictation model). The choice is fixed when recording starts and applies on every engine, including Qwen Omni, where the chosen model now performs the edit. If the saved service is removed, edits fall back to the dictation model; an incompletely configured service keeps the selected text unchanged.

### Changed
#### File Transcription
- Cloud file transcription now sends far fewer, larger requests: by default, Deepgram, OpenAI, Gemini and Doubao flash send 5-minute audio windows and Qwen's synchronous ASR provider 3-minute windows instead of the former 20 seconds for every provider, so long recordings are cut less often. On the Files page, a cloud profile that supports several durations shows a Fragment duration selector: Auto keeps the default above, and smaller windows down to 20 seconds are available. Streaming providers and profiles with a fixed window show no selector and keep their previous window.

#### Computer Subtitles
- Diagnostics on the Computer subtitles page now opens in a dialog from its own row, like Captions and Saving subtitles, instead of expanding inside the page. Each option has its own row with a switch and its explanation, instead of three checkboxes and loose hints squeezed into one wrapped line. The row shows which options are on ("Off" when none), so a test mode left on stays visible with the dialog closed; the dialog no longer opens by itself when a saved option is on.

#### Hotwords
- The Hotwords page now says when dictation will not apply your hotwords. If the engine you dictate with does not send hotwords to speech recognition (Local mode, Groq, OpenAI, OpenRouter and MiMo speech recognition), it points to the "Send hotwords to the AI prompt" option on the AI processing page, which lets AI processing fix those terms instead. With Deepgram, it says when sending terms is switched off in the profile, with a link to the voice engine settings, or when the list exceeds Deepgram's 500-token limit.

#### AI Processing
- History reprocessing now uses the same AI processing policy as live recording in Cloud API and Local modes: AI processing is skipped below the minimum-duration threshold, waits no longer than the same AI processing timeout, and keeps the raw transcript when the provider fails or returns nothing. A keyless provider such as Ollama may also run with a blank model in every path, using the built-in default model, and its service card is treated as complete for connection testing.
- The Context awareness card moved from General settings to the AI processing page, next to the other AI processing options. It is only used while AI processing is on, so when it is off the card now says so instead of silently doing nothing; the saved setting is kept. The card title has an ⓘ tooltip explaining how context reading works (Windows UI Automation, without screenshots or OCR, up to 500 characters before the cursor and 300 after), and the selection-edit prompt field is now announced by screen readers.
- Renamed "AI cleanup" to "AI processing" across the interface, documentation and installer metadata, with the Ukrainian term «AI-обробка». The presets section is now "AI presets", and the built-in presets are "Intent processing", "Faithful processing" and "Conversational processing"; behaviour is unchanged.

#### Desktop Client
- Eight new themes are available in Appearance settings: Paper & Ink, Dark Jade, Orchid (soft pink-white), Twilight (deep violet), Espresso (warm brown-black with a copper accent), Frost (cool blue-grey), Moss (sage green) and Midnight (near-black, made for OLED screens).
- The theme picker in Appearance settings is now split into Light and Dark groups, with a miniature app preview per theme, instead of one long list. Switching the group only changes what is listed; it does not change the theme.
- Scrollbars in the main window are now thin and follow the theme everywhere: dialogs, lists, and text fields no longer fall back to the browser's light default scrollbar. The overlay's recognized-text and error cards get a matching dark scrollbar when their text is long.
- The focus highlight is now clean and themed: text fields get the accent border with a soft halo, and other controls a single accent ring, instead of the browser's doubled blue-and-white outline.
- The configuration export and import dialogs now behave like every other dialog: focus moves into them and returns when they close, Tab stays inside, and all dialogs share the same frosted theme-tinted backdrop instead of a mix of black and blurred variants.
- The Settings group in the left menu is now folded until you click its heading, so the menu leads with the workspace and voice pages. It opens on its own when you land on one of its pages, and stays as you left it while you move around.
- The AI providers page no longer repeats its title and description inside the card. Test all now sits in the page header next to Help, New is a dashed tile at the end of the card grid (and the whole empty state when no service is saved), and the page subtitle says that a click on a card makes it active and that recognized text is sent to the service you choose.
- The provider lists in the speech recognition and AI service editors are now split into Global, China and custom or local endpoint groups, sorted alphabetically inside each group, instead of one hand-ordered list that started with the Chinese providers or the generic entry. A new speech-recognition service now starts on the first provider in that grouped list (Deepgram) instead of Doubao.

### Fixed
#### File Transcription
- Transcribing a file whose name contains a dot (for example `savefrom-story.com_Instagram_...`) no longer fails at the final export. The export name was cut at the last dot in the source name, so the first run silently saved TXT and Markdown under a shortened name, and every later run of that file failed with "Could not find an unused pair of final export filenames". Both export names now keep the whole source name and the job id.

#### Computer Subtitles
- Computer subtitles without live recognition lose fewer words where speech is cut into fragments: a cut now falls inside the pause instead of right before the next word, and each fragment starts with a short silence. This applies to every speech engine and was measured with Deepgram Nova-3, which with Ukrainian often dropped the start of a fragment, sometimes the whole fragment. An experimental option in the subtitle Diagnostics settings, off by default and shown only while a Deepgram profile runs on the Cloud API engine, also gives each fragment about the last second of the fragment before it, so the recognizer hears the sentence continue and the repeated words are removed; it sends roughly a fifth more audio to Deepgram. A fragment cut mid-speech no longer ends with "...", and the next one no longer starts with a capital letter mid-sentence (except in German).

#### Hotwords
- The note on Hotwords that Gemini and the Qwen audio stream use only the first 100 words now appears only when your dictation engine actually has that limit, instead of for every engine once the list passes 100 words.
- Opening the Hotwords page for the first time no longer quietly turns on the built-in AI set. The set stays off until you switch it on; if you have already opened the page, your saved choice is kept.

#### AI Processing
- AI status in History no longer shows a misleading unavailable mark: a provider response with no measurable processing time counts as applied, an empty result counts as skipped instead of unavailable, and only real failures are marked as not applied.

#### Desktop Client
- Dialogs no longer close when you select text in a field and release the mouse outside the dialog. Before, such a drag closed the dialog and discarded what you had typed.
- With two dialogs open at once, such as the backup list under a restore confirmation, Esc now closes only the top one.
- A long dialog title no longer runs under the close button.
- Full-backup restores and Electron imports now fail closed without partial data changes, so failed imports can be retried.
- History and Home now show read failures instead of empty history or zero statistics, and export failures are reported explicitly.

## v0.3.0 — 2026-10-17

### Added
#### File Transcription
- The Files page now keeps its own transcription setup instead of mirroring the global voice mode: choose the local model (from installed ones), the recognition language for both local and cloud jobs, and Local or Cloud right on the page. The page remembers the last used setup across restarts, and none of these choices change the global dictation settings.
- Added a Files page that transcribes an audio or video file into TXT and Markdown with the local speech engine. Pick the file and, when a video has several, its audio track; the result is saved next to the file or in a folder you choose. You can follow progress, cancel, and retry a failed export. The recognized text stays in a draft that survives cancel, errors, or a crash, and it is never typed into the active window.
- The Files page can also transcribe through a configured Cloud API profile: switch the engine to Cloud in the settings panel and pick the profile. An incompletely configured profile keeps Start off and names what is missing, and cloud jobs leave the local engine free — local dictation and computer subtitles keep working.
- SayIt ships a bundled FFmpeg and FFprobe pair, so file transcription works out of the box with no manual install and no PATH setup; a different FFmpeg folder can still be selected on the Files page.
- While a file job runs, starting local dictation or local computer subtitles is refused with a busy notice instead of sharing the same engine; a file job will not start while either is active, and cloud modes keep working. File jobs never enter History or usage statistics.

#### Computer Subtitles
- Computer subtitles can keep a text journal of a session: turn it on in the Saving subtitles dialog, and each recognized fragment is appended to a text file, the original followed by its translation or "(no translation)". Each session gets its own file, named after its start time, in Documents/SayIt/Subtitles or a folder you choose. Speech still awaiting translation at stop is written too. If the file can no longer be written, the journal says so once and stops, while subtitles keep running.

#### Hotwords
- Added nine built-in hotword categories next to AI terms, each a compact set of English terms that speech recognition tends to get wrong: Programming, AI coding & agents, Cloud & DevOps, Data & ML, Product & management, Design & UI, Business & marketing, Office & meetings, and Creative & streaming. They are off by default; turn on the ones you need in Hotwords.
- Hotwords shows an approximate budget for the active list, such as "Budget: ~215 / 500 tokens · 84 / 100 words", with a bar that turns amber near the limit and red over it. A category that would push the list past 500 tokens cannot be turned on: Deepgram rejects longer keyterm lists, and SayIt would then send none. Above 100 words, a note warns that Gemini and the Qwen audio stream use only the first 100. Turning categories off and typing your own terms are never blocked, but they still count toward the budget.
- Your own categories can be built from the built-in ones: "From suggestions" on a category card lists the terms of every built-in category, with tabs and a search, and a click adds or removes a term. Copy turns a built-in category into your own, which replaces the original (switched off) and can be trimmed to the terms you need. Terms and copies that would exceed the token budget are unavailable.

#### Usage Statistics and Data Safety
- Before database schema upgrades, SayIt creates a verified standalone SQLite backup beside the database. Backup failure stops the upgrade; existing copies are never overwritten or automatically deleted.

#### Desktop Client
- Added a Help button to the Voice engine and AI providers pages: a short guide to choosing a recognition mode and a cloud service, with direct links to the pages that issue API keys. Groq (generous free tier, one key for recognition and AI cleanup) and Deepgram ($200 free credit, strong live captions) are marked as recommended and listed first; each explains why, and Groq also suggests models.
- The About page shows release notes in the interface language: a release can carry a Ukrainian translation of its changelog section ([CHANGELOG.uk.md](CHANGELOG.uk.md)), and the app falls back to English when none exists. Releases published earlier keep their English notes.

### Changed
#### Computer Subtitles
- The live original in Computer subtitles is now compact for a short phrase and grows up to three lines with the text, instead of occupying a fixed-height card.
- In live computer-audio subtitles, the original panel no longer blanks out between phrases: the last recognized phrase stays on screen while its translation is prepared, until the next phrase replaces it. It clears only when the session pauses or stops.
- Translations in Computer subtitles now settle once as a whole instead of being repainted while the AI is still writing, so the caption card no longer collapses to a short line and jumps back at every phrase.
- The Live computer-audio recognition setting is now shown only while Deepgram is the active Cloud API speech service. With any other engine the setting is hidden and its explanation is not offered, since live recognition is not available there; the saved preference is kept and reappears when Deepgram is active again.
- Reorganized the Computer subtitles page around one session bar: the output device, the audio and translation languages, and Start sit in a single row. While subtitles run, the bar shows the status, Pause/Resume and Stop, and a locked summary of the device and languages, with live captions below. Captions, Saving subtitles, and Diagnostics are now rows that show their state on one line, such as "Up to 6s · original above translation · live recognition", and open their settings on click, so live recognition, which sends audio to Deepgram, is visible at a glance. A running session is also marked by a dot in the sidebar, and the page notes moved behind a Help button.
- Computer subtitle translation now gets up to 500 characters of preceding speech from the last six fragments as context (was 300 characters from two).
- Live computer-audio captions end at sentence ends much more often. A caption that has reached half of its maximum length closes at a recognized sentence end as soon as the next sentence begins. A caption cut by the length limit ends at its last sentence end or punctuation mark and avoids ending on a dangling word such as an article, preposition, or number (English, Ukrainian, Russian); the rest opens the next caption. A cut in mid-speech waits briefly for a pause, so the word at the boundary is far less often duplicated, split, or lost.
- Live captions can now take three lines for the translation and for the original above it before they are cut with an ellipsis (was two), except while both a notice and a warning are shown, when they keep two lines.

#### Speech Recognition and Models
- New installs use Nemotron Streaming 0.6B as the default local model, which recognizes Ukrainian and Russian out of the box; SenseVoice stays available as the fastest Chinese/English option.

#### AI Cleanup and Editing
- AI cleanup failures are no longer silent: when the selected provider does not respond, returns an error or an empty result, or its profile is incomplete, the overlay shows a short reason notice after the recognized text is inserted, and History marks the record as "AI: not applied" instead of hiding the AI row.

#### Usage Statistics and Data Safety
- Usage statistics now count successful dictations independently of history, without storing text, audio, or window titles, and with times rounded to 15 minutes. They work with history saving off, no longer drop when history is cleared, and are no longer capped at 10,000 records. Home and Usage share the same totals and refresh live. Clearing statistics also resets personalization. Upgrades keep existing totals and per-app profiles, and full backups, including WebDAV, include the usage log.

#### Desktop Client
- Microphone boost on the Audio page now has a Manual / Auto switch and, in Manual, a slider for any gain from 1× to 20× in 0.5× steps instead of only 1×, 2×, 3×, and 5×, with chips for common values. The slider is logarithmic, so the everyday 1×–5× range is no longer squeezed, and it shows the gain in decibels and whether it is safe, high, or at risk of distortion. It works from the keyboard, and saved settings keep their gain.

### Fixed
#### Computer Subtitles
- Live computer-audio captions no longer flicker by replacing the beginning of a phrase with its end: each piece of speech now settles as one whole caption once the recognition service confirms it, a fraction of a second later. Long speech is still divided by the caption length setting, but each piece appears whole; a lost service answer still settles the confirmed text.
- Live computer-audio recognition no longer stops with "Live recognition stopped because source audio timing exceeded the retained capture window" when the captured audio has many small timing irregularities while a phrase is spoken.

#### Hotwords
- Removing a term with its ✕ now removes it only from the category where you clicked it. Before, it was removed from every category and built-in set at once.
- Removed the Chinese words from the built-in AI hotword set; saved copies drop them on the next load.

#### Speech Recognition and Models
- Local model selection is consistent now: an empty saved model setting means the default local model instead of blocking dictation, and the engine indicator resolves built-in model names without the model catalog, which is only consulted for models outside the built-in list.
- The automatic paragraph splitting and number normalization switches are now shown only when the speech language is Chinese; for other speech languages they did nothing and are hidden.
- Qwen realtime streaming now sends the selected speech language instead of always assuming Chinese; with "auto" the service identifies the language itself.

#### AI Cleanup and Editing
- Selection editing no longer defaults an unspecified "translate" command to Chinese: Ukrainian selected text is translated to English, and any other text to Ukrainian.

#### Desktop Client
- Fixed overlay toast and error notices being truncated when messages exceed recording waveform preset widths: the overlay window now expands up to 600px for toast and single-line error cards while preserving the dynamic, centered pill layout, and overflowing text falls back to an ellipsis.
- In dark themes, floating panels — help tooltips, dropdown lists, and the model language popover — are now drawn on a darker surface than the cards and page behind them, so they no longer blend into the background. Light themes are unchanged.
- The built-in text replacements no longer carry Chinese-only defaults or the pump→Prompt rule; new installs keep only the Cloud Code → Claude Code correction.

## v0.2.2 — 2026-10-12

### Features and Improvements

#### System-Audio Translation Subtitles

- Added a Windows computer-audio subtitle mode using native WASAPI loopback, without a virtual audio cable or browser extension. Select an output device and translate short speech fragments into Russian, Ukrainian, or English in a persistent, click-through overlay.
- Added a separate subtitle source-audio language setting, defaulting to Auto and independent of microphone dictation language.
- Reuses the configured local, cloud API, or server speech engine and existing AI provider. Subtitle translation is independent of the dictation cleanup switch; fully local operation requires both local ASR and a local AI endpoint. Audio from other applications and notifications on the selected output device is included.
- Start, pause, resume, and stop controls are available under Computer subtitles. Microphone dictation resumes after stopping this mode. Capture and device interruptions are shown explicitly and still require recovery.
- Stop and pause wait for the current cleanup to finish instead of starting overlapping retries after a timeout. A delay is reported without allowing a new session to reuse resources that are still stopping; a completed, failed operation can be retried. The live-recognition switch stays disabled while its saved value loads or a setting write is pending.
- Saving the live-recognition setting no longer clears an unresolved page-loading error; a failed setting write keeps its own error visible until a later write succeeds.
- Brief recoverable audio gaps discard unfinished speech and reset voice-detection context without stopping the subtitle session. A warning identifies the gap; device failures still require recovery.
- A single failing fragment no longer stops Computer subtitles. When translation fails or returns the speech unchanged (already in the target language, a name, a number), the recognized original is shown unchanged, with an "Original text: this fragment was not translated" notice in the overlay status line, and a fragment whose recognition fails or stalls for 30 seconds is skipped with a notice. The session stops with the real error only after three fragments fail in a row; a successful fragment restarts that count.
- When processing falls behind playback, the oldest waiting speech is dropped with a notice and listening continues, instead of stopping capture. The backlog stays bounded at about 12 seconds of audio.
- Improved the opt-in Computer subtitles pipeline debug panel with a live current-stage indicator, successful-run averages plus ASR and latency p90/max timings, mode/status filters, slow queue and latency highlighting, and TSV copy of filtered summaries and runs. The panel now also shows why each speech segment was cut (end of speech, pause, length limit, audio stopped, or cut mid-speech), per-reason counts, and the longest delay between received frames during speech, so subtitle segmentation can be tuned from data instead of guesses.
- Computer subtitles no longer cut speech mid-word. After a minimum length the first short pause closes a segment, and continuous speech that reaches the length cap is cut at its quietest point, with the audio after the cut carried into the next segment instead of being severed on an arbitrary frame. A new Maximum caption length slider sets how much speech one caption may cover, from 3 to 6 seconds in 0.5 s steps (default 6 s, the previous fixed limit); pause splitting starts at two thirds of the chosen limit, and the setting applies from the next start.
- Computer subtitle translation now uses its own short live-subtitle prompt instead of the dictation translate presets, which are still used only to list the available target languages. The prompt tells the model that each fragment can start or end mid-sentence and must not be completed or invented. Editing a built-in translate preset therefore no longer changes subtitle translation.
- Each subtitle fragment is translated with up to 300 characters of the speech recognized just before it as read-only context, so pronouns, names, and terms stay consistent across fragments. Context is dropped after a pause of more than 6 seconds and when the session stops or resumes. It is not sent to a managed server AI that does not advertise `text_context` support.
- Added an opt-in dual-subtitle mode for Computer subtitles ("Show original and translation"). The recognized original appears in a smaller muted line above the translation as soon as it is recognized, while the translation is still being produced, and both clear together. When a fragment is shown untranslated it appears once, as the main caption. The setting applies from the next start and is ignored in recognition-only mode.
- The Computer subtitles overlay no longer prints the constant "Listening to computer audio" label above the captions, and draws nothing at all while nobody is speaking. The status line still appears for startup, pause, stop and error states, and for warnings and untranslated notices.
- Added an opt-in recognition-only test mode for Computer subtitles that shows raw ASR output without translation (the target language is ignored), for measuring and comparing speech engines.
- Increased the loopback capture buffer reserve to 200 ms to prevent brief voice-detection and event-delivery stalls from losing speech. Available audio is still read immediately; capture does not wait for the buffer to fill.
- Computer subtitles now overlap recognition and translation in client-AI modes (cloud API, local, and custom-AI server): the next fragment is recognized while the previous one is still being translated, so captions keep up with live speech much longer instead of waiting for the full ASR-plus-translation chain per fragment. Managed-server runs keep a single ASR-plus-translation run. Translations that fall behind are dropped oldest-first with the same "processing is behind playback" notice as the audio backlog, so captions never drift far behind.
- Live subtitles now show the translation while the AI is still writing it: client-AI modes stream the model output and repaint the caption as it grows, so the first words appear within a fraction of a second instead of waiting for the whole answer. The settled translation still replaces the partial text, and providers that do not stream keep the previous behavior.
- Added opt-in live recognition for Computer subtitles with Deepgram in Cloud API mode. Supported live sessions send computer audio continuously, including silence and background sound, to Deepgram Cloud, which may increase usage; unsupported profiles retain batch recognition. The selected caption length is a target, not a hard cap while live recognition finishes.
- Live originals are shown separately from settled captions, and only confirmed phrases enter translation. Network errors are surfaced instead of silently replaying sent audio through a billed batch request; a capture discontinuity starts a fresh live stream and can lose unfinished speech during recovery.

#### Speech Recognition

- Replaced the hardcoded hotword support table with a Rust capability matrix tied to ASR dispatch, including provider-specific delivery, client limits, and unsupported paths.
- Added `whisper-large-v3` as a direct Groq ASR model choice; `whisper-large-v3-turbo` remains the default.
- Fixed history records being labeled with whichever ASR profile was active when the entry was written: a completed recording now keeps the provider and model that actually recognized it, even if the active profile was switched while recognition was still running. History reprocessing writes the same snapshot-backed metadata.
- Cleared outdated ASR test verdicts when a saved profile's model is no longer current: profiles migrated or imported from an older catalog no longer show a green "available" result measured against a model they no longer use.
- Updated the built-in Qwen Audio streaming ASR model to `qwen-audio-3.1-asr-flash-streaming`.
- Added Deepgram Nova-3 as a cloud ASR profile with live streaming captions over WebSocket, including Russian, Ukrainian, English and Chinese language selection and a settings connection test. It needs a Deepgram API key from an international account.
- Added opt-in Deepgram dictionary hints per ASR profile for batch and live recognition, with explicit pricing and 500-token limit disclosure. An explicit limit rejection gets one retry without hints; dictation shows a short "no hints" toast while the full notice appears on recovery cards and in Computer subtitles and History reprocessing, and the Dictionary support table marks hints as active only when the profile enables them. Recognized text, the saved dictionary, and the profile setting are preserved.
- Deepgram now sends completed recordings and Computer subtitle segments through its prerecorded HTTP endpoint, avoiding the extra streaming connection and recognition delay of uploading a complete clip through WebSocket. Live dictation captions continue to use WebSocket.
- The built-in recognition test and its playback in Settings now use a clip matching the selected speech language (Russian, Ukrainian, English, Chinese; English for Auto) instead of always the Chinese clip, so a working engine can no longer look broken because the test audio was in a language it does not recognize. Added bundled Russian and Ukrainian test clips; the language-mismatch warnings are gone.
- Added Russian as a selectable recognition language in the client.
- Added Ukrainian as a selectable recognition language in the client.
- Added Sber GigaAM as a Russian speech-recognition provider for the server, with configurable RNNT and CTC variants.
- Treat empty Qwen Omni results after a premature WebSocket close or stream end as errors; nonempty partial transcripts remain successful.
- Added selectable and downloadable local GGUF ASR options for GigaAM v3 e2e RNN-T and Whisper Small, Large v3 Turbo, and Large v2.
- Promoted existing Parakeet Unified English and Nemotron local ASR models into the default visible model list.
- Added one shared speech-input language setting for local, server, and cloud ASR, migrating legacy mode-specific settings and applying it to compatible recognition requests, history reprocessing, and built-in cleanup prompts.
- Added persistent microphone input boost with 1x, 2x, 3x, 5x, and browser-managed automatic gain modes.
- Replaced computer-subtitle device and language dropdowns with the shared selectors and localized saved output devices that are no longer listed.
- Save computer-subtitle device and translation-language choices immediately; use the interface language as the default translation target instead of hardcoded Russian.
- Limited Groq's Chinese punctuation hint to explicitly selected Chinese, preventing it from being injected into automatic or other-language requests.
- Added buffered OpenAI, Gemini, and OpenRouter transcription profiles with per-profile model selection and language-aware requests.
- Added per-profile OpenAI-compatible ASR endpoints for multipart transcriptions and chat input_audio, with optional local-service keys and opt-in Auto fallback only on an explicit structured route-mismatch response. Auto can incur a charge on its first request; new profiles default to one transcriptions request.
- Added Qwen 3.8 Omni Flash Realtime as a selectable buffered recognition and cleanup profile; live captions are not provided by this route.
- Show per-model language badges in the local model list indicating whether each model supports your language (selected speech language, or interface language when speech is set to Auto).
- Added interactive language badges and popover dialogs to the local model catalog: users can inspect full localized language lists with instant search, see active speech-language compatibility pills, and clearly distinguish supported languages across all multilingual models (Parakeet, Nemotron, Qwen3, Whisper, SenseVoice).
- Improved language badge popover accessibility and viewport positioning, including keyboard focus handling, close labels, scroll/resize alignment, tooltip suppression, and empty-metadata separators.
- Corrected the local model catalog's language support matrix to match upstream model cards (Nemotron 3.5 ASR: 40 locales across three quality tiers; Qwen3-ASR: 30 languages; Whisper: 100 languages), fixing false "unsupported language" badges for languages the models actually recognize, such as Ukrainian and Russian on Nemotron and Russian on Qwen3-ASR.
- Added five upstream GGUF local ASR models: Parakeet TDT v3 (25 European languages, 1.94% LibriSpeech WER), Fun-ASR MLT Nano (31 languages, 1.74% LibriSpeech WER), Parakeet TDT 1.1B (English, 1.38% LibriSpeech WER), GigaAM v3 CTC (compact Russian), and Whisper Large v3 (100 languages, 1.86% LibriSpeech WER).
- Removed Whisper Large v2 from the local model catalog in favor of Whisper Large v3 and v3 Turbo, which match or exceed its accuracy with lower memory use and faster transcription. Existing selections of v2 keep working, and previously downloaded v2 weights are not deleted.
- Redesigned the local model catalog cards with consistent micro-chips for disk, memory, quantization, and languages, eliminating layout shift and uneven button alignment.
- Added model catalog filtering with "All" and "Downloaded" tabs and a quick search bar with instant cross-lingual search across localized model titles, descriptions, quantization tiers, and language names (Ukrainian, Russian, English).
- Made downloaded model cards selectable by clicking anywhere on the card body (with keyboard navigation via Enter and Space), removed redundant explicit select buttons, and highlighted the model delete action with a clear soft-destructive style.
- Saving or deleting a speech-recognition card now reports a failed write instead of leaving the confirmation dialog open and doing nothing: the deletion stays unconfirmed, and the error appears on the page or inside the editor with the draft intact. A test whose result could not be saved (single card or batch) now reports the save failure instead of claiming the test never ran.

#### AI Prompts and Localization

- Added English variants for built-in cleanup, translation, conversational, context-editing, provider, and application prompts.
- Added Ukrainian built-in cleanup, translation, and conversational presets with per-language prompt overrides.
- Added English, Ukrainian, and Russian translation target presets and made the English translation preset language-agnostic.
- Added Ukrainian interface localization with manual switching and system-language auto-detection.
- Removed the Simplified Chinese desktop, tray, overlay, web-demo, and installer UI; English and Ukrainian are now the only supported interface locales while Chinese ASR remains supported independently.
- Removed the Chinese built-in prompt option. Legacy Chinese prompt records may remain stored for safe parsing, but Chinese prompt selection and active legacy Chinese overrides are no longer supported; English and Ukrainian instructions remain available with per-language prompt overrides.
- Moved shared prompt and rule definitions into reusable constants.
- Reworked the Ukrainian interface copy throughout the app: settled terminology (застосунок, папка, налаштування, провайдер, AI-очищення, Копіювати, Закрити), clearer wording and grammar, number-in-message templates that no longer produce broken forms like "1 термінів", and unified punctuation — the single ellipsis character "…" now replaces "..." in both English and Ukrainian strings.

#### AI Providers

- Fixed History reprocessing to run keyless Ollama, preserve raw ASR after failed or blank cleanup, and write or clear AI attribution from the configuration and outcome actually used.
- Added remote model discovery for Ollama and OpenAI-compatible endpoints, with selectable model catalogs in the settings UI.
- Added OpenCode Go as an AI provider preset and send the mandatory `x-opencode-session` routing header on OpenCode (Zen and Go) endpoints, fixing HTTP 400 `MissingSessionID` failures.
- Decoupled connection testing from configuration saving in the AI provider editor modal: added an in-modal "Test connection" action for real-time verification without saving or closing, alongside standard Cancel and Save actions that properly close the modal on completion.
- Stopped the AI provider editor from pre-filling a new service with the active profile's URL and key: the New dialog now starts from the selected provider's own defaults with an empty key, while switching to an already configured provider still reuses its saved credentials with an explicit note.
- Fixed the AI provider editor keeping another provider's URL and key in the form when the provider select was switched back and forth; values the user typed are still preserved.
- Added an OpenAI provider preset whose endpoint can be overridden per profile for local proxies and relays, plus Reasoning effort control for OpenCode Go (both verified against the live APIs). The optional Reasoning effort and Service tier settings are sent only by the presets whose endpoints accept them — generic OpenAI-compatible endpoints keep receiving the unchanged request body — and the offered levels follow the current OpenAI API (reasoning effort is model-dependent; `fast` opts into Fast mode).
- Activating or deleting an AI service card now reports a failed save instead of silently doing nothing, and the card list keeps matching what was actually stored: a failed write no longer leaves the broken selection highlighted or hides the error. A single-card connection test whose verdict cannot be saved reports the save failure too, instead of leaving the card spinning with the page stuck busy. Overlapping saves are now serialized, so the list of one save can no longer be paired with the active selection of another.
- AI service changes now save the profile list, active selection, and runtime settings in one database transaction, so a failed database write cannot leave one profile's URL or model paired with another profile's key. Other profile writes stay blocked until deletion and any error reconciliation finish, preventing deleted cards from returning after a quick activation. Deletion errors no longer claim that the card was kept when the save outcome could not be confirmed.

#### Desktop Client

- Profile cards in Settings no longer react to clicks on the test, edit, and delete buttons while those buttons are hidden until hover; keyboard focus still reveals and reaches them.
- Added an optional setting to prevent automatic insertion of ASR results received after processing times out. During the existing 15-second grace period, late results are saved to History when possible, otherwise discarded; they do not update personalization statistics. The default remains automatic insertion.
- Cleaned up the microphone picker: hide duplicate browser-default entries, label the communications route with its target device instead of the raw Chromium name, hide it when it resolves to the same device as System default (kept when saved or distinct), and show the last-enumerated physical device match for System default when unambiguous; stored selections and recording behavior are unchanged.
- Added concise, dismissible recognition failure cards with safe localized causes and a History retry hint only when the saved recording is actually available.
- Reworked settings into routed pages instead of one large settings dialog, including dedicated Audio & Mic and Shortcuts pages.
- Added an accessible microphone selector label with the full device name on hover; local formatting controls are disabled while AI cleanup is enabled without resetting saved options.
- Hardened startup initialization so configuration, locale, and provider failures do not block the main UI.
- Added F13-F24 single-key shortcut support for programmable keyboards and remapping tools.
- Prevented single-key nonmodifier shortcuts from activating while Ctrl, Alt, Shift, or Win is held in both the native hook and focused-app WebView fallback.
- Recognize `Weixin.exe` (WeChat 4.x) in the existing editability allowlist without generally allowing Qt windows.
- Fixed the home screen and setup guide showing a blank keycap when the hands-free hotkey had been cleared: they now fall back to the bound push-to-talk key with hold-to-talk wording, and state explicitly when no dictation hotkey is configured.
- Record usage statistics for completed dictations when history retention is disabled, applying the increment atomically in the native store and refreshing the home screen live; recordings without text no longer add dictation time in either history mode. Time already accumulated by older no-text entries stays in the totals and is not recalculated when those entries are deleted.
- Added a confirmation-protected action to clear home-screen usage totals without deleting history or audio recordings.
- Added a confirmation-protected "Clear history" action on the History page that deletes every record (starred ones included) together with its saved audio recordings, and subtracts the deleted records from the home-screen usage totals.
- Corrected equivalent typing-time estimates to use 50 words per minute (250 standardized characters per minute) instead of 50 characters per minute, and show seconds for short Home statistics.
- Updates are now fork-only and consent-based: SayIt checks this fork's own GitHub releases for new versions, and a version is downloaded and installed only when you press "Download and install" — closing the app never installs anything. A "Check for updates automatically" switch was added to General settings, and the About page now shows a fork build marker.
- The About page now shows the real release notes of the latest released version, and of an available update before installing it: the notes travel inside the update manifest, straight from the fork changelog. The hand-written highlight list and its translations are gone.

#### Support and Diagnostics

- Replaced the desktop-client feedback flow with direct GitHub Issue reporting for the fork, using shared repository links and a public bug-report template.
- Added local allowlist-based public-safe diagnostics bundles for preview, manual review, and attachment to GitHub Issues; exports contain structured environment, summary, and event data rather than raw logs, transcripts, screenshots, or user-entered descriptions.

### Reliability and Build

- Added deployable GigaAM backend support, including dependency locks, container model provisioning, and ASR-engine selection.
- Updated the Vulkan SDK fallback to `1.4.357.0` for the GGUF/transcribe.cpp build.
- Added regression coverage for microphone boost and GigaAM recognition paths.
- Added a manual Windows release workflow that builds the dispatched fork commit, recreates the current-version tag and Release with the released version's changelog section as the release notes, and publishes the NSIS installer with bounded Cargo parallelism.
