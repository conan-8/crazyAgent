// Synthetic-log coverage for scripts/analyze-failures.mjs (retired work plan §A2,
// extended for A3: reported completion labels + stopped-turn cost/failure stats,
// and Q4: dead model steps / retries / recovered turns). Also covers
// scripts/model-eval.mjs readTurnMetrics on the same synthetic-log pattern.
//
// The log trees below are fabricated: they have known counts for every report
// section, including A3's `turn.end.label` / `timings.failedCalls` / partial
// stopped-turn usage and Q4's model.leaked_tool_call / assistant.leaked_tool_call
// / turn.retry events. Real run logs contain the user's page content and are
// never used here.

import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import {
  analyzeLogs,
  DEAD_TURN_ERRORS,
  formatReport,
  normalizeReportedLabel,
  percentile,
  runStartTime,
  sanitizeFailureText,
  siteLabelForUrl,
} from '../../../scripts/analyze-failures.mjs'
import { readTurnMetrics } from '../../../scripts/model-eval.mjs'
import { captureSourceIdentity } from '../../source-identity.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'analyze-failures.mjs')
const CONTROLLER_SOURCE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'session-controller.mjs')

let logsRoot
let deadLogsRoot

const call = (turnId, callId, name) => ({ type: 'tool.call', turnId, data: { callId, name } })
const result = (turnId, callId, ok, extra = {}) => ({
  type: 'tool.result',
  turnId,
  data: { callId, ok, text: ok ? 'ok' : 'failed', ...extra },
})
const failed = (turnId, callId, message) => ({
  type: 'signal',
  turnId,
  callId,
  data: { code: 'TOOL_FAILED', message },
})
const bridgeError = (turnId, callId, op, code) => ({
  type: 'bridge.command.error',
  turnId,
  data: { op, code, callId },
})
const turnEnd = (turnId, data) => ({ type: 'turn.end', turnId, data })
const tab = (url) => ({ type: 'tab.active', data: { url } })
// Q4 event shapes, copied from the provider/companion emitters:
// model.leaked_tool_call carries outcome retried|gave-up|error; kind and
// retries are absent on the error outcome (the steer itself threw).
const leaked = (turnId, outcome, kind, retries) => ({
  type: 'model.leaked_tool_call',
  turnId,
  data: {
    sessionId: 'session-synthetic',
    turn: 1,
    step: 1,
    outcome,
    ...(kind === undefined ? {} : { kind }),
    ...(retries === undefined ? {} : { retries }),
    ...(outcome === 'error' ? { message: 'steer failed' } : {}),
  },
})
const assistantLeaked = (turnId, chars) => ({ type: 'assistant.leaked_tool_call', turnId, data: { chars } })
const turnRetry = (turnId, reason = 'malformed-response') => ({ type: 'turn.retry', turnId, data: { reason } })
const stepStart = (turnId) => ({ type: 'notification', turnId, data: { params: { event: { type: 'step/start' } } } })

function writeRun(root, name, lines) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  const body = lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')
  writeFileSync(join(dir, 'events.jsonl'), `${body}\n`)
}

before(() => {
  logsRoot = mkdtempSync(join(tmpdir(), 'crazyagent-analyze-failures-'))

  // October run: 4 turns — done, partial, label-less (old-style), and stopped.
  writeRun(logsRoot, 'run-2026-10-01T10-00-00-000Z-alpha', [
    { type: 'frame.in', data: { ignored: 'x'.repeat(500) } },
    '{"type":"tool.call","data":', // malformed but looks like an event
    { type: 'turn.start', turnId: 't1', data: {} },
    call('t1', 'c1', 'browser_click_at'),
    result('t1', 'c1', true, { durationMs: 100 }),
    call('t1', 'c2', 'browser_click'),
    result('t1', 'c2', false, { durationMs: 200 }),
    failed('t1', 'c2', 'browser_click failed: Error: No visible button named "Submit" appeared within 5000ms'),
    bridgeError('t1', 'c2', 'click', 'UNKNOWN_LABEL'),
    call('t1', 'c3', 'browser_click'),
    result('t1', 'c3', false, { durationMs: 300 }),
    failed('t1', 'c3', 'browser_click failed: Error: No visible button named "Submit" appeared within 4000ms'),
    bridgeError('t1', 'c3', 'click', 'UNKNOWN_LABEL'),
    call('t1', 'c4', 'browser_screenshot'),
    result('t1', 'c4', false),
    failed('t1', 'c4', 'browser_screenshot failed: Error: Screenshots are paused for 30s after a Chrome capture timeout'),
    call('t1', 'c5', 'browser_screenshot'),
    result('t1', 'c5', false),
    failed(
      't1',
      'c5',
      'browser_screenshot failed: Error: Chrome did not return a screenshot within 30000ms; captures are paused for 30s'
    ),
    call('t1', 'c6', 'browser_click_at'),
    result('t1', 'c6', false),
    failed(
      't1',
      'c6',
      'browser_click_at failed: Error: The viewport changed since the canvas view was captured. Take a full fresh view and measure the coordinates again.'
    ),
    bridgeError('t1', 'c6', 'click_at', 'STALE_VIEW'),
    { type: 'tool.loop.detected', turnId: 't1', data: { tool: 'browser_click' } },
    { type: 'tool.loop.detected', turnId: 't1', data: { tool: 'browser_click' } },
    tab('https://docs.google.com/document/d/abc123/edit?gid=9'),
    tab('https://docs.google.com/document/d/other/edit'),
    tab('https://example.com/private?token=secret'),
    tab('file:///home/someone/private-resume.docx'),
    tab(''),
    tab(''),
    tab(''),
    tab(''),
    turnEnd('t1', {
      ok: true,
      label: 'done',
      timings: { totalMs: 1000, toolCalls: 6, failedCalls: 5 },
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadTokens: 50 },
    }),
    { type: 'turn.start', turnId: 't2', data: {} },
    turnEnd('t2', {
      ok: true,
      label: 'partial',
      timings: { totalMs: 1500, toolCalls: 0, failedCalls: 0 },
    }),
    // Older logs have no label and no timings.failedCalls; both are tolerated.
    { type: 'turn.start', turnId: 't3', data: {} },
    turnEnd('t3', { ok: true, timings: { totalMs: 1200, toolCalls: 0 } }),
    { type: 'turn.start', turnId: 't4', data: {} },
    call('t4', 'c7', 'browser_click'),
    result('t4', 'c7', false),
    failed(
      't4',
      'c7',
      'browser_click failed: Error: The crazyAgent side panel is disconnected or reloading; retry this call'
    ),
    bridgeError('t4', 'c7', 'click', 'SIDE_PANEL_CLOSED'),
    // browser.command.error duplicates bridge.command.error for the same call;
    // the report must count the bridge event only.
    {
      type: 'browser.command.error',
      turnId: 't4',
      data: { op: 'click', callId: 'c7', error: { code: 'SIDE_PANEL_CLOSED', message: 'duplicate' } },
    },
    { type: 'signal', turnId: 't4', data: { code: 'TURN_STOPPED' } },
    turnEnd('t4', {
      ok: false,
      aborted: true,
      reason: 'user',
      label: null,
      timings: { totalMs: 2000, toolCalls: 1, failedCalls: 1 },
      usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55, cacheReadTokens: 0 },
    }),
  ])

  // November run: one blocked completed turn and one old-style stopped turn
  // without timings.failedCalls/usage (excluded from those stats, not counted 0).
  writeRun(logsRoot, 'run-2026-11-02T10-00-00-000Z-bravo', [
    { type: 'turn.start', turnId: 't5', data: {} },
    call('t5', 'c0', 'browser_drag'),
    result('t5', 'c0', true, { text: 'Drag reported DRAG_NO_EFFECT' }),
    call('t5', 'c1', 'browser_upload'),
    result('t5', 'c1', false),
    failed(
      't5',
      'c1',
      'browser_upload failed: Error: The requested file does not exist in Downloads: Chapter 5 Review Package-Oct5.docx'
    ),
    bridgeError('t5', 'c1', 'upload', 'UPLOAD_READBACK_FAILED'),
    call('t5', 'c2', 'browser_drag'),
    result('t5', 'c2', false),
    failed(
      't5',
      'c2',
      `browser_drag failed: Error: The page scrolled since the canvas view was captured. Take a full fresh view and measure the coordinates again. ${'diagnostic '.repeat(30)}`
    ),
    tab('https://docs.google.com/document/d/xyz/edit'),
    tab('https://crescentschool.schoology.com/assignment/123'),
    { type: 'tool.loop.detected', turnId: 't5', data: { tool: 'browser_drag' } },
    turnEnd('t5', {
      ok: true,
      label: 'blocked',
      timings: { totalMs: 2500, toolCalls: 3, failedCalls: 2 },
      usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220, cacheReadTokens: 0 },
    }),
    { type: 'turn.start', turnId: 't6', data: {} },
    { type: 'signal', turnId: 't6', data: { code: 'TURN_STOPPED' } },
    turnEnd('t6', { ok: false, aborted: true, reason: 'user', timings: { totalMs: 3000, toolCalls: 0 } }),
  ])

  // A run directory without events.jsonl is still counted as a run.
  mkdirSync(join(logsRoot, 'run-2026-11-05T10-00-00-000Z-charlie'), { recursive: true })
  mkdirSync(join(logsRoot, 'not-a-run'), { recursive: true })
})

