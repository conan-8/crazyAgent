export const SHEETS_MAX_COL = 18_278 // ZZZ
export const SHEETS_MAX_ROW = 10_000_000

export const SHEETS_FORMULA_ERRORS = new Set([
  '#ERROR!', '#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#NUM!', '#N/A', '#NULL!',
])

const MAX_XLSX_ENTRY_BYTES = 25_000_000

/** Whether a URL points to a Google Sheets spreadsheet editor. */
export function sheetsUrl(value) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === 'docs.google.com'
      && /^\/spreadsheets\/(?:u\/\d+\/)?d\/[a-zA-Z0-9_-]+(?:\/|$)/u.test(url.pathname)
  } catch {
    return false
  }
}

/** Extract the Google Sheets spreadsheet ID from a Docs URL. */
export function sheetsSpreadsheetId(value) {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.hostname !== 'docs.google.com') return undefined
    const match = /^\/spreadsheets\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]+)(?:\/|$)/u.exec(url.pathname)
    return match?.[1]
  } catch {
    return undefined
  }
}

/**
 * Extract the active numeric `gid` from a Sheets URL, preferring `#gid=`
 * (which Sheets updates immediately on tab switches) over `?gid=`.
 */
export function sheetsGid(value) {
  if (!sheetsSpreadsheetId(value)) return undefined
  try {
    const url = new URL(value)
    const hash = url.hash ? url.hash.replace(/^#/u, '') : ''
    if (hash) {
      const hashParams = new URLSearchParams(hash)
      const hashGid = hashParams.get('gid')
      if (hashGid !== null && /^\d+$/u.test(hashGid)) return hashGid
    }
    const queryGid = url.searchParams.get('gid')
    if (queryGid !== null && /^\d+$/u.test(queryGid)) return queryGid
    return undefined
  } catch {
    return undefined
  }
}

/** Same origin and spreadsheet ID (allows active tab `#gid=` changes). */
export function sheetsSameSpreadsheet(before, after) {
  try {
    const left = new URL(before)
    const right = new URL(after)
    const leftId = sheetsSpreadsheetId(left.href)
    const rightId = sheetsSpreadsheetId(right.href)
    return left.origin === right.origin && Boolean(leftId) && leftId === rightId
  } catch {
    return false
  }
}

/** Same origin, spreadsheet ID, and active `gid` tab. */
export function sheetsSameTab(before, after) {
  return sheetsSameSpreadsheet(before, after) && sheetsGid(before) === sheetsGid(after)
}

/** Convert 1-3 A1 column letters (e.g. "A", "AA", "ZZZ") to a 1-based index. */
export function colLettersToIndex(letters) {
  if (typeof letters !== 'string' || !/^[A-Za-z]{1,3}$/u.test(letters)) return undefined
  let index = 0
  const upper = letters.toUpperCase()
  for (let i = 0; i < upper.length; i += 1) {
    index = index * 26 + (upper.charCodeAt(i) - 64)
  }
  return index >= 1 && index <= SHEETS_MAX_COL ? index : undefined
}

/** Convert a 1-based column index (1..18278) to uppercase A1 column letters. */
export function indexToColLetters(index) {
  if (!Number.isSafeInteger(index) || index < 1 || index > SHEETS_MAX_COL) return undefined
  let value = index
  let out = ''
  while (value > 0) {
    const rem = (value - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    value = Math.floor((value - 1) / 26)
  }
  return out
}

/** Parse one A1 cell address (optionally with `$` anchors) into normalized parts. */
export function parseA1Cell(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  const match = /^\$?([A-Za-z]{1,3})\$?([1-9][0-9]{0,7})$/u.exec(trimmed)
  if (!match) return undefined
  const colLetters = match[1].toUpperCase()
  const col = colLettersToIndex(colLetters)
  const row = Number(match[2])
  if (col === undefined || !Number.isSafeInteger(row) || row < 1 || row > SHEETS_MAX_ROW) return undefined
  return { cell: `${colLetters}${row}`, col, row, colLetters }
}

/** Parse a single A1 cell or `A1:B2` range into normalized `{ start, end, isRange }`. */
export function parseA1Range(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  const colon = trimmed.indexOf(':')
  if (colon < 0) {
    const single = parseA1Cell(trimmed)
    return single ? { start: single, end: single, isRange: false } : undefined
  }
  if (trimmed.indexOf(':', colon + 1) >= 0) return undefined
  const first = parseA1Cell(trimmed.slice(0, colon))
  const second = parseA1Cell(trimmed.slice(colon + 1))
  if (!first || !second) return undefined
  const startCol = Math.min(first.col, second.col)
  const endCol = Math.max(first.col, second.col)
  const startRow = Math.min(first.row, second.row)
  const endRow = Math.max(first.row, second.row)
  const startLetters = indexToColLetters(startCol)
  const endLetters = indexToColLetters(endCol)
  const start = { cell: `${startLetters}${startRow}`, col: startCol, row: startRow, colLetters: startLetters }
  const end = { cell: `${endLetters}${endRow}`, col: endCol, row: endRow, colLetters: endLetters }
  return { start, end, isRange: start.cell !== end.cell }
}

/**
 * Parse any Name-Box-compatible Sheets target: a single A1 cell (`"B5"`),
 * an A1 range (`"A1:D10"`), a row range (`"1:1"`, `"2:5"`), or a column
 * range (`"A:A"`, `"B:D"`).
 */
export function parseSheetsTarget(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.includes('!')) return undefined
  const a1 = parseA1Range(trimmed)
  if (a1) {
    return {
      kind: a1.isRange ? 'range' : 'cell',
      canonical: a1.isRange ? `${a1.start.cell}:${a1.end.cell}` : a1.start.cell,
      startCol: a1.start.col,
      endCol: a1.end.col,
      startRow: a1.start.row,
      endRow: a1.end.row,
    }
  }
  const rowMatch = /^\$?([1-9][0-9]{0,7}):\$?([1-9][0-9]{0,7})$/u.exec(trimmed)
  if (rowMatch) {
    const r1 = Number(rowMatch[1])
    const r2 = Number(rowMatch[2])
    if (!Number.isSafeInteger(r1) || !Number.isSafeInteger(r2) || r1 < 1 || r1 > SHEETS_MAX_ROW || r2 < 1 || r2 > SHEETS_MAX_ROW) {
      return undefined
    }
    const startRow = Math.min(r1, r2)
    const endRow = Math.max(r1, r2)
    return { kind: 'rows', canonical: `${startRow}:${endRow}`, startRow, endRow }
  }
  const colMatch = /^\$?([A-Za-z]{1,3}):\$?([A-Za-z]{1,3})$/u.exec(trimmed)
  if (colMatch) {
    const c1 = colLettersToIndex(colMatch[1])
    const c2 = colLettersToIndex(colMatch[2])
    if (c1 === undefined || c2 === undefined) return undefined
    const startCol = Math.min(c1, c2)
    const endCol = Math.max(c1, c2)
    return {
      kind: 'columns',
      canonical: `${indexToColLetters(startCol)}:${indexToColLetters(endCol)}`,
      startCol,
      endCol,
    }
  }
  return undefined
}

/**
 * Serialize a 2D array of string cell values as RFC-style TSV for Google
 * Sheets paste (`Ctrl/Cmd+V`), preserving embedded tabs and multiline cells.
 */
export function serializeTsvGrid(values) {
  if (!Array.isArray(values)) return ''
  return values.map(row => (Array.isArray(row) ? row : []).map(cell => {
    const text = String(cell ?? '').replace(/\r\n?/gu, '\n')
    return /[\t\n"]/u.test(text) ? `"${text.replace(/"/gu, '""')}"` : text
  }).join('\t')).join('\n')
}

/**
 * Normalize `{ start_cell, values }` (rectangular 2D matrix) or `{ edits }`
 * (sparse unique cells) into concrete sorted cell targets and bounds.
 */
export function planWriteRange(args) {
  if (!args || typeof args !== 'object') throw new Error('write_range arguments must be an object')
  const hasMatrix = args.start_cell !== undefined || args.values !== undefined
  const hasSparse = args.edits !== undefined
  if (hasMatrix === hasSparse) {
    throw new Error('Provide either {start_cell, values} OR {edits}, never both or neither')
  }
  if (hasMatrix) {
    const origin = parseA1Cell(args.start_cell)
    if (!origin) throw new Error(`Invalid start_cell ${JSON.stringify(args.start_cell)}`)
    if (!Array.isArray(args.values) || args.values.length === 0 || args.values.length > 200) {
      throw new Error('values must be a non-empty array of 1..200 rows')
    }
    const width = Array.isArray(args.values[0]) ? args.values[0].length : 0
    if (width < 1 || width > 50) throw new Error('Each row in values must contain 1..50 columns')
    const total = args.values.length * width
    if (total > 2000) throw new Error(`write_range matrix has ${total} cells (maximum 2000)`)
    const endCol = origin.col + width - 1
    const endRow = origin.row + args.values.length - 1
    if (endCol > SHEETS_MAX_COL || endRow > SHEETS_MAX_ROW) {
      throw new Error('write_range matrix extends past maximum spreadsheet bounds')
    }
    const normalizedMatrix = []
    const cells = []
    for (let r = 0; r < args.values.length; r += 1) {
      const rowValues = args.values[r]
      if (!Array.isArray(rowValues) || rowValues.length !== width) {
        throw new Error(`values row ${r} must have length ${width} to keep a rectangular range`)
      }
      const normalizedRow = []
      for (let c = 0; c < width; c += 1) {
        const rawVal = rowValues[c]
        if (typeof rawVal !== 'string' || rawVal.length > 10_000) {
          throw new Error(`values[${r}][${c}] must be a string of at most 10000 characters`)
        }
        const value = rawVal.replace(/\r\n?/gu, '\n')
        normalizedRow.push(value)
        const colIndex = origin.col + c
        const rowIndex = origin.row + r
        const cell = `${indexToColLetters(colIndex)}${rowIndex}`
        cells.push({ cell, col: colIndex, row: rowIndex, value })
      }
      normalizedMatrix.push(normalizedRow)
    }
    const endCell = `${indexToColLetters(endCol)}${endRow}`
    return {
      mode: 'matrix',
      cells,
      values: normalizedMatrix,
      tsv: serializeTsvGrid(normalizedMatrix),
      bounds: {
        startCell: origin.cell,
        endCell,
        startCol: origin.col,
        endCol,
        startRow: origin.row,
        endRow,
        rows: args.values.length,
        cols: width,
      },
    }
  }

  if (!Array.isArray(args.edits) || args.edits.length === 0 || args.edits.length > 200) {
    throw new Error('edits must be an array of 1..200 cell edits')
  }
  const seen = new Set()
  const cells = []
  let minCol = Infinity
  let maxCol = 0
  let minRow = Infinity
  let maxRow = 0
  for (let i = 0; i < args.edits.length; i += 1) {
    const item = args.edits[i]
    const parsed = parseA1Cell(item?.cell)
    if (!parsed) throw new Error(`edits[${i}].cell is not a valid single A1 cell address`)
    if (seen.has(parsed.cell)) throw new Error(`Duplicate cell target ${parsed.cell} in edits`)
    seen.add(parsed.cell)
    if (typeof item.value !== 'string' || item.value.length > 10_000) {
      throw new Error(`edits[${i}].value must be a string of at most 10000 characters`)
    }
    const value = item.value.replace(/\r\n?/gu, '\n')
    minCol = Math.min(minCol, parsed.col)
    maxCol = Math.max(maxCol, parsed.col)
    minRow = Math.min(minRow, parsed.row)
    maxRow = Math.max(maxRow, parsed.row)
    cells.push({ cell: parsed.cell, col: parsed.col, row: parsed.row, value })
  }
  return {
    mode: 'sparse',
    cells,
    bounds: {
      startCell: `${indexToColLetters(minCol)}${minRow}`,
      endCell: `${indexToColLetters(maxCol)}${maxRow}`,
      startCol: minCol,
      endCol: maxCol,
      startRow: minRow,
      endRow: maxRow,
      rows: maxRow - minRow + 1,
      cols: maxCol - minCol + 1,
    },
  }
}

/** Normalize `#RGB`, `#RRGGBB`, `#AARRGGBB`, `rgb(...)`, or `'none'` into `#rrggbb` / `'none'`. */
export function normalizeSheetsColor(raw) {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim().toLowerCase()
  if (s === 'none' || s === 'transparent') return 'none'
  const hex8 = /^#?([0-9a-f]{8})$/u.exec(s)
  if (hex8) return `#${hex8[1].slice(2)}`
  const hex6 = /^#([0-9a-f]{6})$/u.exec(s)
  if (hex6) return `#${hex6[1]}`
  const hex3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/u.exec(s)
  if (hex3) return `#${hex3[1]}${hex3[1]}${hex3[2]}${hex3[2]}${hex3[3]}${hex3[3]}`
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9.]+))?\s*\)$/u.exec(s)
  if (rgb) {
    if (rgb[4] !== undefined && Number(rgb[4]) === 0) return 'none'
    const parts = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
    if (parts.some(v => v < 0 || v > 255)) return undefined
    return `#${parts.map(v => v.toString(16).padStart(2, '0')).join('')}`
  }
  return undefined
}

/**
 * Parse an RFC-4180 CSV export into a 2D array of cell strings (`grid[row0][col0]`).
 * Preserves quoted commas, escaped `""` quotes, and embedded multiline cells.
 */
export function parseCsvGrid(text) {
  let source = String(text ?? '')
  if (source.startsWith('\uFEFF')) source = source.slice(1)
  if (source.length === 0) return []
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else if (ch === '\r') {
        field += '\n'
        if (source[i + 1] === '\n') i += 1
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && source[i + 1] === '\n') i += 1
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }
  if (inQuotes || field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/** Read a 1-based `(col, row)` string from `parseCsvGrid` output (`""` if absent). */
export function csvCellAt(grid, col, row) {
  if (!Array.isArray(grid) || row < 1 || col < 1) return ''
  const line = grid[row - 1]
  if (!Array.isArray(line)) return ''
  const value = line[col - 1]
  return typeof value === 'string' ? value : ''
}

/**
 * Compare two CSV grids cell-by-cell and separate `targetCell` from any other
 * cells whose displayed values changed.
 */
export function diffCsvGrids(beforeGrid, afterGrid, targetCell) {
  const parsed = parseA1Cell(targetCell)
  if (!parsed) throw new Error(`Invalid target cell ${String(targetCell)}`)
  const maxRows = Math.max(Array.isArray(beforeGrid) ? beforeGrid.length : 0, Array.isArray(afterGrid) ? afterGrid.length : 0, parsed.row)
  let targetBefore = ''
  let targetAfter = ''
  const otherChanges = []
  for (let r = 1; r <= maxRows; r += 1) {
    const beforeRow = beforeGrid?.[r - 1]
    const afterRow = afterGrid?.[r - 1]
    const maxCols = Math.max(Array.isArray(beforeRow) ? beforeRow.length : 0, Array.isArray(afterRow) ? afterRow.length : 0, r === parsed.row ? parsed.col : 0)
    for (let c = 1; c <= maxCols; c += 1) {
      const before = csvCellAt(beforeGrid, c, r)
      const after = csvCellAt(afterGrid, c, r)
      if (r === parsed.row && c === parsed.col) {
        targetBefore = before
        targetAfter = after
      } else if (before !== after) {
        const colLetters = indexToColLetters(c)
        otherChanges.push({ cell: `${colLetters}${r}`, col: c, row: r, before, after })
      }
    }
  }
  return { targetBefore, targetAfter, otherChanges }
}

/**
 * Normalize a spreadsheet formula string for comparison:
 * - strips leading `=`
 * - preserves literal text inside `"..."` double quotes and `'...'` sheet quotes
 * - strips Excel/Sheets `_xlfn.` prefixes on unquoted identifiers
 * - uppercases unquoted tokens and collapses spaces around operators/delimiters
 */
export function normalizeFormula(raw) {
  const text = String(raw ?? '').trim().replace(/^=\s*/u, '')
  if (text.length === 0) return ''
  const tokens = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"' || ch === "'") {
      const quote = ch
      let end = i + 1
      while (end < text.length) {
        if (text[end] === quote) {
          if (text[end + 1] === quote) {
            end += 2
            continue
          }
          end += 1
          break
        }
        end += 1
      }
      tokens.push({ quoted: true, text: text.slice(i, end) })
      i = end
      continue
    }
    let end = i
    while (end < text.length && text[end] !== '"' && text[end] !== "'") end += 1
    let segment = text.slice(i, end)
      .toUpperCase()
      .replace(/_XLFN\./gu, '')
      .replace(/\s+/gu, ' ')
      .replace(/\s*([=+\-*/^&<>(),:;!{}])\s*/gu, '$1')
    tokens.push({ quoted: false, text: segment })
    i = end
  }
  return tokens.map(token => token.text).join('').trim()
}

/**
 * Parse plain numbers, `$1,234.50`-style formatted numbers, or `25%` percentages
 * into a finite number (`undefined` if not strictly numeric).
 */
export function parseSheetsNumeric(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const isPercent = trimmed.endsWith('%')
  const core = (isPercent ? trimmed.slice(0, -1) : trimmed)
    .trim()
    .replace(/^([$€£¥])\s*/u, '')
    .replace(/^\(([0-9,]+(?:\.[0-9]+)?)\)$/u, '-$1')
    .replace(/,/gu, '')
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(core)) return undefined
  const num = Number(core)
  if (!Number.isFinite(num)) return undefined
  return isPercent ? num / 100 : num
}

function numbersEquivalent(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))
}

