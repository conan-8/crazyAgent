# Companion, Runtime, Security, and UI Invariants

Detailed contracts for `Auto` reasoning effort, turn retries, evidence/outcome separation, confirmation guards, companion runtime, auto-updates, remote API, executor lifecycle, streaming latency, Android, user diary, and session-pinned rules. See root [`AGENTS.md`](../../AGENTS.md) for cross-cutting rules.

## Auto reasoning effort (`packages/dsh-browser-extension/lib/reasoning.js`)

- **Default policy:** New configurations default to **Auto** using the raw user prompt supplied through `turn.context`; saved choices apply unless an explicit process CLI/env effort override is supplied:
  - `trivial` (`minimal`): greetings, acknowledgments, waits.
  - `act` (`minimal`): non-question imperative task verbs (`do`, `complete`, `solve`, `finish`, `run`, `start`, `clear`, `beat`, `pass`, `create`) and pure `<user_confirmation>` approvals.
  - `navigate` / `rapid`: `minimal`.
  - `inspect` / default (`low`): includes >60-word / >220-char non-reporting, non-synthesis imperatives, `where(?:'s|s|...)` missing-item checks, and explicit agent-tool redirections (e.g. `"use docs write tool now"`, `"use the tool"`).
  - `synthesize` (`medium`): includes mid-task process pushbacks (e.g. `"what are you doing..."`, `"why didn't you..."`).
- **Interrupted / incomplete follow-up floor:** When the immediately preceding turn in the same session ended `aborted`/`interrupted` OR ended with a final `PARTIAL`/`BLOCKED` assistant reply (`reportedOutcomeLabel`), `applyInterruptedEffortFloor` prevents `Auto` follow-ups from dropping below `low` (and preserves `medium` on `inspect`/tool-redirect follow-ups after a `medium` aborted/incomplete turn). Resets once a turn completes `DONE`; does not override `trivial`, `rapid`, `<user_confirmation>`, or explicit anti-thinking directives.
- **No-progress escalation:** `session/event` `tool/result` escalates `Auto` `off`/`minimal` → `low` via `agent.model.select()` after 3 consecutive no-progress results before the next step's `preStep()` snapshot (resetting on progress; `agent/request` never mutates `reasoningEffort` when `agent.model.current` is present).

## Dead model steps, cutoffs, and error retries

