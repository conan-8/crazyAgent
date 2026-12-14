# crazyAgent

**Control Chrome or Edge from a local side panel with guarded browser actions, file transfer, and semantic Google Docs editing.** Built on **DSH 0.2.2-rc.1**.

**Optimised for DeepSeek V4.1 Flash 1017** on OpenRouter (`deepseek/deepseek-v4.1-flash-1017`). Other image-capable, tool-capable models remain available, and you can point crazyAgent at any OpenAI-compatible provider. [Download v2.8.0](https://github.com/conan-8/crazyAgent/releases/tag/v2.8.0) · [Patch notes](RELEASE-NOTES.md).

## Install with an agent

**Requirements:**

- Git and npm.
- Node **24.9+**.
- Chrome/Chromium/Edge **116+** with the Side Panel API.
- An API key for an OpenAI-compatible provider: [OpenRouter](https://openrouter.ai/), DeepSeek, OpenAI, Google Gemini, or your own gateway. Model usage is billed by your configured provider.
- A normal HTTP(S) website tab; browser-internal and Web Store pages are protected.

**Paste this prompt into a coding agent on the computer where Chrome or Edge is installed:**

```text
Install crazyAgent v2.8.0 on this computer from https://github.com/conan-8/crazyAgent. Own the setup end to end: when you need my input or a manual browser step, give me exact instructions, wait for me, and then continue with verification instead of ending the installation early.

1. Verify Git, Node.js 24.9 or newer, npm, and Chrome/Chromium/Edge 116 or newer. If anything required is missing or outdated, explain what you propose to install or update and ask for my permission. Once I approve, make the changes and continue; do not hand me a prerequisite installation guide unless I decline or no safe installation method is available. Ask separately before using sudo or replacing an existing runtime. If you install a user-level runtime, use its bin directory in PATH consistently for npm ci, npm run setup, the companion process, and the restart command you give me.
2. Clone the v2.8.0 tag into a new crazyAgent directory. If that directory already exists, do not overwrite or delete it; ask me for another location. Run npm ci and npm run setup in the checkout.
3. Check whether port 17871 is occupied before starting anything. If it is occupied, stop and report it instead of killing an existing process. Otherwise, start npm run dev -- --reasoning-effort medium as a persistent background process. Verify that http://127.0.0.1:17871/health returns HTTP 200 with ok:true, but do not mistake that alone for a completed installation.
4. Give me short manual instructions to load the checkout's extension directory as an unpacked extension in chrome://extensions or edge://extensions, pin crazyAgent, and open its side panel. In Settings, have me confirm the bridge URL is ws://127.0.0.1:17871/bridge. Proactively copy the pairing token from .dsh-home/browser-agent/token to my clipboard with an OS-appropriate command that does not display it; if you cannot access my clipboard, give me the exact command to run myself. Tell me to paste it into the pairing-token field. I will enter my own provider API key directly in Settings.
5. Tell me to open Settings, click Add in the Providers section, pick my provider from the Base URL list (or choose Other and type my own Base URL), and paste my API key there. Tell me to save the provider, then click the model button under the composer, pick a model from the list, and set Thinking if the model supports it. Selecting a model configures the provider for the companion; there is no separate Save button. Do not ask me to paste the API key or pairing token into chat.
6. After the provider is added, ask me to confirm the side-panel status and independently poll /health for a bounded period. Do not create a synthetic WebSocket, ui, or tools client to test the bridge: it can replace the real extension connection and is not installation acceptance. Do not declare installation complete until the real side panel shows Connected and /health reports ok:true, ui:true, and tools:true. If the panel does not connect or either health flag remains false, inspect the relevant logs and settings flow without exposing credentials, give me exact corrective steps, and continue troubleshooting rather than merely repeating generic instructions.
7. Once connected, tell me to confirm the composer shows the chosen model and provider name. Keep the companion running. Finish with the install path, verified health and side-panel status, and an exact restart command that includes any required PATH override. Never ask me to paste the API key or pairing token into chat, and never print, log, commit, or transmit either credential yourself. Do not run website tasks or model-spending tests until I confirm installation is complete.
```

`setup` initializes `.dsh-home/profiles/sdk-minimal`, links the local DSH plugins, and validates profile composition. `dev` starts the loopback-only companion and prints bridge pairing information.

> [!NOTE]
> **Finish the browser setup**
>
> 1. **Open your browser's extension page:** go to `chrome://extensions` or `edge://extensions`.
> 2. **Load crazyAgent:** enable **Developer mode**, choose **Load unpacked**, and select the checkout's `extension/` directory.
> 3. **Open the side panel:** click the **crazyAgent** toolbar icon in the extension menu(puzzle piece icon), and PIN it.
> 4. **Connect your model:** in **Settings**, confirm the bridge URL is `ws://127.0.0.1:17871/bridge` and paste the pairing token from `.dsh-home/browser-agent/token`. Then click **Add** in **Providers**, pick your provider from the **Base URL** list (or choose **Other** for a custom Base URL), paste your API key, optionally name it, and save the provider. **Never share the API key or pairing token publicly.**
> 5. **Choose a model:** click the model button under the composer, search or scroll the list of models from your saved providers, and pick one. Open the **Thinking** dropdown under the list to set the reasoning effort when the model supports it. The composer then shows the model and provider name. The agent should confirm that `/health` reports `ok:true`, `ui:true`, and `tools:true` from the real extension connection.
> 6. **Start a task:** open a normal page and ask a question or request an action.

> [!IMPORTANT]
> Keep the companion and Edge running while the agent runs. With the side panel open it runs the browser actions; with it closed, the extension's background worker does (system-clipboard actions, including Docs rich paste, still need the panel). **Do not touch the browser while a task is running:** clicking, typing, scrolling, or switching tabs can invalidate the agent's targets.

Page content, screenshots, prompts, and explicit tool results can be sent to the configured model provider. crazyAgent requests broad browser permissions and can change real pages and files; review [Privacy and permissions](#privacy-and-permissions) and `PRIVACY.md` before use.

> [!TIP]
> crazyAgent is able to screenshot page elements and download files which can be sent to other chatbots for cross reference or better reliability. You can prompt it to consult another AI chatbot when a task is too difficult, or to prevent loss of focus on the greater task.

## Update with an agent

Use this prompt to update an existing crazyAgent checkout to **v2.8.0** without replacing its configuration or local data:

```text
Update my existing crazyAgent installation to v2.8.0 from https://github.com/conan-8/crazyAgent. Own the update end to end. Preserve my configuration, API key, pairing token, sessions, downloaded files, and unrelated local changes; this is an in-place update, not a fresh installation.

1. Locate my existing crazyAgent checkout and ask me for its path only if you cannot find it. Verify that it is the expected Git repository, inspect its current version and startup method, and identify the Node runtime used by its companion. Verify Git, Node.js 24.9 or newer, npm, and Chrome/Chromium/Edge 116 or newer. Reuse an existing compatible user-level Node runtime when available. If a prerequisite is missing or outdated, explain what you propose to install or update and ask for my permission; once I approve, make the changes and continue. Ask separately before using sudo or replacing an existing runtime.
2. Inspect git status before changing the checkout. Never use git reset --hard, git clean, npm run clean, or any other command that discards local changes or deletes .dsh-home. Do not delete or replace the checkout with a fresh clone. If local changes could be overwritten, explain them and ask me how to proceed. Fetch the repository's tags, check out v2.8.0 without forcing, and verify that HEAD exactly matches that tag. If the checkout is already on the target tag, say so and continue with verification rather than claiming you changed the version.
3. Using the compatible Node runtime and any required PATH override, run npm ci, npm run setup, and npm test in the existing checkout. Do not run live-model, website, or other model-spending tests.
4. Restart the companion using its existing startup method, whether that is a background process or a user service. Identify and stop only the companion process belonging to this checkout; never kill an unknown process merely because it uses port 17871, and do not start a second conflicting companion. Preserve the existing model, base URL, reasoning effort, API key, and pairing token instead of overriding them with defaults. Include any required PATH override in the restart command.
5. Give me exact instructions to reload the existing unpacked extension in chrome://extensions or edge://extensions and reopen its side panel. Do not remove or reinstall the extension, because that can discard its saved settings. Ask me to confirm that the real side panel shows Connected, then independently poll http://127.0.0.1:17871/health for a bounded period. Do not create a synthetic WebSocket, ui, or tools client as a substitute for the extension. Do not declare the update complete until the real side panel shows Connected and /health reports ok:true, ui:true, and tools:true. If anything remains disconnected, inspect the relevant logs and settings flow without exposing credentials and continue troubleshooting with exact corrective steps.
6. Finish with the previous and resulting versions or commits, install path, test result, verified health and side-panel status, and the exact restart command. Never ask me to paste credentials into chat, and never print, log, commit, or transmit them yourself. Keep the updated companion running and do not run website tasks or model-spending tests until I confirm the update is complete.
```

## Automatic updates

From the release after v2.3.0 on, an installation keeps itself current. About every six hours the companion asks GitHub for the latest published release. When a newer one exists it fetches that tag, waits until no turn has run for about ten minutes (and marathon is off), then stops its servers, checks the tag out, runs `npm ci` and the setup script, and restarts on the new version. About a minute later the extension notices that its files on disk are newer and reloads itself; reopen the side panel afterwards (a reload closes it, and the background executor keeps a phone connected meanwhile). Configuration, the API key, tokens, and sessions in `.dsh-home` are not touched.

The sidebar shows the same authoritative state as `/health`: an update ready to install automatically, an installation in progress with automatic restart, or a failure with its reason. After restart, one toast confirms the completed update; reconnecting or reopening the panel does not repeat it. These notices never require approval and dismissing one does not pause or cancel the update.

It only ever updates a standard installation and otherwise leaves everything alone:

- The checkout must be the official repository, sit exactly on the release tag of the running version, and have no modified tracked files. A development checkout on a branch, a fork, or an installation with local edits is never updated; `/health` reports why under `update.reason`.
- The companion must have been started by something that restarts it: `npm run dev` (which now restarts the companion after an update) or a service with `CRAZYAGENT_SUPERVISED=1` such as `config/crazyagent.service`. Started directly with `node companion/index.mjs`, it only logs that an update is available.
- Pre-releases are ignored. A failed install restores the previous version and is not retried for a day; the reason is in `.dsh-home/browser-agent/update-state.json`.
- Turn it off with `--no-auto-update` or `CRAZYAGENT_AUTO_UPDATE=0`.

v2.3.0 and older do not contain the updater: move those to a newer release once with the prompt above. The Android app is not updated automatically; install new APKs as described below.

## What it can do

- **Generally everything a human can do on a browser, including filling forms, doing work, planning, and research.**
- Read and act on ordinary web pages through labelled controls, trusted coordinates, bounded batches, and guarded drag and drop.
- Create and edit Google Docs content/tables and Google Sheets spreadsheets with exact targeting and export verification.
- Download files and attach Downloads-folder files to page inputs with filesystem readback.
- Distinguish observed changes, requested postconditions, and final outcomes instead of treating every tool result as success.
- Keep receiving views while the browser is unfocused or minimised, with slash commands in the composer.

There are **27 standing model-facing tools**: 25 general browser tools, `agent_request_help`, and `browser_plan`. Guarded Google Workspace site packs arm lazily from Chrome-authenticated URLs at turn start or mid-session and reset on `/new`, session switch, compaction, or companion restart: `'google_workspace'` (`browser_google_rename`, shared across Docs/Sheets/Slides), `'docs'` (7 Docs tools, 35 total), and `'sheets'` (6 Sheets tools, 34 total; 28 on Slides; 41 on Docs+Sheets). `/marathon` (unlisted legacy alias `/plan`) adds sticky mandatory planning, cross-turn carry-over, `ended-incomplete` alerts, and 60-second sustained steering, while `agent_request_confirmation` is exposed only while the opt-in "ask before irreversible actions" setting is on. The detailed reference is below.

## New in v2.8.0

- **Google Workspace & Google Sheets (M1–M6):** lazy `'google_workspace'` (`browser_google_rename`) and `'sheets'` (6 semantic tools: `browser_sheets_read`, `browser_sheets_edit_cell`, `browser_sheets_write_range`, `browser_sheets_format`, `browser_sheets_structure`, `browser_sheets_find_replace`) site packs built on a shared Drive export engine, plus `sheetsFinalCheck` and a 600 ms early Docs verification export.
- **Standing `browser_plan` for complex normal turns:** `browser_plan` is now one of the 27 standing tools so multi-step normal turns can keep a live `#plan-dock` checklist without turning on `/marathon`; short turns stay silent.
- **Tuff roadmap batch (P1–P5):** lazy site-pack loading, page-transition image offload, atomic whole-value typing with single-step native undo, Docs Markdown checklist/meta reads and link-bubble URL targeting, literal `query` + composed-DOM `browser_read_text`, `browser_scroll {text}`, `gone:true` waits, SVG/icon labels and dynamic batch pre-flight, `listOrder` after DOM reorders, 2.5 s XHR/fetch settle, `UNDO_THRASH`/`SCREENSHOT_CHURN` watcher signals with 60 s sustained Marathon steering, 20-call task anchor, composer prompt recall, detected intermediate `Medium` effort, and cursor glide coalescing.
- **Tooling & CI:** suite-based test runner (`npm run test:changed`, `npm run test:<suite>`), Android CI path filtering, and `CRAZYAGENT_MAX_TOKENS=32000` in the systemd service unit.
- **Verified:** **2175/2175 Node tests** (135/135 files) and **17/17 headless real-extension suites** (7 excluded; `work` 38/38 passed on isolated rerun after a transient CDP unsettled-await in the aggregate run). P1.1, P1.2, P2.1 (Enter-commit), P2.3, P3.1, P3.2 (document path), P3.3, P3.4, P3.5 (drag), and P5.1 are live-accepted; Google Sheets M1–M6, Docs early verify, standing normal-turn planning, task-anchor round-2, and cursor coalescing are unit/fixture-verified only and still need a reload, companion restart, and live soak. Android remains `0.8.0 (7)` with the same signed APK and SHA-256.

See the complete [v2.8.0 patch notes](RELEASE-NOTES.md). Automatic updates remain fail-closed for development checkouts, edited trees, forks, and unsupervised companions.

## New in v2.7.3

- **Bring your own provider:** there is no built-in provider anymore. Settings has a **Providers** section where you add an OpenAI-compatible gateway from a Base URL preset (OpenRouter, DeepSeek, OpenAI, Google Gemini) or your own URL, paste its API key, and optionally name it. Each provider auto-scans its models and accepts manually added ones. The list stays in this browser profile; keys are never logged, exported, or sent to the remote API.
- **Model and Thinking in the composer:** the model button under the composer opens a full-width panel that lists the usable models across your saved providers with their provider name, and the **Thinking** dropdown below it sets the reasoning effort for models that support it. With no saved provider matching the companion, turns refuse instead of silently falling back to a default gateway.
- **Latency-routed OpenRouter:** plain OpenRouter calls are routed by latency through a companion-owned loopback relay, without forking DSH. `:floor` still takes priority, and `--openrouter-routing off` turns it off.
- **Faster waits and leaner context:** mid-turn screenshots are pruned harder, menus settle in ~90 ms instead of waiting on blinking carets and spinners, and the batch settle window is shorter.
- **Bounded click repeat:** `browser_click` accepts `repeat` (1–20) for one ordinary control such as a stepper, stopping early and keeping completed clicks if the page navigates or the target changes.
- **View deltas and Docs:** newly opened menus and dialogs are prioritized when a page adds more than 20 controls, and Docs Page Setup falls back to the `Alt+/` menu search instead of failing.
- **Settings and Stats:** Settings autosaves every change and offers a Compact/Verbose activity toggle; the lifetime meter is now a Stats grid with total time running and longest run.
- **Verified:** **2002/2002 Node tests** and **4/4 mock-bridge UI previews** (`providers`, `composer`, `usage`, `modals`). The provider UI, latency routing, wait budgets, click repeat, and Docs fallbacks still need a reload and a live soak. Android remains `0.8.0 (7)` with the same signed APK and SHA-256.

See the complete [v2.7.3 patch notes](RELEASE-NOTES.md). Automatic updates remain fail-closed for development checkouts, edited trees, forks, and unsupervised companions.

## New in v2.7.2

- **No more bridge loops or runaway stops:** an evicted panel no longer reconnects into an eviction loop with the panel that replaced it, and Stop or eviction aborts the in-flight command immediately.
- **Honest results on slow and broken pages:** slow-TTFB clicks wait before reporting no visible change, hung third-party iframes fall back to the top frame in `browser_find`, and broken domains return `NAVIGATION_FAILED`.
- **Cursor, Docs, and canvas safety:** fail-closed yellow-cursor hiding (0 leaks across 6 inspected Docs shots), safer Docs toolbar/dropdown handling, Find-and-replace cleanup, `docs.final.check` fixes, dominant-canvas auto-screenshots, and unknown-change reporting instead of a guessed no-op.
- **Cleaner logs and evidence:** timestamped/deduped `companion.log`, outbound pong summaries, API-key redaction, text-only headers, and truthful structured accounting.
- **Needs a reload and a live soak:** post-batch settle with semantic-delta reconciliation, `submit:true` navigation settle with safe detached-label recovery, and a fresh baseline for anchored Docs writes ship in this build but are not yet exercised live.
- **Verified:** **1977/1977 Node tests** and **16/16 real-extension suites** (7 excluded). The live-confirmed items were proven in real Edge runs; the newest group is unit/fixture-verified only. Android remains `0.8.0 (7)` with the same signed APK and SHA-256.

See the complete [v2.7.2 patch notes](RELEASE-NOTES.md). Automatic updates remain fail-closed for development checkouts, edited trees, forks, and unsupervised companions.

## New in v2.7.1

- **Measured speed work:** serving latency, decode throughput, provider identity, and click stages are separated from agent-owned steps and tool time. Auto keeps distinct `minimal`/`low`/`medium` tiers, never silently switches to `off`, and fixes halt/quoted-spec/check-again classification; in-turn effort escalation is removed.
- **Richer compound Docs operations:** anchored writes/table creation with prefix+suffix verification, horizontal lines, strikethrough, links, superscript/subscript, alignment, and more helpful table structural operations. Generic UI edits align with the pre-answer export check.
- **Browser step killers:** capture 1–6 regions from one viewport bitmap, reveal text inside virtualized feeds reliably, use live disabled-state waits, and target visual picker items inside open menus.
- **Live composer telemetry:** the composer shows live/last-step tokens per second and end-to-end latency. The former lightning-bolt `:nitro` toggle was removed on 2026-12-10; base latency routing remains the default.
- **Latest Docs safeguards:** refuse cross-region ordinal mutations before input, avoid redundant final reads after proven refusals, verify list rules and blank-before-page-break correctly, canonicalize internal-link comparison, and label the automatic screenshot as not an attachment.
- **Evidence and limits:** an unseen compound Docs task passed **15/15 in 15 steps / 76.6 s**, Nitro A/B matched base at **9/12 pass + 3 partial per arm**, and real-sidebar checks improved image-dialog submission. Typed links in Docs' suggestion dropdown, some focus/reporting gaps, and the remaining acceptance items stay open.
- **Verified:** **1704/1704 Node tests**, **14/14 real-extension suites**, **27/27 harness checkers**, and a clean dependency audit pass. Android remains `0.8.0 (7)` with the same signed APK and SHA-256.

See the complete [v2.7.1 patch notes](RELEASE-NOTES.md). Automatic updates remain fail-closed for development checkouts, edited trees, forks, and unsupervised companions.

## New in v2.7.0

- **Much smaller long-session context:** session-scoped label deltas, compact repeated headers, once-per-session Docs guidance, compact table results, and fewer redundant screenshots. Recorded 32-item Docs comparisons reduced prompt tokens from **20.5–21.9M to 10.1–11.1M** and peak context from **218.7–231.3K to 115.4–120.4K**.
- **Better Docs output and tables:** one-shot merged/styled table creation, faster large-table HTML paste, exact table targeting, safer partial recovery, and extensive font/menu/Find/formatting fixes. Three later real-model runs each passed **28/28 independent export checks**.
- **Stronger browser editing:** trusted input for Slate/Lexical/ProseMirror/Quill-style editors, model-only coordinate grids and region loupes, better scrolling/find/drag/navigation behavior, and recently closed tabs through `browser_places` (using the `sessions` permission).
- **Session and interface refinements:** `/pin` and `/unpin` chat rules, more task-appropriate Auto reasoning, smoother streaming, command deadlines/cancellation, and more accurate lifetime cost estimates.
- **Marathon recovery:** sustained deterministic stalls can produce bounded advisories every 60 seconds without judge approval; the watcher remains diagnostic and has no browser tools.
- **Verified:** **1670/1670 Node tests**, **14/14 headless real-extension suites**, **27/27 model-harness self-tests**, and a clean dependency audit pass. Live Discord, latest Docs equation/Share/region, docked-panel, and on-device acceptance remain open.
- **Android:** unchanged at `0.8.0 (7)`; the release carries the same signature-verified APK and SHA-256 as v2.6.1.

See the complete [v2.7.0 patch notes](RELEASE-NOTES.md). Automatic updates remain fail-closed for development checkouts, edited trees, forks, and unsupervised companions.

## New in v2.6.1

- **User Diary:** save reusable global preferences, account choices, and site-specific instructions; matching entries join prompts and newly visited sites. Optional post-run Save/Edit/Dismiss suggestions use a stateless, tool-less extractor. Likely secrets and prompt-injection payloads are rejected, and Diary token usage stays separate.
- **Redesigned sidebar:** Settings leads with Lifetime usage and groups Model/Safety/Diary/Interface/About; Diary gets a topbar button; Debug log moves into Settings. Interactive and speech-reactive composer visuals respond to typing, hover, microphone energy, and reduced-motion preferences.
- **More reliable browser interfaces:** Shadow DOM/slot-aware labels and role clicks, prioritized open-popup labels, better new-tab and navigation reporting, and real DOM-input verification on canvas-editor pages.
- **More Google Docs fixes:** broad entity decoding, bounded write-position settling, host HTML clipboard staging for large tables, document-tab detection, Find & Replace cleanup, resolved-comment notes, and clearer canvas-selection typing guidance.
- **Updates, reasoning, and costs:** Settings can check for updates and install a fetched pending release under the existing safety guards; model-specific reasoning choices support additional levels where available; Lifetime usage includes an estimated USD cost from model pricing. Global Diary entries no longer appear as site-applied pills.
- **Verified:** **1505/1505 Node tests**, **13/13 headless real-extension suites**, and **23/23 model-harness self-tests** pass. Live real-model Docs, docked-panel visuals, and on-device checks remain open.
- **Android:** unchanged at `0.8.0 (7)`; the release uses the same signature-verified APK and SHA-256 as v2.6.0.

See the complete [v2.6.1 patch notes](RELEASE-NOTES.md). Automatic updates remain fail-closed for development checkouts, edited trees, forks, and unsupervised companions.

## New in v2.5.0

- **Marathon v2 — a reliable watcher:** the v1 judge's verdicts were non-deterministic because OpenRouter load-balances each request across many endpoints; **V5** pins provider routing (`morph/fp8`) + a fixed seed, making verdicts deterministic — gated stuck detection **1.000 / stability 1.000 on both tune and holdout**, zero false alerts, ~1× cost. The v1 FALLBACK-A stuck-window gap is closed. **V2** adds progress accounting (control tools aren't page actions; a "no visible change" act is no-effect; recovery needs evidence). **V3** scopes repeated-work detection to the same page + control (no more false revisits on healthy multi-page work). **V1** closes every watch notice with an explicit frame so the amber state never leaks into a new turn.
- **Continuation context (V4):** a carried plan seed is visible to the watcher at turn start, and the judge learns the originating task behind a "continue" prompt via an internal carry chain (never shown to clients, never in the agent prompt).
- **Less plan friction when blocked (V8):** `browser_plan` items can carry a blocked-only `reason` (shown under the item on the panel and phone); marking an item blocked with a " — blocked: …" suffix no longer needs a rewrite acknowledgement.
- **Live phone checklist (V6) + one-tap push test (V7):** the phone checklist updates mid-turn from the hub's live plan; a Settings button (`POST /push/test`) proves the push route in one tap (delivery still needs the designated sender's service-account key + a companion restart).
- **Android 0.8.0 (7):** live checklist + blocked-item reason + push-test button on top of the v2.4.0 marathon phone features.

Marathon v2 (V1–V8) real-model acceptance is green on the isolated harness (see `docs/marathon/v2/`); live docked-panel and on-device phone v2 appearance, plus push delivery, remain pending. The maintainer's automatic-updater feature (`cdcd9d1`) is preserved verbatim — not marathon-accepted. See the complete [v2.5.0 patch notes](RELEASE-NOTES.md).

## New in v2.4.0

- **Marathon mode (`/marathon`):** a sticky, companion-owned switch (unlisted legacy alias `/plan`) that plans and executes multi-step work with a live `browser_plan` checklist on every turn while it is on. The plan carries over between turns: stop a long task and "continue" resumes from the first open item without redoing completed work; an unrelated question after a stopped marathon is answered without plan nudges. The sidebar shows a marathon chip and a collapsible checklist; the phone gets a marathon chip, watch card, and checklist.
- **A watcher that only reports:** a deterministic ledger alerts on hard stalls (silence, a hung tool, a lost executor) without the model, and an optional low-effort model judge corroborates suspected semantic stalls under a two-strike rule. The watcher never steers, stops, or changes the turn — a verdict is a diagnostic, not verification. The panel shows a watch alert row (Stop / Steer… / It's fine) that collapses on recovery, and the phone gets a WATCH push. Watcher cost is reported separately from agent usage. The v1 judge ships under a recorded FALLBACK-A deviation (it catches sustained stalls and all hard signals with zero false alerts on healthy runs, but intermittent varied-activity wander can read as progressing); see `docs/STATUS.md`.
- **Automatic updates (maintainer feature, `cdcd9d1`):** standard supervised installations keep themselves current from this release on — see [Automatic updates](#automatic-updates) below. This feature was landed and verified by the maintainer (its own tests + a real scratch-clone update), not independently accepted by the marathon team.
- **Android 0.7.0 (6):** marathon chip / watch card / checklist + WATCH push, plus the sidebar-aligned visual redesign and bundled Geist typeface. The signed v2.4.0 release APK is published; its SHA-256 is below.

Marathon M1–M5 real-model acceptance is green on the isolated harness (see `docs/marathon/`); live docked-panel and on-device phone marathon acceptance, plus WATCH push delivery, remain pending. See the complete [v2.4.0 patch notes](RELEASE-NOTES.md).

## New in v2.3.0

- **Ask before irreversible actions (opt-in):** switch on "Ask before submitting, sending, paying, or deleting" in Settings and the agent requests an Approve/Deny in the side panel or the Android app before it submits, sends, pays, or deletes. Off by default; with it off nothing changes. An executor backstop refuses a matching submit-style control in a turn that skipped the request. Enter-key submits and coordinate clicks are not covered, and a confirmation wait is not verification that the action was safe.
- **Dead model steps recover in the same turn:** a tool call that arrives as raw markup, an empty step, or an output-token cutoff is retried inside the turn with a notice the model can actually see. A turn that still does nothing ends as an error or a `BLOCKED:` answer, never as a blank success or raw markup, and the panel keeps leaked markup out of the live feed and saved history.
- **Google Docs tables:** the signed-in native-table suite passes end to end with reload-persistence checks, after seven fixes to selection proof, menu scrolling, colour palettes, structure commands, cell writes, find-counter settling, and cell merge.
- **Click postconditions:** `text_landed` works for clicks as a page-scoped absent-to-present check, including after a document-changing batch step, and reports unknown instead of guessing when the page scope changes.
- **Smaller prompt:** Docs guidance is added only on Docs turns, cutting the non-Docs prompt from 18,076 to 12,402 characters.
- **Phone Continue:** continuing a saved chat from the phone now also works while the same companion process still owns it.
- **Android 0.6.0 (5):** rebuilt signed APK with approval cards and dead-turn rendering; new SHA-256 below.
- **Tooling:** `scripts/run-e2e-gates.mjs` runs the headless real-extension suites in one command, `scripts/c1-acceptance.mjs` exercises plan/resume/steer/stop cycles through the real runtime, and `npm run logs:prune` applies log retention.

See the complete [v2.3.0 patch notes](RELEASE-NOTES.md). Live docked-panel and physical-phone acceptance of the confirmation flow, model-driven Docs acceptance, real FCM delivery, and a clean-boot service test remain pending.

## crazyAgent Remote app setup

Use the optional Android app with an existing crazyAgent desktop installation. Basic chat, screenshots, help, and reconnects do **not** require Firebase; metadata-only push notifications are a separate optional setup.

> **Android APK:** Android remains `0.8.0 (7)` with Watch Card steering text. v2.8.0 carries the same signed APK and SHA-256 below as v2.7.1–v2.7.3; on-device installation and appearance remain unverified.

**Requirements:**

- A working crazyAgent **v2.8.0** installation on the host computer.
- Chrome/Edge running. Keep the side panel open for system-clipboard/Docs rich-paste actions or when using a build without the background executor.
- An Android **8.0/API 26+** phone.
- Tailscale installed and signed into the same tailnet on the host and phone, with MagicDNS and HTTPS certificates enabled.
- Optional: `adb` and USB debugging for agent-driven APK installation. Otherwise, install the APK directly on the phone.

### Agent-driven Remote setup

**Paste this prompt into a coding agent on the host computer after completing the desktop installation:**

```text
Set up crazyAgent Remote v2.8.0 on this computer and my Android phone. I already installed crazyAgent on this host.
First verify the existing installation is v2.8.0 and http://127.0.0.1:17871/health responds successfully. Do not use sudo, replace my runtimes, kill existing processes, or run model-spending tests. If the installation is missing or unhealthy, stop and tell me.
Verify that Tailscale is running, identify this host's Tailscale DNS name, and confirm MagicDNS and HTTPS certificates are enabled. Inspect any existing Tailscale Serve configuration without overwriting unrelated routes.
Enable the scoped remote API on the existing crazyAgent companion with --remote and --remote-public-host <this-host>.<tailnet>.ts.net. Preserve my existing model/settings and use the existing startup/service method rather than starting a conflicting second companion. The remote listener must remain on 127.0.0.1:17873; never expose port 17871.
Publish only the remote listener with tailscale serve --bg http://127.0.0.1:17873. Do not enable Funnel or public port forwarding. Verify that the Serve route is tailnet-only, unauthenticated /remote/v1/state returns 401, and /bridge through that route returns 404.
Download the official APK from https://github.com/conan-8/crazyAgent/releases/download/v2.8.0/app-release.apk into a new empty temporary directory and require SHA-256 3c6b02bb216328cdb65fcb8a793c13099fb1a44842d3061b3fd0f665b7998828 before installing it. Do not use a different APK or build unless I explicitly ask for a source build.
If adb is available and authorized, install that verified APK with adb install -r. If no usable adb device exists, give me short manual instructions to download and open the same APK on my Android phone. If Android rejects an update because the existing app has a different signature, stop and explain that uninstalling deletes the old pairing; do not uninstall or erase app data automatically.
Do not print, read, copy, log, commit, or transmit the remote token yourself. Give me the exact npm run dev -- --pair-remote command to run in my own terminal, then tell me to paste the printed server URL and token directly into the crazyAgent Remote app. Finish with the server address, APK hash, health status, and the remaining manual pairing steps. Keep Edge and the side panel open, and do not send a test prompt until I confirm pairing is complete.
```

### Finish on the phone

1. **Install the app:** if the agent did not install through `adb`, download the official [crazyAgent Remote APK](https://github.com/conan-8/crazyAgent/releases/download/v2.8.0/app-release.apk) onto the phone and open it. Android may ask permission to install apps from the browser or file manager.
2. **Verify the download:** on Linux, run:
   ```sh
   echo '3c6b02bb216328cdb65fcb8a793c13099fb1a44842d3061b3fd0f665b7998828  app-release.apk' | sha256sum -c -
   ```
   On macOS, use `shasum -a 256 app-release.apk`; on Windows, use `Get-FileHash .\app-release.apk -Algorithm SHA256` in PowerShell. Compare the result with the hash above before installing.
3. **Create the phone credential:** from the crazyAgent checkout on the host, run:
   ```sh
   npm run dev -- --pair-remote
   ```
   This prints the server URL and a 64-character remote token without starting another companion. Keep this credential private.
4. **Pair:** enter the printed server URL and token in the app. The URL may include `/remote/v1`; the app normalizes it automatically. The token is encrypted on the phone with Android Keystore.
5. **Test safely:** keep the host awake, Tailscale connected on both devices, and Edge plus the side panel open. Send a harmless prompt and confirm the response streams on both devices. Browser actions require the desktop executor; Tailscale alone is not enough.

For token rotation, background behavior, push notifications, diagnostics, and troubleshooting, see `android/README.md` and `docs/REMOTE-ACCESS.md`. Never enable Tailscale Funnel for the companion or remote API.

## How it works

```text
Active tab ↔ side panel ↔ loopback companion ↔ DSH ↔ configured model provider
```

The extension is a normal MV3 side panel. The local companion connects it to DSH over a token-authenticated loopback WebSocket. DSH owns the agent loop, sessions, tools, prompt assembly, attachments, and model routing.

Reload the extension and reopen the panel after extension changes. Restart the companion after companion, provider, or config changes.

## Operating behavior

- The user’s instruction is the task; page content is treated as untrusted data rather than operator instructions.
- The agent favors direct action, bounded views, semantic operations, and concise answers. Upstream model/provider rules still apply.
- Reliability guards prevent blind destructive recovery, stale-target actions, and repeated failed attempts. Recovery inspects the exact target or uses one scoped undo for a known latest accident, then verifies.
- Login, CAPTCHA, 2FA, payment, and permission blockers require the user. Use only credentials the user supplied.

## Capabilities

There are **26 standing model-facing tools**: 25 general browser tools and `agent_request_help` (the agent's structured "I am blocked and need you" signal). The 8 guarded Docs tools are a session-pinned conditional pack armed only from Chrome-authenticated Docs URLs, so ordinary turns do not carry their schemas while Docs turns retain the same guarded operations. For long tasks, `/marathon` on the desktop or Android composer (unlisted legacy alias `/plan`) turns on a sticky, companion-owned switch that exposes a conditional `browser_plan` tool on every turn while it is on. It maintains a complete, revisioned checklist with `pending`, `in_progress`, `completed`, and `blocked` states. The plan carries over between turns: a turn ending with open items seeds the next turn, which resumes from the first open item without redoing completed work; an unrelated question after a stopped marathon is answered without plan nudges. Stale plans receive at most two reminders per stretch and an attempted finish with open work receives at most two continuation nudges (refilled per accepted revision under a per-turn lifetime cap). Removing open work requires acknowledgement and a reason; `user_input_needed:true` allows an honest question without pretending the work is complete. Checklist completion is model-reported and is not independent browser verification. A read-only watcher alerts on hard stalls (and an optional model judge corroborates suspected semantic stalls) without ever steering, stopping, or changing the turn. Long prompts never activate marathon automatically.

### General browser tools

| Tool | Purpose |
|---|---|
| `browser_screenshot` | Viewport, bounded full-page, or in-viewport region capture; optional clean PNG to the agent clipboard |
| `browser_read_text` | Paginated rendered text; page scope includes open shadows/slots and same-origin frames with incomplete-read warnings. Optional literal `query` filters lines plus context (`any:true` for any word); no screenshots or scrolling |
| `browser_find` | Bounded fallback search across rendered text, control names, non-password values, frames, and open shadow roots; guarded scroll-only reveal |
| `browser_table` | Read editable HTML tables or validate and write 1–100 semantic cell targets with readback |
| `browser_click` | Click a persistent numbered DOM label, including open shadow DOM and accessible frames |
| `browser_click_role` | Follow 1–4 exact role/accessible-name page-chrome steps, including revealed menus |
| `browser_click_at` | Trusted screenshot/CSS-coordinate input for canvas and other surfaces; bounded bursts outside document editors |
| `browser_type` | Replace/append in labelled editable elements or insert at a known caret/selection |
| `browser_press_key` | One trusted key or supported modifier chord |
| `browser_select` | Trusted text-range selection outside Google Docs with non-canvas selection readback |
| `browser_drag` | Standalone trusted pointer/HTML5 drag with current-view guards, source/destination evidence, sliders, clone/drop support, and bounded long-press |
| `browser_scroll` | DOM scrolling with trusted wheel fallback for canvas apps |
| `browser_hover` | Reveal hover-dependent controls |
| `browser_select_option` | Set a native `<select>` and emit input/change events |
| `browser_batch` | Up to 20 ordered ordinary-page actions with pre/post guards and one final view |
| `browser_navigate` | Open an HTTP(S) URL, use a new tab, reload, or go back/forward |
| `browser_wait_for` | Wait for text/visible control attributes, observed disappearance (`gone:true`), URL, idle, and/or a fixed delay; never-seen disappearance targets remain unsatisfied |
| `browser_dialog` | Accept/dismiss a pending native JavaScript dialog, with optional prompt text |
| `browser_download` | Download a direct URL/link or labelled Download control with collision-safe naming, completion waiting, and filesystem verification |
| `browser_downloads` | List regular Downloads files newest first, including bounded subfolders, with optional normalized search; returns exact filenames and metadata without reading file bytes |
| `browser_upload` | Attach a regular file from Downloads to a labelled, named, or indexed file input, including hidden inputs, open shadow roots, and same-origin accessible frames (site-isolated cross-origin frames fail with `UPLOAD_FRAME_UNSUPPORTED`), with File name/size readback |
| `browser_tabs` | List current-window tabs |
| `browser_switch_tab` | Activate by tab id or title/URL query |
| `browser_places` | On-demand read-only lookup in new-tab shortcuts, bookmarks, and recent history |
| `browser_clipboard` | Copy/read/write/clear/paste text or captured PNGs using a session virtual clipboard or explicit system clipboard |

### Action evidence and typed postconditions

`browser_click`, `browser_click_at`, `browser_type`, and `browser_press_key` accept an optional strict `expect` object with only `export_contains`, `toolbar_style`, `dialog`, `text_landed`, and `pixel_changed`. Supported batch steps accept `text_landed` or `dialog`; top-level and nested `args.expect` forms use equivalent per-operation conditional schemas, Ajv-verified, while other checks, unknown keys, incompatible capabilities, and `pixel_changed:false` fail before any guard or mutation. Ordinary batch `before`/`after` guards still run and their outcome remains separate from expectation evidence.

Results distinguish `observed` (`changed`, `unchanged`, or `unknown`), `expectation.status` (`verified`, `diverged`, or `unverified`), `outcome.ok`, and `mutationPossible`. Text and Docs-export checks require the same uniquely identified scope, including document URL and navigation generation, to change from absent to present; pre-existing text and truncated absence cannot verify. URL-sensitive batch expectations are rejected after any preceding step that could replace the document. Dialog and toolbar checks measure final state without claiming causation. Pixel scopes also require tab/document identity and remain direct-only and diagnostic, never application-success proof. Bounded semantic New on screen/Changed/New text summaries use actual same-scope label snapshots or mutation-added visible text, not aggregate text lengths or one-sided scopes. Failed expectations do not cause automatic re-aiming, retries, or further mutations.

Direct Docs export checks and six toolbar attributes (`paragraph_style`, `font_size`, `bold`, `italic`, `underline`, `font`) require an active supported Docs document; color/highlight and batch export/toolbar/pixel checks are currently rejected. Dedicated export-verified Docs tools do not pay for redundant generic checks. A failed expectation can be followed only by bounded read-only inspection, not another blind mutation.

`browser_drag` is standalone and exclusive, not a batch step. It uses trusted pointer activation/hold/interpolation and native HTML5 interception/replay only for native sources, with no synthetic fallback. Source movement/value/selection and destination child/text evidence remain separate from `observed`, `outcome.ok`, and `mutationPossible`. Static-source clone effects require destination evidence; drop dispatch and unrelated DOM changes are not success. A no-op requires every applicable measurement to stay unchanged, while detached or missing evidence is unknown. Image/CSS coordinates retain `view_id` and stale-layout guards; child-frame drags and Google Docs are rejected. Prefer `browser_type` with an exact value for native range inputs when a spatial gesture is unnecessary.

### Google Docs tools

| Tool | Purpose |
|---|---|
| `browser_docs_rename` | Rename with title-field focus/value checks and committed-title verification |
| `browser_docs_replace` | Delete or replace 1–200 ordered exact unique matches with counters and partial reporting |
| `browser_docs_format` | Format 1–50 exact ranges with unique or explicit-occurrence targeting and eight supported attributes |
| `browser_docs_select_text` | Select exact text or its containing paragraph with Find-counter evidence and a document-focus barrier; no `all` or persistent multi-select |
| `browser_docs_page_setup` | Verify and set Letter paper, portrait/landscape orientation, and inch margins |
| `browser_docs_write` | Append bounded formatted paragraphs, inline runs, flat lists/checklists, blanks, and page breaks at document end |
| `browser_docs_table` | Create compact tables, read values and native cell backgrounds, write exact cells, format text, apply exact native background presets or custom hex colors with dedicated `cell_background`-only calls, edit structure, merge/unmerge exactly two horizontal cells with a guarded hover-driven native-menu fallback, or delete tables with export verification |
| `browser_docs_read` | Authenticated export as outline, text, or bounded HTML with pagination and no screenshot |

`browser_docs_replace` and `browser_docs_format` internally route to legacy executor actions; those internal names are not additional model tools.

### Important behavior

- **DOM-first auto views:** ordinary pages attach up to 6,000 characters of rendered text plus labels without an image. Known canvas editors receive a full labelled screenshot. Screenshots remain available for visual/spatial needs.
- **Views:** ordinary DOM actions default to compact results and escalate to full views when needed. Known document editors retain strict fresh-view rules. Completed export-verified Docs results may skip a redundant final screenshot; this is not independent acceptance evidence.
- **Screenshots while you are elsewhere:** the agent can still see the page when the browser window is unfocused or minimized. A focused, visible window uses Chrome's visible-tab capture; an unfocused or minimized window uses a page-level capture instead. Screenshots never focus or restore the browser window, and captured image pixels match the viewport × devicePixelRatio on every path, so image-space clicks still work while the window is unfocused or minimized. Do not touch the browser while the agent is running: clicking, typing, scrolling, or switching tabs can throw off its targets and break the task.
- **Batch safety:** malformed argument keys fail before activity. A failed precondition means no dispatch; a failed postcondition follows dispatch, so blind retry is unsafe. Guard failures always stop the batch and earlier actions are not rolled back.
- **Ambiguity:** exact text, accessible-name, tab, table, file-input, and occurrence ambiguity fails closed rather than selecting an arbitrary target.
- **File transfer:** direct/link/dynamic downloads use unique names and are verified on disk after completion. Chrome chooses where downloads are saved; the agent reads and attaches only inside its configured Downloads folder, so point Chrome's download location at that folder and disable "Ask where to save" (page-control downloads cannot answer the picker). `browser_downloads` lists actual regular files newest first, including bounded subfolders; spaces and `+` match only for discovery. Uploads accept exact regular files whose real paths remain inside that folder and attach them to labelled/named/indexed inputs, including hidden inputs, open shadow roots, and same-origin accessible frames; site-isolated cross-origin frames fail closed with `UPLOAD_FRAME_UNSUPPORTED`. The attached File name/size is verified. Attachment is not server-submission or persistence proof; inspect the destination after submitting.
- **Parallelism:** maximum 4 calls, but only `browser_tabs`, `browser_places`, `browser_read_text`, `browser_docs_read`, and `browser_downloads` are parallel-safe. Mutations remain exclusive in model order.
- **Runaway protection:** no per-turn call cap; identical-repeat guards default to 3 mutations, 30 observations, and 10 unmodified navigation keys.
- **Keyboard safety:** `browser_press_key` and batch key steps reject ctrl/cmd+W in code (not just guidance); closing or listing tabs is left to `browser_tabs`/`browser_switch_tab`.
- **Reasoning:** Medium is the default and recommended effort for new configurations. Saved choices are preserved; Auto requests `low` from the first model step when selected, and Off/Low/High remain available manually.
- **Image context:** exact duplicate images are omitted only at model admission within the same session/turn. Older images are durably offloaded while attachments remain on disk. Capture and debug storage still occur.
- **Stop, save, and queue:** Stop interrupts the current runtime and resumes the session on the next message when possible. The stopped transcript and session ID are saved immediately in **Recent sessions**, so selecting that stopped chat after closing or reopening the sidebar resumes its saved model session. If that session is no longer available, the panel reports it and starts a new chat instead of silently mixing contexts. Messages sent during a turn are queued and can redirect the turn.

Not supported yet include drag batching and child-frame drags, native file pickers, arbitrary JavaScript, native print dialogs, and general browser-chrome automation. File access is confined to the configured Downloads folder; arbitrary filesystem paths are unavailable. Protected pages, closed shadow roots, inaccessible frames, and the built-in PDF viewer can remain inaccessible.

## Side-panel UI

The panel is a single activity feed with streaming reasoning/text/tool events, per-step timing, collapsible finished steps, and a pinned final answer. The composer supports queued messages, Stop, model and reasoning settings, up to four pasted images, browser speech recognition when available, and slash commands: typing `/` opens an inline palette where `/new` starts a fresh chat (a stoppable running turn stays alive behind the draft view, while an operation that is still starting refuses with a wait message), `/model` opens the model picker, and `/marathon` (unlisted legacy alias `/plan`) toggles the sticky companion-owned marathon switch — every turn that starts while it is on gets the `browser_plan` checklist, and the plan carries over between turns. A legacy one-shot `planMode:true` message still arms a single turn. Enter or Send on a blank composer sends the first queued message: immediately when idle, or as a steer (stop the running turn, then send) while busy; with an empty queue it does nothing. A wait step shows a stopwatch icon. Planned turns show progress, current work, and all checklist states in a sticky dock above the scrolling conversation. The checklist stays pinned while scrolling and after tool steps collapse, and its chevron collapses it to the summary header without losing later updates. Blocked and unfinished outcomes stay visible instead of being replaced by the following idle status. ArrowUp/ArrowDown choose, Enter or Tab runs, and Escape dismisses; palette execution accepts exact `/new`, `/model`, `/marathon` (alias `/plan`), or bare `/pin` tokens, while path-like or trailing-space text is sent as ordinary prose. `/pin <rule>` adds a chat-scoped rule, bare `/pin` lists rules, `/unpin <number>` removes one, and `/unpin` or `/unpin all` clears them; these commands run locally without a model call, and pinned rules reset on `/new`, a real chat switch/resume, or companion restart. There is no browser-access Pause/Resume control; legacy saved paused state is cleared on startup. Closing the model picker (Escape, outside click, or choosing a model) returns focus to the composer, and a draft typed or attached while the `/new` view waits behind a running turn survives when that turn ends. After an extension install or reload, a one-time full-screen notice leads with an amber **Don't touch the browser** warning: while the agent runs, clicking, typing, scrolling, or switching tabs can throw off its clicks and targets and break the task. **Got it** or Escape dismisses it; it does not return on ordinary panel opens.

The **Debug log** dialog exports local run evidence. See `docs/DEBUG-LOGS.md` before sharing a bundle.

## Configuration

Settings stores the selected model, base URL, reasoning policy, bridge information, and view preferences. The API key is sent over loopback and passed to DSH as `CRAZYAGENT_API_KEY`; it is not written to `chrome.storage.local` or the generated model patch. Optional local persistence is `.dsh-home/browser-agent/api-key` with mode `0600`.

The companion can also be configured from the CLI:

```sh
npm run dev -- --base-url https://openrouter.ai/api/v1 \
  --model deepseek/deepseek-v4.1-flash-1017 --reasoning-effort medium
```

Output tokens default to the selected model’s advertised maximum; `--max-tokens` sets a lower explicit cap. API-key resolution order is `CRAZYAGENT_API_KEY`, the optional stored key, `OPENROUTER_API_KEY`, then the DSH credential store.

File transfer is confined to one Downloads folder. The extension cannot change Chrome's download directory: set Chrome's download location to that folder (default `$HOME/Downloads`) and disable "Ask where to save", otherwise page-control downloads stall on Chrome's save dialog. Set `CRAZYAGENT_DOWNLOADS_DIR` to the same absolute path before `npm run dev` to select a different confined folder (for example an isolated test profile's folder); only regular files whose real paths remain inside it are accepted. Restart the companion after changing it.

## Phone remote access

The native Android app pairs with the scoped remote API over tailnet-only Tailscale Serve. It shares the desktop chat, streams activity, sends images, stops/starts turns, shows real context usage, renders Markdown, opens bounded saved-chat history, and supports Continue and Steer. Its live view mirrors agent captures, offers on-demand screenshots, and opens a full-screen zoom/pan viewer. A structured help request displays the reason and current page, and the user's reply continues the same session. The composer supports `/new`, `/model`, and `/marathon` (unlisted legacy alias `/plan`); `/model` opens read-only model details, while `/marathon` toggles the sticky marathon switch (chip, watch card, and collapsible checklist; a legacy one-shot `planMode:true` still arms a single turn).

Remote access is opt-in with `--remote` and a separate pairing credential; the privileged browser bridge is never exposed to the phone. Optional FCM notifications contain turn metadata only and remain disabled until Firebase is configured on both the host and app. See `android/README.md` and `docs/REMOTE-ACCESS.md` for APK installation, pairing, security, and current acceptance limits.

`config/crazyagent.service` is the configured user-service example for this host. It starts the companion with `--remote`, restarts it on failure, and uses the saved model configuration. Install or update it with:

```sh
cp config/crazyagent.service ~/.config/systemd/user/crazyagent.service
loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now crazyagent.service
tailscale serve --bg http://127.0.0.1:17873
```

Linger lets the API start at boot before a desktop login. Tailscale must remain connected on the phone, and **Edge must be running with the extension paired once for browser execution**. The side panel is optional while the background executor is available; keep it open for system-clipboard/Docs rich-paste actions or when using a build without that executor. On this host AC suspend is disabled while battery suspend remains unchanged. Never publish the privileged bridge port `17871` or enable Funnel.

Generated state is under ignored `.dsh-home/`. To remove it:

```sh
npm run clean -- --yes
npm run setup
```

This deletes sessions, attachments, debug logs, tokens, and any remembered key. It does not delete files downloaded into your Downloads folder.

## Privacy and permissions

Screenshots, rendered text, labels, prompts, pasted images, and explicit tool results such as personal destinations, clipboard contents, filenames, and file metadata can be sent to the configured model provider. Local file bytes are not sent to the model provider by `browser_upload`; Chrome attaches the file, and the destination site receives it when the page submits. Debug logs and DSH attachments remain local until shared, but contain sensitive page/conversation data and may contain local file paths.

The extension requests broad host access plus side-panel, alarms, tabs, scripting, storage, debugger, downloads, web-navigation, clipboard, top-sites, bookmarks, and history permissions. Alarms wake and reconnect the background executor. Clipboard, download, upload, and personal-data access occur only through explicit user/model actions, not a background sync. Closing the panel hands execution back to the background worker; closing Edge stops browser execution.

Read `PRIVACY.md` for storage paths, Downloads confinement, redaction limits, clipboard behavior, and controls.

## Development and verification

```sh
npm test                       # unit/integration suite
npm run setup                  # idempotent profile/plugin validation
npm run system-prompt          # exact composed prompt; -- --json for counts
npm run bench                  # local bridge benchmark
```

Last recorded implementation verification (2026-11-11): **972/972 tests**, clean `npm ci` and `npm run setup`, an isolated real DSH `0.2.2-rc.1` runtime startup without model calls, `npm audit` with **0 vulnerabilities**, prompt composition (**18,076 total / 17,082 guidance chars**), mock-bridge `ui-preview --scenario plan` with fixed-viewport sticky-position and expanded/collapsed-height assertions plus inspected sticky/collapsed screenshots, and fresh isolated headless `edge-expect-e2e.mjs`, `edge-click-e2e.mjs`, and `edge-drag-e2e.mjs` runs (the drag suite passed twice including the mid-drag tab-switch case). A real-model extension-reload-mid-turn acceptance passed: the background executor reconnected and the turn continued to an independently verified result. The drag fixture used real provider/executor calls to verify pointer before/after reorder, accepted/refused HTML5 drops, static-source clone effects, native/custom sliders, long-press success/early no-op, intentional no-op, detached-rerender unknown, surface-unknown canvas/OOPIF drags, the mid-drag tab-switch refusal, and stale/ambiguous/off-screen/Docs guards. Independent checks inspected DOM order, values, parentage, drop receipts, and collateral application state; refused and intentional no-op cases preserved every semantic application value. Earlier expectation, click, capture, and file-transfer fixtures retained their evidence. Track A's A3 records each turn's model-reported DONE/PARTIAL/BLOCKED label, per-turn token usage (shown in the panel's finished-turn summary), and stopped-turn duration/failed-call stats in `chat.done`/`chat.stopped`; `scripts/analyze-failures.mjs` reports their distribution. These are direct executor and scripted-fixture checks, not real-model acceptance. **A real-sidebar/model `/plan` workflow, drag workflow and expectation workflow, download→upload workflow, authenticated Docs export/toolbar expectations and Docs table acceptance, authenticated Pivot, real-model HTML-table selection, normal authenticated docked-panel Docs acceptance, and a real docked-panel turn that keeps receiving views after the user switches apps or minimizes the browser remain pending.** No connected Docs browser is available; the new `scripts/model-eval.mjs` harness supplies an isolated real-model evaluation profile on demand for scripted scenarios, which is measurement and not a substitute for the pending docked-panel scenarios.

Useful harnesses:

- `scripts/edge-drag-e2e.mjs` — self-contained isolated provider/executor drag fixture with independent order/value/drop-receipt, clone, no-op, rerender, stale-view, and collateral-state checks.
- `scripts/edge-files-e2e.mjs` — self-hosted file-transfer fixture with independent source/download and multipart-received byte checks; requires an isolated Edge/CDP profile with a temporary Downloads preference.
- `scripts/edge-capture-e2e.mjs` — self-hosted isolated profile that verifies focused, unfocused, and minimized viewport captures at viewport × devicePixelRatio, with labelled-pixel checks, image-space clicks while unfocused/minimized, and unchanged window focus/state.
- `scripts/ui-preview.mjs` — mocked-bridge side-panel screenshots and UI assertions (disclaimer, slash palette, `/plan` activation/checklist/queue/race/outcome flows, pause-control absence and legacy-state migration, draft-view focus/attachments, disconnect cleanup) without a companion or model spend.
- `scripts/edge-expect-e2e.mjs` — isolated direct/batch expectation fixture with independent text, dialog, pixel, semantic, and mutation-state checks.
- `scripts/edge-click-e2e.mjs`, `edge-work-e2e.mjs`, `edge-canvas-e2e.mjs`, `edge-advanced-e2e.mjs` — direct real-extension fixture checks.
- `scripts/edge-find-e2e.mjs`, `edge-table-e2e.mjs`, `edge-dialog-e2e.mjs`, `edge-clipboard-e2e.mjs` — focused executor checks.
- `scripts/edge-docs-table-e2e.mjs` — disposable-document table workflow with independent compact-spacing, native-background, collateral, export, and reload-persistence checks; requires an isolated signed-in Docs profile.
- `scripts/edge-find-live-e2e.mjs`, `edge-table-live-e2e.mjs` — isolated real-sidebar acceptance harnesses.
- `scripts/model-eval.mjs` — real-model scenario harness: a recording fixture server, a second companion with its own temporary `.dsh-home`, and a fresh headless Edge with the unpacked extension, driven through the authenticated remote API. Each run gets a fresh chat, page load, and request log; checkers read independent page/fixture-server evidence and record wall time, steps, calls, failed calls, tokens, and final status. `--self-test` mutation-checks every checker without model spend; batch JSON goes under `e2e/baselines/`. Contract and coverage: `e2e/scenarios/README.md`.
- `scripts/analyze-failures.mjs` — reproducible failure report from the real run logs (per-tool failure rates, codes and normalized messages, repeated failures, stopped turns, percentiles, tokens, sites); `--logs`, `--since`, `--runs`, and `--json` are supported and the parser has synthetic-log tests.

Most fixture scripts need the static server and isolated Edge/CDP setup described in `HANDOFF.md`; the file-transfer script and the real-model harness start their own servers, and the model harness also starts its own companion, isolated DSH home, and Edge profile. Direct executor success is not model-driven acceptance. Use `e2e/checklist.md` for the real docked side panel and independent final-state checks.

## Troubleshooting

| Symptom | Check |
|---|---|
| Companion offline | Start `npm run dev`, then reconnect the panel |
| Invalid pairing token | Copy the current token into Settings; do not share it |
| No model/key configured | Enter the key, refresh models, select an image/tool-capable model, and save |
| Model list or key rejected | Check base URL, network access, account access, and key validity |
| Browser bridge disconnected | Reopen the side panel; it is the executor |
| Protected-page error | Switch to a normal HTTP(S) tab |
| Trusted input unavailable | Close DevTools on the tab and check debugger permission |
| Changes do not apply | Reload/reopen the extension; restart the companion for provider/config changes |

## Repository map

```text
companion/                         loopback bridge, DSH lifecycle, model config, logs
packages/dsh-browser-extension/   DSH provider, tools, guidance, provider guards
extension/                        MV3 side panel and browser executor
config/browser.patch.yml          DSH profile composition
e2e/                              fixtures, scripted real-model scenarios, live acceptance checklist
scripts/                          setup, development, benchmarks, Edge harnesses
docs/                             status snapshot, history archive, debug-log, benchmark, and UI references
```

For contributor context, start with `AGENTS.md`, `HANDOFF-QUICK.md`, and `HANDOFF.md`.
