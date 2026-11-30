# Context-Load & Docs Throughput Optimization Plan (Handoff)

**Status:** Phase 1, Phase 2, and two post-log fixes (`12b30bf`, `8bb1c2f`) are implemented, unit-tested (`npm test` **1621/1621 PASS**), and committed on local `main` (unpushed).
**Date:** 2026-11-27
**HEAD (at write time):** `8bb1c2f`

---

## 1. Problem Baseline (Pre-Phase 1)

Measured across 77 `.dsh-home` workspace sessions since 2026-11-18 (`5,988+` steps) plus real V3-tokenizer counts on 168-step 32-item Docs turn `c9f490fe` (`543 s`, `20.50M` prompt tokens / `97.5%` cached / `506.7K` uncached, peak `218.7K`, ~\$0.16):

- `96.8%` of steps made 1 tool call; median context `89.5K` tokens (mean `112K`, max `470K`); `96.3%` cache hit; median TTFT `1.85 s`.
- **Peak `218.7K` context breakdown (`c9f490fe`):**
  - Label lines in tool results: **37.8%** (`84.4%`–`86.6%` identical to the immediately preceding view)
  - Earlier model reasoning (DSH replay): **11.6%** (not configurable in DSH without forking)
  - View header lines (tab, URL, viewport, scroll): **10.2%** (~133 tokens/result)
  - Action evidence / tool bodies: **9.7%** (up to 27% on table-heavy runs)
  - Offloaded screenshot placeholders: **~8%** (15 `image/offload` rewrites = 42% of uncached tokens)
  - Tool definitions (~16K constant): **~7%**
  - Live screenshots, message framing, system/turn prompt: **~12%** combined

### Hard Constraints (`AGENTS.md`)
- Standing model-facing tools must stay at **34**.
- Prompt budget: `CORE_GUIDANCE + "\n\n" + DOCS_MODE_GUIDANCE <= 17,100` chars (`CORE_GUIDANCE < 12,000`). Currently **`16,988 / 17,100`** (`CORE 11,325 + DOCS 5,661`, `112` chars headroom).
- Never fork `@deepseek-ai/dsh*`.
- Preserve fail-closed guards on Google Docs / canvas editors (no unverified coordinate clicks, no unguarded canvas batches, no silent fallback).
- Never claim unit/mock/direct-executor tests are real-model acceptance.

---

## 2. Landed Commits

### Phase 1 — Context Weight Reduction (`ad526a9`..`bf45648`)
1. `ad526a9` (**M0**): Added `scripts/analyze-context-load.mjs` + `companion/test/analyze-context-load.test.mjs` for aggregate step/cache/TTFT/offload stats and exact per-session token/char breakdowns.
2. `45f2026` (**M1 — Label deltas**): Session-scoped `ViewDeltaTracker` (`packages/dsh-browser-extension/lib/view-delta.js`, `view-labels.js`, `index.js`, `companion/watch-ledger.mjs`). Full 60-label anchor on first page view, every 20 views, on coordinate refusals, after `compaction/summary`, or when >65% of listed labels churn; intermediate views emit `labels delta` (`+[id]`, `~[id]`, `restored unchanged`, `removed`, or `labels: all N listed unchanged`).
3. `7a1fc1a` (**M2 — Compact headers + once-per-session `<docs_mode>`**): `ViewDeltaTracker.formatViewParts` collapses repeated static headers to 1 line (`view #N · scroll ...`, reprinting full header on title/viewport/scale/region changes). `SessionController.docsGuidanceSentSessionId` + provider `docsBlockBySession` injects `<docs_mode>` once per uncompacted session instead of every turn.
4. `86c12d3` (**M3 — Scoped canvas `view:"compact"` + Docs setup `view:"none"`**): `resolveCanvasActionView` (`extension/sidepanel/browser.js`) honors explicit `view:"compact"` on DOM-verified labelled `browser_type` and active `popup:true`/subframe `browser_click` targets (clearing canvas coordinate bases so later `click_at`/`drag` fail closed with `NO_VIEW`). Completed verified `browser_docs_rename` and `browser_docs_page_setup` skip redundant screenshots (`view:"none"`).
5. `f0996cb` (**M4A — Multi-step `browser_click_role` menus**): `extension/sidepanel/role-click.js` strips menu chrome (`.goog-menuitem-accel`, `.goog-submenu-arrow`, `.docs-menuitem-badge`, shortcut chords) and opens hover submenus via bounded `trustedHover` (450 ms) with `trustedClick` fallback.
6. `bf45648` (**M4B — Open-dialog batching + setup guidance**): `canvasBatchError` allows batches anchored inside an open dialog/bubble on canvas editors; tightened setup guidance.

