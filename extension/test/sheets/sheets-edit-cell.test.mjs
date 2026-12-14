import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { sheetsEditCell } from '../../sidepanel/sheets.js'
import { colLettersToIndex, parseA1Cell } from '../../sidepanel/sheets-ops.js'

const BASE_URL = 'https://docs.google.com/spreadsheets/d/sheet_test_1/edit?gid=0#gid=0'

function buildSimpleXlsx({ sheetName = 'Sheet1', cells = {} } = {}) {
  const utf8 = new TextEncoder()
  const cellXml = Object.entries(cells).map(([ref, spec]) => {
    const formula = spec.formula ? `<f>${spec.formula.replace(/^=/u, '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;')}</f>` : spec.hasFormulaTag ? '<f t="shared" si="0"/>' : ''
    const type = spec.type ?? (formula ? 'n' : Number.isFinite(Number(spec.value)) && spec.value !== '' ? 'n' : 'inlineStr')
    if (type === 'inlineStr') {
      const escaped = String(spec.value ?? '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;')
      return `<c r="${ref}" t="inlineStr"><is><t>${escaped}</t></is></c>`
    }
    return `<c r="${ref}" t="${type}">${formula}<v>${String(spec.value ?? '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;')}</v></c>`
  }).join('')
  const entries = [
    { name: 'xl/workbook.xml', content: `<workbook><sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', content: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>' },
    { name: 'xl/worksheets/sheet1.xml', content: `<worksheet><sheetData><row r="1">${cellXml}</row></sheetData></worksheet>` },
  ]
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const entry of entries) {
    const nameBytes = utf8.encode(entry.name)
    const compressed = deflateRawSync(utf8.encode(entry.content))
    const rawLen = utf8.encode(entry.content).length
    const local = Buffer.alloc(30 + nameBytes.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(rawLen, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    Buffer.from(nameBytes).copy(local, 30)
    const cd = Buffer.alloc(46 + nameBytes.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(8, 10)
    cd.writeUInt32LE(compressed.length, 20)
    cd.writeUInt32LE(rawLen, 24)
    cd.writeUInt16LE(nameBytes.length, 28)
    cd.writeUInt32LE(offset, 42)
    Buffer.from(nameBytes).copy(cd, 46)
    localParts.push(local, compressed)
    centralParts.push(cd)
    offset += local.length + compressed.length
  }
  const cdBuffer = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  const combined = Buffer.concat([...localParts, cdBuffer, eocd])
  return combined.buffer.slice(combined.byteOffset, combined.byteOffset + combined.byteLength)
}

function serializeCsv(rawCells) {
  const maxRow = Object.keys(rawCells).reduce((acc, k) => Math.max(acc, parseA1Cell(k)?.row ?? 0), 1)
  const maxCol = Object.keys(rawCells).reduce((acc, k) => Math.max(acc, colLettersToIndex(parseA1Cell(k)?.colLetters ?? 'A') ?? 1), 1)
  const rows = []
  for (let r = 0; r < maxRow; r += 1) {
    const row = []
    for (let c = 0; c < maxCol; c += 1) {
      let n = c + 1
      let col = ''
      while (n > 0) {
        col = String.fromCharCode(65 + ((n - 1) % 26)) + col
        n = Math.floor((n - 1) / 26)
      }
      const val = String(rawCells[`${col}${r + 1}`] ?? '')
      row.push(/[",\n\r]/u.test(val) ? `"${val.replace(/"/gu, '""')}"` : val)
    }
    rows.push(row.join(','))
  }
  return rows.join('\n')
}

