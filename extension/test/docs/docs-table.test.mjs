import test from 'node:test'
import assert from 'node:assert/strict'
import { docsPageProbe, docsPrefixDifference, docsTable, docsTableCreateVerification, executeOperation } from '../../sidepanel/browser.js'
import { docsFormatToggleEvidence, planDocsFormatEdits, validateDocsFormatEdits, verifyDocsFormatEdits } from '../../sidepanel/docs-format.js'
import { parseDocStructure, parseInheritedTextMarks } from '../../sidepanel/docs-structure.js'
import {
  docsTableAnchor,
  docsTableBestAnchor,
  docsTableCellBackgroundEdits,
  docsTableCreateHtml,
  docsTableFindPlan,
  docsTableFormatEdits,
  docsTableNavigationPlan,
  docsParagraphEntries,
  docsTableStructureRequest,
  parseDocsTableArgs,
  planDocsTableWrite,
  resolveDocsTableCreateSpec,
  selectDocsTable,
  verifyDocsTableCellBackground,
  verifyDocsTableCellBackgroundBatch,
  verifyDocsTableStructure,
  verifyDocsTableUnmerge,
  verifyDocsTableWriteBatch,
} from '../../sidepanel/docs-table.js'

const URL = 'https://docs.google.com/document/d/abc/edit'
const escapeHtml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const para = (text = '') => ({ kind: 'para', style: 'P', text, marked: text, runs: text ? [{ text, bold: false, italic: false, underline: false, strike: false, color: '#000000', highlight: 'none' }] : [] })
const cell = (text = '') => ({ text, paragraphs: [para(text)], rowspan: 1, colspan: 1, background: 'none' })
const table = (values, index = 1) => ({ kind: 'table', index, rows: values.map(row => row.map(cell)) })

function exportHtml(blocks) {
  const runHtml = run => `<span style="${run.font ? `font-family:'${escapeHtml(run.font)}';` : ''}${run.fontSize !== undefined ? `font-size:${run.fontSize}pt;` : ''}font-weight:${run.bold ? 700 : 400};font-style:${run.italic ? 'italic' : 'normal'};text-decoration:${run.underline ? 'underline' : 'none'};color:${run.color ?? '#000000'};background-color:${run.highlight && run.highlight !== 'none' ? run.highlight : 'transparent'}">${escapeHtml(run.text)}</span>`
  const paragraphHtml = block => `<p>${block.runs.map(runHtml).join('')}</p>`
  return `<html><body>${blocks.map(block => {
    if (block.kind === 'para') return paragraphHtml(block)
    if (block.kind === 'table') return `<table>${block.rows.map(row => `<tr>${row.map(item => `<td style="background-color:${item.background ?? 'none'}"${item.rowspan > 1 ? ` rowspan="${item.rowspan}"` : ''}${item.colspan > 1 ? ` colspan="${item.colspan}"` : ''}>${item.paragraphs.map(paragraphHtml).join('')}</td>`).join('')}</tr>`).join('')}</table>`
    return ''
  }).join('')}</body></html>`
}

function positions(source, text) {
  const folded = source.toLowerCase()
  const wanted = text.toLowerCase()
  if (!wanted) return []
  const found = []
  for (let index = folded.indexOf(wanted); index >= 0; index = folded.indexOf(wanted, index + wanted.length)) found.push(index)
  return found
}

function fakeDocs(initialBlocks = [para()], options = {}) {
  const state = {
    blocks: structuredClone(initialBlocks),
    findOpen: false,
    findValue: '',
    findCurrent: 0,
    selection: undefined,
    currentCell: undefined,
    cellSpan: 1,
    menuOpen: false,
    menuQuery: '',
    formatMenuOpen: false,
    insertMenuOpen: false,
    tableMenuOpen: false,
    tableGridOpen: false,
    tableGridRows: 1,
    tableGridColumns: 1,
    cellPanelOpen: false,
    cellSectionOpen: false,
    colorSectionOpen: false,
    backgroundMenuOpen: false,
    colorMenuProbes: 0,
    colorDialogOpen: false,
    hexFocused: false,
    hexValue: '',
    clipboardHtml: undefined,
    restored: 0,
    inserts: 0,
    exports: 0,
    clicks: [],
    hovers: [],
  }
  const tab = { id: 7, url: URL }
  let now = 1000
  const entries = () => docsParagraphEntries(state.blocks)
  const matches = () => {
    const all = entries()
    const source = all.map(entry => entry.block.text).join('\n')
    return positions(source, state.findValue).map(start => ({ entry: all.find(item => start >= item.start && start + state.findValue.length <= item.start + item.block.text.length), start }))
  }
  const selectCurrent = () => {
    const match = matches()[state.findCurrent - 1]
    if (!match?.entry) return
    state.selection = { entry: match.entry, start: match.start - match.entry.start, end: match.start - match.entry.start + state.findValue.length }
    state.cellSpan = 1
    if (match.entry.tableIndex !== undefined) {
      state.currentCell = { tableIndex: match.entry.tableIndex, rowIndex: match.entry.rowIndex, columnIndex: match.entry.columnIndex }
    }
  }
  const selectedParagraph = () => state.selection?.entry.block
  const applyBold = () => {
    const block = selectedParagraph()
    if (!block) return
    const start = state.selection.start
    const end = state.selection.end
    let offset = 0
    const runs = []
    for (const run of block.runs) {
      const runStart = offset
      const runEnd = offset + run.text.length
      offset = runEnd
      const segments = []
      if (runStart < start) segments.push({ text: run.text.slice(0, start - runStart), bold: run.bold })
      const middleStart = Math.max(start, runStart)
      const middleEnd = Math.min(end, runEnd)
      if (middleStart < middleEnd) segments.push({ text: run.text.slice(middleStart - runStart, middleEnd - runStart), bold: !run.bold })
      if (runEnd > end) segments.push({ text: run.text.slice(end - runStart), bold: run.bold })
      for (const segment of segments.filter(item => item.text)) runs.push({ ...run, ...segment })
    }
    block.runs = runs
  }
  const currentTableAndCell = () => {
    const current = state.currentCell
    const tableBlock = state.blocks.find(block => block.kind === 'table' && block.index === current?.tableIndex)
    const target = tableBlock?.rows[current.rowIndex]?.[current.columnIndex]
    return { tableBlock, target }
  }
  const io = {
    now: () => now,
    sleep: async ms => { now += ms },
    getWindowId: async () => 1,
    getActiveTab: async () => ({ ...tab }),
    getTab: async () => ({ ...tab }),
    withDebugger: async (_tabId, fn) => fn(),
    fetchExport: async () => {
      state.exports += 1
      return { body: exportHtml(state.blocks) }
    },
    preserveClipboard: async () => ({ items: ['before'] }),
    writeClipboardHtml: async (html, text) => { state.clipboardHtml = { html, text } },
    restoreClipboard: async () => { state.restored += 1 },
    snapshot: async () => ({ op: 'snapshot', view: 'full' }),
    insertTrustedText: async (_tabId, text) => {
      state.inserts += 1
      if (state.hexFocused) {
        state.hexValue = text
        return
      }
      if (state.selection) {
        const block = selectedParagraph()
        // Real Docs Input.insertText inserts at the caret WITHOUT replacing the
        // document selection (measured: 'X' into selected 'alpha' gave 'Xalpha').
        // This option models that so the Delete-before-insert fix is mutation-checked.
        const next = options.insertTextAppends ? text + block.text : text
        block.text = next
        block.marked = next
        block.runs = next ? [{ text: next, bold: false, italic: false, underline: false, strike: false, color: '#000000', highlight: 'none' }] : []
        state.selection = undefined
        return
      }
      const { target } = currentTableAndCell()
      if (!target) throw new Error('no current table cell')
      target.paragraphs[0].text = text
      target.paragraphs[0].marked = text
      target.paragraphs[0].runs = text ? [{ text, bold: false, italic: false, underline: false, strike: false, color: '#000000', highlight: 'none' }] : []
      target.text = target.paragraphs.map(item => item.text).join('\n')
    },
    dispatchTrustedKey: async (_tabId, spec, mask) => {
      const key = spec.key.toLowerCase()
      if (state.hexFocused && key === 'a' && mask === 2) return
      if (key === 'f' && mask === 2) {
        state.findOpen = true
        state.findValue = ''
        state.findCurrent = 0
        return
      }
      if (key === 'enter' && state.findOpen) {
        const total = matches().length
        if (total > 0) state.findCurrent = mask === 8 ? (state.findCurrent - 2 + total) % total + 1 : state.findCurrent % total + 1
        return
      }
      if (key === 'escape') {
        if (state.findOpen) selectCurrent()
        state.findOpen = false
        state.menuOpen = false
        state.insertMenuOpen = false
        state.tableGridOpen = false
        state.backgroundMenuOpen = false
        state.colorDialogOpen = false
        return
      }
      if (key === 'arrowright' && mask === 8) {
        if (options.shiftExtend === false) return
        if (options.mergeNeedsCollapse && state.selection) {
          // Real Docs: Shift+Right on a text selection traverses characters,
          // not cells; the cell span only grows after the selection is collapsed.
          return
        }
        if (state.selection?.entry.tableIndex !== undefined) {
          const entry = state.selection.entry
          state.currentCell = { tableIndex: entry.tableIndex, rowIndex: entry.rowIndex, columnIndex: entry.columnIndex }
          state.selection = undefined
          state.cellSpan = 1
        }
        state.cellSpan = (state.cellSpan ?? 1) + 1
        return
      }
      if (key === 'arrowright') {
        if (state.selection?.entry.tableIndex !== undefined) {
          const entry = state.selection.entry
          state.currentCell = { tableIndex: entry.tableIndex, rowIndex: entry.rowIndex, columnIndex: entry.columnIndex }
        }
        state.selection = undefined
        state.cellSpan = 0
        return
      }
      if (key === 'tab') {
        if (!state.currentCell && state.selection?.entry?.tableIndex !== undefined) {
          const entry = state.selection.entry
          state.currentCell = { tableIndex: entry.tableIndex, rowIndex: entry.rowIndex, columnIndex: entry.columnIndex }
        }
        const { tableBlock } = currentTableAndCell()
        if (!tableBlock) throw new Error('tab outside table')
        const flat = []
        for (const [rIdx, row] of tableBlock.rows.entries()) {
          for (const [cIdx, item] of row.entries()) flat.push({ rIdx, cIdx, item })
        }
        const current = flat.findIndex(entry => entry.rIdx === state.currentCell.rowIndex && entry.cIdx === state.currentCell.columnIndex)
        const next = current + (mask === 8 ? -1 : 1)
        if (next < 0 || next >= flat.length) throw new Error('tab left table')
        const target = flat[next]
        state.currentCell.rowIndex = target.rIdx
        state.currentCell.columnIndex = target.cIdx
        if (options.tabSelectsCell !== false && target.item.paragraphs[0]?.text) {
          const block = target.item.paragraphs[0]
          state.selection = {
            entry: { tableIndex: tableBlock.index, rowIndex: target.rIdx, columnIndex: target.cIdx, paragraphIndex: 0, block },
            start: 0,
            end: block.text.length,
          }
        } else {
          state.selection = undefined
        }
        return
      }
      if (key === '/' && mask === 1) {
        if (options.menuSearch === false) return
        state.menuOpen = true
        state.menuQuery = ''
        return
      }
      if (key === 'v' && mask === 2) {
        const inserted = parseDocStructure(`<html><body>${state.clipboardHtml.html}</body></html>`)
        state.blocks.push(...inserted, para())
        return
      }
      if (key === 'delete' && state.selection) {
        const block = selectedParagraph()
        block.text = ''
        block.marked = ''
        block.runs = []
        state.selection = undefined
        return
      }
      if (key === 'b' && mask === 2) {
        applyBold()
        return
      }
      if (key === 'enter' && mask === 0) {
        state.blocks.push(para())
      }
    },
    trustedHover: async (_tabId, x, y) => {
      state.hovers.push(x)
      if (x === 71) state.tableMenuOpen = true
      if (x >= 90) {
        state.tableGridColumns = x - 90
        state.tableGridRows = y
      }
    },
    trustedClick: async (_tabId, x, y) => {
      state.clicks.push(x)
      if (x === 80) {
        state.insertMenuOpen = true
        return
      }
      if (x === 81) {
        state.tableGridOpen = true
        state.tableGridRows = 1
        state.tableGridColumns = 1
        return
      }
      if (x >= 90 && state.tableGridOpen) {
        state.tableGridOpen = false
        state.insertMenuOpen = false
        const rows = Array.from({ length: state.tableGridRows }, () => Array.from({ length: state.tableGridColumns }, () => cell()))
        state.blocks.push(table(rows.map(row => row.map(item => item.text)), state.blocks.filter(block => block.kind === 'table').length + 1), para())
        state.currentCell = { tableIndex: state.blocks.filter(block => block.kind === 'table').length, rowIndex: 0, columnIndex: 0 }
        return
      }
      if (x === 70) {
        state.formatMenuOpen = true
        return
      }
      if (x === 50 && state.menuQuery === 'Table options') {
        state.cellPanelOpen = true
        state.cellSectionOpen = false
        state.colorSectionOpen = false
        state.menuOpen = false
        return
      }
      if (x === 60) {
        state.cellSectionOpen = true
        return
      }
      if (x === 61) {
        state.colorSectionOpen = true
        return
      }
      if (x === 62) {
        state.backgroundMenuOpen = true
        state.colorMenuProbes = 0
        return
      }
      if (x === 63) {
        const { tableBlock } = currentTableAndCell()
        if (!tableBlock) throw new Error('cell background outside table')
        const row = tableBlock.rows[state.currentCell.rowIndex]
        const count = Math.max(1, state.cellSpan ?? 0)
        const targets = row.slice(state.currentCell.columnIndex, state.currentCell.columnIndex + count)
        if (targets.length !== count) throw new Error('cell background selection crosses the row')
        for (const target of targets) target.background = '#d9d9d9'
        state.backgroundMenuOpen = false
        return
      }
      if (x === 12) {
        state.colorDialogOpen = true
        state.backgroundMenuOpen = false
        return
      }
      if (x === 14) {
        state.hexFocused = true
        return
      }
      if (x === 16) {
        const { tableBlock } = currentTableAndCell()
        if (!tableBlock) throw new Error('cell background outside table')
        const row = tableBlock.rows[state.currentCell.rowIndex]
        const count = Math.max(1, state.cellSpan ?? 0)
        const targets = row.slice(state.currentCell.columnIndex, state.currentCell.columnIndex + count)
        if (targets.length !== count) throw new Error('cell background selection crosses the row')
        for (const target of targets) target.background = state.hexValue
        state.hexFocused = false
        state.colorDialogOpen = false
        return
      }
      if (x === 17) {
        state.cellPanelOpen = false
        return
      }
      if (x !== 50) return
      const { tableBlock } = currentTableAndCell()
      if (!tableBlock) throw new Error('table command outside table')
      const rowIndex = state.currentCell.rowIndex
      const columnIndex = state.currentCell.columnIndex
      const emptyRow = () => Array.from({ length: tableBlock.rows[0].length }, () => cell())
      if (state.menuQuery === 'Insert row above') tableBlock.rows.splice(rowIndex, 0, emptyRow())
      else if (state.menuQuery === 'Insert row below') tableBlock.rows.splice(rowIndex + 1, 0, emptyRow())
      else if (state.menuQuery === 'Insert column left' || state.menuQuery === 'Insert column right') {
        const at = columnIndex + (state.menuQuery.endsWith('right') ? 1 : 0)
        for (const row of tableBlock.rows) row.splice(at, 0, cell())
      } else if (state.menuQuery === 'Delete row') tableBlock.rows.splice(rowIndex, 1)
      else if (state.menuQuery === 'Delete column') {
        for (const row of tableBlock.rows) row.splice(columnIndex, 1)
      } else if (state.menuQuery === 'Merge cells') {
        const row = tableBlock.rows[rowIndex]
        const span = state.cellSpan ?? 1
        if (span !== 2) throw new Error('Merge cells requires a two-cell selection')
        const mergedCells = row.splice(columnIndex, span)
        row.splice(columnIndex, 0, {
          ...mergedCells[0],
          colspan: span,
          rowspan: 1,
          text: mergedCells.map(item => item.text).join('\n').replace(/\n+$/u, ''),
          paragraphs: mergedCells.flatMap(item => item.paragraphs),
        })
        state.cellSpan = 1
      } else if (state.menuQuery === 'Unmerge cells') {
        const row = tableBlock.rows[rowIndex]
        const target = row[columnIndex]
        if (!target || target.colspan < 2 && target.rowspan < 2) throw new Error('unmerge target is not merged')
        const pieces = [{ ...target, colspan: 1, rowspan: 1 }, ...Array.from({ length: target.colspan - 1 }, () => cell())]
        row.splice(columnIndex, 1, ...pieces)
        for (let offset = 1; offset < target.rowspan; offset += 1) {
          const nextRow = tableBlock.rows[rowIndex + offset]
          if (!nextRow) throw new Error('unmerge rowspan exceeds the table rows')
          nextRow.splice(columnIndex, 0, cell())
        }
        state.cellSpan = 1
      } else if (state.menuQuery === 'Delete table') {
        const index = state.blocks.indexOf(tableBlock)
        state.blocks.splice(index, 1)
        state.currentCell = undefined
      } else throw new Error(`unexpected menu command ${state.menuQuery}`)
      state.menuOpen = false
    },
    runInTab: async (_tabId, _func, [command, args]) => {
      if (command === 'find') {
        if (!state.findOpen) return { ok: true, open: false }
        const total = matches().length
        if (total > 0 && state.findCurrent === 0) state.findCurrent = 1
        return { ok: true, open: true, enabled: true, focused: true, value: state.findValue, match: { current: state.findCurrent, total, text: `${state.findCurrent} of ${total}` } }
      }
      if (command === 'setFind') {
        state.findValue = args.value
        state.findCurrent = matches().length > 0 ? 1 : 0
        return { ok: true, readback: true }
      }
      if (command === 'documentContent') return { ok: true, present: true, focused: true }
      if (command === 'documentSelection') {
        const block = state.selection?.entry.block
        const text = block ? block.text.slice(state.selection.start, state.selection.end) : ''
        return { ok: true, present: true, collapsed: !state.selection, text }
      }
      if (command === 'focusDocument') return { ok: true, focused: true }
      if (command === 'menuSearch') return { ok: true, present: state.menuOpen, enabled: true, focused: state.menuOpen, value: state.menuQuery }
      if (command === 'setMenuSearch') {
        state.menuQuery = args.value
        return { ok: true, readback: true }
      }
      if (command === 'formatMenu') return { ok: true, present: true, disabled: false, point: { x: 70, y: 20 } }
      if (command === 'insertMenu') return { ok: true, present: true, disabled: false, point: { x: 80, y: 20 } }
      if (command === 'tableMenu') return { ok: true, present: state.formatMenuOpen || state.insertMenuOpen, disabled: false, point: state.formatMenuOpen ? { x: 71, y: 20 } : state.insertMenuOpen ? { x: 81, y: 20 } : undefined }
      if (command === 'tableCreateGrid') return {
        ok: true,
        open: state.tableGridOpen,
        rows: state.tableGridRows,
        columns: state.tableGridColumns,
        maxRows: 5,
        maxColumns: 11,
        within: args.rows <= 5 && args.columns <= 11,
        point: { x: 90 + args.columns, y: args.rows },
      }
      if (command === 'tableMenuItem') {
        if (state.tableMenuOpen) state.menuQuery = args.name
        const present = state.tableMenuOpen || state.menuOpen && state.menuQuery === args.name
        const disabled = present && args.name === 'Merge cells' && (state.cellSpan ?? 1) !== 2
        return { ok: true, present, disabled, point: present && !disabled ? { x: 50, y: 20 } : undefined }
      }
      if (command === 'tableCellBackground') return {
        ok: true,
        open: state.cellPanelOpen,
        cellPoint: state.cellPanelOpen ? { x: 60, y: 20 } : undefined,
        colorPoint: state.cellPanelOpen && state.cellSectionOpen ? { x: 61, y: 20 } : undefined,
        backgroundPoint: state.cellPanelOpen && state.colorSectionOpen ? { x: 62, y: 20 } : undefined,
        closePoint: state.cellPanelOpen ? { x: 17, y: 20 } : undefined,
      }
      if (command === 'colorMenu') {
        let presetPoint
        if (state.backgroundMenuOpen && options.backgroundPresetOnly && args.value === '#d9d9d9') {
          state.colorMenuProbes += 1
          // Model the side-sheet grid reflow: the exact swatch point moves for
          // the first probes (or forever), then settles at the clickable x=63.
          const moving = options.paletteNeverStable || (options.paletteReflowProbes && state.colorMenuProbes <= options.paletteReflowProbes)
          presetPoint = moving ? { x: 100 + state.colorMenuProbes, y: 20 } : { x: 63, y: 20 }
        }
        return {
          ok: true,
          open: state.backgroundMenuOpen,
          customPoint: state.backgroundMenuOpen && !options.backgroundPresetOnly ? { x: 12, y: 20 } : undefined,
          presetPoint,
        }
      }
      if (command === 'colorDialog') return {
        ok: true,
        open: state.colorDialogOpen,
        enabled: true,
        focused: state.hexFocused,
        value: state.hexValue,
        point: { x: 14, y: 20 },
        okPoint: state.colorDialogOpen ? { x: 16, y: 20 } : undefined,
      }
      if (command === 'format') {
        if (options.toolbarUnavailable) return { ok: false, code: 'CONTROL_NOT_FOUND', message: 'Main toolbar bold: expected one exact control, found 0' }
        const block = selectedParagraph()
        const selectedText = block && state.selection ? block.text.slice(state.selection.start, state.selection.end) : ''
        const bold = Boolean(selectedText && block.runs.some(run => run.bold))
        return { ok: true, bold }
      }
      throw new Error(`unexpected probe ${command}`)
    },
  }
  return { io, state }
}

