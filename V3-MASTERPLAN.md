# crazyAgent v3 Masterplan — Native Desktop Agent Workbench, Morphing Browser & Custom Harness

**Status:** Master specification & implementation plan only. No runtime product code has been changed.
**Date:** 2026-12-14
**Baseline:** crazyAgent `v2.7.3` (Node.js `>= 24.9.0`), existing 135-file unit suite, `e2e/` fixtures, offline `watch-corpus`, and `android/` remote client (`conan-evo-x3` FCM pairing preserved).
**Acceptance standard:** Fixed **medium** reasoning effort on real-model evaluations with independent final-state checkers (`AGENTS.md`). Zero benchmaxing.

---

## 0. Executive Summary & Architectural Thesis

### 0.1 Why v2 Hits a Structural Ceiling

crazyAgent v2 proved that **fail-closed visual/DOM targeting**, **separated observation/expectation/outcome evidence**, **guarded Google Docs & Sheets semantic packs**, **sticky Marathon planning with deterministic + two-strike watcher advisories**, and **tailnet-only Android remote control** make a browser agent dramatically more reliable than selector-guessing wrappers.

However, shipping inside an **MV3 browser extension + loopback companion + `@deepseek-ai/dsh` subprocess** imposes permanent structural taxes:

1. **Five-process / four-hop IPC pipeline:**
   `Web Tab ↔ MV3 Panel/SW ↔ Loopback WS Bridge (ui) ↔ Companion Node Process ↔ DSH stdio Subprocess ↔ Provider Plugin WS Client (tools) ↔ Companion Bridge`.
   Every tool call traverses three local serialization boundaries and requires byte-identical schema mirrors across `packages/dsh-browser-extension/` and `extension/sidepanel/`.
2. **MV3 sandbox & shared human-window hazards:**
   - Pairing tokens, unpacked extension reloads, `SIDE_PANEL_CLOSED` circuit breakers, close-code `4000` eviction loops, and panel-vs-service-worker handover (`extension/background-executor.js`).
   - Sharing the user's active browser window causes cursor/scroll/focus collisions (*"Don't touch the browser while the agent is running"*), Chrome `"debugging this browser"` infobar viewport shifts, minimized-window `tabs.captureVisibleTab` hangs, and host OS clipboard clobbering during rich HTML pastes.
   - Single-target `chrome.debugger` + `chrome.scripting` cannot flatten out-of-process cross-origin iframes (`UPLOAD_FRAME_UNSUPPORTED`), cannot configure per-session download behavior (`"Ask where to save"` breaks downloads), and forces slow base64 PNG/JPEG DOM `<canvas>` round-trips for model overlays.
   - If Edge or the side panel closes, headless/phone requests from `android/` fail because no browser executor exists.
3. **DSH subprocess rigidity:**
   - In `config/browser.patch.yml`, crazyAgent already disables DSH's coding tools (`tool-fs`, `tool-working-directory`, `persistent-bash`, `persistent-pwsh`, `llm-deepseek`, harness identity, runtime context).
   - Because the DSH SDK lacks an in-flight turn-cancel RPC and an in-process session-close RPC (`companion/dsh.mjs`), pressing **Stop** or switching to an owned session requires **killing and cold-restarting the entire DSH child process**.
   - DSH deep-freezes `turn/end` events, mis-meters OpenRouter screenshot tokens (~53 estimated vs. 674–990 billed), requires on-disk `.dsh-home/browser-agent/llm.patch.yml` generation, and requires a local HTTP MITM relay (`companion/openrouter-proxy.mjs`) just to pass `{ provider: { sort: 'latency' } }`.

### 0.2 What v3 Is

**crazyAgent v3** is a clean-slate, **close-to-tray native Electron Desktop Agent Application** written in **pure ESM JavaScript (`.mjs`/`.js`) with strict JSDoc types** and a **zero-framework vanilla Geist UI** (targeting **Linux first** via `.AppImage`/`.deb` + system tray, portable to macOS/Windows):

- **Fundamentally an Agent App where each session owns its own mini-browser window:** Every chat session manages an isolated **Session Tab Group** rendered inside its own morphing browser pane (`Side-by-Side` with its chat/plan stream, collapsing cleanly or scaling to future multi-session watch grids), plus a manual **Setup Browser** entry point.
- **Non-VM `3:2` / `16:10` Landscape Stage at `80%` Default Zoom:** Edge-to-edge native vector `WebContentsView` rendering (zero letterboxing, zero blurry bitmap scaling) with a slim `44 px` collapsible left session rail and **`80%` default Chromium zoom (`setZoomFactor(0.8)`) + `1280 px` logical CSS width floor**—clearing desktop `1024 px` breakpoints and fitting **`1.56×` more page content above the fold**.
- **Smart Auto `Live` (60 FPS) ↔ `Turbo` (Non-Rendering / Paint-on-Demand) Modes:** `<1 ms` zero-reload view mount/unmount. `Live` renders 60 FPS behind a **Glass Input Shield** while you watch; `Turbo` automatically unmounts the GPU surface (`1 FPS` / paint-on-demand only on visual screenshots, `0 ms` cursor/scroll jumps, no human `displayImage` encodes) when minimized, unfocused, closed to tray, or running in parallel background sessions.
- **"Normal Browser" Shared Persistent Profile + Parallel Session Isolation:** One shared `persist:main` Chromium profile (cookies, logins, OAuth popups, `~/Downloads`, SQLite `PlacesStore` bookmarks/history with 1-click Chrome/Edge importer, `@ghostery/adblocker-electron`, Bitwarden/1Password extension support) paired with **zero-knowledge OS-keychain `browser_autofill_login`**, virtual per-tab focus, per-session Tab Group scoping, and same-document write locks.
- **Custom In-Process `AgentRunner` (Zero DSH):** Multi-session concurrent runner with direct SSE LLM streaming, `<5 ms` native `AbortController` Stop, JSONL session store, exact tile-based image-token offloader, and single-source Ajv validation.
- **Expanded Desktop Superpowers & Dynamic Pack Arming:** Standing core browser tools + **Direct Deliverables (`file_write_deliverable` → `~/Downloads` + inline preview card + Android sync)** + **Sandboxed Python/Node Data Scratchpad (`code_scratchpad`)**, plus dynamically armed **Google Docs/Sheets**, **Local Filesystem**, **Local Shell**, **MCP Client**, and **Tray Cron Scheduler** packs.
- **3 Codex-Style Permission Tiers (`Read-Only` · `Ask` · `Full Access`)** per session in the composer, backed by deterministic pre-execution code gates and **untrusted-web taint tracking**.
- **Multi-Session Android Upgrade & Remote Takeover:** Start/switch parallel tray sessions, preview/download deliverables, and remotely tap/type/autofill on a streamed Takeover view when a background task hits 2FA or login.

### 0.3 Explicit Non-Goals

- **Do not fork Chromium/Blink C++.** Stock Electron Chromium provides `WebContentsView`, `webContents.debugger` (CDP), `safeStorage`, extensions, and weekly upstream security patches.
- **Do not carry v2 MV3 or DSH compatibility layers into v3.** Freeze v2 on a `v2-legacy` branch (`v2.7.3` tag); the v3 repository root contains zero MV3 manifests, zero service-worker handover glue, and zero `@deepseek-ai/dsh*` packages.
- **Do not weaken any fail-closed targeting, ambiguity, expectation-separation, or Docs/Sheets semantic verification invariant.**
- **Do not re-pair the user's Android device away from `conan-evo-x3` during development or testing.**
- **Never bypass CAPTCHAs, anti-bot gates, or access controls.** Gate encounters always pause cleanly into Desktop / Android Takeover via `agent_request_help`.

---

## 1. Repository Transition & v2 → v3 Module Disposition

### 1.1 Branching & Clean-Slate Cutover

1. Commit/stash any final v2 working-tree items and tag the v2 tree as **`v2.7.3-final`** on a permanent **`v2-legacy`** branch.
2. Create the **`v3`** development branch (becoming `main` upon M7 parity acceptance) and remove `extension/`, `packages/dsh-browser-extension/`, `companion/dsh.mjs`, `companion/bridge.mjs`, `companion/openrouter-proxy.mjs`, `config/browser.patch.yml`, and all `@deepseek-ai/*` dependencies from `package.json`.
3. Retain `e2e/fixtures/`, `e2e/scenarios/`, `e2e/watch-corpus/`, `android/`, and `docs/invariants/` (updated per milestone).

### 1.2 Complete v3 Directory Layout

