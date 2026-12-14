import test from 'node:test'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { Bridge } from '../../bridge.mjs'

const TOKEN = 'test-token'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function queueMessages(ws) {
  const items = []
  const waiters = []
  const seen = []
  ws.on('message', data => {
    const message = JSON.parse(data.toString())
    seen.push(message)
    const index = waiters.findIndex(waiter => waiter.predicate(message))
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1)
      clearTimeout(waiter.timer)
      waiter.resolve(message)
    } else {
      items.push(message)
    }
  })
  return {
    seen,
    next(predicate = () => true, timeoutMs = 2_000) {
      const index = items.findIndex(predicate)
      if (index >= 0) return Promise.resolve(items.splice(index, 1)[0])
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve }
        waiter.timer = setTimeout(() => {
          const i = waiters.indexOf(waiter)
          if (i >= 0) waiters.splice(i, 1)
          reject(new Error('timed out waiting for a bridge message'))
        }, timeoutMs)
        waiters.push(waiter)
      })
    },
  }
}

async function connect(url, role, token = TOKEN, host) {
  const ws = new WebSocket(url)
  const messages = queueMessages(ws)
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  ws.send(JSON.stringify({ v: 1, type: 'hello', role, token, version: 1, ...(host ? { host } : {}) }))
  const hello = await messages.next(message => message.type === 'hello.ok')
  assert.equal(hello.type, 'hello.ok')
  return { ws, messages }
}

async function setup(t, options = {}) {
  const chats = []
  const events = []
  const bridge = new Bridge({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    log: () => {},
    onChat: (text, ws, message) => { chats.push({ text, ws, autoCapture: message.autoCapture }) },
    onNewChat: () => {},
    // Existing behavior tests do not exercise the reconnect window, so keep
    // them immediate; grace tests opt in explicitly.
    uiGraceMs: 0,
    onLog: entry => events.push(entry),
    ...options,
  })
  await bridge.start()
  t.after(async () => {
    await bridge.stop()
  })
  return { bridge, url: `ws://127.0.0.1:${bridge.port}/bridge`, chats, events }
}

/** @param {Array<{frame: Record<string, any>}>} events */
function uiWaitEvent(events) {
  return events.find(entry => entry.frame?.type === 'bridge.ui.wait')?.frame
}

test('routes a provider command to the sidebar and the result back', async t => {
  const { bridge, url } = await setup(t)
  const ui = await connect(url, 'ui')
  const tools = await connect(url, 'tools')
  t.after(() => { ui.ws.close(); tools.ws.close() })

  tools.ws.send(JSON.stringify({
    v: 1,
    type: 'browser.command',
    id: 'cmd-1',
    callId: 'call-1',
    command: { op: 'scroll', args: { direction: 'down' } },
  }))

  const forwarded = await ui.messages.next(message => message.type === 'browser.command')
  assert.equal(forwarded.id, 'cmd-1')
  assert.equal(forwarded.callId, 'call-1')
  assert.equal(forwarded.command.op, 'scroll')

  ui.ws.send(JSON.stringify({
    v: 1,
    type: 'browser.result',
    id: 'cmd-1',
    ok: true,
    result: { op: 'scroll', scroll: { y: 612, maxY: 2400 } },
  }))

  const result = await tools.messages.next(message => message.type === 'browser.result')
  assert.equal(result.id, 'cmd-1')
  assert.equal(result.ok, true)
  assert.equal(result.result.scroll.y, 612)
  assert.equal(bridge.upstream.size, 0)
})

test('companion auto-capture requests use the same sidebar transport', async t => {
  const { bridge, url } = await setup(t)
  const ui = await connect(url, 'ui')
  t.after(() => ui.ws.close())

  const pending = bridge.requestUi({ op: 'snapshot', args: { detail: 'normal' } }, 'auto', 1_000)
  const forwarded = await ui.messages.next(message => message.type === 'browser.command')
  assert.equal(forwarded.callId, 'auto')
  assert.equal(forwarded.command.op, 'snapshot')

  ui.ws.send(JSON.stringify({
    v: 1,
    type: 'browser.result',
    id: forwarded.id,
    ok: true,
    result: { op: 'snapshot', tab: { id: 1 }, image: { data: 'AAAA', mimeType: 'image/jpeg' } },
  }))
  const result = await pending
  assert.equal(result.tab.id, 1)
  assert.equal(result.image.mimeType, 'image/jpeg')
})

test('returns SIDE_PANEL_CLOSED to the provider when the sidebar is absent', async t => {
  const { url, events } = await setup(t)
  const tools = await connect(url, 'tools')
  t.after(() => tools.ws.close())

  tools.ws.send(JSON.stringify({
    v: 1,
    type: 'browser.command',
    id: 'cmd-2',
    callId: 'call-2',
    command: { op: 'snapshot', args: {} },
  }))
  const result = await tools.messages.next(message => message.type === 'browser.result')
  assert.equal(result.id, 'cmd-2')
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'SIDE_PANEL_CLOSED')
  assert.match(result.error.message, /reloading/)
  const wait = uiWaitEvent(events)
  assert.equal(wait.type, 'bridge.ui.wait')
  assert.equal(wait.connected, false)
  assert.equal(wait.command.op, 'snapshot')
})

