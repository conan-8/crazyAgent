#!/usr/bin/env node
/**
 * Side-panel UI preview harness (mock bridge).
 *
 * Opens the side-panel page in an isolated Edge instance, replaces the bridge
 * WebSocket with an in-page mock, injects a scripted conversation, and writes
 * screenshots of the interesting UI states. Use it to iterate on the side panel
 * without starting the companion or spending model tokens.
 *
 *   node scripts/ui-preview.mjs --scenario empty      # idle dark + light
 *   node scripts/ui-preview.mjs --scenario replaced   # another panel took the bridge: banner + no reconnect
 *   node scripts/ui-preview.mjs --scenario turn       # finished turn: dark/narrow/wide/light
 *   node scripts/ui-preview.mjs --scenario live       # mid-turn live clocks
 *   node scripts/ui-preview.mjs --scenario waiting    # pre-stream bouncing ball
 *   node scripts/ui-preview.mjs --scenario motion     # frame-sampled enter/exit transitions and yellow action label
 *   node scripts/ui-preview.mjs --scenario states     # finished feed / expanded step / new chat
 *   node scripts/ui-preview.mjs --scenario rail       # prompt rail: narrow dashes, hover popup (RAIL_ASSERT=0 for baseline)
 *   node scripts/ui-preview.mjs --scenario update     # automatic update notices + one-time post-restart success
 *   node scripts/ui-preview.mjs --scenario usage      # lifetime token meter: top of Settings, live update, reconnect, narrow
 *   node scripts/ui-preview.mjs --scenario tools      # browser-command rows + tab-list card
 *   node scripts/ui-preview.mjs --scenario modals     # settings (usage top, collapsible debug log bottom) + diary modal
 *   node scripts/ui-preview.mjs --scenario diary      # diary CRUD, filters, narrow overflow, and post-run suggestion cards
 *   node scripts/ui-preview.mjs --scenario disclaimer # one-time full-screen notice after a reload
 *   node scripts/ui-preview.mjs --scenario queue      # queued messages + steer/cancel actions
 *   node scripts/ui-preview.mjs --scenario recent     # new-chat recents + running session indicator
 *   node scripts/ui-preview.mjs --scenario composer   # image paste + model search + dictation aura
 *   node scripts/ui-preview.mjs --scenario slash      # slash-command palette: filter, keys, execution
 *   node scripts/ui-preview.mjs --scenario plan       # marathon arm, live checklist, queue/race preservation
 *   node scripts/ui-preview.mjs --scenario marathon   # shared chip: remote-origin toggle, mid-turn off, carried-plan rendering
 *   node scripts/ui-preview.mjs --scenario watch      # watch alert row: Stop/Steer/It's fine, recovery, ended-incomplete, dismiss
 *   node scripts/ui-preview.mjs --scenario remote     # phone-started turns: render, queue, lost-race requeue
 *   node scripts/ui-preview.mjs --scenario reopen     # panel opened mid-turn: shows the running turn, starts no new chat
 *   node scripts/ui-preview.mjs --scenario confirm    # approval card: approve/deny, abandonment, settings toggle
 *   node scripts/ui-preview.mjs --scenario stopped    # stop, reload, restore, and continue a saved chat
 *   node scripts/ui-preview.mjs --scenario deadturn   # malformed-reply error + BLOCKED dead-turn endings
 *   node scripts/ui-preview.mjs --scenario providers  # custom providers: add, switch, persist, remove
 *
 * Options: --out DIR (default /tmp/crazyagent-ui-preview) and SHOT_FORMAT=jpeg.
 * Needs Node >= 22 (global WebSocket) and microsoft-edge or (set EDGE_BIN) on PATH.
 * The page is opened as a normal extension tab; the docked side panel is not
 * automated here.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { reasoningActivityText } from '../extension/sidepanel/activity-presenter.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}
const OUT = resolve(arg('out', '/tmp/crazyagent-ui-preview'))
const SCENARIO = arg('scenario', 'turn')
const CDP_PORT = Number(process.env.CDP_PORT ?? (10_000 + process.pid % 20_000))
const CDP = `http://127.0.0.1:${CDP_PORT}`
const USER_DIR = process.env.UI_PREVIEW_PROFILE ?? `/tmp/crazyagent-ui-preview-profile-${process.pid}`
const EDGE_BIN = process.env.EDGE_BIN ?? 'microsoft-edge'
let fixtureUrl = ''
let fixtureServer = null

mkdirSync(OUT, { recursive: true })

const extensionId = (() => {
  const hex = createHash('sha256').update(join(ROOT, 'extension')).digest('hex').slice(0, 32)
  return [...hex].map(char => String.fromCharCode(97 + parseInt(char, 16))).join('')
})()

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
/** Longer than the panel's slowest enter/exit transition, for layout measurements. */
const MOTION_SETTLE_MS = 320
const log = (...parts) => process.stderr.write(`[ui-preview] ${parts.join(' ')}\n`)

async function waitForCdp() {
  for (let i = 0; i < 100; i += 1) {
    try {
      await fetch(`${CDP}/json/version`)
      return
    } catch {
      await sleep(150)
    }
  }
  throw new Error('CDP did not come up; is another Edge instance on the debug port?')
}

async function connect(url) {
  const socket = new WebSocket(url)
  await new Promise((res, rej) => { socket.onopen = res; socket.onerror = rej })
  let seq = 0
  const pending = new Map()
  socket.onmessage = event => {
    const message = JSON.parse(String(event.data))
    if (message.method === 'Runtime.exceptionThrown') {
      log('PAGE EXCEPTION', JSON.stringify(message.params.exceptionDetails?.exception?.description ?? message.params.exceptionDetails).slice(0, 1600))
    }
    if (message.id && pending.has(message.id)) {
      const entry = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)))
      else entry.resolve(message.result)
    }
  }
  return {
    send(method, params = {}) {
      const id = ++seq
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej })
        socket.send(JSON.stringify({ id, method, params }))
      })
    },
    async evaluate(expression) {
      const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true })
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
      return result.result?.value
    },
    close() { socket.close() },
  }
}

const MOCK_BRIDGE = `(() => {
  class MockWebSocket {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(url) {
      this.url = String(url);
      this.readyState = 1;
      this.onopen = null; this.onmessage = null; this.onerror = null; this.onclose = null;
      window.__mockSocket = this;
      window.__frames = window.__frames || [];
      setTimeout(() => { try { this.onopen && this.onopen({}) } catch (e) {} }, 15);
    }
    send(data) {
      try { window.__frames.push(JSON.parse(String(data))); } catch (e) {}
    }
    close() { this.readyState = 3; }
  }
  Object.defineProperty(window, 'WebSocket', { value: MockWebSocket, configurable: true, writable: true });
  window.__mockReceive = frame => {
    const socket = window.__mockSocket;
    if (socket && socket.onmessage) socket.onmessage({ data: JSON.stringify(frame) });
  };
  window.__mockBatch = frames => { for (const frame of frames) window.__mockReceive(frame); };
  window.__mockDrop = (code = 1006, reason = 'preview disconnect') => {
    const socket = window.__mockSocket;
    if (!socket) return false;
    socket.readyState = 3;
    if (typeof socket.onclose === 'function') {
      try { socket.onclose({ code, reason }) } catch (e) {}
    }
    return true;
  };
  class MockSpeechRecognition {
    constructor() { window.__mockSpeech = this; }
    start() { this.started = true; }
    stop() { this.started = false; setTimeout(() => { try { this.onend && this.onend({}) } catch (e) {} }, 0); }
  }
  Object.defineProperty(window, 'SpeechRecognition', { value: MockSpeechRecognition, configurable: true, writable: true });
  Object.defineProperty(window, 'webkitSpeechRecognition', { value: MockSpeechRecognition, configurable: true, writable: true });
  window.__mockSpeechResults = results => {
    const recognition = window.__mockSpeech;
    if (!recognition || !recognition.onresult) return;
    recognition.onresult({ results: results.map(([transcript, isFinal]) => {
      const result = [{ transcript }];
      result.isFinal = isFinal;
      return result;
    }) });
  };
  window.__mockSpeechEvent = name => {
    const recognition = window.__mockSpeech;
    const handler = recognition && recognition['on' + name];
    if (typeof handler === 'function') handler({});
  };
})();`

const settings = {
  bridgeUrl: 'ws://127.0.0.1:17871/bridge',
  token: 'preview-token',
  captureWidth: 1280,
  quality: 72,
  autoCapture: true,
  paused: false,
  reasoningEffort: 'medium',
  modelId: 'deepseek/deepseek-v4.1-flash-1017',
}

const HELLO_FRAMES = [
  { v: 1, type: 'hello.ok', version: 1, companion: { version: 'preview' }, provider: 'openrouter' },
  {
    v: 1,
    type: 'chat.hello',
    companion: { version: 'preview', pid: 1, startedAt: Date.now() },
    provider: 'openrouter',
    model: 'deepseek/deepseek-v4.1-flash-1017',
    autoCapture: true,
    dsh: { state: 'ready' },
    llm: {
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: {
        id: 'deepseek/deepseek-v4.1-flash-1017',
        name: 'DeepSeek: DeepSeek V4.1 Flash 1017',
        reasoning: true,
        imageInput: true,
        pricing: { prompt: 0.00000015, completion: 0.0000006, cacheRead: 0.000000003 },
      },
      reasoningEffort: 'medium',
    },
    credentials: { configured: true, source: 'stored' },
    manualUpdate: true,
    diary: { version: 1, entries: [], suppressedCount: 0 },
    diarySuggestions: [],
    log: { runId: 'run-preview', path: OUT },
  },
  { v: 1, type: 'chat.status', status: 'ready' },
  { v: 1, type: 'chat.session', sessionId: 'session-preview0001' },
  {
    v: 1,
    type: 'llm.models.result',
    ok: true,
    baseUrl: 'https://openrouter.ai/api/v1',
    models: [
      { id: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek: DeepSeek V4.1 Flash 1017', reasoning: true, reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'], reasoningMandatory: false, imageInput: true, tools: true, contextWindow: 1000000, pricing: { prompt: 0.00000015, completion: 0.0000006, cacheRead: 0.000000003 } },
      { id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5', reasoning: true, reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'], reasoningMandatory: false, imageInput: true, tools: true, contextWindow: 1000000 },
      { id: 'openai/gpt-5', name: 'GPT-5', reasoning: true, reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], reasoningMandatory: true, imageInput: true, tools: true, contextWindow: 400000 },
      { id: 'openai/gpt-4o-mini', name: 'GPT-4o mini', reasoning: false, reasoningEfforts: [], reasoningMandatory: false, imageInput: true, tools: true, contextWindow: 128000 },
      { id: 'acme/text-only', name: 'Text Only Model', reasoning: true, reasoningEfforts: ['off', 'low', 'high'], reasoningMandatory: false, imageInput: false, tools: true, contextWindow: 128000 },
    ],
  },
]

function makePage(page) {
  return {
    recv: frame => page.evaluate(`window.__mockReceive(${JSON.stringify(frame)})`),
    batch: frames => page.evaluate(`window.__mockBatch(${JSON.stringify(frames)})`),
  }
}

async function sendPrompt(page, text) {
  await page.evaluate(`(() => {
    const input = document.getElementById('input');
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input'));
    document.getElementById('composer').requestSubmit();
  })()`)
  await sleep(250)
}

async function finishPrompt(page, sessionId, text = '') {
  const { recv } = makePage(page)
  await recv({ v: 1, type: 'chat.done', sessionId, text, timings: { totalMs: 1 } })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await sleep(180)
}

async function pasteImage(page, name = 'screenshot.png') {
  await page.evaluate(`(() => {
    const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], ${JSON.stringify(name)}, { type: 'image/png' }));
    const event = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true });
    document.getElementById('input').dispatchEvent(event);
  })()`)
  await sleep(250)
}

async function assertVisibleReasoning(page, selector, expectedText) {
  const actual = await page.evaluate(`(async () => {
    const end = performance.now() + 250;
    const read = () => {
      const entry = document.querySelector(${JSON.stringify(selector)});
      if (!entry) return { found: false, visible: false, text: '' };
      const style = getComputedStyle(entry);
      return {
        found: true,
        visible: entry.getClientRects().length > 0 && style.display !== 'none' && style.visibility !== 'hidden',
        text: entry.querySelector('.activity-text')?.textContent ?? '',
      };
    };
    let latest = read();
    while ((!latest.found || !latest.visible || latest.text !== ${JSON.stringify(expectedText)}) && performance.now() < end) {
      await new Promise(requestAnimationFrame);
      latest = read();
    }
    return latest;
  })()`)
  assert.deepEqual(actual, { found: true, visible: true, text: expectedText }, selector)
}

/**
 * Scripted turn (model text, reasoning, tool rows, finish).
 * `stopAfter: 'step2-running'` stops mid-step so the live clocks stay visible.
 * @param {{stopAfter?: 'step2-running', verbose?: boolean}} [options]
 */
async function playTurn(page, options = {}) {
  const { recv, batch } = makePage(page)
  await batch(HELLO_FRAMES)
  await sleep(300)
  if (options.verbose === true) {
    await page.evaluate(`(() => {
      document.getElementById('settings').click();
      document.querySelector('#setting-verbose-activity [data-verbose="true"]')?.click();
      document.getElementById('settings-close').click();
    })()`)
    await sleep(180)
  }

  await sendPrompt(page, 'Find the Increment button, click it twice, and tell me the count. Then check the switch tabs behavior.')
  await recv({ v: 1, type: 'chat.activity', kind: 'policy', policy: 'auto', classification: 'inspect', effort: 'low' })

  // Step 1: think, then click.
  await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 1, attemptId: 'a1' })
  await sleep(420)
  let streamedReasoning = ''
  for (const text of ['Looking at the current view. ', 'The Increment button is labelled ', '#12. I will click it.']) {
    await recv({ v: 1, type: 'chat.activity', kind: 'reasoning', text })
    streamedReasoning += text
    if (options.verbose === true) {
      await assertVisibleReasoning(page, '.activity-step.running .activity-entry.reasoning.streaming', reasoningActivityText(streamedReasoning))
    }
    await sleep(200)
  }
  await recv({ v: 1, type: 'chat.activity', kind: 'tool-call-delta', id: 'call-1', name: 'browser_click', argumentsDelta: '{"label":' })
  await recv({ v: 1, type: 'chat.activity', kind: 'tool-call-delta', id: 'call-1', name: 'browser_click', argumentsDelta: '"12"}' })
  await sleep(700)
  await recv({ v: 1, type: 'chat.activity', kind: 'usage', usage: { inputTokens: 18422, outputTokens: 322, cacheReadTokens: 12000 } })
  await recv({ v: 1, type: 'chat.activity', kind: 'finish', reason: { kind: 'tool_calls' } })
  await recv({ v: 1, type: 'chat.activity', kind: 'model-end', outcome: { kind: 'committed' } })
  await recv({ v: 1, type: 'chat.tool_call', callId: 'call-1', name: 'browser_click', args: '{"label":"12"}' })
  await sleep(1100)
  await recv({ v: 1, type: 'chat.tool_result', callId: 'call-1', ok: true, text: 'clicked #12 Increment · changed · trusted input · pixels-changed 2.4% · click 611ms' })
  // Step 2: reply + click.
  await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 2, attemptId: 'a2' })
  await sleep(320)
  await recv({ v: 1, type: 'chat.activity', kind: 'text', text: 'The count is now 1. Clicking again to reach 2. ' })
  await recv({ v: 1, type: 'chat.activity', kind: 'tool-call-delta', id: 'call-2', name: 'browser_click', argumentsDelta: '{"label":"12"}' })
  await sleep(900)
  if (options.stopAfter === 'step2-running') {
    await sleep(1200)
    return
  }
  await recv({ v: 1, type: 'chat.activity', kind: 'finish', reason: { kind: 'tool_calls' } })
  await recv({ v: 1, type: 'chat.activity', kind: 'model-end', outcome: { kind: 'committed' } })
  await recv({ v: 1, type: 'chat.tool_call', callId: 'call-2', name: 'browser_click', args: '{"label":"12"}' })
  await sleep(900)
  await recv({ v: 1, type: 'chat.tool_result', callId: 'call-2', ok: true, text: 'clicked #12 Increment · changed · pixels-changed 2.1% · click 488ms' })

  // Step 3: committed-only reasoning, then read text.
  await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 3, attemptId: 'a3' })
  await sleep(260)
  const committedReasoning = 'The count should now be 2. I will verify the visible text before answering.'
  await recv({ v: 1, type: 'chat.activity', kind: 'reasoning-committed', text: committedReasoning })
  if (options.verbose === true) {
    await assertVisibleReasoning(page, '.activity-step.running .activity-entry.reasoning:not(.streaming)', committedReasoning)
  }
  await recv({ v: 1, type: 'chat.activity', kind: 'tool-call-delta', id: 'call-3', name: 'browser_read_text', argumentsDelta: '{"scope":"viewport"}' })
  await sleep(650)
  await recv({ v: 1, type: 'chat.activity', kind: 'finish', reason: { kind: 'stop' } })
  await recv({ v: 1, type: 'chat.activity', kind: 'model-end', outcome: { kind: 'committed' } })
  await recv({ v: 1, type: 'chat.tool_call', callId: 'call-3', name: 'browser_read_text', args: '{"scope":"viewport"}' })
  await sleep(600)
  await recv({ v: 1, type: 'chat.tool_result', callId: 'call-3', ok: true, text: 'count: 2 · Counter page · Increment · Reset · The counter reads 2.' })

  // Step 4: final answer.
  await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 4, attemptId: 'a4' })
  await sleep(380)
  for (const text of ['Done — I clicked Increment twice. ', 'The counter now reads 2. ', 'Tab switching is ready when you need it.']) {
    await recv({ v: 1, type: 'chat.activity', kind: 'text', text })
    await sleep(180)
  }
  await recv({ v: 1, type: 'chat.activity', kind: 'finish', reason: { kind: 'stop' } })
  await recv({ v: 1, type: 'chat.activity', kind: 'model-end', outcome: { kind: 'committed' } })
  await sleep(180)
  await recv({
    v: 1,
    type: 'chat.done',
    sessionId: 'session-preview0001',
    text: 'Done — **I clicked Increment twice**. The counter now reads **2**.\n\n- First bullet\n- Second bullet\n\n1. First numbered item\n2. Second numbered item\n\n| Plan | Price |\n| --- | ---: |\n| Pro | $24 |\n| Team | $39 |',
    timings: { totalMs: 28400, autoCaptureMs: 412, firstEventMs: 910, toolCalls: 3, failedCalls: 0, promptTextBytes: 18422, imageBytes: 182000, images: 1 },
    usage: { inputTokens: 21000, outputTokens: 480, totalTokens: 65509, cacheReadTokens: 44029 },
    label: 'done',
    model: 'deepseek/deepseek-v4.1-flash-1017',
    provider: 'openrouter',
  })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  // A3: the finished turn reports its per-turn token count in the summary.
  assert.match(await page.evaluate(`document.querySelector('.agent-turn-summary').textContent`), /^3 actions · 65,509 tok · 28\.4s$/)
  assert.equal(await page.evaluate(`document.querySelectorAll('.activity-entry.policy, .activity-entry.done, .activity-entry.usage, .answer-label, .step-index').length`), 0)
  assert.equal(await page.evaluate(`document.querySelector('.agent-turn').classList.contains('collapsed')`), true)
  assert.equal(await page.evaluate(`document.querySelectorAll('.answer-text strong').length`), 2)
  assert.equal(await page.evaluate(`document.querySelectorAll('.answer-text ul li').length`), 2)
  assert.equal(await page.evaluate(`document.querySelectorAll('.answer-text ol li').length`), 2)
  assert.equal(await page.evaluate(`document.querySelectorAll('.answer-text tbody tr').length`), 2)
  assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('.answer-text li'), '::marker').color`), 'rgb(255, 195, 0)')
  const activityPresentation = await page.evaluate(`(() => ({
    titles: [...document.querySelectorAll('.activity-step .step-title')].map(node => ({ text: node.textContent, tooltip: node.title })),
    tools: [...document.querySelectorAll('.activity-entry.tool')].map(node => ({ text: node.querySelector('.activity-text')?.textContent, tooltip: node.title })),
    reasoning: [...document.querySelectorAll('.activity-entry.reasoning .activity-text')].map(node => node.textContent),
  }))()`)
  assert.equal(activityPresentation.titles[0].text, 'Clicked “Increment”')
  assert.equal(activityPresentation.titles[1].text, 'Clicked “Increment”')
  assert.equal(activityPresentation.titles[2].text, 'Read the page')
  assert.equal(activityPresentation.tools[0].text, 'Clicked “Increment”')
  assert.equal(activityPresentation.tools[2].text, 'Read the page')
  for (const entry of [...activityPresentation.titles, ...activityPresentation.tools]) {
    for (const value of [entry.text, entry.tooltip]) {
      assert.doesNotMatch(value, /["{[]label["}\]:]|clicked\s+#|clicked\s+label|\d+\s*ms|pixels-changed|trusted input|browser_/u, value)
    }
  }
  assert.equal(activityPresentation.reasoning[0], 'Looking at the current view. The Increment button is visible. I will click it.')
  for (const value of activityPresentation.reasoning) {
    assert.doesNotMatch(value, /label(?:led|ed)?\s+#\d+|tab\s+\d+|browser_|clicked\s+label/iu, value)
  }
}

/** Exercise real browser-command rows + tab-list cards through the executor. */
async function playToolScenario(page, shot) {
  const { recv, batch } = makePage(page)
  await batch(HELLO_FRAMES)
  await page.send('Target.createTarget', { url: fixtureUrl })
  await sleep(800)
  const modelMeta = await page.evaluate(`(() => {
    const button = document.getElementById('composer-model')
    const effort = document.getElementById('composer-model-effort')
    return {
      flexGrow: getComputedStyle(button).flexGrow,
      maxWidth: getComputedStyle(button).maxWidth,
      width: button.getBoundingClientRect().width,
      buttonTitle: button.title,
      modelName: document.getElementById('composer-model-name').textContent,
      effortText: effort.textContent,
      effortTitle: effort.title,
      effortColor: getComputedStyle(effort).color,
    }
  })()`)
  assert.equal(modelMeta.flexGrow, '1')
  assert.equal(modelMeta.maxWidth, 'none')
  assert.ok(modelMeta.width > 180, `model selector uses available width (${modelMeta.width}px)`)
  assert.equal(modelMeta.modelName, 'DS V4.1 1017')
  assert.equal(modelMeta.effortText, '· med')
  assert.equal(modelMeta.effortTitle, 'Reasoning effort: Medium')
  assert.equal(modelMeta.effortColor, 'rgb(255, 195, 0)')
  assert.match(modelMeta.buttonTitle, /deepseek\/deepseek-v4\.1-flash-1017\s/)
  const nitroGone = await page.evaluate(`(() => ({
    button: Boolean(document.getElementById('composer-nitro')),
    icon: Boolean(document.getElementById('icon-nitro')),
  }))()`)
  assert.deepEqual(nitroGone, { button: false, icon: false }, 'the composer has no nitro toggle or lightning icon')
  await recv({
    v: 1,
    type: 'llm.configured',
    ok: true,
    dsh: { state: 'ready' },
    llm: {
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: { id: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek: DeepSeek V4.1 Flash 1017', reasoning: true, imageInput: true, tools: true, contextWindow: 1000000 },
      reasoningEffort: 'medium',
    },
    credentials: { configured: true, source: 'stored' },
  })
  await recv({ v: 1, type: 'chat.activity', kind: 'usage', usage: { totalTokens: 250000, inputTokens: 250000 } })
  const contextMeta = await page.evaluate(`(() => {
    const progress = document.getElementById('composer-context-progress')
    const percent = document.getElementById('composer-context-percent')
    const context = document.getElementById('composer-model-context')
    const rect = context.getBoundingClientRect()
    return {
      progressStroke: getComputedStyle(progress).stroke,
      progressOffset: progress.style.strokeDashoffset,
      usage: document.getElementById('composer-context-usage').textContent,
      percent: percent.textContent,
      percentColor: getComputedStyle(percent).color,
      centerX: rect.x + rect.width / 2,
      centerY: rect.y + rect.height / 2,
    }
  })()`)
  assert.equal(contextMeta.progressStroke, 'rgb(255, 195, 0)')
  assert.equal(contextMeta.progressOffset, '32.99')
  assert.equal(contextMeta.usage, '250,000 / 1,000,000 tokens')
  assert.equal(contextMeta.percent, '25.0%')
  assert.equal(contextMeta.percentColor, 'rgb(255, 195, 0)')
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: contextMeta.centerX, y: contextMeta.centerY })
  await sleep(200)
  assert.equal(await page.evaluate(`getComputedStyle(document.getElementById('composer-context-tooltip')).visibility`), 'visible')
  await sendPrompt(page, 'List the open tabs and pick the fixture page.')
  await recv({ v: 1, type: 'browser.command', id: 'cmd-auto', callId: 'auto', turnId: 'turn-1', command: { op: 'tabs.list', args: {} } })
  await sleep(1200)
  await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 1, attemptId: 'a1' })
  await sleep(400)
  await recv({ v: 1, type: 'chat.tool_call', callId: 'call-shot', name: 'browser_screenshot', args: '{}' })
  await recv({ v: 1, type: 'browser.command', id: 'cmd-shot', callId: 'call-shot', turnId: 'turn-1', command: { op: 'snapshot', args: {} } })
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await page.evaluate(`Boolean(document.querySelector('.activity-step:not(.collapsed) .activity-screenshot img')?.src.startsWith('data:image/'))`)) break
    await sleep(150)
  }
  const shotResult = await page.evaluate(`window.__frames.filter(frame => frame.type === 'browser.result' && frame.id === 'cmd-shot').at(-1)`)
  assert.equal(shotResult?.ok, true, JSON.stringify(shotResult))
  assert.ok(shotResult.result?.image?.data, 'snapshot result should include image data')
  assert.equal(await page.evaluate(`Boolean(document.querySelector('.activity-step:not(.collapsed) .activity-screenshot img')?.src.startsWith('data:image/'))`), true)
  await recv({ v: 1, type: 'browser.command', id: 'cmd-auto-shot', callId: 'auto', turnId: 'turn-1', command: { op: 'snapshot', args: {} } })
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await page.evaluate(`window.__frames.some(frame => frame.type === 'browser.result' && frame.id === 'cmd-auto-shot')`)) break
    await sleep(150)
  }
  const autoShotResult = await page.evaluate(`window.__frames.filter(frame => frame.type === 'browser.result' && frame.id === 'cmd-auto-shot').at(-1)`)
  assert.equal(autoShotResult?.ok, true, JSON.stringify(autoShotResult))
  assert.equal(await page.evaluate(`[...document.querySelectorAll('.activity-entry.browser')].some(entry => /capture \\d+ms|encode \\d+ms|KiB|scroll document/.test(entry.textContent))`), false, 'successful auto-capture leaves no telemetry row')
  await recv({ v: 1, type: 'chat.tool_result', callId: 'call-shot', ok: true, text: 'screenshot captured' })
  await recv({ v: 1, type: 'chat.tool_call', callId: 'call-tabs', name: 'browser_tabs', args: '{}' })
  await sleep(300)
  await recv({ v: 1, type: 'browser.command', id: 'cmd-tabs', callId: 'call-tabs', turnId: 'turn-1', command: { op: 'tabs.list', args: {} } })
  await sleep(1200)
  await recv({ v: 1, type: 'chat.tool_result', callId: 'call-tabs', ok: true, text: 'tabs listed · current window' })
  const fixtureTabId = await page.evaluate(`window.__frames.filter(frame => frame.type === 'browser.result' && frame.id === 'cmd-tabs').at(-1)?.result?.tabs?.find(tab => tab.title === 'UI preview fixture')?.id`)
  assert.ok(Number.isSafeInteger(fixtureTabId), 'the real tab list provides the fixture tab ID')
  await recv({ v: 1, type: 'chat.tool_call', callId: 'call-switch', name: 'browser_switch_tab', args: JSON.stringify({ tab_id: fixtureTabId }) })
  await recv({ v: 1, type: 'browser.command', id: 'cmd-switch', callId: 'call-switch', turnId: 'turn-1', command: { op: 'tabs.activate', args: { tab_id: fixtureTabId } } })
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await page.evaluate(`document.querySelector('.activity-step:last-child .activity-entry.tool .activity-text')?.textContent === 'Switched to “UI preview fixture”'`)) break
    await sleep(150)
  }
  await recv({ v: 1, type: 'chat.tool_result', callId: 'call-switch', ok: true, text: `tab ${fixtureTabId} "UI preview fixture" ${fixtureUrl}\nviewport 1280x720 css; image 1280x720 px` })
  const tabPresentation = await page.evaluate(`(() => {
    const rows = [...document.querySelectorAll('.activity-entry.tool')];
    return rows.slice(-2).map(row => ({ text: row.querySelector('.activity-text').textContent, tooltip: row.title }));
  })()`)
  assert.equal(tabPresentation[1].text, 'Switched to “UI preview fixture”')
  for (const row of tabPresentation) {
    assert.doesNotMatch(row.text, /["{[]tab_id|"label"|\b\d{3,}\b|https?:|capture\s+\d|encode\s+\d|browser_/u, row.text)
    assert.doesNotMatch(row.tooltip, /["{[]tab_id|"label"|\b\d{3,}\b|https?:|capture\s+\d|encode\s+\d|browser_/u, row.tooltip)
  }
  await recv({ v: 1, type: 'chat.activity', kind: 'model-end', outcome: { kind: 'committed' } })
  await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 2, attemptId: 'a2' })
  await sleep(MOTION_SETTLE_MS)
  assert.equal(await page.evaluate(`document.querySelector('.activity-screenshot').getClientRects().length`), 0)
  await sleep(500)
  await recv({ v: 1, type: 'chat.activity', kind: 'text', text: 'I can see the fixture page in the tab list.' })
  await recv({ v: 1, type: 'chat.activity', kind: 'model-end', outcome: { kind: 'committed' } })
  await recv({
    v: 1,
    type: 'chat.done',
    sessionId: 'session-preview0001',
    text: 'I can see the fixture page in the tab list. The tab list card above shows every open tab.',
    timings: { totalMs: 6200, autoCaptureMs: 0, firstEventMs: 620, toolCalls: 1 },
    model: 'deepseek/deepseek-v4.1-flash-1017',
    provider: 'openrouter',
  })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
}

async function playQueueScenario(page, capture) {
  const { recv, batch } = makePage(page)
  await batch(HELLO_FRAMES)
  await sleep(300)
  const idleComposerHeight = await page.evaluate(`document.querySelector('.composer-field').getBoundingClientRect().height`)
  await sendPrompt(page, 'Start the first task')
  const runningComposer = await page.evaluate(`(() => {
    const field = document.querySelector('.composer-field');
    const style = getComputedStyle(field);
    return { height: field.getBoundingClientRect().height, paddingTop: style.paddingTop, paddingBottom: style.paddingBottom, gap: style.gap };
  })()`)
  assert.ok(runningComposer.height < idleComposerHeight)
  assert.equal(runningComposer.paddingTop, '8px')
  assert.equal(runningComposer.paddingBottom, '8px')
  assert.equal(runningComposer.gap, '4px')
  assert.equal(await page.evaluate(`getComputedStyle(document.getElementById('input')).paddingRight`), '4px')

  await pasteImage(page, 'notes.png')
  assert.equal(await page.evaluate(`getComputedStyle(document.getElementById('input')).paddingRight`), '48px')
  await sendPrompt(page, 'Queue this direction')

  await pasteImage(page, 'later.png')
  await sendPrompt(page, 'A second queued note')

  assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').length`), 1)
  assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.queued-message-preview')].map(node => node.textContent)`), [
    'Queue this direction',
    'A second queued note',
  ])
  assert.equal(await page.evaluate(`document.getElementById('send').disabled`), false)
  assert.equal(await page.evaluate(`document.getElementById('send').getAttribute('aria-label')`), 'Queue message')
  assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('.queued-message-steer')).backgroundColor`), 'rgb(255, 195, 0)')
  assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('.queued-message-cancel')).opacity`), '0')
  await capture('stack')

  await page.evaluate(`document.querySelector('.queued-message-cancel').focus()`)
  await sleep(200)
  assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('.queued-message-cancel')).opacity`), '1')
  await recv({ v: 1, type: 'chat.tool_call', callId: 'queue-focus-check', name: 'browser_read_text', args: '{}' })
  assert.equal(await page.evaluate(`document.activeElement.classList.contains('queued-message-cancel')`), true)
  await page.evaluate(`document.getElementById('input').value = 'Draft in progress'`)
  await page.evaluate(`document.querySelectorAll('.queued-message-cancel')[1].click()`)
  assert.equal(await page.evaluate(`document.getElementById('input').value`), 'A second queued note\n\nDraft in progress')
  assert.equal(await page.evaluate(`document.querySelector('.image-chip').textContent.includes('later.png')`), true)
  assert.equal(await page.evaluate(`document.querySelectorAll('.queued-message').length`), 1)
  await page.evaluate(`(() => {
    document.querySelector('.image-chip button').click();
    const input = document.getElementById('input');
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)

  await page.evaluate(`document.querySelector('.queued-message-steer').click()`)
  assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.stop').length`), 1)
  assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').length`), 1)
  assert.equal(await page.evaluate(`document.querySelector('.queued-message-steer').disabled`), true)
  await recv({ v: 1, type: 'chat.stopping', turnId: 'turn-preview-1' })
  await recv({ v: 1, type: 'chat.stopped', turnId: 'turn-preview-1', reason: 'user', sessionId: 'session-preview0001' })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await sleep(250)
  const steered = await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').at(-1)`)
  assert.match(steered.text, /^Queue this direction/)
  assert.equal(steered.images.length, 1)
  assert.equal(steered.images[0].name, 'notes.png')
  assert.equal(steered.images[0].mimeType, 'image/png')
  assert.ok(steered.images[0].data.length > 0)
  assert.equal(await page.evaluate(`document.querySelectorAll('.queued-message').length`), 0)

  await sendPrompt(page, 'FIFO one')
  await sendPrompt(page, 'FIFO two')
  assert.equal(await page.evaluate(`document.querySelectorAll('.queued-message').length`), 2)
  await recv({ v: 1, type: 'chat.done', sessionId: 'session-preview0001', text: '', timings: { totalMs: 1 } })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await sleep(250)
  assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').at(-1).text`), 'FIFO one')
  assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.queued-message-preview')].map(node => node.textContent)`), ['FIFO two'])

  await recv({ v: 1, type: 'chat.done', sessionId: 'session-preview0001', text: '', timings: { totalMs: 1 } })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await sleep(250)
  assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').at(-1).text`), 'FIFO two')
  assert.equal(await page.evaluate(`document.querySelectorAll('.queued-message').length`), 0)
  assert.equal(await page.evaluate(`document.getElementById('message-queue').classList.contains('hidden')`), true)

  // Enter on a blank composer sends the first queued message: while a turn is
  // running it steers (stop, then send on idle), exactly like the row's arrow.
  await finishPrompt(page, 'session-preview0001', '')
  await sendPrompt(page, 'Enter-steer target')
  await sendPrompt(page, 'Enter queue one')
  await sendPrompt(page, 'Enter queue two')
  assert.equal(await page.evaluate(`document.querySelectorAll('.queued-message').length`), 2)
  assert.equal(await page.evaluate(`document.getElementById('input').value`), '')
  const sendsBeforeEnter = await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').length`)
  const stopsBeforeEnter = await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.stop').length`)
  const pressEnter = () => page.evaluate(`(() => {
    const input = document.getElementById('input');
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`)
  await pressEnter()
  await sleep(250)
  assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.stop').length`), stopsBeforeEnter + 1, 'blank Enter steers the first queued message')
  assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').length`), sendsBeforeEnter, 'the steer waits for the stop before sending')
  await recv({ v: 1, type: 'chat.stopping', turnId: 'turn-preview-1' })
  await recv({ v: 1, type: 'chat.stopped', turnId: 'turn-preview-1', reason: 'user', sessionId: 'session-preview0001' })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await sleep(250)
  assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').at(-1).text`), 'Enter queue one')
  assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.queued-message-preview')].map(node => node.textContent)`), ['Enter queue two'])
  assert.equal(await page.evaluate(`document.getElementById('input').value`), '')
  await recv({ v: 1, type: 'chat.done', sessionId: 'session-preview0001', text: '', timings: { totalMs: 1 } })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await sleep(250)
  assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').at(-1).text`), 'Enter queue two')
  assert.equal(await page.evaluate(`document.querySelectorAll('.queued-message').length`), 0)

  // A blank composer with an empty queue stays a no-op: no empty prompt goes out.
  const sendsBeforeBlank = await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').length`)
  const stopsBeforeBlank = await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.stop').length`)
  await pressEnter()
  await sleep(250)
  assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').length`), sendsBeforeBlank)
  assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.stop').length`), stopsBeforeBlank)
}