```text
crazyAgent/
├── package.json                       # Pure ESM ("type": "module"), Electron, sharp, ajv, sqlite, adblocker
├── AGENTS.md                          # Updated cross-cutting v3 contract (<= 12 KB test-enforced)
├── V3-MASTERPLAN.md                   # This specification
├── src/
│   ├── main/
│   │   ├── index.mjs                  # Electron boot, single-instance lock, signal/shutdown drain
│   │   ├── tray.mjs                   # Close-to-tray lifecycle, Linux AppIndicator/SNI menu, badge state
│   │   ├── workbench-window.mjs       # BaseWindow + Shell UI WebContents + dynamic WebContentsView bounds
│   │   ├── workspace-pool.mjs         # Per-session BrowserWorkspace, Tab Groups, popup adoption, Live/Turbo mount
│   │   ├── profile-session.mjs        # persist:main setup, UA/Client-Hints normalization, downloads, permissions
│   │   ├── adblock.mjs                # @ghostery/adblocker-electron lifecycle + per-domain shield allowlist
│   │   ├── extensions-host.mjs        # Chrome extension loader (Bitwarden/1Password) + toolbar popup host
│   │   └── ipc-host.mjs               # Validated ipcMain handlers & push channels to Shell UI
│   ├── preload/
│   │   └── shell-preload.cjs          # Narrow contextBridge API (window.crazyAgent) for Shell UI only
│   ├── shared/
│   │   ├── schemas.mjs                # Single-source Ajv schemas for all tools, ActionExpect, and IPC frames
│   │   ├── constants.mjs              # Tool names, error codes, zoom/viewport defaults, budget ceilings
│   │   └── redact.mjs                 # Secret/token/keychain redactor shared across logs, summaries, and remote
│   ├── llm/
│   │   ├── router.mjs                 # Direct fetch SSE client (OpenRouter, DeepSeek, OpenAI, Gemini, Anthropic)
│   │   ├── providers-catalog.mjs      # Provider presets, model scanning, capability & pricing metadata
│   │   ├── reasoning-policy.mjs       # Ported Auto prompt classifier + interrupted-turn effort floor
│   │   └── token-estimator.mjs        # Text + model-family exact tile/patch vision token calculator
│   ├── agent/
│   │   ├── session-manager.mjs        # Multi-session registry, parallel turn slots, resource write leases
│   │   ├── agent-runner.mjs           # Custom in-process turn/step loop, AbortController, parallel/serial barrier
│   │   ├── session-store.mjs          # Append-only 0600 JSONL persistence, durable image offload, resume
│   │   ├── compaction.mjs             # 55% window overflow summarizer preserving 20K tail & mode state
│   │   ├── prompt-assembler.mjs       # Persona, guidance, <current_view>, AUTO_CAPTURE_NOTE, diary, rules
│   │   ├── tool-registry.mjs          # Standing core vs. dynamic pack activation & per-step schema projection
│   │   ├── image-budget.mjs           # Ported keep=2/gap=4 + page-transition screenshot offloader
│   │   ├── task-anchor.mjs            # Ported cache-preserving 20-call user-prompt suffix reminder
│   │   └── repeat-guards.mjs          # Ported 3-mutation / 30-observation / 10-nav-key loop guards
│   ├── permissions/
│   │   ├── permission-gate.mjs        # Codex 3-tier engine: read-only | ask | full-access
│   │   ├── taint-tracker.mjs          # Per-turn untrusted-web ingestion taint & escalation rules
│   │   └── approval-broker.mjs        # Pre-exec pause queue routed to Desktop UI + Android RemoteHub
│   ├── browser/
│   │   ├── cdp-controller.mjs         # webContents.debugger manager + Target.setAutoAttach({ flatten: true })
│   │   ├── executor.mjs               # Core 27 browser tools re-hosted in-process over CdpController
│   │   ├── snapshot-dom.mjs           # DOMSnapshot + AXTree + isolated-world cumulative label reconciler
│   │   ├── image-pipeline.mjs         # Raw compositor bitmap -> sharp resize, grids, loupes, SHA-256 dedupe
│   │   ├── views.mjs                  # Ported monotonic viewId coordinate bases & zoom-aware CSS mapping
│   │   ├── labels.mjs                 # Ported cumulative per-tab label registry & signature recovery
│   │   ├── drag.mjs                   # Ported pointer/HTML5 trusted drag with endpoint revalidation
│   │   ├── action-expect.mjs          # Ported postconditionprobes & observed/expectation/outcome separation
│   │   ├── dialogs.mjs                # CDP Page.javascriptDialogOpening/Closed state machine
│   │   ├── downloads-manager.mjs      # session will-download per-webContents attribution -> ~/Downloads
│   │   ├── clipboard-broker.mjs       # Per-session virtual clipboard + async mutex for native rich-HTML pastes
│   │   ├── places-store.mjs           # node:sqlite bookmarks/history/favicons + Chrome/Edge/Firefox importer
│   │   └── keychain-vault.mjs         # safeStorage zero-knowledge credential vault + browser_autofill_login
│   ├── packs/
│   │   ├── site-packs.mjs             # URL-authenticated auto-arming for google_workspace, docs, sheets
│   │   ├── google-docs/               # Ported docs-export (session.fetch), structure, format, ops, table
│   │   ├── google-sheets/             # Ported sheets-export (session.fetch), structure, find, write, format
│   │   ├── deliverables.mjs           # file_write_deliverable -> ~/Downloads + inline card metadata + Remote sync
│   │   ├── scratchpad.mjs             # Sandboxed Node/Python code_scratchpad (0700 isolated dir, bwrap support)
│   │   ├── local-fs.mjs               # Granted-folder fs_list, fs_read, fs_write, fs_edit with realpath confinement
│   │   ├── shell-exec.mjs             # Guarded shell_exec with PGID cleanup, output bounds, and Ask/Full gate
│   │   └── mcp-manager.mjs            # Dynamic stdio/HTTP MCP client, catalog discovery, lazy server arming
│   ├── watcher/
│   │   ├── marathon.mjs               # Per-session sticky Marathon switch & carried plan revisions
│   │   ├── plan-runtime.mjs           # browser_plan tool + stopping nudges + blocked reason support
│   │   ├── watcher.mjs                # Per-session 20s tick, deterministic stalls, 60s Marathon auto-steer
│   │   ├── watch-ledger.mjs           # Ported observe/control/act progress ledger & page-scoped REVISIT_HINT
│   │   ├── watch-judge.mjs            # Stateless two-strike judge client (pinned provider/seed, separate cost)
│   │   ├── diary.mjs                  # 0600 User Diary + post-run diary-suggester
│   │   ├── session-rules.mjs          # /pin & /unpin chat-scoped rules
│   │   └── lifetime-usage.mjs         # Atomic token/cost/duration stats store (agent vs. watcher/diary disjoint)
│   ├── scheduler/
│   │   └── automation-scheduler.mjs   # Persistent cron/interval tray jobs waking headless Turbo sessions
│   ├── remote/
│   │   ├── remote-server.mjs          # Loopback 127.0.0.1:17873 HTTP/WS server (Tailscale Serve compatible)
│   │   ├── remote-hub.mjs             # Multi-session projection, deliverable endpoints, approval relay
│   │   ├── remote-takeover.mjs        # On-demand JPEG screencast + remote CDP tap/type/autofill/resume handler
│   │   └── remote-push.mjs            # FCM push sender (WATCH, HELP_2FA, ASK_APPROVAL, CRON_DONE, test)
│   └── renderer/                      # Zero-framework Vanilla ESM + Geist CSS Workbench UI
│       ├── index.html                 # 3-zone shell: Slim Session Rail, Chat/Plan/Deliverables, Browser Chrome
│       ├── style.css                  # Ported & extended Geist dark/light styles
│       ├── workbench.js               # Layout controller, session switching, shortcut routing
│       ├── browser-chrome.js          # Morphing Omnibar, Tab Strip, Bookmarks Bar, 32px HUD, Glass Shield
│       ├── deliverable-card.js        # Inline Markdown/CSV/image deliverable preview & download cards
│       ├── permission-pill.js         # Composer Read-Only / Ask / Full Access selector + approval cards
│       └── sidepanel/                 # Ported app.js, plan-panel.js, watch-row.js, diary-panel.js, slash.js, aura
├── android/                           # Multi-session Compose client + Deliverable viewer + Remote Takeover sheet
├── scripts/                           # run-tests.mjs, electron-*-e2e.mjs, model-eval.mjs, watcher-eval.mjs
├── e2e/                               # Local HTML fixtures, watch-corpus, scenarios, checklist.md
└── test/                              # Unit & integration tests organized by suite
```

### 1.3 v2 → v3 File Disposition Matrix

| v2 Surface | Action | v3 Destination & Notes |
|---|---|---|
| `companion/dsh.mjs`, `config/browser.patch.yml`, `.dsh-home/` | **DELETE** | Replaced by `src/agent/{agent-runner,session-store,compaction}.mjs` |
| `companion/bridge.mjs`, `companion/protocol.mjs` | **DELETE** | Replaced by direct in-process calls (`AgentRunner → BrowserExecutor`) and `ipc-host.mjs` |
| `companion/openrouter-proxy.mjs`, `companion/openrouter.mjs` | **REPLACE** | `src/llm/{router,providers-catalog}.mjs` builds JSON request bodies directly |
| `extension/manifest.json`, `background*.js`, `self-update.js` | **DELETE** | Replaced by Electron `src/main/*` and `electron-updater` (fail-closed idle updates) |
| `packages/dsh-browser-extension/lib/index.js` | **SPLIT & PORT** | Schemas → `shared/schemas.mjs`; guidance → `prompt-assembler.mjs`; hooks → `agent-runner.mjs` |
| `extension/sidepanel/browser.js` (18.9k LOC) | **PORT & MODULARIZE** | Re-hosted on `CdpController` (`src/browser/*`) without `chrome.scripting` serialization limits |
| `extension/sidepanel/coord-overlay.js`, `capture.js` | **UPGRADE** | Ported geometry math rendered via C++ `sharp` raw buffers in `image-pipeline.mjs` |
| `extension/sidepanel/docs-*.js`, `sheets-*.js`, `google-*.js` | **PORT 1:1** | `src/packs/google-{docs,sheets}/*` using `session.fetch` for authenticated exports |
| `lib/{reasoning,task-anchor,image-budget,repeat-guards,view-*}.js` | **PORT 1:1** | Moved directly into `src/llm/` and `src/agent/` with existing unit tests preserved |
| `companion/{marathon,watcher,watch-ledger,watch-judge,diary*,session-rules,lifetime-usage}.mjs` | **PORT 1:1** | Instantiated per session in `src/watcher/` instead of one global companion singleton |
| `extension/sidepanel/{index.html,style.css,app.js,plan-panel.js,watch-row.js,slash.js,speech-aura.js}` | **PORT & EXTEND** | Mounted in `src/renderer/` over `window.crazyAgent` IPC instead of loopback WebSocket |
| `companion/remote-*.mjs`, `android/` | **EXTEND** | Multi-session selection, deliverable preview/download, and Remote Takeover streaming |