test('fails pending provider commands with SIDE_PANEL_CLOSED when the sidebar disconnects', async t => {
  const { url } = await setup(t)
  const ui = await connect(url, 'ui')
  const tools = await connect(url, 'tools')
  t.after(() => tools.ws.close())

  tools.ws.send(JSON.stringify({
    v: 1,
    type: 'browser.command',
    id: 'cmd-3',
    callId: 'call-3',
    command: { op: 'snapshot', args: {} },
  }))
  await ui.messages.next(message => message.type === 'browser.command')
  ui.ws.close()

  const result = await tools.messages.next(message => message.type === 'browser.result')
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'SIDE_PANEL_CLOSED')
  assert.match(result.error.message, /disconnected/)
})

test('rejects a bad pairing token', async t => {
  const { url } = await setup(t)
  const ws = new WebSocket(url)
  t.after(() => ws.close())
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  const closed = new Promise(resolve => ws.once('close', code => resolve(code)))
  ws.send(JSON.stringify({ v: 1, type: 'hello', role: 'ui', token: 'wrong', version: 1 }))
  const code = await Promise.race([
    closed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('close timeout')), 2_000)),
  ])
  assert.equal(code, 4001)
})

test('forwards chat.send to the companion callback', async t => {
  const { url, chats } = await setup(t)
  const ui = await connect(url, 'ui')
  t.after(() => ui.ws.close())
  ui.ws.send(JSON.stringify({ v: 1, type: 'chat.send', text: 'hello', autoCapture: false }))
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(chats.length, 1)
  assert.equal(chats[0].text, 'hello')
  assert.equal(chats[0].autoCapture, false)
})

test('forwards live provider activity to the sidebar', async t => {
  const { url } = await setup(t)
  const ui = await connect(url, 'ui')
  const tools = await connect(url, 'tools')
  t.after(() => { ui.ws.close(); tools.ws.close() })

  tools.ws.send(JSON.stringify({
    v: 1,
    type: 'activity',
    activity: { kind: 'reasoning', text: 'checking the page', index: 0 },
  }))
  const activity = await ui.messages.next(message => message.type === 'chat.activity')
  assert.equal(activity.kind, 'reasoning')
  assert.equal(activity.text, 'checking the page')
})

test('requestUi waits for the sidebar to reconnect within the grace window', async t => {
  const { bridge, url, events } = await setup(t, { uiGraceMs: 500 })
  const pending = bridge.requestUi({ op: 'snapshot', args: { detail: 'normal' } }, 'auto', 1_000)
  assert.equal(bridge.uiWaiters.size, 1, 'request should be waiting for the sidebar')

  const ui = await connect(url, 'ui')
  t.after(() => ui.ws.close())

  const forwarded = await ui.messages.next(message => message.type === 'browser.command')
  assert.equal(forwarded.command.op, 'snapshot')
  ui.ws.send(JSON.stringify({
    v: 1,
    type: 'browser.result',
    id: forwarded.id,
    ok: true,
    result: { tab: { id: 7 } },
  }))
  const result = await pending
  assert.equal(result.tab.id, 7)
  assert.equal(bridge.uiRequests.size, 0)

  const wait = uiWaitEvent(events)
  assert.equal(wait.type, 'bridge.ui.wait')
  assert.equal(wait.connected, true)
  assert.equal(wait.command.op, 'snapshot')
  assert.ok(Number.isFinite(wait.waitedMs) && wait.waitedMs >= 0)
})

test('requestUi rejects with SIDE_PANEL_CLOSED after the grace window', async t => {
  const { bridge, events } = await setup(t, { uiGraceMs: 80 })
  const started = Date.now()
  await assert.rejects(
    bridge.requestUi({ op: 'snapshot', args: {} }, 'auto', 1_000),
    error => {
      assert.equal(error.code, 'SIDE_PANEL_CLOSED')
      assert.match(error.message, /may be reloading/)
      assert.match(error.message, /Retry this call once; if it fails again, stop/)
      return true
    },
  )
  assert.ok(Date.now() - started >= 60, 'should have waited for roughly the full grace window')
  assert.equal(bridge.uiWaiters.size, 0)
  assert.equal(bridge.uiRequests.size, 0)
  const wait = uiWaitEvent(events)
  assert.equal(wait.connected, false)
  assert.ok(wait.waitedMs >= 60)
})

test('holds a provider command until the sidebar reconnects within the grace window', async t => {
  const { bridge, url, events } = await setup(t, { uiGraceMs: 500 })
  const tools = await connect(url, 'tools')
  t.after(() => tools.ws.close())

  tools.ws.send(JSON.stringify({
    v: 1,
    type: 'browser.command',
    id: 'cmd-grace',
    callId: 'call-grace',
    command: { op: 'snapshot', args: { detail: 'normal' } },
  }))
  await sleep(40)
  assert.deepEqual(
    tools.messages.seen.filter(message => message.type === 'browser.result'),
    [],
    'the command must be held during the grace window',
  )

  const ui = await connect(url, 'ui')
  t.after(() => ui.ws.close())
  const forwarded = await ui.messages.next(message => message.type === 'browser.command')
  assert.equal(forwarded.id, 'cmd-grace')
  assert.equal(forwarded.command.op, 'snapshot')

  ui.ws.send(JSON.stringify({
    v: 1,
    type: 'browser.result',
    id: 'cmd-grace',
    ok: true,
    result: { op: 'snapshot', tab: { id: 3 } },
  }))
  const result = await tools.messages.next(message => message.type === 'browser.result')
  assert.equal(result.ok, true)
  assert.equal(result.result.tab.id, 3)
  assert.equal(bridge.upstream.size, 0)

  const wait = uiWaitEvent(events)
  assert.equal(wait.connected, true)
  assert.equal(wait.command.op, 'snapshot')
})

