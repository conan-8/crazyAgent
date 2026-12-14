import {
  colLettersToIndex,
  indexToColLetters,
  parseA1Cell,
  parseXlsxSheet,
  parseXlsxWorkbookMeta,
  sheetsGid,
} from './sheets-ops.js'
import {
  checkCurrentTab,
  classifyDialogError,
  dismissOpenModal,
  dispatchInput,
  fetchSheetsExport,
  makeSheetsError,
  navigateToCell,
  navigateToTarget,
  probeSheets,
  recordStage,
  runSheetsMenuCommand,
  runSheetsTabAction,
  settleAndVerifyExport,
  SHEETS_KEYS,
  SHEETS_MODIFIER_CTRL,
  SHEETS_MODIFIER_META,
  sheetsFinish,
  switchSheetTab,
  waitSheets,
} from './sheets.js'

const SHEETS_STRUCTURE_DEADLINE_MS = 120_000

function parseColumnIndex(raw) {
  if (Number.isInteger(raw) && raw >= 1) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (/^\d+$/u.test(trimmed)) return Number(trimmed)
    return colLettersToIndex(trimmed)
  }
  return undefined
}

function rowHeightMatches(actual, expectedPx) {
  if (!Number.isFinite(actual)) return false
  return Math.abs(actual - expectedPx) <= 2.5 || Math.abs(actual - expectedPx * 0.75) <= 2.5
}

function colWidthMatches(actual, expectedPx) {
  if (!Number.isFinite(actual)) return false
  return Math.abs(actual - expectedPx) <= 2.5 || Math.abs(actual * 7.5 - expectedPx) <= 5 || Math.abs((actual * 7 + 5) - expectedPx) <= 5
}

function verifyRowShift(beforeXlsx, afterXlsx, { kind, boundary, delta }) {
  for (const [ref, cell] of beforeXlsx.cells.entries()) {
    if (!cell?.value && !cell?.formula) continue
    const parsed = parseA1Cell(ref)
    if (!parsed) continue
    if (kind === 'insert') {
      const expectedRow = parsed.row >= boundary ? parsed.row + delta : parsed.row
      const targetRef = `${indexToColLetters(parsed.col)}${expectedRow}`
      const actual = afterXlsx.cells.get(targetRef)
      if ((actual?.value ?? '') !== (cell.value ?? '')) {
        return `Expected row-shifted cell ${targetRef} to hold ${JSON.stringify(cell.value)}, got ${JSON.stringify(actual?.value ?? '')}`
      }
    } else if (kind === 'delete') {
      if (parsed.row >= boundary.start && parsed.row <= boundary.end) continue
      const expectedRow = parsed.row > boundary.end ? parsed.row - delta : parsed.row
      const targetRef = `${indexToColLetters(parsed.col)}${expectedRow}`
      const actual = afterXlsx.cells.get(targetRef)
      if ((actual?.value ?? '') !== (cell.value ?? '')) {
        return `Expected post-delete cell ${targetRef} to hold ${JSON.stringify(cell.value)}, got ${JSON.stringify(actual?.value ?? '')}`
      }
    }
  }
  if (kind === 'insert') {
    for (const [ref, cell] of afterXlsx.cells.entries()) {
      if (!cell?.value) continue
      const parsed = parseA1Cell(ref)
      if (parsed && parsed.row >= boundary && parsed.row < boundary + delta) {
        return `Inserted row cell ${ref} should be empty, found ${JSON.stringify(cell.value)}`
      }
    }
  }
  return null
}

function verifyColShift(beforeXlsx, afterXlsx, { kind, boundary, delta }) {
  for (const [ref, cell] of beforeXlsx.cells.entries()) {
    if (!cell?.value && !cell?.formula) continue
    const parsed = parseA1Cell(ref)
    if (!parsed) continue
    if (kind === 'insert') {
      const expectedCol = parsed.col >= boundary ? parsed.col + delta : parsed.col
      const targetRef = `${indexToColLetters(expectedCol)}${parsed.row}`
      const actual = afterXlsx.cells.get(targetRef)
      if ((actual?.value ?? '') !== (cell.value ?? '')) {
        return `Expected column-shifted cell ${targetRef} to hold ${JSON.stringify(cell.value)}, got ${JSON.stringify(actual?.value ?? '')}`
      }
    } else if (kind === 'delete') {
      if (parsed.col >= boundary.start && parsed.col <= boundary.end) continue
      const expectedCol = parsed.col > boundary.end ? parsed.col - delta : parsed.col
      const targetRef = `${indexToColLetters(expectedCol)}${parsed.row}`
      const actual = afterXlsx.cells.get(targetRef)
      if ((actual?.value ?? '') !== (cell.value ?? '')) {
        return `Expected post-delete cell ${targetRef} to hold ${JSON.stringify(cell.value)}, got ${JSON.stringify(actual?.value ?? '')}`
      }
    }
  }
  if (kind === 'insert') {
    for (const [ref, cell] of afterXlsx.cells.entries()) {
      if (!cell?.value) continue
      const parsed = parseA1Cell(ref)
      if (parsed && parsed.col >= boundary && parsed.col < boundary + delta) {
        return `Inserted column cell ${ref} should be empty, found ${JSON.stringify(cell.value)}`
      }
    }
  }
  return null
}