---

## 2. Electron Workbench, Per-Session Browser Windows & Dual Rendering

### 2.1 Electron Security & Process Isolation Boundaries

1. **Main Process (`src/main/` + `src/agent/` + `src/browser/`):** Owns Node/OS APIs, SQLite, OS Keychain (`safeStorage`), LLM sockets, CDP sessions, MCP child processes, and permission enforcement.
2. **Shell UI Renderer (`BaseWindow` root `WebContents`):** Loads local `file://.../src/renderer/index.html` with `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, strict CSP (`default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'`), and `shell-preload.cjs` exposing a frozen `window.crazyAgent` RPC bridge. Navigation away from `index.html` and `window.open` are unconditionally blocked on the Shell UI `WebContents`.
3. **Untrusted Web Views (`WebContentsView` instances in `WorkspacePool`):** Run with `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, **zero preload script** (web pages have zero knowledge of `window.crazyAgent` or crazyAgent globals), and shared partition `persist:main`.

### 2.2 Per-Session Browser Workspaces ("Each Session Gets Its Own Window")

 crazyAgent v3 treats the **Session** as the primary unit of work. Every session owns a `BrowserWorkspace`:

```js
/**
 * @typedef {object} BrowserWorkspace
 * @property {string} sessionId
 * @property {Map<string, TabHandle>} tabs          // Ordered tabs belonging ONLY to this session
 * @property {string | null} activeTabId            // Currently selected tab in this session's window
 * @property {'auto' | 'live' | 'turbo'} modePref   // User pill selection (defaults to 'auto')
 * @property {'live' | 'turbo'} effectiveMode       // Computed real-time rendering state
 * @property {'setup' | 'driving' | 'takeover'} controlState
 * @property {number | null} userZoomOverride       // Null = Smart 80% Auto-Density
 * @property {{x: number, y: number, width: number, height: number}} stageBounds
 */
```

- **Layout Decoupling:** In `M0`, the Workbench renders:
  - **Left Rail (`44 px` collapsed icon rail ↔ `240 px` expanded drawer):** Parallel sessions list with live status chips (`👁 Live`, `⚡ Turbo · Step 12`, `✋ 2FA Needed`, `❓ Approval Pending`), plus a dedicated **`🌐 Setup Browser`** button for manual browsing/logins/bookmarks outside any chat turn.
  - **Chat & Plan Column (`380–440 px`, resizable):** The session's conversation, live tool stream, sticky Marathon checklist, Watcher alerts, Deliverable cards, and Composer.
  - **Session Browser Window (Remaining `3:2` / `16:10` stage, collapsible):** That session's dedicated browser chrome + `WebContentsView`. Because `WorkspacePool` binds views purely to a reported `{ x, y, width, height }` stage rectangle, future layout modes (e.g., 2×2 Multi-Session Watch Grid or Pop-Out OS Window) require zero executor or harness changes.

### 2.3 Non-VM `3:2` / `16:10` Geometry & `80%` Smart-Density Zoom Math

To deliver high information density on laptop/desktop monitors **without VM letterboxing, blurry scaling, or mobile `<1024 px` responsive collapses**:

1. **Edge-to-Edge Physical Bounds:** When mounted in `Live` mode, the active `WebContentsView.setBounds(stageRect)` fills 100% of the stage pane in native OS DIP coordinates. Blink rasterizes fonts and vectors natively at `deviceScaleFactor` (Retina/HiDPI crisp).
2. **`80%` Smart-Density Zoom (`computeEffectiveZoom`):**
   ```js
   const DEFAULT_AGENT_ZOOM = 0.80
   const MIN_DESKTOP_LOGICAL_WIDTH = 1280
   const MIN_AUTO_ZOOM_FLOOR = 0.65

   function computeEffectiveZoom(physicalDipWidth, userZoomOverride = null) {
     if (userZoomOverride !== null) return userZoomOverride
     // At physicalDipWidth >= 1024px, stays at crisp 0.80 (giving >= 1280px logical CSS width).
     // Between 832px and 1024px, scales smoothly down to 0.65 to hold the 1280px desktop layout floor.
     const neededForDesktop = physicalDipWidth / MIN_DESKTOP_LOGICAL_WIDTH
     return Math.max(MIN_AUTO_ZOOM_FLOOR, Math.min(DEFAULT_AGENT_ZOOM, Number(neededForDesktop.toFixed(3))))
   }
   ```
   - Example: On a `1536×960` (`16:10`) laptop with `44 px` rail + `400 px` chat column, the browser stage is **`1092 × 884` DIP**. At `0.80` zoom, the webpage receives **`1365 × 1105` (`~5:4` / `3:2`) logical CSS pixels**: full desktop toolbars (zero `⋯` overflow menus in Google Docs/Sheets), full multi-column tables, and **`1.56×` (`1 / 0.8²`) more page area visible above the fold**.
3. **Zoom-Exact Coordinate Basis Mapping (`src/browser/views.mjs`):**
   - Every captured view records `{ viewId, tabId, url, zoomFactor, dipWidth, dipHeight, cssWidth, cssHeight, imageWidth, imageHeight, layoutFingerprint }`.
   - Note a subtle Chromium CDP rule enforced in `CdpController` and covered by `M2` fixture tests: **`Input.dispatchMouseEvent` `(x, y)` coordinates are in widget DIP space (`cssPx * zoomFactor`), whereas `getBoundingClientRect()` inside the page returns zoomed CSS pixels (`cssPx`).**
   - Therefore:
     - Model image pixel `(imgX, imgY)` maps directly to widget DIP `(dipX, dipY)`:
       `dipX = (imgX / imageWidth) * dipWidth`, `dipY = (imgY / imageHeight) * dipHeight`.
     - Page DOM rects `(cssLeft, cssTop, cssW, cssH)` project onto widget DIP via `dipLeft = cssLeft * zoomFactor` and onto `modelImage` via `(dipLeft / dipWidth) * imageWidth`.
     - If window bounds or `zoomFactor` change between capture and a coordinate tool call (`browser_click_at`, `browser_drag`, `browser_select`), `findCoordinateBasisMismatch` fails closed with `CAPTURE_VIEWPORT_MISMATCH` (`attempted: false`) and returns a fresh view.
4. **Deterministic `Turbo` Offscreen Geometry:**
   - When a session runs in `Turbo` mode (unmounted from `BaseWindow`), its hidden `WebContentsView` holds fixed bounds **`{ x: 0, y: 0, width: 1080, height: 720 }`** at `zoomFactor = 0.80`, producing an exact **`1350 × 900` (`3:2` landscape)** logical desktop CSS viewport.

### 2.4 Morphing Browser Chrome & Glass Input Shield

Each session's browser window switches deterministically across three `controlState`s:

| Element | `setup` (Idle / Human Browsing) | `driving` (Active Agent Turn) | `takeover` (Paused / 2FA / Manual Fix) |
|---|---|---|---|
| **Top Bar Height** | `72 px` (Tab Strip + Omnibar) + optional `28 px` Bookmarks Bar | **`32 px` Compact Agent HUD** (auto-collapses bars) | `72 px` + Amber Takeover Banner (`▶ Hand Back to Agent`) |
| **Tab Strip & Omnibar** | Interactive tabs (`+`, close, reorder), editable URL/search + autocomplete | Read-only lock icon + authenticated `origin/path` + active tab title | Interactive (user can complete OAuth popups, 2FA, or navigate) |
| **Extensions & Adblock** | Bitwarden/1Password extension icons + Adblock shield active & clickable | Extension icons hidden; Adblock rules still active at network layer | Bitwarden/1Password icons clickable for manual vault unlock/fill |
| **Glass Input Shield** | **Off** — native 1:1 mouse, wheel, keyboard, context menu, DevTools | **Active in `Live` mode** — transparent overlay eats human pointer/wheel/key events; renders yellow agent cursor & step badge | **Off** — human has full native pointer & keyboard control |
| **Handover Contract** | Starting a turn collapses chrome, drops shield, sets `Emulation.setFocusEmulationEnabled(true)` | Clicking `✋ Pause & Take Over` pauses the runner before the next mutation dispatch and enters `takeover` | Clicking `▶ Hand Back` clears all `viewId` bases for the session (`USER_TAKEOVER`), re-locks shield, captures fresh view, resumes turn |

> **Implementation note on the Glass Input Shield in Electron:** Native `WebContentsView` sits in the OS compositor layer above HTML in the parent `WebContents`. Therefore, in `driving` + `Live` mode, input shielding is enforced in the **Main Process** by attaching a `before-input-event` blocker + transparent child overlay `WebContentsView` (with `setIgnoreMouseEvents(false)`) that renders the clean `agent-cursor.js` SVG layer on top of the web `WebContentsView` while programmatic CDP `Input.dispatch*` events bypass the overlay and hit the target `WebContents` directly.

### 2.5 Smart Auto `Live` ↔ `Turbo` State Machine

```js
function resolveEffectiveRenderMode(workspace, appState) {
  // Takeover ALWAYS mounts Live 60 FPS when the desktop window is visible & focused.
  if (workspace.controlState === 'takeover' && appState.windowVisible) return 'live'
  if (workspace.modePref === 'turbo') return 'turbo'
  if (workspace.modePref === 'live' && appState.windowVisible && workspace.isSelected) return 'live'
  // Smart Auto ('auto'):
  const watching = appState.windowVisible && appState.windowFocused && !appState.windowMinimized && workspace.isSelected
  return watching ? 'live' : 'turbo'
}
```

**Exact `Turbo` Mode Optimizations (`enterTurboMode(workspace)`):**
1. **Window Compositor Unmount:** Removes the web `WebContentsView` (and cursor overlay view) from `baseWindow.contentView` children so Chromium stops 60 Hz swap-chain presentation to the OS window manager, while `webContents.setBackgroundThrottling(false)` ensures timers, `requestAnimationFrame`, and network promises never stall.
2. **Zero UI Motion Tax:** `agentCursor.moveTo()` and `scroll({ behavior: 'smooth' })` collapse to instant `0 ms` transitions.
3. **Single-Buffer On-Demand Capture:** Non-visual DOM actions (`browser_read_text`, `browser_docs_read`, `browser_sheets_read`, `browser_tabs`, `browser_places`, `browser_downloads`, and `view: "none"`/`"compact"` steps that need no pixels) perform **zero pixel capture**. When a screenshot *is* needed by the model, `Page.captureScreenshot` runs once, composites model hitboxes/grid in C++ `sharp`, and **skips** generating a separate base64 `displayImage` for the UI (if the desktop window is visible with manual `Turbo` toggled on, the Stage Telemetry Card displays a lightweight `320 px` WebP thumbnail every few steps plus a `👁 Peek Live` button that re-mounts the view in `<1 ms`).

### 2.6 Close-to-Tray Lifecycle

- Clicking the window `×` button calls `baseWindow.hide()` instead of `app.quit()` whenever `settings.closeToTray === true` (default `true` on Linux).
- All running sessions automatically transition to `effectiveMode = 'turbo'`.
- `AutomationScheduler` cron jobs and `RemoteHub` (`127.0.0.1:17873`) remain fully operational: an Android prompt spawns or resumes a `Turbo` `WebContents` invisibly in the background and executes with full CDP fidelity.
- Explicit **`Quit crazyAgent`** (Tray menu or `Ctrl+Q`) gracefully aborts active turns, flushes `SessionStore` JSONL & `LifetimeUsageStore`, detaches debuggers, and exits cleanly.

---

## 3. "Normal Browser" Profile, Parallel Isolation, Places & Zero-Knowledge Passwords

### 3.1 Shared `persist:main` Profile & Browser Fingerprint Consistency

1. **Single Persistent Partition:** All sessions use `session.fromPartition('persist:main')` stored under `~/.config/crazyagent/profile/` (`0700`). Cookies, `localStorage`, IndexedDB, Cache Storage, Service Workers, and HSTS persist identically to normal Chromium.
2. **Clean Chrome User-Agent & Client Hints:** Strip `Electron/<ver>` and `crazyAgent/<ver>` tokens from `navigator.userAgent` and `sec-ch-ua` headers so Google Workspace, GitHub, Cloudflare, and banking/SaaS OAuth endpoints see standard `Chromium` / `Google Chrome` headers on Linux.
3. **Popup & OAuth Window Adoption (`setWindowOpenHandler`):**
   - Sites using `"Sign in with Google"` / SSO `window.open()` require a real opener relationship (`window.opener.postMessage`) inside the same cookie partition.
   - Instead of blocking popups or spawning unmanaged OS windows, `webContents.setWindowOpenHandler` returns `{ action: 'allow' }` with custom `createWindow` / `did-create-window` wiring that mounts the child `WebContents` **as a new tab inside the initiating session's Tab Group** and switches that session's active tab to the popup until `window.close()` fires (automatically returning focus to the opener tab).

### 3.2 `PlacesStore` (`node:sqlite`) & 1-Click Browser Importer

Using Node 24's built-in `node:sqlite` (`DatabaseSync`), `~/.config/crazyagent/places.sqlite` (`0600`) powers both the human browser UI and `browser_places`:

- **Tables:**
  - `bookmarks(id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, url TEXT, position INTEGER, folder INTEGER, created_at INTEGER)`
  - `pages(url TEXT PRIMARY KEY, title TEXT, visit_count INTEGER, typed_count INTEGER, last_visit_at INTEGER, favicon_blob BLOB)`
  - `fts_places` (FTS5 virtual table over `title` and `url` for `<2 ms` omnibar autocomplete and `browser_places` queries).
- **1-Click Importer (`src/browser/places-importer.mjs`):**
  - Auto-detects local profiles on Linux (`~/.config/google-chrome/`, `~/.config/microsoft-edge/`, `~/.config/BraveSoftware/Brave-Browser/`, `~/.mozilla/firefox/`).
  - Copies locked SQLite DBs to a temp read-only snapshot before reading so importing works **even while the user's normal Chrome/Edge/Firefox is open**.
  - Imports Bookmarks (preserving folder bar structure) and top/recent Browsing History.

### 3.3 Built-in Ad/Tracker Blocker & Chrome Password Extensions

1. **Network Adblocker (`src/main/adblock.mjs`):**
   - Uses `@ghostery/adblocker-electron` prebuilt EasyList + EasyPrivacy + uBlock filters attached to `persist:main`.
   - Cuts page load latency, third-party tracker noise, and cookie/ad overlays that obscure agent hitboxes.
   - Per-site `eTLD+1` allowlist toggle in the Omnibar shield icon (`adblockAllowlist` in settings); disabled automatically on `localhost` / `127.0.0.1`.
2. **Chrome Extension Support (`src/main/extensions-host.mjs`):**
   - Loads user-installed unpacked / `.crx` extensions (specifically tested for **Bitwarden** and **1Password** browser extensions) via `persistSession.extensions.loadExtension()` + `electron-chrome-extensions` browser-action popup routing in Human Setup / Takeover mode.
   - **Strict Agent Isolation Rule:** Extension background workers and `chrome-extension://` popup views are **never** attached by `CdpController`, never listed in `browser_tabs`, and never captured by `browser_screenshot`—preventing a prompt-injected task from inspecting an open password-manager popup.