test('Docs table arguments validate every action before browser access', () => {
  assert.deepEqual(parseDocsTableArgs({ action: 'table', tableAction: 'read' }), { action: 'read', table: undefined })
  assert.deepEqual(parseDocsTableArgs({ action: 'table', tableAction: 'create', rows: 2, columns: 2, values: [['a', 'b'], ['c', 'd']] }), {
    action: 'create', rows: 2, columns: 2, values: [['a', 'b'], ['c', 'd']],
  })
  assert.deepEqual(parseDocsTableArgs({ action: 'create', rows: 2, columns: 2, values: [['a', 'b'], ['c', 'd']] }), {
    action: 'create', rows: 2, columns: 2, values: [['a', 'b'], ['c', 'd']],
  })
  assert.deepEqual(parseDocsTableArgs({ action: 'insert_rows', table: 1, row: 2, count: 2 }), { action: 'insert_rows', table: 1, row: 2, position: 'after', count: 2 })
  assert.deepEqual(parseDocsTableArgs({ action: 'delete_columns', table: 1, columns: [3, 1] }), { action: 'delete_columns', table: 1, columns: [3, 1] })
  assert.deepEqual(parseDocsTableArgs({ action: 'format', table: 1, edits: [{ row: 1, bold: true, highlight: '#FFFF00' }] }), { action: 'format', table: 1, edits: [{ row: 1, bold: true, highlight: '#ffff00' }] })
  assert.deepEqual(parseDocsTableArgs({ action: 'format', table: 1, edits: [{ row: 1, cell_background: '#CCCCCC' }] }), { action: 'format', table: 1, edits: [{ row: 1, cell_background: '#cccccc' }] })
  assert.deepEqual(parseDocsTableArgs({ action: 'format', table: 1, edits: [{ row: 1, bold: true, cell_background: '#CCCCCC' }] }), { action: 'format', table: 1, edits: [{ row: 1, bold: true, cell_background: '#cccccc' }] })
  assert.deepEqual(parseDocsTableArgs({ action: 'format', table: 1, edits: [{ row: 1, cell_background: '#CCCCCC' }, { row: 2, bold: true }] }), { action: 'format', table: 1, edits: [{ row: 1, cell_background: '#cccccc' }, { row: 2, bold: true }] })
  const invalid = [
    {}, { action: 'unknown' }, { action: 'create', rows: 0, columns: 2 },
    { action: 'create', rows: 2, columns: 2, values: [['only one']] },
    { action: 'write', table: 1, edits: [{ row: 1, column: 1, value: 'bad\nvalue' }] },
    { action: 'write', table: 1, edits: [{ row: 1, column: 1, value: 'x' }, { row: 1, column: 1, value: 'y' }], surprise: true },
    { action: 'format', table: 1, edits: [{ row: 1 }] },
    { action: 'format', table: 1, edits: [{ row: 1, cell_background: '#fff' }] },
    { action: 'insert_rows', table: 1, position: 'middle' },
    { action: 'delete_rows', table: 1, rows: [1, 1] },
    { action: 'delete_columns', table: 1, columns: [] },
  ]
  for (const args of invalid) assert.throws(() => parseDocsTableArgs(args), error => error.code.startsWith('DOCS_TABLE_'))
})

test('Docs table mutations require an explicit table index before browser access', async () => {
  let browserCalls = 0
  const io = { getWindowId: async () => { browserCalls += 1 } }
  for (const action of ['write', 'format', 'insert_rows', 'insert_columns', 'delete_rows', 'delete_columns', 'merge', 'unmerge', 'delete_table']) {
    await assert.rejects(docsTable({}, { action }, io), error => error.code === 'DOCS_TABLE_REQUIRED')
    await assert.rejects(docsTable({}, { action: 'table', tableAction: action }, io), error => error.code === 'DOCS_TABLE_REQUIRED')
  }
  assert.equal(browserCalls, 0)
})

test('Docs table creation distinguishes preflight clipboard failure from a prior paragraph mutation', async () => {
  for (const text of ['', 'Sentinel']) {
    const fake = fakeDocs([para(text)])
    const original = fake.io.runInTab
    fake.io.runInTab = async (id, fn, [command, args]) => command === 'pasteHtml'
      ? { ok: true, handled: false, mutationPossible: false }
      : original(id, fn, [command, args])
    fake.io.preserveClipboard = async () => { throw new Error('Document is not focused') }
    await assert.rejects(docsTable({}, {
      action: 'create', rows: 12, columns: 1,
    }, fake.io), error => {
      assert.equal(error.code, 'DOCS_CLIPBOARD_FAILED')
      assert.equal(error.mutationPossible, Boolean(text))
      if (text) assert.match(error.message, /may be partial/)
      else {
        assert.match(error.message, /no document mutation was sent/)
        assert.doesNotMatch(error.message, /may be partial/)
      }
      return true
    })
    assert.deepEqual(fake.state.blocks.map(block => block.text), text ? [text, ''] : [''])
  }
})

