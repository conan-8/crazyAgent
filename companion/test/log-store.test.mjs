import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync, strFromU8 } from 'fflate'
import { LogStore } from '../log-store.mjs'

const SECRET = 'secret-token-value'
const IMAGE_BYTES = Buffer.from('fake-jpeg-bytes-for-log-test')
const IMAGE_B64 = IMAGE_BYTES.toString('base64')

async function makeStore(t) {
  const root = await mkdtemp(join(tmpdir(), 'crazyagent-log-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dshHome = join(root, '.dsh-home')
  const sessionId = 'session-test'
  const sessionDir = join(dshHome, 'sessions', '--project--', sessionId)
  await mkdir(sessionDir, { recursive: true })
  await writeFile(join(sessionDir, 'session.v4.jsonl'), '{"type":"session"}\n{"type":"assistant/message"}\n')
  const store = new LogStore({
    root: join(root, 'logs'),
    runId: 'run-test',
    secret: SECRET,
    meta: {
      provider: 'test-provider',
      model: 'test-model',
      dshHome,
      bridgeUrl: 'ws://127.0.0.1:1/bridge',
      companionVersion: '0.1.0',
      patchFile: '/tmp/browser.patch.yml',
    },
  })
  await store.init()
  return { store, root, sessionId, sessionDir }
}

test('records, redacts, saves screenshots, and exports a bundle', async t => {
  const { store, sessionId } = await makeStore(t)
  store.sessionStart(sessionId)
  store.updateContext({ extensionVersion: '0.1.0', userAgent: 'test-agent', settings: { tokenLength: 18 } })
  store.turnStart('turn-1', 'What is on this page?', { autoCapture: true, provider: 'test-provider', model: 'test-model' })

  store.recordBridge({
    direction: 'in',
    role: 'ui',
    frame: {
      v: 1,
      type: 'log.event',
      event: {
        source: 'extension',
        type: 'settings.save',
        severity: 'info',
        time: Date.now(),
        data: { bridgeUrl: 'ws://127.0.0.1:1/bridge', token: SECRET, tokenLength: 18, apiKey: 'sk-or-v1-test-secret', note: `token ${SECRET}` },
      },
    },
  })

  store.recordBridge({
    direction: 'out',
    role: 'ui',
    frame: {
      v: 1,
      type: 'browser.command',
      id: 'cmd-1',
      callId: 'call-1',
      turnId: 'turn-1',
      command: { op: 'snapshot', args: { detail: 'normal' } },
    },
  })
  store.recordBridge({
    direction: 'in',
    role: 'ui',
    frame: {
      v: 1,
      type: 'browser.result',
      id: 'cmd-1',
      callId: 'call-1',
      turnId: 'turn-1',
      ok: true,
      result: {
        op: 'snapshot',
        tab: { id: 1, title: 'Test page', url: 'https://example.com/report?token=hidden&x=1' },
        viewport: { width: 100, height: 100, dpr: 1 },
        scroll: { y: 0, maxY: 200, container: 'document' },
        image: { data: IMAGE_B64, mimeType: 'image/jpeg', width: 10, height: 10, bytes: IMAGE_BYTES.length, cssPerImagePixel: 10 },
        captureMs: 12,
        encodeMs: 3,
        totalMs: 20,
      },
    },
  })

  store.assistant('turn-1', 'The page says ALPHA-MARKER.')
  store.toolCall('turn-1', { callId: 'call-1', name: 'browser_screenshot', args: { detail: 'normal' } })
  store.toolResult('turn-1', { callId: 'call-1', ok: true, text: 'tab 1 Test page', durationMs: 25 })
  store.turnEnd('turn-1', {
    ok: true,
    finalText: 'The page says ALPHA-MARKER.',
    timings: { totalMs: 1234, autoCaptureMs: 20, firstEventMs: 50, toolCalls: 1 },
    usage: { inputTokens: 100, outputTokens: 10 },
  })
  await store.flush()

  const events = await readFile(store.eventsPath, 'utf8')
  assert.ok(!events.includes(SECRET), 'pairing token must not be in events.jsonl')
  assert.ok(!events.includes('sk-or-v1-test-secret'), 'OpenRouter key must not be in events.jsonl')
  assert.ok(!events.includes(IMAGE_B64), 'inline image base64 must not be in events.jsonl')
  assert.ok(events.includes('[redacted]'))
  assert.ok(events.includes('ALPHA-MARKER'))
  assert.ok(events.includes('inline-image-data') === false, 'browser result image was replaced before generic sanitize')

  assert.equal(store.screenshotFiles.length, 1)
  const screenshotPath = join(store.screenshotsDir, store.screenshotFiles[0].name)
  assert.ok(existsSync(screenshotPath))
  assert.deepEqual(await readFile(screenshotPath), IMAGE_BYTES)

  const summary = store.summary()
  assert.match(summary, /What is on this page\?/)
  assert.match(summary, /ALPHA-MARKER/)
  assert.match(summary, /screenshots\//)
  assert.match(summary, /browser_screenshot/)
  assert.match(summary, /Test page/)

  const stats = store.stats()
  assert.ok(stats.events >= 8)
  assert.equal(stats.screenshots, 1)
  assert.equal(stats.turns, 1)

  const exported = await store.exportBundle({ includeScreenshots: true, includeSession: true })
  assert.equal(exported.ok, true)
  assert.equal(exported.inline, true)
  assert.ok(exported.base64.length > 0)
  const files = unzipSync(Buffer.from(exported.base64, 'base64'))
  assert.ok(files['summary.md'])
  assert.ok(files['events.jsonl'])
  assert.ok(files['summary.json'])
  assert.ok(files['environment.json'])
  assert.ok(files['manifest.json'])
  assert.ok(files['dsh-session.jsonl'])
  assert.ok(Object.keys(files).some(name => name.startsWith('screenshots/')))

  const exportedSummary = strFromU8(files['summary.md'])
  assert.match(exportedSummary, /ALPHA-MARKER/)
  const exportedManifest = JSON.parse(strFromU8(files['manifest.json']))
  assert.equal(exportedManifest.runId, 'run-test')
  assert.equal(exportedManifest.stats.screenshots, 1)
  assert.ok(!JSON.stringify(exportedManifest).includes(SECRET))
  assert.ok(!strFromU8(files['events.jsonl']).includes(SECRET))

  await store.close()
  const finalEvents = await readFile(store.eventsPath, 'utf8')
  assert.ok(finalEvents.includes('run.stop'))
})

test('a user-aborted turn records TURN_STOPPED, not TURN_FAILED', async t => {
  const { store, sessionId } = await makeStore(t)
  store.sessionStart(sessionId)
  store.turnStart('turn-3', 'stop me', {})
  store.turnEnd('turn-3', { ok: false, aborted: true, reason: 'user', timings: { totalMs: 42 } })
  await store.flush()
  const events = await readFile(store.eventsPath, 'utf8')
  assert.ok(events.includes('TURN_STOPPED'), 'aborted turn should emit TURN_STOPPED')
  assert.ok(!events.includes('TURN_FAILED'), 'aborted turn must not be reported as a failure')
  const summary = store.summary()
  assert.match(summary, /stopped by user/i)
  await store.close()
})

test('omits screenshots and the DSH session when asked', async t => {
  const { store, sessionId } = await makeStore(t)
  store.sessionStart(sessionId)
  store.turnStart('turn-2', 'hello', {})
  store.recordBridge({
    direction: 'in',
    role: 'ui',
    frame: {
      v: 1,
      type: 'browser.result',
      id: 'cmd-2',
      turnId: 'turn-2',
      ok: false,
      error: { code: 'PROTECTED_PAGE', message: 'Chrome blocks screenshots here' },
    },
  })
  store.turnEnd('turn-2', { ok: false, error: 'no capture', timings: { totalMs: 20 } })
  await store.flush()
  const exported = await store.exportBundle({ includeScreenshots: false, includeSession: false })
  const files = unzipSync(Buffer.from(exported.base64, 'base64'))
  assert.ok(!Object.keys(files).some(name => name.startsWith('screenshots/')))
  assert.ok(!Object.keys(files).some(name => name.startsWith('dsh-session')))
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  assert.equal(manifest.includeScreenshots, false)
  assert.equal(manifest.includeSession, false)
  const summary = strFromU8(files['summary.md'])
  assert.match(summary, /PROTECTED_PAGE|no capture|TURN_FAILED/)
})

/* ---- D4 part 2: browser-result dedup + frame.in summarization ---- */

async function readEvents(store) {
  await store.flush()
  const text = await readFile(store.eventsPath, 'utf8')
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line))
}

async function makeStoreFullFrames(t, full) {
  const prev = process.env.CRAZYAGENT_LOG_FULL_FRAMES
  if (full) process.env.CRAZYAGENT_LOG_FULL_FRAMES = '1'
  else delete process.env.CRAZYAGENT_LOG_FULL_FRAMES
  try {
    return await makeStore(t)
  } finally {
    if (prev === undefined) delete process.env.CRAZYAGENT_LOG_FULL_FRAMES
    else process.env.CRAZYAGENT_LOG_FULL_FRAMES = prev
  }
}

const LABELS = Array.from({ length: 30 }, (_, k) => ({ id: k, role: 'button', name: `Control ${k}` }))

/** The same synthetic busy turn fed to two stores (full vs dedup logging). */
function feedBusyTurn(store, activityCount) {
  store.turnStart('turn-busy', 'do many things', {})
  for (let i = 0; i < activityCount; i += 1) {
    store.recordBridge({
      direction: 'in',
      role: 'tools',
      frame: { v: 1, type: 'activity', activity: { kind: i % 2 ? 'text' : 'reasoning', text: `chunk ${i} ${'x'.repeat(40)}` } },
    })
  }
  for (let i = 0; i < 10; i += 1) {
    const id = `cmd-${i}`
    const callId = `call-${i}`
    const command = { op: 'click', args: { label: i } }
    const result = { op: 'click', labels: LABELS, changed: true, trusted: true }
    store.recordBridge({ direction: 'in', role: 'tools', frame: { v: 1, type: 'browser.command', id, callId, turnId: 'turn-busy', command } })
    store.recordBridge({ direction: 'out', role: 'ui', frame: { v: 1, type: 'browser.command', id, callId, turnId: 'turn-busy', command } })
    store.recordBridge({ direction: 'in', role: 'ui', frame: { v: 1, type: 'browser.result', id, callId, turnId: 'turn-busy', ok: true, result } })
    store.recordBridge({ direction: 'out', role: 'tools', frame: { v: 1, type: 'browser.result', id, callId, turnId: 'turn-busy', ok: true, result } })
    store.toolCall('turn-busy', { callId, name: 'browser_click', args: { label: i } })
    store.toolResult('turn-busy', { callId, ok: true, text: `clicked ${i}`, durationMs: 5 })
  }
  store.turnEnd('turn-busy', { ok: true, finalText: 'DONE', timings: { totalMs: 5000, toolCalls: 10 }, usage: { inputTokens: 1000, outputTokens: 200 } })
}

const METRIC_TYPES = new Set(['tool.call', 'tool.result', 'turn.end', 'bridge.command.error', 'signal'])

test('a busy turn logs >=5x fewer lines while every metric event stays identical', async t => {
  const full = await makeStoreFullFrames(t, true)
  const dedup = await makeStoreFullFrames(t, false)
  feedBusyTurn(full.store, 500)
  feedBusyTurn(dedup.store, 500)
  await full.store.close()
  await dedup.store.close()
  const fullEvents = await readEvents(full.store)
  const dedupEvents = await readEvents(dedup.store)

  assert.ok(fullEvents.length / dedupEvents.length >= 5,
    `expected >=5x fewer lines: full=${fullEvents.length} dedup=${dedupEvents.length}`)

  // The metrics source events are byte-identical between the two formats.
  const fullMetrics = fullEvents.filter(e => METRIC_TYPES.has(e.type)).map(e => ({ type: e.type, callId: e.callId, data: e.data }))
  const dedupMetrics = dedupEvents.filter(e => METRIC_TYPES.has(e.type)).map(e => ({ type: e.type, callId: e.callId, data: e.data }))
  assert.deepEqual(dedupMetrics, fullMetrics)

  // frame.in: full logs one line per frame; dedup logs only summaries totaling 500.
  assert.equal(fullEvents.filter(e => e.type === 'frame.in').length, 500)
  assert.equal(dedupEvents.filter(e => e.type === 'frame.in').length, 0)
  const summaries = dedupEvents.filter(e => e.type === 'frame.in.summary')
  assert.ok(summaries.length >= 1)
  assert.equal(summaries.reduce((n, e) => n + e.data.frames, 0), 500)
  assert.ok(summaries.every(e => Array.isArray(e.data.byType) && e.data.bytes > 0))

  // browser.result: one full copy (with labels) per commandId, the rest references.
  const fullResults = dedupEvents.filter(e => e.type === 'browser.result' && e.data.result)
  const refResults = dedupEvents.filter(e => e.type === 'browser.result' && e.data.resultRef)
  assert.equal(fullResults.length, 10)
  assert.equal(refResults.length, 10)
  assert.ok(fullResults.every(e => e.data.result.labels.length === 30))
  assert.ok(refResults.every(e => e.data.result === undefined && typeof e.data.resultRef === 'string'))
  assert.deepEqual(new Set(refResults.map(e => e.data.resultRef)), new Set(fullResults.map(e => e.data.commandId)))
  // Result dedup is independent of the frame flag: both stores keep one full
  // copy per commandId. The flag only restores full frame.in logging.
  assert.equal(fullEvents.filter(e => e.type === 'browser.result' && e.data.result).length, 10)
  assert.equal(fullEvents.filter(e => e.type === 'browser.result' && e.data.resultRef).length, 10)
})

test('CRAZYAGENT_LOG_FULL_FRAMES=1 restores full per-frame logging', async t => {
  const { store } = await makeStoreFullFrames(t, true)
  store.turnStart('turn-f', 'frames', {})
  for (let i = 0; i < 5; i += 1) {
    store.recordBridge({ direction: 'in', role: 'tools', frame: { v: 1, type: 'activity', activity: { kind: 'text', text: `t${i}` } } })
  }
  store.turnEnd('turn-f', { ok: true, timings: { totalMs: 10 } })
  const events = await readEvents(store)
  assert.equal(events.filter(e => e.type === 'frame.in').length, 5)
  assert.equal(events.filter(e => e.type === 'frame.in.summary').length, 0)
  await store.close()
})

test('default summarizes frame.in and flushes the remainder at turn end and close', async t => {
  const { store } = await makeStoreFullFrames(t, false)
  store.turnStart('turn-s', 'frames', {})
  for (let i = 0; i < 5; i += 1) {
    store.recordBridge({ direction: 'in', role: 'tools', frame: { v: 1, type: 'activity', activity: { kind: 'text', text: `t${i}` } } })
  }
  store.turnEnd('turn-s', { ok: true, timings: { totalMs: 10 } })
  let events = await readEvents(store)
  assert.equal(events.filter(e => e.type === 'frame.in').length, 0)
  const turnSummaries = events.filter(e => e.type === 'frame.in.summary')
  assert.equal(turnSummaries.length, 1)
  assert.equal(turnSummaries[0].data.frames, 5)
  assert.equal(turnSummaries[0].turnId, 'turn-s')
  // Frames after the turn end are flushed at close, never dropped.
  store.recordBridge({ direction: 'in', role: 'tools', frame: { v: 1, type: 'activity', activity: { kind: 'text', text: 'idle' } } })
  await store.close()
  events = await readEvents(store)
  assert.equal(events.filter(e => e.type === 'frame.in.summary').reduce((n, e) => n + e.data.frames, 0), 6)
})

test('a duplicated browser result keeps one full copy and references the rest by commandId', async t => {
  const { store } = await makeStore(t)
  store.turnStart('turn-d', 'click', {})
  const result = { op: 'click', labels: LABELS, changed: true }
  store.recordBridge({ direction: 'in', role: 'ui', frame: { v: 1, type: 'browser.result', id: 'cmd-x', callId: 'call-x', turnId: 'turn-d', ok: true, result } })
  store.recordBridge({ direction: 'out', role: 'tools', frame: { v: 1, type: 'browser.result', id: 'cmd-x', callId: 'call-x', turnId: 'turn-d', ok: true, result } })
  store.recordBridge({ direction: 'out', role: 'tools', frame: { v: 1, type: 'browser.result', id: 'cmd-x', callId: 'call-x', turnId: 'turn-d', ok: true, result } })
  store.turnEnd('turn-d', { ok: true, timings: { totalMs: 10 } })
  const events = await readEvents(store)
  const results = events.filter(e => e.type === 'browser.result')
  assert.equal(results.length, 3)
  assert.equal(results.filter(e => e.data.result).length, 1)
  assert.equal(results.filter(e => e.data.resultRef === 'cmd-x').length, 2)
  assert.equal(results[0].data.result.labels.length, 30)
  // The turn evidence (summary/serializeTurns) still comes from the full capture.
  assert.match(store.summary(), /browser_click|click/)
  await store.close()
})

test('async screenshot persistence writes files by flush/exportBundle and rolls back failures cleanly', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crazyagent-async-shot-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let releaseWrite
  const gate = new Promise(resolve => { releaseWrite = resolve })
  const writes = []
  const store = new LogStore({
    root: join(root, 'logs'),
    runId: 'run-async',
    secret: SECRET,
    writeScreenshotFile: async (path, bytes) => {
      writes.push({ path, bytes })
      await gate
      await writeFile(path, bytes)
    },
  })
  await store.init()
  store.turnStart('turn-async', 'snap', {})
  store.recordBridge({
    direction: 'in',
    role: 'ui',
    frame: {
      v: 1,
      type: 'browser.result',
      id: 'cmd-async',
      callId: 'call-async',
      turnId: 'turn-async',
      ok: true,
      result: { op: 'snapshot', image: { data: IMAGE_B64, mimeType: 'image/jpeg', width: 2, height: 2 } },
    },
  })
  assert.equal(writes.length, 0)
  const flushing = store.flush()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(writes.length, 1)
  releaseWrite()
  await flushing
  assert.equal(existsSync(writes[0].path), true)
  const bundle = await store.exportBundle({ includeScreenshots: true })
  const entries = unzipSync(Buffer.from(bundle.base64, 'base64'))
  assert.ok(entries[`screenshots/${store.screenshotFiles[0].name}`])
  await store.close()

  const rootFail = await mkdtemp(join(tmpdir(), 'crazyagent-async-shot-fail-'))
  t.after(() => rm(rootFail, { recursive: true, force: true }))
  const failing = new LogStore({
    root: join(rootFail, 'logs'),
    runId: 'run-async-fail',
    secret: SECRET,
    writeScreenshotFile: async () => {
      throw new Error('disk full simulated')
    },
  })
  await failing.init()
  failing.turnStart('turn-fail', 'snap', {})
  failing.recordBridge({
    direction: 'in',
    role: 'ui',
    frame: {
      v: 1,
      type: 'browser.result',
      id: 'cmd-fail',
      callId: 'call-fail',
      turnId: 'turn-fail',
      ok: true,
      result: { op: 'snapshot', image: { data: IMAGE_B64, mimeType: 'image/jpeg', width: 2, height: 2 } },
    },
  })
  await failing.close()
  assert.equal(failing.screenshotFiles.length, 0)
  assert.equal(failing.counts.screenshots, 0)
  const events = await readEvents(failing)
  assert.ok(events.some(e => e.type === 'signal' && e.data?.code === 'SCREENSHOT_SAVE_FAILED' && /disk full simulated/.test(e.data?.message ?? '')))
})