function fakeSheetsDriver(options = {}) {
  const points = {
    nameBox: { x: 20, y: 10 },
    formulaBar: { x: 120, y: 10 },
    allSheets: { x: 15, y: 500 },
    dismissDialog: { x: 400, y: 300 },
    sheetSummary: { x: 90, y: 500 },
    menuArchive: { x: 30, y: 450 },
  }
  const initialCells = { ...(options.initialCells ?? { A1: 'Old', B1: '10', B2: '20', B3: '=SUM(B1:B2)' }) }
  const initialDisplay = { ...(options.initialDisplay ?? { A1: 'Old', B1: '10', B2: '20', B3: '30' }) }
  const merges = options.merges ?? { C5: 'C5:D6', D6: 'C5:D6', D5: 'C5:D6', C6: 'C5:D6' }

  const state = {
    url: options.url ?? BASE_URL,
    gid: options.gid ?? '0',
    activeSheet: options.activeSheet ?? 'Sheet1',
    visibleTabs: options.visibleTabs ?? [
      { name: 'Sheet1', gid: '0', point: { x: 50, y: 500 }, hitVisible: true },
      { name: 'Summary', gid: '123', point: points.sheetSummary, hitVisible: true },
    ],
    allMenuTabs: options.allMenuTabs ?? [
      { name: 'Sheet1', gid: '0', disabled: false, hitVisible: true, point: { x: 30, y: 410 } },
      { name: 'Summary', gid: '123', disabled: false, hitVisible: true, point: { x: 30, y: 430 } },
      { name: 'Archive', gid: '456', disabled: false, hitVisible: true, point: points.menuArchive },
    ],
    allSheetsMenuOpen: false,
    readOnly: options.readOnly ?? false,
    nameBoxPresent: options.nameBoxPresent ?? true,
    formulaBarPresent: options.formulaBarPresent ?? true,
    inlineEditorActive: options.inlineEditorActive ?? false,
    selectedCell: options.selectedCell ?? 'A1',
    nameBoxValue: options.selectedCell ?? 'A1',
    nameBoxFocused: false,
    formulaBarFocused: options.formulaBarInitiallyFocused ?? false,
    formulaBarSelectAll: false,
    formulaBarDraft: initialCells[options.selectedCell ?? 'A1'] ?? '',
    dialog: options.initialDialog ?? { open: false },
    saveStatus: options.saveStatus ?? { ok: true, available: true, label: 'Spreadsheet status: Saved to Drive', saved: true, saving: false },
    cells: initialCells,
    display: initialDisplay,
    exportedDisplay: options.initialExportDisplay ?? { ...initialDisplay },
    exportedXlsx: options.initialExportXlsx ?? {},
    postCommitDialog: options.postCommitDialog,
    verifyDelayExports: options.verifyDelayExports ?? 0,
  }

  const events = []
  let now = 1_000
  let exportVerifyCalls = 0
  let staleCheckCounter = 0
  const tab = { id: 9, title: 'Sheet Test - Google Sheets', url: state.url }

  const abortCtrl = options.abortController
  const syncDisplay = () => {
    const val = state.formulaBarDraft
    if (options.rejectCommitWithDialog) {
      state.dialog = options.rejectCommitWithDialog
      state.formulaBarFocused = false
      return
    }
    state.cells[state.selectedCell] = val
    let shown = val
    if (val.startsWith("'")) shown = val.slice(1)
    else if (val === '=SUM(B1:B2)') {
      shown = String((Number(state.cells.B1 || 0) || 0) + (Number(state.cells.B2 || 0) || 0))
    } else if (val === '=1/0') {
      shown = '#DIV/0!'
    }
    state.display[state.selectedCell] = shown
    if (options.recalcB3To !== undefined && state.selectedCell === 'B1') {
      state.display.B3 = options.recalcB3To
    }
    if (options.collateralCell && state.selectedCell === 'A1') {
      state.display[options.collateralCell.cell] = options.collateralCell.value
      if (options.collateralCell.formulaInXlsx) {
        state.exportedXlsx[options.collateralCell.cell] = {
          formula: '=SUM(A1:A2)',
          hasFormulaTag: true,
          value: options.collateralCell.value,
          type: 'n',
        }
      }
    }
    if (options.skipCsvUpdate !== true && state.verifyDelayExports <= 0) {
      state.exportedDisplay = { ...state.display }
    }
    if (val.startsWith('=')) {
      state.exportedXlsx[state.selectedCell] = {
        formula: val,
        hasFormulaTag: true,
        value: shown,
        type: shown.startsWith('#') ? 'e' : 'n',
      }
    }
    // Real Google Sheets moves selection down 1 row on Enter.
    const parsed = parseA1Cell(state.selectedCell)
    if (parsed) {
      const next = `${parsed.colLetters}${parsed.rowNumber + 1}`
      state.selectedCell = next
      state.nameBoxValue = merges[next] ?? next
      state.formulaBarDraft = state.cells[next] ?? ''
    }
    state.formulaBarFocused = false
  }

  return {
    state,
    events,
    driver: {
      now: () => now,
      sleep: async ms => { now += ms },
      assertCommandActive: signal => {
        if (signal?.aborted) {
          const e = new Error('aborted')
          e.code = 'COMMAND_ABORTED'
          throw e
        }
      },
      isMac: () => options.mac === true,
      getWindowId: async () => 1,
      getActiveTab: async () => ({ ...tab, url: state.url }),
      getTab: async () => {
        staleCheckCounter += 1
        if (options.staleOnCheck === staleCheckCounter) {
          return { ...tab, url: 'https://docs.google.com/spreadsheets/d/different/edit#gid=0' }
        }
        return { ...tab, url: state.url }
      },
      withDebugger: async (_tabId, fn) => fn(),
      trustedClick: async (_tabId, x, y) => {
        events.push(`click:${x},${y}`)
        if (x === points.dismissDialog.x && y === points.dismissDialog.y) {
          state.dialog = { open: false }
          return
        }
        if (x === points.nameBox.x && y === points.nameBox.y) {
          state.nameBoxFocused = true
          state.formulaBarFocused = false
          return
        }
        if (x === points.formulaBar.x && y === points.formulaBar.y) {
          if (options.formulaBarFocusFails !== true) state.formulaBarFocused = true
          state.nameBoxFocused = false
          return
        }
        if (x === points.allSheets.x && y === points.allSheets.y) {
          state.allSheetsMenuOpen = true
          return
        }
        if (x === points.sheetSummary.x && y === points.sheetSummary.y) {
          state.activeSheet = 'Summary'
          state.gid = '123'
          state.url = 'https://docs.google.com/spreadsheets/d/sheet_test_1/edit?gid=123#gid=123'
          state.cells = { ...(options.summaryCells ?? { A1: '' }) }
          state.display = { ...(options.summaryCells ?? { A1: '' }) }
          state.exportedDisplay = { ...state.display }
          state.formulaBarDraft = state.cells[state.selectedCell] ?? ''
          return
        }
        if (x === points.menuArchive.x && y === points.menuArchive.y) {
          state.allSheetsMenuOpen = false
          state.activeSheet = 'Archive'
          state.gid = '456'
          state.url = 'https://docs.google.com/spreadsheets/d/sheet_test_1/edit?gid=456#gid=456'
          state.cells = { ...(options.archiveCells ?? { A1: '' }) }
          state.display = { ...(options.archiveCells ?? { A1: '' }) }
          state.exportedDisplay = { ...state.display }
          state.formulaBarDraft = state.cells[state.selectedCell] ?? ''
        }
      },
      dispatchTrustedKey: async (_tabId, spec, mask) => {
        events.push(`key:${spec.key}:${mask}`)
        if (spec.key === 'a' && (mask === 2 || mask === 4)) {
          if (state.nameBoxFocused) state.nameBoxSelectAll = true
          else if (state.formulaBarFocused) state.formulaBarSelectAll = true
          else throw new Error('Ctrl+A dispatched while neither Name Box nor Formula Bar focused!')
          return
        }
        if (spec.key === 'Backspace' && state.formulaBarFocused) {
          if (state.formulaBarSelectAll) {
            state.formulaBarDraft = ''
            state.formulaBarSelectAll = false
          } else {
            state.formulaBarDraft = state.formulaBarDraft.slice(0, -1)
          }
          return
        }
        if (spec.key === 'Delete' && !state.formulaBarFocused && !state.nameBoxFocused) {
          state.cells[state.selectedCell] = ''
          state.display[state.selectedCell] = ''
          state.exportedDisplay = { ...state.display }
          state.formulaBarDraft = ''
          return
        }
        if (spec.key === 'Escape') {
          state.allSheetsMenuOpen = false
          state.formulaBarFocused = false
          state.nameBoxFocused = false
          return
        }
        if (spec.key === 'Enter' && mask === 1 && state.formulaBarFocused) {
          state.formulaBarDraft += '\n'
          return
        }
        if (spec.key === 'Enter' && mask === 0) {
          if (state.nameBoxFocused) {
            state.nameBoxFocused = false
            const target = state.nameBoxValue.trim().toUpperCase()
            if (target === 'ZZ9999' || target === 'BAD999') {
              if (options.outOfBoundsViaDialog) {
                state.dialog = { open: true, title: 'Invalid', message: 'Invalid cell reference', dismissPoint: points.dismissDialog }
              } else {
                state.nameBoxValue = 'INVALID'
              }
              return
            }
            const resolved = merges[target]
            if (resolved) {
              const anchor = resolved.split(':')[0]
              state.selectedCell = anchor
              state.nameBoxValue = resolved
            } else {
              state.selectedCell = target
              state.nameBoxValue = target
            }
            state.formulaBarDraft = state.cells[state.selectedCell] ?? ''
            return
          }
          if (state.formulaBarFocused) {
            if (options.abortOnCommit && abortCtrl) abortCtrl.abort()
            if (options.commitStuck) return
            syncDisplay()
          }
        }
      },
      insertTrustedText: async (_tabId, text) => {
        events.push(`insert:${JSON.stringify(text)}`)
        if (state.nameBoxFocused) {
          state.nameBoxValue = state.nameBoxSelectAll ? text : state.nameBoxValue + text
          state.nameBoxSelectAll = false
          return
        }
        if (state.formulaBarFocused) {
          if (options.focusLostBeforeClear && state.formulaBarDraft.length > 0) {
            state.formulaBarFocused = false
            return
          }
          state.formulaBarDraft = state.formulaBarSelectAll ? text : state.formulaBarDraft + text
          state.formulaBarSelectAll = false
          if (options.focusLostAfterReadText) {
            state.formulaBarFocused = false
          }
        }
      },
      runInTab: async (_tabId, _fn, [command]) => {
        events.push(`probe:${command}`)
        if (options.focusLostOnClearGuard && command === 'formulaBar' && events.filter(e => e === 'probe:formulaBar').length >= 4) {
          state.formulaBarFocused = false
        }
        switch (command) {
          case 'nameBox':
            return {
              ok: true,
              present: state.nameBoxPresent,
              hitVisible: true,
              enabled: !state.readOnly,
              focused: state.nameBoxFocused,
              value: state.nameBoxValue,
              point: points.nameBox,
            }
          case 'formulaBar':
            return {
              ok: true,
              present: state.formulaBarPresent,
              hitVisible: true,
              enabled: !state.readOnly,
              focused: state.formulaBarFocused,
              text: options.corruptReadback ? 'CORRUPT' : state.formulaBarDraft,
              autocompleteOpen: false,
              point: points.formulaBar,
            }
          case 'sheetTabs':
            return {
              ok: true,
              activeSheet: state.activeSheet,
              sheetTabs: state.visibleTabs.map(t => ({ ...t, active: t.name === state.activeSheet })),
              allSheetsPoint: points.allSheets,
            }
          case 'allSheetsMenu':
            return { ok: true, open: state.allSheetsMenuOpen, items: state.allMenuTabs }
          case 'dialog':
            return { ok: true, ...state.dialog }
          case 'saveStatus':
            return state.saveStatus
          case 'state':
            return {
              ok: true,
              readOnly: state.readOnly,
              dialog: state.dialog,
              nameBox: { ok: true, present: state.nameBoxPresent, hitVisible: true, enabled: !state.readOnly, focused: state.nameBoxFocused, value: state.nameBoxValue, point: points.nameBox },
              formulaBar: { ok: true, present: state.formulaBarPresent, hitVisible: true, enabled: !state.readOnly, focused: state.formulaBarFocused, text: state.formulaBarDraft, point: points.formulaBar },
              inlineEditorActive: state.inlineEditorActive,
              activeSheet: state.activeSheet,
              sheetTabs: state.visibleTabs.map(t => ({ ...t, active: t.name === state.activeSheet })),
              allSheetsPoint: points.allSheets,
              title: `${state.activeSheet} - Google Sheets`,
            }
          default:
            return { ok: false, code: 'BAD_PROBE', message: command }
        }
      },
      fetchExport: async (_tabUrl, format, opts = {}) => {
        events.push(`export:${format}:gid=${opts.gid ?? 'none'}:allow=${opts.allowCache ?? 'none'}`)
        if (options.exportPermissionError) {
          const e = new Error('Forbidden')
          e.code = 'SHEETS_EXPORT_PERMISSION'
          throw e
        }
        if (format === 'csv') {
          const isBaseline = opts.cacheSource === 'read' && opts.allowCache !== 'read'
          if (!isBaseline && state.verifyDelayExports > 0) {
            exportVerifyCalls += 1
            if (exportVerifyCalls >= state.verifyDelayExports) {
              state.exportedDisplay = { ...state.display }
            }
          }
          const body = serializeCsv(state.exportedDisplay)
          return { body, fromCache: opts.allowCache === 'read' }
        }
        const xlsxCells = {
          A1: { value: state.exportedDisplay.A1 ?? '' },
          B1: { value: state.exportedDisplay.B1 ?? '' },
          B2: { value: state.exportedDisplay.B2 ?? '' },
          B3: { formula: '=SUM(B1:B2)', hasFormulaTag: true, value: state.exportedDisplay.B3 ?? '' },
          ...state.exportedXlsx,
        }
        return { bytes: buildSimpleXlsx({ sheetName: state.activeSheet, cells: xlsxCells }) }
      },
      invalidateExportCache: target => events.push(`invalidate:${target}`),
      seedExportCache: target => events.push(`seed:${target}`),
      invalidateCanvasImageBases: tabId => events.push(`invalidateCanvas:${tabId}`),
      snapshot: async () => ({ op: 'snapshot', viewId: 88, image: { data: 'AAAA', mimeType: 'image/jpeg', width: 100, height: 100 } }),
      ...(options.extra ?? {}),
    },
  }
}

