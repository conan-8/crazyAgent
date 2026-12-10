import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  analyzeSessionEvents,
  analyzeSessions,
  estimateUsageCost,
  formatContextLoadReport,
  parseViewSections,
} from '../../../scripts/analyze-context-load.mjs'
import {
  collectSessionGenerations,
  extractGenerationIds,
  fetchGenerationMeta,
} from '../../../scripts/lookup-openrouter-provider.mjs'
import {
  buildProbePayload,
  planProbes,
  probeOneEffort,
  toWireEffort,
} from '../../../scripts/probe-openrouter-effort.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'analyze-context-load.mjs')
const PROBE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'probe-openrouter-effort.mjs')

let rootDir

before(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'crazyagent-context-load-'))
})

after(() => {
  if (rootDir) rmSync(rootDir, { recursive: true, force: true })
})

test('parseViewSections separates action body, view header, and labels for full and compact views', () => {
  const full = [
    'clicked label 3: button "Save"',
    'result: changed (dom-mutations:1)',
    'tab 7 "Doc" https://docs.google.com/document/d/abc/edit',
    'viewport 1280x720 css; image 1280x720 px; css/imagePx 1.000; view #4',
    'scroll div.kix-appview-editor y=120/2400; at_top=false at_bottom=false',
    'labels (click by number): 2',
    '[3] button "Save"',
    '[4] textbox "Title"',
  ].join('\n')

  const parsed = parseViewSections(full)
  assert.equal(parsed.hasView, true)
  assert.equal(parsed.headerLines.length, 3)
  assert.equal(parsed.labelLines.length, 3)
  assert.deepEqual(parsed.labelEntries.map(e => e.id), [3, 4])
  assert.ok(parsed.bodyChars > 0)

  const compactHeader = [
    'clicked label 3: button "Save"',
    'view #5 · scroll div.kix-appview-editor y=120/2400',
    'labels delta (2 listed): +0 ~1 -0',
    '~[3] button "Saved"',
  ].join('\n')
  const parsedCompact = parseViewSections(compactHeader)
  assert.equal(parsedCompact.hasView, true)
  assert.equal(parsedCompact.headerLines.length, 1)
  assert.equal(parsedCompact.labelLines.length, 2)
})

test('analyzeSessionEvents tracks token composition, offloads, redundancy, and TTFT without leaking text', () => {
  const events = [
    { type: 'session', id: 'session-synth001', createdAt: 1_800_000_000_000 },
    { type: 'turn/start', seq: 1, time: 1_800_000_000_100, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: 1_800_000_000_200,
      data: {
        content: [
          {
            type: 'text',
            text: '<current_view>\ntab 7 "Page" https://example.test/secret\nviewport 1280x720 css; image 1280x720 px\nscroll document y=0/100; at_top=true at_bottom=true\nlabels (click by number): 2\n[1] button "One"\n[2] button "Two"\n</current_view>\n\nDo SECRET_PROMPT_TEXT',
          },
          { type: 'image', attachment: { attachmentId: 'img-0' } },
        ],
      },
    },
    { type: 'step/start', seq: 3, time: 1_800_000_000_300, data: { turn: 1, step: 1 } },
    {
      type: 'assistant/message',
      seq: 4,
      time: 1_800_000_001_500,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'reasoning', text: 'think one' }, { type: 'tool-call', id: 'c1', name: 'browser_click', arguments: '{"label":1}' }] },
        usage: { inputTokens: 25000, outputTokens: 120, totalTokens: 25120 },
      },
    },
    { type: 'tool/call', seq: 5, time: 1_800_000_001_500, data: { turn: 1, step: 1, callId: 'c1', name: 'browser_click', arguments: '{"label":1}' } },
    {
      type: 'tool/result',
      seq: 6,
      time: 1_800_000_001_700,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'toolResult',
          content: [
            {
              type: 'text',
              text: 'clicked label 1: button "One"\nresult: changed (dom)\ntab 7 "Page" https://example.test/secret\nviewport 1280x720 css; image 1280x720 px; view #1\nscroll document y=0/100; at_top=true at_bottom=true\nlabels (click by number): 2\n[1] button "One"\n[2] button "Two"',
            },
            { type: 'image', attachment: { attachmentId: 'img-1' } },
          ],
        },
      },
    },
    { type: 'image/offload', seq: 7, time: 1_800_000_001_750, data: { targets: [{ seq: 2, imageIndexes: [0] }] } },
    { type: 'step/start', seq: 8, time: 1_800_000_001_800, data: { turn: 1, step: 2 } },
    {
      type: 'assistant/message',
      seq: 9,
      time: 1_800_000_003_200,
      data: {
        turn: 1,
        step: 2,
        message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'browser_click', arguments: '{"label":2}' }] },
        usage: { inputTokens: 3200, cacheReadTokens: 24500, outputTokens: 80, totalTokens: 27780 },
      },
    },
    { type: 'tool/call', seq: 10, time: 1_800_000_003_200, data: { turn: 1, step: 2, callId: 'c2', name: 'browser_click', arguments: '{"label":2}' } },
    { type: 'turn/end', seq: 11, time: 1_800_000_004_000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const timingsByStep = new Map([['session-synth001:1:1', 1100], ['session-synth001:1:2', 1250]])
  const analyzed = analyzeSessionEvents(events, { timingsByStep })
  assert.equal(analyzed.turns.length, 1)
  const turn = analyzed.turns[0]
  assert.equal(turn.stepCount, 2)
  assert.equal(turn.singleCallSteps, 2)
  assert.equal(turn.offloadSteps, 1)
  assert.equal(turn.offloadUncachedTokens, 3200)
  assert.equal(turn.totalImages, 2)
  assert.equal(turn.offloadedImages, 1)
  assert.equal(turn.liveImages, 1)
  assert.equal(turn.labelLinesTotal, 2)
  assert.equal(turn.labelLinesIdentical, 2)
  assert.equal(turn.steps[0].ttftMs, 1100)
  assert.equal(turn.steps[1].ttftMs, 1250)

  const cost = estimateUsageCost({ inputTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 })
  assert.ok(Math.abs(cost.totalUsd - 0.753) < 1e-6)
})