- **Same-turn steering:** A step whose tool call arrived as DSML text (or, before any tool call, an empty step) gets at most two `agent.steer` notices in a row; a `followup` would start a new turn without the turn's conditional tools. An output-token (max-tokens) cutoff is continued the same way — one `agent.steer` per stopping event, keeping conditional tools armed.
- **Notice source kinds & guard preservation:** Internal notices use visible source kinds (`agent-notice`, `token-limit-continuation`), never `runtime-context` (the DSH loop replaces `runtime-context` with its context snapshot, so the text would never reach the model). Claiming an internal notice never resets the turn's repeat guard, executor circuit, no-progress count, or prompt tracking.
- **Pre-action runtime failure retry:** A turn the runtime ends on `MALFORMED_RESPONSE`, `TRANSPORT` (after the provider's own retries), or `MODEL_SWITCH_COMPACTION_FAILED` before any action is rerun once by the companion with the turn's modes re-armed. A model-switch failure happens before the runtime commits the prompt, so the prompt itself is resent (unless a `user/message` was seen); otherwise a continue notice is sent.
- **Failure presentation:** Request failures read `"The model request failed (CODE)"`, not `"the model's reply could not be used"`. A turn that still did nothing ends as an error or a `BLOCKED:` answer, never as a blank success or raw markup.

## Evidence vs. outcome & DSH frozen events

- **Evidence is separate from outcome:** Results keep `observed`, `expectation`, `outcome`, and `mutationPossible` apart. A failed expectation never triggers re-aiming, retry, or re-mutation. DOM readback is not server persistence. Model-reported `DONE`/`PARTIAL`/`BLOCKED` labels, completed plan items, and `docsVerification` are not verification.
- **Batch expectation guards:** URL-sensitive batch expectations (`export_contains`, `toolbar_style`) after a potentially document-changing step are rejected before side effects. Page-scoped `text_landed` (a click) is allowed there and reports `unknown` on scope-mismatch — never a false verdict, no re-mutation. This relaxes evidence validity only; each step's stale-view/ambiguity/wrong-target mutation guards still apply.
- **DSH frozen events:** DSH deep-freezes committed session events — never annotate `turn/end`. Help, confirmation requests, plan outcomes, and Docs verification travel as bridge activities (`help-request`, `confirm-request`, `turn-outcome`) accepted only for the active turn and session.

## Confirmation guard & one-runner slot

- **Opt-in confirmation (`confirmIrreversible`):**
  - When off, behavior is unchanged.
  - When on, the model is instructed to ask before irreversible actions and the chat waits for Approve/Deny, which the companion writes as the next turn's `<user_confirmation>` block.
  - Executor backstop: in a turn with the setting on that did not start from user Approve, the companion stamps `click`/`click_role`/`batch`/`type` commands and the executor refuses, before input, any control whose name matches the reviewed list in `CONFIRM_GUARD_PATTERN` (or a native submit control of a POST form, or `submit:true`) with `CONFIRMATION_REQUIRED`. Enter-key submits and coordinate clicks are not covered. A confirmation wait is not verification that the action was safe.
- **One runner, one turn slot:** Chat, new, stop, resume, steer, and snapshots go through `companion/session-controller.mjs`, shared by the panel and the remote API.

## Executor lifecycle, navigation, and uploads

- **One executor at a time:** Either the side panel or the background service worker, handed over explicitly. System-clipboard work requires the panel.
- **Debugger recovery:** A panel closed mid-turn leaves its debugger session attached; the next executor detaches a session of its own extension (Chrome lets only the attaching extension detach) and re-attaches once. Only a foreign debugger stays `DEBUGGER_BUSY` (`"DevTools or another extension"`).
- **Mid-turn panel reconnect:** A panel that connects mid-turn shows the running turn (`chat.hello.turn`, status `thinking`) instead of sending `chat.new`.
- **Browser-internal navigation:** `browser_navigate` from a browser page (`edge://`, `chrome://`, extension pages; not `about:`) opens the destination in a new tab and leaves the browser page as it was (Edge refuses trusted input on a tab navigated in place away from its new-tab page).
- **Uploads:** `browser_upload` finds the assigned input by its token, not its position. A page that swaps in a fresh input after the change event carried the exact file (e.g. Gmail compose) reports `inputReplacedByPage` change-event evidence, which is not proof the page kept the file.

## Streaming, harness latency, and metrics

- **Coalescing & DOM batching:** `companion/bridge.mjs` coalesces `reasoning`/`text` `chat.activity` deltas (`CRAZYAGENT_ACTIVITY_COALESCE_MS`, default 40 ms / 2,048-char cap, flushed before non-coalescable frames, `browser.command`, and lifecycle ends). `extension/sidepanel/app.js` batches stream DOM updates via `stream-batcher.js` (RAF + 80 ms fallback, no synchronous layout reads on WS frame arrival).
- **Cancellation & ordering:** `BridgeClient` attaches `deadlineAt` and emits `browser.cancel` on timeout/`AbortSignal` (honored by `Bridge`, side panel, and `BackgroundExecutor` so zombie commands never execute late). `#onBrowserResult` forwards to `tools` before logging/RemoteHub (preserving `in/ui` before `out/tools` `LogStore` ordering), and `LogStore` writes screenshots asynchronously and drains them in `flush()`.
- **Image codecs:** `compressDataUrl`, `annotateMissedClickImage`, and `decodeImageBitmap` decode valid base64 data URLs synchronously via `dataUrlToBlob` (`atob` + `Uint8Array`, falling back to `fetch`), downsample with `imageSmoothingQuality:'low'`, normalize JPEG quality (`>1` divided by `100` into `0..1`), and prefer DOM `HTMLCanvasElement.toDataURL('image/jpeg', quality)` (`encodeCanvasJpeg`, falling back to `OffscreenCanvas.convertToBlob` in non-DOM/test contexts).
- **Telemetry:** `scripts/analyze-failures.mjs`, `scripts/analyze-context-load.mjs`, and `scripts/model-eval.mjs` (`readTurnMetrics`, `assembleTurn`) record additive `captureMs`, `encodeMs`, `toolDurationMs`/`toolMs`, `turnNonToolMs`/`nonToolMs`, `firstEventMs`, `reasoningChars`, `reasoningP90Chars`, `sleepMs`, `validationFailures`, and `stepTtftP50Ms` metrics alongside `tool.validation_error`, `model.step.timings`, and `docs.stageTimings` events.

## Persistence, updates, remote API, and Android

- **Lifetime agent-token usage:** `companion/lifetime-usage.mjs` atomically persists aggregate finalized token-bearing turns (panel and remote; done, stopped, and error) to `.dsh-home/browser-agent/usage.json`, deduping recent turn IDs. `chat.hello.lifetimeUsage` restores the Settings meter and `usage.updated` refreshes it. Input/cache-read/cache-write/output are disjoint; reasoning is an output subset; `totalCostUsd` estimates prompt/completion/cache costs from available model pricing without double-counting reasoning and is not an invoice; `costedTokens` tracks priced usage separately so historical uncosted tokens can be estimated without repricing the whole total, and a missing cache-read rate falls back to 10% of the prompt rate. Watcher/judge and diary-suggester tokens stay separate. Release updates preserve this file, while an explicit full clean deletes it. Tracking starts with the first turn recorded by this feature rather than reconstructing history from pruned logs.
- **Automatic updates fail closed:**
  - `companion/updater.mjs` moves only a clean checkout of the official repository sitting exactly on the running version's release tag, only to a newer published non-pre-release, only while no turn runs, marathon is off, and ~10 idle minutes have passed, and only under a supervisor (`CRAZYAGENT_SUPERVISED=1`: `npm run dev`, the service).
  - Never forces a checkout, resets, cleans, or touches `.dsh-home` state other than `update-state.json`; a failed install restores the previous tag. Exit code `75` means `"restart me"`. A development checkout on a branch is never updated.
  - The extension reloads itself only when its on-disk manifest is newer, seen twice 20 s apart, nothing is executing, and at most once per version (`extension/self-update.js`).
  - Sidebar receives authoritative state via `chat.hello` and `update.state`; notices are informational and dismissible, never an approval requirement, and a completed update is announced once after restart. Settings can request an immediate check and install an already-fetched pending release under the same eligibility, supervisor, idle-turn, and Marathon-off guards.
- **Remote API:** `--remote`, `127.0.0.1:17873`, tailnet-only Serve, its own `0600` token. Can never claim `ui`/`tools`, send browser commands, configure the LLM, or read arbitrary files. Port `17872` is the e2e fixture server.
- **Android & push:**
  - The reducer must match frames recorded from the real `RemoteHub` (`npm test` fails when stale). Toolchain lives under `~/Android`.
  - Firebase is configured on this machine, but the phone stays paired with `conan-evo-x3` (designated push sender); do not re-pair the phone to this computer. FCM acceptance is not proof of device delivery or tap-to-open (see [`docs/STATUS.md`](../STATUS.md)).

## User Diary, Settings layout, and Session-pinned rules

- **Prompt budget:** Model guidance stays under the test-enforced 17,100-character ceiling.
- **User Diary (`companion/diary.mjs`):**
  - Persists user preferences, personal facts (e.g. site emails), and standing rules to `.dsh-home/browser-agent/diary.json` (`0600`, preserved across updates, cleared by `npm run clean -- --yes`), rejecting likely secrets and prompt-injection payloads.
  - Global and prompt/start-URL-matched entries ride `<user_diary>` inside `buildPromptBlocks` (site entries prioritized within 3,000 chars); mid-turn navigations/tab switches deliver newly matched site entries once per turn via `<user_diary_site>` using Chrome-authenticated `tab.url` (`packages/dsh-browser-extension/lib/diary.js`, never parsing webpage text and ignoring `tabs.list`/`places.search`/`downloads.list`).
  - `companion/diary-suggester.mjs` (`diaryAutoSuggest`, default `true`) runs one stateless tool-less post-run check and surfaces yellow-matched, compact 1-line Save/Update/`×` suggestion strips above the composer that expand on hover/click to show the full note and Edit (`bridge.sendToUi` only; token usage logged apart from `LifetimeUsageStore`).
  - Topbar replaces Debug log with the Diary button (`#diary`); Settings leads with Lifetime usage (`#usage-card`) at the top and houses Debug log in a collapsible `<details>` section (`#settings-debug-log`) at the bottom.
- **Session-pinned rules (`companion/session-rules.mjs`):**
  - Stores companion-owned chat constraints (`<session_rules>`, max 8 rules / 240 chars each / 2,200-char block, stripping control chars and reserved prompt XML tags, matching `diary.js`).
  - Users add/list/remove/clear rules via `/pin` and `/unpin` (handled locally in `SessionController.submit()` with zero DSH/LLM calls) or the side panel `#session-rules-bar` / `/pin` slash command (`session_rules.*` control frames).
  - `SessionController.#runTurn` injects `<session_rules>` immediately before the user prompt, pushes `session_rules.state` only via `bridge.sendToUi` (never broadcast to `RemoteHub`/Android), and resets on `/new`, real `resumeChat()` session switches, and companion restart.
- **Strict scope & delegation:** `personaPrefix` (`config/browser.patch.yml`) and `CORE_GUIDANCE` (`packages/dsh-browser-extension/lib/guidance.js`) enforce strict user scope, prohibitions (`<session_rules>` included), delegated-site execution (do not solve or research delegated tasks yourself), and passive `<current_view>` (answer general-knowledge or chat-only questions directly without browser tools unless referring to the page).