test('sheetsEditCell edits literal values, waits for save/early export, and skips redundant screenshot', async () => {
  const fake = fakeSheetsDriver({
    saveStatus: { ok: true, available: true, label: 'Saving...', saved: false, saving: true },
  })
  const res = await sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: 'New Label' }, fake.driver)
  assert.equal(res.op, 'sheets')
  assert.equal(res.view, 'none')
  assert.equal(res.screenshotSkipped, true)
  assert.equal(res.capture.reason, 'SHEETS_EXPORT_VERIFIED')
  assert.equal(res.observed, 'changed')
  assert.equal(res.sheets.status, 'completed')
  assert.equal(res.sheets.verifiedBy, 'export')
  assert.equal(res.sheets.before, 'Old')
  assert.equal(res.sheets.after, 'New Label')
  assert.equal(res.sheets.displayed, 'New Label')
  assert.equal(res.sheets.stageTimings.earlyExportHits, 1)
})

test('sheetsEditCell handles early-export miss and succeeds on verification retry', async () => {
  const fake = fakeSheetsDriver({
    saveStatus: { ok: true, available: true, label: 'Saving...', saved: false, saving: true },
    verifyDelayExports: 2,
  })
  const res = await sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: 'Delayed' }, fake.driver)
  assert.equal(res.sheets.status, 'completed')
  assert.equal(res.sheets.stageTimings.earlyExportMisses, 1)
  assert.equal(res.sheets.displayed, 'Delayed')
})