test('returns SIDE_PANEL_CLOSED to the provider after the grace window expires', async t => {
  const { url, events } = await setup(t, { uiGraceMs: 70 })
  const tools = await connect(url, 'tools')
  t.after(() => tools.ws.close())

  const started = Date.now()
  tools.ws.send(JSON.stringify({
    v: 1,
    type: 'browser.command',
    id: 'cmd-grace-timeout',
    callId: 'call-grace-timeout',
    command: { op: 'click', args: { label: '1' } },
  }))
  const result = await tools.messages.next(message => message.type === 'browser.result')
  assert.equal(result.id, 'cmd-grace-timeout')
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'SIDE_PANEL_CLOSED')
  assert.match(result.error.message, /disconnected or reloading/)
  assert.ok(Date.now() - started >= 60)
  assert.equal(uiWaitEvent(events).connected, false)
})

test('grace 0 preserves the immediate SIDE_PANEL_CLOSED rejection', async t => {
  const { bridge, events } = await setup(t, { uiGraceMs: 0 })
  const started = Date.now()
  await assert.rejects(
    bridge.requestUi({ op: 'snapshot', args: {} }, 'auto', 1_000),
    error => error.code === 'SIDE_PANEL_CLOSED',
  )
  assert.ok(Date.now() - started < 100, 'grace 0 must not wait')
  const wait = uiWaitEvent(events)
  assert.equal(wait.connected, false)
})

test('bridge stop during a grace wait rejects cleanly', async t => {
  const { bridge } = await setup(t, { uiGraceMs: 1_000 })
  const pending = bridge.requestUi({ op: 'snapshot', args: {} }, 'auto', 1_000)
  const direct = bridge.waitForUi(1_000)
  assert.equal(bridge.uiWaiters.size, 2)

  await sleep(20)
  await bridge.stop()

  await assert.rejects(pending, error => error.message === 'bridge stopped')
  await assert.rejects(direct, error => error.message === 'bridge stopped')
  assert.equal(bridge.uiWaiters.size, 0)
  assert.equal(bridge.uiRequests.size, 0)
  await assert.rejects(bridge.requestUi({ op: 'snapshot', args: {} }, 'auto', 1_000), error => error.message === 'bridge stopped')
})

test('waitForUi resolves on a sidebar hello and immediately when connected', async t => {
  const { bridge, url } = await setup(t, { uiGraceMs: 500 })
  const waiting = bridge.waitForUi(500)
  const ui = await connect(url, 'ui')
  t.after(() => ui.ws.close())
  await waiting
  assert.equal(bridge.hasUi(), true)
  await bridge.waitForUi(0)
  assert.equal(bridge.uiWaiters.size, 0)
})

test('rejects pending auto-capture with SIDE_PANEL_CLOSED when the sidebar disconnects', async t => {
  const { bridge, url } = await setup(t)
  const ui = await connect(url, 'ui')
  t.after(() => ui.ws.close())

  const pending = bridge.requestUi({ op: 'snapshot', args: {} }, 'auto', 1_000)
  await ui.messages.next(message => message.type === 'browser.command')
  ui.ws.close()

  await assert.rejects(pending, error => {
    assert.equal(error.code, 'SIDE_PANEL_CLOSED')
    assert.match(error.message, /disconnected/)
    return true
  })
  assert.equal(bridge.uiRequests.size, 0)
})

function makeBridge(options = {}) {
  return new Bridge({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    log: () => {},
    onChat: () => {},
    onNewChat: () => {},
    ...options,
  })
}

test('configures the UI grace window from option, CRAZYAGENT_UI_GRACE_MS, then the 8000ms default', () => {
  const previous = process.env.CRAZYAGENT_UI_GRACE_MS
  try {
    delete process.env.CRAZYAGENT_UI_GRACE_MS
    assert.equal(makeBridge().uiGraceMs, 8_000)
    assert.equal(makeBridge({ uiGraceMs: 0 }).uiGraceMs, 0)
    assert.equal(makeBridge({ uiGraceMs: 125 }).uiGraceMs, 125)

    process.env.CRAZYAGENT_UI_GRACE_MS = '275'
    assert.equal(makeBridge().uiGraceMs, 275)
    assert.equal(makeBridge({ uiGraceMs: 50 }).uiGraceMs, 50, 'an explicit option wins over the environment')

    process.env.CRAZYAGENT_UI_GRACE_MS = 'not-a-number'
    assert.equal(makeBridge().uiGraceMs, 8_000, 'an invalid environment value falls back to the default')
  } finally {
    if (previous === undefined) delete process.env.CRAZYAGENT_UI_GRACE_MS
    else process.env.CRAZYAGENT_UI_GRACE_MS = previous
  }
})

test('routes chat.stop to onStop exactly once without touching onChat', async t => {
  const stops = []
  const { url, chats } = await setup(t, {
    onStop: (ws, message) => { stops.push({ ws, message }) },
  })
  const ui = await connect(url, 'ui')
  t.after(() => ui.ws.close())

  ui.ws.send(JSON.stringify({ v: 1, type: 'chat.stop' }))
  await sleep(50)
  assert.equal(stops.length, 1)
  assert.equal(stops[0].message.type, 'chat.stop')
  assert.ok(stops[0].ws !== undefined)
  assert.equal(chats.length, 0, 'chat.stop must not be delivered as a prompt')
})

