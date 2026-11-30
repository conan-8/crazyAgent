# Google Docs Semantic Fidelity Invariants

Detailed contracts for the guarded Google Docs tools, Drive HTML export parsing, menus/dialogs, writing, formatting, Find & Replace, tables, and equation input. See root [`AGENTS.md`](../../AGENTS.md) for cross-cutting rules and [`targeting-and-views.md`](targeting-and-views.md) for shared canvas-editor batching/view/delta rules.

## Guidance delivery & HTML export parsing

- **Once-per-session `<docs_mode>`:** Conditional `<docs_mode>` guidance is delivered once per uncompacted session (`SessionController.docsGuidanceSentSessionId` + provider `docsBlockBySession`, resetting on `/new`, `resumeChat()`, restart, and `compaction/summary`).
- **Tab-scoped exports & caching:**
  - `docsExportUrl` preserves `&tab=t.<id>` on multi-tab Docs so exports stay tab-scoped without cross-tab `DOCS_TABLE_COLLATERAL`.
  - `docs-export.js` keeps a 15 s same-turn fail-closed export cache: `'any'` for baselines reusing verified writes, `'read'` for `browser_docs_read` so reads stay independent after edits; invalidated before every Docs/general mutation and on turn-start `auto_view`.
- **HTML parsing & `browser_docs_read`:**
  - HTML export parsing decodes HTML5 named entities (including `&ndash;`, `&mdash;`, `&middot;`, quotes, math, Greek, and Latin-1, with a browser `<textarea>` fallback) and honors exact `text-decoration` declarations and ancestor underline/strike-through—not `text-decoration-skip-ink` or a child's `none`.
  - Model-facing `browser_docs_read(format:"html")` summarizes inline `data:image/...;base64,...` attribute payloads (`[omitted N chars]`) via an O(N) linear `indexOf` scanner (`stripHtmlImageDataUris`, avoiding regex stack overflow on multi-megabyte embedded photos) while keeping `<img>` tags/attributes and internal `docsExport` callers untouched so embedded images/equations do not truncate the 100k final check.
  - When `#cmnt` anchors appear, `browser_docs_read` notes that Docs omits resolved comments and lists replies as sequential footnotes on the same anchor.

## Checklists, fonts, responsive toolbar, and menus

- **Checklists:** Google may flatten checklists to bullets plus line-through. Checklist writes require live checklist-control evidence at start and completion plus exported checked-state styling; never infer checklist identity from bullets alone.
- **Fonts:**
  - Font additions accept exact `Remove <font>` evidence when row checked state is unavailable, still require final toolbar verification, and close the modal on failure.
  - The font menu scrolls inside itself, so lookup reveals one unique exact row below its fold before falling back to More fonts (never choosing between duplicates or returning a point the hit test cannot see).
  - The Fonts dialog keeps showing its unfiltered list for a moment after the search changes, so a row is clicked only once results are visibly filtered for the query (every row contains it, or `"No fonts found."`) and the row is hit-reachable.
- **Responsive toolbar & overflow:**
  - Responsive formatting uses baseline export only for uniform bold/italic/underline selections after an exact control-not-found, with final export verification; ambiguous states still fail closed.
  - Below ~1300 CSS px (a docked side panel leaves ~1160) Docs moves list buttons into an overflow opened by its More button. Docs marks that button `aria-disabled` although clicking it works, so the toolbar probe refuses only a natively disabled More, and every overflow reveal is followed by refocusing the document (otherwise later keystrokes go to the toolbar).
- **Menus, page setup, and colors:**
  - `docsMenuCommand` waits 1.2 s on `Alt+/` before falling back to `Format → Table ►` when `Alt+/` search times out without finding the command (never when the item is present and disabled).
  - `docsPageProbe` supports live Docs `Menus (Alt+/)` (`role="option"`), `menuControl` (`File`, `Page setup`, `Find and replace`, etc., checking `hitVisible`, scrolling unique below-the-fold menu items into view with `nearest` → `center` toast clearance, stripping trailing shortcut chords/badges, and dismissing an open `File` menu with `Escape` on `docsPageSetupFlow` open timeout within a 6 s wait budget), `Add custom color`, and the GM3 custom-color picker (anchoring on visible `/^\s*(?:Hex\s*)+$/iu`, non-inert `opacity: 0` Hue geometry, `RRR`/`GGG`/`BBB` or `R`/`G`/`B`, and `Save`) alongside the legacy `Hex color`/`OK` dialog.
  - `docsApplyWriteColor` clicks a stabilized preset directly before falling back to custom color.

