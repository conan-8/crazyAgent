# Speed, Step-Count, and Auto-Effort Plan

**Date:** 2026-11-30  
**Base HEAD:** `4796211` (`main`, 3 chart commits past `3b1e788` / `v2.7.0`)  
**Predecessor:** [`docs/CONTEXT-LOAD-PLAN.md`](CONTEXT-LOAD-PLAN.md) (context weight ~50% solved; further wall-time wins come from measurement/routing, step count, and evidence-gated Auto reasoning effort rather than further context shrinking).

---

## 1. Empirical Baseline (2026-11-26 through 2026-11-29)

Measured across `68` completed live turns (`5,048` steps, `20,856 s` wall time) plus `6,499` `model.step.timings` records since Nov 24, the `2026-11-18` controlled effort baselines, and the full 75-run log archive on `deepseek/deepseek-v4.1-flash-1017`:

### Wall-Time Decomposition (`4.13 s/step` mean)
| Component | Total | Share of wall | Mean / step | Where it dominates |
|---|---:|---:|---:|---|
| **Model TTFT** | `8,236 s` | **39.5%** | `1.63 s` | Pure per-step fixed tax (`47.1%` on long Docs) |
| **Model reasoning stream** | `7,015 s` | **33.6%** | `1.39 s` | `43.5%` on long Non-Docs (Gauntlet), `56.2%` on short Docs, `44.7%` on short Non-Docs |
| **Tool execution** | `4,198 s` | **20.1%** | `0.83 s` | `33.6%` on table-heavy Docs (`33–37%` of fast runs; `docs` ops = `44.2%` of tool time) |
| **Tool-arg / text stream** | `726 s` | **3.5%** | `0.14 s` | Negligible |
| **Harness / capture / offload** | `681 s` | **3.3%** | `0.13 s` | Negligible |

### Key Findings Driving This Plan
1. **OpenRouter serving-backend lottery is the largest wall-time confound.** Identical 32-item Docs turns at identical effort span `100–546 tok/s` decode (flat within a turn, median 2nd-half/1st-half ratio `1.00`, sticky across mid-turn cache misses) and `0.70–3.05 s` median TTFT (`219 s` on `304e5ac6` vs `1,171 s` on `d093a22d`). Any raw wall-time comparison mixes agent changes with this ~2× serving lottery.
2. **DSH withholds `openRouterRouting`.** `node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js:417` explicitly sets `openRouterRouting: "withhold"`, so `provider: { sort: "throughput" }` cannot be sent through `llm.patch.yml` without forking DSH. The `:nitro` model-ID suffix *can* be tested cleanly without forking DSH.
3. **Auto reasoning effort sends undeclared effort strings to the default model — probe OpenRouter first before changing tier mapping.**
   - OpenRouter's live catalog saved in `.dsh-home/browser-agent/llm.json` declares `reasoningEfforts: ["off", "low", "high", "max"]` for `deepseek/deepseek-v4.1-flash-1017` — `minimal` and `medium` are not listed in `/models`, yet OpenRouter has accepted both on the wire.
   - `extension/sidepanel/app.js:532` (`modelOfferedEfforts`) filters Settings choices by `model.reasoningEfforts`, while `companion/openrouter.mjs` (`buildLlmPatch`) sends all 7 canonical wire levels and `packages/dsh-browser-extension/lib/reasoning.js` emits `minimal` / `low` / `medium`. **Do not clamp `minimal`/`medium` onto `low` before probing OpenRouter:** blindly collapsing both onto `low` flattens every Auto tier and explicit `--effort medium` onto `low` and makes `escalateEffort` unreachable.
   - Across `6,499` steps since Nov 24, `minimal` (`mean 975` chars, `1.68%` `>=10 s` spikes), `low` (`mean 1,417`), and `medium` (`mean 986`, `1.71%` `>=10 s` spikes) show no monotonic separation — whereas `off` (`none`, session `29072595`, `8` turns, `98` steps) produced **`0/98` reasoning chars (`100%` zero reasoning, `74–93` output tokens/step vs `239–491`)**.
   - `reasoning.escalated` has fired **`0` times** across all 75 runs. Replaying all 17 `minimal`-start turns since Nov 26 with `OBSERVATION_TOOLS` ignored gives a max `NO VISIBLE CHANGE` streak of **1** and a max combined failed/no-progress act streak of **2** (1 turn: `022fdf27` t2 `"check again, ..."`, now routed to `inspect`); **0 turns** ever hit 3. Escalation should only be kept (at threshold **2**) if the S0 effort probe justifies starting `trivial`/`act`/`navigate`/`rapid` at `off`; otherwise delete it. *(Resolved 2026-11-30: deleted — see the S2 result.)*
   - Verified classifier bugs fixed immediately: leading `"stop, what are you doing"` triggered `PROCESS_PUSHBACK` (`synthesize`, `9 s` thinking to stop); quoted spec text (`"type, description"`, `"What..."`) triggered `REPORT`/`SYNTHESIZE`; `"check again, ..."` collapsed via `FOLLOW_UP`; and `PAPER_SIZE_LETTER` fixes shorter page-setup prompts naming `"US Letter"`. Note: all **24** live 32-item `"Feature Test Document"` turns since Nov 26 still classify as `synthesize` due to `AUTHOR` (`write`) + `words > 30` and the leading `"Task:"` prefix — intentionally left untouched until the S0 effort probe proves whether `low` matches `medium`/`high` on complex Docs.
   - `.dsh-home/browser-agent/llm.json` was on explicit `medium` since Nov 29 `06:55Z` strictly for testing and has been restored to `"auto"`.
