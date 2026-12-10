# docs/archive

Retired documents moved out of the working tree on 2026-12-09. Nothing here is current: behavior and verified numbers are in [`../STATUS.md`](../STATUS.md), resume state in [`../../HANDOFF-QUICK.md`](../../HANDOFF-QUICK.md), per-release notes in [`../../RELEASE-NOTES.md`](../../RELEASE-NOTES.md). Paths mentioned inside these files refer to their original repo-root locations.

| File | Moved from | Why |
|---|---|---|
| `firefox/FIREFOX-FORK-PLAN.md` | `FIREFOX-FORK-PLAN.md` | Plan-only Firefox port (2026-11-04); absent from STATUS/HANDOFF/checklist and referenced by no code, script, or test. |
| `firefox/firefox-port-audit.md` | `firefox-port-audit.md` | Superseded by the fork plan and `firefox/research/firefox-feature-matrix.md`. |
| `firefox/research/*.md` | `research/*.md` | Evidence base for the Firefox plan only. |
| `marathon/M6-draft.md` | `docs/marathon/M6-draft.md` | Draft superseded by [`../marathon/M6-report.md`](../marathon/M6-report.md). |
| `PHASE1-BENCH.md` | `docs/PHASE1-BENCH.md` | Self-labelled historical phase-1 figures; current numbers live in `../STATUS.md`. |

Restore any file with `git mv` back to its original path, or read the pre-move version with `git log --follow -- <original path>`.
