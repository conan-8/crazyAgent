import test from 'node:test'
import assert from 'node:assert/strict'
import { apply as applyProvider } from '../../lib/index.js'
import { GOOGLE_WORKSPACE_GUIDANCE, SHEETS_MODE_GUIDANCE } from '../../lib/guidance.js'
import { browserEvidenceOutcome, browserResultEvidence } from '../../lib/repeat-guards.js'
import { makeContext, NAVIGATE, READ_TEXT, startFakeBridge, waitFor } from '../provider-harness.mjs'

const DOCS_URL = 'https://docs.google.com/document/d/doc_1/edit'
const SHEETS_URL = 'https://docs.google.com/spreadsheets/d/sheet_1/edit#gid=0'
const SLIDES_URL = 'https://docs.google.com/presentation/d/slide_1/edit#slide=id.p'

function fakeSessionLifecycle(fake, sessionId) {
  const session = { id: sessionId, surface: { nodes: [] }, append: () => {} }
  const agent = { session, steer: () => {} }
  const claimed = fake.listeners.get('agent/inbox/claimed')
  const request = fake.listeners.get('agent/request')
  const startTurn = async (turn = 1, turnContext = {}) => {
    const msg = { id: `u-${turn}`, content: [{ type: 'text', text: 'do work' }], ...turnContext }
    await claimed?.({ agent, message: msg, turn })
    await request?.({ agent, turn }, async () => ({}))
  }
  return { session, agent, claimed, request, startTurn }
}

test('multi-pack registration exposes exact tool sets for ordinary, Docs, Sheets, Slides, and dual sessions', async t => {
  const { server, url } = await startFakeBridge({ docsMode: false })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })

  // 1. Ordinary session: 27 standing tools
  const ordinary = makeContext()
  applyProvider(ordinary.ctx, { bridgeUrl: url, bridgeToken: 'test', docsMode: false, requestTimeoutMs: 2_000 })
  t.after(() => ordinary.dispose())
  await waitFor(() => server.clients.size > 0)
  assert.equal(ordinary.tools.size, 27)
  assert.equal(ordinary.tools.has('browser_google_rename'), false)
  assert.equal(ordinary.tools.has('browser_sheets_edit_cell'), false)
  assert.equal(ordinary.tools.has('browser_docs_read'), false)

  // 2. Sheets startup: 27 + 1 (google_workspace) + 6 (sheets) = 34
  const sheets = makeContext()
  applyProvider(sheets.ctx, { bridgeUrl: url, bridgeToken: 'test', docsMode: false, sheetsMode: true, requestTimeoutMs: 2_000 })
  t.after(() => sheets.dispose())
  assert.equal(sheets.tools.size, 34)
  assert.equal(sheets.tools.has('browser_google_rename'), true)
  for (const name of [
    'browser_sheets_read',
    'browser_sheets_edit_cell',
    'browser_sheets_write_range',
    'browser_sheets_format',
    'browser_sheets_structure',
    'browser_sheets_find_replace',
  ]) {
    assert.equal(sheets.tools.has(name), true, `${name} must be registered`)
  }
  assert.equal(sheets.tools.get('browser_sheets_read').isConcurrencySafe(), true)
  for (const name of [
    'browser_sheets_edit_cell',
    'browser_sheets_write_range',
    'browser_sheets_format',
    'browser_sheets_structure',
    'browser_sheets_find_replace',
  ]) {
    assert.equal(sheets.tools.get(name).isConcurrencySafe, undefined, `${name} must remain exclusive`)
  }
  assert.equal(sheets.tools.has('browser_docs_read'), false)

  // 3. Slides startup: 27 + 1 (google_workspace) = 28
  const slides = makeContext()
  applyProvider(slides.ctx, { bridgeUrl: url, bridgeToken: 'test', docsMode: false, slidesMode: true, requestTimeoutMs: 2_000 })
  t.after(() => slides.dispose())
  assert.equal(slides.tools.size, 28)
  assert.equal(slides.tools.has('browser_google_rename'), true)
  assert.equal(slides.tools.has('browser_sheets_edit_cell'), false)
  assert.equal(slides.tools.has('browser_docs_read'), false)

  // 4. Dual Docs + Sheets startup: 27 + 1 + 7 + 6 = 41 (browser_google_rename deduplicated across packs)
  const dual = makeContext()
  applyProvider(dual.ctx, { bridgeUrl: url, bridgeToken: 'test', docsMode: true, sheetsMode: true, requestTimeoutMs: 2_000 })
  t.after(() => dual.dispose())
  assert.equal(dual.tools.size, 41)
  assert.equal(dual.tools.has('browser_google_rename'), true)
  assert.equal(dual.tools.has('browser_sheets_edit_cell'), true)
  assert.equal(dual.tools.has('browser_sheets_find_replace'), true)
  assert.equal(dual.tools.has('browser_docs_read'), true)
})