test('routes chat.resume with its saved session ID without starting a prompt or new chat', async t => {
  const resumed = []
  const { url, chats } = await setup(t, {
    onResumeChat: (sessionId, ws) => { resumed.push({ sessionId, ws }) },
  })
  const ui = await connect(url, 'ui')
  t.after(() => ui.ws.close())

  ui.ws.send(JSON.stringify({ v: 1, type: 'chat.resume', sessionId: 'session-stopped-1' }))
  await sleep(50)
  assert.equal(resumed.length, 1)
  assert.equal(resumed[0].sessionId, 'session-stopped-1')
  assert.ok(resumed[0].ws !== undefined)
  assert.equal(chats.length, 0)
})

test('survives a failing onStop handler and keeps the bridge alive', async t => {
  const { url } = await setup(t, {
    onStop: () => { throw new Error('stop handler exploded') },
  })
  const ui = await connect(url, 'ui')
  t.after(() => ui.ws.close())

  ui.ws.send(JSON.stringify({ v: 1, type: 'chat.stop' }))
  ui.ws.send(JSON.stringify({ v: 1, type: 'ping' }))
  const pong = await ui.messages.next(message => message.type === 'pong')
  assert.equal(pong.type, 'pong')
})

test('routes marathon.set to its own handler, never as a prompt; the tools role cannot send it', async t => {
  const sets = []
  const { url, chats } = await setup(t, {
    onMarathonSet: (message, ws) => { sets.push({ message, ws }) },
  })
  const ui = await connect(url, 'ui')
  const tools = await connect(url, 'tools')
  t.after(() => { ui.ws.close(); tools.ws.close() })

  ui.ws.send(JSON.stringify({ v: 1, type: 'marathon.set', enabled: true }))
  await sleep(50)
  assert.equal(sets.length, 1)
  assert.equal(sets[0].message.enabled, true)
  assert.ok(sets[0].ws !== undefined)
  assert.equal(chats.length, 0, 'marathon.set is chat-level state, not a prompt')

  // The provider role has no marathon path: the frame is logged and dropped.
  tools.ws.send(JSON.stringify({ v: 1, type: 'marathon.set', enabled: false }))
  await sleep(50)
  assert.equal(sets.length, 1)
})

test('routes marathon.watch.ack to its own handler; the tools role cannot send it', async t => {
  const acks = []
  const { url, chats } = await setup(t, {
    onMarathonWatchAck: (message, ws) => { acks.push({ message, ws }) },
  })
  const ui = await connect(url, 'ui')
  const tools = await connect(url, 'tools')
  t.after(() => { ui.ws.close(); tools.ws.close() })

  ui.ws.send(JSON.stringify({ v: 1, type: 'marathon.watch.ack', id: 'watch-1' }))
  await sleep(50)
  assert.equal(acks.length, 1)
  assert.equal(acks[0].message.id, 'watch-1')
  assert.equal(chats.length, 0, 'a watch ack is not a prompt')

  tools.ws.send(JSON.stringify({ v: 1, type: 'marathon.watch.ack', id: 'watch-2' }))
  await sleep(50)
  assert.equal(acks.length, 1)
})

test('survives a failing marathon.set handler and keeps the bridge alive', async t => {
  const { url } = await setup(t, {
    onMarathonSet: () => { throw new Error('marathon handler exploded') },
  })
  const ui = await connect(url, 'ui')
  t.after(() => ui.ws.close())

  ui.ws.send(JSON.stringify({ v: 1, type: 'marathon.set', enabled: true }))
  ui.ws.send(JSON.stringify({ v: 1, type: 'ping' }))
  const pong = await ui.messages.next(message => message.type === 'pong')
  assert.equal(pong.type, 'pong')
})

test('plan mode follows the current turn and synchronizes on provider connect', async t => {
  const { bridge, url } = await setup(t)
  bridge.setTurnId('turn-planned', { planMode: true })
  const tools = await connect(url, 'tools')
  t.after(() => tools.ws.close())
  const initial = await tools.messages.next(message => message.type === 'plan.mode')
  assert.deepEqual(initial, { v: 1, type: 'plan.mode', turnId: 'turn-planned', enabled: true, seed: null })

  bridge.setTurnId('turn-ordinary', { planMode: false })
  const ordinary = await tools.messages.next(message => message.type === 'plan.mode')
  assert.deepEqual(ordinary, { v: 1, type: 'plan.mode', turnId: 'turn-ordinary', enabled: false, seed: null })

  bridge.setTurnId('turn-resumed', { planMode: true })
  await tools.messages.next(message => message.type === 'plan.mode' && message.turnId === 'turn-resumed')
  tools.ws.close()
  await sleep(50)
  const resumed = await connect(url, 'tools')
  t.after(() => resumed.ws.close())
  const replayed = await resumed.messages.next(message => message.type === 'plan.mode')
  assert.deepEqual(replayed, { v: 1, type: 'plan.mode', turnId: 'turn-resumed', enabled: true, seed: null })

  bridge.setTurnId(undefined)
  const cleared = await resumed.messages.next(message => message.type === 'plan.mode')
  assert.deepEqual(cleared, { v: 1, type: 'plan.mode', turnId: null, enabled: false, seed: null })
})

test('turn context carries the raw prompt, follows reconnect, and clears with the turn', async t => {
  const { bridge, url } = await setup(t)
  bridge.setTurnId('turn-raw', { userPrompt: 'click the Bold button' })
  const tools = await connect(url, 'tools')
  t.after(() => tools.ws.close())
  const initial = await tools.messages.next(message => message.type === 'turn.context')
  assert.deepEqual(initial, { v: 1, type: 'turn.context', turnId: 'turn-raw', prompt: 'click the Bold button' })

  tools.ws.close()
  await sleep(50)
  const resumed = await connect(url, 'tools')
  t.after(() => resumed.ws.close())
  const replayed = await resumed.messages.next(message => message.type === 'turn.context')
  assert.deepEqual(replayed, initial)

  bridge.setTurnId(undefined)
  const cleared = await resumed.messages.next(message => message.type === 'turn.context')
  assert.deepEqual(cleared, { v: 1, type: 'turn.context', turnId: null, prompt: '' })
})