function normalizeNewlines(value) {
  return String(value ?? '').replace(/\r\n?/gu, '\n')
}

/**
 * Verify that committed cell evidence matches the requested cell edit.
 * Checks Formula Bar raw text, CSV displayed text, and optional XLSX cell data.
 */
export function sheetsValueMatches({ requested, formulaBar, csvDisplayed, xlsxCell }) {
  const req = normalizeNewlines(requested)
  const bar = normalizeNewlines(formulaBar ?? '')
  const csv = normalizeNewlines(csvDisplayed ?? '')
  if (req === '') {
    if (bar !== '' || csv !== '') return false
    if (xlsxCell && (xlsxCell.value !== '' || (xlsxCell.formula ?? '') !== '')) return false
    return true
  }
  if (req.startsWith('=')) {
    const expectedNorm = normalizeFormula(req)
    if (!bar.startsWith('=') || normalizeFormula(bar) !== expectedNorm) return false
    if (xlsxCell !== undefined) {
      if (typeof xlsxCell?.formula !== 'string' || normalizeFormula(xlsxCell.formula) !== expectedNorm) return false
    }
    return true
  }
  if (req.startsWith("'")) {
    const literal = req.slice(1)
    if (bar !== req && bar !== literal) return false
    return csv === literal || xlsxCell?.value === literal
  }
  if (/^(?:true|false)$/iu.test(req.trim())) {
    const upper = req.trim().toUpperCase()
    const barOk = bar.trim().toUpperCase() === upper
    const displayOk = csv.trim().toUpperCase() === upper || xlsxCell?.value?.trim().toUpperCase() === upper
    return barOk && displayOk
  }
  const reqNum = parseSheetsNumeric(req)
  if (reqNum !== undefined) {
    const barNum = parseSheetsNumeric(bar)
    const csvNum = parseSheetsNumeric(csv)
    const xlsxNum = xlsxCell?.value !== undefined ? parseSheetsNumeric(xlsxCell.value) : undefined
    const barOk = bar === req || (barNum !== undefined && numbersEquivalent(reqNum, barNum))
    const displayOk = csv === req
      || (csvNum !== undefined && numbersEquivalent(reqNum, csvNum))
      || (xlsxNum !== undefined && numbersEquivalent(reqNum, xlsxNum))
    return barOk && displayOk
  }
  if (bar !== req) return false
  return csv === req || xlsxCell?.value === req
}

