import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { sheetsFindReplace } from '../../sidepanel/sheets-find.js'
import { colLettersToIndex, parseA1Cell } from '../../sidepanel/sheets-ops.js'

const BASE_URL = 'https://docs.google.com/spreadsheets/d/sheet_find_1/edit?gid=0#gid=0'

function buildFindXlsx(sheets) {
  const utf8 = new TextEncoder()
  const entries = [
    {
      name: 'xl/workbook.xml',
      content: `<workbook><sheets>${sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: `<Relationships>${sheets.map((_s, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`,
    },
  ]
  sheets.forEach((s, idx) => {
    const rowMap = new Map()
    for (const [ref, spec] of Object.entries(s.cells ?? {})) {
      const p = parseA1Cell(ref)
      if (!p) continue
      const list = rowMap.get(p.row) ?? []
      if (spec.formula) {
        list.push(`<c r="${ref}" t="n"><f>${spec.formula.replace(/^=/u, '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;')}</f><v>${spec.value ?? ''}</v></c>`)
      } else {
        list.push(`<c r="${ref}" t="inlineStr"><is><t>${String(spec.value ?? '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;')}</t></is></c>`)
      }
      rowMap.set(p.row, list)
    }
    const rowsXml = [...rowMap.entries()].sort((a, b) => a[0] - b[0]).map(([r, list]) => `<row r="${r}">${list.join('')}</row>`).join('')
    entries.push({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      content: `<worksheet><sheetData>${rowsXml}</sheetData></worksheet>`,
    })
  })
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

function serializeCsv(cells) {
  const maxRow = Object.keys(cells).reduce((acc, k) => Math.max(acc, parseA1Cell(k)?.row ?? 0), 1)
  const maxCol = Object.keys(cells).reduce((acc, k) => Math.max(acc, colLettersToIndex(parseA1Cell(k)?.colLetters ?? 'A') ?? 1), 1)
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
      row.push(String(cells[`${col}${r}`]?.value ?? ''))
    }
    rows.push(row.join(','))
  }
  return rows.join('\n')
}

function makeFindDriver(options = {}) {
  const sheets = structuredClone(options.sheets ?? [
    {
      name: 'Sheet1',
      cells: {
        A1: { value: 'TBD Task' },
        A2: { value: 'TBD Second' },
        B1: { formula: '=OLD_REF*2', value: '20' },
        C1: { value: 'UniqueToken' },
      },
    },
    {
      name: 'Summary',
      cells: {
        A1: { value: 'TBD Summary' },
      },
    },
  ])
  const state = {
    open: false,
    focusedField: null,
    findVal: '',
    replaceVal: '',
    rangeVal: '',
    scope: 'This sheet',
    scopeDropOpen: false,
    matchCase: false,
    entireCell: false,
    searchFormulas: false,
    counterCurrent: undefined,
    counterTotal: undefined,
    counterRaw: '',
    matches: [],
    nowMs: 1_000,
    isMac: options.isMac === true,
    snapshots: 0,
    menuSearchOpen: false,
    menuSearchVal: '',
    collateralBug: options.collateralBug === true,
    keyEvents: [],
  }
  const pts = {
    findInp: { x: 100, y: 100 },
    replaceInp: { x: 100, y: 140 },
    rangeInp: { x: 100, y: 180 },
    scopeDrop: { x: 100, y: 210 },
    scopeThisSheet: { x: 110, y: 230 },
    scopeAllSheets: { x: 110, y: 250 },
    scopeRange: { x: 110, y: 270 },
    chkCase: { x: 200, y: 100 },
    chkEntire: { x: 200, y: 130 },
    chkFormulas: { x: 200, y: 160 },
    btnFind: { x: 80, y: 310 },
    btnReplace: { x: 150, y: 310 },
    btnReplaceAll: { x: 230, y: 310 },
    btnDone: { x: 300, y: 310 },
    menuSearch: { x: 300, y: 20 },
    menuItem: { x: 310, y: 60 },
  }

  const computeMatches = () => {
    const scopeSheets = state.scope === 'All sheets' ? sheets : [sheets[0]]
    const out = []
    const needle = state.matchCase ? state.findVal : state.findVal.toLowerCase()
    for (const s of scopeSheets) {
      for (const [ref, cell] of Object.entries(s.cells)) {
        if (state.scope === 'Specific range') {
          const cleanRange = state.rangeVal.split('!').at(-1)
          const [sRef, eRef] = cleanRange.includes(':') ? cleanRange.split(':') : [cleanRange, cleanRange]
          const p = parseA1Cell(ref)
          const ps = parseA1Cell(sRef)
          const pe = parseA1Cell(eRef)
          if (p.col < ps.col || p.col > pe.col || p.row < ps.row || p.row > pe.row) continue
        }
        const hay = state.searchFormulas && cell.formula ? cell.formula : String(cell.value ?? '')
        const hCmp = state.matchCase ? hay : hay.toLowerCase()
        const hit = state.entireCell ? hCmp === needle : hCmp.includes(needle)
        if (hit) out.push({ sheet: s, ref, cell })
      }
    }
    state.matches = out
    state.counterCurrent = out.length > 0 ? 1 : 0
    state.counterTotal = out.length
    state.counterRaw = `${state.counterCurrent} of ${state.counterTotal}`
  }

  const replaceOne = item => {
    const escaped = state.findVal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    const re = new RegExp(escaped, state.matchCase ? 'gu' : 'giu')
    if (state.searchFormulas && item.cell.formula) {
      item.cell.formula = state.entireCell ? state.replaceVal : item.cell.formula.replace(re, () => state.replaceVal)
    } else {
      item.cell.value = state.entireCell ? state.replaceVal : String(item.cell.value ?? '').replace(re, () => state.replaceVal)
    }
  }

  const driver = {
    isMac: () => state.isMac,
    now: () => state.nowMs,
    sleep: async ms => { state.nowMs += ms },
    assertCommandActive: () => {},
    getWindowId: async () => 1,
    getActiveTab: async () => ({ id: 10, title: 'Find - Google Sheets', url: BASE_URL }),
    getTab: async () => ({ id: 10, title: 'Find - Google Sheets', url: BASE_URL }),
    tabSummary: tab => ({ id: tab.id, title: tab.title, url: tab.url }),
    invalidateExportCache: () => {},
    seedExportCache: () => {},
    withDebugger: async (_id, fn) => fn(_id),
    snapshot: async () => {
      state.snapshots += 1
      return { tab: { id: 10, title: 'Find', url: BASE_URL }, image: { data: 'AA', mimeType: 'image/jpeg', width: 100, height: 100 } }
    },
    runInTab: async (_id, _fn, [cmd, arg]) => {
      if (cmd === 'state') {
        return {
          ok: true,
          readOnly: false,
          dialog: { ok: true, open: false },
          nameBox: { ok: true, present: true },
          formulaBar: { ok: true, present: true, focused: false },
          inlineEditorActive: false,
          activeSheet: 'Sheet1',
          sheetTabs: sheets.map((s, i) => ({ name: s.name, active: i === 0 })),
        }
      }
      if (cmd === 'dialog') return { ok: true, open: false }
      if (cmd === 'saveStatus') return { ok: true, available: true, saved: true, saving: false }
      if (cmd === 'dropdownMenu') {
        if (!state.scopeDropOpen) return { ok: true, open: false }
        if (arg.names.includes('This sheet')) return { ok: true, open: true, matchedName: 'This sheet', point: pts.scopeThisSheet }
        if (arg.names.includes('All sheets')) return { ok: true, open: true, matchedName: 'All sheets', point: pts.scopeAllSheets }
        if (arg.names.includes('Specific range')) return { ok: true, open: true, matchedName: 'Specific range', point: pts.scopeRange }
        return { ok: true, open: true }
      }
      if (cmd === 'menuSearch') return { ok: true, present: state.menuSearchOpen, enabled: true, focused: state.menuSearchOpen, value: state.menuSearchVal, point: pts.menuSearch }
      if (cmd === 'setMenuSearch') { state.menuSearchVal = String(arg.value ?? ''); return { ok: true, value: state.menuSearchVal, readback: true } }
      if (cmd === 'menuItem') return state.menuSearchOpen ? { ok: true, present: true, disabled: false, matchedName: 'Find and replace', point: pts.menuItem } : { ok: true, present: false }
      if (cmd === 'findReplaceDialog') {
        if (!state.open) return { ok: true, open: false }
        return {
          ok: true,
          open: true,
          findInput: { present: true, focused: state.focusedField === 'find', value: state.findVal, point: pts.findInp },
          replaceInput: { present: true, focused: state.focusedField === 'replace', value: state.replaceVal, point: pts.replaceInp },
          rangeInput: { present: state.scope === 'Specific range', focused: state.focusedField === 'range', value: state.rangeVal, point: pts.rangeInp },
          scopeDropdown: { present: true, value: state.scope, point: pts.scopeDrop },
          matchCase: { present: true, checked: state.matchCase, point: pts.chkCase },
          entireCell: { present: true, checked: state.entireCell, point: pts.chkEntire },
          searchFormulas: { present: true, checked: state.searchFormulas, point: pts.chkFormulas },
          searchRegExp: { present: false },
          findBtn: { present: true, enabled: true, point: pts.btnFind },
          replaceBtn: { present: true, enabled: state.matches.length > 0, point: pts.btnReplace },
          replaceAllBtn: { present: true, enabled: state.matches.length > 0, point: pts.btnReplaceAll },
          doneBtn: { present: true, enabled: true, point: pts.btnDone },
          counter: { current: state.counterCurrent, total: state.counterTotal, raw: state.counterRaw },
        }
      }
      return { ok: false, code: 'BAD_PROBE' }
    },
    trustedClick: async (_id, x, y) => {
      if (x === pts.findInp.x && y === pts.findInp.y) state.focusedField = 'find'
      else if (x === pts.replaceInp.x && y === pts.replaceInp.y) state.focusedField = 'replace'
      else if (x === pts.rangeInp.x && y === pts.rangeInp.y) state.focusedField = 'range'
      else if (x === pts.chkCase.x && y === pts.chkCase.y) state.matchCase = !state.matchCase
      else if (x === pts.chkEntire.x && y === pts.chkEntire.y) state.entireCell = !state.entireCell
      else if (x === pts.chkFormulas.x && y === pts.chkFormulas.y) state.searchFormulas = !state.searchFormulas
      else if (x === pts.scopeDrop.x && y === pts.scopeDrop.y) state.scopeDropOpen = true
      else if (x === pts.scopeAllSheets.x && y === pts.scopeAllSheets.y) { state.scope = 'All sheets'; state.scopeDropOpen = false }
      else if (x === pts.scopeRange.x && y === pts.scopeRange.y) { state.scope = 'Specific range'; state.scopeDropOpen = false }
      else if (x === pts.btnFind.x && y === pts.btnFind.y) computeMatches()
      else if (x === pts.btnReplace.x && y === pts.btnReplace.y) {
        if (state.matches[0]) replaceOne(state.matches[0])
        if (state.collateralBug) sheets[0].cells.C1.value = 'CORRUPTED'
      } else if (x === pts.btnReplaceAll.x && y === pts.btnReplaceAll.y) {
        for (const item of state.matches) replaceOne(item)
        if (state.collateralBug) sheets[0].cells.C1.value = 'CORRUPTED'
      } else if (x === pts.btnDone.x && y === pts.btnDone.y) state.open = false
      else if (x === pts.menuItem.x && y === pts.menuItem.y) { state.menuSearchOpen = false; state.open = true }
    },
    insertTrustedText: async (_id, text) => {
      if (state.focusedField === 'find') state.findVal = text
      else if (state.focusedField === 'replace') state.replaceVal = text
      else if (state.focusedField === 'range') state.rangeVal = text
    },
    dispatchTrustedKey: async (_id, spec, modifiers = 0) => {
      state.keyEvents.push({ key: spec.key, modifiers })
      if (spec.key === 'h') {
        if (options.ignoreShortcut) return
        state.open = true
      } else if (spec.key === '/' && (modifiers & 1)) {
        state.menuSearchOpen = true
      } else if (spec.key === 'Backspace') {
        if (state.focusedField === 'find') state.findVal = ''
        else if (state.focusedField === 'replace') state.replaceVal = ''
        else if (state.focusedField === 'range') state.rangeVal = ''
      }
    },
    fetchExport: async (_url, format) => {
      if (format === 'csv') return { body: serializeCsv(sheets[0].cells) }
      if (format === 'xlsx') return { bytes: buildFindXlsx(sheets) }
      throw new Error(format)
    },
  }
  return { driver, state, sheets }
}

test('sheetsFindReplace returns status:not_found without mutating when 0 matches exist', async () => {
  const { driver, state } = makeFindDriver()
  const res = await sheetsFindReplace({}, { action: 'find_replace', find: 'NOPE', replace: 'X' }, driver)
  assert.equal(res.view, 'none')
  assert.equal(res.observed, 'unchanged')
  assert.equal(res.sheets.status, 'not_found')
  assert.equal(res.sheets.replacedCount, 0)
  assert.equal(state.open, false)
})

test('sheetsFindReplace refuses replace_all:false on multiple matches with SHEETS_FIND_AMBIGUOUS and mutationPossible:false', async () => {
  const { driver, state } = makeFindDriver()
  await assert.rejects(
    () => sheetsFindReplace({}, { action: 'find_replace', find: 'TBD', replace: 'Done', replace_all: false }, driver),
    err => err.code === 'SHEETS_FIND_AMBIGUOUS' && err.mutationPossible === false,
  )
  assert.equal(state.open, false)
})

test('sheetsFindReplace replaces unique match, specific_range subset, all_sheets, and formulas cleanly', async () => {
  const singleCtx = makeFindDriver()
  const single = await sheetsFindReplace({}, { action: 'find_replace', find: 'UniqueToken', replace: 'ConfirmedToken', replace_all: false }, singleCtx.driver)
  assert.equal(single.sheets.status, 'completed')
  assert.equal(single.sheets.replacedCount, 1)
  assert.deepEqual(single.sheets.replacedCells, [{ cell: 'C1', before: 'UniqueToken', after: 'ConfirmedToken' }])

  const rangeCtx = makeFindDriver()
  const ranged = await sheetsFindReplace({}, { action: 'find_replace', find: 'TBD', replace: 'OK', replace_all: true, scope: 'specific_range', range: 'A1:A1' }, rangeCtx.driver)
  assert.equal(ranged.sheets.replacedCount, 1)
  assert.equal(rangeCtx.sheets[0].cells.A2.value, 'TBD Second')

  const allCtx = makeFindDriver({ isMac: true })
  const allRes = await sheetsFindReplace({}, { action: 'find_replace', find: 'TBD', replace: 'DONE', replace_all: true, scope: 'all_sheets' }, allCtx.driver)
  assert.equal(allRes.sheets.replacedCount, 3)
  assert.equal(allCtx.state.keyEvents[0].modifiers, 4 | 8)

  const formulaCtx = makeFindDriver({ ignoreShortcut: true })
  const fRes = await sheetsFindReplace({}, { action: 'find_replace', find: 'OLD_REF', replace: 'NEW_REF', replace_all: true, search_formulas: true }, formulaCtx.driver)
  assert.equal(fRes.sheets.replacedCount, 1)
  assert.equal(formulaCtx.sheets[0].cells.B1.formula, '=NEW_REF*2')
})

test('sheetsFindReplace fails closed with fresh snapshot when collateral cell changes occur', async () => {
  const { driver, state } = makeFindDriver({ collateralBug: true })
  const res = await sheetsFindReplace({}, { action: 'find_replace', find: 'UniqueToken', replace: 'Fixed', replace_all: false }, driver)
  assert.equal(res.sheets.status, 'failed')
  assert.equal(res.sheets.failure.code, 'SHEETS_COLLATERAL_CHANGE')
  assert.ok(state.snapshots >= 1)
})