### Phase 2 — Live-Log Bug Fixes & Docs Table Compaction (`280b64a`..`3878b3e`)
7. `280b64a` (**P2-M1**):
   - Replaced backtracking regex in `stripHtmlImageDataUris` (`extension/sidepanel/browser.js`) with an $O(N)$ linear `indexOf` scanner (fixes `Maximum call stack size exceeded` on >6M-char base64 embedded photos; unit-tested on 7M chars in `extension/test/docs-read.test.mjs`).
   - Gated `ROLE_CLICK_UNSETTLED` strictly on `pressPending === true` inside `onPress()` in `extension/sidepanel/role-click.js`.
   - Added trailing badge stripping (`Updated|New|Premium|Beta`) and below-fold scrollable menu `scrollIntoView` in `role-click.js`.
8. `a3bb7f7` (**P2-M2**):
   - Extended `OVERLAY_SELECTOR` in `extension/sidepanel/browser.js` with `.docos-*` comment cards and `.docs-side-sheet` / `[role="complementary"]`.
   - Widened `canvasBatchError` to allow `stop_on_error !== false` dialog-anchored batches with safe editing keys (`ctrl+a`, `Enter`, `Tab`, `Backspace`, `Delete`, `Home`, `End`, arrows), unlabelled `type`, and `wait_for`.
   - Honored explicit `view:"none"` alongside `view:"compact"` on DOM-verified labelled `type` and non-navigating `popup:true`/subframe `click` (still invalidating canvas coordinate bases).
9. `3878b3e` (**P2-M3 — Docs table compaction & reliability**):
   - Compacted `docsTableContent` (`packages/dsh-browser-extension/lib/index.js`): omits `docs.results=` on completed calls, filters `docs.results=` on partial/failed calls, collapses unchanged full `TABLE N:` grids on completed `format` calls (deterministic replay on `3b2b231f`: `174,150 → 54,102` chars, `-68.9%`).
   - Normalized NBSP (`\u00a0`) alongside soft line-wraps in `docsSelectionMatches`.
   - Fixed cell-background Tab drift: waits for `!colorMenu.open` after preset swatch clicks (`docsApplyCellBackgroundFromPanel`) and proves non-empty `Tab`-stepped landing cells via `docsWaitDocumentSelection` with `docsTableSelectPlan` fallback (`docsPositionCellBackgroundTarget`).
   - Bypassed `Insert → Table` for `rows > 11 || columns > 11` and added HTML-paste fallback on pre-mutation menu timeouts in `docsTableCreateFlow`; widened `open-find` wait to 5 s.
   - Added inline one-shot `create` (`values` + `merges` + `styles`) example to `browser_docs_table.description`.

### Post-Log Cleanup & Live Regression Fixes (`12b30bf`..`8bb1c2f`)
10. `12b30bf`:
    - Raised `clickLabelled` `obs.cleanupTimer` from `5_000` to `20_000` ms (`extension/sidepanel/browser.js`) so 5–7 s heavy Docs side-sheet clicks do not falsely fail with `"The click observation session expired"` (`finish`/`abort` still clear immediately).
    - Summarized `unattempted` entries separately in `docsTableContent` on partial/failed table calls (shrinks `deaefe95` `s4` `1/91` partial payload `12,380 → 1,566` chars, `-87.4%`).
