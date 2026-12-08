# SayIt Worker Server

This package is an experimental, optional ASR-only backend for SayIt. It exposes a persistent WebSocket transcription endpoint and never performs AI text post-processing. The default provider is Deepgram Nova-3. Groq Whisper Large v3 Turbo is available as a deploy-time alternative.

Production intentionally uses Deepgram and has no Groq key. Groq has only been tested on an isolated staging setup. Selecting Groq in `wrangler.jsonc` changes the provider for the Worker being deployed; it does not enable Groq in production by itself.

## Prerequisites and first setup

You need:

- A Cloudflare account with Workers and the configured Durable Object capability.
- Node.js, npm, and dependencies installed in this package.
- Access to one ASR provider key: the key for the provider selected in `ASR_PROVIDER`.
- A securely stored value for `QUOTA_HASH_SALT`.

From this directory, install dependencies and check the Wrangler account. These commands are instructions for an operator; this repository does not log in or deploy as part of its tests:

```text
npm install
npx wrangler login
npx wrangler whoami
```

Set `name` in `wrangler.jsonc` to the Worker you intend to deploy. Wrangler uses the account selected by the login and the name in this file. Do not publish a private Worker URL in documentation or commit it as an application default; the SayIt app has no fixed production URL for this Worker.

The existing VS Code status-bar `DEPLOY` button requires the `jkearins.action-buttons-ext` extension. It immediately runs the existing `SayIt: Worker Deploy` task, which runs `npm run deploy` from `server/workers`. The task can also be run directly from VS Code, or you can run `npm run deploy` in this directory. `npm run deploy` first runs `npm run ci` (generated types check, typecheck, tests, dry run) and deploys only if it passes. The button has no confirmation step: once the checks pass, it deploys the configured Worker to the currently selected Cloudflare account. It deploys the working tree as it is, including uncommitted changes, so deploy from a clean checkout. Do not add another task or button.

An initial deployment without secrets can succeed, but it is not ASR-ready. Provision the selected provider key and quota salt before expecting a real recording to work.

## Provider selection and secrets

`ASR_PROVIDER` is a public variable in `wrangler.jsonc`:

- `deepgram` selects Deepgram Nova-3. An absent value also selects Deepgram.
- `groq` selects Groq Whisper Large v3 Turbo.

The value is trimmed and matched case-sensitively. A blank or unknown value fails closed instead of silently falling back to Deepgram.

Only one provider key is needed. Put the key for the selected provider and the quota salt into Cloudflare secrets. Wrangler prompts for each value; never put a real key or salt in a command, README, `wrangler.jsonc`, or git:

```text
# Use exactly one provider-key command, matching ASR_PROVIDER:
npx wrangler secret put DEEPGRAM_API_KEY
# Or, instead:
# npx wrangler secret put GROQ_API_KEY

npx wrangler secret put QUOTA_HASH_SALT
```

The Telegram budget alert is optional and needs both values; with either missing or blank, nothing is sent:

```text
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
```

An existing Telegram bot can be reused. The chat id is the numeric id of the chat the bot writes to. These secrets do not affect ASR readiness, `/healthz`, or the notice.

Do not define `DEEPGRAM_API_KEY`, `GROQ_API_KEY`, `QUOTA_HASH_SALT`, `TELEGRAM_BOT_TOKEN`, or `TELEGRAM_CHAT_ID` under `vars`. A normal environment variable with the same name can overwrite a Cloudflare secret. Keep the salt stable and store it securely: changing it changes the hashed device/IP quota identifiers and effectively creates new quota buckets.

When changing `ASR_PROVIDER`, change it in `wrangler.jsonc`, provision the matching key if necessary, and review `NOTICE_JSON` for the selected provider before deploying the provider switch, including to staging. The provider name in the notice and in the quota-exhausted error follows `ASR_PROVIDER` automatically through the `{provider}` placeholder, but the rest of the notice wording still needs review for the new provider. Groq has no per-request training opt-out like Deepgram's `mip_opt_out`: before switching to Groq, turn on Zero Data Retention in the Groq console data controls. Do not edit the notice's Ukrainian `translations.uk` text without separate approval.

