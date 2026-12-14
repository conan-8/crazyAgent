import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { sheetsStructure } from '../../sidepanel/sheets-structure.js'
import { parseA1Cell } from '../../sidepanel/sheets-ops.js'

const BASE_DOC = 'https://docs.google.com/spreadsheets/d/sheet_struct_1/edit'

function buildStructureXlsx(sheets) {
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
    for (const [ref, val] of Object.entries(s.cells ?? {})) {
      const p = parseA1Cell(ref)
      if (!p) continue
      const list = rowMap.get(p.row) ?? []
      list.push(`<c r="${ref}" t="inlineStr"><is><t>${val}</t></is></c>`)
      rowMap.set(p.row, list)
    }
    for (const r of Object.keys(s.rowHeights ?? {})) {
      if (!rowMap.has(Number(r))) rowMap.set(Number(r), [])
    }
    const rowsXml = [...rowMap.entries()].sort((a, b) => a[0] - b[0]).map(([r, list]) => {
      const ht = s.rowHeights?.[r] !== undefined ? ` ht="${s.rowHeights[r]}"` : ''
      return `<row r="${r}"${ht}>${list.join('')}</row>`
    }).join('')
    const colsXml = Object.keys(s.colWidths ?? {}).length > 0
      ? `<cols>${Object.entries(s.colWidths).map(([c, w]) => `<col min="${c}" max="${c}" width="${w}"/>`).join('')}</cols>`
      : ''
    const paneXml = s.frozen ? `<sheetViews><sheetView><pane state="frozen" xSplit="${s.frozen.columns ?? 0}" ySplit="${s.frozen.rows ?? 0}"/></sheetView></sheetViews>` : ''
    entries.push({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      content: `<worksheet>${paneXml}${colsXml}<sheetData>${rowsXml}</sheetData></worksheet>`,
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
    offset += local.length + compressedLen(comp)
  }
  function compressedLen(b) { return b.length }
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

function makeStructureDriver({ initialSheets } = {}) {
  const sheets = structuredClone(initialSheets ?? [
    { name: 'Sheet1', gid: '0', cells: { A1: 'H1', A2: 'R2', B2: 'V2' }, frozen: { rows: 0, columns: 0 }, rowHeights: {}, colWidths: {} },
    { name: 'Summary', gid: '123', cells: { A1: 'Sum' }, frozen: { rows: 0, columns: 0 }, rowHeights: {}, colWidths: {} },
  ])
  const state = {
    activeIdx: 0,
    selected: 'A1',
    nameBoxFocused: false,
    nameBoxInput: 'A1',
    menuSearchOpen: false,
    menuSearchVal: '',
    tabDropdownOpen: null,
    renameOpen: false,
    renameInput: '',
    resizeOpen: null,
    resizeVal: '',
    confirmDeleteOpen: false,
    nowMs: 1_000,
    nextGid: 500,
  }
  const activeSheet = () => sheets[state.activeIdx]
  const currentUrl = () => `${BASE_DOC}?gid=${activeSheet().gid}#gid=${activeSheet().gid}`
  const pts = {
    nameBox: { x: 20, y: 10 },
    addSheet: { x: 30, y: 500 },
    tab0: { x: 80, y: 500 },
    tab1: { x: 160, y: 500 },
    menuSearch: { x: 300, y: 30 },
    menuItem: { x: 320, y: 80 },
    tabDropRename: { x: 100, y: 450 },
    tabDropDup: { x: 100, y: 465 },
    tabDropDel: { x: 100, y: 480 },
    renameInp: { x: 85, y: 500 },
    delConfirmOk: { x: 420, y: 310 },
    resizeInp: { x: 400, y: 260 },
    resizeOk: { x: 440, y: 310 },
  }

  const indexToCol = idx => {
    let n = idx
    let out = ''
    while (n > 0) {
      out = String.fromCharCode(65 + ((n - 1) % 26)) + out
      n = Math.floor((n - 1) / 26)
    }
    return out
  }

  const applyMenuCommand = q => {
    const sh = activeSheet()
    const lower = q.toLowerCase()
    if (lower.includes('freeze')) {
      if (lower.includes('1 row')) sh.frozen.rows = 1
      else if (lower.includes('2 rows')) sh.frozen.rows = 2
      else if (lower.includes('no rows')) sh.frozen.rows = 0
      else if (lower.includes('up to row')) sh.frozen.rows = Number(/\d+$/u.exec(state.selected)?.[0] ?? 3)
      else if (lower.includes('1 column')) sh.frozen.columns = 1
      else if (lower.includes('2 columns')) sh.frozen.columns = 2
      else if (lower.includes('no columns')) sh.frozen.columns = 0
      return
    }
    if (lower.includes('insert') && lower.includes('row')) {
      const m = /^(\d+):(\d+)$/u.exec(state.selected)
      const start = m ? Number(m[1]) : 1
      const count = m ? (Number(m[2]) - Number(m[1]) + 1) : 1
      const boundary = lower.includes('below') ? start + 1 : start
      const next = {}
      for (const [ref, val] of Object.entries(sh.cells)) {
        const p = parseA1Cell(ref)
        const nr = p.row >= boundary ? p.row + count : p.row
        next[`${p.colLetters}${nr}`] = val
      }
      sh.cells = next
      return
    }
    if (lower.includes('delete row')) {
      const m = /^(\d+):(\d+)$/u.exec(state.selected)
      const start = Number(m[1])
      const end = Number(m[2])
      const delta = end - start + 1
      const next = {}
      for (const [ref, val] of Object.entries(sh.cells)) {
        const p = parseA1Cell(ref)
        if (p.row >= start && p.row <= end) continue
        const nr = p.row > end ? p.row - delta : p.row
        next[`${p.colLetters}${nr}`] = val
      }
      sh.cells = next
      return
    }
    if (lower.includes('insert') && lower.includes('column')) {
      const m = /^([A-Z]+):([A-Z]+)$/u.exec(state.selected)
      const start = parseA1Cell(`${m[1]}1`).col
      const end = parseA1Cell(`${m[2]}1`).col
      const count = end - start + 1
      const boundary = lower.includes('right') ? start + 1 : start
      const next = {}
      for (const [ref, val] of Object.entries(sh.cells)) {
        const p = parseA1Cell(ref)
        const nc = p.col >= boundary ? p.col + count : p.col
        next[`${indexToCol(nc)}${p.row}`] = val
      }
      sh.cells = next
      return
    }
    if (lower.includes('delete column')) {
      const m = /^([A-Z]+):([A-Z]+)$/u.exec(state.selected)
      const start = parseA1Cell(`${m[1]}1`).col
      const end = parseA1Cell(`${m[2]}1`).col
      const delta = end - start + 1
      const next = {}
      for (const [ref, val] of Object.entries(sh.cells)) {
        const p = parseA1Cell(ref)
        if (p.col >= start && p.col <= end) continue
        const nc = p.col > end ? p.col - delta : p.col
        next[`${indexToCol(nc)}${p.row}`] = val
      }
      sh.cells = next
      return
    }
    if (lower.includes('resize row')) { state.resizeOpen = 'row'; state.resizeVal = '21' }
    if (lower.includes('resize column')) { state.resizeOpen = 'column'; state.resizeVal = '100' }
  }

  const driver = {
    now: () => state.nowMs,
    sleep: async ms => { state.nowMs += ms },
    assertCommandActive: () => {},
    getWindowId: async () => 1,
    getActiveTab: async () => ({ id: 9, title: 'Struct - Google Sheets', url: currentUrl() }),
    getTab: async () => ({ id: 9, title: 'Struct - Google Sheets', url: currentUrl() }),
    tabSummary: tab => ({ id: tab.id, title: tab.title, url: tab.url }),
    invalidateExportCache: () => {},
    withDebugger: async (_id, fn) => fn(_id),
    snapshot: async () => ({ tab: { id: 9, title: 'Struct', url: currentUrl() }, image: { data: 'AA', mimeType: 'image/jpeg', width: 100, height: 100 } }),
    runInTab: async (_id, _fn, [cmd, arg]) => {
      if (cmd === 'nameBox') return { ok: true, present: true, enabled: true, hitVisible: true, focused: state.nameBoxFocused, value: state.nameBoxFocused ? state.nameBoxInput : state.selected, point: pts.nameBox }
      if (cmd === 'dialog') return { ok: true, open: state.confirmDeleteOpen, title: 'Heads up!', message: 'Delete sheet?', confirmPoint: pts.delConfirmOk, dismissPoint: pts.delConfirmOk }
      if (cmd === 'saveStatus') return { ok: true, available: true, saved: true, saving: false }
      if (cmd === 'sheetTabs') {
        return {
          ok: true,
          activeSheet: activeSheet().name,
          sheetTabs: sheets.map((s, idx) => ({ name: s.name, active: idx === state.activeIdx, hitVisible: true, point: { x: 80 + idx * 80, y: 500 } })),
        }
      }
      if (cmd === 'addSheetButton') return { ok: true, present: true, enabled: true, hitVisible: true, point: pts.addSheet }
      if (cmd === 'sheetTabDropdown') {
        const idx = sheets.findIndex(s => s.name === arg.sheet)
        if (idx < 0) return { ok: true, present: false }
        return { ok: true, present: true, active: idx === state.activeIdx, point: { x: 80 + idx * 80, y: 500 }, dropdownPoint: { x: 95 + idx * 80, y: 500 } }
      }
      if (cmd === 'dropdownMenu') {
        if (!state.tabDropdownOpen) return { ok: true, open: false }
        if (arg.names.includes('Rename')) return { ok: true, open: true, matchedName: 'Rename', disabled: false, point: pts.tabDropRename }
        if (arg.names.includes('Duplicate')) return { ok: true, open: true, matchedName: 'Duplicate', disabled: false, point: pts.tabDropDup }
        if (arg.names.includes('Delete')) return { ok: true, open: true, matchedName: 'Delete', disabled: false, point: pts.tabDropDel }
        return { ok: true, open: true }
      }
      if (cmd === 'sheetTabRenameInput') return { ok: true, open: state.renameOpen, focused: state.renameOpen, value: state.renameInput, point: pts.renameInp }
      if (cmd === 'resizeDialog') return { ok: true, open: state.resizeOpen !== null, specifyChecked: true, inputPoint: pts.resizeInp, focused: state.resizeOpen !== null, value: state.resizeVal, okPoint: pts.resizeOk }
      if (cmd === 'menuSearch') return { ok: true, present: state.menuSearchOpen, enabled: true, focused: state.menuSearchOpen, value: state.menuSearchVal, point: pts.menuSearch }
      if (cmd === 'setMenuSearch') { state.menuSearchVal = String(arg.value ?? ''); return { ok: true, value: state.menuSearchVal, readback: true } }
      if (cmd === 'menuItem') {
        if (!state.menuSearchOpen || !state.menuSearchVal) return { ok: true, present: false }
        return { ok: true, present: true, disabled: false, matchedName: state.menuSearchVal, point: pts.menuItem }
      }
      if (cmd === 'state') {
        return {
          ok: true,
          readOnly: false,
          dialog: { ok: true, open: state.confirmDeleteOpen },
          nameBox: { ok: true, present: true, enabled: true, hitVisible: true, focused: false, value: state.selected, point: pts.nameBox },
          formulaBar: { ok: true, present: true, enabled: true, focused: false },
          inlineEditorActive: false,
          activeSheet: activeSheet().name,
          sheetTabs: sheets.map((s, idx) => ({ name: s.name, active: idx === state.activeIdx, hitVisible: true, point: { x: 80 + idx * 80, y: 500 } })),
        }
      }
      return { ok: false, code: 'BAD_PROBE' }
    },
    trustedClick: async (_id, x, y) => {
      if (x === pts.nameBox.x && y === pts.nameBox.y) { state.nameBoxFocused = true; state.nameBoxInput = state.selected; return }
      if (x === pts.addSheet.x && y === pts.addSheet.y) {
        state.nextGid += 1
        sheets.push({ name: `Sheet${sheets.length + 1}`, gid: String(state.nextGid), cells: {}, frozen: { rows: 0, columns: 0 }, rowHeights: {}, colWidths: {} })
        state.activeIdx = sheets.length - 1
        return
      }
      if (y === 500 && x >= 80 && x <= 400) {
        const idx = Math.floor((x - 80) / 80)
        if ((x - 80) % 80 >= 10) state.tabDropdownOpen = sheets[idx]?.name ?? null
        else if (sheets[idx]) state.activeIdx = idx
        return
      }
      if (x === pts.tabDropRename.x && y === pts.tabDropRename.y) { state.tabDropdownOpen = null; state.renameOpen = true; state.renameInput = activeSheet().name; return }
      if (x === pts.tabDropDup.x && y === pts.tabDropDup.y) {
        state.tabDropdownOpen = null
        state.nextGid += 1
        const src = activeSheet()
        sheets.push({ ...structuredClone(src), name: `Copy of ${src.name}`, gid: String(state.nextGid) })
        state.activeIdx = sheets.length - 1
        return
      }
      if (x === pts.tabDropDel.x && y === pts.tabDropDel.y) { state.tabDropdownOpen = null; state.confirmDeleteOpen = true; return }
      if (x === pts.delConfirmOk.x && y === pts.delConfirmOk.y) {
        state.confirmDeleteOpen = false
        sheets.splice(state.activeIdx, 1)
        state.activeIdx = 0
        return
      }
      if (x === pts.menuItem.x && y === pts.menuItem.y) {
        applyMenuCommand(state.menuSearchVal)
        state.menuSearchOpen = false
        return
      }
      if (x === pts.resizeOk.x && y === pts.resizeOk.y) {
        const px = Number(state.resizeVal)
        const sh = activeSheet()
        if (state.resizeOpen === 'row') {
          const m = /^(\d+):(\d+)$/u.exec(state.selected)
          for (let r = Number(m[1]); r <= Number(m[2]); r += 1) sh.rowHeights[r] = px * 0.75
        } else if (state.resizeOpen === 'column') {
          const m = /^([A-Z]+):([A-Z]+)$/u.exec(state.selected)
          const sCol = parseA1Cell(`${m[1]}1`).col
          const eCol = parseA1Cell(`${m[2]}1`).col
          for (let c = sCol; c <= eCol; c += 1) sh.colWidths[c] = px
        }
        state.resizeOpen = null
      }
    },
    insertTrustedText: async (_id, text) => {
      if (state.nameBoxFocused) state.nameBoxInput = text
      else if (state.renameOpen) state.renameInput = text
      else if (state.resizeOpen) state.resizeVal = text
    },
    dispatchTrustedKey: async (_id, spec, modifiers = 0) => {
      if (spec.key === '/' && (modifiers & 1)) { state.menuSearchOpen = true; return }
      if (state.nameBoxFocused && spec.key === 'Enter') {
        state.nameBoxFocused = false
        state.selected = state.nameBoxInput.trim().toUpperCase()
        return
      }
      if (state.renameOpen && spec.key === 'Enter') {
        activeSheet().name = state.renameInput.trim()
        state.renameOpen = false
      }
    },
    fetchExport: async (_url, format) => {
      assert.equal(format, 'xlsx')
      return { bytes: buildStructureXlsx(sheets) }
    },
  }
  return { driver, sheets }
}

test('sheetsStructure switches, adds, renames, duplicates, and deletes tabs and fails closed on last sheet or duplicate names', async () => {
  const { driver, sheets } = makeStructureDriver()

  const switched = await sheetsStructure({}, { action: 'structure', operation: 'switch_sheet', target_sheet: 'Summary' }, driver)
  assert.equal(switched.view, 'none')
  assert.equal(switched.sheets.status, 'completed')
  assert.equal(switched.sheets.verifiedBy, 'sheet-tab')
  assert.equal(switched.sheets.sheet, 'Summary')

  const already = await sheetsStructure({}, { action: 'structure', operation: 'switch_sheet', target_sheet: 'Summary' }, driver)
  assert.equal(already.sheets.status, 'already_applied')

  await assert.rejects(
    () => sheetsStructure({}, { action: 'structure', operation: 'add_sheet', new_name: 'Summary' }, driver),
    err => err.code === 'SHEETS_TAB_NAME_CONFLICT' && err.mutationPossible === false,
  )

  const added = await sheetsStructure({}, { action: 'structure', operation: 'add_sheet', new_name: 'Q4' }, driver)
  assert.equal(added.sheets.status, 'completed')
  assert.deepEqual(added.sheets.sheets, ['Sheet1', 'Summary', 'Q4'])

  const renamed = await sheetsStructure({}, { action: 'structure', operation: 'rename_sheet', target_sheet: 'Q4', new_name: 'Q4 Final' }, driver)
  assert.equal(renamed.sheets.status, 'completed')
  assert.ok(renamed.sheets.sheets.includes('Q4 Final'))

  const dup = await sheetsStructure({}, { action: 'structure', operation: 'duplicate_sheet', target_sheet: 'Summary', new_name: 'Summary Backup' }, driver)
  assert.equal(dup.sheets.sheets.length, 4)

  const del = await sheetsStructure({}, { action: 'structure', operation: 'delete_sheet', target_sheet: 'Summary Backup' }, driver)
  assert.equal(del.sheets.sheets.length, 3)

  // Deleting down to 1 sheet refuses last sheet before mutating
  sheets.splice(1)
  await assert.rejects(
    () => sheetsStructure({}, { action: 'structure', operation: 'delete_sheet', target_sheet: 'Sheet1' }, driver),
    err => err.code === 'SHEETS_LAST_SHEET' && err.mutationPossible === false,
  )
})

test('sheetsStructure freezes rows/cols and inserts/deletes/resizes rows and columns with XLSX shift verification', async () => {
  const { driver } = makeStructureDriver()

  const frozen = await sheetsStructure({}, { action: 'structure', operation: 'freeze', rows: 1, columns: 1 }, driver)
  assert.equal(frozen.sheets.status, 'completed')
  assert.deepEqual(frozen.sheets.frozen, { rows: 1, columns: 1 })
  const frozenSame = await sheetsStructure({}, { action: 'structure', operation: 'freeze', rows: 1, columns: 1 }, driver)
  assert.equal(frozenSame.sheets.status, 'already_applied')

  const insRow = await sheetsStructure({}, { action: 'structure', operation: 'insert_rows', index: 2, count: 2, position: 'above' }, driver)
  assert.equal(insRow.sheets.status, 'completed')

  const delRow = await sheetsStructure({}, { action: 'structure', operation: 'delete_rows', start: 2, end: 3 }, driver)
  assert.equal(delRow.sheets.status, 'completed')

  const resizeRow = await sheetsStructure({}, { action: 'structure', operation: 'resize_rows', start: 1, end: 2, pixels: 48 }, driver)
  assert.equal(resizeRow.sheets.status, 'completed')

  const insCol = await sheetsStructure({}, { action: 'structure', operation: 'insert_columns', index: 2, count: 1, position: 'left' }, driver)
  assert.equal(insCol.sheets.status, 'completed')

  const delCol = await sheetsStructure({}, { action: 'structure', operation: 'delete_columns', start: 2, end: 2 }, driver)
  assert.equal(delCol.sheets.status, 'completed')

  const resizeCol = await sheetsStructure({}, { action: 'structure', operation: 'resize_columns', start: 1, end: 2, pixels: 180 }, driver)
  assert.equal(resizeCol.sheets.status, 'completed')
})