async function renameSheetTabUi(context, targetTab, newName) {
  const drop = await probeSheets(context, 'rename-tab-probe', 'sheetTabDropdown', { sheet: targetTab })
  if (!drop.present || !drop.dropdownPoint) {
    throw context.makeError('rename-tab-probe', 'SHEETS_CONTROL_UNAVAILABLE', `Sheet tab "${targetTab}" dropdown is unavailable`, context.mutationPossible)
  }
  await dispatchInput(context, 'rename-tab-menu', false, id => context.driver.trustedClick(id, drop.dropdownPoint.x, drop.dropdownPoint.y))
  const menu = await waitSheets(context, 'rename-tab-menu', 'dropdownMenu', { names: ['Rename'] }, state => state.open === true)
  if (!menu.point || menu.disabled) {
    await dispatchInput(context, 'rename-tab-esc', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
    throw context.makeError('rename-tab-menu', 'SHEETS_CONTROL_UNAVAILABLE', 'Sheet tab Rename action is unavailable', context.mutationPossible)
  }
  await dispatchInput(context, 'rename-tab-pick', false, id => context.driver.trustedClick(id, menu.point.x, menu.point.y))
  const inp = await waitSheets(context, 'rename-tab-input', 'sheetTabRenameInput', {}, state => state.open === true)
  if (inp.point && !inp.focused) {
    await dispatchInput(context, 'rename-tab-focus', false, id => context.driver.trustedClick(id, inp.point.x, inp.point.y))
  }
  const mod = context.isMac ? SHEETS_MODIFIER_META : SHEETS_MODIFIER_CTRL
  await dispatchInput(context, 'rename-tab-sel', true, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.A, mod, ['selectAll']))
  await dispatchInput(context, 'rename-tab-type', true, id => context.driver.insertTrustedText(id, newName))
  await dispatchInput(context, 'rename-tab-commit', true, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Enter, 0))
  await waitSheets(context, 'rename-tab-settle', 'sheetTabRenameInput', {}, state => !state.open)
}

/**
 * Guarded spreadsheet structural & sheet-tab operations (`structure`).
 */
