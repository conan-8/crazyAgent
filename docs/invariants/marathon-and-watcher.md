# Marathon Mode, Plans, and Proactive Watcher Invariants

Detailed contracts for the tool roster, Marathon mode switch, plan carry-over and friction rules, deterministic watch ledger, stateless model judge, and bounded advisory steering. See root [`AGENTS.md`](../../AGENTS.md) for cross-cutting rules and [`docs/STATUS.md`](../STATUS.md) for verification numbers and milestone history.

## Tools & Marathon switch

- **Tool roster:** 27 standing model-facing tools (25 general + `agent_request_help` + `browser_plan`), plus 8 session-pinned conditional guarded Docs tools armed only by Chrome-authenticated Docs URLs (35 available while armed).
  - `browser_plan` is standing so the normal (non-marathon) agent uses it for long/complex multi-step tasks (3+ distinct steps, multi-page/multi-section work, or compound edits) while skipping it on trivial or short turns. Unused normal turns stay silent (no reminders, nudges, logs, or `planOutcome`); normal turns that call `browser_plan` get live checklist activities, stale-plan reminders, completion nudges (suppressed when `awaitingUser` is set after `agent_request_help` or `agent_request_confirmation`), mid-turn rerun seeding, and `planOutcome`/`planRevision` without cross-turn carry-over.
  - `/marathon` (unlisted legacy alias `/plan`) adds sticky mandatory `<marathon_mode>` planning for every turn while the companion-owned marathon switch is on, cross-turn carry-over, `ended-incomplete` alerts, and 60s sustained deterministic steering.
  - Opt-in `confirmIrreversible` adds `agent_request_confirmation` for its turns only. Both conditional modes coexist with standing tools.
  - A legacy one-shot `planMode:true` message still works: it turns the shared switch on with the sender's origin, then arms the turn.
- **Parallel safety:** Mutations run exclusively in model order; only `browser_tabs`, `browser_places`, `browser_read_text`, `browser_docs_read`, and `browser_downloads` are parallel-safe.
- **Single source of truth for Marathon state:** The marathon switch is one companion-owned state (`companion/marathon.mjs`), changed only through `SessionController.setMarathon`, and published as `marathon.state`. Clients render it and never assume or optimistically flip it. It resets to off on `/new`, a real chat switch, and companion restart (fail-safe).

## Plan carry-over, refills, and blocked reasons

- **Carry-over & continuation context:**
  - A turn that ends with open plan items carries the list into the next turn (`seedPlanState`, fail-closed `plan.seed.rejected` fallback). Accepted plan seeds emit one seeded plan activity at turn start; an internal carry chain (≤3 ancestor prompts, clipped to 500 chars, never published or agent-prompted) feeds `carriedFrom` + `plan.seededRevision`.
  - Completion nudges and stale reminders refill per accepted revision (2 per stretch) under a 12-per-turn lifetime cap.
  - A seeded-but-untouched turn (no `browser_plan` call, zero tool results) answers `not-assessed` without nudges.
- **Blocked item `reason` and rewrite rules:**
  - `browser_plan` items accept an optional single-line `reason` (≤240 chars) allowed **only on `blocked` items** (any other status → `PLAN_REASON_STATUS`).
  - An open item moving to `blocked` may change its content **without** `acknowledge_open_removal` when the new content **starts with** the old (the `" — blocked: …"` suffix); anything else is still a rewrite needing ack.
  - `PLAN_IN_PROGRESS_REQUIRED` remains enforced and its message adds `"mark them blocked too, or ask the user with user_input_needed: true"`.
  - Every carry-chain validator (`plan.js` `normalizeItems`/`seedPlanState`, `prompt.mjs` `normalizePlanSeed`, `marathon.mjs` `normalizeMarathonPlan`, the hub, `plan-panel.js`, and the Android reducer) must accept and preserve `reason` so a carried seed with a reason is never silently rejected. Panel and phone display `reason` under a blocked item.

## Proactive watcher ledger & signals

