#!/usr/bin/env node
/**
 * Real-extension fixture check: exercises the real browser.js executor
 * (`googleRename` and all 6 Sheets tools: `read`, `edit_cell`, `write_range`,
 * `format`, `structure`, `find_replace`), real Chrome debugger trusted input,
 * real page probes (`googleWorkspacePageProbe`, `sheetsPageProbe`), and real
 * CSV/XLSX verification against `e2e/fixtures/sheets-like.html` and a local
 * mock export server.
 *
 * This is isolated fixture evidence only; it is not live signed-in Google
 * Sheets acceptance.
 *
 *   HEADLESS=1 node scripts/edge-sheets-e2e.mjs
 *   node scripts/edge-sheets-e2e.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'
import WebSocket from 'ws'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EDGE_BIN = process.env.EDGE_BIN ?? 'microsoft-edge'
const CDP_PORT = Number(process.env.CDP_PORT ?? (10_000 + (process.pid + 137) % 20_000))
const CDP = `http://127.0.0.1:${CDP_PORT}`
const USER_DIR = mkdtempSync(join(tmpdir(), 'crazyagent-sheets-e2e-'))
const FIXTURES = join(ROOT, 'e2e', 'fixtures')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const log = (...parts) => process.stderr.write(`[sheets-e2e] ${parts.join(' ')}\n`)

const extensionId = (() => {
  const hex = createHash('sha256').update(join(ROOT, 'extension')).digest('hex').slice(0, 32)
  return [...hex].map(char => String.fromCharCode(97 + Number.parseInt(char, 16))).join('')
})()

let stagedTestClipboard = ''
let serverState = {
  title: 'Untitled spreadsheet',
  activeGid: '0',
  sheets: [
    { name: 'Sheet1', gid: '0', raw: {}, display: {}, styles: {}, merges: ['C5:D6'], frozen: { rows: 0, columns: 0 }, rowHeights: {}, colWidths: {} },
    { name: 'Summary', gid: '12345', raw: {}, display: {}, styles: {}, merges: [], frozen: { rows: 0, columns: 0 }, rowHeights: {}, colWidths: {} },
    { name: 'Archive', gid: '67890', raw: {}, display: {}, styles: {}, merges: [], frozen: { rows: 0, columns: 0 }, rowHeights: {}, colWidths: {} },
  ],
}

function escapeXml(text) {
  return String(text ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;')
}

function colLetters(n) {
  let rem = n
  let out = ''
  while (rem > 0) {
    out = String.fromCharCode(65 + ((rem - 1) % 26)) + out
    rem = Math.floor((rem - 1) / 26)
  }
  return out
}

function parseCell(ref) {
  const m = /^([A-Z]+)(\d+)$/u.exec(ref)
  if (!m) return null
  let col = 0
  for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64)
  return { col, row: Number(m[2]) }
}

function buildCsv(sheet) {
  let maxRow = 8
  let maxCol = 5
  for (const ref of Object.keys(sheet?.display ?? {})) {
    const p = parseCell(ref)
    if (p) {
      maxRow = Math.max(maxRow, p.row)
      maxCol = Math.max(maxCol, p.col)
    }
  }
  const rows = []
  for (let r = 1; r <= maxRow; r += 1) {
    const cols = []
    for (let c = 1; c <= maxCol; c += 1) {
      const val = String(sheet?.display?.[`${colLetters(c)}${r}`] ?? '')
      cols.push(/[",\n\r]/u.test(val) ? `"${val.replace(/"/gu, '""')}"` : val)
    }
    rows.push(cols.join(','))
  }
  return rows.join('\n')
}

function buildXlsxBuffer(sheets) {
  const utf8 = new TextEncoder()
  const fonts = ['<font><name val="Arial"/><sz val="10"/></font>']
  const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>']
  const borders = ['<border><left/><right/><top/><bottom/></border>']
  const customNumFmts = []
  const xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>']

  const encodeBorderSide = (tag, b) => {
    if (!b || b.style === 'none') return `<${tag}/>`
    const col = b.color ? `<color rgb="FF${escapeXml(b.color.replace('#', '').toUpperCase())}"/>` : ''
    return `<${tag} style="${escapeXml(b.style)}">${col}</${tag}>`
  }

  const registerXf = s => {
    if (!s || Object.keys(s).length === 0) return 0
    const fontId = fonts.length
    fonts.push(`<font>${s.bold ? '<b/>' : ''}${s.italic ? '<i/>' : ''}${s.strikethrough ? '<strike/>' : ''}${s.underline ? '<u/>' : ''}<name val="${escapeXml(s.font ?? 'Arial')}"/><sz val="${s.fontSize ?? 10}"/>${s.color ? `<color rgb="FF${escapeXml(s.color.replace('#', '').toUpperCase())}"/>` : ''}</font>`)
    let fillId = 0
    if (s.fill && s.fill !== 'none') {
      fillId = fills.length
      fills.push(`<fill><patternFill patternType="solid"><fgColor rgb="FF${escapeXml(s.fill.replace('#', '').toUpperCase())}"/></patternFill></fill>`)
    }
    let borderId = 0
    if (s.borders) {
      borderId = borders.length
      borders.push(`<border>${encodeBorderSide('left', s.borders.left)}${encodeBorderSide('right', s.borders.right)}${encodeBorderSide('top', s.borders.top)}${encodeBorderSide('bottom', s.borders.bottom)}</border>`)
    }
    let numFmtId = 0
    if (s.numFmt) {
      numFmtId = 164 + customNumFmts.length
      customNumFmts.push(`<numFmt numFmtId="${numFmtId}" formatCode="${escapeXml(s.numFmt)}"/>`)
    } else if (Number.isInteger(s.numFmtId)) {
      numFmtId = s.numFmtId
    }
    const xfId = xfs.length
    const alignAttrs = [
      s.align ? `horizontal="${escapeXml(s.align)}"` : '',
      s.valign ? `vertical="${escapeXml(s.valign)}"` : '',
      s.wrap ? 'wrapText="1"' : '',
    ].filter(Boolean).join(' ')
    const alignXml = alignAttrs ? `<alignment ${alignAttrs}/>` : ''
    xfs.push(`<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}">${alignXml}</xf>`)
    return xfId
  }

  const entries = [
    {
      name: 'xl/workbook.xml',
      content: `<workbook><sheets>${sheets.map((s, i) => `<sheet name="${escapeXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: `<Relationships>${sheets.map((_s, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`,
    },
  ]

  const worksheetXmls = sheets.map((sheet) => {
    const rowMap = new Map()
    const refs = new Set([...Object.keys(sheet.raw ?? {}), ...Object.keys(sheet.styles ?? {})])
    for (const ref of refs) {
      const p = parseCell(ref)
      if (!p) continue
      const rawVal = sheet.raw?.[ref]
      const dispVal = sheet.display?.[ref] ?? rawVal ?? ''
      const xfId = registerXf(sheet.styles?.[ref])
      const sAttr = xfId > 0 ? ` s="${xfId}"` : ''
      const list = rowMap.get(p.row) ?? []
      if (typeof rawVal === 'string' && rawVal.startsWith('=')) {
        const type = typeof dispVal === 'string' && dispVal.startsWith('#') ? 'e' : 'n'
        list.push(`<c r="${ref}"${sAttr} t="${type}"><f>${escapeXml(rawVal.slice(1))}</f><v>${escapeXml(dispVal)}</v></c>`)
      } else {
        list.push(`<c r="${ref}"${sAttr} t="inlineStr"><is><t>${escapeXml(dispVal)}</t></is></c>`)
      }
      rowMap.set(p.row, list)
    }
    for (const rStr of Object.keys(sheet.rowHeights ?? {})) {
      const r = Number(rStr)
      if (!rowMap.has(r)) rowMap.set(r, [])
    }
    const rowsXml = [...rowMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([rowNum, cells]) => {
        const ht = sheet.rowHeights?.[rowNum] !== undefined ? ` ht="${sheet.rowHeights[rowNum]}"` : ''
        return `<row r="${rowNum}"${ht}>${cells.join('')}</row>`
      })
      .join('')
    const paneXml = sheet.frozen && (sheet.frozen.rows > 0 || sheet.frozen.columns > 0)
      ? `<sheetViews><sheetView><pane state="frozen" xSplit="${sheet.frozen.columns ?? 0}" ySplit="${sheet.frozen.rows ?? 0}"/></sheetView></sheetViews>`
      : ''
    const colsXml = Object.keys(sheet.colWidths ?? {}).length > 0
      ? `<cols>${Object.entries(sheet.colWidths).map(([c, w]) => `<col min="${c}" max="${c}" width="${w}"/>`).join('')}</cols>`
      : ''
    const mergesXml = Array.isArray(sheet.merges) && sheet.merges.length > 0
      ? `<mergeCells count="${sheet.merges.length}">${sheet.merges.map(m => `<mergeCell ref="${escapeXml(m)}"/>`).join('')}</mergeCells>`
      : ''
    return `<worksheet>${paneXml}${colsXml}<sheetData>${rowsXml}</sheetData>${mergesXml}</worksheet>`
  })

  const stylesXml = `<styleSheet>${customNumFmts.length ? `<numFmts count="${customNumFmts.length}">${customNumFmts.join('')}</numFmts>` : ''}<fonts count="${fonts.length}">${fonts.join('')}</fonts><fills count="${fills.length}">${fills.join('')}</fills><borders count="${borders.length}">${borders.join('')}</borders><cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs></styleSheet>`
  entries.push({ name: 'xl/styles.xml', content: stylesXml })
  worksheetXmls.forEach((content, idx) => {
    entries.push({ name: `xl/worksheets/sheet${idx + 1}.xml`, content })
  })

  const localParts = []
  const centralParts = []
  let offset = 0
  for (const entry of entries) {
    const nameBytes = utf8.encode(entry.name)
    const rawBytes = utf8.encode(entry.content)
    const compressed = deflateRawSync(rawBytes)
    const local = Buffer.alloc(30 + nameBytes.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(rawBytes.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    Buffer.from(nameBytes).copy(local, 30)

    const cd = Buffer.alloc(46 + nameBytes.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(8, 10)
    cd.writeUInt32LE(compressed.length, 20)
    cd.writeUInt32LE(rawBytes.length, 24)
    cd.writeUInt16LE(nameBytes.length, 28)
    cd.writeUInt32LE(offset, 42)
    Buffer.from(nameBytes).copy(cd, 46)

    localParts.push(local, compressed)
    centralParts.push(cd)
    offset += local.length + compressed.length
  }
  const cdBuffer = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, cdBuffer, eocd])
}

const types = { '.html': 'text/html', '.js': 'text/javascript' }
const fixtureServer = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1')
  if (request.method === 'POST' && url.pathname === '/_state') {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      serverState = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"ok":true}')
    })
    return
  }
  if (url.pathname === '/_test_clipboard') {
    if (request.method === 'POST') {
      const chunks = []
      request.on('data', chunk => chunks.push(chunk))
      request.on('end', () => {
        stagedTestClipboard = JSON.parse(Buffer.concat(chunks).toString('utf8')).text ?? ''
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"ok":true}')
      })
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ text: stagedTestClipboard }))
    return
  }
  if (request.method === 'GET' && url.pathname === '/export') {
    const format = url.searchParams.get('format')
    if (format === 'csv') {
      const gid = url.searchParams.get('gid') ?? '0'
      const sheet = serverState.sheets.find(s => s.gid === gid) ?? serverState.sheets[0]
      response.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' })
      response.end(buildCsv(sheet))
      return
    }
    if (format === 'xlsx') {
      const zip = buildXlsxBuffer(serverState.sheets)
      response.writeHead(200, { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
      response.end(zip)
      return
    }
    response.writeHead(400)
    response.end('bad format')
    return
  }

  const rel = decodeURIComponent(url.pathname === '/' ? 'sheets-like.html' : url.pathname.slice(1))
  const file = join(FIXTURES, rel)
  if (!existsSync(file) || !statSync(file).isFile()) {
    response.writeHead(404)
    response.end('not found')
    return
  }
  response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' })
  response.end(readFileSync(file))
})
await new Promise(resolveListen => fixtureServer.listen(0, '127.0.0.1', resolveListen))
const origin = `http://127.0.0.1:${fixtureServer.address().port}`
const fixtureUrl = `${origin}/sheets-like.html#gid=0`

async function json(path) {
  const response = await fetch(`${CDP}${path}`)
  return response.json()
}

async function connect(url) {
  const ws = new WebSocket(url, { maxPayload: 64 * 1024 * 1024 })
  await new Promise((resolveOpen, rejectOpen) => {
    ws.once('open', resolveOpen)
    ws.once('error', rejectOpen)
  })
  let seq = 0
  const pending = new Map()
  ws.on('message', data => {
    const message = JSON.parse(data.toString())
    if (message.id && pending.has(message.id)) {
      const entry = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) entry.reject(new Error(`${message.error.code}: ${message.error.message}`))
      else entry.resolve(message.result)
    }
  })
  return {
    send(method, params = {}) {
      const id = ++seq
      return new Promise((resolveSend, rejectSend) => {
        pending.set(id, { resolve: resolveSend, reject: rejectSend })
        ws.send(JSON.stringify({ id, method, params }))
      })
    },
    close() { ws.close() },
  }
}

let edge
let cleanedUp = false
function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise(resolveWait => {
    const timer = setTimeout(() => resolveWait(false), timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolveWait(true)
    })
  })
}
async function cleanup(code) {
  if (cleanedUp) process.exit(code)
  cleanedUp = true
  try { if (edge?.pid) process.kill(-edge.pid, 'SIGTERM') } catch {}
  fixtureServer.close()
  if (!await waitForExit(edge, 2_500)) {
    try { if (edge?.pid) process.kill(-edge.pid, 'SIGKILL') } catch {}
    await waitForExit(edge, 1_000)
  }
  try { rmSync(USER_DIR, { recursive: true, force: true }) } catch {}
  process.exit(code)
}
process.on('SIGINT', () => void cleanup(1))
process.on('SIGTERM', () => void cleanup(1))

try {
  edge = spawn(EDGE_BIN, [
    `--user-data-dir=${USER_DIR}`,
    `--load-extension=${join(ROOT, 'extension')}`,
    `--remote-debugging-port=${CDP_PORT}`,
    '--window-size=1280,820',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    ...(process.env.HEADLESS ? ['--headless=new'] : []),
    'about:blank',
  ], { detached: true, stdio: 'ignore' })

  for (let attempt = 0; attempt < 150; attempt += 1) {
    try { await json('/json/version'); break } catch { await sleep(150) }
  }
  const version = await json('/json/version')
  const browser = await connect(version.webSocketDebuggerUrl)

  const fixtureCreated = await browser.send('Target.createTarget', { url: fixtureUrl })
  await sleep(700)
  const panelCreated = await browser.send('Target.createTarget', {
    url: `chrome-extension://${extensionId}/sidepanel/index.html`,
    background: true,
  })
  await sleep(700)
  const targets = await json('/json')
  const fixtureTarget = targets.find(t => t.id === fixtureCreated.targetId)
  const panelTarget = targets.find(t => t.id === panelCreated.targetId)
  if (!fixtureTarget || !panelTarget) throw new Error('Edge did not expose fixture and sidepanel targets')

  const panel = await connect(panelTarget.webSocketDebuggerUrl)
  await panel.send('Runtime.enable')
  const evaluate = async expression => {
    const result = await panel.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    }
    return result.result?.value
  }
  await evaluate(`chrome.storage.local.set({ 'crazyagent.settings': ${JSON.stringify({
    bridgeUrl: 'ws://127.0.0.1:9/bridge', token: '', captureWidth: 4096, quality: 90, autoCapture: true, showHitboxes: false, paused: false,
  })} })`)
  await browser.send('Target.activateTarget', { targetId: fixtureTarget.id })
  await sleep(700)
  assert.equal(await evaluate(`(async () => { const mod = await import('./browser.js'); await mod.beginDebuggerRun(); return 'started' })()`), 'started')
  await sleep(1200)

  const runExecutor = (fnName, args) => evaluate(`(async () => {
    const mod = await import('./browser.js')
    const origin = ${JSON.stringify(origin)}
    const mapTab = tab => {
      if (!tab) return tab
      const parsed = new URL(tab.url)
      const gid = parsed.hash ? parsed.hash : '#gid=0'
      return { ...tab, url: 'https://docs.google.com/spreadsheets/d/fixture-sheet-1/edit' + gid }
    }
    const io = {
      async getActiveTab(windowId) {
        const tabs = await chrome.tabs.query(windowId === undefined ? { active: true } : { active: true, windowId })
        return mapTab(tabs[0])
      },
      async getTab(tabId) {
        return mapTab(await chrome.tabs.get(tabId))
      },
      async fetchExport(tabUrl, format, opts = {}) {
        const url = new URL(origin + '/export')
        url.searchParams.set('format', format)
        if (format === 'csv') {
          const gid = opts.gid ?? (new URL(tabUrl).hash.replace(/^#gid=/u, '') || '0')
          url.searchParams.set('gid', gid)
        }
        const res = await fetch(url.href)
        if (!res.ok) {
          const err = new Error('Export HTTP ' + res.status)
          err.code = res.status === 403 ? 'SHEETS_EXPORT_PERMISSION' : 'SHEETS_EXPORT_FAILED'
          throw err
        }
        if (format === 'xlsx') return { bytes: await res.arrayBuffer() }
        return { body: await res.text() }
      },
    }
    try {
      const value = await mod[${JSON.stringify(fnName)}](mod.DEFAULT_SETTINGS, ${JSON.stringify(args)}, io)
      return { ok: true, value }
    } catch (error) {
      return { ok: false, code: error?.code, message: String(error?.message ?? error), mutationPossible: error?.mutationPossible }
    }
  })()`)

  const pageState = () => evaluate(`(async () => {
    const tabs = await chrome.tabs.query({})
    const tab = tabs.find(item => item.url?.includes('sheets-like.html'))
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: () => window.__sheetState() })
    return result
  })()`)

  // 1. Production URL guard rejects unmapped http://127.0.0.1 URLs before input.
  const rawGuard = await evaluate(`(async () => {
    const mod = await import('./browser.js')
    try {
      await mod.sheetsEditCell(mod.DEFAULT_SETTINGS, { action: 'edit_cell', cell: 'A1', value: 'Nope' })
      return { ok: true }
    } catch (error) {
      return { ok: false, code: error?.code, mutationPossible: error?.mutationPossible }
    }
  })()`)
  assert.deepEqual(rawGuard, { ok: false, code: 'SHEETS_URL_UNSUPPORTED', mutationPossible: false })
  log('1. production URL guard ok')

  // 2. Shared googleRename on Sheets fixture.
  const renamed = await runExecutor('googleRename', { action: 'rename', title: 'Q4 Budget' })
  assert.equal(renamed.ok, true, JSON.stringify(renamed))
  assert.equal(renamed.value.view, 'none')
  assert.deepEqual(renamed.value.google, { action: 'rename', app: 'sheets', status: 'renamed', verifiedBy: 'document-title', title: 'Q4 Budget' })
  assert.equal((await pageState()).title, 'Q4 Budget - Google Sheets')
  log('2. googleRename ok')

  // 3. Literal cell edit + server state check + zero Ctrl+A outside Formula Bar.
  const lit = await runExecutor('sheetsEditCell', { action: 'edit_cell', cell: 'A1', value: 'Revenue' })
  assert.equal(lit.ok, true, JSON.stringify(lit))
  assert.equal(lit.value.sheets.status, 'completed')
  assert.equal(lit.value.view, 'none')
  assert.equal(serverState.sheets[0].display.A1, 'Revenue')
  assert.equal((await pageState()).ctrlAOutsideFormulaBar, 0)
  log('3. literal edit ok')

  // 4. already_applied short-circuit.
  const already = await runExecutor('sheetsEditCell', { action: 'edit_cell', cell: 'A1', value: 'Revenue' })
  assert.equal(already.ok, true, JSON.stringify(already))
  assert.equal(already.value.sheets.status, 'already_applied')
  log('4. already_applied ok')

  // 5. Numeric values + formula + dependent recalculation on B1 edit.
  for (const [cell, value] of [['B1', '100'], ['B2', '250'], ['B3', '=SUM(B1:B2)']]) {
    const r = await runExecutor('sheetsEditCell', { action: 'edit_cell', cell, value })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.value.sheets.status, 'completed')
  }
  const recalc = await runExecutor('sheetsEditCell', { action: 'edit_cell', cell: 'B1', value: '200' })
  assert.equal(recalc.ok, true, JSON.stringify(recalc))
  assert.deepEqual(recalc.value.sheets.recalculated, [{ cell: 'B3', before: '350', after: '450' }])
  log('5. formula + recalculation ok')

  // 6. Multiline Alt+Enter edit, then Delete-only clear.
  const multi = await runExecutor('sheetsEditCell', { action: 'edit_cell', cell: 'A2', value: 'Line 1\nLine 2' })
  assert.equal(multi.ok, true, JSON.stringify(multi))
  const cleared = await runExecutor('sheetsEditCell', { action: 'edit_cell', cell: 'A2', value: '' })
  assert.equal(cleared.ok, true, JSON.stringify(cleared))
  assert.equal((await pageState()).ctrlAOutsideFormulaBar, 0)
  log('6. multiline + Delete-only clear ok')

  // 7. Cross-sheet edit: visible tab ("Summary") and menu-only tab ("Archive").
  const sumEdit = await runExecutor('sheetsEditCell', { action: 'edit_cell', sheet: 'Summary', cell: 'A1', value: 'Total' })
  assert.equal(sumEdit.ok, true, JSON.stringify(sumEdit))
  assert.equal(serverState.sheets[1].display.A1, 'Total')
  const archEdit = await runExecutor('sheetsEditCell', { action: 'edit_cell', sheet: 'Archive', cell: 'A1', value: '2025' })
  assert.equal(archEdit.ok, true, JSON.stringify(archEdit))
  assert.equal(serverState.sheets[2].display.A1, '2025')
  log('7. cross-sheet edits ok')

  // 8. Merged cell top-left anchor succeeds; interior cell refuses cleanly.
  const mergedOk = await runExecutor('sheetsEditCell', { action: 'edit_cell', sheet: 'Sheet1', cell: 'C5', value: 'Merged' })
  assert.equal(mergedOk.ok, true, JSON.stringify(mergedOk))
  assert.equal(mergedOk.value.sheets.mergedRange, 'C5:D6')
  const mergedBad = await runExecutor('sheetsEditCell', { action: 'edit_cell', cell: 'D6', value: 'Interior' })
  assert.equal(mergedBad.ok, false)
  assert.equal(mergedBad.code, 'SHEETS_MERGED_CELL_INTERIOR')
  assert.equal(mergedBad.mutationPossible, false)
  log('8. merged anchor/interior guard ok')

  // 9. Protected cell returns failed result with screenshot and leaves cell untouched.
  const prot = await runExecutor('sheetsEditCell', { action: 'edit_cell', cell: 'D1', value: 'Blocked' })
  assert.equal(prot.ok, true, JSON.stringify(prot))
  assert.equal(prot.value.sheets.status, 'failed')
  assert.equal(prot.value.sheets.failure.code, 'SHEETS_PROTECTED_CELL')
  assert.ok(prot.value.image?.data)
  log('9. protected cell dialog classification ok')

  // 10. Out-of-bounds cell refuses cleanly before mutation.
  const oob = await runExecutor('sheetsEditCell', { action: 'edit_cell', cell: 'ZZ9999', value: 'OOB' })
  assert.equal(oob.ok, false)
  assert.equal(oob.code, 'SHEETS_CELL_OUT_OF_BOUNDS')
  assert.equal(oob.mutationPossible, false)
  log('10. out-of-bounds refusal ok')

  // 11. M2 sheetsRead: active sheet include:'both', pagination, and inactive sheet read without tab switch.
  const readActive = await runExecutor('sheetsRead', { action: 'read', include: 'both' })
  assert.equal(readActive.ok, true, JSON.stringify(readActive))
  assert.equal(readActive.value.view, 'none')
  assert.equal(readActive.value.sheets.formulas.B3, '=SUM(B1:B2)')
  assert.ok(readActive.value.sheets.merges.includes('C5:D6'))

  const readPaged = await runExecutor('sheetsRead', { action: 'read', range: 'A1:B3', max_rows: 2, max_cols: 1, row_offset: 0, col_offset: 1 })
  assert.equal(readPaged.ok, true, JSON.stringify(readPaged))
  assert.equal(readPaged.value.sheets.truncated, true)
  assert.equal(readPaged.value.sheets.nextRowOffset, 2)
  assert.deepEqual(readPaged.value.sheets.rows, [{ row: 1, cells: ['200'] }, { row: 2, cells: ['250'] }])

  const readSummary = await runExecutor('sheetsRead', { action: 'read', sheet: 'Summary', include: 'values' })
  assert.equal(readSummary.ok, true, JSON.stringify(readSummary))
  assert.equal(readSummary.value.sheets.sheet, 'Summary')
  assert.equal(readSummary.value.sheets.activeSheet, 'Sheet1')
  assert.equal(readSummary.value.sheets.rows[0].cells[0], 'Total')
  log('11. sheetsRead ok')

  // 12. M3 sheetsWriteRange: TSV matrix paste, already_applied, leading ' fallback, sparse edits, and merge refusal.
  await fetch(`${origin}/_test_clipboard`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Item\tQty\nPen\t4' }) })
  const wrMatrix = await runExecutor('sheetsWriteRange', { action: 'write_range', start_cell: 'A7', values: [['Item', 'Qty'], ['Pen', '4']], osStaged: true })
  assert.equal(wrMatrix.ok, true, JSON.stringify(wrMatrix))
  assert.equal(wrMatrix.value.view, 'none')
  assert.equal(wrMatrix.value.sheets.method, 'tsv_paste')
  assert.equal(wrMatrix.value.sheets.writtenCount, 4)

  const wrAlready = await runExecutor('sheetsWriteRange', { action: 'write_range', start_cell: 'A7', values: [['Item', 'Qty'], ['Pen', '4']] })
  assert.equal(wrAlready.ok, true, JSON.stringify(wrAlready))
  assert.equal(wrAlready.value.sheets.status, 'already_applied')

  const wrQuote = await runExecutor('sheetsWriteRange', { action: 'write_range', start_cell: 'E1', values: [["'007", 'Bond']], osStaged: true })
  assert.equal(wrQuote.ok, true, JSON.stringify(wrQuote))
  assert.equal(wrQuote.value.sheets.method, 'cell_stepping')
  assert.equal(serverState.sheets[0].display.E1, '007')

  const wrSparse = await runExecutor('sheetsWriteRange', { action: 'write_range', edits: [{ cell: 'A3', value: 'FindMe' }, { cell: 'A4', value: 'FindMe' }] })
  assert.equal(wrSparse.ok, true, JSON.stringify(wrSparse))
  assert.equal(wrSparse.value.sheets.writtenCount, 2)

  const wrMergeBad = await runExecutor('sheetsWriteRange', { action: 'write_range', edits: [{ cell: 'D6', value: 'Nope' }] })
  assert.equal(wrMergeBad.ok, false)
  assert.equal(wrMergeBad.code, 'SHEETS_MERGED_CELL_INTERIOR')
  log('12. sheetsWriteRange ok')

  // 13. M4 sheetsFormat: styles, GM3 custom hex, OOXML valign=center, custom number format, borders, merge, and already_applied.
  const fmtRes = await runExecutor('sheetsFormat', {
    action: 'format',
    edits: [
      {
        range: 'A1',
        bold: true,
        italic: true,
        fill: '#123456',
        font: 'Roboto',
        font_size: 14,
        align: 'center',
        valign: 'middle',
        wrap: 'wrap',
        borders: { style: 'solid', color: '#000000', sides: ['all'] },
      },
      { range: 'B1', number_format: '$#,##0' },
      { range: 'E6:E7', merge: 'merge_all' },
    ],
  })
  assert.equal(fmtRes.ok, true, JSON.stringify(fmtRes))
  assert.equal(fmtRes.value.sheets.status, 'completed', JSON.stringify(fmtRes.value.sheets))
  assert.equal(fmtRes.value.view, 'none', JSON.stringify(fmtRes.value.sheets))
  assert.equal(fmtRes.value.sheets.formattedCount, 3)

  const fmtAgain = await runExecutor('sheetsFormat', { action: 'format', edits: [{ range: 'A1', bold: true, fill: '#123456', valign: 'middle' }] })
  assert.equal(fmtAgain.ok, true, JSON.stringify(fmtAgain))
  assert.equal(fmtAgain.value.sheets.status, 'already_applied')
  log('13. sheetsFormat ok')

  // 14. M5 sheetsStructure grid operations: freeze, insert/delete/resize rows & cols.
  const stFreeze = await runExecutor('sheetsStructure', { action: 'structure', operation: 'freeze', rows: 1, columns: 1 })
  assert.equal(stFreeze.ok, true, JSON.stringify(stFreeze))
  assert.deepEqual(stFreeze.value.sheets.frozen, { rows: 1, columns: 1 })

  const stInsRow = await runExecutor('sheetsStructure', { action: 'structure', operation: 'insert_rows', index: 7, count: 1, position: 'above' })
  assert.equal(stInsRow.ok, true, JSON.stringify(stInsRow))
  assert.equal(serverState.sheets[0].display.A8, 'Item')

  const stDelRow = await runExecutor('sheetsStructure', { action: 'structure', operation: 'delete_rows', start: 7, end: 7 })
  assert.equal(stDelRow.ok, true, JSON.stringify(stDelRow))
  assert.equal(serverState.sheets[0].display.A7, 'Item')

  const stResizeRow = await runExecutor('sheetsStructure', { action: 'structure', operation: 'resize_rows', start: 1, end: 1, pixels: 48 })
  assert.equal(stResizeRow.ok, true, JSON.stringify(stResizeRow))

  const stInsCol = await runExecutor('sheetsStructure', { action: 'structure', operation: 'insert_columns', index: 5, count: 1, position: 'left' })
  assert.equal(stInsCol.ok, true, JSON.stringify(stInsCol))
  assert.equal(serverState.sheets[0].display.F1, '007')

  const stDelCol = await runExecutor('sheetsStructure', { action: 'structure', operation: 'delete_columns', start: 5, end: 5 })
  assert.equal(stDelCol.ok, true, JSON.stringify(stDelCol))
  assert.equal(serverState.sheets[0].display.E1, '007')

  const stResizeCol = await runExecutor('sheetsStructure', { action: 'structure', operation: 'resize_columns', start: 1, end: 1, pixels: 180 })
  assert.equal(stResizeCol.ok, true, JSON.stringify(stResizeCol))
  log('14. sheetsStructure grid ops ok')

  // 15. M5 sheetsStructure sheet tabs: add, conflict, rename, duplicate, switch, delete.
  const tabAdd = await runExecutor('sheetsStructure', { action: 'structure', operation: 'add_sheet', new_name: 'Q4' })
  assert.equal(tabAdd.ok, true, JSON.stringify(tabAdd))
  assert.ok(tabAdd.value.sheets.sheets.includes('Q4'))

  const tabDupBad = await runExecutor('sheetsStructure', { action: 'structure', operation: 'add_sheet', new_name: 'Q4' })
  assert.equal(tabDupBad.ok, false)
  assert.equal(tabDupBad.code, 'SHEETS_TAB_NAME_CONFLICT')

  const tabRen = await runExecutor('sheetsStructure', { action: 'structure', operation: 'rename_sheet', target_sheet: 'Q4', new_name: 'Q4 Final' })
  assert.equal(tabRen.ok, true, JSON.stringify(tabRen))
  assert.ok(tabRen.value.sheets.sheets.includes('Q4 Final'))

  const tabDup = await runExecutor('sheetsStructure', { action: 'structure', operation: 'duplicate_sheet', target_sheet: 'Summary', new_name: 'Summary Copy' })
  assert.equal(tabDup.ok, true, JSON.stringify(tabDup))

  const tabDel1 = await runExecutor('sheetsStructure', { action: 'structure', operation: 'delete_sheet', target_sheet: 'Summary Copy' })
  assert.equal(tabDel1.ok, true, JSON.stringify(tabDel1))
  const tabDel2 = await runExecutor('sheetsStructure', { action: 'structure', operation: 'delete_sheet', target_sheet: 'Q4 Final' })
  assert.equal(tabDel2.ok, true, JSON.stringify(tabDel2))

  const tabSwitch = await runExecutor('sheetsStructure', { action: 'structure', operation: 'switch_sheet', target_sheet: 'Sheet1' })
  assert.equal(tabSwitch.ok, true, JSON.stringify(tabSwitch))
  assert.equal(tabSwitch.value.sheets.verifiedBy, 'sheet-tab')
  assert.equal(tabSwitch.value.view, 'none')
  log('15. sheetsStructure tab ops ok')

  // 16. M6 sheetsFindReplace: not_found, ambiguous refusal, specific_range, and all_sheets.
  const frArchive = await runExecutor('sheetsEditCell', { action: 'edit_cell', sheet: 'Archive', cell: 'B1', value: 'FindMe' })
  assert.equal(frArchive.ok, true, JSON.stringify(frArchive))
  const backMain = await runExecutor('sheetsStructure', { action: 'structure', operation: 'switch_sheet', target_sheet: 'Sheet1' })
  assert.equal(backMain.ok, true, JSON.stringify(backMain))

  const frMiss = await runExecutor('sheetsFindReplace', { action: 'find_replace', find: 'NO_SUCH_TOKEN', replace: 'X', replace_all: false, scope: 'active_sheet' })
  assert.equal(frMiss.ok, true, JSON.stringify(frMiss))
  assert.equal(frMiss.value.sheets.status, 'not_found')
  assert.equal(frMiss.value.view, 'none')

  const frAmbig = await runExecutor('sheetsFindReplace', { action: 'find_replace', find: 'FindMe', replace: 'Done', replace_all: false, scope: 'active_sheet' })
  assert.equal(frAmbig.ok, false)
  assert.equal(frAmbig.code, 'SHEETS_FIND_AMBIGUOUS')
  assert.equal(frAmbig.mutationPossible, false)

  const frScoped = await runExecutor('sheetsFindReplace', { action: 'find_replace', find: 'FindMe', replace: 'OneDone', replace_all: true, scope: 'specific_range', range: 'A3:A3' })
  assert.equal(frScoped.ok, true, JSON.stringify(frScoped))
  assert.equal(frScoped.value.sheets.replacedCount, 1)
  assert.equal(serverState.sheets[0].display.A3, 'OneDone')
  assert.equal(serverState.sheets[0].display.A4, 'FindMe')

  const frAll = await runExecutor('sheetsFindReplace', { action: 'find_replace', find: 'FindMe', replace: 'AllDone', replace_all: true, scope: 'all_sheets' })
  assert.equal(frAll.ok, true, JSON.stringify(frAll))
  assert.equal(frAll.value.sheets.replacedCount, 2)
  assert.equal(serverState.sheets[0].display.A4, 'AllDone')
  assert.equal(serverState.sheets[2].display.B1, 'AllDone')
  log('16. sheetsFindReplace ok')

  await panel.close()
  await browser.close()
  await cleanup(0)
} catch (error) {
  log('FAILED:', error?.stack ?? String(error))
  await cleanup(1)
}