export async function sheetsStructure(settings, args, driver) {
  const makeError = driver?.makeError ?? makeSheetsError
  if (args?.action !== 'structure') {
    throw makeError('validate', 'SHEETS_BAD_ACTION', 'sheets action must be structure', false)
  }
  const op = args?.operation
  if (typeof op !== 'string') {
    throw makeError('validate', 'SHEETS_BAD_ARGUMENTS', 'structure operation is required', false)
  }
  const requestedSheet = args.sheet === undefined ? undefined : String(args.sheet).trim()

  return runSheetsTabAction(settings, 'structure', driver, async context => {
    const startedAt = driver.now()
    const state = await probeSheets(context, 'preflight', 'state')
    if (state.readOnly && op !== 'switch_sheet') {
      throw makeError('preflight', 'SHEETS_READ_ONLY', 'This Google Sheet is view-only or comment-only; structural edits are disabled', false)
    }
    if (state.dialog?.open) {
      throw makeError('preflight', 'SHEETS_DIALOG_OPEN', `A modal dialog is open (${state.dialog.message || state.dialog.title || 'untitled'}); dismiss it first`, false)
    }
    if (op !== 'switch_sheet' && (!state.nameBox?.present || !state.formulaBar?.present)) {
      throw makeError('preflight', 'SHEETS_FORMULA_BAR_HIDDEN', 'The Name Box or Formula Bar is hidden (enable View > Show > Formula bar)', false)
    }
    if (op !== 'switch_sheet' && (state.inlineEditorActive || state.formulaBar?.focused)) {
      throw makeError('preflight', 'SHEETS_EDITOR_ACTIVE', 'A cell editor is currently active; press Enter or Escape before structural edits', false)
    }

    let activeSheet = state.activeSheet || (state.sheetTabs?.length === 1 ? state.sheetTabs[0].name : undefined)

    // Fast tab switching path.
    if (op === 'switch_sheet') {
      const targetSheet = String(args.target_sheet ?? '').trim()
      if (!targetSheet) throw makeError('validate', 'SHEETS_BAD_ARGUMENTS', 'target_sheet is required', false)
      if (activeSheet === targetSheet) {
        recordStage(context, 'totalMs', driver.now() - startedAt)
        return sheetsFinish(context, {
          action: 'structure',
          status: 'already_applied',
          verifiedBy: 'sheet-tab',
          observed: 'unchanged',
          payload: {
            status: 'already_applied',
            verifiedBy: 'sheet-tab',
            operation: op,
            sheet: targetSheet,
            gid: context.gid,
          },
        })
      }
      const switched = await switchSheetTab(context, state, targetSheet)
      const tabAfter = await probeSheets(context, 'switch-confirm', 'sheetTabs')
      if (tabAfter.activeSheet !== targetSheet) {
        throw makeError('switch-confirm', 'SHEETS_VERIFY_FAILED', `Active tab settled on ${JSON.stringify(tabAfter.activeSheet)} instead of ${JSON.stringify(targetSheet)}`, true)
      }
      recordStage(context, 'totalMs', driver.now() - startedAt)
      return sheetsFinish(context, {
        action: 'structure',
        status: 'completed',
        verifiedBy: 'sheet-tab',
        observed: 'changed',
        allowGidChange: true,
        payload: {
          status: 'completed',
          verifiedBy: 'sheet-tab',
          operation: op,
          sheet: switched,
          previousSheet: activeSheet,
          gid: context.gid,
          sheets: (tabAfter.sheetTabs ?? []).map(t => t.name),
        },
      })
    }

    if (requestedSheet !== undefined && requestedSheet !== activeSheet) {
      activeSheet = await switchSheetTab(context, state, requestedSheet)
    }

    const isSheetTabOp = ['add_sheet', 'rename_sheet', 'duplicate_sheet', 'delete_sheet'].includes(op)
    const baseStart = driver.now()
    const baseXlsxRes = await fetchSheetsExport(context, 'baseline-xlsx', 'xlsx', { cacheSource: 'read' })
    const beforeMeta = await parseXlsxWorkbookMeta(baseXlsxRes.bytes)
    let beforeXlsx
    if (!isSheetTabOp) {
      const probeName = activeSheet ?? (await probeSheets(context, 'baseline-sheet-name', 'sheetTabs')).activeSheet
      beforeXlsx = await parseXlsxSheet(baseXlsxRes.bytes, probeName)
      if (!activeSheet && beforeXlsx.sheetNames.length === 1) activeSheet = beforeXlsx.sheetNames[0]
    }
    recordStage(context, 'baselineExportMs', driver.now() - baseStart)

    // Sheet-level operations.
    if (isSheetTabOp) {
      const newName = args.new_name === undefined ? undefined : String(args.new_name).trim()
      const targetTab = (args.target_sheet === undefined ? undefined : String(args.target_sheet).trim()) ?? activeSheet ?? beforeMeta.sheetNames[0]

      if (op === 'add_sheet') {
        if (newName !== undefined && beforeMeta.sheetNames.includes(newName)) {
          throw makeError('preflight-tab', 'SHEETS_TAB_NAME_CONFLICT', `A sheet named ${JSON.stringify(newName)} already exists`, false)
        }
        driver.invalidateExportCache?.(context.initialUrl)
        const addBtn = await probeSheets(context, 'add-sheet-btn', 'addSheetButton')
        if (!addBtn.present || !addBtn.enabled || !addBtn.point) {
          throw makeError('add-sheet-btn', 'SHEETS_CONTROL_UNAVAILABLE', 'Add sheet button is unavailable', false)
        }
        await dispatchInput(context, 'add-sheet-click', true, id => context.driver.trustedClick(id, addBtn.point.x, addBtn.point.y))
        const afterTabs = await waitSheets(context, 'add-sheet-settle', 'sheetTabs', {}, tabs => (
          (tabs.sheetTabs?.length ?? 0) > (state.sheetTabs?.length ?? 0)
          || (tabs.activeSheet && !beforeMeta.sheetNames.includes(tabs.activeSheet))
        ))
        const currentUrl = await checkCurrentTab(context, 'add-sheet-tab', { allowGidChange: true })
        context.initialUrl = currentUrl.url
        context.gid = sheetsGid(currentUrl.url)
        let addedName = afterTabs.activeSheet
        if (newName !== undefined && addedName && addedName !== newName) {
          await renameSheetTabUi(context, addedName, newName)
          addedName = newName
        }
        const verified = await settleAndVerifyExport(context, async () => {
          const latestTab = await checkCurrentTab(context, 'add-sheet-verify-tab', { allowGidChange: true })
          context.initialUrl = latestTab.url
          context.gid = sheetsGid(latestTab.url)
          const res = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx', { allowGidChange: true })
          const meta = await parseXlsxWorkbookMeta(res.bytes)
          const ok = meta.sheetNames.length === beforeMeta.sheetNames.length + 1
            && (newName === undefined || meta.sheetNames.includes(newName))
          return ok ? { ok: true, value: meta } : { ok: false, sheetNames: meta.sheetNames }
        })
        recordStage(context, 'totalMs', driver.now() - startedAt)
        if (!verified.ok) {
          return sheetsFinish(context, {
            action: 'structure',
            status: 'failed',
            observed: 'unknown',
            allowGidChange: true,
            payload: {
              status: 'failed',
              verifiedBy: 'export',
              operation: op,
              sheet: addedName,
              gid: context.gid,
              failure: { code: 'SHEETS_VERIFY_FAILED', stage: 'verify-export', message: 'New sheet did not appear in Drive XLSX export' },
            },
          })
        }
        return sheetsFinish(context, {
          action: 'structure',
          status: 'completed',
          verifiedBy: 'export',
          observed: 'changed',
          allowGidChange: true,
          payload: {
            status: 'completed',
            verifiedBy: 'export',
            operation: op,
            sheet: addedName ?? verified.value.sheetNames.find(n => !beforeMeta.sheetNames.includes(n)),
            gid: context.gid,
            sheets: verified.value.sheetNames,
          },
        })
      }

      if (op === 'rename_sheet') {
        if (!targetTab || !beforeMeta.sheetNames.includes(targetTab)) {
          throw makeError('preflight-tab', 'SHEETS_SHEET_NOT_FOUND', `Sheet tab ${JSON.stringify(targetTab ?? '')} not found`, false)
        }
        if (targetTab === newName) {
          recordStage(context, 'totalMs', driver.now() - startedAt)
          return sheetsFinish(context, {
            action: 'structure',
            status: 'already_applied',
            verifiedBy: 'export',
            observed: 'unchanged',
            payload: { status: 'already_applied', verifiedBy: 'export', operation: op, sheet: newName, gid: context.gid, sheets: beforeMeta.sheetNames },
          })
        }
        if (beforeMeta.sheetNames.includes(newName)) {
          throw makeError('preflight-tab', 'SHEETS_TAB_NAME_CONFLICT', `A sheet named ${JSON.stringify(newName)} already exists`, false)
        }
        if (targetTab !== activeSheet) {
          activeSheet = await switchSheetTab(context, state, targetTab)
        }
        driver.invalidateExportCache?.(context.initialUrl)
        await renameSheetTabUi(context, targetTab, newName)
        const postDialog = await probeSheets(context, 'rename-post-dialog', 'dialog')
        if (postDialog.open) {
          const conflict = /already exists|invalid/iu.test(postDialog.message)
          await dismissOpenModal(context, 'rename-dialog-dismiss', postDialog)
          return sheetsFinish(context, {
            action: 'structure',
            status: 'failed',
            observed: 'unchanged',
            payload: {
              status: 'failed',
              verifiedBy: 'dialog',
              operation: op,
              sheet: targetTab,
              gid: context.gid,
              failure: { code: conflict ? 'SHEETS_TAB_NAME_CONFLICT' : 'SHEETS_DIALOG_OPEN', stage: 'rename-post-dialog', message: postDialog.message || postDialog.title },
            },
          })
        }
        const verified = await settleAndVerifyExport(context, async () => {
          const res = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx')
          const meta = await parseXlsxWorkbookMeta(res.bytes)
          const ok = meta.sheetNames.includes(newName) && !meta.sheetNames.includes(targetTab)
          return ok ? { ok: true, value: meta } : { ok: false, sheetNames: meta.sheetNames }
        })
        recordStage(context, 'totalMs', driver.now() - startedAt)
        if (!verified.ok) {
          return sheetsFinish(context, {
            action: 'structure',
            status: 'failed',
            observed: 'unknown',
            payload: {
              status: 'failed',
              verifiedBy: 'export',
              operation: op,
              sheet: targetTab,
              gid: context.gid,
              failure: { code: 'SHEETS_VERIFY_FAILED', stage: 'verify-export', message: `Renamed sheet ${JSON.stringify(newName)} not reflected in XLSX export` },
            },
          })
        }
        return sheetsFinish(context, {
          action: 'structure',
          status: 'completed',
          verifiedBy: 'export',
          observed: 'changed',
          payload: {
            status: 'completed',
            verifiedBy: 'export',
            operation: op,
            sheet: newName,
            previousSheet: targetTab,
            gid: context.gid,
            sheets: verified.value.sheetNames,
          },
        })
      }

      if (op === 'duplicate_sheet') {
        if (!targetTab || !beforeMeta.sheetNames.includes(targetTab)) {
          throw makeError('preflight-tab', 'SHEETS_SHEET_NOT_FOUND', `Sheet tab ${JSON.stringify(targetTab ?? '')} not found`, false)
        }
        if (newName !== undefined && beforeMeta.sheetNames.includes(newName)) {
          throw makeError('preflight-tab', 'SHEETS_TAB_NAME_CONFLICT', `A sheet named ${JSON.stringify(newName)} already exists`, false)
        }
        if (targetTab !== activeSheet) {
          activeSheet = await switchSheetTab(context, state, targetTab)
        }
        driver.invalidateExportCache?.(context.initialUrl)
        const drop = await probeSheets(context, 'dup-tab-probe', 'sheetTabDropdown', { sheet: targetTab })
        if (!drop.present || !drop.dropdownPoint) {
          throw makeError('dup-tab-probe', 'SHEETS_CONTROL_UNAVAILABLE', `Sheet tab "${targetTab}" dropdown unavailable`, false)
        }
        await dispatchInput(context, 'dup-tab-menu', false, id => context.driver.trustedClick(id, drop.dropdownPoint.x, drop.dropdownPoint.y))
        const menu = await waitSheets(context, 'dup-tab-menu', 'dropdownMenu', { names: ['Duplicate'] }, cur => cur.open === true)
        if (!menu.point || menu.disabled) {
          await dispatchInput(context, 'dup-tab-esc', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
          throw makeError('dup-tab-menu', 'SHEETS_CONTROL_UNAVAILABLE', 'Duplicate action unavailable on sheet tab menu', false)
        }
        await dispatchInput(context, 'dup-tab-pick', true, id => context.driver.trustedClick(id, menu.point.x, menu.point.y))
        const afterTabs = await waitSheets(context, 'dup-tab-settle', 'sheetTabs', {}, tabs => (
          (tabs.sheetTabs?.length ?? 0) > (state.sheetTabs?.length ?? 0)
          || (tabs.activeSheet && !beforeMeta.sheetNames.includes(tabs.activeSheet))
        ))
        const currentUrl = await checkCurrentTab(context, 'dup-tab-check', { allowGidChange: true })
        context.initialUrl = currentUrl.url
        context.gid = sheetsGid(currentUrl.url)
        let dupName = afterTabs.activeSheet
        if (newName !== undefined && dupName && dupName !== newName) {
          await renameSheetTabUi(context, dupName, newName)
          dupName = newName
        }
        const verified = await settleAndVerifyExport(context, async () => {
          const latestTab = await checkCurrentTab(context, 'dup-tab-verify-tab', { allowGidChange: true })
          context.initialUrl = latestTab.url
          context.gid = sheetsGid(latestTab.url)
          const res = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx', { allowGidChange: true })
          const meta = await parseXlsxWorkbookMeta(res.bytes)
          const ok = meta.sheetNames.length === beforeMeta.sheetNames.length + 1
            && (newName === undefined || meta.sheetNames.includes(newName))
          return ok ? { ok: true, value: meta } : { ok: false, sheetNames: meta.sheetNames }
        })
        recordStage(context, 'totalMs', driver.now() - startedAt)
        if (!verified.ok) {
          return sheetsFinish(context, {
            action: 'structure',
            status: 'failed',
            observed: 'unknown',
            allowGidChange: true,
            payload: {
              status: 'failed',
              verifiedBy: 'export',
              operation: op,
              sheet: dupName,
              gid: context.gid,
              failure: { code: 'SHEETS_VERIFY_FAILED', stage: 'verify-export', message: 'Duplicated sheet not reflected in XLSX export' },
            },
          })
        }
        return sheetsFinish(context, {
          action: 'structure',
          status: 'completed',
          verifiedBy: 'export',
          observed: 'changed',
          allowGidChange: true,
          payload: {
            status: 'completed',
            verifiedBy: 'export',
            operation: op,
            sheet: dupName ?? verified.value.sheetNames.find(n => !beforeMeta.sheetNames.includes(n)),
            sourceSheet: targetTab,
            gid: context.gid,
            sheets: verified.value.sheetNames,
          },
        })
      }

      if (op === 'delete_sheet') {
        if (beforeMeta.sheetNames.length <= 1) {
          throw makeError('preflight-tab', 'SHEETS_LAST_SHEET', 'Cannot delete the only remaining worksheet in the spreadsheet', false)
        }
        if (!targetTab || !beforeMeta.sheetNames.includes(targetTab)) {
          throw makeError('preflight-tab', 'SHEETS_SHEET_NOT_FOUND', `Sheet tab ${JSON.stringify(targetTab ?? '')} not found`, false)
        }
        if (targetTab !== activeSheet) {
          activeSheet = await switchSheetTab(context, state, targetTab)
        }
        driver.invalidateExportCache?.(context.initialUrl)
        const drop = await probeSheets(context, 'del-tab-probe', 'sheetTabDropdown', { sheet: targetTab })
        if (!drop.present || !drop.dropdownPoint) {
          throw makeError('del-tab-probe', 'SHEETS_CONTROL_UNAVAILABLE', `Sheet tab "${targetTab}" dropdown unavailable`, false)
        }
        await dispatchInput(context, 'del-tab-menu', false, id => context.driver.trustedClick(id, drop.dropdownPoint.x, drop.dropdownPoint.y))
        const menu = await waitSheets(context, 'del-tab-menu', 'dropdownMenu', { names: ['Delete'] }, cur => cur.open === true)
        if (!menu.point || menu.disabled) {
          await dispatchInput(context, 'del-tab-esc', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
          throw makeError('del-tab-menu', 'SHEETS_CONTROL_UNAVAILABLE', 'Delete action unavailable on sheet tab menu', false)
        }
        await dispatchInput(context, 'del-tab-pick', true, id => context.driver.trustedClick(id, menu.point.x, menu.point.y))
        const confirmDlg = await waitSheets(context, 'del-tab-confirm', 'dialog', {}, dlg => dlg.open === true).catch(() => ({ open: false }))
        if (confirmDlg.open) {
          const clickPt = confirmDlg.confirmPoint ?? confirmDlg.dismissPoint
          if (!clickPt) {
            throw makeError('del-tab-confirm', 'SHEETS_CONTROL_UNAVAILABLE', 'Delete confirmation OK button unavailable', true)
          }
          await dispatchInput(context, 'del-tab-confirm', true, id => context.driver.trustedClick(id, clickPt.x, clickPt.y))
          await waitSheets(context, 'del-tab-confirm-close', 'dialog', {}, dlg => !dlg.open)
        }
        const currentUrl = await checkCurrentTab(context, 'del-tab-check', { allowGidChange: true })
        context.initialUrl = currentUrl.url
        context.gid = sheetsGid(currentUrl.url)
        const verified = await settleAndVerifyExport(context, async () => {
          const latestTab = await checkCurrentTab(context, 'del-tab-verify-tab', { allowGidChange: true })
          context.initialUrl = latestTab.url
          context.gid = sheetsGid(latestTab.url)
          const res = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx', { allowGidChange: true })
          const meta = await parseXlsxWorkbookMeta(res.bytes)
          const ok = !meta.sheetNames.includes(targetTab) && meta.sheetNames.length === beforeMeta.sheetNames.length - 1
          return ok ? { ok: true, value: meta } : { ok: false, sheetNames: meta.sheetNames }
        })
        recordStage(context, 'totalMs', driver.now() - startedAt)
        if (!verified.ok) {
          return sheetsFinish(context, {
            action: 'structure',
            status: 'failed',
            observed: 'unknown',
            allowGidChange: true,
            payload: {
              status: 'failed',
              verifiedBy: 'export',
              operation: op,
              deletedSheet: targetTab,
              gid: context.gid,
              failure: { code: 'SHEETS_VERIFY_FAILED', stage: 'verify-export', message: `Deleted sheet ${JSON.stringify(targetTab)} still appears in XLSX export` },
            },
          })
        }
        return sheetsFinish(context, {
          action: 'structure',
          status: 'completed',
          verifiedBy: 'export',
          observed: 'changed',
          allowGidChange: true,
          payload: {
            status: 'completed',
            verifiedBy: 'export',
            operation: op,
            deletedSheet: targetTab,
            sheet: verified.value.sheetNames[0],
            gid: context.gid,
            sheets: verified.value.sheetNames,
          },
        })
      }
    }

    // Worksheet grid structure operations: freeze, rows, columns.
    if (op === 'freeze') {
      const targetRows = args.rows !== undefined ? args.rows : beforeXlsx.frozen.rows
      const targetCols = args.columns !== undefined ? args.columns : beforeXlsx.frozen.columns
      if (beforeXlsx.frozen.rows === targetRows && beforeXlsx.frozen.columns === targetCols) {
        recordStage(context, 'totalMs', driver.now() - startedAt)
        return sheetsFinish(context, {
          action: 'structure',
          status: 'already_applied',
          verifiedBy: 'export',
          observed: 'unchanged',
          payload: {
            status: 'already_applied',
            verifiedBy: 'export',
            operation: op,
            sheet: activeSheet,
            gid: context.gid,
            frozen: beforeXlsx.frozen,
          },
        })
      }
      driver.invalidateExportCache?.(context.initialUrl)
      if (args.rows !== undefined && targetRows !== beforeXlsx.frozen.rows) {
        if (targetRows > 2) {
          await navigateToCell(context, `A${targetRows}`, 'freeze-row-nav')
          await runSheetsMenuCommand(context, 'freeze-rows', 'Freeze up to row', [`Up to row ${targetRows}`, 'Up to current row'], { contains: true })
        } else if (targetRows === 0) {
          await runSheetsMenuCommand(context, 'freeze-rows', 'Freeze no rows', ['No rows'], { contains: true })
        } else if (targetRows === 1) {
          await runSheetsMenuCommand(context, 'freeze-rows', 'Freeze 1 row', ['1 row'], { contains: true })
        } else {
          await runSheetsMenuCommand(context, 'freeze-rows', 'Freeze 2 rows', ['2 rows'], { contains: true })
        }
      }
      if (args.columns !== undefined && targetCols !== beforeXlsx.frozen.columns) {
        if (targetCols > 2) {
          await navigateToCell(context, `${indexToColLetters(targetCols)}1`, 'freeze-col-nav')
          await runSheetsMenuCommand(context, 'freeze-cols', 'Freeze up to column', [`Up to column ${indexToColLetters(targetCols)}`, 'Up to current column'], { contains: true })
        } else if (targetCols === 0) {
          await runSheetsMenuCommand(context, 'freeze-cols', 'Freeze no columns', ['No columns'], { contains: true })
        } else if (targetCols === 1) {
          await runSheetsMenuCommand(context, 'freeze-cols', 'Freeze 1 column', ['1 column'], { contains: true })
        } else {
          await runSheetsMenuCommand(context, 'freeze-cols', 'Freeze 2 columns', ['2 columns'], { contains: true })
        }
      }
      const verified = await settleAndVerifyExport(context, async () => {
        const res = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx')
        const after = await parseXlsxSheet(res.bytes, activeSheet)
        const ok = after.frozen.rows === targetRows && after.frozen.columns === targetCols
        return ok ? { ok: true, value: after } : { ok: false, frozen: after.frozen }
      })
      recordStage(context, 'totalMs', driver.now() - startedAt)
      if (!verified.ok) {
        return sheetsFinish(context, {
          action: 'structure',
          status: 'failed',
          observed: 'unknown',
          payload: {
            status: 'failed',
            verifiedBy: 'export',
            operation: op,
            sheet: activeSheet,
            gid: context.gid,
            failure: { code: 'SHEETS_VERIFY_FAILED', stage: 'verify-export', message: `Expected frozen=${JSON.stringify({ rows: targetRows, columns: targetCols })}, got ${JSON.stringify(verified.last?.frozen)}` },
          },
        })
      }
      return sheetsFinish(context, {
        action: 'structure',
        status: 'completed',
        verifiedBy: 'export',
        observed: 'changed',
        payload: {
          status: 'completed',
          verifiedBy: 'export',
          operation: op,
          sheet: activeSheet,
          gid: context.gid,
          frozen: verified.value.frozen,
        },
      })
    }

    if (op === 'insert_rows' || op === 'delete_rows' || op === 'resize_rows') {
      if (op === 'insert_rows') {
        const index = args.index
        const count = args.count ?? 1
        const position = args.position ?? 'above'
        const boundary = position === 'above' ? index : index + 1
        driver.invalidateExportCache?.(context.initialUrl)
        await navigateToTarget(context, `${index}:${index + count - 1}`, 'ins-rows-nav')
        const query = position === 'above'
          ? `Insert ${count} ${count === 1 ? 'row' : 'rows'} above`
          : `Insert ${count} ${count === 1 ? 'row' : 'rows'} below`
        await runSheetsMenuCommand(context, 'ins-rows-menu', query, [query, position === 'above' ? 'above' : 'below'], { contains: true })
        const verified = await settleAndVerifyExport(context, async () => {
          const res = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx')
          const after = await parseXlsxSheet(res.bytes, activeSheet)
          const err = verifyRowShift(beforeXlsx, after, { kind: 'insert', boundary, delta: count })
          return err ? { ok: false, message: err } : { ok: true, value: after }
        })
        recordStage(context, 'totalMs', driver.now() - startedAt)
        if (!verified.ok) {
          return sheetsFinish(context, {
            action: 'structure',
            status: 'failed',
            observed: 'unknown',
            payload: { status: 'failed', verifiedBy: 'export', operation: op, sheet: activeSheet, gid: context.gid, failure: { code: 'SHEETS_VERIFY_FAILED', stage: 'verify-export', message: verified.last?.message ?? 'Row insert verification failed' } },
          })
        }
        return sheetsFinish(context, {
          action: 'structure',
          status: 'completed',
          verifiedBy: 'export',
          observed: 'changed',
          payload: { status: 'completed', verifiedBy: 'export', operation: op, sheet: activeSheet, gid: context.gid, index, count, position },
        })
      }

      if (op === 'delete_rows') {
        const start = args.start
        const end = args.end
        const delta = end - start + 1
        driver.invalidateExportCache?.(context.initialUrl)
        await navigateToTarget(context, `${start}:${end}`, 'del-rows-nav')
        await runSheetsMenuCommand(context, 'del-rows-menu', 'Delete row', ['Delete row'], { contains: true })
        const postDialog = await probeSheets(context, 'del-rows-dialog', 'dialog')
        if (postDialog.open) {
          const classified = classifyDialogError(postDialog)
          await dismissOpenModal(context, 'del-rows-dismiss', postDialog)
          return sheetsFinish(context, {
            action: 'structure',
            status: 'failed',
            observed: 'unchanged',
            payload: { status: 'failed', verifiedBy: 'dialog', operation: op, sheet: activeSheet, gid: context.gid, failure: { code: classified.code, stage: 'post-dialog', message: classified.message } },
          })
        }
        const verified = await settleAndVerifyExport(context, async () => {
          const res = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx')
          const after = await parseXlsxSheet(res.bytes, activeSheet)
          const err = verifyRowShift(beforeXlsx, after, { kind: 'delete', boundary: { start, end }, delta })
          return err ? { ok: false, message: err } : { ok: true, value: after }
        })
        recordStage(context, 'totalMs', driver.now() - startedAt)
        if (!verified.ok) {
          return sheetsFinish(context, {
            action: 'structure',
            status: 'failed',
            observed: 'unknown',
            payload: { status: 'failed', verifiedBy: 'export', operation: op, sheet: activeSheet, gid: context.gid, failure: { code: 'SHEETS_VERIFY_FAILED', stage: 'verify-export', message: verified.last?.message ?? 'Row deletion verification failed' } },
          })
        }
        return sheetsFinish(context, {
          action: 'structure',
          status: 'completed',
          verifiedBy: 'export',
          observed: 'changed',
          payload: { status: 'completed', verifiedBy: 'export', operation: op, sheet: activeSheet, gid: context.gid, start, end, count: delta },
        })
      }

      // resize_rows
      const start = args.start
      const end = args.end
      const pixels = args.pixels
      let allMatch = true
      for (let r = start; r <= end; r += 1) {
        if (!rowHeightMatches(beforeXlsx.rowHeights.get(r), pixels)) {
          allMatch = false
          break
        }
      }
      if (allMatch) {
        recordStage(context, 'totalMs', driver.now() - startedAt)
        return sheetsFinish(context, {
          action: 'structure',
          status: 'already_applied',
          verifiedBy: 'export',
          observed: 'unchanged',
          payload: { status: 'already_applied', verifiedBy: 'export', operation: op, sheet: activeSheet, gid: context.gid, start, end, pixels },
        })
      }
      driver.invalidateExportCache?.(context.initialUrl)
      await navigateToTarget(context, `${start}:${end}`, 'resize-rows-nav')
      await runSheetsMenuCommand(context, 'resize-rows-menu', 'Resize row', ['Resize row', 'Resize rows'], { contains: true })
      const dlg = await waitSheets(context, 'resize-rows-dlg', 'resizeDialog', {}, cur => cur.open === true)
      if (!dlg.specifyChecked && dlg.specifyPoint) {
        await dispatchInput(context, 'resize-rows-spec', false, id => context.driver.trustedClick(id, dlg.specifyPoint.x, dlg.specifyPoint.y))
      }
      if (!dlg.inputPoint || !dlg.okPoint) {
        throw makeError('resize-rows-dlg', 'SHEETS_CONTROL_UNAVAILABLE', 'Resize rows dialog input or OK button unavailable', context.mutationPossible)
      }
      await dispatchInput(context, 'resize-rows-focus', false, id => context.driver.trustedClick(id, dlg.inputPoint.x, dlg.inputPoint.y))
      const mod = context.isMac ? SHEETS_MODIFIER_META : SHEETS_MODIFIER_CTRL
      await dispatchInput(context, 'resize-rows-sel', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.A, mod, ['selectAll']))
      await dispatchInput(context, 'resize-rows-type', true, id => context.driver.insertTrustedText(id, String(pixels)))
      await dispatchInput(context, 'resize-rows-ok', true, id => context.driver.trustedClick(id, dlg.okPoint.x, dlg.okPoint.y))
      await waitSheets(context, 'resize-rows-close', 'resizeDialog', {}, cur => !cur.open)
      const verified = await settleAndVerifyExport(context, async () => {
        const res = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx')
        const after = await parseXlsxSheet(res.bytes, activeSheet)
        for (let r = start; r <= end; r += 1) {
          if (!rowHeightMatches(after.rowHeights.get(r), pixels)) {
            return { ok: false, message: `Row ${r} height ${after.rowHeights.get(r) ?? 'unset'} did not match ${pixels}px` }
          }
        }
        return { ok: true, value: after }
      })
      recordStage(context, 'totalMs', driver.now() - startedAt)
      if (!verified.ok) {
        return sheetsFinish(context, {
          action: 'structure',
          status: 'failed',
          observed: 'unknown',
          payload: { status: 'failed', verifiedBy: 'export', operation: op, sheet: activeSheet, gid: context.gid, failure: { code: 'SHEETS_VERIFY_FAILED', stage: 'verify-export', message: verified.last?.message ?? 'Resize rows verification failed' } },
        })
      }
      return sheetsFinish(context, {
        action: 'structure',
        status: 'completed',
        verifiedBy: 'export',
        observed: 'changed',
        payload: { status: 'completed', verifiedBy: 'export', operation: op, sheet: activeSheet, gid: context.gid, start, end, pixels },
      })
    }

    if (op === 'insert_columns' || op === 'delete_columns' || op === 'resize_columns') {
      if (op === 'insert_columns') {
        const colIdx = parseColumnIndex(args.index)
        const count = args.count ?? 1
        const position = args.position ?? 'left'
        const boundary = position === 'left' ? colIdx : colIdx + 1
        driver.invalidateExportCache?.(context.initialUrl)
        await navigateToTarget(context, `${indexToColLetters(colIdx)}:${indexToColLetters(colIdx + count - 1)}`, 'ins-cols-nav')
        const query = position === 'left'
          ? `Insert ${count} ${count === 1 ? 'column' : 'columns'} left`
          : `Insert ${count} ${count === 1 ? 'column' : 'columns'} right`
        await runSheetsMenuCommand(context, 'ins-cols-menu', query, [query, position === 'left' ? 'left' : 'right'], { contains: true })
        const verified = await settleAndVerifyExport(context, async () => {
          const res = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx')
          const after = await parseXlsxSheet(res.bytes, activeSheet)
          const err = verifyColShift(beforeXlsx, after, { kind: 'insert', boundary, delta: count })
          return err ? { ok: false, message: err } : { ok: true, value: after }
        })
        recordStage(context, 'totalMs', driver.now() - startedAt)
        if (!verified.ok) {
          return sheetsFinish(context, {
            action: 'structure',
            status: 'failed',
            observed: 'unknown',
            payload: { status: 'failed', verifiedBy: 'export', operation: op, sheet: activeSheet, gid: context.gid, failure: { code: 'SHEETS_VERIFY_FAILED', stage: 'verify-export', message: verified.last?.message ?? 'Column insert verification failed' } },
          })
        }
        return sheetsFinish(context, {
          action: 'structure',
          status: 'completed',
          verifiedBy: 'export',
          observed: 'changed',
          payload: { status: 'completed', verifiedBy: 'export', operation: op, sheet: activeSheet, gid: context.gid, column: indexToColLetters(colIdx), count, position },
        })
      }

      if (op === 'delete_columns') {
        const start = parseColumnIndex(args.start)
        const end = parseColumnIndex(args.end)
        const delta = end - start + 1
        driver.invalidateExportCache?.(context.initialUrl)
        await navigateToTarget(context, `${indexToColLetters(start)}:${indexToColLetters(end)}`, 'del-cols-nav')
        await runSheetsMenuCommand(context, 'del-cols-menu', 'Delete column', ['Delete column'], { contains: true })
        const postDialog = await probeSheets(context, 'del-cols-dialog', 'dialog')
        if (postDialog.open) {
          const classified = classifyDialogError(postDialog)
          await dismissOpenModal(context, 'del-cols-dismiss', postDialog)
          return sheetsFinish(context, {
            action: 'structure',
            status: 'failed',
            observed: 'unchanged',
            payload: { status: 'failed', verifiedBy: 'dialog', operation: op, sheet: activeSheet, gid: context.gid, failure: { code: classified.code, stage: 'post-dialog', message: classified.message } },
          })
        }
        const verified = await settleAndVerifyExport(context, async () => {
          const res = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx')
          const after = await parseXlsxSheet(res.bytes, activeSheet)
          const err = verifyColShift(beforeXlsx, after, { kind: 'delete', boundary: { start, end }, delta })
          return err ? { ok: false, message: err } : { ok: true, value: after }
        })
        recordStage(context, 'totalMs', driver.now() - startedAt)
        if (!verified.ok) {
          return sheetsFinish(context, {
            action: 'structure',
            status: 'failed',
            observed: 'unknown',
            payload: { status: 'failed', verifiedBy: 'export', operation: op, sheet: activeSheet, gid: context.gid, failure: { code: 'SHEETS_VERIFY_FAILED', stage: 'verify-export', message: verified.last?.message ?? 'Column deletion verification failed' } },
          })
        }
        return sheetsFinish(context, {
          action: 'structure',
          status: 'completed',
          verifiedBy: 'export',
          observed: 'changed',
          payload: { status: 'completed', verifiedBy: 'export', operation: op, sheet: activeSheet, gid: context.gid, start: indexToColLetters(start), end: indexToColLetters(end), count: delta },
        })
      }

      // resize_columns
      const start = parseColumnIndex(args.start)
      const end = parseColumnIndex(args.end)
      const pixels = args.pixels
      let allMatch = true
      for (let c = start; c <= end; c += 1) {
        if (!colWidthMatches(beforeXlsx.colWidths.get(c), pixels)) {
          allMatch = false
          break
        }
      }
      if (allMatch) {
        recordStage(context, 'totalMs', driver.now() - startedAt)
        return sheetsFinish(context, {
          action: 'structure',
          status: 'already_applied',
          verifiedBy: 'export',
          observed: 'unchanged',
          payload: { status: 'already_applied', verifiedBy: 'export', operation: op, sheet: activeSheet, gid: context.gid, start: indexToColLetters(start), end: indexToColLetters(end), pixels },
        })
      }
      driver.invalidateExportCache?.(context.initialUrl)
      await navigateToTarget(context, `${indexToColLetters(start)}:${indexToColLetters(end)}`, 'resize-cols-nav')
      await runSheetsMenuCommand(context, 'resize-cols-menu', 'Resize column', ['Resize column', 'Resize columns'], { contains: true })
      const dlg = await waitSheets(context, 'resize-cols-dlg', 'resizeDialog', {}, cur => cur.open === true)
      if (!dlg.specifyChecked && dlg.specifyPoint) {
        await dispatchInput(context, 'resize-cols-spec', false, id => context.driver.trustedClick(id, dlg.specifyPoint.x, dlg.specifyPoint.y))
      }
      if (!dlg.inputPoint || !dlg.okPoint) {
        throw makeError('resize-cols-dlg', 'SHEETS_CONTROL_UNAVAILABLE', 'Resize columns dialog input or OK button unavailable', context.mutationPossible)
      }
      await dispatchInput(context, 'resize-cols-focus', false, id => context.driver.trustedClick(id, dlg.inputPoint.x, dlg.inputPoint.y))
      const mod = context.isMac ? SHEETS_MODIFIER_META : SHEETS_MODIFIER_CTRL
      await dispatchInput(context, 'resize-cols-sel', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.A, mod, ['selectAll']))
      await dispatchInput(context, 'resize-cols-type', true, id => context.driver.insertTrustedText(id, String(pixels)))
      await dispatchInput(context, 'resize-cols-ok', true, id => context.driver.trustedClick(id, dlg.okPoint.x, dlg.okPoint.y))
      await waitSheets(context, 'resize-cols-close', 'resizeDialog', {}, cur => !cur.open)
      const verified = await settleAndVerifyExport(context, async () => {
        const res = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx')
        const after = await parseXlsxSheet(res.bytes, activeSheet)
        for (let c = start; c <= end; c += 1) {
          if (!colWidthMatches(after.colWidths.get(c), pixels)) {
            return { ok: false, message: `Column ${indexToColLetters(c)} width ${after.colWidths.get(c) ?? 'unset'} did not match ${pixels}px` }
          }
        }
        return { ok: true, value: after }
      })
      recordStage(context, 'totalMs', driver.now() - startedAt)
      if (!verified.ok) {
        return sheetsFinish(context, {
          action: 'structure',
          status: 'failed',
          observed: 'unknown',
          payload: { status: 'failed', verifiedBy: 'export', operation: op, sheet: activeSheet, gid: context.gid, failure: { code: 'SHEETS_VERIFY_FAILED', stage: 'verify-export', message: verified.last?.message ?? 'Resize columns verification failed' } },
        })
      }
      return sheetsFinish(context, {
        action: 'structure',
        status: 'completed',
        verifiedBy: 'export',
        observed: 'changed',
        payload: { status: 'completed', verifiedBy: 'export', operation: op, sheet: activeSheet, gid: context.gid, start: indexToColLetters(start), end: indexToColLetters(end), pixels },
      })
    }

    throw makeError('validate', 'SHEETS_BAD_ARGUMENTS', `Unsupported structure operation: ${op}`, false)
  }, { deadlineMs: SHEETS_STRUCTURE_DEADLINE_MS })
}