4. **Docs final-check nudge wastes 2+ steps and ~1,000 tokens per turn.** `docs.final.check` nudged **`25` turns** since Nov 26 (`157 s` wasted generation, `27,305` discarded tokens, `+69` extra steps) because `packages/dsh-browser-extension/lib/guidance.js:65` tells the model returned export results suffice while `docsFinalCheck` (`index.js:808-825`) marks generic Docs UI edits (`image`, `link`, `comment`, `equation`, `header`, `TOC`) as `generic-docs-unverified` and steers *after* the final answer is drafted. The backstop itself is valuable (it caught `+14` and `+9` steps of genuinely missed work on `afc7195e`).
5. **Step-count sinks are large and concrete across both Docs and Non-Docs:**
   - **Multi-tool-call / batching gap:** only `0.4%` of Docs tool steps (`18/4,735`) and `0.0%` of Non-Docs steps (`0/740`) emit `>1` tool call; `0` open-dialog `browser_batch` calls on cleanest 102-step Docs run (`643198ed`); `browser_batch` has a `45.5%` failure rate (`14` `CANVAS_BATCH_UNSUPPORTED`).
   - **Docs (`4,810` steps):** semantic Docs mutation tools are only `5–12%` of calls (`71.7%` are low-level primitives); `18.8%` of steps are errors + immediate recovery (`20/25` `bridge.command.error` `click/DISABLED` errors since Nov 26 — `23/32` all-time — are `INSERT IMAGE` clicked before async preview finishes; `36` calls are blind Docs misuse of `browser_drag`/`browser_find`/`browser_batch`); `browser_docs_write` and `browser_docs_table(create)` only appended at `Ctrl+End`; hyperlinks (`~16` calls/run) and inline formatting shortcuts took `2–4` steps each; `browser_docs_table` row/col edits ran 1 per call (`16` calls in `665a99a2`).
   - **Non-Docs (`772` steps):** `f0294d57` (`129` steps) logged **`40`** region screenshots (longest consecutive run: **`18`**, `s23–s40`), **`68`** scrolls (longest consecutive run: **`34`** after `browser_find(scroll:true)` threw `FIND_REVEAL_FAILED` on a DOM-recycling virtualized feed), and `35` Non-Docs `click → wait_for` splits.
6. **False `DONE` guardrail:** The fastest recorded Docs run (`b0ebb0de`, `33` steps) skipped roughly half the checklist and labeled itself `DONE`. Step counts are only valid alongside independent final-state verification and a rotating unseen compound task.

---

## 2. Hard Constraints (`AGENTS.md`)

- **One observable milestone at a time:** baseline → one main change → rerun from the same initial state with independent final-state inspection.
- **Standing model-facing tool count stays `34`** (`packages/dsh-browser-extension/test/tools.test.mjs:6953`) — deepen existing tools rather than adding standing tools.
- **Prompt guidance budget stays `≤ 17,100` chars** (`tools.test.mjs:1048,6903`; currently `CORE 11,325 + DOCS 5,689 + "\n\n"(2) = 17,016 / 17,100`, `84` chars headroom). Tool descriptions sit outside this ceiling.
- **Never fork DSH core** (`@deepseek-ai/dsh-*`) and never hand-edit generated `.dsh-home/browser-agent/llm.patch.yml`.
- **Never weaken safety guards** (stale-view, ambiguity, wrong-target, canvas single-action/full-view, verification, or confirmation).
- **No benchmaxing:** validate every step-count milestone on `model-eval`, existing workflows, and a rotating unseen compound task.