## Write positioning, style inheritance, and verification

- **Write positioning:** `write-position` polls Drive export briefly while unchanged within a 6.5 s budget (`400ms -> 2000ms` backoff, bounded ≤6 total exports) after `Ctrl+End` + `Enter`, failing closed immediately on any unexpected prefix diff.
- **Style inheritance:**
  - Write verification fills a span's missing font, size, or color from the export's element rules (`p{}`, `li{}`, `h1{}`–`h6{}`), never over an explicit value, and a failure names the first differing run and attribute.
  - Format verification and preserved-prefix checks (`docsWriteVerify`, `docsTableCreateVerification`) compare the same inherited-normalized rendered values for targets and collateral, and parsed runs inherit weight and italics from `h1{}`–`h6{}` (the `marked` outline keeps explicit marks only).
  - A write block's unset attributes take its own named style's look from the export (`.title`/`.subtitle` over `p{}`, `h1{}`–`h6{}`), never Normal text's; applying a style restarts the write's caret color cache at that style's color.
- **Page breaks & save-status settle:**
  - `docsWriteVerify` tolerates at most one Docs-emitted empty Normal `P` right after a non-terminal `page_break` placed on an empty paragraph (`allowTrailingEmptyPara` when `remainingActual > remainingExpected`).
  - `docsVerifyInitialSettle` gates on live Docs `saveStatus` (`Document status: Saved to Drive.`) with graceful 350 ms fallback while widening table create/action verify budgets to 15 s / 12 s, and skips `DOCS_VERIFY_POST_SAVE_SETTLE_MS` when `saveStatus` already reports `saved: true` on the first probe.

## Find, Replace, and document focus

- **Settled Find counters:** Find and Find-and-replace counters are trusted only once settled, and a reading equal to the previous query's counter must outlast Docs' recount before it counts as uniqueness, a replacement baseline, or replacement proof.
- **Replace flow:** `verify-replacement` checks document-tab switches immediately (naming old/new `?tab=`) and failed replacements dismiss the Find & Replace dialog cleanly. `docsReplaceManyFlow` holds a single Replace dialog across edits (`keepDialogOpen:true`) and verifies inside `docsSettledReplaceQuery` instead of reopening `Ctrl+F`/`Ctrl+H` per edit.
- **Document focus & frame cache:** `docsFocusDocument` and `docsWaitDocumentSelection` cache `context.docContentFrameId` per Docs operation and rescan `listFrames` on miss/stale frame. `docsOpenFind` focuses the document editor before sending `Ctrl+F` when Find is closed (with one refocus retry inside a 5 s total budget if Find remains closed) so comment cards and side sheets never swallow `Ctrl+F`.

## Tables

- **Create routes (native grid vs. rich HTML paste):**
  - Visible native table grids create and fill cells without the system clipboard (status is columns × rows). Larger grids retain clipboard-preserving paste and fall back to host OS-clipboard HTML staging (`os-clipboard.js` `stageHtml`, with preserve/restore) when the side panel is unfocused.
  - `browser_docs_table(action:"create")` supports optional `merges` (1–50) and layered `styles` (1–50: row/column selectors, text attributes, `cell_background`) via one-shot rich HTML paste with full export verification (spans, backgrounds including collateral `'none'`, inherited-normalized run formatting).
  - Plain small creates (`<= 11×11`) open the native grid once, skipping the Insert menu completely when `rows > 11 || columns > 11` or custom merges/styles are set, and falling back to HTML paste on pre-mutation grid-open timeouts. Custom/oversized `osStage:true` creates return `osTableStageNeeded` before calling `docsExport`.
  - When pasting custom layouts or falling past the native grid, `docsTableCreateFlow` tries in-page `ClipboardEvent('paste')` (`docsPageProbe('pasteHtml')` + `docsTableCreateInPagePaste`, traversing `listFrames` / same-origin iframes) before clipboard preserve or host OS staging.
  - `escapeTableCellHtml` (`docs-table.js`, `validate.js`) encodes leading/trailing and consecutive spaces with `&nbsp;`; `docsSelectionMatches` normalizes NBSP (`\u00a0`) to ASCII space alongside internal single soft line-wraps so multi-space wrapped table cells pass selection proof without false `DOCS_SELECTION_NOT_RESTORED`.
