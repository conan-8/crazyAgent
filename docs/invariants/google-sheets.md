# Google Workspace & Google Sheets Invariants

Detailed contracts for the shared Google Workspace site pack (`google_workspace`: `browser_google_rename`), shared Drive export engine (`extension/sidepanel/google-export.js`), and the lazy Google Sheets pack (`sheets`: 6 tools — `browser_sheets_read`, `browser_sheets_edit_cell`, `browser_sheets_write_range`, `browser_sheets_format`, `browser_sheets_structure`, `browser_sheets_find_replace`). See [`AGENTS.md`](../../AGENTS.md) for cross-cutting rules and [`google-docs.md`](google-docs.md) for Google Docs–specific invariants.

## Shared Google Workspace layer (`google_workspace`)

- **Multi-pack arming (`packages/dsh-browser-extension/lib/site-packs.js`):**
  - `sitePacksForUrl` arms `['google_workspace', 'docs']` on Google Docs (`/document/(?:u/\d+/)?d/`), `['google_workspace', 'sheets']` on Google Sheets (`/spreadsheets/(?:u/\d+/)?d/`), and `['google_workspace', 'slides']` on Google Slides (`/presentation/(?:u/\d+/)?d/`).
  - Ordinary turns remain **27 standing tools**; Docs turns arm **35** (`27 + 1 shared + 7 Docs`), Sheets turns arm **34** (`27 + 1 shared + 6 Sheets`), Slides turns arm **28** (`27 + 1 shared`), and dual Docs+Sheets sessions arm **41** (`27 + 1 + 7 + 6`, deduplicated).
  - Packs arm only from Chrome-authenticated `tab.url`, `auto_view` tab flags (`docsDocumentTabOpen`, `sheetsSpreadsheetTabOpen`, `slidesPresentationTabOpen`), or `tabs.list` URLs, never page text. Each pack pins per session and resets/re-arms on `/new`, session switch, compaction, and companion restart.
- **Once-per-session conditional guidance:** `<google_workspace_mode>` and `<sheets_mode>` (`packages/dsh-browser-extension/lib/guidance.js`) ride the turn's first prompt only when matching Google Workspace URLs are active at turn start, or deliver once per uncompacted session on the first tool call/error of each pack if missing (`SHEETS_MODE_GUIDANCE <= 2,500` chars; `CORE_GUIDANCE + GOOGLE_WORKSPACE_GUIDANCE + DOCS_MODE_GUIDANCE <= 17,100` chars).
- **`browser_google_rename` (`extension/sidepanel/google-workspace.js`):**
  - Replaces `browser_docs_rename` across Google Docs, Google Sheets, and Google Slides (`op: 'google'`, `action: 'rename'`).
  - Focuses the shared `Rename` textbox, proves `focused === true` before selecting all and typing, presses `Enter`, verifies `document.title` matches `${title}` or `${title} - Google Docs|Google Sheets|Google Slides`, invalidates Docs/Sheets export caches, and returns text-only `view: "none"` (`GOOGLE_RENAME_VERIFIED`).
  - On Google Docs turns, verified `browser_google_rename` satisfies `docsFinalCheck`; Sheets and Slides renames never trigger Docs final checks.
- **Shared Drive export engine (`extension/sidepanel/google-export.js`):**
  - Serializes requests per target URL, enforces ≥250 ms pacing, honors `429`/`503` `Retry-After` backoff (≤4 retries, 15 s cap), maintains a 15 s fail-closed `'read'`/`'verify'` cache, and supports both text (`html`/`txt`/`md`/`csv`) and binary (`xlsx`) responses.

## Google Sheets site pack (`sheets` — 6 tools)