---

## 3. Milestone Sequence & Decision Gates

```mermaid
flowchart LR
  S0["S0: Measurement, Effort Probe & :nitro Check"] --> S1["S1: Final-Check Nudge Alignment"]
  S1 --> S2["S2: Classifier Fixes & S0-Gated Auto Effort"]
  S2 --> S3["S3: Anchored Docs Insert & Format/Table Deepening"]
  S3 --> S4["S4: Non-Docs Step Killers (Multi-Region, Find, Dialog/Batch)"]
  S4 --> Gate{"Re-measure + Unseen Task"}
  Gate -->|"Clicks/UI still >35%"| S5["S5: Click Latency & Targeted Compound Flows"]
  Gate -->|"Target met"| Done["Stop & Ship"]
```

---

### S0 — Measurement Split, `click.stageTimings`, OpenRouter Effort Probe, & `:nitro` Check

**Goal:** Make speed honestly measurable by separating agent-owned work from OpenRouter's serving lottery, expose click stage costs, and probe OpenRouter's actual wire behavior for `off`/`minimal`/`low`/`medium`/`high` and `:nitro` **before** touching Auto tier mapping.

**Changes:**
1. **Separate agent vs. serving metrics in analyzers and eval harness:**
   - `scripts/analyze-context-load.mjs`, `scripts/analyze-failures.mjs`, and `scripts/model-eval.mjs`:
     - **Agent-owned:** `steps`, `toolCalls`, `failedCalls`, `outputTokens`, `reasoningChars`, `toolMs`, independent pass/export score.
     - **Serving-owned:** `ttftP50Ms`, `stepGenMs`, `decodeTokPerSec` (`outputTokens / max(0.05, (totalMs - ttftMs)/1000)` over steps with `outputTokens >= 150`), and `responseId` (already persisted in `session.v4.jsonl` replay state).
2. **Log `click.stageTimings` (mirroring `docs.stageTimings`):**
   - `extension/sidepanel/browser.js` populates `clickTimings` (`lookupMs`, `runTabMs`, `sleepMs`, `waitMs`, `lateModalWaitMs`, `snapshotMs`, `tabStatus`).
   - Emit sanitized `clickTimings` in `packages/dsh-browser-extension/lib/index.js` and report deduped p50/p90 stage breakdowns in `scripts/analyze-failures.mjs`.
3. **Optional read-only OpenRouter provider backfill (`scripts/lookup-openrouter-provider.mjs`):**
   - Resolves recorded `gen-...` `responseId`s via `GET /api/v1/generation?id=<id>` only when explicitly invoked with the user's API key (never in unit tests).
4. **OpenRouter wire effort & `:nitro` probe (`scripts/probe-openrouter-effort.mjs`) + interleaved 3×3 `:nitro` A/B:**
   - First run `CRAZYAGENT_API_KEY=... node scripts/probe-openrouter-effort.mjs --repeat 2 --lookup-provider` to check: (a) how `deepseek/deepseek-v4.1-flash-1017` actually handles `off` (`none`), `minimal`, `low`, `medium`, and `high` (reasoning chars/tokens, HTTP status, TTFT/decode), and (b) whether `deepseek/deepseek-v4.1-flash-1017:nitro` succeeds or 404s (since `:nitro` is a dynamic routing suffix not listed in `/models`).
   - `config/browser.patch.yml` (`compaction-basic.modelPolicies`) and `companion/openrouter.mjs` (`splitRoutingSuffix`/`findModel`) resolve `:nitro`/`:floor`/`:online` cleanly. If `:nitro` succeeds in the probe, run **3×3 interleaved** turns of base vs `:nitro` at fixed effort; compare `decodeTokPerSec`, `ttftP50Ms`, independent export score, `failedCalls`, and cost before deciding whether to adopt or offer `:nitro`.

**Regression gate:** `npm test` (analyzer, `click.stageTimings`, provider lookup, and offline `--dry-run` probe unit tests), `node scripts/model-eval.mjs --self-test`, and S0 probe / interleaved 3×3 results saved in `e2e/baselines/`.

---

### S1 — Eliminate the Docs Final-Check Nudge Waste

**Goal:** Stop discarding ~1,000-token drafted final answers and burning 2+ extra steps on every generic-edited Docs turn while preserving the stop-hook safety net.