test('analyzeSessions and CLI aggregate across session directories without leaking raw text', async () => {
  const sessionsDir = join(rootDir, 'sessions', 'ws-1', 'session-abc12345')
  const logsDir = join(rootDir, 'logs', 'run-2026-11-26T00-00-00-000Z-a')
  mkdirSync(sessionsDir, { recursive: true })
  mkdirSync(logsDir, { recursive: true })

  const events = [
    { type: 'session', id: 'session-abc12345', createdAt: Date.parse('2026-11-25T12:00:00Z') },
    { type: 'turn/start', seq: 1, time: Date.parse('2026-11-25T12:00:00Z'), data: { turn: 1 } },
    { type: 'assistant/message', seq: 2, time: Date.parse('2026-11-25T12:00:02Z'), data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'browser_click', arguments: '{"label":1}' }] }, usage: { inputTokens: 25000, cacheReadTokens: 0, outputTokens: 100 } } },
    { type: 'tool/call', seq: 3, time: Date.parse('2026-11-25T12:00:02Z'), data: { turn: 1, step: 1, callId: 'c1', name: 'browser_click', arguments: '{"label":1}' } },
    { type: 'tool/result', seq: 4, time: Date.parse('2026-11-25T12:00:03Z'), data: { turn: 1, step: 1, message: { role: 'toolResult', content: [{ type: 'text', text: 'clicked label 1\ntab 1 "PRIVATE_TITLE" https://private.example.com/secret\nviewport 1280x720 css\nscroll document y=0/0\nlabels (click by number): 1\n[1] button "PRIVATE_BTN"' }] } } },
    { type: 'turn/end', seq: 5, time: Date.parse('2026-11-25T12:00:05Z'), data: { turn: 1 } },
  ]
  writeFileSync(join(sessionsDir, 'session.v4.jsonl'), `${events.map(e => JSON.stringify(e)).join('\n')}\n`)
  writeFileSync(join(logsDir, 'events.jsonl'), `${JSON.stringify({ type: 'model.step.timings', sessionId: 'session-abc12345', data: { turn: 1, step: 1, ttftMs: 1400 } })}\n`)

  const report = await analyzeSessions({ sessionsDir: join(rootDir, 'sessions'), logsDir: join(rootDir, 'logs'), sinceMs: Date.parse('2026-11-18T00:00:00Z') })
  assert.equal(report.sessionsCount, 1)
  assert.equal(report.turnsCount, 1)
  assert.equal(report.stepsCount, 1)
  assert.equal(report.ttftMs.median, 1400)
  const text = formatContextLoadReport(report)
  assert.doesNotMatch(text, /PRIVATE_TITLE|PRIVATE_BTN|private\.example\.com/)

  const stdout = execFileSync(process.execPath, [SCRIPT, '--sessions', join(rootDir, 'sessions'), '--logs', join(rootDir, 'logs'), '--since', '2026-11-18', '--json'], { encoding: 'utf8' })
  const parsed = JSON.parse(stdout)
  assert.equal(parsed.stepsCount, 1)
})