- **Shared preflight & fail-closed guards (`extension/sidepanel/sheets.js`):**
  - Per-tab lock serialization and Chrome tab URL/GID checks (`SHEETS_URL_UNSUPPORTED`, `SHEETS_STALE_TAB`, `COMMAND_ABORTED`, `SHEETS_DEADLINE`).
  - Mutating tools refuse view-only/comment-only sheets (`SHEETS_READ_ONLY`), open modal dialogs (`SHEETS_DIALOG_OPEN`, excluding side panels like `[role="complementary"]`), hidden Name Box or Formula Bar (`SHEETS_FORMULA_BAR_HIDDEN`), pre-existing active cell editors (`SHEETS_EDITOR_ACTIVE`), missing/ambiguous sheet tabs (`SHEETS_TAB_NOT_FOUND`, `SHEETS_TAB_AMBIGUOUS`), out-of-bounds A1 targets (`SHEETS_CELL_OUT_OF_BOUNDS`), interior cells of merged ranges (`SHEETS_MERGED_CELL_INTERIOR`), and pre-mutation `401`/`403` export permission failures (`SHEETS_EXPORT_PERMISSION`) with `mutationPossible: false`.
  - Shared `commitCellValue` and `settleAndVerifyExport` (`googleVerifyInitialSettle` with 600 ms early-export optimization + bounded retry window `10s`/6 exports); completed/already-applied/not-found export-verified results (and `switch_sheet` verified via `sheet-tab`) return `view: "none"`. Post-mutation failures/partials attach a fresh screenshot.

- **M1 `browser_sheets_edit_cell` (`extension/sidepanel/sheets.js`):**
  - Closed schema `{ cell, value, sheet? }` (`!`-prefixed names and `:` ranges rejected before dispatch).
  - Clearing (`value: ""`) proves grid mode + Name Box selection, then sends `Delete` (never `Ctrl+A`). Non-empty edits focus Formula Bar (`#t-formula-bar-input .cell-input`), re-prove focus before `Ctrl/Cmd+A` + `Backspace`, handle `Alt+Enter` newlines, read back Formula Bar before `Enter` (`SHEETS_INPUT_MISMATCH` presses `Escape`), classify post-commit protected-cell (`shouldn't be changed accidentally`) and validation dialogs, and verify committed value/formula (`<f>`) plus dependent formula recalculations (`recalculated[]`) vs non-formula diffs (`SHEETS_COLLATERAL_CHANGE`).

- **M2 `browser_sheets_read` + `sheetsFinalCheck` (`extension/sidepanel/sheets.js`, `packages/dsh-browser-extension/lib/index.js`):**
  - Parallel-safe (`isConcurrencySafe() === true`) read-only observation tool (`OBSERVATION_TOOLS`, `watch-ledger` `READ_ONLY_TOOLS`) that reads tab list, active tab/selection, read-only flag, `merges`, `frozen` split counts, `usedRange`, and paginated slice (`sheet`, `range`, `include: "values"|"formulas"|"both"`, `max_rows` 1..500, `max_cols` 1..52, `row_offset`, `col_offset`) from authenticated CSV/XLSX exports with zero debugger attach or browser tab focus changes.
  - `sheetsFinalCheck` mirrors `docsFinalCheck` via shared `createAppFinalCheck`: generic UI/key/menu mutations on Chrome-authenticated `sheetsSpreadsheetTabOpen` URLs dirty the turn and steer one `agent-notice` asking for `browser_sheets_read(include:"both")`. Semantic export-verified Sheets tools, `verifiedBy: 'sheet-tab'` switches, Sheets `browser_google_rename`, and full `offset:0 && truncated:false` reads satisfy the check cleanly.