test('sheetsEditCell verifies formulas via XLSX <f> tags and reports formulaError diagnostics', async () => {
  const fake = fakeSheetsDriver()
  const okFormula = await sheetsEditCell({}, { action: 'edit_cell', cell: 'B3', value: '=SUM(B1:B2)' }, fake.driver)
  assert.equal(okFormula.sheets.status, 'already_applied')
  assert.equal(okFormula.sheets.displayed, '30')

  const divZero = await sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: '=1/0' }, fake.driver)
  assert.equal(divZero.sheets.status, 'completed')
  assert.equal(divZero.sheets.formulaError, '#DIV/0!')
})

test('sheetsEditCell clears cells with Delete only and never dispatches Ctrl+A when clearing', async () => {
  const fake = fakeSheetsDriver()
  const res = await sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: '' }, fake.driver)
  assert.equal(res.sheets.status, 'completed')
  assert.equal(res.sheets.after, '')
  assert.equal(res.sheets.displayed, '')
  assert.ok(fake.events.includes('key:Delete:0'))
  // Between initial nav commit (first Enter) and verify-nav (second Name Box click), Delete is sent without any Ctrl/Cmd+A.
  const firstNavEnd = fake.events.indexOf('key:Enter:0')
  const secondNavStart = fake.events.indexOf('click:20,10', firstNavEnd + 1)
  assert.ok(firstNavEnd > 0 && secondNavStart > firstNavEnd)
  const clearWindow = fake.events.slice(firstNavEnd + 1, secondNavStart)
  assert.deepEqual(clearWindow.filter(e => e.startsWith('key:')), ['key:Delete:0'])

  const drifted = fakeSheetsDriver()
  const origRun = drifted.driver.runInTab
  drifted.driver.runInTab = async (tabId, fn, args) => {
    const resProbe = await origRun(tabId, fn, args)
    // Once Delete-path pre-clear-check runs (after baseline-csv), simulate unexpected selection drift to Z99.
    if (args[0] === 'nameBox' && drifted.events.some(e => e.startsWith('export:csv:')) && resProbe.value === 'A1') {
      return { ...resProbe, value: 'Z99' }
    }
    return resProbe
  }
  await assert.rejects(
    sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: '' }, drifted.driver),
    error => error.code === 'SHEETS_SELECTION_DRIFTED' && error.mutationPossible === false,
  )
})

