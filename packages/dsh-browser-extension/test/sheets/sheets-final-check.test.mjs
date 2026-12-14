import test from 'node:test'
import assert from 'node:assert/strict'
import { apply as applyProvider, makeContext as makeHarnessContext, startFakeBridge, waitFor } from '../provider-harness.mjs'

const SHEETS_URL = 'https://docs.google.com/spreadsheets/d/sheet_fc_1/edit#gid=0'
const OTHER_URL = 'https://example.com/workbook'

function sheetOpResult(action, status, verifiedBy, extra = {}) {
  return {
    op: 'sheets',
    view: verifiedBy === 'export' || verifiedBy === 'sheet-tab' ? 'none' : 'compact',
    tab: { id: 5, title: 'Sheet - Google Sheets', url: SHEETS_URL },
    sheets: { action, status, verifiedBy, sheet: 'Sheet1', ...extra },
  }
}

function fakeSession(fake, activities, id = 's-fc') {
  const stewards = []
  const session = { id, surface: { nodes: [] }, append: () => {} }
  const agent = { session, steer: msg => stewards.push(msg) }
  const startTurn = async (turn = 1) => {
    await fake.listeners.get('agent/inbox/claimed')?.({ agent, message: { id: `u-${turn}`, content: [{ type: 'text', text: 'do work' }] }, turn })
    await fake.listeners.get('agent/request')?.({ agent, turn }, async () => ({}))
  }
  const runTool = async (name, args, callId, turn = 1) => {
    const out = await fake.tools.get(name).execute(args, { agent, callId, signal: new AbortController().signal })
    fake.listeners.get('session/event')?.(session, { type: 'tool/result', data: { turn, message: { toolCallId: callId, content: out.content } } })
    return out
  }
  const stopTurn = async (turn = 1) => {
    await fake.listeners.get('agent/turn-stopping')?.({ agent, turn, signal: new AbortController().signal })
  }
  const finishTurn = async (turn = 1) => {
    const before = activities.length
    fake.listeners.get('session/event')?.(session, Object.freeze({ type: 'turn/end', data: Object.freeze({ turn, reason: Object.freeze({ kind: 'completed' }) }) }))
    await waitFor(() => activities.slice(before).some(a => a.kind === 'turn-outcome' && a.turn === turn))
    return activities.slice(before).find(a => a.kind === 'turn-outcome' && a.turn === turn)
  }
  return { stewards, startTurn, runTool, stopTurn, finishTurn }
}

