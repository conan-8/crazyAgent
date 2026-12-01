import { unknownArgumentMessage } from './arg-errors.js'
const DOCS_TABLE_MAX_ROWS = 100
const DOCS_TABLE_MAX_COLUMNS = 20
const DOCS_TABLE_MAX_EDITS = 100
const DOCS_TABLE_MAX_FORMATS = 50
const DOCS_TABLE_MAX_EXPANDED_FORMATS = 200
const DOCS_TABLE_MAX_VALUE_CHARS = 2_000
const DOCS_TABLE_MAX_TOTAL_CHARS = 20_000
const DOCS_TABLE_FORMAT_ATTRIBUTES = ['paragraph_style', 'font_size', 'font', 'bold', 'italic', 'underline', 'color', 'highlight']
const DOCS_TABLE_CREATE_STYLE_ATTRIBUTES = ['font_size', 'font', 'bold', 'italic', 'underline', 'color', 'highlight', 'cell_background']
const DOCS_TABLE_MAX_CREATE_RULES = 50
const DOCS_TABLE_CREATE_MAX_FONT_CHARS = 80
const DOCS_TABLE_PARAGRAPH_STYLES = ['Normal text', 'Title', 'Subtitle', 'Heading 1', 'Heading 2', 'Heading 3', 'Heading 4', 'Heading 5', 'Heading 6']

function tableFailure(code, message, details = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, details)
  return error
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 0
}

function boundedIndex(value, maximum, label) {
  if (!positive(value) || value > maximum) throw tableFailure('DOCS_TABLE_BAD_INDEX', `${label} must be a positive one-based index no greater than ${maximum}`)
  return value
}

function checkKeys(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', `${label} must be an object with: ${allowed.join(', ')}`)
  const unknown = unknownArgumentMessage(label, value, allowed)
  if (unknown) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', unknown)
}

function optionalTable(args) {
  if (args.table !== undefined) boundedIndex(args.table, 1_000, 'table')
  else if (['write', 'format', 'insert_rows', 'insert_columns', 'delete_rows', 'delete_columns', 'merge', 'unmerge', 'delete_table'].includes(args.action)) {
    throw tableFailure('DOCS_TABLE_REQUIRED', `${args.action} requires an explicit one-based table index from read or create; no mutation sent`)
  }
}

function validateValue(value, label) {
  if (typeof value !== 'string' || value.length > DOCS_TABLE_MAX_VALUE_CHARS || /[\r\n\t]/u.test(value)) {
    throw tableFailure('DOCS_TABLE_BAD_VALUE', `${label} must be a single-line string of at most ${DOCS_TABLE_MAX_VALUE_CHARS} characters without tabs`)
  }
  return value
}