test('Docs table creation treats a lost or unhandled paste response as possible mutation', async () => {
  for (const lostResponse of [false, true]) {
    const fake = fakeDocs([para()])
    const original = fake.io.runInTab
    fake.io.runInTab = async (id, fn, [command, args]) => {
      if (command !== 'pasteHtml') return original(id, fn, [command, args])
      fake.state.blocks.push(table([['landed']]))
      if (lostResponse) throw new Error('paste response lost')
      return { ok: true, handled: false, mutationPossible: true }
    }
    fake.io.preserveClipboard = async () => { throw new Error('Document is not focused') }
    await assert.rejects(docsTable({}, { action: 'create', rows: 12, columns: 1 }, fake.io), error => {
      assert.equal(error.code, 'DOCS_CLIPBOARD_FAILED')
      assert.equal(error.mutationPossible, true)
      assert.match(error.message, /may be partial/)
      assert.doesNotMatch(error.message, /no document mutation was sent/)
      return true
    })
    assert.equal(selectDocsTable(fake.state.blocks).rows[0][0].text, 'landed')
  }
})

test('Docs table write distinguishes debugger preflight failure from dispatched input failure', async () => {
  for (const afterDispatch of [false, true]) {
    const fake = fakeDocs([table([['before']])])
    const original = fake.io.runInTab
    let selected = false
    fake.io.runInTab = async (id, fn, [command, args]) => {
      const result = await original(id, fn, [command, args])
      if (command === 'documentSelection' && result.text === 'before') selected = true
      return result
    }
    fake.io.withDebugger = async (_id, fn) => {
      if (selected && !afterDispatch) throw new Error('debugger unavailable')
      return fn()
    }
    const originalKey = fake.io.dispatchTrustedKey
    fake.io.dispatchTrustedKey = async (id, spec, mask) => {
      await originalKey(id, spec, mask)
      if (spec.key === 'Delete') throw new Error('response lost after clearing the cell')
    }
    const result = await docsTable({}, { action: 'write', table: 1, edits: [{ row: 1, column: 1, value: 'after' }] }, fake.io)
    assert.equal(result.docs.status, 'failed')
    assert.equal(result.docs.failure.mutationPossible, afterDispatch)
    assert.equal(result.docs.results[0].mutationPossible, afterDispatch)
    assert.equal(selectDocsTable(fake.state.blocks).rows[0][0].paragraphs[0].text, afterDispatch ? '' : 'before')
  }
})

test('Docs table size-focus refusal reports no mutation for that edit and leaves mixed-format work unattempted', async () => {
  for (const earlierEdit of [false, true]) {
    const fake = fakeDocs([table([['first', 'second']])])
    const original = fake.io.runInTab
    fake.io.runInTab = async (id, fn, [command, args]) => command === 'format' && args.attributes?.includes('font_size')
      ? {
        ok: true, fontSize: 11, fontSizePoint: { x: 40, y: 20 }, fontSizeFocused: false,
        ...args.fontSizeClick ? { focusDiagnostic: { active: 'iframe', hitAtClick: 'div' } } : {},
      }
      : original(id, fn, [command, args])
    const click = fake.io.trustedClick
    fake.io.trustedClick = async (id, x, y) => x === 40 ? undefined : click(id, x, y)
    const result = await docsTable({}, {
      action: 'format', table: 1,
      edits: [
        ...earlierEdit ? [{ row: 1, column: 1, bold: true }] : [],
        { row: 1, column: 2, font_size: 12, cell_background: '#cccccc' },
      ],
    }, fake.io)
    assert.equal(result.docs.status, earlierEdit ? 'partial' : 'failed')
    assert.equal(result.docs.failure.stage, 'format-size-focus')
    assert.equal(result.docs.failure.mutationPossible, false)
    assert.match(result.docs.failure.message, /"active":"iframe","hitAtClick":"div"/)
    assert.equal(result.docs.verifiedCount, earlierEdit ? 1 : 0)
    assert.equal(result.docs.results.at(-1).status, 'unattempted')
    assert.equal(result.docs.results.at(-1).phase, 'cell_background')
    const cells = selectDocsTable(fake.state.blocks).rows[0]
    assert.equal(cells[0].paragraphs[0].runs[0].bold, earlierEdit)
    assert.equal(cells[1].paragraphs[0].runs[0].fontSize, undefined)
    assert.equal(cells[1].background, 'none')
    assert.equal(fake.state.inserts, 0, 'focus refusal must precede all text input')
  }
})

test('Docs table Find plans distinguish duplicate cells and navigate to an empty target', () => {
  const blocks = [para('same'), table([['same', 'x'], ['same', '']])]
  const entries = docsParagraphEntries(blocks)
  const target = entries.find(entry => entry.tableIndex === 1 && entry.rowIndex === 1 && entry.columnIndex === 0)
  assert.deepEqual(docsTableFindPlan(entries, target), { text: 'same', occurrence: 3, matchCount: 3, entry: target })
  const navigation = docsTableNavigationPlan(blocks, selectDocsTable(blocks), 2, 2)
  assert.equal(navigation.text, 'x')
  assert.equal(navigation.occurrence, 1)
  assert.equal(navigation.steps, 2)
  const tiedBlocks = [table([['dup', ''], ['dup', '']])]
  const tied = docsTableNavigationPlan(tiedBlocks, selectDocsTable(tiedBlocks), 2, 2)
  assert.equal(tied.occurrence, 2)
  assert.equal(tied.steps, 1)
})

test('Docs table write planning rejects duplicates, merged cells, and multi-paragraph targets before mutation', () => {
  const simple = selectDocsTable([table([['a', 'b']])])
  assert.throws(() => planDocsTableWrite(simple, [{ row: 1, column: 1, value: 'x' }, { row: 1, column: 1, value: 'y' }]), error => error.code === 'DOCS_TABLE_DUPLICATE_TARGET')
  const merged = table([['a', 'b']])
  merged.rows[0][0].colspan = 2
  merged.rows[0].pop()
  assert.throws(() => planDocsTableWrite(selectDocsTable([merged]), [{ row: 1, column: 1, value: 'x' }]), error => error.code === 'DOCS_TABLE_MERGED_UNSUPPORTED')
  const multiple = selectDocsTable([table([['a']])])
  multiple.rows[0][0].paragraphs.push(para('second'))
  multiple.rows[0][0].text = 'a\nsecond'
  assert.throws(() => planDocsTableWrite(multiple, [{ row: 1, column: 1, value: 'x' }]), error => error.code === 'DOCS_TABLE_CELL_UNSUPPORTED')
})

test('Docs table formatting expands row targets and verifies only requested cell marks', () => {
  const baseline = [para('sentinel'), table([['H1', 'H2'], ['same', 'same']])]
  const selected = selectDocsTable(baseline)
  const { edits } = docsTableFormatEdits(baseline, selected, [{ row: 1, bold: true, highlight: '#ffff00' }])
  assert.deepEqual(edits.map(edit => [edit.text, edit.occurrence]), [['H1', 1], ['H2', 1]])
  const plans = planDocsFormatEdits(baseline, edits)
  const final = structuredClone(baseline)
  for (const target of final[1].rows[0]) {
    for (const run of target.paragraphs[0].runs) {
      run.bold = true
      run.highlight = '#ffff00'
    }
  }
  assert.equal(verifyDocsFormatEdits(baseline, final, plans, edits, edits.length).ok, true)
  final[1].rows[1][0].paragraphs[0].runs[0].bold = true
  assert.equal(verifyDocsFormatEdits(baseline, final, plans, edits, edits.length).failure.collateral, true)
})

test('Docs table structural verification preserves existing cells and detects collateral', () => {
  const baseline = [para('sentinel'), table([['a', 'b'], ['c', 'd']])]
  const inserted = structuredClone(baseline)
  inserted[1].rows.splice(1, 0, [cell(), cell()])
  assert.equal(verifyDocsTableStructure(baseline, inserted, 1, { action: 'insert_rows', row: 1, position: 'after', count: 1 }).ok, true)
  inserted[0].text = 'damaged'
  inserted[0].runs[0].text = 'damaged'
  assert.equal(verifyDocsTableStructure(baseline, inserted, 1, { action: 'insert_rows', row: 1, position: 'after', count: 1 }).code, 'DOCS_TABLE_COLLATERAL')
})

