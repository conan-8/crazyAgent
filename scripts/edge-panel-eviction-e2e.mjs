#!/usr/bin/env node
/**
 * Isolated real-app eviction regression (no model / running companion).
 *
 * Both UI endpoints are the unmodified sidepanel/index.html + app.js, opened
 * as background extension tabs so they coexist in headless Edge. This tests
 * actual app socket-close wiring, not native toolbar/side-panel presentation.
 * Only the tools client and turn lifecycle frames are synthetic; the Bridge,
 * UI sockets, executor, debugger and page input are real. Observer wrappers
 * forward native WebSocket/debugger calls unchanged, never cancel work.
 *
 * ELECTRON_RUN_AS_NODE=1 /opt/Qoder/qoder scripts/edge-panel-eviction-e2e.mjs
 * CDP_PORT may be assigned by run-e2e-gates; otherwise a free port is chosen.
 * All profiles, ports and credentials are owned by this run. No live defaults.
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { Bridge } from '../companion/bridge.mjs'
import { connectCdp, freePort, listTargets, startEdge, startFixtureServer } from './model-eval.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const extensionHash = createHash('sha256').update(join(ROOT, 'extension')).digest('hex').slice(0, 32)
const EXTENSION_ID = [...extensionHash].map(char => String.fromCharCode(97 + parseInt(char, 16))).join('')
const PANEL_URL = `chrome-extension://${EXTENSION_ID}/sidepanel/index.html`
const FORBIDDEN_PORTS = new Set([9233, 17871, 17872, 17873])
const TOKEN = `panel-eviction-synthetic-${randomUUID()}`
const HOLD_MS = 3_000
// Longer than both the 2.5s app reconnect and the uninterrupted batch, including
// hidden-tab timer throttling. Poll continuously, not only at the endpoint.
const OBSERVE_MS = 6_500
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const cases = []
const pass = name => { cases.push(name); console.log(`PASS ${name}`) }

let scratch, fixture, fixtureStarting, edge, edgeStarting, bridge, bridgeStarting, tools, worker, fixtureTab, panelA, panelB
let cdpPort, stopping = false, cleanupPromise
const cdps = new Set()
const bridgeEvents = []
const toolFrames = []
const toolErrors = []
const ownedPorts = new Set()

function safePort(port) {
  assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535 && !FORBIDDEN_PORTS.has(port), `unsafe port: ${port}`)
  return port
}

async function portFree(port) {
  const server = createServer()
  try {
    await new Promise((resolveListen, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', resolveListen)
    })
    return true
  } catch (error) {
    if (error.code === 'EADDRINUSE') return false
    throw error
  } finally {
    if (server.listening) await new Promise(resolveClose => server.close(resolveClose))
  }
}

function running() {
  assert.equal(stopping, false, 'suite is shutting down')
}

// Unexpected CDP/page errors fail immediately, never become a retry or skip.
async function until(what, predicate, timeoutMs = 12_000, duringCleanup = false) {
  const deadline = Date.now() + timeoutMs
  do {
    if (!duringCleanup) running()
    const value = await predicate()
    if (value) return value
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`)
    await sleep(40)
  } while (true)
}

async function attach(target) {
  running()
  const cdp = await connectCdp(target.webSocketDebuggerUrl)
  if (stopping) { cdp.close(); running() }
  cdps.add(cdp)
  return cdp
}

// Installed before app.js runs. No mocked responses, handler calls, timer
// changes, or AbortController interventions: observe the native APIs only.
const OBSERVER = `(() => {
  if (location.protocol !== 'chrome-extension:') return;
  const probe = window.__evictionProbe = { sockets: [], debugger: [], errors: [] };
  addEventListener('error', e => probe.errors.push(e.message));
  addEventListener('unhandledrejection', e => probe.errors.push(String(e.reason)));
  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    constructor(...args) {
      super(...args);
      const record = { url: String(args[0]), opens: 0, closes: [], frames: [] };
      probe.sockets.push(record);
      this.addEventListener('open', () => record.opens++);
      this.addEventListener('close', e => record.closes.push({ code: e.code, reason: e.reason, at: Date.now() }));
      this.addEventListener('message', e => {
        const frame = JSON.parse(e.data);
        record.frames.push({ type: frame.type, id: frame.id, callId: frame.callId });
      });
    }
  };
  for (const method of ['attach', 'detach', 'sendCommand']) {
    const original = chrome.debugger[method];
    chrome.debugger[method] = function(...args) {
      if (method !== 'sendCommand' || args[1] === 'Input.dispatchKeyEvent') {
        probe.debugger.push({ method, tabId: args[0]?.tabId, command: args[1], params: args[2], at: Date.now() });
      }
      return Reflect.apply(original, this, args);
    };
  }
})()`

async function preparePanel() {
  running()
  const { targetId } = await edge.browser.send('Target.createTarget', { url: 'about:blank', background: true })
  const target = await until('blank panel target', async () => (await listTargets(edge.cdpHttp)).find(t => t.id === targetId))
  const cdp = await attach(target)
  await cdp.send('Page.enable')
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: OBSERVER })
  return cdp
}

async function openPanel(panel) {
  running()
  const navigated = await panel.send('Page.navigate', { url: PANEL_URL })
  assert.equal(navigated.errorText, undefined)
  await until('actual app UI handshake', async () => panel.evaluate(`
    window.__evictionProbe?.sockets.some(s => s.frames.some(f => f.type === 'hello.ok'))
  `))
}

const probe = panel => panel.evaluate('window.__evictionProbe')
// Read the fixture independently of app.js/tool results. A persistent page-CDP
// observer itself marks chrome.debugger.getTargets().attached true, so use the
// real worker's MAIN-world scripting API for readback after bootstrap instead.
async function readFixture(mode = 'state') {
  return worker.evaluate(`(async () => {
    const results = await chrome.scripting.executeScript({
      target: { tabId: ${fixtureTab} }, world: 'MAIN', args: [${JSON.stringify(mode)}],
      func: mode => {
        if (mode === 'reset') {
          window.__resetKeyLog();
          document.getElementById('pad').focus();
          return document.activeElement.id;
        }
        return {
          keys: window.__keyLog, clicks: window.__clickLog,
          down: [...window.__pressedCodes], game: window.__gameState,
          value: document.getElementById('pad').value,
          timeOrigin: performance.timeOrigin, focus: document.activeElement.id
        };
      }
    });
    if (results.length !== 1 || results[0].frameId !== 0) throw new Error('unexpected fixture frame');
    return results[0].result;
  })()`)
}
const pageState = () => readFixture()

function assertKeys(state, codes, value) {
  assert.ok(state.keys.length > 0, 'page recorded input')
  assert.ok(state.keys.every(e => e.isTrusted === true), 'every page key event is trusted')
  assert.deepEqual(state.keys.map(e => [e.type, e.code]), codes.flatMap(code => [['keydown', code], ['keyup', code]]))
  assert.ok(state.keys.every(e => !e.repeat && !e.shift && !e.ctrl && !e.alt && !e.meta), 'no extra repeats/modifiers')
  assert.deepEqual(state.down, [], 'no stuck keys')
  assert.deepEqual(state.clicks, [], 'no collateral clicks')
  assert.deepEqual(state.game, { moves: 1, intakeMoves: 0 })
  assert.equal(state.focus, 'pad')
  assert.equal(state.value, value, 'independent textarea content')
}

const batch = {
  op: 'batch', args: {
    view: 'none', stop_on_error: false,
    actions: [
      { op: 'press_key', args: { key: 'a', hold_ms: HOLD_MS } },
      { op: 'press_key', args: { key: 'b', hold_ms: 150 } },
      { op: 'press_key', args: { key: 'c', hold_ms: 150 } },
    ],
  },
}

function request(id, command = batch) {
  running()
  assert.equal(tools.readyState, WebSocket.OPEN)
  tools.send(JSON.stringify({ v: 1, type: 'browser.command', id, callId: id, command, deadlineAt: Date.now() + 25_000 }))
}

async function resultFor(id) {
  return until(`Bridge result ${id}`, () => {
    assert.deepEqual(toolErrors, [])
    assert.equal(tools.readyState, WebSocket.OPEN, 'tools transport stayed connected')
    return toolFrames.find(f => f.type === 'browser.result' && f.id === id)
  }, 25_000)
}

function startTurn(id) {
  bridge.setTurnId(id)
  assert.equal(bridge.sendToUi({ v: 1, type: 'chat.user', origin: 'remote', turnId: id, text: 'Synthetic fixture turn', imageCount: 0 }), true)
}

async function resetPage() {
  assert.equal(await readFixture('reset'), 'pad')
}

async function run() {
  cdpPort = safePort(process.env.CDP_PORT === undefined ? await freePort() : Number(process.env.CDP_PORT))
  assert.equal(await portFree(cdpPort), true, 'refuse an already-listening CDP port before launching anything')
  running()
  scratch = mkdtempSync(join(tmpdir(), 'ca-panel-eviction-'))
  fixtureStarting = startFixtureServer()
  fixture = await fixtureStarting
  ownedPorts.add(safePort(fixture.port))
  running()
  bridge = new Bridge({
    host: '127.0.0.1', port: 0, token: TOKEN, uiGraceMs: 0,
    log() {}, onChat() { throw new Error('no model/chat requests allowed') }, onNewChat() {},
    onLog: entry => bridgeEvents.push(entry),
  })
  bridgeStarting = bridge.start()
  await bridgeStarting
  ownedPorts.add(safePort(bridge.port))
  assert.equal(ownedPorts.has(cdpPort), false, 'CDP must not share a fixture/Bridge port')
  assert.equal(await portFree(cdpPort), true, 'CDP still free immediately before launch')
  const bridgeUrl = `ws://127.0.0.1:${bridge.port}/bridge`
  const fixtureUrl = `${fixture.baseUrl}/keys.html`
  running()
  ownedPorts.add(cdpPort)
  edgeStarting = startEdge({ profileDir: join(scratch, 'profile'), cdpPort, initialUrl: fixtureUrl, headed: false, loadExtension: true, verbose: false })
  edge = await edgeStarting
  console.log(`isolated Edge ${edge.version.Browser}; CDP=${cdpPort}, Bridge=${bridge.port}, fixture=${fixture.port}`)

  const workerTarget = await until('isolated extension worker', async () => (await listTargets(edge.cdpHttp)).find(t => t.type === 'service_worker' && t.url.includes(EXTENSION_ID)))
  worker = await attach(workerTarget)
  // CDP exposes the worker before Chrome installs its extension APIs. Treat
  // only this explicit not-yet-ready state as false; evaluation errors fail.
  await until('worker storage API', () => worker.evaluate('typeof globalThis.chrome?.storage?.local?.set === "function"'))
  assert.equal((await listTargets(edge.cdpHttp)).some(t => t.url.startsWith(PANEL_URL)), false, 'no panels before isolated configuration')
  assert.equal(bridge.hasUi(), false)
  // A fresh worker has an empty token and cannot connect to the default service.
  // Configure its OWN storage before either app is loaded, with our synthetic token.
  assert.equal(await worker.evaluate(`(async () => {
    const old = await chrome.storage.local.get('crazyagent.settings');
    if (old['crazyagent.settings']?.token) throw new Error('profile is not fresh');
    const settings = ${JSON.stringify({ bridgeUrl, token: TOKEN, autoCapture: false, paused: false, captureWidth: 1280, quality: 72, showHitboxes: false })};
    await chrome.storage.local.set({ 'crazyagent.settings': settings, 'crazyagent.disclaimerPending': false });
    const stored = (await chrome.storage.local.get('crazyagent.settings'))['crazyagent.settings'];
    return stored.bridgeUrl === settings.bridgeUrl && stored.token === settings.token;
  })()`), true)

  const pageTarget = await until('keys fixture', async () => (await listTargets(edge.cdpHttp)).find(t => t.url === fixtureUrl))
  const bootstrapPage = await attach(pageTarget)
  await until('fixture ready', () => bootstrapPage.evaluate('typeof window.__resetKeyLog === "function"'))
  bootstrapPage.close()
  fixtureTab = await worker.evaluate(`(async () => (await chrome.tabs.query({})).find(t => t.url === ${JSON.stringify(fixtureUrl)})?.id)()`)
  assert.ok(Number.isInteger(fixtureTab))
  const isDetached = () => worker.evaluate(`(async () => {
    const target = (await chrome.debugger.getTargets()).find(t => t.tabId === ${fixtureTab});
    if (!target) throw new Error('fixture debugger target disappeared');
    return target.attached === false;
  })()`)
  await until('fixture CDP observer detached before measuring extension attachments', isDetached)
  panelA = await preparePanel()
  panelB = await preparePanel() // stays blank until the first keydown is observed
  await openPanel(panelA)
  await until('panel A owns Bridge', () => bridge.executorHost() === 'panel')
  const ownerA = bridge.ui
  await edge.browser.send('Target.activateTarget', { targetId: pageTarget.id })
  await resetPage()

  tools = new WebSocket(bridgeUrl, { handshakeTimeout: 5_000 })
  tools.on('message', data => toolFrames.push(JSON.parse(data.toString())))
  tools.on('error', error => toolErrors.push(error.message))
  await until('tools WebSocket', () => { assert.deepEqual(toolErrors, []); return tools.readyState === WebSocket.OPEN })
  tools.send(JSON.stringify({ v: 1, type: 'hello', role: 'tools', token: TOKEN, version: 1 }))
  await until('tools hello.ok', () => toolFrames.some(f => f.type === 'hello.ok'))

  startTurn('positive-control')
  const positiveStart = Date.now()
  request('positive-control')
  const positiveResult = await resultFor('positive-control')
  assert.equal(positiveResult.ok, true, JSON.stringify(positiveResult.error))
  const positiveMs = Date.now() - positiveStart
  const positiveState = await pageState()
  assertKeys(positiveState, ['KeyA', 'KeyB', 'KeyC'], 'abc')
  assert.ok(positiveState.keys[1].t - positiveState.keys[0].t >= HOLD_MS - 150, 'positive control actually held its first key')
  assert.ok((await probe(panelA)).debugger.some(e => e.method === 'attach' && e.tabId === fixtureTab), 'observer sees real debugger attachment')
  assert.ok(positiveMs < OBSERVE_MS, 'observation window must exceed measured uninterrupted batch duration')
  assert.equal(bridge.ui, ownerA)
  bridge.sendToUi({ v: 1, type: 'chat.done', text: 'Fixture complete' })
  await until('normal turn debugger cleanup', isDetached)
  pass('uninterrupted real-panel batch: three ordered trusted key pairs and textarea abc')

  await resetPage()
  startTurn('eviction')
  const debuggerBefore = (await probe(panelA)).debugger.length
  const replacementsBefore = bridgeEvents.filter(e => e.frame.type === 'bridge.ui.replaced').length
  request('eviction')
  const first = await until('first trusted keydown on the page', async () => {
    const state = await pageState()
    return state.keys.length ? state : null
  })
  assert.equal(first.keys.length, 1, 'evict while the first key is still down, not between completed actions')
  assert.deepEqual([first.keys[0].type, first.keys[0].code, first.keys[0].isTrusted], ['keydown', 'KeyA', true])
  assert.deepEqual(first.down, ['KeyA'])
  await openPanel(panelB) // genuine UI hello causes Bridge's real 4000 eviction
  await until('panel B owns Bridge', () => bridge.ui !== ownerA && bridge.executorHost() === 'panel')
  const ownerB = bridge.ui
  const closedA = await until('native replacement close event on A', async () => (await probe(panelA)).sockets[0]?.closes[0])
  assert.equal(closedA.code, 4000)
  assert.equal(closedA.reason, 'replaced by another side panel')
  assert.ok(closedA.at >= first.timeOrigin + first.keys[0].t - 5)
  assert.ok(closedA.at - first.timeOrigin - first.keys[0].t < HOLD_MS - 250, 'replacement reached A during the timed hold')
  const interrupted = await resultFor('eviction')
  assert.equal(interrupted.ok, false)
  assert.equal(interrupted.error?.code, 'SIDE_PANEL_CLOSED')
  await until('trusted keyUp cleanup', async () => (await pageState()).keys.some(e => e.type === 'keyup'))
  await until('evicted panel debugger detached', isDetached)
  const cancelledState = await pageState()
  assertKeys(cancelledState, ['KeyA'], 'a')
  assert.ok(cancelledState.timeOrigin + cancelledState.keys[1].t >= closedA.at - 5, 'keyup follows socket close')
  assert.ok(cancelledState.keys[1].t - cancelledState.keys[0].t < HOLD_MS - 100, 'abort releases before natural hold completion')
  pass('genuine 4000 eviction during held key: trusted keyUp, no b/c input or stuck keys')

  const observedSince = Date.now()
  do {
    assert.equal(bridge.ui, ownerB, 'replacement ownership must never switch back')
    assert.equal(bridge.hasUi(), true)
    assert.deepEqual(await pageState(), cancelledState, 'cancelled batch must produce no later page effects')
    assert.equal(await isDetached(), true, 'cancelled command must not reattach a debugger')
    const a = await probe(panelA)
    const b = await probe(panelB)
    assert.deepEqual(a.errors, [])
    assert.deepEqual(b.errors, [])
    assert.equal(a.sockets.length, 1, 'evicted app must not construct a reconnect socket')
    assert.equal(b.sockets.length, 1)
    assert.deepEqual(b.sockets[0].closes, [])
    const commandTrace = a.debugger.slice(debuggerBefore)
    assert.ok(commandTrace.some(e => e.method === 'sendCommand' && e.params.type === 'keyUp'), 'native debugger keyUp was attempted')
    assert.ok(commandTrace.some(e => e.method === 'detach'), 'actual app cleanup detached')
    assert.equal(commandTrace.filter(e => e.method === 'attach' && e.at >= closedA.at).length, 0, 'no debugger attach after the replacement close')
    assert.equal(a.sockets[0].frames.filter(f => f.type === 'browser.command' && f.id === 'eviction').length, 1)
    assert.equal(b.sockets[0].frames.some(f => f.id === 'eviction'), false, 'cancelled command is never replayed to B')
    assert.equal(a.sockets[0].frames.some(f => f.type === 'browser.cancel'), false, 'socket-close handler, not browser.cancel, cancels A')
    assert.equal(bridgeEvents.filter(e => e.frame.type === 'bridge.ui.replaced').length, replacementsBefore + 1)
    await sleep(100)
  } while (Date.now() - observedSince < OBSERVE_MS)
  assert.match(await panelA.evaluate('document.getElementById("banner-text").textContent'), /Another crazyAgent panel took over the bridge/)
  pass(`replacement owns Bridge for ${OBSERVE_MS}ms beyond cleanup; no reconnect, replay or debugger reattach`)

  await resetPage()
  startTurn('replacement-control')
  request('replacement-control')
  assert.equal((await resultFor('replacement-control')).ok, true)
  assertKeys(await pageState(), ['KeyA', 'KeyB', 'KeyC'], 'abc')
  assert.equal(bridge.ui, ownerB)
  assert.equal((await probe(panelA)).debugger.filter(e => e.method === 'attach' && e.at >= closedA.at).length, 0)
  bridge.sendToUi({ v: 1, type: 'chat.done', text: 'Fixture complete' })
  await until('replacement turn cleanup', isDetached)
  assert.equal(toolFrames.filter(f => f.type === 'browser.result').length, 3)
  assert.deepEqual(toolErrors, [])
  pass('replacement real app executes its own trusted multi-step batch without reviving A')
}

function cleanup() {
  if (cleanupPromise) return cleanupPromise
  stopping = true
  cleanupPromise = (async () => {
    // Join acquisitions on signal/startup failure; never lose a late resource.
    if (fixtureStarting) fixture = await fixtureStarting.catch(() => null)
    if (bridgeStarting) await bridgeStarting.catch(() => {})
    if (edgeStarting) edge = await edgeStarting.catch(() => null)
    tools?.terminate()
    for (const cdp of cdps) cdp.close()
    // Bridge.stop does not itself terminate connected peers.
    for (const socket of bridge?.wss?.clients ?? []) socket.terminate()
    const stopped = await Promise.allSettled([edge?.stop(), bridge?.stop(), fixture?.close()])
    if (scratch) rmSync(scratch, { recursive: true, force: true })
    const failures = stopped.filter(result => result.status === 'rejected').map(result => result.reason)
    if (failures.length) throw new AggregateError(failures, 'owned-resource cleanup failed')
  })()
  return cleanupPromise
}

async function main() {
  // Deliberately fail after all behavior checks with a unique sentinel, then
  // independently check the same finally cleanup used by any assertion error.
  // No arbitrary error is accepted as this expected cleanup-path failure.
  const expectedFailure = new Error('intentional cleanup-path probe')
  let failure
  try {
    await run()
    throw expectedFailure
  } catch (error) {
    failure = error
  } finally {
    await cleanup()
  }
  for (const port of ownedPorts) await until(`owned port ${port} released`, () => portFree(port), 5_000, true)
  if (edge) assert.notEqual(edge.child.exitCode ?? edge.child.signalCode, null, 'owned Edge process exited')
  if (scratch) assert.equal(existsSync(scratch), false, 'throwaway profile removed even on failure')
  if (failure !== expectedFailure) throw failure
  pass('intentional failure path removes owned profile, exits owned Edge and releases all three ports')
  console.log(`\n${cases.length} panel eviction checks passed (two real app tabs; no model/native sidebar UI acceptance)`)
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void cleanup().then(() => process.exit(1), error => { console.error(error); process.exit(1) })
  })
}
main().catch(error => {
  console.error(`FAILED after ${cases.length} checks: ${error.stack ?? error}`)
  process.exitCode = 1
})