test('plan mode carries the M2 plan seed and clears it with the turn', async t => {
  const { bridge, url } = await setup(t)
  const seed = { revision: 4, items: [{ content: 'Fill the form', status: 'in_progress' }, { content: 'Verify', status: 'pending' }] }
  bridge.setTurnId('turn-seeded', { planMode: true, planSeed: seed })
  const tools = await connect(url, 'tools')
  t.after(() => tools.ws.close())
  const initial = await tools.messages.next(message => message.type === 'plan.mode')
  assert.deepEqual(initial, { v: 1, type: 'plan.mode', turnId: 'turn-seeded', enabled: true, seed })

  // A non-record seed is dropped (the provider validates strictly anyway).
  bridge.setTurnId('turn-bad-seed', { planMode: true, planSeed: 'nope' })
  const bad = await tools.messages.next(message => message.type === 'plan.mode' && message.turnId === 'turn-bad-seed')
  assert.equal(bad.seed, null)

  bridge.setTurnId(undefined)
  const cleared = await tools.messages.next(message => message.type === 'plan.mode' && message.turnId === null)
  assert.deepEqual(cleared, { v: 1, type: 'plan.mode', turnId: null, enabled: false, seed: null })
})

test('confirm mode follows the current turn and synchronizes on provider connect', async t => {
  const { bridge, url } = await setup(t)
  bridge.setTurnId('turn-armed', { confirmMode: true })
  const tools = await connect(url, 'tools')
  t.after(() => tools.ws.close())
  const initial = await tools.messages.next(message => message.type === 'confirm.mode')
  assert.deepEqual(initial, { v: 1, type: 'confirm.mode', turnId: 'turn-armed', enabled: true })

  bridge.setTurnId('turn-ordinary', { confirmMode: false })
  const ordinary = await tools.messages.next(message => message.type === 'confirm.mode')
  assert.deepEqual(ordinary, { v: 1, type: 'confirm.mode', turnId: 'turn-ordinary', enabled: false })

  bridge.setTurnId('turn-resumed', { planMode: true, confirmMode: true })
  await tools.messages.next(message => message.type === 'confirm.mode' && message.turnId === 'turn-resumed')
  tools.ws.close()
  await sleep(50)
  const resumed = await connect(url, 'tools')
  t.after(() => resumed.ws.close())
  const replayed = await resumed.messages.next(message => message.type === 'confirm.mode')
  assert.deepEqual(replayed, { v: 1, type: 'confirm.mode', turnId: 'turn-resumed', enabled: true })
  const planReplayed = await resumed.messages.next(message => message.type === 'plan.mode')
  assert.deepEqual(planReplayed, { v: 1, type: 'plan.mode', turnId: 'turn-resumed', enabled: true, seed: null })

  bridge.setTurnId(undefined)
  const cleared = await resumed.messages.next(message => message.type === 'confirm.mode')
  assert.deepEqual(cleared, { v: 1, type: 'confirm.mode', turnId: null, enabled: false })
})

test('a guarded turn stamps click commands for the executor backstop and nothing else', async t => {
  const { bridge, url } = await setup(t)
  const ui = await connect(url, 'ui')
  const tools = await connect(url, 'tools')
  t.after(() => { ui.ws.close(); tools.ws.close() })
  const send = (id, command) => tools.ws.send(JSON.stringify({ v: 1, type: 'browser.command', id, callId: id, command }))
  const forwarded = id => ui.messages.next(message => message.type === 'browser.command' && message.id === id)

  bridge.setTurnId('turn-guarded', { confirmMode: true, confirmGuard: true })
  send('g-click', { op: 'click', args: { label: 9 } })
  assert.deepEqual((await forwarded('g-click')).command, { op: 'click', args: { label: 9, confirm_guard: true } })
  send('g-batch', { op: 'batch', args: { actions: [] } })
  assert.equal((await forwarded('g-batch')).command.args.confirm_guard, true)
  send('g-role', { op: 'click_role', args: { path: [{ role: 'button', name: 'Send' }] } })
  assert.equal((await forwarded('g-role')).command.args.confirm_guard, true)
  send('g-type', { op: 'type', args: { label: 2, text: 'x' } })
  assert.equal((await forwarded('g-type')).command.args.confirm_guard, true)
  send('g-scroll', { op: 'scroll', args: { direction: 'down' } })
  assert.deepEqual((await forwarded('g-scroll')).command, { op: 'scroll', args: { direction: 'down' } })

  // An approved turn of the same setting, and a turn with the setting off.
  bridge.setTurnId('turn-approved', { confirmMode: true, confirmGuard: false })
  send('a-click', { op: 'click', args: { label: 9 } })
  assert.deepEqual((await forwarded('a-click')).command, { op: 'click', args: { label: 9 } })
  bridge.setTurnId('turn-off', {})
  send('o-click', { op: 'click', args: { label: 9 } })
  assert.deepEqual((await forwarded('o-click')).command, { op: 'click', args: { label: 9 } })
})