**Changes:**
1. **Align `packages/dsh-browser-extension/lib/guidance.js:65`** (net `≤ 0` chars, staying strictly `< 17,100` chars):
   - Replace the contradictory sentence claiming returned export results always suffice with concise wording: semantic Docs tool exports suffice when a turn uses *only* verified semantic Docs tools; after any generic Docs UI edit (images, links, comments, equations, headers/footers, TOC), call `browser_docs_read(format:"html", offset:0, max_chars:100000)` once before writing the final answer.
2. **Keep `docsFinalCheck` (`packages/dsh-browser-extension/lib/index.js:4994-5037`) unchanged** as a fail-closed backstop.

**Regression gate:** `npm test` (`tools.test.mjs` prompt ceiling + `docs-final-check.test.mjs`) + live check across 3 Docs turns verifying `docs.final.check` `nudged` drops toward `0%` without hurting independent export completeness.

---

### S2 — Classifier Fixes, Observation-Immune Escalation, & S0-Gated Effort Mapping

**Goal:** Land the verified zero-risk classifier and escalation accounting fixes immediately while keeping all 7 wire efforts and 3 Auto tiers intact until the S0 effort probe proves what `minimal`/`medium` vs `off`/`low`/`high` actually do on OpenRouter.

> **Explicitly deferred:** No intra-turn per-step effort scheduling state machine, no `supportedEfforts` tier collapsing, and no `Task:`/`AUTHOR` reclassification of 32-item Docs tasks until the S0 effort probe + controlled `off`/`low`/`high` eval prove a real speed/quality separation.

**Landed now (safe pre-probe):**
1. **Concrete `classifyPrompt` bug fixes (`packages/dsh-browser-extension/lib/reasoning.js`):**
   - Short-circuit leading halt commands (`"stop, what are you doing"`) before `PROCESS_PUSHBACK` and bypass `applyInterruptedEffortFloor`.
   - Exclude paper-size `"Letter"` (`US Letter`, `letter size`, `paper.*letter`) from `AUTHOR_LONG_FORM`, exclude noun `"type"` specs (`NOUN_TYPE_SPEC`), and strip quoted literal text (`"..."`) before testing `REPORT`/`SYNTHESIZE`/`AUTHOR_LONG_FORM` so shorter page-setup prompts or specs naming columns (`"type, description"`) do not false-trigger `synthesize`.
   - Keep leading `"check again, ..."` / `"verify ..."` as `inspect` (never downgraded by `RETRY`/`FOLLOW_UP`).
2. **Observation-immune `noProgressByTurn` accounting (`packages/dsh-browser-extension/lib/index.js`, `repeat-guards.js`):**
   - Join `tool/call` (`callId` → `name`) to `tool/result` (`toolCallId`) and exclude `OBSERVATION_TOOLS` + control tools from resetting `noProgressByTurn`. Keep `minimal`/`low`/`medium` intact so escalation stays reachable rather than dead.
   - **Superseded by the result below:** the controlled eval rejected `off`, so escalation and this accounting were deleted instead of retuned. The classifier fixes in item 1 stay.

**Gated on the S0 effort probe + controlled benchmark:**
3. **Capability-aware wire patch & Auto tier mapping:**
   - Only after `scripts/probe-openrouter-effort.mjs` measures `off`/`minimal`/`low`/`medium`/`high` on `1017` (and `model-eval.mjs` + Docs/Gauntlet compare `off` vs `low` vs `high`), update `buildLlmPatch` / `autoEffort` so Auto preserves distinct tiers without collapsing every class and `--effort medium` onto `low`.
4. **Escalation verdict & complex-Docs classification:**
   - Keep escalation (and lower its threshold to **2** consecutive failed/no-progress act results) **only** if the S0 probe + eval justify starting `trivial`/`act`/`navigate`/`rapid` at `off`; otherwise delete escalation instead of carrying dead code.
   - Update `Task:` / `AUTHOR` handling for 32-item Docs checklists **only** if the controlled eval shows `low` matches `medium`/`high` on complex Docs.

**Result (2026-11-30): S2 stops here — Auto stays off `off`, escalation deleted.**