- **M3 `browser_sheets_write_range` (`extension/sidepanel/sheets-write.js`, `packages/dsh-browser-extension/lib/os-clipboard.js`):**
  - Accepts mutually exclusive `{ start_cell, values }` (1..200 rows × 1..50 cols ≤ 2000 cells) or `{ edits: [{ cell, value }] }` (1..200 cells).
  - Pre-checks baseline XLSX `<mergeCells>` (`SHEETS_MERGED_CELL_INTERIOR`, `mutationPossible: false`) and short-circuits `already_applied`.
  - When `values` is rectangular (`>= 2` cells) and has no leading `'` forced-text prefix, `packages/dsh-browser-extension/lib/index.js` preserves the OS clipboard, stages TSV text via `osClipboard.stageText` (`wl-copy`/`xclip`/`pbcopy`/`powershell.exe`), passes `osStaged: true`, and restores the prior clipboard in `finally`; executor pastes with `Ctrl/Cmd+V` into `start_cell`. Single-cell matrices, leading `'`, sparse `{ edits }`, or unavailable OS clipboard fall back cleanly to `cell_stepping` via `commitCellValue`, reporting `partial`, `appliedCount`, `skippedCount`, `failedIndex`, and `failedCell` on interruption. Verifies all target cells, dependent recalculations, and collateral invariance via CSV/XLSX.

- **M4 `browser_sheets_format` (`extension/sidepanel/sheets-format.js`):**
  - Accepts 1..50 `edits` targeting `A1`, `A1:D5`, `1:1`, or `B:D` (`merge` restricted to cell/range targets): `bold`, `italic`, `strikethrough`, `underline`, `font`, `font_size` (1..400), `color` (`#RRGGBB`), `fill` (`#RRGGBB` | `"none"`), `align`, `valign`, `wrap`, `number_format` (presets or custom pattern), `borders`, and `merge` (`merge_all`/`merge_horizontal`/`merge_vertical`/`unmerge`).
  - Navigates via Name Box (`navigateToTarget`), drives toolbar toggles/overflow/`More`, GM3 custom hex color dialog (`Hex`+`Save`/`OK`), font menu/`More fonts` (`SHEETS_FONT_MISSING`), custom number format dialog, and `Alt+/` menu search fallbacks.
  - `verifySheetsFormatEdits` verifies against XLSX `xl/styles.xml` and `<mergeCells>` (normalizing OOXML `vertical="center"` <-> Sheets `"middle"`, conservative `wrap: "overflow"|"clip"` baseline handling) and checks non-merge collateral data integrity.

- **M5 `browser_sheets_structure` (`extension/sidepanel/sheets-structure.js`):**
  - Operations: `insert_rows`/`delete_rows`/`resize_rows`, `insert_columns`/`delete_columns`/`resize_columns`, `switch_sheet`, `add_sheet`, `rename_sheet`, `duplicate_sheet`, `delete_sheet`, and `freeze` (`rows` 0..50, `columns` 0..20).
  - Pre-checks duplicate tab names (`SHEETS_TAB_NAME_CONFLICT`, `mutationPossible: false`) and single-tab deletion (`SHEETS_LAST_SHEET`, `mutationPossible: false`); executes via `Alt+/` menu search, `.docs-sheet-add-button`, `.docs-sheet-tab-dropdown`, inline `.docs-sheet-rename-input`, resize/confirm modals (`confirmPoint` preferring OK/Delete); verifies `switch_sheet` via `sheet-tab` and all structural/layout/tab mutations via XLSX `xl/workbook.xml`, row/column cell shifts, `<pane state="frozen">`, `<row ht>`, and `<col width>` (`allowGidChange: true` on tab transitions).

- **M6 `browser_sheets_find_replace` (`extension/sidepanel/sheets-find.js`):**
  - Opens Find & Replace (`Ctrl+H`, Mac `Cmd+Shift+H`, fallback `Alt+/` `"Find and replace"`), configures `find`/`replace`/`match_case`/`entire_cell`/`search_formulas`/`scope` (`active_sheet`/`all_sheets`/`specific_range` + `range`), waits for settled match counter: `0` matches closes dialog and returns `status: 'not_found'` (`observed: 'unchanged'`, `view: 'none'`); `replace_all: false` + `total > 1` closes dialog and throws `SHEETS_FIND_AMBIGUOUS` (`mutationPossible: false`).
  - Verifies exact string or formula replacements (`search_formulas: true`), dependent recalculations, and collateral cell safety via CSV/XLSX export.
