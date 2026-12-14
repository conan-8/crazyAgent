import {
  csvCellAt,
  parseA1Range,
  parseCsvGrid,
  parseXlsxSheet,
  planWriteRange,
  SHEETS_FORMULA_ERRORS,
  sheetsValueMatches,
} from './sheets-ops.js'
import {
  checkCurrentTab,
  checkDeadline,
  classifyDialogError,
  commitCellValue,
  dismissOpenModal,
  dispatchInput,
  fetchSheetsExport,
  makeSheetsError,
  navigateToCell,
  probeSheets,
  recordStage,
  runSheetsTabAction,
  settleAndVerifyExport,
  SHEETS_KEYS,
  SHEETS_MODIFIER_CTRL,
  SHEETS_MODIFIER_META,
  sheetsFinish,
  switchSheetTab,
} from './sheets.js'

const SHEETS_WRITE_DEADLINE_MS = 180_000

function exportCellMatches(requested, csvDisplayed, xlsxCell) {
  const formulaBarProxy = xlsxCell?.formula
    ?? (xlsxCell?.value !== undefined && xlsxCell.value !== '' ? xlsxCell.value : csvDisplayed)
  return sheetsValueMatches({
    requested,
    formulaBar: formulaBarProxy,
    csvDisplayed,
    ...(xlsxCell !== undefined ? { xlsxCell } : {}),
  })
}

function collectNonTargetCsvChanges(baselineGrid, finalGrid, targetSet, maxTargetRow, maxTargetCol) {
  const maxRows = Math.max(
    Array.isArray(baselineGrid) ? baselineGrid.length : 0,
    Array.isArray(finalGrid) ? finalGrid.length : 0,
    maxTargetRow,
  )
  const changes = []
  for (let r = 1; r <= maxRows; r += 1) {
    const beforeRow = baselineGrid?.[r - 1]
    const afterRow = finalGrid?.[r - 1]
    const maxCols = Math.max(
      Array.isArray(beforeRow) ? beforeRow.length : 0,
      Array.isArray(afterRow) ? afterRow.length : 0,
      maxTargetCol,
    )
    for (let c = 1; c <= maxCols; c += 1) {
      const before = csvCellAt(baselineGrid, c, r)
      const after = csvCellAt(finalGrid, c, r)
      if (before === after) continue
      const colLetters = indexToColLettersFast(c)
      const cell = `${colLetters}${r}`
      if (!targetSet.has(cell)) {
        changes.push({ cell, col: c, row: r, before, after })
      }
    }
  }
  return changes
}

function indexToColLettersFast(index) {
  let rem = index
  let letters = ''
  while (rem > 0) {
    const digit = (rem - 1) % 26
    letters = String.fromCharCode(65 + digit) + letters
    rem = Math.floor((rem - 1) / 26)
  }
  return letters
}

function assertNoMergedInteriorTargets(merges, cells, makeError) {
  if (!Array.isArray(merges) || merges.length === 0) return
  const parsedMerges = merges.map(ref => ({ ref, range: parseA1Range(ref) })).filter(m => m.range)
  for (const { ref, range } of parsedMerges) {
    for (const item of cells) {
      if (
        item.col >= range.start.col
        && item.col <= range.end.col
        && item.row >= range.start.row
        && item.row <= range.end.row
        && item.cell !== range.start.cell
      ) {
        throw makeError(
          'preflight-merge',
          'SHEETS_MERGED_CELL_INTERIOR',
          `Cell ${item.cell} is inside merged range ${ref}; write to its top-left anchor ${range.start.cell} instead`,
          false,
        )
      }
    }
  }
}

function collectFormulaErrors(cells, grid) {
  const errors = []
  for (const item of cells) {
    const displayed = csvCellAt(grid, item.col, item.row)
    if (SHEETS_FORMULA_ERRORS.has(displayed)) {
      errors.push({ cell: item.cell, error: displayed })
    }
  }
  return errors
}