Isolated `scripts/model-eval.mjs` on `deepseek/deepseek-v4.1-flash-1017`, explicit `--effort off` vs `--effort low`, same checkout, fresh Edge profile and harness home per batch. Requested baselines: `e2e/baselines/2026-11-30-s2-effort-{off,low}.json` (6 scenarios × 2). Because n=2 per cell left the aggregate inside noise, two interleaved confirmation rounds (`*-confirm-r1.json`, `off-confirm-r2.json`) added `form-submit`/`table-cells`/`drag-reorder` ×3 per arm.

| Independent checker (pass / partial / fail) | `off` | `low` |
|---|---:|---:|
| Requested 6 × 2 (12 runs) | **9 / 1 / 2** | **10 / 1 / 1** |
| + confirmation rounds (valid runs only) | **21 / 4 / 3** of 28 | **18 / 2 / 1** of 21 |
| `form-submit` ("submit exactly once") | 5 / 0 / **3** (8) | 5 / 0 / 0 (5) |
| `drag-reorder` | 6 / **2** / 0 (8) | 5 / 0 / 0 (5) |
| `table-cells` | 5 / 1 / 0 (6) | 3 / 1 / **1** (5) |
| `bounce-form` | 1 / 1 / 0 | 1 / 1 / 0 |
| `click-once`, `find-reveal` | 2 / 0 / 0 each | 2 / 0 / 0 each |

| Agent-owned (requested 6 × 2, sums over 12 runs) | `off` | `low` |
|---|---:|---:|
| `steps` / `toolCalls` | 63 / 51 | 82 / 71 |
| `failedCalls` (dead-step `retries`) | 3 (0) | 4 (0) |
| `outputTokens` | **5,117** | 13,981 |
| `toolMs` | **19.4 s** | 9.6 s |
| Reasoning chars (arm validity) | **0** | 36,453 (0 on `click-once`, `find-reveal`) |

| Serving-owned (requested 6 × 2) | `off` | `low` |
|---|---:|---:|
| `ttftP50Ms` (median / mean of per-run p50) | 1,077 / 1,681 ms | 1,188 / 1,451 ms |
| `decodeTokPerSec` (pooled / median of per-run) | 318 / 304 tok/s | 155 / 217 tok/s |

Decision, per the gate above: `off` does **not** match `low` on reliability, so the simple classes are not mapped to `off` and `shouldEscalate` is not retuned. Mechanism: a form submit whose only effect is text panels reports `NO VISIBLE CHANGE — … Do not repeat the same click`. At `low` the model reads the page (5/5 pass); at `off` it re-clicks or presses Enter (3/8 duplicate submits, one of them answered `DONE` while stating `submit=2`). `off` also needed a 17-step drag recovery and hit the 120 s cap on a 36-step drag where `low` finished in 3–8 steps. The saving is real but small: on passing runs of ≤5 steps `off` emitted 80–400 output tokens against `low`'s 93–515, and nothing where `low` already reasons zero. Honest counter-evidence: `low` abandoned `browser_table` for coordinate clicks on `table-cells` in 3/5 runs (one 120 s timeout, one `DONE` with uncommitted cells) where `off` used the semantic tool in 5/6 — a tool-choice stability problem, not a reason to disable reasoning.

**Landed:** escalation (`escalateEffort`, `shouldEscalate`, `maybeEscalateTurnEffort`), `noProgressByTurn` with its `toolNameByCallId` join, `NON_PROGRESS_RESET_TOOLS`, `toolResultNoProgress`, and the live-agent registry are deleted; a turn's effort is fixed when its prompt is claimed and tool results never change it. Tier mapping, wire levels, and `Task:`/`AUTHOR` classification are unchanged because their gates never opened.

**Voids:** partway through round 2 the OpenRouter key hit its `$50` lifetime limit (`403 openrouter_key_limit`). The `low` round-2 batch (9 runs, all rejected before any model output) was deleted, and the last 2 `off` round-2 runs are excluded (kept in the file with `turn.status: "error"`). The six batches cost about `$0.26`.

**Side findings for later milestones (not addressed in S2):**
- `browser_click` and batch `click` report `NO VISIBLE CHANGE` for submits whose only effect is plain-text panels (`e2e/fixtures/form.html` sets `#result` synchronously), even when the batch action's own `after` condition found `result:`. The verdict follows label/pixel change, not DOM text; both arms paid extra steps for it, and it is the trigger for the `off` duplicate submits (candidate for S4/S5 under [`targeting-and-views.md`](invariants/targeting-and-views.md)).
- `low` can reason itself off the semantic table tool (3/5 `table-cells` runs). Both arms produced one false `DONE`, so step count and pass rate stay paired with independent final-state checks.