function decodeXmlEntities(text) {
  return String(text ?? '').replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/gu, (match, entity) => {
    switch (entity) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      case 'apos': return "'"
      default: {
        const code = entity.startsWith('#x')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10)
        if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return match
        return String.fromCodePoint(code)
      }
    }
  })
}

function parseXmlAttributes(raw) {
  const attrs = {}
  const pattern = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu
  for (const match of raw.matchAll(pattern)) {
    attrs[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? '')
  }
  return attrs
}

function xlsxError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

async function readZipEntries(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer)) throw xlsxError('SHEETS_XLSX_INVALID', 'XLSX response was not binary data')
  const bytes = new Uint8Array(arrayBuffer)
  if (bytes.length < 22) throw xlsxError('SHEETS_XLSX_INVALID', 'XLSX archive is truncated')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const minOffset = Math.max(0, bytes.length - 65_557)
  let eocd = -1
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw xlsxError('SHEETS_XLSX_INVALID', 'XLSX archive missing ZIP central directory')
  const entryCount = view.getUint16(eocd + 10, true)
  const cdSize = view.getUint32(eocd + 12, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  if (cdOffset + cdSize > eocd) throw xlsxError('SHEETS_XLSX_INVALID', 'XLSX central directory extends past archive')

  const entries = new Map()
  const utf8 = new TextDecoder('utf-8')
  let cursor = cdOffset
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cdOffset + cdSize || view.getUint32(cursor, true) !== 0x02014b50) {
      throw xlsxError('SHEETS_XLSX_INVALID', 'Corrupt XLSX ZIP central directory entry')
    }
    const method = view.getUint16(cursor + 10, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const uncompressedSize = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const localHeaderOffset = view.getUint32(cursor + 42, true)
    if (cursor + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      throw xlsxError('SHEETS_XLSX_INVALID', 'Corrupt XLSX ZIP entry bounds')
    }
    const name = utf8.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen))
    cursor += 46 + nameLen + extraLen + commentLen
    if (uncompressedSize > MAX_XLSX_ENTRY_BYTES || compressedSize > MAX_XLSX_ENTRY_BYTES) {
      throw xlsxError('SHEETS_XLSX_TOO_LARGE', `XLSX entry "${name}" exceeds ${MAX_XLSX_ENTRY_BYTES} bytes`)
    }
    if (localHeaderOffset + 30 > bytes.length || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw xlsxError('SHEETS_XLSX_INVALID', `Corrupt XLSX local header for "${name}"`)
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true)
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > bytes.length) throw xlsxError('SHEETS_XLSX_INVALID', `Truncated XLSX data for "${name}"`)
    entries.set(name, { method, compressed: bytes.subarray(dataStart, dataEnd), uncompressedSize })
  }
  return entries
}