The selector value does not affect the generated types, so a provider switch needs no `npm run types`. The same existing `DEPLOY` button or `npm run deploy` command deploys the updated configuration.

The adapter model constants and provider registry are kept in one place:

- `src/deepgram.ts`: `DEEPGRAM_MODEL = "nova-3"`.
- `src/groq.ts`: `GROQ_MODEL = "whisper-large-v3-turbo"`.
- `src/providers.ts`: provider IDs, model metadata, key bindings, and adapter factories.

There is no `ASR_MODEL` variable and no per-request provider field. The selected provider key may be present while the other provider key is absent.

## Configuration

Public settings live in `wrangler.jsonc` and are replaced by the next deployment when `keep_vars` is `false`; do not rely on dashboard-only edits:

- `ASR_PROVIDER`: `deepgram` or `groq`; absent means `deepgram`.
- `QUOTA_DEVICE_SECONDS`: 1,200 seconds per device per UTC day.
- `QUOTA_IP_SECONDS`: 3,600 seconds per IP per UTC day. IPv6 is counted by `/64`.
- `QUOTA_GLOBAL_SECONDS`: 14,400 seconds per UTC day across the Worker, or 240 minutes. This is a strict shared budget: a charge is accepted only when it fits in the remaining seconds.
- `ASR_CONNECT_LIMITER`: Workers Rate Limiting binding for approximately 20 marked WebSocket upgrade attempts (`?c=sayit&v=1`) per normalized IP per 60 seconds, per Cloudflare location. The binding is configured in `wrangler.jsonc`; its limit is approximate and separate from usage quotas.
- `SERVER_DISABLED`: maintenance switch described below.
- `DEEPGRAM_MIP_OPT_OUT`: when `true`, as set in `wrangler.jsonc`, every Deepgram request carries `mip_opt_out=true`, excluding it from Deepgram's Model Improvement Program.
- `ALERT_TIME_ZONE`: IANA time zone (as set in `wrangler.jsonc`, `Europe/Kyiv`) in which the Telegram budget alert also states the reset time, besides 00:00 UTC; daylight saving is applied. Empty means UTC only; an invalid value also means UTC only and logs `alert_time_zone_invalid` when the Worker first reads its configuration.
- `NOTICE_JSON`: public privacy, quota, and BYOK notice. Invalid content becomes `{}` after startup validation. `{provider}` is replaced with the active provider name (`Deepgram` or `Groq`) in `id`, `title`, `body`, `linkLabel`, and in each translation's `title`, `body`, and `linkLabel`; `linkUrl`, `level`, and unknown extra fields are kept as written. Keep `{provider}` in `id` (the default is `worker-free-quota-{provider}`) so the app shows the notice again after a provider switch, because it hides dismissed notices by id. If the placeholder is present and `ASR_PROVIDER` is blank or unknown, no notice is served and `notice_invalid` is logged with reason `provider_unknown`; a notice without the placeholder is served unchanged.

ASR readiness is local: the selector must be known, the selected key must be non-empty, and the quota salt must contain non-whitespace. The Worker does not probe the upstream provider.
`SERVER_DISABLED` disables the normal non-silent provider path at `stop`. It does not close the WebSocket endpoint. Empty, short, and silent audio are handled before that check and do not call an upstream provider. A normal non-silent recording with the switch enabled, or with missing readiness secrets, returns the existing unavailable/server-disabled result before hashing, quota charging, or provider work.

## Verification and app setup

Run the local checks from `server/workers`:

```text
npm run ci
```

`npm run ci` checks that the checked-in `worker-configuration.d.ts` is up to date, then runs the typecheck, the tests and `wrangler deploy --dry-run`; CI runs the same command. The generated file types variables by kind (`string`, `number`, `boolean`, `object`), not by value, so changing a value in `wrangler.jsonc`, such as `SERVER_DISABLED` or a quota, does not make it stale. After adding, removing or renaming a variable or binding, or after a Wrangler update, run `npm run types` and commit the result.