**Regression gate:** `npm test` (`openrouter.test.mjs`, `reasoning.test.mjs`, `tools.test.mjs`) + S0 probe & controlled `e2e/baselines/` records.

---

### S3 — High-Transferability Docs Step Killers (Inside 34 Standing Tools)

Split into three independently verified commits:

#### S3a — Anchored Insert on `browser_docs_write` & `browser_docs_table(action:"create")`
- **Files:** `packages/dsh-browser-extension/lib/{validate,index}.js`, `extension/sidepanel/{browser,docs-ops}.js`.
- **Contract:** Optional `after_text` or `before_text` (mutually exclusive) + optional `occurrence` (`"first"|"last"|int`; omitted = unique-only, fail closed on missing/duplicate).
- **Behavior:** Select anchor via `docsSelectParagraph`/`docsSelectOccurrence`, collapse caret to paragraph end (`ArrowRight` + `Enter`, exiting `LI` cleanly when needed) or paragraph start (`ArrowLeft` + `Enter` + `ArrowUp`), run existing write/table-create flow, and export-verify **both** preserved prefix and preserved suffix.
- **Tests:** `extension/test/docs-write.test.mjs`, `docs-table.test.mjs` + signed-in Docs check.

#### S3b — Extend `browser_docs_format` (`strikethrough`, `link`, `superscript`, `subscript`, `align`)
- **Files:** `extension/sidepanel/{docs-structure,docs-format,browser}.js`, `packages/dsh-browser-extension/lib/{validate,index}.js`.
- **Leverage:** `docs-structure.js` and `docs-format.js` **already parse and verify `strike` and `href`** (`RUN_MARKS` at `docs-format.js:17`). Add CSS `vertical-align` (`super`/`sub`) and paragraph `text-align` parsing, wire guarded apply (`Alt+Shift+5`, `Ctrl+.`, `Ctrl+,`, `Ctrl+Shift+L/E/R/J`, `Ctrl+K` → URL → Apply with strict URL validation), and export-verify targets + collateral.
- **Expected impact:** Collapses `select_text → ctrl+k → type → click` (`~16` calls/run) and inline shortcut pairs into batched export-verified calls.

#### S3c — `browser_docs_table` `count` + Table Diagnostics + `{ horizontal_line: true }` in `browser_docs_write`
- **Files:** `packages/dsh-browser-extension/lib/{validate,index}.js`, `extension/sidepanel/{browser,docs-table}.js`.
- **Changes:**
  - Add optional `count` (`1–10`, default `1`) to `insert_rows`, `insert_columns`, `delete_rows`, `delete_columns` (one anchor + `count` menu ops + one export verify).
  - Enrich `DOCS_TABLE_REQUIRED` errors with valid `1..N` index list and table previews (eliminates 5-call repeat streaks).
  - Add `{ horizontal_line: true }` block in `browser_docs_write` (`Insert > Horizontal line`, verified via `<hr>` in Drive HTML export) so rules don't split prose writes.

**Regression gate:** `npm test`, `node scripts/run-e2e-gates.mjs`, live signed-in `edge-docs-table-e2e`, and step/export comparison on 32-item Docs, table-heavy Docs, **and a new unseen compound Docs task**.

---

### S4 — Cross-Site / Non-Docs Step Killers (All Transferable, 0 New Standing Tools)

#### S4a — Multi-Region `browser_screenshot(regions: [...])`
- **Files:** `extension/sidepanel/{browser,capture}.js`, `packages/dsh-browser-extension/lib/{validate,index}.js`.
- **Design:** Optional `regions` array (`1–6` `{x, y, width, height}` rects, mutually exclusive with `region`, disallowed with `to_clipboard: true`). Reuses `captureRegionImage`'s (`browser.js:4590`) single unclipped `Page.captureScreenshot` + pre/post geometry drift guard (`CAPTURE_VIEWPORT_MISMATCH`), cropping all N zoomed ruler loupes locally from the same `bitmap` (0 extra CDP calls, 0 inter-region drift).
- **Expected impact:** Turns `18` sequential region screenshots (e.g., `f0294d57` `s23–s40`) into `3–4` calls.
- **Tests:** `extension/test/capture-executor.test.mjs`, `capture.test.mjs`, `scripts/edge-region-e2e.mjs`.