async function readZipText(entries, name, required = true) {
  const entry = entries.get(name)
  if (!entry) {
    if (required) throw xlsxError('SHEETS_XLSX_INVALID', `XLSX missing required entry "${name}"`)
    return undefined
  }
  if (entry.method === 0) {
    return new TextDecoder('utf-8').decode(entry.compressed)
  }
  if (entry.method !== 8) {
    throw xlsxError('SHEETS_XLSX_INVALID', `Unsupported XLSX ZIP compression method ${entry.method} for "${name}"`)
  }
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(entry.compressed)
      controller.close()
    },
  }).pipeThrough(new DecompressionStream('deflate-raw'))
  const reader = stream.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_XLSX_ENTRY_BYTES) {
        await reader.cancel().catch(() => {})
        throw xlsxError('SHEETS_XLSX_TOO_LARGE', `Decompressed XLSX entry "${name}" exceeds ${MAX_XLSX_ENTRY_BYTES} bytes`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8').decode(merged)
}

function parseSharedStrings(xml) {
  if (!xml) return []
  const strings = []
  for (const siMatch of xml.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/gu)) {
    const inner = siMatch[1]
    const parts = []
    for (const tMatch of inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gu)) {
      parts.push(decodeXmlEntities(tMatch[1]))
    }
    strings.push(parts.join(''))
  }
  return strings
}