async function playRemoteScenario(page, capture) {
  const { recv, batch } = makePage(page)
  const sends = () => page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').map(frame => frame.text)`)
  const queued = () => page.evaluate(`[...document.querySelectorAll('.queued-message-preview')].map(node => node.textContent)`)
  await batch(HELLO_FRAMES)
  await sleep(300)

  // 1. An idle panel shows a phone-started turn and goes busy.
  await recv({ v: 1, type: 'chat.user', turnId: 'turn-remote-1', origin: 'remote', text: 'Find the cheapest flight', imageCount: 1 })
  await sleep(150)
  const shown = await page.evaluate(`(() => {
    const dividers = [...document.querySelectorAll('.activity-turn')];
    const last = dividers.at(-1);
    return {
      turns: dividers.length,
      origin: last?.dataset.origin,
      label: last?.querySelector('.user-origin')?.textContent,
      prompt: last?.querySelector('.turn-prompt')?.textContent,
      images: last?.querySelector('.user-images')?.textContent,
      send: document.getElementById('send').getAttribute('aria-label'),
      stopVisible: !document.getElementById('stop').hidden,
      running: document.querySelectorAll('.agent-turn.running').length,
    };
  })()`)
  assert.deepEqual(shown, {
    turns: 1,
    origin: 'remote',
    label: 'From phone',
    prompt: 'Find the cheapest flight',
    images: 'phone image 1',
    send: 'Queue message',
    stopVisible: true,
    running: 1,
  })
  assert.deepEqual(await sends(), [], 'showing a phone prompt sends nothing')
  await recv({ v: 1, type: 'chat.status', status: 'thinking' })
  await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 1, attemptId: 'a1' })
  await recv({ v: 1, type: 'chat.activity', kind: 'text', text: 'Checking fares…' })
  await sleep(150)
  await capture('phone-turn')

  // 2. Desktop input during the phone turn queues, then dispatches when it ends.
  await sendPrompt(page, 'Desktop follow-up')
  assert.deepEqual(await sends(), [])
  assert.deepEqual(await queued(), ['Desktop follow-up'])
  await finishPrompt(page, 'session-preview0001', 'Cheapest: 129 EUR')
  await sleep(150)
  assert.deepEqual(await sends(), ['Desktop follow-up'])
  assert.deepEqual(await queued(), [])
  await finishPrompt(page, 'session-preview0001', 'Noted')

  // 3. Lost race: our send is refused because the phone took the slot first.
  await sendPrompt(page, 'Race me')
  assert.deepEqual(await sends(), ['Desktop follow-up', 'Race me'])
  await recv({ v: 1, type: 'chat.user', turnId: 'turn-remote-2', origin: 'remote', text: 'Phone wins', imageCount: 0 })
  await recv({ v: 1, type: 'chat.error', code: 'TURN_BUSY', message: 'A turn is already running. Wait for it to finish.', recoverable: true })
  await sleep(200)
  const raced = await page.evaluate(`(() => {
    const dividers = [...document.querySelectorAll('.activity-turn')];
    return {
      lastPrompt: dividers.at(-1)?.querySelector('.turn-prompt')?.textContent,
      lastLabel: dividers.at(-1)?.querySelector('.user-origin')?.textContent,
      refused: [...document.querySelectorAll('.agent-turn.refused .agent-turn-summary')].map(node => node.textContent),
      errors: document.querySelectorAll('.activity-entry.error').length,
      send: document.getElementById('send').getAttribute('aria-label'),
      running: document.querySelectorAll('.agent-turn.running').length,
    };
  })()`)
  assert.deepEqual(raced, {
    lastPrompt: 'Phone wins',
    lastLabel: 'From phone',
    refused: ['Not sent · queued until the other turn finishes'],
    errors: 0,
    send: 'Queue message',
    running: 1,
  })
  assert.deepEqual(await queued(), ['Race me'], 'the refused message is requeued, not lost')
  await capture('lost-race')
  await finishPrompt(page, 'session-preview0001', 'Phone task done')
  await sleep(150)
  assert.deepEqual(await sends(), ['Desktop follow-up', 'Race me', 'Race me'], 'the requeued message is sent once the phone turn ends')
  assert.deepEqual(await queued(), [])

  // 4. A real failure on our own send still shows as an error.
  await finishPrompt(page, 'session-preview0001', 'ok')
  await sendPrompt(page, 'Will fail')
  await recv({ v: 1, type: 'chat.error', message: 'model failed', recoverable: true })
  await sleep(150)
  assert.equal(await page.evaluate(`document.querySelectorAll('.activity-entry.error').length`), 1)
  assert.deepEqual(await queued(), [])
}

async function playReopenScenario(page, capture) {
  const { recv, batch } = makePage(page)
  const sent = type => page.evaluate(`window.__frames.filter(frame => frame.type === ${JSON.stringify(type)}).length`)
  // A side panel closed and reopened mid-turn: the first hello carries the running turn.
  // The companion reports a running turn as thinking, never ready.
  const hello = HELLO_FRAMES.map(frame => frame.type === 'chat.hello'
    ? { ...frame, turn: { running: true, turnId: 'turn-reopen-1', origin: 'ui', text: 'Create the feature test document', imageCount: 0, marathon: false } }
    : frame.type === 'chat.status' ? { ...frame, status: 'thinking' } : frame)
  await batch(hello)
  await sleep(300)
  const shown = await page.evaluate(`(() => {
    const last = [...document.querySelectorAll('.activity-turn')].at(-1);
    return {
      label: last?.querySelector('.user-origin')?.textContent,
      prompt: last?.querySelector('.turn-prompt')?.textContent,
      running: document.querySelectorAll('.agent-turn.running').length,
      errors: document.querySelectorAll('.activity-entry.error').length,
      stopVisible: !document.getElementById('stop').hidden,
    };
  })()`)
  assert.deepEqual(shown, { label: 'Still running', prompt: 'Create the feature test document', running: 1, errors: 0, stopVisible: true })
  assert.equal(await sent('chat.new'), 0, 'a panel opened mid-turn starts no new chat')
  await recv({ v: 1, type: 'chat.status', status: 'thinking' })
  await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 1, attemptId: 'a1' })
  await recv({ v: 1, type: 'chat.activity', kind: 'text', text: 'Formatting the table…' })
  await sleep(150)
  await capture('reopened-mid-turn')
  await finishPrompt(page, 'session-preview0001', 'DONE — the document is ready.')
  await sleep(200)
  assert.equal(await page.evaluate(`document.querySelectorAll('.agent-turn.running').length`), 0)
  assert.equal(await page.evaluate(`document.querySelectorAll('.activity-entry.error').length`), 0)
  assert.equal(await sent('chat.new'), 0)
  await capture('reopened-finished')
}

async function playConfirmScenario(page, capture) {
  const { recv, batch } = makePage(page)
  const sends = () => page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send')`)
  const card = () => page.evaluate(`(() => {
    const el = document.getElementById('confirm-card');
    return {
      hidden: el.classList.contains('hidden'),
      role: el.getAttribute('role'),
      action: document.getElementById('confirm-card-action').textContent,
      target: document.getElementById('confirm-card-target').textContent,
      phase: document.getElementById('activity-phase').textContent,
      focused: document.activeElement?.id ?? null,
    };
  })()`)
  const doneWithConfirm = (action, target) => recv({ v: 1, type: 'chat.done', sessionId: 'session-preview0001', text: 'BLOCKED — waiting for your approval.', timings: { totalMs: 1200 }, confirm: { action, target } })
  await batch(HELLO_FRAMES)
  await sleep(300)

  // 1. A finished turn with a structured confirmation shows the approval card.
  await sendPrompt(page, 'Fill in the form and submit it')
  await doneWithConfirm('Submit the assignment for grading', 'Submit for Grading button')
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await sleep(200)
  const shown = await card()
  assert.equal(shown.hidden, false)
  assert.equal(shown.role, 'alertdialog')
  assert.equal(shown.action, 'Submit the assignment for grading')
  assert.equal(shown.target, 'Target: Submit for Grading button')
  assert.equal(shown.phase, 'Waiting for approval')
  assert.equal(shown.focused, 'confirm-approve', 'the decision point receives focus')
  await capture('card')

  // 2. Approve sends confirm:"approve" with empty text and echoes the decision.
  await page.evaluate(`document.getElementById('confirm-approve').click()`)
  await sleep(250)
  const approved = (await sends()).at(-1)
  assert.equal(approved.confirm, 'approve')
  assert.equal(approved.text, '')
  assert.equal((await card()).hidden, true)
  assert.equal(
    await page.evaluate(`[...document.querySelectorAll('.activity-turn')].at(-1)?.querySelector('.turn-prompt')?.textContent`),
    'Approved: Submit the assignment for grading',
  )
  await finishPrompt(page, 'session-preview0001', 'DONE — submitted.')

  // 3. Deny sends confirm:"deny".
  await sendPrompt(page, 'Now delete the draft')
  await doneWithConfirm('Delete the draft', 'Delete button')
  await sleep(200)
  assert.equal((await card()).hidden, false)
  await page.evaluate(`document.getElementById('confirm-deny').click()`)
  await sleep(250)
  assert.equal((await sends()).at(-1).confirm, 'deny')
  assert.equal((await card()).hidden, true)
  await finishPrompt(page, 'session-preview0001', 'Not deleted.')

  // 4. An ordinary prompt abandons the request without deciding it.
  await sendPrompt(page, 'Submit it')
  await doneWithConfirm('Submit it', 'Submit button')
  await sleep(200)
  assert.equal((await card()).hidden, false)
  await sendPrompt(page, 'never mind')
  assert.equal((await card()).hidden, true, 'an ordinary prompt abandons the confirmation')
  assert.equal((await sends()).at(-1).confirm, undefined)
  await finishPrompt(page, 'session-preview0001', 'OK')

  // 5. Another client answered first: the coded refusal retires the card.
  await sendPrompt(page, 'Publish the page')
  await doneWithConfirm('Publish the page', 'Publish button')
  await sleep(200)
  await recv({ v: 1, type: 'chat.error', code: 'NO_CONFIRMATION_PENDING', message: 'No confirmation is waiting for an answer in this chat.', recoverable: true })
  await sleep(150)
  assert.equal((await card()).hidden, true)
  assert.equal(await page.evaluate(`document.querySelectorAll('.activity-entry.error').length`), 0, 'a stale answer is not a turn error')

  // 6. A phone prompt or a session change also clears the card.
  await doneWithConfirm('Pay the invoice', 'Pay button')
  await sleep(150)
  assert.equal((await card()).hidden, false)
  await recv({ v: 1, type: 'chat.user', turnId: 'turn-phone-1', origin: 'remote', text: 'approved from the phone', imageCount: 0 })
  await sleep(150)
  assert.equal((await card()).hidden, true)
  await finishPrompt(page, 'session-preview0001', 'Paid.')
  await doneWithConfirm('Send the email', 'Send button')
  await sleep(150)
  assert.equal((await card()).hidden, false)
  await recv({ v: 1, type: 'chat.session', sessionId: 'session-preview0002' })
  await sleep(150)
  assert.equal((await card()).hidden, true)

  // 7. The settings toggle mirrors the companion setting and autosaves via settings.update.
  await page.evaluate(`document.getElementById('settings').click()`)
  await sleep(200)
  assert.equal(await page.evaluate(`document.getElementById('setting-confirm-irreversible').checked`), false)
  await recv({ v: 1, type: 'chat.hello', dsh: { state: 'ready' }, llm: { provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: { id: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek: DeepSeek V4.1 Flash 1017', reasoning: true, imageInput: true }, reasoningEffort: 'medium' }, credentials: { configured: true, source: 'stored' }, settings: { confirmIrreversible: true } })
  await sleep(150)
  assert.equal(await page.evaluate(`document.getElementById('setting-confirm-irreversible').checked`), true, 'chat.hello syncs an open settings modal')
  await page.evaluate(`document.getElementById('setting-confirm-irreversible').click()`)
  await sleep(200)
  const update = await page.evaluate(`window.__frames.filter(frame => frame.type === 'settings.update').at(-1)`)
  assert.equal(update.confirmIrreversible, false)
  assert.equal(await page.evaluate(`document.getElementById('settings-status').textContent`), 'Saved')
  await recv({ v: 1, type: 'settings.updated', ok: true, settings: { confirmIrreversible: false } })
  await page.evaluate(`document.getElementById('settings-close').click()`)
  await sleep(150)
  assert.equal(await page.evaluate(`document.activeElement.id`), 'input', 'closing settings returns focus to the composer')
  await page.evaluate(`document.getElementById('settings').click()`)
  await sleep(150)
  assert.equal(await page.evaluate(`document.getElementById('setting-confirm-irreversible').checked`), false)
  await page.evaluate(`document.getElementById('settings-close').click()`)
  await sleep(150)

  // 8. The card fits the narrowest panel without clipping its buttons.
  await page.send('Emulation.setDeviceMetricsOverride', { width: 280, height: 940, deviceScaleFactor: 2, mobile: false })
  await sleep(300)
  await doneWithConfirm('Submit the assignment for grading', 'Submit for Grading button')
  await sleep(250)
  const narrow = await page.evaluate(`(() => {
    const el = document.getElementById('confirm-card');
    const approve = document.getElementById('confirm-approve').getBoundingClientRect();
    const deny = document.getElementById('confirm-deny').getBoundingClientRect();
    return {
      hidden: el.classList.contains('hidden'),
      overflow: el.scrollWidth > el.clientWidth + 1,
      buttonsInside: approve.right <= window.innerWidth && deny.left >= 0 && approve.width > 40 && deny.width > 40,
    };
  })()`)
  assert.deepEqual(narrow, { hidden: false, overflow: false, buttonsInside: true })
  await capture('narrow')
  await page.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 940, deviceScaleFactor: 2, mobile: false })
  await sleep(300)
}

async function playPlanScenario(page, capture) {
  const { recv, batch } = makePage(page)
  const sends = () => page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send')`)
  const marathonSets = () => page.evaluate(`window.__frames.filter(frame => frame.type === 'marathon.set')`)
  /** The companion's authoritative answer; the chip never flips before it. */
  const marathonState = (enabled, origin = 'ui') => recv({
    v: 1,
    type: 'marathon.state',
    enabled,
    sessionId: enabled ? 'session-preview0001' : null,
    since: enabled ? '2026-11-16T19:00:00.000Z' : null,
    origin: enabled ? origin : null,
    plan: null,
    watcher: { active: false, checks: 0, lastCheckAt: null, lastVerdict: null },
  })
  const arm = async () => {
    await sendPrompt(page, '/marathon')
    assert.equal((await marathonSets()).at(-1).enabled, true, '/marathon asks the companion to turn the switch on')
    assert.equal((await chip()).visible, false, 'no optimistic flip before marathon.state')
    await marathonState(true)
  }
  const chip = () => page.evaluate(`(() => ({
    visible: !document.getElementById('marathon-mode').classList.contains('hidden'),
    badge: document.querySelector('.marathon-mode-badge')?.textContent,
    placeholder: document.getElementById('input').placeholder,
    input: document.getElementById('input').value,
  }))()`)
  const panel = () => page.evaluate(`(() => {
    const turn = [...document.querySelectorAll('.agent-turn')].at(-1);
    const root = document.querySelector('#plan-dock .plan-panel');
    return {
      badge: [...document.querySelectorAll('.activity-turn')].at(-1)?.querySelector('.marathon-turn-badge')?.textContent,
      heading: root?.querySelector('.plan-panel-heading')?.textContent,
      present: Boolean(root),
      visible: Boolean(root && !root.hidden && root.getClientRects().length > 0),
      expanded: root?.querySelector('.plan-panel-toggle')?.getAttribute('aria-expanded'),
      detailsHidden: root?.querySelector('.plan-panel-details')?.hidden,
      count: root?.querySelector('.plan-panel-count')?.textContent,
      current: root?.querySelector('.plan-panel-current')?.textContent,
      statuses: [...(root?.querySelectorAll('.plan-panel-item') ?? [])].map(row => row.dataset.status),
      phase: document.getElementById('activity-phase').textContent,
      collapsed: turn?.classList.contains('collapsed'),
    };
  })()`)
  await batch(HELLO_FRAMES)
  await sleep(300)

  await arm()
  assert.deepEqual(await chip(), {
    visible: true,
    badge: 'Marathon',
    placeholder: 'Describe a long task to plan and complete…',
    input: '',
  })
  assert.equal((await sends()).length, 0, '/marathon is a command, never a prompt')
  // The × asks the companion to turn it off; the chip waits for the answer.
  await page.evaluate(`document.getElementById('marathon-mode-cancel').click()`)
  assert.equal((await marathonSets()).at(-1).enabled, false)
  assert.equal((await chip()).visible, true, 'the × does not flip the chip optimistically either')
  await marathonState(false)
  assert.equal((await chip()).visible, false)

  await arm()
  await sendPrompt(page, 'Research the options, apply the best one, and verify it.')
  assert.equal((await chip()).visible, true, 'the switch is sticky: sending does not consume it')
  assert.equal('planMode' in (await sends()).at(-1), false, 'the panel no longer sends a per-message plan flag')
  assert.equal((await panel()).present, true)
  assert.equal((await panel()).visible, false, 'the checklist opens on its first update')
  await recv({
    v: 1,
    type: 'chat.activity',
    kind: 'plan',
    revision: 1,
    items: [
      { content: 'Research the options', status: 'completed' },
      { content: 'Choose and apply the best option', status: 'in_progress' },
      { content: 'Verify the resulting state', status: 'pending' },
      { content: 'Resolve any remaining blocker', status: 'blocked' },
    ],
  })
  await sleep(150)
  assert.deepEqual(await panel(), {
    badge: 'Marathon',
    heading: 'Plan',
    present: true,
    visible: true,
    expanded: 'false',
    detailsHidden: true,
    count: '1/4',
    current: 'Choose and apply the best option',
    statuses: ['completed', 'in_progress', 'pending', 'blocked'],
    phase: 'Plan 1/4',
    collapsed: false,
  })
  assert.ok(await page.evaluate(`document.querySelector('#plan-dock .plan-panel-current').getClientRects().length`) > 0, 'Active step summary shows when collapsed by default')
  await capture('collapsed-default')

  await page.evaluate(`document.querySelector('#plan-dock .plan-panel-toggle').click()`)
  await sleep(150)
  assert.equal((await panel()).expanded, 'true')
  assert.equal((await panel()).detailsHidden, false)
  assert.equal(await page.evaluate(`document.querySelector('#plan-dock .plan-panel-current').getClientRects().length`), 0, 'Current summary hides while expanded')
  const iconCheck = await page.evaluate(`(() => {
    const rows = [...document.querySelectorAll('#plan-dock .plan-panel-item')];
    return {
      completedSvg: Boolean(rows[0]?.querySelector('.plan-status-svg')),
      inProgressSpinner: Boolean(rows[1]?.querySelector('.plan-status-spinner')),
      pendingSvg: Boolean(rows[2]?.querySelector('.plan-status-svg')),
      blockedSvg: Boolean(rows[3]?.querySelector('.plan-status-svg')),
      statusWidth: rows[0]?.querySelector('.plan-panel-item-status')?.getBoundingClientRect().width ?? 0,
    };
  })()`)
  assert.deepEqual({
    completedSvg: iconCheck.completedSvg,
    inProgressSpinner: iconCheck.inProgressSpinner,
    pendingSvg: iconCheck.pendingSvg,
    blockedSvg: iconCheck.blockedSvg,
  }, { completedSvg: true, inProgressSpinner: true, pendingSvg: true, blockedSvg: true })
  assert.ok(iconCheck.statusWidth <= 18, `icon column stays compact (${iconCheck.statusWidth}px)`)
  await capture('live')

  for (let index = 0; index < 18; index += 1) {
    await recv({ v: 1, type: 'chat.assistant', text: `Scroll filler ${index + 1}: the plan must remain pinned while this conversation moves.` })
  }
  await sleep(MOTION_SETTLE_MS)
  const sticky = await page.evaluate(`(async () => {
    const dock = document.getElementById('plan-dock');
    const log = document.getElementById('activity-log');
    const before = dock.getBoundingClientRect().top;
    log.scrollTop = log.scrollHeight;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const after = dock.getBoundingClientRect().top;
    const style = getComputedStyle(dock);
    return {
      before,
      after,
      position: style.position,
      top: style.top,
      visible: dock.getClientRects().length > 0,
      scrollable: log.scrollHeight > log.clientHeight,
      besideLog: dock.nextElementSibling === log,
    };
  })()`)
  assert.equal(sticky.scrollable, true)
  assert.equal(sticky.visible, true)
  assert.equal(sticky.besideLog, true)
  assert.equal(sticky.position, 'sticky')
  assert.equal(sticky.top, '0px')
  assert.ok(Math.abs(sticky.after - sticky.before) < 1, `plan dock moved with the feed: ${JSON.stringify(sticky)}`)
  await capture('sticky')
  const measureDock = () => page.evaluate(`(() => ({
    dock: document.getElementById('plan-dock').offsetHeight,
    panel: document.querySelector('#plan-dock .plan-panel').offsetHeight,
    feedTop: Math.round(document.getElementById('activity-log').getBoundingClientRect().top),
  }))()`)
  const expandedDock = await measureDock()

  await page.evaluate(`document.querySelector('#plan-dock .plan-panel-toggle').click()`)
  assert.equal((await panel()).detailsHidden, true)
  await sleep(MOTION_SETTLE_MS)
  assert.ok(await page.evaluate(`document.querySelector('#plan-dock .plan-panel-current').getClientRects().length`) > 0, 'Current summary shows on its own row when collapsed')
  const collapsedDock = await measureDock()
  assert.ok(collapsedDock.panel < expandedDock.panel, 'collapse must shrink the plan banner')
  assert.equal(expandedDock.dock, collapsedDock.dock, 'the expanded checklist overlays the feed instead of growing the dock')
  assert.equal(expandedDock.feedTop, collapsedDock.feedTop, 'expanding the checklist must not push the feed down')
  await capture('collapsed')
  await recv({
    v: 1,
    type: 'chat.activity',
    kind: 'plan',
    revision: 2,
    items: [
      { content: 'Research the options', status: 'completed' },
      { content: 'Choose and apply the best option', status: 'completed' },
      { content: 'Verify the resulting state', status: 'in_progress' },
      { content: 'Resolve any remaining blocker', status: 'pending' },
    ],
  })
  assert.equal((await panel()).expanded, 'false', 'updates preserve a manual collapse')
  assert.equal((await panel()).count, '2/4')
  await page.evaluate(`document.querySelector('#plan-dock .plan-panel-toggle').click()`)
  assert.equal((await panel()).detailsHidden, false)
  await sleep(MOTION_SETTLE_MS)
  assert.ok(await page.evaluate(`document.querySelector('#plan-dock .plan-panel').offsetHeight`) > collapsedDock.panel, 'expansion must restore the checklist')
  await recv({
    v: 1,
    type: 'chat.done',
    sessionId: 'session-preview0001',
    text: 'Two items still need attention.',
    timings: { totalMs: 1 },
    planMode: true,
    marathon: true,
    planOutcome: 'unfinished',
    planRevision: 2,
  })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await sleep(200)
  const finished = await panel()
  assert.equal(finished.phase, 'Plan unfinished')
  assert.equal(finished.visible, true, 'the checklist stays visible after tool steps collapse')
  assert.equal(finished.collapsed, true)
  assert.match(await page.evaluate(`document.querySelector('.agent-turn:last-of-type .activity-answer').textContent`), /Two items still need attention/)
  await capture('unfinished')

  // A lost race requeues the same message, then dispatches it once the
  // phone-originated turn releases the single turn slot. The queue carries no
  // per-item plan flag anymore: the shared switch arms every dispatch.
  await sendPrompt(page, 'Marathon desktop follow-up')
  await recv({ v: 1, type: 'chat.user', turnId: 'turn-phone-plan', origin: 'remote', text: 'Phone wins this race', imageCount: 0, marathon: true })
  await recv({ v: 1, type: 'chat.error', code: 'TURN_BUSY', message: 'A turn is already running. Wait for it to finish.', recoverable: true })
  await sleep(200)
  assert.equal(await page.evaluate(`document.querySelectorAll('.queued-message').length`), 1)
  assert.equal(await page.evaluate(`document.querySelectorAll('.queued-message-plan').length`), 0, 'the per-item Plan badge is gone')
  const raceSendCount = (await sends()).length
  await finishPrompt(page, 'session-preview0001', 'Phone task complete')
  await sleep(250)
  assert.equal((await sends()).length, raceSendCount + 1)
  assert.equal((await sends()).at(-1).text, 'Marathon desktop follow-up')
  assert.equal('planMode' in (await sends()).at(-1), false)
  await finishPrompt(page, 'session-preview0001', 'Marathon follow-up complete')

  // Restoring a queued draft keeps the shared switch untouched.
  await sendPrompt(page, 'Ordinary busy turn')
  await sendPrompt(page, 'Restore this draft')
  assert.equal(await page.evaluate(`document.querySelectorAll('.queued-message').length`), 1)
  await page.evaluate(`document.querySelector('.queued-message-cancel').click()`)
  assert.deepEqual(await chip(), {
    visible: true,
    badge: 'Marathon',
    placeholder: 'Describe a long task to plan and complete…',
    input: 'Restore this draft',
  })
  await page.evaluate(`document.getElementById('composer').requestSubmit()`)
  await finishPrompt(page, 'session-preview0001', 'Ordinary turn complete')
  await sleep(250)
  assert.equal((await sends()).at(-1).text, 'Restore this draft')
  await finishPrompt(page, 'session-preview0001', 'Restored draft complete')

  await page.send('Emulation.setDeviceMetricsOverride', { width: 280, height: 940, deviceScaleFactor: 2, mobile: false })
  await sleep(200)
  const narrow = await page.evaluate(`(() => {
    const mode = document.getElementById('marathon-mode');
    const rect = mode.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      viewport: innerWidth,
      overflow: mode.scrollWidth > mode.clientWidth + 1,
    };
  })()`)
  assert.ok(narrow.left >= 0 && narrow.right <= narrow.viewport)
  assert.equal(narrow.overflow, false)
  await capture('armed-narrow')

  await sendPrompt(page, 'Verify plan dock cleanup')
  await recv({
    v: 1,
    type: 'chat.activity',
    kind: 'plan',
    revision: 1,
    items: [{ content: 'Check the dock before clearing the chat', status: 'in_progress' }],
  })
  assert.equal((await panel()).visible, true)
  await page.evaluate(`document.getElementById('new-chat').click()`)
  await finishPrompt(page, 'session-preview0001', 'Cleanup complete')
  // The companion resets the switch on /new; the chip clears only on that frame.
  assert.equal((await chip()).visible, true, 'no optimistic chip clear on /new')
  await marathonState(false)
  assert.equal((await chip()).visible, false)
  assert.deepEqual(await page.evaluate(`(() => ({
    hidden: document.getElementById('plan-dock').hidden,
    children: document.getElementById('plan-dock').children.length,
  }))()`), { hidden: true, children: 0 })
}

/**
 * M3 watch scenario: an alert row with Stop / Steer… / It's fine, dismissal,
 * recovery collapse, and the ended-incomplete notice. The chip goes amber while
 * an alert is open. All frames are mocked; the panel renders the real watch-row
 * module against them.
 */
async function playWatchScenario(page, capture) {
  const { recv, batch } = makePage(page)
  const watchFrames = () => page.evaluate(`window.__frames.filter(frame => frame.type === 'marathon.watch.ack')`)
  const chip = () => page.evaluate(`(() => ({
    visible: !document.getElementById('marathon-mode').classList.contains('hidden'),
    alert: document.getElementById('marathon-mode').classList.contains('alert'),
    copy: document.querySelector('.marathon-mode-copy')?.textContent,
  }))()`)
  const card = () => page.evaluate(`(() => {
    const root = document.getElementById('watch-card');
    if (!root) return { present: false };
    const wrap = root.querySelector('.watch-card-details-wrap');
    return {
      present: true,
      visible: !root.classList.contains('hidden'),
      waiting: root.classList.contains('waiting'),
      pinned: root.classList.contains('pinned'),
      id: root.dataset.watchId ?? null,
      kind: root.dataset.watchKind ?? null,
      phase: root.dataset.watchPhase ?? null,
      badge: root.querySelector('.watch-row-badge')?.textContent ?? null,
      count: root.querySelector('.watch-card-count')?.textContent ?? null,
      timing: root.querySelector('.watch-card-timing')?.textContent ?? null,
      reason: root.querySelector('.watch-card-reason')?.textContent ?? null,
      steerNote: root.querySelector('.watch-steer-note')?.textContent ?? null,
      historyCount: root.querySelectorAll('.watch-card-history-item').length,
      detailsOpen: wrap ? (parseFloat(getComputedStyle(wrap).opacity) > 0.9 && wrap.getBoundingClientRect().height > 12) : false,
      buttons: [...root.querySelectorAll('.watch-row-actions button')].map(button => button.textContent),
    };
  })()`)
  const row = () => page.evaluate(`(() => {
    const root = [...document.querySelectorAll('.watch-row')].at(-1);
    if (!root) return { present: false };
    const wrap = root.querySelector('.watch-row-details-wrap');
    return {
      present: true,
      inStepBody: root.closest('.step-body') !== null,
      kind: root.dataset.watchKind,
      state: root.dataset.watchState,
      collapsed: root.classList.contains('collapsed'),
      alert: root.classList.contains('alert'),
      badge: root.querySelector('.watch-row-badge')?.textContent ?? null,
      nudged: root.querySelector('.watch-row-nudged')?.textContent ?? null,
      reason: root.querySelector('.watch-row-reason')?.textContent,
      time: root.querySelector('.watch-row-time')?.textContent ?? null,
      detailsOpen: wrap ? (parseFloat(getComputedStyle(wrap).opacity) > 0.9 && wrap.getBoundingClientRect().height > 12) : false,
      buttons: [...root.querySelectorAll('.watch-row-actions button')].map(button => button.textContent),
      signals: [...root.querySelectorAll('.watch-row-signal')].map(item => item.textContent),
    };
  })()`)
  const stateFrame = (enabled, watcher) => ({
    v: 1, type: 'marathon.state', enabled,
    sessionId: enabled ? 'session-preview0001' : null,
    since: enabled ? '2026-11-16T19:00:00.000Z' : null,
    origin: enabled ? 'ui' : null, plan: null,
    watcher: watcher ?? { active: false, checks: 0, lastCheckAt: null, lastVerdict: null },
  })
  const alertFrame = (id, kind, reason, extra = {}) => ({
    v: 1, type: 'chat.watch', id, turnId: 'turn-watch', kind, state: 'open', blocker: kind,
    reason, signals: [{ kind, level: 'hard', detail: `${kind} detail` }], source: 'heuristic', at: '2026-11-16T19:05:00.000Z',
    ...extra,
  })
  await batch(HELLO_FRAMES)
  await sleep(300)

  // Marathon on, watching; start a turn.
  await recv(stateFrame(true, { active: true, checks: 2, lastCheckAt: '2026-11-16T19:04:00.000Z', lastVerdict: null }))
  await sleep(150)
  assert.deepEqual(await chip(), { visible: true, alert: false, copy: 'Watching this turn' })
  await sendPrompt(page, 'A long marathon task that may hang')
  await sleep(200)

  // 0. Pre-alert 60s Marathon waiting status renders a quiet countdown bar (no buttons yet), expandable on hover.
  await recv({ v: 1, type: 'chat.activity', kind: 'model-start' })
  await sleep(100)
  await recv({
    v: 1,
    type: 'watch.status',
    status: {
      turnId: 'turn-watch',
      phase: 'waiting',
      marathon: true,
      autoSteer: true,
      steersThisTurn: 0,
      maxSteersPerTurn: 40,
      lastSteerAt: null,
      nextSteerAt: new Date(Date.now() + 42_000).toISOString(),
      waitSinceAt: new Date(Date.now() - 18_000).toISOString(),
      waitTotalMs: 60_000,
      signals: [{ kind: 'REPEAT_LOOP', level: 'suspect', detail: '3 repeated clicks on Submit' }],
    },
  })
  await sleep(150)
  const waitingCard = await card()
  assert.equal(waitingCard.visible, true)
  assert.equal(waitingCard.waiting, true)
  assert.equal(waitingCard.badge, 'Observing')
  assert.match(waitingCard.timing, /^Waiting \d+s to nudge$/)
  assert.deepEqual(waitingCard.buttons, [])
  assert.equal(waitingCard.detailsOpen, false, 'waiting card details start collapsed')
  await capture('waiting')

  // 1. Emit a TOOL_HANG alert + manual watch.status, then finish the step: the
  // watch row must NOT live inside .step-body, stays quiet 1-line with no buttons,
  // and #watch-card shows compact Stop/Steer/Fine + "needs you" timing + hover details.
  await recv(alertFrame('watch-hang', 'TOOL_HANG', 'A browser call has not returned for several minutes.'))
  await recv({
    v: 1,
    type: 'watch.status',
    status: {
      turnId: 'turn-watch',
      phase: 'manual',
      marathon: true,
      autoSteer: true,
      steersThisTurn: 0,
      maxSteersPerTurn: 40,
      lastSteerAt: null,
      nextSteerAt: null,
      waitSinceAt: null,
      waitTotalMs: null,
      signals: [{ kind: 'TOOL_HANG', level: 'hard', detail: 'TOOL_HANG detail' }],
    },
  })
  await sleep(150)
  await recv({ v: 1, type: 'chat.activity', kind: 'step-end' })
  await sleep(150)
  const alertRow = await row()
  assert.equal(alertRow.present, true)
  assert.equal(alertRow.inStepBody, false)
  assert.equal(alertRow.kind, 'TOOL_HANG')
  assert.equal(alertRow.state, 'open')
  assert.equal(alertRow.collapsed, false)
  assert.equal(alertRow.alert, true)
  assert.equal(alertRow.badge, 'Call not returning')
  assert.equal(alertRow.reason, 'A browser call has not returned for several minutes.')
  assert.ok(alertRow.time.length >= 4, 'transcript row renders HH:MM clock')
  assert.deepEqual(alertRow.buttons, [], 'transcript row omits duplicate Stop/Steer/Fine buttons')
  assert.deepEqual(alertRow.signals, ['TOOL_HANG — TOOL_HANG detail'])
  assert.equal(alertRow.detailsOpen, false, 'transcript row details start collapsed')

  const alertCard = await card()
  assert.equal(alertCard.present, true)
  assert.equal(alertCard.visible, true)
  assert.equal(alertCard.id, 'watch-hang')
  assert.equal(alertCard.kind, 'TOOL_HANG')
  assert.equal(alertCard.phase, 'manual')
  assert.equal(alertCard.reason, 'A browser call has not returned for several minutes.')
  assert.match(alertCard.timing, /needs you$/)
  assert.deepEqual(alertCard.buttons, ['Stop', 'Steer', 'Fine'])
  assert.equal(alertCard.detailsOpen, false, 'pinned card details start collapsed until hover/click')
  assert.deepEqual(await chip(), { visible: true, alert: true, copy: 'May be stuck — review the alert' })
  await capture('alert')

  // Hover #watch-card to verify smooth reveal of full reason and signals.
  const hoverPt = await page.evaluate(`(() => {
    const r = document.querySelector('#watch-card .watch-card-summary').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`)
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hoverPt.x, y: hoverPt.y })
  await sleep(240)
  assert.equal((await card()).detailsOpen, true, 'hovering #watch-card expands full reason & signals')
  await capture('alert-hover')
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
  await sleep(220)

  // 2. "Fine" on the pinned card sends marathon.watch.ack; companion answers dismissed.
  await page.evaluate(`document.querySelector('#watch-card .watch-row-dismiss').click()`)
  await sleep(150)
  assert.equal((await watchFrames()).at(-1).id, 'watch-hang')
  assert.equal((await row()).state, 'open', 'no optimistic collapse before the companion answers')
  await recv({ v: 1, type: 'chat.watch', id: 'watch-hang', turnId: 'turn-watch', kind: 'info', state: 'dismissed', blocker: null, reason: 'Dismissed; this alert kind is snoozed for 15 minutes.', signals: [], source: 'heuristic', at: '2026-11-16T19:06:00.000Z' })
  await sleep(200)
  assert.equal((await row()).collapsed, true)
  assert.equal((await row()).badge, 'Dismissed')
  assert.equal((await card()).visible, false)
  assert.deepEqual(await chip(), { visible: true, alert: false, copy: 'Watching this turn' })
  await capture('dismissed')

  // 3. A new EXECUTOR_DOWN alert, then recovery collapses the row.
  await recv(alertFrame('watch-down', 'EXECUTOR_DOWN', 'The browser executor disconnected while the turn was running.', { at: '2026-11-16T19:07:00.000Z' }))
  await sleep(200)
  assert.equal((await row()).kind, 'EXECUTOR_DOWN')
  assert.equal((await chip()).alert, true)
  await recv({ v: 1, type: 'chat.watch', id: 'watch-down', turnId: 'turn-watch', kind: 'recovered', state: 'recovered', blocker: null, reason: 'The agent is making progress again.', signals: [], source: 'heuristic', at: '2026-11-16T19:08:00.000Z' })
  await sleep(200)
  assert.equal((await row()).collapsed, true)
  assert.equal((await row()).badge, 'Recovered')
  assert.equal((await chip()).alert, false)
  await capture('recovered')

  // 3b. Multiple nudges consolidate into #watch-card with ×2 count pill, cooldown countdown,
  // and full chronological history inside the hover/pin tray; superseded rows collapse quietly.
  await recv(alertFrame('watch-steer-1', 'stuck', 'Repeating the same Submit click with no visible change.', {
    steer: { id: 's1', text: 'Inspect validation errors above the form instead of clicking Submit.' },
    signals: [{ kind: 'REPEAT_LOOP', level: 'suspect', detail: '3 repeated clicks' }],
    source: 'both',
    at: '2026-11-16T19:08:15.000Z',
  }))
  await recv(alertFrame('watch-steer-1', 'stuck', 'Still repeating the same form submission.', {
    steer: { id: 's2', text: 'Scroll up to read the red error banner before filling the field.' },
    signals: [{ kind: 'REPEAT_LOOP', level: 'suspect', detail: '4 repeated clicks' }],
    source: 'heuristic',
    at: '2026-11-16T19:09:15.000Z',
  }))
  await recv({
    v: 1,
    type: 'watch.status',
    status: {
      turnId: 'turn-watch',
      phase: 'cooldown',
      marathon: true,
      autoSteer: true,
      steersThisTurn: 2,
      maxSteersPerTurn: 40,
      lastSteerAt: new Date().toISOString(),
      nextSteerAt: new Date(Date.now() + 48_000).toISOString(),
      waitSinceAt: new Date().toISOString(),
      waitTotalMs: 60_000,
      signals: [{ kind: 'REPEAT_LOOP', level: 'suspect', detail: '4 repeated clicks' }],
    },
  })
  await sleep(180)
  await page.evaluate(`document.querySelector('#watch-card .watch-card-summary').click()`)
  await sleep(220)
  const multiCard = await card()
  assert.equal(multiCard.pinned, true)
  assert.equal(multiCard.count, '×4')
  assert.match(multiCard.timing, /next \d+s$/)
  assert.equal(multiCard.steerNote, 'Nudge sent: Scroll up to read the red error banner before filling the field.')
  assert.equal(multiCard.historyCount, 6)
  assert.equal(multiCard.detailsOpen, true)
  assert.equal((await row()).nudged, 'Nudged ×2')
  await capture('multi-nudge')

  // A distinct alert supersedes the previous alert row in the transcript.
  await recv(alertFrame('watch-blocked-2', 'blocked', 'A sign-in dialog is blocking further clicks.'))
  await sleep(150)
  assert.equal(await page.evaluate(`document.querySelector('.watch-row[data-watch-id="watch-steer-1"]').classList.contains('collapsed')`), true, 'superseded alert row collapses quietly')
  assert.equal((await row()).kind, 'blocked')
  await recv({ v: 1, type: 'chat.watch', id: 'watch-blocked-2', turnId: 'turn-watch', kind: 'recovered', state: 'recovered', blocker: null, reason: 'Recovered.', signals: [], source: 'heuristic', at: '2026-11-16T19:09:45.000Z' })
  await sleep(150)

  // 4. The turn ends unfinished: an ended-incomplete notice with actions on #watch-card.
  await recv({ v: 1, type: 'chat.done', sessionId: 'session-preview0001', text: 'PARTIAL — items remain', timings: { totalMs: 1 }, planMode: true, marathon: true, planOutcome: 'unfinished', planRevision: 2, watch: { checks: 6, alerts: 2, usage: 0 } })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await recv(alertFrame('watch-ended', 'ended-incomplete', 'The turn ended with work still open or blocked.'))
  await sleep(250)
  assert.equal((await row()).kind, 'ended-incomplete')
  assert.deepEqual((await row()).buttons, [])
  assert.deepEqual((await card()).buttons, ['Stop', 'Steer', 'Fine'])
  await capture('ended-incomplete')

  // 4b. V1: the next turn start closes the ended-incomplete notice (own id,
  // 'A new turn started.'); the row collapses and the amber chip clears.
  await recv({ v: 1, type: 'chat.watch', id: 'watch-ended', turnId: 'turn-watch', kind: 'info', state: 'closed', blocker: null, reason: 'A new turn started.', signals: [], source: 'heuristic', at: '2026-11-16T19:10:00.000Z' })
  await sleep(200)
  assert.equal((await row()).collapsed, true)
  assert.equal((await row()).badge, 'Closed')
  assert.equal((await chip()).alert, false)
  await capture('closed-new-turn')

  // 4c. V1: a fresh mid-turn alert is closed at turn end ('Turn ended.').
  await recv(alertFrame('watch-hang2', 'TOOL_HANG', 'A browser call has not returned for several minutes.'))
  await sleep(200)
  assert.equal((await row()).kind, 'TOOL_HANG')
  assert.equal((await chip()).alert, true)
  await recv({ v: 1, type: 'chat.watch', id: 'watch-hang2', turnId: 'turn-watch', kind: 'info', state: 'closed', blocker: null, reason: 'Turn ended.', signals: [], source: 'heuristic', at: '2026-11-16T19:10:30.000Z' })
  await sleep(200)
  assert.equal((await row()).collapsed, true)
  assert.equal((await card()).visible, false)
  assert.equal((await chip()).alert, false)
  await capture('closed-turn-end')

  // 4d. W1/W3: reconnect via chat.hello restores an open alert (with watcher steer
  // note) in #watch-card even when marathon mode is off.
  const reconnectHello = HELLO_FRAMES.find(frame => frame.type === 'chat.hello')
  await recv({
    ...reconnectHello,
    marathon: { enabled: false, sessionId: null, since: null, origin: null, plan: null, watcher: { active: true, checks: 4, lastCheckAt: '2026-11-16T19:11:00.000Z', lastVerdict: 'stuck' } },
    watch: {
      open: {
        id: 'watch-reopen',
        kind: 'stuck',
        at: '2026-11-16T19:11:00.000Z',
        reason: 'Agent has been figuring out the same step for 3 minutes.',
        steer: { id: 'steer-1', text: 'Inspect form validation errors instead of retrying Submit.' },
      },
      lastVerdict: 'stuck',
      lastCheckAt: '2026-11-16T19:11:00.000Z',
      checks: 4,
    },
    watchStatus: {
      turnId: 'turn-watch',
      phase: 'alert',
      marathon: false,
      autoSteer: true,
      steersThisTurn: 1,
      maxSteersPerTurn: 2,
      lastSteerAt: '2026-11-16T19:11:00.000Z',
      nextSteerAt: null,
      waitSinceAt: null,
      waitTotalMs: null,
      signals: [],
    },
  })
  await sleep(200)
  assert.equal((await chip()).visible, false)
  const reopenCard = await card()
  assert.equal(reopenCard.present, true)
  assert.equal(reopenCard.visible, true)
  assert.equal(reopenCard.id, 'watch-reopen')
  assert.equal(reopenCard.kind, 'stuck')
  assert.equal(reopenCard.reason, 'Agent has been figuring out the same step for 3 minutes.')
  assert.equal(reopenCard.steerNote, 'Nudge sent: Inspect form validation errors instead of retrying Submit.')
  assert.deepEqual(reopenCard.buttons, ['Stop', 'Steer', 'Fine'])
  await page.evaluate(`document.querySelector('#watch-card .watch-card-summary').click()`)
  await sleep(220)
  await capture('reconnect-non-marathon-card')

  // 5. The alert row and pinned card fit the narrowest panel.
  await page.send('Emulation.setDeviceMetricsOverride', { width: 280, height: 940, deviceScaleFactor: 2, mobile: false })
  await sleep(250)
  const narrow = await page.evaluate(`(() => {
    const rowEl = [...document.querySelectorAll('.watch-row')].at(-1);
    const cardEl = document.getElementById('watch-card');
    const rect = rowEl.getBoundingClientRect();
    const cardRect = cardEl.getBoundingClientRect();
    return {
      left: rect.left, right: rect.right, viewport: innerWidth, overflow: rowEl.scrollWidth > rowEl.clientWidth + 1,
      cardLeft: cardRect.left, cardRight: cardRect.right, cardOverflow: cardEl.scrollWidth > cardEl.clientWidth + 1,
    };
  })()`)
  assert.ok(narrow.left >= 0 && narrow.right <= narrow.viewport)
  assert.equal(narrow.overflow, false)
  assert.ok(narrow.cardLeft >= 0 && narrow.cardRight <= narrow.viewport)
  assert.equal(narrow.cardOverflow, false)
  await capture('narrow')
}

