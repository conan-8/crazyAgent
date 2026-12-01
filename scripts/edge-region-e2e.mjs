#!/usr/bin/env node
/**
 * Real-extension check: a region screenshot of a Docs-like canvas editor shows
 * the requested rectangle, not a blank or a neighbouring part of the page.
 *
 * The fixture (e2e/fixtures/docs-like-canvas.html) copies the layout that
 * matters to captures: a fixed toolbar, a document that never scrolls, and an
 * inner `.kix-appview-editor` scroller (scrolled by 150 px) holding one canvas
 * with solid coloured markers. Each case asks the real executor for a region
 * around some markers, decodes the clean crop in the panel page, and counts
 * pixels per colour, so the verdict comes from the pixels and not from the tool
 * result. This is fixture evidence for the capture path; it is not Google Docs
 * acceptance.
 *
 *   node scripts/edge-region-e2e.mjs            # headed (needs a display)
 *   HEADLESS=1 node scripts/edge-region-e2e.mjs
 *   FIXTURE_REPAINT=resize node scripts/edge-region-e2e.mjs
 *
 * FIXTURE_REPAINT=resize makes the fixture clear its canvas on every window
 * resize event and redraw it 600 ms later (an editor that repaints
 * asynchronously). The script prints how many resize events the fixture saw, so
 * a run shows whether the captures resized the page at all.
 *
 * Needs `ws` resolvable from the repository root and an Edge binary
 * (`microsoft-edge` on PATH, override with EDGE_BIN). It starts its own
 * isolated profile, fixture server, and CDP port. Exit code 0 means every
 * assertion passed.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EDGE_BIN = process.env.EDGE_BIN ?? 'microsoft-edge'
const CDP_PORT = Number(process.env.CDP_PORT ?? (10_000 + process.pid % 20_000))
const CDP = `http://127.0.0.1:${CDP_PORT}`
const USER_DIR = mkdtempSync(join(tmpdir(), 'crazyagent-region-e2e-'))
const FIXTURES = join(ROOT, 'e2e', 'fixtures')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const log = (...parts) => process.stderr.write(`[region-e2e] ${parts.join(' ')}\n`)

const extensionId = (() => {
  const hex = createHash('sha256').update(join(ROOT, 'extension')).digest('hex').slice(0, 32)
  return [...hex].map(char => String.fromCharCode(97 + Number.parseInt(char, 16))).join('')
})()

const types = { '.html': 'text/html', '.js': 'text/javascript' }
const fixtureServer = createServer((request, response) => {
  const path = decodeURIComponent((request.url ?? '/').split('?')[0])
  const file = join(FIXTURES, path === '/' ? 'docs-like-canvas.html' : path)
  if (!existsSync(file) || !statSync(file).isFile()) {
    response.writeHead(404)
    response.end('not found')
    return
  }
  response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' })
  response.end(readFileSync(file))
})
await new Promise(resolve => fixtureServer.listen(0, '127.0.0.1', resolve))
const repaintMode = process.env.FIXTURE_REPAINT === 'resize' ? 'resize' : ''
const fixtureUrl = `http://127.0.0.1:${fixtureServer.address().port}/docs-like-canvas.html${repaintMode ? `?repaint=${repaintMode}` : ''}`

async function json(path) {
  const response = await fetch(`${CDP}${path}`)
  return response.json()
}

async function connect(url) {
  const ws = new WebSocket(url, { maxPayload: 64 * 1024 * 1024 })
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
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
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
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
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}
async function cleanup(code) {
  if (cleanedUp) process.exit(code)
  cleanedUp = true
  // Only the process group this script started is signalled, never a browser by path.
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
    '--window-size=1200,800',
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
  const fixtureTarget = targets.find(target => target.id === fixtureCreated.targetId)
  const panelTarget = targets.find(target => target.id === panelCreated.targetId)
  if (!fixtureTarget || !panelTarget) throw new Error('edge did not expose the fixture and side-panel targets')

  const panel = await connect(panelTarget.webSocketDebuggerUrl)
  await panel.send('Runtime.enable')
  const evaluate = async expression => {
    const result = await panel.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    }
    return result.result?.value
  }
  // No bridge: the panel only supplies the executor module, so the settings
  // point at a dead port and nothing reaches a running companion.
  await evaluate(`chrome.storage.local.set({ 'crazyagent.settings': ${JSON.stringify({
    bridgeUrl: 'ws://127.0.0.1:9/bridge', token: '', captureWidth: 4096, quality: 90, autoCapture: true, showHitboxes: false, paused: false,
  })} })`)
  await browser.send('Target.activateTarget', { targetId: fixtureTarget.id })
  await sleep(800)

  // One debugger lease for the whole run, as in a real turn, so the debugging
  // infobar's viewport change happens before the first measured view.
  assert.equal(await evaluate(`(async () => { const mod = await import('./browser.js'); await mod.beginDebuggerRun(); return 'started' })()`), 'started')
  // The debugging infobar resizes the page shortly after the attach; measure afterwards.
  await sleep(1500)
  // Let any repaint the infobar's resize scheduled finish before the first capture.
  if (repaintMode) await sleep(900)

  const pageInfo = () => evaluate(`(async () => {
    const tabs = await chrome.tabs.query({})
    const tab = tabs.find(item => item.url?.includes('docs-like-canvas.html'))
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: () => {
      const canvas = document.getElementById('page').getBoundingClientRect()
      return {
        dpr: window.devicePixelRatio,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        documentScrolls: document.scrollingElement.scrollHeight > document.scrollingElement.clientHeight + 1,
        innerScrollTop: document.getElementById('editor').scrollTop,
        canvas: { x: canvas.left, y: canvas.top },
        markers: window.__markers,
        repaints: window.__repaints ?? 0,
      }
    } })
    return result
  })()`)
  const geometry = await pageInfo()
  log('geometry:', JSON.stringify(geometry))
  assert.equal(geometry.documentScrolls, false, 'the document itself must not scroll, as in Docs')
  assert.ok(geometry.innerScrollTop > 0, 'the inner scroller is scrolled so page and viewport coordinates differ')
  const marker = name => {
    const m = geometry.markers[name]
    return { x: geometry.canvas.x + m.x, y: geometry.canvas.y + m.y, w: m.w, h: m.h }
  }
  const MARGIN = 20
  const around = names => {
    const boxes = names.map(marker)
    const left = Math.min(...boxes.map(b => b.x)) - MARGIN
    const top = Math.min(...boxes.map(b => b.y)) - MARGIN
    const right = Math.max(...boxes.map(b => b.x + b.w)) + MARGIN
    const bottom = Math.max(...boxes.map(b => b.y + b.h)) + MARGIN
    return { x: Math.round(left), y: Math.round(top), width: Math.round(right - left), height: Math.round(bottom - top) }
  }
  for (const name of ['red', 'blue']) {
    const box = marker(name)
    assert.ok(box.y - MARGIN >= 0 && box.y + box.h + MARGIN <= geometry.viewport.height, `${name} marker row is inside the viewport`)
    assert.ok(box.x - MARGIN >= 0 && box.x + box.w + MARGIN <= geometry.viewport.width, `${name} marker column is inside the viewport`)
  }

  const MARKER_COLORS = { red: [213, 0, 0], blue: [41, 98, 255], orange: [255, 109, 0], purple: [170, 0, 255], toolbarGreen: [0, 200, 83] }
  const regionShot = async region => evaluate(`(async () => {
    const mod = await import('./browser.js')
    const settings = { ...mod.DEFAULT_SETTINGS, captureWidth: 4096 }
    let result
    try {
      result = await mod.execute('snapshot', { scope: 'region', region: ${JSON.stringify(region)}, space: 'css' }, settings)
    } catch (failure) {
      return { ok: false, code: failure?.code, message: String(failure?.message ?? failure) }
    }
    const clean = mod.cleanImageFor(result.image)
    if (!clean) return { ok: false, code: 'NO_CLEAN_IMAGE', message: 'the executor returned no clean crop' }
    const blob = await (await fetch('data:' + clean.mimeType + ';base64,' + clean.data)).blob()
    const bitmap = await createImageBitmap(blob)
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    const context = canvas.getContext('2d')
    context.drawImage(bitmap, 0, 0)
    const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data
    const colors = ${JSON.stringify(MARKER_COLORS)}
    const counts = { white: 0, other: 0 }
    for (const name of Object.keys(colors)) counts[name] = 0
    for (let index = 0; index < pixels.length; index += 4) {
      const r = pixels[index]; const g = pixels[index + 1]; const b = pixels[index + 2]
      if (r > 235 && g > 235 && b > 235) { counts.white += 1; continue }
      let matched = false
      for (const [name, [cr, cg, cb]] of Object.entries(colors)) {
        if (Math.hypot(r - cr, g - cg, b - cb) < 70) { counts[name] += 1; matched = true; break }
      }
      if (!matched) counts.other += 1
    }
    return {
      ok: true,
      capture: result.capture,
      loupe: { width: result.image.width, height: result.image.height },
      crop: { width: bitmap.width, height: bitmap.height },
      total: bitmap.width * bitmap.height,
      counts,
    }
  })()`)

  const cases = [
    { name: 'red marker', region: around(['red']), expect: ['red'] },
    { name: 'blue marker', region: around(['blue']), expect: ['blue'] },
    { name: 'red and blue row', region: around(['red', 'blue']), expect: ['red', 'blue'] },
    { name: 'red marker again', region: around(['red']), expect: ['red'] },
    { name: 'blue marker again', region: around(['blue']), expect: ['blue'] },
    { name: 'red and blue row again', region: around(['red', 'blue']), expect: ['red', 'blue'] },
  ]
  const dpr = geometry.dpr
  const summary = []
  for (const item of cases) {
    const shot = await regionShot(item.region)
    log(`${item.name}:`, JSON.stringify(shot), repaintMode ? `resize events so far: ${(await pageInfo()).repaints}` : '')
    assert.equal(shot.ok, true, `${item.name}: the region snapshot must succeed: ${shot.code} ${shot.message ?? ''}`)
    assert.deepEqual(shot.capture.region, item.region, `${item.name}: the reported region is the requested rectangle`)
    assert.equal(shot.capture.coordGrid.kind, 'region', `${item.name}: the loupe is built`)
    // The crop keeps the device-pixel scale of the viewport capture.
    assert.ok(Math.abs(shot.crop.width - item.region.width * dpr) <= 1, `${item.name}: crop width ${shot.crop.width} is ${item.region.width} CSS px at dpr ${dpr}`)
    assert.ok(Math.abs(shot.crop.height - item.region.height * dpr) <= 1, `${item.name}: crop height ${shot.crop.height} is ${item.region.height} CSS px at dpr ${dpr}`)
    assert.ok(shot.counts.white + shot.counts.other < shot.total, `${item.name}: the crop is not blank`)
    for (const name of Object.keys(MARKER_COLORS)) {
      const expected = item.expect.includes(name)
      const markerPixels = marker('red').w * marker('red').h * dpr * dpr
      if (expected) {
        assert.ok(Math.abs(shot.counts[name] - markerPixels) / markerPixels < 0.06, `${item.name}: ${name} marker shows ${shot.counts[name]} pixels, expected about ${Math.round(markerPixels)}`)
      } else {
        assert.equal(shot.counts[name], 0, `${item.name}: ${name} lies outside the requested rectangle and must not appear`)
      }
    }
    const nonMarkerShare = (shot.counts.other) / shot.total
    assert.ok(nonMarkerShare < 0.03, `${item.name}: only anti-aliased edges may be neither white nor a marker (${(nonMarkerShare * 100).toFixed(2)}%)`)
    summary.push(`${item.name}: ${shot.crop.width}x${shot.crop.height}`)
  }

  // S4a: Multi-region capture crops both red and blue markers from ONE viewport capture
  const multiRegions = [around(['red']), around(['blue'])]
  const multi = await evaluate(`(async () => {
    const mod = await import('./browser.js')
    const settings = { ...mod.DEFAULT_SETTINGS, captureWidth: 4096 }
    const result = await mod.execute('snapshot', { scope: 'region', regions: ${JSON.stringify(multiRegions)}, space: 'css' }, settings)
    const colors = ${JSON.stringify(MARKER_COLORS)}
    const items = []
    for (const entry of result.regions ?? []) {
      const clean = mod.cleanImageFor(entry.image)
      const blob = await (await fetch('data:' + clean.mimeType + ';base64,' + clean.data)).blob()
      const bitmap = await createImageBitmap(blob)
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const ctx = canvas.getContext('2d')
      ctx.drawImage(bitmap, 0, 0)
      const pixels = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data
      const counts = { white: 0, other: 0 }
      for (const name of Object.keys(colors)) counts[name] = 0
      for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i]; const g = pixels[i + 1]; const b = pixels[i + 2]
        if (r > 235 && g > 235 && b > 235) { counts.white += 1; continue }
        let matched = false
        for (const [name, [cr, cg, cb]] of Object.entries(colors)) {
          if (Math.hypot(r - cr, g - cg, b - cb) < 70) { counts[name] += 1; matched = true; break }
        }
        if (!matched) counts.other += 1
      }
      items.push({ index: entry.index, region: entry.region, crop: { width: bitmap.width, height: bitmap.height }, counts })
    }
    return { regionCount: result.capture?.regionCount, items }
  })()`)
  assert.equal(multi.regionCount, 2, 'multi-region returned 2 crops')
  assert.equal(multi.items.length, 2)
  assert.ok(multi.items[0].counts.red > 0 && multi.items[0].counts.blue === 0, 'multi-region[0] isolates red marker')
  assert.ok(multi.items[1].counts.blue > 0 && multi.items[1].counts.red === 0, 'multi-region[1] isolates blue marker')
  summary.push(`multi-region[red,blue]: ${multi.items[0].crop.width}x${multi.items[0].crop.height} + ${multi.items[1].crop.width}x${multi.items[1].crop.height}`)

  const after = await pageInfo()
  assert.equal(await evaluate(`(async () => { const mod = await import('./browser.js'); await mod.endDebuggerRun(); return 'ended' })()`), 'ended')
  console.log('\nPASS: region screenshots of the Docs-like canvas fixture show the requested rectangle (fixture evidence, not Google Docs acceptance).')
  console.log(`dpr ${dpr}; viewport ${geometry.viewport.width}x${geometry.viewport.height}; inner scrollTop ${geometry.innerScrollTop}`)
  if (repaintMode) console.log(`fixture repaint mode ${repaintMode}: ${geometry.repaints} resize event(s) before the captures, ${after.repaints} after the six captures`)
  console.log(summary.join('\n'))
  cleanup(0)
} catch (error) {
  console.error('FAIL:', error)
  cleanup(1)
}
