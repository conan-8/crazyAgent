import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { sheetsRead } from '../../sidepanel/sheets.js'

const BASE_URL = 'https://docs.google.com/spreadsheets/d/sheet_read_1/edit?gid=0#gid=0'

function buildWorkbookXlsx(sheets) {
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
  sheets.forEach((s, i) => {
    const rowMap = new Map()
    for (const [ref, spec] of Object.entries(s.cells ?? {})) {
      const r = Number(/\d+$/u.exec(ref)?.[0] ?? 1)
      const list = rowMap.get(r) ?? []
      const f = spec.formula ? `<f>${spec.formula.replace(/^=/u, '')}</f>` : ''
      if (f) {
        list.push(`<c r="${ref}" t="n">${f}<v>${spec.value ?? ''}</v></c>`)
      } else {
        list.push(`<c r="${ref}" t="inlineStr"><is><t>${spec.value ?? ''}</t></is></c>`)
      }
      rowMap.set(r, list)
    }
    const rowsXml = [...rowMap.entries()].sort((a, b) => a[0] - b[0]).map(([r, list]) => `<row r="${r}">${list.join('')}</row>`).join('')
    const mergesXml = Array.isArray(s.merges) && s.merges.length > 0
      ? `<mergeCells count="${s.merges.length}">${s.merges.map(m => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`
      : ''
    const paneXml = s.frozen ? `<sheetViews><sheetView><pane state="frozen" xSplit="${s.frozen.columns ?? 0}" ySplit="${s.frozen.rows ?? 0}"/></sheetView></sheetViews>` : ''
    entries.push({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      content: `<worksheet>${paneXml}<sheetData>${rowsXml}</sheetData>${mergesXml}</worksheet>`,
    })
  })
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const entry of entries) {
    const nameBytes = utf8.encode(entry.name)
    const raw = utf8.encode(entry.content)
    const compressed = deflateRawSync(raw)
    const local = Buffer.alloc(30 + nameBytes.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    Buffer.from(nameBytes).copy(local, 30)
    const cd = Buffer.alloc(46 + nameBytes.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(8, 10)
    cd.writeUInt32LE(compressed.length, 20)
    cd.writeUInt32LE(raw.length, 24)
    cd.writeUInt16LE(nameBytes.length, 28)
    cd.writeUInt32LE(offset, 42)
    Buffer.from(nameBytes).copy(cd, 46)
    localParts.push(local, compressed)
    centralParts.push(cd)
    offset += local.length + compressed.length
  }
  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  const combined = Buffer.concat([...localParts, cdBuf, eocd])
  return combined.buffer.slice(combined.byteOffset, combined.byteOffset + combined.byteLength)
}

function makeReadDriver({ readOnly = false } = {}) {
  let debuggerCalls = 0
  let tabClicks = 0
  const exportCalls = []
  const xlsxBytes = buildWorkbookXlsx([
    {
      name: 'Sheet1',
      frozen: { rows: 1, columns: 0 },
      merges: ['D1:E1'],
      cells: {
        A1: { value: 'Item' }, B1: { value: 'Qty' }, C1: { value: 'Total' }, D1: { value: 'Note' },
        A2: { value: 'Pen' }, B2: { value: '2' }, C2: { formula: '=B2*5', value: '10' },
        A3: { value: 'Pad' }, B3: { value: '3' }, C3: { formula: '=B3*5', value: '15' },
        A4: { value: 'Ink' }, B4: { value: '1' }, C4: { formula: '=B4*5', value: '5' },
      },
    },
    {
      name: 'Summary',
      frozen: { rows: 0, columns: 1 },
      cells: {
        A1: { value: 'Grand Total' },
        B1: { formula: '=SUM(Sheet1!C2:C4)', value: '30' },
      },
    },
  ])
  const csvBody = [
    'Item,Qty,Total,Note',
    'Pen,2,10',
    'Pad,3,15',
    'Ink,1,5',
  ].join('\n')

  return {
    get debuggerCalls() { return debuggerCalls },
    get tabClicks() { return tabClicks },
    exportCalls,
    driver: {
      now: () => 1_000,
      sleep: async () => {},
      assertCommandActive: () => {},
      getWindowId: async () => 1,
      getActiveTab: async () => ({ id: 5, title: 'Inventory - Google Sheets', url: BASE_URL }),
      getTab: async () => ({ id: 5, title: 'Inventory - Google Sheets', url: BASE_URL }),
      tabSummary: tab => ({ id: tab.id, title: tab.title, url: tab.url }),
      withDebugger: async (_tabId, fn) => {
        debuggerCalls += 1
        return fn(_tabId)
      },
      runInTab: async (_tabId, _probe, [cmd]) => {
        if (cmd === 'state') {
          return {
            ok: true,
            readOnly,
            activeSheet: 'Sheet1',
            sheetTabs: [{ name: 'Sheet1', active: true }, { name: 'Summary', active: false }],
            nameBox: { present: true, value: 'C2' },
            formulaBar: { present: true, enabled: !readOnly, text: '=B2*5' },
          }
        }
        return { ok: false, code: 'BAD_PROBE' }
      },
      fetchExport: async (_url, format, opts) => {
        exportCalls.push({ format, opts })
        if (format === 'csv') return { body: csvBody }
        if (format === 'xlsx') return { bytes: xlsxBytes.slice(0) }
        throw new Error(`Unexpected format ${format}`)
      },
      trustedClick: async () => { tabClicks += 1 },
    },
  }
}

test('sheetsRead reads active sheet values & formulas cleanly with zero debugger or focus changes', async () => {
  const ctx = makeReadDriver({ readOnly: true })
  const res = await sheetsRead({}, { action: 'read', include: 'both' }, ctx.driver)
  assert.equal(ctx.debuggerCalls, 0)
  assert.equal(ctx.tabClicks, 0)
  assert.equal(res.view, 'none')
  assert.equal(res.screenshotSkipped, true)
  assert.equal(res.sheets.status, 'completed')
  assert.equal(res.sheets.verifiedBy, 'export')
  assert.equal(res.sheets.readOnly, true)
  assert.equal(res.sheets.selectedCell, 'C2')
  assert.deepEqual(res.sheets.sheets, ['Sheet1', 'Summary'])
  assert.deepEqual(res.sheets.frozen, { rows: 1, columns: 0 })
  assert.deepEqual(res.sheets.merges, ['D1:E1'])
  assert.equal(res.sheets.usedRange, 'A1:D4')
  assert.equal(res.sheets.rows[1].cells[2], '10')
  assert.equal(res.sheets.formulas.C2, '=B2*5')
})

test('sheetsRead supports bounded range slicing, pagination offsets, and formulas-only include', async () => {
  const ctx = makeReadDriver()
  const page1 = await sheetsRead({}, {
    action: 'read',
    range: 'A1:C4',
    include: 'formulas',
    max_rows: 2,
    max_cols: 2,
    row_offset: 1,
    col_offset: 1,
  }, ctx.driver)
  assert.equal(page1.sheets.range, 'B2:C3')
  assert.deepEqual(page1.sheets.colHeaders, ['B', 'C'])
  assert.deepEqual(page1.sheets.rows, [
    { row: 2, cells: ['2', '=B2*5'] },
    { row: 3, cells: ['3', '=B3*5'] },
  ])
  assert.equal(page1.sheets.totalRows, 4)
  assert.equal(page1.sheets.totalCols, 3)
  assert.equal(page1.sheets.truncated, true)
  assert.equal(page1.sheets.nextRowOffset, 3)
  assert.equal(page1.sheets.nextColOffset, null)
})

test('sheetsRead reads an explicit inactive sheet tab via XLSX without switching the active browser tab', async () => {
  const ctx = makeReadDriver()
  const res = await sheetsRead({}, { action: 'read', sheet: 'Summary', include: 'both' }, ctx.driver)
  assert.equal(ctx.debuggerCalls, 0)
  assert.equal(ctx.exportCalls.some(c => c.format === 'csv'), false)
  assert.equal(res.sheets.sheet, 'Summary')
  assert.equal(res.sheets.activeSheet, 'Sheet1')
  assert.equal(res.sheets.gid, undefined)
  assert.deepEqual(res.sheets.frozen, { rows: 0, columns: 1 })
  assert.deepEqual(res.sheets.rows, [{ row: 1, cells: ['Grand Total', '30'] }])
  assert.equal(res.sheets.formulas.B1, '=SUM(Sheet1!C2:C4)')
})

test('sheetsRead fails closed when requesting a non-existent sheet tab', async () => {
  const ctx = makeReadDriver()
  await assert.rejects(() => sheetsRead({}, { action: 'read', sheet: 'NoSuchTab' }, ctx.driver), /not found/i)
})