- **Ledger (`companion/watch-ledger.mjs`, pure):** Records every turn — normal or marathon.
- **Progress accounting:** Tools are classed as `observe`, `control` (`browser_plan`/`agent_request_help`/`agent_request_confirmation`), or `act`. Valid durable `browserEvidence` supplies action failures, measured change/no-effect and codes; unknown/malformed evidence cannot count as effectful progress. Refusals stay failures, and mixed batches use measured aggregate/step facts rather than matching one `NO VISIBLE CHANGE` line. Only genuinely absent evidence uses the legacy prose convention. Recovery requires ≥2 effectful act results AND alert signals absent for 2 consecutive ticks, OR a higher plan completed count.
- **Deterministic signal table (`assess()`, pure):**
  - Hard signals: `SILENT_STALL` (suspect 90 s / hard 180 s), `TOOL_HANG` (suspect 90 s / hard 180 s), `EXECUTOR_DOWN` (30 s / 120 s).
  - Non-hard signals: `FAIL_STREAK`, `REPEAT_LOOP` (exempting moving scrolls, changed stepper/zoom clicks, and paired immediate observations up to a 6-of-8 cap), `SAME_ERROR`, `OBSERVE_ONLY`, `NO_EFFECT`, `PLAN_STALLED` (25 results or 180 s), page-scoped `REVISIT_HINT` (mutation-revisit branch requires same page + same control + same outcome, threshold 2; unknown page excluded), `SUBGOAL_DWELL` (≥150 s + ≥5 calls + active friction on the same page/subgoal, resetting on URL changes, tab-title switches, higher plan completion, or first-time unseen SPA control screens), `UNDO_THRASH` (≥2 real Ctrl/Cmd+Z calls plus varying edits in the last 18 non-control calls), and `SCREENSHOT_CHURN` (≥6 screenshots interleaved with actions in that window, suppressed when `OBSERVE_ONLY` owns the stretch).
  - The judge digest carries bare `mutationRevisits` + compact `subgoalDwell` and a sanitized top-4 `recentToolCounts` summary (`tool ×N`) over the same 18-call window. The new thrash/churn signals are soft-only and their deterministic advisories include the bounded counts without changing verification, outcomes, hard-signal precedence, or the 300-character steer cap.
  - **Nested batch undo coverage (repaired 2026-12-10):** `UNDO_THRASH` normalizes nested `press_key` operations inside `browser_batch`, counts each undo, and tracks edit fingerprints/interspersion alongside top-level `browser_press_key`. The live batched undo gap is repaired in code; full 60-second advisory acceptance is still unrun.
- **Tick loop & lifecycle (`companion/watcher.mjs`):**
  - Ticks every 20 s on **every running turn** (normal and marathon; `ended-incomplete` stays marathon-only) and alerts on hard signals without the model.
  - Explicit `chat.watch {state:'closed'}` closes open alerts at turn end and closes `ended-incomplete` before the next turn start; `/new` and real chat switches clear notices (turning marathon off clears only `ended-incomplete`).
  - One open notice; kind-change or 15-min re-alert; ≤3 alerts and ≤3 pushes per turn; `"It's fine"` snoozes that alert kind (and auto-steer) for 15 min.
  - Per-turn `watch {checks, alerts, usage}` is additive on `chat.done`/`chat.stopped`. Timers are injected for tests and `.unref()`'d in production.

## Model judge (`companion/watch-judge.mjs`)

- **Stateless & isolated:** ONE stateless tool-less chat-completions call per check through injected getters over the companion's existing key/baseUrl/model (key only in `Authorization` header, never logged).
- **Routing pin & budget:**
  - `provider:{order:['morph'],allow_fallbacks:false,require_parameters:true}` + `seed:42` is sent only for `deepseek/deepseek-v4.1-flash-1017` on `openrouter.ai` (`judgeRoutingPinned`); other models/URLs send the unpinned request.
  - Judge effort stays **low** and `max_tokens` is **1200**.
- **Cadence & smart suspect gating:**
  - First call 2 min, routine 3 min ±15% jitter, calm 5 min after 2× `progressing`, alert 2 min otherwise.
  - `suspect` brings a call forward (≥90 s floor) only on the first check, after a non-`progressing` verdict, or when a new suspect signal kind appears.
  - Per-turn budget: 40 calls / 150k input tokens (budget notice held while an alert is open). 429/timeout doubles the next interval once.
  - Two-strike rule: `stuck`/`blocked` confidence ≥0.6 with deterministic corroboration or prior non-`progressing` verdict.