// Q4 tree: every dead-step/retry path with known counts. The dead-turn error
// strings are literals copied from companion/session-controller.mjs (a drift
// guard below asserts they still match), NOT the script's own constants, so a
// wording change on either side fails here instead of silently counting zero.
before(() => {
  deadLogsRoot = mkdtempSync(join(tmpdir(), 'crazyagent-analyze-dead-'))
  writeRun(deadLogsRoot, 'run-2026-11-20T10-00-00-000Z-delta', [
    // t10: markup dead step, retried once, then a real call -> recovered.
    { type: 'turn.start', turnId: 't10', data: {} },
    assistantLeaked('t10', 400),
    leaked('t10', 'retried', 'markup', 1),
    call('t10', 'c10', 'browser_click'),
    result('t10', 'c10', true),
    turnEnd('t10', { ok: true, label: 'done', timings: { totalMs: 4000, toolCalls: 1, failedCalls: 0 } }),
    // t11: companion rerun of a MALFORMED_RESPONSE ending -> recovered.
    { type: 'turn.start', turnId: 't11', data: {} },
    turnRetry('t11'),
    call('t11', 'c11', 'browser_navigate'),
    result('t11', 'c11', true),
    turnEnd('t11', { ok: true, label: 'done', timings: { totalMs: 2000, toolCalls: 1, failedCalls: 0 } }),
    // t12: two retries, gave up, turn ended dead on markup.
    { type: 'turn.start', turnId: 't12', data: {} },
    assistantLeaked('t12', 400),
    leaked('t12', 'retried', 'markup', 1),
    assistantLeaked('t12', 16),
    leaked('t12', 'retried', 'markup', 2),
    assistantLeaked('t12', 76),
    leaked('t12', 'gave-up', 'markup', 2),
    turnEnd('t12', {
      ok: false,
      label: 'blocked',
      error: 'Model wrote its tool call as text; nothing was executed',
      finalText: 'BLOCKED: the model sent an empty or malformed reply, so nothing was done on the page. Send the request again.',
      timings: { totalMs: 3000, toolCalls: 0, failedCalls: 0 },
    }),
    // t13: dead on an empty reply with NO retry event (detection miss).
    { type: 'turn.start', turnId: 't13', data: {} },
    turnEnd('t13', {
      ok: false,
      label: 'blocked',
      error: 'Model returned an empty reply; nothing was executed',
      timings: { totalMs: 1000, toolCalls: 0, failedCalls: 0 },
    }),
    // t14: the steer itself threw; runtime-rejected reply, 0 calls.
    { type: 'turn.start', turnId: 't14', data: {} },
    leaked('t14', 'error'),
    turnEnd('t14', {
      ok: false,
      error: "The model's reply could not be used (MALFORMED_RESPONSE), so nothing was done. Send the request again.",
      timings: { totalMs: 1500, toolCalls: 0, failedCalls: 0 },
    }),
    // t15: retried empty step, then the user stopped the turn.
    { type: 'turn.start', turnId: 't15', data: {} },
    leaked('t15', 'retried', 'empty', 1),
    { type: 'signal', turnId: 't15', data: { code: 'TURN_STOPPED' } },
    turnEnd('t15', { ok: false, aborted: true, reason: 'user', timings: { totalMs: 2500, toolCalls: 0 } }),
    // t16: retried step whose turn never ended in the log.
    { type: 'turn.start', turnId: 't16', data: {} },
    leaked('t16', 'retried', 'markup', 1),
    // t17: retry led to a final answer with no tool call -> recovered, 0 calls.
    { type: 'turn.start', turnId: 't17', data: {} },
    leaked('t17', 'retried', 'empty', 1),
    turnEnd('t17', { ok: true, label: 'done', timings: { totalMs: 1800, toolCalls: 0, failedCalls: 0 } }),
    // t18: leaked markup alongside a REAL tool call: an observation only,
    // not a dead step; the turn is not "affected".
    { type: 'turn.start', turnId: 't18', data: {} },
    assistantLeaked('t18', 50),
    call('t18', 'c18', 'browser_click'),
    result('t18', 'c18', true),
    turnEnd('t18', { ok: true, label: 'done', timings: { totalMs: 1200, toolCalls: 1, failedCalls: 0 } }),
  ])
  // A clean month: no dead events at all.
  writeRun(deadLogsRoot, 'run-2026-12-01T10-00-00-000Z-echo', [
    { type: 'turn.start', turnId: 't20', data: {} },
    call('t20', 'c20', 'browser_screenshot'),
    result('t20', 'c20', true),
    turnEnd('t20', { ok: true, label: 'done', timings: { totalMs: 900, toolCalls: 1, failedCalls: 0 } }),
  ])
})

after(() => {
  if (logsRoot) rmSync(logsRoot, { recursive: true, force: true })
  if (deadLogsRoot) rmSync(deadLogsRoot, { recursive: true, force: true })
})

test('sanitizeFailureText normalizes digits and redacts page content', () => {
  assert.equal(
    sanitizeFailureText('No visible button named "Submit" appeared within 5000ms'),
    'No visible button named <quoted> appeared within Nms'
  )
  assert.equal(
    sanitizeFailureText('The requested file does not exist in Downloads: Chapter 5 Review Package-Oct5.docx'),
    'The requested file does not exist in Downloads: <redacted>'
  )
  assert.equal(
    sanitizeFailureText('Fetch https://docs.google.com/document/d/1/edit before retrying'),
    'Fetch <url> before retrying'
  )
  assert.equal(sanitizeFailureText('id deadbeefdeadbeefdeadbeef failed'), 'id <id> failed')
  assert.equal(sanitizeFailureText('x'.repeat(300)).length, 160)
  assert.equal(sanitizeFailureText(null), '')
})

test('normalizeReportedLabel accepts only the three reported labels', () => {
  assert.equal(normalizeReportedLabel('done'), 'done')
  assert.equal(normalizeReportedLabel('DONE'), 'done')
  assert.equal(normalizeReportedLabel(' partial '), 'partial')
  assert.equal(normalizeReportedLabel('blocked'), 'blocked')
  assert.equal(normalizeReportedLabel(null), 'none')
  assert.equal(normalizeReportedLabel(undefined), 'none')
  assert.equal(normalizeReportedLabel('finished'), 'none')
  assert.equal(normalizeReportedLabel(42), 'none')
})

test('percentile uses nearest rank and rejects empty/invalid input', () => {
  assert.equal(percentile([1, 2, 3], 0.5), 2)
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2)
  const hundred = Array.from({ length: 100 }, (_, index) => index + 1)
  assert.equal(percentile(hundred, 0.5), 50)
  assert.equal(percentile(hundred, 0.9), 90)
  assert.equal(percentile([], 0.5), null)
  assert.equal(percentile([1], 2), null)
})

test('run timestamps and site labels are derived without exposing URLs', () => {
  assert.equal(runStartTime('run-2026-10-01T10-00-00-000Z-alpha'), Date.UTC(2026, 9, 1, 10, 0, 0, 0))
  assert.equal(runStartTime('not-a-run'), null)
  assert.equal(siteLabelForUrl('https://docs.google.com/document/d/1/edit?x=2'), 'Docs')
  assert.equal(siteLabelForUrl('https://mail.google.com/mail/u/0/'), 'Gmail')
  assert.equal(siteLabelForUrl('https://crescentschool.schoology.com/x'), 'Schoology')
  assert.equal(siteLabelForUrl('https://example.com/private?token=secret'), 'example.com')
  assert.equal(siteLabelForUrl('file:///home/someone/private.docx'), 'Local file')
  assert.equal(siteLabelForUrl('about:blank'), 'Unknown')
  assert.equal(siteLabelForUrl(''), 'Unknown')
})