test('Docs table grid probe divides an expanded highlight back into unit cells', () => {
  const rect = (left, top, width, height) => ({ left, top, width, height })
  const picker = {
    isConnected: true,
    getBoundingClientRect: () => rect(485, 153, 206, 113),
    querySelector(selector) {
      if (selector === '.goog-dimension-picker-unhighlighted') return { getBoundingClientRect: () => rect(489.125, 157, 198, 90) }
      if (selector === '.goog-dimension-picker-highlighted') return { getBoundingClientRect: () => rect(489.125, 157, 72, 54) }
      if (selector === '.goog-dimension-picker-status') return { textContent: '‪4 x 3‬' }
      return null
    },
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  globalThis.document = { querySelectorAll: selector => selector === '.goog-dimension-picker' ? [picker] : [] }
  try {
    const state = docsPageProbe('tableCreateGrid', { rows: 3, columns: 4 })
    assert.deepEqual(state, {
      ok: true,
      open: true,
      rows: 3,
      columns: 4,
      maxRows: 5,
      maxColumns: 11,
      within: true,
      point: { x: 552, y: 202 },
    })
    const revived = new Function(`return (${docsPageProbe.toString()})`)()
    assert.deepEqual(revived('tableCreateGrid', { rows: 3, columns: 4 }), state)
  } finally {
    if (previous) Object.defineProperty(globalThis, 'document', previous)
    else delete globalThis.document
  }
})

test('Docs table executor creates through the native grid without touching the clipboard', async () => {
  const fake = fakeDocs()
  const values = [['A', 'B', 'C', 'D'], ['E', 'F', 'G', 'H'], ['I', 'J', 'K', 'L']]
  const result = await executeOperation('docs', { action: 'table', tableAction: 'create', rows: 3, columns: 4, values }, {}, fake.io)
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(result.docs.tableAction, 'create')
  assert.equal(result.docs.verifiedCount, 12)
  assert.equal(result.view, 'none')
  assert.equal(fake.state.restored, 0)
  assert.equal(fake.state.clipboardHtml, undefined)
  assert.deepEqual(result.tables[0].cells.map(row => row.map(item => item.value)), values)
  assert.equal(fake.state.blocks.filter(block => block.kind === 'table').length, 1)
  assert.equal(fake.state.blocks[0].kind, 'para')
  assert.equal(fake.state.blocks[1].kind, 'table')
})

test('Docs table creation retains clipboard paste for dimensions beyond the visible native grid', async () => {
  const fake = fakeDocs()
  const values = Array.from({ length: 6 }, (_, index) => [`row ${index + 1}`])
  const result = await docsTable({}, { action: 'create', rows: 6, columns: 1, values }, fake.io)
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(fake.state.restored, 1)
  assert.ok(fake.state.clipboardHtml)
  assert.deepEqual(result.tables[0].cells.map(row => row.map(item => item.value)), values)
})

test('Docs table write replaces duplicate and empty cells with per-cell export verification', async () => {
  const fake = fakeDocs([para('same'), table([['same', 'same', ''], ['a', 'b', 'c']])])
  const fetchExport = fake.io.fetchExport
  let exportCount = 0
  let staleBody
  fake.io.fetchExport = async () => {
    exportCount += 1
    if (exportCount === 2) return { body: staleBody }
    staleBody = exportHtml(fake.state.blocks)
    return fetchExport()
  }
  const result = await docsTable({}, { action: 'write', table: 1, edits: [
    { row: 1, column: 1, value: 'first' },
    { row: 1, column: 2, value: 'first' },
    { row: 1, column: 3, value: 'third' },
    { row: 2, column: 1, value: '' },
  ] }, fake.io)
  assert.equal(result.docs.status, 'completed')
  assert.equal(result.docs.appliedCount, 4)
  assert.deepEqual(result.tables[0].cells.map(row => row.map(item => item.value)), [['first', 'first', 'third'], ['', 'b', 'c']])
  assert.equal(fake.state.blocks[0].text, 'same')
  assert.equal(fake.state.inserts, 3)
})

test('Docs table write deletes the proven selection before inserting (insertText does not replace)', async () => {
  // Models real Docs: Input.insertText keeps the old text. Without the
  // Delete-before-insert step the cell would read 'KerfuffleBumbershoot' and
  // the export verification would fail; with it the exact value lands.
  const fake = fakeDocs([table([['Bumbershoot', 'keep'], ['x', 'y']])], { insertTextAppends: true })
  const result = await docsTable({}, { action: 'write', table: 1, edits: [{ row: 1, column: 1, value: 'Kerfuffle' }] }, fake.io)
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.deepEqual(selectDocsTable(fake.state.blocks).rows.map(row => row.map(item => item.text)), [['Kerfuffle', 'keep'], ['x', 'y']])
})

test('Docs table write validates all targets before input and fails closed on an unanchored empty table', async () => {
  const duplicate = fakeDocs([table([['a', 'b']])])
  await assert.rejects(docsTable({}, { action: 'write', table: 1, edits: [{ row: 1, column: 1, value: 'x' }, { row: 1, column: 1, value: 'y' }] }, duplicate.io), error => error.code === 'DOCS_TABLE_DUPLICATE_TARGET')
  assert.equal(duplicate.state.inserts, 0)
  const empty = fakeDocs([table([['', '']])])
  const result = await docsTable({}, { action: 'write', table: 1, edits: [{ row: 1, column: 2, value: 'x' }] }, empty.io)
  assert.equal(result.docs.status, 'failed')
  assert.equal(result.docs.failure.code, 'DOCS_TABLE_UNANCHORED')
  assert.equal(empty.state.inserts, 0)
})

test('Docs table formats a header row without changing data rows', async () => {
  const fake = fakeDocs([table([['H1', 'H2'], ['D1', 'D2']])])
  const result = await docsTable({}, { action: 'format', table: 1, edits: [{ row: 1, bold: true }] }, fake.io)
  assert.equal(result.docs.status, 'completed')
  assert.equal(result.docs.tableAction, 'format')
  const actual = selectDocsTable(fake.state.blocks)
  assert.ok(actual.rows[0].every(item => item.paragraphs[0].runs.every(run => run.bold)))
  assert.ok(actual.rows[1].every(item => item.paragraphs[0].runs.every(run => !run.bold)))
})

test('Docs table formatting uses exact baseline toggle evidence when the toolbar is unavailable', async () => {
  const initial = [table([['H1', 'H2'], ['D1', 'D2']])]
  const plans = planDocsFormatEdits(initial, [{ text: 'H1', bold: true }])
  assert.deepEqual(docsFormatToggleEvidence(initial, plans[0]), { bold: false, italic: false, underline: false })
  const fake = fakeDocs(initial, { toolbarUnavailable: true })
  const result = await docsTable({}, { action: 'format', table: 1, edits: [{ row: 1, bold: true }] }, fake.io)
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  const actual = selectDocsTable(fake.state.blocks)
  assert.ok(actual.rows[0].every(item => item.paragraphs[0].runs.every(run => run.bold)))
  assert.ok(actual.rows[1].every(item => item.paragraphs[0].runs.every(run => !run.bold)))
})

test('Docs table already-applied formatting reports baseline export evidence without mutating', async () => {
  const initial = [table([['H1', 'H2'], ['D1', 'D2']])]
  for (const target of initial[0].rows[0]) for (const run of target.paragraphs[0].runs) run.bold = true
  const fake = fakeDocs(initial, { toolbarUnavailable: true })
  const result = await docsTable({}, { action: 'format', table: 1, edits: [{ row: 1, bold: true }] }, fake.io)
  assert.equal(result.docs.status, 'already_applied', JSON.stringify(result.docs))
  assert.equal(result.docs.verifiedBy, 'baseline-export')
  assert.equal(result.docs.verifiedCount, 2)
  assert.equal(result.docs.alreadyAppliedCount, 2)
})

test('Docs table formatting waits for document focus before trusting the selected cell toolbar', async () => {
  const fake = fakeDocs([table([['H1', 'H2', 'H3'], ['D1', 'D2', 'D3']])])
  const runInTab = fake.io.runInTab
  let staleToolbar = false
  let focusProbes = 0
  fake.io.runInTab = async (tabId, func, [command, args]) => {
    if (command === 'setFind') staleToolbar = true
    if (command === 'documentContent') {
      staleToolbar = false
      focusProbes += 1
    }
    if (command === 'format' && staleToolbar && fake.state.findValue !== 'H1') return { ok: true, bold: true }
    return runInTab(tabId, func, [command, args])
  }
  const result = await docsTable({}, { action: 'format', table: 1, edits: [{ row: 1, bold: true }] }, fake.io)
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.ok(selectDocsTable(fake.state.blocks).rows[0].every(item => item.paragraphs[0].runs.every(run => run.bold)))
  assert.equal(focusProbes, 6)
})

test('Docs table applies exact cell backgrounds without changing text highlights or data cells', async () => {
  const fake = fakeDocs([table([['H1', 'H2', 'H3'], ['D1', 'D2', 'D3']])])
  const result = await docsTable({}, { action: 'format', table: 1, edits: [{ row: 1, cell_background: '#CCCCCC' }] }, fake.io)
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(result.docs.verifiedCount, 3)
  assert.equal(result.docs.appliedCount, 3)
  const actual = selectDocsTable(fake.state.blocks)
  assert.deepEqual(actual.rows.map(row => row.map(item => item.background)), [['#cccccc', '#cccccc', '#cccccc'], ['none', 'none', 'none']])
  assert.ok(actual.rows.flat().every(item => item.paragraphs.flatMap(paragraph => paragraph.runs).every(run => run.highlight === 'none')))
  assert.equal(result.tables[0].cells[0][0].background, '#cccccc')
  assert.equal(fake.state.clicks.filter(x => x === 16).length, 1)
  assert.equal(fake.state.exports, 2)
})

test('Docs table applies an exact visible background preset without opening the custom dialog', async () => {
  const fake = fakeDocs([table([['H1', 'H2', 'H3'], ['D1', 'D2', 'D3']])], { backgroundPresetOnly: true })
  const result = await docsTable({}, { action: 'format', table: 1, edits: [{ row: 1, cell_background: '#D9D9D9' }] }, fake.io)
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(result.docs.verifiedCount, 3)
  assert.deepEqual(selectDocsTable(fake.state.blocks).rows.map(row => row.map(item => item.background)), [['#d9d9d9', '#d9d9d9', '#d9d9d9'], ['none', 'none', 'none']])
  assert.equal(fake.state.clicks.filter(x => x === 63).length, 1)
  assert.equal(fake.state.clicks.includes(12), false)
  assert.equal(fake.state.clicks.includes(16), false)
  assert.equal(fake.state.exports, 2)
})

test('Docs table waits for the reflowing palette to settle before clicking the exact preset', async () => {
  // The side-sheet grid moves as it opens; the exact swatch point is unstable
  // for the first probes. The flow must click only the settled point (x=63),
  // never a moving one, and still apply the exact colour to every target cell.
  const fake = fakeDocs([table([['H1', 'H2'], ['D1', 'D2']])], { backgroundPresetOnly: true, paletteReflowProbes: 3 })
  const result = await docsTable({}, { action: 'format', table: 1, edits: [{ row: 1, cell_background: '#D9D9D9' }] }, fake.io)
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.deepEqual(selectDocsTable(fake.state.blocks).rows.map(row => row.map(item => item.background)), [['#d9d9d9', '#d9d9d9'], ['none', 'none']])
  assert.equal(fake.state.clicks.filter(x => x === 63).length, 1)
  assert.equal(fake.state.clicks.some(x => x >= 100), false)
  assert.equal(fake.state.exports, 2)
})

test('Docs table batches whole-table backgrounds once per row', async () => {
  const fake = fakeDocs([table([['A1', 'A2', 'A3'], ['B1', 'B2', 'B3'], ['C1', 'C2', 'C3']])], { backgroundPresetOnly: true })
  const result = await docsTable({}, { action: 'format', table: 1, edits: [{ cell_background: '#D9D9D9' }] }, fake.io)
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(result.docs.verifiedCount, 9)
  assert.equal(result.docs.appliedCount, 9)
  assert.equal(fake.state.clicks.filter(x => x === 63).length, 3)
  assert.equal(fake.state.exports, 2)
  assert.ok(selectDocsTable(fake.state.blocks).rows.every(row => row.every(item => item.background === '#d9d9d9')))
})

test('Docs table overlapping background regions fail during planning with a scoped correction', async () => {
  const fake = fakeDocs([table([['H1', 'H2'], ['D1', 'D2']])], { backgroundPresetOnly: true })
  await assert.rejects(docsTable({}, { action: 'format', table: 1, edits: [{ cell_background: '#d9d9d9' }, { cell_background: '#d9d9d9' }] }, fake.io), error => {
    assert.equal(error.code, 'DOCS_TABLE_DUPLICATE_TARGET')
    assert.match(error.message, /use one edit per region/)
    assert.match(error.message, /planning failed before any background mutation/)
    assert.equal(error.mutationPossible, false)
    assert.match(error.message, /no document mutation was sent/)
    assert.doesNotMatch(error.message, /may be partial/)
    return true
  })
  assert.equal(fake.state.exports, 1)
  assert.equal(fake.state.clicks.includes(63), false)
  assert.ok(selectDocsTable(fake.state.blocks).rows.every(row => row.every(item => item.background === 'none')))
})

test('Docs table fails closed when the palette never settles on a stable point', async () => {
  const fake = fakeDocs([table([['H1', 'H2'], ['D1', 'D2']])], { backgroundPresetOnly: true, paletteNeverStable: true })
  const result = await docsTable({}, { action: 'format', table: 1, edits: [{ row: 1, column: 1, cell_background: '#D9D9D9' }] }, fake.io)
  assert.equal(result.docs.status, 'failed')
  assert.equal(result.docs.failure.code, 'DOCS_WAIT_TIMEOUT')
  assert.equal(fake.state.clicks.some(x => x >= 100), false)
  assert.equal(fake.state.clicks.includes(63), false)
  assert.deepEqual(selectDocsTable(fake.state.blocks).rows.map(row => row.map(item => item.background)), [['none', 'none'], ['none', 'none']])
})

test('Docs table rejects an unavailable background instead of substituting a preset', async () => {
  const fake = fakeDocs([table([['H1', 'H2'], ['D1', 'D2']])], { backgroundPresetOnly: true })
  const result = await docsTable({}, { action: 'format', table: 1, edits: [{ row: 1, column: 1, cell_background: '#D9E2F3' }] }, fake.io)
  assert.equal(result.docs.status, 'failed')
  assert.equal(result.docs.failure.code, 'DOCS_TABLE_COLOR_UNAVAILABLE')
  assert.equal(result.docs.failure.mutationPossible, false)
  assert.equal(fake.state.clicks.includes(63), false)
  assert.equal(fake.state.clicks.includes(12), false)
  assert.deepEqual(selectDocsTable(fake.state.blocks).rows.map(row => row.map(item => item.background)), [['none', 'none'], ['none', 'none']])
})

test('Docs table cell-background verification detects wrong values and collateral cells', () => {
  const baseline = [table([['a', 'b'], ['c', 'd']])]
  const final = structuredClone(baseline)
  final[0].rows[0][0].background = '#cccccc'
  assert.equal(verifyDocsTableCellBackground(baseline, final, 1, { row: 1, column: 1, value: '#cccccc' }).ok, true)
  assert.equal(verifyDocsTableCellBackground(baseline, final, 1, { row: 1, column: 1, value: '#ffff00' }).code, 'DOCS_TABLE_VERIFY_FAILED')
  const edits = [{ row: 1, column: 1, value: '#cccccc' }, { row: 1, column: 2, value: '#cccccc' }]
  assert.equal(verifyDocsTableCellBackgroundBatch(baseline, final, 1, edits).code, 'DOCS_TABLE_VERIFY_FAILED')
  final[0].rows[0][1].background = '#cccccc'
  assert.equal(verifyDocsTableCellBackgroundBatch(baseline, final, 1, edits).ok, true)
  final[0].rows[1][1].background = '#ff0000'
  assert.equal(verifyDocsTableCellBackground(baseline, final, 1, { row: 1, column: 1, value: '#cccccc' }).code, 'DOCS_TABLE_COLLATERAL')
  assert.equal(verifyDocsTableCellBackgroundBatch(baseline, final, 1, edits).code, 'DOCS_TABLE_COLLATERAL')
})

test('Docs table inserts and deletes rows and columns through exact native commands', async () => {
  const fake = fakeDocs([table([['a', 'b'], ['c', 'd']])])
  const insertedRows = await docsTable({}, { action: 'insert_rows', table: 1, count: 2 }, fake.io)
  assert.equal(insertedRows.docs.status, 'completed')
  assert.equal(insertedRows.tables[0].rows, 4)
  const insertedColumns = await docsTable({}, { action: 'insert_columns', table: 1, column: 1, position: 'before' }, fake.io)
  assert.equal(insertedColumns.docs.status, 'completed')
  assert.equal(insertedColumns.tables[0].columns, 3)
  const populated = await docsTable({}, { action: 'write', table: 1, edits: [
    { row: 1, column: 1, value: 'u' }, { row: 2, column: 1, value: 'v' },
    { row: 3, column: 1, value: 'e' }, { row: 3, column: 2, value: 'f' }, { row: 3, column: 3, value: 'g' },
    { row: 4, column: 1, value: 'h' }, { row: 4, column: 2, value: 'i' }, { row: 4, column: 3, value: 'j' },
  ] }, fake.io)
  assert.equal(populated.docs.status, 'completed', JSON.stringify(populated.docs))
  const deletedRows = await docsTable({}, { action: 'delete_rows', table: 1, rows: [3, 4] }, fake.io)
  assert.equal(deletedRows.docs.status, 'completed', JSON.stringify(deletedRows.docs))
  assert.equal(deletedRows.tables[0].rows, 2)
  const deletedColumns = await docsTable({}, { action: 'delete_columns', table: 1, columns: [1] }, fake.io)
  assert.equal(deletedColumns.docs.status, 'completed')
  assert.deepEqual(deletedColumns.tables[0].cells.map(row => row.map(item => item.value)), [['a', 'b'], ['c', 'd']])
  assert.ok(fake.state.clicks.every(x => x === 50))
})

test('Docs table merges and unmerges an exact last-row pair with collateral verification', async () => {
  const fake = fakeDocs([table([
    ['Name', 'Value', 'Notes'],
    ['Alpha', '12', 'First sample'],
    ['Beta', '34', 'Second sample'],
    ['Total', '46', ''],
  ])])
  const merged = await docsTable({}, { action: 'merge', table: 1, row: 4, column: 2 }, fake.io)
  assert.equal(merged.docs.status, 'completed', JSON.stringify(merged.docs))
  const mergedTable = selectDocsTable(fake.state.blocks)
  assert.equal(mergedTable.rows[3].length, 2)
  assert.equal(mergedTable.rows[3][1].colspan, 2)
  assert.equal(mergedTable.rows[3][1].text, '46')
  assert.deepEqual(mergedTable.rows[0].map(item => item.text), ['Name', 'Value', 'Notes'])

  const unmerged = await docsTable({}, { action: 'unmerge', table: 1, row: 4, column: 2 }, fake.io)
  assert.equal(unmerged.docs.status, 'completed', JSON.stringify(unmerged.docs))
  const restored = selectDocsTable(fake.state.blocks)
  assert.deepEqual(restored.rows[3].map(item => item.text), ['Total', '46', ''])
  assert.ok(restored.rows[3].every(item => item.colspan === 1 && item.rowspan === 1))
})

test('Docs table merge falls back to exact native menus when menu search does not open', async () => {
  const fake = fakeDocs([table([['A', 'B'], ['C', 'D']])], { menuSearch: false })
  const result = await docsTable({}, { action: 'merge', table: 1, row: 1, column: 1 }, fake.io)
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  const actual = selectDocsTable(fake.state.blocks)
  assert.equal(actual.rows[0].length, 1)
  assert.equal(actual.rows[0][0].colspan, 2)
  assert.ok(fake.state.clicks.includes(70))
  assert.equal(fake.state.clicks.includes(71), false)
  assert.ok(fake.state.hovers.includes(71))
  assert.deepEqual(actual.rows[1].map(item => item.text), ['C', 'D'])
})

test('Docs table unmerge refuses unsupported merged shapes before any table command', async () => {
  const vertical = table([['A', 'V', 'B'], ['C', 'D']])
  vertical.rows[0][1].rowspan = 2
  const wide = table([['A', 'H', 'B']])
  wide.rows[0][1].colspan = 3
  const ragged = table([['A', 'B'], ['C']])
  const twoMerges = table([['A', 'H1', 'H2'], ['B', 'C', 'D', 'E', 'F']])
  twoMerges.rows[0][1].colspan = 2
  twoMerges.rows[0][2].colspan = 2
  for (const [blocks_, row, column] of [
    [vertical, 1, 2],
    [wide, 1, 2],
    [ragged, 1, 1],
    [twoMerges, 1, 3],
  ]) {
    const fake = fakeDocs([blocks_])
    const before = JSON.stringify(fake.state.blocks)
    await assert.rejects(
      docsTable({}, { action: 'unmerge', table: 1, row, column }, fake.io),
      error => error.code === 'DOCS_TABLE_MERGED_UNSUPPORTED' && /no table command was sent/u.test(error.message),
    )
    assert.equal(fake.state.clicks.length, 0)
    assert.equal(fake.state.inserts, 0)
    assert.equal(JSON.stringify(fake.state.blocks), before)
  }
})

test('Docs table unmerge refuses a row/column that does not address the only merge', async () => {
  const blocks_ = table([['A', 'M'], ['D', 'E', 'F']])
  blocks_.rows[0][1].colspan = 2
  for (const [row, column] of [[1, 1], [1, 3], [2, 1]]) {
    const fake = fakeDocs([blocks_])
    await assert.rejects(docsTable({}, { action: 'unmerge', table: 1, row, column }, fake.io), error => error.code === 'DOCS_TABLE_TARGET_NOT_FOUND')
    assert.equal(fake.state.clicks.length, 0)
  }
})

test('Docs table unmerges a supported middle-of-row two-cell merge with exact row verification', async () => {
  const fake = fakeDocs([table([['X', 'A', 'B', 'Y']])])
  const merged = await docsTable({}, { action: 'merge', table: 1, row: 1, column: 2 }, fake.io)
  assert.equal(merged.docs.status, 'completed', JSON.stringify(merged.docs))
  const mergedRow = selectDocsTable(fake.state.blocks).rows[0]
  assert.deepEqual(mergedRow.map(item => [item.text, item.colspan]), [['X', 1], ['A\nB', 2], ['Y', 1]])
  const unmerged = await docsTable({}, { action: 'unmerge', table: 1, row: 1, column: 2 }, fake.io)
  assert.equal(unmerged.docs.status, 'completed', JSON.stringify(unmerged.docs))
  const restoredRow = selectDocsTable(fake.state.blocks).rows[0]
  assert.deepEqual(restoredRow.map(item => [item.text, item.colspan, item.rowspan]), [
    ['X', 1, 1], ['A\nB', 1, 1], ['', 1, 1], ['Y', 1, 1],
  ])
})

test('Docs table merge requires the two-cell selection extension', async () => {
  const fake = fakeDocs([table([['A', 'B'], ['C', 'D']])], { shiftExtend: false })
  const result = await docsTable({}, { action: 'merge', table: 1, row: 1, column: 1 }, fake.io)
  assert.equal(result.docs.status, 'failed')
  assert.equal(result.docs.failure.code, 'DOCS_WAIT_TIMEOUT')
  assert.equal(fake.state.clicks.length, 0)
  assert.deepEqual(selectDocsTable(fake.state.blocks).rows.map(row => row.map(item => item.text)), [['A', 'B'], ['C', 'D']])
})

test('Docs table merge collapses the cell selection before extending across cells', async () => {
  // Real Docs Shift+Right traverses characters on a text selection; only a
  // collapsed selection extends by cells. Without the collapse step the span
  // never reaches two cells and "Merge cells" stays disabled (DOCS_WAIT_TIMEOUT).
  const fake = fakeDocs([table([['A', 'B'], ['C', 'D']])], { mergeNeedsCollapse: true })
  const result = await docsTable({}, { action: 'merge', table: 1, row: 1, column: 1 }, fake.io)
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  const rows = selectDocsTable(fake.state.blocks).rows
  assert.equal(rows[0][0].colspan, 2)
  assert.equal(rows[0][0].text, 'A\nB')
})

test('Docs table merge refuses an empty left target before any native command', async () => {
  const fake = fakeDocs([table([['', 'B']])])
  const result = await docsTable({}, { action: 'merge', table: 1, row: 1, column: 1 }, fake.io)
  assert.equal(result.docs.status, 'failed')
  assert.equal(result.docs.failure.code, 'DOCS_TABLE_UNMAPPABLE')
  assert.equal(fake.state.clicks.length, 0)
  assert.equal(fake.state.inserts, 0)
})

test('Docs table unmerge verification rejects vertical and multi-merge baselines even without the precheck', () => {
  const run = { bold: false, italic: false, underline: false, strike: false, color: '#000000', highlight: 'none' }
  const textCell = (text, rowspan = 1, colspan = 1) => ({
    text,
    paragraphs: text
      ? [{ kind: 'para', style: 'P', text, marked: text, runs: [{ text, ...run }] }]
      : [{ kind: 'para', style: 'P', text: '', marked: '', runs: [] }],
    rowspan,
    colspan,
  })
  const verticalBaseline = [{ kind: 'table', index: 1, rows: [[textCell('A'), textCell('V', 2), textCell('B')], [textCell('C'), textCell('D')]] }]
  const verticalFinal = [{ kind: 'table', index: 1, rows: [[textCell('A'), textCell('V'), textCell('B')], [textCell('C'), textCell(''), textCell('D')]] }]
  assert.equal(verifyDocsTableUnmerge(verticalBaseline, verticalFinal, 1, { row: 1, column: 2 }).ok, false)
  assert.equal(verifyDocsTableUnmerge(verticalBaseline, verticalFinal, 1, { row: 1, column: 2 }).code, 'DOCS_TABLE_MERGED_UNSUPPORTED')
  const multiBaseline = [{
    kind: 'table',
    index: 1,
    rows: [[textCell('A'), textCell('H1', 1, 2), textCell('H2', 1, 2)], [textCell('B'), textCell('C'), textCell('D'), textCell('E'), textCell('F')]],
  }]
  const multiFinal = [{
    kind: 'table',
    index: 1,
    rows: [[textCell('A'), textCell('H1', 1, 2), textCell('H2'), textCell('')], [textCell('B'), textCell('C'), textCell('D'), textCell('E'), textCell('F')]],
  }]
  const result = verifyDocsTableUnmerge(multiBaseline, multiFinal, 1, { row: 1, column: 3 })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'DOCS_TABLE_MERGED_UNSUPPORTED')
})