test('sheetsEditCell enters multiline text via Alt+Enter', async () => {
  const fake = fakeSheetsDriver()
  const res = await sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: 'First\nSecond' }, fake.driver)
  assert.equal(res.sheets.status, 'completed')
  assert.equal(res.sheets.after, 'First\nSecond')
  assert.ok(fake.events.includes('key:Enter:1'))
})

test('sheetsEditCell short-circuits already_applied without mutating keys', async () => {
  const fake = fakeSheetsDriver()
  const res = await sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: 'Old' }, fake.driver)
  assert.equal(res.sheets.status, 'already_applied')
  assert.equal(res.view, 'none')
  assert.equal(res.observed, 'unchanged')
  assert.ok(fake.events.some(e => e.endsWith('allow=read')))
  assert.equal(fake.events.some(e => e.includes('formulaBar') && e.startsWith('click:120')), false)
})

test('sheetsEditCell switches visible and All Sheets tabs and fails closed on missing tab', async () => {
  const visibleFake = fakeSheetsDriver({ summaryCells: { A1: 'SummaryInit' } })
  const res1 = await sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: 'Total', sheet: 'Summary' }, visibleFake.driver)
  assert.equal(res1.sheets.status, 'completed')
  assert.equal(res1.sheets.sheet, 'Summary')
  assert.equal(res1.sheets.gid, '123')
  assert.ok(visibleFake.events.some(e => e.includes('gid=123')))

  const menuFake = fakeSheetsDriver({ archiveCells: { A1: 'OldArch' } })
  const res2 = await sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: '2025', sheet: 'Archive' }, menuFake.driver)
  assert.equal(res2.sheets.status, 'completed')
  assert.equal(res2.sheets.sheet, 'Archive')
  assert.equal(res2.sheets.gid, '456')

  const missingFake = fakeSheetsDriver()
  await assert.rejects(
    sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: 'X', sheet: 'NoSuchTab' }, missingFake.driver),
    error => error.code === 'SHEETS_TAB_NOT_FOUND'
      && /"Summary"/.test(error.message)
      && error.mutationPossible === false,
  )
  assert.ok(missingFake.events.includes('key:Escape:0'))
})

