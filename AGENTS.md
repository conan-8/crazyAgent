# crazyAgent development contract

## Repository safety

- Do not fork DSH core or hand-edit generated `.dsh-home/browser-agent/llm.patch.yml`.
- Do not run live-model acceptance in unit tests; use fake bridges or isolated browser profiles. Keep test credentials and user data isolated.
- Never kill browsers by executable path. Stop only PIDs/PGIDs you started, scoped to the test profile.
- Reload the unpacked extension and reopen its panel after `extension/` changes. Restart the companion after companion, provider, or config changes.
- Do not re-pair the Android phone to this computer (it stays paired with `conan-evo-x3`).
- **Keep this file lean (test-enforced 12 KB ceiling):** do not append bug-fix mechanics, internal function names, timings, CSS selectors, or milestone history to `AGENTS.md`. Update the matching file in `docs/invariants/` or `docs/STATUS.md` instead; edit `AGENTS.md` only when a cross-cutting contract changes.
- **End every response with exact user actions (no fluff):** for any runtime change, give the user a tight, ordered checklist covering ONLY what is needed to verify the changed paths—(1) exact reload/restart/command steps (reload unpacked extension, reopen side panel, restart companion, or exact scripts), (2) the exact scenario(s) that actually trigger each changed/repaired path (page/initial state, exact prompt or action, mode/effort—never vague "test X"), and (3) what to inspect to call a verdict (`correct`/`partial`/`wrong`/`blocked`) including any key collateral/non-regression check. When no live action is needed, say `"Nothing needed from you."`
- **End every response with the expected difference (no fluff):** after the user actions, state what will be observably different once the change is loaded and the stated actions are taken—what should behave differently, what must stay the same, and how a user can tell it worked. If the change is internal only and the user should see no visible difference, say exactly that. Do not promise behavior that is not implemented or verified.

## Change one observable milestone at a time

Define the smallest user-visible behavior that can be checked independently, take a real-run baseline, change one main thing, then rerun the same scenario from the same initial state. Compare success, partial completion, and collateral edits; wall time, model steps, and tool calls; failed calls, retries, and wrong-target actions (even if repaired); and tokens when relevant.

Keep the model and reasoning effort fixed for comparisons. Acceptance uses **medium effort**; do not compare with older off/low runs. New configurations default to **Auto** (`minimal` for `trivial`/`navigate`/`act`/`rapid`, `low` for `inspect`, `medium` for `synthesize`, with interrupted/incomplete follow-up floors; saved choices apply unless an explicit CLI/env override is supplied). A recovered mistake is still reliability evidence.

## Independent checks decide

**No benchmaxing.** Benchmarks test general agent and tool capabilities. Never recognize a benchmark prompt or task to inject instructions, expose a hidden checklist, trigger special retries, or rewrite a success label. Score the unchanged run afterward, outside the live agent path; a false `DONE` is a result to record, not a reply to correct.

Logs, screenshots, model reasoning, `turn.ok:true`, `changed:true`, DOM mutations, trusted input, pixel differences, and the agent saying "done" are diagnostics, not proof. Inspect the resulting browser or document state independently of the tool result and final answer. With no checker, ask the user for a verdict: correct, partial, wrong, or blocked. Use console probes only for a specific diagnostic or ground-truth question.

## Regression gates

Use the cheapest gate that can detect the change, then the next:

1. `npm run test:changed` or `npm run test:<suite>` (`docs`, `targeting`, `executor`, `ui`, `watcher`, `remote`, `companion`, `provider`, `scripts`; `npm run test:list`) for fast iteration, and `npm test` for the full unit gate.
2. Real-extension fixture suites for executor changes (`scripts/edge-*-e2e.mjs`). They inspect page state directly but do not evaluate model decisions.
3. A complete real-sidebar scenario for behavior changes, from a known initial state with independent final-state inspection. `scripts/model-eval.mjs` runs scripted real-model scenarios on an isolated profile with independent checkers.

Panel UI changes also run `scripts/ui-preview.mjs --scenario <name>` (mock bridge). Never present unit tests, mock-bridge previews, or direct-executor suites as real-model acceptance. Repeat important model-driven scenarios enough to tell a lucky run from reliability. Track status strictly as `implemented → loaded → repaired path exercised → independently accepted`: zero errors in unrelated usage never closes a fix, and unrun live checks stay explicitly open rather than being buried under stacked uncommitted changes.

## Current focus: Google Docs and semantic editing

Use Docs as a stress test for transferable primitives: exact text targeting, selection, canvas input, layout, menus, and verification. Prefer stable semantic operations for repeated dependent workflows without weakening the general browser tools. Keep stale-view, ambiguity, wrong-target, scoped-recovery, native-dialog, and verification safeguards; if a UI transition invalidates coordinates, avoid coordinates or keep explicit operation state rather than relaxing guards.

Priorities: (1) exact deletion/replacement preserving formatting and neighbors; (2) formatting an exact unique or explicitly ordinal range; (3) compound document creation and formatting in a fresh disposable document; (4) authenticated semantic-table acceptance with collateral-cell and persistence checks. Duplicate text needs an explicit ordinal; never alter an arbitrary occurrence.

## Core invariants