test('S0 serving metrics: analyzeSessionEvents, formatContextLoadReport, and lookup-openrouter-provider extract decode tok/s and responseIds', async () => {
  const events = [
    { type: 'session', id: 'session-srv001', createdAt: 1_800_000_000_000 },
    { type: 'turn/start', seq: 1, time: 1_800_000_000_100, data: { turn: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      time: 1_800_000_002_100,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          source: { replayState: { response: { responseId: 'gen-1790000-abc', model: 'deepseek/deepseek-v4.1-flash-1017' } } },
          content: [{ type: 'tool-call', id: 'c1', name: 'browser_click', arguments: '{"label":1}' }],
        },
        usage: { inputTokens: 20000, cacheReadTokens: 0, outputTokens: 300 },
      },
    },
    {
      type: 'assistant/message',
      seq: 3,
      time: 1_800_000_004_100,
      data: {
        turn: 1,
        step: 2,
        message: {
          role: 'assistant',
          source: { replayState: { response: { responseId: 'gen-1790001-def', model: 'deepseek/deepseek-v4.1-flash-1017' } } },
          content: [{ type: 'text', text: 'DONE' }],
        },
        usage: { inputTokens: 500, cacheReadTokens: 20000, outputTokens: 200 },
      },
    },
    { type: 'turn/end', seq: 4, time: 1_800_000_005_000, data: { turn: 1 } },
  ]
  const timingsByStep = new Map([
    ['session-srv001:1:1', { ttftMs: 800, totalMs: 1800, reasoningMs: 800 }],
    ['session-srv001:1:2', { ttftMs: 1000, totalMs: 1500, reasoningMs: 300 }],
  ])
  const analyzed = analyzeSessionEvents(events, { timingsByStep })
  const turn = analyzed.turns[0]
  assert.equal(turn.steps[0].genMs, 1000)
  assert.equal(turn.steps[0].decodeTokPerSec, 300)
  assert.equal(turn.steps[1].genMs, 500)
  assert.equal(turn.steps[1].decodeTokPerSec, 400)
  assert.equal(turn.serving.ttftP50Ms, 800)
  assert.equal(turn.serving.pooledDecodeTokPerSec, 333.3)
  assert.equal(turn.serving.firstResponseId, 'gen-1790000-abc')

  const firstPerTurn = extractGenerationIds(events)
  assert.equal(firstPerTurn.length, 1)
  assert.equal(firstPerTurn[0].responseId, 'gen-1790000-abc')
  const allSteps = extractGenerationIds(events, { allSteps: true })
  assert.equal(allSteps.length, 2)

  const sessionsDir = join(rootDir, 'srv-sessions', 'ws', 'session-srv001')
  mkdirSync(sessionsDir, { recursive: true })
  writeFileSync(join(sessionsDir, 'session.v4.jsonl'), `${events.map(e => JSON.stringify(e)).join('\n')}\n`)
  const collected = collectSessionGenerations({ sessionsDir: join(rootDir, 'srv-sessions'), sinceMs: 0 })
  assert.equal(collected.length, 1)
  assert.equal(collected[0].responseId, 'gen-1790000-abc')

  const fetched = await fetchGenerationMeta('gen-1790000-abc', {
    apiKey: 'sk-test-secret',
    fetchImpl: async (url, init) => {
      assert.match(String(url), /\/generation\?id=gen-1790000-abc$/)
      assert.equal(init.headers.authorization, 'Bearer sk-test-secret')
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            provider_name: 'DeepInfra',
            model: 'deepseek/deepseek-v4.1-flash-1017',
            latency: 812,
            generation_time: 1000,
            native_tokens_completion: 420,
            total_cost: 0.0004,
          },
        }),
      }
    },
  })
  assert.equal(fetched.ok, true)
  assert.equal(fetched.providerName, 'DeepInfra')
  assert.equal(fetched.tokPerSec, 420)
})