- **Anchors, batching, and Tab-stepping:**
  - `docsTableSelectAnchor` sends `Ctrl+Home` on `?tab=` Docs and tests up to 6 distinct-text candidates inside one open Find bar (skipping cross-tab colliding match totals without pressing `Enter`, with one 250 ms `holdPrevious` retry on the final candidate for stale Find counters). Equal-`matchCount` anchors in `sortAnchorCandidates` are ordered by `(occurrence - 1) + tieScore` then `occurrence`.
  - Table `write`, `format`, `cell_background`, and structural ops batch mutations and verify with one final export: sharing 1 baseline export into `docsFormatManyFlow`; `Tab`-stepping sequential `write` edits with `docsTableCellOrder` + `docsWaitDocumentSelection` proof and `Ctrl+F` fallback (guarded by `!docsTableHasVerticalMerge`); raising expanded table `format`/`cell_background` targets to 200 via `DOCS_TABLE_MAX_EXPANDED_FORMATS` while keeping `validateDocsFormatEdits`'s 50 default; `Tab`-stepping cell formatting with `docsWaitDocumentSelection` proof + `Ctrl+F` fallback; waiting for `colorMenu` to close after preset swatch clicks and proving non-empty `Tab`-stepped `cell_background` targets via `docsWaitDocumentSelection` with `docsTableSelectPlan` fallback; keeping Table Options open across groups with `finally` cleanup; and `Tab`-stepping shading across empty cells in non-vertically-merged tables.
- **Validation, compaction, and hints:**
  - `browser_docs_table` uses closed per-action schemas and gives explicit per-action argument hints (`rows`/`columns`/`row`/`column`) plus an inline one-shot `create` (`values`+`merges`+`styles`) example. Every mutation of an existing table requires an explicit one-based `table` index returned by `read` or `create`; only `read` and `create` may omit it, and no mutation silently defaults to the first table.
  - `browser_docs_write` and `browser_docs_table` report all argument errors at once (capped at 12) with an explicit `Example:`, safely ignore redundant top-level `row`/`column` on `write`/`format` with a `note:` when every `edits[]` entry specifies its own, allow mixing `cell_background` and text attributes in `browser_docs_table(action:"format")` (split fail-closed in `docsTableFormatFlow`), append a single-edit batch hint on the 3rd+ consecutive single-edit table call, and emit `docs.stageTimings`.
  - `docsTableContent` omits `docs.results=` on completed/already-applied mutations and collapses unchanged full `TABLE N:` cell text grids on completed/already-applied `format` calls. On partial/failed mutations it omits verified entries but retains failed, partial, and unattempted entries with their table/row/column/paragraph addresses so scoped recovery has explicit targets.
  - Table failures track actual mutation dispatch (`docsDispatchInput`/`docsDispatchProbe`): zero dispatches reports `mutationPossible:false` and `no document mutation was sent`; any dispatched mutation or ambiguous paste response reports that state may be partial and forbids blindly retrying the whole operation.

## Equation-toolbar canvas typing exception

- Unlabelled Google Docs canvas typing normally sends single-call `Input.insertText`, with one narrow exception: immediately before dispatch, `equationToolbarActivePage` must confirm focus on Docs' text-input iframe and all five unique, visible, explicitly enabled equation controls (Greek letters, Miscellaneous operations, Relations, Math operations, Arrows). Confirmed equation input sends one trusted key-event pair per character (`planEquationKeys`: Shift for shifted symbols such as `^`, Enter/Tab for line breaks/tabs, other characters carry their text; ≤500 characters; `EQUATION_TYPE_TOO_LONG`/`EQUATION_TYPE_UNSUPPORTED_CHAR` before any input).
- It reports `equationKeys:true`, stays `UNVERIFIED`, and disabled/mixed/missing/unknown controls, other-field focus, or probe failure keeps one `Input.insertText` without the equation length limit. The toolbar selectors and per-key equation behavior are not yet verified against live Docs.