/**
 * M1 marathon scenario: the shared chip, a toggle from a simulated remote
 * origin, mid-turn semantics, and carried-plan rendering at turn start
 * (the plan itself renders from marathon.state.plan in M2).
 */
async function playMarathonScenario(page, capture) {
  const { recv, batch } = makePage(page)
  const marathonSets = () => page.evaluate(`window.__frames.filter(frame => frame.type === 'marathon.set')`)
  const chip = () => page.evaluate(`(() => ({
    visible: !document.getElementById('marathon-mode').classList.contains('hidden'),
    badge: document.querySelector('.marathon-mode-badge')?.textContent,
    copy: document.querySelector('.marathon-mode-copy')?.textContent,
  }))()`)
  const stateFrame = (enabled, extra = {}) => ({
    v: 1,
    type: 'marathon.state',
    enabled,
    sessionId: enabled ? 'session-preview0001' : null,
    since: enabled ? '2026-11-16T19:00:00.000Z' : null,
    origin: enabled ? 'ui' : null,
    plan: null,
    watcher: { active: false, checks: 0, lastCheckAt: null, lastVerdict: null },
    ...extra,
  })
  await batch(HELLO_FRAMES)
  await sleep(300)
  assert.deepEqual(await chip(), { visible: false, badge: 'Marathon', copy: 'Every turn uses a live checklist' })

  // 1. A remote client (the phone) turns marathon on: the chip lights with no
  // local action and no marathon.set from this panel.
  await recv(stateFrame(true, { origin: 'remote' }))
  await sleep(150)
  assert.deepEqual(await chip(), { visible: true, badge: 'Marathon', copy: 'Every turn uses a live checklist' })
  assert.equal((await marathonSets()).length, 0, 'a remote-origin toggle sends nothing from the panel')
  await capture('remote-on')

  // 2. The panel toggles off through /marathon: the request goes out, the chip
  // waits for the companion's answer (no optimistic flip).
  await sendPrompt(page, '/marathon')
  assert.deepEqual((await marathonSets()).at(-1), { v: 1, type: 'marathon.set', enabled: false })
  assert.equal((await chip()).visible, true, 'the chip must not flip before marathon.state')
  await capture('toggle-pending')
  await recv(stateFrame(false))
  await sleep(150)
  assert.equal((await chip()).visible, false)

  // 3. Back on, then the × turns it off the same way.
  await sendPrompt(page, '/marathon')
  assert.equal((await marathonSets()).at(-1).enabled, true)
  await recv(stateFrame(true))
  await sleep(150)
  assert.equal((await chip()).visible, true)
  await page.evaluate(`document.getElementById('marathon-mode-cancel').click()`)
  assert.equal((await marathonSets()).at(-1).enabled, false)
  await recv(stateFrame(false))
  await sleep(150)
  assert.equal((await chip()).visible, false)

  // 4. Carried plan (M2): a plan-bearing marathon.state is mirrored, and the
  // next turn renders the carried list at turn start — before any live plan
  // activity arrives.
  await recv(stateFrame(true, {
    origin: 'remote',
    plan: {
      revision: 4,
      items: [
        { content: 'Fill the shipping form', status: 'in_progress' },
        { content: 'Verify the confirmation page', status: 'pending' },
      ],
      updatedAt: '2026-11-16T19:05:00.000Z',
      turnId: 'turn-carried',
    },
  }))
  await sleep(150)
  assert.equal((await chip()).visible, true)
  assert.deepEqual(await page.evaluate(`(() => ({
    hidden: document.getElementById('plan-dock').hidden,
    children: document.getElementById('plan-dock').children.length,
  }))()`), { hidden: true, children: 0 }, 'the carried plan renders at turn start, not on the state frame')
  await sendPrompt(page, 'Continue the carried work')
  await sleep(200)
  const carried = await page.evaluate(`(() => {
    const root = document.querySelector('#plan-dock .plan-panel');
    return {
      present: Boolean(root),
      visible: Boolean(root && !root.hidden),
      heading: root?.querySelector('.plan-panel-heading')?.textContent,
      count: root?.querySelector('.plan-panel-count')?.textContent,
      statuses: [...(root?.querySelectorAll('.plan-panel-item') ?? [])].map(row => row.dataset.status),
      contents: [...(root?.querySelectorAll('.plan-panel-item-content') ?? [])].map(el => el.textContent),
    };
  })()`)
  assert.deepEqual(carried, {
    present: true,
    visible: true,
    heading: 'Plan',
    count: '0/2',
    statuses: ['in_progress', 'pending'],
    contents: ['Fill the shipping form', 'Verify the confirmation page'],
  }, 'the carried list renders at turn start from marathon.state.plan')
  await capture('carried-plan')
  // A live plan activity then updates the carried list as usual.
  await recv({
    v: 1,
    type: 'chat.activity',
    kind: 'plan',
    revision: 5,
    items: [
      { content: 'Fill the shipping form', status: 'completed' },
      { content: 'Verify the confirmation page', status: 'in_progress' },
    ],
  })
  await sleep(150)
  assert.equal(await page.evaluate(`document.querySelector('#plan-dock .plan-panel-count')?.textContent`), '1/2')
  await finishPrompt(page, 'session-preview0001', 'Carried work done.')

  // 5. Mid-turn off (§2.4): the chip clears while the turn keeps running; the
  // running turn keeps its checklist, the next turn starts unarmed.
  await sendPrompt(page, 'A long marathon task')
  assert.equal((await chip()).visible, true)
  await recv({
    v: 1,
    type: 'chat.activity',
    kind: 'plan',
    revision: 1,
    items: [{ content: 'Keep working while the switch flips', status: 'in_progress' }],
  })
  await sleep(150)
  assert.equal(await page.evaluate(`Boolean(document.querySelector('#plan-dock .plan-panel'))`), true)
  await recv(stateFrame(false))
  await sleep(150)
  assert.equal((await chip()).visible, false, 'off mid-turn clears the chip at once')
  assert.equal(await page.evaluate(`Boolean(document.querySelector('#plan-dock .plan-panel'))`), true, 'the running turn keeps its checklist')
  await capture('mid-turn-off')
  await finishPrompt(page, 'session-preview0001', 'Done with the long task.')
  // The finished turn's checklist stays pinned (existing behavior). Mark it,
  // then start an unarmed follow-up: no new plan panel may replace it.
  await page.evaluate(`document.querySelector('#plan-dock .plan-panel').dataset.m1Marker = 'kept'`)
  await sendPrompt(page, 'A quick follow-up question')
  assert.equal(await page.evaluate(`document.querySelectorAll('.activity-turn:last-of-type .marathon-turn-badge').length`), 0, 'the follow-up turn is unarmed')
  assert.equal(await page.evaluate(`document.querySelector('#plan-dock .plan-panel')?.dataset.m1Marker`), 'kept', 'the unarmed turn creates no plan panel of its own')
  await finishPrompt(page, 'session-preview0001', '42')

  // 5b. A normal (non-marathon) turn stays unmounted on malformed/empty plan
  // frames and lazily mounts the sticky checklist when a valid plan arrives.
  await sendPrompt(page, 'Complete a complex non-marathon multi-step task')
  assert.equal((await chip()).visible, false)
  assert.equal(await page.evaluate(`document.querySelectorAll('.activity-turn:last-of-type .marathon-turn-badge').length`), 0)
  await recv({ v: 1, type: 'chat.activity', kind: 'plan', revision: 1, items: 'not-an-array' })
  await recv({ v: 1, type: 'chat.activity', kind: 'plan', revision: 1, items: [] })
  await sleep(100)
  assert.equal(await page.evaluate(`document.querySelector('#plan-dock .plan-panel')?.dataset.m1Marker`), 'kept', 'malformed or empty plan frames never mount')
  await recv({
    v: 1,
    type: 'chat.activity',
    kind: 'plan',
    revision: 1,
    items: [
      { content: 'Gather page details', status: 'completed' },
      { content: 'Fill and verify multi-step form', status: 'in_progress' },
      { content: 'Check final state', status: 'pending' },
    ],
  })
  await sleep(150)
  const normalPlan = await page.evaluate(`(() => {
    const root = document.querySelector('#plan-dock .plan-panel');
    return {
      present: Boolean(root),
      marker: root?.dataset.m1Marker ?? null,
      visible: !document.getElementById('plan-dock').hidden,
      count: root?.querySelector('.plan-panel-count')?.textContent,
      current: root?.querySelector('.plan-panel-current')?.textContent,
      statuses: [...(root?.querySelectorAll('.plan-panel-item') ?? [])].map(row => row.dataset.status),
    };
  })()`)
  assert.deepEqual(normalPlan, {
    present: true,
    marker: null,
    visible: true,
    count: '1/3',
    current: 'Fill and verify multi-step form',
    statuses: ['completed', 'in_progress', 'pending'],
  })
  await capture('normal-plan')
  await finishPrompt(page, 'session-preview0001', 'DONE — all three steps verified.')

  // 6. chat.hello resyncs the chip after a reconnect.
  await recv({ ...HELLO_FRAMES.find(frame => frame.type === 'chat.hello'), marathon: stateFrame(true, { origin: 'remote' }) })
  await sleep(150)
  assert.equal((await chip()).visible, true)

  // 7. The chip fits the narrowest panel.
  await page.send('Emulation.setDeviceMetricsOverride', { width: 280, height: 940, deviceScaleFactor: 2, mobile: false })
  await sleep(250)
  const narrow = await page.evaluate(`(() => {
    const mode = document.getElementById('marathon-mode');
    const rect = mode.getBoundingClientRect();
    return { left: rect.left, right: rect.right, viewport: innerWidth, overflow: mode.scrollWidth > mode.clientWidth + 1 };
  })()`)
  assert.ok(narrow.left >= 0 && narrow.right <= narrow.viewport)
  assert.equal(narrow.overflow, false)
  await capture('narrow')
}