test('settings.update control frames reach the control handler and chat.send keeps its confirm field', async t => {
  const controls = []
  const sends = []
  const { url } = await setup(t, {
    onControl: message => { controls.push(message) },
    onChat: (text, ws, message) => { sends.push({ text, message }) },
  })
  const ui = await connect(url, 'ui')
  t.after(() => ui.ws.close())

  ui.ws.send(JSON.stringify({ v: 1, type: 'settings.update', confirmIrreversible: true }))
  await sleep(50)
  assert.equal(controls.length, 1)
  assert.equal(controls[0].type, 'settings.update')
  assert.equal(controls[0].confirmIrreversible, true)

  ui.ws.send(JSON.stringify({ v: 1, type: 'chat.send', text: '', confirm: 'approve' }))
  await sleep(50)
  assert.equal(sends.length, 1)
  assert.equal(sends[0].message.confirm, 'approve')
})

test('captured images are reported to the image observer for both auto views and tool results', async t => {
  const images = []
  const { bridge, url } = await setup(t, { onImage: info => images.push(info) })
  const ui = await connect(url, 'ui')
  const tools = await connect(url, 'tools')
  t.after(() => { ui.ws.close(); tools.ws.close() })
  bridge.setTurnId('turn-9')

  const pending = bridge.requestUi({ op: 'auto_view', args: {} }, 'auto', 1_000)
  const auto = await ui.messages.next(message => message.type === 'browser.command')
  ui.ws.send(JSON.stringify({ v: 1, type: 'browser.result', id: auto.id, ok: true, result: { image: { data: 'AAAA', mimeType: 'image/jpeg', width: 4, height: 2 } } }))
  await pending

  tools.ws.send(JSON.stringify({ v: 1, type: 'browser.command', id: 'cmd-img', callId: 'call-img', command: { op: 'snapshot', args: {} } }))
  await ui.messages.next(message => message.type === 'browser.command')
  ui.ws.send(JSON.stringify({ v: 1, type: 'browser.result', id: 'cmd-img', ok: true, result: { image: { data: 'BBBB', mimeType: 'image/png' } } }))
  const result = await tools.messages.next(message => message.type === 'browser.result')
  // The provider still receives the untouched image.
  assert.equal(result.result.image.data, 'BBBB')

  // No image, and a failed result, are not reported.
  tools.ws.send(JSON.stringify({ v: 1, type: 'browser.command', id: 'cmd-text', callId: 'call-text', command: { op: 'scroll', args: {} } }))
  await ui.messages.next(message => message.type === 'browser.command')
  ui.ws.send(JSON.stringify({ v: 1, type: 'browser.result', id: 'cmd-text', ok: true, result: { text: 'page' } }))
  await tools.messages.next(message => message.type === 'browser.result' && message.id === 'cmd-text')

  assert.deepEqual(images.map(info => [info.source, info.callId, info.turnId, info.image.data]), [
    ['auto', 'auto', 'turn-9', 'AAAA'],
    ['tool', 'call-img', 'turn-9', 'BBBB'],
  ])
})

test('a companion capture carries its own image source and can refuse to wait for a missing panel', async t => {
  const images = []
  const { bridge, url } = await setup(t, { onImage: info => images.push(info) })
  const started = Date.now()
  await assert.rejects(bridge.requestUi({ op: 'snapshot', args: {} }, 'auto', 1_000, { source: 'manual', wait: false }), /side panel/iu)
  assert.ok(Date.now() - started < 500, 'wait:false must not sit through the reconnect grace period')

  const ui = await connect(url, 'ui')
  t.after(() => ui.ws.close())
  const pending = bridge.requestUi({ op: 'snapshot', args: { detail: 'normal' } }, 'auto', 1_000, { source: 'manual', wait: false })
  const command = await ui.messages.next(message => message.type === 'browser.command')
  ui.ws.send(JSON.stringify({ v: 1, type: 'browser.result', id: command.id, ok: true, result: { image: { data: 'CCCC', mimeType: 'image/jpeg' } } }))
  await pending
  assert.deepEqual(images.map(info => [info.source, info.image.data]), [['manual', 'CCCC']])
})

test('the bridge reports whether the side panel or the background worker is the executor', async t => {
  const { bridge, url } = await setup(t)
  assert.equal(bridge.executorHost(), null)
  const panel = await connect(url, 'ui')
  t.after(() => panel.ws.close())
  assert.equal(bridge.executorHost(), 'panel')
  panel.ws.close()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(bridge.executorHost(), null)
})

test('W3 sendWatchSteer forwards watch.steer to tools only when turnId matches the active turn', async t => {
  const { bridge, url } = await setup(t)
  const tools = await connect(url, 'tools')
  t.after(() => tools.ws.close())

  // No active turn -> refused fail-closed.
  assert.equal(bridge.sendWatchSteer({ turnId: 'turn-1', steerId: 's1', text: 'Change approach.' }), false)

  bridge.setTurnId('turn-1', { userPrompt: 'do work' })
  // Mismatched turnId or empty text -> refused.
  assert.equal(bridge.sendWatchSteer({ turnId: 'turn-other', steerId: 's2', text: 'Change approach.' }), false)
  assert.equal(bridge.sendWatchSteer({ turnId: 'turn-1', steerId: 's3', text: '   ' }), false)

  // Matching active turnId -> delivered over tools socket.
  assert.equal(bridge.sendWatchSteer({ turnId: 'turn-1', steerId: 's4', text: 'Try a different control.', kind: 'stuck', blocker: 'loop' }), true)
  const frame = await tools.messages.next(message => message.type === 'watch.steer')
  assert.deepEqual(frame, {
    v: 1,
    type: 'watch.steer',
    turnId: 'turn-1',
    steerId: 's4',
    text: 'Try a different control.',
    kind: 'stuck',
    blocker: 'loop',
  })
})