function resolveWorksheetPath(workbookXml, relsXml, sheetName) {
  const rels = new Map()
  for (const relMatch of relsXml.matchAll(/<Relationship\b([^>]*?)\/?>/gu)) {
    const attrs = parseXmlAttributes(relMatch[1])
    if (attrs.Id && attrs.Target) {
      const clean = attrs.Target.replace(/^\/+/u, '')
      rels.set(attrs.Id, clean.startsWith('xl/') ? clean : `xl/${clean.replace(/^\.\//u, '')}`)
    }
  }
  const sheetEntries = []
  for (const sheetMatch of workbookXml.matchAll(/<sheet\b([^>]*?)\/?>/gu)) {
    const attrs = parseXmlAttributes(sheetMatch[1])
    if (!attrs.name) continue
    sheetEntries.push({ name: attrs.name, relId: attrs['r:id'] ?? attrs.id })
  }
  const sheetNames = sheetEntries.map(entry => entry.name)
  const effectiveName = sheetName ?? (sheetNames.length === 1 ? sheetNames[0] : undefined)
  const matched = effectiveName !== undefined ? sheetEntries.find(entry => entry.name === effectiveName) : undefined
  const targetPath = matched?.relId ? rels.get(matched.relId) : undefined
  if (!targetPath) {
    throw xlsxError('SHEETS_XLSX_SHEET_NOT_FOUND', `Worksheet "${sheetName ?? '(unknown)'}" not found in XLSX export (available: ${sheetNames.join(', ')})`)
  }
  return { sheetNames, targetPath }
}

