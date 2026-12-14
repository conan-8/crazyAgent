import {
  csvCellAt,
  indexToColLetters,
  parseA1Cell,
  parseCsvGrid,
  parseSheetsTarget,
  parseXlsxSheet,
  parseXlsxWorkbookMeta,
} from './sheets-ops.js'
import {
  classifyDialogError,
  dismissOpenModal,
  dispatchInput,
  fetchSheetsExport,
  makeSheetsError,
  probeSheets,
  recordStage,
  runSheetsMenuCommand,
  runSheetsTabAction,
  settleAndVerifyExport,
  SHEETS_KEYS,
  SHEETS_MODIFIER_CTRL,
  SHEETS_MODIFIER_META,
  SHEETS_MODIFIER_SHIFT,
  sheetsFinish,
  switchSheetTab,
  waitSheets,
} from './sheets.js'

const SHEETS_FIND_DEADLINE_MS = 120_000

const SCOPE_LABELS = Object.freeze({
  active_sheet: ['This sheet'],
  all_sheets: ['All sheets'],
  specific_range: ['Specific range'],
})

async function setDialogTextField(context, stage, fieldGetter, value) {
  const dlg = await probeSheets(context, `${stage}-probe`, 'findReplaceDialog')
  const field = fieldGetter(dlg)
  if (!field?.present || !field.point) {
    throw context.makeError(stage, 'SHEETS_CONTROL_UNAVAILABLE', `Find & Replace ${stage} input is unavailable`, context.mutationPossible)
  }
  await dispatchInput(context, `${stage}-focus`, false, id => context.driver.trustedClick(id, field.point.x, field.point.y))
  await waitSheets(context, `${stage}-focus`, 'findReplaceDialog', {}, cur => fieldGetter(cur)?.focused === true)
  const mod = context.isMac ? SHEETS_MODIFIER_META : SHEETS_MODIFIER_CTRL
  await dispatchInput(context, `${stage}-sel`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.A, mod, ['selectAll']))
  await dispatchInput(context, `${stage}-bk`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Backspace, 0))
  if (value.length > 0) {
    await dispatchInput(context, `${stage}-type`, false, id => context.driver.insertTrustedText(id, value))
  }
  await waitSheets(context, `${stage}-readback`, 'findReplaceDialog', {}, cur => (fieldGetter(cur)?.value ?? '') === value)
}

async function syncCheckbox(context, stage, fieldGetter, desired) {
  const dlg = await probeSheets(context, `${stage}-probe`, 'findReplaceDialog')
  const box = fieldGetter(dlg)
  if (!box?.present) return
  if (Boolean(box.checked) === Boolean(desired)) return
  if (!box.point) {
    throw context.makeError(stage, 'SHEETS_CONTROL_UNAVAILABLE', `Find & Replace ${stage} checkbox is unavailable`, context.mutationPossible)
  }
  await dispatchInput(context, `${stage}-toggle`, false, id => context.driver.trustedClick(id, box.point.x, box.point.y))
  await waitSheets(context, `${stage}-sync`, 'findReplaceDialog', {}, cur => Boolean(fieldGetter(cur)?.checked) === Boolean(desired))
}