async function playComposerScenario(page, capture) {
  const { recv, batch } = makePage(page)
  await batch(HELLO_FRAMES)
  await sleep(300)

  await page.evaluate(`document.getElementById('composer-model').click()`)
  await sleep(240)
  assert.equal(await page.evaluate(`document.activeElement.id`), 'model-search')

  const menuGeometry = await page.evaluate(`(() => {
    const shell = document.querySelector('.composer-shell');
    const menu = document.getElementById('model-menu');
    const aura = document.getElementById('composer-aura');
    const field = document.querySelector('.composer-field');
    const closeBtn = document.getElementById('model-menu-close');
    const shellRect = shell.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const closeRect = closeBtn.getBoundingClientRect();
    const closeStyle = getComputedStyle(closeBtn);
    const rows = [...document.querySelectorAll('.model-menu-row:not(.recent)')];
    return {
      recentIds: [...document.querySelectorAll('.model-menu-row.recent')].map(row => row.dataset.modelId),
      sections: [...document.querySelectorAll('.model-menu-section')].map(el => el.textContent),
      insideShell: shell.contains(menu),
      widthDelta: Math.abs(menuRect.width - shellRect.width),
      menuZ: Number(getComputedStyle(menu).zIndex),
      auraZ: Number(getComputedStyle(aura).zIndex),
      fieldZ: Number(getComputedStyle(field).zIndex),
      closeRound: Math.abs(closeRect.width - closeRect.height) <= 1 && parseFloat(closeStyle.borderRadius) >= 12,
      rowCount: rows.length,
      rowIds: rows.map(row => row.dataset.modelId),
      unavailableCount: document.querySelectorAll('.model-menu-item.unavailable, .model-menu-row.unavailable').length,
      hoverWraps: document.querySelectorAll('.model-menu-efforts-wrap').length,
      firstItemCopy: [...document.querySelectorAll('.model-menu-row:not(.recent) .model-menu-item > span:first-child > *')].map(el => el.textContent),
      allProviderSubtitles: [...document.querySelectorAll('.model-menu-row:not(.recent) .model-menu-item small')].map(el => el.textContent),
    };
  })()`)
  assert.equal(menuGeometry.insideShell, true, 'model menu lives inside .composer-shell so it rises from behind the glowing box')
  assert.ok(menuGeometry.widthDelta <= 1, `model menu must match .composer-shell width (delta=${menuGeometry.widthDelta})`)
  assert.ok(menuGeometry.menuZ < menuGeometry.auraZ && menuGeometry.auraZ < menuGeometry.fieldZ, `stacking order must place menu (${menuGeometry.menuZ}) behind aura (${menuGeometry.auraZ}) and field (${menuGeometry.fieldZ})`)
  assert.equal(menuGeometry.closeRound, true, 'top-right close button must be round')
  assert.deepEqual(menuGeometry.sections, ['Recent', 'All models'], 'recently used models get their own group above the full list')
  assert.deepEqual(menuGeometry.recentIds, ['deepseek/deepseek-v4.1-flash-1017'], 'the applied model seeds the recent group')
  assert.equal(menuGeometry.rowCount, 4, 'only usable models should appear (text-only excluded)')
  assert.equal(menuGeometry.rowIds.includes('acme/text-only'), false, 'text-only model must not be rendered or grayed out')
  assert.equal(menuGeometry.unavailableCount, 0)
  assert.equal(menuGeometry.hoverWraps, 0, 'hover effort trays must be removed')
  assert.deepEqual(menuGeometry.firstItemCopy.slice(0, 2), ['DS V4.1 1017', 'OpenRouter'])
  assert.equal(menuGeometry.allProviderSubtitles.every(label => label === 'OpenRouter'), true, 'subtitles must show provider name, not raw model id')
  assert.equal(
    await page.evaluate(`document.querySelector('#model-effort-slider [data-effort="medium"]')?.dataset.effort`),
    'medium',
    'DeepSeek 1017 must offer its live-verified Medium effort even when OpenRouter omits it from catalog metadata',
  )
  assert.equal(
    await page.evaluate(`document.querySelector('#model-effort-slider button.active')?.dataset.effort`),
    'medium',
    'a configured Medium policy must stay selected for DeepSeek 1017',
  )
  await page.evaluate(`document.getElementById('model-effort-toggle').click()`)
  await sleep(240)
  await capture('model-deepseek-medium')

  // Round X closes the model menu and returns focus to the composer.
  await page.evaluate(`document.getElementById('model-menu-close').click()`)
  await sleep(220)
  assert.equal(await page.evaluate(`document.getElementById('model-menu').classList.contains('hidden')`), true)
  assert.equal(await page.evaluate(`document.activeElement.id`), 'input')

  // Reopen, search for Claude, verify no text-only match, select Claude.
  await page.evaluate(`document.getElementById('composer-model').click()`)
  await sleep(220)
  await page.evaluate(`(() => {
    const search = document.getElementById('model-search');
    search.value = 'text-only';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  assert.equal(await page.evaluate(`document.querySelectorAll('.model-menu-item').length`), 0)
  assert.equal(await page.evaluate(`document.querySelector('.model-menu-empty').textContent`), 'No models match your search')
  await page.evaluate(`(() => {
    const search = document.getElementById('model-search');
    search.value = 'claude';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  assert.equal(await page.evaluate(`document.querySelectorAll('.model-menu-item').length`), 1)
  assert.deepEqual(
    await page.evaluate(`[...document.querySelectorAll('.model-menu-item > span:first-child > *')].map(el => el.textContent)`),
    ['Claude Sonnet 4.5', 'OpenRouter'],
  )
  await capture('model-search')
  await page.evaluate(`(() => {
    const search = document.getElementById('model-search');
    search.value = 'not-a-model';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  assert.equal(await page.evaluate(`document.querySelector('.model-menu-empty').textContent`), 'No models match your search')
  await page.evaluate(`(() => {
    const search = document.getElementById('model-search');
    search.value = 'claude';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`)
  assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'llm.configure').at(-1).model`), 'anthropic/claude-sonnet-4.5')
  await recv({ v: 1, type: 'llm.configured', ok: true, llm: { provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: { id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5', reasoning: true, reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'], reasoningMandatory: false }, reasoningEffort: 'medium' }, credentials: { configured: true, source: 'stored' }, dsh: { state: 'ready' } })

  // Thinking effort side-dropdown expands full-width below to show a yellow-selected pill slider.
  await page.evaluate(`document.getElementById('composer-model').click()`)
  await sleep(220)
  assert.deepEqual(
    await page.evaluate(`[...document.querySelectorAll('.model-menu-row.recent')].map(row => row.dataset.modelId)`),
    ['anthropic/claude-sonnet-4.5', 'deepseek/deepseek-v4.1-flash-1017'],
    'the newly applied model moves to the top of Recent, ahead of the previous one',
  )
  await capture('model-recent')
  const initialEffortUi = await page.evaluate(`(() => ({
    expanded: document.getElementById('model-effort-toggle').getAttribute('aria-expanded'),
    value: document.getElementById('model-effort-value').textContent,
    panelOpacity: parseFloat(getComputedStyle(document.getElementById('model-effort-panel')).opacity),
    labels: [...document.querySelectorAll('#model-effort-slider > button')].map(btn => btn.textContent),
    activeEffort: document.querySelector('#model-effort-slider > button.active')?.dataset.effort,
  }))()`)
  assert.equal(initialEffortUi.expanded, 'false', 'Thinking slider starts collapsed')
  assert.equal(initialEffortUi.value, 'Medium')
  assert.equal(initialEffortUi.panelOpacity, 0)
  assert.deepEqual(initialEffortUi.labels, ['Auto', 'Off', 'Low', 'Med', 'High', 'Max'])
  assert.equal(initialEffortUi.activeEffort, 'medium')

  await page.evaluate(`document.getElementById('model-effort-toggle').click()`)
  await sleep(240)
  const expandedEffortUi = await page.evaluate(`(() => {
    const menuRect = document.getElementById('model-menu').getBoundingClientRect();
    const slider = document.getElementById('model-effort-slider');
    const sliderRect = slider.getBoundingClientRect();
    const activeBtn = slider.querySelector('button.active');
    const activeStyle = getComputedStyle(activeBtn);
    return {
      expanded: document.getElementById('model-effort-toggle').getAttribute('aria-expanded'),
      panelOpacity: parseFloat(getComputedStyle(document.getElementById('model-effort-panel')).opacity),
      fullWidthSlider: sliderRect.width >= menuRect.width - 30,
      activeBackground: activeStyle.backgroundColor,
      activeColor: activeStyle.color,
    };
  })()`)
  assert.equal(expandedEffortUi.expanded, 'true')
  assert.ok(expandedEffortUi.panelOpacity > 0.9)
  assert.equal(expandedEffortUi.fullWidthSlider, true, 'Thinking slider must span full width inside the selector')
  assert.equal(expandedEffortUi.activeBackground, 'rgb(255, 195, 0)', 'selected Thinking item must be yellow')
  assert.equal(expandedEffortUi.activeColor, 'rgb(18, 18, 18)')
  await capture('model-thinking-expanded')

  await page.evaluate(`document.querySelector('#model-effort-slider button[data-effort="max"]').click()`)
  const maxCfg = await page.evaluate(`window.__frames.filter(frame => frame.type === 'llm.configure').at(-1)`)
  assert.equal(maxCfg.model, 'anthropic/claude-sonnet-4.5')
  assert.equal(maxCfg.reasoningEffort, 'max')
  await recv({ v: 1, type: 'llm.configured', ok: true, llm: { provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: { id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5', reasoning: true, reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'], reasoningMandatory: false }, reasoningEffort: 'max' }, credentials: { configured: true, source: 'stored' }, dsh: { state: 'ready' } })
  assert.equal(await page.evaluate(`document.getElementById('composer-model-effort').textContent`), '· max')
  assert.equal(await page.evaluate(`document.querySelector('#model-effort-slider button.active')?.dataset.effort`), 'max')

  await page.evaluate(`document.querySelector('#model-effort-slider button[data-effort="auto"]').click()`)
  const autoCfg = await page.evaluate(`window.__frames.filter(frame => frame.type === 'llm.configure').at(-1)`)
  assert.equal(autoCfg.model, 'anthropic/claude-sonnet-4.5')
  assert.equal(autoCfg.reasoningEffort, 'auto')
  await recv({ v: 1, type: 'llm.configured', ok: true, llm: { provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: { id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5', reasoning: true, reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'], reasoningMandatory: false }, reasoningEffort: 'auto' }, credentials: { configured: true, source: 'stored' }, dsh: { state: 'ready' } })
  await sleep(220)
  assert.equal(await page.evaluate(`document.getElementById('composer-model-effort').textContent`), '· auto')
  assert.equal(await page.evaluate(`document.querySelector('#model-effort-slider button.active')?.dataset.effort`), 'auto')
  assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('#model-effort-slider button[data-effort="auto"]')).backgroundColor`), 'rgb(255, 195, 0)')

  await page.evaluate(`document.getElementById('model-menu-close').click()`)
  await sleep(220)
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })

  // No listening pill inside the textarea; instead a living yellow aura radiates around
  // the dark obsidian composer on new chats and reacts heavily during dictation.
  assert.equal(await page.evaluate(`document.getElementById('dictation-indicator')`), null)
  const idleAura = await page.evaluate(`(() => {
    const field = document.querySelector('.composer-field');
    const aura = document.getElementById('composer-aura');
    const rim = document.querySelector('.composer-aura-rim');
    const fieldStyle = getComputedStyle(field);
    const auraStyle = getComputedStyle(aura);
    const rimStyle = getComputedStyle(rim);
    return {
      borderTopColor: fieldStyle.borderTopColor,
      auraOpacity: auraStyle.opacity,
      rimAnimName: rimStyle.animationName,
      rimPlayState: rimStyle.animationPlayState,
    };
  })()`)
  assert.notEqual(idleAura.borderTopColor, 'rgb(255, 195, 0)', 'chatbox must not have a solid yellow border')
  assert.equal(idleAura.auraOpacity, '1', 'new-chat aura should be visible while idle')
  assert.equal(idleAura.rimAnimName, 'composer-aura-spin')
  assert.equal(idleAura.rimPlayState, 'running')

  // Fluid hover & typing reactivity on new-chat aura before dictation starts.
  const shellBox = await page.evaluate(`(() => {
    const r = document.querySelector('.composer-shell').getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  })()`)
  await page.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: shellBox.left + shellBox.width * 0.82,
    y: shellBox.top + shellBox.height * 0.3,
  })
  await sleep(220)
  const hoverState = await page.evaluate(`(() => {
    const c = document.getElementById('composer');
    return {
      active: c.classList.contains('fluid-active'),
      energy: parseFloat(c.style.getPropertyValue('--fluid-energy') || '0'),
      x: parseFloat(c.style.getPropertyValue('--fluid-x') || '50'),
    };
  })()`)
  assert.equal(hoverState.active, true)
  assert.ok(hoverState.energy > 0.2, `cursor hover should energize fluid aura (> 0.2), got ${hoverState.energy}`)
  assert.ok(hoverState.x > 58, `cursor hover on right edge shifts fluid-x right (> 58), got ${hoverState.x}`)
  await sleep(2_500) // let any residual model-configured toast fade before the screenshot
  await capture('fluid-hover')

  await page.evaluate(`(() => {
    const input = document.getElementById('input');
    input.focus();
    input.value = 'Hi';
    input.setSelectionRange(2, 2);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await sleep(340)
  const leftTypingX = await page.evaluate(`parseFloat(document.getElementById('composer').style.getPropertyValue('--fluid-x') || '50')`)

  await page.evaluate(`(() => {
    const input = document.getElementById('input');
    input.value = 'Testing fluid typing glow across box';
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await sleep(100)
  const typingEnergy = await page.evaluate(`parseFloat(document.getElementById('composer').style.getPropertyValue('--fluid-type') || '0')`)
  await sleep(240)
  const rightTypingX = await page.evaluate(`parseFloat(document.getElementById('composer').style.getPropertyValue('--fluid-x') || '50')`)
  assert.ok(typingEnergy > 0.25, `typing should boost fluid-type (> 0.25), got ${typingEnergy}`)
  assert.ok(leftTypingX < 30, `short left text should focus left (< 30), got ${leftTypingX}`)
  assert.ok(rightTypingX > leftTypingX + 35, `caret glow should glide right as characters are typed (${leftTypingX} -> ${rightTypingX})`)
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 })
  await page.evaluate(`(() => {
    const input = document.getElementById('input');
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await sleep(300)

  await page.evaluate(`document.getElementById('mic').click()`)
  await sleep(220)
  const dictatingStart = await page.evaluate(`(() => {
    const composer = document.getElementById('composer');
    const mic = document.getElementById('mic');
    const input = document.getElementById('input');
    return {
      dictating: composer.classList.contains('dictating'),
      recording: mic.classList.contains('recording'),
      pressed: mic.getAttribute('aria-pressed'),
      micColor: getComputedStyle(mic).color,
      paddingRight: getComputedStyle(input).paddingRight,
      angle: parseFloat(composer.style.getPropertyValue('--speech-angle') || '0'),
    };
  })()`)
  assert.equal(dictatingStart.dictating, true)
  assert.equal(dictatingStart.recording, true)
  assert.equal(dictatingStart.pressed, 'true')
  assert.equal(dictatingStart.micColor, 'rgb(255, 195, 0)')
  assert.equal(dictatingStart.paddingRight, '4px', 'input keeps full width without listening pill')
  await sleep(250)
  const dictatingAngleLater = await page.evaluate(`parseFloat(document.getElementById('composer').style.getPropertyValue('--speech-angle') || '0')`)
  assert.notEqual(dictatingAngleLater, dictatingStart.angle, 'speech-angle should advance while dictating')
  await sleep(2_500) // let the model-configured toast fade before the screenshot
  await capture('dictation')

  // Narrowest supported panel: aura and composer must not cause horizontal overflow
  // and input keeps its full width.
  await page.send('Emulation.setDeviceMetricsOverride', { width: 280, height: 940, deviceScaleFactor: 2, mobile: false })
  await sleep(250)
  const narrowDictation = await page.evaluate(`(() => {
    const app = document.querySelector('.app');
    const input = document.getElementById('input');
    return {
      scrollWidth: app.scrollWidth,
      inputContentWidth: input.clientWidth - parseFloat(getComputedStyle(input).paddingRight),
    };
  })()`)
  assert.ok(narrowDictation.scrollWidth <= 280, `narrow dictation overflowed: ${narrowDictation.scrollWidth}`)
  assert.ok(narrowDictation.inputContentWidth > 180, `narrow dictation textarea should keep full width: ${narrowDictation.inputContentWidth}`)
  await capture('dictation-narrow')
  await page.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 940, deviceScaleFactor: 2, mobile: false })
  await sleep(250)

  await page.evaluate(`document.getElementById('mic').click()`)
  await sleep(50)
  assert.equal(await page.evaluate(`document.getElementById('composer').classList.contains('dictating')`), false)

  await page.evaluate(`(() => {
    const input = document.getElementById('input');
    input.value = 'Hello world';
    input.setSelectionRange(5, 5);
    document.getElementById('mic').click();
  })()`)
  assert.equal(await page.evaluate(`document.getElementById('mic').classList.contains('recording')`), true)
  assert.equal(await page.evaluate(`document.getElementById('mic').getAttribute('aria-pressed')`), 'true')
  await sleep(200)
  assert.equal(await page.evaluate(`getComputedStyle(document.getElementById('mic')).color`), 'rgb(255, 195, 0)')
  await page.evaluate(`window.__mockSpeechEvent('speechstart')`)
  await page.evaluate(`window.__mockSpeechResults([['team', false]])`)
  assert.equal(await page.evaluate(`document.getElementById('input').value`), 'Hello team world')
  await page.evaluate(`window.__mockSpeechResults([['team', true], [' mates', false]])`)
  assert.equal(await page.evaluate(`document.getElementById('input').value`), 'Hello team mates world')
  await sleep(120)
  const speakingState = await page.evaluate(`(() => {
    const composer = document.getElementById('composer');
    const surge = document.querySelector('.composer-aura-surge');
    return {
      speaking: composer.classList.contains('speaking'),
      level: parseFloat(composer.style.getPropertyValue('--speech-level') || '0'),
      peak: parseFloat(composer.style.getPropertyValue('--speech-peak') || '0'),
      surgeOpacity: parseFloat(getComputedStyle(surge).opacity || '0'),
    };
  })()`)
  assert.equal(speakingState.speaking, true)
  assert.ok(speakingState.level > 0.35, `speech level should surge (> 0.35), got ${speakingState.level}`)
  assert.ok(speakingState.peak > 0.45, `speech peak should surge (> 0.45), got ${speakingState.peak}`)
  assert.ok(speakingState.surgeOpacity > 0.35, `surge layer should illuminate (> 0.35), got ${speakingState.surgeOpacity}`)
  await capture('speaking')

  await pasteImage(page, 'screenshot.png')
  assert.equal(await page.evaluate(`document.querySelector('.image-chip').textContent.includes('screenshot.png')`), true)
  assert.equal(await page.evaluate(`document.querySelector('.image-chip img').src.startsWith('data:image/png;base64,')`), true)
  await sleep(2_700)
  await capture('composer')
  await page.evaluate(`document.getElementById('mic').click()`)
  assert.equal(await page.evaluate(`document.getElementById('mic').classList.contains('recording')`), false)
  assert.equal(await page.evaluate(`document.getElementById('mic').getAttribute('aria-pressed')`), 'false')
  assert.equal(await page.evaluate(`document.getElementById('composer').classList.contains('dictating')`), false)
  assert.equal(await page.evaluate(`document.getElementById('composer').classList.contains('speaking')`), false)
  assert.equal(await page.evaluate(`document.getElementById('composer').style.getPropertyValue('--speech-level')`), '')
  await sleep(250)
  assert.equal(await page.evaluate(`getComputedStyle(document.getElementById('input')).paddingRight`), '4px')
  await page.evaluate(`document.getElementById('composer').requestSubmit()`)
  await sleep(550)
  const sent = await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').at(-1)`)
  assert.equal(sent.text, 'Hello team mates world')
  assert.equal(sent.images.length, 1)
  assert.equal(sent.images[0].name, 'screenshot.png')

  // Open chat while idle and unselected: aura is off; selecting/typing or dictating lights it up.
  assert.equal(await page.evaluate(`document.querySelector('.app').classList.contains('chat-open')`), true)
  await page.evaluate(`document.getElementById('input').blur()`)
  await sleep(520)
  assert.equal(await page.evaluate(`getComputedStyle(document.getElementById('composer-aura')).opacity`), '0', 'idle open chat keeps aura calm when unselected')

  await page.evaluate(`(() => {
    const input = document.getElementById('input');
    input.focus();
    input.value = 'Hi';
    input.setSelectionRange(2, 2);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await sleep(340)
  const focusedOpenX1 = await page.evaluate(`(() => ({
    opacity: getComputedStyle(document.getElementById('composer-aura')).opacity,
    x: parseFloat(document.getElementById('composer').style.getPropertyValue('--fluid-x') || '50'),
  }))()`)
  assert.equal(focusedOpenX1.opacity, '1', 'focusing chatbox during an open chat turns the glow on')

  await page.evaluate(`(() => {
    const input = document.getElementById('input');
    input.value = 'Moving caret across the active chatbox';
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await sleep(340)
  const focusedOpenX2 = await page.evaluate(`parseFloat(document.getElementById('composer').style.getPropertyValue('--fluid-x') || '50')`)
  assert.ok(focusedOpenX2 > focusedOpenX1.x + 30, `typing in active chat shifts glow right (${focusedOpenX1.x} -> ${focusedOpenX2})`)

  await page.evaluate(`(() => {
    const input = document.getElementById('input');
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.blur();
  })()`)
  await sleep(520)
  assert.equal(await page.evaluate(`getComputedStyle(document.getElementById('composer-aura')).opacity`), '0', 'blurring chatbox turns glow off again')

  await page.evaluate(`document.getElementById('mic').click()`)
  await sleep(250)
  assert.equal(await page.evaluate(`getComputedStyle(document.getElementById('composer-aura')).opacity`), '1', 'dictating in open chat lights aura up')
  await page.evaluate(`document.getElementById('mic').click()`)
  await sleep(100)
}

/** Slash-command composer: trigger rules, filtering, keyboard selection, execution. */
async function playSlashScenario(page, capture) {
  const { recv, batch } = makePage(page)
  await batch(HELLO_FRAMES)
  await sleep(300)

  const type = async value => {
    await page.evaluate(`(() => {
      const input = document.getElementById('input');
      input.value = ${JSON.stringify(value)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await sleep(140)
  }
  const press = async (target, key) => {
    const source = target === 'document' ? 'document' : `document.querySelector(${JSON.stringify(target)})`
    await page.evaluate(`${source}.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ key, bubbles: true, cancelable: true })}))`)
    await sleep(140)
  }
  const menuState = async () => page.evaluate(`(() => {
    const menu = document.getElementById('slash-menu');
    const list = document.getElementById('slash-menu-list');
    const input = document.getElementById('input');
    return {
      visible: !menu.classList.contains('hidden'),
      expanded: input.getAttribute('aria-expanded'),
      controls: input.getAttribute('aria-controls'),
      activeDescendant: input.getAttribute('aria-activedescendant'),
      hint: menu.querySelector('.slash-menu-hint').textContent,
      menuRole: menu.getAttribute('role'),
      listRole: list.getAttribute('role'),
      listLabel: list.getAttribute('aria-label'),
      items: [...menu.querySelectorAll('.slash-command')].map(item => ({
        id: item.dataset.command,
        name: item.querySelector('.slash-command-name').textContent,
        description: item.querySelector('.slash-command-description').textContent,
        selected: item.getAttribute('aria-selected') === 'true',
        role: item.getAttribute('role'),
      })),
    };
  })()`)
  const frameCount = async type => page.evaluate(`window.__frames.filter(frame => frame.type === ${JSON.stringify(type)}).length`)
  const inputValue = async () => page.evaluate(`document.getElementById('input').value`)
  const modelMenuHidden = async () => page.evaluate(`document.getElementById('model-menu').classList.contains('hidden')`)
  const focusComposer = async () => {
    await page.evaluate(`document.getElementById('input').focus()`)
    await sleep(60)
  }
  /** Dispatch a real CDP key press so preventDefault/default actions are exercised. */
  const trustedKey = async (key, options = {}) => {
    const spec = {
      Enter: { code: 'Enter', vk: 13, text: '\r' },
      Tab: { code: 'Tab', vk: 9 },
      Escape: { code: 'Escape', vk: 27 },
      ArrowUp: { code: 'ArrowUp', vk: 38 },
      ArrowDown: { code: 'ArrowDown', vk: 40 },
    }[key] ?? { code: key, vk: 0 }
    const modifiers = options.modifiers ?? 0
    const base = { key, code: spec.code, windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk, modifiers }
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}) })
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    await sleep(160)
  }
  const trustedClickAt = async (x, y) => {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(180)
  }
  const trustedClick = async selector => {
    const point = await page.evaluate(`(() => {
      const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`)
    await trustedClickAt(point.x, point.y)
  }
  /** Read the real accessibility tree (not DOM attributes) for the composer. */
  const axState = async () => {
    const { root } = await page.send('DOM.getDocument', { depth: 1 })
    const { nodeId } = await page.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#input' })
    const { nodes } = await page.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false })
    const node = nodes[0]
    const property = name => node?.properties?.find(item => item.name === name)?.value?.value
    return { role: node?.role?.value, expanded: property('expanded'), activeDescendant: property('activedescendant') }
  }
  await page.send('Accessibility.enable')
  const sendCount = await frameCount('chat.send')
  const newCount = await frameCount('chat.new')

  // Dormant until the draft is a single leading slash token.
  assert.equal((await menuState()).visible, false)
  assert.equal((await menuState()).expanded, 'false')
  await type('hello')
  assert.equal((await menuState()).visible, false)

  // A bare slash lists all commands, first selected, with ARIA wiring.
  await type('/')
  const open = await menuState()
  assert.equal(open.visible, true)
  assert.equal(open.expanded, 'true')
  assert.equal(open.activeDescendant, 'slash-command-new')
  assert.deepEqual(open.items.map(item => item.name), ['/new', '/model', '/marathon', '/pin'])
  assert.deepEqual(open.items.map(item => item.description), [
    'Start a new chat',
    'Choose the model for your next turn',
    'Plan every turn with a live checklist',
    'Pin a rule for this chat (e.g. /pin do not submit)',
  ])
  assert.deepEqual(open.items.map(item => item.selected), [true, false, false, false])
  assert.deepEqual(open.items.map(item => item.role), ['option', 'option', 'option', 'option'])
  assert.match(open.hint, /↑↓ navigate · Enter run · Esc dismiss/)
  assert.equal(open.controls, 'slash-menu-list')
  assert.equal(open.listRole, 'listbox')
  assert.equal(open.listLabel, 'Slash commands')
  assert.equal(open.menuRole, null, 'only the list itself carries the listbox role')
  const openAx = await axState()
  assert.equal(openAx.role, 'combobox')
  assert.equal(openAx.expanded, true, 'the accessibility tree must expose expanded=true')
  await capture('commands')

  // Narrowest supported panel: the palette stays inside the panel and the
  // hint line never clips.
  await page.send('Emulation.setDeviceMetricsOverride', { width: 280, height: 940, deviceScaleFactor: 2, mobile: false })
  await sleep(250)
  const narrow = await page.evaluate(`(() => {
    const menu = document.getElementById('slash-menu');
    const hint = menu.querySelector('.slash-menu-hint');
    const rect = menu.getBoundingClientRect();
    return {
      insidePanel: rect.left >= 0 && rect.right <= innerWidth,
      menuOverflow: menu.scrollWidth > menu.clientWidth + 1,
      hintOverflow: hint.scrollWidth > hint.clientWidth + 1,
    };
  })()`)
  assert.deepEqual(narrow, { insidePanel: true, menuOverflow: false, hintOverflow: false })
  await capture('commands-narrow')
  await page.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 940, deviceScaleFactor: 2, mobile: false })
  await sleep(250)

  // Arrow keys move and wrap the active option without rewriting the draft.
  await press('#input', 'ArrowDown')
  assert.deepEqual((await menuState()).items.map(item => item.selected), [false, true, false, false])
  assert.equal((await menuState()).activeDescendant, 'slash-command-model')
  assert.equal(await inputValue(), '/')
  await press('#input', 'ArrowUp')
  assert.deepEqual((await menuState()).items.map(item => item.selected), [true, false, false, false])
  await press('#input', 'ArrowUp')
  assert.deepEqual((await menuState()).items.map(item => item.selected), [false, false, false, true])
  assert.equal((await menuState()).activeDescendant, 'slash-command-pin')

  // Filtering narrows the list and resets the selection.
  await type('/m')
  assert.deepEqual((await menuState()).items.map(item => item.name), ['/model', '/marathon'])
  assert.deepEqual((await menuState()).items.map(item => item.selected), [true, false])
  await type('/ma')
  assert.deepEqual((await menuState()).items.map(item => item.name), ['/marathon'])
  // The legacy /plan alias is never listed, even as a prefix.
  await type('/plan')
  assert.equal((await menuState()).visible, false)
  // But an exact /plan send still runs the marathon command (one release).
  const sendsBeforeAlias = await frameCount('chat.send')
  await focusComposer()
  await trustedKey('Enter')
  const aliasSets = await page.evaluate(`window.__frames.filter(frame => frame.type === 'marathon.set')`)
  assert.equal(aliasSets.at(-1)?.enabled, true, 'exact /plan toggles marathon on')
  assert.equal(await frameCount('chat.send'), sendsBeforeAlias, 'the alias is a command, never a prompt')
  assert.equal(await inputValue(), '')

  // Escape dismisses the palette without rewriting the draft.
  await type('/m')
  await press('#input', 'Escape')
  const dismissed = await menuState()
  assert.equal(dismissed.visible, false)
  assert.equal(dismissed.expanded, 'false')
  assert.equal(dismissed.activeDescendant, null, 'closing must drop aria-activedescendant')
  assert.equal((await axState()).expanded, false)
  assert.equal(await inputValue(), '/m')

  // Prose that merely starts with a slash is never treated as a command.
  for (const draft of ['please /new', '/usr/local/bin', '/new chat', '/new ']) {
    await type(draft)
    assert.equal((await menuState()).visible, false, draft)
  }

  // Trusted Enter (real CDP key, not a synthetic event) runs /new exactly once
  // and preventDefault keeps the stray newline out of the cleared composer.
  await type('/ne')
  assert.deepEqual((await menuState()).items.map(item => item.name), ['/new'])
  await focusComposer()
  await trustedKey('Enter')
  assert.equal(await frameCount('chat.new'), newCount + 1)
  assert.equal(await frameCount('chat.send'), sendCount)
  assert.equal((await menuState()).visible, false)
  assert.equal(await inputValue(), '', 'preventDefault must stop the Enter newline')
  assert.equal(await page.evaluate(`document.activeElement.id`), 'input')

  // Trusted arrows move the highlight and keep focus in the textarea.
  await type('/')
  await focusComposer()
  await trustedKey('ArrowDown')
  assert.deepEqual((await menuState()).items.map(item => item.selected), [false, true, false, false])
  assert.equal(await page.evaluate(`document.activeElement.id`), 'input')
  await trustedKey('ArrowUp')
  assert.deepEqual((await menuState()).items.map(item => item.selected), [true, false, false, false])

  // Trusted Escape closes the palette and drops activedescendant wiring.
  await trustedKey('Escape')
  assert.equal((await menuState()).visible, false)
  assert.equal(await page.evaluate(`document.getElementById('input').getAttribute('aria-activedescendant')`), null)
  assert.equal((await axState()).expanded, false)

  // Trusted Shift+Enter inserts a newline instead of running the highlight.
  await type('/n')
  await focusComposer()
  await trustedKey('Enter', { modifiers: 8 })
  assert.equal((await menuState()).visible, false)
  assert.equal(await page.evaluate(`document.getElementById('input').value.includes('\\n')`), true)
  assert.equal(await frameCount('chat.new'), newCount + 1)
  await type('')

  // A trusted outside click dismisses the palette and keeps the draft.
  await type('/model')
  await focusComposer()
  const outside = await page.evaluate(`(() => {
    const rect = document.getElementById('activity').getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + Math.min(160, rect.height / 2) };
  })()`)
  await trustedClickAt(outside.x, outside.y)
  assert.equal((await menuState()).visible, false)
  assert.equal(await inputValue(), '/model')

  // A trusted row click runs the command, keeps focus in the textarea, and
  // does not let the click bubble close the picker the command just opened.
  await type('/m')
  await focusComposer()
  await trustedClick('.slash-command[data-command="model"]')
  assert.equal(await modelMenuHidden(), false, 'row click must open the model picker')
  // A missed click (blur closes the palette before mouseup) would leave the
  // picker closed; the command then hands focus to its search field.
  assert.equal(await page.evaluate(`document.activeElement.id`), 'model-search')
  assert.equal(await inputValue(), '')
  assert.equal((await menuState()).visible, false)
  await trustedKey('Escape')
  assert.equal(await modelMenuHidden(), true)
  assert.equal(await page.evaluate(`document.activeElement.id`), 'input', 'Escape must return focus to the composer')

  // Tab runs the highlighted command too; /model opens the real model picker.
  await type('/m')
  await focusComposer()
  await trustedKey('Tab')
  assert.equal(await modelMenuHidden(), false)
  assert.equal(await page.evaluate(`document.activeElement.id`), 'model-search')
  assert.equal((await menuState()).visible, false)
  assert.equal(await frameCount('chat.send'), sendCount)
  await press('document', 'Escape')
  assert.equal(await modelMenuHidden(), true)
  assert.equal(await page.evaluate(`document.activeElement.id`), 'input', 'Escape must return focus to the composer')

  // The Send button runs an exact token, never sends it as text.
  await type('/model')
  await page.evaluate(`document.getElementById('send').click()`)
  await sleep(220)
  assert.equal(await modelMenuHidden(), false)
  assert.equal(await inputValue(), '')
  assert.equal(await frameCount('chat.send'), sendCount)
  await press('document', 'Escape')
  assert.equal(await modelMenuHidden(), true)
  assert.equal(await page.evaluate(`document.activeElement.id`), 'input', 'Escape must return focus to the composer')

  // A path-like draft remains ordinary text: a trusted Enter sends it
  // verbatim and leaves no stray newline behind.
  await type('/usr/local/bin')
  await focusComposer()
  await trustedKey('Enter')
  await sleep(250)
  const sent = await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').at(-1)`)
  assert.equal(sent.text, '/usr/local/bin')
  assert.equal(await frameCount('chat.send'), sendCount + 1)
  assert.equal(await inputValue(), '')
  await recv({ v: 1, type: 'chat.done', sessionId: 'session-preview0001', text: '', timings: { totalMs: 1 } })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await sleep(200)

  // While a turn is running, /model refuses with a visible wait message and
  // never opens the picker or sends the text.
  await sendPrompt(page, 'Stay busy while I try to switch models.')
  const busySendCount = await frameCount('chat.send')
  await type('/model')
  await focusComposer()
  await trustedKey('Enter')
  assert.equal(await modelMenuHidden(), true)
  assert.equal(await page.evaluate(`document.getElementById('toast').classList.contains('hidden')`), false)
  assert.match(await page.evaluate(`document.getElementById('toast').textContent`), /Wait for the current operation to finish/)
  assert.equal(await frameCount('chat.send'), busySendCount)
  await recv({ v: 1, type: 'chat.done', sessionId: 'session-preview0001', text: '', timings: { totalMs: 1 } })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await sleep(200)

  // /new during a running turn opens the draft view and keeps the session
  // alive; chat.done then retires the draft with a fresh chat.new.
  await sendPrompt(page, 'Keep working while I start another chat.')
  await type('/new')
  assert.equal((await menuState()).visible, true)
  await focusComposer()
  await trustedKey('Enter')
  assert.equal(await frameCount('chat.new'), newCount + 1, 'busy /new must not retire the running session early')
  assert.equal(await page.evaluate(`document.querySelector('.app').classList.contains('new-chat-draft')`), true)
  assert.equal(await inputValue(), '')
  assert.equal((await menuState()).visible, false)
  await recv({ v: 1, type: 'chat.done', sessionId: 'session-preview0001', text: '', timings: { totalMs: 1 } })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await sleep(250)
  assert.equal(await frameCount('chat.new'), newCount + 2)
  assert.equal(await page.evaluate(`document.querySelector('.app').classList.contains('new-chat-draft')`), false)
  assert.equal(await inputValue(), '')

  // Attachments pasted in the draft view survive retirement: finishing the old
  // turn must not silently discard the next message the user prepared.
  await sendPrompt(page, 'Finish this while I prepare the next one.')
  await type('/new')
  await focusComposer()
  await trustedKey('Enter')
  assert.equal(await page.evaluate(`document.querySelector('.app').classList.contains('new-chat-draft')`), true)
  await pasteImage(page, 'draft.png')
  assert.equal(await page.evaluate(`Boolean(document.querySelector('.image-chip')?.textContent.includes('draft.png'))`), true)
  await recv({ v: 1, type: 'chat.done', sessionId: 'session-preview0001', text: '', timings: { totalMs: 1 } })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await sleep(250)
  assert.equal(await page.evaluate(`document.querySelector('.app').classList.contains('new-chat-draft')`), false)
  assert.equal(
    await page.evaluate(`Boolean(document.querySelector('.image-chip')?.textContent.includes('draft.png'))`),
    true,
    'draft-view attachments must survive the draft retirement',
  )
  await page.evaluate(`document.querySelector('.image-chip button').click()`)
  await sleep(120)
  assert.equal(await page.evaluate(`document.querySelectorAll('.image-chip').length`), 0)

  assert.equal(await page.evaluate(`document.getElementById('pause')`), null)
  assert.equal(await page.evaluate(`document.querySelector('.pause-toggle')`), null)

  // /pin prefills `/pin `, /pin <rule> emits session_rules.add, session_rules.state renders wrapping chips without 280px overflow, chip × emits session_rules.remove, and /unpin emits session_rules.clear.
  const sendsBeforePin = await frameCount('chat.send')
  await type('/pi')
  assert.deepEqual((await menuState()).items.map(item => item.name), ['/pin'])
  await focusComposer()
  await trustedKey('Enter')
  assert.equal(await inputValue(), '/pin ')
  assert.equal((await menuState()).visible, false)
  assert.equal(await frameCount('chat.send'), sendsBeforePin)

  await type('/pin do not submit without asking')
  await focusComposer()
  await trustedKey('Enter')
  await sleep(150)
  const addFrame = await page.evaluate(`window.__frames.filter(frame => frame.type === 'session_rules.add').at(-1)`)
  assert.deepEqual(addFrame, { v: 1, type: 'session_rules.add', text: 'do not submit without asking' })
  assert.equal(await frameCount('chat.send'), sendsBeforePin)
  assert.equal(await inputValue(), '')

  await recv({
    v: 1,
    type: 'session_rules.state',
    ok: true,
    rules: [
      { id: 'rule-1', text: 'do not submit without asking' },
      { id: 'rule-2', text: 'only prompt kimi on open tab and never edit or solve the task yourself' },
    ],
  })
  await sleep(150)
  await page.send('Emulation.setDeviceMetricsOverride', { width: 280, height: 940, deviceScaleFactor: 2, mobile: false })
  await sleep(200)
  const rulesNarrow = await page.evaluate(`(() => {
    const bar = document.getElementById('session-rules-bar');
    const chips = [...bar.querySelectorAll('.session-rule-chip')];
    const rect = bar.getBoundingClientRect();
    return {
      hidden: bar.classList.contains('hidden'),
      chipCount: chips.length,
      insidePanel: rect.left >= 0 && rect.right <= innerWidth + 1,
      barOverflow: bar.scrollWidth > bar.clientWidth + 1,
    };
  })()`)
  assert.deepEqual(rulesNarrow, { hidden: false, chipCount: 2, insidePanel: true, barOverflow: false })
  await capture('session-rules')
  await page.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 940, deviceScaleFactor: 2, mobile: false })
  await sleep(150)

  await page.evaluate(`document.querySelector('.session-rule-chip[data-rule-id="rule-1"] .session-rule-remove').click()`)
  await sleep(120)
  const removeFrame = await page.evaluate(`window.__frames.filter(frame => frame.type === 'session_rules.remove').at(-1)`)
  assert.deepEqual(removeFrame, { v: 1, type: 'session_rules.remove', id: 'rule-1' })

  await type('/unpin')
  await focusComposer()
  await trustedKey('Enter')
  await sleep(120)
  const clearFrame = await page.evaluate(`window.__frames.filter(frame => frame.type === 'session_rules.clear').at(-1)`)
  assert.deepEqual(clearFrame, { v: 1, type: 'session_rules.clear' })
  assert.equal(await frameCount('chat.send'), sendsBeforePin)
  await recv({ v: 1, type: 'session_rules.state', ok: true, rules: [] })
  await sleep(120)
  assert.equal(await page.evaluate(`document.getElementById('session-rules-bar').classList.contains('hidden')`), true)

  // A dropped bridge ends the live turn instead of stranding a "Working…" clock
  // or a /new draft whose sends would report a session that no longer exists.
  await sendPrompt(page, 'Dropped bridge test.')
  await type('/new')
  await focusComposer()
  await trustedKey('Enter')
  assert.equal(await page.evaluate(`document.querySelector('.app').classList.contains('new-chat-draft')`), true)
  assert.equal(await page.evaluate('window.__mockDrop()'), true)
  await sleep(350)
  const droppedState = await page.evaluate(`(() => ({
    draft: document.querySelector('.app').classList.contains('new-chat-draft'),
    runningSteps: document.querySelectorAll('.activity-step.running').length,
    runningTurns: document.querySelectorAll('.agent-turn.running').length,
    sendLabel: document.getElementById('send').getAttribute('aria-label'),
    phase: document.getElementById('activity-phase').textContent,
    timingLive: document.querySelectorAll('.timing-live').length,
    timerHidden: document.getElementById('activity-timer').classList.contains('hidden'),
    waitToast: /Wait for the running session/.test(document.getElementById('toast').textContent),
  }))()`)
  assert.deepEqual(droppedState, {
    draft: false,
    runningSteps: 0,
    runningTurns: 0,
    sendLabel: 'Send',
    phase: 'Companion offline',
    timingLive: 0,
    timerHidden: true,
    waitToast: false,
  })
  await sleep(2_700)
  assert.equal(await page.evaluate('Boolean(window.__mockSocket)'), true, 'the panel must reconnect after a dropped bridge')
  await batch(HELLO_FRAMES)
  await sleep(350)
  const reconnectedState = await page.evaluate(`(() => ({
    draft: document.querySelector('.app').classList.contains('new-chat-draft'),
    sendLabel: document.getElementById('send').getAttribute('aria-label'),
    phase: document.getElementById('activity-phase').textContent,
  }))()`)
  assert.deepEqual(reconnectedState, { draft: false, sendLabel: 'Send', phase: 'Ready' })
}

/**
 * Q10: both dead-turn endings in the real panel on the mock bridge.
 *
 * The frame sequences mirror what the companion actually emits (verified
 * against companion/test/runtime/session-controller.test.mjs and recorded harness
 * runs): a MALFORMED_RESPONSE step streams a tool-call delta with broken JSON
 * plus the DSML tail as text, the companion retries once (a new model run, no
 * user prompt), and a second rejection ends as chat.error; a turn whose final
 * reply is leaked markup gets up to two in-turn steers and then ends as
 * chat.done with the BLOCKED text and label 'blocked'. The streamed markup
 * must never render — not live, not in a collapsed step, not in saved history.
 */
async function playDeadTurnScenario(page, capture) {
  const { recv, batch } = makePage(page)
  await batch(HELLO_FRAMES)
  await sleep(300)
  // Headless Edge stops producing frames when idle, which freezes enter/exit
  // animations at their first frame; a surface screenshot would then catch
  // rows mid-fade. Finish every started animation so captures show the settled
  // state. (Infinite decorative loops cannot finish; they are skipped.)
  const shot = async name => {
    await page.evaluate(`(() => { for (const a of document.getAnimations()) { try { a.finish() } catch {} } })()`)
    await sleep(120)
    await capture(name)
  }

  const ERROR_TEXT = "The model's reply could not be used (MALFORMED_RESPONSE), so nothing was done. Send the request again."
  const ERROR_DISPLAY = 'The model’s reply couldn’t be used, so nothing was done. Send the request again.'
  const BLOCKED_TEXT = 'BLOCKED: the model sent an empty or malformed reply, so nothing was done on the page. Send the request again.'
  // Synthetic payloads with the exact shapes seen in real dead turns.
  const BROKEN_ARGS = '{"actions":[{"op":"click","label":7},{"op":"type","label":9,"text":"hello","mode":"replace"}]'
  const DSML_TAIL = '\n<｜DSML｜ parameter name="view":"full</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>'
  const LEAKED_CALL = '\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="browser_batch">\n<｜DSML｜ parameter name="actions">[{"op":"click","label":7}]</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>'
  const markupIn = text => /｜\s*DSML\s*｜|\|\s*DSML\s*\|/.test(String(text ?? ''))
  const assertNoMarkup = async label => {
    const state = await page.evaluate(`(() => ({
      feed: document.getElementById('activity-log').textContent,
      latest: document.getElementById('activity-latest').textContent,
      latestTitle: document.getElementById('activity-latest').title,
    }))()`)
    assert.equal(markupIn(state.feed), false, `${label}: no DSML markup anywhere in the feed (live or collapsed)`)
    assert.equal(markupIn(state.latest), false, `${label}: no DSML markup in the latest-activity line`)
    assert.equal(markupIn(state.latestTitle), false, `${label}: no DSML markup in the latest-activity tooltip`)
  }
  const malformedStep = async (turn, step, attemptId) => {
    await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn, step, attemptId })
    await sleep(180)
    await recv({ v: 1, type: 'chat.activity', kind: 'reasoning', text: 'Looking at the form. ' })
    await recv({ v: 1, type: 'chat.activity', kind: 'tool-call-delta', id: `call-${attemptId}`, name: 'browser_batch', argumentsDelta: BROKEN_ARGS })
    await sleep(120)
    // The runtime streams the rejected call's tail as ordinary text.
    await recv({ v: 1, type: 'chat.activity', kind: 'text', text: DSML_TAIL })
    await recv({ v: 1, type: 'chat.activity', kind: 'usage', usage: { inputTokens: 21963, outputTokens: 205, totalTokens: 22168 } })
    await recv({ v: 1, type: 'chat.activity', kind: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'Tool call "browser_batch": Expected , or } in JSON' } } })
    await recv({ v: 1, type: 'chat.activity', kind: 'model-end', outcome: { kind: 'committed', eventType: 'assistant/attempt' } })
  }

  // ---- Ending 1: malformed twice -> chat.error, never a blank success. ----
  await sendPrompt(page, 'Fill in the form and submit it.')
  await recv({ v: 1, type: 'chat.status', status: 'thinking' })
  await malformedStep(1, 1, 'd1')
  await sleep(220)
  // The companion's one automatic retry: a new model run, no user prompt.
  await malformedStep(2, 1, 'd2')
  await recv({ v: 1, type: 'chat.error', message: ERROR_TEXT, recoverable: true })
  await recv({ v: 1, type: 'chat.status', status: 'error' })
  await sleep(320)

  const errorState = await page.evaluate(`(() => ({
    errorRows: [...document.querySelectorAll('.activity-entry.error .activity-text')].map(node => node.textContent),
    phase: document.getElementById('activity-phase').textContent,
    status: document.getElementById('status-text').textContent,
    summary: document.querySelector('.agent-turn-summary').textContent,
    running: document.querySelectorAll('.activity-step.running, .agent-turn.running').length,
    sendLabel: document.getElementById('send').getAttribute('aria-label'),
    userPrompts: window.__frames.filter(frame => frame.type === 'chat.send').length,
  }))()`)
  assert.deepEqual(errorState.errorRows, [ERROR_DISPLAY])
  assert.doesNotMatch(errorState.errorRows[0], /MALFORMED_RESPONSE|browser_|[{}]/u)
  assert.equal(errorState.phase, 'Error')
  assert.equal(errorState.status, 'Error')
  assert.match(errorState.summary, /^\d+ (actions?|steps?) · /)
  assert.equal(errorState.running, 0)
  assert.equal(errorState.sendLabel, 'Send')
  // The retry notice is runtime metadata, never a second user prompt.
  assert.equal(errorState.userPrompts, 1)
  await assertNoMarkup('chat.error ending')
  log('error turn summary:', errorState.summary)
  await shot('error')
  // Expand the collapsed turn and its steps: the bodies must hold no markup row.
  await page.evaluate(`(() => {
    document.querySelector('.agent-turn .agent-turn-summary').click()
    for (const head of document.querySelectorAll('.agent-turn .step-head')) head.click()
  })()`)
  await sleep(400)
  await assertNoMarkup('chat.error ending, steps expanded')
  await shot('error-steps-open')
  await page.evaluate(`(() => {
    for (const head of document.querySelectorAll('.agent-turn .step-head')) head.click()
    document.querySelector('.agent-turn .agent-turn-summary').click()
  })()`)
  await sleep(250)

  // ---- Composer usable: the next prompt runs and ends as the BLOCKED answer. ----
  await sendPrompt(page, 'Try again after the error.')
  const resent = await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').at(-1)`)
  assert.equal(resent?.text, 'Try again after the error.')
  await recv({ v: 1, type: 'chat.status', status: 'thinking' })

  // ---- Ending 2: leaked markup final -> chat.done BLOCKED, label blocked. ----
  // Dead step 1: the whole call arrives as one text delta.
  await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 1, attemptId: 'b1' })
  await sleep(180)
  await recv({ v: 1, type: 'chat.activity', kind: 'reasoning', text: 'Trying the form again. ' })
  await recv({ v: 1, type: 'chat.activity', kind: 'text', text: LEAKED_CALL })
  await recv({ v: 1, type: 'chat.activity', kind: 'usage', usage: { inputTokens: 22168, outputTokens: 96, totalTokens: 22264 } })
  await recv({ v: 1, type: 'chat.activity', kind: 'finish', reason: { kind: 'stop' } })
  await recv({ v: 1, type: 'chat.activity', kind: 'model-end', outcome: { kind: 'committed', eventType: 'assistant/message' } })
  await sleep(180)
  // Dead step 2 (first steer): the tag is split across deltas, then more text.
  await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 2, attemptId: 'b2' })
  await sleep(180)
  await recv({ v: 1, type: 'chat.activity', kind: 'text', text: '\n<｜DSM' })
  await recv({ v: 1, type: 'chat.activity', kind: 'text', text: 'L｜ calls>\n<｜DSML｜ invoke name="browser_batch">\n</｜DSML｜ invoke>\n</｜DSML｜ calls>' })
  await recv({ v: 1, type: 'chat.activity', kind: 'text', text: ' trailing words that must also vanish' })
  await recv({ v: 1, type: 'chat.activity', kind: 'finish', reason: { kind: 'stop' } })
  await recv({ v: 1, type: 'chat.activity', kind: 'model-end', outcome: { kind: 'committed', eventType: 'assistant/message' } })
  await sleep(180)
  // Dead step 3 (second steer): gave-up; the companion ends the turn.
  await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 3, attemptId: 'b3' })
  await sleep(180)
  await recv({ v: 1, type: 'chat.activity', kind: 'text', text: LEAKED_CALL })
  await recv({ v: 1, type: 'chat.activity', kind: 'finish', reason: { kind: 'stop' } })
  await recv({ v: 1, type: 'chat.activity', kind: 'model-end', outcome: { kind: 'committed', eventType: 'assistant/message' } })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await recv({
    v: 1,
    type: 'chat.done',
    sessionId: 'session-preview0001',
    text: BLOCKED_TEXT,
    timings: { totalMs: 12300, autoCaptureMs: 380, firstEventMs: 850, toolCalls: 0, failedCalls: 0, promptTextBytes: 18100, imageBytes: 176000, images: 1 },
    usage: { inputTokens: 22168, outputTokens: 205, totalTokens: 22373, cacheReadTokens: 12000 },
    label: 'blocked',
    model: 'deepseek/deepseek-v4.1-flash-1017',
    provider: 'openrouter',
  })
  await recv({ v: 1, type: 'chat.status', status: 'idle' })
  await sleep(320)

  const blockedState = await page.evaluate(`(() => {
    const turn = document.querySelector('.agent-turn:last-of-type');
    const answer = turn?.querySelector('.answer-text');
    const rect = answer?.getBoundingClientRect();
    const style = answer ? getComputedStyle(answer) : null;
    return {
      answer: answer?.textContent ?? null,
      answers: document.querySelectorAll('.answer-text').length,
      summary: turn?.querySelector('.agent-turn-summary').textContent,
      phase: document.getElementById('activity-phase').textContent,
      running: document.querySelectorAll('.activity-step.running, .agent-turn.running').length,
      sendLabel: document.getElementById('send').getAttribute('aria-label'),
      errorRows: document.querySelectorAll('.activity-entry.error').length,
      turnClass: turn?.className,
      answerBox: rect ? { top: Math.round(rect.top), height: Math.round(rect.height) } : null,
      answerStyle: style ? { opacity: style.opacity, display: style.display, visibility: style.visibility } : null,
    };
  })()`)
  log('blocked turn state:', JSON.stringify({ turnClass: blockedState.turnClass, answerBox: blockedState.answerBox, answerStyle: blockedState.answerStyle }))
  assert.equal(blockedState.answer, BLOCKED_TEXT)
  assert.equal(blockedState.answers, 1, 'the BLOCKED text is the only answer; the error turn had none')
  assert.equal(blockedState.summary, '3 steps · 22,373 tok · 12.3s')
  assert.equal(blockedState.phase, 'Ready')
  assert.equal(blockedState.running, 0)
  assert.equal(blockedState.sendLabel, 'Send')
  assert.equal(blockedState.errorRows, 1, 'only the first turn ended as an error')
  await assertNoMarkup('BLOCKED ending')
  // The answer must be visibly rendered, not merely present in the DOM.
  await page.evaluate(`(() => { for (const a of document.getAnimations()) { try { a.finish() } catch {} } })()`)
  let answerVisible = false
  for (let i = 0; i < 40; i += 1) {
    answerVisible = await page.evaluate(`(() => {
      const el = document.querySelector('.agent-turn:last-of-type .answer-text')
      if (!el) return false
      const rect = el.getBoundingClientRect()
      return rect.height > 0 && getComputedStyle(el).opacity === '1'
    })()`)
    if (answerVisible) break
    await sleep(100)
  }
  assert.equal(answerVisible, true, 'the BLOCKED answer is visible')
  await shot('blocked')
  // Expand the dead turn: its step bodies hold reasoning only, no markup rows.
  await page.evaluate(`(() => {
    document.querySelector('.agent-turn:last-of-type .agent-turn-summary').click()
    for (const head of document.querySelectorAll('.agent-turn:last-of-type .step-head')) head.click()
  })()`)
  await sleep(400)
  await assertNoMarkup('BLOCKED ending, steps expanded')
  await shot('blocked-steps-open')
  await page.evaluate(`(() => {
    for (const head of document.querySelectorAll('.agent-turn:last-of-type .step-head')) head.click()
    document.querySelector('.agent-turn:last-of-type .agent-turn-summary').click()
  })()`)
  await sleep(250)

  // Saved history carries both turns and no markup (archive runs on chat.done).
  let saved
  for (let i = 0; i < 40; i += 1) {
    saved = await page.evaluate(`(async () => (await chrome.storage.local.get('crazyagent.history'))['crazyagent.history']?.[0])()`)
    if (saved?.html?.includes('Try again after the error.')) break
    await sleep(50)
  }
  assert.equal(saved?.title, 'Fill in the form and submit it.')
  assert.equal(saved?.stopped, false)
  assert.equal(saved?.sessionId, 'session-preview0001')
  assert.match(saved?.html ?? '', /Try again after the error\./)
  assert.ok((saved?.html ?? '').includes(BLOCKED_TEXT), 'history keeps the BLOCKED answer')
  assert.ok((saved?.html ?? '').includes(ERROR_DISPLAY), 'history keeps the friendly error row')
  assert.equal((saved?.html ?? '').includes(ERROR_TEXT), false, 'history does not expose the internal error code')
  assert.equal(markupIn(saved?.html), false, 'no DSML markup in saved history HTML')

  // Reopening the saved chat renders clean and the composer still works.
  await page.evaluate(`document.getElementById('history').click()`)
  await sleep(200)
  await page.evaluate(`document.querySelector('.history-open').click()`)
  await sleep(300)
  await assertNoMarkup('restored history')
  await sendPrompt(page, 'One more try.')
  const third = await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').at(-1)`)
  assert.equal(third?.text, 'One more try.')
  await finishPrompt(page, 'session-preview0001', 'DONE: all set.')
  await assertNoMarkup('after a clean follow-up turn')
  await shot('continued')
}