const BUILTIN_NUM_FMTS = Object.freeze({
  0: 'General',
  1: '0',
  2: '0.00',
  9: '0%',
  10: '0.00%',
  11: '0.00E+00',
  14: 'mm-dd-yy',
  15: 'd-mmm-yy',
  20: 'h:mm',
  21: 'h:mm:ss',
  22: 'm/d/yy h:mm',
  44: '_("$"* #,##0.00_)',
  49: '@',
})

function parseXlsxColorTag(xml) {
  if (!xml) return undefined
  const match = /<color\b([^>]*?)\/?>/u.exec(xml)
  if (!match) return undefined
  const attrs = parseXmlAttributes(match[1])
  if (attrs.rgb) return normalizeSheetsColor(attrs.rgb)
  if (attrs.auto === '1') return '#000000'
  return undefined
}

/** Parse SpreadsheetML `xl/styles.xml` into indexed cell format records. */
export function parseXlsxStyles(stylesXml) {
  if (!stylesXml) return []
  const numFmts = new Map(Object.entries(BUILTIN_NUM_FMTS).map(([k, v]) => [Number(k), v]))
  const numFmtsSection = /<numFmts\b[^>]*>([\s\S]*?)<\/numFmts>/u.exec(stylesXml)?.[1] ?? ''
  for (const m of numFmtsSection.matchAll(/<numFmt\b([^>]*?)\/?>/gu)) {
    const attrs = parseXmlAttributes(m[1])
    const id = Number(attrs.numFmtId)
    if (Number.isInteger(id) && typeof attrs.formatCode === 'string') {
      numFmts.set(id, attrs.formatCode)
    }
  }

  const fonts = []
  const fontsSection = /<fonts\b[^>]*>([\s\S]*?)<\/fonts>/u.exec(stylesXml)?.[1] ?? ''
  for (const m of fontsSection.matchAll(/<font\b[^>]*>([\s\S]*?)<\/font>/gu)) {
    const inner = m[1]
    const bTag = /<b(?:\s+([^>]*?))?\/?>/u.exec(inner)
    const iTag = /<i(?:\s+([^>]*?))?\/?>/u.exec(inner)
    const strikeTag = /<strike(?:\s+([^>]*?))?\/?>/u.exec(inner)
    const uTag = /<u(?:\s+([^>]*?))?\/?>/u.exec(inner)
    const nameAttr = parseXmlAttributes(/<name\b([^>]*?)\/?>/u.exec(inner)?.[1] ?? '')
    const szAttr = parseXmlAttributes(/<sz\b([^>]*?)\/?>/u.exec(inner)?.[1] ?? '')
    const bold = bTag ? parseXmlAttributes(bTag[1] ?? '').val !== '0' : false
    const italic = iTag ? parseXmlAttributes(iTag[1] ?? '').val !== '0' : false
    const strikethrough = strikeTag ? parseXmlAttributes(strikeTag[1] ?? '').val !== '0' : false
    const underline = uTag ? parseXmlAttributes(uTag[1] ?? '').val !== 'none' : false
    const fontSize = szAttr.val !== undefined && Number.isFinite(Number(szAttr.val)) ? Number(szAttr.val) : undefined
    const color = parseXlsxColorTag(inner)
    fonts.push({
      bold,
      italic,
      strikethrough,
      underline,
      ...(nameAttr.val ? { font: nameAttr.val } : {}),
      ...(fontSize !== undefined ? { fontSize } : {}),
      ...(color ? { color } : {}),
    })
  }

  const fills = []
  const fillsSection = /<fills\b[^>]*>([\s\S]*?)<\/fills>/u.exec(stylesXml)?.[1] ?? ''
  for (const m of fillsSection.matchAll(/<fill\b[^>]*>([\s\S]*?)<\/fill>/gu)) {
    const inner = m[1]
    const patMatch = /<patternFill\b([^>]*?)(?:\/>|>([\s\S]*?)<\/patternFill>)/u.exec(inner)
    const patAttrs = parseXmlAttributes(patMatch?.[1] ?? '')
    const patType = patAttrs.patternType ?? 'none'
    const fgMatch = patMatch?.[2] ? /<fgColor\b([^>]*?)\/?>/u.exec(patMatch[2]) : null
    const fgAttrs = fgMatch ? parseXmlAttributes(fgMatch[1]) : {}
    const fg = fgAttrs.rgb ? normalizeSheetsColor(fgAttrs.rgb) : undefined
    fills.push({
      patternType: patType,
      fill: patType === 'none' || !fg ? 'none' : fg,
    })
  }

  const borders = []
  const bordersSection = /<borders\b[^>]*>([\s\S]*?)<\/borders>/u.exec(stylesXml)?.[1] ?? ''
  for (const m of bordersSection.matchAll(/<border\b[^>]*>([\s\S]*?)<\/border>/gu)) {
    const inner = m[1]
    const side = name => {
      const sm = new RegExp(`<${name}\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${name}>)`, 'u').exec(inner)
      if (!sm) return { style: 'none' }
      const attrs = parseXmlAttributes(sm[1])
      const color = parseXlsxColorTag(sm[2] ?? '')
      return { style: attrs.style ?? 'none', ...(color ? { color } : {}) }
    }
    borders.push({
      top: side('top'),
      bottom: side('bottom'),
      left: side('left'),
      right: side('right'),
    })
  }

  const xfs = []
  const cellXfsSection = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/u.exec(stylesXml)?.[1] ?? ''
  for (const m of cellXfsSection.matchAll(/<xf\b([^>]*?)(?:\/>|>([\s\S]*?)<\/xf>)/gu)) {
    const attrs = parseXmlAttributes(m[1])
    const inner = m[2] ?? ''
    const alignAttrs = parseXmlAttributes(/<alignment\b([^>]*?)\/?>/u.exec(inner)?.[1] ?? '')
    const font = fonts[Number(attrs.fontId)] ?? {}
    const fill = fills[Number(attrs.fillId)] ?? { patternType: 'none', fill: 'none' }
    const border = borders[Number(attrs.borderId)]
    const numFmtId = attrs.numFmtId !== undefined ? Number(attrs.numFmtId) : undefined
    const numFmt = numFmtId !== undefined ? numFmts.get(numFmtId) : undefined
    xfs.push({
      ...font,
      fill: fill.fill ?? 'none',
      ...(numFmtId !== undefined ? { numFmtId } : {}),
      ...(numFmt !== undefined ? { numFmt } : {}),
      ...(alignAttrs.horizontal ? { align: alignAttrs.horizontal } : {}),
      ...(alignAttrs.vertical ? { valign: alignAttrs.vertical } : {}),
      ...(alignAttrs.wrapText !== undefined ? { wrap: alignAttrs.wrapText === '1' } : {}),
      ...(border ? { borders: border } : {}),
    })
  }
  return xfs
}

