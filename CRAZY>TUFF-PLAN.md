# CRAZY>TUFF-PLAN — Adopting TuffAgent's Best Ideas into crazyAgent

- **Date:** 2026-12-08
- **Target repo (writable):** `/home/conan/Documents/GitHub/crazyAgent` (`v2.7.2` + 2026-12-08 speed & bugfix checkout; `npm test`: `2,002 / 2,002 PASS`)
- **Reference repo (READ-ONLY):** `/home/conan/Documents/GitHub/TuffAgent` (`v1.11.0` — **never edit anything in TuffAgent**)
- **Companion reference:** [`TuffAgent/CRAZYAGENT-PLAN.md`](file:///home/conan/Documents/GitHub/TuffAgent/CRAZYAGENT-PLAN.md) documents what TuffAgent already ported *from* crazyAgent (dialog pausing, rich `contenteditable` CDP typing, stale debugger cleanup, `/pin` rules, Diary memory, mid-run steering, `classifyPrompt()` Auto effort, stall signals, snapshot deltas, coordinate aids, lifetime usage, ask-first confirmation, and Docs table safeguards). This plan covers the **reverse direction**: concrete, code-verified mechanisms in TuffAgent that crazyAgent does not yet have and can adopt without weakening crazyAgent's fail-closed architecture.

---

## 1. How Another Agent Should Execute This Plan

1. **Read the contracts before editing any subsystem:**
   - [`AGENTS.md`](file:///home/conan/Documents/GitHub/crazyAgent/AGENTS.md) (12 KB ceiling — do **not** append task histories, selectors, or internal function names here)
   - [`docs/STATUS.md`](file:///home/conan/Documents/GitHub/crazyAgent/docs/STATUS.md) (live status & open unrun acceptance)
   - Matching invariant file under `docs/invariants/`:
     - [`targeting-and-views.md`](file:///home/conan/Documents/GitHub/crazyAgent/docs/invariants/targeting-and-views.md)
     - [`google-docs.md`](file:///home/conan/Documents/GitHub/crazyAgent/docs/invariants/google-docs.md)
     - [`marathon-and-watcher.md`](file:///home/conan/Documents/GitHub/crazyAgent/docs/invariants/marathon-and-watcher.md)
     - [`companion-and-ui.md`](file:///home/conan/Documents/GitHub/crazyAgent/docs/invariants/companion-and-ui.md)
2. **One observable milestone at a time:**
   - Benchmark or capture a concrete baseline before changing code.
   - Change **one** task at a time and re-verify using the cheapest gate up to real behavior:
     1. `npm test` (unit/contract checks)
     2. Isolated real-extension fixture gates (`scripts/edge-*-e2e.mjs` / `node scripts/run-e2e-gates.mjs`) and mock-bridge previews (`node scripts/ui-preview.mjs --scenario <name>`)
     3. Live sidebar scenario on a known initial state with independent final-state inspection
   - Track status strictly as: `planned → implemented → loaded → repaired path exercised → independently accepted`.
   - When modifying runtime code, update the matching `docs/invariants/*.md` and `docs/STATUS.md`, and end every user reply with the exact ordered reload/restart + trigger + verdict checklist required by `AGENTS.md`.
3. **Shell safety note:** Because this filename contains `>`, always quote `"CRAZY>TUFF-PLAN.md"` in shell commands.

---

## 2. Already Implemented in crazyAgent (Do NOT Redo)

Verify these already exist in crazyAgent before planning any overlap:

### 2026-12-08 Speed & Reliability Pass (Implemented, `npm test` 2,002/2,002 PASS; live reload pending)
- **Tighter mid-turn screenshot pruning:** `MID_TURN_IMAGE_GAP` reduced `16 → 4` with configurable `config.midTurnImageGap` in [`packages/dsh-browser-extension/lib/index.js`](file:///home/conan/Documents/GitHub/crazyAgent/packages/dsh-browser-extension/lib/index.js#L4866-L5095).
- **OpenRouter latency routing:** Companion loopback proxy [`companion/openrouter-proxy.mjs`](file:///home/conan/Documents/GitHub/crazyAgent/companion/openrouter-proxy.mjs) injects `provider: { sort: 'latency' }` on plain OpenRouter requests (bypassing `:nitro`/`:floor`/explicit `provider`/`CRAZYAGENT_OPENROUTER_ROUTING=off`, streaming via `node:http`/`node:https`, `timeout: 0`, abort propagation, and `effectiveOpenRouterRouting` logging in [`companion/openrouter.mjs`](file:///home/conan/Documents/GitHub/crazyAgent/companion/openrouter.mjs) and [`companion/index.mjs`](file:///home/conan/Documents/GitHub/crazyAgent/companion/index.mjs)).
- **Fast menu settle & spinner noise filtering:** `waitForPaint` uses `90 ms`/`250 ms` quiet menus, `260 ms`/`440 ms` active comboboxes, and `750 ms` strictly for modal `<iframe>`s; `BATCH_SETTLE_QUIET_MS: 200 → 90` and `BATCH_SETTLE_MAX_MS: 500 → 350`; inline blinking-caret/spinner mutation filtering in [`extension/sidepanel/browser.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/browser.js).
- **Inline new popup/dialog controls in deltas:** Newly appeared `popup`/`dialog` labels are prioritized within the 20-item `labelDelta` cap, and `labelsDeltaLines` reports full `addedCount` in [`extension/sidepanel/browser.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/browser.js) and [`packages/dsh-browser-extension/lib/index.js`](file:///home/conan/Documents/GitHub/crazyAgent/packages/dsh-browser-extension/lib/index.js).
- **Bounded single-control repeat:** `repeat: 1..20` on `browser_click` (standalone & `browser_batch`, rejected on canvas editors with `CANVAS_REPEAT_UNSUPPORTED`, plus `isRepeatNavigationUrlChange` so query/hash updates do not prematurely halt repeat).
- **Docs Page Setup `Alt+/` fallback & nudge clarity:** `docsOpenPageSetupViaMenuSearch` (`Alt+/` fallback after 2 s timeout, `mutationPossible: false` on pre-mutation failure, `menuItemMatch`), clarified `docsFinalCheck` wording (`"Verify what the document holds once finished with a final browser_docs_read if you change it"`).

### Pre-Existing crazyAgent Capabilities Already Equal or Ahead of TuffAgent
- **Byte-identical screenshot deduplication:** [`ImageDedupe`](file:///home/conan/Documents/GitHub/crazyAgent/packages/dsh-browser-extension/lib/image-dedupe.js) (`sha256` dedupe per session).
- **Header & label delta compression:** [`ViewDeltaTracker`](file:///home/conan/Documents/GitHub/crazyAgent/packages/dsh-browser-extension/lib/view-delta.js) (full anchor every 20 views / nav / >65% churn / compaction; 1-line compact headers and `+`/`~`/removed/restored deltas).
- **Alphabetical constrained-decoding-safe schemas:** Batch/tool schemas already updated with `additionalProperties: false` and ordered keys where needed.
- **Docs export 429/503 backoff, queue & tab-scoping:** [`extension/sidepanel/docs-export.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/docs-export.js) (serialized per-URL queues, `&tab=` preservation, exponential retry backoff, 15 s cache).
- **Docs in-memory table prediction:** [`extension/sidepanel/browser.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/browser.js#L15796-L15825) + [`extension/sidepanel/docs-table.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/docs-table.js) already update `predicted` cell text across multi-cell edits and verify in one `docsTableVerifiedExport` call.
- **Docs focus check in `linkDialogState`:** [`extension/sidepanel/browser.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/browser.js#L12129-L12163) & [`L13473-L13495`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/browser.js#L13473-L13495) already click to focus when `!dialog.focused` (note remaining two-input edge case covered in `P2.4`).
- **Menu path traversal:** `browser_click_role` in [`extension/sidepanel/role-click.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/role-click.js) handles 1–4 step menu paths, hover→click submenu fallback, and strips trailing shortcuts/badges.
- **Rich `contenteditable` typing, native dialog racing, Diary + `/pin`, Auto effort + floor, HTML5 drag + `to_position`, OpenAI-compatible multi-provider UI ([`providers.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/providers.js)), Marathon/watcher/judge/Android.**

---

## 3. Non-Negotiable Constraints & Explicit "Do NOT Copy" Boundaries

### Contract Ceilings & Boundaries
- **Never fork DSH core** or hand-edit `.dsh-home/browser-agent/llm.patch.yml`. Never read or log `.dsh-home/browser-agent/api-key`.
- **Guidance character budget:** Hard test-enforced **17,100-character** ceiling on standing guidance (`docs/STATUS.md` last recorded `17,089 / 17,100`). Never add bulky prose to standing guidance; either condense existing text or place feature instructions in conditional per-turn context blocks (`<docs_mode>`, `<marathon_mode>`, `<consult_mode>`, `<confined_mode>`).
- **Standing tool count:** Currently **26 standing tools** (25 general + `agent_request_help`), plus 8 session-pinned conditional guarded Docs tools and the conditional `browser_plan` / `agent_request_confirmation` tools. Any task changing conditional/standing registration (`P1.1`, `P2.4`, `P4.2`, `P4.5`) must update contract tests and `AGENTS.md` deliberately.
- **Fail-closed targeting & verification:** Keep `STALE_VIEW`, `AMBIGUOUS_VIEW`, `NO_VIEW`, `OBSCURED`, `DRAG_STALE_TARGET`, `attempted: false`, `mutationPossible`, and strict evidence vs outcome separation intact.
- **Android compatibility:** Any remote frame/state changes must keep [`companion/remote-hub.mjs`](file:///home/conan/Documents/GitHub/crazyAgent/companion/remote-hub.mjs), `scripts/remote-protocol-fixtures.mjs`, and `android/` in sync.

### Still Do NOT Copy from TuffAgent
1. **Panel-only execution loop:** Dropping the companion/DSH/service-worker split would sacrifice background execution when the panel closes, Marathon mode, Android remote control, `browser_upload`, and OS clipboard staging.
2. **`run_js` (arbitrary page JavaScript execution):** Breaks crazyAgent's fixed capability boundary (`HANDOFF.md`) and creates a severe prompt-injection blast radius on authenticated tabs.
3. **Heuristic targeting fallbacks:** Coordinate snapping (`snapAt` 25 px in `TuffAgent/content.js#L1315`), silent stale-ref retargeting (`refind` `#L28`), and synthetic click-through on covered overlays (`#L1906`) directly violate crazyAgent's fail-closed guarantees.
4. **Mid-stream mutating tool dispatch:** Starting browser mutations while the LLM is still streaming (`onToolReady` in `TuffAgent/sidepanel.js`) risks acting on malformed or interrupted tool calls.
5. **Aggressive slow-start stream aborts (`firstTokenLimit`):** TuffAgent's own `CHANGELOG.md` notes queued upstream providers triggered false aborts (~107 s lost on 5 retries across 3 calls).
6. **Blanket Low reasoning effort or weak verification:** TuffAgent's benchmarks saw accuracy drop `100% → 84%` on blanket Low; keep task-aware `Auto` effort and export verification.

---

## 4. Master Roadmap & Status Matrix

Status lifecycle for every row: `planned → implemented → loaded → repaired path exercised → independently accepted`.

| ID | Task | Tier | Status | Est. Scope | Primary crazyAgent Files | TuffAgent Reference |
|---|---|---|---|---|---|---|
| `P1.1` | Lazy / on-demand Docs tool arming (site-pack seam) | Tier 1 | `independently accepted (2026-12-08 live sidebar)` | Medium | `packages/dsh-browser-extension/lib/index.js`, `companion/session-controller.mjs` | `sites/index.js`, `tools.js#L1703`, `sidepanel.js#L1001` |
| `P1.2` | Navigation & non-visual transition `image/offload` (`imgFloor`) | Tier 1 | `independently accepted (2026-12-08 live sidebar)` | Small | `packages/dsh-browser-extension/lib/index.js`, `lib/image-budget.js` | `sidepanel.js#L1231`, `visual.js#L372` |
| `P2.1` | Plain `<input>` last-key validator trigger, `reselect()`, `valueFor()` | Tier 1 | `independently accepted (2026-12-09 live submit:true); faster ordinary path fixture-green, live smoke unrun` | Small–Med | `extension/sidepanel/browser.js`, `sidepanel/plain-input.js` | `tools.js#L2085`, `content.js#L1830-L1880` |
| `P2.2` | `docs-paste.js` inline `style` `<img>` sizing, URL pre-check & `pageToast` | Tier 1 | `planned — rescope required (rich-paste executor unwired)` | Small → Medium | `extension/sidepanel/docs-paste.js`, `extension/sidepanel/browser.js` | `sites/gdocs.js#L98-L108`, `#L870-L929` |
| `P2.3` | Richer `browser_docs_read` (`format=md` checklists, page/table width, cards) | Tier 1 | `implemented (2026-12-10: md checklist marks + read notes; live cards/mode probe not implemented; live unrun)` | Medium | `extension/sidepanel/docs-structure.js`, `docs-export.js`, `browser.js` | `sites/gdocs.js#L46-L56`, `#L214-L498` |
| `P2.4` | Docs link-bubble selector fix + high-frequency Docs workflows | Tier 1–2 | `partially implemented (2026-12-10: URL-field selector fix + tests; extra Docs workflows not started; live unrun)` | Medium–Lg | `extension/sidepanel/browser.js`, `lib/index.js`, Docs helpers | `sites/gdocs.js#L182-L196`, `#L948-L1460` |
| `P3.1` | Shadow DOM / same-origin iframe `deepText` + `query:` grep in `read_text` | Tier 1 | `independently accepted (2026-12-08 live sidebar)` | Small–Med | `extension/sidepanel/browser.js`, `packages/dsh-browser-extension/lib/index.js` | `content.js#L2286-L2361` |
| `P3.2` | Virtualized-list scan (`browser_scroll` with `text: "..."`) | Tier 1 | `implemented (2026-12-10; unit + probe tests; live unrun)` | Medium | `extension/sidepanel/browser.js`, `packages/dsh-browser-extension/lib/index.js` | `content.js#L2082-L2157` |
| `P3.3` | `browser_wait_for` `gone: true`, `GONE_GRACE`, & ARIA label text match | Tier 1 | `independently accepted (2026-12-08 live sidebar)` | Small | `extension/sidepanel/browser.js`, `packages/dsh-browser-extension/lib/index.js` | `content.js#L2366-L2409` |
| `P3.4` | Interactive `<svg>` descendants, `iconHint` fallback, mirror exclusion | Tier 1 | `independently accepted (2026-12-09 live sidebar)` | Small–Med | `extension/sidepanel/browser.js` | `content.js#L127-L143`, `#L237`, `#L249-L260` |
| `P3.5` | Pre-flight `browser_batch` label check & sortable `listOrder` in `drag` | Tier 1 | `partially accepted (2026-12-09: drag independently accepted; batch refusal exercised, final Create counter not logged)` | Small–Med | `extension/sidepanel/{browser,drag,app}.js`, `packages/dsh-browser-extension/lib/index.js` | `tools.js#L1940`, `#L1976`, `content.js#L1580` |
| `P4.1` | Post-action CDP `Network.enable` settle + `slowUrls` self-pruning | Tier 2 | `implemented (2026-12-10; unit tests; live unrun)` | Medium | `extension/sidepanel/browser.js` | `tools.js#L351-L354`, `#L471-L502` |
| `P4.2` | Optional two-model `agent_consult` expert handoff | Tier 2 | `planned` | Large | `companion/`, `packages/dsh-browser-extension/lib/`, `extension/sidepanel/` | `consult.js`, `prompt.js#L6`, `tools.js#L2203` |
| `P4.3` | Native Anthropic `/v1/messages` + per-provider TTFT/TPS/cost UI stats | Tier 2 | `planned` | Large | `extension/sidepanel/{providers,usage-meter,app}.js`, `companion/log-store.mjs` | `anthropic.js`, `backends.js`, `llm.js`, `sidepanel.js#L256` |
| `P4.4` | Section-aware `Auto` reasoning step-up & step-down | Tier 2 | `planned` | Medium | `packages/dsh-browser-extension/lib/{reasoning,index}.js`, companion seam | `visual.js#L188-L227` |
| `P4.5` | Single-tab "Confined" background lock mode | Tier 2 | `planned` | Medium–Lg | `companion/session-controller.mjs`, `lib/index.js`, `browser.js`, `app.js` | `tools.js#L51-L62`, `#L1058`, `#L1683`, `content.js#L1476` |
| `P5.1` | Undo-thrash, screenshot-churn signals & call counts in `watch-ledger.mjs` | Tier 3 | `implemented; repaired paths exercised (2026-12-10 fixtures; live 60 s advisory unrun)` | Small | `companion/{watch-ledger,watch-judge,watcher}.mjs`, `packages/dsh-browser-extension/lib/watch-steer.js` | `stall.js#L6-L108`, `#L33-L37` |
| `P5.2` | Cache-safe 20-round task-anchor reminder (non-Marathon long turns) | Tier 3 | `implemented (2026-12-10; unit + provider tests; live unrun)` | Small | `packages/dsh-browser-extension/lib/index.js` | `sidepanel.js#L1254-L1260` |
| `P5.3` | Panel UX polish (error recovery cards, `↑`/`↓` recall, hover stats, export) | Tier 3 | `partially implemented (2026-12-10: error help + prompt recall; hover telemetry and redacted export not implemented)` | Small–Med | `extension/sidepanel/{app,usage-meter,style}.js|css`, `companion/log-store.mjs` | `sidepanel.js#L256`, `#L661`, `#L1529`, `#L2163` |

---

## 5. Phased Execution Specifications

### Phase 1 — Payload & Latency Wins (Tier 1, Highest ROI)

#### `P1.1` — Lazy / On-Demand Google Docs Tool Arming (Site-Pack Seam)
- **Goal & Concrete Gap:** All 8 `browser_docs_*` tools in [`packages/dsh-browser-extension/lib/index.js`](file:///home/conan/Documents/GitHub/crazyAgent/packages/dsh-browser-extension/lib/index.js#L4192-L4664) are standing tools on every turn, totaling **18,233 / 65,202 source chars (~28% of crazyAgent's tool schema definition weight)** even on non-Docs turns (Gmail, GitHub, shopping, search). `<docs_mode>` prose is already conditional per session; tool schemas are not.
- **TuffAgent Reference:** [`sites/index.js`](file:///home/conan/Documents/GitHub/TuffAgent/sites/index.js), [`tools.js`](file:///home/conan/Documents/GitHub/TuffAgent/tools.js#L1703-L1710) (`toolsFor`), [`sidepanel.js`](file:///home/conan/Documents/GitHub/TuffAgent/sidepanel.js#L70) (`chatPacks` sticky pin at [`L1001`](file:///home/conan/Documents/GitHub/TuffAgent/sidepanel.js#L1001)).
- **Proposed Design in crazyAgent:**
  1. Reuse the existing conditional-tool mechanism used for `browser_plan` and `agent_request_confirmation` (`companion/session-controller.mjs` + `packages/dsh-browser-extension/lib/index.js` `toolList`/per-turn arming).
  2. Arm the 8 `browser_docs_*` tools on turn start whenever the active tab (or any open Docs context) matches `docsDocumentId(url)`, or mid-session once a Docs URL is opened/navigated to.
  3. **Cache stability rule:** Once `docs` tools are armed for a `sessionId`, keep them pinned for the rest of that session (until `/new`, `resumeChat()`, compaction reset, or companion restart) so tool definitions stay prefix-stable for prompt caching.
  4. Introduce a clean site-pack registry helper (`sitePacksForUrl` / `packTools`) so future packs (Sheets, Slides, Canva) plug in without inflating general browsing turns.
  5. Update standing vs conditional tool contract tests (`packages/dsh-browser-extension/test/tools.test.mjs`) and `AGENTS.md` Core invariants line deliberately.
- **Invariants & Pitfalls:** Must never break mid-turn reruns (`MALFORMED_RESPONSE`/`TRANSPORT`) — conditional Docs tools must stay re-armed on zero-action reruns just like `browser_plan`. Must not leak or unlock tools based on untrusted page text (only Chrome `tab.url`).
- **Verification Gates:**
  1. `npm test` (update & pass tool registration + prompt budget assertions).
  2. `node scripts/analyze-context-load.mjs` before/after on a non-Docs session confirming Docs schemas drop out of `tools` payload (~25–28% tool schema token drop).
  3. Live non-Docs prompt → verify `browser_docs_*` absent; open a Google Doc mid-chat → verify `browser_docs_*` arms cleanly and subsequent Docs turns hit prompt cache.

#### `P1.2` — Navigation & Non-Visual Transition `image/offload` (`imgFloor`)
- **Goal & Concrete Gap:** After our earlier edit, [`packages/dsh-browser-extension/lib/index.js`](file:///home/conan/Documents/GitHub/crazyAgent/packages/dsh-browser-extension/lib/index.js#L5063-L5107) and [`packages/dsh-browser-extension/lib/image-budget.js`](file:///home/conan/Documents/GitHub/crazyAgent/packages/dsh-browser-extension/lib/image-budget.js) prune mid-turn solely by image count (`> imageHistoryKeep + midTurnImageGap`, i.e., `2 + 4 = 6`). If turn step 1 captures a screenshot on Page A (or canvas app), then steps 2–5 navigate to DOM Page B and call `browser_read_text`, Page A's screenshots remain live until 7 images accumulate, costing extra vision TTFT on every call.
- **TuffAgent Reference:** [`sidepanel.js`](file:///home/conan/Documents/GitHub/TuffAgent/sidepanel.js#L59) (`imgFloor` bump at [`L1231-L1236`](file:///home/conan/Documents/GitHub/TuffAgent/sidepanel.js#L1231-L1236)) and [`visual.js`](file:///home/conan/Documents/GitHub/TuffAgent/visual.js#L372-L379) (`trimCutoffs`).
- **Proposed Design in crazyAgent:**
  1. Track per-session visual context metadata alongside `collectImageEntries(targetSession)` in `lib/index.js` (or `image-budget.js`): e.g., when a non-error navigation (`browser_navigate` to a new origin/path, excluding hash/query-only Docs steps) or `browser_switch_tab` lands on a non-canvas DOM page, or when a text-heavy read (`browser_docs_read`, `browser_read_text` with `textUnreliable !== true`) succeeds and all live screenshots are from *prior* pages/origins.
  2. Emit one durable `image/offload` batch targeting only prior-page/stale screenshots (`keep = 0` for old pages, keeping any screenshot taken *on* the current non-canvas page up to `imageHistoryKeep`).
  3. **Cache hysteresis rule:** Only trigger on genuine page/mode transition (when `offloadCount >= 1` and only once per transition), never on every image step on the same page.
- **Invariants & Pitfalls:** Respect DSH's frozen history contract (`image/offload` only, never mutate DSH request internals); never offload screenshots from an active canvas editor workflow (`autoView` canvas/iframe) or when pre-input `STALE_VIEW` just returned a fresh view for measurement.
- **Verification Gates:**
  1. Unit tests in `packages/dsh-browser-extension/test/` covering visual→DOM navigation offload, same-page no-thrash hysteresis, and canvas-page preservation.
  2. Live mixed scenario (Canvas/Screenshot task → navigate to Wikipedia/Docs → text workflow) inspected with `scripts/analyze-context-load.mjs` to confirm live image count drops immediately after navigation without cache thrashing.

---

### Phase 2 — Input Reliability & Google Docs Fidelity (Tier 1)

#### `P2.1` — Plain `<input>` Key-Event Validation Trigger, Post-Focus `reselect()`, & Natural Date/Time Normalization
- **Goal & Concrete Gap:**
  1. `typeLabelled` ([`extension/sidepanel/browser.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/browser.js#L3492-L3522)) sets `.value` via native descriptor + synthetic `InputEvent`/`change`, and label-less trusted typing (`dispatchTrustedText`, [`L8612`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/browser.js#L8612-L8644)) uses `Input.insertText`. Neither fires real `keydown`/`keyup` events, leaving buttons gated on keyup validation disabled (e.g., Docs `Insert > Image > By URL` `"Insert image"`, Docs `"Post Comment"`, live autocompletes).
  2. Numeric/unit inputs that reformat on focus (e.g., `"378 px" → "378"`) drop selection after `focus()`, causing typing to append (`"378500"`).
  3. Native HTML5 `input[type=date|time|month|datetime-local]` fields reject human date/time strings (`"March 14, 2025"`, `"1:30 pm"`).
- **TuffAgent Reference:** [`tools.js`](file:///home/conan/Documents/GitHub/TuffAgent/tools.js#L538-L546) (`cdpType`), [`L2085-L2114`](file:///home/conan/Documents/GitHub/TuffAgent/tools.js#L2085-L2114) (`reselect` + bulk `insertText(s.slice(0, -1))` + final char `cdpType` + mask retry), [`content.js`](file:///home/conan/Documents/GitHub/TuffAgent/content.js#L1830-L1880) (`reselect`, `valueFor`, `fieldState`).
- **Proposed Design in crazyAgent:**
  1. **Post-focus settle (`reselect`):** After focusing a plain `<input>`/`<textarea>` for `mode:"replace"`, wait briefly (`40–150 ms` quiet/rAF) and re-apply `el.select?.()` (or trusted `Ctrl/Cmd+A`) before inserting text.
  2. **Key-event validator trigger with one native undo transaction:** In trusted typing for plain single-line `<input>` targets (and when typing into dialogs/comboboxes/comments), insert the whole value once with `Input.insertText`, then send an empty final validation `keyDown` + `keyUp` so native Ctrl+Z undoes the whole insertion while validators still receive the final key events. Short `<= 80`-char autocompletes (`role="combobox"` / `aria-autocomplete` / `type="search"`) keep full per-character key events. Keep fail-closed readback verification; if a masked field mangles key-by-key typing on `replace`, perform one atomic `Ctrl/Cmd+A` + `Input.insertText(text)` recovery and re-verify before failing.
  3. **`valueFor` normalization:** Map human date/time strings into canonical `YYYY-MM-DD`, `HH:MM`, `YYYY-MM`, `YYYY-MM-DDTHH:MM` before writing native picker inputs (`typeLabelled`).
  4. Clear `<select>` redirect/message if `browser_type` targets a native `<select>`.
- **Invariants & Pitfalls:** Keep all `contenteditable` hosts on crazyAgent's existing `dispatchTrustedContentEditableInput` pipeline (`Shift+Enter` for newlines); preserve fail-closed `VERIFY_FAILED` / `typeLabelled` readback checks; never claim success if the field value differs after input.
- **Verification Gates:**
  1. `npm test`.
  2. Expand `scripts/edge-work-e2e.mjs` with three new fixture cases: `keyup`-gated Submit button, focus-reformatting `"378 px"` numeric field, and HTML5 `<input type="date">` + `<input type="time">`.
  3. Live Google Docs scenario: `Insert > Image > By URL` typing URL + clicking enabled `"Insert image"` button cleanly.

**Implementation (2026-12-08):** plain inputs now use the final trusted character (or per-character input for ≤80-character autocomplete/search/combobox values), post-focus reselection, exact readback, one bounded atomic single-line recovery, natural native date/time normalization, and explicit native-select redirection. Rich contenteditable and Docs canvas/equation behavior are unchanged. The original 35-case real-Edge `work` baseline passed before the new keyup fixture failed; after implementation, the expanded 36-case fixture passes, including masked recovery and no Enter after `VERIFY_FAILED`. `npm test` passes **2034/2034**, and `model-eval --self-test` passes **27/27**. Native `range`/`color`/`week` stay on their existing setter path; labelled email/number append uses trusted End, and textarea CRLF expectations normalize to LF. The final real-extension gate runner passes **16/16 suites, 0 failed, 7 excluded**. **Docs no-Enter acceptance failed (2026-12-08, fixed Medium, `turn-mxfk2zr0-eab2`):** typing returned `method:"trusted", keyEvents:true` with the exact 63-character URL, but **Insert image** stayed disabled after a 3,010 ms enabled wait and throughout later attempts, including Google-hosted and data-URI controls. Two independent exports contained zero images; initial/final UI and exports showed no collateral document change. This proves a final keyup is insufficient in the current Docs UI, not that network validation failed—no network trace or Enter comparison was collected. P2.1 is not independently accepted for this scenario; no runtime change followed the log review.

**Follow-up experiment (2026-12-09):** a second no-Enter sidebar run (`turn-mxgb18kl-259d`) reproduced exact-value typing followed by `DISABLED`. The remaining input difference is now being tested without special-casing Docs: every plain value of ≤80 UTF-16 code units is sent per character, while longer values keep bulk-plus-final. `npm test` **2034/2034**; real `work` **36/36** and `expect` **16/16**; the final real-extension gate runner passes **16/16 suites, 0 failed, 7 excluded**. The loaded retest (`turn-mxgd25vo-331f`) reported `perCharacter:true` with the exact URL but still returned `DISABLED` after 3,010 ms. The user independently confirmed that pressing Enter in the URL field validates and inserts successfully. **Decision:** use the existing `browser_type submit:true` commit after typing; no additional runtime change. **Accepted (`turn-mxgd93a9-cfc5`, fixed Medium):** `submit:true` enabled Insert image and produced exactly one exported image in 6 calls / 12.8 s with 0 failures. Following user performance feedback, ordinary fields returned to bulk-plus-final-key while short autocomplete fields retained per-character input; `npm test` **2034/2034**, `work` **36/36**, `expect` **16/16**, and the final real-extension gate runner passes **16/16 suites, 0 failed, 7 excluded**. A faster-path live smoke is unrun.

#### `P2.2` — `docs-paste.js` Inline `style="width;height"` Image Sizing, URL Pre-Check, & Docs Error-Toast Detection
- **Goal & Concrete Gap:** `renderImage` in [`extension/sidepanel/docs-paste.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/docs-paste.js#L862-L864) renders `<img src="…" width="…" height="…">` without inline `style="width:Wpx;height:Hpx"`. **Google Docs ignores HTML `width`/`height` attributes on paste** and requires inline CSS `width` AND `height` (both present) to preserve requested dimensions. Additionally, unreachable image URLs fail silently on paste and are only caught late (or missed if no image size check ran).
- **TuffAgent Reference:** [`sites/gdocs.js`](file:///home/conan/Documents/GitHub/TuffAgent/sites/gdocs.js#L98-L108) (`pageToast`), [`L870-L929`](file:///home/conan/Documents/GitHub/TuffAgent/sites/gdocs.js#L870-L929) (`sizeImages`, `naturalSize`), [`L1085-L1104`](file:///home/conan/Documents/GitHub/TuffAgent/sites/gdocs.js#L1085-L1104).
- **Proposed Design in crazyAgent:**
  1. In `docs-paste.js`, update `renderImage` and style sanitizer (`allow` `width`/`height` on `<img>` inline `style` strictly as `Npx`).
  2. In the browser executor pre-paste step when `<img>` tags are present: resolve any missing `width` or `height` (or probe URL reachability with a bounded fetch + `createImageBitmap`, ~3–4 s timeout) so both `width:Wpx;height:Hpx` sit in `style="…"` and `width`/`height` attributes with true natural aspect ratio preserved.
  3. Immediately report broken/unfetchable URLs (fail before paste or warn explicitly with HTTP status) instead of pasting dead image boxes.
  4. Right after paste when images were included, probe Docs' error banner (`.jfk-butterBar-shown`, `[role="alert"]` matching `/problem retrieving|unable to load|could not (?:load|fetch|retrieve)|failed to/i`) and verify image dimensions in the post-write export (`width` within tolerance).
- **Invariants & Pitfalls:** `docs-paste.js` CSS serializer remains strict-allowlist only (never allow arbitrary CSS properties). Keep offline/unit tests mockable with injected `naturalSize` lookup. Respect `mutationPossible` before/after paste.
- **Verification Gates:**
  1. Unit tests in `extension/test/` for `docs-paste.js` natural aspect ratio completion, `style="width:…px;height:…px"` emission, and broken-URL error reporting.
  2. Live signed-in Google Doc: `browser_docs_write` pasting `![diagram](<valid_url> =320x)` + second test with broken URL; inspect export independently for exact image dimensions and clean error on broken URL.

**Integration correction (2026-12-09):** the premise is incomplete at this checkout. `docs-paste.js` has no production importer, `browser_docs_write` accepts structured blocks only (no HTML/Markdown/image source), and `docs-structure.js` does not expose the required exported image dimensions. Editing `renderImage` alone would be dead code. Rescope this row to wire a guarded rich-paste executor path (or redesign it around the existing structured/image insertion route), including schema, export metadata, pre-/post-mutation probes, and independent acceptance, before claiming the originally estimated Small scope.

#### `P2.3` — Richer `browser_docs_read` (Checklists via `format=md`, Page/Table Geometry, Image Meta, Live Cards)
- **Goal & Concrete Gap:**
  1. [`extension/sidepanel/docs-structure.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/docs-structure.js#L460) only sets `checklist: true` for `<input type="checkbox">`, which Google Docs HTML export does **not** emit for native Docs checklists (Docs exports checklists as ordinary `<ul>` bullets, only distinguishing checkmarks in Markdown export `format=md`).
  2. [`docs-export.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/docs-export.js#L39) only permits `['html', 'txt']`.
  3. `formatOutline` (`docs-structure.js#L525-L560`) renders images as bare `[image]`, omits page size/margins, omits table rendered width vs text width, omits heading `#id` / bookmark anchors, omits unresolved comments and live suggestion/comment cards, and never warns that **Docs HTML export omits pending Suggesting-mode edits**.
- **TuffAgent Reference:** [`sites/gdocs.js`](file:///home/conan/Documents/GitHub/TuffAgent/sites/gdocs.js#L46-L56) (`pageState`), [`L214-L256`](file:///home/conan/Documents/GitHub/TuffAgent/sites/gdocs.js#L214-L256) (`markdownChecks`, CSS `listMarker`), [`L324-L498`](file:///home/conan/Documents/GitHub/TuffAgent/sites/gdocs.js#L324-L498) (`summarize`), [`L613-L621`](file:///home/conan/Documents/GitHub/TuffAgent/sites/gdocs.js#L613-L621).
- **Proposed Design in crazyAgent:**
  1. Extend `docsExportUrl` in [`extension/sidepanel/docs-export.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/docs-export.js#L37-L42) to support `'md'` alongside `'html'`/`'txt'`, preserving `&tab=` tab-scoping, serialized queues, and 429 backoff.
  2. In `docsReadFlow` ([`extension/sidepanel/browser.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/browser.js#L14047)), **only when `<ul[\s>]` exists in HTML**, fetch `format=md` (`allowCache: 'read'`, best-effort) and match normalized list items against `- [ ]` / `- [x]` lines (never inferring checklist identity from bullets alone when `format=md` fails — instead attach an explicit warning note). Keep existing `docs-write`/`docs-format` checklist mutation verification rules untouched per `docs/invariants/google-docs.md`.
  3. Extend `parseDocStructure` / `formatOutline`:
     - Paper width & margins from `body` `max-width` + `padding` (`Letter portrait`, `A4`, etc.).
     - Table total width in inches vs body text width (flag `"narrower than page"` when `< 0.9 × textWidth`).
     - Image `W×H px`, `alt`, `title`, and `(positioned/wrapped)` status.
     - Heading `id` / `a[id^="id."]` bookmarks + grouped unresolved export comments.
  4. Probe live `.docos-anchoreddocoview` cards + `#docs-toolbar-mode-switcher` mode from the Docs tab during `docsReadFlow`, appending mode + live cards + explicit warning when `Add:`/`Delete:`/`Replace:`/`Format:` suggestion cards exist.
- **Invariants & Pitfalls:** **Do NOT replace `verifyDocs*` HTML invariants with fuzzy heuristics** — keep checklist verification evidence-backed; preserve `format=outline|text|html` compatibility and `&tab=` URL scoping (`docsTabId`); watch `429` export budgets by gating `format=md` strictly on `read` calls with `<ul>` present.
- **Verification Gates:**
  1. Unit tests in `extension/test/` against saved real Docs HTML + MD fixture pairs (Letter/A4, narrow table, native checklist, sized alt-text image, unresolved comment thread, pending suggestion).
  2. Live signed-in Google Docs run inspecting output of `browser_docs_read` against the live document.

#### `P2.4` — Docs Link-Bubble Selector Fix & High-Frequency Docs Workflow Coverage
- **Goal & Concrete Gap:**
  1. **Existing-link focus/selector trap:** In [`linkDialogState`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/browser.js#L12129-L12163), Google Docs shows *two* inputs when editing an existing link (`"Text"`/`"Anchor text"` and `"Link"`). Because `linkDialogState` checks `element.className` against `/link/iu`, a class like `docs-link-*` on the anchor-text input can match both inputs (`inputs.length > 1 → AMBIGUOUS_DIALOG`), or confuse text vs URL.
  2. **Common Docs operations still done via slow generic clicking:** Commenting/replying/resolving (with `@mention` people-picker chips and `Space Backspace` to enable `"Post Comment"`), switching `editing`/`suggesting`/`viewing` mode, header/footer/page numbers, inline image width/wrap (`ArrowLeft` + `Shift+ArrowLeft` from following caption/paragraph), and generic exact-match `Alt+/` menu commands (TOC, Bookmark, Name current version) take 4–8 fragile UI rounds today.
- **TuffAgent Reference:** [`sites/gdocs.js`](file:///home/conan/Documents/GitHub/TuffAgent/sites/gdocs.js#L182-L196) (`pageLinkDialog`), [`L948-L1049`](file:///home/conan/Documents/GitHub/TuffAgent/sites/gdocs.js#L948-L1049) (`gdocs_header`, `gdocs_image`), [`L1224-L1365`](file:///home/conan/Documents/GitHub/TuffAgent/sites/gdocs.js#L1224-L1365) (`gdocs_comment`, `gdocs_mode`), [`L1435-L1460`](file:///home/conan/Documents/GitHub/TuffAgent/sites/gdocs.js#L1435-L1460) (`gdocs_command`).
- **Proposed Design in crazyAgent:**
  1. First fix `linkDialogState`: explicitly exclude `"Text"` / `"Anchor text"` inputs (`aria-label="Text"` / `"Anchor text"`, `.docs-link-textinput`) and prioritize `input[aria-label="Link"], input.docs-link-urlinput-url` cleanly without guessing when truly ambiguous.
  2. **Only after `P1.1` lazy Docs arming is in place** (so general browsing pays 0 extra schema tokens), add guarded Docs actions/sub-ops (e.g., `browser_docs_comment`, `browser_docs_mode`, `browser_docs_header`, `browser_docs_image`, or clean extensions to `browser_docs_format`/`select_text`):
     - Every new Docs op must maintain `mutationPossible` tracking, pre-mutation fail-closed checks, and post-action verification (comment card appeared/closed, toolbar mode string matched, export shows header/footer, image options box/checked wrap state verified).
- **Invariants & Pitfalls:** Follow [`docs/invariants/google-docs.md`](file:///home/conan/Documents/GitHub/crazyAgent/docs/invariants/google-docs.md); never click arbitrary comment cards by guessed coords or overwrite existing anchor text silently.
- **Verification Gates:** `npm test`, `scripts/edge-docs-*-e2e.mjs` + unit tests for two-input existing-link bubble, live signed-in disposable Google Doc test covering edit-existing-link, comment+resolve, suggesting mode, header/footer, and image resize+wrap.

---

### Phase 3 — DOM, Reading, Scroll, Wait & Batch Coverage (Tier 1)

#### `P3.1` — Shadow DOM / Same-Origin `<iframe>` `deepText` & Built-In `query:` Grep in `browser_read_text`
- **Goal & Concrete Gap:** [`readPageText`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/browser.js#L6815-L6819) calls `document.body.innerText` for `scope:"page"`, missing Shadow DOM (`shadowRoot` / `<slot>`) and same-origin `<iframe>` text; and [`browser_read_text`](file:///home/conan/Documents/GitHub/crazyAgent/packages/dsh-browser-extension/lib/index.js#L3507-L3531) has no `query` search, forcing multiple pagination calls to locate one fact on a long page.
- **TuffAgent Reference:** [`content.js`](file:///home/conan/Documents/GitHub/TuffAgent/content.js#L2286-L2361) (`hasHiddenText`, `deepText`, `grep`).
- **Proposed Design in crazyAgent:**
  1. In `readPageText`: detect `hasHiddenText(root)` (open `shadowRoot` with children or accessible `iframe.contentDocument?.body`). Only when present, walk via `deepText` traversing `SHADOW_ROOT`, `SLOT.assignedNodes({ flatten: true })`, and same-origin `iframe.contentDocument.body`, skipping `SCRIPT`/`STYLE`/`NOSCRIPT`/`TEMPLATE`/`SVG` and `^accessibility_dom`.
  2. Add optional `query` (`string`) and `any` (`boolean`, default `false`) parameters to `browser_read_text`. When `query` is provided, return matching lines with ±1 context lines; require **all** query terms per line unless `any: true` is passed (never silently downgrade to partial matches without `any: true`).
- **Invariants & Pitfalls:** Preserve `CANVAS_EDITOR_PATTERNS` / `textUnreliable` guards (canvas editors never return misleading DOM text as doc content); keep `browser_read_text` `parallelSafe: true` and read-only.
- **Verification Gates:** Unit tests + new Shadow DOM, same-origin iframe, and `query:`/`any:` cases in `scripts/edge-work-e2e.mjs`.

#### `P3.2` — Virtualized-List Scan (`browser_scroll` with `text: "..."`)
- **Goal & Concrete Gap:** [`browser_scroll`](file:///home/conan/Documents/GitHub/crazyAgent/packages/dsh-browser-extension/lib/index.js#L3058-L3092) only moves by `direction`/`pages`/`amount_px`, requiring many model rounds to find a specific row/item inside long virtualized lists, feeds, or tables.
- **TuffAgent Reference:** [`content.js`](file:///home/conan/Documents/GitHub/TuffAgent/content.js#L2082-L2157) (`scrollFind`).
- **Proposed Design in crazyAgent:**
  1. Add optional `text` (`string`, non-empty) and optional container target (`at_x`/`at_y` or `label` optional, keeping schema clean) to `browser_scroll` (when `text` is set, `direction` may be omitted).
  2. Implement `scrollFind` inside the page frame: choose the largest visible scrollable container (or container under target/`at_x`,`at_y`), scan step-by-step (adapting automatically when async rAF virtualized rows populate, bounded by `4,500 ms` and `260` steps), restore original `scrollTop` if not found, warn explicitly if the container holds `<canvas>`, and when found `scrollIntoView({ block: 'center' })` + re-label/capture fresh view.
- **Invariants & Pitfalls:** Respect canvas editor restrictions (fail cleanly or warn rather than pretending to scan canvas text); respect `STALE_VIEW`/`view_id` rules if `at_x`/`at_y` are supplied.
- **Verification Gates:** `npm test` (scroll schema validation) + new virtualized-list `scroll(text: ...)` hit/miss/restore fixture in `scripts/edge-work-e2e.mjs`.

#### `P3.3` — `browser_wait_for` `gone: true`, `GONE_GRACE`, & ARIA-Label Text Matching
- **Goal & Concrete Gap:** [`WAIT_CONDITION_PROPERTIES`](file:///home/conan/Documents/GitHub/crazyAgent/packages/dsh-browser-extension/lib/index.js#L177-L185) supports waiting for `text` to appear, `url`, `idle`, or `ms`, but cannot wait for a spinner, `"Loading..."`, or `"Stop generating"` button to *disappear* (`gone: true`). Furthermore, DOM text matching misses controls whose status lives only in `aria-label`, `title`, or `placeholder`.
- **TuffAgent Reference:** [`content.js`](file:///home/conan/Documents/GitHub/TuffAgent/content.js#L2366-L2409) (`onPage`, `waitFor`, `GONE_GRACE = 1500`).
- **Proposed Design in crazyAgent:**
  1. Add `gone: { type: 'boolean' }` to `WAIT_CONDITION_PROPERTIES` (requiring `text` or `selector` when `gone: true`; note adding `selector` or keeping `text`-scoped `gone` — if `selector` isn't desired to preserve label-based UX, scope `gone: true` cleanly to `text` initially!).
  2. When `gone: true` and the target text is not yet present on entry, wait up to `GONE_GRACE = 1,500 ms` (clamped by `timeout_ms`) for it to appear first; if it never appears, return an explicit status saying it never appeared (so there was nothing to wait out) rather than falsely reporting `"gone"`.
  3. Match visible `aria-label`/`title`/`placeholder`/`alt` attributes alongside rendered `innerText` (so icon-only `"Stop generating"` buttons work).
- **Invariants & Pitfalls:** Keep the explicit note that `wait_for` (`idle`/`gone`) is settle/condition evidence only and does not prove server persistence. Keep `normalizeWaitConditions` validation fail-closed.
- **Verification Gates:** `npm test` + `scripts/edge-work-e2e.mjs` tests (appearing→disappearing indicator, already-absent grace response, `aria-label`-only indicator).

#### `P3.4` — Interactive `<svg>` Descendants, Icon-Only `iconHint` Naming, & Screen-Reader Mirror Exclusion
- **Goal & Concrete Gap:** [`labelPage`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/browser.js#L2077-L2375) and [`readPageText`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/browser.js#L6779) skip `SVG` entirely, leave unnamed icon-only buttons blank when `aria-label`/`title`/`innerText` are empty, and do not exclude hidden screen-reader DOM mirrors (such as Canva's `id^="accessibility_dom"`).
- **TuffAgent Reference:** [`content.js`](file:///home/conan/Documents/GitHub/TuffAgent/content.js#L127-L143) (`iconHint`), [`L237`](file:///home/conan/Documents/GitHub/TuffAgent/content.js#L237) (`MIRROR`), [`L249-L260`](file:///home/conan/Documents/GitHub/TuffAgent/content.js#L249-L260) (SVG interactive descendant traversal capped at 80).
- **Proposed Design in crazyAgent:**
  1. Exclude elements matching `/^accessibility_dom/` (and descendants) from `labelPage` and `readPageText` (`deepText`).
  2. Inside standalone `<svg>` elements not already inside another control, expose visible non-`aria-hidden` descendants matching `[aria-label],[role],[tabindex],a[href]` **only when the SVG contains `<= 80` such nodes** (avoiding dense chart explosion while exposing interactive diagrams/ports/buttons).
  3. When `labelText(el)` produces an empty string on a non-field interactive control, extract up to 3 readable English words (`iconHint` allowlist/stoplist filter) from `data-testid`, `data-icon`, `<use href="#...">`, `id`, and class tokens as `[icon: …]` for label display — keeping hit-testing (`elementsFromPoint`) fail-closed.
- **Invariants & Pitfalls:** Do not turn `[icon: …]` hints into loose fuzzy click targets that bypass ambiguity checks; respect label cap and canvas/SVG `surface` classification rules.
- **Verification Gates:** `npm test` + `scripts/edge-work-e2e.mjs` / `scripts/edge-canvas-e2e.mjs` cases (interactive SVG flowchart nodes vs >80-node dense chart, unnamed icon button with `<svg><use href="#icon-trash">`, `accessibility_dom` duplicate suppression).

**Implementation (2026-12-09):** `labelPage` now excludes accessibility mirrors and their descendants, exposes standalone-SVG interactive/ARIA descendants once at the ≤80 boundary while suppressing dense charts and owned descendants, and supplies bounded exact `[icon: …]` hints without changing field names or hit-testing. `npm test` **2051/2051**; the permanent `e2e/fixtures/targeting.html` scenario passes real-extension `work` **37/37**, with independent `{unnamed:1,named:0,sparse:1}` click counters, 81 dense nodes and two mirror copies still present. **Live acceptance (2026-12-09, `turn-mxh258w9-9a26`):** one batch clicked the unnamed trash icon and exact SVG ARIA node. The independent final screenshot shows `unnamed:1`, `named:0`, `sparse:1`, 81 dense nodes, and two mirror copies, with no wrong-target click. P3.4 is independently accepted.

#### `P3.5` — Pre-Flight Label Validation in `browser_batch` & Sortable `listOrder` in `browser_drag`
- **Goal & Concrete Gap:**
  1. `batch()` ([`extension/sidepanel/browser.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/browser.js#L17115-L17160)) validates ops, arg keys, expectations, and canvas rules up front, **but does not check before step 1 whether all referenced `label`s currently exist on the page** (only canvas batches resolve labels up front). A typo or hallucinated label on step 4 still executes steps 1–3 before failing.
  2. Sortable list drags (`browser_drag` via [`drag.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/drag.js)) report movement/deltas, not the full resulting sibling item order, costing another screenshot round to confirm final list ordering.
- **TuffAgent Reference:** [`tools.js`](file:///home/conan/Documents/GitHub/TuffAgent/tools.js#L1940-L1945) (`refsGone`), [`L1975-L1979`](file:///home/conan/Documents/GitHub/TuffAgent/tools.js#L1975-L1979) (strip intermediate `listOrder` blocks in batch), [`content.js`](file:///home/conan/Documents/GitHub/TuffAgent/content.js#L1580-L1605) (`listOrder`).
- **Proposed Design in crazyAgent:**
  1. Before step 1 of `batch()`, resolve all static `label`/`to_label` references across `preparedActions` — skipping steps that have a `before` wait guard (since a `before: { text: ... }` step may intentionally wait for dynamic controls to render). If any unguarded step references an unknown/detached label, fail before any mutation with `BATCH_PRECONDITION_FAILED` (`attempted: false`, `mutationPossible: false`).
  2. On completed ordinary DOM drags where parent or sibling index changed (`drag.js`), append a bounded sibling `listOrder` summary (2–50 visible children with labels/text) and strip intermediate `listOrder` blocks across consecutive drags in `batch()` so only the final order remains.
- **Invariants & Pitfalls:** Keep pointer-follow drag safety rules (`AGENTS.md` / [`docs/STATUS.md`](file:///home/conan/Documents/GitHub/crazyAgent/docs/STATUS.md#L18)), `drag` `unknown` reporting on canvas/iframe, and batch `attempted`/`mutationPossible` fidelity.
- **Verification Gates:** `npm test` + `scripts/edge-expect-e2e.mjs` (missing step-3 label rejects before step-1 click runs, while `before`-guarded dynamic label is allowed) + `scripts/edge-drag-e2e.mjs` (sortable list returns final `listOrder`).

**Implementation (2026-12-09):** unguarded static label/ref destinations are checked for attachment before any batch input; guarded label steps relabel after their wait, with previously unknown ids requiring a unique matching `before.text` label so wrong/ambiguous dynamic controls are refused before input. Completed ordinary DOM parent/index reorders return visible-text `listOrder` (2–50 siblings, existing labels where available), with only the latest order per container retained in a batch. No-dispatch `attempted:false` survives the panel/provider error transport. `npm test` **2051/2051**; real-extension `expect` **20/20** and the full drag suite pass, independently checking unknown/detached no-input refusal, guarded dynamic clicks, final order, and collateral state. **Live acceptance (2026-12-09):** the invalid step-3 batch (`turn-mxh26nxx-411c`) returned `BATCH_PRECONDITION_FAILED` with `attempted:false` and `mutationPossible:false`; the final Create counter was not captured, so that visual acceptance is not recorded. The drag (`turn-mxh280u7-9280`) returned `listOrder` `Beta, Gamma, Alpha`, independently matching the final DOM screenshot and unchanged collateral state; drag is independently accepted.

---

### Phase 4 — Bigger Architectural Upgrades (Tier 2)

#### `P4.1` — Post-Action Network-Quiet Settle via CDP `Network.enable` + `slowUrls` Self-Pruning
- **Goal & Concrete Gap:** CrazyAgent currently only waits on `inflightFetch`/`activeXhr` inside `browser_wait_for(idle: true)` via page monkey-patching ([`extension/sidepanel/browser.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/browser.js#L3920-L3989)), not after ordinary `click`/`type`/`press_key` actions. Slow SPA XHR/fetch responses right after clicking search/filter/save can cause premature post-action captures.
- **TuffAgent Reference:** [`tools.js`](file:///home/conan/Documents/GitHub/TuffAgent/tools.js#L266) (`inflight`), [`L351-L354`](file:///home/conan/Documents/GitHub/TuffAgent/tools.js#L351-L354) (`Network.requestWillBeSent`/`loadingFinished`), [`L381`](file:///home/conan/Documents/GitHub/TuffAgent/tools.js#L381), [`L471-L502`](file:///home/conan/Documents/GitHub/TuffAgent/tools.js#L471-L502) (`netQuiet` + `slowUrls`).
- **Proposed Design in crazyAgent:**
  1. When the debugger is attached on a tab, enable CDP `Network.enable` and track active `XHR`/`Fetch` request timestamps (`requestId → { at, urlKey }`) cleared on `loadingFinished`/`loadingFailed` and `onDetach`.
  2. In post-action settle for non-canvas `click`/`type`/`press_key`, after the fast DOM quiet check: if any request started `>= actionStart` (and not in `slowUrls`) is still pending, poll up to a bounded cap (e.g. `2,500–3,000 ms`), then run one brief `60–90 ms` DOM quiet pass. Zero overhead when no XHR started.
  3. **Self-pruning:** Any URL still open at the cap (long-polls, SSE streams, analytics beacons) is added to per-tab `slowUrls` so it never blocks subsequent actions.
- **Invariants & Pitfalls:** Respect debugger detachment lifecycle and active command `AbortSignal` (never hang `stop` waiting on `netQuiet`); avoid double-attaching debugger solely for read-only non-trusted actions if trusted mode isn't already attached.
- **Verification Gates:** `npm test` + new async XHR click-and-render fixture and streaming/long-poll `slowUrls` fixture in `scripts/edge-work-e2e.mjs`.

#### `P4.2` — Optional Two-Model `consult` Expert Handoff
- **Goal & Concrete Gap:** Today crazyAgent must balance reasoning effort globally on one primary model. Mixed benchmarks/workflows either pay `medium`/`high` thinking latency on every routine click or lose accuracy on visual/math/reasoning questions at `minimal`/`low`.
- **TuffAgent Reference:** [`consult.js`](file:///home/conan/Documents/GitHub/TuffAgent/consult.js), [`prompt.js`](file:///home/conan/Documents/GitHub/TuffAgent/prompt.js#L6-L13), [`tools.js`](file:///home/conan/Documents/GitHub/TuffAgent/tools.js#L2203-L2231), [`sidepanel.js`](file:///home/conan/Documents/GitHub/TuffAgent/sidepanel.js#L256-L262) (`costTip`), [`L565-L609`](file:///home/conan/Documents/GitHub/TuffAgent/sidepanel.js#L565-L609) (live stream inside step card).
- **Proposed Design in crazyAgent:**
  1. Add opt-in consult config (`enabled`, `provider`, `model`, `effort`, `maxCalls`) in companion settings & Settings UI.
  2. Conditionally arm `agent_consult` (companion-side tool like `watch-judge.mjs` / `agent_request_confirmation`, leaving DSH untouched and adding 0 standing tools when disabled).
  3. Expert has **zero browser tools**; accepts batched `questions` (`1..40`), `context`, optional `page_text`/`text_selector` (strictly wrapped in `<page_text>` untrusted-data framing), and `last_view: true` or freshly cropped `high`-detail screenshots captured cleanly (`cleanImageFor`).
  4. Track consult token/USD usage separately in [`companion/lifetime-usage.mjs`](file:///home/conan/Documents/GitHub/crazyAgent/companion/lifetime-usage.mjs) and `usage-meter.js` (just as watcher usage is kept separate), and stream expert thinking/text into the tool step row.
- **Invariants & Pitfalls:** Expert answers are advice/tool results; keep `AGENTS.md` rule that consult output does not bypass confirmation gates or browser verification. Enforce per-run call cap (`DEFAULT_MAX_CALLS = 6`). Keep keys strictly out of logs and exports.
- **Verification Gates:**
  1. Fake-server unit tests in `companion/test/` + `packages/dsh-browser-extension/test/` (schema validation, `maxCalls` cap, untrusted `<page_text>` framing, separate cost accounting, clean abort).
  2. `scripts/ui-preview.mjs` covering consult settings & streamed step output.
  3. Live comparison: Fast model on `Auto`/`minimal` + Consult vs `medium` without Consult on a mixed browsing + visual/reasoning scenario.

#### `P4.3` — Native Anthropic `/v1/messages` Support & Per-Provider Latency/Speed/Cost Telemetry
- **Goal & Concrete Gap:** [`extension/sidepanel/providers.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/providers.js) handles OpenAI-compatible gateways only (no native Anthropic `/v1/messages` `cache_control` breakpoints or extended-thinking `signature` preservation). Furthermore, crazyAgent's UI does not surface upstream OpenRouter provider breakdown (cost/calls/TTFT/tok/s), which our live latency investigation proved can make the difference between `2/45` vs `~95%` image cache hits.
- **TuffAgent Reference:** [`anthropic.js`](file:///home/conan/Documents/GitHub/TuffAgent/anthropic.js), [`backends.js`](file:///home/conan/Documents/GitHub/TuffAgent/backends.js#L141-L205) (`normUsage`, `mergePerf`, `addProvider`), [`llm.js`](file:///home/conan/Documents/GitHub/TuffAgent/llm.js#L48-L55) (`genSpeed` subtracting non-streamed hidden reasoning tokens from TPS), [`sidepanel.js`](file:///home/conan/Documents/GitHub/TuffAgent/sidepanel.js#L256-L275).
- **Proposed Design in crazyAgent:**
  1. **Telemetry first (low risk):** Extract per-step upstream `provider` name, `ttftMs`, and decode `tps` (subtracting hidden non-streamed reasoning tokens per `genSpeed`) in companion telemetry / `log-store.mjs` / `usage-meter.js`, and display in panel hover tooltips (`"via provider"` breakdown).
  2. **Anthropic native protocol:** First inspect how DSH configures Anthropic vs OpenAI backends natively (never fork DSH core); if DSH lacks native Messages support or custom header needs, translate inside a loopback proxy path under `companion/` reusing [`openrouter-proxy.mjs`](file:///home/conan/Documents/GitHub/crazyAgent/companion/openrouter-proxy.mjs)'s clean HTTP proxy pattern, adding Anthropic preset to [`extension/sidepanel/providers.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/providers.js).
- **Invariants & Pitfalls:** Keep API keys redacted in [`companion/log-store.mjs`](file:///home/conan/Documents/GitHub/crazyAgent/companion/log-store.mjs) (`0600` files, never logged/exported); ensure OpenRouter's `openrouter.mjs` proxy continues working untouched.
- **Verification Gates:** Unit tests for `genSpeed`, upstream provider aggregation, and Anthropic stream/request translation; `scripts/ui-preview.mjs` tooltip check; live OpenRouter run verifying panel telemetry matches `events.jsonl`.

#### `P4.4` — Section-Aware `Auto` Reasoning Step-Up & Step-Down
- **Goal & Concrete Gap:** [`packages/dsh-browser-extension/lib/reasoning.js`](file:///home/conan/Documents/GitHub/crazyAgent/packages/dsh-browser-extension/lib/reasoning.js) sets one reasoning effort per turn (`classifyPrompt` + interrupted/`PARTIAL`/`BLOCKED` floor). On long mixed Marathon turns, an initial `minimal` turn cannot escalate on a complex visual canvas, or an `inspect`/`medium` turn stays slow across dozens of routine form-fill steps.
- **TuffAgent Reference:** [`visual.js`](file:///home/conan/Documents/GitHub/TuffAgent/visual.js#L188-L227) (`reasoningEffort`, `escalateReasoning` with step-up on visual surface or `probes >= 3` and **step-down back to `baseEffort` at new section headings**).
- **Proposed Design in crazyAgent:**
  1. First investigate DSH's `llm` / request hook seam (without forking DSH): can `Auto` override `reasoning.effort` per step inside a single turn, or via a request-scoped header/proxy seam in `companion/openrouter-proxy.mjs`?
  2. If cleanly supported without touching prompt prefixes or breaking cache keys where not needed: port `escalateReasoning` into `lib/reasoning.js` + `lib/index.js` (step up to `medium` on canvas/visual analysis or `>= 3` failures/probes, settle back to `baseEffort` on new URL/section).
  3. **If DSH binds effort per turn only:** Document that constraint explicitly and stop rather than hacking DSH internals.
- **Invariants & Pitfalls:** Never weaken the interrupted/`PARTIAL`/`BLOCKED` follow-up floor or `ANTI_THINK` / `trivial` rules in `lib/reasoning.js`. Remember prompt-cache behavior if providers key cache on request parameters.
- **Verification Gates:** Unit tests in `packages/dsh-browser-extension/test/reasoning.test.mjs`; live multi-section benchmark comparing fixed medium vs section-aware Auto.

#### `P4.5` — Single-Tab "Confined" Background Mode
- **Goal & Concrete Gap:** Users running long Marathon tasks have no way to lock crazyAgent strictly to one background tab so they can continue browsing other tabs safely without accidental tab switches, spawned popups stealing focus, or Chrome discarding the background tab.
- **TuffAgent Reference:** [`tools.js`](file:///home/conan/Documents/GitHub/TuffAgent/tools.js#L51-L62) (`setLockedTab`, `autoDiscardable: false`), [`L356-L362`](file:///home/conan/Documents/GitHub/TuffAgent/tools.js#L356-L362) (`Emulation.setFocusEmulationEnabled`), [`L1058-L1083`](file:///home/conan/Documents/GitHub/TuffAgent/tools.js#L1058-L1083) (popup interception & user-focus restoration), [`L1683-L1710`](file:///home/conan/Documents/GitHub/TuffAgent/tools.js#L1683-L1710) (`BROWSER_ONLY_TOOLS` + `stripTabId`), [`content.js`](file:///home/conan/Documents/GitHub/TuffAgent/content.js#L1476-L1483) (`keepInTab`).
- **Proposed Design in crazyAgent:**
  1. Add a companion-owned tab-lock state in `SessionController` (alongside Marathon, reset cleanly on tab close fallback or `/new`).
  2. When locked to `tabId`: set `chrome.tabs.update(tabId, { autoDiscardable: false })`, keep `Emulation.setFocusEmulationEnabled` on the locked tab, conditionally omit multi-tab/history/places tools (`browser_tabs`, `browser_places`, `browser_switch_tab`) and fail closed if referenced, and route `target="_blank"` clicks / spawned popups back into the locked tab while restoring the user's active foreground tab.
  3. Add subtle lock badge + tab-pin chip in the side panel UI (`app.js`).
- **Invariants & Pitfalls:** Preserve crazyAgent's single-executor handover invariant (`SessionController`); ensure closing Chrome/switching mode restores `autoDiscardable: true` and clears focus emulation cleanly.
- **Verification Gates:** `npm test` + new confined-tab popup & foreground-preservation tests in `scripts/edge-background-e2e.mjs` + `scripts/ui-preview.mjs` + live background test while browsing in another tab.

---

### Phase 5 — Watcher Signals, Drift Prevention & Panel UX Polish (Tier 3)

#### `P5.1` — Undo-Retry Thrash, Screenshot-Churn Signals, & Tool-Count Summary in `watch-ledger.mjs`
- **Goal & Concrete Gap:** [`companion/watch-ledger.mjs`](file:///home/conan/Documents/GitHub/crazyAgent/companion/watch-ledger.mjs#L746-L898) tracks `SILENT_STALL`, `TOOL_HANG`, `EXECUTOR_DOWN`, `FAIL_STREAK`, `REPEAT_LOOP`, `OBSERVE_ONLY`, `NO_EFFECT`, `PLAN_STALLED`, `REVISIT_HINT`, and `SUBGOAL_DWELL`, but misses two subtle loops caught by TuffAgent's [`stall.js`](file:///home/conan/Documents/GitHub/TuffAgent/stall.js#L6-L108):
  1. **Undo-retry thrash:** Repeated `Ctrl/Cmd+Z` (`>= 2` undos within 18 calls) interspersed with varying edits (which evade `REPEAT_LOOP`).
  2. **Screenshot churn:** `>= 6` `browser_screenshot` calls within 18 calls interleaved with minor actions (which evade `OBSERVE_ONLY`).
  3. **Concreteness in advisories:** `stall.js#L33-L37` (`summarizeCalls`) lists top repeated tool names (`browser_click ×5, browser_screenshot ×4`), making advisories much easier for the model to act on.
- **TuffAgent Reference:** [`stall.js`](file:///home/conan/Documents/GitHub/TuffAgent/stall.js#L6-L108), [`L132-L144`](file:///home/conan/Documents/GitHub/TuffAgent/stall.js#L132-L144).
- **Proposed Design in crazyAgent:**
  1. Add `UNDO_THRASH` and `SCREENSHOT_CHURN` as **soft `suspect`** signals in `watch-ledger.mjs` (`assess()`), keeping `thrashWindow = 18` excluding `CONTROL_TOOLS`.
  2. Add bounded top-4 tool frequency counts (`tool ×N`) in watcher digests / [`watch-steer.js`](file:///home/conan/Documents/GitHub/crazyAgent/packages/dsh-browser-extension/lib/watch-steer.js) (`<= 300`-char cap still enforced, sanitized plain text).
- **Invariants & Pitfalls:** Respect watcher boundaries in `AGENTS.md`: soft signals are diagnostic only (never veto hard signals, never alter verification/outcomes, never mutate the page).
- **Verification Gates:** Unit tests in [`companion/test/watch-ledger.test.mjs`](file:///home/conan/Documents/GitHub/crazyAgent/companion/test/watch-ledger.test.mjs) and `watch-steer` tests; replay against historical thrash logs.

**Implementation (2026-12-09):** `UNDO_THRASH` requires real Ctrl/Cmd+Z plus varying interspersed edits; `SCREENSHOT_CHURN` requires six screenshots interleaved with actions and yields to `OBSERVE_ONLY`. Both remain soft suspect signals. Top-four counts cover the last 18 non-control calls in the judge digest and deterministic advisory, within existing sanitization/caps. Focused watcher tests pass **104/104**, integrated `npm test` **2051/2051**, and three offline replays over **157 historical windows** retained zero fine-run false/stale/false-recovery alerts and 100% stability; the replay command still exits `2` for its pre-existing always-progressing fake-judge stuck-caught gate. The corpus has no undo calls, so undo coverage is synthetic using recorded argument shapes. **Live findings (2026-12-09):** `turn-mxh2fc2f-bd77` signalled `SCREENSHOT_CHURN` with counts (`browser_screenshot ×9, browser_click_at ×6, browser_batch ×3`) but ended after 41.8 s, before the 60 s advisory. `turn-mxh2noue-ee8d` batched all Ctrl+Z steps, so the top-level-only undo detector never emitted `UNDO_THRASH`; it surfaced only `REPEAT_LOOP`, and the turn ended 6 s before the next possible advisory. Typing readbacks contain exact `alpha`/`beta`; each following native undo removed only the last character (`alph`/`bet`), not the whole replacement. P5.1 is not accepted: recognize nested batch undo steps and exercise the advisory past its 60 s window.

**Repair (2026-12-10):** nested batch undos now carry count, edit fingerprints, and interspersion into `assess()`, and sustained nested-batch signals produce a bounded advisory. Ordinary typing now inserts the whole value once before an empty final validation key, preserving exact readback and validator keyup while making one native undo transaction. `npm test` **2061/2061**; real `work` **38/38**, including whole-value undo and keyup-gated submit. The final aggregate runner passes **14/14 runnable suites**, with `canvas` **14** and `advanced` **10** run separately against the existing fixture server, so all 16 behavioral suites pass. The historical turn replays `UNDO_THRASH` with 34 nested undos and two distinct edits. Live 60-second advisory acceptance remains unrun.

#### `P5.2` — Cache-Safe 20-Round Task-Anchor Reminder (Non-Marathon Long Turns)
- **Goal & Concrete Gap:** Marathon turns already inject `<marathon_mode>` and `browser_plan`, but ordinary (non-Marathon) long turns lasting 20+ tool steps can drift from the original prompt as early messages age.
- **TuffAgent Reference:** [`sidepanel.js`](file:///home/conan/Documents/GitHub/TuffAgent/sidepanel.js#L1254-L1260).
- **Proposed Design in crazyAgent:** In non-Marathon turns inside [`packages/dsh-browser-extension/lib/index.js`](file:///home/conan/Documents/GitHub/crazyAgent/packages/dsh-browser-extension/lib/index.js), every 20 tool calls, append a brief clipped reminder of the turn's original user prompt (`<= 800` chars, sanitized plain text) to the end of the **newest** tool result so earlier prompt-cached prefixes stay byte-identical.
- **Invariants & Pitfalls:** Never mutate `messages[0..n-1]`; skip when Marathon mode is already active (`browser_plan` covers it).
- **Verification Gates:** Unit test in `packages/dsh-browser-extension/test/` checking round-20/40 injection, prefix immutability, clipping, and Marathon suppression.

#### `P5.3` — Panel UX Polish (Actionable Error Cards, `↑`/`↓` Prompt Recall, Hover Telemetry, Redacted JSON Export)
- **Goal & Concrete Gap:** Verified in [`extension/sidepanel/app.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/app.js) and [`usage-meter.js`](file:///home/conan/Documents/GitHub/crazyAgent/extension/sidepanel/usage-meter.js): crazyAgent currently lacks (a) plain-language error recovery buttons for HTTP `401`/`402`/`404`/`429` (`Update key`, `Add credits`, `Change model`), (b) terminal-style `↑`/`↓` prompt recall in the composer (last 50 prompts), (c) rich hover tooltips showing TTFT + decode `tok/s` + per-provider spend breakdown, and (d) one-click redacted JSON session export directly from the panel.
- **TuffAgent Reference:** [`sidepanel.js`](file:///home/conan/Documents/GitHub/TuffAgent/sidepanel.js#L256-L275) (`costTip`/`perfTip`), [`L661-L678`](file:///home/conan/Documents/GitHub/TuffAgent/sidepanel.js#L661-L678) (`errorHelp`), [`L1529-L1563`](file:///home/conan/Documents/GitHub/TuffAgent/sidepanel.js#L1529-L1563) (`recall`), [`L2163-L2184`](file:///home/conan/Documents/GitHub/TuffAgent/sidepanel.js#L2163-L2184) (`exportChats`).
- **Proposed Design in crazyAgent:** Implement cleanly as small independent UI upgrades in `extension/sidepanel/{app,usage-meter}.js` and `style.css`. Route any panel session export through companion's existing key-redacted export pipeline in [`companion/log-store.mjs`](file:///home/conan/Documents/GitHub/crazyAgent/companion/log-store.mjs) (`#redactExport` / `exportBundle`) so API keys, bridge tokens, and base64 images are never leaked.
- **Invariants & Pitfalls:** Keep panel labels user-friendly (`AGENTS.md` / `docs/STATUS.md` #26: hide raw internal session/tab IDs from casual UI rows); verify exported bundles pass redaction tests; test both dark/light themes if CSS changes.
- **Verification Gates:** `npm test` (including `log-store` key-redaction checks), `scripts/ui-preview.mjs` inspected screenshots, manual reload + check of composer recall and error cards.

---

## 6. Recommended Execution Sequence

1. **Batch A (Fastest ROI, zero architecture risk):** `P1.2` (navigation/non-visual `image/offload`) → `P1.1` (lazy Docs tool arming, cutting ~28% non-Docs schema weight).
2. **Batch B (Immediate Docs & form reliability):** `P2.1` accepted → `P2.2` (**rescope and wire the rich-paste executor first**) → `P2.3` (richer `browser_docs_read`).
3. **Batch C (General browsing superpowers):** `P3.1`, `P3.3`, `P3.4` accepted; `P3.5` drag accepted with the batch counter unrecorded; `P3.2` (`scroll(text: ...)`) remains.
4. **Batch D (Longer-horizon & watcher upgrades):** `P5.1` repaired and exercised on fixtures; run the 60 s live advisory before `P5.2` (20-round anchor), `P2.4` (link-bubble fix + extra Docs workflows), `P4.1` (CDP `Network.enable` settle), `P5.3` (panel UX), then weigh `P4.2` (`consult`), `P4.3` (native Anthropic + per-provider telemetry), `P4.4` (section-aware Effort, pending DSH check), and `P4.5` (Confined tab-lock mode).