test('analyzeLogs reproduces known totals from the synthetic tree', async () => {
  const report = await analyzeLogs({ logsDir: logsRoot })

  assert.equal(report.scope.discoveredRuns, 3)
  assert.equal(report.scope.includedRuns, 3)
  assert.equal(report.scope.from, '2026-10-01T10:00:00.000Z')
  assert.equal(report.scope.to, '2026-11-05T10:00:00.000Z')
  assert.equal(report.scope.runsWithoutEvents.length, 1)
  assert.equal(report.scope.malformedLines, 1)
  assert.equal(report.scope.unknownTabActivations, 4)

  assert.equal(report.totals.runs, 3)
  assert.equal(report.totals.turns, 6)
  assert.equal(report.totals.completedTurns, 4)
  assert.equal(report.totals.notOkTurns, 2)
  assert.equal(report.totals.stoppedTurns, 2)
  assert.equal(report.totals.toolCalls, 10)
  assert.equal(report.totals.failedToolCalls, 8)
  assert.equal(report.totals.failureRate, 0.8)

  // Monthly measures (the plan section-0 table).
  const october = report.months.find((month) => month.month === '2026-10')
  const november = report.months.find((month) => month.month === '2026-11')
  assert.ok(october && november)
  assert.equal(october.runs, 1)
  assert.equal(october.turns, 4)
  assert.equal(october.completedTurns, 3)
  assert.equal(october.toolCalls, 7)
  assert.equal(october.failedToolCalls, 6)
  assert.deepEqual(october.classes, {
    screenshotsPaused: 1,
    captureTimeouts: 1,
    staleCoordinates: 1,
    loopDetected: 2,
    sidePanelClosed: 1,
    dragNoEffect: 0,
  })
  assert.equal(november.runs, 2)
  assert.equal(november.turns, 2)
  assert.equal(november.completedTurns, 1)
  assert.equal(november.toolCalls, 3)
  assert.equal(november.failedToolCalls, 2)
  assert.equal(november.classes.staleCoordinates, 1)
  assert.equal(november.classes.loopDetected, 1)
  assert.equal(november.classes.sidePanelClosed, 0)
  assert.equal(november.classes.dragNoEffect, 1)
})

test('per-tool calls, failures and average durations are joined on callId', async () => {
  const report = await analyzeLogs({ logsDir: logsRoot })
  const byTool = new Map(report.tools.map((tool) => [tool.tool, tool]))

  assert.deepEqual(byTool.get('browser_click'), {
    tool: 'browser_click',
    calls: 3,
    failed: 3,
    failureRate: 1,
    avgDurationMs: 250,
  })
  assert.deepEqual(byTool.get('browser_click_at'), {
    tool: 'browser_click_at',
    calls: 2,
    failed: 1,
    failureRate: 0.5,
    avgDurationMs: 100,
  })
  assert.equal(byTool.get('browser_screenshot').calls, 2)
  assert.equal(byTool.get('browser_screenshot').failed, 2)
  assert.equal(byTool.get('browser_screenshot').avgDurationMs, null)
  assert.equal(byTool.get('browser_upload').failed, 1)
  assert.equal(byTool.get('browser_drag').calls, 2)
  assert.equal(byTool.get('browser_drag').failed, 1)
  assert.equal(report.tools.length, 5)
})

test('top failure messages are normalized, redacted and capped', async () => {
  const report = await analyzeLogs({ logsDir: logsRoot })

  assert.equal(report.failureMessages[0].count, 2)
  assert.equal(report.failureMessages[0].message, 'No visible button named <quoted> appeared within Nms')
  const texts = report.failureMessages.map((entry) => entry.message)
  assert.ok(texts.includes('Screenshots are paused for Ns after a Chrome capture timeout'))
  assert.ok(texts.includes('Chrome did not return a screenshot within Nms; captures are paused for Ns'))
  const redactedDownloads = texts.find((text) => text.includes('Downloads:'))
  assert.equal(redactedDownloads, 'The requested file does not exist in Downloads: <redacted>')
  const longStale = texts.find((text) => text.startsWith('The page scrolled since the canvas view was captured.'))
  assert.equal(longStale.length, 160)
  assert.ok(texts.every((text) => text.length <= 160))
  assert.ok(texts.every((text) => !text.includes('Submit')))
  assert.ok(texts.every((text) => !text.includes('Chapter')))
})

test('error codes count distinct failed calls from bridge.command.error only', async () => {
  const report = await analyzeLogs({ logsDir: logsRoot })
  const byCode = new Map(report.failureCodes.map((code) => [code.code, code]))
  assert.equal(report.failureCodes.length, 4)
  assert.deepEqual(byCode.get('click / UNKNOWN_LABEL'), {
    code: 'click / UNKNOWN_LABEL',
    events: 2,
    failedCalls: 2,
  })
  assert.equal(byCode.get('click / SIDE_PANEL_CLOSED').events, 1)
  assert.equal(byCode.get('click_at / STALE_VIEW').failedCalls, 1)
  assert.equal(byCode.get('upload / UPLOAD_READBACK_FAILED').events, 1)
})

test('back-to-back repeated failures are counted once per turn', async () => {
  const report = await analyzeLogs({ logsDir: logsRoot })
  assert.equal(report.repeatedFailures.turnsWithRepeats, 1)
  assert.equal(report.repeatedFailures.occurrences, 1)
  assert.equal(report.repeatedFailures.patterns.length, 1)
  assert.deepEqual(report.repeatedFailures.patterns[0], {
    tool: 'browser_click',
    message: 'No visible button named <quoted> appeared within Nms',
    count: 1,
    maxStreak: 2,
  })
})

test('reported completion labels are counted per completed turn (missing = none)', async () => {
  const report = await analyzeLogs({ logsDir: logsRoot })

  // t1 done, t2 partial, t3 old-style without a label (none), t5 blocked.
  assert.deepEqual(report.labels, {
    completedTurns: 4,
    counts: { done: 1, partial: 1, blocked: 1, none: 1 },
    shares: { done: 0.25, partial: 0.25, blocked: 0.25, none: 0.25 },
  })

  const october = report.months.find((month) => month.month === '2026-10')
  const november = report.months.find((month) => month.month === '2026-11')
  assert.deepEqual(october.labels, {
    completedTurns: 3,
    counts: { done: 1, partial: 1, blocked: 0, none: 1 },
    shares: { done: 0.3333, partial: 0.3333, blocked: 0, none: 0.3333 },
  })
  assert.deepEqual(november.labels, {
    completedTurns: 1,
    counts: { done: 0, partial: 0, blocked: 1, none: 0 },
    shares: { done: 0, partial: 0, blocked: 1, none: 0 },
  })
})

test('stopped turns report elapsed duration and failed calls with their n', async () => {
  const report = await analyzeLogs({ logsDir: logsRoot })

  // t4 (2000ms, failedCalls 1) and t6 (3000ms, old-style: no failedCalls).
  assert.deepEqual(report.stoppedTurnStats.durationMs, {
    count: 2,
    min: 2000,
    p50: 2000,
    p90: 3000,
    p99: 3000,
    max: 3000,
    sum: 5000,
  })
  // t6 has no timings.failedCalls, so it is excluded instead of counted as 0.
  assert.deepEqual(report.stoppedTurnStats.failedCalls, {
    count: 1,
    min: 1,
    p50: 1,
    p90: 1,
    p99: 1,
    max: 1,
    sum: 1,
  })
})

test('stopped turns, percentiles and token usage have known values', async () => {
  const report = await analyzeLogs({ logsDir: logsRoot })

  assert.equal(report.totals.stoppedTurns, 2)
  assert.equal(report.totals.stoppedRate, 0.3333)
  assert.equal(report.percentiles.completed.turns, 4)
  assert.equal(report.percentiles.completed.toolCalls.p50, 0)
  assert.equal(report.percentiles.completed.toolCalls.p90, 6)
  assert.equal(report.percentiles.completed.durationMs.p50, 1200)
  assert.equal(report.percentiles.completed.durationMs.p90, 2500)
  assert.equal(report.percentiles.all.turns, 6)
  assert.equal(report.percentiles.all.toolCalls.p50, 0)
  assert.equal(report.percentiles.all.toolCalls.p90, 6)
  assert.equal(report.percentiles.all.toolCalls.max, 6)
  assert.equal(report.percentiles.all.durationMs.p50, 1500)
  assert.equal(report.percentiles.all.durationMs.max, 3000)

  assert.equal(report.tokens.turnsWithUsage, 3)
  assert.deepEqual(report.tokens.input, { total: 350, p50: 100, p90: 200, max: 200 })
  assert.deepEqual(report.tokens.output, { total: 35, p50: 10, p90: 20, max: 20 })
  assert.equal(report.tokens.cacheRead, 50)
  assert.deepEqual(report.tokens.total, { total: 385, p50: 110, p90: 220, max: 220 })
})

test('top sites aggregate tab activations without carrying URLs', async () => {
  const report = await analyzeLogs({ logsDir: logsRoot })
  const bySite = new Map(report.sites.map((site) => [site.site, site.activations]))
  assert.equal(bySite.get('Docs'), 3)
  assert.equal(bySite.get('Schoology'), 1)
  assert.equal(bySite.get('example.com'), 1)
  assert.equal(bySite.get('Local file'), 1)
  assert.equal(bySite.has('Unknown'), false)
  const serialized = JSON.stringify(report)
  assert.ok(!serialized.includes('/document/'))
  assert.ok(!serialized.includes('secret'))
  assert.ok(!serialized.includes('private-resume'))
})

