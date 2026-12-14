import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { parseXlsxSheet } from '../../sidepanel/sheets-ops.js'
import { sheetsFormat, verifySheetsFormatEdits } from '../../sidepanel/sheets-format.js'

const BASE_URL = 'https://docs.google.com/spreadsheets/d/sheet_fmt_1/edit?gid=0#gid=0'

function buildStyledXlsx({ cells = {}, merges = [] } = {}) {
  const utf8 = new TextEncoder()
  const fonts = ['<font><name val="Arial"/><sz val="10"/></font>']
  const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>']
  const borders = ['<border><left/><right/><top/><bottom/></border>']
  const customNumFmts = []
  const xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>']

  const encodeBorderSide = (tag, b) => {
    if (!b || b.style === 'none') return `<${tag}/>`
    const col = b.color ? `<color rgb="FF${b.color.replace('#', '').toUpperCase()}"/>` : ''
    return `<${tag} style="${b.style}">${col}</${tag}>`
  }

  const rowMap = new Map()
  for (const [ref, spec] of Object.entries(cells)) {
    const s = spec.style ?? {}
    const fontId = fonts.length
    fonts.push(`<font>${s.bold ? '<b/>' : ''}${s.italic ? '<i/>' : ''}${s.strikethrough ? '<strike/>' : ''}${s.underline ? '<u/>' : ''}<name val="${s.font ?? 'Arial'}"/><sz val="${s.fontSize ?? 10}"/>${s.color ? `<color rgb="FF${s.color.replace('#', '').toUpperCase()}"/>` : ''}</font>`)
    let fillId = 0
    if (s.fill && s.fill !== 'none') {
      fillId = fills.length
      fills.push(`<fill><patternFill patternType="solid"><fgColor rgb="FF${s.fill.replace('#', '').toUpperCase()}"/></patternFill></fill>`)
    }
    let borderId = 0
    if (s.borders) {
      borderId = borders.length
      borders.push(`<border>${encodeBorderSide('left', s.borders.left)}${encodeBorderSide('right', s.borders.right)}${encodeBorderSide('top', s.borders.top)}${encodeBorderSide('bottom', s.borders.bottom)}</border>`)
    }
    let numFmtId = 0
    if (s.numFmt) {
      numFmtId = 164 + customNumFmts.length
      customNumFmts.push(`<numFmt numFmtId="${numFmtId}" formatCode="${s.numFmt}"/>`)
    } else if (Number.isInteger(s.numFmtId)) {
      numFmtId = s.numFmtId
    }
    const xfId = xfs.length
    const alignAttrs = [
      s.align ? `horizontal="${s.align}"` : '',
      s.valign ? `vertical="${s.valign}"` : '',
      s.wrap ? 'wrapText="1"' : '',
    ].filter(Boolean).join(' ')
    const alignXml = alignAttrs ? `<alignment ${alignAttrs}/>` : ''
    xfs.push(`<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}">${alignXml}</xf>`)

    const r = Number(/\d+$/u.exec(ref)?.[0] ?? 1)
    const list = rowMap.get(r) ?? []
    list.push(`<c r="${ref}" s="${xfId}" t="inlineStr"><is><t>${spec.value ?? ''}</t></is></c>`)
    rowMap.set(r, list)
  }

  const rowsXml = [...rowMap.entries()].sort((a, b) => a[0] - b[0]).map(([r, list]) => `<row r="${r}">${list.join('')}</row>`).join('')
  const mergesXml = merges.length > 0 ? `<mergeCells count="${merges.length}">${merges.map(m => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : ''
  const stylesXml = `<styleSheet>${customNumFmts.length ? `<numFmts count="${customNumFmts.length}">${customNumFmts.join('')}</numFmts>` : ''}<fonts count="${fonts.length}">${fonts.join('')}</fonts><fills count="${fills.length}">${fills.join('')}</fills><borders count="${borders.length}">${borders.join('')}</borders><cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs></styleSheet>`

  const entries = [
    { name: 'xl/workbook.xml', content: '<workbook><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', content: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>' },
    { name: 'xl/styles.xml', content: stylesXml },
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

test('verifySheetsFormatEdits validates styles, OOXML valign=center, borders, merges, and detects collateral edits', async () => {
  const before = await parseXlsxSheet(buildStyledXlsx({
    cells: {
      A1: { value: 'Header' },
      B1: { value: 'KeepB1' },
      A2: { value: '0.25' },
    },
  }), 'Sheet1')

  const afterOk = await parseXlsxSheet(buildStyledXlsx({
    cells: {
      A1: {
        value: 'Header',
        style: {
          bold: true,
          font: 'Roboto',
          fontSize: 12,
          color: '#ffffff',
          fill: '#1f4e79',
          align: 'center',
          valign: 'center',
          wrap: true,
          borders: {
            top: { style: 'thin', color: '#000000' },
            bottom: { style: 'thin', color: '#000000' },
            left: { style: 'thin', color: '#000000' },
            right: { style: 'thin', color: '#000000' },
          },
        },
      },
      B1: { value: 'KeepB1' },
      A2: { value: '0.25', style: { numFmtId: 9 } },
    },
    merges: ['A1:B1'],
  }), 'Sheet1')

  const ok = verifySheetsFormatEdits(before, afterOk, [
    {
      range: 'A1',
      bold: true,
      font: 'Roboto',
      font_size: 12,
      color: '#ffffff',
      fill: '#1f4e79',
      align: 'center',
      valign: 'middle',
      wrap: 'wrap',
      borders: { style: 'solid', color: '#000000', sides: ['all'] },
    },
    { range: 'A2', number_format: 'percent' },
    { range: 'A1:B1', merge: 'merge_all' },
  ])
  // KeepB1 cleared inside A1:B1 merge vs preserved is fine when expectedMergedInteriors skips interior B1, while A1 didn't change.
  assert.equal(ok.ok, true)

  const afterBad = await parseXlsxSheet(buildStyledXlsx({
    cells: {
      A1: { value: 'MUTATED', style: { bold: true } },
      B1: { value: 'KeepB1' },
      A2: { value: '0.25' },
    },
  }), 'Sheet1')
  const bad = verifySheetsFormatEdits(before, afterBad, [{ range: 'A1', bold: true }])
  assert.equal(bad.ok, false)
  assert.equal(bad.collateralChanges.length, 1)
})

function makeFormatDriver({ initialCells = { A1: { value: 'Title' }, B1: { value: 'Sub' } } } = {}) {
  const state = {
    cells: structuredClone(initialCells),
    merges: [],
    selected: 'A1',
    nameBoxFocused: false,
    nameBoxInput: 'A1',
    fontSizeFocused: false,
    fontSizeInput: '10',
    fontMenuOpen: false,
    colorMenuOpen: false,
    colorMenuAttr: null,
    colorDialogOpen: false,
    colorDialogFocused: false,
    colorDialogHex: '',
    dropdownOpen: null,
    menuSearchOpen: false,
    menuSearchQuery: '',
    numFmtDialogOpen: false,
    numFmtValue: '',
    nowMs: 1_000,
    snapshots: 0,
    dialogOpen: false,
  }

  const pts = {
    nameBox: { x: 20, y: 10 },
    bold: { x: 100, y: 50 },
    fill: { x: 140, y: 50 },
    font: { x: 180, y: 50 },
    fontSize: { x: 210, y: 50 },
    valign: { x: 240, y: 50 },
    moreFormats: { x: 270, y: 50 },
    merge: { x: 300, y: 50 },
    customColorBtn: { x: 145, y: 120 },
    hexInput: { x: 150, y: 180 },
    hexSave: { x: 180, y: 220 },
    valignMiddle: { x: 245, y: 100 },
    customNumFmtOpt: { x: 275, y: 120 },
    numFmtInput: { x: 300, y: 200 },
    numFmtApply: { x: 340, y: 240 },
    mergeAllOpt: { x: 305, y: 100 },
    fontRobotoOpt: { x: 185, y: 120 },
  }

  const applyToSelected = mutator => {
    const clean = state.selected.split(':')
    if (clean.length === 1) {
      state.cells[clean[0]].style = { ...(state.cells[clean[0]].style ?? {}), ...mutator(state.cells[clean[0]].style) }
    } else {
      for (const ref of Object.keys(state.cells)) {
        state.cells[ref].style = { ...(state.cells[ref].style ?? {}), ...mutator(state.cells[ref].style) }
      }
    }
  }

  const driver = {
    now: () => state.nowMs,
    sleep: async ms => { state.nowMs += ms },
    assertCommandActive: () => {},
    getWindowId: async () => 1,
    getActiveTab: async () => ({ id: 8, title: 'Fmt - Google Sheets', url: BASE_URL }),
    getTab: async () => ({ id: 8, title: 'Fmt - Google Sheets', url: BASE_URL }),
    tabSummary: tab => ({ id: tab.id, title: tab.title, url: tab.url }),
    invalidateExportCache: () => {},
    withDebugger: async (_tabId, fn) => fn(_tabId),
    snapshot: async () => {
      state.snapshots += 1
      return { tab: { id: 8, title: 'Fmt - Google Sheets', url: BASE_URL }, image: { data: 'AA', mimeType: 'image/jpeg', width: 100, height: 100 } }
    },
    runInTab: async (_tabId, _fn, [cmd, arg]) => {
      if (cmd === 'nameBox') return { ok: true, present: true, enabled: true, hitVisible: true, focused: state.nameBoxFocused, value: state.nameBoxFocused ? state.nameBoxInput : state.selected, point: pts.nameBox }
      if (cmd === 'dialog') return { ok: true, open: state.dialogOpen }
      if (cmd === 'sheetTabs') return { ok: true, activeSheet: 'Sheet1', sheetTabs: [{ name: 'Sheet1', active: true }] }
      if (cmd === 'saveStatus') return { ok: true, available: true, saved: true, saving: false }
      if (cmd === 'state') {
        return {
          ok: true,
          readOnly: false,
          dialog: { ok: true, open: state.dialogOpen },
          nameBox: { ok: true, present: true, enabled: true, hitVisible: true, focused: false, value: state.selected, point: pts.nameBox },
          formulaBar: { ok: true, present: true, enabled: true, focused: false },
          inlineEditorActive: false,
          activeSheet: 'Sheet1',
          sheetTabs: [{ name: 'Sheet1', active: true }],
        }
      }
      if (cmd === 'formatToolbar') {
        const s = state.cells.A1?.style ?? {}
        return {
          ok: true,
          controls: {
            bold: { present: true, enabled: true, hitVisible: true, pressed: Boolean(s.bold), point: pts.bold },
            fill: { present: true, enabled: true, hitVisible: true, point: pts.fill },
            font: { present: true, enabled: true, hitVisible: true, point: pts.font },
            fontSize: { present: true, enabled: true, hitVisible: true, focused: state.fontSizeFocused, value: state.fontSizeInput, inputPoint: pts.fontSize, point: pts.fontSize },
            valign: { present: true, enabled: true, hitVisible: true, point: pts.valign },
            moreFormats: { present: true, enabled: true, hitVisible: true, point: pts.moreFormats },
            merge: { present: true, enabled: true, hitVisible: true, point: pts.merge },
          },
        }
      }
      if (cmd === 'colorMenu') {
        return { ok: true, open: state.colorMenuOpen, customPoint: pts.customColorBtn }
      }
      if (cmd === 'colorDialog') {
        return { ok: true, open: state.colorDialogOpen, enabled: true, focused: state.colorDialogFocused, value: state.colorDialogHex, parsed: state.colorDialogHex.startsWith('#') ? state.colorDialogHex : undefined, point: pts.hexInput, okPoint: pts.hexSave }
      }
      if (cmd === 'fontMenu') {
        const found = String(arg?.value ?? '').toLowerCase() === 'roboto'
        return { ok: true, open: state.fontMenuOpen, found, disabled: false, checked: false, point: found ? pts.fontRobotoOpt : undefined }
      }
      if (cmd === 'dropdownMenu') {
        if (!state.dropdownOpen) return { ok: true, open: false }
        if (state.dropdownOpen === 'valign' && arg.names.includes('Middle')) return { ok: true, open: true, matchedName: 'Middle', disabled: false, point: pts.valignMiddle }
        if (state.dropdownOpen === 'moreFormats' && arg.names.includes('Custom number format')) return { ok: true, open: true, matchedName: 'Custom number format', disabled: false, point: pts.customNumFmtOpt }
        if (state.dropdownOpen === 'merge' && arg.names.includes('Merge all')) return { ok: true, open: true, matchedName: 'Merge all', disabled: false, point: pts.mergeAllOpt }
        return { ok: true, open: true }
      }
      if (cmd === 'numberFormatDialog') {
        return { ok: true, open: state.numFmtDialogOpen, inputPoint: pts.numFmtInput, focused: true, value: state.numFmtValue, applyPoint: pts.numFmtApply }
      }
      return { ok: false, code: 'BAD_PROBE' }
    },
    trustedClick: async (_id, x, y) => {
      if (x === pts.nameBox.x && y === pts.nameBox.y) { state.nameBoxFocused = true; state.nameBoxInput = state.selected }
      else if (x === pts.bold.x && y === pts.bold.y) applyToSelected(s => ({ bold: !s?.bold }))
      else if (x === pts.fill.x && y === pts.fill.y) state.colorMenuOpen = true
      else if (x === pts.customColorBtn.x && y === pts.customColorBtn.y) { state.colorMenuOpen = false; state.colorDialogOpen = true }
      else if (x === pts.hexInput.x && y === pts.hexInput.y) state.colorDialogFocused = true
      else if (x === pts.hexSave.x && y === pts.hexSave.y) {
        applyToSelected(() => ({ fill: state.colorDialogHex }))
        state.colorDialogOpen = false
        state.colorDialogFocused = false
      } else if (x === pts.font.x && y === pts.font.y) state.fontMenuOpen = true
      else if (x === pts.fontRobotoOpt.x && y === pts.fontRobotoOpt.y) { applyToSelected(() => ({ font: 'Roboto' })); state.fontMenuOpen = false }
      else if (x === pts.fontSize.x && y === pts.fontSize.y) { state.fontSizeFocused = true; state.fontSizeInput = '' }
      else if (x === pts.valign.x && y === pts.valign.y) state.dropdownOpen = 'valign'
      else if (x === pts.valignMiddle.x && y === pts.valignMiddle.y) { applyToSelected(() => ({ valign: 'center' })); state.dropdownOpen = null }
      else if (x === pts.moreFormats.x && y === pts.moreFormats.y) state.dropdownOpen = 'moreFormats'
      else if (x === pts.customNumFmtOpt.x && y === pts.customNumFmtOpt.y) { state.dropdownOpen = null; state.numFmtDialogOpen = true; state.numFmtValue = '' }
      else if (x === pts.numFmtApply.x && y === pts.numFmtApply.y) { applyToSelected(() => ({ numFmt: state.numFmtValue })); state.numFmtDialogOpen = false }
      else if (x === pts.merge.x && y === pts.merge.y) state.dropdownOpen = 'merge'
      else if (x === pts.mergeAllOpt.x && y === pts.mergeAllOpt.y) { state.merges = ['A1:B1']; state.dropdownOpen = null }
    },
    insertTrustedText: async (_id, text) => {
      if (state.nameBoxFocused) state.nameBoxInput = text
      else if (state.colorDialogFocused) state.colorDialogHex = text.toLowerCase()
      else if (state.fontSizeFocused) state.fontSizeInput = text
      else if (state.numFmtDialogOpen) state.numFmtValue = text
    },
    dispatchTrustedKey: async (_id, spec) => {
      if (state.nameBoxFocused && spec.key === 'Enter') {
        state.nameBoxFocused = false
        state.selected = state.nameBoxInput.trim().toUpperCase()
      } else if (state.fontSizeFocused && spec.key === 'Enter') {
        state.fontSizeFocused = false
        applyToSelected(() => ({ fontSize: Number(state.fontSizeInput) }))
      } else if (spec.key === 'Escape') {
        state.fontMenuOpen = false
        state.colorMenuOpen = false
      }
    },
    fetchExport: async (_url, format) => {
      assert.equal(format, 'xlsx')
      return { bytes: buildStyledXlsx({ cells: state.cells, merges: state.merges }) }
    },
  }
  return { driver, state }
}

test('sheetsFormat applies bold, custom hex fill, font, font_size, valign, custom number format, and merge with XLSX verification', async () => {
  const { driver, state } = makeFormatDriver()
  const res = await sheetsFormat({}, {
    action: 'format',
    edits: [
      { range: 'A1', bold: true, fill: '#123456', font: 'Roboto', font_size: 14, valign: 'middle', number_format: '$#,##0' },
      { range: 'A1:B1', merge: 'merge_all' },
    ],
  }, driver)
  assert.equal(res.view, 'none')
  assert.equal(res.sheets.status, 'completed')
  assert.equal(res.sheets.formattedCount, 2)
  assert.equal(state.snapshots, 0)

  // Immediate rerun short-circuits already_applied without UI edits
  const again = await sheetsFormat({}, {
    action: 'format',
    edits: [{ range: 'A1', bold: true, fill: '#123456', font: 'Roboto', font_size: 14, valign: 'middle' }],
  }, driver)
  assert.equal(again.sheets.status, 'already_applied')
})

test('sheetsFormat fails closed with SHEETS_FONT_MISSING and reports partial on second edit failure', async () => {
  const { driver } = makeFormatDriver()
  const partialRes = await sheetsFormat({}, {
    action: 'format',
    edits: [
      { range: 'A1', bold: true },
      { range: 'B1', font: 'NonExistentFont' },
    ],
  }, driver)
  assert.equal(partialRes.sheets.status, 'partial')
  assert.equal(partialRes.sheets.formattedCount, 1)
  assert.equal(partialRes.sheets.failedIndex, 1)
  assert.equal(partialRes.sheets.failedRange, 'B1')
  assert.equal(partialRes.sheets.failure.code, 'SHEETS_FONT_MISSING')
})