test('Docs table unmerge verification rejects a wrong second cell and damaged neighbors', () => {
  const run = { bold: false, italic: false, underline: false, strike: false, color: '#000000', highlight: 'none' }
  const textCell = (text, colspan = 1) => ({
    text,
    paragraphs: text
      ? [{ kind: 'para', style: 'P', text, marked: text, runs: [{ text, ...run }] }]
      : [{ kind: 'para', style: 'P', text: '', marked: '', runs: [] }],
    rowspan: 1,
    colspan,
  })
  const baseline = [{ kind: 'para', style: 'P', text: 'sentinel', marked: 'sentinel', runs: [{ text: 'sentinel', ...run }] }, { kind: 'table', index: 1, rows: [[textCell('X'), textCell('M', 2), textCell('Y')]] }]
  const request = docsTableStructureRequest(selectDocsTable(baseline, 1), { action: 'unmerge', row: 1, column: 2 })
  const correct = [{ ...structuredClone(baseline[0]) }, { kind: 'table', index: 1, rows: [[textCell('X'), textCell('M'), textCell(''), textCell('Y')]] }]
  assert.equal(verifyDocsTableUnmerge(baseline, correct, 1, request).ok, true)
  const wrongSecond = [{ ...structuredClone(baseline[0]) }, { kind: 'table', index: 1, rows: [[textCell('X'), textCell('M'), textCell('0'), textCell('Y')]] }]
  assert.equal(verifyDocsTableUnmerge(baseline, wrongSecond, 1, request).code, 'DOCS_TABLE_VERIFY_FAILED')
  const damagedNeighbor = [{ ...structuredClone(baseline[0]) }, { kind: 'table', index: 1, rows: [[textCell('X'), textCell('M'), textCell(''), textCell('Z')]] }]
  assert.equal(verifyDocsTableUnmerge(baseline, damagedNeighbor, 1, request).code, 'DOCS_TABLE_COLLATERAL')
})

test('Docs table delete removes only the selected table', async () => {
  const fake = fakeDocs([para('before'), table([['a']]), para('after')])
  const result = await docsTable({}, { action: 'delete_table', table: 1 }, fake.io)
  assert.equal(result.docs.status, 'completed')
  assert.equal(fake.state.blocks.some(block => block.kind === 'table'), false)
  assert.deepEqual(fake.state.blocks.map(block => block.text), ['before', 'after'])
})

test('Docs table HTML generator escapes cell content and preserves the requested shape', () => {
  const content = docsTableCreateHtml({ rows: 1, columns: 2, values: [['<a>&"', 'plain']] })
  assert.match(content.html, /&lt;a&gt;&amp;&quot;/)
  assert.doesNotMatch(content.html, /<p>/u)
  assert.match(content.html, /<p style="margin:0;padding:0">/u)
  const parsed = parseDocStructure(`<html><body>${content.html}</body></html>`)
  assert.deepEqual(parsed[0].rows[0].map(item => item.text), ['<a>&"', 'plain'])
})

test('Docs table cell-background never collapses an already-expanded Color section while waiting for the button', async () => {
  const fake = fakeDocs([para('sentinel'), table([['A', 'B'], ['C', 'D']])], { backgroundPresetOnly: true })
  const runInTab = fake.io.runInTab
  let panelProbes = 0
  let colorClicks = 0
  const trustedClick = fake.io.trustedClick
  fake.io.trustedClick = async (tabId, x, y) => {
    if (x === 61) colorClicks += 1
    return trustedClick(tabId, x, y)
  }
  fake.io.runInTab = async (tabId, func, payload) => {
    if (payload[0] === 'tableCellBackground' && fake.state.cellPanelOpen) {
      panelProbes += 1
      return {
        ok: true,
        open: true,
        cellPoint: { x: 60, y: 20 },
        colorPoint: { x: 61, y: 20 },
        colorExpanded: true,
        backgroundPoint: panelProbes >= 2 ? { x: 62, y: 20 } : undefined,
        closePoint: { x: 17, y: 20 },
      }
    }
    return runInTab(tabId, func, payload)
  }
  const result = await docsTable({}, { action: 'format', table: 1, edits: [{ row: 1, column: 1, cell_background: '#d9d9d9' }] }, fake.io)
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(colorClicks, 0, 'already-expanded Color button must not be clicked')
  assert.equal(fake.state.blocks[1].rows[0][0].background, '#d9d9d9')
})

test('docsTableCreateVerification ignores CSS-class compaction on inherited H1 prefix while catching real collateral', () => {
  const baselineHtml = `<html><head><style>
    h1{color:#000000;font-weight:700;font-size:24pt;font-family:"Arial"}
    .c3{color:#000000;font-weight:700}
    .c24{font-size:24pt;font-family:"Arial"}
  </style></head><body><h1 id="h.two"><span class="c24 c3">Section Two</span></h1></body></html>`
  const afterHtml = `<html><head><style>
    h1{color:#000000;font-weight:700;font-size:24pt;font-family:"Arial"}
    p{color:#000000;font-size:11pt;font-family:"Arial"}
  </style></head><body><h1 id="h.two"><span>Section Two</span></h1><p><span></span></p><table><tr><td><p><span>Name</span></p></td><td><p><span>Value</span></p></td></tr></table></body></html>`

  const prefix = parseDocStructure(baselineHtml)
  const actual = parseDocStructure(afterHtml)
  const verified = docsTableCreateVerification(
    prefix,
    0,
    actual,
    { rows: 1, columns: 2, values: [['Name', 'Value']] },
    parseInheritedTextMarks(baselineHtml),
    parseInheritedTextMarks(afterHtml),
  )
  assert.equal(verified.ok, true, JSON.stringify(verified))

  const damagedHtml = afterHtml.replace('Section Two', 'Section Changed')
  const damaged = docsTableCreateVerification(
    prefix,
    0,
    parseDocStructure(damagedHtml),
    { rows: 1, columns: 2, values: [['Name', 'Value']] },
    parseInheritedTextMarks(baselineHtml),
    parseInheritedTextMarks(damagedHtml),
  )
  assert.equal(damaged.ok, false)
  assert.equal(damaged.code, 'DOCS_TABLE_COLLATERAL')
  assert.match(damaged.message, /block 1 .*text changed/)

  const unboldedHtml = afterHtml.replace('font-weight:700', 'font-weight:400')
  assert.match(
    docsPrefixDifference(prefix, parseDocStructure(unboldedHtml), parseInheritedTextMarks(baselineHtml), parseInheritedTextMarks(unboldedHtml)) ?? '',
    /block 1 .*formatting changed/,
  )
})