11. `8bb1c2f`:
    - Fixed `fontControl()` in `extension/sidepanel/browser.js` (`docsPageProbe`) by sharing `isParagraphStyleOption` with `paragraphStyleControl()` (plus fail-closed guards against duplicate style anchors and `Font size list.` neighbors). Previously, applying `paragraph_style: "Title"` on a fresh Google Doc changed `[32]` from `"Styles list. Normal text selected."` to plain `"Title"` while `[33]` stayed plain `"Arial"`, causing `fontControl()` to fail with `Main toolbar Font list: expected one exact control, found 0` and breaking `browser_docs_write` (`extension/test/docs.test.mjs`; live-verified in `7c9a16f5` Step 5).
12. **Auto-effort mid-session redirect floor & unfocused-window / `page_setup` fixes (current HEAD)**:
    - Prevented `Auto` reasoning (`packages/dsh-browser-extension/lib/reasoning.js`, `lib/index.js`) from dropping mid-session user process pushbacks (`"what are you doing..."`, `"why didn't you..."` → `synthesize`/`medium`), explicit agent-tool redirects (`"use docs write tool now"`, `"use the tool"` → `inspect`/`low`), `wheres` checks, or turns immediately following a user-aborted turn (`applyInterruptedEffortFloor`, preserving `medium` on `inspect` redirects after an aborted `medium` turn and clamping `act` up to `low`) down to `minimal`.
    - Added 50 ms / 60 ms `setTimeout` fallbacks to the two remaining unguarded `requestAnimationFrame` waits in `waitForPaint` (popup branch) and `scrollPage` (`extension/sidepanel/browser.js`) so unfocused/occluded windows never stall `runInTab` for 4 s.
    - Hardened `docsPageProbe` `menuControl` (`hitVisible` + `nearest`/`center` `scrollIntoView` reveal + trailing shortcut/badge stripping) and `docsPageSetupFlow` (6 s wait budget + `Escape` menu dismissal on open timeout) so saved Drive docs on 770px viewports do not clip `File → Page setup` below the menu fold or behind bottom-left toasts.
13. **`docsOpenFind` refocus & Google Docs `#hash` label/delta continuity (`c57f2f3`)**:
    - Updated `docsOpenFind` (`extension/sidepanel/browser.js`) to call `docsFocusDocument` before `Ctrl+F` when Find is closed (with one refocus retry inside a 5 s total budget if Find stays closed), fixing the 2× `[open-find]` 5 s timeouts right after posting a comment in `617d06cb`.
    - Added Docs-only `#hash` continuity (`sameLabelRegistryUrl` in `extension/sidepanel/browser.js`, `normalizeViewPageUrl` in `packages/dsh-browser-extension/lib/view-delta.js`) so Google Docs `#heading=` / `#bookmark=` fragment updates on the same `?tab=` no longer trigger false `UNKNOWN_LABEL` ("belongs to a previous page URL") errors or unnecessary full 60-label anchor reprints (9× in `617d06cb`), while keeping `?tab=`, coordinate bases, and non-Docs SPA `#/route` hashes strict.
14. **Universal trusted `contenteditable` typing, generic modal `<iframe>` settle, & `PARTIAL`/`BLOCKED` follow-up `Auto`-effort floor (current HEAD)**:
    - Routed all `contenteditable` typing (`extension/sidepanel/browser.js`) through a universal trusted CDP pipeline (hit-tested trusted click + `ensureEditableFocus` + `normalizeEditableText` + trusted `Ctrl/Cmd+A`+`Backspace` / `Ctrl+End`/`Cmd+ArrowDown` + per-line `Input.insertText` with `Shift+Enter` newlines) so Slate/Discord, Lexical, ProseMirror, Draft.js, and Quill keep internal editor state in sync (`extension/test/contenteditable-type.test.mjs`, `e2e/fixtures/rich-editor.html`, `scripts/edge-chat-e2e.mjs`).
    - Added generic newly-visible modal/covering `<iframe>` paint settling (`waitForPaint` `load` + 120 ms paint grace, 750 ms cap, WeakMap-cached for 0 ms repeat overhead; `clickLabelled` `modalIframeOpened` flag; loading-iframe `OBSCURED` hint before advising `Escape`) to stop premature second clicks from dismissing loading modal iframes (`extension/test/resilience.test.mjs`).
    - Extended `applyInterruptedEffortFloor` (`packages/dsh-browser-extension/lib/reasoning.js`, `lib/index.js`) with `reportedOutcomeLabel` so repair follow-up turns after `PARTIAL`/`BLOCKED` replies stay at `low` (or `medium` on `inspect` after `medium`) and reset cleanly on `DONE`.