async function playDiaryScenario(page, capture, setWidth) {
  const { recv, batch } = makePage(page)
  const sentOf = type => page.evaluate(`window.__frames.filter(frame => frame.type === ${JSON.stringify(type)})`)
  await batch(HELLO_FRAMES)
  await sleep(300)

  // 1. Open Diary modal from the topbar button (replaced Debug log icon).
  await page.evaluate(`document.getElementById('diary').click()`)
  await sleep(250)
  const emptyState = await page.evaluate(`(() => ({
    modalHidden: document.getElementById('diary-modal').classList.contains('hidden'),
    emptyHidden: document.getElementById('diary-empty').classList.contains('hidden'),
    emptyText: document.getElementById('diary-empty').textContent,
    items: document.querySelectorAll('.diary-entry').length,
  }))()`)
  assert.equal(emptyState.modalHidden, false)
  assert.equal(emptyState.emptyHidden, false)
  assert.equal(emptyState.items, 0)
  await capture('empty-modal')

  // 2. Add a global entry through the inline editor, verifying Save button styling & direct click submit.
  await page.evaluate(`document.getElementById('diary-add').click()`)
  await sleep(150)
  const saveStyle = await page.evaluate(`(() => {
    const btn = document.getElementById('diary-editor-save');
    const s = getComputedStyle(btn);
    return { disabled: btn.disabled, bg: s.backgroundColor, opacity: s.opacity };
  })()`)
  assert.equal(saveStyle.disabled, false, 'Save button is enabled when companion supports Diary')
  assert.equal(saveStyle.bg, 'rgb(255, 195, 0)', 'Save button has yellow primary background')
  assert.equal(saveStyle.opacity, '1', 'Save button is full opacity when enabled')
  await capture('editor')
  await page.evaluate(`(() => {
    document.getElementById('diary-field-title').value = 'Verification codes';
    document.getElementById('diary-field-content').value = 'When asked for a verification code, go to my Gmail tab to retrieve it instead of asking me.';
    document.getElementById('diary-field-content').dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('diary-editor-save').click();
  })()`)
  await sleep(150)
  const createGlobal = (await sentOf('diary.create')).at(-1)
  assert.equal(createGlobal.scope, 'global')
  assert.equal(createGlobal.title, 'Verification codes')
  const globalEntry = {
    id: 'diary-g1',
    scope: 'global',
    sites: [],
    title: createGlobal.title,
    content: createGlobal.content,
    enabled: true,
    source: 'manual',
    createdAt: '2026-11-21T18:00:00.000Z',
    updatedAt: '2026-11-21T18:00:00.000Z',
  }
  await recv({ v: 1, type: 'diary.state', ok: true, entry: globalEntry, diary: { version: 1, entries: [globalEntry], suppressedCount: 0 } })
  await sleep(150)
  assert.equal(await page.evaluate(`document.getElementById('diary-editor').classList.contains('hidden')`), true)
  assert.equal(await page.evaluate(`document.querySelectorAll('.diary-entry').length`), 1)

  // 3. Open editor for a site-specific entry; verify disabled Use-current-tab on extension URL, then test with active HTTP tab.
  await page.evaluate(`document.getElementById('diary-add').click()`)
  await sleep(120)
  await page.evaluate(`document.getElementById('diary-scope-site').click()`)
  await sleep(100)
  assert.equal(await page.evaluate(`document.getElementById('diary-use-current-tab').disabled`), true, 'internal chrome-extension URL cannot be used as a site')

  if (fixtureUrl) {
    const version = await (await fetch(`${CDP}/json/version`)).json()
    const browser = await connect(version.webSocketDebuggerUrl)
    const created = await browser.send('Target.createTarget', { url: fixtureUrl })
    for (let i = 0; i < 30; i += 1) {
      await sleep(100)
      if (await page.evaluate(`document.getElementById('diary-use-current-tab').disabled === false`)) break
    }
    assert.equal(await page.evaluate(`document.getElementById('diary-use-current-tab').disabled`), false, 'HTTP fixture tab enables Use current tab')
    await page.evaluate(`document.getElementById('diary-use-current-tab').click()`)
    assert.equal(await page.evaluate(`document.getElementById('diary-field-sites').value`), '127.0.0.1')
    await page.evaluate(`document.getElementById('diary-field-sites').value = ''`)
    await browser.send('Target.closeTarget', { targetId: created.targetId }).catch(() => {})
    browser.close()
    await page.send('Page.bringToFront').catch(() => {})
    await sleep(250)
  }

  // Test inline validation error (invalid domain) then valid submission.
  await page.evaluate(`(() => {
    document.getElementById('diary-field-sites').value = 'chrome://settings';
    document.getElementById('diary-field-title').value = 'Kimi login email';
    document.getElementById('diary-field-content').value = 'Use alice@gmail.com when signing in.';
    document.getElementById('diary-editor').requestSubmit();
  })()`)
  await sleep(100)
  assert.equal(await page.evaluate(`document.getElementById('diary-editor-error').classList.contains('hidden')`), false)

  await page.evaluate(`(() => {
    document.getElementById('diary-field-sites').value = 'https://www.kimi.ai/chat';
    document.getElementById('diary-editor').requestSubmit();
  })()`)
  await sleep(150)
  const createSite = (await sentOf('diary.create')).at(-1)
  assert.equal(createSite.scope, 'site')
  assert.deepEqual(createSite.sites, ['kimi.ai'])
  const siteEntry = {
    id: 'diary-s1',
    scope: 'site',
    sites: ['kimi.ai'],
    title: createSite.title,
    content: createSite.content,
    enabled: true,
    source: 'suggested',
    createdAt: '2026-11-21T18:01:00.000Z',
    updatedAt: '2026-11-21T18:01:00.000Z',
  }
  await recv({ v: 1, type: 'diary.state', ok: true, entry: siteEntry, diary: { version: 1, entries: [siteEntry, globalEntry], suppressedCount: 1 } })
  await sleep(200)

  // 4. Verify sticky-note styling, no Suggested tag, lined paper alignment, filters, search, two-step delete confirm, and narrow 280px layout.
  const diaryVisual = await page.evaluate(`(() => {
    const cards = [...document.querySelectorAll('.diary-entry')];
    const contents = cards.map(c => c.querySelector('.diary-entry-content'));
    return {
      count: cards.length,
      hasSuggested: cards.some(c => [...c.querySelectorAll('.diary-tag')].some(t => t.textContent === 'Suggested')),
      tapesCount: cards.filter(c => c.querySelector('.diary-note-tape') !== null).length,
      tones: cards.map(c => c.dataset.noteTone),
      linedReady: contents.every(el => getComputedStyle(el).lineHeight === '24px' && getComputedStyle(el).backgroundImage.includes('repeating-linear-gradient')),
    };
  })()`)
  assert.equal(diaryVisual.count, 2)
  assert.equal(diaryVisual.hasSuggested, false, 'Suggested label must not appear on diary entries')
  assert.equal(diaryVisual.tapesCount, 2, 'each sticky note has shiny tape at the top')
  assert.equal(diaryVisual.linedReady, true, 'each sticky note uses lined paper background aligned to 24px lines')
  assert.equal(await page.evaluate(`document.getElementById('diary-clear-suppressed').classList.contains('hidden')`), false)
  await capture('list')

  await page.evaluate(`document.querySelector('[data-diary-filter="site"]').click()`)
  assert.equal(await page.evaluate(`document.querySelectorAll('.diary-entry').length`), 1)
  await page.evaluate(`document.querySelector('[data-diary-filter="all"]').click()`)
  await page.evaluate(`(() => {
    const s = document.getElementById('diary-search');
    s.value = 'gmail';
    s.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  assert.equal(await page.evaluate(`document.querySelectorAll('.diary-entry').length`), 2)
  await page.evaluate(`(() => {
    const s = document.getElementById('diary-search');
    s.value = '';
    s.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)

  // Two-step delete confirm.
  await page.evaluate(`document.querySelector('.diary-entry .danger-text').click()`)
  assert.equal(await page.evaluate(`document.querySelector('.diary-entry .danger').textContent`), 'Confirm delete')
  await page.evaluate(`document.querySelector('.diary-entry .diary-entry-actions button:last-child').click()`)
  assert.equal(await page.evaluate(`document.querySelector('.diary-entry .danger')`), null)

  // Narrow 280px check inside Diary modal.
  await setWidth(280)
  const narrowModal = await page.evaluate(`(() => {
    const modal = document.getElementById('diary-modal');
    const body = modal.querySelector('.diary-body');
    const rect = body.getBoundingClientRect();
    const overflow = [...body.querySelectorAll('*')].filter(n => {
      const r = n.getBoundingClientRect();
      return r.width > 0 && (r.right > rect.right + 1 || r.left < rect.left - 1);
    }).length;
    return { scrollWidth: body.scrollWidth, clientWidth: body.clientWidth, overflow };
  })()`)
  assert.equal(narrowModal.overflow, 0, 'diary modal fits 280px without horizontal overflow')
  await setWidth(420)
  await page.evaluate(`document.getElementById('diary-close').click()`)
  await sleep(250)

  // 5. Turn-start global diary stays invisible in header; site-specific diary-applied header pill appears beside Working… + post-run suggestion cards.
  await sendPrompt(page, 'Sign in to Kimi')
  await recv({ v: 1, type: 'chat.activity', kind: 'diary-applied', scope: 'global', count: 1, titles: ['Verification codes'] })
  await sleep(60)
  assert.equal(
    await page.evaluate(`document.querySelector('.agent-turn.running .turn-diary-pill').getClientRects().length`),
    0,
    'universal/global diary entries must never render a header pill',
  )
  await recv({ v: 1, type: 'chat.activity', kind: 'diary-applied', scope: 'site', host: 'kimi.ai', count: 1, titles: ['Kimi login email'] })
  await sleep(80)
  const firstPill = await page.evaluate(`(() => {
    const pill = document.querySelector('.agent-turn.running .turn-diary-pill');
    const summary = document.querySelector('.agent-turn.running .agent-turn-summary');
    return {
      visible: pill && pill.getClientRects().length > 0,
      text: pill?.textContent?.trim() ?? '',
      hasMore: pill?.querySelector('.turn-diary-more') !== null,
      leftOfPill: pill?.getBoundingClientRect().left ?? 0,
      rightOfSummary: summary?.getBoundingClientRect().right ?? 0,
    };
  })()`)
  assert.equal(firstPill.visible, true)
  assert.equal(firstPill.text, 'Diary · Kimi login email')
  assert.equal(firstPill.hasMore, false)
  assert.ok(firstPill.leftOfPill >= firstPill.rightOfSummary, 'diary pill sits to the right of Working…')

  await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 1, attemptId: 'diary-1' })
  await recv({ v: 1, type: 'chat.activity', kind: 'diary-applied', scope: 'site', host: 'kimi.ai', count: 3, titles: ['Kimi login email', 'Verification codes', 'Concise PR style'] })
  await sleep(180)
  const multiPill = await page.evaluate(`(() => {
    const pill = document.querySelector('.agent-turn.running .turn-diary-pill');
    const summary = document.querySelector('.agent-turn.running .agent-turn-summary');
    const pRect = pill?.getBoundingClientRect();
    const sRect = summary?.getBoundingClientRect();
    return {
      visible: pill && pill.getClientRects().length > 0,
      text: pill?.textContent?.trim() ?? '',
      more: pill?.querySelector('.turn-diary-more')?.textContent ?? '',
      tooltip: pill?.title ?? '',
      sameRow: Boolean(pRect && sRect && pRect.left >= sRect.right && Math.abs((pRect.top + pRect.height / 2) - (sRect.top + sRect.height / 2)) < 8),
      thinkingWaits: document.querySelectorAll('.thinking-wait').length,
    };
  })()`)
  assert.equal(multiPill.visible, true)
  assert.equal(multiPill.text, 'Diary · Concise PR style +2')
  assert.equal(multiPill.more, '+2')
  assert.ok(multiPill.tooltip.includes('Kimi login email') && multiPill.tooltip.includes('Verification codes') && multiPill.tooltip.includes('Concise PR style'))
  assert.equal(multiPill.sameRow, true, 'diary pill aligns to the right of Working… on the same row')
  assert.equal(multiPill.thinkingWaits, 1, 'diary-applied must not suppress the thinking placeholder')
  await capture('header-pill')
  await finishPrompt(page, 'session-preview0001', 'DONE — signed in with alice@gmail.com.')
  assert.equal(await page.evaluate(`document.querySelector('.agent-turn:last-of-type .turn-diary-pill').getClientRects().length`), 0, 'diary pill hides once turn finishes')

  const sug1 = {
    id: 'sug-1',
    action: 'add',
    replacesId: null,
    scope: 'site',
    sites: ['kimi.ai'],
    title: 'Kimi login email',
    content: 'Use alice@gmail.com when signing in to kimi.ai.',
    question: 'Save alice@gmail.com as your Kimi login email?',
  }
  const sug2 = {
    id: 'sug-2',
    action: 'update',
    replacesId: 'diary-g1',
    previousEntry: { id: 'diary-g1', scope: 'global', sites: [], title: 'Verification codes', content: 'Check Gmail.' },
    scope: 'global',
    sites: [],
    title: 'Verification codes',
    content: 'Check my Gmail tab first for verification codes instead of asking me.',
    question: 'Update your Verification codes note in the Diary?',
  }
  await recv({ v: 1, type: 'diary.suggestions', turnId: 'turn-1', suggestions: [sug1, sug2] })
  await sleep(250)
  assert.equal(await page.evaluate(`document.getElementById('diary-suggest-card').classList.contains('hidden')`), false)
  assert.equal(await page.evaluate(`document.querySelectorAll('.diary-suggest-item').length`), 2)
  const suggestCheck = await page.evaluate(`(() => {
    const card = document.getElementById('diary-suggest-card');
    const cardStyle = getComputedStyle(card);
    const saveBtn = card.querySelector('.diary-suggest-save');
    const saveStyle = getComputedStyle(saveBtn);
    const wraps = [...card.querySelectorAll('.diary-suggest-details-wrap')];
    return {
      borderColor: cardStyle.borderColor,
      saveBg: saveStyle.backgroundColor,
      noQuestions: card.querySelectorAll('.diary-suggest-question').length === 0,
      noPreviewBox: card.querySelectorAll('.diary-suggest-preview').length === 0,
      allCollapsed: wraps.every(w => parseFloat(getComputedStyle(w).opacity) === 0 && w.getBoundingClientRect().height < 2),
      hasHead: card.querySelectorAll('.diary-suggest-head').length === 1,
    };
  })()`)
  assert.equal(suggestCheck.saveBg, 'rgb(255, 195, 0)', 'suggestion Save button uses primary yellow')
  assert.ok(!suggestCheck.borderColor.includes('110, 168, 254'), `suggestion card is yellow-matched, not blue (${suggestCheck.borderColor})`)
  assert.equal(suggestCheck.noQuestions, true)
  assert.equal(suggestCheck.noPreviewBox, true)
  assert.equal(suggestCheck.allCollapsed, true, 'suggestion details start collapsed until hovered/clicked')
  assert.equal(suggestCheck.hasHead, true, 'multi-suggestion card shows compact count header')
  await capture('suggestions')

  // Hover sug-1 to expand details smoothly and reveal Edit + content.
  const sug1Pt = await page.evaluate(`(() => {
    const r = document.querySelector('[data-suggestion-id="sug-1"] .diary-suggest-main').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`)
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sug1Pt.x, y: sug1Pt.y })
  await sleep(240)
  const sug1Hover = await page.evaluate(`(() => {
    const wrap = document.querySelector('[data-suggestion-id="sug-1"] .diary-suggest-details-wrap');
    return {
      open: parseFloat(getComputedStyle(wrap).opacity) > 0.9 && wrap.getBoundingClientRect().height > 20,
      content: wrap.querySelector('.diary-suggest-content')?.textContent ?? '',
    };
  })()`)
  assert.equal(sug1Hover.open, true, 'hovering a suggestion row expands its full note')
  assert.equal(sug1Hover.content, sug1.content)
  await capture('suggestions-hover')
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
  await sleep(220)

  // Click sug-1 to pin open, then inline edit + Save on sug-1.
  await page.evaluate(`document.querySelector('[data-suggestion-id="sug-1"] .diary-suggest-main').click()`)
  await sleep(200)
  assert.equal(await page.evaluate(`document.querySelector('[data-suggestion-id="sug-1"]').classList.contains('pinned')`), true)
  await page.evaluate(`document.querySelector('[data-suggestion-id="sug-1"] .diary-suggest-edit-btn').click()`)
  await sleep(100)
  await page.evaluate(`(() => {
    const item = document.querySelector('[data-suggestion-id="sug-1"]');
    item.querySelector('input[aria-label="Suggestion title"]').value = 'Kimi preferred email';
    item.querySelector('.diary-suggest-actions .primary').click();
  })()`)
  await sleep(150)
  const accepted = (await sentOf('diary.suggestion.accept')).at(-1)
  assert.equal(accepted.id, 'sug-1')
  assert.equal(accepted.title, 'Kimi preferred email')
  await recv({ v: 1, type: 'diary.state', ok: true, entry: { ...siteEntry, title: 'Kimi preferred email' }, diary: { version: 1, entries: [siteEntry, globalEntry], suppressedCount: 1 } })
  await recv({ v: 1, type: 'diary.suggestions', suggestions: [sug2] })
  await sleep(150)
  assert.equal(await page.evaluate(`document.querySelectorAll('.diary-suggest-item').length`), 1)
  assert.equal(await page.evaluate(`document.querySelectorAll('#diary-suggest-card .diary-suggest-head').length`), 0, 'single suggestion omits redundant card header')

  // Confirm card temporarily hides suggestions without losing them.
  await recv({ v: 1, type: 'chat.done', sessionId: 'session-preview0001', text: 'BLOCKED — confirm', timings: { totalMs: 400 }, confirm: { action: 'Submit form', target: 'Submit button' } })
  await sleep(150)
  assert.equal(await page.evaluate(`document.getElementById('confirm-card').classList.contains('hidden')`), false)
  assert.equal(await page.evaluate(`document.getElementById('diary-suggest-card').classList.contains('hidden')`), true, 'suggestion card yields while confirm card is shown')
  await recv({ v: 1, type: 'chat.error', code: 'NO_CONFIRMATION_PENDING', message: 'gone', recoverable: true })
  await sleep(150)
  assert.equal(await page.evaluate(`document.getElementById('diary-suggest-card').classList.contains('hidden')`), false, 'suggestion card returns once confirm card clears')

  // Narrow 280px check on suggestion card (both collapsed and pinned).
  await setWidth(280)
  const narrowCardCollapsed = await page.evaluate(`(() => {
    const card = document.getElementById('diary-suggest-card');
    return { scrollWidth: card.scrollWidth, clientWidth: card.clientWidth };
  })()`)
  assert.ok(narrowCardCollapsed.scrollWidth <= narrowCardCollapsed.clientWidth + 1, `suggestion card fits 280px collapsed (${JSON.stringify(narrowCardCollapsed)})`)
  await page.evaluate(`document.querySelector('[data-suggestion-id="sug-2"] .diary-suggest-main').click()`)
  await sleep(220)
  const narrowCardPinned = await page.evaluate(`(() => {
    const card = document.getElementById('diary-suggest-card');
    return { scrollWidth: card.scrollWidth, clientWidth: card.clientWidth };
  })()`)
  assert.ok(narrowCardPinned.scrollWidth <= narrowCardPinned.clientWidth + 1, `suggestion card fits 280px pinned (${JSON.stringify(narrowCardPinned)})`)
  await capture('suggestions-narrow')
  await setWidth(420)

  // Dismiss remaining suggestion.
  await page.evaluate(`document.querySelector('[data-suggestion-id="sug-2"] .diary-suggest-dismiss').click()`)
  await sleep(150)
  assert.equal((await sentOf('diary.suggestion.dismiss')).at(-1).id, 'sug-2')
  await recv({ v: 1, type: 'diary.suggestions', suggestions: [] })
  await sleep(250)
  assert.equal(await page.evaluate(`document.getElementById('diary-suggest-card').classList.contains('hidden')`), true)

  // Old companion without diary field in chat.hello explains the need to restart and disables mutations.
  const staleHello = { ...HELLO_FRAMES.find(frame => frame.type === 'chat.hello') }
  delete staleHello.diary
  delete staleHello.diarySuggestions
  await recv(staleHello)
  await page.evaluate(`document.getElementById('diary').click()`)
  await sleep(150)
  const staleState = await page.evaluate(`(() => ({
    noteHidden: document.getElementById('diary-offline-note').classList.contains('hidden'),
    noteText: document.getElementById('diary-offline-note').textContent,
    addDisabled: document.getElementById('diary-add').disabled,
  }))()`)
  assert.equal(staleState.noteHidden, false)
  assert.match(staleState.noteText, /Restart the companion/i)
  assert.equal(staleState.addDisabled, true)
  await page.evaluate(`document.getElementById('diary-close').click()`)
  await sleep(100)
}