test('sheetsEditCell allows merged-cell top-left anchor and refuses interior merged cells', async () => {
  const anchorFake = fakeSheetsDriver()
  const ok = await sheetsEditCell({}, { action: 'edit_cell', cell: 'C5', value: 'MergedHeader' }, anchorFake.driver)
  assert.equal(ok.sheets.status, 'completed')
  assert.equal(ok.sheets.mergedRange, 'C5:D6')

  const interiorFake = fakeSheetsDriver()
  await assert.rejects(
    sheetsEditCell({}, { action: 'edit_cell', cell: 'D6', value: 'Bad' }, interiorFake.driver),
    error => error.code === 'SHEETS_MERGED_CELL_INTERIOR'
      && /C5/.test(error.message)
      && error.mutationPossible === false,
  )
})

test('sheetsEditCell refuses out-of-bounds cell addresses before mutation', async () => {
  const viaDialog = fakeSheetsDriver({ outOfBoundsViaDialog: true })
  await assert.rejects(
    sheetsEditCell({}, { action: 'edit_cell', cell: 'ZZ9999', value: 'X' }, viaDialog.driver),
    error => error.code === 'SHEETS_CELL_OUT_OF_BOUNDS' && error.mutationPossible === false,
  )

  const viaSettlement = fakeSheetsDriver()
  await assert.rejects(
    sheetsEditCell({}, { action: 'edit_cell', cell: 'ZZ9999', value: 'X' }, viaSettlement.driver),
    error => error.code === 'SHEETS_CELL_OUT_OF_BOUNDS' && error.mutationPossible === false,
  )
})