---

## 3. Measured Live Results

### 32-item `"Feature Test Document"`
| Metric | Pre-Phase 1 (4 runs, Nov 25–26) | Phase 1 (2 runs, `1210f1`) | Phase 2 (3 runs, `68672f`) |
|---|---|---|---|
| Steps | `162–183` | `142–152` | median `145` (`120`–`220`) |
| Wall time | `496–815 s` | `541–729 s` | median `485 s` (`335`–`1,171 s`*) |
| Prompt tokens | `20.5–26.4M` | `10.1–11.1M` (`-53%`) | median `11.43M` (`7.81M`–`21.76M`) |
| Peak context | `219–243K` | `115–120K` | median `136.6K` (`106.1K`–`193.3K`) |
| Failed calls | `9–18` | `8–9` | median `7` (`6`–`10`) |
| Est. cost | `\$0.16–0.23` | `~\$0.10` | `~\$0.07–0.10` (median `~\$0.10`) |
| Export quality | best `25/27` | `27/27` (1 crash fixed in P2) | **`3/3` passed `28/28` checks** |

*\*`06ce23e0` set a new task record: `120` steps, `335 s`, `7.81M` prompt, `106.1K` peak, `9/9` `browser_click_role`. The `1,171 s` outlier (`d093a22d`) had a 4.4× OpenRouter TTFT swing (`3,047 ms` p50 = `675 s` TTFT sum vs `695 ms` / `89 s` on `06ce23e0`).*

### Table-Heavy Docs Task
| Metric | Pre-Phase 1 | Phase 1 (`3b2b231f`) | Phase 2 (`deaefe95`) |
|---|---|---|---|
| Steps | `177–201` | `243` | **`182`** |
| Wall time | `849–1,572 s` | `1,544 s` | **`825 s`** |
| Prompt tokens | `25.3–34.2M` | `37.05M` | **`17.80M`** (`-35%` vs old, `-52%` vs P1) |
| Peak context | `293–316K` | `261K` | **`181K`** |
| Failed calls | `7–16` | `29` | **`11`** (4 were the 5s obs TTL fixed in `12b30bf`) |
| `browser_docs_table` calls | — | `43` | **`10`** (`5/5` one-shot merged+styled creates verified, `0` Tab-drift errors) |
| Est. cost | `\$0.24–0.26` | `~\$0.29` | **`~\$0.15`** |

### Key Conclusions From Logs
1. **Context weight is largely solved (~50% token/cost reduction, quality improved).** Remaining peak context is mostly structural: replayed model reasoning (`19–26%`), tool result bodies (`19–21%`), constant tool definitions (`9–12%`), and offload placeholders/framing (`~20%`).
2. **TTFT does NOT track context size.** It tracks reasoning effort (`~1.8 s` medium, `~1.5 s` low, `~1.3 s` minimal) and OpenRouter backend latency (`695 ms` vs `3,047 ms` p50 on identical runs); going from `<60K` to `100–200K` context at medium effort adds only `~0.1 s`.
3. **Feature verdicts:**
   - **Label deltas & compact headers:** Huge win (`-83–86%` labels, `-64%` headers, `0` delta-induced `UNKNOWN_LABEL` errors).
   - **One-shot table `create` + result compaction:** Huge win (`43 → 10` calls, `17.80M` vs `37.05M` tokens).
   - **`browser_click_role` fixes:** `0` `ROLE_CLICK_UNSETTLED` across all 5 Phase 2 turns; `3/3` `"Page elements Updated ►"` succeeded; `12/12` on the two latest 32-item runs.
   - **Scoped `view:"none"`:** Working as designed (`0` `browser_click` overrides; remaining overrides are unlabelled canvas `press_key`/`type`/`click_at` safety guards).
   - **Dialog batching on canvas:** Low leverage on Docs (`0` successful Docs uses; model tried batching non-dialogs like menu-search/equation keys, all properly rejected). Keep as-is, do not widen to menus/canvas.