#### S4b — Virtualized-List `browser_find(scroll:true)` Fix, Async-Enable Wait, Submenus & Batch Examples
- **Audit `f0294d57` (`s95`/`s100`)** against `findScrollScanProbe` (`extension/sidepanel/find.js`) to fix why `browser_find(scroll:true)` missed and forced `25` manual `scroll(down 430)` steps; add regression to `scripts/edge-find-e2e.mjs`.
- **Async-enabled dialog click wait:** Add optional `before: { enabled: true }` (or bounded `wait_enabled_ms` `≤ 3000 ms` inside dialog `browser_batch`) so `[type URL, click INSERT IMAGE]` waits for async validation instead of throwing `DISABLED` (`20/25` `DISABLED` errors since Nov 27).
- **Submenu matching in `extension/sidepanel/role-click.js`:** match accessible visual picker buttons/options inside open `.goog-menu` submenus (collapses `Insert > Table of contents` `6 → 1` and `File > Version history > Name current version` `3 → 1`).
- **Tool-description examples (outside `guidance.js` ceiling):**
  - Concrete 1-line examples in `browser_batch.description` for open-dialog `[type, click]` and Non-Docs `[click, wait_for]`.
  - Brief `"Unsupported on Google Docs"` note in `browser_drag.description` and `browser_find.description` (eliminates `22` blind failures).

**Regression gate:** `npm test`, `node scripts/run-e2e-gates.mjs` (`region`, `find`, `canvas`, `chat`, `work`, `expect`), and real-model rerun on Browser Gauntlet + `model-eval.mjs`.

---

### S5 — Decision Gate: Click Latency & Targeted Compound Flows (Evaluated 2026-11-30)

