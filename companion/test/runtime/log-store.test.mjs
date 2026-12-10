import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync, strFromU8 } from 'fflate'
import { LogStore, formatTerminalMessage } from '../../log-store.mjs'
import { browserResultEvidence, normalizeBrowserEvidence } from '../../../packages/dsh-browser-extension/lib/repeat-guards.js'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'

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

test('tool results persist bounded evidence in JSONL and exported turn summaries', async t => {
  const { store } = await makeStore(t)
  t.after(() => store.close())
  store.turnStart('turn-evidence', 'offline evidence fixture')
  const evidence = browserResultEvidence({
    batch: { ok: false },
    actions: [{ changed: true, ok: true }, { observed: 'unknown', ok: false, refused: { code: 'STALE_VIEW' }, attempted: false, mutationPossible: false }],
    expectation: { status: 'diverged', text: 'not an action outcome' },
  })
  const cases = [
    { callId: 'valid', ok: false, browserEvidence: evidence },
    { callId: 'unknown', ok: true, browserEvidence: browserResultEvidence({}) },
    { callId: 'stale', ok: true, browserEvidence: { version: 2, action: { observed: 'changed' } } },
    { callId: 'malformed', ok: true, browserEvidence: { version: 1, action: { observed: 'changed', text: 'PRIVATE_EVIDENCE_PAYLOAD' } } },
    { callId: 'too-large', ok: true, browserEvidence: { version: 1, action: { observed: 'changed' }, steps: Array(201).fill({ observed: 'changed' }) } },
    { callId: 'legacy', ok: true },
  ]
  for (const fixture of cases) {
    store.toolCall('turn-evidence', { callId: fixture.callId, name: 'browser_batch' })
    store.toolResult('turn-evidence', deepFreeze({ ...fixture, text: 'retained model text', durationMs: 1 }))
  }
  await store.flush()
  const events = (await readFile(store.eventsPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const results = events.filter(event => event.type === 'tool.result')
  assert.equal(results.length, cases.length)
  assert.deepEqual(results[0].data.browserEvidence, evidence)
  assert.equal(results[0].severity, 'warn')
  assert.equal(events.filter(event => event.type === 'signal' && event.data.code === 'TOOL_FAILED').length, 1)
  const exported = await store.exportBundle({ includeScreenshots: false, includeSession: false })
  const files = unzipSync(Buffer.from(exported.base64, 'base64'))
  const turns = JSON.parse(strFromU8(files['summary.json']))
  for (const [i, fixture] of cases.entries()) {
    const data = results[i].data
    const tool = turns.find(turn => turn.turnId === 'turn-evidence').tools.find(item => item.callId === fixture.callId)
    assert.deepEqual(tool.browserEvidence, data.browserEvidence)
    assert.equal(data.text, 'retained model text')
    assert.equal(tool.ok, fixture.ok)
    if (i === 0 || i === 1) assert.equal(normalizeBrowserEvidence(data.browserEvidence).state, 'valid')
    else if (i < 5) assert.deepEqual(data.browserEvidence, { version: 1, invalid: true })
    else assert.equal(Object.hasOwn(data, 'browserEvidence'), false)
  }
  assert.doesNotMatch(strFromU8(files['events.jsonl']), /PRIVATE_EVIDENCE_PAYLOAD|not an action outcome/)
  assert.doesNotMatch(strFromU8(files['summary.json']), /PRIVATE_EVIDENCE_PAYLOAD|not an action outcome/)
})

test('bounded evidence remains complete in both JSONL and summaries', async t => {
  const { store } = await makeStore(t)
  t.after(() => store.close())
  const browserEvidence = browserResultEvidence({ actions: [
    ...Array.from({ length: 199 }, () => ({ changed: true, ok: true })),
    { observed: 'unknown', ok: false, error: { code: 'LAST_STEP_FAILED' } },
  ] })
  store.toolResult('turn-large', { callId: 'large', ok: false, browserEvidence })
  await store.flush()
  const event = (await readFile(store.eventsPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).find(item => item.type === 'tool.result')
  assert.equal(normalizeBrowserEvidence(event.data.browserEvidence).state, 'valid')
  assert.deepEqual(event.data.browserEvidence, browserEvidence, 'JSONL retains the failed tail within the validated 200-step bound')
  assert.deepEqual(store.serializeTurns()[0].tools[0].browserEvidence, browserEvidence, 'the turn summary retains all 200 steps including the failed tail')
  await store.exportBundle({ includeScreenshots: false, includeSession: false })
  const summary = JSON.parse(await readFile(join(store.dir, 'summary.json'), 'utf8'))
  assert.deepEqual(summary[0].tools[0].browserEvidence, browserEvidence)
})

test('slow-tool diagnostics separate explicit wait and hold budgets from overhead', async t => {
  const { store } = await makeStore(t)
  t.after(() => store.close())
  const cases = [
    ['sleep', 'browser_wait_for', { ms: 20_000 }, true, 20_600],
    ['hold', 'browser_press_key', { key: 'a', hold_ms: 3_000 }, true, 3_400],
    ['batch', 'browser_batch', { actions: [{ op: 'press_key', key: 'a', hold_ms: 3_000 }, { op: 'press_key', args: { key: 's', hold_ms: 3_000 } }] }, true, 6_600],
    ['slow-sleep', 'browser_wait_for', { ms: 20_000 }, true, 26_000],
    ['failed', 'browser_batch', { actions: [{ op: 'wait_for', ms: 20_000 }] }, false, 6_000],
    ['ordinary', 'browser_click', { label: 1 }, true, 6_000],
  ]
  for (const [callId, name, args, ok, durationMs] of cases) {
    store.toolCall('timed', { callId, name, args })
    store.toolResult('timed', { callId, ok, durationMs, text: 'fixture' })
  }
  await store.flush()
  const events = (await readFile(store.eventsPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const slow = events.filter(event => event.type === 'signal' && event.data.code === 'SLOW_TOOL')
  assert.deepEqual(slow.map(event => event.callId), ['slow-sleep', 'failed', 'ordinary'])
  assert.match(slow[0].data.message, /6000ms overhead/)
  const batch = store.serializeTurns().find(turn => turn.turnId === 'timed').tools.find(tool => tool.callId === 'batch')
  assert.equal(batch.durationMs, 6_600)
  assert.equal(batch.intentionalWaitMs, 6_000)
  assert.equal(batch.overheadMs, 600)
})

test('terminal lines are timestamped on every line and end with one newline', () => {
  const now = new Date('2026-12-07T09:41:02.123Z')
  assert.equal(
    formatTerminalMessage('dsh: ready', now),
    '2026-12-07T09:41:02.123Z [crazyagent] dsh: ready\n',
  )
  assert.equal(
    formatTerminalMessage('first\r\nsecond', now),
    '2026-12-07T09:41:02.123Z [crazyagent] first\n2026-12-07T09:41:02.123Z [crazyagent] second\n',
  )
})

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

/* ---- BUG #4: wrapped / split API keys must never reach events.jsonl ---- */

// Synthetic key shaped like the wrapped console key that leaked — never a real credential.
const KEY_BODY = 'Qv7Tz1LmXk9Rb4HdWc2Nf8JsE6uYpA3gVb5TnZo0CxMrLq7Wd9Ke1Hs4UtYc6Xz2Pm8Rn5Tq3'
const KEY = `sk-api--${KEY_BODY}`
const KEY_LINES = [KEY.slice(0, 34), KEY.slice(34, 68), KEY.slice(68)]
const CONTROL = 'The list only shows a masked value like sk-api...XXXXXX, and the short token sk-test is not a key. Internationalization documentation stays readable.'

function logText(store, text, type = 'read_text') {
  store.recordBridge({
    direction: 'in',
    role: 'ui',
    frame: {
      v: 1,
      type: 'log.event',
      event: { source: 'extension', type, severity: 'debug', data: { text } },
    },
  })
}

/** No window of the key may survive anywhere in the log. */
function assertNoKeyMaterial(events, label) {
  assert.ok(!events.includes(KEY), `${label}: the whole key must not reach events.jsonl`)
  assert.ok(!events.includes(KEY_BODY), `${label}: the key body must not reach events.jsonl`)
  for (let i = 0; i + 12 <= KEY.length; i += 6) {
    assert.ok(!events.includes(KEY.slice(i, i + 12)), `${label}: key fragment at ${i} must not reach events.jsonl`)
  }
}

test('a key wrapped across lines, split by whitespace, or continued after an sk- prefix is redacted whole', async t => {
  const { store } = await makeStore(t)
  // The page wraps the value across three lines.
  logText(store, `Save your API key\n\n${KEY_LINES.join('\n')}\nDone`)
  // The model re-quotes it on one line, split by spaces.
  logText(store, `Key displayed, broken across 3 lines:\n"${KEY_LINES.join(' ')}"`, 'reasoning')
  // A short `sk-` prefix followed by a high-entropy continuation line.
  logText(store, `sk-api-\n${KEY_BODY}`)
  await store.flush()
  const events = await readFile(store.eventsPath, 'utf8')

  assertNoKeyMaterial(events, 'wrapped key')
  assert.ok(events.includes('[redacted-key]'))
  assert.ok(events.includes('Save your API key'), 'page prose around the key stays readable')
  assert.ok(events.includes('Done'))
  assert.ok(events.includes('Key displayed, broken across 3 lines'), 'reasoning prose stays readable')
  await store.close()
})

test('a key observed once is redacted again when reasoning quotes it in pieces', async t => {
  const { store } = await makeStore(t)
  logText(store, `Save your API key\n\n${KEY_LINES.join('\n')}\nDone`)
  const fragment = KEY.slice(8, 14)
  const longFragment = KEY.slice(40, 58)
  // The model retypes the key with look-alike glyphs (l vs 1).
  const mangled = KEY.replace('l', '1').replace('1', 'l')
  logText(store,
    `Careful with ambiguous characters: read_text gives "${fragment}" and "${longFragment}". Compare screenshot: "${mangled}"`,
    'reasoning')
  await store.flush()
  const events = await readFile(store.eventsPath, 'utf8')

  assertNoKeyMaterial(events, 'quoted key')
  assert.ok(!events.includes(fragment), 'a short fragment of an observed key must not reach events.jsonl')
  assert.ok(!events.includes(longFragment), 'a long fragment of an observed key must not reach events.jsonl')
  assert.ok(!events.includes(mangled), 'a mangled copy of an observed key must not reach events.jsonl')
  assert.ok(events.includes('Careful with ambiguous characters'), 'reasoning prose stays readable')
  await store.close()
})

test('ordinary prose and short non-secret tokens are not redacted', async t => {
  const { store } = await makeStore(t)
  logText(store, `full: ${KEY}`)
  logText(store, CONTROL)
  await store.flush()
  const events = await readFile(store.eventsPath, 'utf8')

  assert.ok(events.includes(CONTROL), 'the control text must survive redaction verbatim')
  assert.ok(events.includes('[redacted-key]'), 'the key itself is still redacted')
  await store.close()
})

test('a key straddling the 20,000-character truncation cut leaves no tail', async t => {
  const { store } = await makeStore(t)
  // The cut lands inside the second line of the wrapped key, so truncating
  // before redacting would keep a prefix-less continuation in the log.
  logText(store, `${'x'.repeat(19_950)}\n${KEY_LINES.join('\n')}\n${'z'.repeat(200)}`)
  await store.flush()
  const events = await readFile(store.eventsPath, 'utf8')

  assert.ok(events.includes('[truncated'), 'the long string is still truncated')
  assertNoKeyMaterial(events, 'truncated key')
  await store.close()
})

test('a key split across stream chunks is masked in every participating chunk', async t => {
  const { store } = await makeStore(t)
  store.recordBridge({
    direction: 'in',
    role: 'tools',
    frame: {
      v: 1,
      type: 'log.event',
      event: {
        source: 'dsh',
        type: 'reasoning.chunks',
        severity: 'debug',
        data: { stream: [{ type: 'reasoning-chunks', texts: ['Key displayed: ', ...KEY.match(/.{1,6}/gu), ' done'] }] },
      },
    },
  })
  const events = await readEvents(store)
  const texts = events.find(e => e.type === 'reasoning.chunks').data.stream[0].texts
  const joined = texts.join('')

  assert.ok(!joined.includes(KEY), 'the chunks must not reconstruct the key')
  assert.ok(!joined.includes(KEY_BODY), 'the chunks must not reconstruct the key body')
  for (let i = 0; i + 12 <= KEY.length; i += 6) {
    assert.ok(!joined.includes(KEY.slice(i, i + 12)), `key fragment at ${i} must not survive in the chunks`)
  }
  assert.equal(texts[0], 'Key displayed: ')
  assert.equal(texts.at(-1), ' done')
  await store.close()
})

/* ---- BUG #4 residual: summary/serializeTurns exports must stay redacted ---- */

/** No window of the key may survive in an exported artifact. */
function assertNoKeyInExport(text, label) {
  assert.ok(!text.includes(KEY), `${label}: the whole key must not be exported`)
  assert.ok(!text.includes(KEY_BODY), `${label}: the key body must not be exported`)
  for (let i = 0; i + 12 <= KEY.length; i += 1) {
    assert.ok(!text.includes(KEY.slice(i, i + 12)), `${label}: key fragment at ${i} must not be exported`)
  }
}

test('exported summary JSON and markdown redact keys from user/assistant text, tool data, and signals', async t => {
  const { store, sessionId } = await makeStore(t)
  store.sessionStart(sessionId)
  store.turnStart('turn-leak', `Open the API console\n\n${KEY_LINES.join('\n')}\nDone`, {})
  store.assistant('turn-leak', `I found ${KEY} on the page.`)
  store.toolCall('turn-leak', {
    callId: 'call-leak',
    name: 'browser_type',
    args: { label: 4, text: KEY_LINES.join('\n'), chunks: KEY.match(/.{1,6}/gu) },
  })
  store.toolResult('turn-leak', { callId: 'call-leak', ok: true, text: `typed ${KEY_LINES.join(' ')}`, durationMs: 5 })
  store.signal('CUSTOM_LEAK', `signal saw ${KEY}`, 'warn', { turnId: 'turn-leak' })
  store.turnEnd('turn-leak', { ok: true, finalText: `done ${KEY}`, timings: { totalMs: 10 } })
  await store.flush()

  const summaryJson = JSON.stringify(store.serializeTurns(), null, 2)
  const summaryMd = store.summary()
  assertNoKeyInExport(summaryJson, 'summary.json')
  assertNoKeyInExport(summaryMd, 'summary.md')
  assert.ok(summaryJson.includes('[redacted-key]'), 'the JSON export keeps the redaction marker')
  assert.ok(summaryMd.includes('[redacted-key]'), 'the markdown export keeps the redaction marker')
  assert.ok(summaryMd.includes('Open the API console'), 'user prose stays readable')
  assert.ok(summaryMd.includes('I found'), 'assistant prose stays readable')
  assert.ok(summaryMd.includes('signal saw'), 'signal text stays readable')

  const exported = await store.exportBundle({ includeScreenshots: false, includeSession: false })
  const files = unzipSync(Buffer.from(exported.base64, 'base64'))
  assertNoKeyInExport(strFromU8(files['summary.json']), 'bundle summary.json')
  assertNoKeyInExport(strFromU8(files['summary.md']), 'bundle summary.md')
  assertNoKeyInExport(strFromU8(files['manifest.json']), 'bundle manifest.json')
  await store.close()
})

test('short non-secret sk- tokens stay verbatim in exported summaries', async t => {
  const { store, sessionId } = await makeStore(t)
  store.sessionStart(sessionId)
  store.turnStart('turn-short', 'The docs use sk-test as a placeholder.', {})
  store.assistant('turn-short', 'It is not a credential: sk-test.')
  store.toolCall('turn-short', { callId: 'call-short', name: 'browser_read_text', args: { query: 'sk-test' } })
  store.toolResult('turn-short', { callId: 'call-short', ok: true, text: 'found sk-test', durationMs: 2 })
  store.signal('SHORT_TOKEN', 'sk-test is not a secret', 'info', { turnId: 'turn-short' })
  store.turnEnd('turn-short', { ok: true, timings: { totalMs: 4 } })

  const summaryJson = JSON.stringify(store.serializeTurns(), null, 2)
  const summaryMd = store.summary()
  assert.ok(summaryJson.includes('sk-test'), 'the short token survives in JSON')
  assert.ok(summaryMd.includes('sk-test'), 'the short token survives in markdown')
  assert.ok(!summaryJson.includes('[redacted-key]'))
  assert.ok(!summaryMd.includes('[redacted-key]'))
  await store.close()
})

test('a key straddling a summary truncation cut leaves no unredacted tail', async t => {
  const { store, sessionId } = await makeStore(t)
  store.sessionStart(sessionId)
  const userText = `${'x'.repeat(1_980)}\n${KEY_LINES.join('\n')}\n${'q'.repeat(200)}`
  const assistantText = `${'z'.repeat(3_980)}\n${KEY_LINES.join('\n')}`
  const resultText = `${'y'.repeat(780)}\n${KEY_LINES.join(' ')}`
  const argsText = `${'w'.repeat(470)}\n${KEY_LINES.join(' ')}`
  store.turnStart('turn-cut', userText, {})
  store.assistant('turn-cut', assistantText)
  store.toolCall('turn-cut', { callId: 'call-cut', name: 'browser_read_text', args: { text: argsText } })
  store.toolResult('turn-cut', { callId: 'call-cut', ok: true, text: resultText, durationMs: 2 })
  store.turnEnd('turn-cut', { ok: true, timings: { totalMs: 9 } })

  const summaryMd = store.summary()
  const summaryJson = JSON.stringify(store.serializeTurns(), null, 2)
  assert.ok(summaryMd.includes('[truncated'), 'the summary still truncates long strings')
  assertNoKeyInExport(summaryMd, 'truncated summary.md')
  assertNoKeyInExport(summaryJson, 'summary.json')
  await store.close()
})

test('outbound pong keepalives are summarized into frame.out.summary while real outbound frames stay verbatim', async t => {
  const { store } = await makeStoreFullFrames(t, false)
  store.turnStart('turn-pong', 'keepalive', {})
  for (let i = 0; i < 205; i += 1) {
    store.recordBridge({ direction: 'out', role: 'ui', frame: { v: 1, type: 'pong' } })
  }
  store.recordBridge({ direction: 'out', role: 'ui', frame: { v: 1, type: 'chat.done', turnId: 'turn-pong' } })
  store.turnEnd('turn-pong', { ok: true, timings: { totalMs: 10 } })
  store.recordBridge({ direction: 'out', role: 'ui', frame: { v: 1, type: 'pong' } })
  await store.close()

  const events = await readEvents(store)
  const rawOut = events.filter(e => e.type === 'frame.out')
  assert.equal(rawOut.length, 1, 'non-pong outbound frames remain verbatim')
  assert.equal(rawOut[0].data.frame.type, 'chat.done')

  const outSummaries = events.filter(e => e.type === 'frame.out.summary')
  assert.equal(outSummaries.length, 3, '200 periodic + 5 turnEnd + 1 close')
  assert.equal(outSummaries.reduce((n, e) => n + e.data.frames, 0), 206)

  // CRAZYAGENT_LOG_FULL_FRAMES=1 restores verbatim pong logging.
  const full = await makeStoreFullFrames(t, true)
  full.store.recordBridge({ direction: 'out', role: 'ui', frame: { v: 1, type: 'pong' } })
  await full.store.close()
  const fullEvents = await readEvents(full.store)
  assert.equal(fullEvents.filter(e => e.type === 'frame.out' && e.data.frame.type === 'pong').length, 1)
  assert.equal(fullEvents.filter(e => e.type === 'frame.out.summary').length, 0)
})