---

## 4. Verification Status

### Passed Locally
- `npm test`: **1639/1639 PASS** (`0` failed).
- `node scripts/model-eval.mjs --self-test`: **27/27 PASS**.
- `node scripts/run-e2e-gates.mjs --only chat --only canvas --only expect`: **3/3 suites PASS (`32` cases, `0` failed, incl. `rich-editor.html` Slate/beforeinput fixture)**.
- Prior full 8-suite gate at `3878b3e` (`find`, `expect`, `table`, `chat`, `canvas`, `advanced`, `background`, `cursor`): **8/8 suites PASS (`74` cases, `0` failed)**.
- Follow-up on 2026-11-30: the final clean real-extension matrix passes **14/14 suites, 0 failed, 7 excluded**. `work` passes **31/31** with explicit `view:"full"` for its image assertions, native dialogs pass **6/6** after racing trusted-click dispatch against pending-dialog detection, and the complete drag suite passes after updating post-dispatch assertions to the structured `DRAG_STALE_TARGET` result contract.

### Still Unrun (Live Real-Model)
Reload the unpacked extension in `edge://extensions` (and restart `crazyagent.service` if not already running `12b30bf`+):
1. Re-run a **fresh Google Doc** (`Feature Test Document`) to verify `8bb1c2f` eliminates `[read-format] / [write-normal-defaults] Main toolbar Font list: expected one exact control, found 0` on block 0 `paragraph_style: "Title"` without `bold: true`.
2. Re-run a **table-heavy Docs task** to verify `12b30bf` eliminates the 4× `"The click observation session expired"` errors on Docs' Table options side sheet and keeps partial table results compact.
3. Optional: paste a >6M-char photo and run `browser_docs_read(format:"html")` to live-verify the `280b64a` `stripHtmlImageDataUris` fix.

---

## 5. Ranked Next Directions (If Continuing Further)

**Next context-load experiment (2026-11-28).** In two saved DSH transcripts, a small number of model requests immediately following an image/offload event accounted for a large share of the run's uncached input tokens:

| Workflow | Requests after image/offload / all requests | Uncached input on those requests / total | Share |
|---|---:|---:|---:|
| Docs `fe3b3422` | 11 / 146 | 107.5K / 233.6K | ~46% |
| Browser Gauntlet `d508220b`, turn 1 | 11 / 129 | 116.5K / 306.0K | ~38% |

These are whole-request totals, not tokens attributable to images or potential savings. Compare what triggered the screenshots and what input was replayed across both workflows before choosing a change. At fixed model and effort, compare total and uncached input tokens, peak context and step count at comparable independently checked task quality. Preserve canvas and coordinate evidence guards; the measurements alone do not justify suppressing captures.

1. **Live-verify `12b30bf` + `8bb1c2f` and push `main` to `origin/main`** (currently 27 commits ahead).
2. **Speed via step count & Auto-effort tuning (highest remaining ROI for wall time):**
   - Further context shrinking will not reduce wall time.
   - Worth examining: short user corrective interjections mid-session (e.g. `"use docs write tool now"` after repeated failures in `c476ee41`) currently drop Auto effort from `medium` → `low` → `minimal`, causing the model to tunnel-vision instead of pivoting; conversely, routine verified Docs steps may not need `medium`.
3. **Remaining Docs table edge cases (only if heavy table workflows remain a focus):**
   - Whole-table single `format` edit timeouts (e.g. 91-cell edit stalling on `format-size-focus` at 1/91, whereas splitting into 7 edits succeeded 56/56).
   - Supporting `merge` inside a table that already contains merges (currently fails closed with `requires an unmerged rectangular table`).
4. **Test hygiene:** Resolved on 2026-11-30: the drag structured-return assertions, `work` full-view assertions, and trusted-click native-dialog deadlock are fixed and covered by the real-extension suites.