/**
 * Custom providers: add through + Add, auto-scan multiple providers, add/remove
 * manual models, persist across reload, and pick models from the chat selector.
 */
async function playProvidersScenario(page, shot) {
  const { recv, batch } = makePage(page)
  const modelsFor = (baseUrl, id = 'preview/model-1', name = 'Preview Model 1') => ({
    v: 1,
    type: 'llm.models.result',
    ok: true,
    baseUrl,
    models: [{
      id,
      name,
      contextWindow: 128000,
      maxTokens: 8192,
      reasoning: true,
      imageInput: true,
      tools: true,
      pricing: { prompt: 0.0000002, completion: 0.0000008 },
    }],
    count: 1,
    fetchedAt: new Date().toISOString(),
  })
  const read = () => page.evaluate(`(() => ({
    emptyText: document.querySelector('#provider-list .provider-empty')?.textContent ?? '',
    cards: [...document.querySelectorAll('#provider-list .provider-card')].map(card => ({
      id: card.dataset.providerId,
      name: card.querySelector('.provider-card-name')?.textContent ?? '',
      meta: card.querySelector('.provider-card-meta')?.textContent ?? '',
      scan: card.querySelector('.provider-card-scan')?.textContent ?? '',
      manualModels: [...card.querySelectorAll('.provider-manual-row')].map(row => ({
        name: row.querySelector('.provider-manual-name')?.textContent ?? '',
        id: row.querySelector('.provider-manual-id')?.textContent ?? '',
      })),
    })),
    status: document.getElementById('provider-status').textContent,
    statusError: document.getElementById('provider-status').classList.contains('error'),
    formHidden: document.getElementById('provider-form').classList.contains('hidden'),
    presetValue: document.getElementById('provider-base-url-preset').value,
    presetOptions: [...document.getElementById('provider-base-url-preset').options].map(option => ({
      value: option.value,
      label: option.textContent,
    })),
    customFieldHidden: document.getElementById('provider-base-url-custom-field').classList.contains('hidden'),
    hintHidden: document.getElementById('provider-base-url-hint').classList.contains('hidden'),
    hintText: document.getElementById('provider-base-url-hint').textContent,
    hasLegacySelect: document.getElementById('provider-select') !== null,
    hasLegacyModelInput: document.getElementById('setting-model') !== null,
    hasLegacyEffort: document.getElementById('setting-effort') !== null,
    hasLegacySave: document.getElementById('settings-save') !== null,
    requested: (window.__frames || []).filter(frame => frame.type === 'llm.models').map(frame => ({
      baseUrl: frame.baseUrl,
      hasApiKey: typeof frame.apiKey === 'string' && frame.apiKey.length > 0,
    })),
    configured: (window.__frames || []).filter(frame => frame.type === 'llm.configure').map(frame => ({
      baseUrl: frame.baseUrl,
      model: frame.model,
      apiKey: frame.apiKey,
      remember: frame.remember,
      manual: frame.manual === true,
      displayName: frame.displayName ?? null,
    })),
  }))()`)
  const selectPreset = async value => {
    await page.evaluate(`(() => {
      const select = document.getElementById('provider-base-url-preset');
      select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`)
    await sleep(100)
  }
  const addPresetProvider = async (presetUrl, apiKey, name = '') => {
    await selectPreset(presetUrl)
    await page.evaluate(`(() => {
      document.getElementById('provider-name').value = ${JSON.stringify(name)};
      document.getElementById('provider-api-key').value = ${JSON.stringify(apiKey)};
      document.getElementById('provider-save').click();
    })()`)
    await sleep(300)
  }
  const addCustomProvider = async (baseUrl, apiKey, name = '') => {
    await page.evaluate(`(() => {
      document.getElementById('provider-name').value = ${JSON.stringify(name)};
      document.getElementById('provider-base-url').value = ${JSON.stringify(baseUrl)};
      document.getElementById('provider-api-key').value = ${JSON.stringify(apiKey)};
      document.getElementById('provider-save').click();
    })()`)
    await sleep(300)
  }

  await batch(HELLO_FRAMES)
  await sleep(400)
  await page.evaluate(`document.getElementById('settings').click()`)
  await sleep(300)

  let state = await read()
  assert.match(state.emptyText, /No providers added yet/)
  assert.equal(state.cards.length, 0)
  assert.equal(state.hasLegacySelect, false)
  assert.equal(state.hasLegacyModelInput, false)
  assert.equal(state.hasLegacyEffort, false)
  assert.equal(state.hasLegacySave, false)
  assert.match(state.status, /Add a provider to auto-scan/)
  assert.deepEqual(state.requested, [], 'nothing is requested before a provider exists')
  await shot('empty')

  await page.evaluate(`document.getElementById('provider-add').click()`)
  await sleep(150)
  state = await read()
  assert.equal(state.formHidden, false, 'the + Add button opens the add form')
  assert.equal(await page.evaluate(`document.activeElement.id`), 'provider-base-url-preset')
  assert.deepEqual(state.presetOptions, [
    { value: 'https://openrouter.ai/api/v1', label: 'OpenRouter' },
    { value: 'https://api.deepseek.com/v1', label: 'DeepSeek' },
    { value: 'https://api.openai.com/v1', label: 'OpenAI' },
    { value: 'https://generativelanguage.googleapis.com/v1beta/openai', label: 'Google Gemini' },
    { value: 'other', label: 'Other' },
  ])
  assert.equal(state.presetValue, 'https://openrouter.ai/api/v1')
  assert.equal(state.customFieldHidden, true)
  assert.equal(state.hintHidden, false)
  assert.equal(state.hintText, 'https://openrouter.ai/api/v1')
  await shot('form-preset')

  // Select DeepSeek preset and submit without typing a Base URL or Name.
  await selectPreset('https://api.deepseek.com/v1')
  state = await read()
  assert.equal(state.customFieldHidden, true)
  assert.equal(state.hintHidden, false)
  assert.equal(state.hintText, 'https://api.deepseek.com/v1')
  await addPresetProvider('https://api.deepseek.com/v1', 'sk-deepseek-3333', '')
  state = await read()
  assert.equal(state.formHidden, true, 'adding a preset closes the form')
  assert.equal(state.cards.length, 1)
  assert.equal(state.cards[0].name, 'DeepSeek')
  assert.equal(state.cards[0].meta, 'api.deepseek.com/v1 · key ••••3333')
  assert.equal(state.requested.at(-1).baseUrl, 'https://api.deepseek.com/v1', 'auto-scans added preset provider')
  assert.equal(state.requested.at(-1).hasApiKey, true)
  await recv(modelsFor('https://api.deepseek.com/v1', 'deepseek-chat', 'DeepSeek Chat'))
  await sleep(250)
  state = await read()
  assert.equal(state.cards[0].scan, '1 model scanned')
  await shot('added')

  // Reopen + Add: defaults to first unused preset (OpenRouter), then switch to Other to reveal custom URL input.
  await page.evaluate(`document.getElementById('provider-add').click()`)
  await sleep(150)
  state = await read()
  assert.equal(state.presetValue, 'https://openrouter.ai/api/v1')
  assert.equal(state.customFieldHidden, true)
  await selectPreset('other')
  state = await read()
  assert.equal(state.customFieldHidden, false)
  assert.equal(state.hintHidden, true)
  assert.equal(await page.evaluate(`document.activeElement.id`), 'provider-base-url')
  await shot('form-other')

  await addCustomProvider('gateway.example/api/v1', 'sk-preview-1111', 'Gateway One')
  state = await read()
  assert.equal(state.statusError, true, 'a base URL without a scheme is refused')
  assert.match(state.status, /Base URL/)
  assert.equal(state.cards.length, 1)

  await addCustomProvider('https://gateway.one.example/v1', 'sk-preview-1111', 'Gateway One')
  state = await read()
  assert.equal(state.formHidden, true, 'adding closes the form')
  assert.equal(state.customFieldHidden, true, 'reset hides the custom base URL field again')
  assert.equal(state.cards.length, 2)
  assert.equal(state.cards[1].name, 'Gateway One')
  assert.equal(state.cards[1].meta, 'gateway.one.example/v1 · key ••••1111')
  assert.equal(state.requested.at(-1).baseUrl, 'https://gateway.one.example/v1', 'auto-scans added custom provider')
  assert.equal(state.requested.at(-1).hasApiKey, true)
  assert.equal(await page.evaluate(`document.getElementById('provider-name').value`), '')
  assert.equal(await page.evaluate(`document.getElementById('provider-base-url').value`), '')
  assert.equal(await page.evaluate(`document.getElementById('provider-api-key').value`), '')
  await recv(modelsFor('https://gateway.one.example/v1', 'one/model-1', 'One Model 1'))
  await sleep(250)

  // Add a manual model on Gateway One.
  await page.evaluate(`document.querySelectorAll('#provider-list .provider-card .provider-add-model')[1].click()`)
  await sleep(120)
  await page.evaluate(`(() => {
    const form = document.querySelector('#provider-list .provider-card .provider-model-form');
    form.querySelector('.provider-manual-id-input').value = 'custom/alpha';
    form.querySelector('.provider-manual-name-input').value = 'Alpha Custom';
    form.querySelector('.provider-manual-save').click();
  })()`)
  await sleep(250)
  state = await read()
  assert.equal(state.cards.length, 2)
  assert.deepEqual(state.cards[1].manualModels, [{ name: 'Alpha Custom', id: 'custom/alpha' }])
  assert.equal(state.cards[1].scan, '1 model scanned · 1 manual')
  await shot('switched')

  // Providers and manual models persist across reload and appear in chat model selector.
  await page.send('Page.reload')
  await sleep(1300)
  for (let i = 0; i < 40; i += 1) {
    if (await page.evaluate('Boolean(window.__mockSocket)')) break
    await sleep(150)
  }
  await batch(HELLO_FRAMES)
  await sleep(300)
  await recv(modelsFor('https://api.deepseek.com/v1', 'deepseek-chat', 'DeepSeek Chat'))
  await recv(modelsFor('https://gateway.one.example/v1', 'one/model-1', 'One Model 1'))
  await sleep(250)

  await page.evaluate(`document.getElementById('composer-model').click()`)
  await sleep(200)
  const menuItems = await page.evaluate(`[...document.querySelectorAll('.model-menu-row:not(.recent) .model-menu-item')].map(btn => ({
    name: btn.querySelector('span > span')?.textContent ?? '',
    provider: btn.querySelector('span > small')?.textContent ?? '',
  }))`)
  assert.deepEqual(menuItems, [
    { name: 'DeepSeek Chat', provider: 'DeepSeek' },
    { name: 'Alpha Custom', provider: 'Gateway One' },
    { name: 'One Model 1', provider: 'Gateway One' },
  ])
  await page.evaluate(`document.querySelectorAll('.model-menu-row:not(.recent) .model-menu-item')[1].click()`)
  await sleep(200)
  state = await read()
  assert.deepEqual(state.configured.at(-1), {
    baseUrl: 'https://gateway.one.example/v1',
    model: 'custom/alpha',
    apiKey: 'sk-preview-1111',
    remember: true,
    manual: true,
    displayName: 'Alpha Custom',
  })

  // Open Settings and remove the manual model + second provider.
  await page.evaluate(`document.getElementById('settings').click()`)
  await sleep(250)
  await page.evaluate(`document.querySelector('#provider-list .provider-manual-remove').click()`)
  await sleep(200)
  await page.evaluate(`document.querySelectorAll('#provider-list .provider-card-remove')[1].click()`)
  await sleep(250)
  state = await read()
  assert.equal(state.cards.length, 1)
  assert.deepEqual(state.cards[0].manualModels, [])
  await shot('removed')
}