test('Docs table create supports two-step host OS-clipboard HTML handoff for tables larger than the native grid', async () => {
  const fake = fakeDocs([para('Sentinel')], { gridMaxRows: 5, gridMaxColumns: 5 })
  const values = Array.from({ length: 6 }, (_, r) => Array.from({ length: 5 }, (_, c) => `r${r + 1}c${c + 1}`))
  let preserveCalls = 0
  fake.io.preserveClipboard = async () => {
    preserveCalls += 1
    throw new Error('Document is not focused')
  }
  // Step 1: osStage:true returns the table HTML without calling side-panel clipboard or mutating Docs.
  const stageReq = await docsTable({}, { action: 'create', rows: 6, columns: 5, values, osStage: true }, fake.io)
  assert.equal(stageReq.osTableStageNeeded, true)
  assert.match(stageReq.tableHtml, /<table\b/i)
  assert.match(stageReq.tableHtml, /r6c5/)
  assert.equal(preserveCalls, 0)
  assert.equal(fake.state.blocks.length, 1, 'step 1 must not mutate the document')

  // Step 2: host stages HTML onto OS clipboard, then sends osStaged:true; executor sends one trusted Ctrl+V and verifies.
  fake.state.clipboardHtml = { html: stageReq.tableHtml, text: stageReq.tableText }
  const created = await docsTable({}, { action: 'create', rows: 6, columns: 5, values, osStaged: true }, fake.io)
  assert.equal(created.docs.status, 'completed', JSON.stringify(created.docs))
  assert.equal(created.docs.verifiedCount, 30)
  assert.equal(created.docs.osClipboard, true)
  assert.equal(preserveCalls, 0, 'osStaged bypasses unfocused side-panel navigator.clipboard')
})

test('Docs table menu command falls back to Format > Table when Alt+/ search opens without matching item', async () => {
  const fake = fakeDocs([table([['A', 'B'], ['C', 'D']])])
  const origRun = fake.io.runInTab
  fake.io.runInTab = async (tabId, func, payload) => {
    // Simulate Alt+/ opening cleanly, but menu search never surfacing the exact menuitem
    // (as observed on turn-mwomauwf-4482 #7); native Format > Table submenu still has it.
    if (payload[0] === 'tableMenuItem' && fake.state.menuOpen && !fake.state.tableMenuOpen) {
      return { ok: true, present: false }
    }
    return origRun(tabId, func, payload)
  }
  const result = await docsTable({}, { action: 'merge', table: 1, row: 1, column: 1 }, fake.io)
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.ok(fake.state.clicks.includes(70), 'fell back to native Format menu')
  assert.ok(fake.state.hovers.includes(71), 'hovered native Table submenu')
})

test('Docs table anchor selectors prefer unique fewest-occurrence cells', () => {
  const blocks = [para('Dup'), table([['Dup', 'UniqueAnchorLabel'], ['Dup', 'mid']])]
  const tbl = selectDocsTable(blocks)
  const regionAnchor = docsTableAnchor(blocks, tbl, 'row', 1)
  assert.equal(regionAnchor.text, 'UniqueAnchorLabel')
  assert.equal(regionAnchor.occurrence, 1)
  assert.equal(regionAnchor.matchCount, 1)
  const best = docsTableBestAnchor(blocks, tbl)
  assert.equal(best.text, 'UniqueAnchorLabel')
  assert.equal(best.row, 1)
  assert.equal(best.column, 2)
  assert.equal(best.index, 1)
})

test('Docs table cell backgrounds shade empty cells via Tab and fail closed on wholly empty tables', async () => {
  const halfEmpty = fakeDocs([table([['Anchor', ''], ['B1', '']])])
  const okRes = await docsTable({}, { action: 'format', table: 1, edits: [{ column: 2, cell_background: '#D9D9D9' }] }, halfEmpty.io)
  assert.equal(okRes.docs.status, 'completed', JSON.stringify(okRes.docs))
  assert.equal(halfEmpty.state.exports, 2)
  assert.equal(halfEmpty.state.clicks.filter(x => x === 50).length, 1, 'opens Table options only once')
  assert.deepEqual(selectDocsTable(halfEmpty.state.blocks).rows.map(row => row.map(item => item.background)), [
    ['none', '#d9d9d9'],
    ['none', '#d9d9d9'],
  ])

  const allEmpty = fakeDocs([table([['', ''], ['', '']])])
  await assert.rejects(
    docsTable({}, { action: 'format', table: 1, edits: [{ row: 1, cell_background: '#D9D9D9' }] }, allEmpty.io),
    error => error.code === 'DOCS_TABLE_UNANCHORED',
  )
  assert.equal(allEmpty.state.clicks.length, 0)
})

test('Docs table cell background keeps panel open across groups and closes it in finally on failure', async () => {
  const fake = fakeDocs([table([['A1', 'A2'], ['B1', 'B2'], ['C1', 'C2']])])
  const origClick = fake.io.trustedClick
  let dialogCommits = 0
  fake.io.trustedClick = async (tabId, x, y) => {
    if (x === 16) {
      dialogCommits += 1
      if (dialogCommits === 2) throw new Error('simulated click failure on row 2')
    }
    return origClick(tabId, x, y)
  }
  const res = await docsTable({}, { action: 'format', table: 1, edits: [{ column: 1, cell_background: '#B4C6E7' }] }, fake.io)
  assert.equal(res.docs.status, 'partial', JSON.stringify(res.docs))
  assert.equal(res.docs.verifiedCount, 1)
  assert.equal(res.docs.failure.mutationPossible, true)
  assert.equal(fake.state.cellPanelOpen, false, 'side sheet closed in finally after error')
  assert.equal(fake.state.exports, 2, '1 baseline + 1 final partial batch verify')
})

test('Docs table format uses Tab stepping after one anchor and falls back cleanly when Tab does not select text', async () => {
  const tabStepped = fakeDocs([table([['H1', 'H2', 'H3'], ['D1', 'D2', 'D3']])])
  let findOpens = 0
  const origKey = tabStepped.io.dispatchTrustedKey
  tabStepped.io.dispatchTrustedKey = async (tabId, spec, mask) => {
    if (spec.key.toLowerCase() === 'f' && mask === 2) findOpens += 1
    return origKey(tabId, spec, mask)
  }
  const fastRes = await docsTable({}, { action: 'format', table: 1, edits: [{ row: 1, bold: true }] }, tabStepped.io)
  assert.equal(fastRes.docs.status, 'completed')
  assert.equal(tabStepped.state.exports, 2, 'single baseline export shared with docsFormatManyFlow + single verify')
  assert.equal(findOpens, 1, 'Find opened only once to anchor Tab stepping')

  const fallback = fakeDocs([table([['H1', 'H2'], ['D1', 'D2']])], { tabSelectsCell: false })
  let fallbackFindOpens = 0
  const origFallbackKey = fallback.io.dispatchTrustedKey
  fallback.io.dispatchTrustedKey = async (tabId, spec, mask) => {
    if (spec.key.toLowerCase() === 'f' && mask === 2) fallbackFindOpens += 1
    return origFallbackKey(tabId, spec, mask)
  }
  const fbRes = await docsTable({}, { action: 'format', table: 1, edits: [{ row: 1, bold: true }] }, fallback.io)
  assert.equal(fbRes.docs.status, 'completed', JSON.stringify(fbRes.docs))
  assert.ok(fallbackFindOpens >= 2, 'fell back to Find when Tab selection could not be proven')
  assert.ok(selectDocsTable(fallback.state.blocks).rows[0].every(item => item.paragraphs[0].runs.every(run => run.bold)))
})

test('Docs table multi-edit write and multi-op structure each run one final batch export verification', async () => {
  const writer = fakeDocs([table([['A', ''], ['C', '']])])
  const writeRes = await docsTable({}, {
    action: 'write', table: 1,
    edits: [
      { row: 1, column: 2, value: 'B' },
      { row: 2, column: 2, value: 'D' },
      { row: 1, column: 1, value: 'A2' },
    ],
  }, writer.io)
  assert.equal(writeRes.docs.status, 'completed', JSON.stringify(writeRes.docs))
  assert.equal(writeRes.docs.verifiedCount, 3)
  assert.equal(writer.state.exports, 2, '1 baseline + 1 final batch export')
  assert.deepEqual(selectDocsTable(writer.state.blocks).rows.map(row => row.map(c => c.text)), [['A2', 'B'], ['C', 'D']])

  const struct = fakeDocs([table([['r1c1', 'r1c2'], ['r2c1', 'r2c2'], ['r3c1', 'r3c2']])])
  const insRes = await docsTable({}, { action: 'insert_rows', table: 1, row: 2, position: 'before', count: 2 }, struct.io)
  assert.equal(insRes.docs.status, 'completed', JSON.stringify(insRes.docs))
  assert.equal(insRes.docs.completedCount, 2)
  assert.equal(struct.state.exports, 2, '1 baseline + 1 final structure export')
  assert.equal(selectDocsTable(struct.state.blocks).rows.length, 5)
})