test('--since and --runs select a subset of runs', async () => {
  const november = await analyzeLogs({ logsDir: logsRoot, since: '2026-11-01' })
  assert.equal(november.scope.includedRuns, 2)
  assert.equal(november.scope.excludedBySince, 1)
  assert.equal(november.totals.turns, 2)
  assert.equal(november.totals.toolCalls, 3)

  const latest = await analyzeLogs({ logsDir: logsRoot, runs: 1 })
  assert.equal(latest.scope.includedRuns, 1)
  assert.equal(latest.totals.turns, 0)
  assert.equal(latest.scope.runsWithoutEvents.length, 1)

  const latestTwo = await analyzeLogs({ logsDir: logsRoot, runs: 2 })
  assert.equal(latestTwo.scope.includedRuns, 2)
  assert.equal(latestTwo.totals.toolCalls, 3)
  assert.equal(latestTwo.scope.excludedByRuns, 1)

  const sinceThenRuns = await analyzeLogs({ logsDir: logsRoot, since: '2026-11-04', runs: 5 })
  assert.equal(sinceThenRuns.scope.includedRuns, 1)
})

test('invalid options are rejected', async () => {
  await assert.rejects(analyzeLogs({ logsDir: join(logsRoot, 'missing') }), /logs directory not found/)
  await assert.rejects(analyzeLogs({ logsDir: logsRoot, since: 'not-a-date' }), /not a valid date/)
  await assert.rejects(analyzeLogs({ logsDir: logsRoot, runs: 0 }), /positive integer/)
})

test('formatReport prints every section and still redacts page content', async () => {
  const report = await analyzeLogs({ logsDir: logsRoot })
  const text = formatReport(report)
  for (const heading of [
    'crazyAgent failure report',
    '== Monthly measures',
    '== Calls and failure rate per tool',
    '== Error codes',
    '== Top failure messages',
    '== Back-to-back repeated failures within one turn',
    '== Reported completion labels (model-reported, not verification)',
    '== Stopped turns',
    '== Turn duration and tool-call percentiles',
    '== Tokens per turn',
    '== Top sites by tab activation',
  ]) {
    assert.ok(text.includes(heading), `missing section: ${heading}`)
  }
  // Label section: overall denominator + each label's count/share, per month too.
  assert.ok(text.includes('completed turns'))
  assert.ok(text.includes('done'))
  assert.ok(text.includes('1 (25.0%)'))
  assert.ok(text.includes('0 (0.0%)'))
  // Stopped section: medians and their n.
  assert.ok(text.includes('elapsed duration: median 2.0s (n=2)'))
  assert.ok(text.includes('failed calls: median 1 (n=1)'))
  assert.ok(text.includes('not counted as 0'))
  assert.ok(!text.includes('Submit'))
  assert.ok(!text.includes('Chapter'))
  assert.ok(!text.includes('/home/someone'))
  assert.ok(!text.includes('?"token=secret"'))
})

test('CLI --json and human output run against --logs', async () => {
  const json = JSON.parse(execFileSync(process.execPath, [SCRIPT, '--logs', logsRoot, '--json'], { encoding: 'utf8' }))
  assert.equal(json.totals.toolCalls, 10)
  assert.equal(json.totals.failedToolCalls, 8)
  assert.equal(json.months.length, 2)
  assert.equal(json.labels.counts.none, 1)
  assert.equal(json.stoppedTurnStats.failedCalls.count, 1)

  const human = execFileSync(process.execPath, [SCRIPT, '--logs', logsRoot], { encoding: 'utf8' })
  assert.ok(human.includes('crazyAgent failure report'))
  assert.ok(human.includes('tool calls: 10'))
  assert.ok(human.includes('== Reported completion labels (model-reported, not verification) =='))

  const sinceJson = JSON.parse(
    execFileSync(process.execPath, [SCRIPT, '--logs', logsRoot, '--since', '2026-11-01', '--json'], {
      encoding: 'utf8',
    })
  )
  assert.equal(sinceJson.scope.includedRuns, 2)
  assert.equal(sinceJson.totals.toolCalls, 3)

  assert.throws(() => execFileSync(process.execPath, [SCRIPT, '--bogus'], { stdio: 'pipe' }))
})

// ---------------------------------------------------------------------------
// Q4: dead turns / retries / recovered
// ---------------------------------------------------------------------------

test('dead-turn error strings still match the companion emitter', () => {
  // Drift guard: the report classifies dead turns by these exact strings.
  const source = readFileSync(CONTROLLER_SOURCE, 'utf8')
  assert.equal(DEAD_TURN_ERRORS.empty, 'Model returned an empty reply; nothing was executed')
  assert.equal(DEAD_TURN_ERRORS.markup, 'Model wrote its tool call as text; nothing was executed')
  assert.ok(source.includes(DEAD_TURN_ERRORS.empty), 'session-controller no longer emits the empty dead-turn string')
  assert.ok(source.includes(DEAD_TURN_ERRORS.markup), 'session-controller no longer emits the markup dead-turn string')
})

test('dead steps, retries and recovery are counted from the Q4 events', async () => {
  const report = await analyzeLogs({ logsDir: deadLogsRoot })
  assert.equal(report.totals.turns, 9)
  assert.deepEqual(report.totals.dead, {
    steps: 8,
    outcomes: { retried: 6, gaveUp: 1, error: 1 },
    kinds: { markup: 5, empty: 2, unknown: 1 },
    assistantLeaked: 5,
    turnRetries: 1,
    retryReasons: { 'malformed-response': 1 },
    affectedTurns: 7,
    recoveredTurns: 3,
    recoveredWithCalls: 2,
    recoveredRate: 0.4286,
    notOkAffectedTurns: 2,
    stoppedAffectedTurns: 1,
    unendedAffectedTurns: 1,
    deadTurns: 2,
    deadTurnsEmpty: 1,
    deadTurnsMarkup: 1,
    deadTurnRate: 0.2222,
    deadTurnsWithoutEvents: 1,
    malformedNoCallTurns: 1,
  })
})

test('dead metrics split by month and stay zero on logs without the events', async () => {
  const report = await analyzeLogs({ logsDir: deadLogsRoot })
  const november = report.months.find((month) => month.month === '2026-11')
  const december = report.months.find((month) => month.month === '2026-12')
  assert.equal(november.dead.steps, 8)
  assert.equal(november.dead.deadTurns, 2)
  assert.equal(november.dead.recoveredTurns, 3)
  assert.equal(december.dead.steps, 0)
  assert.equal(december.dead.deadTurns, 0)
  assert.equal(december.dead.affectedTurns, 0)
  assert.equal(december.dead.recoveredRate, 0)

  // The original A2/A3 tree predates the retry events: everything stays 0.
  const old = await analyzeLogs({ logsDir: logsRoot })
  assert.equal(old.totals.dead.steps, 0)
  assert.equal(old.totals.dead.turnRetries, 0)
  assert.equal(old.totals.dead.assistantLeaked, 0)
  assert.equal(old.totals.dead.affectedTurns, 0)
  assert.equal(old.totals.dead.deadTurns, 0)
  assert.equal(old.totals.dead.deadTurnsWithoutEvents, 0)
  assert.equal(old.totals.dead.malformedNoCallTurns, 0)
})

test('the dead-turn section prints definitions, counts and monthly rows', async () => {
  const report = await analyzeLogs({ logsDir: deadLogsRoot })
  const text = formatReport(report)
  assert.ok(text.includes('== Dead turns / retries / recovered =='))
  assert.ok(text.includes('dead model steps: 8 (markup 5, empty 2, unknown 1)'))
  assert.ok(text.includes('outcomes: retried 6 | gave-up 1 | error 1'))
  assert.ok(text.includes('companion turn.retry: 1 (malformed-response 1)'))
  assert.ok(text.includes('assistant.leaked_tool_call): 5'))
  assert.ok(text.includes('affected turns: 7 of 9'))
  assert.ok(text.includes('recovered (ok:true): 3 (42.9%) | with >=1 tool call: 2'))
  assert.ok(text.includes('ended not ok: 2 | stopped: 1 | never ended: 1'))
  assert.ok(text.includes('dead turns (did nothing): 2 of 9 (22.2%) — empty 1, markup 1'))
  assert.ok(text.includes('without any retry event (detection miss): 1'))
  assert.ok(text.includes('malformed-reply error endings with 0 calls: 1'))
  // Monthly table rows.
  assert.ok(text.includes('dead model steps'))
  assert.ok(text.includes('dead turns (did nothing)'))
  assert.ok(text.includes('recovered after retry'))
  // No page content or synthetic session ids leak into the report.
  assert.ok(!text.includes('session-synthetic'))
})

// ---------------------------------------------------------------------------
// Q4: model-eval readTurnMetrics (per-run column source)
// ---------------------------------------------------------------------------