async function closeFindReplaceDialog(context, stage) {
  const cur = await probeSheets(context, `${stage}-probe`, 'findReplaceDialog').catch(() => ({ open: false }))
  if (!cur?.open) return
  if (cur.doneBtn?.point && cur.doneBtn.enabled) {
    await dispatchInput(context, `${stage}-done`, false, id => context.driver.trustedClick(id, cur.doneBtn.point.x, cur.doneBtn.point.y)).catch(() => {})
  } else {
    await dispatchInput(context, `${stage}-esc`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
  }
  await waitSheets(context, `${stage}-close`, 'findReplaceDialog', {}, st => !st.open).catch(() => {})
}

function escapeRegExp(text) {
  return String(text ?? '').replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function applyStringReplace(source, find, replace, { matchCase, entireCell }) {
  const flags = matchCase ? 'gu' : 'giu'
  if (entireCell) {
    const eq = matchCase ? source === find : source.toLowerCase() === find.toLowerCase()
    return eq ? replace : source
  }
  return source.replace(new RegExp(escapeRegExp(find), flags), () => replace)
}

function inParsedRange(parsedRange, col, row) {
  if (!parsedRange) return true
  if (parsedRange.startCol !== undefined && (col < parsedRange.startCol || col > parsedRange.endCol)) return false
  if (parsedRange.startRow !== undefined && (row < parsedRange.startRow || row > parsedRange.endRow)) return false
  return true
}

/**
 * Guarded semantic Find & Replace for Google Sheets (`find_replace`).
 */
export async function sheetsFindReplace(settings, args, driver) {
  const makeError = driver?.makeError ?? makeSheetsError
  if (args?.action !== 'find_replace') {
    throw makeError('validate', 'SHEETS_BAD_ACTION', 'sheets action must be find_replace', false)
  }
  if (typeof args?.find !== 'string' || args.find.length === 0) {
    throw makeError('validate', 'SHEETS_BAD_ARGUMENTS', 'find must be a non-empty string', false)
  }
  if (typeof args?.replace !== 'string') {
    throw makeError('validate', 'SHEETS_BAD_ARGUMENTS', 'replace must be a string', false)
  }

  const findText = args.find
  const replaceText = args.replace
  const replaceAll = args.replace_all === true
  const matchCase = args.match_case === true
  const entireCell = args.entire_cell === true
  const searchFormulas = args.search_formulas === true
  const scope = args.scope ?? 'active_sheet'
  const specificRange = args.range
  const parsedSpecificRange = specificRange ? parseSheetsTarget(specificRange) : undefined
  const requestedSheet = args.sheet === undefined ? undefined : String(args.sheet).trim()

  return runSheetsTabAction(settings, 'find_replace', driver, async context => {
    const startedAt = driver.now()
    const state = await probeSheets(context, 'preflight', 'state')
    if (state.readOnly) {
      throw makeError('preflight', 'SHEETS_READ_ONLY', 'This Google Sheet is view-only or comment-only; find and replace is disabled', false)
    }
    if (state.dialog?.open) {
      throw makeError('preflight', 'SHEETS_DIALOG_OPEN', `A modal dialog is open (${state.dialog.message || state.dialog.title || 'untitled'}); dismiss it first`, false)
    }
    if (!state.nameBox?.present || !state.formulaBar?.present) {
      throw makeError('preflight', 'SHEETS_FORMULA_BAR_HIDDEN', 'The Name Box or Formula Bar is hidden (enable View > Show > Formula bar)', false)
    }
    if (state.inlineEditorActive || state.formulaBar?.focused) {
      throw makeError('preflight', 'SHEETS_EDITOR_ACTIVE', 'A cell editor is currently active; press Enter or Escape before find_replace', false)
    }

    let activeSheet = state.activeSheet || (state.sheetTabs?.length === 1 ? state.sheetTabs[0].name : undefined)
    if (requestedSheet !== undefined && requestedSheet !== activeSheet) {
      activeSheet = await switchSheetTab(context, state, requestedSheet)
    }

    const baseStart = driver.now()
    const baseCsvRes = await fetchSheetsExport(context, 'baseline-csv', 'csv', { cacheSource: 'read' })
    const beforeGrid = parseCsvGrid(baseCsvRes.body)
    const baseXlsxRes = await fetchSheetsExport(context, 'baseline-xlsx', 'xlsx', { cacheSource: 'read' })
    const baseMeta = await parseXlsxWorkbookMeta(baseXlsxRes.bytes)
    if (!activeSheet && baseMeta.sheetNames.length === 1) activeSheet = baseMeta.sheetNames[0]
    const beforeSheetsMap = new Map()
    const sheetsToTrack = scope === 'all_sheets' ? baseMeta.sheetNames : [activeSheet ?? baseMeta.sheetNames[0]]
    for (const sName of sheetsToTrack) {
      beforeSheetsMap.set(sName, await parseXlsxSheet(baseXlsxRes.bytes, sName))
    }
    recordStage(context, 'baselineExportMs', driver.now() - baseStart)

    let frDlg = await probeSheets(context, 'fr-initial-probe', 'findReplaceDialog')
    if (!frDlg.open) {
      const mod = context.isMac ? (SHEETS_MODIFIER_META | SHEETS_MODIFIER_SHIFT) : SHEETS_MODIFIER_CTRL
      await dispatchInput(context, 'fr-open-shortcut', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.H, mod))
      try {
        frDlg = await waitSheets(context, 'fr-open-shortcut', 'findReplaceDialog', {}, cur => cur.open === true, 800)
      } catch {
        await runSheetsMenuCommand(context, 'fr-open-menu', 'Find and replace', ['Find and replace'], { contains: true, mutates: false })
        frDlg = await waitSheets(context, 'fr-open-menu', 'findReplaceDialog', {}, cur => cur.open === true)
      }
    }

    await setDialogTextField(context, 'fr-find', dlg => dlg.findInput, findText)
    await setDialogTextField(context, 'fr-replace', dlg => dlg.replaceInput, replaceText)
    await syncCheckbox(context, 'fr-match-case', dlg => dlg.matchCase, matchCase)
    await syncCheckbox(context, 'fr-entire-cell', dlg => dlg.entireCell, entireCell)
    await syncCheckbox(context, 'fr-search-formulas', dlg => dlg.searchFormulas, searchFormulas)
    await syncCheckbox(context, 'fr-search-regexp', dlg => dlg.searchRegExp, false)

    const targetScopeLabels = SCOPE_LABELS[scope]
    const dlgAfterBoxes = await probeSheets(context, 'fr-scope-probe', 'findReplaceDialog')
    if (dlgAfterBoxes.scopeDropdown?.present && !targetScopeLabels.some(l => String(dlgAfterBoxes.scopeDropdown.value ?? '').toLowerCase().includes(l.toLowerCase()))) {
      await dispatchInput(context, 'fr-scope-open', false, id => context.driver.trustedClick(id, dlgAfterBoxes.scopeDropdown.point.x, dlgAfterBoxes.scopeDropdown.point.y))
      const drop = await waitSheets(context, 'fr-scope-drop', 'dropdownMenu', { names: targetScopeLabels }, st => st.open === true)
      if (!drop.point || drop.disabled) {
        await closeFindReplaceDialog(context, 'fr-scope-abort')
        throw makeError('fr-scope-drop', 'SHEETS_CONTROL_UNAVAILABLE', `Scope option ${targetScopeLabels[0]} unavailable`, false)
      }
      await dispatchInput(context, 'fr-scope-pick', false, id => context.driver.trustedClick(id, drop.point.x, drop.point.y))
    }

    if (scope === 'specific_range') {
      const sheetPrefix = activeSheet
        ? (/[^A-Za-z0-9_]/u.test(activeSheet) ? `'${activeSheet.replace(/'/gu, "''")}'` : activeSheet)
        : ''
      const formattedRange = sheetPrefix && !specificRange.includes('!') ? `${sheetPrefix}!${specificRange}` : specificRange
      await setDialogTextField(context, 'fr-range', dlg => dlg.rangeInput, formattedRange)
    }

    const beforeFind = await probeSheets(context, 'fr-find-btn', 'findReplaceDialog')
    if (!beforeFind.findBtn?.present || !beforeFind.findBtn.enabled || !beforeFind.findBtn.point) {
      await closeFindReplaceDialog(context, 'fr-find-abort')
      throw makeError('fr-find-btn', 'SHEETS_CONTROL_UNAVAILABLE', 'Find button in Find & Replace dialog is unavailable', false)
    }
    await dispatchInput(context, 'fr-find-click', false, id => context.driver.trustedClick(id, beforeFind.findBtn.point.x, beforeFind.findBtn.point.y))

    // Wait for match counter to settle (2 consecutive readings or explicit 0 of 0).
    const counterEnd = Math.min(context.deadline, driver.now() + 2_000)
    let settledDlg = await probeSheets(context, 'fr-counter', 'findReplaceDialog')
    let lastRaw = settledDlg.counter?.raw
    while (driver.now() < counterEnd) {
      await driver.sleep(90)
      settledDlg = await probeSheets(context, 'fr-counter', 'findReplaceDialog')
      if (settledDlg.counter?.total !== undefined && settledDlg.counter.raw === lastRaw) break
      lastRaw = settledDlg.counter?.raw
    }

    const totalMatches = settledDlg.counter?.total
    if (totalMatches === 0) {
      await closeFindReplaceDialog(context, 'fr-not-found-close')
      recordStage(context, 'totalMs', driver.now() - startedAt)
      return sheetsFinish(context, {
        action: 'find_replace',
        status: 'not_found',
        verifiedBy: 'export',
        observed: 'unchanged',
        payload: {
          status: 'not_found',
          verifiedBy: 'export',
          sheet: scope === 'all_sheets' ? undefined : activeSheet,
          gid: context.gid,
          find: findText,
          replace: replaceText,
          scope,
          matchCount: 0,
          replacedCount: 0,
          replacedCells: [],
        },
      })
    }

    if (!replaceAll && totalMatches > 1) {
      await closeFindReplaceDialog(context, 'fr-ambiguous-close')
      throw makeError(
        'fr-ambiguous',
        'SHEETS_FIND_AMBIGUOUS',
        `Found ${totalMatches} matches for ${JSON.stringify(findText)} with replace_all:false; narrow with scope/entire_cell/match_case or pass replace_all:true`,
        false,
      )
    }

    // No-op guard if replaceText already equals matched cell replacement everywhere.
    if (findText === replaceText) {
      await closeFindReplaceDialog(context, 'fr-noop-close')
      recordStage(context, 'totalMs', driver.now() - startedAt)
      return sheetsFinish(context, {
        action: 'find_replace',
        status: 'already_applied',
        verifiedBy: 'export',
        observed: 'unchanged',
        payload: {
          status: 'already_applied',
          verifiedBy: 'export',
          sheet: scope === 'all_sheets' ? undefined : activeSheet,
          gid: context.gid,
          find: findText,
          replace: replaceText,
          scope,
          matchCount: totalMatches ?? 0,
          replacedCount: 0,
          replacedCells: [],
        },
      })
    }

    const actionBtn = replaceAll ? settledDlg.replaceAllBtn : settledDlg.replaceBtn
    if (!actionBtn?.present || !actionBtn.enabled || !actionBtn.point) {
      await closeFindReplaceDialog(context, 'fr-btn-missing-close')
      throw makeError(
        'fr-action-btn',
        'SHEETS_CONTROL_UNAVAILABLE',
        `${replaceAll ? 'Replace all' : 'Replace'} button is disabled or unavailable`,
        false,
      )
    }

    driver.invalidateExportCache?.(context.initialUrl)
    await dispatchInput(context, 'fr-apply', true, id => context.driver.trustedClick(id, actionBtn.point.x, actionBtn.point.y))

    for (let tick = 0; tick < 5; tick += 1) {
      const postModal = await probeSheets(context, 'fr-post-dialog', 'dialog')
      if (postModal.open) {
        const classified = classifyDialogError(postModal)
        await dismissOpenModal(context, 'fr-post-dialog-dismiss', postModal)
        await closeFindReplaceDialog(context, 'fr-post-error-close')
        return sheetsFinish(context, {
          action: 'find_replace',
          status: 'failed',
          observed: 'unchanged',
          payload: {
            status: 'failed',
            verifiedBy: 'dialog',
            sheet: scope === 'all_sheets' ? undefined : activeSheet,
            gid: context.gid,
            find: findText,
            replace: replaceText,
            scope,
            failure: { code: classified.code, stage: 'post-dialog', message: classified.message },
          },
        })
      }
      if (tick < 4) await driver.sleep(60)
    }

    await closeFindReplaceDialog(context, 'fr-done-close')

    try {
      const verifyResult = await settleAndVerifyExport(context, async () => {
        const replacedCells = []
        const recalculated = []
        const collateral = []

        if (scope === 'all_sheets' || searchFormulas) {
          const xlsxRes = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx')
          for (const sName of sheetsToTrack) {
            const beforeSheet = beforeSheetsMap.get(sName)
            const afterSheet = await parseXlsxSheet(xlsxRes.bytes, sName)
            const allRefs = new Set([...beforeSheet.cells.keys(), ...afterSheet.cells.keys()])
            for (const ref of allRefs) {
              const p = parseA1Cell(ref)
              const bCell = beforeSheet.cells.get(ref)
              const aCell = afterSheet.cells.get(ref)
              const bSource = searchFormulas && bCell?.formula ? bCell.formula : (bCell?.value ?? '')
              const aSource = searchFormulas && aCell?.formula ? aCell.formula : (aCell?.value ?? '')
              const bDisp = bCell?.value ?? ''
              const aDisp = aCell?.value ?? ''
              if (bSource === aSource && bDisp === aDisp) continue
              if (scope === 'specific_range' && p && !inParsedRange(parsedSpecificRange, p.col, p.row)) {
                if (aCell?.hasFormulaTag) {
                  recalculated.push({ sheet: sName, cell: ref, before: bDisp, after: aDisp })
                } else {
                  collateral.push(`${sName}!${ref}`)
                }
                continue
              }
              const expected = applyStringReplace(bSource, findText, replaceText, { matchCase, entireCell })
              if (expected !== bSource && aSource === expected) {
                replacedCells.push({ ...(scope === 'all_sheets' ? { sheet: sName } : {}), cell: ref, before: bSource, after: aSource })
              } else if (aCell?.hasFormulaTag && (bCell?.formula ?? '') === (aCell?.formula ?? '')) {
                recalculated.push({ ...(scope === 'all_sheets' ? { sheet: sName } : {}), cell: ref, before: bDisp, after: aDisp })
              } else {
                collateral.push(`${sName}!${ref}`)
              }
            }
          }
          if (collateral.length > 0) {
            throw makeError('verify-collateral', 'SHEETS_COLLATERAL_CHANGE', `Unexpected non-matching cell changes during find_replace: ${collateral.slice(0, 5).join(', ')}`, true)
          }
          if (replacedCells.length === 0) return { ok: false }
          if (!replaceAll && replacedCells.length !== 1) {
            throw makeError('verify-collateral', 'SHEETS_COLLATERAL_CHANGE', `Expected single replacement but ${replacedCells.length} cells changed`, true)
          }
          return { ok: true, value: { replacedCells, recalculated } }
        }

        // Single-sheet value replacement: CSV + optional XLSX check for recalculated formulas.
        const csvRes = await fetchSheetsExport(context, 'verify-csv', 'csv')
        const afterGrid = parseCsvGrid(csvRes.body)
        const baseSheet = beforeSheetsMap.get(activeSheet ?? baseMeta.sheetNames[0])
        const maxRows = Math.max(beforeGrid.length, afterGrid.length)
        const nonMatching = []
        for (let r = 1; r <= maxRows; r += 1) {
          const maxCols = Math.max(beforeGrid[r - 1]?.length ?? 0, afterGrid[r - 1]?.length ?? 0)
          for (let c = 1; c <= maxCols; c += 1) {
            const b = csvCellAt(beforeGrid, c, r)
            const a = csvCellAt(afterGrid, c, r)
            if (b === a) continue
            const ref = `${indexToColLetters(c)}${r}`
            if (scope === 'specific_range' && !inParsedRange(parsedSpecificRange, c, r)) {
              nonMatching.push({ cell: ref, before: b, after: a })
              continue
            }
            const expected = applyStringReplace(b, findText, replaceText, { matchCase, entireCell })
            if (expected !== b && a === expected) {
              replacedCells.push({ cell: ref, before: b, after: a })
            } else {
              nonMatching.push({ cell: ref, before: b, after: a })
            }
          }
        }
        if (nonMatching.length > 0) {
          const xlsxRes = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx')
          const afterXlsx = await parseXlsxSheet(xlsxRes.bytes, activeSheet ?? baseMeta.sheetNames[0])
          for (const item of nonMatching) {
            const aCell = afterXlsx.cells.get(item.cell)
            const bCell = baseSheet?.cells?.get(item.cell)
            if (aCell?.hasFormulaTag) {
              recalculated.push({ cell: item.cell, before: item.before, after: item.after })
            } else {
              collateral.push(`${item.cell} (${JSON.stringify(bCell?.value ?? item.before)} -> ${JSON.stringify(item.after)})`)
            }
          }
          if (collateral.length > 0) {
            throw makeError('verify-collateral', 'SHEETS_COLLATERAL_CHANGE', `Unexpected non-matching cell changes during find_replace: ${collateral.slice(0, 5).join(', ')}`, true)
          }
        }
        if (replacedCells.length === 0) return { ok: false }
        if (!replaceAll && replacedCells.length !== 1) {
          throw makeError('verify-collateral', 'SHEETS_COLLATERAL_CHANGE', `Expected 1 replaced cell, observed ${replacedCells.length}`, true)
        }
        return { ok: true, value: { replacedCells, recalculated, csvBody: csvRes.body } }
      })

      recordStage(context, 'totalMs', driver.now() - startedAt)
      if (!verifyResult.ok) {
        return sheetsFinish(context, {
          action: 'find_replace',
          status: 'failed',
          observed: 'unchanged',
          payload: {
            status: 'failed',
            verifiedBy: 'export',
            sheet: scope === 'all_sheets' ? undefined : activeSheet,
            gid: context.gid,
            find: findText,
            replace: replaceText,
            scope,
            failure: { code: 'SHEETS_VERIFY_FAILED', stage: 'verify-export', message: 'Find & Replace changes were not reflected in Drive export' },
          },
        })
      }

      if (verifyResult.value.csvBody !== undefined) {
        driver.seedExportCache?.(context.initialUrl, 'csv', verifyResult.value.csvBody, 'verify', driver.now(), { gid: context.gid })
      }
      return sheetsFinish(context, {
        action: 'find_replace',
        status: 'completed',
        verifiedBy: 'export',
        observed: 'changed',
        payload: {
          status: 'completed',
          verifiedBy: 'export',
          sheet: scope === 'all_sheets' ? undefined : activeSheet,
          gid: context.gid,
          find: findText,
          replace: replaceText,
          scope,
          replaceAll,
          replacedCount: verifyResult.value.replacedCells.length,
          replacedCells: verifyResult.value.replacedCells.slice(0, 20),
          recalculated: verifyResult.value.recalculated,
        },
      })
    } catch (error) {
      if (error?.code === 'SHEETS_COLLATERAL_CHANGE') {
        return sheetsFinish(context, {
          action: 'find_replace',
          status: 'failed',
          observed: 'changed',
          payload: {
            status: 'failed',
            verifiedBy: 'export',
            sheet: scope === 'all_sheets' ? undefined : activeSheet,
            gid: context.gid,
            find: findText,
            replace: replaceText,
            scope,
            failure: { code: 'SHEETS_COLLATERAL_CHANGE', stage: 'verify-collateral', message: error.message },
          },
        })
      }
      throw error
    }
  }, { deadlineMs: SHEETS_FIND_DEADLINE_MS })
}