test('diary.* control frames reach onControl and diary.context syncs on tools connect/reconnect', async t => {
  const controls = []
  const { bridge, url } = await setup(t, {
    onControl: message => { controls.push(message) },
  })
  const ui = await connect(url, 'ui')
  t.after(() => ui.ws.close())

  ui.ws.send(JSON.stringify({ v: 1, type: 'diary.create', scope: 'global', title: 'OTP', content: 'Check email' }))
  await sleep(50)
  assert.equal(controls.length, 1)
  assert.equal(controls[0].type, 'diary.create')

  const entries = [{ id: 'd-1', sites: ['kimi.ai'], title: 'Kimi', content: 'Use alice@gmail.com' }]
  bridge.setTurnId('turn-d', { diaryContext: { entries, deliveredIds: [] } })
  const tools = await connect(url, 'tools')
  t.after(() => tools.ws.close())
  const synced = await tools.messages.next(message => message.type === 'diary.context')
  assert.deepEqual(synced, { v: 1, type: 'diary.context', turnId: 'turn-d', entries, deliveredIds: [] })

  bridge.syncDiaryContext({ entries: [...entries, { id: 'd-2', sites: ['notion.so'], title: 'Notion', content: 'Work' }] })
  const updated = await tools.messages.next(message => message.type === 'diary.context' && message.entries.length === 2)
  assert.equal(updated.turnId, 'turn-d')

  bridge.setTurnId(undefined)
  const cleared = await tools.messages.next(message => message.type === 'diary.context' && message.turnId === null)
  assert.equal(cleared.entries.length, 2)
  assert.deepEqual(cleared.deliveredIds, [])
})

test('update.* control frames reach onControl', async t => {
  const controls = []
  const { url } = await setup(t, {
    onControl: message => { controls.push(message) },
  })
  const ui = await connect(url, 'ui')
  t.after(() => ui.ws.close())

  ui.ws.send(JSON.stringify({ v: 1, type: 'update.check' }))
  ui.ws.send(JSON.stringify({ v: 1, type: 'update.install' }))
  ui.ws.send(JSON.stringify({ v: 1, type: 'session_rules.add', text: 'do not submit' }))
  await sleep(50)
  assert.deepEqual(controls.map(item => item.type), ['update.check', 'update.install', 'session_rules.add'])
})

test('M1 activity coalescing batches burst deltas and flushes before boundaries and browser.command', async t => {
  const { bridge, url } = await setup(t, { activityCoalesceMs: 35 })
  const ui = await connect(url, 'ui')
  const tools = await connect(url, 'tools')
  t.after(() => { ui.ws.close(); tools.ws.close() })
  bridge.setTurnId('turn-m1')

  for (let i = 0; i < 12; i += 1) {
    tools.ws.send(JSON.stringify({ v: 1, type: 'activity', activity: { kind: 'reasoning', text: `r${i} ` } }))
  }
  tools.ws.send(JSON.stringify({ v: 1, type: 'activity', activity: { kind: 'text', text: 'hello ' } }))
  tools.ws.send(JSON.stringify({ v: 1, type: 'activity', activity: { kind: 'text', text: 'world' } }))
  tools.ws.send(JSON.stringify({ v: 1, type: 'activity', activity: { kind: 'tool-call-delta', id: 'tc1', name: 'browser_click', delta: '{"label":1}' } }))

  const a1 = await ui.messages.next(m => m.type === 'chat.activity')
  const a2 = await ui.messages.next(m => m.type === 'chat.activity')
  const a3 = await ui.messages.next(m => m.type === 'chat.activity')
  assert.deepEqual({ kind: a1.kind, text: a1.text, turnId: a1.turnId }, {
    kind: 'reasoning',
    text: Array.from({ length: 12 }, (_, i) => `r${i} `).join(''),
    turnId: 'turn-m1',
  })
  assert.deepEqual({ kind: a2.kind, text: a2.text }, { kind: 'text', text: 'hello world' })
  assert.equal(a3.kind, 'tool-call-delta')

  tools.ws.send(JSON.stringify({ v: 1, type: 'activity', activity: { kind: 'text', text: 'before cmd' } }))
  tools.ws.send(JSON.stringify({ v: 1, type: 'browser.command', id: 'cmd-coalesce', callId: 'c1', command: { op: 'snapshot', args: {} } }))

  const flushedBeforeCmd = await ui.messages.next(m => m.type === 'chat.activity' || m.type === 'browser.command')
  const cmdFrame = await ui.messages.next(m => m.type === 'chat.activity' || m.type === 'browser.command')
  assert.equal(flushedBeforeCmd.type, 'chat.activity')
  assert.equal(flushedBeforeCmd.text, 'before cmd')
  assert.equal(cmdFrame.type, 'browser.command')
  assert.equal(cmdFrame.id, 'cmd-coalesce')
})

