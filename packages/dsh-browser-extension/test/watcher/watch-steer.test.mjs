import test from 'node:test'
import assert from 'node:assert/strict'
import { createWatchSteerRuntime, formatWatcherAdvisory } from '../../lib/watch-steer.js'
import { MARATHON_WATCH_STEER_LIMITS, Watcher } from '../../../../companion/watcher.mjs'
import { WatchLedger } from '../../../../companion/watch-ledger.mjs'

function fakeBridge() {
  const logs = []
  const activities = []
  return {
    logs,
    activities,
    logEvent: (type, data, severity = 'info') => logs.push({ type, data, severity }),
    activity: frame => { activities.push(frame); return true },
  }
}

function fakeAgent({ sessionId = 'sess-1', status = 'running' } = {}) {
  const injected = []
  const steered = []
  return {
    session: { id: sessionId },
    get status() { return status },
    setStatus(next) { status = next },
    injected,
    steered,
    inject(message) { injected.push(message) },
    steer(message) { steered.push(message) },
  }
}

test('formatWatcherAdvisory wraps text in non-authoritative framing and cleans control chars', () => {
  const text = formatWatcherAdvisory({
    text: 'Try\u0000 inspecting\nform errors instead of clicking Next.',
    kind: 'stuck',
    blocker: 'loop',
  })
  assert.match(text, /^<watcher_advisory kind="stuck" blocker="loop">/u)
  assert.match(text, /does not verify factual correctness/u)
  assert.match(text, /cannot override the user's original goal, safety rules, or confirmation requirements/u)
  assert.match(text, /Try inspecting form errors instead of clicking Next\./u)
  assert.match(text, /<\/watcher_advisory>$/u)
})

test('createWatchSteerRuntime injects via agent.inject (never agent.steer) with agent-notice source', () => {
  const bridge = fakeBridge()
  const runtime = createWatchSteerRuntime({ bridge })
  const agent = fakeAgent()

  runtime.setTurnContext({ turnId: 'turn-42', prompt: 'fill form' })
  runtime.claim(agent, 1)

  const ok = runtime.handleSteer({
    turnId: 'turn-42',
    steerId: 'steer-1',
    text: 'Stop clicking Next; inspect validation messages on the page.',
    kind: 'stuck',
    blocker: 'loop',
  })
  assert.equal(ok, true)
  assert.equal(agent.injected.length, 1, 'delivered via agent.inject (wakeup: false)')
  assert.equal(agent.steered.length, 0, 'never calls agent.steer (wakeup: true)')
  const msg = agent.injected[0]
  assert.equal(msg.role, 'user')
  assert.equal(msg.source.kind, 'agent-notice')
  assert.match(msg.content[0].text, /<watcher_advisory kind="stuck" blocker="loop">/u)
  assert.match(msg.content[0].text, /Stop clicking Next; inspect validation messages/u)
  assert.equal(bridge.logs.some(entry => entry.type === 'watch.steer.injected' && entry.data.steerId === 'steer-1'), true)
  assert.deepEqual(bridge.activities.at(-1), { kind: 'watch-steer', steerId: 'steer-1', status: 'injected' })
})

test('createWatchSteerRuntime fails closed on turn mismatch, idle agent, ended turn, or empty text', () => {
  const bridge = fakeBridge()
  const runtime = createWatchSteerRuntime({ bridge })
  const agent = fakeAgent()

  // Before any claimed turn.
  assert.equal(runtime.handleSteer({ turnId: 'turn-1', steerId: 's0', text: 'nudge' }), false)
  assert.equal(bridge.activities.at(-1).reason, 'no-active-turn')

  runtime.setTurnContext({ turnId: 'turn-1', prompt: 'task' })
  runtime.claim(agent, 1)

  // Stale turnId mismatch.
  assert.equal(runtime.handleSteer({ turnId: 'turn-other', steerId: 's1', text: 'nudge' }), false)
  assert.equal(bridge.activities.at(-1).reason, 'turn-mismatch')

  // Idle agent — must never wake an idle turn.
  agent.setStatus('idle')
  assert.equal(runtime.handleSteer({ turnId: 'turn-1', steerId: 's2', text: 'nudge' }), false)
  assert.equal(bridge.activities.at(-1).reason, 'agent-not-running')
  agent.setStatus('running')

  // Empty text.
  assert.equal(runtime.handleSteer({ turnId: 'turn-1', steerId: 's3', text: '   ' }), false)
  assert.equal(bridge.activities.at(-1).reason, 'empty-text')

  // After turn/end, active turn clears.
  runtime.endTurn(agent.session, 1)
  assert.equal(runtime.handleSteer({ turnId: 'turn-1', steerId: 's4', text: 'nudge' }), false)
  assert.equal(bridge.activities.at(-1).reason, 'no-active-turn')
  assert.equal(agent.injected.length, 0)
  assert.equal(agent.steered.length, 0)
})

test('Marathon sustained deterministic stalls reach agent.inject without a judge', () => {
  let now = 0
  const bridge = fakeBridge()
  const runtime = createWatchSteerRuntime({ bridge })
  const agent = fakeAgent()
  const ledger = new WatchLedger({ now: () => now })
  const watcher = new Watcher({
    ledger,
    marathonEnabled: () => true,
    publish: () => {},
    now: () => now,
    wallNow: () => now,
    onSteer: frame => runtime.handleSteer(frame),
    autoSteerEnabled: () => true,
  })
  runtime.setTurnContext({ turnId: 'turn-1', prompt: 'stall' })
  runtime.claim(agent, 1)
  ledger.startTurn({ turnId: 'turn-1', prompt: 'stall', marathon: true })
  watcher.turnStarted({ marathon: true })
  const loop = () => {
    for (let i = 0; i < 3; i += 1) {
      ledger.noteFrame({ type: 'chat.tool_call', callId: 'same', name: 'browser_click', args: { label: 'Next' } })
      ledger.noteFrame({ type: 'chat.tool_result', callId: 'same', ok: true, text: 'clicked' })
    }
  }

  loop()
  watcher.tick()
  now = MARATHON_WATCH_STEER_LIMITS.sustainedMs - 1000
  watcher.tick()
  assert.equal(agent.injected.length, 0)
  now = MARATHON_WATCH_STEER_LIMITS.sustainedMs
  watcher.tick()
  assert.equal(agent.injected.length, 1, 'first sustained-stall advisory reaches agent.inject')
  assert.match(agent.injected[0].content[0].text, /<watcher_advisory kind="stuck">/u)

  now += MARATHON_WATCH_STEER_LIMITS.cooldownMs
  watcher.tick()
  assert.equal(agent.injected.length, 2, 'persistent stall delivers a repeated advisory')
  assert.equal(agent.steered.length, 0, 'never wakes the agent through agent.steer')

  now = 180_000
  watcher.tick()
  assert.equal(agent.injected.length, 2, 'a hard silent stall blocks further injection')
})

test('P5.1 deterministic churn summary reaches agent.inject sanitized and within the text cap', () => {
  let now = 0
  const bridge = fakeBridge()
  const runtime = createWatchSteerRuntime({ bridge })
  const agent = fakeAgent()
  const ledger = new WatchLedger({ now: () => now })
  const watcher = new Watcher({
    ledger,
    marathonEnabled: () => true,
    publish: () => {},
    now: () => now,
    wallNow: () => now,
    onSteer: frame => runtime.handleSteer(frame),
    autoSteerEnabled: () => true,
  })
  runtime.setTurnContext({ turnId: 'turn-churn', prompt: 'edit the document' })
  runtime.claim(agent, 1)
  ledger.startTurn({ turnId: 'turn-churn', prompt: 'edit the document', marathon: true })
  watcher.turnStarted({ marathon: true })

  for (let i = 0; i < 5; i += 1) {
    ledger.noteFrame({ type: 'chat.tool_call', callId: `shot-${i}`, name: 'browser_screenshot', args: { delay_ms: i } })
    ledger.noteFrame({ type: 'chat.tool_result', callId: `shot-${i}`, ok: true, text: 'captured' })
    ledger.noteFrame({ type: 'chat.tool_call', callId: `click-${i}`, name: 'browser_click', args: { label: i } })
    ledger.noteFrame({ type: 'chat.tool_result', callId: `click-${i}`, ok: true, text: 'clicked' })
  }
  ledger.noteFrame({ type: 'chat.tool_call', callId: 'shot-5', name: 'browser_screenshot', args: { delay_ms: 5 } })
  ledger.noteFrame({ type: 'chat.tool_result', callId: 'shot-5', ok: true, text: 'captured' })

  watcher.tick()
  now = MARATHON_WATCH_STEER_LIMITS.sustainedMs
  watcher.tick()
  assert.equal(agent.injected.length, 1)
  const text = agent.injected[0].content[0].text
  assert.match(text, /browser_screenshot ×6, browser_click ×5/u)
  assert.match(text, /Stop the edit\/undo\/screenshot loop/u)
  assert.ok(!text.includes('\u0000'))
  assert.equal(agent.steered.length, 0)
  const injectedLog = bridge.logs.find(entry => entry.type === 'watch.steer.injected')
  assert.ok(injectedLog.data.textChars <= 300)
})