The tests use fake provider requests and do not call Deepgram or Groq. Cloudflare Logs remain enabled, but automatic Traces are disabled because Deepgram keyterms are sent in the URL query and fetch spans can record `url.full` or `url.query`.

`GET /healthz` returns HTTP 200 with `status: "ok"` in both cases below:

- Ready locally: `asr: true` and the selected `asr_engine` and `asr_model`.
- Disabled, missing the selected key or salt, or using an invalid selector: `asr: false` with null engine and model.

`/healthz` is a configuration/readiness check only. It does not prove that the provider accepts the key or that the upstream service is reachable. End-to-end verification requires a real sample dictation. Configure the Worker base URL manually in the app's Server settings; this repository does not provide a fixed production URL.

## Endpoints and deployment

- `GET /healthz`: local service and ASR capability status.
- `GET /api/notice`: the current public privacy and quota notice.
- `GET /ws/transcribe?c=sayit&v=1`: persistent WebSocket ASR endpoint. The exact public client marker is required; a WebSocket upgrade attempt without it gets CORS-enabled `403`, while an ordinary `GET` without `Upgrade` still gets `426`.
- Any other path: CORS-enabled `404`.

The client marker identifies the expected SayIt client format; it is not authentication. Connection rate limiting applies only to marked WebSocket upgrade attempts. If the Workers Rate Limiting binding is missing or unavailable, the Worker logs a warning and allows the connection; this does not change quota charging.

Deploy from this directory, not from the repository root:

```text
npm run deploy
```

The SQLite-backed `UsageGuard` Durable Object is created by the `v1` migration in `wrangler.jsonc`. Configuration changes, including `SERVER_DISABLED`, quotas, `NOTICE_JSON`, and `ASR_PROVIDER`, take effect through deployment rather than dashboard-only edits.

The private beta was explicitly run without a WAF requirement. Public use needs a separately reviewed protection plan; an unpublished URL, a quota, or a health check is not authentication. WAF and other Cloudflare account restrictions are external deployment settings and have not been verified here.

## Privacy and security

Audio is sent to the selected provider: Deepgram receives raw PCM, while Groq receives a WAV container. Worker code does not intentionally persist or log audio or transcripts. That is not a guarantee about retention by Cloudflare or the selected provider. Operational logs contain metadata such as timing, sizes, provider status, and salted quota hashes rather than audio or transcript content.

The Worker implements no application authentication. A client-supplied device ID is a quota input, not an identity proof, and CORS is not access control. Deepgram's published [Terms](https://deepgram.com/terms), section 2.7, require adequate security and authentication controls. This README does not claim that the current account violates those terms, and it does not claim that an external WAF or effective authentication is in place.