function validateFormat(edit, index) {
  checkKeys(edit, ['row', 'column', ...DOCS_TABLE_FORMAT_ATTRIBUTES, 'cell_background'], `edits[${index}]`)
  if (edit.row !== undefined) boundedIndex(edit.row, DOCS_TABLE_MAX_ROWS, `edits[${index}].row`)
  if (edit.column !== undefined) boundedIndex(edit.column, DOCS_TABLE_MAX_COLUMNS, `edits[${index}].column`)
  const attributes = DOCS_TABLE_FORMAT_ATTRIBUTES.filter(attribute => edit[attribute] !== undefined)
  const background = edit.cell_background !== undefined
  if (attributes.length === 0 && !background) throw tableFailure('DOCS_TABLE_BAD_FORMAT', `edits[${index}] requires at least one formatting attribute`)
  if (edit.paragraph_style !== undefined && !DOCS_TABLE_PARAGRAPH_STYLES.includes(edit.paragraph_style)) {
    throw tableFailure('DOCS_TABLE_BAD_FORMAT', `edits[${index}].paragraph_style is unsupported`)
  }
  if (edit.font_size !== undefined && (!Number.isInteger(edit.font_size) || edit.font_size < 1 || edit.font_size > 400)) {
    throw tableFailure('DOCS_TABLE_BAD_FORMAT', `edits[${index}].font_size must be an integer from 1 to 400`)
  }
  if (edit.font !== undefined && (typeof edit.font !== 'string' || edit.font.trim().length === 0 || edit.font.length > 100)) {
    throw tableFailure('DOCS_TABLE_BAD_FORMAT', `edits[${index}].font must be a non-empty string of at most 100 characters`)
  }
  for (const attribute of ['bold', 'italic', 'underline']) {
    if (edit[attribute] !== undefined && typeof edit[attribute] !== 'boolean') throw tableFailure('DOCS_TABLE_BAD_FORMAT', `edits[${index}].${attribute} must be a boolean`)
  }
  if (edit.color !== undefined && (typeof edit.color !== 'string' || !/^#[0-9a-f]{6}$/iu.test(edit.color))) {
    throw tableFailure('DOCS_TABLE_BAD_FORMAT', `edits[${index}].color must be a six-digit hex color`)
  }
  if (edit.highlight !== undefined && (typeof edit.highlight !== 'string' || edit.highlight !== 'none' && !/^#[0-9a-f]{6}$/iu.test(edit.highlight))) {
    throw tableFailure('DOCS_TABLE_BAD_FORMAT', `edits[${index}].highlight must be "none" or a six-digit hex color`)
  }
  if (background && (typeof edit.cell_background !== 'string' || !/^#[0-9a-f]{6}$/iu.test(edit.cell_background))) {
    throw tableFailure('DOCS_TABLE_BAD_FORMAT', `edits[${index}].cell_background must be a six-digit hex color`)
  }
  return {
    ...edit.row === undefined ? {} : { row: edit.row },
    ...edit.column === undefined ? {} : { column: edit.column },
    ...Object.fromEntries(attributes.map(attribute => [attribute,
      attribute === 'font' ? edit.font.trim()
        : attribute === 'color' || attribute === 'highlight' && edit.highlight !== 'none' ? edit[attribute].toLowerCase()
          : edit[attribute]])),
    ...background ? { cell_background: edit.cell_background.toLowerCase() } : {},
  }
}

function validateBoundedIndexList(list, maximum, label) {
  if (!Array.isArray(list) || list.length === 0 || list.length > maximum) {
    throw tableFailure('DOCS_TABLE_BAD_INDEX', `${label} must be an array of 1 to ${maximum} unique indexes`)
  }
  const seen = new Set()
  return list.map((item, idx) => {
    const index = boundedIndex(item, maximum, `${label}[${idx}]`)
    if (seen.has(index)) throw tableFailure('DOCS_TABLE_BAD_INDEX', `${label} contains duplicate index ${index}`)
    seen.add(index)
    return index
  })
}

function validateCreateMerges(merges, rows, columns, values) {
  if (merges === undefined) return undefined
  if (!Array.isArray(merges) || merges.length === 0 || merges.length > DOCS_TABLE_MAX_CREATE_RULES) {
    throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', `merges must be an array of 1 to ${DOCS_TABLE_MAX_CREATE_RULES} merge regions`)
  }
  const occupied = new Set()
  return merges.map((merge, index) => {
    const label = `merges[${index}]`
    checkKeys(merge, ['row', 'column', 'rowspan', 'colspan'], label)
    const row = boundedIndex(merge.row, rows, `${label}.row`)
    const column = boundedIndex(merge.column, columns, `${label}.column`)
    const rowspan = merge.rowspan === undefined ? 1 : boundedIndex(merge.rowspan, rows, `${label}.rowspan`)
    const colspan = merge.colspan === undefined ? 1 : boundedIndex(merge.colspan, columns, `${label}.colspan`)
    if (rowspan === 1 && colspan === 1) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', `${label} requires rowspan > 1 or colspan > 1`)
    if (row + rowspan - 1 > rows || column + colspan - 1 > columns) {
      throw tableFailure('DOCS_TABLE_BAD_INDEX', `${label} extends outside the ${rows} by ${columns} table`)
    }
    if (colspan === columns && rowspan > 1) {
      throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', `${label} cannot span every column across multiple rows`)
    }
    for (let r = row; r < row + rowspan; r += 1) {
      for (let c = column; c < column + colspan; c += 1) {
        const key = `${r}:${c}`
        if (occupied.has(key)) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', `${label} overlaps an earlier merge region at row ${r}, column ${c}`)
        occupied.add(key)
        if ((r !== row || c !== column) && values?.[r - 1]?.[c - 1]) {
          throw tableFailure('DOCS_TABLE_BAD_VALUES', `${label} covers non-empty cell values[${r - 1}][${c - 1}]; put merged text in the top-left cell values[${row - 1}][${column - 1}] and leave covered cells ""`)
        }
      }
    }
    return { row, column, rowspan, colspan }
  })
}

function validateCreateStyles(styles, rows, columns) {
  if (styles === undefined) return undefined
  if (!Array.isArray(styles) || styles.length === 0 || styles.length > DOCS_TABLE_MAX_CREATE_RULES) {
    throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', `styles must be an array of 1 to ${DOCS_TABLE_MAX_CREATE_RULES} style rules`)
  }
  return styles.map((rule, index) => {
    const label = `styles[${index}]`
    checkKeys(rule, ['row', 'rows', 'column', 'columns', ...DOCS_TABLE_CREATE_STYLE_ATTRIBUTES], label)
    if (rule.row !== undefined && rule.rows !== undefined) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', `${label} cannot specify both row and rows`)
    if (rule.column !== undefined && rule.columns !== undefined) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', `${label} cannot specify both column and columns`)
    const normalized = {}
    if (rule.row !== undefined) normalized.row = boundedIndex(rule.row, rows, `${label}.row`)
    if (rule.rows !== undefined) normalized.rows = validateBoundedIndexList(rule.rows, rows, `${label}.rows`)
    if (rule.column !== undefined) normalized.column = boundedIndex(rule.column, columns, `${label}.column`)
    if (rule.columns !== undefined) normalized.columns = validateBoundedIndexList(rule.columns, columns, `${label}.columns`)
    const attributes = DOCS_TABLE_CREATE_STYLE_ATTRIBUTES.filter(attribute => rule[attribute] !== undefined)
    if (attributes.length === 0) throw tableFailure('DOCS_TABLE_BAD_FORMAT', `${label} requires at least one style attribute`)
    if (rule.font_size !== undefined && (!Number.isInteger(rule.font_size) || rule.font_size < 1 || rule.font_size > 400)) {
      throw tableFailure('DOCS_TABLE_BAD_FORMAT', `${label}.font_size must be an integer from 1 to 400`)
    }
    if (rule.font !== undefined && (typeof rule.font !== 'string' || rule.font.trim().length === 0 || rule.font.length > DOCS_TABLE_CREATE_MAX_FONT_CHARS)) {
      throw tableFailure('DOCS_TABLE_BAD_FORMAT', `${label}.font must be a non-empty string of at most ${DOCS_TABLE_CREATE_MAX_FONT_CHARS} characters`)
    }
    for (const attribute of ['bold', 'italic', 'underline']) {
      if (rule[attribute] !== undefined && typeof rule[attribute] !== 'boolean') {
        throw tableFailure('DOCS_TABLE_BAD_FORMAT', `${label}.${attribute} must be a boolean`)
      }
    }
    if (rule.color !== undefined && (typeof rule.color !== 'string' || !/^#[0-9a-f]{6}$/iu.test(rule.color))) {
      throw tableFailure('DOCS_TABLE_BAD_FORMAT', `${label}.color must be a six-digit hex color`)
    }
    if (rule.highlight !== undefined && (typeof rule.highlight !== 'string' || rule.highlight !== 'none' && !/^#[0-9a-f]{6}$/iu.test(rule.highlight))) {
      throw tableFailure('DOCS_TABLE_BAD_FORMAT', `${label}.highlight must be "none" or a six-digit hex color`)
    }
    if (rule.cell_background !== undefined && (typeof rule.cell_background !== 'string' || !/^#[0-9a-f]{6}$/iu.test(rule.cell_background))) {
      throw tableFailure('DOCS_TABLE_BAD_FORMAT', `${label}.cell_background must be a six-digit hex color`)
    }
    for (const attribute of attributes) {
      normalized[attribute] = attribute === 'font'
        ? rule.font.trim()
        : attribute === 'color' || attribute === 'cell_background' || (attribute === 'highlight' && rule.highlight !== 'none')
          ? rule[attribute].toLowerCase()
          : rule[attribute]
    }
    return normalized
  })
}

function validateAnchorArgs(args) {
  const hasAfter = args.after_text !== undefined
  const hasBefore = args.before_text !== undefined
  if (hasAfter && hasBefore) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', 'create cannot specify both after_text and before_text')
  const out = {}
  for (const field of ['after_text', 'before_text']) {
    if (args[field] === undefined) continue
    if (typeof args[field] !== 'string' || args[field].trim().length === 0 || args[field].length > 1_000 || /[\r\n]/u.test(args[field])) {
      throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', `${field} must be a non-empty single-line string of at most 1000 characters`)
    }
    out[field] = args[field]
  }
  if (args.occurrence !== undefined) {
    if (!hasAfter && !hasBefore) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', 'occurrence requires after_text or before_text')
    if (args.occurrence !== 'first' && args.occurrence !== 'last' && (!Number.isInteger(args.occurrence) || args.occurrence < 1)) {
      throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', 'occurrence must be "first", "last", or a positive integer')
    }
    out.occurrence = args.occurrence
  }
  return out
}

export function parseDocsTableArgs(args = {}) {
  if (args?.action === 'table' && typeof args.tableAction === 'string') {
    const { tableAction, ...rest } = args
    args = { ...rest, action: tableAction }
  }
  checkKeys(args, ['action', 'table', 'rows', 'columns', 'values', 'merges', 'styles', 'edits', 'row', 'column', 'position', 'count', 'after_text', 'before_text', 'occurrence'], 'browser_docs_table')
  if (typeof args.action !== 'string') throw tableFailure('DOCS_TABLE_BAD_ACTION', 'action is required')
  optionalTable(args)
  switch (args.action) {
    case 'read':
      if (Object.keys(args).some(key => !['action', 'table'].includes(key))) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', 'read accepts only action and table')
      return { action: 'read', table: args.table }
    case 'create': {
      if (Object.keys(args).some(key => !['action', 'rows', 'columns', 'values', 'merges', 'styles', 'after_text', 'before_text', 'occurrence'].includes(key))) {
        throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', 'create accepts only rows, columns, and optional values, merges, styles, after_text, before_text, and occurrence')
      }
      const anchor = validateAnchorArgs(args)
      const rows = boundedIndex(args.rows, DOCS_TABLE_MAX_ROWS, 'rows')
      const columns = boundedIndex(args.columns, DOCS_TABLE_MAX_COLUMNS, 'columns')
      let total = 0
      let values
      if (args.values !== undefined) {
        if (!Array.isArray(args.values) || args.values.length !== rows || args.values.some(row => !Array.isArray(row) || row.length !== columns)) {
          throw tableFailure('DOCS_TABLE_BAD_VALUES', `values must be a ${rows} by ${columns} matrix`)
        }
        values = args.values.map((row, rowIndex) => row.map((entry, columnIndex) => validateValue(entry, `values[${rowIndex}][${columnIndex}]`)))
        for (const row of values) for (const entry of row) total += entry.length
      }
      if (total > DOCS_TABLE_MAX_TOTAL_CHARS) throw tableFailure('DOCS_TABLE_BAD_VALUES', `values may contain at most ${DOCS_TABLE_MAX_TOTAL_CHARS} characters in total`)
      const merges = validateCreateMerges(args.merges, rows, columns, values)
      const styles = validateCreateStyles(args.styles, rows, columns)
      return {
        action: 'create',
        rows,
        columns,
        ...values === undefined ? {} : { values },
        ...merges === undefined ? {} : { merges },
        ...styles === undefined ? {} : { styles },
        ...anchor,
      }
    }
    case 'write': {
      if (Object.keys(args).some(key => !['action', 'table', 'edits'].includes(key))) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', 'write accepts only action, table, and edits')
      if (!Array.isArray(args.edits) || args.edits.length < 1 || args.edits.length > DOCS_TABLE_MAX_EDITS) throw tableFailure('DOCS_TABLE_BAD_EDITS', `write requires 1 to ${DOCS_TABLE_MAX_EDITS} edits`)
      let total = 0
      const edits = args.edits.map((edit, index) => {
        checkKeys(edit, ['row', 'column', 'value'], `edits[${index}]`)
        const row = boundedIndex(edit.row, DOCS_TABLE_MAX_ROWS, `edits[${index}].row`)
        const column = boundedIndex(edit.column, DOCS_TABLE_MAX_COLUMNS, `edits[${index}].column`)
        total += validateValue(edit.value, `edits[${index}].value`).length
        return { row, column, value: edit.value }
      })
      if (total > DOCS_TABLE_MAX_TOTAL_CHARS) throw tableFailure('DOCS_TABLE_BAD_VALUES', `write values may contain at most ${DOCS_TABLE_MAX_TOTAL_CHARS} characters in total`)
      return { action: 'write', table: args.table, edits }
    }
    case 'format': {
      if (Object.keys(args).some(key => !['action', 'table', 'edits'].includes(key))) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', 'format accepts only action, table, and edits')
      if (!Array.isArray(args.edits) || args.edits.length < 1 || args.edits.length > DOCS_TABLE_MAX_FORMATS) throw tableFailure('DOCS_TABLE_BAD_EDITS', `format requires 1 to ${DOCS_TABLE_MAX_FORMATS} edits`)
      const edits = args.edits.map(validateFormat)
      return { action: 'format', table: args.table, edits }
    }
    case 'insert_rows':
    case 'insert_columns': {
      const key = args.action === 'insert_rows' ? 'row' : 'column'
      const unknown = unknownArgumentMessage(args.action, args, ['action', 'table', key, 'position', 'count'])
      if (unknown) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', unknown)
      if (args[key] !== undefined) boundedIndex(args[key], key === 'row' ? DOCS_TABLE_MAX_ROWS : DOCS_TABLE_MAX_COLUMNS, key)
      if (args.position !== undefined && !['before', 'after'].includes(args.position)) throw tableFailure('DOCS_TABLE_BAD_POSITION', 'position must be before or after')
      if (args.count !== undefined) boundedIndex(args.count, 20, 'count')
      return { action: args.action, table: args.table, [key]: args[key], position: args.position ?? 'after', count: args.count ?? 1 }
    }
    case 'delete_rows':
    case 'delete_columns': {
      const key = args.action === 'delete_rows' ? 'rows' : 'columns'
      const unknown = unknownArgumentMessage(args.action, args, ['action', 'table', key])
      if (unknown) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', unknown)
      const maximum = key === 'rows' ? DOCS_TABLE_MAX_ROWS : DOCS_TABLE_MAX_COLUMNS
      if (!Array.isArray(args[key]) || args[key].length < 1 || args[key].length > maximum) throw tableFailure('DOCS_TABLE_BAD_INDEX', `${key} must be a non-empty array`)
      const values = args[key].map((value, index) => boundedIndex(value, maximum, `${key}[${index}]`))
      if (new Set(values).size !== values.length) throw tableFailure('DOCS_TABLE_DUPLICATE_TARGET', `${key} contains a duplicate index`)
      return { action: args.action, table: args.table, [key]: values }
    }
    case 'merge':
      if (Object.keys(args).some(key => !['action', 'table', 'row', 'column', 'count'].includes(key))) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', 'merge accepts only action, table, row, column, and count')
      boundedIndex(args.row, DOCS_TABLE_MAX_ROWS, 'row')
      boundedIndex(args.column, DOCS_TABLE_MAX_COLUMNS, 'column')
      if (args.count !== undefined && args.count !== 2) throw tableFailure('DOCS_TABLE_BAD_INDEX', 'merge currently requires exactly two horizontal cells')
      return { action: 'merge', table: args.table, row: args.row, column: args.column, count: 2 }
    case 'unmerge':
      if (Object.keys(args).some(key => !['action', 'table', 'row', 'column'].includes(key))) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', 'unmerge accepts only action, table, row, and column')
      boundedIndex(args.row, DOCS_TABLE_MAX_ROWS, 'row')
      boundedIndex(args.column, DOCS_TABLE_MAX_COLUMNS, 'column')
      return { action: 'unmerge', table: args.table, row: args.row, column: args.column }
    case 'delete_table':
      if (Object.keys(args).some(key => !['action', 'table'].includes(key))) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', 'delete_table accepts only action and table')
      return { action: 'delete_table', table: args.table }
    default:
      throw tableFailure('DOCS_TABLE_BAD_ACTION', `Unsupported Docs table action ${JSON.stringify(args.action)}`)
  }
}

export function docsTables(blocks) {
  return blocks.filter(block => block?.kind === 'table')
}

export function docsTableColumns(table) {
  return Math.max(0, ...table.rows.map(row => row.reduce((sum, cell) => sum + cell.colspan, 0)))
}

export function docsTableHasVerticalMerge(table) {
  return table.rows.some(row => row.some(cell => (cell?.rowspan ?? 1) !== 1))
}

export function docsTableCellOrder(table) {
  if (docsTableHasVerticalMerge(table)) throw tableFailure('DOCS_TABLE_MERGED_UNSUPPORTED', 'Cell-order navigation does not support vertically merged cells (rowspan > 1)')
  const cells = []
  for (const [rowIndex, row] of table.rows.entries()) {
    for (const [columnIndex, cell] of row.entries()) {
      cells.push({ row: rowIndex + 1, column: columnIndex + 1, rowIndex, columnIndex, cell, index: cells.length })
    }
  }
  return cells
}

function formatAvailableTablesSummary(tables) {
  if (!Array.isArray(tables) || tables.length === 0) return ''
  const shown = tables.slice(0, 6).map(table => {
    const cols = docsTableColumns(table)
    const preview = (table.rows?.[0] ?? [])
      .slice(0, 3)
      .map(cell => String(cell?.text ?? '').replace(/\s+/gu, ' ').trim().slice(0, 20))
      .filter(Boolean)
      .join(' | ')
    return `${table.index} (${table.rows.length}x${cols}${preview ? `: ${JSON.stringify(preview)}` : ''})`
  })
  const extra = tables.length > shown.length ? `, +${tables.length - shown.length} more` : ''
  return ` Available tables (1..${tables.length}): ${shown.join(', ')}${extra}.`
}

export function selectDocsTable(blocks, selector) {
  const tables = docsTables(blocks)
  if (selector !== undefined) {
    const table = tables.find(item => item.index === selector)
    if (!table) {
      const hint = tables.length > 0 ? formatAvailableTablesSummary(tables) : ' The document contains no tables.'
      throw tableFailure('DOCS_TABLE_NOT_FOUND', `Table ${selector} was not found; read the document tables again.${hint}`)
    }
    return table
  }
  if (tables.length === 0) throw tableFailure('DOCS_TABLE_NOT_FOUND', 'The document contains no tables')
  if (tables.length > 1) {
    throw tableFailure('DOCS_TABLE_REQUIRED', `The document contains ${tables.length} tables; pass a one-based table index.${formatAvailableTablesSummary(tables)}`)
  }
  return tables[0]
}

export function publicDocsTable(table) {
  const truncated = table.rows.length > DOCS_TABLE_MAX_ROWS
    || table.rows.some(row => row.length > DOCS_TABLE_MAX_COLUMNS || row.some(cell => cell.text.length > DOCS_TABLE_MAX_VALUE_CHARS))
  return {
    index: table.index,
    rows: table.rows.length,
    columns: docsTableColumns(table),
    ...truncated ? { truncated: true } : {},
    cells: table.rows.slice(0, DOCS_TABLE_MAX_ROWS).map(row => row.slice(0, DOCS_TABLE_MAX_COLUMNS).map(cell => ({
      value: cell.text.slice(0, DOCS_TABLE_MAX_VALUE_CHARS),
      rowspan: cell.rowspan,
      colspan: cell.colspan,
      paragraphs: cell.paragraphs.length,
      background: cell.background ?? 'none',
    }))),
  }
}

function assertSimpleTable(table) {
  const columns = docsTableColumns(table)
  if (columns < 1 || table.rows.length < 1 || table.rows.some(row => row.length !== columns || row.some(cell => cell.rowspan !== 1 || cell.colspan !== 1))) {
    throw tableFailure('DOCS_TABLE_MERGED_UNSUPPORTED', 'This mutation currently requires an unmerged rectangular table; read and whole-table text formatting remain available')
  }
  return columns
}

export function docsParagraphEntries(blocks) {
  const entries = []
  let offset = 0
  const add = (block, location = {}) => {
    entries.push({ block, start: offset, ...location })
    offset += block.text.length + 1
  }
  for (const block of blocks) {
    if (block?.kind === 'para') add(block)
    else if (block?.kind === 'table') {
      for (const [rowIndex, row] of block.rows.entries()) {
        for (const [columnIndex, cell] of row.entries()) {
          for (const [paragraphIndex, paragraph] of cell.paragraphs.entries()) {
            add(paragraph, { tableIndex: block.index, rowIndex, columnIndex, paragraphIndex })
          }
        }
      }
    }
  }
  return entries
}

function literalPositions(haystack, needle) {
  const source = haystack.toLowerCase()
  const wanted = needle.toLowerCase()
  if (!wanted) return []
  const positions = []
  for (let index = source.indexOf(wanted); index >= 0; index = source.indexOf(wanted, index + wanted.length)) positions.push(index)
  return positions
}

export function docsTableFindPlan(entries, entry, precomputedSource) {
  const text = entry.block.text
  if (!text || text.length > 1_000 || /[\r\n]/u.test(text)) {
    throw tableFailure('DOCS_TABLE_UNMAPPABLE', 'A table paragraph is empty, multiline, or longer than the 1000-character Find limit')
  }
  const source = precomputedSource ?? entries.map(item => item.block.text).join('\n')
  const matches = literalPositions(source, text)
  const occurrence = matches.findIndex(index => index === entry.start) + 1
  if (occurrence < 1) throw tableFailure('DOCS_TABLE_UNMAPPABLE', 'The table paragraph occurrence could not be reconstructed from the export')
  return { text, occurrence, matchCount: matches.length, entry }
}

function tableEntryIndex(entries, tableIndex) {
  const byLocation = new Map()
  for (const item of entries) {
    if (item.tableIndex === tableIndex) {
      byLocation.set(`${item.rowIndex}:${item.columnIndex}:${item.paragraphIndex}`, item)
    }
  }
  return byLocation
}

function findAnchorCandidates(blocks, table, cells) {
  const entries = docsParagraphEntries(blocks)
  const byLocation = tableEntryIndex(entries, table.index)
  const source = entries.map(item => item.block.text).join('\n')
  const plans = []
  for (const candidate of cells) {
    const paragraphIndex = candidate.cell.paragraphs.length - 1
    const paragraph = candidate.cell.paragraphs[paragraphIndex]
    if (!paragraph?.text || /[\r\n]/u.test(paragraph.text) || paragraph.text.length > 1_000) continue
    const entry = byLocation.get(`${candidate.rowIndex}:${candidate.columnIndex}:${paragraphIndex}`)
    if (!entry) continue
    plans.push({ ...candidate, plan: docsTableFindPlan(entries, entry, source) })
  }
  return plans
}

function sortAnchorCandidates(candidates, tieScore = () => 0) {
  return [...candidates].sort((left, right) => {
    if (left.plan.matchCount !== right.plan.matchCount) return left.plan.matchCount - right.plan.matchCount
    const leftCost = (left.plan.occurrence - 1) + tieScore(left)
    const rightCost = (right.plan.occurrence - 1) + tieScore(right)
    if (leftCost !== rightCost) return leftCost - rightCost
    if (left.plan.occurrence !== right.plan.occurrence) return left.plan.occurrence - right.plan.occurrence
    return right.plan.text.length - left.plan.text.length
  })
}

export function docsTableAnchorCandidates(blocks, table, kind = 'table', index = undefined) {
  const cells = []
  if (kind === 'row') {
    const row = table.rows[index - 1]
    if (!row) throw tableFailure('DOCS_TABLE_TARGET_NOT_FOUND', `Row ${index} does not exist`)
    for (const [columnIndex, cell] of row.entries()) cells.push({ rowIndex: index - 1, columnIndex, cell })
  } else if (kind === 'column') {
    for (const [rowIndex, row] of table.rows.entries()) {
      const cell = row[index - 1]
      if (cell) cells.push({ rowIndex, columnIndex: index - 1, cell })
    }
    if (cells.length === 0) throw tableFailure('DOCS_TABLE_TARGET_NOT_FOUND', `Column ${index} does not exist`)
  } else {
    let orderIndex = 0
    for (const [rowIndex, row] of table.rows.entries()) {
      for (const [columnIndex, cell] of row.entries()) {
        cells.push({ rowIndex, columnIndex, cell, index: orderIndex })
        orderIndex += 1
      }
    }
  }
  const candidates = findAnchorCandidates(blocks, table, cells)
  if (candidates.length === 0) {
    throw tableFailure(
      'DOCS_TABLE_UNANCHORED',
      kind === 'table'
        ? 'The table has no non-empty cell that can anchor safe keyboard navigation; create it with initial values or add a unique cell value first'
        : 'No non-empty cell in the requested table region can anchor the native Docs command',
    )
  }
  return sortAnchorCandidates(candidates).map(best => ({
    row: best.rowIndex + 1,
    column: best.columnIndex + 1,
    ...(best.index === undefined ? {} : { index: best.index }),
    ...best.plan,
  }))
}

export function docsTableBestAnchor(blocks, table) {
  return docsTableAnchorCandidates(blocks, table, 'table', undefined)[0]
}

function cellAt(table, row, column) {
  const cell = table.rows[row - 1]?.[column - 1]
  if (!cell) throw tableFailure('DOCS_TABLE_TARGET_NOT_FOUND', `Cell row ${row}, column ${column} does not exist`)
  return cell
}

export function planDocsTableWrite(table, edits) {
  assertSimpleTable(table)
  const targets = new Set()
  return edits.map((edit, index) => {
    const key = `${edit.row}:${edit.column}`
    if (targets.has(key)) throw tableFailure('DOCS_TABLE_DUPLICATE_TARGET', `edits[${index}] targets the same cell as an earlier edit`)
    targets.add(key)
    const cell = cellAt(table, edit.row, edit.column)
    if (cell.paragraphs.length !== 1 || cell.paragraphs[0].text.includes('\n')) {
      throw tableFailure('DOCS_TABLE_CELL_UNSUPPORTED', `edits[${index}] targets a multi-paragraph cell; no cells were changed`)
    }
    return { ...edit, index, before: cell.text }
  })
}

export function docsTableCellPlan(blocks, table, row, column) {
  const cell = cellAt(table, row, column)
  const paragraphIndex = cell.paragraphs.findLastIndex(paragraph => paragraph.text)
  if (paragraphIndex < 0) throw tableFailure('DOCS_TABLE_UNMAPPABLE', 'The requested cell has no non-empty text paragraph')
  const entries = docsParagraphEntries(blocks)
  const entry = entries.find(item => item.tableIndex === table.index && item.rowIndex === row - 1 && item.columnIndex === column - 1 && item.paragraphIndex === paragraphIndex)
  if (!entry) throw tableFailure('DOCS_TABLE_UNMAPPABLE', 'The requested cell is missing from the flattened document export')
  return { ...docsTableFindPlan(entries, entry), cell }
}

export function docsTableCellBackgroundEdits(blocks, table, requests) {
  const rawTargets = []
  const seen = new Set()
  for (const [requestIndex, request] of requests.entries()) {
    const cells = []
    for (const [rowIndex, row] of table.rows.entries()) {
      if (request.row !== undefined && request.row !== rowIndex + 1) continue
      for (const [columnIndex, cell] of row.entries()) {
        if (request.column !== undefined && request.column !== columnIndex + 1) continue
        cells.push({ rowIndex, columnIndex, cell })
      }
    }
    if (cells.length === 0) throw tableFailure('DOCS_TABLE_TARGET_NOT_FOUND', `edits[${requestIndex}] does not match any table cells`)
    for (const { rowIndex, columnIndex } of cells) {
      const key = `${rowIndex}:${columnIndex}`
      if (seen.has(key)) throw tableFailure('DOCS_TABLE_DUPLICATE_TARGET', `edits[${requestIndex}] overlaps an earlier cell-background target; use one edit per region, such as {row:1,cell_background:"#d9d9d9"} for the header row; planning failed before any background mutation`)
      seen.add(key)
      rawTargets.push({ requestIndex, row: rowIndex + 1, column: columnIndex + 1, value: request.cell_background })
    }
  }
  if (rawTargets.length > DOCS_TABLE_MAX_EXPANDED_FORMATS) throw tableFailure('DOCS_TABLE_BAD_EDITS', `The requested regions expand to ${rawTargets.length} cells; the limit is ${DOCS_TABLE_MAX_EXPANDED_FORMATS}`)
  const hasVertical = docsTableHasVerticalMerge(table)
  const orderByKey = hasVertical ? undefined : new Map(docsTableCellOrder(table).map(item => [`${item.row}:${item.column}`, item.index]))
  const anchors = hasVertical ? undefined : docsTableAnchorCandidates(blocks, table)
  const anchor = anchors?.[0]
  const edits = rawTargets.map(target => (hasVertical
    ? { row: target.row, column: target.column, value: target.value, plan: docsTableCellPlan(blocks, table, target.row, target.column) }
    : { row: target.row, column: target.column, value: target.value, cellIndex: orderByKey.get(`${target.row}:${target.column}`), anchor, anchors }))
  const targets = rawTargets.map(({ requestIndex, row, column }) => ({ requestIndex, row, column }))
  return { edits, targets, anchor, anchors }
}

export function docsTableNavigationCandidates(blocks, table, row, column) {
  assertSimpleTable(table)
  const columns = docsTableColumns(table)
  const targetIndex = (row - 1) * columns + column - 1
  const cells = docsTableCellOrder(table)
  const candidates = findAnchorCandidates(blocks, table, cells)
  if (candidates.length === 0) throw tableFailure('DOCS_TABLE_UNANCHORED', 'The table has no non-empty cell that can anchor safe keyboard navigation; create it with initial values or add a unique cell value first')
  return sortAnchorCandidates(candidates, item => Math.abs(item.index - targetIndex)).map(best => ({
    ...best.plan,
    steps: targetIndex - best.index,
    anchorRow: best.row,
    anchorColumn: best.column,
  }))
}

export function docsTableNavigationPlan(blocks, table, row, column) {
  return docsTableNavigationCandidates(blocks, table, row, column)[0]
}

export function docsTableAnchor(blocks, table, kind, index) {
  return docsTableAnchorCandidates(blocks, table, kind, index)[0]
}

export function splitDocsTableFormatEdits(edits) {
  const textEdits = []
  const backgroundEdits = []
  for (const edit of edits) {
    const hasText = DOCS_TABLE_FORMAT_ATTRIBUTES.some(attribute => edit[attribute] !== undefined)
    if (hasText) {
      const textEdit = {
        ...edit.row === undefined ? {} : { row: edit.row },
        ...edit.column === undefined ? {} : { column: edit.column },
      }
      for (const attribute of DOCS_TABLE_FORMAT_ATTRIBUTES) {
        if (edit[attribute] !== undefined) textEdit[attribute] = edit[attribute]
      }
      textEdits.push(textEdit)
    }
    if (edit.cell_background !== undefined) {
      backgroundEdits.push({
        ...edit.row === undefined ? {} : { row: edit.row },
        ...edit.column === undefined ? {} : { column: edit.column },
        cell_background: edit.cell_background,
      })
    }
  }
  return { textEdits, backgroundEdits }
}

export function docsTableFormatEdits(blocks, table, requests) {
  const edits = []
  const targets = []
  const seen = new Set()
  for (const [requestIndex, request] of requests.entries()) {
    const cells = []
    for (const [rowIndex, row] of table.rows.entries()) {
      if (request.row !== undefined && request.row !== rowIndex + 1) continue
      for (const [columnIndex, cell] of row.entries()) {
        if (request.column !== undefined && request.column !== columnIndex + 1) continue
        cells.push({ rowIndex, columnIndex, cell })
      }
    }
    if (cells.length === 0) throw tableFailure('DOCS_TABLE_TARGET_NOT_FOUND', `edits[${requestIndex}] does not match any table cells`)
    const entries = docsParagraphEntries(blocks)
    let editCount = 0
    for (const { rowIndex, columnIndex, cell } of cells) {
      for (const [paragraphIndex, paragraph] of cell.paragraphs.entries()) {
        if (!paragraph.text) continue
        const key = `${rowIndex}:${columnIndex}:${paragraphIndex}`
        if (seen.has(key)) throw tableFailure('DOCS_TABLE_DUPLICATE_TARGET', `edits[${requestIndex}] overlaps an earlier formatting target`)
        seen.add(key)
        const entry = entries.find(item => item.tableIndex === table.index && item.rowIndex === rowIndex
          && item.columnIndex === columnIndex && item.paragraphIndex === paragraphIndex)
        if (!entry) throw tableFailure('DOCS_TABLE_UNMAPPABLE', 'A formatting target is missing from the flattened document export')
        const plan = docsTableFindPlan(entries, entry)
        const attributes = Object.fromEntries(DOCS_TABLE_FORMAT_ATTRIBUTES.filter(attribute => request[attribute] !== undefined).map(attribute => [attribute, request[attribute]]))
        edits.push({ text: plan.text, occurrence: plan.occurrence, ...attributes })
        targets.push({ requestIndex, row: rowIndex + 1, column: columnIndex + 1, paragraph: paragraphIndex + 1 })
        editCount += 1
      }
    }
    if (editCount === 0) throw tableFailure('DOCS_TABLE_EMPTY_FORMAT', `edits[${requestIndex}] targets only empty cells; there is no text to format`)
  }
  if (edits.length > DOCS_TABLE_MAX_EXPANDED_FORMATS) throw tableFailure('DOCS_TABLE_BAD_EDITS', `The requested regions expand to ${edits.length} paragraphs; the limit is ${DOCS_TABLE_MAX_EXPANDED_FORMATS}`)
  return { edits, targets }
}

function escapeHtml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function escapeTableCellHtml(value) {
  return escapeHtml(value)
    .replace(/^ +| +$/gu, match => '&nbsp;'.repeat(match.length))
    .replace(/ {2,}/gu, match => ` ${'&nbsp;'.repeat(match.length - 1)}`)
}

function cssFontFamily(font) {
  return /^[a-zA-Z0-9_-]+$/u.test(font) ? font : `'${font.replaceAll("'", "\\'")}'`
}

function createStyleMatchesCell(rule, row, column) {
  const rowMatch = rule.row !== undefined ? rule.row === row : rule.rows ? rule.rows.includes(row) : true
  if (!rowMatch) return false
  return rule.column !== undefined ? rule.column === column : rule.columns ? rule.columns.includes(column) : true
}

export function resolveDocsTableCreateSpec(request) {
  const anchorByCoord = new Map()
  const covered = new Set()
  for (const merge of request.merges ?? []) {
    anchorByCoord.set(`${merge.row}:${merge.column}`, merge)
    for (let r = merge.row; r < merge.row + merge.rowspan; r += 1) {
      for (let c = merge.column; c < merge.column + merge.colspan; c += 1) {
        if (r !== merge.row || c !== merge.column) covered.add(`${r}:${c}`)
      }
    }
  }
  const rules = request.styles ?? []
  const rows = []
  let cellCount = 0
  let hasBackgroundStyle = false
  for (let row = 1; row <= request.rows; row += 1) {
    const emittedRow = []
    for (let column = 1; column <= request.columns; column += 1) {
      const key = `${row}:${column}`
      if (covered.has(key)) continue
      const merge = anchorByCoord.get(key)
      const style = {}
      for (const rule of rules) {
        if (!createStyleMatchesCell(rule, row, column)) continue
        for (const attribute of DOCS_TABLE_CREATE_STYLE_ATTRIBUTES) {
          if (rule[attribute] !== undefined) style[attribute] = rule[attribute]
        }
      }
      if (style.cell_background !== undefined) hasBackgroundStyle = true
      emittedRow.push({
        row,
        column,
        rowspan: merge?.rowspan ?? 1,
        colspan: merge?.colspan ?? 1,
        text: request.values?.[row - 1]?.[column - 1] ?? '',
        style,
      })
      cellCount += 1
    }
    if (emittedRow.length === 0) throw tableFailure('DOCS_TABLE_BAD_ARGUMENT', `Row ${row} is completely covered by vertical merges`)
    rows.push(emittedRow)
  }
  return { rows, cellCount, hasBackgroundStyle }
}

function cellSpanCss(style) {
  const decls = []
  if (style.font !== undefined) decls.push(`font-family:${cssFontFamily(style.font)}`)
  if (style.font_size !== undefined) decls.push(`font-size:${style.font_size}pt`)
  if (style.bold === true) decls.push('font-weight:700')
  else if (style.bold === false) decls.push('font-weight:400')
  if (style.italic === true) decls.push('font-style:italic')
  else if (style.italic === false) decls.push('font-style:normal')
  if (style.underline === true) decls.push('text-decoration:underline')
  else if (style.underline === false) decls.push('text-decoration:none')
  if (style.color !== undefined) decls.push(`color:${style.color}`)
  if (style.highlight !== undefined && style.highlight !== 'none') decls.push(`background-color:${style.highlight}`)
  return decls.join(';')
}

export function docsTableCreateHtml(request) {
  const spec = resolveDocsTableCreateSpec(request)
  const rows = spec.rows.map(row => `<tr>${row.map(cell => {
    const attrs = []
    if (cell.colspan > 1) attrs.push(`colspan="${cell.colspan}"`)
    if (cell.rowspan > 1) attrs.push(`rowspan="${cell.rowspan}"`)
    const tdStyle = `border:1px solid #000000;padding:5px;vertical-align:top${cell.style.cell_background ? `;background-color:${cell.style.cell_background}` : ''}`
    attrs.push(`style="${tdStyle}"`)
    const spanStyle = cell.text ? cellSpanCss(cell.style) : ''
    const escaped = escapeTableCellHtml(cell.text)
    const content = spanStyle ? `<span style="${escapeHtml(spanStyle)}">${escaped}</span>` : escaped
    return `<td ${attrs.join(' ')}><p style="margin:0;padding:0">${content}</p></td>`
  }).join('')}</tr>`).join('')
  return {
    html: `<table style="border-collapse:collapse;width:100%"><tbody>${rows}</tbody></table>`,
    text: spec.rows.map(row => row.map(cell => cell.text).join('\t')).join('\n'),
  }
}

function outsideTable(blocks, tableIndex) {
  return blocks.filter(block => block?.kind !== 'table' || block.index !== tableIndex)
}

function sameOutside(baseline, final, tableIndex) {
  return JSON.stringify(outsideTable(baseline, tableIndex)) === JSON.stringify(outsideTable(final, tableIndex))
}

function verificationError(code, message, details = {}) {
  return { ok: false, code, message, ...details }
}

export function verifyDocsTableCellBackgroundBatch(baseline, final, tableIndex, edits) {
  if (!sameOutside(baseline, final, tableIndex)) return verificationError('DOCS_TABLE_COLLATERAL', 'Content outside the target table changed unexpectedly')
  const before = selectDocsTable(baseline, tableIndex)
  const after = selectDocsTable(final, tableIndex)
  const expected = structuredClone(before)
  for (const edit of edits) {
    const actual = after.rows[edit.row - 1]?.[edit.column - 1]
    if (actual?.background !== edit.value) {
      return verificationError('DOCS_TABLE_VERIFY_FAILED', `Cell background at row ${edit.row}, column ${edit.column} was ${JSON.stringify(actual?.background)} instead of ${JSON.stringify(edit.value)}`, { actual: actual?.background })
    }
    expected.rows[edit.row - 1][edit.column - 1].background = edit.value
  }
  if (JSON.stringify(expected) !== JSON.stringify(after)) return verificationError('DOCS_TABLE_COLLATERAL', 'Cell background formatting changed content, formatting, or cells outside the requested region')
  return { ok: true }
}

export function verifyDocsTableCellBackground(baseline, final, tableIndex, edit) {
  return verifyDocsTableCellBackgroundBatch(baseline, final, tableIndex, [edit])
}

export function verifyDocsTableWriteBatch(baseline, final, tableIndex, edits) {
  if (!sameOutside(baseline, final, tableIndex)) return verificationError('DOCS_TABLE_COLLATERAL', 'Content outside the target table changed unexpectedly')
  const before = selectDocsTable(baseline, tableIndex)
  const after = selectDocsTable(final, tableIndex)
  assertSimpleTable(before)
  assertSimpleTable(after)
  if (before.rows.length !== after.rows.length || docsTableColumns(before) !== docsTableColumns(after)) return verificationError('DOCS_TABLE_COLLATERAL', 'The table shape changed during a cell write')
  const targets = new Map(edits.map(edit => [`${edit.row}:${edit.column}`, edit]))
  for (const [rowIndex, row] of before.rows.entries()) {
    for (const [columnIndex, cell] of row.entries()) {
      const actual = after.rows[rowIndex]?.[columnIndex]
      const target = targets.get(`${rowIndex + 1}:${columnIndex + 1}`)
      if (target) {
        if (actual?.text !== target.value) return verificationError('DOCS_TABLE_VERIFY_FAILED', `Cell at row ${target.row}, column ${target.column} readback was ${JSON.stringify(actual?.text)} instead of ${JSON.stringify(target.value)}`, { actual: actual?.text })
      } else if (JSON.stringify(cell) !== JSON.stringify(actual)) {
        return verificationError('DOCS_TABLE_COLLATERAL', `Non-target cell row ${rowIndex + 1}, column ${columnIndex + 1} changed unexpectedly`)
      }
    }
  }
  return { ok: true }
}

export function verifyDocsTableWrite(baseline, final, tableIndex, edit) {
  return verifyDocsTableWriteBatch(baseline, final, tableIndex, [edit])
}

function emptyCellMatches(cell) {
  return cell?.text === '' && cell.rowspan === 1 && cell.colspan === 1
}

export function verifyDocsTableStructure(baseline, final, tableIndex, spec) {
  if (!sameOutside(baseline, final, tableIndex)) return verificationError('DOCS_TABLE_COLLATERAL', 'Content outside the target table changed unexpectedly')
  const before = selectDocsTable(baseline, tableIndex)
  const after = selectDocsTable(final, tableIndex)
  assertSimpleTable(before)
  assertSimpleTable(after)
  const columns = docsTableColumns(before)
  let expected
  if (spec.action === 'insert_rows') {
    const at = spec.position === 'before' ? spec.row - 1 : spec.row
    expected = before.rows.map(row => row.map(cell => ({ cell })))
    expected.splice(at, 0, ...Array.from({ length: spec.count }, () => Array.from({ length: columns }, () => ({ empty: true }))))
  } else if (spec.action === 'insert_columns') {
    const at = spec.position === 'before' ? spec.column - 1 : spec.column
    expected = before.rows.map(row => row.map(cell => ({ cell })))
    for (const row of expected) row.splice(at, 0, ...Array.from({ length: spec.count }, () => ({ empty: true })))
  } else if (spec.action === 'delete_rows') {
    const removed = new Set(spec.rows)
    expected = before.rows.filter((_, index) => !removed.has(index + 1)).map(row => row.map(cell => ({ cell })))
  } else if (spec.action === 'delete_columns') {
    const removed = new Set(spec.columns)
    expected = before.rows.map(row => row.filter((_, index) => !removed.has(index + 1)).map(cell => ({ cell })))
  } else {
    return verificationError('DOCS_TABLE_BAD_ACTION', 'Unknown structural verification request')
  }
  if (after.rows.length !== expected.length) return verificationError('DOCS_TABLE_VERIFY_FAILED', `Expected ${expected.length} rows, found ${after.rows.length}`)
  for (const [rowIndex, row] of expected.entries()) {
    if (after.rows[rowIndex]?.length !== row.length) return verificationError('DOCS_TABLE_VERIFY_FAILED', `Expected ${row.length} cells in row ${rowIndex + 1}`)
    for (const [columnIndex, wanted] of row.entries()) {
      const actual = after.rows[rowIndex][columnIndex]
      if (wanted.empty) {
        if (!emptyCellMatches(actual)) return verificationError('DOCS_TABLE_VERIFY_FAILED', `Inserted cell row ${rowIndex + 1}, column ${columnIndex + 1} is not empty and unmerged`)
      } else if (JSON.stringify(wanted.cell) !== JSON.stringify(actual)) {
        return verificationError('DOCS_TABLE_COLLATERAL', `Existing cell row ${rowIndex + 1}, column ${columnIndex + 1} changed during the structural edit`)
      }
    }
  }
  return { ok: true }
}

function verifyUnchangedTableCells(before, after, rowIndex, replacements, prefixCount, shiftAfter) {
  if (before.rows.length !== after.rows.length) return verificationError('DOCS_TABLE_COLLATERAL', 'The table row count changed during a merge operation')
  for (const [currentRow, row] of before.rows.entries()) {
    if (currentRow === rowIndex) continue
    if (JSON.stringify(row) !== JSON.stringify(after.rows[currentRow])) {
      return verificationError('DOCS_TABLE_COLLATERAL', `Non-target row ${currentRow + 1} changed during a merge operation`)
    }
  }
  for (const [columnIndex, wanted] of replacements.entries()) {
    const actualColumn = columnIndex < prefixCount ? columnIndex : columnIndex + shiftAfter
    if (JSON.stringify(wanted) !== JSON.stringify(after.rows[rowIndex]?.[actualColumn])) {
      return verificationError('DOCS_TABLE_COLLATERAL', `Non-target cell in row ${rowIndex + 1}, column ${actualColumn + 1} changed during a merge operation`)
    }
  }
  return { ok: true }
}

export function verifyDocsTableMerge(baseline, final, tableIndex, spec) {
  if (!sameOutside(baseline, final, tableIndex)) return verificationError('DOCS_TABLE_COLLATERAL', 'Content outside the target table changed unexpectedly')
  const before = selectDocsTable(baseline, tableIndex)
  const after = selectDocsTable(final, tableIndex)
  const rowIndex = spec.row - 1
  const columnIndex = spec.column - 1
  const row = before.rows[rowIndex]
  const cells = row?.slice(columnIndex, columnIndex + spec.count) ?? []
  if (cells.length !== spec.count || cells.some(cell => cell.colspan !== 1 || cell.rowspan !== 1)) return verificationError('DOCS_TABLE_MERGED_UNSUPPORTED', 'The merge targets are not two adjacent unmerged cells')
  const actualRow = after.rows[rowIndex]
  if (actualRow?.length !== row.length - spec.count + 1) return verificationError('DOCS_TABLE_VERIFY_FAILED', `Expected ${row.length - spec.count + 1} cells after merging, found ${actualRow?.length ?? 0}`)
  const merged = actualRow[columnIndex]
  const expectedText = cells.map(cell => cell.text).join('\n').replace(/\n+$/u, '')
  if (!merged || merged.colspan !== spec.count || merged.rowspan !== 1 || merged.text !== expectedText) {
    return verificationError('DOCS_TABLE_VERIFY_FAILED', `Merged cell did not have the requested span ${spec.count} and combined text`, { actual: merged?.text })
  }
  const replacements = [...row.slice(0, columnIndex), ...row.slice(columnIndex + spec.count)]
  return verifyUnchangedTableCells(before, after, rowIndex, replacements, columnIndex, 1)
}

function mergedCellLocations(table) {
  const merged = []
  for (const [rowIndex, row] of table.rows.entries()) {
    for (const [columnIndex, cell] of row.entries()) {
      if (!cell || cell.rowspan !== 1 || cell.colspan !== 1) merged.push({ rowIndex, columnIndex, cell })
    }
  }
  return merged
}

/**
 * The only merged-cell structural edit the executor supports is unmerging
 * exactly one horizontal two-cell merge inside an otherwise unmerged,
 * visually rectangular table. Cell addressing is array-index based, so any
 * other merge, rowspan, or ragged row would let a request resolve to a
 * different visual cell; those shapes fail closed before a command is sent.
 */
function unmergeShapeProblem(table, row, column) {
  if (!table.rows[row - 1]) return { code: 'DOCS_TABLE_TARGET_NOT_FOUND', message: `Row ${row} does not exist` }
  const columns = docsTableColumns(table)
  if (columns < 2 || table.rows.some(item => item.reduce((sum, cell) => sum + cell.colspan, 0) !== columns)) {
    return { code: 'DOCS_TABLE_MERGED_UNSUPPORTED', message: 'unmerge requires a visibly rectangular table; ragged rows and vertical (rowspan>1) merges are unsupported; no table command was sent' }
  }
  const merged = mergedCellLocations(table)
  if (merged.length !== 1) {
    return { code: 'DOCS_TABLE_MERGED_UNSUPPORTED', message: `unmerge supports exactly one horizontal two-cell merge in an otherwise unmerged table; found ${merged.length} merged region(s); no table command was sent` }
  }
  const [target] = merged
  if (target.cell.rowspan !== 1 || target.cell.colspan !== 2) {
    return { code: 'DOCS_TABLE_MERGED_UNSUPPORTED', message: `unmerge supports exactly one rowspan=1, colspan=2 horizontal merge; the only merge spans ${target.cell.rowspan} row(s) by ${target.cell.colspan} column(s); no table command was sent` }
  }
  if (target.rowIndex !== row - 1 || target.columnIndex !== column - 1) {
    return { code: 'DOCS_TABLE_TARGET_NOT_FOUND', message: `Row ${row}, column ${column} does not address the only merged cell (row ${target.rowIndex + 1}, column ${target.columnIndex + 1}); no table command was sent` }
  }
  const visualColumn = table.rows[row - 1].slice(0, column - 1).reduce((sum, cell) => sum + cell.colspan, 0) + 1
  if (visualColumn !== column) {
    return { code: 'DOCS_TABLE_MERGED_UNSUPPORTED', message: `Row ${row}, column ${column} maps to visual column ${visualColumn}; an unambiguous single horizontal merge is required; no table command was sent` }
  }
  return undefined
}

export function verifyDocsTableUnmerge(baseline, final, tableIndex, spec) {
  if (!sameOutside(baseline, final, tableIndex)) return verificationError('DOCS_TABLE_COLLATERAL', 'Content outside the target table changed unexpectedly')
  const before = selectDocsTable(baseline, tableIndex)
  const after = selectDocsTable(final, tableIndex)
  const problem = unmergeShapeProblem(before, spec.row, spec.column)
  if (problem) return verificationError(problem.code, problem.message)
  const rowIndex = spec.row - 1
  const columnIndex = spec.column - 1
  const row = before.rows[rowIndex]
  const target = row[columnIndex]
  if (before.rows.length !== after.rows.length) return verificationError('DOCS_TABLE_VERIFY_FAILED', 'The table row count changed while unmerging a cell')
  if (docsTableColumns(before) !== docsTableColumns(after)) return verificationError('DOCS_TABLE_VERIFY_FAILED', 'The table column span changed while unmerging a cell')
  if (after.rows.some(item => item.some(cell => cell.rowspan !== 1 || cell.colspan !== 1))) {
    return verificationError('DOCS_TABLE_VERIFY_FAILED', 'The unmerged table still contains a merged cell')
  }
  const actualRow = after.rows[rowIndex]
  if (actualRow?.length !== row.length + 1) return verificationError('DOCS_TABLE_VERIFY_FAILED', `Expected ${row.length + 1} cells after unmerging, found ${actualRow?.length ?? 0}`)
  const first = actualRow[columnIndex]
  if (!first || first.colspan !== 1 || first.rowspan !== 1 || first.text !== target.text) {
    return verificationError('DOCS_TABLE_VERIFY_FAILED', 'The unmerged content cell did not preserve the original text and shape', { actual: first?.text })
  }
  if (!emptyCellMatches(actualRow[columnIndex + 1])) return verificationError('DOCS_TABLE_VERIFY_FAILED', 'The newly unmerged second cell was not empty and unmerged')
  for (const [currentRow, beforeRow] of before.rows.entries()) {
    if (currentRow === rowIndex) continue
    if (JSON.stringify(beforeRow) !== JSON.stringify(after.rows[currentRow])) {
      return verificationError('DOCS_TABLE_COLLATERAL', `Non-target row ${currentRow + 1} changed during an unmerge operation`)
    }
  }
  for (const [index, wanted] of row.entries()) {
    if (index === columnIndex) continue
    const actualIndex = index < columnIndex ? index : index + 1
    if (JSON.stringify(wanted) !== JSON.stringify(actualRow[actualIndex])) {
      return verificationError('DOCS_TABLE_COLLATERAL', `Non-target cell in row ${rowIndex + 1}, column ${actualIndex + 1} changed during an unmerge operation`)
    }
  }
  return { ok: true }
}

export function verifyDocsTableDelete(baseline, final, tableIndex) {
  const expectedOutside = baseline.filter(block => block?.kind !== 'table' || block.index !== tableIndex)
  if (docsTables(final).length !== docsTables(baseline).length - 1) return verificationError('DOCS_TABLE_VERIFY_FAILED', 'The selected table was not removed exactly once')
  const withoutIndexes = blocks => blocks.map(block => block?.kind === 'table' ? { ...block, index: undefined } : block)
  if (JSON.stringify(withoutIndexes(expectedOutside)) !== JSON.stringify(withoutIndexes(final))) {
    return verificationError('DOCS_TABLE_COLLATERAL', 'Other document content or tables changed while deleting the selected table')
  }
  return { ok: true }
}

export function docsTableStructureRequest(table, request) {
  if (request.action === 'delete_table') return request
  if (request.action === 'unmerge') {
    const problem = unmergeShapeProblem(table, request.row, request.column)
    if (problem) throw tableFailure(problem.code, problem.message)
    return request
  }
  const columns = assertSimpleTable(table)
  if (request.action === 'merge') {
    if (request.count !== 2) throw tableFailure('DOCS_TABLE_BAD_INDEX', 'merge currently requires exactly two horizontal cells')
    cellAt(table, request.row, request.column)
    cellAt(table, request.row, request.column + 1)
    return request
  }
  if (request.action === 'insert_rows') {
    if (request.row !== undefined && request.row > table.rows.length) throw tableFailure('DOCS_TABLE_TARGET_NOT_FOUND', 'The insertion row does not exist')
    if (table.rows.length + request.count > DOCS_TABLE_MAX_ROWS) throw tableFailure('DOCS_TABLE_BAD_INDEX', `A table may contain at most ${DOCS_TABLE_MAX_ROWS} rows after insertion`)
    return { ...request, row: request.row ?? table.rows.length }
  }
  if (request.action === 'insert_columns') {
    if (request.column !== undefined && request.column > columns) throw tableFailure('DOCS_TABLE_TARGET_NOT_FOUND', 'The insertion column does not exist')
    if (columns + request.count > DOCS_TABLE_MAX_COLUMNS) throw tableFailure('DOCS_TABLE_BAD_INDEX', `A table may contain at most ${DOCS_TABLE_MAX_COLUMNS} columns after insertion`)
    return { ...request, column: request.column ?? columns }
  }
  if (request.action === 'delete_rows') {
    if (request.rows.some(row => row > table.rows.length)) throw tableFailure('DOCS_TABLE_TARGET_NOT_FOUND', 'A requested row does not exist')
    if (request.rows.length >= table.rows.length) throw tableFailure('DOCS_TABLE_LAST_ROW', 'delete_rows cannot remove every row; use delete_table explicitly')
    return { ...request, rows: [...request.rows].sort((left, right) => right - left) }
  }
  if (request.action === 'delete_columns') {
    if (request.columns.some(column => column > columns)) throw tableFailure('DOCS_TABLE_TARGET_NOT_FOUND', 'A requested column does not exist')
    if (request.columns.length >= columns) throw tableFailure('DOCS_TABLE_LAST_COLUMN', 'delete_columns cannot remove every column; use delete_table explicitly')
    return { ...request, columns: [...request.columns].sort((left, right) => right - left) }
  }
  if (request.action === 'insert_rows' && request.row > table.rows.length) throw tableFailure('DOCS_TABLE_TARGET_NOT_FOUND', 'The insertion row does not exist')
  if (request.action === 'insert_columns' && request.column > columns) throw tableFailure('DOCS_TABLE_TARGET_NOT_FOUND', 'The insertion column does not exist')
  return request
}