test('M1 deadlineAt and browser.cancel forward cleanly, drop late results, and preserve LogStore order', async t => {
  const { bridge, url, events } = await setup(t)
  const ui = await connect(url, 'ui')
  const tools = await connect(url, 'tools')
  t.after(() => { ui.ws.close(); tools.ws.close() })
  bridge.setTurnId('turn-cancel')

  // deadlineAt forwarded to UI and browser.result logged in/ui before out/tools.
  const deadlineAt = Date.now() + 5_000
  tools.ws.send(JSON.stringify({
    v: 1,
    type: 'browser.command',
    id: 'cmd-keep',
    callId: 'call-keep',
    deadlineAt,
    command: { op: 'scroll', args: {} },
  }))
  const forwarded = await ui.messages.next(m => m.type === 'browser.command' && m.id === 'cmd-keep')
  assert.equal(forwarded.deadlineAt, deadlineAt)
  ui.ws.send(JSON.stringify({
    v: 1,
    type: 'browser.result',
    id: 'cmd-keep',
    ok: true,
    result: { op: 'scroll', image: { data: 'AAAA', mimeType: 'image/jpeg' } },
  }))
  const delivered = await tools.messages.next(m => m.type === 'browser.result' && m.id === 'cmd-keep')
  assert.equal(delivered.ok, true)
  await sleep(30)
  const resultLogs = events.filter(entry => entry.frame?.type === 'browser.result' && entry.frame?.id === 'cmd-keep')
  assert.deepEqual(resultLogs.map(entry => `${entry.direction}:${entry.role}`), ['in:ui', 'out:tools'])

  // tools browser.cancel forwards to UI and drops a late browser.result before reaching tools.
  tools.ws.send(JSON.stringify({
    v: 1,
    type: 'browser.command',
    id: 'cmd-abort',
    callId: 'call-abort',
    deadlineAt: Date.now() + 5_000,
    command: { op: 'click', args: { label: 1 } },
  }))
  await ui.messages.next(m => m.type === 'browser.command' && m.id === 'cmd-abort')
  tools.ws.send(JSON.stringify({ v: 1, type: 'browser.cancel', id: 'cmd-abort', reason: 'abort' }))
  const cancelToUi = await ui.messages.next(m => m.type === 'browser.cancel' && m.id === 'cmd-abort')
  assert.equal(cancelToUi.reason, 'abort')
  ui.ws.send(JSON.stringify({ v: 1, type: 'browser.result', id: 'cmd-abort', ok: true, result: { op: 'click' } }))
  await sleep(50)
  assert.equal(tools.messages.seen.some(m => m.type === 'browser.result' && m.id === 'cmd-abort'), false)

  // requestUi sends browser.cancel on timeout.
  await assert.rejects(bridge.requestUi({ op: 'snapshot', args: {} }, 'auto-timeout', 40), /within 40ms/)
  const autoCmd = await ui.messages.next(m => m.type === 'browser.command' && m.callId === 'auto-timeout')
  assert.equal(Number.isFinite(autoCmd.deadlineAt), true)
  const autoCancel = await ui.messages.next(m => m.type === 'browser.cancel' && m.id === autoCmd.id)
  assert.equal(autoCancel.reason, 'timeout')
})

test('identical UI reconnect notices are counted, not printed, inside the window', async t => {
  const logs = []
  const { bridge, url } = await setup(t, { log: message => logs.push(message) })

  // An MV3 service worker wakes and reconnects dozens of times per session.
  for (let index = 0; index < 3; index += 1) {
    const client = await connect(url, 'ui', TOKEN, 'background')
    t.after(() => client.ws.close())
  }
  assert.equal(logs.filter(message => message.includes('background executor connected')).length, 1)
  assert.equal(logs.filter(message => message.includes('more identical')).length, 0)

  await bridge.stop()
  const summaries = logs.filter(message => message.includes('more identical'))
  assert.equal(summaries.length, 1)
  assert.match(summaries[0], /2 more identical "bridge: background executor connected" notice\(s\) in the previous 60s/u)
})

test('the evicted UI is told whether a panel or the background executor took the slot', async t => {
  const { url } = await setup(t)

  const closedBy = ws => new Promise(resolve => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }))
  })

  const first = await connect(url, 'ui')
  const firstClosed = closedBy(first.ws)
  const background = await connect(url, 'ui', TOKEN, 'background')
  t.after(() => { first.ws.close(); background.ws.close() })
  const evictedByExecutor = await firstClosed
  assert.equal(evictedByExecutor.code, 4000)
  assert.match(evictedByExecutor.reason, /background executor/)

  const panel = await connect(url, 'ui')
  const panelClosed = closedBy(panel.ws)
  const otherPanel = await connect(url, 'ui')
  t.after(() => { panel.ws.close(); otherPanel.ws.close() })
  const evictedByPanel = await panelClosed
  assert.equal(evictedByPanel.code, 4000)
  assert.match(evictedByPanel.reason, /another side panel/)
})


test('turn context carries Docs tool arming independently of Docs guidance', async t => {
  const { bridge, url } = await setup(t)
  bridge.setTurnId('turn-docs-tools', { userPrompt: 'edit the document', docsMode: true })
  const tools = await connect(url, 'tools')
  t.after(() => tools.ws.close())
  const initial = await tools.messages.next(message => message.type === 'turn.context')
  assert.deepEqual(initial, { v: 1, type: 'turn.context', turnId: 'turn-docs-tools', prompt: 'edit the document', docsMode: true })

  bridge.setTurnId(undefined)
  const cleared = await tools.messages.next(message => message.type === 'turn.context')
  assert.deepEqual(cleared, { v: 1, type: 'turn.context', turnId: null, prompt: '' })

  bridge.setTurnId('turn-sheets-tools', { userPrompt: 'edit B5', sheetsMode: true, slidesMode: true })
  const sheetsCtx = await tools.messages.next(message => message.type === 'turn.context')
  assert.deepEqual(sheetsCtx, { v: 1, type: 'turn.context', turnId: 'turn-sheets-tools', prompt: 'edit B5', sheetsMode: true, slidesMode: true })
})