Every Deepgram request includes `redact_usage=true` and, with `DEEPGRAM_MIP_OPT_OUT=true`, `mip_opt_out=true`. Deepgram documents the MIP opt-out only as this per-request parameter, with no account-level switch; its [2026-03-05 changelog](https://developers.deepgram.com/changelog/2026/3/5) says Pay as you Go and Growth customers can opt out with no impact on listed pricing. See Deepgram's [Model Improvement Partnership information](https://developers.deepgram.com/docs/the-deepgram-model-improvement-partnership-program) and [redact usage documentation](https://developers.deepgram.com/docs/redact-usage); `redact_usage` alone does not opt out of MIP.

Groq ignores hotwords. Provider support differs, and equivalent recognition quality has not been verified; documentation for one provider must not be treated as a guarantee for the other.

## Costs and quotas

The Worker quotas count seconds per device, per IP, and globally per UTC day. They are not hard monetary limits. The client supplies the device ID, so it is not authentication. The device and IP checks use `used >= limit` before charging, so one accepted clip can push those counters beyond their configured thresholds. The shared global budget is strict: a charge is accepted only when `used + ceil(recording_seconds) <= QUOTA_GLOBAL_SECONDS`; an exact fit is allowed, while a recording that does not fit in the remaining budget is rejected without changing any counter.

Upstream provider charges and Cloudflare charges are separate. Cloudflare Workers and Durable Objects have separate account-wide spending limits, enforcement may be delayed, and not every fee is necessarily covered. Review [Cloudflare Spend Management](https://developers.cloudflare.com/billing/manage/spend-management/) and the selected vendor's current [Deepgram pricing](https://deepgram.com/pricing), [Deepgram terms](https://deepgram.com/terms), [Groq pricing](https://groq.com/pricing), or [Groq services agreement](https://console.groq.com/docs/legal/services-agreement/) before deployment. Do not infer an exact bill from the Worker quotas.

Deepgram PAYG auto-recharge depends on the account and plan settings; the actual account configuration has not been checked. A distinct provider key helps with rotation, but it does not create a separate project budget or spending cap. Billing caps and alerts must be checked separately.

Each clip is limited to 305 seconds and 10 MiB of PCM. Quota is charged once at `stop`, before the provider call, and is never given back; a run that is cancelled, superseded, closed or fails after the charge keeps it, and a run superseded or closed after the charge does not call the provider.

When a charge reaches the shared global limit, or is rejected because the remaining budget is smaller than the recording, the Worker sends a Telegram budget alert. The alert fires at most once per UTC day: the day is recorded before the send, so a failed Telegram request is logged and not retried that day. The background send has its own 10-second timeout, runs outside the dictation path, and never changes or delays a dictation result. The plain-text message starts with a `SayIt Worker` prefix and contains only the UTC day, the used time and the limit (in minutes, or in seconds below one minute), the number of distinct devices and IPs charged that day, and the reset time (00:00 UTC, plus the `ALERT_TIME_ZONE` local time when set); it never contains IPs, hashes, device IDs, provider keys, or transcripts. Logs record one `budget_alert` event with `result` `sent`, `failed`, or `not_configured`, and never contain the bot token, chat id, or request URL. Without both `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`, nothing is sent.

## Provider behavior and maintenance

Deepgram uses Nova-3, raw PCM, and the ASR options in the WebSocket request. Groq uses Whisper Large v3 Turbo and a WAV container built from the same PCM data. Groq receives explicit `ru`, `uk`, `en`, `de`, and `zh` language values; `auto`, `multi`, empty, and unsupported values omit the language field and let Whisper detect it. A Chinese punctuation prompt is sent only for explicit `zh`. Both adapters use the same 20-second Worker deadline; this is an operational timeout, not a provider availability or quality promise.

Adding another provider is a coordinated change, not only an adapter file:

1. Add the adapter in `src/` with a fixed model constant and an `AsrProvider` implementation.
2. Add its registry definition in `src/providers.ts` with the ID, display label, engine, model, key binding, and factory.
3. Extend the selector and key-binding types in `src/providers.ts`.
4. Add the binding to `WorkerEnv` in `src/config.ts` and `src/env.d.ts`.
5. Regenerate `worker-configuration.d.ts` and update the secret, notice, and deployment documentation.

The persistent WebSocket must not be reused for another run before the previous run reaches terminal `done`. The normal UI rotates the socket after timeout or cancellation. Phase 0 has no `run_id`, so overlapping persistent runs remain an intentional compatibility limitation.

## Beta limitations and open checks

- Only short Russian recordings have been tested end-to-end on production Deepgram and on isolated Groq staging. Production remains on Deepgram; Groq is not currently enabled there.
- Deepgram's Nova-3 documentation lists `ru`, `uk`, `en`, `de`, and `zh`, but those languages have not been comprehensively verified in this deployment. Five-minute recordings and the 20-second provider timeout have also not been comprehensively verified.
- Tiny nonempty audio frames remain an acknowledged resource risk because the Worker has no per-recording message-count limit. Fixing empty frames does not solve all abuse or memory-risk scenarios.
- No production or staging load testing has been performed.
- A provider key, daily quota, unpublished URL, WAF setting, `/healthz` response, or log configuration is not a complete security boundary. Re-check external controls, effective authentication, billing caps, and alerts before public use.