async function main() {
  if (!existsSync(join(ROOT, 'extension', 'manifest.json'))) throw new Error(`extension/ not found under ${ROOT}`)
  if (SCENARIO === 'tools' || SCENARIO === 'diary') {
    fixtureServer = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<!doctype html><title>UI preview fixture</title><button>Increment</button><p>Fixture page</p>')
    })
    await new Promise(resolve => fixtureServer.listen(0, '127.0.0.1', resolve))
    fixtureUrl = `http://127.0.0.1:${fixtureServer.address().port}/`
  }
  spawn(EDGE_BIN, [
    `--user-data-dir=${USER_DIR}`,
    `--load-extension=${join(ROOT, 'extension')}`,
    `--remote-debugging-port=${CDP_PORT}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    'about:blank',
  ], { detached: true, stdio: 'ignore' }).unref()

  await waitForCdp()
  const target = (await (await fetch(`${CDP}/json`)).json()).find(item => item.type === 'page')
  if (!target) throw new Error('no page target')
  const page = await connect(target.webSocketDebuggerUrl)
  await page.send('Page.enable')
  await page.send('Runtime.enable')
  await page.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 940, deviceScaleFactor: 2, mobile: false })
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: MOCK_BRIDGE })

  await page.send('Page.navigate', { url: `chrome-extension://${extensionId}/sidepanel/index.html` })
  await sleep(1300)
  // The background worker flags the one-time disclaimer on install/reload;
  // clear it here so every scenario starts from an already-dismissed notice.
  // Every scenario except `providers` starts from an already-configured setup:
  // a saved provider whose base URL matches the companion's hello.
  const seededProviders = SCENARIO === 'providers'
    ? []
    : [{ id: 'prov-preview', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-preview-key' }]
  await page.evaluate(`chrome.storage.local.set({ 'crazyagent.settings': ${JSON.stringify(settings)}, 'crazyagent.disclaimerPending': false, 'crazyagent.providers': ${JSON.stringify(seededProviders)} })`)
  await page.send('Page.reload')
  await sleep(1600)
  for (let i = 0; i < 40; i += 1) {
    if (await page.evaluate('Boolean(window.__mockSocket)')) break
    await sleep(150)
  }

  const shotFormat = process.env.SHOT_FORMAT ?? 'png'
  const shot = async (name, bringFront = true, waitMs = 250) => {
    // bringToFront can drop synthetic CDP hover; hover-state shots skip it.
    if (bringFront) await page.send('Page.bringToFront').catch(() => {})
    if (waitMs > 0) await sleep(waitMs)
    const params = shotFormat === 'jpeg'
      ? { format: 'jpeg', quality: 86, fromSurface: true, captureBeyondViewport: false }
      : { format: 'png', fromSurface: true, captureBeyondViewport: false }
    const { data } = await page.send('Page.captureScreenshot', params)
    const path = join(OUT, `${SCENARIO}-${name}.${shotFormat}`)
    writeFileSync(path, Buffer.from(data, 'base64'))
    log('wrote', path)
  }

  const setWidth = async width => {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 940, deviceScaleFactor: 2, mobile: false })
    await sleep(300)
  }

  const setTheme = async theme => {
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
    await sleep(250)
  }

  if (SCENARIO === 'empty') {
    await page.evaluate(`window.__mockBatch(${JSON.stringify(HELLO_FRAMES)})`)
    await sleep(400)
    await shot('dark')
    await setTheme('light')
    await shot('light')
  } else if (SCENARIO === 'replaced') {
    // A second side panel took the bridge's single UI slot and evicted this
    // one. The panel must say what happened and must not reconnect: a
    // reconnect evicts the new owner, which evicts this one, forever.
    await page.evaluate(`window.__mockBatch(${JSON.stringify(HELLO_FRAMES)})`)
    await sleep(400)
    await page.evaluate(`window.__mockSocket.__previewId = 'before-drop'`)
    assert.equal(await page.evaluate(`window.__mockDrop(4000, 'replaced by another side panel')`), true)
    await sleep(400)
    const replacedState = await page.evaluate(`(() => ({
      bannerHidden: document.getElementById('banner').classList.contains('hidden'),
      banner: document.getElementById('banner-text').textContent,
      action: document.getElementById('banner-action').textContent,
      status: document.getElementById('status-text').textContent,
      phase: document.getElementById('activity-phase').textContent,
    }))()`)
    assert.equal(replacedState.bannerHidden, false)
    assert.match(replacedState.banner, /Another crazyAgent panel took over the bridge/)
    assert.doesNotMatch(replacedState.banner, /npm run dev/)
    assert.equal(replacedState.action, 'Reconnect')
    assert.equal(replacedState.status, 'Replaced by another panel')
    assert.equal(replacedState.phase, 'Replaced by another panel')
    await shot('dark')
    await sleep(3_200)
    const sameSocket = await page.evaluate(`Boolean(window.__mockSocket && window.__mockSocket.__previewId === 'before-drop')`)
    assert.equal(sameSocket, true, 'a replaced panel must not reconnect and fight for the slot')
  } else if (SCENARIO === 'live') {
    await playTurn(page, { stopAfter: 'step2-running', verbose: true })
    await shot('dark')
  } else if (SCENARIO === 'waiting') {
    const { recv, batch } = makePage(page)
    await batch(HELLO_FRAMES)
    await sleep(300)
    await sendPrompt(page, 'Think before answering.')
    await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 1, attemptId: 'waiting' })
    await sleep(320)
    const waiting = await page.evaluate(`(() => {
      const loader = document.querySelector('.activity-step.running .thinking-wait');
      if (!loader) return null;
      return {
        visible: loader.getClientRects().length > 0,
        label: loader.textContent,
        ball: document.querySelector('.thinking-ball, .thinking-ball-scene') !== null,
      };
    })()`)
    assert.deepEqual(waiting, { visible: true, label: 'gathering thoughts', ball: false })
    await shot('dark')
    await recv({ v: 1, type: 'chat.activity', kind: 'reasoning', text: 'The first streamed thought.' })
    await assertVisibleReasoning(page, '.activity-step.running .activity-entry.reasoning.streaming', 'The first streamed thought.')
    // It leaves by fading and shrinking, then is removed.
    assert.equal(await page.evaluate(`document.querySelectorAll('.thinking-wait:not(.leaving)').length`), 0)
    // A stalled headless compositor freezes the fade at its first frame, so the
    // .finished -> remove() path never runs; finish the animation to test that
    // removal deterministically (the fade itself is sampled by the glide probe).
    await page.evaluate(`(() => { for (const a of document.getAnimations()) { try { a.finish() } catch {} } })()`)
    await sleep(MOTION_SETTLE_MS)
    assert.equal(await page.evaluate(`document.querySelector('.thinking-wait') === null`), true)

    // Each new line grows the row over several frames instead of jumping a whole line,
    // and the new words fade in.
    const row = '.activity-step.running .activity-entry.reasoning.streaming'
    const growth = page.evaluate(`(async () => {
      const seen = [];
      const end = performance.now() + 3000;
      while (performance.now() < end) {
        const node = document.querySelector(${JSON.stringify(row)});
        const chunk = node?.querySelector('.stream-chunk:last-child');
        seen.push([node ? node.getBoundingClientRect().height : 0, chunk ? Number(getComputedStyle(chunk).opacity) : 1]);
        await new Promise(requestAnimationFrame);
      }
      return seen;
    })()`)
    for (let line = 1; line <= 4; line += 1) {
      await recv({ v: 1, type: 'chat.activity', kind: 'reasoning', text: `\nLine ${line} of the streamed reasoning keeps going.` })
      await sleep(300)
    }
    const frames = await growth
    const heights = frames.map(([height]) => height)
    const steps = heights.slice(1).map((height, index) => Math.abs(height - heights[index]))
    assert.ok(heights.at(-1) - heights[0] >= 90, `row should grow by four lines: ${heights[0]} → ${heights.at(-1)}`)
    assert.ok(Math.max(...steps) < 6, `row should glide, largest frame jump ${Math.max(...steps)}px`)
    assert.ok(heights.every((height, index) => index === 0 || height >= heights[index - 1] - 0.5), 'row never shrinks while streaming')
    const accel = steps.slice(1).map((step, index) => Math.abs(step - steps[index]))
    log('stream glide', JSON.stringify({ grewPx: Math.round(heights.at(-1) - heights[0]), maxFramePx: Math.max(...steps).toFixed(2), maxFrameChangePx: Math.max(...accel).toFixed(2), frames: steps.length }))
    assert.ok(frames.some(([, opacity]) => opacity > 0.05 && opacity < 0.95), 'new words should fade in')

    // A long thought keeps the step's own scroll box at its newest line.
    for (let line = 5; line <= 14; line += 1) {
      await recv({ v: 1, type: 'chat.activity', kind: 'reasoning', text: `\nLine ${line} of the streamed reasoning keeps going.` })
      await sleep(40)
    }
    // The glide may trail the stream, but it catches up and ends on the newest line.
    const body = await page.evaluate(`(async () => {
      const body = document.querySelector('.activity-step.running .step-body');
      const end = performance.now() + 8000;
      while (performance.now() < end && document.querySelector('.activity-entry.gliding')) await new Promise(requestAnimationFrame);
      return { overflow: body.scrollHeight > body.clientHeight, gap: body.scrollHeight - body.scrollTop - body.clientHeight, gliding: document.querySelector('.gliding') !== null };
    })()`)
    assert.equal(body.gliding, false, 'the glide finishes')
    assert.ok(body.overflow && body.gap < 2, `step body should follow its newest line: ${JSON.stringify(body)}`)
    await shot('streaming')
    await recv({ v: 1, type: 'chat.tool_call', callId: 'after-thought', name: 'browser_screenshot', args: '{}' })
    assert.equal(await page.evaluate(`document.querySelectorAll('.stream-chunk').length`), 0, 'finished text is plain again')
    assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('.activity-step.running .step-icon')).color`), 'rgb(255, 195, 0)', 'running icon is yellow')
  } else if (SCENARIO === 'motion') {
    const { recv, batch } = makePage(page)
    await batch(HELLO_FRAMES)
    await sleep(300)
    const sample = (selector, read, ms = 260) => page.evaluate(`(async () => {
      const seen = [];
      const end = performance.now() + ${ms};
      while (performance.now() < end) {
        const node = document.querySelector(${JSON.stringify(selector)});
        seen.push(node ? (${read})(node) : null);
        await new Promise(requestAnimationFrame);
      }
      return seen;
    })()`)
    const distinct = values => new Set(values.filter(value => value !== null)).size
    const YELLOW = 'rgb(255, 195, 0)'
    const titleColor = () => page.evaluate(`getComputedStyle(document.querySelector('.activity-step.running .step-title')).color`)

    // Default mode: compact scrolling ticker (3-4 yellow rows visible, top/bottom gradient fade, no bodies).
    assert.equal(await page.evaluate(`document.querySelector('.app').classList.contains('verbose-activity')`), false)
    await sendPrompt(page, 'Track 5 compact actions')
    for (let s = 1; s <= 4; s += 1) {
      await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: s, attemptId: `c-${s}` })
      await sleep(80)
      await recv({ v: 1, type: 'chat.tool_call', callId: `c-call-${s}`, name: s % 2 === 0 ? 'browser_read_text' : 'browser_click', args: s % 2 === 0 ? '{}' : '{"label":"12"}' })
      await sleep(80)
      await recv({ v: 1, type: 'chat.tool_result', callId: `c-call-${s}`, ok: true, text: s % 2 === 0 ? 'Read the page cleanly' : 'clicked #12 Submit · changed' })
    }
    await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 5, attemptId: 'c-5' })
    await sleep(80)
    await recv({ v: 1, type: 'chat.tool_call', callId: 'c-call-5', name: 'browser_screenshot', args: '{}' })
    await sleep(500)
    const compact = await page.evaluate(`(() => {
      const stepsEl = document.querySelector('.agent-turn.running .agent-turn-steps');
      const style = getComputedStyle(stepsEl);
      const bodies = [...stepsEl.querySelectorAll('.step-body')].map(node => getComputedStyle(node).display);
      const titleColors = [...stepsEl.querySelectorAll('.step-title')].map(node => getComputedStyle(node).color);
      const iconColors = [...stepsEl.querySelectorAll('.step-icon')].map(node => getComputedStyle(node).color);
      return {
        height: Math.round(stepsEl.getBoundingClientRect().height),
        scrolling: stepsEl.classList.contains('ticker-scrolling'),
        scrollTop: Math.round(stepsEl.scrollTop),
        mask: style.maskImage || style.webkitMaskImage || '',
        bodies,
        titleColors,
        iconColors,
      };
    })()`)
    assert.ok(compact.height <= 136, `compact ticker height stays bounded (${compact.height})`)
    assert.equal(compact.scrolling, true, 'compact ticker enables scroll fade when 5 steps exceed 3-4 rows')
    assert.ok(compact.scrollTop > 0, `compact ticker scrolls to newest row (${compact.scrollTop})`)
    assert.match(compact.mask, /linear-gradient/, 'compact ticker applies top/bottom fade mask')
    assert.equal(compact.bodies.every(d => d === 'none'), true, 'compact ticker keeps all step bodies collapsed')
    assert.equal(compact.titleColors.every(c => c === YELLOW), true, `compact ticker keeps all step titles yellow: ${compact.titleColors}`)
    assert.equal(compact.iconColors.every(c => c === YELLOW), true, `compact ticker keeps all step icons yellow: ${compact.iconColors}`)
    await shot('compact-ticker')

    // Finishing the compact turn still lets clicking the summary inspect expanded steps.
    await recv({ v: 1, type: 'chat.done', text: 'Compact complete.', timings: { totalMs: 900 }, sessionId: 'session-compact' })
    await recv({ v: 1, type: 'status', status: 'idle' })
    await sleep(250)
    await page.evaluate(`document.querySelector('.agent-turn .agent-turn-summary').click()`)
    await sleep(250)
    await page.evaluate(`document.querySelector('.agent-turn .step-head').click()`)
    await sleep(200)
    assert.notEqual(await page.evaluate(`getComputedStyle(document.querySelector('.agent-turn .step-body')).display`), 'none', 'finished compact turn expands details on click')

    // Clear Turn 1 cleanly and turn Verbose live activity ON to verify full detail mode & motion.
    await page.evaluate(`document.getElementById('new-chat').click()`)
    await sleep(500)
    await page.evaluate(`document.getElementById('settings').click()`)
    await sleep(200)
    assert.equal(await page.evaluate(`document.querySelector('#setting-verbose-activity [data-verbose="false"]').getAttribute('aria-pressed')`), 'true')
    await page.evaluate(`document.querySelector('#setting-verbose-activity [data-verbose="true"]').click()`)
    assert.equal(await page.evaluate(`document.querySelector('#setting-verbose-activity [data-verbose="true"]').getAttribute('aria-pressed')`), 'true')
    assert.equal(await page.evaluate(`document.querySelector('.app').classList.contains('verbose-activity')`), true)
    await page.evaluate(`document.getElementById('settings-close').click()`)
    await sleep(250)

    await sendPrompt(page, 'Show me the motion.')

    // Step arrival grows from nothing instead of popping.
    const arriving = sample('.activity-step', `node => Math.round(node.getBoundingClientRect().height)`)
    await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 1, attemptId: 'motion' })
    const stepHeights = await arriving
    assert.ok(distinct(stepHeights) >= 3, `step should grow in: ${stepHeights}`)
    await sleep(MOTION_SETTLE_MS)
    assert.equal(await titleColor(), YELLOW, 'thinking label is the highlight yellow')

    // The waiting row fades out rather than vanishing, and the feed keeps it until then.
    const leaving = sample('.thinking-wait', `node => Number(getComputedStyle(node).opacity).toFixed(2)`)
    await recv({ v: 1, type: 'chat.activity', kind: 'reasoning', text: 'A thought.' })
    const waitOpacity = await leaving
    assert.ok(distinct(waitOpacity) >= 3, `waiting row should fade: ${waitOpacity}`)
    await sleep(MOTION_SETTLE_MS)
    assert.equal(await page.evaluate(`document.querySelector('.thinking-wait') === null`), true)

    // A label change crossfades, and the DOM has the new words at once.
    const ghosts = sample('.motion-ghost', `node => Number(getComputedStyle(node).opacity).toFixed(2)`, 200)
    await recv({ v: 1, type: 'chat.tool_call', callId: 'motion-1', name: 'browser_screenshot', args: '{}' })
    assert.equal(await page.evaluate(`document.querySelector('.activity-step.running .step-title').textContent`), 'Taking a screenshot…')
    const ghostOpacity = await ghosts
    assert.ok(distinct(ghostOpacity) >= 2, `old label should fade: ${ghostOpacity}`)
    await sleep(MOTION_SETTLE_MS)
    assert.equal(await page.evaluate(`document.querySelectorAll('.motion-ghost').length`), 0, 'ghosts clean up')
    assert.equal(await titleColor(), YELLOW, 'tool label is the highlight yellow')
    await shot('action-label')

    // A finished step collapses by shrinking, and its label leaves yellow.
    await recv({ v: 1, type: 'chat.tool_result', callId: 'motion-1', ok: true, text: 'Captured the page' })
    const collapsing = sample('.activity-step .step-body', `node => Math.round(node.getBoundingClientRect().height)`)
    await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 2, attemptId: 'motion-2' })
    const bodyHeights = await collapsing
    assert.ok(distinct(bodyHeights) >= 3, `step body should shrink: ${bodyHeights}`)
    await sleep(MOTION_SETTLE_MS)
    assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('.activity-step .step-body')).display`), 'none')
    assert.notEqual(await page.evaluate(`getComputedStyle(document.querySelector('.activity-step.collapsed .step-title')).color`), YELLOW)

    // Reopening does not replay row entrances inside the step.
    await page.evaluate(`document.querySelector('.activity-step.collapsed .step-head').click()`)
    await sleep(MOTION_SETTLE_MS)
    assert.equal(await page.evaluate(`document.querySelector('.activity-step .activity-entry').getAnimations().length`), 0)

    // A .hidden overlay stays on screen while it fades, and cannot be clicked meanwhile.
    await page.evaluate(`document.getElementById('settings').click()`)
    await sleep(MOTION_SETTLE_MS)
    const closing = sample('#settings-modal', `node => Number(getComputedStyle(node).opacity).toFixed(2)`)
    await page.evaluate(`document.getElementById('settings-modal').classList.add('hidden')`)
    const modalOpacity = await closing
    assert.ok(distinct(modalOpacity) >= 3, `modal should fade: ${modalOpacity}`)
    assert.equal(await page.evaluate(`getComputedStyle(document.getElementById('settings-modal')).display`), 'none')
    await page.evaluate(`document.getElementById('settings-modal').classList.remove('hidden')`)
    await page.evaluate(`document.getElementById('settings-modal').classList.add('hidden')`)

    // Ending the turn collapses the steps; the saved chat carries no motion leftovers.
    const ending = sample('.agent-turn-steps', `node => Math.round(node.getBoundingClientRect().height)`)
    await recv({ v: 1, type: 'chat.activity', kind: 'tool-call-delta', id: 'late', name: 'browser_click', argumentsDelta: '{}' })
    await recv({ v: 1, type: 'chat.done', text: 'All done.', timings: { totalMs: 1200 }, sessionId: 'session-motion' })
    const stepsHeights = await ending
    assert.ok(distinct(stepsHeights) >= 3, `turn should collapse: ${stepsHeights}`)
    await sleep(MOTION_SETTLE_MS)
    assert.equal(await page.evaluate(`document.querySelectorAll('.feed-ghost, .motion-ghost, .leaving').length`), 0)
    await shot('finished')

    // On an open chat page, the top-right 2x2 four-dots button collapses to a pill and toggles leftward on click.
    assert.equal(await page.evaluate(`document.getElementById('utilities-toggle').getAttribute('aria-expanded')`), 'false')
    assert.ok(await page.evaluate(`document.querySelector('.top-actions-tray').getBoundingClientRect().width`) <= 1, 'utility tray starts collapsed on an open chat')
    await page.evaluate(`document.getElementById('utilities-toggle').click()`)
    await sleep(340)
    assert.equal(await page.evaluate(`document.querySelector('.app').classList.contains('utilities-open')`), true)
    assert.equal(await page.evaluate(`document.getElementById('utilities-toggle').getAttribute('aria-expanded')`), 'true')
    assert.ok(await page.evaluate(`document.querySelector('.top-actions-tray').getBoundingClientRect().width`) > 100, 'utility tray expands leftward')
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.top-actions-items > button')].map(btn => btn.id)`), ['settings', 'diary', 'history', 'new-chat'])
    await page.evaluate(`document.getElementById('utilities-toggle').click()`)
    await sleep(340)
    assert.equal(await page.evaluate(`document.querySelector('.app').classList.contains('utilities-open')`), false)
    assert.equal(await page.evaluate(`document.getElementById('utilities-toggle').getAttribute('aria-expanded')`), 'false')
    assert.ok(await page.evaluate(`document.querySelector('.top-actions-tray').getBoundingClientRect().width`) <= 1, 'utility tray collapses on second click')
    await page.evaluate(`document.getElementById('utilities-toggle').click()`)
    await sleep(340)

    // Clearing the chat fades the old feed out and ripples #new-chat; the saved copy has no ghost in it.
    const clearing = sample('.feed-ghost', `node => Number(getComputedStyle(node).opacity).toFixed(2)`)
    const chatRippling = sample('.new-chat-ripple', `node => {
      const r = node.getBoundingClientRect();
      return {
        w: Math.round(r.width),
        top: Math.round(r.top),
        right: Math.round(r.right),
        vw: window.innerWidth,
        opacity: Number(getComputedStyle(node).opacity).toFixed(2),
      };
    }`, 420)
    await page.evaluate(`document.getElementById('new-chat').click()`)
    const [feedOpacity, chatRippleFrames] = await Promise.all([clearing, chatRippling])
    assert.ok(distinct(feedOpacity) >= 3, `old feed should fade: ${feedOpacity}`)
    const chatRippleHits = chatRippleFrames.filter(Boolean)
    assert.ok(distinct(chatRippleHits.map(f => f.w)) >= 3, `new-chat ripple should expand: ${JSON.stringify(chatRippleHits)}`)
    const chatRippleMaxW = Math.max(...chatRippleHits.map(f => f.w))
    const chatRippleMinTop = Math.min(...chatRippleHits.map(f => f.top))
    const chatRippleMaxRight = Math.max(...chatRippleHits.map(f => f.right))
    assert.ok(chatRippleMaxW > 34 && chatRippleMaxW <= 90, `ripple should stay localized: maxW=${chatRippleMaxW}`)
    assert.ok(chatRippleMinTop >= -2, `ripple should not clip top: minTop=${chatRippleMinTop}`)
    assert.ok(chatRippleMaxRight <= chatRippleHits[0].vw + 2, `ripple should not clip right: maxRight=${chatRippleMaxRight} vw=${chatRippleHits[0].vw}`)
    await sleep(540)
    assert.equal(await page.evaluate(`document.querySelectorAll('.feed-ghost').length`), 0, 'feed ghost cleans up')
    assert.equal(await page.evaluate(`document.querySelectorAll('.new-chat-ripple').length`), 0, 'new-chat ripple cleans up')

    // Clicking #new-chat while already on the new-chat page still gives the same ripple.
    await page.send('Page.bringToFront').catch(() => {})
    await page.evaluate(`document.getElementById('new-chat').click()`)
    await sleep(100)
    await shot('new-chat-ripple', false, 0)
    await sleep(480)

    const emptyRippling = sample('.new-chat-ripple', `node => {
      const r = node.getBoundingClientRect();
      return { w: Math.round(r.width), opacity: Number(getComputedStyle(node).opacity).toFixed(2) };
    }`, 420)
    await page.evaluate(`document.getElementById('new-chat').click()`)
    const emptyRippleHits = (await emptyRippling).filter(Boolean)
    assert.ok(distinct(emptyRippleHits.map(f => f.w)) >= 3, `empty-page new-chat ripple should expand: ${JSON.stringify(emptyRippleHits)}`)
    const emptyRippleMaxW = Math.max(...emptyRippleHits.map(f => f.w))
    assert.ok(emptyRippleMaxW > 34 && emptyRippleMaxW <= 90, `empty-page ripple should stay localized: maxW=${emptyRippleMaxW}`)
    await sleep(540)
    assert.equal(await page.evaluate(`document.querySelectorAll('.new-chat-ripple').length`), 0, 'empty-page ripple cleans up')

    // Rapid clicks spawn overlapping ripples and clean up cleanly.
    await page.evaluate(`document.getElementById('new-chat').click()`)
    await sleep(80)
    await page.evaluate(`document.getElementById('new-chat').click()`)
    assert.ok(await page.evaluate(`document.querySelectorAll('.new-chat-ripple').length`) >= 2, 'rapid clicks spawn overlapping ripples')
    await sleep(620)
    assert.equal(await page.evaluate(`document.querySelectorAll('.new-chat-ripple').length`), 0, 'rapid-click ripples clean up')

    // Reduced motion swaps the expanding ring for a brief yellow confirmation highlight.
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await sleep(50)
    await page.evaluate(`document.getElementById('new-chat').click()`)
    assert.equal(await page.evaluate(`document.querySelectorAll('.new-chat-ripple').length`), 0, 'reduced motion skips ripple element')
    assert.equal(await page.evaluate(`document.getElementById('new-chat').classList.contains('new-chat-confirmed')`), true, 'reduced motion flashes confirmed ring')
    await sleep(320)
    assert.equal(await page.evaluate(`document.getElementById('new-chat').classList.contains('new-chat-confirmed')`), false, 'reduced motion ring clears')
    // On the new-chat page, clearing utilities-open or clicking the toggle leaves the tray expanded.
    await page.evaluate(`document.getElementById('activity-empty').click()`)
    assert.equal(await page.evaluate(`document.querySelector('.app').classList.contains('utilities-open')`), false)
    assert.equal(await page.evaluate(`document.getElementById('utilities-toggle').getAttribute('aria-expanded')`), 'true')
    assert.ok(await page.evaluate(`document.querySelector('.top-actions-tray').getBoundingClientRect().width`) > 100, 'utility tray stays open on new-chat page')
    await page.evaluate(`document.getElementById('utilities-toggle').click()`)
    assert.equal(await page.evaluate(`document.getElementById('utilities-toggle').getAttribute('aria-expanded')`), 'true')
    assert.ok(await page.evaluate(`document.querySelector('.top-actions-tray').getBoundingClientRect().width`) > 100, 'toggle click keeps new-chat toolbar expanded')

    log('motion samples', JSON.stringify({ stepHeights, waitOpacity, ghostOpacity, bodyHeights, modalOpacity, stepsHeights, feedOpacity, chatRippleWidths: chatRippleHits.map(f => f.w), emptyRippleWidths: emptyRippleHits.map(f => f.w) }))
  } else if (SCENARIO === 'answer') {
    const { recv, batch } = makePage(page)
    await batch(HELLO_FRAMES)
    await sleep(300)
    const answerView = () => page.evaluate(`(() => {
      const feed = document.getElementById('activity-log');
      const answers = feed.querySelectorAll('.activity-answer');
      const answer = answers[answers.length - 1];
      const f = feed.getBoundingClientRect();
      const a = answer.getBoundingClientRect();
      return {
        answerTop: Math.round(a.top - f.top),
        answerBottom: Math.round(a.bottom - f.top),
        feedHeight: Math.round(f.height),
        fromBottom: Math.round(feed.scrollHeight - feed.scrollTop - feed.clientHeight),
      };
    })()`)
    const playAnswer = async (turn, text) => {
      await sendPrompt(page, `Question ${turn}`)
      await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn, step: 1, attemptId: `answer-${turn}` })
      for (let line = 1; line <= 12; line += 1) {
        await recv({ v: 1, type: 'chat.activity', kind: 'reasoning', text: `Reasoning line ${line} before answering.\n` })
      }
      await recv({ v: 1, type: 'chat.done', text, timings: { totalMs: 2000 }, sessionId: 'session-answer' })
      await recv({ v: 1, type: 'status', status: 'idle' })
      await sleep(1_500)
      return answerView()
    }
    const long = Array.from({ length: 40 }, (_, index) => `Paragraph ${index + 1} of a long answer that does not fit on one screen.`).join('\n\n')
    const longView = await playAnswer(1, `DONE The first line of the long answer.\n\n${long}`)
    await shot('long')
    assert.ok(longView.answerBottom > longView.feedHeight, `the long answer is taller than the view: ${JSON.stringify(longView)}`)
    assert.ok(longView.answerTop >= 64 && longView.answerTop <= 88, `a long answer rests at its top below the top fade: ${JSON.stringify(longView)}`)
    const shortView = await playAnswer(2, 'DONE A short answer.')
    assert.equal(shortView.fromBottom, 0, `a short answer ends at the bottom: ${JSON.stringify(shortView)}`)
    assert.ok(shortView.answerTop >= 0 && shortView.answerBottom <= shortView.feedHeight, `the short answer is fully in view: ${JSON.stringify(shortView)}`)
    await shot('short')
    log('answer anchor', JSON.stringify({ longView, shortView }))
  } else if (SCENARIO === 'wait') {
    const { recv, batch } = makePage(page)
    await batch(HELLO_FRAMES)
    await sleep(300)
    await sendPrompt(page, 'Wait a few seconds.')
    const read = () => page.evaluate(`({
      title: document.querySelector('.activity-step:last-child .step-title')?.textContent,
      row: document.querySelector('.activity-step:last-child .activity-entry.tool .activity-text')?.textContent,
      phase: document.getElementById('activity-phase').textContent,
      color: getComputedStyle(document.querySelector('.activity-step:last-child .step-title')).color,
      icon: getComputedStyle(document.querySelector('.activity-step:last-child .step-icon')).color,
    })`)
    await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 1, attemptId: 'wait-1' })
    await recv({ v: 1, type: 'chat.tool_call', callId: 'wait-ms', name: 'browser_wait_for', args: '{"ms":3000}' })
    const start = await read()
    assert.deepEqual({ title: start.title, phase: start.phase }, { title: 'Wait 3s', phase: 'Wait 3s…' })
    assert.equal(await page.evaluate(`document.querySelector('.activity-step:last-child .step-icon use').getAttribute('href')`), '#icon-step-wait', 'a wait step wears the stopwatch icon')
    const rowShown = () => page.evaluate(`document.querySelector('.activity-step:last-child .activity-entry.tool')?.getClientRects().length > 0`)
    assert.equal(await rowShown(), false, 'no subtext while waiting')
    await sleep(MOTION_SETTLE_MS)
    assert.equal((await read()).color, 'rgb(255, 195, 0)', 'the countdown is the running label')
    assert.equal((await read()).icon, 'rgb(255, 195, 0)', 'the running icon is yellow too')
    await shot('counting')
    await sleep(1_100)
    const later = await read()
    assert.deepEqual({ title: later.title, phase: later.phase }, { title: 'Wait 2s', phase: 'Wait 2s…' })
    await recv({ v: 1, type: 'chat.tool_result', callId: 'wait-ms', ok: true, text: 'waited for ms 3000 · found after 3004ms' })
    assert.equal((await read()).title, 'Done')
    assert.equal(await rowShown(), false, 'a finished wait says only Done')
    await sleep(1_100)
    assert.equal((await read()).title, 'Done', 'the countdown stopped with the result')

    await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 2, attemptId: 'wait-2' })
    await recv({ v: 1, type: 'chat.tool_call', callId: 'wait-text', name: 'browser_wait_for', args: '{"text":"Saved"}' })
    assert.equal((await read()).title, 'Wait for “Saved”')
    await recv({ v: 1, type: 'chat.tool_result', callId: 'wait-text', ok: true, text: 'waited for text "Saved" · found after 812ms' })
    assert.equal((await read()).title, 'Done')

    await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 3, attemptId: 'wait-3' })
    await recv({ v: 1, type: 'chat.tool_call', callId: 'wait-stop', name: 'browser_wait_for', args: '{"ms":20000}' })
    assert.equal((await read()).title, 'Wait 20s')
    await recv({ v: 1, type: 'chat.done', text: 'Done.', timings: { totalMs: 5000 }, sessionId: 'session-wait' })
    await recv({ v: 1, type: 'status', status: 'idle' })
    const titleAtEnd = await page.evaluate(`document.querySelector('.activity-step:last-child .step-title').textContent`)
    await sleep(1_100)
    assert.equal(await page.evaluate(`document.querySelector('.activity-step:last-child .step-title').textContent`), titleAtEnd, 'an ended turn stops counting')
    await sleep(MOTION_SETTLE_MS)
    await shot('finished')
  } else if (SCENARIO === 'states') {
    await playTurn(page)
    await sleep(300)
    await shot('finished')
    await page.evaluate(`document.querySelector('.agent-turn-summary').click()`)
    await page.evaluate(`document.querySelector('.activity-step .step-head').click()`)
    await sleep(250)
    await shot('step-expanded')
    await page.evaluate(`document.getElementById('new-chat').click()`)
    await sleep(300)
    await shot('new-chat')
  } else if (SCENARIO === 'rail') {
    // Prompt rail: narrow horizontal dashes at the right edge; hovering a dash
    // widens it and opens the past-prompts popup, with dash/row hover sync.
    // RAIL_ASSERT=0 measures and shoots the old UI as a baseline.
    const assertRail = process.env.RAIL_ASSERT !== '0'
    // The headless compositor can freeze opacity transitions mid-fade; the
    // product's reduced-motion path makes every state settle instantly.
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    const { batch } = makePage(page)
    await batch(HELLO_FRAMES)
    await sleep(300)
    const railPrompts = [
      'tell me all new changes',
      'tell me the changes in simple words',
      'what do i still gotta do before calling notifications fully ready?',
    ]
    for (const text of railPrompts) {
      await sendPrompt(page, text)
      await finishPrompt(page, 'session-preview0001', `DONE: ${text} ${'Here is a fairly long answer line to give the feed some height. '.repeat(12)}`)
    }
    await sleep(400)
    const measureRail = () => page.evaluate(`(() => {
      const box = el => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } };
      const rail = document.getElementById('prompt-rail');
      const dots = [...document.querySelectorAll('#prompt-rail-list > button')];
      const popup = document.getElementById('prompt-rail-popup');
      const rows = popup ? [...popup.querySelectorAll('button')] : [];
      return {
        railHidden: rail.classList.contains('hidden'),
        railBox: box(rail),
        dots: dots.map(d => ({ box: box(d), bg: getComputedStyle(d).backgroundColor, active: d.classList.contains('active'), hover: d.classList.contains('hover') })),
        popup: popup ? { box: box(popup), opacity: getComputedStyle(popup).opacity, pointerEvents: getComputedStyle(popup).pointerEvents,
          rows: rows.map(r => ({ box: box(r), text: r.textContent, active: r.classList.contains('active'), hover: r.classList.contains('hover'), color: getComputedStyle(r).color })) } : null,
        feedTop: Math.round(document.getElementById('activity-log').getBoundingClientRect().top),
        firstTurnTop: Math.round(document.querySelector('.activity-turn')?.getBoundingClientRect().top ?? 0),
        vw: window.innerWidth,
        feedPadRight: parseFloat(getComputedStyle(document.getElementById('activity-log')).paddingRight),
      };
    })()`)
    const rest = await measureRail()
    log('rail rest:', JSON.stringify(rest))
    await shot('rest')
    if (assertRail) {
      assert.equal(rest.railHidden, false)
      assert.equal(rest.dots.length, railPrompts.length)
      assert.ok(rest.railBox.x + rest.railBox.w >= rest.vw - 10, 'rail sits at the right edge')
      assert.ok(rest.feedPadRight >= 40, 'chat text keeps a gutter clear of the rail')
      assert.ok(rest.dots.every(d => d.box.x > rest.vw - rest.feedPadRight), 'dashes never sit over the chat text')
      for (const dot of rest.dots) {
        assert.ok(dot.box.w > dot.box.h, 'dashes are horizontal')
        assert.ok(dot.box.w <= 18 && dot.box.h <= 5, 'dashes are very not wide')
      }
      assert.equal(rest.dots.at(-1).active, true, 'bottom turn is active at rest')
      assert.equal(rest.dots.at(-1).bg, 'rgb(255, 195, 0)', 'active dash keeps the yellow accent')
      assert.ok(rest.popup && rest.popup.opacity === '0', 'popup hidden at rest')
    }
    const move = (x, y) => page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    const middle = rest.dots[1].box
    await move(middle.x + middle.w / 2, middle.y + middle.h / 2)
    await sleep(350)
    const hoverDash = await measureRail()
    log('rail hover-dash:', JSON.stringify(hoverDash))
    // The headless compositor can freeze fades mid-flight; settle them so the
    // screenshots show the true end state.
    const settle = async () => {
      await page.evaluate(`(() => { for (const a of document.getAnimations()) { try { a.finish() } catch {} } })()`)
      await sleep(120)
    }
    // Captures drop synthetic CDP hover, so the design shots freeze the exact
    // open-state styles inline; the real hover contract is asserted above.
    const freezeHover = (dotIndex, rowIndex) => page.evaluate(`(() => {
      const popup = document.getElementById('prompt-rail-popup');
      popup.style.opacity = '1'; popup.style.pointerEvents = 'auto'; popup.style.transform = 'translate(0, -50%)';
      document.querySelectorAll('#prompt-rail-list > button')[${dotIndex}].classList.add('hover');
      document.querySelectorAll('#prompt-rail-popup > button')[${rowIndex}].classList.add('hover');
    })()`)
    const unfreeze = () => page.evaluate(`(() => {
      const popup = document.getElementById('prompt-rail-popup');
      popup.style.opacity = ''; popup.style.pointerEvents = ''; popup.style.transform = '';
      for (const el of document.querySelectorAll('#prompt-rail .hover')) el.classList.remove('hover');
    })()`)
    await freezeHover(1, 1)
    await settle()
    await shot('hover-dash', false)
    await unfreeze()
    if (assertRail) {
      assert.ok(hoverDash.popup && hoverDash.popup.opacity === '1', 'popup opens on dash hover')
      assert.equal(hoverDash.popup.pointerEvents, 'auto', 'popup takes clicks while open')
      assert.deepEqual(hoverDash.popup.rows.map(r => r.text), railPrompts)
      assert.ok(hoverDash.dots[1].box.w >= rest.dots[1].box.w + 6, 'hovered dash widens')
      assert.equal(hoverDash.popup.rows[1].hover, true, 'popup row syncs with hovered dash')
      assert.equal(hoverDash.dots.at(-1).bg, 'rgb(255, 195, 0)', 'active dash stays yellow while open')
      assert.equal(hoverDash.popup.rows.at(-1).active, true, 'active row highlighted in the popup')
    }
    if (hoverDash.popup) {
      // Headless screenshots can drop synthetic hover; re-hover the dash and
      // re-measure the row boxes while the popup is open before walking on.
      const rehover = async () => {
        await move(middle.x + middle.w / 2, middle.y + middle.h / 2)
        await sleep(250)
        return measureRail()
      }
      const reopened = await rehover()
      const row = reopened.popup.rows[0].box
      await move(row.x + row.w / 2, row.y + row.h / 2)
      await sleep(350)
      const hoverRow = await measureRail()
      log('rail hover-row:', JSON.stringify(hoverRow))
      await freezeHover(0, 0)
      await settle()
      await shot('hover-row', false)
      await unfreeze()
      if (assertRail) {
        assert.equal(hoverRow.popup.opacity, '1', 'popup stays open while moving onto it')
        assert.equal(hoverRow.dots[0].hover, true, 'dash syncs with hovered row')
        assert.ok(hoverRow.dots[0].box.w >= rest.dots[0].box.w + 6, 'synced dash widens')
      }
      // Clicking a row jumps the feed to that turn (re-hover after the shot).
      const forClick = await rehover()
      const clickRow = forClick.popup.rows[0].box
      await move(clickRow.x + clickRow.w / 2, clickRow.y + clickRow.h / 2)
      await sleep(150)
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: clickRow.x + clickRow.w / 2, y: clickRow.y + clickRow.h / 2, button: 'left', clickCount: 1 })
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: clickRow.x + clickRow.w / 2, y: clickRow.y + clickRow.h / 2, button: 'left', clickCount: 1 })
      // Wait for the smooth scroll to settle, then one frame for the scroll
      // event that recomputes the active dash.
      for (let i = 0; i < 40; i += 1) {
        if (await page.evaluate(`document.getElementById('activity-log').scrollTop === 0`)) break
        await sleep(50)
      }
      await sleep(150)
      const jumped = await measureRail()
      log('rail row-click:', JSON.stringify({ firstTurnTop: jumped.firstTurnTop, feedTop: jumped.feedTop, active: jumped.dots.findIndex(d => d.active) }))
      await shot('row-click')
      if (assertRail) {
        assert.ok(jumped.firstTurnTop - jumped.feedTop < 90, 'feed scrolled to the first turn')
        assert.equal(jumped.dots.findIndex(d => d.active), 0, 'active dash follows the scroll')
      }
    }
    await move(300, 880)
    await sleep(350)
    const after = await measureRail()
    log('rail after:', JSON.stringify(after))
    await shot('rest-after')
    if (assertRail) {
      assert.ok(after.popup && after.popup.opacity === '0', 'popup closes when the pointer leaves')
      assert.ok(after.dots.every((d, i) => d.box.w === rest.dots[i].box.w), 'dashes narrow again')
    }
  } else if (SCENARIO === 'tools') {
    await playToolScenario(page, shot)
    await sleep(400)
    await shot('dark')
  } else if (SCENARIO === 'usage') {
    const { batch, recv } = makePage(page)
    const usage = {
      version: 1,
      turns: 284,
      inputTokens: 8_420_300,
      outputTokens: 3_400_000,
      cacheReadTokens: 22_840_500,
      cacheWriteTokens: 1_240_000,
      reasoningTokens: 1_296_400,
      totalTokens: 35_900_800,
      totalCostUsd: 18.42,
      totalDurationMs: 1_845_000,
      longestRunMs: 245_000,
      startedAt: '2026-08-14T15:30:00.000Z',
      updatedAt: '2026-11-18T10:15:00.000Z',
    }
    const readMeter = () => page.evaluate(`(() => {
      const card = document.getElementById('usage-card');
      const cardRect = card.getBoundingClientRect();
      const contentOverflow = [...card.querySelectorAll('*')].filter(node => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && (rect.right > cardRect.right + 1 || rect.left < cardRect.left - 1);
      }).map(node => ({ className: node.className, id: node.id, left: node.getBoundingClientRect().left, right: node.getBoundingClientRect().right }));
      return {
        state: card.dataset.state,
        heading: document.getElementById('usage-label').textContent,
        cellTitles: [...card.querySelectorAll('.stat-cell dt')].map(el => el.textContent),
        total: document.getElementById('settings-usage-total').textContent,
        totalTitle: document.getElementById('settings-usage-total').title,
        cost: document.getElementById('settings-usage-cost').textContent,
        costTitle: document.getElementById('settings-usage-cost').title,
        ratio: document.getElementById('settings-usage-ratio').textContent,
        ratioClipped: document.getElementById('settings-usage-ratio').scrollWidth > document.getElementById('settings-usage-ratio').clientWidth + 1,
        duration: document.getElementById('settings-usage-duration').textContent,
        turns: document.getElementById('settings-usage-turns').textContent,
        longest: document.getElementById('settings-usage-longest').textContent,
        hasBar: document.getElementById('settings-usage-bar') !== null,
        since: document.getElementById('settings-usage-since').textContent,
        cardOverflow: card.scrollWidth - card.clientWidth,
        contentOverflow,
      };
    })()`)
    const showMeter = async () => {
      await page.evaluate(`document.getElementById('usage-card').scrollIntoView({ block: 'center' })`)
      await sleep(450)
    }
    await batch(HELLO_FRAMES)
    await sleep(300)
    await page.evaluate(`document.getElementById('settings').click()`)
    await sleep(300)
    const topUsage = await page.evaluate(`(() => {
      const body = document.querySelector('#settings-modal .settings-body');
      const card = document.getElementById('usage-card');
      const bodyRect = body.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      return {
        scrollTop: body.scrollTop,
        firstSection: body.firstElementChild?.classList.contains('settings-usage') ?? false,
        cardTop: cardRect.top,
        cardBottom: cardRect.bottom,
        bodyTop: bodyRect.top,
        bodyBottom: bodyRect.bottom,
      };
    })()`)
    assert.equal(topUsage.firstSection, true, 'Stats is the first section in Settings')
    assert.equal(topUsage.scrollTop, 0, 'Settings opens at top with Stats visible')
    assert.ok(topUsage.cardTop >= topUsage.bodyTop - 1 && topUsage.cardBottom <= topUsage.bodyBottom + 1, 'Stats fits visibly at the top of Settings')
    let meter = await readMeter()
    assert.equal(meter.state, 'empty')
    assert.equal(meter.heading, 'Stats')
    assert.equal(meter.hasBar, false, 'stacked bar chart must be removed')
    assert.deepEqual(meter.cellTitles, ['Total tokens', 'Total price', 'In / Out / Cache', 'Total time running', 'Total turns', 'Longest run'])
    assert.equal(meter.total, '0')
    assert.equal(meter.cost, '$0.00')
    assert.equal(meter.ratio, '—')
    assert.equal(meter.duration, '0s')
    assert.equal(meter.turns, '0')
    assert.equal(meter.longest, '0s')
    assert.match(meter.since, /first recorded turn/u)

    const legacyUsage = {
      version: 1,
      turns: 116,
      inputTokens: 9_026_930,
      outputTokens: 532_817,
      cacheReadTokens: 173_489_424,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 183_049_171,
      startedAt: '2026-11-18T15:02:24.416Z',
      updatedAt: '2026-11-22T02:26:17.742Z',
    }
    await recv({ v: 1, type: 'usage.updated', lifetimeUsage: legacyUsage })
    meter = await readMeter()
    assert.equal(meter.cost, '~$2.19')
    assert.match(meter.costTitle, /Estimated from token counts/u)

    await recv({ v: 1, type: 'usage.updated', lifetimeUsage: usage })
    await showMeter()
    meter = await readMeter()
    assert.equal(meter.state, 'active')
    assert.equal(meter.total, '35.9M')
    assert.match(meter.totalTitle, /35,900,800 total agent tokens/)
    assert.equal(meter.cost, '$18.42')
    assert.match(meter.costTitle, /\$18\.420000 USD/u)
    assert.equal(meter.ratio, '23% / 10% / 67%')
    assert.equal(meter.duration, '30m 45s')
    assert.equal(meter.turns, '284')
    assert.equal(meter.longest, '4m 05s')
    assert.match(meter.since, /Tracking since/u)
    assert.match(meter.since, /watcher tokens are reported separately/u)
    assert.equal(meter.contentOverflow.length, 0, `the Stats grid fits its card: ${JSON.stringify(meter.contentOverflow)}`)
    await shot('lifetime')

    await page.send('Page.reload')
    await sleep(1300)
    const restoredHello = HELLO_FRAMES.map(frame => frame.type === 'chat.hello' ? { ...frame, lifetimeUsage: usage } : frame)
    await batch(restoredHello)
    await sleep(300)
    await page.evaluate(`document.getElementById('settings').click()`)
    await sleep(300)
    await showMeter()
    const restored = await readMeter()
    assert.equal(restored.total, meter.total, 'reconnect restores the authoritative total without adding it again')
    assert.equal(restored.cost, '$18.42')
    assert.equal(restored.turns, '284')
    assert.equal(restored.duration, '30m 45s')
    assert.equal(restored.longest, '4m 05s')
    await setWidth(320)
    await showMeter()
    const narrow = await readMeter()
    assert.equal(narrow.contentOverflow.length, 0, `the Stats grid fits a narrow sidebar: ${JSON.stringify(narrow.contentOverflow)}`)
    assert.equal(narrow.ratioClipped, false, 'In / Out / Cache ratio must not truncate at 320px')
    await shot('lifetime-narrow')
  } else if (SCENARIO === 'modals') {
    await page.evaluate(`window.__mockBatch(${JSON.stringify(HELLO_FRAMES)})`)
    await sleep(400)
    await page.evaluate(`document.getElementById('settings').click()`)
    await sleep(300)
    const settingsSections = await page.evaluate(`[...document.querySelectorAll('#settings-modal .settings-body > .settings-section h3')].map(node => node.textContent)`)
    assert.deepEqual(settingsSections, ['Stats', 'Providers', 'Safety', 'Diary', 'Interface', 'About'], 'Settings sections follow Stats in order')
    assert.equal(await page.evaluate(`document.querySelector('#settings-modal .settings-body').firstElementChild?.classList.contains('settings-usage')`), true, 'Stats sits at the very top of Settings')
    assert.equal(await page.evaluate(`document.getElementById('usage-label').textContent`), 'Stats')
    assert.equal(await page.evaluate(`document.querySelector('#settings-modal .settings-body').lastElementChild?.classList.contains('settings-debug-log')`), true, 'Debug log sits at the very bottom of Settings')
    assert.equal(await page.evaluate(`document.getElementById('settings-advanced').open`), false, 'Advanced settings are collapsed by default')
    assert.equal(await page.evaluate(`document.getElementById('settings-debug-log').open`), false, 'Debug log is collapsed by default')
    assert.equal(await page.evaluate(`document.getElementById('setting-diary-auto-suggest').checked`), true, 'diary auto-suggest defaults on')
    assert.equal(await page.evaluate(`document.getElementById('settings-save')`), null, 'autosaving Settings removes Save button')
    assert.equal(await page.evaluate(`['setting-model', 'setting-effort', 'provider-select'].some(id => document.getElementById(id) !== null)`), false, 'Model, Effort, and Provider dropdown are removed from Settings')
    const safetyLabels = await page.evaluate(`[...document.querySelectorAll('#settings-modal [aria-labelledby="safety-label"] .check > span')].map(el => el.textContent)`)
    assert.deepEqual(safetyLabels, ['Ask before irreversible action', 'Self-correcting runs'])
    const verbosityState = await page.evaluate(`(() => {
      const compact = document.querySelector('#setting-verbose-activity [data-verbose="false"]');
      const verbose = document.querySelector('#setting-verbose-activity [data-verbose="true"]');
      return {
        compactPressed: compact.getAttribute('aria-pressed'),
        verbosePressed: verbose.getAttribute('aria-pressed'),
        compactBg: getComputedStyle(compact).backgroundColor,
      };
    })()`)
    assert.equal(verbosityState.compactPressed, 'true')
    assert.equal(verbosityState.verbosePressed, 'false')
    assert.equal(verbosityState.compactBg, 'rgb(255, 195, 0)', 'selected Compact side of pill is yellow')
    await page.evaluate(`document.querySelector('#setting-verbose-activity [data-verbose="true"]').click()`)
    await sleep(240)
    assert.equal(await page.evaluate(`document.querySelector('#setting-verbose-activity [data-verbose="true"]').getAttribute('aria-pressed')`), 'true')
    assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('#setting-verbose-activity [data-verbose="true"]')).backgroundColor`), 'rgb(255, 195, 0)')
    assert.equal(await page.evaluate(`document.getElementById('settings-status').textContent`), 'Saved')
    await page.evaluate(`document.querySelector('#setting-verbose-activity [data-verbose="false"]').click()`)
    await sleep(240)
    const settingsScroll = await page.evaluate(`(() => {
      const body = document.querySelector('#settings-modal .settings-body');
      const usage = document.getElementById('usage-card').getBoundingClientRect();
      const frame = body.getBoundingClientRect();
      return { scrollTop: body.scrollTop, usageTop: usage.top, usageBottom: usage.bottom, frameTop: frame.top, frameBottom: frame.bottom, active: document.activeElement.id };
    })()`)
    assert.equal(settingsScroll.scrollTop, 0, 'Settings should open at the top')
    assert.ok(settingsScroll.usageTop >= settingsScroll.frameTop - 1 && settingsScroll.usageBottom <= settingsScroll.frameBottom + 1, 'Stats should be visible at the top of the settings body')
    assert.equal(settingsScroll.active, 'settings-close', 'A configured setup keeps focus near top without scrolling away from Stats')
    const initialAbout = await page.evaluate(`(() => ({
      version: document.getElementById('settings-version').textContent,
      manifest: chrome.runtime.getManifest().version,
      updated: document.getElementById('settings-updated').textContent,
      title: document.getElementById('settings-updated').title,
    }))()`)
    assert.equal(initialAbout.version, initialAbout.manifest, 'offline/fresh installs fall back to the extension version')
    assert.equal(initialAbout.updated, 'No completed update recorded')
    assert.equal(initialAbout.title, '')

    // Manual update check -> pending ready-to-install -> manual install trigger.
    assert.equal(await page.evaluate(`document.getElementById('settings-check-update').textContent`), 'Check for updates')
    await page.evaluate(`document.getElementById('settings-check-update').click()`)
    assert.equal(await page.evaluate(`window.__frames.at(-1).type`), 'update.check')
    assert.equal(await page.evaluate(`document.getElementById('settings-check-update').disabled`), true)
    await makePage(page).recv({ v: 1, type: 'update.result', action: 'check', ok: true, update: { state: 'pending', current: '2.6.1', latest: '2.7.0', last: null } })
    assert.equal(await page.evaluate(`document.getElementById('settings-check-update').textContent`), 'Update to v2.7.0')
    assert.equal(await page.evaluate(`document.getElementById('settings-check-update').classList.contains('primary')`), true)
    await page.evaluate(`document.getElementById('settings-check-update').click()`)
    assert.equal(await page.evaluate(`window.__frames.at(-1).type`), 'update.install')
    await makePage(page).recv({ v: 1, type: 'update.result', action: 'install', ok: true, update: { state: 'installing', current: '2.6.1', latest: '2.7.0', last: null } })

    const updatedAt = '2026-11-17T20:00:00.000Z'
    await makePage(page).recv({ v: 1, type: 'update.state', update: { state: 'current', current: '2.6.1', latest: '2.6.1', last: { from: '2.5.1', to: '2.6.1', at: updatedAt } } })
    const populatedAbout = await page.evaluate(`(() => {
      const updated = document.getElementById('settings-updated');
      return {
        version: document.getElementById('settings-version').textContent,
        updated: updated.textContent,
        expected: new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(${JSON.stringify(updatedAt)})),
        title: updated.title,
      };
    })()`)
    assert.equal(populatedAbout.version, '2.6.1')
    assert.equal(populatedAbout.updated, populatedAbout.expected, 'the update time is localized for the user')
    assert.equal(populatedAbout.title, `Last successful update: ${updatedAt}`)
    await sleep(2700)
    await shot('settings')
    assert.equal(await page.evaluate(`document.getElementById('setting-watch-auto-steer').checked`), true, 'watcher auto-steer defaults on')
    await page.evaluate(`document.querySelector('.settings-about').scrollIntoView({ block: 'end' })`)
    await sleep(200)
    let aboutVisibility
    for (let attempt = 0; attempt < 20; attempt += 1) {
      aboutVisibility = await page.evaluate(`(() => {
        const bodyElement = document.querySelector('#settings-modal .settings-body');
        const body = bodyElement.getBoundingClientRect();
        const about = document.querySelector('.settings-about').getBoundingClientRect();
        return { bodyTop: body.top, bodyBottom: body.bottom, aboutTop: about.top, aboutBottom: about.bottom, scrollTop: bodyElement.scrollTop };
      })()`)
      if (aboutVisibility.aboutTop >= aboutVisibility.bodyTop - 1 && aboutVisibility.aboutBottom <= aboutVisibility.bodyBottom + 1) break
      await sleep(50)
    }
    assert.ok(aboutVisibility.aboutTop >= aboutVisibility.bodyTop - 1 && aboutVisibility.aboutBottom <= aboutVisibility.bodyBottom + 1, `the complete About section is visible after scrolling to it: ${JSON.stringify(aboutVisibility)}`)
    await shot('settings-about')
    // The docked panel can be much shorter than this preview; opening settings
    // must still land on the model section instead of auto-scrolling to the
    // pairing token.
    await page.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 620, deviceScaleFactor: 2, mobile: false })
    await sleep(200)
    await page.evaluate(`document.getElementById('settings-close').click()`)
    await sleep(150)
    assert.equal(
      await page.evaluate(`document.activeElement.id`),
      'input',
      'closing settings must return focus to the composer',
    )
    await page.evaluate(`document.getElementById('settings').click()`)
    await sleep(300)
    const shortSettings = await page.evaluate(`(() => {
      const body = document.querySelector('#settings-modal .settings-body');
      const usage = document.getElementById('usage-card').getBoundingClientRect();
      const frame = body.getBoundingClientRect();
      return { scrollTop: body.scrollTop, usageTop: usage.top, usageBottom: usage.bottom, frameTop: frame.top, frameBottom: frame.bottom };
    })()`)
    assert.equal(shortSettings.scrollTop, 0, 'Settings should not auto-scroll away from the top usage card on a short panel')
    assert.ok(shortSettings.usageTop >= shortSettings.frameTop - 1 && shortSettings.usageBottom <= shortSettings.frameBottom + 1, 'Lifetime usage should stay visible on a short panel')
    await page.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 940, deviceScaleFactor: 2, mobile: false })
    await sleep(200)
    await page.evaluate(`document.getElementById('advanced-settings-toggle').scrollIntoView({ block: 'start' })`)
    await page.evaluate(`document.getElementById('advanced-settings-toggle').click()`)
    await sleep(200)
    assert.equal(await page.evaluate(`document.getElementById('settings-advanced').open`), true, 'Advanced settings expand on click')
    const advancedIds = await page.evaluate(`['setting-url', 'setting-token', 'setting-width', 'setting-quality', 'setting-autocapture', 'test-capture'].every(id => document.getElementById('settings-advanced').contains(document.getElementById(id)))`)
    assert.equal(advancedIds, true, 'Advanced contains connection and capture controls')
    assert.equal(await page.evaluate(`['setting-apikey', 'setting-base-url', 'setting-remember-key', 'key-status'].some(id => document.getElementById(id) !== null)`), false, 'Settings has no standalone OpenRouter key or base URL field')
    await page.evaluate(`document.getElementById('setting-autocapture').click()`)
    await sleep(100)
    assert.equal(await page.evaluate(`document.getElementById('settings-status').textContent`), 'Saved', 'toggling auto-capture auto-saves')
    await page.evaluate(`(() => {
      const q = document.getElementById('setting-quality');
      q.value = '80';
      q.dispatchEvent(new Event('change', { bubbles: true }));
    })()`)
    await sleep(100)
    assert.equal(await page.evaluate(`document.getElementById('settings-status').textContent`), 'Saved', 'changing JPEG quality auto-saves')
    await page.evaluate(`document.getElementById('advanced-settings-toggle').click()`)
    await sleep(100)
    await page.evaluate(`document.getElementById('debug-log-toggle').scrollIntoView({ block: 'start' })`)
    await page.evaluate(`document.getElementById('debug-log-toggle').click()`)
    await sleep(250)
    assert.equal(await page.evaluate(`document.getElementById('settings-debug-log').open`), true, 'Debug log expands on click')
    assert.ok(await page.evaluate(`window.__frames.some(frame => frame.type === 'log.stats')`), 'expanding Debug log requests log.stats')
    await makePage(page).recv({
      v: 1,
      type: 'log.stats.result',
      stats: {
        runId: 'run-preview',
        path: OUT,
        events: 128,
        screenshots: 4,
        turns: 2,
        warnings: 0,
        errors: 0,
        signals: 0,
        bytes: 48200,
        sessionId: 'session-preview0001',
        meta: { provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1017' },
        context: { extensionVersion: '2.6.1', platform: 'Linux' },
        recentSignals: [],
      },
    })
    await sleep(150)
    await page.evaluate(`document.getElementById('settings-debug-log').scrollIntoView({ block: 'end' })`)
    await sleep(200)
    await shot('debug-log')
    await page.evaluate(`document.getElementById('settings-close').click()`)
    await sleep(200)
    await page.evaluate(`document.getElementById('diary').click()`)
    await sleep(300)
    assert.equal(await page.evaluate(`document.getElementById('diary-modal').classList.contains('hidden')`), false)
    await shot('diary-modal')
  } else if (SCENARIO === 'disclaimer') {
    // The background worker flags the notice on extension install/reload. Set
    // the flag directly so the preview shows exactly what a user sees, then
    // verify the hands-off warning is the dominant block, it covers the whole
    // panel, is cleared once, and stays gone when the panel is merely reopened.
    const noticeState = () => page.evaluate(`(async () => {
      const dialog = document.getElementById('disclaimer');
      const rect = dialog.open ? dialog.getBoundingClientRect() : null;
      const stored = await chrome.storage.local.get('crazyagent.disclaimerPending');
      const warning = document.querySelector('.disclaimer-warning');
      const copy = document.getElementById('disclaimer-copy');
      const styles = el => {
        const computed = getComputedStyle(el);
        return {
          fontSize: parseFloat(computed.fontSize),
          fontWeight: Number(computed.fontWeight),
          color: computed.color,
          backgroundColor: computed.backgroundColor,
          backgroundImage: computed.backgroundImage,
          borderWidth: parseFloat(computed.borderTopWidth),
        };
      };
      return {
        open: dialog.open,
        rect: rect && { width: rect.width, height: rect.height, left: rect.left, top: rect.top },
        viewport: { width: innerWidth, height: innerHeight },
        title: document.getElementById('disclaimer-title').textContent,
        warning: warning.textContent.replace(/\\s+/g, ' ').trim(),
        copy: copy.textContent,
        warningStyles: styles(warning),
        titleStyles: styles(document.getElementById('disclaimer-title')),
        copyStyles: styles(copy),
        warningBeforeCopy: Boolean(warning.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING),
        warningAboveCopy: warning.getBoundingClientRect().bottom <= copy.getBoundingClientRect().top + 1,
        describedBy: (dialog.getAttribute('aria-describedby') || '').split(/\\s+/),
        focused: document.activeElement?.id,
        pending: stored['crazyagent.disclaimerPending'],
      };
    })()`)
    await page.evaluate(`chrome.storage.local.set({ 'crazyagent.disclaimerPending': true, 'crazyagent.settings': ${JSON.stringify({ ...settings, paused: true })} })`)
    await page.send('Page.reload')
    await sleep(1400)
    const opened = await noticeState()
    assert.equal(opened.open, true)
    assert.deepEqual(opened.rect, { width: opened.viewport.width, height: opened.viewport.height, left: 0, top: 0 })
    // The warning is the point of the notice: it must spell out the hands-off
    // rule, and it must read as the dominant block ahead of the quiet copy.
    assert.equal(opened.title, "Don't touch the browser")
    assert.match(opened.warning, /while the agent is running/i)
    assert.match(opened.warning, /don'?t touch the browser/i)
    assert.match(opened.warning, /clicking, typing, scrolling, or switching tabs/i)
    assert.match(opened.warning, /break the task/i)
    assert.match(opened.copy, /unexpected/)
    assert.ok(opened.describedBy.includes('disclaimer-warning-kicker'), 'the warning lead-in must be part of the dialog description')
    assert.ok(opened.describedBy.includes('disclaimer-warning-copy'), 'the warning body must be part of the dialog description')
    assert.ok(opened.describedBy.includes('disclaimer-copy'), 'the supporting copy must stay part of the dialog description')
    assert.equal(opened.warningBeforeCopy, true, 'the warning must come before the supporting copy')
    assert.equal(opened.warningAboveCopy, true, 'the warning must sit above the supporting copy')
    assert.ok(opened.titleStyles.fontSize >= opened.copyStyles.fontSize * 1.5, 'the warning headline must dominate the supporting copy')
    assert.ok(opened.titleStyles.fontWeight > opened.copyStyles.fontWeight, 'the warning headline must be heavier than the supporting copy')
    assert.notEqual(opened.titleStyles.color, opened.copyStyles.color, 'the warning headline must use warning color')
    assert.ok(opened.warningStyles.borderWidth > 0, 'the warning must own a bordered surface')
    assert.notEqual(opened.warningStyles.backgroundColor, 'rgba(0, 0, 0, 0)', 'the warning surface must be filled')
    assert.match(opened.warningStyles.backgroundImage, /gradient/, 'the warning surface must carry the warm gradient')
    assert.equal(opened.focused, 'disclaimer-dismiss')
    assert.equal(opened.pending, false, 'showing the notice must consume the pending flag')
    assert.equal(await page.evaluate(`document.querySelectorAll('.modal:not(.hidden)').length`), 0)
    await shot('full-screen')
    // Escape is a second, non-button way out; it must not leave the notice stuck.
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await sleep(250)
    assert.equal((await noticeState()).open, false)
    assert.equal(
      await page.evaluate(`document.activeElement.id`),
      'input',
      'dismissing the one-time notice must leave focus in the composer',
    )
    // Reopening the panel (page reload, same extension load) stays quiet.
    await page.send('Page.reload')
    await sleep(1400)
    const reopened = await noticeState()
    assert.equal(reopened.open, false)
    assert.equal(reopened.pending, false)
    assert.equal(await page.evaluate(`Boolean(window.__mockSocket)`), true)
    const pauseMigration = await page.evaluate(`(async () => {
      const stored = await chrome.storage.local.get('crazyagent.settings');
      return {
        present: document.getElementById('pause') !== null,
        paused: stored['crazyagent.settings']?.paused,
      };
    })()`)
    assert.deepEqual(pauseMigration, { present: false, paused: false })
  } else if (SCENARIO === 'interactions') {
    await page.evaluate(`window.__mockBatch(${JSON.stringify(HELLO_FRAMES)})`)
    await sleep(400)
    await page.evaluate(`window.__mockReceive({ v: 1, type: 'browser.command', id: 'auto-protected', callId: 'auto', turnId: 'turn-protected', command: { op: 'snapshot', args: {} } })`)
    await sleep(300)
    const protectedResult = await page.evaluate(`window.__frames.filter(frame => frame.type === 'browser.result' && frame.id === 'auto-protected').at(-1)`)
    assert.equal(protectedResult.ok, false)
    assert.equal(protectedResult.error.code, 'PROTECTED_PAGE')
    assert.equal(await page.evaluate(`document.getElementById('activity-log').textContent.includes('Chrome blocks screenshots and scripts on this page')`), false)
    assert.equal(await page.evaluate(`document.getElementById('attach')`), null)
    assert.equal(await page.evaluate(`document.getElementById('file-input')`), null)
    assert.equal(await page.evaluate(`document.getElementById('mic') !== null`), true)
    await pasteImage(page, 'notes.png')
    await sendPrompt(page, 'Review the notes')
    const sent = await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').at(-1)`)
    assert.match(sent.text, /Review the notes/)
    assert.equal(sent.images.length, 1)
    assert.equal(sent.images[0].name, 'notes.png')
    assert.equal(sent.images[0].mimeType, 'image/png')
    const runningControls = await page.evaluate(`(() => {
      const send = document.getElementById('send');
      const stop = document.getElementById('stop');
      const sendStyle = getComputedStyle(send);
      const mic = document.getElementById('mic').getBoundingClientRect();
      const ctx = document.getElementById('composer-model-context').getBoundingClientRect();
      return {
        stopVisible: stop.getClientRects().length > 0,
        sendOpacity: sendStyle.opacity,
        sendPointer: sendStyle.pointerEvents,
        micCenterY: mic.top + mic.height / 2,
        ctxCenterY: ctx.top + ctx.height / 2,
      };
    })()`)
    assert.equal(runningControls.stopVisible, true)
    assert.equal(runningControls.sendOpacity, '0', 'empty queue send stays hidden while running')
    assert.equal(runningControls.sendPointer, 'none')
    assert.ok(Math.abs(runningControls.ctxCenterY - runningControls.micCenterY) <= 2, `context ring aligns with mic (${runningControls.ctxCenterY} vs ${runningControls.micCenterY})`)
    await page.evaluate(`(() => {
      const input = document.getElementById('input');
      input.value = 'Follow up';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await sleep(MOTION_SETTLE_MS)
    const controlRects = await page.evaluate(`(() => {
      const stop = document.getElementById('stop').getBoundingClientRect();
      const send = document.getElementById('send').getBoundingClientRect();
      return {
        sendOpacity: getComputedStyle(document.getElementById('send')).opacity,
        sendBottom: send.bottom,
        stopTop: stop.top,
        stopX: stop.x + stop.width / 2,
        sendX: send.x + send.width / 2,
      };
    })()`)
    assert.equal(controlRects.sendOpacity, '1')
    assert.ok(controlRects.sendBottom <= controlRects.stopTop, 'queued send sits above stop')
    assert.ok(Math.abs(controlRects.stopX - controlRects.sendX) <= 1)
    await page.evaluate(`(() => {
      const input = document.getElementById('input');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await page.evaluate(`document.getElementById('stop').click()`)
    assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.stop').length`), 1)
    await page.evaluate(`window.__mockReceive({ v: 1, type: 'chat.stopped', reason: 'user', sessionId: 'session-preview0001' })`)
    await sleep(200)
    const newChatsBeforeReopen = await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.new').length`)
    assert.equal(newChatsBeforeReopen, 1)
    await page.evaluate(`(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    })()`)
    assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.new').length`), newChatsBeforeReopen)
    await page.evaluate(`(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    })()`)
    await sleep(250)
    assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.new').length`), newChatsBeforeReopen + 1)
    assert.equal(await page.evaluate(`document.querySelectorAll('.activity-turn').length`), 0)
    await page.evaluate(`document.getElementById('history').click()`)
    await page.evaluate(`(() => {
      const search = document.getElementById('history-search');
      search.value = 'Review';
      search.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    assert.equal(await page.evaluate(`document.querySelectorAll('.history-item').length`), 1)
    await shot('history')
    await page.evaluate(`document.querySelector('.history-open').click()`)
    await sleep(200)
    assert.match(await page.evaluate(`document.querySelector('.turn-prompt').textContent`), /Review the notes/)
    await page.evaluate(`document.getElementById('composer-model').click()`)
    await page.evaluate(`document.querySelectorAll('.model-menu-row:not(.recent) .model-menu-item')[1].click()`)
    const configured = await page.evaluate(`window.__frames.filter(frame => frame.type === 'llm.configure').at(-1)`)
    assert.equal(configured.model, 'anthropic/claude-sonnet-4.5')
    assert.equal(await page.evaluate(`document.activeElement.id`), 'input', 'selecting a model must return focus to the composer')
    await page.evaluate(`window.__mockReceive({ v: 1, type: 'llm.configured', ok: true, llm: { provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: { id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5', reasoning: true }, reasoningEffort: 'medium' }, credentials: { configured: true, source: 'stored' }, dsh: { state: 'ready' } })`)
    await page.evaluate(`document.getElementById('composer-model').click()`)
    await sleep(100)
    await page.evaluate(`document.getElementById('model-effort-toggle').click()`)
    await sleep(100)
    await page.evaluate(`document.querySelector('#model-effort-slider [data-effort="high"]').click()`)
    assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'llm.configure').at(-1).reasoningEffort`), 'high')
    await page.evaluate(`window.__mockReceive({ v: 1, type: 'llm.configured', ok: true, llm: { provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: { id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5', reasoning: true }, reasoningEffort: 'high' }, credentials: { configured: true, source: 'stored' }, dsh: { state: 'ready' } })`)
    await page.evaluate(`document.getElementById('model-menu-close').click()`)
    assert.equal(
      await page.evaluate(`document.activeElement.id`),
      'input',
      'closing model menu must return focus to the composer',
    )
    await page.evaluate(`document.getElementById('settings').click()`)
    await sleep(200)
    await page.evaluate(`document.getElementById('debug-log-toggle').click()`)
    await sleep(150)
    await page.evaluate(`document.getElementById('log-include-screenshots').click()`)
    await page.evaluate(`document.getElementById('log-export').click()`)
    assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'log.export').at(-1).includeScreenshots`), false)
    await page.evaluate(`document.getElementById('log-copy-summary').click()`)
    assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'log.summary').length`), 1)
    await shot('debug-actions')
  } else if (SCENARIO === 'recent') {
    const { batch } = makePage(page)
    await batch(HELLO_FRAMES)
    await sleep(300)
    for (const title of ['First task', 'Second task', 'Third task', 'Fourth task']) {
      await sendPrompt(page, title)
      await finishPrompt(page, `session-${title.toLowerCase().replaceAll(' ', '-')}`, `${title} complete`)
      await page.evaluate(`document.getElementById('new-chat').click()`)
      await sleep(MOTION_SETTLE_MS)
    }
    const recentTitles = () => page.evaluate(`[...document.querySelectorAll('.recent-session-title')].map(node => node.textContent)`)
    assert.deepEqual(await recentTitles(), ['Fourth task', 'Third task', 'Second task'])
    assert.equal(await page.evaluate(`document.querySelectorAll('.recent-session-open').length`), 3)
    assert.equal(await page.evaluate(`document.getElementById('activity-empty').getClientRects().length > 0`), true)
    await shot('three')
    await page.evaluate(`document.querySelector('.recent-session-title').textContent = 'Fourth task ' + 'x'.repeat(240)`)
    await setWidth(280)
    const narrowLayout = await page.evaluate(`(() => Object.fromEntries(['#activity-empty', '#recent-sessions', '#recent-sessions-list', '.recent-session-open', '.recent-session-title', '#recent-sessions-all'].map(selector => {
      const node = document.querySelector(selector);
      const rect = node.getBoundingClientRect();
      return [selector, { left: rect.left, right: rect.right, width: rect.width, clientWidth: node.clientWidth, scrollWidth: node.scrollWidth, overflowX: getComputedStyle(node).overflowX }];
    })))()`)
    for (const selector of ['#activity-empty', '#recent-sessions', '#recent-sessions-list', '.recent-session-open', '#recent-sessions-all']) {
      const layout = narrowLayout[selector]
      assert.ok(layout.left >= 0 && layout.right <= 280, `${selector} exceeds the 280px viewport: ${JSON.stringify(layout)}`)
      assert.equal(layout.scrollWidth, layout.clientWidth, `${selector} scrolls horizontally: ${JSON.stringify(layout)}`)
    }
    assert.ok(narrowLayout['.recent-session-title'].scrollWidth > narrowLayout['.recent-session-title'].clientWidth, 'long title should truncate instead of widening the list')
    await shot('narrow')
    await setWidth(420)

    await page.evaluate(`document.getElementById('recent-sessions-all').click()`)
    assert.equal(await page.evaluate(`document.querySelectorAll('.history-item').length`), 4)
    await page.evaluate(`document.getElementById('history-close').click()`)
    await page.evaluate(`document.querySelector('.recent-session-open').click()`)
    await sleep(MOTION_SETTLE_MS)
    assert.equal(await page.evaluate(`document.querySelector('.turn-prompt').textContent`), 'Fourth task')
    assert.equal(await page.evaluate(`document.getElementById('activity-empty').getClientRects().length`), 0)
    const backLayout = await page.evaluate(`(() => {
      const button = document.getElementById('back-home');
      const rect = button.getBoundingClientRect();
      return {
        visible: button.getClientRects().length > 0,
        width: rect.width,
        height: rect.height,
        bottom: rect.bottom,
        radius: getComputedStyle(button).borderRadius,
        firstTurnTop: document.querySelector('.activity-turn').getBoundingClientRect().top,
      };
    })()`)
    assert.equal(backLayout.visible, true)
    assert.equal(backLayout.width, 36)
    assert.equal(backLayout.height, 36)
    assert.equal(backLayout.radius, '50%')
    assert.ok(backLayout.firstTurnTop >= backLayout.bottom, 'back button must not cover the first message')
    await shot('chat')
    await page.evaluate(`document.getElementById('back-home').click()`)
    await sleep(MOTION_SETTLE_MS)
    assert.equal(await page.evaluate(`document.getElementById('back-home').getClientRects().length`), 0)
    assert.equal(await page.evaluate(`document.getElementById('activity-empty').getClientRects().length > 0`), true)

    await sendPrompt(page, 'Keep this task running')
    assert.equal(await page.evaluate(`document.getElementById('back-home').getClientRects().length > 0`), true)
    const newChatsBeforeDraft = await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.new').length`)
    await page.evaluate(`document.getElementById('back-home').click()`)
    await sleep(MOTION_SETTLE_MS)
    assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.new').length`), newChatsBeforeDraft)
    assert.equal(await page.evaluate(`document.querySelectorAll('.activity-turn').length`), 1)
    assert.equal(await page.evaluate(`document.getElementById('back-home').getClientRects().length`), 0)
    assert.equal(await page.evaluate(`document.getElementById('activity-empty').getClientRects().length > 0`), true)
    assert.deepEqual(await recentTitles(), ['Keep this task running', 'Fourth task', 'Third task'])
    assert.equal(await page.evaluate(`document.querySelectorAll('.recent-session-open.running').length`), 1)
    assert.equal(await page.evaluate(`document.querySelector('.recent-session-running').textContent`), 'Running')
    const spinnerStyle = await page.evaluate(`(() => {
      const style = getComputedStyle(document.querySelector('.recent-session-spinner'));
      return { color: style.borderTopColor, animation: style.animationName };
    })()`)
    assert.deepEqual(spinnerStyle, { color: 'rgb(255, 195, 0)', animation: 'recent-session-spin' })
    await setWidth(280)
    const runningLayout = await page.evaluate(`(() => {
      const empty = document.getElementById('activity-empty');
      const row = document.querySelector('.recent-session-open.running');
      return { clientWidth: empty.clientWidth, scrollWidth: empty.scrollWidth, rowRight: row.getBoundingClientRect().right };
    })()`)
    assert.equal(runningLayout.scrollWidth, runningLayout.clientWidth)
    assert.ok(runningLayout.rowRight <= 280)
    await shot('running')
    await setWidth(420)

    await page.evaluate(`document.querySelector('.recent-session-open.running').click()`)
    await sleep(MOTION_SETTLE_MS)
    assert.equal(await page.evaluate(`document.getElementById('activity-empty').getClientRects().length`), 0)
    assert.equal(await page.evaluate(`document.querySelector('.turn-prompt').textContent`), 'Keep this task running')
    assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.new').length`), newChatsBeforeDraft)

    await page.evaluate(`document.getElementById('new-chat').click()`)
    await sleep(MOTION_SETTLE_MS)
    await finishPrompt(page, 'session-running', 'Running task complete')
    assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.new').length`), newChatsBeforeDraft + 1)
    assert.equal(await page.evaluate(`document.querySelectorAll('.activity-turn').length`), 0)
    assert.equal(await page.evaluate(`document.getElementById('activity-empty').getClientRects().length > 0`), true)
    assert.equal(await page.evaluate(`document.querySelectorAll('.recent-session-open.running, .recent-session-spinner').length`), 0)
    assert.deepEqual(await recentTitles(), ['Keep this task running', 'Fourth task', 'Third task'])
    await shot('finished')
  } else if (SCENARIO === 'stopped') {
    const initialFrames = HELLO_FRAMES.filter(frame => frame.type !== 'chat.session')
    const { batch, recv } = makePage(page)
    await batch(initialFrames)
    await sleep(300)
    await sendPrompt(page, 'Stop and keep this task')
    await recv({ v: 1, type: 'chat.session', sessionId: 'session-stopped-1' })
    await recv({ v: 1, type: 'chat.activity', kind: 'model-start', turn: 1, step: 1 })
    await recv({ v: 1, type: 'chat.activity', kind: 'text', text: 'Partial work that must survive.' })
    await page.evaluate(`document.getElementById('stop').click()`)
    await page.send('Page.reload')
    await sleep(1300)
    await batch(initialFrames)
    await sleep(350)

    let saved
    for (let i = 0; i < 40; i += 1) {
      saved = await page.evaluate(`(async () => (await chrome.storage.local.get('crazyagent.history'))['crazyagent.history']?.[0])()`)
      if (saved?.stopped === true) break
      await sleep(50)
    }
    assert.equal(saved?.title, 'Stop and keep this task')
    assert.equal(saved?.stopped, true)
    assert.equal(saved?.sessionId, 'session-stopped-1')
    assert.match(saved?.html ?? '', /Partial work that must survive/)
    assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.new').length`), 1)
    assert.equal(await page.evaluate(`document.querySelector('.recent-session-title').textContent`), 'Stop and keep this task')
    await shot('reopened')

    await page.evaluate(`document.getElementById('history').click()`)
    assert.equal(await page.evaluate(`document.querySelectorAll('.history-item').length`), 1)
    await page.evaluate(`document.querySelector('.history-open').click()`)
    await sleep(200)
    const resume = await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.resume').at(-1)`)
    assert.equal(resume?.sessionId, 'session-stopped-1')
    assert.equal(await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.new').length`), 1)
    assert.equal(await page.evaluate(`document.querySelector('.agent-turn-summary').textContent`), 'Stopped')
    assert.equal(await page.evaluate(`document.querySelectorAll('#activity-log .running, #activity-log .streaming').length`), 0)

    await recv({ v: 1, type: 'chat.session', sessionId: 'session-stopped-1', resumed: true })
    await sendPrompt(page, 'Continue after reopen')
    const continued = await page.evaluate(`window.__frames.filter(frame => frame.type === 'chat.send').at(-1)`)
    assert.equal(continued?.text, 'Continue after reopen')
    await finishPrompt(page, 'session-stopped-1', 'Continued after reopen.')
    const completed = await page.evaluate(`(async () => (await chrome.storage.local.get('crazyagent.history'))['crazyagent.history']?.[0])()`)
    assert.equal(completed?.sessionId, 'session-stopped-1')
    assert.equal(completed?.stopped, false)
    assert.match(completed?.html ?? '', /Continue after reopen/)
    assert.match(completed?.html ?? '', /Continued after reopen\./)
    await shot('continued')
  } else if (SCENARIO === 'update') {
    const { batch, recv } = makePage(page)
    const read = () => page.evaluate(`(() => {
      const notice = document.getElementById('update-notice');
      const toast = document.getElementById('toast');
      return {
        noticeHidden: notice.classList.contains('hidden'),
        noticeText: document.getElementById('update-notice-text').textContent,
        noticeTone: notice.dataset.tone,
        toastHidden: toast.classList.contains('hidden'),
        toastText: toast.textContent,
      };
    })()`)
    await batch(HELLO_FRAMES)
    await sleep(300)
    await recv({ v: 1, type: 'update.state', update: { state: 'pending', current: '2.5.0', latest: '2.5.1', last: null } })
    await sleep(150)
    let state = await read()
    assert.equal(state.noticeHidden, false)
    assert.equal(state.noticeTone, 'info')
    assert.match(state.noticeText, /v2\.5\.1/u)
    assert.match(state.noticeText, /installs when crazyAgent is idle/u)
    await shot('pending')

    await recv({ v: 1, type: 'update.state', update: { state: 'installing', current: '2.5.0', latest: '2.5.1', last: null } })
    await sleep(150)
    state = await read()
    assert.equal(state.noticeHidden, false)
    assert.match(state.noticeText, /Companion will restart/u)
    await shot('installing')

    const completed = {
      state: 'idle', reason: null, current: '2.5.1', latest: null,
      last: { from: '2.5.0', to: '2.5.1', at: '2026-11-17T20:00:00.000Z' }, lastCheckAt: null,
    }
    const restartedHello = HELLO_FRAMES.map(frame => frame.type === 'chat.hello' ? { ...frame, update: completed } : frame)
    await page.send('Page.reload')
    await sleep(1300)
    await batch(restartedHello)
    await sleep(300)
    state = await read()
    assert.equal(state.noticeHidden, true)
    assert.equal(state.toastHidden, false)
    assert.match(state.toastText, /Updated to v2\.5\.1/u)
    assert.match(state.toastText, /companion restarted/u)
    await shot('updated')

    await sleep(2800)
    await page.send('Page.reload')
    await sleep(1300)
    await batch(restartedHello)
    await sleep(200)
    state = await read()
    assert.equal(state.toastHidden, true, 'the same completed update is not announced twice')

    const failure = { state: 'error', reason: 'npm ci failed; v2.5.0 was restored', current: '2.5.0', latest: '2.5.1', last: null }
    await recv({ v: 1, type: 'update.state', update: failure })
    await sleep(150)
    state = await read()
    assert.equal(state.noticeHidden, false)
    assert.equal(state.noticeTone, 'error')
    assert.match(state.noticeText, /v2\.5\.0 was restored/u)
    await shot('error')
    await page.evaluate(`document.getElementById('update-notice-dismiss').click()`)
    assert.equal((await read()).noticeHidden, true)
    await recv({ v: 1, type: 'update.state', update: failure })
    assert.equal((await read()).noticeHidden, true, 'a dismissed error stays dismissed until it changes')

    await recv({ v: 1, type: 'update.state', update: { state: 'pending', current: '2.5.0', latest: '2.6.1', last: null } })
    state = await read()
    assert.equal(state.noticeHidden, false)
    assert.match(state.noticeText, /v2\.6\.1/u)
  } else if (SCENARIO === 'queue') {
    await playQueueScenario(page, shot)
  } else if (SCENARIO === 'composer') {
    await playComposerScenario(page, shot)
  } else if (SCENARIO === 'slash') {
    await playSlashScenario(page, shot)
  } else if (SCENARIO === 'plan') {
    await playPlanScenario(page, shot)
  } else if (SCENARIO === 'marathon') {
    await playMarathonScenario(page, shot)
  } else if (SCENARIO === 'watch') {
    await playWatchScenario(page, shot)
  } else if (SCENARIO === 'remote') {
    await playRemoteScenario(page, shot)
  } else if (SCENARIO === 'reopen') {
    await playReopenScenario(page, shot)
  } else if (SCENARIO === 'confirm') {
    await playConfirmScenario(page, shot)
  } else if (SCENARIO === 'diary') {
    await playDiaryScenario(page, shot, setWidth)
  } else if (SCENARIO === 'deadturn') {
    await playDeadTurnScenario(page, shot)
  } else if (SCENARIO === 'providers') {
    await playProvidersScenario(page, shot)
  } else {
    await playTurn(page)
    await sleep(400)
    await shot('dark')
    await setWidth(320)
    await shot('narrow')
    await setWidth(560)
    await shot('wide')
    await setWidth(420)
    await setTheme('light')
    await shot('light')
  }

  page.close()
  const version = await (await fetch(`${CDP}/json/version`)).json()
  const browser = await connect(version.webSocketDebuggerUrl)
  await browser.send('Browser.close')
  fixtureServer?.close()
}

main().then(() => process.exit(0)).catch(error => {
  console.error(error)
  process.exit(1)
})