test('sheetsEditCell fails closed before mutation on read-only, open dialog, hidden bar, active editor, permission error, and focus loss', async () => {
  for (const [opts, code] of [
    [{ readOnly: true }, 'SHEETS_READ_ONLY'],
    [{ initialDialog: { open: true, title: 'Share', message: 'Modal open' } }, 'SHEETS_DIALOG_OPEN'],
    [{ formulaBarPresent: false }, 'SHEETS_FORMULA_BAR_HIDDEN'],
    [{ nameBoxPresent: false }, 'SHEETS_FORMULA_BAR_HIDDEN'],
    [{ inlineEditorActive: true }, 'SHEETS_EDITOR_ACTIVE'],
    [{ formulaBarInitiallyFocused: true }, 'SHEETS_EDITOR_ACTIVE'],
    [{ exportPermissionError: true }, 'SHEETS_EXPORT_PERMISSION'],
    [{ formulaBarFocusFails: true, extra: { deadlineMs: 1_500 } }, 'SHEETS_FORMULA_BAR_FOCUS_FAILED'],
    [{ focusLostOnClearGuard: true }, 'SHEETS_FORMULA_BAR_FOCUS_LOST'],
  ]) {
    const fake = fakeSheetsDriver(opts)
    await assert.rejects(
      sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: 'Safe' }, fake.driver),
      error => error.code === code && error.mutationPossible === false,
      `Expected ${code} with mutationPossible=false`,
    )
  }
})

test('sheetsEditCell classifies post-commit protected-cell and validation dialogs as failed with fresh snapshot', async () => {
  const protFake = fakeSheetsDriver({
    rejectCommitWithDialog: { open: true, title: 'Heads up!', message: 'You are trying to edit a protected cell', dismissPoint: { x: 400, y: 300 } },
  })
  const protRes = await sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: 'X' }, protFake.driver)
  assert.equal(protRes.sheets.status, 'failed')
  assert.equal(protRes.sheets.failure.code, 'SHEETS_PROTECTED_CELL')
  assert.equal(protRes.screenshotSkipped, undefined)
  assert.equal(protRes.viewId, 88)

  const valFake = fakeSheetsDriver({
    rejectCommitWithDialog: { open: true, title: 'Invalid', message: 'Data validation rule violated', dismissPoint: { x: 400, y: 300 } },
  })
  const valRes = await sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: 'X' }, valFake.driver)
  assert.equal(valRes.sheets.status, 'failed')
  assert.equal(valRes.sheets.failure.code, 'SHEETS_VALIDATION_REJECTED')
})

test('sheetsEditCell allows dependent formula recalculations and rejects non-formula collateral changes', async () => {
  const recalcFake = fakeSheetsDriver({ recalcB3To: '45' })
  const res = await sheetsEditCell({}, { action: 'edit_cell', cell: 'B1', value: '25' }, recalcFake.driver)
  assert.equal(res.sheets.status, 'completed')
  assert.deepEqual(res.sheets.recalculated, [{ cell: 'B3', before: '30', after: '45' }])

  const collateralFake = fakeSheetsDriver({
    collateralCell: { cell: 'B2', value: 'MUTATED', formulaInXlsx: false },
  })
  const bad = await sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: 'New' }, collateralFake.driver)
  assert.equal(bad.sheets.status, 'failed')
  assert.equal(bad.sheets.failure.code, 'SHEETS_COLLATERAL_CHANGE')
  assert.equal(bad.viewId, 88)
})

test('sheetsEditCell aborts cleanly on stale tab and COMMAND_ABORTED', async () => {
  const staleFake = fakeSheetsDriver({ staleOnCheck: 4 })
  await assert.rejects(
    sheetsEditCell({}, { action: 'edit_cell', cell: 'A1', value: 'X' }, staleFake.driver),
    error => error.code === 'SHEETS_STALE_TAB',
  )

  const abortController = new AbortController()
  const abortedFake = fakeSheetsDriver({ abortController, abortOnCommit: true })
  await assert.rejects(
    sheetsEditCell({ signal: abortController.signal }, { action: 'edit_cell', cell: 'A1', value: 'X' }, abortedFake.driver),
    error => error.code === 'COMMAND_ABORTED',
  )
})