**Live verification summary across S0–S4 (2026-11-30):**
- **S0 provider backfill + 3×3 interleaved base vs `:nitro` A/B (`e2e/baselines/2026-11-30-s0-ab-{base,nitro}-r{1,2,3}.json`, 12 runs/arm at fixed `medium`):**
  - Backfill across 100 recent turns (`21` providers) confirmed the serving lottery: the fast 32-item Docs records (`304e5ac6` 219 s, `2dc11711` 272 s) landed on **Nebius** (`324–410 tok/s`), while the slow runs landed on **Wafer** (`663 s`) and **Pearl Research** (`1,171 s`), with Cloudflare down at `9.5 tok/s` / `6.3 s` latency.
  - Interleaved A/B (`form-submit`, `drag-reorder`, `table-cells`, `coord-canvas-ui`): **equal pass rate (`9/12` pass, `3` partial, `0` fail)**; `:nitro` cut **median TTFT `-46%` (`1,202 → 649 ms`)**, boosted **median decode `+63%` (`249.7 → 406.5 tok/s`)**, cut **failed calls `-90%` (`10 → 1`)**, and cut **wall/step `-44%` (`3.75 → 2.11 s/step`)**, routing exclusively to 3 fast backends (`Morph` 5×, `Doubleword` 4×, `Nebius` 3× vs base's 11 providers).
  - **Cost trade-off:** `:nitro` cost **`$0.00192/step` (`$0.3300` / 172 steps) vs base `$0.00109/step` (`$0.1177` / 108 steps, `1.76×`)**, driven by `Morph` (`$0.00449/step`, `68%` of `:nitro` spend; `Nebius` `$0.00085/step` and `Doubleword` `$0.00093/step` were cheaper than base). **Decision:** keep base as default and keep `:nitro` supported as an opt-in speed variant.
- **S1 + S3 live signed-in Google Docs acceptance (`e2e/baselines/2026-11-30-unseen-docs-s1-s4{,-r2}.json`):**
  - Direct-executor S3 check passed **6/6** (`29.4 s`, `0` failed, full reload persistence + trash verified) after fixing live Docs' trailing empty `<p></p>` after `<hr>` in `docsWriteExpectedBlocks`.
  - Unseen 15-check compound real-model task (`"Q4 Launch Readiness Brief"` at fixed `medium`, post-reload independent export check, disposable doc trashed): run 1 (`Relace`) finished in `39` steps / `173.9 s` (`13/15` scored; exposed live `<p class="c23 title">` CSS cascade bug in `marksOf` where base `.title` `text-align:left` clobbered `.c23` `text-align:center` — fixed + unit-tested); run 2 (`Pearl Research`, `2,120 ms` TTFT) passed **`15/15` (100%) in `15` steps / `76.6 s` with `0` bridge errors** (`1` validation retry). **`docs.final.check` nudged `0/2` times** (`outcome: "satisfied"`, `full-read` called proactively before answering).
- **S4 real-model check (`e2e/baselines/2026-11-30-s4-real-model-check.json`):** `find-reveal` **2/2 PASS** (`2.6 s` / `2.0 s`, 1 call each, `0` failed); `coord-scaled-map` **1/2 PASS** (`77.8 s`, 21 calls) + `1/2` partial (timeout at 180 s). Live Browser Gauntlet rerun remains unrun.
- **S5 Decision Gate Verdict: STOP & SHIP S0–S4 (do not add S5 compound tools or click-wait hacks yet).**
  1. **Docs Comments & click latency:** On the unseen compound Docs run, the live Comment took **5 calls** with **`0` `DISABLED` errors** and `0.37–0.58 s` click latency (`waitMs` `245–347 ms`, `lateModalWaitMs` `0 ms`); Docs wall time is now dominated by Google Drive's `saveSettleMs` (`2.4–5.1 s`) + `verifyExportMs` (`2.5–2.7 s`), not clicks.
  2. **Remaining optional follow-ups (separate small milestones if needed):** live Browser Gauntlet & docked-panel visual check after reloading the unpacked extension, live 32-item Docs rerun for image-dialog step count, and fixing `browser_click`'s false `NO VISIBLE CHANGE` on text-only submits (surfaced by S2).

---

## 4. Post-Plan Live Rerun and Follow-Up Fixes (2026-12-01)

The two reruns listed above were run by the user in the real sidebar after reloading the extension (00:14–01:35 EST, every run on `:nitro`), and scored afterwards from the sites' own summary screens and document exports rather than from the model's answers. Full numbers and the revised unrun list are in [`STATUS.md`](STATUS.md).

- **Gauntlet:** Easy `1:01` 95% / `0:47` 95% / `0:39` 100%; Medium fresh `3:35` 95% (was `7:40`), same-seed repeats `1:03–1:18` at 100%, never sub-minute. Batching with embedded waits is what made it fast; TTFT is 56% of wall time. `browser_screenshot(regions:[])` was used 0 times in 8 runs while 25 single-region screenshots were taken; `browser_find scroll:true` scans the real 420-row feed in 0.5 s but is scan-only by design and was never combined with `reveal:true`.
- **32-item Docs:** `114` and `110` steps / `312–313 s` (earlier full runs: median `145` steps / `486 s`, fastest `102–120` steps / `219–288 s`), so no demonstrated step or wall-time gain at n=2; live export `31/31` and `30/31` (one missed URL hyperlink behind a DONE). `docs.final.check` nudged 1 of 2 (the model's own read was truncated). TTFT is 40% of wall time; each semantic Docs call pays 5–10 s of Drive save settle and export verification, which is now most of Docs tool time.
- **Three fixes landed from that analysis** (unit-, gate-, and live-verified; contracts in [`invariants/google-docs.md`](invariants/google-docs.md) and [`invariants/companion-and-ui.md`](invariants/companion-and-ui.md); live check `scripts/edge-docs-regions-e2e.mjs`): an occurrence ordinal whose text repeats across the page header/footer and the body now refuses before any selection or mutation (the live header-instead-of-title reformat); `{horizontal_line:true}` after a list verifies `completed` (was a false partial 2 of 2); the turn-start screenshot is labelled as an automatic capture, not an attachment (both Docs runs had spent 5–11 calls hunting for a file that does not exist).
- **Real-sidebar rerun after the fixes (2026-12-01 08:30 EST, user-run):** all three behaved as intended — no attachment hunt, the checklist → rule write verified `completed` 12/12, and the cross-region refusal fired on the model's last call and left the page header plain (export `31/31`). It still took `121` steps / `369 s`, because the "By URL" image dialog cost 9 extra calls: a typed or pasted URL never triggers Docs' preview, only a real `Enter` does.
- **Second batch (2026-12-01):** a blank directly before a page break now verifies `completed` (live 5/5), internal links compare in the form Drive exports, and the click/type/batch descriptions no longer promise that waiting enables a dialog button that only `Enter` enables (the "By URL" image dialog; a `DISABLED` result after a wait now says so). `npm test` 1704/1704, gates 14/14. The live check found that typed internal links are not reliably applied by the Docs link box (open).
- **Open after this:** a real-sidebar rerun of both batches (extension reload + companion restart first) and live exercise of the final-check follow-up; reliable typed internal links; `regions:[]` adoption; `browser_find` `scroll:true` + `reveal:true` on the real feed; batch `after:{text}` matching text already on the page; the Docs export-verification cost.
