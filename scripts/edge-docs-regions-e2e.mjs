#!/usr/bin/env node
/**
 * Signed-in live Google Docs check (direct executor, no model) for Docs fixes
 * found in the 2026-12-01 32-item runs:
 *
 *   1. A horizontal-line write block that follows a list block verifies as
 *      `completed`. Live Docs leaves one empty Normal paragraph before the
 *      rule (the list exit paragraph), which used to fail write-verify with
 *      `DOCS_WRITE_VERIFY_FAILED` (2 of 2 live runs).
 *   2. An occurrence ordinal whose text repeats across the page header and the
 *      document body is refused BEFORE any selection or mutation, because
 *      native Find walks the body first while the export lists the header
 *      first (the header was reformatted instead of the title in one live run).
 *      Covered on every entry point: `format_many`, `select_text` (text and
 *      paragraph scope) and the anchored write. A unique body phrase still
 *      formats, which proves the refusal is scoped to cross-region duplicates.
 *   3. A `{blank:true}` block directly before `{page_break:true}` verifies as
 *      `completed`: live Docs keeps the blank paragraph after the break (it
 *      used to report 3/18 verified with everything written).
 *   4. (Recorded, not asserted.) Internal links applied through `format_many`
 *      as `#bookmark=<id>` and `#heading=<id>`: the export comparison is
 *      unit-tested against the live shape (`#<id>`), but the Docs link box
 *      applied a dropdown suggestion or nothing instead of the typed URL, so
 *      this scenario only records what happened for each request.
 *
 * It launches the isolated ~/.cache/crazyagent/docs-profile headless on CDP
 * port 9233 with the unpacked extension, creates ONE disposable document,
 * reads every state independently through the authenticated export, trashes
 * its own document by ID in `finally`, and stops only the browser it started.
 *
 *   node scripts/edge-docs-regions-e2e.mjs [--json out.json]
 *
 * A direct-executor gate: it does not evaluate model decisions.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseDocStructure } from '../extension/sidepanel/docs-structure.js'
import { startEdge } from './model-eval.mjs'

const CDP_PORT = 9233
const DOCS_PROFILE = resolve(homedir(), '.cache', 'crazyagent', 'docs-profile')
const extensionId = (() => {
  const hex = createHash('sha256').update(join(process.cwd(), 'extension')).digest('hex').slice(0, 32)
  return [...hex].map(char => String.fromCharCode(97 + parseInt(char, 16))).join('')
})()
const TITLE_TEXT = 'Region Check Title'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function connect(url) {
  const WebSocket = (await import('ws')).default
  const ws = new WebSocket(url, { maxPayload: 64 * 1024 * 1024 })
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  let seq = 0
  const pending = new Map()
  ws.on('message', data => {
    const message = JSON.parse(data.toString())
    if (!message.id || !pending.has(message.id)) return
    const entry = pending.get(message.id)
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(message.error.message))
    else entry.resolve(message.result)
  })
  return {
    send(method, params = {}) {
      const id = ++seq
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        ws.send(JSON.stringify({ id, method, params }))
      })
    },
    close() { ws.close() },
  }
}

async function evaluate(client, expression) {
  const result = await client.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
  return result.result?.value
}

async function waitFor(client, expression, timeoutMs = 45_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(client, expression)) return
    await sleep(250)
  }
  throw new Error(`Timed out waiting for: ${expression}`)
}

// Port 9233 belongs to this profile only. Never attach to a browser that some
// other process started, and never share the profile with a running Edge.
const portInUse = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(1_000) }).then(() => true, () => false)
if (portInUse) throw new Error(`CDP port ${CDP_PORT} is already in use; refusing to attach to a browser this script did not start`)

const metrics = { executorCalls: 0, refused: 0, failedCalls: 0, exportRequests: 0 }
const evidence = []
const started = Date.now()
let edge
let doc
let docId
let docTarget
let outcome

async function main() {
  edge = await startEdge({ profileDir: DOCS_PROFILE, cdpPort: CDP_PORT, initialUrl: 'https://docs.google.com/', headed: false, loadExtension: true })
  const browser = edge.browser
  const list = async () => (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json()
  const home = (await list()).find(target => target.type === 'page' && /docs\.google\.com|accounts\.google\.com/u.test(target.url))
  assert.ok(home, 'the isolated Docs profile did not open Google Docs')
  const homeClient = await connect(home.webSocketDebuggerUrl)
  await homeClient.send('Runtime.enable')
  const homeState = await evaluate(homeClient, '({url:location.href,text:document.body?.innerText.slice(0,1500)})')
  homeClient.close()
  if (homeState.url.includes('accounts.google.com') || /Sign in\s+to continue to Google Docs/u.test(homeState.text)) {
    throw new Error('AUTH_REQUIRED: the isolated Docs profile is signed out; no document was created or modified')
  }

  const created = await browser.send('Target.createTarget', { url: 'https://docs.google.com/document/create', background: false })
  await sleep(1_500)
  docTarget = (await list()).find(target => target.id === created.targetId)
  assert.ok(docTarget, 'disposable Docs target was created')
  doc = await connect(docTarget.webSocketDebuggerUrl)
  await doc.send('Runtime.enable')
  docId = /\/document\/d\/([^/?#]+)/u.exec(docTarget.url)?.[1]
  await waitFor(doc, `location.pathname.includes('/document/d/') && [document, ...[...document.querySelectorAll('iframe')].map(frame => { try { return frame.contentDocument } catch { return null } }).filter(Boolean)].some(root => root.querySelector('[role="textbox"][aria-label="Document content"]') !== null)`, 60_000)
  docId = await evaluate(doc, `location.pathname.split('/document/d/')[1].split('/')[0]`)

  // The panel page runs as a background tab and exposes the executor module.
  const panelReady = `typeof chrome?.tabs?.query === 'function' && typeof chrome?.runtime?.id === 'string'`
  const createdPanel = await browser.send('Target.createTarget', { url: `chrome-extension://${extensionId}/sidepanel/index.html`, background: true })
  await sleep(1_200)
  const panelTarget = (await list()).find(target => target.id === createdPanel.targetId)
  assert.ok(panelTarget, 'side panel target not found')
  const panel = await connect(panelTarget.webSocketDebuggerUrl)
  await panel.send('Runtime.enable')
  await waitFor(panel, panelReady, 20_000)
  await panel.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  const tabId = await evaluate(panel, `(async () => {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
    return tabs.find(tab => tab.url?.includes('/document/d/${docId}/'))?.id
  })()`)
  assert.ok(tabId, 'active disposable Docs tab id')

  const call = async (op, args) => {
    metrics.executorCalls += 1
    const reply = await evaluate(panel, `(async () => {
      const mod = await import('./browser.js')
      try {
        return { ok: true, result: await mod.execute(${JSON.stringify(op)}, ${JSON.stringify(args)}, { ...mod.DEFAULT_SETTINGS }) }
      } catch (error) {
        return { ok: false, code: error.code, message: error.message, regions: error.regions }
      }
    })()`)
    if (!reply.ok) metrics.refused += 1
    return reply
  }
  // Independent authenticated export, read from the document's own session.
  const readExport = async () => {
    let delay = 2_000
    for (let attempt = 1; ; attempt += 1) {
      metrics.exportRequests += 1
      const exported = await evaluate(doc, `(async () => {
        const response = await fetch('/document/d/' + ${JSON.stringify(docId)} + '/export?format=html', { credentials: 'include' })
        return { status: response.status, body: await response.text() }
      })()`)
      if (exported.status === 200) return exported.body
      if (exported.status !== 429 || attempt >= 5) {
        throw new Error(exported.status === 429
          ? `DOCS_EXPORT_RATE_LIMITED: export still 429 after ${attempt} bounded attempts; stop live runs and wait at least 15 minutes before retrying`
          : `independent authenticated export failed with status ${exported.status}`)
      }
      await sleep(delay)
      delay = Math.min(15_000, delay * 2)
    }
  }
  const refusedWith = async (reply, code, regions) => {
    assert.equal(reply.ok, false, `expected a refusal, got ${JSON.stringify(reply.result?.docs ?? reply).slice(0, 400)}`)
    assert.equal(reply.code, code, reply.message)
    if (regions) assert.deepEqual(reply.regions, regions)
    assert.match(reply.message, /more than one document region/u)
  }

  const title = `crazyAgent Docs Region Check ${new Date().toISOString()}`
  const renamed = await call('docs', { action: 'rename', title })
  assert.equal(renamed.result?.docs?.status, 'renamed', JSON.stringify(renamed))

  // 1. Horizontal line after a checklist: the exact block sequence that failed
  //    write-verify in both live 32-item runs on 2026-12-01.
  const rule = await call('docs', { action: 'write', blocks: [
    { list: 'checklist', items: [{ text: 'Draft complete', checked: true }, { text: 'Review pending' }] },
    { horizontal_line: true },
    { text: 'Section Two', paragraph_style: 'Heading 1' },
  ] })
  assert.equal(rule.ok, true, rule.message)
  assert.equal(rule.result.docs.status, 'completed', JSON.stringify(rule.result.docs))
  assert.equal(rule.result.docs.verifiedCount, 3)
  const ruleBlocks = parseDocStructure(await readExport())
  const shape = ruleBlocks.map(block => block.kind === 'para' ? `${block.style}:${block.text}` : block.kind)
  const lastItem = shape.lastIndexOf('LI:Review pending')
  const ruleIndex = shape.indexOf('hr')
  const headingIndex = shape.indexOf('H1:Section Two')
  assert.ok(lastItem > 0 && ruleIndex > lastItem && headingIndex > ruleIndex, `rule must sit between the checklist and the heading: ${JSON.stringify(shape)}`)
  assert.ok(shape.slice(lastItem + 1, ruleIndex).every(item => item === 'P:'), 'nothing but empty paragraphs may sit between the list and the rule')
  assert.ok(ruleIndex - lastItem - 1 <= 1, 'at most one empty paragraph before the rule')
  evidence.push({ scenario: 'horizontal_line after a checklist', status: rule.result.docs.status, verifiedCount: rule.result.docs.verifiedCount, exportShape: shape.slice(lastItem - 1, headingIndex + 1) })

  // 2. Cross-region duplicate: the page header repeats the Title text.
  const written = await call('docs', { action: 'write', blocks: [
    { text: TITLE_TEXT, paragraph_style: 'Title' },
    { text: `Body paragraph that repeats ${TITLE_TEXT} once.`, paragraph_style: 'Normal text' },
  ] })
  assert.equal(written.ok, true, written.message)
  assert.equal(written.result.docs.status, 'completed', JSON.stringify(written.result.docs))
  const headerMenu = await call('click_role', { path: [{ role: 'menuitem', name: 'Insert' }, { role: 'menuitem', name: 'Page elements' }, { role: 'menuitem', name: 'Header' }] })
  assert.equal(headerMenu.ok, true, headerMenu.message)
  assert.equal(headerMenu.result?.roleClick?.status, 'completed', JSON.stringify(headerMenu.result).slice(0, 400))
  const typed = await call('type', { text: TITLE_TEXT })
  assert.equal(typed.ok, true, typed.message)
  const backInBody = await call('docs', { action: 'select_text', text: 'Body paragraph that repeats' })
  assert.equal(backInBody.ok, true, backInBody.message)

  const before = parseDocStructure(await readExport(), { regions: true })
  const headerCopy = before.find(block => block.region === 'header')
  const titleCopy = before.find(block => block.style === 'TITLE')
  assert.equal(headerCopy?.text, TITLE_TEXT, `page header should hold ${JSON.stringify(TITLE_TEXT)}: ${JSON.stringify(before.map(block => [block.region, block.style, block.text]))}`)
  assert.equal(titleCopy?.text, TITLE_TEXT)
  assert.equal(titleCopy.region, undefined, 'the Title paragraph is body content')
  const marksBefore = before.map(block => [block.region ?? 'body', block.text, (block.runs ?? []).map(run => run.bold === true || run.italic === true)])

  const format = await call('docs', { action: 'format_many', edits: [{ text: TITLE_TEXT, occurrence: 2, bold: true }] })
  await refusedWith(format, 'DOCS_FORMAT_OCCURRENCE_REGION_AMBIGUOUS', { header: 1, body: 2 })
  const paragraphSelect = await call('docs', { action: 'select_text', text: TITLE_TEXT, occurrence: 2, scope: 'paragraph' })
  await refusedWith(paragraphSelect, 'DOCS_PARAGRAPH_REGION_AMBIGUOUS', { header: 1, body: 2 })
  const textSelect = await call('docs', { action: 'select_text', text: TITLE_TEXT, occurrence: 2 })
  await refusedWith(textSelect, 'DOCS_SELECT_REGION_AMBIGUOUS', { header: 1, body: 2 })
  const anchored = await call('docs', { action: 'write', after_text: TITLE_TEXT, occurrence: 2, blocks: [{ text: 'Never typed' }] })
  await refusedWith(anchored, 'DOCS_PARAGRAPH_REGION_AMBIGUOUS', { header: 1, body: 2 })

  const after = parseDocStructure(await readExport(), { regions: true })
  const marksAfter = after.map(block => [block.region ?? 'body', block.text, (block.runs ?? []).map(run => run.bold === true || run.italic === true)])
  assert.deepEqual(marksAfter, marksBefore, 'no copy of the duplicated text was reformatted and nothing was inserted')
  assert.equal(after.some(block => (block.text ?? '').includes('Never typed')), false)

  // Positive control: a phrase that exists in one region only still formats.
  const control = await call('docs', { action: 'format_many', edits: [{ text: `repeats ${TITLE_TEXT} once`, occurrence: 1, italic: true }] })
  assert.equal(control.ok, true, control.message)
  assert.equal(control.result.docs.status, 'completed', JSON.stringify(control.result.docs))
  const controlBlocks = parseDocStructure(await readExport())
  const controlRun = controlBlocks.flatMap(block => block.runs ?? []).find(run => run.text.includes(`repeats ${TITLE_TEXT} once`))
  assert.equal(controlRun?.italic, true, 'the same-region control phrase is italic in the independent export')
  // The Title style is bold by definition; the copy that was wrongly
  // reformatted in the live run is the page header, which must stay plain.
  const headerAfter = after.find(block => block.region === 'header')
  assert.equal(headerAfter.text, TITLE_TEXT)
  assert.equal(headerAfter.runs.every(run => run.bold !== true && run.italic !== true), true, 'the page header copy stays unformatted')

  evidence.push({
    scenario: 'ordinal across page header and body',
    refusals: { format_many: format.code, select_text_paragraph: paragraphSelect.code, select_text_text: textSelect.code, anchored_write: anchored.code },
    regions: format.regions,
    unchangedAfterRefusals: true,
    headerStayedPlain: true,
    sameRegionControl: { status: control.result.docs.status, italicVerifiedByExport: true },
  })

  // 3. A blank directly before a page break: a live 32-item run (2026-12-01)
  //    reported this write as 3/18 verified although every block had landed,
  //    because Docs keeps the blank paragraph after the break.
  const breakWrite = await call('docs', { action: 'write', blocks: [
    { text: 'Break intro paragraph' },
    { blank: true },
    { page_break: true },
    { text: 'Linked Section', paragraph_style: 'Heading 1' },
    { text: 'Bookmark link phrase and heading link phrase sit here.' },
  ] })
  assert.equal(breakWrite.ok, true, breakWrite.message)
  assert.equal(breakWrite.result.docs.status, 'completed', JSON.stringify(breakWrite.result.docs))
  assert.equal(breakWrite.result.docs.verifiedCount, 5)
  const breakBlocks = parseDocStructure(await readExport())
  const breakIndex = breakBlocks.findIndex(block => block.kind === 'pagebreak')
  const breakShape = breakBlocks.slice(breakIndex - 1, breakIndex + 3)
  assert.deepEqual(breakShape.map(block => block.kind === 'para' ? `${block.style}:${block.text}` : block.kind), ['P:Break intro paragraph', 'pagebreak', 'P:', 'H1:Linked Section'], 'the blank paragraph follows the break')
  evidence.push({ scenario: 'blank before a page break', status: breakWrite.result.docs.status, verifiedCount: breakWrite.result.docs.verifiedCount, exportShape: breakShape.map(block => block.kind === 'para' ? `${block.style}:${block.text}` : block.kind) })

  // 4. Internal links through format_many: a live run (2026-12-01) reported
  //    0/3 verified because Drive exports `#bookmark=<id>` as `#<id>` and
  //    `#heading=<id>` as `#<id>` although every edit had landed.
  const anchor = await call('docs', { action: 'select_text', text: 'Linked Section' })
  assert.equal(anchor.ok, true, anchor.message)
  const bookmarked = await call('click_role', { path: [{ role: 'menuitem', name: 'Insert' }, { role: 'menuitem', name: 'Bookmark' }] })
  assert.equal(bookmarked.ok, true, bookmarked.message)
  const anchorHtml = await readExport()
  const anchorAt = anchorHtml.indexOf('Linked Section')
  const window = anchorHtml.slice(Math.max(0, anchorAt - 800), anchorAt + 200)
  const bookmarkIds = [...window.matchAll(/id="(id\.[A-Za-z0-9_-]+)"/gu)].map(match => match[1])
  const headingIds = [...window.matchAll(/<h1[^>]*id="(h\.[A-Za-z0-9_-]+)"/gu)].map(match => match[1])
  const exportedLinks = html => [...html.matchAll(/<a [^>]*href="(#[^"]+)"[^>]*>([^<]{0,60})/gu)].map(match => `${match[2]} → ${match[1]}`)
  const linkEvidence = {
    scenario: 'internal links through format_many',
    bookmarkIds,
    headingIds,
    exportAroundHeading: window.replace(/data:image[^"]{80,}/gu, '…').slice(-420),
    calls: [],
  }
  evidence.push(linkEvidence)
  const bookmarkId = bookmarkIds.at(-1)
  const headingId = headingIds.at(-1)
  assert.ok(bookmarkId && headingId, `bookmark and heading anchors should precede the heading in the export: ${JSON.stringify(linkEvidence.exportAroundHeading)}`)
  for (const edit of [
    { text: 'Bookmark link phrase', link: `#bookmark=${bookmarkId}` },
    { text: 'heading link phrase', link: `#heading=${headingId}` },
  ]) {
    const reply = await call('docs', { action: 'format_many', edits: [edit] })
    const html = await readExport()
    linkEvidence.calls.push({
      requested: edit.link,
      status: reply.result?.docs?.status ?? reply.code,
      failure: reply.result?.docs?.failure,
      message: reply.ok ? undefined : reply.message,
      exportedLinks: exportedLinks(html).filter(link => /link phrase/u.test(link)),
    })
  }
  // Recorded, not asserted: the link box opens a suggestion dropdown while the
  // URL is typed, and live Docs applied a suggestion (the first heading) or
  // nothing instead of the typed internal URL. Making a typed internal link
  // reliable is its own milestone; this run only documents what happens.
  linkEvidence.note = 'Typed internal links are not reliably applied by the Docs link box (suggestion dropdown); export comparison of an applied link is unit-tested against the 2026-12-01 live shape.'
  outcome = { title, documentUrl: docTarget.url, evidence, independentExportVerified: true, refusalsBeforeMutationVerified: true, ruleAfterListVerified: true, blankBeforeBreakVerified: true }
}

// Trash ONLY this run's own document, by its ID, through the File menu path a
// person uses. The positive proof is the "File moved to trash" toast.
async function trashOwnDocument() {
  if (!doc || !docId) return { attempted: false, reason: 'no run document was created' }
  try {
    const url = await evaluate(doc, 'location.href')
    if (!url.includes(`/document/d/${docId}/`)) return { attempted: false, docId, reason: 'document target no longer addresses the run document; nothing was touched' }
    const escape = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }
    await doc.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...escape })
    await doc.send('Input.dispatchKeyEvent', { type: 'keyUp', ...escape })
    await sleep(300)
    if (await evaluate(doc, `/moved to trash|in trash/i.test(document.body.innerText || '')`)) {
      return { attempted: true, docId, trashed: true, verifiedBy: 'already-trashed banner' }
    }
    const click = async (x, y) => {
      // Route input to this run's document tab before driving its menus.
      if (edge?.browser && docTarget) await edge.browser.send('Target.activateTarget', { targetId: docTarget.id }).catch(() => {})
      await doc.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 })
      await sleep(100)
      await doc.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
      await doc.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
    }
    const filePoint = () => evaluate(doc, `(() => {
      const items = [...document.querySelectorAll('[role="menuitem"]')].filter(e => (e.getAttribute('aria-label') || e.textContent || '').trim() === 'File' && e.getBoundingClientRect().width > 0)
      if (items.length !== 1) return null
      const r = items[0].getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()`)
    const trashPoint = () => evaluate(doc, `(() => {
      const items = [...document.querySelectorAll('[role="menuitem"]')].filter(e => /^Move to trash/.test((e.getAttribute('aria-label') || e.textContent || '').trim()) && e.getBoundingClientRect().width > 0)
      if (items.length !== 1) return null
      const r = items[0].getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), disabled: items[0].getAttribute('aria-disabled') === 'true' }
    })()`)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const file = await filePoint()
      if (!file) return { attempted: true, docId, trashed: false, reason: 'File menu control not found' }
      await click(file.x, file.y)
      let candidate = null
      for (let i = 0; i < 15 && !candidate; i += 1) {
        candidate = await trashPoint()
        if (!candidate) await sleep(200)
      }
      if (candidate && !candidate.disabled) {
        await click(candidate.x, candidate.y)
        for (let i = 0; i < 25; i += 1) {
          if (await evaluate(doc, `/moved to trash/i.test(document.body.innerText || '')`)) {
            return { attempted: true, docId, trashed: true, verifiedBy: 'File moved to trash toast' }
          }
          await sleep(200)
        }
        return { attempted: true, docId, trashed: false, reason: 'trash toast never appeared; verify the document manually' }
      }
      await doc.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...escape })
      await doc.send('Input.dispatchKeyEvent', { type: 'keyUp', ...escape })
      await sleep(400)
    }
    return { attempted: true, docId, trashed: false, reason: 'Move to trash menu item not found or still disabled after retries' }
  } catch (error) {
    return { attempted: true, docId, trashed: false, reason: `cleanup error: ${error.message}` }
  }
}

let cleanup
try {
  await main()
} catch (error) {
  outcome = { failed: true, error: error.message, evidence }
  metrics.failedCalls += 1
  process.exitCode = 1
} finally {
  cleanup = await trashOwnDocument()
  try { doc?.close() } catch {}
  await edge?.stop()
  const report = { ...(outcome ?? { failed: true }), durationMs: Date.now() - started, metrics, cleanup }
  const jsonAt = process.argv.indexOf('--json')
  if (jsonAt > 0) writeFileSync(process.argv[jsonAt + 1], `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
  if (!cleanup.trashed) process.exitCode = 1
}