### 3.4 Zero-Knowledge Keychain Vault & `browser_autofill_login`

For unattended background / `Turbo` / scheduled tasks that hit login walls without exposing secrets to any LLM:

1. **Encrypted Storage (`src/browser/keychain-vault.mjs`):**
   - Stores `{ id, origin, domain, username, encryptedPasswordBase64, totpMode: 'none' | 'takeover', updatedAt }` in `~/.config/crazyagent/vault.json` (`0600`), where `encryptedPasswordBase64` is encrypted via `electron.safeStorage.encryptString(password)` (backed by Linux `libsecret` / GNOME Keyring / KWallet).
   - Supports manual entry ("Save login?" bar in Human Setup mode) and 1-click CSV password import (Bitwarden / 1Password / Chrome CSV export, immediately shredding/zeroing buffers after encryption).
   - **Metadata-only visibility:** The agent can query saved login *availability* (`hasSavedLoginForUrl(tabUrl)` → `{ available: true, accounts: ['work@example.com'] }`), **never** the password.
2. **`browser_autofill_login` Execution Contract:**
   - **Arguments:** `{ account?: string, submit?: boolean }` (no URL argument—always binds to the session's active tab's **Electron-authenticated** `webContents.getLastCommittedURL()`!).
   - **Fail-closed guards:**
     - Refuses `http://` (except `127.0.0.1`/`localhost` test fixtures) with `AUTOFILL_INSECURE_ORIGIN`.
     - Refuses if the focused/target `<input type="password">` lives inside a cross-origin iframe whose committed frame origin does not match the vault entry's exact registrable domain/origin (`AUTOFILL_ORIGIN_MISMATCH`).
     - Refuses with `AUTOFILL_AMBIGUOUS_ACCOUNT` (listing account labels only) if multiple accounts match the origin and `account` was omitted.
     - Refuses in `Read-Only` permission mode (`PERMISSION_DENIED`).
   - **Trusted Injection:** Resolves visible username/email input + `<input type="password">` in an isolated world, focuses and dispatches trusted CDP fill directly from `KeychainVault` memory in Main Process, leaves password masking intact, redacts CDP debug logs, and optionally triggers submit. If a 2FA/OTP/Passkey screen follows, the model calls `agent_request_help` to trigger Desktop/Android Takeover.

### 3.5 Parallel Session Isolation over Shared `persist:main`

| Shared Resource Hazard | v3 Isolation Mechanism |
|---|---|
| **Tab cross-talk** | `WorkspacePool` maps `webContents.id -> sessionId`. `browser_tabs`, `browser_switch_tab`, and `browser_navigate` cannot enumerate or address tabs outside the caller's `sessionId`. |
| **Window/Input focus theft** | Every tab attaches `Emulation.setFocusEmulationEnabled({ enabled: true })`. CDP mouse/key events target that specific `webContents.debugger` without moving OS or sibling-tab focus. |
| **Same-document write races** | `SessionManager.acquireResourceLease(sessionId, canonicalKey)` extracts canonical document IDs (e.g., `gdocs:<docId>`, `gsheets:<spreadsheetId>`, `file:<realpath>`). A second concurrent session attempting a **mutating** tool on a leased resource fails closed with `RESOURCE_LOCKED_BY_PARALLEL_SESSION` (reads remain parallel). |
| **Downloads collision** | `persistSession.on('will-download', (event, item, webContents) => ...)` looks up `sessionId = pool.ownerOf(webContents.id)`, assigns collision-safe filename in `~/Downloads` via `item.setSavePath()`, suppresses OS save dialogs, and notifies only the owning session's `DownloadsManager`. |
| **System clipboard clobbering** | `browser_clipboard` defaults to a per-session in-memory `VirtualClipboard`. Native rich-HTML paste (used by `browser_docs_table` create) acquires `ClipboardBroker.withSystemClipboardLease(fn, { timeoutMs: 400 })`—preserving/restoring previous OS clipboard bytes atomically inside an async mutex so two parallel sessions never overlap. |

