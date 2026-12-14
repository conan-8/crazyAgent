import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { sheetsWriteRange } from '../../sidepanel/sheets-write.js'
import { colLettersToIndex, parseA1Cell } from '../../sidepanel/sheets-ops.js'

const BASE_URL = 'https://docs.google.com/spreadsheets/d/sheet_wr_1/edit?gid=0#gid=0'

function buildXlsx({ sheetName = 'Sheet1', cells = {}, merges = [] } = {}) {
  const utf8 = new TextEncoder()
  const rowMap = new Map()
  for (const [ref, spec] of Object.entries(cells)) {
    const r = Number(/\d+$/u.exec(ref)?.[0] ?? 1)
    const list = rowMap.get(r) ?? []
    const f = spec.formula ? `<f>${spec.formula.replace(/^=/u, '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;')}</f>` : spec.hasFormulaTag ? '<f t="shared" si="0"/>' : ''
    const type = spec.type ?? (f ? 'n' : Number.isFinite(Number(spec.value)) && spec.value !== '' ? 'n' : 'inlineStr')
    if (type === 'inlineStr') {
      const esc = String(spec.value ?? '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;')
      list.push(`<c r="${ref}" t="inlineStr"><is><t>${esc}</t></is></c>`)
    } else {
      list.push(`<c r="${ref}" t="${type}">${f}<v>${String(spec.value ?? '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;')}</v></c>`)
    }
    rowMap.set(r, list)
  }
  const rowsXml = [...rowMap.entries()].sort((a, b) => a[0] - b[0]).map(([r, list]) => `<row r="${r}">${list.join('')}</row>`).join('')
  const mergesXml = merges.length > 0 ? `<mergeCells count="${merges.length}">${merges.map(m => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : ''
  const entries = [
    { name: 'xl/workbook.xml', content: `<workbook><sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', content: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>' },
    { name: 'xl/worksheets/sheet1.xml', content: `<worksheet><sheetData>${rowsXml}</sheetData>${mergesXml}</worksheet>` },
  ]
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const e of entries) {
    const nb = utf8.encode(e.name)
    const raw = utf8.encode(e.content)
    const comp = deflateRawSync(raw)
    const local = Buffer.alloc(30 + nb.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(comp.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nb.length, 26)
    Buffer.from(nb).copy(local, 30)
    const cd = Buffer.alloc(46 + nb.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(8, 10)
    cd.writeUInt32LE(comp.length, 20)
    cd.writeUInt32LE(raw.length, 24)
    cd.writeUInt16LE(nb.length, 28)
    cd.writeUInt32LE(offset, 42)
    Buffer.from(nb).copy(cd, 46)
    localParts.push(local, comp)
    centralParts.push(cd)
    offset += local.length + comp.length
  }
  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  const comb = Buffer.concat([...localParts, cdBuf, eocd])
  return comb.buffer.slice(comb.byteOffset, comb.byteOffset + comb.byteLength)
}

function serializeCsv(rawCells) {
  const maxRow = Object.keys(rawCells).reduce((acc, k) => Math.max(acc, parseA1Cell(k)?.row ?? 0), 1)
  const maxCol = Object.keys(rawCells).reduce((acc, k) => Math.max(acc, colLettersToIndex(parseA1Cell(k)?.colLetters ?? 'A') ?? 1), 1)
  const rows = []
  for (let r = 1; r <= maxRow; r += 1) {
    const row = []
    for (let c = 1; c <= maxCol; c += 1) {
      let n = c
      let col = ''
      while (n > 0) {
        col = String.fromCharCode(65 + ((n - 1) % 26)) + col
        n = Math.floor((n - 1) / 26)
      }
      const val = String(rawCells[`${col}${r}`] ?? '')
      row.push(/[",\n\r]/u.test(val) ? `"${val.replace(/"/gu, '""')}"` : val)
    }
    rows.push(row.join(','))
  }
  return rows.join('\n')
}

function makeWriteDriver(options = {}) {
  const initialCells = { ...(options.initialCells ?? { A1: 'OldA1', B1: 'OldB1', C1: '=SUM(A2:B2)' }) }
  const initialDisplay = { ...(options.initialDisplay ?? { A1: 'OldA1', B1: 'OldB1', C1: '0' }) }
  const state = {
    selectedCell: 'A1',
    nameBoxFocused: false,
    nameBoxInput: 'A1',
    formulaBarFocused: false,
    formulaBarText: initialCells.A1 ?? '',
    cells: { ...initialCells },
    display: { ...initialDisplay },
    dialogOpen: false,
    dialogTitle: '',
    dialogMessage: '',
    nowMs: 1_000,
    snapshots: 0,
    events: [],
    merges: options.merges ?? [],
    pasteMatrix: options.pasteMatrix,
    protectedCells: new Set(options.protectedCells ?? []),
    collateralOnCommit: options.collateralOnCommit,
  }

  const indexToCol = idx => {
    let n = idx
    let s = ''
    while (n > 0) {
      s = String.fromCharCode(65 + ((n - 1) % 26)) + s
      n = Math.floor((n - 1) / 26)
    }
    return s
  }

  const recomputeFormulaC1 = () => {
    if (state.cells.C1 === '=SUM(A2:B2)') {
      const n1 = Number(state.display.A2 ?? 0) || 0
      const n2 = Number(state.display.B2 ?? 0) || 0
      state.display.C1 = String(n1 + n2)
    }
  }

  const xlsxSpecForState = () => {
    const out = {}
    for (const [k, raw] of Object.entries(state.cells)) {
      if (raw.startsWith('=')) out[k] = { formula: raw, value: state.display[k] ?? '' }
      else out[k] = { value: state.display[k] ?? raw }
    }
    return buildXlsx({ cells: out, merges: state.merges })
  }

  const driver = {
    now: () => state.nowMs,
    sleep: async ms => { state.nowMs += ms },
    assertCommandActive: () => {},
    getWindowId: async () => 1,
    getActiveTab: async () => ({ id: 7, title: 'Grid - Google Sheets', url: BASE_URL }),
    getTab: async () => ({ id: 7, title: 'Grid - Google Sheets', url: BASE_URL }),
    tabSummary: tab => ({ id: tab.id, title: tab.title, url: tab.url }),
    invalidateExportCache: () => {},
    seedExportCache: () => {},
    withDebugger: async (_tabId, fn) => fn(_tabId),
    snapshot: async () => {
      state.snapshots += 1
      return { tab: { id: 7, title: 'Grid - Google Sheets', url: BASE_URL }, image: { data: 'AA', mimeType: 'image/jpeg', width: 100, height: 100 } }
    },
    runInTab: async (_tabId, _fn, [cmd]) => {
      if (cmd === 'nameBox') {
        return { ok: true, present: true, enabled: true, hitVisible: true, focused: state.nameBoxFocused, value: state.nameBoxFocused ? state.nameBoxInput : state.selectedCell, point: { x: 20, y: 10 } }
      }
      if (cmd === 'formulaBar') {
        return { ok: true, present: true, enabled: true, hitVisible: true, focused: state.formulaBarFocused, text: state.formulaBarText, point: { x: 120, y: 10 } }
      }
      if (cmd === 'dialog') {
        return { ok: true, open: state.dialogOpen, title: state.dialogTitle, message: state.dialogMessage, dismissPoint: { x: 400, y: 300 } }
      }
      if (cmd === 'sheetTabs') {
        return { ok: true, activeSheet: 'Sheet1', sheetTabs: [{ name: 'Sheet1', active: true }] }
      }
      if (cmd === 'saveStatus') {
        return { ok: true, available: true, saved: true, saving: false, label: 'Saved to Drive' }
      }
      if (cmd === 'state') {
        return {
          ok: true,
          readOnly: false,
          dialog: { ok: true, open: state.dialogOpen, title: state.dialogTitle, message: state.dialogMessage, dismissPoint: { x: 400, y: 300 } },
          nameBox: { ok: true, present: true, enabled: true, hitVisible: true, focused: state.nameBoxFocused, value: state.nameBoxFocused ? state.nameBoxInput : state.selectedCell, point: { x: 20, y: 10 } },
          formulaBar: { ok: true, present: true, enabled: true, hitVisible: true, focused: state.formulaBarFocused, text: state.formulaBarText, point: { x: 120, y: 10 } },
          inlineEditorActive: false,
          activeSheet: 'Sheet1',
          sheetTabs: [{ name: 'Sheet1', active: true }],
        }
      }
      return { ok: false, code: 'BAD_PROBE' }
    },
    trustedClick: async (_tabId, x, y) => {
      state.events.push({ click: [x, y] })
      if (x === 20 && y === 10) {
        state.nameBoxFocused = true
        state.formulaBarFocused = false
        state.nameBoxInput = state.selectedCell
      } else if (x === 120 && y === 10) {
        state.nameBoxFocused = false
        state.formulaBarFocused = true
      } else if (x === 400 && y === 300) {
        state.dialogOpen = false
      }
    },
    insertTrustedText: async (_tabId, text) => {
      state.events.push({ insert: text })
      if (state.nameBoxFocused) state.nameBoxInput = text
      else if (state.formulaBarFocused) state.formulaBarText += text
    },
    dispatchTrustedKey: async (_tabId, spec, modifiers = 0) => {
      state.events.push({ key: spec.key, modifiers })
      if (state.nameBoxFocused && spec.key === 'Enter') {
        state.nameBoxFocused = false
        state.selectedCell = state.nameBoxInput.trim().toUpperCase()
        state.formulaBarText = state.cells[state.selectedCell] ?? ''
        return
      }
      if (state.formulaBarFocused) {
        if (spec.key === 'a' && (modifiers & 6)) state.selectedAllFormula = true
        else if (spec.key === 'Backspace' && state.selectedAllFormula) {
          state.formulaBarText = ''
          state.selectedAllFormula = false
        } else if (spec.key === 'Enter') {
          if (state.protectedCells.has(state.selectedCell)) {
            state.dialogOpen = true
            state.dialogTitle = 'Heads up!'
            state.dialogMessage = "You're trying to edit part of this sheet that shouldn't be changed accidentally."
            state.formulaBarFocused = false
            return
          }
          state.cells[state.selectedCell] = state.formulaBarText
          state.display[state.selectedCell] = state.formulaBarText.startsWith("'") ? state.formulaBarText.slice(1) : state.formulaBarText
          recomputeFormulaC1()
          if (typeof state.collateralOnCommit === 'function') state.collateralOnCommit(state)
          state.formulaBarFocused = false
        }
        return
      }
      if (spec.key === 'v' && (modifiers & 6) && Array.isArray(state.pasteMatrix)) {
        const origin = parseA1Cell(state.selectedCell)
        for (let r = 0; r < state.pasteMatrix.length; r += 1) {
          for (let c = 0; c < state.pasteMatrix[r].length; c += 1) {
            const ref = `${indexToCol(origin.col + c)}${origin.row + r}`
            const raw = state.pasteMatrix[r][c]
            state.cells[ref] = raw
            state.display[ref] = raw.startsWith('=') ? '0' : raw
          }
        }
        recomputeFormulaC1()
        if (typeof state.collateralOnCommit === 'function') state.collateralOnCommit(state)
      } else if (spec.key === 'Delete') {
        delete state.cells[state.selectedCell]
        delete state.display[state.selectedCell]
      }
    },
    fetchExport: async (_url, format) => {
      if (format === 'csv') return { body: serializeCsv(state.display) }
      if (format === 'xlsx') return { bytes: xlsxSpecForState() }
      throw new Error(format)
    },
  }
  return { driver, state }
}

test('sheetsWriteRange fast-pastes rectangular matrices when osStaged:true and verifies recalculated dependents', async () => {
  const { driver, state } = makeWriteDriver({
    pasteMatrix: [['10', '20'], ['30', '40']],
  })
  const res = await sheetsWriteRange({}, {
    action: 'write_range',
    start_cell: 'A1',
    values: [['10', '20'], ['30', '40']],
    osStaged: true,
  }, driver)
  assert.equal(res.view, 'none')
  assert.equal(res.sheets.status, 'completed')
  assert.equal(res.sheets.method, 'tsv_paste')
  assert.equal(res.sheets.writtenCount, 4)
  assert.deepEqual(res.sheets.recalculated, [{ cell: 'C1', before: '0', after: '70' }])
  assert.equal(state.events.some(e => e.key === 'v'), true)
  assert.equal(state.snapshots, 0)
})

test('sheetsWriteRange falls back to cell_stepping when leading quote forced-text is present', async () => {
  const { driver, state } = makeWriteDriver()
  const res = await sheetsWriteRange({}, {
    action: 'write_range',
    start_cell: 'A1',
    values: [["'007", 'Bond']],
    osStaged: true,
  }, driver)
  assert.equal(res.sheets.status, 'completed')
  assert.equal(res.sheets.method, 'cell_stepping')
  assert.equal(res.sheets.writtenCount, 2)
  assert.equal(state.events.some(e => e.key === 'v'), false)
  assert.equal(state.display.A1, '007')
})

test('sheetsWriteRange handles sparse edits, skips already-matching cells, and reports partial progress cleanly', async () => {
  const { driver, state } = makeWriteDriver({
    initialCells: { A1: 'Keep', B1: 'OldB1', B2: 'OldB2' },
    initialDisplay: { A1: 'Keep', B1: 'OldB1', B2: 'OldB2' },
    protectedCells: ['B2'],
  })
  const res = await sheetsWriteRange({}, {
    action: 'write_range',
    edits: [
      { cell: 'A1', value: 'Keep' },
      { cell: 'B1', value: 'UpdatedB1' },
      { cell: 'B2', value: 'BlockedB2' },
    ],
  }, driver)
  assert.equal(res.sheets.status, 'partial')
  assert.equal(res.sheets.appliedCount, 1)
  assert.equal(res.sheets.skippedCount, 1)
  assert.equal(res.sheets.failedIndex, 1)
  assert.equal(res.sheets.failedCell, 'B2')
  assert.equal(res.sheets.failure.code, 'SHEETS_PROTECTED_CELL')
  assert.ok(state.snapshots >= 1)
})

test('sheetsWriteRange short-circuits already_applied without mutating input', async () => {
  const { driver, state } = makeWriteDriver({
    initialCells: { A1: 'X', B1: 'Y' },
    initialDisplay: { A1: 'X', B1: 'Y' },
  })
  const res = await sheetsWriteRange({}, {
    action: 'write_range',
    start_cell: 'A1',
    values: [['X', 'Y']],
  }, driver)
  assert.equal(res.sheets.status, 'already_applied')
  assert.equal(res.sheets.writtenCount, 0)
  assert.equal(state.events.length, 0)
})

test('sheetsWriteRange refuses merged-cell interiors before mutation and fails closed on collateral changes', async () => {
  const mergeCtx = makeWriteDriver({ merges: ['B1:C2'] })
  await assert.rejects(
    () => sheetsWriteRange({}, { action: 'write_range', edits: [{ cell: 'C2', value: 'Nope' }] }, mergeCtx.driver),
    error => error.code === 'SHEETS_MERGED_CELL_INTERIOR' && error.mutationPossible === false,
  )
  assert.equal(mergeCtx.state.events.length, 0)

  const colCtx = makeWriteDriver({
    pasteMatrix: [['NewA', 'NewB']],
    collateralOnCommit: st => { st.cells.D5 = 'ROGUE'; st.display.D5 = 'ROGUE' },
  })
  const res = await sheetsWriteRange({}, {
    action: 'write_range',
    start_cell: 'A1',
    values: [['NewA', 'NewB']],
    osStaged: true,
  }, colCtx.driver)
  assert.equal(res.sheets.status, 'failed')
  assert.equal(res.sheets.failure.code, 'SHEETS_COLLATERAL_CHANGE')
  assert.ok(colCtx.state.snapshots >= 1)
})