test('Docs table create supports one-shot merges and layered styles and verifies them cleanly', () => {
  const parsed = parseDocsTableArgs({
    action: 'create',
    rows: 3,
    columns: 3,
    values: [
      ['Merged Title', '', ''],
      ['Metric', 'Q1', 'Q2'],
      ['Revenue', '10', '20'],
    ],
    merges: [{ row: 1, column: 1, colspan: 3 }],
    styles: [
      { row: 1, cell_background: '#3F3F3F', bold: true, color: '#FFFFFF', font: 'Times New Roman', font_size: 13 },
      { column: 1, rows: [2, 3], bold: true, cell_background: '#F2F2F2' },
      { rows: [2], columns: [2, 3], italic: true },
    ],
  })
  const spec = resolveDocsTableCreateSpec(parsed)
  assert.equal(spec.cellCount, 7)
  assert.equal(spec.rows[0].length, 1)
  assert.equal(spec.rows[0][0].colspan, 3)
  const content = docsTableCreateHtml(parsed)
  assert.match(content.html, /colspan="3"/)
  assert.match(content.html, /background-color:#3f3f3f/)
  assert.match(content.html, /font-family:&#39;Times New Roman&#39;|font-family:'Times New Roman'/)
  assert.match(content.html, /font-size:13pt/)
  assert.equal(content.text, 'Merged Title\nMetric\tQ1\tQ2\nRevenue\t10\t20')

  assert.throws(() => parseDocsTableArgs({
    action: 'create', rows: 2, columns: 2, values: [['A', 'NonEmpty'], ['B', 'C']], merges: [{ row: 1, column: 1, colspan: 2 }],
  }), error => error.code === 'DOCS_TABLE_BAD_VALUES'
    && /covers non-empty cell values\[0\]\[1\]; put merged text in the top-left cell values\[0\]\[0\] and leave covered cells ""/.test(error.message))

  assert.throws(() => parseDocsTableArgs({
    action: 'create',
    rows: 3,
    columns: 4,
    values: [['Name', 'Value', 'Notes', 'Status'], ['Alpha', '10', 'First', 'Open'], ['Beta', '20', '', 'Closed']],
    merges: [{ row: 3, column: 3, colspan: 2 }],
  }), error => error.code === 'DOCS_TABLE_BAD_VALUES'
    && /covers non-empty cell values\[2\]\[3\]; put merged text in the top-left cell values\[2\]\[2\] and leave covered cells ""/.test(error.message))

  const baseHtml = '<html><body><p>Intro</p></body></html>'
  const prefix = parseDocStructure(baseHtml)
  const baseInherited = parseInheritedTextMarks(baseHtml)
  const built = parseDocStructure(`<html><body><p>Intro</p>${content.html}<p></p></body></html>`)
  const inherited = parseInheritedTextMarks(`<html><body><p>Intro</p>${content.html}<p></p></body></html>`)
  const ok = docsTableCreateVerification(prefix, 0, built, parsed, baseInherited, inherited)
  assert.equal(ok.ok, true, JSON.stringify(ok))

  const wrongBg = structuredClone(built)
  wrongBg[1].rows[0][0].background = '#cccccc'
  assert.equal(docsTableCreateVerification(prefix, 0, wrongBg, parsed, baseInherited, inherited).code, 'DOCS_TABLE_VERIFY_FAILED')

  const wrongSpan = structuredClone(built)
  wrongSpan[1].rows[0][0].colspan = 1
  assert.equal(docsTableCreateVerification(prefix, 0, wrongSpan, parsed, baseInherited, inherited).code, 'DOCS_TABLE_VERIFY_FAILED')
})

test('Docs table create uses one native grid open for plain small tables and skips grid for styled osStage creates', async () => {
  const plain = fakeDocs([para('Header')])
  let insertClicks = 0
  const origClick = plain.io.trustedClick
  plain.io.trustedClick = async (tabId, x, y) => {
    if (x === 80) insertClicks += 1
    return origClick(tabId, x, y)
  }
  const plainRes = await docsTable({}, { action: 'create', rows: 2, columns: 2, values: [['a', 'b'], ['c', 'd']] }, plain.io)
  assert.equal(plainRes.docs.status, 'completed')
  assert.equal(insertClicks, 1, 'plain native create opens Insert -> Table -> grid only once')

  const styled = fakeDocs([para('Sentinel')])
  let styledClicks = 0
  styled.io.trustedClick = async () => { styledClicks += 1 }
  const stageReq = await docsTable({}, {
    action: 'create',
    rows: 2,
    columns: 2,
    values: [['Header', ''], ['Metric', '42']],
    merges: [{ row: 1, column: 1, colspan: 2 }],
    styles: [{ row: 1, cell_background: '#3f3f3f', bold: true, color: '#ffffff' }],
    osStage: true,
  }, styled.io)
  assert.equal(stageReq.osTableStageNeeded, true)
  assert.match(stageReq.tableHtml, /colspan="2"/)
  assert.equal(styledClicks, 0, 'styled/merged create bypasses native Insert grid')
  assert.equal(styled.state.blocks.length, 1, 'osStage does not mutate before host stages')
})

test('Docs table multi-tab anchor fallback sends Ctrl+Home, skips cross-tab colliding text, and uses unique anchor with Shift+Tab', async () => {
  const blocks = [table([['Academic', 'Metric', 'Notes'], ['Growth', '', 'Done']])]
  const fake = fakeDocs(blocks)
  const origGetTab = fake.io.getActiveTab
  fake.io.getActiveTab = async () => ({ ...(await origGetTab()), url: `${URL}?tab=t.0` })
  fake.io.getTab = async () => ({ ...(await origGetTab()), url: `${URL}?tab=t.0` })

  // Wrap fetchExport + Find: Tab 2 (invisible to &tab=t.0 export) also contains "Academic",
  // so Find reports 2 matches for "Academic" while "Metric" has 1 match.
  const keys = []
  let enterCount = 0
  const origKey = fake.io.dispatchTrustedKey
  fake.io.dispatchTrustedKey = async (tabId, spec, mask) => {
    keys.push({ key: spec.key, mask })
    if (spec.key.toLowerCase() === 'enter') enterCount += 1
    return origKey(tabId, spec, mask)
  }
  const origRun = fake.io.runInTab
  fake.io.runInTab = async (tabId, func, [command, args]) => {
    if (command === 'find' && fake.state.findOpen && fake.state.findValue === 'Academic') {
      return {
        ok: true,
        open: true,
        enabled: true,
        focused: true,
        value: 'Academic',
        match: { current: 1, total: 2, text: '1 of 2' },
      }
    }
    return origRun(tabId, func, [command, args])
  }

  const bgRes = await docsTable({}, { action: 'format', table: 1, edits: [{ column: 2, cell_background: '#B4C6E7' }] }, fake.io)
  assert.equal(bgRes.docs.status, 'completed', JSON.stringify(bgRes.docs))
  assert.deepEqual(selectDocsTable(fake.state.blocks).rows.map(r => r.map(c => c.background)), [
    ['none', '#b4c6e7', 'none'],
    ['none', '#b4c6e7', 'none'],
  ])
  assert.ok(keys.some(k => k.key === 'Home' && k.mask === 2), 'sent Ctrl+Home on ?tab=t.0 URL')
  assert.equal(enterCount, 0, 'did not navigate inside colliding Academic matches')

  const fmtRes = await docsTable({}, { action: 'format', table: 1, edits: [{ row: 1, column: 1, bold: true }] }, fake.io)
  assert.equal(fmtRes.docs.status, 'completed', JSON.stringify(fmtRes.docs))
  assert.equal(selectDocsTable(fake.state.blocks).rows[0][0].paragraphs[0].runs[0].bold, true)
})

test('Docs table create uses direct in-page pasteHtml without clipboard preserve, keeps double spaces, and skips baseline on custom osStage', async () => {
  // 1) osStage:true with merges/styles returns HTML with 0 fetchExport calls and 0 mutations.
  const staged = fakeDocs([para('Sentinel')])
  const stageReq = await docsTable({}, {
    action: 'create',
    rows: 2,
    columns: 2,
    values: [['RULE OF THUMB  ·  Change', ''], ['  lead  ', 'ok']],
    merges: [{ row: 1, column: 1, colspan: 2 }],
    styles: [{ row: 1, cell_background: '#2b4c7e', bold: true, color: '#ffffff' }],
    osStage: true,
  }, staged.io)
  assert.equal(stageReq.osTableStageNeeded, true)
  assert.equal(staged.state.exports, 0, 'custom osStage fast-path skips baseline export')
  assert.match(stageReq.tableHtml, /RULE OF THUMB &nbsp;· &nbsp;Change/)
  assert.match(stageReq.tableHtml, /&nbsp;&nbsp;lead&nbsp;&nbsp;/)

  // 2) Direct in-page pasteHtml bypasses preserveClipboard/writeClipboardHtml and preserves double/edge spaces.
  const direct = fakeDocs([para('Sentinel')], { gridMaxRows: 5, gridMaxColumns: 5 })
  let preserveCalls = 0
  direct.io.preserveClipboard = async () => { preserveCalls += 1; return {} }
  const origRun = direct.io.runInTab
  direct.io.runInTab = async (tabId, func, [command, args]) => {
    if (command === 'pasteHtml') {
      const inserted = parseDocStructure(`<html><body>${args.html}</body></html>`)
      direct.state.blocks.push(...inserted, para())
      return { ok: true, handled: true }
    }
    return origRun(tabId, func, [command, args])
  }
  const directRes = await docsTable({}, {
    action: 'create',
    rows: 2,
    columns: 2,
    values: [['RULE OF THUMB  ·  Change', ''], ['  lead  ', 'ok']],
    merges: [{ row: 1, column: 1, colspan: 2 }],
    styles: [{ row: 1, cell_background: '#2b4c7e', bold: true, color: '#ffffff' }],
  }, direct.io)
  assert.equal(directRes.docs.status, 'completed', JSON.stringify(directRes.docs))
  assert.equal(directRes.docs.directPaste, true)
  assert.equal(directRes.docs.clipboardRestored, undefined)
  assert.equal(preserveCalls, 0)
  const verifiedTable = selectDocsTable(direct.state.blocks)
  assert.equal(verifiedTable.rows[0][0].text, 'RULE OF THUMB  ·  Change')
  assert.equal(verifiedTable.rows[1][0].text, '  lead  ')

  // 3) Unhandled pasteHtml falls back to clipboard paste once without running docsWriteStart twice.
  const fallback = fakeDocs([para('Sentinel')], { gridMaxRows: 5, gridMaxColumns: 5 })
  let fallbackPreserve = 0
  let pasteProbeCalls = 0
  fallback.io.preserveClipboard = async () => { fallbackPreserve += 1; return { items: [] } }
  const origFallbackRun = fallback.io.runInTab
  fallback.io.runInTab = async (tabId, func, [command, args]) => {
    if (command === 'pasteHtml') {
      pasteProbeCalls += 1
      return { ok: true, handled: false }
    }
    return origFallbackRun(tabId, func, [command, args])
  }
  const fbRes = await docsTable({}, {
    action: 'create',
    rows: 2,
    columns: 2,
    values: [['Header', ''], ['A', 'B']],
    merges: [{ row: 1, column: 1, colspan: 2 }],
  }, fallback.io)
  assert.equal(fbRes.docs.status, 'completed', JSON.stringify(fbRes.docs))
  assert.equal(pasteProbeCalls, 1)
  assert.equal(fallbackPreserve, 1)
  assert.equal(fallback.state.blocks.filter(b => b.kind === 'para' && !b.text.trim()).length, 2, 'only 1 spacer before and 1 spacer after table')
})

test('Docs table write Tab-steps sequential duplicate cells with selection proof and Ctrl+F fallback', async () => {
  const rows = Array.from({ length: 4 }, () => Array.from({ length: 5 }, () => '·'))
  const fake = fakeDocs([table(rows)])
  let findOpens = 0
  const origKey = fake.io.dispatchTrustedKey
  fake.io.dispatchTrustedKey = async (tabId, spec, mask) => {
    if (spec.key.toLowerCase() === 'f' && mask === 2) findOpens += 1
    return origKey(tabId, spec, mask)
  }
  const edits = []
  for (let r = 1; r <= 4; r += 1) {
    for (let c = 1; c <= 5; c += 1) {
      edits.push({ row: r, column: c, value: `v${r}c${c}` })
    }
  }
  const res = await docsTable({}, { action: 'write', table: 1, edits }, fake.io)
  assert.equal(res.docs.status, 'completed', JSON.stringify(res.docs))
  assert.equal(res.docs.verifiedCount, 20)
  assert.equal(findOpens, 1, 'opens Find once to anchor, then Tab-steps remaining 19 cells')
  assert.equal(fake.state.exports, 2, '1 baseline + 1 final export')
  assert.deepEqual(
    selectDocsTable(fake.state.blocks).rows.map(r => r.map(c => c.text)),
    edits.reduce((acc, e) => { (acc[e.row - 1] ??= [])[e.column - 1] = e.value; return acc }, []),
  )

  // Verify fallback when documentSelection drops once after Tab
  const fb = fakeDocs([table([['·', '·'], ['·', '·']])])
  let fbFindOpens = 0
  let droppedOnce = false
  const origFbKey = fb.io.dispatchTrustedKey
  fb.io.dispatchTrustedKey = async (tabId, spec, mask) => {
    if (spec.key.toLowerCase() === 'f' && mask === 2) fbFindOpens += 1
    if (spec.key.toLowerCase() === 'tab' && !droppedOnce) {
      droppedOnce = true
      await origFbKey(tabId, spec, mask)
      fb.state.selection = undefined
      return
    }
    return origFbKey(tabId, spec, mask)
  }
  const fbRes = await docsTable({}, {
    action: 'write', table: 1,
    edits: [
      { row: 1, column: 1, value: 'a1' },
      { row: 1, column: 2, value: 'a2' },
      { row: 2, column: 1, value: 'b1' },
    ],
  }, fb.io)
  assert.equal(fbRes.docs.status, 'completed', JSON.stringify(fbRes.docs))
  assert.equal(fbFindOpens, 2, 'falls back to Ctrl+F when Tab selection is lost')
  assert.deepEqual(selectDocsTable(fb.state.blocks).rows.map(r => r.map(c => c.text)), [['a1', 'a2'], ['b1', '·']])
})

test('Docs table format and cell_background allow up to 200 expanded cells while keeping 50 default in format tool', async () => {
  const bigRows = Array.from({ length: 10 }, (_, r) => Array.from({ length: 6 }, (_, c) => `c${r + 1}_${c + 1}`))
  const fake = fakeDocs([table(bigRows)], { backgroundPresetOnly: true })
  const origRun = fake.io.runInTab
  const origClick = fake.io.trustedClick
  const origInsert = fake.io.insertTrustedText
  const origKey = fake.io.dispatchTrustedKey
  let fontSizeFocused = false
  let fontSizeDraft = ''
  fake.io.runInTab = async (tabId, func, [command, args]) => {
    if (command === 'format' && args?.attributes?.includes('font_size')) {
      const entry = fake.state.selection?.entry
      const curSize = entry?.block?.runs?.[0]?.fontSize
      return { ok: true, fontSize: curSize, fontSizePoint: { x: 40, y: 20 }, fontSizeFocused, fontSizeValue: fontSizeDraft }
    }
    if (command === 'colorMenu') {
      return { ok: true, open: fake.state.backgroundMenuOpen, presetPoint: fake.state.backgroundMenuOpen && args.value === '#f4f1e8' ? { x: 63, y: 20 } : undefined }
    }
    return origRun(tabId, func, [command, args])
  }
  fake.io.trustedClick = async (tabId, x, y) => {
    if (x === 40) { fontSizeFocused = true; fontSizeDraft = ''; return }
    if (x === 63) {
      const tableBlock = selectDocsTable(fake.state.blocks)
      const row = tableBlock.rows[fake.state.currentCell.rowIndex]
      const count = Math.max(1, fake.state.cellSpan ?? 0)
      for (const target of row.slice(fake.state.currentCell.columnIndex, fake.state.currentCell.columnIndex + count)) {
        target.background = '#f4f1e8'
      }
      fake.state.backgroundMenuOpen = false
      return
    }
    return origClick(tabId, x, y)
  }
  fake.io.insertTrustedText = async (tabId, text) => {
    if (fontSizeFocused) { fontSizeDraft = text; return }
    return origInsert(tabId, text)
  }
  fake.io.dispatchTrustedKey = async (tabId, spec, mask) => {
    if (fontSizeFocused && spec.key.toLowerCase() === 'enter') {
      const size = Number(fontSizeDraft)
      const block = fake.state.selection?.entry?.block
      if (block) for (const r of block.runs) r.fontSize = size
      fontSizeFocused = false
      return
    }
    if (fontSizeFocused && spec.key.toLowerCase() === 'a' && mask === 2) return
    return origKey(tabId, spec, mask)
  }

  const fmt60 = await docsTable({}, { action: 'format', table: 1, edits: [{ font_size: 8 }] }, fake.io)
  assert.equal(fmt60.docs.status, 'completed', JSON.stringify(fmt60.docs))
  assert.equal(fmt60.docs.verifiedCount, 60)

  const bg60 = await docsTable({}, { action: 'format', table: 1, edits: [{ cell_background: '#F4F1E8' }] }, fake.io)
  assert.equal(bg60.docs.status, 'completed', JSON.stringify(bg60.docs))
  assert.equal(bg60.docs.verifiedCount, 60)

  const over200 = [table(Array.from({ length: 11 }, (_, r) => Array.from({ length: 20 }, (_, c) => `x${r}_${c}`)))]
  assert.throws(() => docsTableFormatEdits(over200, selectDocsTable(over200), [{ font_size: 8 }]), e => e.code === 'DOCS_TABLE_BAD_EDITS')
  assert.throws(() => docsTableCellBackgroundEdits(over200, selectDocsTable(over200), [{ cell_background: '#d9d9d9' }]), e => e.code === 'DOCS_TABLE_BAD_EDITS')
  assert.throws(() => validateDocsFormatEdits(Array.from({ length: 51 }, () => ({ text: 'x', bold: true }))), e => e.code === 'DOCS_FORMAT_INVALID_EDITS')
})

test('Docs table format supports mixed text attributes and cell_background in one call and fails closed before mutating on invalid background plans', async () => {
  // 1) Single edit carrying both bold and cell_background applies and verifies both.
  const single = fakeDocs([table([['H1', 'H2'], ['D1', 'D2']])], { backgroundPresetOnly: true })
  const singleRes = await docsTable({}, {
    action: 'format', table: 1,
    edits: [{ row: 1, bold: true, cell_background: '#D9D9D9' }],
  }, single.io)
  assert.equal(singleRes.docs.status, 'completed', JSON.stringify(singleRes.docs))
  assert.equal(singleRes.docs.verifiedCount, 4)
  assert.equal(singleRes.docs.editCount, 4)
  const singleTable = selectDocsTable(single.state.blocks)
  assert.ok(singleTable.rows[0].every(c => c.paragraphs[0].runs.every(r => r.bold === true)))
  assert.deepEqual(singleTable.rows.map(r => r.map(c => c.background)), [['#d9d9d9', '#d9d9d9'], ['none', 'none']])

  // 2) Mixed edits[] array applies shading and text formatting together.
  const multi = fakeDocs([table([['H1', 'H2'], ['D1', 'D2']])], { backgroundPresetOnly: true })
  const multiRes = await docsTable({}, {
    action: 'format', table: 1,
    edits: [{ row: 1, cell_background: '#D9D9D9' }, { row: 2, bold: true }],
  }, multi.io)
  assert.equal(multiRes.docs.status, 'completed', JSON.stringify(multiRes.docs))
  assert.equal(multiRes.docs.verifiedCount, 4)
  const multiTable = selectDocsTable(multi.state.blocks)
  assert.ok(multiTable.rows[1].every(c => c.paragraphs[0].runs.every(r => r.bold === true)))
  assert.ok(multiTable.rows[0].every(c => c.paragraphs[0].runs.every(r => r.bold === false)))
  assert.deepEqual(multiTable.rows.map(r => r.map(c => c.background)), [['#d9d9d9', '#d9d9d9'], ['none', 'none']])

  // 3) Fail-closed pre-validation: overlapping cell_background aborts BEFORE any text mutation.
  const bad = fakeDocs([table([['H1', 'H2'], ['D1', 'D2']])], { backgroundPresetOnly: true })
  await assert.rejects(
    () => docsTable({}, {
      action: 'format', table: 1,
      edits: [
        { row: 1, bold: true, cell_background: '#D9D9D9' },
        { row: 1, column: 1, cell_background: '#CCCCCC' },
      ],
    }, bad.io),
    error => error.code === 'DOCS_TABLE_DUPLICATE_TARGET',
  )
  const badTable = selectDocsTable(bad.state.blocks)
  assert.ok(badTable.rows[0].every(c => c.paragraphs[0].runs.every(r => r.bold === false)), 'no text mutation ran before overlap rejection')
  assert.deepEqual(badTable.rows.map(r => r.map(c => c.background)), [['none', 'none'], ['none', 'none']])
})

test('Docs table cell_background verifies Tab landing cell and recovers via Find when Tabs drop', async () => {
  const fake = fakeDocs([
    table([
      ['Row1Col1', 'Row1Col2', 'Row1Col3'],
      ['Row2Col1', 'Row2Col2', 'Row2Col3'],
      ['Row3Col1', 'Row3Col2', 'Row3Col3'],
    ]),
  ], { backgroundPresetOnly: true })
  let tabsSeen = 0
  let droppedTabs = 0
  const origKey = fake.io.dispatchTrustedKey
  fake.io.dispatchTrustedKey = async (tabId, spec, mask) => {
    if (spec.key === 'Tab') {
      tabsSeen += 1
      // Drop the 2nd and 3rd Tab (simulating closing side-panel stealing focus mid-loop)
      // so Tab lands on Row1Col2 instead of Row2Col1.
      if (tabsSeen === 2 || tabsSeen === 3) {
        droppedTabs += 1
        return
      }
    }
    return origKey(tabId, spec, mask)
  }
  const res = await docsTable({}, { action: 'format', table: 1, edits: [{ column: 1, cell_background: '#D9D9D9' }] }, fake.io)
  assert.equal(res.docs.status, 'completed', JSON.stringify(res.docs))
  assert.equal(droppedTabs, 2)
  assert.equal(res.docs.verifiedCount, 3)
  assert.deepEqual(selectDocsTable(fake.state.blocks).rows.map(r => r.map(c => c.background)), [
    ['#d9d9d9', 'none', 'none'],
    ['#d9d9d9', 'none', 'none'],
    ['#d9d9d9', 'none', 'none'],
  ])
})

test('Docs table create skips Insert > Table menu for >11-row tables and falls back to HTML paste on pre-mutation menu timeout', async () => {
  // 1) >11 rows bypasses Insert > Table menu completely (0 Insert clicks).
  const big = fakeDocs([para('Intro')])
  let bigInsertClicks = 0
  const origBigClick = big.io.trustedClick
  big.io.trustedClick = async (tabId, x, y) => {
    if (x === 80) bigInsertClicks += 1
    return origBigClick(tabId, x, y)
  }
  const values14 = Array.from({ length: 14 }, (_, r) => [`r${r + 1}c1`, `r${r + 1}c2`])
  const bigRes = await docsTable({}, { action: 'create', rows: 14, columns: 2, values: values14 }, big.io)
  assert.equal(bigRes.docs.status, 'completed', JSON.stringify(bigRes.docs))
  assert.equal(bigRes.docs.verifiedCount, 28)
  assert.equal(bigInsertClicks, 0, 'tables larger than 11x11 skip Insert > Table menu')

  // 2) Small plain table whose Insert > Table submenu times out pre-mutation falls back cleanly to HTML paste.
  const menuStuck = fakeDocs([para('Intro')])
  const origRun = menuStuck.io.runInTab
  menuStuck.io.runInTab = async (tabId, func, [command, args]) => {
    if (command === 'tableMenu') return { ok: true, present: false }
    return origRun(tabId, func, [command, args])
  }
  const smallRes = await docsTable({}, { action: 'create', rows: 2, columns: 2, values: [['A', 'B'], ['C', 'D']] }, menuStuck.io)
  assert.equal(smallRes.docs.status, 'completed', JSON.stringify(smallRes.docs))
  assert.equal(smallRes.docs.verifiedCount, 4)
  assert.deepEqual(selectDocsTable(menuStuck.state.blocks).rows.map(r => r.map(c => c.text)), [['A', 'B'], ['C', 'D']])
})

test('S3a Docs table create supports after_text/before_text anchoring, verifies shifted suffix tables, and fails closed pre-mutation', async () => {
  // 1) docsTableCreateVerification preserves suffix containing an existing table whose index shifts 1 -> 2
  const baselineHtml = '<html><body><h1>Intro</h1><p>Afterward</p><table><tr><td>Old1</td><td>Old2</td></tr></table></body></html>'
  const baselineBlocks = parseDocStructure(baselineHtml)
  const prefix = baselineBlocks.slice(0, 1)
  const suffix = baselineBlocks.slice(1)
  const actualHtml = '<html><body><h1>Intro</h1><table><tr><td>New1</td><td>New2</td></tr></table><p></p><p>Afterward</p><table><tr><td>Old1</td><td>Old2</td></tr></table></body></html>'
  const actualBlocks = parseDocStructure(actualHtml)
  const ok = docsTableCreateVerification(prefix, 1, actualBlocks, { rows: 1, columns: 2, values: [['New1', 'New2']] }, new Map(), new Map(), suffix)
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(ok.table.index, 1, 'newly inserted table before existing table receives index 1')

  // Suffix collateral change fails closed as DOCS_TABLE_COLLATERAL
  const damagedHtml = '<html><body><h1>Intro</h1><table><tr><td>New1</td><td>New2</td></tr></table><p>Changed!</p><table><tr><td>Old1</td><td>Old2</td></tr></table></body></html>'
  const bad = docsTableCreateVerification(prefix, 1, parseDocStructure(damagedHtml), { rows: 1, columns: 2, values: [['New1', 'New2']] }, new Map(), new Map(), suffix)
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'DOCS_TABLE_COLLATERAL')
  assert.match(bad.message, /suffix changed/)

  // 2) End-to-end anchored HTML-paste table creation via after_text and before_text
  const makeAnchoredTableFake = blocks => {
    const fake = fakeDocs(blocks)
    fake.state.caretBlockIndex = fake.state.blocks.length - 1
    fake.state.pendingSide = undefined
    const origKey = fake.io.dispatchTrustedKey
    fake.io.dispatchTrustedKey = async (tabId, spec, mask) => {
      const key = spec.key.toLowerCase()
      if (key === 'arrowright' && !fake.state.findOpen && fake.state.selection && fake.state.selection.entry?.tableIndex === undefined) {
        const blockIdx = fake.state.blocks.indexOf(fake.state.selection.entry.block)
        fake.state.caretBlockIndex = blockIdx
        fake.state.pendingSide = 'after'
        fake.state.selection = undefined
        return
      }
      if (key === 'arrowleft' && !fake.state.findOpen && fake.state.selection && fake.state.selection.entry?.tableIndex === undefined) {
        const blockIdx = fake.state.blocks.indexOf(fake.state.selection.entry.block)
        fake.state.caretBlockIndex = blockIdx
        fake.state.pendingSide = 'before'
        fake.state.selection = undefined
        return
      }
      if (key === 'arrowup' && fake.state.caretBlockIndex > 0) {
        fake.state.caretBlockIndex -= 1
        return
      }
      if (key === 'enter' && mask === 0 && !fake.state.findOpen) {
        if (fake.state.pendingSide === 'after') {
          fake.state.pendingSide = undefined
          fake.state.blocks.splice(fake.state.caretBlockIndex + 1, 0, para(''))
          fake.state.caretBlockIndex += 1
          return
        }
        if (fake.state.pendingSide === 'before') {
          fake.state.pendingSide = undefined
          fake.state.blocks.splice(fake.state.caretBlockIndex, 0, para(''))
          fake.state.caretBlockIndex += 1
          return
        }
      }
      if (key === 'v' && mask === 2) {
        const inserted = parseDocStructure(`<html><body>${fake.state.clipboardHtml.html}</body></html>`)
        fake.state.blocks.splice(fake.state.caretBlockIndex, 1, ...inserted, para(''))
        let ti = 0
        for (const b of fake.state.blocks) if (b.kind === 'table') b.index = ++ti
        return
      }
      return origKey(tabId, spec, mask)
    }
    return fake
  }

  const afterFake = makeAnchoredTableFake([para('Section 1'), para('Section 2'), table([['OldA', 'OldB']])])
  const afterRes = await docsTable({}, {
    action: 'create',
    after_text: 'Section 1',
    rows: 2,
    columns: 2,
    values: [['H1', 'H2'], ['V1', 'V2']],
    styles: [{ row: 1, bold: true }],
  }, afterFake.io)
  assert.equal(afterRes.docs.status, 'completed', JSON.stringify(afterRes.docs))
  assert.equal(afterRes.docs.tableIndex, 1)
  assert.equal(afterFake.state.blocks[0].text, 'Section 1')
  assert.equal(afterFake.state.blocks[1].kind, 'table')
  assert.equal(afterFake.state.blocks[3].text, 'Section 2')
  assert.equal(afterFake.state.blocks[4].kind, 'table')
  assert.equal(afterFake.state.blocks[4].rows[0][0].text, 'OldA')

  // 3) Anchor inside a table or duplicate anchor fails closed BEFORE any mutation
  const failFake = makeAnchoredTableFake([para('Dup'), para('Dup'), table([['InsideCell', 'B']])])
  await assert.rejects(
    () => docsTable({}, { action: 'create', after_text: 'Dup', rows: 2, columns: 2, styles: [{ row: 1, bold: true }] }, failFake.io),
    error => error.code === 'DOCS_MATCH_NOT_UNIQUE' && error.mutationPossible === false && /no document mutation was sent/.test(error.message),
  )
  await assert.rejects(
    () => docsTable({}, { action: 'create', before_text: 'InsideCell', rows: 2, columns: 2, styles: [{ row: 1, bold: true }] }, failFake.io),
    error => error.code === 'DOCS_PARAGRAPH_UNMAPPABLE' && error.mutationPossible === false && /no document mutation was sent/.test(error.message),
  )

  // 4) Pre-mutation errors never duplicate "; no document mutation was sent" or produce ".;"
  await assert.rejects(
    () => docsTable({}, { action: 'create', after_text: 'Dup', rows: 2, columns: 2, styles: [{ row: 1, bold: true }] }, failFake.io),
    error => (error.message.match(/no document mutation was sent/giu) ?? []).length === 1 && !/\.;/u.test(error.message),
  )
})

test('S3c selectDocsTable enriches DOCS_TABLE_REQUIRED and DOCS_TABLE_NOT_FOUND with valid 1..N indices and previews', () => {
  const blocks = [
    table([['Name', 'Role'], ['Alice', 'Eng']], 1),
    table([['Metric', 'Value', 'Notes'], ['P50', '120ms', 'ok'], ['P99', '400ms', 'ok']], 2),
  ]
  assert.throws(
    () => selectDocsTable(blocks),
    error => error.code === 'DOCS_TABLE_REQUIRED'
      && /Available tables \(1\.\.2\):/.test(error.message)
      && /1 \(2x2: "Name \| Role"\)/.test(error.message)
      && /2 \(3x3: "Metric \| Value \| Notes"\)/.test(error.message),
  )
  assert.throws(
    () => selectDocsTable(blocks, 5),
    error => error.code === 'DOCS_TABLE_NOT_FOUND'
      && /Available tables \(1\.\.2\):/.test(error.message)
      && /1 \(2x2: "Name \| Role"\)/.test(error.message),
  )
})
