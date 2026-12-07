#!/usr/bin/env node
/**
 * Real-extension key-hold gate against keys.html.
 *
 * Direct executor suite: it inspects the page's own keydown/keyup and click
 * records, so a hold, an auto-repeat, and a held modifier are judged by what
 * the page observed, never by the tool result. It does not evaluate model
 * decisions.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import WebSocket from 'ws'

const CDP = process.env.CDP_URL ?? 'http://127.0.0.1:9228'
const BASE = process.env.FIXTURE_URL ?? 'http://127.0.0.1:17872'
const extensionId = (() => {
  const hex = createHash('sha256').update(join(process.cwd(), 'extension')).digest('hex').slice(0, 32)
  return [...hex].map(char => String.fromCharCode(97 + parseInt(char, 16))).join('')
})()
const list = async () => (await fetch(`${CDP}/json`)).json()
const assertTrusted = events => {
  assert.ok(events.length > 0, 'the page recorded input')
  assert.ok(events.every(event => event.isTrusted === true), `untrusted input: ${JSON.stringify(events)}`)
}

async function connect(url) {
  const ws = new WebSocket(url, { maxPayload: 64 * 1024 * 1024 })
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  let seq = 0
  const pending = new Map()
  ws.on('message', data => {
    const message = JSON.parse(data.toString())
    if (message.id && pending.has(message.id)) {
      const entry = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) entry.reject(new Error(message.error.message))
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

const targets = await list()
let panelTarget = targets.find(target => target.type === 'page' && target.url.includes('/sidepanel/index.html'))
if (!panelTarget) {
  const version = await (await fetch(`${CDP}/json/version`)).json()
  const browser = await connect(version.webSocketDebuggerUrl)
  const created = await browser.send('Target.createTarget', { url: `chrome-extension://${extensionId}/sidepanel/index.html`, background: true })
  await new Promise(resolve => setTimeout(resolve, 900))
  panelTarget = (await list()).find(target => target.id === created.targetId)
  browser.close()
}
assert.ok(panelTarget, 'side panel target not found')
const panel = await connect(panelTarget.webSocketDebuggerUrl)
await panel.send('Runtime.enable')
async function evaluate(expression) {
  const result = await panel.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
  return result.result?.value
}

let debuggerStarted = false
try {
await evaluate(`(async () => {
  const tabs = await chrome.tabs.query({})
  let tab = tabs.find(item => item.url?.includes('/keys.html'))
  if (!tab) tab = await chrome.tabs.create({ url: '${BASE}/keys.html', active: true })
  else {
    await chrome.tabs.update(tab.id, { active: true })
    await chrome.tabs.update(tab.id, { url: '${BASE}/keys.html' })
  }
  await new Promise(resolve => setTimeout(resolve, 900))
  return 'reset'
})()`)
debuggerStarted = true
const debuggerRun = await evaluate(`(async () => {
  const mod = await import('./browser.js')
  await mod.beginDebuggerRun()
  return 'started'
})()`)
assert.equal(debuggerRun, 'started')

const prefix = `const mod = await import('./browser.js')
  const tabs = await chrome.tabs.query({})
  const tab = tabs.find(item => item.url?.includes('/keys.html'))
  const settings = { ...mod.DEFAULT_SETTINGS }
  const main = async name => (await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: name => {
    if (name === 'reset') return window.__resetKeyLog()
    if (name === 'keys') return window.__keyLog
    if (name === 'clicks') return window.__clickLog
    if (name === 'state') return { ...window.__gameState, downCodes: [...window.__pressedCodes] }
    if (name === 'focus') { document.getElementById('pad').focus(); return true }
    return null
  }, args: [name] }))[0].result
  const keys = () => main('keys')
  const clicks = () => main('clicks')
  const state = () => main('state')
  const reset = () => main('reset')
`

const setup = await evaluate(`(async () => { ${prefix}
  await reset()
  await main('focus')
  const view = await mod.execute('snapshot', {}, settings)
  const target = view.labels.find(label => label.text === 'Target')
  return { target: target?.id, pad: view.labels.find(label => label.text === 'Key pad')?.id }
})()`)
assert.ok(setup.target, 'the click target is labelled')
assert.ok(setup.pad, 'the key pad is labelled')

const held = await evaluate(`(async () => { ${prefix}
  await reset()
  await main('focus')
  const result = await mod.execute('press_key', { key: 'Space', hold_ms: 400, view: 'none' }, settings)
  return { pressed: result.pressed, log: await keys() }
})()`)
const spaceDown = held.log.filter(event => event.type === 'keydown' && event.key === ' ')
const spaceUp = held.log.filter(event => event.type === 'keyup' && event.key === ' ')
assert.equal(spaceDown.length, 1, JSON.stringify(held.log))
assert.equal(spaceUp.length, 1, JSON.stringify(held.log))
const heldFor = spaceUp[0].t - spaceDown[0].t
assert.ok(heldFor >= 300, `the page observed the key held for ${Math.round(heldFor)}ms`)
// A hidden panel throttles its timers, so a hold can overshoot its request;
// it must still stay bounded rather than wedge the executor.
assert.ok(heldFor <= 2_500, `the hold overshot its 400ms request by too much (${Math.round(heldFor)}ms)`)
assert.ok(held.pressed.heldMs >= 300, `the result reported ${held.pressed.heldMs}ms`)
assert.equal(held.pressed.held, false)
assertTrusted(held.log)
console.log(`PASS a held key stays down ${Math.round(heldFor)}ms and is released (page-observed)`)

const repeated = await evaluate(`(async () => { ${prefix}
  await reset()
  await main('focus')
  const result = await mod.execute('press_key', { key: 'ArrowDown', hold_ms: 250, repeat: 3, view: 'none' }, settings)
  return { pressed: result.pressed, log: await keys() }
})()`)
const arrowDowns = repeated.log.filter(event => event.type === 'keydown' && event.key === 'ArrowDown')
const arrowUps = repeated.log.filter(event => event.type === 'keyup' && event.key === 'ArrowDown')
assert.equal(arrowDowns.length, 4, JSON.stringify(repeated.log))
assert.deepEqual(arrowDowns.map(event => event.repeat), [false, true, true, true])
assert.equal(arrowUps.length, 1)
assert.equal(repeated.pressed.repeats, 3)
assertTrusted(repeated.log)
console.log('PASS auto-repeat sends one keydown plus three repeat keydowns and one keyup (page-observed)')

// Both entry points must drive a consumer that tracks Shift key state, not just
// shiftKey flags. The previous mask-only implementation recorded zero intake.
for (const batch of [false, true]) {
  const chord = await evaluate(`(async () => { ${prefix}
    await reset()
    await main('focus')
    const args = { key: 'a', modifiers: ['shift'], hold_ms: 180, repeat: 1 }
    if (${batch}) await mod.execute('batch', { view: 'none', actions: [{ op: 'press_key', args }] }, settings)
    else await mod.execute('press_key', { ...args, view: 'none' }, settings)
    return { log: await keys(), state: await state() }
  })()`)
  assertTrusted(chord.log)
  assert.deepEqual(chord.state, { moves: 2, intakeMoves: 2, downCodes: [] })
  assert.deepEqual(chord.log.map(event => [event.type, event.code]), [
    ['keydown', 'ShiftLeft'], ['keydown', 'KeyA'], ['keydown', 'KeyA'],
    ['keyup', 'KeyA'], ['keyup', 'ShiftLeft'],
  ])
  assert.deepEqual(chord.log.map(event => event.shift), [true, true, true, true, false])
  assert.deepEqual(chord.log[1].downCodes, ['ShiftLeft', 'KeyA'])
  assert.deepEqual(chord.log.at(-1).downCodes, [])
  console.log(`PASS ${batch ? 'batch' : 'standalone'} modifier+hold activates event-state intake and releases both keys (page-observed)`)
}

const nested = await evaluate(`(async () => { ${prefix}
  await reset()
  await main('focus')
  await mod.execute('press_key', { key: 'shift', action: 'down', view: 'none' }, settings)
  await mod.execute('batch', { view: 'none', actions: [
    { op: 'press_key', args: { key: 'shift+a', hold_ms: 120, repeat: 1 } },
  ] }, settings)
  const during = { log: await keys(), state: await state() }
  await mod.execute('press_key', { key: 'shift', action: 'up', view: 'none' }, settings)
  return { during, log: await keys(), state: await state() }
})()`)
assertTrusted(nested.log)
assert.deepEqual(nested.during.state, { moves: 2, intakeMoves: 2, downCodes: ['ShiftLeft'] })
assert.deepEqual(nested.during.log.filter(event => event.code === 'ShiftLeft').map(event => event.type), ['keydown'])
assert.deepEqual(nested.log.filter(event => event.code === 'ShiftLeft').map(event => event.type), ['keydown', 'keyup'])
assert.deepEqual(nested.state.downCodes, [])
console.log('PASS a nested modifier+hold does not release a separately held Shift (page-observed)')

const modifier = await evaluate(`(async () => { ${prefix}
  await reset()
  await main('focus')
  const down = await mod.execute('press_key', { key: 'shift', action: 'down', view: 'none' }, settings)
  const clicked = await mod.execute('click', { label: ${setup.target}, view: 'none' }, settings)
  const up = await mod.execute('press_key', { key: 'shift', action: 'up', view: 'none' }, settings)
  await mod.execute('click', { label: ${setup.target}, view: 'none' }, settings)
  return { down: down.pressed, up: up.pressed, clicked: clicked.clicked, log: await keys(), clicks: await clicks() }
})()`)
assert.equal(modifier.down.held, true)
assert.deepEqual(modifier.down.heldKeys, ['Shift'])
assert.equal(modifier.up.action, 'up')
assert.deepEqual(modifier.up.heldKeys, [])
assert.equal(modifier.clicks.length, 2, JSON.stringify(modifier.clicks))
assert.equal(modifier.clicks[0].shift, true, 'the click while shift was held reported shiftKey')
assert.equal(modifier.clicks[1].shift, false, 'the click after release reported no shiftKey')
const shiftEvents = modifier.log.filter(event => event.key === 'Shift')
assert.deepEqual(shiftEvents.map(event => event.type), ['keydown', 'keyup'])
assertTrusted(modifier.log)
assertTrusted(modifier.clicks)
console.log('PASS a held modifier reaches a later trusted click and is released (page-observed)')

const refused = await evaluate(`(async () => { ${prefix}
  await reset()
  await main('focus')
  await mod.execute('press_key', { key: 'ctrl', action: 'down', view: 'none' }, settings)
  let failure
  try { await mod.execute('press_key', { key: 'w', view: 'none' }, settings) }
  catch (error) { failure = { code: error.code, message: error.message } }
  const log = await keys()
  await mod.execute('press_key', { key: 'ctrl', action: 'up', view: 'none' }, settings)
  return { failure, log }
})()`)
assert.equal(refused.failure?.code, 'KEY_REFUSED', JSON.stringify(refused.failure))
assert.equal(refused.log.filter(event => event.key === 'w').length, 0, 'no w keydown reached the page')
assertTrusted(refused.log)
console.log('PASS a held ctrl cannot close the tab with a later plain w')

const turnEnd = await evaluate(`(async () => { ${prefix}
  await reset()
  await main('focus')
  await mod.execute('press_key', { key: 'alt', action: 'down', view: 'none' }, settings)
  await mod.endDebuggerRun()
  await new Promise(resolve => setTimeout(resolve, 300))
  const log = await keys()
  const held2 = await import('./browser.js')
  await held2.beginDebuggerRun()
  return { log }
})()`)
const altEvents = turnEnd.log.filter(event => event.key === 'Alt')
assert.deepEqual(altEvents.map(event => event.type), ['keydown', 'keyup'], JSON.stringify(turnEnd.log))
assert.deepEqual(turnEnd.log.at(-1).downCodes, [])
assertTrusted(turnEnd.log)
console.log('PASS ending the turn releases a key that was still held (page-observed)')

const debuggerRunEnd = await evaluate(`(async () => {
  const mod = await import('./browser.js')
  await mod.endDebuggerRun()
  return 'ended'
})()`)
assert.equal(debuggerRunEnd, 'ended')
debuggerStarted = false
console.log('\nALL KEY HOLD CHECKS PASSED')
} finally {
  if (debuggerStarted) {
    await evaluate(`(async () => {
      const mod = await import('./browser.js')
      await mod.endDebuggerRun()
      return 'ended'
    })()`).catch(() => {})
  }
  panel.close()
}