/**
 * Guarded rectangular or sparse batch write for Google Sheets (`write_range`).
 * Prefers OS-clipboard TSV `Ctrl/Cmd+V` for rectangular >=2-cell writes when
 * eligible (`osStaged: true` and no leading `'` forced-text prefix), falling
 * back to cell-by-cell Formula Bar entry otherwise.
 */
export async function sheetsWriteRange(settings, args, driver) {
  const makeError = driver?.makeError ?? makeSheetsError
  if (args?.action !== 'write_range') {
    throw makeError('validate', 'SHEETS_BAD_ACTION', 'sheets action must be write_range', false)
  }
  let plan
  try {
    plan = planWriteRange(args)
  } catch (error) {
    throw makeError('validate', 'SHEETS_BAD_ARGUMENTS', error instanceof Error ? error.message : String(error), false)
  }
  const requestedSheet = args.sheet === undefined ? undefined : String(args.sheet).trim()
  if (args.sheet !== undefined && (typeof args.sheet !== 'string' || requestedSheet.length === 0 || requestedSheet.length > 100)) {
    throw makeError('validate', 'SHEETS_BAD_SHEET', 'sheet must be a non-empty string of at most 100 characters', false)
  }

  return runSheetsTabAction(settings, 'write_range', driver, async context => {
    const startedAt = driver.now()
    const state = await probeSheets(context, 'preflight', 'state')
    if (state.readOnly) {
      throw makeError('preflight', 'SHEETS_READ_ONLY', 'This Google Sheet is view-only or comment-only; edits are disabled', false)
    }
    if (state.dialog?.open) {
      throw makeError('preflight', 'SHEETS_DIALOG_OPEN', `A modal dialog is open (${state.dialog.message || state.dialog.title || 'untitled'}); dismiss it before writing`, false)
    }
    if (!state.nameBox?.present || !state.formulaBar?.present) {
      throw makeError('preflight', 'SHEETS_FORMULA_BAR_HIDDEN', 'The Name Box or Formula Bar is hidden (enable View > Show > Formula bar)', false)
    }
    if (state.inlineEditorActive || state.formulaBar?.focused) {
      throw makeError('preflight', 'SHEETS_EDITOR_ACTIVE', 'A cell editor is currently active; press Enter to commit or Escape to cancel before calling browser_sheets_write_range', false)
    }

    let activeSheet = state.activeSheet || (state.sheetTabs?.length === 1 ? state.sheetTabs[0].name : undefined)
    if (requestedSheet !== undefined && requestedSheet !== activeSheet) {
      activeSheet = await switchSheetTab(context, state, requestedSheet)
    }

    const baseStart = driver.now()
    const baselineCsvRes = await fetchSheetsExport(context, 'baseline-csv', 'csv', { cacheSource: 'read' })
    const baselineGrid = parseCsvGrid(baselineCsvRes.body)
    const baselineXlsxRes = await fetchSheetsExport(context, 'baseline-xlsx', 'xlsx', { cacheSource: 'read' })
    const probeSheetName = activeSheet ?? (await probeSheets(context, 'baseline-sheet-name', 'sheetTabs')).activeSheet
    const baselineXlsx = await parseXlsxSheet(baselineXlsxRes.bytes, probeSheetName)
    if (!activeSheet && baselineXlsx.sheetNames.length === 1) activeSheet = baselineXlsx.sheetNames[0]
    recordStage(context, 'baselineExportMs', driver.now() - baseStart)

    assertNoMergedInteriorTargets(baselineXlsx.merges, plan.cells, makeError)

    const pendingCells = []
    let skippedCount = 0
    for (const item of plan.cells) {
      const beforeCsv = csvCellAt(baselineGrid, item.col, item.row)
      const beforeXlsx = baselineXlsx.cells.get(item.cell)
      if (exportCellMatches(item.value, beforeCsv, beforeXlsx)) {
        skippedCount += 1
      } else {
        pendingCells.push(item)
      }
    }

    const rangeLabel = plan.bounds.startCell === plan.bounds.endCell
      ? plan.bounds.startCell
      : `${plan.bounds.startCell}:${plan.bounds.endCell}`

    if (pendingCells.length === 0) {
      const formulaErrors = collectFormulaErrors(plan.cells, baselineGrid)
      recordStage(context, 'totalMs', driver.now() - startedAt)
      return sheetsFinish(context, {
        action: 'write_range',
        status: 'already_applied',
        verifiedBy: 'export',
        observed: 'unchanged',
        payload: {
          status: 'already_applied',
          verifiedBy: 'export',
          mode: plan.mode,
          method: 'none',
          sheet: activeSheet,
          gid: context.gid,
          range: rangeLabel,
          writtenCount: 0,
          skippedCount,
          totalCells: plan.cells.length,
          ...(formulaErrors.length > 0 ? { formulaErrors } : {}),
          recalculated: [],
        },
      })
    }

    driver.invalidateExportCache?.(context.initialUrl)

    const hasForcedText = plan.cells.some(c => c.value.startsWith("'"))
    const useTsvPaste = args.osStaged === true
      && plan.mode === 'matrix'
      && plan.cells.length >= 2
      && !hasForcedText

    let method = useTsvPaste ? 'tsv_paste' : 'cell_stepping'
    let appliedCount = 0
    const editStart = driver.now()

    if (useTsvPaste) {
      const nav = await navigateToCell(context, plan.bounds.startCell, 'paste-nav')
      const prePasteBox = await probeSheets(context, 'pre-paste-check', 'nameBox')
      const prePasteBar = await probeSheets(context, 'pre-paste-check', 'formulaBar')
      const boxText = String(prePasteBox.value ?? '').trim().toUpperCase()
      const expectedBox = nav.mergedRange ?? plan.bounds.startCell
      if (prePasteBox.focused || prePasteBar.focused || (boxText !== plan.bounds.startCell && boxText !== expectedBox)) {
        throw makeError(
          'pre-paste-check',
          'SHEETS_SELECTION_DRIFTED',
          `Expected grid selection on ${expectedBox} before TSV paste, found ${JSON.stringify(prePasteBox.value)}`,
          false,
        )
      }
      const pasteMask = context.isMac ? SHEETS_MODIFIER_META : SHEETS_MODIFIER_CTRL
      await dispatchInput(context, 'paste-tsv', true, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.V, pasteMask, ['paste']))
      let postDialog = { open: false }
      for (let tick = 0; tick < 4; tick += 1) {
        postDialog = await probeSheets(context, 'post-paste-dialog', 'dialog')
        if (postDialog.open) break
        if (tick < 3) await driver.sleep(60)
      }
      if (postDialog.open) {
        const classified = classifyDialogError(postDialog)
        await dismissOpenModal(context, 'post-paste-dismiss', postDialog)
        return sheetsFinish(context, {
          action: 'write_range',
          status: 'failed',
          observed: 'unchanged',
          payload: {
            status: 'failed',
            verifiedBy: 'dialog',
            mode: plan.mode,
            method,
            sheet: activeSheet,
            gid: context.gid,
            range: rangeLabel,
            writtenCount: 0,
            skippedCount: 0,
            totalCells: plan.cells.length,
            failure: {
              code: classified.code,
              stage: 'post-dialog',
              message: classified.message,
            },
          },
        })
      }
      appliedCount = plan.cells.length
    } else {
      for (let i = 0; i < pendingCells.length; i += 1) {
        const item = pendingCells[i]
        try {
          checkDeadline(context, 'step-cell')
          await checkCurrentTab(context, 'step-cell')
          const nav = await navigateToCell(context, item.cell, 'step-nav')
          const beforeBar = await probeSheets(context, 'step-read-before', 'formulaBar')
          const beforeRaw = String(beforeBar.text ?? '').replace(/\r\n?/gu, '\n')
          if (beforeRaw === item.value) {
            skippedCount += 1
            continue
          }
          const commitRes = await commitCellValue(context, {
            cell: item.cell,
            mergedRange: nav.mergedRange,
            beforeRaw,
            value: item.value,
          })
          if (!commitRes.ok) {
            const status = appliedCount > 0 ? 'partial' : 'failed'
            const observed = appliedCount > 0 ? 'partial' : commitRes.observed
            return sheetsFinish(context, {
              action: 'write_range',
              status,
              observed,
              payload: {
                status,
                verifiedBy: commitRes.verifiedBy,
                mode: plan.mode,
                method,
                sheet: activeSheet,
                gid: context.gid,
                range: rangeLabel,
                writtenCount: appliedCount,
                appliedCount,
                skippedCount,
                totalCells: plan.cells.length,
                failedIndex: i,
                failedCell: item.cell,
                failure: {
                  code: commitRes.code,
                  stage: commitRes.stage,
                  message: commitRes.message,
                },
              },
            })
          }
          appliedCount += 1
        } catch (error) {
          if (
            appliedCount > 0
            && error?.code !== 'SHEETS_STALE_TAB'
            && error?.code !== 'COMMAND_ABORTED'
            && error?.code !== 'SHEETS_DEADLINE'
          ) {
            return sheetsFinish(context, {
              action: 'write_range',
              status: 'partial',
              observed: 'partial',
              payload: {
                status: 'partial',
                verifiedBy: 'formula-bar',
                mode: plan.mode,
                method,
                sheet: activeSheet,
                gid: context.gid,
                range: rangeLabel,
                writtenCount: appliedCount,
                appliedCount,
                skippedCount,
                totalCells: plan.cells.length,
                failedIndex: i,
                failedCell: item.cell,
                failure: {
                  code: error?.code ?? 'SHEETS_STEP_FAILED',
                  stage: error?.stage ?? 'step-edit',
                  message: error instanceof Error ? error.message : String(error),
                },
              },
            })
          }
          throw error
        }
      }
    }
    recordStage(context, 'editMs', driver.now() - editStart)

    const targetSet = new Set(plan.cells.map(c => c.cell))
    const hasFormulaTarget = plan.cells.some(c => c.value.startsWith('='))
    const needStrictXlsxCheck = hasFormulaTarget || hasForcedText || plan.cells.some(c => c.value.includes('\n'))

    try {
      const verifyResult = await settleAndVerifyExport(context, async () => {
        const csvRes = await fetchSheetsExport(context, 'verify-csv', 'csv')
        const finalGrid = parseCsvGrid(csvRes.body)
        const otherChanges = collectNonTargetCsvChanges(
          baselineGrid,
          finalGrid,
          targetSet,
          plan.bounds.endRow,
          plan.bounds.endCol,
        )
        const needXlsx = needStrictXlsxCheck || otherChanges.length > 0 || plan.cells.some(item => !exportCellMatches(item.value, csvCellAt(finalGrid, item.col, item.row), undefined))
        let xlsx
        const recalculated = []
        if (needXlsx) {
          const xlsxRes = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx')
          const currentName = activeSheet ?? (await probeSheets(context, 'verify-sheet-name', 'sheetTabs')).activeSheet
          xlsx = await parseXlsxSheet(xlsxRes.bytes, currentName)
          if (!activeSheet && xlsx.sheetNames.length === 1) activeSheet = xlsx.sheetNames[0]
          const nonFormula = []
          for (const change of otherChanges) {
            const other = xlsx.cells.get(change.cell)
            if (!other?.hasFormulaTag) {
              nonFormula.push(`${change.cell} (${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)})`)
            } else {
              recalculated.push({ cell: change.cell, before: change.before, after: change.after })
            }
          }
          if (nonFormula.length > 0) {
            throw makeError(
              'verify-collateral',
              'SHEETS_COLLATERAL_CHANGE',
              `Unexpected non-formula cell change detected: ${nonFormula.slice(0, 5).join(', ')}`,
              true,
            )
          }
        }
        const mismatched = []
        for (const item of plan.cells) {
          const displayed = csvCellAt(finalGrid, item.col, item.row)
          const xlsxCell = xlsx?.cells?.get(item.cell)
          if (!exportCellMatches(item.value, displayed, xlsxCell)) {
            mismatched.push(item.cell)
          }
        }
        if (mismatched.length > 0) {
          return { ok: false, mismatched }
        }
        const formulaErrors = collectFormulaErrors(plan.cells, finalGrid)
        return {
          ok: true,
          value: {
            csvBody: csvRes.body,
            recalculated,
            formulaErrors,
          },
        }
      })

      recordStage(context, 'totalMs', driver.now() - startedAt)
      if (!verifyResult.ok) {
        const mismatched = verifyResult.last?.mismatched ?? []
        const mismatchedSet = new Set(mismatched)
        const somePendingMatched = pendingCells.some(item => !mismatchedSet.has(item.cell))
        const status = appliedCount > 0 && somePendingMatched ? 'partial' : 'failed'
        return sheetsFinish(context, {
          action: 'write_range',
          status,
          observed: somePendingMatched ? 'partial' : 'unknown',
          payload: {
            status,
            verifiedBy: 'export',
            mode: plan.mode,
            method,
            sheet: activeSheet,
            gid: context.gid,
            range: rangeLabel,
            writtenCount: method === 'tsv_paste' ? plan.cells.length : appliedCount,
            skippedCount: method === 'tsv_paste' ? 0 : skippedCount,
            totalCells: plan.cells.length,
            mismatchedCells: mismatched.slice(0, 10),
            failure: {
              code: 'SHEETS_VERIFY_FAILED',
              stage: 'verify-export',
              message: `Exported cells did not match requested values: ${mismatched.slice(0, 5).join(', ')}`,
            },
          },
        })
      }

      driver.seedExportCache?.(context.initialUrl, 'csv', verifyResult.value.csvBody, 'verify', driver.now(), { gid: context.gid })
      return sheetsFinish(context, {
        action: 'write_range',
        status: 'completed',
        verifiedBy: 'export',
        observed: 'changed',
        payload: {
          status: 'completed',
          verifiedBy: 'export',
          mode: plan.mode,
          method,
          sheet: activeSheet,
          gid: context.gid,
          range: rangeLabel,
          writtenCount: method === 'tsv_paste' ? plan.cells.length : appliedCount,
          skippedCount: method === 'tsv_paste' ? 0 : skippedCount,
          totalCells: plan.cells.length,
          ...(verifyResult.value.formulaErrors.length > 0 ? { formulaErrors: verifyResult.value.formulaErrors } : {}),
          recalculated: verifyResult.value.recalculated,
        },
      })
    } catch (error) {
      if (error?.code === 'SHEETS_COLLATERAL_CHANGE') {
        return sheetsFinish(context, {
          action: 'write_range',
          status: 'failed',
          observed: 'changed',
          payload: {
            status: 'failed',
            verifiedBy: 'export',
            mode: plan.mode,
            method,
            sheet: activeSheet,
            gid: context.gid,
            range: rangeLabel,
            writtenCount: method === 'tsv_paste' ? plan.cells.length : appliedCount,
            skippedCount: method === 'tsv_paste' ? 0 : skippedCount,
            totalCells: plan.cells.length,
            failure: {
              code: 'SHEETS_COLLATERAL_CHANGE',
              stage: 'verify-collateral',
              message: error.message,
            },
          },
        })
      }
      throw error
    }
  }, { deadlineMs: SHEETS_WRITE_DEADLINE_MS })
}