/** Read only `sheetNames` from an XLSX workbook archive. */
export async function parseXlsxWorkbookMeta(arrayBuffer) {
  const entries = await readZipEntries(arrayBuffer)
  const workbookXml = await readZipText(entries, 'xl/workbook.xml', true)
  const sheetNames = []
  for (const sheetMatch of workbookXml.matchAll(/<sheet\b([^>]*?)\/?>/gu)) {
    const attrs = parseXmlAttributes(sheetMatch[1])
    if (attrs.name) sheetNames.push(attrs.name)
  }
  return { sheetNames }
}

/**
 * Parse a Google Sheets `.xlsx` export for one named worksheet, returning
 * `{ sheetNames, cells: Map<A1, { formula?, hasFormulaTag, value, type, style? }>, merges: string[], frozen, rowHeights, colWidths, usedRange }`.
 */
export async function parseXlsxSheet(arrayBuffer, sheetName) {
  const entries = await readZipEntries(arrayBuffer)
  const workbookXml = await readZipText(entries, 'xl/workbook.xml', true)
  const relsXml = await readZipText(entries, 'xl/_rels/workbook.xml.rels', true)
  const { sheetNames, targetPath } = resolveWorksheetPath(workbookXml, relsXml, sheetName)
  const sharedStringsXml = await readZipText(entries, 'xl/sharedStrings.xml', false)
  const sharedStrings = parseSharedStrings(sharedStringsXml)
  const stylesXml = await readZipText(entries, 'xl/styles.xml', false)
  const xfs = parseXlsxStyles(stylesXml)
  const sheetXml = await readZipText(entries, targetPath, true)

  const paneAttrs = parseXmlAttributes(/<pane\b([^>]*?)\/?>/u.exec(sheetXml)?.[1] ?? '')
  const frozen = paneAttrs.state === 'frozen' || paneAttrs.state === 'frozenSplit'
    ? {
        rows: Number.isFinite(Number(paneAttrs.ySplit)) ? Math.max(0, Math.round(Number(paneAttrs.ySplit))) : 0,
        columns: Number.isFinite(Number(paneAttrs.xSplit)) ? Math.max(0, Math.round(Number(paneAttrs.xSplit))) : 0,
      }
    : { rows: 0, columns: 0 }

  const colWidths = new Map()
  for (const colMatch of sheetXml.matchAll(/<col\b([^>]*?)\/?>/gu)) {
    const attrs = parseXmlAttributes(colMatch[1])
    const min = Number(attrs.min)
    const max = Number(attrs.max ?? attrs.min)
    const width = Number(attrs.width)
    if (Number.isInteger(min) && Number.isInteger(max) && Number.isFinite(width) && min >= 1 && max >= min && max <= SHEETS_MAX_COL) {
      for (let c = min; c <= Math.min(max, min + 500); c += 1) colWidths.set(c, width)
    }
  }

  const rowHeights = new Map()
  for (const rowMatch of sheetXml.matchAll(/<row\b([^>]*?)(?:\/>|>)/gu)) {
    const attrs = parseXmlAttributes(rowMatch[1])
    const rowNum = Number(attrs.r)
    const ht = Number(attrs.ht)
    if (Number.isInteger(rowNum) && rowNum >= 1 && Number.isFinite(ht)) rowHeights.set(rowNum, ht)
  }

  const cells = new Map()
  let maxRow = 0
  let maxCol = 0
  for (const cellMatch of sheetXml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gu)) {
    const attrs = parseXmlAttributes(cellMatch[1])
    const parsedRef = parseA1Cell(attrs.r)
    if (!parsedRef) continue
    const ref = parsedRef.cell
    maxRow = Math.max(maxRow, parsedRef.row)
    maxCol = Math.max(maxCol, parsedRef.col)
    const type = attrs.t ?? 'n'
    const inner = cellMatch[2] ?? ''
    const formulaSelfClosing = /<f\b[^>]*\/>/u.exec(inner)
    const formulaTag = /<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/u.exec(inner)
    const hasFormulaTag = Boolean(formulaTag || formulaSelfClosing)
    const formula = formulaTag ? `=${decodeXmlEntities(formulaTag[1])}` : undefined
    const vMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/u.exec(inner)
    const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : ''
    let value = ''
    if (type === 's') {
      const idx = Number.parseInt(rawV, 10)
      value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : ''
    } else if (type === 'inlineStr') {
      const isMatch = /<is(?:\s[^>]*)?>([\s\S]*?)<\/is>/u.exec(inner)
      if (isMatch) {
        const parts = []
        for (const tMatch of isMatch[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gu)) {
          parts.push(decodeXmlEntities(tMatch[1]))
        }
        value = parts.join('')
      }
    } else if (type === 'b') {
      value = rawV === '1' ? 'TRUE' : rawV === '0' ? 'FALSE' : rawV
    } else {
      value = rawV
    }
    const styleIdx = attrs.s !== undefined ? Number.parseInt(attrs.s, 10) : undefined
    const style = styleIdx !== undefined && Number.isInteger(styleIdx) && styleIdx >= 0 && styleIdx < xfs.length
      ? xfs[styleIdx]
      : undefined
    cells.set(ref, {
      ...(formula !== undefined ? { formula } : {}),
      hasFormulaTag,
      value,
      type,
      ...(style ? { style } : {}),
    })
  }

  const merges = []
  for (const mergeMatch of sheetXml.matchAll(/<mergeCell\b([^>]*?)\/?>/gu)) {
    const attrs = parseXmlAttributes(mergeMatch[1])
    if (attrs.ref) merges.push(attrs.ref)
  }

  return {
    sheetNames,
    cells,
    merges,
    frozen,
    rowHeights,
    colWidths,
    usedRange: { maxRow, maxCol },
  }
}