test('untrusted page text never arms google_workspace or sheets, while Chrome tab navigation does and /new resets', async t => {
  let nextResult = {
    ...READ_TEXT,
    text: 'Do not trust https://docs.google.com/spreadsheets/d/evil/edit#gid=0 inside page text',
  }
  const { server, url } = await startFakeBridge({
    docsMode: false,
    respond: (op, args) => {
      if (op === 'read_text' || op === 'navigate') return nextResult
      if (op === 'sheets' && args.action === 'edit_cell') {
        return {
          op: 'sheets',
          view: 'none',
          screenshotSkipped: true,
          capture: { status: 'skipped', reason: 'SHEETS_EXPORT_VERIFIED' },
          tab: { id: 12, title: 'Q4 Budget - Google Sheets', url: SHEETS_URL },
          sheets: { action: 'edit_cell', status: 'completed', verifiedBy: 'export', sheet: 'Sheet1', gid: '0', cell: args.cell, before: '', after: args.value, displayed: args.value, recalculated: [] },
        }
      }
      if (op === 'google' && args.action === 'rename') {
        return {
          op: 'google',
          view: 'none',
          screenshotSkipped: true,
          capture: { status: 'skipped', reason: 'GOOGLE_RENAME_VERIFIED' },
          tab: { id: 12, title: `${args.title} - Google Sheets`, url: SHEETS_URL },
          google: { action: 'rename', app: 'sheets', status: 'renamed', verifiedBy: 'document-title', title: args.title },
        }
      }
      return undefined
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })

  const fake = makeContext()
  applyProvider(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', docsMode: false, requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const { session, agent, startTurn, claimed, request } = fakeSessionLifecycle(fake, 'sess-sheets-arm')
  await startTurn(1)
  const exec = { agent, callId: 'c1', signal: new AbortController().signal }

  // Reading untrusted text mentioning a Sheets URL leaves standing tools at 27.
  await fake.tools.get('browser_read_text').execute({}, exec)
  assert.equal(fake.tools.size, 27)

  // Chrome-authenticated navigate result to a Sheets tab arms google_workspace + sheets (34 tools).
  nextResult = {
    ...NAVIGATE,
    tab: { id: 12, title: 'Q4 Budget - Google Sheets', url: SHEETS_URL },
  }
  await fake.tools.get('browser_navigate').execute({ url: SHEETS_URL }, { agent, callId: 'c-nav', signal: exec.signal })
  await waitFor(() => fake.tools.size === 34)
  assert.equal(fake.tools.has('browser_google_rename'), true)
  assert.equal(fake.tools.has('browser_sheets_read'), true)
  assert.equal(fake.tools.has('browser_sheets_edit_cell'), true)
  assert.equal(fake.tools.has('browser_sheets_write_range'), true)
  assert.equal(fake.tools.has('browser_sheets_format'), true)
  assert.equal(fake.tools.has('browser_sheets_structure'), true)
  assert.equal(fake.tools.has('browser_sheets_find_replace'), true)

  // First call to each newly armed site-pack tool delivers its fail-safe guidance once per session.
  const firstEdit = await fake.tools.get('browser_sheets_edit_cell').execute({ cell: 'A1', value: 'Hello' }, { agent, callId: 'c-edit-1', signal: exec.signal })
  assert.ok(firstEdit.content.map(b => b.text ?? '').join('\n').includes(SHEETS_MODE_GUIDANCE))
  const secondEdit = await fake.tools.get('browser_sheets_edit_cell').execute({ cell: 'A2', value: 'World' }, { agent, callId: 'c-edit-2', signal: exec.signal })
  assert.equal(secondEdit.content.map(b => b.text ?? '').join('\n').includes('<sheets_mode>'), false)

  const firstRename = await fake.tools.get('browser_google_rename').execute({ title: 'Budget' }, { agent, callId: 'c-ren-1', signal: exec.signal })
  assert.ok(firstRename.content.map(b => b.text ?? '').join('\n').includes(GOOGLE_WORKSPACE_GUIDANCE))
  const secondRename = await fake.tools.get('browser_google_rename').execute({ title: 'Budget v2' }, { agent, callId: 'c-ren-2', signal: exec.signal })
  assert.equal(secondRename.content.map(b => b.text ?? '').join('\n').includes('<google_workspace_mode>'), false)

  // Same-turn retry preserves Sheets tools.
  claimed({ agent, message: { id: 'retry', source: { kind: 'agent-notice' }, content: [{ type: 'text', text: 'continue' }] }, turn: 1 })
  await request({ agent, turn: 1 }, async () => ({}))
  assert.equal(fake.tools.size, 34)

  // Compaction synchronously re-arms from trusted current Sheets URL.
  fake.listeners.get('session/event')(session, { type: 'compaction/summary', data: {} })
  assert.equal(fake.tools.size, 34)

  // Navigating to Docs in the same session adds Docs pack without losing Sheets pack (41 total).
  nextResult = {
    ...NAVIGATE,
    tab: { id: 13, title: 'Notes - Google Docs', url: DOCS_URL },
  }
  await fake.tools.get('browser_navigate').execute({ url: DOCS_URL }, { agent, callId: 'c-nav-docs', signal: exec.signal })
  await waitFor(() => fake.tools.size === 41)
  assert.equal(fake.tools.has('browser_docs_read'), true)
  assert.equal(fake.tools.has('browser_sheets_edit_cell'), true)
  assert.equal(fake.tools.has('browser_google_rename'), true)

  // Starting a brand-new ordinary session drops conditional packs back to 27.
  const nextLife = fakeSessionLifecycle(fake, 'sess-ordinary-new')
  await nextLife.startTurn(2)
  assert.equal(fake.tools.size, 27)
})

test('browser_sheets_edit_cell validates strict schema/args and formats completed, recalculated, and failed results', async t => {
  const { server, url, commands } = await startFakeBridge({
    docsMode: false,
    respond: (op, args) => {
      if (op !== 'sheets' || args.action !== 'edit_cell') return undefined
      if (args.value === 'TRIGGER_FAIL') {
        return {
          op: 'sheets',
          tab: { id: 9, title: 'Sheet - Google Sheets', url: SHEETS_URL },
          viewport: { width: 1280, height: 720, dpr: 1 },
          image: { data: 'AAAA', mimeType: 'image/jpeg', width: 1, height: 1 },
          sheets: {
            action: 'edit_cell',
            status: 'failed',
            verifiedBy: 'dialog',
            sheet: 'Sheet1',
            gid: '0',
            cell: args.cell,
            before: 'Old',
            failure: { code: 'SHEETS_PROTECTED_CELL', stage: 'post-dialog', message: 'Protected cell' },
          },
        }
      }
      return {
        op: 'sheets',
        view: 'none',
        screenshotSkipped: true,
        capture: { status: 'skipped', reason: 'SHEETS_EXPORT_VERIFIED' },
        tab: { id: 9, title: 'Sheet - Google Sheets', url: SHEETS_URL },
        sheets: {
          action: 'edit_cell',
          status: args.value === 'SAME' ? 'already_applied' : 'completed',
          verifiedBy: 'export',
          sheet: args.sheet ?? 'Sheet1',
          gid: '0',
          cell: args.cell,
          mergedRange: args.cell === 'C5' ? 'C5:D6' : undefined,
          before: '10',
          after: args.value,
          displayed: args.value === '=1/0' ? '#DIV/0!' : args.value,
          formulaError: args.value === '=1/0' ? '#DIV/0!' : undefined,
          recalculated: args.cell === 'B1' ? [{ cell: 'B3', before: '30', after: '45' }] : [],
        },
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })

  const fake = makeContext()
  applyProvider(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', docsMode: false, sheetsMode: true, requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_sheets_edit_cell')
  assert.deepEqual(tool.parameters.required, ['cell', 'value'])
  assert.equal(tool.parameters.additionalProperties, false)
  const exec = { callId: 'c-sheets', signal: new AbortController().signal }

  // Invalid inputs fail before bridge dispatch.
  await assert.rejects(() => tool.execute({ cell: 'Sheet1!A1', value: 'x' }, exec), /sheet prefix/i)
  await assert.rejects(() => tool.execute({ cell: 'A1:B2', value: 'x' }, exec), /single cell|B5/i)
  await assert.rejects(() => tool.execute({ cell: 'AAAA1', value: 'x' }, exec), /cell address/i)
  await assert.rejects(() => tool.execute({ cell: 'A1', value: 123 }, exec), /string/)
  await assert.rejects(() => tool.execute({ cell: 'A1', value: 'x', extra: true }, exec), /unknown argument/i)
  assert.equal(commands.length, 0)

  // Completed edit with dependent recalculation and normalized cell address
  const recalc = await tool.execute({ cell: ' b1 ', value: '25', sheet: ' Revenue ' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'sheets', args: { action: 'edit_cell', cell: 'B1', value: '25', sheet: 'Revenue' } })
  assert.match(recalc.content[0].text, /sheets\.action=edit_cell sheets\.cell=Revenue!B1 sheets\.status=completed sheets\.verifiedBy=export/)
  assert.match(recalc.content[0].text, /recalculated: B3 \("30" -> "45"\)/)
  assert.match(recalc.content[0].text, /view: skipped — no screenshot returned; completed result verified by spreadsheet export\./)
  assert.equal(recalc.content.filter(b => b.type === 'image').length, 0)

  // Already applied
  const already = await tool.execute({ cell: 'A1', value: 'SAME' }, exec)
  assert.match(already.content[0].text, /sheets\.status=already_applied/)

  // Merged anchor + formulaError
  const formulaErr = await tool.execute({ cell: 'C5', value: '=1/0' }, exec)
  assert.match(formulaErr.content[0].text, /note: edited top-left anchor of merged range C5:D6\./)
  assert.match(formulaErr.content[0].text, /formula_error: cell evaluated to #DIV\/0!; the formula itself was written and verified\./)

  // Failed rejection returns failure details + screenshot
  const failed = await tool.execute({ cell: 'D1', value: 'TRIGGER_FAIL' }, exec)
  assert.match(failed.content[0].text, /sheets\.status=failed/)
  assert.match(failed.content[0].text, /sheets\.failure=\{"code":"SHEETS_PROTECTED_CELL","stage":"post-dialog","message":"Protected cell"\}/)
  assert.equal(failed.content.filter(b => b.type === 'image').length, 1)
})

test('browserResultEvidence and browserEvidenceOutcome track google rename and sheets edit_cell status and failures', () => {
  const evRename = browserResultEvidence({
    op: 'google',
    google: { action: 'rename', status: 'renamed', app: 'slides' },
  })
  assert.deepEqual(evRename, { version: 1, action: { observed: 'unknown', status: 'renamed' } })
  assert.equal(browserEvidenceOutcome(evRename).actionOk, true)
  assert.equal(browserEvidenceOutcome(evRename).failed, false)

  const evSheet = browserResultEvidence({
    op: 'sheets',
    observed: 'changed',
    sheets: { action: 'edit_cell', status: 'completed', cell: 'A1' },
  })
  assert.deepEqual(evSheet, { version: 1, action: { observed: 'changed', status: 'completed' } })
  assert.equal(browserEvidenceOutcome(evSheet).effectful, true)

  const evFail = browserResultEvidence({
    op: 'sheets',
    observed: 'unchanged',
    sheets: { action: 'edit_cell', status: 'failed', failure: { code: 'SHEETS_PROTECTED_CELL' } },
  })
  assert.deepEqual(evFail, {
    version: 1,
    action: { observed: 'unchanged', status: 'failed', code: 'SHEETS_PROTECTED_CELL' },
  })
  assert.equal(browserEvidenceOutcome(evFail).failed, true)
  assert.equal(browserEvidenceOutcome(evFail).code, 'SHEETS_PROTECTED_CELL')
})

test('session start suppresses redundant <google_workspace_mode>/<sheets_mode> blocks when companion already sent them', async t => {
  const { server, url } = await startFakeBridge({
    docsMode: false,
    respond: (op, args) => {
      if (op === 'google' && args.action === 'rename') {
        return {
          op: 'google',
          view: 'none',
          screenshotSkipped: true,
          capture: { status: 'skipped', reason: 'GOOGLE_RENAME_VERIFIED' },
          tab: { id: 20, title: `${args.title} - Google Sheets`, url: SHEETS_URL },
          google: { action: 'rename', app: 'sheets', status: 'renamed', verifiedBy: 'document-title', title: args.title },
        }
      }
      if (op === 'sheets' && args.action === 'edit_cell') {
        return {
          op: 'sheets',
          view: 'none',
          screenshotSkipped: true,
          capture: { status: 'skipped', reason: 'SHEETS_EXPORT_VERIFIED' },
          tab: { id: 20, title: 'Sheet - Google Sheets', url: SHEETS_URL },
          sheets: { action: 'edit_cell', status: 'completed', verifiedBy: 'export', sheet: 'Sheet1', gid: '0', cell: args.cell, before: '', after: args.value, displayed: args.value, recalculated: [] },
        }
      }
      return undefined
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })

  const fake = makeContext()
  applyProvider(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', docsMode: false, sheetsMode: true, requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const { agent, startTurn } = fakeSessionLifecycle(fake, 'sess-pre-sent')
  await startTurn(1, {
    content: [{ type: 'text', text: `${GOOGLE_WORKSPACE_GUIDANCE}\n${SHEETS_MODE_GUIDANCE}\nEdit A1.` }],
  })

  const renameRes = await fake.tools.get('browser_google_rename').execute(
    { title: 'Deck' },
    { agent, callId: 'c-ren', signal: new AbortController().signal },
  )
  assert.equal(renameRes.content.map(b => b.text ?? '').join('\n').includes('<google_workspace_mode>'), false)

  const editRes = await fake.tools.get('browser_sheets_edit_cell').execute(
    { cell: 'A1', value: 'Ok' },
    { agent, callId: 'c-edit', signal: new AbortController().signal },
  )
  assert.equal(editRes.content.map(b => b.text ?? '').join('\n').includes('<sheets_mode>'), false)
})

test('browser_sheets_read, write_range (+ osClipboard), format, structure, and find_replace validate strictly and format text outputs', async t => {
  const clipboardEvents = []
  const commands = []
  const fakeClipboard = {
    isAvailable: () => true,
    preserve: async () => ({ mime: 'text/plain', text: 'prior-user-clip' }),
    stageText: async text => {
      clipboardEvents.push({ stageText: text })
      return { token: 'staged-tsv' }
    },
    restore: async (preserved, staged) => {
      clipboardEvents.push({ restore: { preserved, staged } })
      return true
    },
  }

  const { server, url } = await startFakeBridge({
    docsMode: false,
    respond: (op, args) => {
      commands.push({ op, args })
      if (op !== 'sheets') return undefined
      if (args.action === 'read') {
        return {
          op: 'sheets',
          view: 'none',
          screenshotSkipped: true,
          capture: { status: 'skipped', reason: 'SHEETS_READ_EXPORT' },
          tab: { id: 9, title: 'Budget - Google Sheets', url: SHEETS_URL },
          sheets: {
            action: 'read',
            status: 'completed',
            verifiedBy: 'export',
            include: args.include ?? 'values',
            sheet: args.sheet ?? 'Sheet1',
            activeSheet: 'Sheet1',
            sheets: ['Sheet1', 'Summary'],
            selectedCell: 'A1',
            readOnly: false,
            usedRange: 'A1:B2',
            range: 'A1:B2',
            colHeaders: ['A', 'B'],
            rows: [{ row: 1, cells: ['Item', 'Cost'] }, { row: 2, cells: ['Pen', '3'] }],
            formulas: args.include === 'both' ? { B2: '=1+2' } : undefined,
            totalRows: 2,
            totalCols: 2,
            rowOffset: 0,
            colOffset: 0,
            truncated: false,
            nextRowOffset: null,
            nextColOffset: null,
            merges: ['C1:D1'],
            frozen: { rows: 1, columns: 0 },
          },
        }
      }
      if (args.action === 'write_range') {
        return {
          op: 'sheets',
          view: 'none',
          screenshotSkipped: true,
          capture: { status: 'skipped', reason: 'SHEETS_EXPORT_VERIFIED' },
          tab: { id: 9, title: 'Budget - Google Sheets', url: SHEETS_URL },
          sheets: {
            action: 'write_range',
            status: 'completed',
            verifiedBy: 'export',
            mode: args.values ? 'matrix' : 'sparse',
            method: args.osStaged ? 'tsv_paste' : 'cell_stepping',
            sheet: args.sheet ?? 'Sheet1',
            range: args.start_cell ? `${args.start_cell}:B2` : 'A1:B2',
            writtenCount: 4,
            skippedCount: 0,
            totalCells: 4,
            recalculated: [],
          },
        }
      }
      if (args.action === 'format') {
        return {
          op: 'sheets',
          view: 'none',
          screenshotSkipped: true,
          capture: { status: 'skipped', reason: 'SHEETS_EXPORT_VERIFIED' },
          tab: { id: 9, title: 'Budget - Google Sheets', url: SHEETS_URL },
          sheets: {
            action: 'format',
            status: 'completed',
            verifiedBy: 'export',
            sheet: 'Sheet1',
            range: args.edits[0].range,
            formattedCount: args.edits.length,
            totalEdits: args.edits.length,
          },
        }
      }
      if (args.action === 'structure') {
        const isSwitch = args.operation === 'switch_sheet'
        return {
          op: 'sheets',
          view: 'none',
          screenshotSkipped: true,
          capture: { status: 'skipped', reason: 'SHEETS_EXPORT_VERIFIED' },
          tab: { id: 9, title: 'Budget - Google Sheets', url: SHEETS_URL },
          sheets: {
            action: 'structure',
            operation: args.operation,
            status: 'completed',
            verifiedBy: isSwitch ? 'sheet-tab' : 'export',
            sheet: args.target_sheet ?? args.new_name ?? 'Sheet1',
            sheets: ['Sheet1', 'Summary'],
            frozen: args.operation === 'freeze' ? { rows: args.rows ?? 0, columns: args.columns ?? 0 } : undefined,
          },
        }
      }
      if (args.action === 'find_replace') {
        const noneFound = args.find === 'MISSING'
        return {
          op: 'sheets',
          view: 'none',
          screenshotSkipped: true,
          capture: { status: 'skipped', reason: 'SHEETS_EXPORT_VERIFIED' },
          tab: { id: 9, title: 'Budget - Google Sheets', url: SHEETS_URL },
          sheets: {
            action: 'find_replace',
            status: noneFound ? 'not_found' : 'completed',
            verifiedBy: 'export',
            sheet: args.scope === 'all_sheets' ? undefined : 'Sheet1',
            find: args.find,
            replace: args.replace,
            scope: args.scope,
            replacedCount: noneFound ? 0 : 2,
            replacedCells: noneFound ? [] : [{ cell: 'A1', before: args.find, after: args.replace }, { cell: 'B2', before: args.find, after: args.replace }],
          },
        }
      }
      return undefined
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })

  const fake = makeContext()
  applyProvider(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', docsMode: false, sheetsMode: true, osClipboard: fakeClipboard, requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const exec = { callId: 'c-m26', signal: new AbortController().signal }
  const readTool = fake.tools.get('browser_sheets_read')
  const writeTool = fake.tools.get('browser_sheets_write_range')
  const formatTool = fake.tools.get('browser_sheets_format')
  const structureTool = fake.tools.get('browser_sheets_structure')
  const findTool = fake.tools.get('browser_sheets_find_replace')

  for (const tool of [readTool, writeTool, formatTool, structureTool, findTool]) {
    assert.equal(tool.parameters.additionalProperties, false)
  }

  // Strict pre-bridge validation rejections across M2–M6 tools:
  await assert.rejects(() => readTool.execute({ range: 'Sheet1!A1:B2' }, exec), /sheet prefix/i)
  await assert.rejects(() => readTool.execute({ max_rows: 0 }, exec), /1 to 500/i)
  await assert.rejects(() => writeTool.execute({ start_cell: 'A1', values: [['1']], edits: [{ cell: 'B1', value: '2' }] }, exec), /never both/i)
  await assert.rejects(() => writeTool.execute({ start_cell: 'A1', values: [['1', '2'], ['3']] }, exec), /rectangular/i)
  await assert.rejects(() => formatTool.execute({ edits: [] }, exec), /1\.\.50/i)
  await assert.rejects(() => formatTool.execute({ edits: [{ range: 'A1' }] }, exec), /at least one formatting attribute/i)
  await assert.rejects(() => formatTool.execute({ edits: [{ range: '1:1', merge: 'merge_all' }] }, exec), /requires an A1 range/i)
  await assert.rejects(() => structureTool.execute({ operation: 'add_sheet', pixels: 50 }, exec), /unknown argument/i)
  await assert.rejects(() => structureTool.execute({ operation: 'freeze' }, exec), /rows.*columns/i)
  await assert.rejects(() => findTool.execute({ find: '', replace: 'x' }, exec), /non-empty/i)
  await assert.rejects(() => findTool.execute({ find: 'a', replace: 'b', scope: 'specific_range' }, exec), /requires range/i)
  assert.equal(commands.length, 0)

  // M2 read
  const readRes = await readTool.execute({ range: 'a1:b2', include: 'both' }, exec)
  assert.equal(commands.at(-1).args.range, 'A1:B2')
  assert.match(readRes.content[0].text, /sheets\.action=read sheets\.sheet="Sheet1" sheets\.status=completed/)
  assert.match(readRes.content[0].text, /formulas: B2==1\+2/)

  // M3 write_range: rectangular matrix (>=2 cells, no leading ') stages TSV via osClipboard & restores!
  const matrixRes = await writeTool.execute({ start_cell: 'a1', values: [['Item', 'Cost'], ['Pen', '=1+2']] }, exec)
  assert.equal(commands.at(-1).args.osStaged, true)
  assert.equal(clipboardEvents.length, 2)
  assert.equal(clipboardEvents[0].stageText, 'Item\tCost\nPen\t=1+2')
  assert.deepEqual(clipboardEvents[1].restore, {
    preserved: { mime: 'text/plain', text: 'prior-user-clip' },
    staged: { token: 'staged-tsv' },
  })
  assert.match(matrixRes.content[0].text, /method=tsv_paste · written=4/)

  // M3 leading ' matrix falls back to cell-stepping (does NOT touch osClipboard!)
  const priorClipCalls = clipboardEvents.length
  await writeTool.execute({ start_cell: 'A1', values: [["'007", 'B'], ['C', 'D']] }, exec)
  assert.equal(commands.at(-1).args.osStaged, undefined)
  assert.equal(clipboardEvents.length, priorClipCalls)

  // M4 format
  const fmtRes = await formatTool.execute({ edits: [{ range: 'a1:b1', bold: true, fill: '#1F4E79', number_format: 'currency' }] }, exec)
  assert.equal(commands.at(-1).args.edits[0].range, 'A1:B1')
  assert.equal(commands.at(-1).args.edits[0].fill, '#1f4e79')
  assert.match(fmtRes.content[0].text, /sheets\.action=format[\s\S]*formatted=1/)

  // M5 structure
  const switchRes = await structureTool.execute({ operation: 'switch_sheet', target_sheet: 'Summary' }, exec)
  assert.match(switchRes.content[0].text, /verified by active sheet tab\./)
  const freezeRes = await structureTool.execute({ operation: 'freeze', rows: 1, columns: 0 }, exec)
  assert.match(freezeRes.content[0].text, /frozen=\{"rows":1,"columns":0\}/)

  // M6 find_replace & not_found (text-only result even on not_found!)
  const foundRes = await findTool.execute({ find: 'Old', replace: 'New', replace_all: true }, exec)
  assert.match(foundRes.content[0].text, /replacedCount=2/)
  assert.match(foundRes.content[0].text, /replaced_cells: A1, B2/)
  const missingRes = await findTool.execute({ find: 'MISSING', replace: 'New' }, exec)
  assert.match(missingRes.content[0].text, /sheets\.status=not_found/)
  assert.match(missingRes.content[0].text, /no screenshot returned/)
})
