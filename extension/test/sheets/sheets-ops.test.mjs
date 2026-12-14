import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import {
  SHEETS_FORMULA_ERRORS,
  colLettersToIndex,
  csvCellAt,
  diffCsvGrids,
  indexToColLetters,
  normalizeFormula,
  parseA1Cell,
  parseA1Range,
  parseCsvGrid,
  parseSheetsNumeric,
  parseXlsxSheet,
  sheetsGid,
  sheetsSameSpreadsheet,
  sheetsSameTab,
  sheetsSpreadsheetId,
  sheetsUrl,
  sheetsValueMatches,
} from '../../sidepanel/sheets-ops.js'

const URL_GID0 = 'https://docs.google.com/spreadsheets/d/sheet_1-X/edit?gid=0#gid=0'
const URL_GID5 = 'https://docs.google.com/spreadsheets/d/sheet_1-X/edit?gid=0#gid=5'

function buildTestZip(entries, { useDataDescriptorFlag = false } = {}) {
  const localParts = []
  const centralParts = []
  let offset = 0
  const utf8 = new TextEncoder()

  for (const entry of entries) {
    const nameBytes = utf8.encode(entry.name)
    const rawBytes = typeof entry.content === 'string' ? utf8.encode(entry.content) : Buffer.from(entry.content)
    const method = entry.method ?? 8
    const payload = method === 8 ? deflateRawSync(rawBytes) : rawBytes
    const declaredCompressedSize = entry.compressedSizeOverride ?? payload.length
    const declaredUncompressedSize = entry.uncompressedSizeOverride ?? rawBytes.length

    const local = Buffer.alloc(30 + nameBytes.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(useDataDescriptorFlag ? 0x0008 : 0, 6)
    local.writeUInt16LE(method, 8)
    // Simulate Chrome/Sheets data-descriptor local headers where local sizes are 0 while Central Directory holds true sizes.
    local.writeUInt32LE(useDataDescriptorFlag ? 0 : declaredCompressedSize, 18)
    local.writeUInt32LE(useDataDescriptorFlag ? 0 : declaredUncompressedSize, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    Buffer.from(nameBytes).copy(local, 30)

    const cd = Buffer.alloc(46 + nameBytes.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(useDataDescriptorFlag ? 0x0008 : 0, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(declaredCompressedSize, 20)
    cd.writeUInt32LE(declaredUncompressedSize, 24)
    cd.writeUInt16LE(nameBytes.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt32LE(offset, 42)
    Buffer.from(nameBytes).copy(cd, 46)

    localParts.push(local, payload)
    centralParts.push(cd)
    offset += local.length + payload.length
  }

  const cdBuffer = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt16LE(entries.length, 12)
  eocd.writeUInt32LE(cdBuffer.length, 12)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(offset, 16)

  const combined = Buffer.concat([...localParts, cdBuffer, eocd])
  return combined.buffer.slice(combined.byteOffset, combined.byteOffset + combined.byteLength)
}

test('Sheets URL, spreadsheet ID, and gid helpers prefer #gid over ?gid and detect tab transitions', () => {
  assert.equal(sheetsUrl(URL_GID0), true)
  assert.equal(sheetsUrl('https://docs.google.com/document/d/doc_1/edit'), false)
  assert.equal(sheetsUrl('http://docs.google.com/spreadsheets/d/sheet_1/edit'), false)
  assert.equal(sheetsSpreadsheetId(URL_GID5), 'sheet_1-X')
  assert.equal(sheetsSpreadsheetId('https://docs.google.com/spreadsheets/u/3/d/abc99/edit'), 'abc99')
  assert.equal(sheetsGid(URL_GID5), '5')
  assert.equal(sheetsGid('https://docs.google.com/spreadsheets/d/s1/edit?gid=77'), '77')
  assert.equal(sheetsGid('https://docs.google.com/spreadsheets/d/s1/edit?gid=bad#gid=notnum'), undefined)
  assert.equal(sheetsSameSpreadsheet(URL_GID0, URL_GID5), true)
  assert.equal(sheetsSameTab(URL_GID0, URL_GID5), false)
  assert.equal(sheetsSameTab(URL_GID5, 'https://docs.google.com/spreadsheets/d/sheet_1-X/edit#gid=5'), true)
})

test('column conversions and A1 cell/range parsers enforce bounds and strip $ anchors', () => {
  for (const [letters, index] of [['A', 1], ['Z', 26], ['AA', 27], ['AZ', 52], ['BA', 53], ['ZZZ', 18_278]]) {
    assert.equal(colLettersToIndex(letters), index)
    assert.equal(indexToColLetters(index), letters)
  }
  assert.deepEqual(parseA1Cell(' b12 '), { cell: 'B12', col: 2, row: 12, colLetters: 'B' })
  assert.deepEqual(parseA1Cell('$AA$100'), { cell: 'AA100', col: 27, row: 100, colLetters: 'AA' })
  assert.equal(parseA1Cell('Sheet1!A1'), undefined)
  assert.equal(parseA1Cell('A1:B2'), undefined)
  assert.equal(parseA1Cell('AAAA1'), undefined)
  assert.equal(parseA1Cell('A0'), undefined)
  assert.equal(parseA1Cell('A10000001'), undefined)

  const single = parseA1Range(' c5 ')
  assert.equal(single.isRange, false)
  assert.equal(single.start.cell, 'C5')
  assert.equal(single.end.cell, 'C5')

  const merged = parseA1Range('$D$6:$C$5')
  assert.equal(merged.isRange, true)
  assert.equal(merged.start.cell, 'C5')
  assert.equal(merged.end.cell, 'D6')
  assert.equal(parseA1Range('A1:B2:C3'), undefined)
})

test('parseCsvGrid and diffCsvGrids handle BOM, embedded quotes, newlines, ragged rows, and collateral diffs', () => {
  const csv = '\uFEFFName,Notes,Total\r\n"Alice, A.","Line 1\n""Quoted""",100\r\nBob,,\r\n,,'
  const grid = parseCsvGrid(csv)
  assert.equal(csvCellAt(grid, 1, 1), 'Name')
  assert.equal(csvCellAt(grid, 1, 2), 'Alice, A.')
  assert.equal(csvCellAt(grid, 2, 2), 'Line 1\n"Quoted"')
  assert.equal(csvCellAt(grid, 3, 2), '100')
  assert.equal(csvCellAt(grid, 1, 3), 'Bob')
  assert.equal(csvCellAt(grid, 3, 3), '')
  assert.equal(csvCellAt(grid, 10, 10), '')

  const before = parseCsvGrid('A,10\nB,20\nTotal,30')
  const after = parseCsvGrid('A,15\nB,20\nTotal,35')
  const diff = diffCsvGrids(before, after, 'B1')
  assert.equal(diff.targetBefore, '10')
  assert.equal(diff.targetAfter, '15')
  assert.deepEqual(diff.otherChanges, [{ cell: 'B3', col: 2, row: 3, before: '30', after: '35' }])
})

test('normalizeFormula and sheetsValueMatches cover formulas, quotes, forced text, booleans, numbers, and clears', () => {
  assert.equal(normalizeFormula(' = sum( a1 : b2 ) '), 'SUM(A1:B2)')
  assert.equal(normalizeFormula('=_xlfn.XLOOKUP("alpha + beta", \'Sheet 2\'!A1:A5, \'Sheet 2\'!B1:B5)'), 'XLOOKUP("alpha + beta",\'Sheet 2\'!A1:A5,\'Sheet 2\'!B1:B5)')
  assert.equal(normalizeFormula('="keep ""LowerCase"" text" & A1'), '="keep ""LowerCase"" text"&A1'.slice(1))

  assert.equal(parseSheetsNumeric('$1,234.50'), 1234.5)
  assert.equal(parseSheetsNumeric('25%'), 0.25)
  assert.equal(parseSheetsNumeric('(42.5)'), -42.5)
  assert.equal(parseSheetsNumeric('abc'), undefined)

  assert.equal(sheetsValueMatches({ requested: '', formulaBar: '', csvDisplayed: '' }), true)
  assert.equal(sheetsValueMatches({ requested: '', formulaBar: '', csvDisplayed: 'x' }), false)
  assert.equal(sheetsValueMatches({
    requested: '=sum(a1:a2)',
    formulaBar: '=SUM(A1:A2)',
    csvDisplayed: '30',
    xlsxCell: { formula: '=_xlfn.SUM(A1:A2)', value: '30', hasFormulaTag: true },
  }), true)
  assert.equal(sheetsValueMatches({
    requested: '=SUM(A1:A2)',
    formulaBar: '=SUM(A1:A2)',
    csvDisplayed: '30',
    xlsxCell: { formula: undefined, value: '30', hasFormulaTag: false },
  }), false)
  assert.equal(sheetsValueMatches({ requested: "'007", formulaBar: '007', csvDisplayed: '007' }), true)
  assert.equal(sheetsValueMatches({ requested: 'true', formulaBar: 'TRUE', csvDisplayed: 'TRUE' }), true)
  assert.equal(sheetsValueMatches({ requested: '1234.5', formulaBar: '1234.5', csvDisplayed: '$1,234.50' }), true)
  assert.equal(sheetsValueMatches({ requested: 'Line 1\nLine 2', formulaBar: 'Line 1\nLine 2', csvDisplayed: 'Line 1\nLine 2' }), true)
  assert.ok(SHEETS_FORMULA_ERRORS.has('#DIV/0!'))
  assert.ok(SHEETS_FORMULA_ERRORS.has('#REF!'))
})

test('parseXlsxSheet parses deflated & stored ZIPs, shared/rich/inline strings, formulas, merges, and data descriptors', async () => {
  const xlsx = buildTestZip([
    {
      name: 'xl/workbook.xml',
      content: '<workbook><sheets><sheet name="Q1 &amp; Q2" sheetId="1" r:id="rId1"/><sheet name="Second" sheetId="2" r:id="rId2"/></sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    },
    {
      name: 'xl/sharedStrings.xml',
      content: '<sst><si><t>Plain Label</t></si><si><r><t>Rich </t></r><r><t xml:space="preserve">Text</t></r></si></sst>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: `<worksheet><sheetData><row r="1">`
        + `<c r="A1" t="s"><v>0</v></c>`
        + `<c r="B1" t="s"><v>1</v></c>`
        + `<c r="C1" t="inlineStr"><is><t>Inline &amp; Ok</t></is></c>`
        + `<c r="D1" t="b"><v>1</v></c>`
        + `<c r="E1"><f>SUM(A2:A3)</f><v>42</v></c>`
        + `<c r="F1"><f t="shared" si="0"/><v>99</v></c>`
        + `<c r="G1" t="e"><v>#DIV/0!</v></c>`
        + `</row></sheetData><mergeCells count="1"><mergeCell ref="C5:D6"/></mergeCells></worksheet>`,
    },
    {
      name: 'xl/worksheets/sheet2.xml',
      method: 0,
      content: '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>OnSecond</t></is></c></row></sheetData></worksheet>',
    },
  ], { useDataDescriptorFlag: true })

  const sheet1 = await parseXlsxSheet(xlsx, 'Q1 & Q2')
  assert.deepEqual(sheet1.sheetNames, ['Q1 & Q2', 'Second'])
  assert.deepEqual(sheet1.merges, ['C5:D6'])
  assert.deepEqual(sheet1.cells.get('A1'), { hasFormulaTag: false, value: 'Plain Label', type: 's' })
  assert.deepEqual(sheet1.cells.get('B1'), { hasFormulaTag: false, value: 'Rich Text', type: 's' })
  assert.deepEqual(sheet1.cells.get('C1'), { hasFormulaTag: false, value: 'Inline & Ok', type: 'inlineStr' })
  assert.deepEqual(sheet1.cells.get('D1'), { hasFormulaTag: false, value: 'TRUE', type: 'b' })
  assert.deepEqual(sheet1.cells.get('E1'), { formula: '=SUM(A2:A3)', hasFormulaTag: true, value: '42', type: 'n' })
  assert.deepEqual(sheet1.cells.get('F1'), { hasFormulaTag: true, value: '99', type: 'n' })
  assert.deepEqual(sheet1.cells.get('G1'), { hasFormulaTag: false, value: '#DIV/0!', type: 'e' })

  const sheet2 = await parseXlsxSheet(xlsx, 'Second')
  assert.equal(sheet2.cells.get('A1').value, 'OnSecond')

  // Single-sheet archive succeeds when sheetName is omitted.
  const singleXlsx = buildTestZip([
    { name: 'xl/workbook.xml', content: '<workbook><sheets><sheet name="OnlySheet" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', content: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>' },
    { name: 'xl/worksheets/sheet1.xml', content: '<worksheet><sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData></worksheet>' },
  ])
  const only = await parseXlsxSheet(singleXlsx)
  assert.equal(only.cells.get('A1').value, '7')
})

test('parseXlsxSheet fails closed on missing sheet, corrupt ZIP, and oversized entry headers', async () => {
  const valid = buildTestZip([
    { name: 'xl/workbook.xml', content: '<workbook><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', content: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>' },
    { name: 'xl/worksheets/sheet1.xml', content: '<worksheet><sheetData/></worksheet>' },
  ])
  await assert.rejects(parseXlsxSheet(valid, 'Missing'), error => error.code === 'SHEETS_XLSX_SHEET_NOT_FOUND')
  await assert.rejects(parseXlsxSheet(new ArrayBuffer(10)), error => error.code === 'SHEETS_XLSX_INVALID')
  await assert.rejects(parseXlsxSheet('not-binary'), error => error.code === 'SHEETS_XLSX_INVALID')

  const oversized = buildTestZip([
    { name: 'xl/workbook.xml', content: '<workbook/>', uncompressedSizeOverride: 30 * 1024 * 1024 },
  ])
  await assert.rejects(parseXlsxSheet(oversized, 'Sheet1'), error => error.code === 'SHEETS_XLSX_TOO_LARGE')
})