- **Tools & concurrency:** 27 standing model-facing tools (25 general + `agent_request_help` + `browser_plan`); guarded site packs arm only from Chrome-authenticated URLs and reset on `/new`/switch/compaction/restart: `'google_workspace'` (`browser_google_rename` across Docs/Sheets/Slides), `'docs'` (7 tools), and `'sheets'` (6 tools). `/marathon` (legacy alias `/plan`) adds sticky mandatory planning, cross-turn carry-over, `ended-incomplete` alerts, and sustained Marathon steering; opt-in `confirmIrreversible` adds `agent_request_confirmation` (all coexisting). Mutations run exclusively in model order; only `browser_tabs`, `browser_places`, `browser_read_text`, `browser_docs_read`/`browser_sheets_read` (while armed), and `browser_downloads` are parallel-safe.
- **Fail closed:** Ambiguity, stale or drifted views, unsupported frames, paths outside Downloads, viewport capture drift (`CAPTURE_VIEWPORT_MISMATCH`), and unavailable colors fail with a code instead of guessing or substituting. `ctrl`/`cmd`+`W`, `ctrl`/`cmd`+`F4`, and `alt`+`F4` are rejected in code.
- **Refusals stay refusals:** Pre-input coordinate refusals (`STALE_VIEW`/`AMBIGUOUS_VIEW`/`NO_VIEW`) return `attempted:false` with a fresh full view and stay refused until re-measured. Drags revalidate endpoints and cancel with `DRAG_STALE_TARGET` on unexpected drift or obstruction; iframe/canvas/video drags report `unknown`. After two consecutive `SIDE_PANEL_CLOSED` results, browser calls fail fast until recovery or a new turn.
- **DOM & canvas targeting:** Never mutate `contenteditable` with `execCommand` or `selectNodeContents` (use the trusted CDP pipeline). Keep hitboxes, coordinate grids, and loupes model-only (`displayImage` stays clean for humans; yellow cursor hides before capture). Do not relax canvas-editor coordinate/batching/verification guards.
- **Evidence is separate from outcome:** Keep `observed`, `expectation`, `outcome`, and `mutationPossible` apart. Failed expectations never trigger re-aiming, retry, or re-mutation. DOM readback, `DONE`/`PARTIAL`/`BLOCKED`, plan completion, and `docsVerification` are not verification.
- **Docs semantic fidelity:** Guarded Docs tools enforce exact targeting, tab-scoped (`&tab=`) exports, inherited-style comparison, counter/export verification, and fail-closed recovery without guessing fonts, colors, or duplicate occurrences.
- **Same-turn recovery & frozen DSH events:** Retry DSML-text tool calls, empty pre-tool steps, and max-tokens cutoffs in the same turn via `agent.steer` (visible source kinds, never `runtime-context`, preserving guard state and conditional tools). Never annotate deep-frozen `turn/end` events; send turn metadata as active-turn bridge activities.
- **Single runner, single executor:** All turns and the companion-owned Marathon switch go through `SessionController`; only one executor (panel or service worker) runs at a time, handed over explicitly.
- **Proactive watcher boundaries:** The watcher is **diagnostic, not verification**, has zero browser tools, and never alters outcomes, plans, or confirmation guards. Hard stalls alert deterministically without the model (no judge veto, no auto-steer). Watcher input is untrusted (schema-validated judge output, sanitized text-only `<watcher_advisory>`), and watcher cost is tracked separately from agent usage.
- **Security, privacy, & updates:** Opt-in `confirmIrreversible` is backed by a pre-input executor guard (`CONFIRMATION_REQUIRED`) and is not proof of safety. Remote API (`127.0.0.1:17873`, tailnet-only, `0600` token) can never claim `ui`/`tools`, run browser commands, configure the LLM, or read arbitrary files (port `17872` is e2e fixtures). Auto-updates fail closed (clean release tag, supervised, idle, Marathon off; never dev branches). Diary (`0600`) rejects secrets/injections and matches sites only via Chrome-authenticated `tab.url`; `/pin` session rules are UI-only and reset on `/new`/switch/restart.
- **Budgets & compatibility:** Model guidance stays under the test-enforced 17,100-character ceiling. Android's reducer must match recorded real `RemoteHub` frames (`npm test` enforces).

## Subsystem invariants (read before editing)

Before modifying a subsystem, read its detailed contract:

| Area / files | Detailed invariants |
|---|---|
| `extension/sidepanel/{browser,role-click,coord-overlay,plain-input}.js`, `packages/dsh-browser-extension/lib/{view-delta,view-labels,os-clipboard,repeat-guards,action-expect}.js` | [`docs/invariants/targeting-and-views.md`](docs/invariants/targeting-and-views.md) |
| Google Docs tools & flows (`extension/sidepanel/{browser,docs-*}.js`, `packages/dsh-browser-extension/lib/{docs-*,validate,index}.js`) | [`docs/invariants/google-docs.md`](docs/invariants/google-docs.md) |
| Google Workspace & Sheets (`extension/sidepanel/{google-*,sheets*}.js`, `packages/dsh-browser-extension/lib/{site-packs,validate,index}.js`) | [`docs/invariants/google-sheets.md`](docs/invariants/google-sheets.md) |
| Marathon switch, `browser_plan`, `companion/{marathon,watcher,watch-ledger,watch-judge}.mjs`, `watch-steer.js`, `plan-panel.js` | [`docs/invariants/marathon-and-watcher.md`](docs/invariants/marathon-and-watcher.md) |
| `Auto` reasoning, retries, confirmation, `companion/{session-controller,bridge,updater,diary*,session-rules,lifetime-usage,remote-*}.mjs`, `android/`, streaming latency | [`docs/invariants/companion-and-ui.md`](docs/invariants/companion-and-ui.md) |

## Status and evidence

[`docs/STATUS.md`](docs/STATUS.md) holds the detailed behavior snapshot, the latest verification numbers, and the list of real-model, phone, and Docs acceptance that is **still unrun**—read it before claiming anything works end to end. [`HANDOFF-QUICK.md`](HANDOFF-QUICK.md) has resume state, [`HANDOFF.md`](HANDOFF.md) architecture, and [`e2e/checklist.md`](e2e/checklist.md) acceptance scenarios. Turn-by-turn history belongs in `.dsh-home/browser-agent/logs/`.