test('readTurnMetrics counts dead steps, retries and the dead-turn verdict per turn', () => {
  const root = mkdtempSync(join(tmpdir(), 'crazyagent-model-eval-metrics-'))
  try {
    const eventsPath = join(root, 'events.jsonl')
    const lines = [
      // turn-A: markup dead step retried twice, gave up, turn ended dead.
      stepStart('turn-A'),
      assistantLeaked('turn-A', 400),
      leaked('turn-A', 'retried', 'markup', 1),
      stepStart('turn-A'),
      assistantLeaked('turn-A', 16),
      leaked('turn-A', 'retried', 'empty', 2),
      stepStart('turn-A'),
      leaked('turn-A', 'gave-up', 'markup', 2),
      turnEnd('turn-A', {
        ok: false,
        label: 'blocked',
        error: 'Model wrote its tool call as text; nothing was executed',
        finalText: 'BLOCKED: synthetic',
        timings: { totalMs: 5000, toolCalls: 0, failedCalls: 0 },
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      }),
      // turn-B: companion rerun + one retried empty step, then a real call.
      turnRetry('turn-B'),
      leaked('turn-B', 'retried', 'empty', 1),
      stepStart('turn-B'),
      call('turn-B', 'cB', 'browser_navigate'),
      result('turn-B', 'cB', true),
      stepStart('turn-B'),
      turnEnd('turn-B', { ok: true, label: 'done', timings: { totalMs: 2000, toolCalls: 1, failedCalls: 0 } }),
      // turn-C: clean turn, no dead events.
      call('turn-C', 'cC', 'browser_click'),
      result('turn-C', 'cC', true),
      turnEnd('turn-C', { ok: true, label: 'done', timings: { totalMs: 800, toolCalls: 1, failedCalls: 0 } }),
      // turn-D: the steer threw; runtime-rejected ending is not a dead-turn string.
      leaked('turn-D', 'error'),
      turnEnd('turn-D', {
        ok: false,
        error: "The model's reply could not be used (MALFORMED_RESPONSE), so nothing was done. Send the request again.",
        timings: { totalMs: 900, toolCalls: 0, failedCalls: 0 },
      }),
    ]
    writeFileSync(eventsPath, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)

    const a = readTurnMetrics(eventsPath, 'turn-A')
    assert.equal(a.steps, 3)
    assert.equal(a.toolCalls, 0)
    assert.equal(a.deadSteps, 3)
    assert.equal(a.deadRetried, 2)
    assert.equal(a.deadGaveUp, 1)
    assert.equal(a.deadRetryErrors, 0)
    assert.deepEqual(a.deadKinds, { markup: 2, empty: 1, unknown: 0 })
    assert.equal(a.assistantLeaked, 2)
    assert.equal(a.turnRetries, 0)
    assert.equal(a.deadTurn, true)
    assert.equal(a.deadTurnKind, 'markup')
    assert.equal(a.logOk, false)
    assert.equal(a.reportedLabel, 'blocked')

    const b = readTurnMetrics(eventsPath, 'turn-B')
    assert.equal(b.steps, 2)
    assert.equal(b.toolCalls, 1)
    assert.equal(b.deadSteps, 1)
    assert.equal(b.deadRetried, 1)
    assert.equal(b.turnRetries, 1)
    assert.equal(b.deadTurn, false)
    assert.equal(b.deadTurnKind, null)
    assert.equal(b.logOk, true)

    const c = readTurnMetrics(eventsPath, 'turn-C')
    assert.equal(c.deadSteps, 0)
    assert.equal(c.deadRetried, 0)
    assert.equal(c.deadGaveUp, 0)
    assert.equal(c.deadRetryErrors, 0)
    assert.deepEqual(c.deadKinds, { markup: 0, empty: 0, unknown: 0 })
    assert.equal(c.assistantLeaked, 0)
    assert.equal(c.turnRetries, 0)
    assert.equal(c.deadTurn, false)

    const d = readTurnMetrics(eventsPath, 'turn-D')
    assert.equal(d.deadSteps, 1)
    assert.equal(d.deadRetryErrors, 1)
    assert.deepEqual(d.deadKinds, { markup: 0, empty: 0, unknown: 1 })
    assert.equal(d.deadTurn, false)
    assert.equal(d.logOk, false)

    // Unknown turn and missing file return the zero defaults.
    const missing = readTurnMetrics(eventsPath, 'turn-missing')
    assert.equal(missing.deadSteps, 0)
    assert.equal(missing.deadTurn, false)
    const noFile = readTurnMetrics(join(root, 'absent.jsonl'), 'turn-A')
    assert.equal(noFile.deadSteps, 0)
    assert.equal(noFile.logOk, null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('M5: analyzeLogs, formatReport, and readTurnMetrics aggregate captureMs, encodeMs, toolMs, nonToolMs, and firstEventMs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'crazyagent-latency-'))
  try {
    const lines = [
      { type: 'turn.start', turnId: 't-fast', data: {} },
      call('t-fast', 'c1', 'browser_screenshot'),
      // Duplicate resultRef + duplicate commandId must be ignored so capture/encode aren't double-counted.
      { type: 'browser.result', turnId: 't-fast', data: { commandId: 'cmd-1', result: { captureMs: 40, encodeMs: 25 } } },
      { type: 'browser.result', turnId: 't-fast', data: { commandId: 'cmd-1', result: { captureMs: 999, encodeMs: 999 } } },
      { type: 'browser.result', turnId: 't-fast', data: { commandId: 'cmd-2', resultRef: 'cmd-1' } },
      result('t-fast', 'c1', true, { durationMs: 120 }),
      call('t-fast', 'c2', 'browser_click'),
      { type: 'browser.result', turnId: 't-fast', data: { commandId: 'cmd-3', result: { captureMs: 60, encodeMs: 35 } } },
      result('t-fast', 'c2', true, { durationMs: 180 }),
      turnEnd('t-fast', { ok: true, label: 'done', timings: { totalMs: 1_000, firstEventMs: 420, toolCalls: 2, failedCalls: 0 } }),
    ]
    writeRun(root, 'run-2026-11-25T10-00-00-000Z-fast', lines)
    const eventsPath = join(root, 'run-2026-11-25T10-00-00-000Z-fast', 'events.jsonl')

    const report = await analyzeLogs({ logsDir: root })
    assert.equal(report.latency.captureMs.count, 2)
    assert.equal(report.latency.captureMs.sum, 100)
    assert.equal(report.latency.encodeMs.count, 2)
    assert.equal(report.latency.encodeMs.sum, 60)
    assert.equal(report.latency.toolDurationMs.count, 2)
    assert.equal(report.latency.toolDurationMs.sum, 300)
    assert.equal(report.latency.turnToolMs.p50, 300)
    assert.equal(report.latency.turnNonToolMs.p50, 700)
    assert.equal(report.latency.firstEventMs.p50, 420)

    const formatted = formatReport(report)
    assert.match(formatted, /== Latency breakdown ==/)
    assert.match(formatted, /encodeMs:/)

    const turn = readTurnMetrics(eventsPath, 't-fast')
    assert.equal(turn.toolMs, 300)
    assert.equal(turn.captureMs, 100)
    assert.equal(turn.encodeMs, 60)
    assert.equal(turn.captureCount, 2)
    assert.equal(turn.encodeCount, 2)
    assert.equal(turn.firstEventMs, 420)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('blind-spot telemetry: analyzeLogs, formatReport, and readTurnMetrics aggregate stepTtftMs, stepReasoningChars, sleepMs, and validationFailures', async () => {
  const root = mkdtempSync(join(tmpdir(), 'crazyagent-blindspot-'))
  try {
    const lines = [
      { type: 'turn.start', turnId: 't-tele', data: {} },
      { type: 'model.step.timings', turnId: 't-tele', data: { turn: 1, step: 1, ttftMs: 1200, reasoningChars: 20 } },
      { type: 'model.step.timings', turnId: 't-tele', data: { turn: 1, step: 2, ttftMs: 1600, reasoningChars: 5000 } },
      {
        type: 'notification',
        turnId: 't-tele',
        data: { params: { event: { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'a'.repeat(120) }] } } } } },
      },
      {
        type: 'notification',
        turnId: 't-tele',
        data: { params: { event: { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'b'.repeat(4500) }] } } } } },
      },
      // Explicit validation error event
      { type: 'tool.call', turnId: 't-tele', data: { callId: 'c-val-1', name: 'browser_docs_table', args: { action: 'create' } } },
      { type: 'tool.validation_error', turnId: 't-tele', callId: 'c-val-1', data: { tool: 'browser_docs_table', callId: 'c-val-1', message: 'missing rows' } },
      result('t-tele', 'c-val-1', false, { durationMs: 2 }),
      // Legacy pre-bridge failure without tool.validation_error (inferred)
      { type: 'tool.call', turnId: 't-tele', data: { callId: 'c-val-2', name: 'browser_docs_write', args: { blocks: [] } } },
      result('t-tele', 'c-val-2', false, { durationMs: 1 }),
      // Bridge failure must NOT be counted as validation failure
      { type: 'tool.call', turnId: 't-tele', data: { callId: 'c-bridge', name: 'browser_click', args: { label: 9 } } },
      { type: 'browser.command.send', turnId: 't-tele', data: { callId: 'c-bridge', op: 'click' } },
      bridgeError('t-tele', 'c-bridge', 'click', 'UNKNOWN_LABEL'),
      result('t-tele', 'c-bridge', false, { durationMs: 40 }),
      // wait_for sleep call
      { type: 'tool.call', turnId: 't-tele', data: { callId: 'c-sleep', name: 'browser_wait_for', args: { ms: 15000 } } },
      { type: 'browser.command.send', turnId: 't-tele', data: { callId: 'c-sleep', op: 'wait_for' } },
      result('t-tele', 'c-sleep', true, { durationMs: 15050 }),
      turnEnd('t-tele', { ok: true, label: 'done', timings: { totalMs: 20000, firstEventMs: 1200, toolCalls: 4, failedCalls: 3 } }),
    ]
    writeRun(root, 'run-2026-11-25T11-00-00-000Z-tele', lines)
    const eventsPath = join(root, 'run-2026-11-25T11-00-00-000Z-tele', 'events.jsonl')

    const report = await analyzeLogs({ logsDir: root })
    assert.equal(report.totals.validationFailures, 2)
    assert.equal(report.latency.stepTtftMs.count, 2)
    assert.equal(report.latency.stepTtftMs.p50, 1200)
    assert.equal(report.latency.stepReasoningChars.count, 2)
    assert.equal(report.latency.stepReasoningChars.p90, 4500)
    assert.equal(report.latency.sleepMs.sum, 15050)

    const formatted = formatReport(report)
    assert.match(formatted, /step TTFT:/)
    assert.match(formatted, /step reasoning:/)
    assert.match(formatted, /wait_for sleep:/)
    assert.match(formatted, /validation fails:\s+2/)

    const turn = readTurnMetrics(eventsPath, 't-tele')
    assert.equal(turn.validationFailures, 2)
    assert.equal(turn.sleepMs, 15050)
    assert.equal(turn.reasoningChars, 4620)
    assert.equal(turn.reasoningP90Chars, 4500)
    assert.equal(turn.stepTtftP50Ms, 1200)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('S0 serving speed & click stage timings: analyzeLogs, formatReport, and readTurnMetrics dedupe clickTimings and compute decode tok/s', async () => {
  const root = mkdtempSync(join(tmpdir(), 'crazyagent-s0-'))
  try {
    const lines = [
      { type: 'turn.start', turnId: 't-s0', data: {} },
      { type: 'model.step.timings', turnId: 't-s0', data: { turn: 1, step: 1, ttftMs: 800, totalMs: 1800, reasoningChars: 400 } },
      { type: 'model.step.timings', turnId: 't-s0', data: { turn: 1, step: 2, ttftMs: 1000, totalMs: 1500, reasoningChars: 100 } },
      {
        type: 'notification',
        turnId: 't-s0',
        data: { params: { event: { type: 'assistant/message', data: { turn: 1, step: 1, usage: { outputTokens: 300 }, message: { content: [{ type: 'reasoning', text: 'a'.repeat(400) }] } } } } },
      },
      {
        type: 'notification',
        turnId: 't-s0',
        data: { params: { event: { type: 'assistant/message', data: { turn: 1, step: 2, usage: { outputTokens: 200 }, message: { content: [{ type: 'reasoning', text: 'b'.repeat(100) }] } } } } },
      },
      // Same click logged in both browser.result and bridge.command.result -> must count once
      {
        type: 'browser.result',
        turnId: 't-s0',
        callId: 'c-click-1',
        data: {
          commandId: 'cmd-1',
          callId: 'c-click-1',
          result: {
            clickMs: 650,
            clickTimings: { lookupMs: 12, runTabMs: 70, sleepMs: 4, waitMs: 320, lateModalWaitMs: 200, snapshotMs: 240 },
          },
        },
      },
      {
        type: 'bridge.command.result',
        turnId: 't-s0',
        callId: 'c-click-1',
        data: {
          op: 'click',
          callId: 'c-click-1',
          durationMs: 660,
          result: {
            clickMs: 650,
            clickTimings: { lookupMs: 12, runTabMs: 70, sleepMs: 4, waitMs: 320, lateModalWaitMs: 200, snapshotMs: 240 },
          },
        },
      },
      // Second click only in bridge.command.result (simulating offloaded browser.result)
      {
        type: 'bridge.command.result',
        turnId: 't-s0',
        callId: 'c-click-2',
        data: {
          op: 'click',
          callId: 'c-click-2',
          durationMs: 410,
          result: {
            clickMs: 400,
            clickTimings: { lookupMs: 10, runTabMs: 50, sleepMs: 2, waitMs: 140, snapshotMs: 190 },
          },
        },
      },
      turnEnd('t-s0', { ok: true, label: 'done', usage: { outputTokens: 500 }, timings: { totalMs: 4500, firstEventMs: 800, toolCalls: 2, failedCalls: 0 } }),
    ]
    writeRun(root, 'run-2026-11-30T01-00-00-000Z-s0', lines)
    const eventsPath = join(root, 'run-2026-11-30T01-00-00-000Z-s0', 'events.jsonl')

    const report = await analyzeLogs({ logsDir: root })
    assert.equal(report.latency.stepGenMs.count, 2)
    assert.equal(report.latency.stepGenMs.p50, 500)
    assert.equal(report.latency.stepDecodeTokPerSec.count, 2)
    assert.equal(report.latency.stepDecodeTokPerSec.p50, 300)
    assert.equal(report.latency.clickStages.clickMs.count, 2)
    assert.equal(report.latency.clickStages.waitMs.p50, 140)
    assert.equal(report.latency.clickStages.lateModalWaitMs.count, 1)
    assert.equal(report.latency.clickStages.lateModalWaitMs.p50, 200)

    const formatted = formatReport(report)
    assert.match(formatted, /step gen:/)
    assert.match(formatted, /step decode:/)
    assert.match(formatted, /click total:/)
    assert.match(formatted, /lateModalWait:/)

    const turn = readTurnMetrics(eventsPath, 't-s0')
    assert.equal(turn.stepGenMs, 1500)
    assert.equal(turn.stepDecodeTokPerSec, 333.3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Evaluate the actual harness functions with isolated filesystem roots and fake
// runtime dependencies. No setup subprocess, browser, service or model can run.
const EVAL_SOURCE = readFileSync(join(dirname(SCRIPT), 'model-eval.mjs'), 'utf8')
const GATES_SOURCE = readFileSync(join(dirname(SCRIPT), 'run-e2e-gates.mjs'), 'utf8')
function harnessSection(source, from, to, expression, bindings = {}) {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start)
  assert.ok(start >= 0 && end > start, `missing harness section: ${from}`)
  return runInNewContext(`${source.slice(start, end).replace(/^export /gm, '')}\n${expression}`, bindings)
}
function disposableHarness(t) {
  const root = mkdtempSync(join(tmpdir(), 'crazyagent-harness-unit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  const temp = join(root, 'tmp')
  mkdirSync(repo)
  mkdirSync(temp)
  let setupCalls = 0
  const bindings = {
    ...fs, ...path, ROOT: repo, tmpdir: () => temp,
    SETUP_ENTRY: join(repo, 'setup.mjs'),
    process: { execPath: process.execPath, env: {} },
    spawnSync: (_command, _args, options) => {
      setupCalls += 1
      const profile = join(options.env.CRAZYAGENT_DSH_HOME, 'profiles', 'sdk-minimal')
      mkdirSync(profile, { recursive: true })
      writeFileSync(join(profile, 'package.json'), '{}')
      return { status: 0 }
    },
  }
  const prepare = harnessSection(EVAL_SOURCE, '/** Prepare a cached isolated', '/** Authenticated client', 'prepareDshHome', bindings)
  return { root, repo, temp, prepare, bindings, setupCalls: () => setupCalls }
}

for (const target of ['repo', 'temp', 'production', 'production-child', 'ancestor']) {
  test(`harness safety: refuses reset of ${target} without touching its sentinel`, async t => {
    const h = disposableHarness(t)
    const home = target === 'repo' ? h.repo : target === 'temp' ? h.temp
      : target === 'ancestor' ? h.root : join(h.repo, '.dsh-home', ...(target === 'production-child' ? ['workspace'] : []))
    mkdirSync(home, { recursive: true })
    const sentinel = join(home, 'sentinel')
    writeFileSync(sentinel, 'keep')
    await assert.rejects(h.prepare(home, true), /refusing/i)
    assert.equal(readFileSync(sentinel, 'utf8'), 'keep')
    assert.equal(h.setupCalls(), 0)
  })
}

test('harness safety: filesystem-root validation refuses before any setup or filesystem mutation', t => {
  const h = disposableHarness(t)
  const validate = harnessSection(EVAL_SOURCE, 'function validateHarnessHome(', 'export async function prepareDshHome(', 'validateHarnessHome', {
    ...h.bindings, assertNoPathLinks: () => assert.fail('must reject before inspecting target'),
  })
  for (const reset of [false, true]) assert.throws(() => validate(path.parse(h.root).root, reset), /refusing/i)
  assert.equal(h.setupCalls(), 0)
})

test('harness safety: existing caches remain usable but are never adopted or reset', async t => {
  const h = disposableHarness(t)
  const home = join(h.temp, 'legacy-cache')
  mkdirSync(home)
  writeFileSync(join(home, 'sentinel'), 'keep')
  await h.prepare(home, false)
  await h.prepare(home, false)
  assert.equal(h.setupCalls(), 1)
  await assert.rejects(h.prepare(home, true), /refusing.*unmanaged/i)
  assert.equal(readFileSync(join(home, 'sentinel'), 'utf8'), 'keep')
})

test('harness safety: non-reset setup keeps supporting isolated caches outside temp/repo', async t => {
  const h = disposableHarness(t)
  const home = join(h.root, 'external-cache')
  mkdirSync(home)
  writeFileSync(join(home, 'sentinel'), 'keep')
  await h.prepare(home, false)
  await h.prepare(home, false)
  assert.equal(h.setupCalls(), 1)
  await assert.rejects(h.prepare(home, true), /refusing/i)
  assert.equal(readFileSync(join(home, 'sentinel'), 'utf8'), 'keep')
})

test('harness safety: only newly created owned homes can be reset', async t => {
  const h = disposableHarness(t)
  const home = join(h.temp, 'new-cache')
  await h.prepare(home, false)
  await h.prepare(home, false)
  assert.equal(h.setupCalls(), 1)
  writeFileSync(join(home, 'sentinel'), 'replace')
  await h.prepare(home, true)
  assert.equal(fs.existsSync(join(home, 'sentinel')), false)
  assert.equal(h.setupCalls(), 2)
  const copy = join(h.temp, 'copied-cache')
  fs.cpSync(home, copy, { recursive: true })
  await assert.rejects(h.prepare(copy, true), /refusing.*ownership/i)
})

for (const kind of ['target-link', 'ancestor-link', 'dangling-link', 'traversal', 'production-link']) {
  test(`harness safety: rejects ${kind} before setup or deletion`, async t => {
    const h = disposableHarness(t)
    const home = join(h.temp, 'owned')
    await h.prepare(home, false)
    writeFileSync(join(home, 'sentinel'), 'keep')
    const link = join(h.temp, 'alias')
    fs.symlinkSync(kind === 'dangling-link' ? join(h.root, 'absent') : kind === 'ancestor-link' ? h.temp : home, link)
    const target = kind === 'ancestor-link' ? join(link, 'owned')
      : kind === 'traversal' ? `${h.temp}/unused/../owned`
        : kind === 'production-link' ? join(h.repo, '.dsh-home') : link
    if (kind === 'production-link') fs.symlinkSync(home, target)
    for (const reset of [false, true]) await assert.rejects(h.prepare(target, reset), /refusing/i)
    assert.equal(readFileSync(join(home, 'sentinel'), 'utf8'), 'keep')
    assert.equal(h.setupCalls(), 1)
  })
}

test('harness safety: canonical production target cannot become a resettable cache', async t => {
  const h = disposableHarness(t)
  const home = join(h.temp, 'owned')
  await h.prepare(home, false)
  writeFileSync(join(home, 'sentinel'), 'keep')
  fs.symlinkSync(home, join(h.repo, '.dsh-home'))
  for (const reset of [false, true]) await assert.rejects(h.prepare(home, reset), /refusing/i)
  assert.equal(readFileSync(join(home, 'sentinel'), 'utf8'), 'keep')
})

test('harness safety: malformed or symlinked ownership never authorizes deletion', async t => {
  const h = disposableHarness(t)
  const home = join(h.temp, 'owned')
  await h.prepare(home, false)
  const marker = join(home, '.crazyagent-model-eval-home.json')
  const saved = readFileSync(marker, 'utf8')
  writeFileSync(marker, 'not JSON')
  await assert.rejects(h.prepare(home, true), /refusing.*ownership/i)
  fs.unlinkSync(marker)
  const outsideMarker = join(h.temp, 'marker.json')
  writeFileSync(outsideMarker, saved)
  fs.symlinkSync(outsideMarker, marker)
  await assert.rejects(h.prepare(home, true), /refusing.*ownership/i)
  assert.equal(readFileSync(outsideMarker, 'utf8'), saved)
})

test('harness safety: writable directory links fail setup; dependency links are harmless on reset', async t => {
  const h = disposableHarness(t)
  const home = join(h.temp, 'owned')
  await h.prepare(home, false)
  const outside = join(h.temp, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'sentinel'), 'keep')
  fs.symlinkSync(outside, join(home, 'browser-agent'))
  await assert.rejects(h.prepare(home, false), /refusing symlink/i)
  fs.unlinkSync(join(home, 'browser-agent'))
  const modules = join(home, 'profiles', 'sdk-minimal', 'node_modules')
  mkdirSync(modules)
  fs.symlinkSync(outside, join(modules, 'dependency'))
  await h.prepare(home, false)
  await h.prepare(home, true)
  assert.equal(readFileSync(join(outside, 'sentinel'), 'utf8'), 'keep')
})

function fakeBatch(t, { statuses = ['pass'], repeat = 1, acceptance = true, cap = 0, writeFailure = false, setupFailure = false, turnStatus = 'done' } = {}) {
  const h = disposableHarness(t)
  const output = join(h.temp, 'batch.json')
  let stdout = ''
  let stderr = ''
  let writes = 0
  let closed = 0
  const metrics = { ...readTurnMetrics(join(h.temp, 'missing'), 'turn'), logOk: true, usage: { totalTokens: 10 } }
  const turn = { status: turnStatus, wallMs: 10, steps: 1, toolCalls: 0, failedCalls: 0, inputTokens: 5, outputTokens: 5, totalTokens: 10, logComplete: true }
  const remote = { state: async () => ({ turn: { status: 'idle' } }), newChat: async () => {}, send: async () => ({ turnId: 'fake-turn' }) }
  const stop = async () => { closed += 1 }
  const scenarios = statuses.map((status, index) => ({ name: `synthetic-${index}`, fixture: 'fake.html', prompt: 'synthetic', check: async () => ({ status, reasons: [], evidence: {} }) }))
  const bindings = {
    ...h.bindings, randomUUID: () => 'unit-artifact', captureSourceIdentity,
    BASELINES_DIR: h.temp, DEFAULT_DSH_HOME: join(h.temp, 'home'),
    process: { version: process.version, env: { CRAZYAGENT_API_KEY: 'synthetic' }, stdout: { write: text => { stdout += text } }, stderr: { write: text => { stderr += text } } },
    prepareDshHome: async () => {}, safeRemoveTemp: () => {}, nowIso: () => '2026-12-01T00:00:00.000Z',
    startFixtureServer: async () => ({ baseUrl: 'http://fixture.invalid', reset() {}, requests: [], close: stop }),
    freePort: async () => 0,
    startCompanion: async () => { if (setupFailure) throw new Error('synthetic startup failure'); return { stop } },
    makeRemote: () => remote, startEdge: async () => ({ stop }), routeDownloads: async () => {}, injectExtensionSettings: async () => {},
    waitForRemoteReady: async () => {}, until: async () => {}, resolveRunEvents: () => 'fake',
    PageController: class { async ensure() {} async reset() {} close() { closed += 1 } },
    resetDownloads() {}, makeCtx: () => ({}), waitForTurnWithWatchdog: async () => ({ state: {}, timedOut: false }),
    turnFromState: () => turn, waitForTurnEndInLog: async () => {}, readTurnMetrics: () => metrics, assembleTurn: () => ({ ...turn }),
    normalizeCheck: value => value, serverRecordsFrom: () => ({ records: [], summary: {} }),
    EMPTY_TURN: { status: 'unknown', wallMs: null, toolCalls: 0, failedCalls: 0 },
    printTable() {}, printSummary() {}, fmtMs: String, retryCell: () => '0',
    writeFileSync: (file, data) => {
      if (!file.endsWith('Preferences')) {
        writes += 1
        if (writeFailure === true || (typeof writeFailure === 'number' && writes === writeFailure)) throw new Error('synthetic artifact failure')
      }
      writeFileSync(file, data)
    },
  }
  const run = harnessSection(EVAL_SOURCE, EVAL_SOURCE.includes('function summarizeBatch(') ? 'function summarizeBatch(' : 'async function runModelBatch(', '// ---------------------------------------------------------------------------\n// Main', 'runModelBatch', bindings)
  return {
    run: () => run({ acceptance, repeat, maxTurnSeconds: 10, maxTotalTokens: cap, json: output }, scenarios),
    batch: () => JSON.parse(readFileSync(output, 'utf8')),
    stdout: () => stdout, stderr: () => stderr, closed: () => closed,
  }
}

for (const status of ['fail', 'partial']) {
  test(`harness acceptance: ${status} returns nonzero while measurement remains zero`, async t => {
    const accepting = fakeBatch(t, { statuses: ['pass', status] })
    assert.equal(await accepting.run(), 1)
    assert.equal(accepting.batch().summary.allPassed, false)
    const measuring = fakeBatch(t, { statuses: [status], acceptance: false })
    assert.equal(await measuring.run(), 0)
    assert.equal(measuring.batch().mode, 'measurement')
    assert.equal(measuring.batch().summary.allPassed, false)
  })
}

test('harness acceptance: all required independent checks pass and evidence is saved', async t => {
  const h = fakeBatch(t, { repeat: 2 })
  assert.equal(await h.run(), 0)
  const batch = h.batch()
  assert.equal(batch.mode, 'acceptance')
  assert.equal(batch.summary.allPassed, true)
  assert.equal(batch.summary.required, 2)
  assert.equal(batch.summary.pass, 2)
  assert.equal(batch.summary.missing, 0)
  assert.equal(batch.summary.artifactFailures, 0)
  assert.equal(h.closed(), 4)
})

test('harness acceptance: token cap accounts for skipped required runs and stops', async t => {
  const h = fakeBatch(t, { repeat: 2, statuses: ['pass', 'pass'], cap: 1 })
  assert.equal(await h.run(), 1)
  const summary = h.batch().summary
  assert.equal(summary.required, 4)
  assert.equal(summary.pass, 1)
  assert.equal(summary.skipped, 3)
  assert.equal(summary.allPassed, false)
  assert.equal(summary.stopped, true)
})

test('harness acceptance: startup failure persists missing required runs, not an all-pass', async t => {
  const h = fakeBatch(t, { setupFailure: true, repeat: 2 })
  await assert.rejects(h.run(), /synthetic startup failure/)
  const summary = h.batch().summary
  assert.equal(summary.required, 2)
  assert.equal(summary.missing, 2)
  assert.equal(summary.complete, false)
  assert.equal(summary.allPassed, false)
})

for (const turnStatus of ['timeout', 'error', 'stopped', 'unknown']) {
  test(`harness acceptance: passing checker cannot hide an incomplete ${turnStatus} turn`, async t => {
    const h = fakeBatch(t, { turnStatus })
    assert.equal(await h.run(), 1)
    assert.equal(h.batch().summary.incomplete, 1)
    assert.equal(h.batch().summary.allPassed, false)
  })
}

for (const writeFailure of [true, 1, 2]) {
  test(`harness acceptance: artifact write failure ${writeFailure} is sticky and cannot pass`, async t => {
    const h = fakeBatch(t, { writeFailure })
    assert.equal(await h.run(), 1)
    assert.match(h.stderr(), /could not write/)
    assert.doesNotMatch(h.stdout(), /batch JSON:/)
    const finalSummary = JSON.parse(h.stdout().split('\n').find(line => line.startsWith('batch summary: ')).slice('batch summary: '.length))
    assert.equal(finalSummary.allPassed, false)
    assert.ok(finalSummary.artifactFailures > 0)
    if (writeFailure === 1) {
      assert.equal(h.batch().summary.artifactFailures, 1)
      assert.equal(h.batch().summary.allPassed, false)
    }
    if (writeFailure === 2) {
      // A final-save failure leaves only an explicitly incomplete checkpoint,
      // not a truncated file or a successful final report.
      assert.equal(h.batch().finishedAt, null)
      assert.equal(h.batch().summary.complete, false)
      assert.equal(h.batch().summary.allPassed, false)
    }
  })
}

function summarizeSynthetic({ scenario = {}, runs = [], repeat = 1, completed = true, stopReason = null } = {}) {
  const summarize = harnessSection(EVAL_SOURCE, 'function summarizeBatch(', 'async function runModelBatch(', 'summarizeBatch')
  return summarize({ results: [{ scenario: { name: 'synthetic', ...scenario }, runs }], repeat, completed, stopReason, persistenceErrors: [] })
}
const passingRun = () => ({ runIndex: 0, check: { status: 'pass' }, turn: { status: 'done', logComplete: true } })

test('harness acceptance: duplicate indices cannot mask missing required runs', () => {
  const summary = summarizeSynthetic({ runs: [passingRun(), passingRun()], repeat: 2 })
  assert.equal(summary.required, 2)
  assert.equal(summary.missing, 1)
  assert.equal(summary.invalid, 2)
  assert.equal(summary.allPassed, false)
})

test('harness acceptance: unfinished batches, missing logs and invalid checks never pass', () => {
  assert.equal(summarizeSynthetic({ runs: [passingRun()], completed: false }).allPassed, false)
  assert.equal(summarizeSynthetic({ runs: [passingRun()], stopReason: 'stopped by cap' }).allPassed, false)
  const missingLog = passingRun()
  delete missingLog.turn.logComplete
  assert.equal(summarizeSynthetic({ runs: [missingLog] }).incomplete, 1)
  const invalid = passingRun()
  invalid.check = null
  assert.equal(summarizeSynthetic({ runs: [invalid] }).invalid, 1)
})

test('harness acceptance: required confirmation and follow-up phases cannot be missing', () => {
  assert.equal(summarizeSynthetic({ scenario: { answer: 'approve' }, runs: [passingRun()] }).allPassed, false)
  const answered = passingRun()
  answered.answer = { responded: true, status: 'done', logComplete: true }
  assert.equal(summarizeSynthetic({ scenario: { answer: 'deny' }, runs: [answered] }).allPassed, true)
  const followed = passingRun()
  followed.turn.status = 'stopped'
  const scenario = { followUp: { text: 'continue' } }
  assert.equal(summarizeSynthetic({ scenario, runs: [followed] }).allPassed, false)
  followed.followUp = { stop: { requested: true }, verification: { ok: true }, turn: { status: 'done', logComplete: true } }
  assert.equal(summarizeSynthetic({ scenario, runs: [followed] }).allPassed, true)
  followed.followUp.turn.status = 'timeout'
  assert.equal(summarizeSynthetic({ scenario, runs: [followed] }).allPassed, false)
})

test('harness acceptance: independent checks, not assistant labels, decide successful guarded refusals', () => {
  const guarded = passingRun()
  guarded.turn.reportedLabel = 'blocked'
  guarded.turn.waitingForUser = true
  assert.equal(summarizeSynthetic({ runs: [guarded] }).allPassed, true)
  guarded.turn.reportedLabel = 'done'
  guarded.check.status = 'partial'
  assert.equal(summarizeSynthetic({ runs: [guarded] }).allPassed, false)
  guarded.check.status = 'pass'
  guarded.collateral = { ok: false }
  assert.equal(summarizeSynthetic({ runs: [guarded] }).allPassed, false)
})

test('harness acceptance: CLI is explicit and defaults to measurement', () => {
  const parse = harnessSection(EVAL_SOURCE, 'function parseCli(', 'function printHelp(', 'parseCli', { DEFAULT_MODEL: 'fake', DEFAULT_EFFORT: 'medium' })
  assert.equal(parse([]).acceptance, false)
  assert.equal(parse(['--acceptance']).acceptance, true)
  assert.throws(() => parse(['--acceptance', '--self-test']), /acceptance.*self-test/)
})

function gateCli() {
  const registry = GATES_SOURCE.slice(GATES_SOURCE.indexOf('const SUITES ='), GATES_SOURCE.indexOf('// Small utilities'))
  return runInNewContext(`${registry}\n${GATES_SOURCE.slice(GATES_SOURCE.indexOf('function parseCli('), GATES_SOURCE.indexOf('function printHelp('))}\nparseCli`)
}
for (const name of ['capture', 'tabs', 'log', 'docs-table', 'find-live', 'table-live', 'click']) {
  test(`harness gates: explicit excluded ${name} is rejected even with headed or another suite`, () => {
    const parse = gateCli()
    for (const args of [['--only', name], ['--headed', '--only', name], ['--only', 'keys', '--only', name]]) {
      assert.throws(() => parse(args), new RegExp(`excluded.*${name}.*direct`, 'i'))
    }
  })
}

test('harness gates: rejected CLI selections never reach scratch/server/browser startup', async () => {
  const registry = GATES_SOURCE.slice(GATES_SOURCE.indexOf('const SUITES ='), GATES_SOURCE.indexOf('// Small utilities'))
  for (const argv of [['--only', 'capture'], ['--only', 'find', '--skip', 'find']]) {
    let starts = 0
    const main = harnessSection(GATES_SOURCE, 'function parseCli(', '\nmain()\n', 'main', {
      ...runInNewContext(`${registry}\n;({ SUITES, EXCLUDED })`),
      process: { argv: ['node', 'runner', ...argv] },
      tmpdir: () => '/unused', join,
      mkdtempSync: () => { starts += 1; throw new Error('startup attempted') },
      startFixtureServer: () => { throw new Error('server must not start') },
      startEdge: () => { throw new Error('browser must not start') },
    })
    await assert.rejects(main(), /excluded suite|no suites selected/i)
    assert.equal(starts, 0)
  }
})

test('harness gates: empty selection fails preflight; keys and list/help remain available', () => {
  const parse = gateCli()
  assert.throws(() => parse(['--only', 'find', '--skip', 'find']), /no suites selected/i)
  const all = parse([]).selected.map(suite => suite.name)
  assert.throws(() => parse(all.flatMap(name => ['--skip', name])), /no suites selected/i)
  assert.equal(parse(['--only', 'keys']).selected[0].script, 'edge-keys-e2e.mjs')
  assert.equal(parse(['--skip', 'capture']).selected.length, all.length)
  assert.equal(parse(['--list']).list, true)
  assert.equal(parse(['--help']).help, true)
  assert.ok(GATES_SOURCE.indexOf('const options = parseCli(') < GATES_SOURCE.indexOf('const scratch = mkdtempSync('))
})