test('S0 effort & :nitro probe builds wire payloads, parses SSE streams, handles 404, and runs --dry-run offline', async () => {
  assert.equal(toWireEffort('off'), 'none')
  assert.equal(toWireEffort('minimal'), 'minimal')
  assert.equal(toWireEffort('medium'), 'medium')

  const plan = planProbes({ model: 'deepseek/deepseek-v4.1-flash-1017', repeat: 1 })
  assert.deepEqual(
    plan.map(p => `${p.model}@${p.wireEffort}`),
    [
      'deepseek/deepseek-v4.1-flash-1017@none',
      'deepseek/deepseek-v4.1-flash-1017@minimal',
      'deepseek/deepseek-v4.1-flash-1017@low',
      'deepseek/deepseek-v4.1-flash-1017@medium',
      'deepseek/deepseek-v4.1-flash-1017@high',
      'deepseek/deepseek-v4.1-flash-1017:nitro@low',
    ],
  )
  const payload = buildProbePayload({ model: 'deepseek/deepseek-v4.1-flash-1017', effort: 'off' })
  assert.deepEqual(payload.reasoning, { effort: 'none' })
  assert.equal(payload.stream, true)

  const sseBody = [
    'data: {"id":"gen-probe-1","model":"deepseek/deepseek-v4.1-flash-1017","choices":[{"delta":{"reasoning":"Step 1: 3+4+2+2+2=13"}}]}',
    'data: {"id":"gen-probe-1","model":"deepseek/deepseek-v4.1-flash-1017","choices":[{"delta":{"content":"13"},"finish_reason":"stop"}],"usage":{"prompt_tokens":60,"completion_tokens":40,"completion_tokens_details":{"reasoning_tokens":38}}}',
    'data: [DONE]',
    '',
  ].join('\n')
  const ticks = [1000, 1400, 1900]
  let tickIndex = 0
  const now = () => ticks[Math.min(tickIndex++, ticks.length - 1)]
  const okRes = await probeOneEffort({
    apiKey: 'sk-probe-secret',
    model: 'deepseek/deepseek-v4.1-flash-1017',
    effort: 'medium',
    lookupProvider: true,
    now,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/chat/completions')) {
        assert.equal(init.headers.authorization, 'Bearer sk-probe-secret')
        assert.deepEqual(JSON.parse(init.body).reasoning, { effort: 'medium' })
        return { ok: true, status: 200, text: async () => sseBody }
      }
      assert.match(String(url), /\/generation\?id=gen-probe-1$/)
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: { provider_name: 'DeepInfra', latency: 400, generation_time: 500, native_tokens_completion: 40 } }),
      }
    },
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.wireEffort, 'medium')
  assert.equal(okRes.reasoningChars, 20)
  assert.equal(okRes.contentChars, 2)
  assert.equal(okRes.reasoningTokens, 38)
  assert.equal(okRes.completionTokens, 40)
  assert.equal(okRes.ttftMs, 400)
  assert.equal(okRes.totalMs, 900)
  assert.equal(okRes.decodeTokPerSec, 80)
  assert.equal(okRes.providerName, 'DeepInfra')

  const failRes = await probeOneEffort({
    apiKey: 'sk-probe-secret',
    model: 'deepseek/deepseek-v4.1-flash-1017:nitro',
    effort: 'low',
    fetchImpl: async () => ({ ok: false, status: 404, text: async () => '{"error":"No endpoints found"}' }),
  })
  assert.equal(failRes.ok, false)
  assert.equal(failRes.status, 404)
  assert.match(failRes.error, /No endpoints found/)

  const dryStdout = execFileSync(process.execPath, [PROBE_SCRIPT, '--dry-run', '--json'], { encoding: 'utf8' })
  const dryParsed = JSON.parse(dryStdout)
  assert.equal(dryParsed.dryRun, true)
  assert.equal(dryParsed.count, 6)
  assert.equal(dryParsed.probes[0].wireEffort, 'none')
  assert.equal(dryParsed.probes[5].model, 'deepseek/deepseek-v4.1-flash-1017:nitro')
})