test('dirty generic UI edit on Sheets URL steers one browser_sheets_read(include:"both") nudge and verifies on read', async t => {
  const { server, url, activities, logEvents } = await startFakeBridge({
    docsMode: false,
    respond: (op, args) => {
      if (op === 'click') {
        return { op: 'click', tab: { id: 5, title: 'Sheet - Google Sheets', url: SHEETS_URL }, changed: true, observed: 'changed', image: { data: 'AA', mimeType: 'image/jpeg', width: 100, height: 100 } }
      }
      if (op === 'sheets' && args.action === 'read') {
        return sheetOpResult('read', 'completed', 'export', { include: args.include ?? 'both', truncated: false, rowOffset: 0, colOffset: 0 })
      }
      return undefined
    },
  })
  t.after(() => {
    for (const c of server.clients) c.terminate()
    server.close()
  })

  const fake = makeHarnessContext()
  applyProvider(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', docsMode: false, sheetsMode: true, requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const life = fakeSession(fake, activities, 'sess-sheets-dirty')
  await life.startTurn(1)
  await life.runTool('browser_click', { label: 4 }, 'c-click-1', 1)

  await life.stopTurn(1)
  assert.equal(life.stewards.length, 1)
  assert.match(life.stewards[0].content[0].text, /browser_sheets_read.*include:"both"/)
  await waitFor(() => logEvents.some(e => e.type === 'sheets.final.check' && e.data?.outcome === 'nudged'))

  // Calling browser_sheets_read clears dirty state cleanly
  await life.runTool('browser_sheets_read', { include: 'both' }, 'c-read-1', 1)
  await life.stopTurn(1)
  const outcome = await life.finishTurn(1)
  assert.equal(outcome.sheetsVerification, 'verified')
  assert.equal(outcome.sheetsVerificationReason, 'full-read')
})

test('completed export-verified Sheets tools and switch_sheet satisfy sheetsFinalCheck without nudging', async t => {
  const { server, url, activities } = await startFakeBridge({
    docsMode: false,
    respond: (op, args) => {
      if (op === 'google' && args.action === 'rename') {
        return { op: 'google', view: 'none', tab: { id: 5, title: 'Renamed - Google Sheets', url: SHEETS_URL }, google: { action: 'rename', app: 'sheets', status: 'renamed', verifiedBy: 'document-title' } }
      }
      if (op === 'sheets') {
        if (args.action === 'structure' && args.operation === 'switch_sheet') {
          return sheetOpResult('structure', 'completed', 'sheet-tab', { operation: 'switch_sheet' })
        }
        return sheetOpResult(args.action, args.action === 'find_replace' ? 'not_found' : 'completed', 'export')
      }
      return undefined
    },
  })
  t.after(() => {
    for (const c of server.clients) c.terminate()
    server.close()
  })

  const fake = makeHarnessContext()
  applyProvider(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', docsMode: false, sheetsMode: true, requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const life = fakeSession(fake, activities, 'sess-sheets-clean')
  await life.startTurn(1)
  await life.runTool('browser_google_rename', { title: 'Renamed' }, 'c-ren', 1)
  await life.runTool('browser_sheets_edit_cell', { cell: 'A1', value: '10' }, 'c-edit', 1)
  await life.runTool('browser_sheets_write_range', { start_cell: 'A2', values: [['x', 'y']] }, 'c-wr', 1)
  await life.runTool('browser_sheets_format', { edits: [{ range: 'A1', bold: true }] }, 'c-fmt', 1)
  await life.runTool('browser_sheets_structure', { operation: 'switch_sheet', target_sheet: 'Summary' }, 'c-sw', 1)
  await life.runTool('browser_sheets_find_replace', { find: 'Nope', replace: 'Y' }, 'c-fr', 1)

  await life.stopTurn(1)
  assert.equal(life.stewards.length, 0)
  const outcome = await life.finishTurn(1)
  assert.equal(outcome.sheetsVerification, 'verified')
  assert.equal(outcome.docsVerification, undefined)
})

test('truncated Sheets read stays dirty, and non-Sheets generic UI edits do not trigger sheetsFinalCheck', async t => {
  const { server, url, activities } = await startFakeBridge({
    docsMode: false,
    respond: (op, args) => {
      if (op === 'click') {
        const targetUrl = args.label === 9 ? OTHER_URL : SHEETS_URL
        return { op: 'click', tab: { id: 5, title: 'Page', url: targetUrl }, changed: true, observed: 'changed', image: { data: 'AA', mimeType: 'image/jpeg', width: 100, height: 100 } }
      }
      if (op === 'sheets' && args.action === 'read') {
        return sheetOpResult('read', 'completed', 'export', { truncated: true, rowOffset: 0, colOffset: 0 })
      }
      return undefined
    },
  })
  t.after(() => {
    for (const c of server.clients) c.terminate()
    server.close()
  })

  const fake = makeHarnessContext()
  applyProvider(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', docsMode: false, sheetsMode: true, requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  // Turn 1: generic click on unrelated page URL does not dirty Sheets check
  const otherOnly = fakeSession(fake, activities, 'sess-other-only')
  await otherOnly.startTurn(1)
  await otherOnly.runTool('browser_click', { label: 9 }, 'c-other', 1)
  await otherOnly.stopTurn(1)
  const otherEnd = await otherOnly.finishTurn(1)
  assert.equal(otherOnly.stewards.length, 0)
  assert.equal(otherEnd.sheetsVerification, undefined)

  // Turn 2: dirty Sheets edit + truncated read still nudges once
  const sheetsTrunc = fakeSession(fake, activities, 'sess-trunc')
  await sheetsTrunc.startTurn(2)
  await sheetsTrunc.runTool('browser_click', { label: 4 }, 'c-sh', 2)
  await sheetsTrunc.runTool('browser_sheets_read', { max_rows: 10 }, 'c-trunc', 2)
  await sheetsTrunc.stopTurn(2)
  assert.equal(sheetsTrunc.stewards.length, 1)
  await sheetsTrunc.stopTurn(2)
  const endAfterOne = await sheetsTrunc.finishTurn(2)
  assert.equal(endAfterOne.sheetsVerification, 'unverified')
  assert.equal(endAfterOne.sheetsVerificationReason, 'read-truncated')
})

test('sheetsFinalCheck skips nudge when no Sheets tab remains open or when awaiting user help', async t => {
  let openTabs = [{ id: 5, title: 'Other', url: OTHER_URL }]
  const { server, url, activities, logEvents } = await startFakeBridge({
    docsMode: false,
    respond: op => {
      if (op === 'tabs.list') return { op: 'tabs.list', tabs: openTabs }
      if (op === 'click') {
        return { op: 'click', tab: { id: 5, title: 'Sheet - Google Sheets', url: SHEETS_URL }, changed: true, observed: 'changed', image: { data: 'AA', mimeType: 'image/jpeg', width: 100, height: 100 } }
      }
      return undefined
    },
  })
  t.after(() => {
    for (const c of server.clients) c.terminate()
    server.close()
  })

  const fake = makeHarnessContext()
  applyProvider(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', docsMode: false, sheetsMode: true, requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const life = fakeSession(fake, activities, 'sess-no-tab')
  await life.startTurn(1)
  await life.runTool('browser_click', { label: 4 }, 'c-click', 1)
  await life.runTool('browser_tabs', {}, 'c-tabs', 1)
  await life.stopTurn(1)
  const endNoTab = await life.finishTurn(1)
  assert.equal(life.stewards.length, 0)
  assert.equal(endNoTab.sheetsVerification, 'unverified')
  assert.equal(endNoTab.sheetsVerificationReason, 'no-sheets-tab')
  await waitFor(() => logEvents.some(e => e.type === 'sheets.final.check' && e.data?.outcome === 'skipped-no-sheets-tab'))

  // Awaiting user via agent_request_help skips nudge even when Sheets tab is open
  openTabs = [{ id: 5, title: 'Sheet - Google Sheets', url: SHEETS_URL }]
  const lifeHelp = fakeSession(fake, activities, 'sess-help')
  await lifeHelp.startTurn(2)
  await lifeHelp.runTool('browser_tabs', {}, 'c-tabs-2', 2)
  await lifeHelp.runTool('browser_click', { label: 4 }, 'c-click-2', 2)
  await lifeHelp.runTool('agent_request_help', { reason: 'Please sign in', category: 'login' }, 'c-help-2', 2)
  await lifeHelp.stopTurn(2)
  const endHelp = await lifeHelp.finishTurn(2)
  assert.equal(lifeHelp.stewards.length, 0)
  assert.equal(endHelp.sheetsVerification, 'unverified')
  assert.equal(endHelp.sheetsVerificationReason, 'awaiting-user')
})