## Bounded advisory steering (`watchAutoSteer`)

- **Hard capability boundary:** The watcher has zero browser tools and NEVER clicks, navigates, stops, captures, changes `ok`/`label`/`plan`/`docsVerification`, or bypasses `confirmIrreversible`/`confirmGuard`.
- **Delivery path:** When `watchAutoSteer` is enabled (companion setting, default `true`, toggleable in Settings), the companion sends `watch.steer` over the `tools` socket and `packages/dsh-browser-extension/lib/watch-steer.js` delivers a sanitized `<watcher_advisory>` notice via **`agent.inject()`** (`target: "next-step"`, `wakeup: false`, `source.kind: 'agent-notice'`) strictly when `turnId` matches the active turn and `agent.status === 'running'`.
- **Trigger policies:**
  - **Normal turns:** Corroborated non-hard `stuck`/`blocked` verdict (confidence ≥0.65, not snoozed); max **2 steers/turn**, **3-min cooldown**.
  - **Marathon turns:** Require **60 s of continuous non-hard deterministic stall signals**, then may steer again every **60 s** while those signals persist, capped at **40 steers/turn**. This deterministic path needs no judge call or second verdict, and a judge `progressing`/`unknown`/error result cannot veto it; real signal recovery or higher plan completion resets it. At least one signal must show **friction or no progress** (`FAIL_STREAK`, `SAME_ERROR`, `REPEAT_LOOP`, `NO_EFFECT`, `OBSERVE_ONLY`, `UNDO_THRASH`, `SCREENSHOT_CHURN`, `SUBGOAL_DWELL`, or the mutation-revisit branch of `REVISIT_HINT`): plan cadence alone (`PLAN_STALLED`, or the plan-flat `REVISIT_HINT` branch) is not a stall and cannot drive a deterministic `stuck` steer or alert. A corroborated judge-only `stuck`/`blocked` path remains available when no deterministic signal is present.
  - Auto-steer **never** fires on hard stalls.
- **Sanitization & UI transparency:**
  - `sanitizeWatchSteer` strips control chars, rejects URLs and prompt-override phrases, and forces `login`/`captcha`/`permission` blockers to advise `agent_request_help`.
  - Every steer is surfaced transparently on `chat.watch`/`remote.watch` (`steer: {id, text}`) in the slim pinned sidebar Watch Card (`#watch-card`), quiet 1-line turn-root `.watch-row` entries (outside collapsible `.step-body`), `chat.hello.watch.open` reconnect sync, and phone Watch Card.
  - UI-only `watch.status` (`bridge.sendToUi` + `chat.hello.watchStatus`, never altering `watchProjection()` or `RemoteHub`/Android fixtures) feeds live pre-alert 60 s waiting (`Observing · Waiting Xs to nudge`), cooldown (`HH:MM · next Xs`), and manual (`HH:MM · needs you`) timings into `#watch-card`, with a `×N` count pill and hover/click-pinned expansion for the full nudge prompt, signals, and chronological turn history. `plan-panel.js` starts collapsed to the active step with SVG/spinner status icons and a flush 2 px progress edge.

## Trust, verification, and cost invariants

- **Diagnostic, not verification:** "Progressing" does not mean the work is correct; "stuck" does not mean it failed. The judge checks process smoothness/headway only, never factual correctness; acceptance still uses independent checkers.
- **Hard stalls are model-independent:** Silence, a hung tool, and a lost executor alert deterministically, including when the judge is unavailable, over budget, or returns `unknown`. The judge can never veto a hard signal.
- **Untrusted input:** Digest content (tool results, page text, plan) can never widen what the watcher does beyond bounded text-only `<watcher_advisory>` injection: judge has no tools, output is schema-validated (`validateVerdict` → `unknown` on core deviation), reasons and steer notes render as plain text, and `confirmGuard`/user goals are never overridden.
- **Separate cost reporting:** Per-turn `watch.usage` counts judge tokens, and judge calls plus input/output/reasoning/cacheRead tokens are logged apart (`watch.judge.*`), never merged into `LifetimeUsageStore`.