---

## 4. Custom In-Process Agent Harness (Replacing DSH)

### 4.1 `LlmRouter` (`src/llm/router.mjs`)

Direct `fetch` + `ReadableStream` SSE parser with zero external CLI subprocesses:

- **Supported Gateways:** OpenRouter (`https://openrouter.ai/api/v1`), DeepSeek (`https://api.deepseek.com/v1`), OpenAI, Google Gemini OpenAI-compatible/native endpoint, Anthropic Messages API, and custom Base URLs.
- **Native Request Shaping (no `openrouter-proxy.mjs` or `llm.patch.yml`):**
  - Injects OpenRouter `{ provider: { sort: 'latency' } }` directly into JSON bodies unless `:floor` or an explicit provider pin (such as the Watcher Judge's `morph/fp8` + `seed: 42`) is configured.
  - Maps the 7 canonical reasoning effort tiers (`off` → `'none'`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) to each provider's exact wire schema (`reasoning.effort`, `reasoning_effort`, or Anthropic `thinking.budget_tokens`).
  - Preserves `Auto` per-turn effort classification (`classifyPrompt` + `applyInterruptedEffortFloor` from `reasoning-policy.mjs`): resolved once at turn start and held constant for every step of the turn.
  - Applies explicit prompt-cache control breakpoints on stable system guidance + tool schemas + historical conversation prefix.
- **Stream Telemetry & Suspend Watchdog:**
  - Records `requestToStartMs`, `firstChunkMs`, `ttftMs`, `reasoningMs`, `totalMs`, `decodeTokPerSec`, `reasoningChars`, and disjoint `{ inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, reasoningTokens }` directly on each step record.
  - Retains the monotonic vs. wall-clock drift watchdog (`>= 60 s` forward jump while a model stream is open aborts cleanly with `MODEL_REQUEST_SUSPENDED`, never replaying prior mutations).

### 4.2 `SessionStore` & Exact-Token Image Offloading (`src/agent/session-store.mjs`)

Each session persists to `~/.local/share/crazyagent/sessions/<sessionId>/`:
- `meta.json` (`0600`): `{ sessionId, title, createdAt, updatedAt, modelId, providerBaseUrl, reasoningEffort, permissionMode, marathonEnabled, grantedDirs, pinnedRules }`.
- `events.jsonl` (`0600`): append-only immutable log of `user.message`, `assistant.step`, `tool.call`, `tool.result` (including full bounded `browserEvidence` up to 200 batch steps), `image.offload`, `compaction.summary`, `watch.alert`, `permission.decision`, and `turn.end`.
- `blobs/<sha256>.jpg`: deduplicated content-addressed image store for offloaded screenshots and debug inspection.

**Exact Vision Token Accounting (`src/llm/token-estimator.mjs`):**
- Fixes DSH's 15× screenshot token miscount by calculating actual image tile tokens per model family from `{ width, height }` (e.g., `ceil(w/28) * ceil(h/28)` or `85 + 170 * tiles_512`, with conservative fallback `ceil((w * h) / 750)`).
- `image-budget.mjs` retains `imageHistoryKeep = 2` and `MID_TURN_IMAGE_GAP = 4`, plus page-transition offloading on completed origin/path navigation, non-canvas tab switch, or verified `docs_read`/`sheets_read`—replacing older screenshot blocks in the active prompt projection with `[Screenshot offloaded: viewId=14, url=..., 1280x900]` in a batched pass so prompt cache hit rates stay `>90%`.
- `compaction.mjs` triggers only when total true estimated tokens exceed `thresholdRatio: 0.55` of the model context window, summarizing older turns while keeping the last `20,000` tokens verbatim.

### 4.3 `AgentRunner` Turn & Step Loop (`src/agent/agent-runner.mjs`)

```mermaid
flowchart TD
    Start["submitTurn(prompt, attachments)"] --> Prep["Resolve Auto Effort + Build <current_view>, AUTO_CAPTURE_NOTE, Diary, Rules, Permission Block"]
    Prep --> Step["LlmRouter.streamStep(messages, activeToolSchemas, abortSignal)"]
    Step --> CheckLeaked{"Leaked DSML tool text\nor empty pre-tool step?"}
    CheckLeaked -->|"Yes (<= 2 retries)"| SteerLeak["Append visible agent-notice steer & loop"]
    SteerLeak --> Step
    CheckLeaked -->|"No"| HasTools{"Tool calls emitted?"}
    HasTools -->|"Yes"| Schedule["Partition calls: Parallel-Safe Reads (max 4) vs. Exclusive Serial Barriers"]
    Schedule --> Gate["For each call: Ajv Schema Check -> RepeatGuard -> PermissionGate (ReadOnly/Ask/Full)"]
    Gate --> Exec["Execute Tool -> Record structured browserEvidence -> TaskAnchor (every 20th) -> Dynamic Pack Arming"]
    Exec --> Prune["Mid-turn / Transition ImageBudget Pass + Drain queued <watcher_advisory>"]
    Prune --> Step
    HasTools -->|"No (Model wants to stop)"| StopChecks{"Max-tokens cutoff,\nplanRuntime.stopping,\nor Docs/Sheets dirty final check?"}
    StopChecks -->|"Needs steer"| SteerStop["Append token-limit / plan / final-read steer & loop"]
    SteerStop --> Step
    StopChecks -->|"Satisfied or 1-nudge exhausted"| Done["Commit turn.end -> Update LifetimeUsageStore -> Trigger DiarySuggester"]
```

- **Instant `<5 ms` `AbortController` Stop:** `session.stop()` aborts `turnAbortController`, cancelling any active HTTP SSE fetch, cancelling any pending `ApprovalBroker` wait, and firing `CdpController.cancelPending(sessionId)` so zombie browser mutations never dispatch late. The interrupted transcript remains hot in memory—the user's next prompt continues immediately with `applyInterruptedEffortFloor` applied and zero process reboot.
- **Pre-action / Malformed Retries Preserved:** `MALFORMED_RESPONSE` retries once (with explicit *"call JSON did not parse and did not execute"* notice if earlier calls in the turn already ran); `TRANSPORT` retries once pre-action only.

---

## 5. Direct CDP Browser Executor & Native `sharp` Image Pipeline

### 5.1 Browser-Level CDP (`src/browser/cdp-controller.mjs`)

Replacing `chrome.debugger` + `chrome.scripting` with Electron's `webContents.debugger`:

1. **Persistent Turn Lease Without Infobars:** Attaching `webContents.debugger.attach('1.3')` inside Electron produces **zero yellow Chrome debugging infobar**, eliminating viewport height jumps and `ROLE_CLICK_STALE_TARGET` infobar reflows.
2. **Flat Cross-Origin Iframe (OOPIF) Piercing:**
   - Immediately upon attach, sends `Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: false, flatten: true })`.
   - Sub-frames hosted in separate site-isolated renderer processes receive flat `cdpSessionId` handles (explicitly excluding `chrome-extension://` targets).
   - **What this unlocks over v2:** `browser_upload`, `browser_click`, `browser_type`, and `browser_find` work cleanly inside legitimate cross-origin payment/embed/widget iframes while preserving explicit frame-identity tracking (`frameId` + `backendNodeId`) so stale or swapped frames still fail closed!
3. **Hybrid C++ + Isolated-World Observation (`snapshot-dom.mjs`):**
   - Uses `Accessibility.getFullAXTree` + `DOMSnapshot.captureSnapshot` alongside an isolated-world (`Page.createIsolatedWorld({ worldName: 'crazyagent_labels' })`) label reconciler.
   - Web pages running in `MAIN` world cannot detect, tamper with, or spoof crazyAgent's label registry handles (`labels.mjs` cumulative IDs + tag/role/text signature recovery).

### 5.2 Native `sharp` Image & Overlay Pipeline (`src/browser/image-pipeline.mjs`)

Replaces v2's multi-hop base64 `HTMLCanvasElement.toDataURL` pipeline:

1. **Capture:** Calls `Page.captureScreenshot({ format: 'png', captureBeyondViewport: false })` (or raw `webContents.capturePage()` `NativeImage.toBitmap()` BGRA buffer when focused/mounted) and verifies captured dimensions against `dipWidth × DPR` (`CAPTURE_VIEWPORT_MISMATCH` guard).
2. **Fast Native Resize & Hash:** Resizes in C++ `libvips` (`sharp`) to `captureWidth` (default `1280 px`), computes SHA-256 over raw pixels for `ImageDedupe`, and runs fast buffer pixel-diff against the tab's prior capture for `observed.pixelChanged`.
3. **Model-Only Overlays (`<2 ms` SVG-over-raw-buffer composite in `sharp`):**
   - Generates crisp SVG vector layers for labelled control hitboxes, `coord-overlay.js` viewport coordinate grids (on canvas editors), region loupes (`planRegionLoupe`), and missed-click markers—composited **only** onto `modelImage` (JPEG `quality: 72`).
   - When `effectiveMode === 'live'`, emits the unannotated `displayImage` buffer to the Shell UI; in `turbo` mode, skips `displayImage` encoding completely.

### 5.3 Preserved Core Invariants Across All 28 Standing Browser Tools

- **28 Standing Browser Tools:** v2's 27 tools (25 browser + `agent_request_help` + conditional `browser_plan`) **plus** `browser_autofill_login`.
- **Refusals stay refusals:** `STALE_VIEW`, `AMBIGUOUS_VIEW`, and `NO_VIEW` return `attempted: false, mutationPossible: false` with a fresh full view.
- **Trusted input only:** Never mutate `contenteditable` with `execCommand` or `selectNodeContents`; `Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`, `Input.insertText`, and `Input.setInterceptDrags` / `Input.dispatchDragEvent` remain the sole surface mutation primitives.
- **Forbidden chords rejected in code:** `Ctrl/Cmd+W`, `Ctrl/Cmd+F4`, `Ctrl/Cmd+Q`, and `Alt+F4` fail before CDP dispatch.
- **Strict separation of evidence & outcome:** Every mutating result carries independent `{ observed, expectation, outcome, mutationPossible }`; failed `expect` checks never trigger automatic retry or re-mutation.

---

## 6. Expanded Desktop Agent Packs, Deliverables, Scratchpad, MCP & Scheduler

### 6.1 Dynamic Tool-Pack Arming & Prompt Budget Discipline

Exposing 50+ full JSON schemas on every turn degrades small-step TTFT and model tool accuracy. `ToolRegistry` enforces **two-tier dynamic arming**:

1. **Always Armed (Standing Roster — 30 tools, +1 `browser_plan` in Marathon):**
   - 28 Browser tools (`browser_*` + `browser_autofill_login` + `agent_request_help`)
   - `file_write_deliverable` (direct output creation to `~/Downloads` + inline chat card)
   - `code_scratchpad` (sandboxed Node.js / Python data processor)
   - Lightweight capability discovery/activation tools when configured: `desktop_tools_enable` (arms `local_fs` and/or `shell` packs for the session) and `mcp_discover` (lists configured MCP servers and arms requested server tools for subsequent steps).
2. **Auto-Armed URL Site Packs (Zero extra step required):**
   - `google_workspace` (`browser_google_rename`), `docs` (7 tools), and `sheets` (6 tools) arm automatically at turn start or mid-turn whenever an Electron-authenticated tab URL matches Google Docs/Sheets/Slides (`site-packs.mjs`), resetting on `/new` or session switch.
3. **Guidance Budget Gate:** Standing system prompt (persona + core browser + deliverables/scratchpad + permission contract) is test-enforced at **`<= 16,500` characters**; conditional Docs/Sheets/MCP blocks inject once upon arming without invalidating earlier cached prompt turns.

### 6.2 Direct Deliverables (`file_write_deliverable` — `src/packs/deliverables.mjs`)

Fulfilling *"write files (`.txt`, `.md`, etc.) to download directly"* with desktop + Android visibility:

- **Schema:**
  ```js
  {
    filename: { type: 'string', minLength: 1, maxLength: 180 }, // basename only, sanitized
    format: { enum: ['md', 'txt', 'csv', 'tsv', 'json', 'html', 'svg', 'xml', 'yaml'] },
    content: { type: 'string', maxLength: 2_000_000 },
    overwrite_session_file: { type: 'boolean' } // only overwrites a deliverable created in THIS session
  }
  ```
  *(Binary deliverables like `.png`, `.pdf`, `.xlsx` generated inside `code_scratchpad` also register through the exact same `DeliverableService.publishFromScratchpad()` pipeline!)*
- **Execution & Safety:**
  - Rejects path traversal (`..`, `/`, `\`) and executable extensions (`.sh`, `.desktop`, `.AppImage`, `.exe`, `.bashrc`).
  - Writes atomically into `~/Downloads` using collision-safe naming (`report.md` → `report (1).md` unless updating the exact file created earlier in the same session).
  - Permitted automatically in **`Ask`** and **`Full Access`** modes (refused in `Read-Only`).
- **UI & Phone Experience:**
  - Emits a `deliverable.created` event rendered in chat as an **Inline Deliverable Card**: shows filename, byte size, format badge, collapsible inline preview (rendered Markdown, formatted CSV table preview, or image thumbnail), **`Open`**, and **`Show in ~/Downloads`**.
  - Indexes the file ID in `RemoteHub` so the **Android app** renders the same card with **inline preview** and **1-tap Download to Phone**.

### 6.3 Sandboxed Python / Node.js Data Scratchpad (`code_scratchpad` — `src/packs/scratchpad.mjs`)

Gives the agent an instant local computation engine for scraping aggregation, CSV/JSON/Excel cleaning, math verification, and chart/PDF generation:

- **Schema:**
  `{ runtime: 'node' | 'python3', code: string, attach_downloads?: string[], publish_outputs?: string[], timeout_ms?: 1000..60000 }`
- **Confinement & Isolation:**
  - Runs inside an ephemeral per-session directory `~/.local/share/crazyagent/scratch/<sessionId>/` (`0700`, wiped on session delete or `npm run clean`).
  - Named `attach_downloads` files are validated via `downloads-manager.mjs` (realpath inside `~/Downloads`, regular files only) and read-only staged/bind-mounted into `./inputs/`.
  - Files written by the script into `./outputs/` listed in `publish_outputs` are promoted into `~/Downloads` as **Inline Deliverable Cards**.
  - **Sandbox Enforcement (Linux-first):**
    - Cleans `process.env` completely (`PATH`, `LANG`, `TZ`, `HOME=/scratch`, `TMPDIR=/scratch/tmp`—**zero** API keys, tokens, or `SSH_AUTH_SOCK`).
    - On Linux when `bwrap` (bubblewrap) is present (standard on Ubuntu/Debian/Arch/Fedora): wraps execution in `bwrap --unshare-net --ro-bind /usr /usr ... --bind <scratchDir> /work`—giving **zero network exfiltration** and **zero access to `$HOME`, `~/.ssh`, or `~/.config/crazyagent/profile` Cookies**!
    - Because it runs isolated with `--unshare-net` and confined `$HOME`, `code_scratchpad` executes freely in **`Ask`** mode without nagging the user! (If `bwrap` is absent on a host, `Ask` mode warns once and runs with restricted `cwd`/env or prompts if web-tainted.)

### 6.4 Local Filesystem (`local_fs`), Local Shell (`shell_exec`) & MCP Client (`mcp-manager.mjs`)

1. **`local_fs` Pack (`fs_list`, `fs_read`, `fs_write`, `fs_edit`):**
   - Users can attach/grant one or more project directories per session via the Composer folder button (`session.grantedDirs`).
   - Every path resolves via `fs.realpath` (and parent `realpath` for new files) to prevent symlink escapes.
   - Sensitive dotfiles (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/crazyagent`, `.env*` secrets) are hard-blocked even in `Full Access` unless explicitly allowlisted in OS settings.
   - In `Ask` mode: reads inside `session.grantedDirs` auto-allow; **writes/edits** or any path outside `session.grantedDirs` pause for user confirmation showing an exact unified diff preview.
2. **`shell_exec` Pack:**
   - Spawns bash in its own process group (`detached: true` PGID) so `Stop` / timeout kills the entire descendant tree cleanly (never using broad `pkill` by binary name).
   - Caps stdout/stderr to `64 KB` (tail + head summary) and redacts known secrets.
   - In `Read-Only`: hard-refused. In `Ask`: **always** requires deterministic pre-execution user approval displaying command, `cwd`, and taint warning if the turn read untrusted web pages. In `Full Access`: runs directly.
3. **`mcp-manager.mjs` (Model Context Protocol Client):**
   - Reads server definitions from `~/.config/crazyagent/mcp.json` (`0600`) + Settings UI (`stdio` and `Streamable HTTP / SSE` transports using `@modelcontextprotocol/client`).
   - Classifies tools using MCP annotations (`readOnlyHint`, `destructiveHint`) + local policy overrides (defaulting unannotated external MCP tools to `mutating`).
   - `mcp_discover` shows connected servers + 1-line summaries; calling `mcp_enable({ server })` arms `mcp__<server>__<tool>` for the session.

### 6.5 Google Workspace Packs (`google_workspace`, `docs`, `sheets`)

Ports v2's complete guarded semantic implementation (`src/packs/google-docs/*`, `src/packs/google-sheets/*`):
- Replaces MV3 extension `fetch()` in `docs-export.js` and `sheets-export.js` with **`persistSession.fetch(exportUrl, { credentials: 'include' })`** executed directly in Main Process—inheriting the user's Google session cookies from `persist:main` with bounded timeouts, `Retry-After` backoff, tab-scoped `&tab=` parameters, and fail-closed TTL caching.
- Keeps every single Docs/Sheets invariant: exact occurrence/ordinal matching (no guessing duplicates), inherited-style collateral checks, `DOCS_TABLE_COLOR_UNAVAILABLE` fail-closed colors, two-cell horizontal merge verification, `ClipboardBroker` mutex for HTML table paste, and turn-end `docsFinalCheck` / `sheetsFinalCheck` reconciliation nudges.

### 6.6 Tray `AutomationScheduler` (`src/scheduler/automation-scheduler.mjs`)

- Persists scheduled jobs in `~/.config/crazyagent/schedules.json` (`0600`):
  `{ jobId, name, cronExpr, timezone, enabled, prompt, startUrl?, permissionMode: 'read-only' | 'ask' | 'full-access', marathon: boolean, modelId?, notifyPhone: boolean }`.
- When triggered (including while the app window is hidden in the system tray):
  1. Spawns a dedicated scheduled session in **`Turbo` mode**.
  2. Executes the prompt under the job's configured `permissionMode` (defaulting new scheduled jobs to `Ask` or `Read-Only` unless the user explicitly configures `Full Access`).
  3. On completion, archives deliverables to `~/Downloads` and sends an FCM `CRON_DONE` summary push (or `HELP_2FA` / `ASK_APPROVAL` actionable push if paused mid-run!) to Android.

---

## 7. Codex-Style 3-Tier Permission Engine & Web-Taint Security

Every session stores `permissionMode: 'read-only' | 'ask' | 'full-access'` (default: **`'ask'`**), displayed as a 3-state pill right in the Composer and switchable mid-session from Desktop or Android.

### 7.1 Deterministic Pre-Execution Decision Matrix (`src/permissions/permission-gate.mjs`)

| Capability / Action | `Read-Only` (`consult`) | `Ask` (Default — Workspace Safe) | `Full Access` |
|---|---|---|---|
| **Web observation** (`navigate`, `screenshot`, `read_text`, `find`, `scroll`, `wait_for`, `tabs`, `places`, `docs_read`, `sheets_read`) | **Allow** | **Allow** | **Allow** |
| **Ordinary web interaction** (`click`, `type`, `press_key`, `select_option`, `drag`, `upload` from `~/Downloads`, `download`) | **Refuse** (`READ_ONLY_MODE`) | **Allow** *(except irreversible guard below)* | **Allow** |
| **Irreversible web submit backstop** (`CONFIRM_GUARD_PATTERN`: pay/buy/checkout/delete/send/transfer, or POST submit backstop) | **Refuse** | **Ask User Approval** (`CONFIRMATION_REQUIRED`) | **Allow** |
| **Google Docs / Sheets mutations** (`docs_write`, `docs_replace`, `docs_format`, `docs_table`, `sheets_write`, `google_rename`) | **Refuse** | **Allow** *(within non-locked doc; delete_table/sheet prompts if destructive)* | **Allow** |
| **Zero-knowledge `browser_autofill_login`** | **Refuse** | **Allow** on user-saved exact HTTPS origin *(prompts if origin first-time/tainted)* | **Allow** on exact HTTPS origin |
| **Direct Deliverables (`file_write_deliverable` → `~/Downloads`)** | **Refuse** | **Allow** | **Allow** |
| **Sandboxed `code_scratchpad` (`bwrap --unshare-net` isolated)** | **Allow** *(read-only, no deliverable publish)* | **Allow** *(Prompt if `bwrap` missing & turn is web-tainted)* | **Allow** |
| **Granted folder reads (`fs_list`, `fs_read` inside `grantedDirs`)** | **Allow** | **Allow** | **Allow** |
| **Granted folder writes (`fs_write`, `fs_edit`) or ungranted paths** | **Refuse** | **Ask User Approval** *(shows unified diff & realpath)* | **Allow** *(except hard-blocked secret stores)* |
| **Local Shell (`shell_exec`)** | **Refuse** | **Ask User Approval** *(shows exact command, cwd & taint badge)* | **Allow** |
| **External MCP tools** | **Allow** `readOnlyHint: true` only | **Allow** `readOnlyHint: true`; **Ask User Approval** on mutating/unannotated | **Allow** |

### 7.2 Untrusted-Web Taint Tracking (`src/permissions/taint-tracker.mjs`)

- Whenever a turn ingests external web page content (`<current_view>` from a non-`about:blank` URL, `browser_read_text`, `browser_screenshot`, `browser_find`, `browser_docs_read`, `browser_sheets_read`, or external `mcp_*` output), `taintTracker.markTainted(sessionId, turnId, sourceOrigin)` marks the turn **web-tainted** with the list of visited origins.
- Any `Ask`-mode approval card triggered on a tainted turn prominently displays:
  `⚠️ Triggered after reading external web content from: <origins>` alongside the exact shell command, file diff, or MCP payload—defeating silent indirect prompt-injection escalation.
- Approving an `Ask` card unblocks **only that exact canonicalized tool invocation** (bound by SHA-256 of `{ tool, canonicalArgs }`), never granting a blanket bypass for different arguments later in the turn.

---

## 8. Multi-Session `RemoteHub` v3 & Android Remote Takeover

Preserves loopback binding (`127.0.0.1:17873`, exposed exclusively via tailnet-only Tailscale Serve, `0600` bearer token, `conan-evo-x3` FCM sender rule intact) while upgrading from single-session v2 to full multi-session v3 control.

### 8.1 Security Boundaries Retained from v2

- Remote clients **never** read or modify LLM API keys, vault passwords, `mcp.json`, or arbitrary host filesystem paths.
- Remote clients **cannot** elevate a session's permission mode *upward* to `Full Access` remotely unless `allowRemoteFullAccess: true` is explicitly enabled on the desktop Settings screen (`Read-Only` ↔ `Ask` switching and per-call `Ask` Approve/Deny are always supported).

### 8.2 New `/remote/v1` Endpoints & WebSocket Frames

1. **Multi-Session Control:**
   - `GET /remote/v1/sessions` → active + recent persisted sessions with `{ sessionId, title, status, effectiveRenderMode, permissionMode, marathonEnabled, openAlert, openApproval, deliverableCount, activeUrl }`.
   - `POST /remote/v1/sessions` → creates a new session (runs in headless `Turbo` mode automatically if desktop is closed to tray) and optionally submits its initial prompt.
   - `POST /remote/v1/sessions/:id/message` | `/stop` | `/marathon` | `/permission` | `/approval` (`{ requestId, decision: 'approve' | 'deny' }`).
2. **Remote Deliverables:**
   - `GET /remote/v1/sessions/:id/deliverables` → metadata list for files published via `file_write_deliverable` / `code_scratchpad`.
   - `GET /remote/v1/deliverables/:deliverableId/download` → streams ONLY registered regular files verified inside `~/Downloads` by `DeliverableService` (never accepting raw path parameters).
3. **Remote Takeover (`WS /remote/v1/sessions/:id/takeover`):**
   - Opens an on-demand interactive session against that session's active `WebContents`:
     - Enters `controlState = 'takeover'` (pausing agent mutations).
     - Streams adaptive low-latency WebP/JPEG frames (`3–8 FPS` only on paint damage, `captureWidth: 960`) while the phone sheet is open; stops streaming the instant the WS closes (`0%` idle overhead).
     - Accepts strictly typed input frames:
       - `{ type: 'pointer', action: 'tap' | 'double_tap' | 'drag' | 'scroll', normX: 0..1, normY: 0..1, ... }` → mapped through `dipWidth`/`dipHeight` to trusted CDP `Input.dispatchMouseEvent`.
       - `{ type: 'text', text: string }` / `{ type: 'key', key: string }` → trusted CDP key/text dispatch (rejecting forbidden chords).
       - `{ type: 'autofill', account?: string }` → invokes zero-knowledge `KeychainVault` fill in Main Process without sending credentials over the wire.
       - `{ type: 'resume' }` → exits Takeover, invalidates all session `viewId` bases (`USER_TAKEOVER`), captures a fresh baseline view, and resumes the paused turn.

---

## 9. Phased Milestones (`M0` → `M7`) & Independent Verification Gates

Every milestone must pass three escalating gates before advancing (`implemented → loaded → exercised → independently accepted`):
1. **Unit & Contract Gate (`npm test`):** Pure fast `node:test` suites (`<10 s`), fake LLM streams, fake CDP transports, schema & redaction checks.
2. **Isolated Electron Fixture Gate (`scripts/electron-*-e2e.mjs`):** Launches the real v3 Electron app against an isolated temporary `userData` directory (`--user-data-dir=/tmp/ca-v3-e2e-<run>`) and local HTTP fixture server (`127.0.0.1:17872`), asserting real DOM/file/SQLite/CDP ground truth without live model calls.
3. **Real-Model Acceptance Gate (`scripts/model-eval.mjs`):** Runs scripted tasks on an isolated profile at **fixed medium reasoning effort** (`k >= 3–5` repeats on key scenarios) scored exclusively by external ground-truth checkers.

---

### Milestone `M0` — Clean v3 Branch, Electron Workbench & Morphing Browser Stage
- **Scope:**
  - Tag `v2.7.3-final` / `v2-legacy`; initialize clean pure-ESM `v3` tree (`package.json` with Electron, `sharp`, `ajv`, `@ghostery/adblocker-electron`).
  - Build `BaseWindow` + Shell UI (`index.html`, Geist CSS), collapsible `44 px` Session Rail, right-hand Chat/Plan shell, and `WorkspacePool` per-session `WebContentsView` mounting.
  - Implement `persist:main` profile normalization (clean Chrome UA/Client Hints, OAuth popup adoption into Session Tab Group), `PlacesStore` (`node:sqlite` bookmarks/history + 1-click Chrome/Edge/Firefox importer), Adblock shield toggle, and Chrome extension loader (Bitwarden/1Password toolbar popup in `setup`/`takeover` modes).
  - Implement **`80%` Smart-Density Zoom (`1280 px` logical floor)**, Morphing `72 px` Setup Chrome ↔ `32 px` Agent HUD, Main-process **Glass Input Shield** + yellow cursor overlay, `<1 ms` **`Smart Auto` `Live` ↔ `Turbo`** mount/unmount state machine, and **Close-to-Tray** background lifecycle.
- **Exit Gates:**
  - `npm run test:workbench` (zoom math, `Live`/`Turbo` transitions, popup tab-group scoping, `PlacesStore` SQLite FTS & importer).
  - `scripts/electron-workbench-e2e.mjs`: verifies zero `window.crazyAgent` leakage into web pages, `80%` zoom producing `>= 1280 px` logical `window.innerWidth` inside a `1024 px` pane, Glass Input Shield blocking human clicks while allowing CDP clicks, `<5 ms` `Live` ↔ `Turbo` detach/reattach with intact DOM state, OAuth popup opening inside the session's Tab Group, and window close hiding to tray while background tab JS continues running.

---

### Milestone `M1` — Custom In-Process `AgentRunner`, `LlmRouter`, `SessionStore` & Codex Permissions
- **Scope:**
  - Implement `LlmRouter` (direct SSE streaming, OpenRouter `sort: 'latency'`, 7 effort wire levels, `Auto` classifier + interrupted floor, suspend watchdog).
  - Implement `SessionStore` (`0600` JSONL, SHA-256 blob store, exact tile-based `estimateImageTokens`, `image-budget.mjs` offloading, `55%` `compaction.mjs`) and `AgentRunner` (parallel-read fan-out `max: 4`, serial mutation barrier, `<5 ms` `AbortController` Stop, DSML/cutoff `steer` recovery, `task-anchor.mjs`, `repeat-guards.mjs`).
  - Implement `PermissionGate` (`Read-Only` / `Ask` / `Full Access` composer pill), `TaintTracker`, and `ApprovalBroker` pre-execution pause/approve/deny flow.
- **Exit Gates:**
  - `npm run test:agent` & `npm run test:permissions` (100% coverage of permission matrix, SHA-256 single-call approval binding, web-taint escalation, `<5 ms` abort teardown, JSONL crash-safe resume, exact image-token offloading preserving prefix byte-identity).
  - Live single-tool smoke turn in Electron verifying streaming deltas, instant Stop + seamless follow-up continuation without process restart, and `LifetimeUsageStore` accounting.

---

### Milestone `M2` — Direct CDP Browser Executor, `sharp` Overlays & Zero-Knowledge Autofill
- **Scope:**
  - Build `CdpController` (`Target.setAutoAttach({ flatten: true })` piercing OOPIFs while filtering `chrome-extension://` targets) and `image-pipeline.mjs` (C++ `sharp` resize, hitboxes, grids, loupes, pixel-diff, dual `modelImage`/`displayImage` in `Live` vs. single-buffer on-demand in `Turbo`).
  - Port all 27 core browser tools (`snapshot-dom.mjs` `DOMSnapshot` + `AXTree` + isolated-world `labels.mjs`, zoom-exact `views.mjs` `viewId` guards, trusted `drag.mjs`, `action-expect.mjs`, `dialogs.mjs`, `will-download` per-session `downloads-manager.mjs`, `clipboard-broker.mjs`).
  - Implement `KeychainVault` (`safeStorage` encryption + CSV importer) and zero-knowledge `browser_autofill_login` with HTTPS/origin/iframe fail-closed guards and log redaction.
  - Wire **Two Parallel Sessions** end-to-end with virtual focus (`Emulation.setFocusEmulationEnabled(true)`), Tab Group isolation, and `Take Over` → `Hand Back` `viewId` invalidation.
- **Exit Gates:**
  - Ported `test:targeting` and `test:executor` suites green.
  - `scripts/electron-executor-e2e.mjs`: verifies click/role-click/drag/expectation/dialogs, **cross-origin iframe file upload & click** (previously blocked in v2 MV3!), zoom-0.8 coordinate accuracy, unfocused/tray `Turbo` capture, two concurrent sessions typing/clicking/downloading simultaneously with zero focus or tab cross-talk, and `browser_autofill_login` authenticating a local HTTPS fixture with zero password leakage in JSONL/logs.

---

### Milestone `M3` — Deliverables, Python/Node Scratchpad, Local Files, Shell & MCP Packs
- **Scope:**
  - Implement `DeliverableService` (`file_write_deliverable` → `~/Downloads` + inline chat `deliverable-card.js` Markdown/CSV/image preview).
  - Implement `code_scratchpad` (`0700` ephemeral session dir, `~/Downloads` input staging, deliverable promotion, clean env, Linux `bwrap --unshare-net` confinement).
  - Implement dynamic `local_fs` (`grantedDirs` picker, `realpath` confinement, diff approval in `Ask` mode), `shell_exec` (PGID tree cleanup, web-tainted `Ask` approval card), and `mcp-manager.mjs` (`mcp_discover` + lazy server arming + `readOnlyHint` gating).
- **Exit Gates:**
  - `npm run test:packs` (traversal/symlink escape rejection, `bwrap` network/home isolation, secret dotfile blocklist, tainted-turn `shell_exec` / mutating-MCP `Ask` pauses, prompt character ceiling `<= 16,500` standing).
  - `scripts/electron-packs-e2e.mjs` + real-model medium-effort scenario: scrape a multi-page fixture table, process & chart it in `code_scratchpad` (Python/Node), and publish both `.md` and `.csv`/`.png` deliverables verified independently on disk in `~/Downloads`.

---

### Milestone `M4` — Google Workspace Packs (`google_workspace`, `docs`, `sheets`)
- **Scope:**
  - Port `site-packs.mjs`, `google-workspace.js`, all 7 `docs-*` tools, and all 6 `sheets-*` tools onto `persistSession.fetch` exports + `CdpController` + `ClipboardBroker` native-paste mutex + `ResourceWriteLease` (`gdocs:<id>` / `gsheets:<id>` parallel lock) + `docsFinalCheck` / `sheetsFinalCheck`.
- **Exit Gates:**
  - All 389+ `test:docs` and `test:sheets` unit tests green.
  - `scripts/electron-docs-e2e.mjs` & `scripts/electron-sheets-e2e.mjs` + signed-in disposable Google Doc & Sheet medium-effort real-model acceptance (`e2e/checklist.md` §3 A–D) with independent export & reload-persistence verification.

---

### Milestone `M5` — Per-Session Marathon, Watcher/Judge, Diary & Tray Cron Scheduler
- **Scope:**
  - Instantiate `Marathon`, `PlanRuntime`, `Watcher`, `WatchLedger`, `WatchJudge` (`morph/fp8` + `seed: 42`), `UserDiary` + `DiarySuggester`, and `SessionRules` (`/pin`, `/unpin`) cleanly per concurrent session (including optional crash/restart Marathon checklist restore).
  - Build `AutomationScheduler` (`schedules.json`, cron parser, tray-background `Turbo` session execution, deliverable summary notifications).
- **Exit Gates:**
  - `npm run test:watcher` + `scripts/watcher-eval.mjs --repeat 5` maintaining `1.000` stuck catch / `0` false alerts on the committed `e2e/watch-corpus`.
  - `scripts/electron-scheduler-e2e.mjs`: closes window to tray, fires a scheduled `Turbo` job, verifies independent completion + deliverable file in `~/Downloads`.

---

### Milestone `M6` — Multi-Session `RemoteHub` v3 & Android Remote Takeover / Deliverables
- **Scope:**
  - Upgrade `src/remote/{remote-server,remote-hub,remote-takeover,remote-push}.mjs` and `android/` (multi-session list/spawn/switch, `Read-Only`/`Ask` toggle & approval cards, remote deliverable preview & download, on-demand WebP/JPEG Remote Takeover stream + trusted tap/type/keychain-autofill/resume).
  - Record new golden protocol fixtures in `scripts/remote-protocol-fixtures.mjs` pinned against the Kotlin reducer.
- **Exit Gates:**
  - `npm run test:remote` + `./gradlew testDebugUnitTest` in `android/` green.
  - Live tailnet phone check (keeping `conan-evo-x3` pairing intact): start a background tray session from Android, approve an `Ask` gate, perform a Remote Takeover tap/type + Resume on a 2FA fixture, and download a generated `.md` deliverable to the phone.

---

### Milestone `M7` — Head-to-Head v2 vs. v3 Benchmark & Linux Release Packaging
- **Scope:**
  - Run matched `scripts/model-eval.mjs` suites at **fixed medium effort** comparing `v2.7.3` vs. `v3 Live` vs. `v3 Turbo` from identical fixture initial states, recording:
    - Independent task completion, partial rate, and collateral mutations;
    - Total wall time, step count, `captureMs + encodeMs` (target: `<5 ms` in v3 `sharp` vs. `40–150 ms` in v2), action overhead (`Turbo` vs. `Live`), and renderer CPU/RSS memory across 1 and 3 concurrent sessions;
    - Failed tool calls, retries, and wrong-target actions.
  - Package Linux `.AppImage` and `.deb` artifacts (`electron-builder`), desktop entry, tray icon assets, and fail-closed idle auto-update verification; promote `v3` branch and publish `docs/STATUS.md` ground-truth report.

---

## 10. Non-Negotiable v3 Invariants Summary

1. **No web page ever gains privileged IPC.** `WebContentsView` tabs run sandboxed with zero preload globals; only the local Shell UI `WebContents` speaks to `ipcMain`, and all tool arguments are Ajv-validated in Main Process.
2. **Passwords never enter model context.** `KeychainVault` decrypts inside Main Process only for origin-verified HTTPS `browser_autofill_login` CDP injection; extension popups (`chrome-extension://`) are invisible to CDP auto-attach, screenshots, and tab lists.
3. **Permissions are enforced in code before side effects.** `Read-Only`, `Ask` (with untrusted-web taint escalation and single-invocation SHA-256 approval binding), and `Full Access` gate every browser, filesystem, scratchpad, shell, and MCP call deterministically in `PermissionGate`.
4. **Refusals, stale views, and expectation separation hold unconditionally.** `STALE_VIEW`, `AMBIGUOUS_VIEW`, `CAPTURE_VIEWPORT_MISMATCH`, and `RESOURCE_LOCKED_BY_PARALLEL_SESSION` fail closed with `attempted: false` before input; `Take Over` always invalidates `viewId` bases on resume; `observed`, `expectation`, `outcome`, and `mutationPossible` never conflate.
5. **`Live` and `Turbo` share identical DOM/layout ground truth.** `Turbo` unmounts window compositing, animations, and human preview encodes—never skipping Blink layout, security checks, or export verification.
