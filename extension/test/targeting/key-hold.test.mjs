import test from 'node:test'
import assert from 'node:assert/strict'
import { canvasBatchError, endDebuggerRun, execute, parsePressKeyArgs } from '../../sidepanel/browser.js'

/* ---------------------------------------------------------------- */
/* Key holds, repeats, and held modifiers                            */
/* ---------------------------------------------------------------- */

let nextTabId = 900

function chromeEvent() {
  const listeners = new Set()
  return {
    addListener: listener => listeners.add(listener),
    removeListener: listener => listeners.delete(listener),
  }
}

/**
 * Minimal executor harness: one capturable tab, a recording debugger, and the
 * page functions press_key needs.
 * @param {import('node:test').TestContext} t
 * @param {{failOn?: (method: string, params: Record<string, any>) => boolean}} [options]
 */
function fakeBrowser(t, options = {}) {
  const previousChrome = globalThis.chrome
  const previousCreateImageBitmap = globalThis.createImageBitmap
  const tab = {
    id: nextTabId++,
    windowId: 1,
    index: 0,
    active: true,
    title: 'Keys fixture',
    url: 'https://example.test/keys',
    status: 'complete',
  }
  const metrics = () => ({
    title: tab.title,
    url: tab.url,
    timeOrigin: 1_700_000_000_000,
    readyState: 'complete',
    viewport: { width: 800, height: 600, dpr: 1 },
    scroll: { x: 0, y: 0, maxX: 0, maxY: 0, container: 'document', pageHeight: 600, pageWidth: 800, atTop: true, atBottom: true },
    fingerprint: { url: tab.url, title: tab.title, scrollX: 0, scrollY: 0, textLen: 0, active: '', layout: [] },
  })
  const fake = { tab, commands: [], scriptCalls: [] }
  globalThis.createImageBitmap = async () => ({ width: 640, height: 360, close: () => {} })
  globalThis.chrome = {
    windows: { getCurrent: async () => ({ id: 1 }), update: async () => {} },
    tabs: {
      query: async () => [{ ...tab }],
      get: async () => ({ ...tab }),
      captureVisibleTab: async () => 'data:image/jpeg;base64,dW51c2Vk',
      onUpdated: chromeEvent(),
      onRemoved: chromeEvent(),
    },
    webNavigation: { getAllFrames: async () => [{ frameId: 0 }] },
    scripting: {
      executeScript: async request => {
        const name = request.func?.name
        fake.scriptCalls.push({ name, args: request.args })
        if (name === 'pageMetrics') return [{ result: metrics() }]
        if (name === 'labelPage') return [{ result: { ...metrics(), labels: [], knownLabels: [] } }]
        if (name === 'waitForPaint' || name === 'waitInPage') return [{ result: {} }]
        if (name === 'syntheticKeyPage') return [{ result: { dispatched: true } }]
        throw new Error(`unexpected page function ${name}`)
      },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      onEvent: chromeEvent(),
      onDetach: chromeEvent(),
      sendCommand: async (_target, method, params) => {
        fake.commands.push({ method, params })
        if (options.failOn?.(method, params) === true) throw new Error('cdp failure')
      },
    },
  }
  t.after(async () => {
    await endDebuggerRun().catch(() => {})
    globalThis.chrome = previousChrome
    globalThis.createImageBitmap = previousCreateImageBitmap
  })
  return fake
}

const keyEvents = fake => fake.commands.filter(command => command.method === 'Input.dispatchKeyEvent')

test('parsePressKeyArgs bounds holds, repeats, and held-modifier actions', () => {
  const held = parsePressKeyArgs({ key: 'Space', hold_ms: 300, repeat: 3 })
  assert.equal(held.action, 'press')
  assert.equal(held.holdMs, 300)
  assert.equal(held.repeat, 3)

  assert.throws(() => parsePressKeyArgs({ key: 'Space', hold_ms: 3_001 }), error => error.code === 'BAD_KEY' && /0 to 3000/u.test(error.message))
  assert.throws(() => parsePressKeyArgs({ key: 'Space', hold_ms: -1 }), error => error.code === 'BAD_KEY')
  assert.throws(() => parsePressKeyArgs({ key: 'Space', hold_ms: 1.5 }), error => error.code === 'BAD_KEY')
  assert.throws(() => parsePressKeyArgs({ key: 'Space', repeat: 51 }), error => error.code === 'BAD_KEY' && /0 to 50/u.test(error.message))
  assert.throws(() => parsePressKeyArgs({ key: 'Space', text: 'x' }), error => error.code === 'BAD_KEY' && /unknown argument "text"/u.test(error.message))
  assert.throws(() => parsePressKeyArgs({ key: 'Space', action: 'sideways' }), error => error.code === 'BAD_KEY' && /action must be/u.test(error.message))
  assert.throws(() => parsePressKeyArgs({ key: 'Space', action: 'down' }), error => error.code === 'BAD_KEY' && /modifier key/u.test(error.message))
  assert.throws(() => parsePressKeyArgs({ key: 'shift', action: 'down', hold_ms: 100 }), error => error.code === 'BAD_KEY' && /not valid with action/u.test(error.message))

  const down = parsePressKeyArgs({ key: 'ctrl', action: 'down' })
  assert.equal(down.key, 'Control')
  assert.equal(down.spec.keyCode, 17)
  assert.equal(down.mask, 2, 'a held modifier carries its own bit')
  assert.equal(down.modifierBit, 2)

  // Releasing is allowed for any tracked key so a failed release can be retried.
  const up = parsePressKeyArgs({ key: 'Space', action: 'up' })
  assert.equal(up.action, 'up')
  assert.equal(up.spec.key, ' ')
})

test('a held key stays down for the window and is always released', async t => {
  const fake = fakeBrowser(t)
  const startedAt = Date.now()
  const result = await execute('press_key', { key: 'Space', hold_ms: 300, view: 'none' }, {})
  const elapsed = Date.now() - startedAt

  const events = keyEvents(fake)
  assert.deepEqual(events.map(event => event.params.type), ['keyDown', 'keyUp'])
  assert.equal(events[0].params.key, ' ')
  assert.equal(events[0].params.text, ' ', 'a held printable key still types on keydown')
  assert.ok(elapsed >= 250, `the key stayed down for ${elapsed}ms`)
  assert.ok(result.pressed.heldMs >= 250, `reported ${result.pressed.heldMs}ms`)
  assert.equal(result.pressed.held, false)
  assert.equal(result.pressed.released, true)
  assert.deepEqual(result.pressed.heldKeys, [])
})

test('repeat sends auto-repeat keydowns inside the hold window', async t => {
  const fake = fakeBrowser(t)
  const result = await execute('press_key', { key: 'ArrowDown', hold_ms: 200, repeat: 3, view: 'none' }, {})

  const events = keyEvents(fake)
  // ArrowDown produces no text, so it dispatches rawKeyDown.
  assert.deepEqual(events.map(event => event.params.type), ['rawKeyDown', 'rawKeyDown', 'rawKeyDown', 'rawKeyDown', 'keyUp'])
  assert.deepEqual(events.slice(1, 4).map(event => event.params.autoRepeat), [true, true, true])
  assert.equal(events.at(-1).params.autoRepeat, undefined, 'the release is not an auto-repeat')
  assert.equal(result.pressed.repeats, 3)
  assert.equal(result.pressed.held, false)
})

test('repeat without hold_ms spaces the repeats 50ms apart', async t => {
  const fake = fakeBrowser(t)
  const result = await execute('press_key', { key: 'ArrowDown', repeat: 2, view: 'none' }, {})
  assert.equal(result.pressed.repeats, 2)
  assert.ok(result.pressed.heldMs >= 90, `held ${result.pressed.heldMs}ms`)
  assert.equal(keyEvents(fake).at(-1).params.type, 'keyUp')
})

test('a key that went down is released even when a repeat fails', async t => {
  const fake = fakeBrowser(t, { failOn: (method, params) => method === 'Input.dispatchKeyEvent' && params.autoRepeat === true })
  await assert.rejects(
    () => execute('press_key', { key: 'ArrowDown', hold_ms: 200, repeat: 2, view: 'none' }, {}),
    /cdp failure/u,
  )
  const events = keyEvents(fake)
  assert.equal(events.at(-1).params.type, 'keyUp', 'the release is still attempted after a failed repeat')
  // Nothing is left held, so a release attempt is refused instead of guessing.
  await assert.rejects(
    () => execute('press_key', { key: 'ArrowDown', action: 'up', view: 'none' }, {}),
    error => error.code === 'KEY_NOT_HELD',
  )
})

test('an undeliverable release fails loudly and keeps the key tracked', async t => {
  let failRelease = true
  const fake = fakeBrowser(t, {
    failOn: (method, params) => {
      if (method !== 'Input.dispatchKeyEvent' || params.type !== 'keyUp' || !failRelease) return false
      failRelease = false
      return true
    },
  })
  await assert.rejects(
    () => execute('press_key', { key: 'Space', hold_ms: 100, view: 'none' }, {}),
    error => error.code === 'KEY_UP_FAILED' && error.mutationPossible === true,
  )
  // The key is still tracked, so an explicit release is allowed and can retry.
  const retry = await execute('press_key', { key: 'Space', action: 'up', view: 'none' }, {})
  assert.equal(retry.pressed.action, 'up')
  assert.deepEqual(retry.pressed.heldKeys, [])
})

test('a held modifier stays down across calls and reaches later key input', async t => {
  const fake = fakeBrowser(t)
  const down = await execute('press_key', { key: 'shift', action: 'down', view: 'none' }, {})
  assert.equal(down.pressed.held, true)
  assert.equal(down.pressed.released, false)
  assert.deepEqual(down.pressed.heldKeys, ['Shift'])
  // A modifier produces no text, so its own keydown is a rawKeyDown.
  assert.equal(keyEvents(fake).at(-1).params.type, 'rawKeyDown')
  assert.equal(keyEvents(fake).at(-1).params.modifiers, 8, 'its own bit rides the keydown')

  await execute('press_key', { key: 'ArrowDown', view: 'none' }, {})
  const later = keyEvents(fake).filter(event => event.params.key === 'ArrowDown')
  assert.equal(later[0].params.modifiers, 8, 'a later key press sees the held shift')

  const up = await execute('press_key', { key: 'shift', action: 'up', view: 'none' }, {})
  assert.equal(up.pressed.action, 'up')
  assert.deepEqual(up.pressed.heldKeys, [])
  const release = keyEvents(fake).at(-1)
  assert.equal(release.params.type, 'keyUp')
  assert.equal(release.params.key, 'Shift')
  assert.equal(release.params.modifiers, 0, 'the released modifier no longer rides its own keyup')
})

test('holding and releasing are refused when the state does not match', async t => {
  const fake = fakeBrowser(t)
  await assert.rejects(
    () => execute('press_key', { key: 'shift', action: 'up', view: 'none' }, {}),
    error => error.code === 'KEY_NOT_HELD',
  )
  await execute('press_key', { key: 'shift', action: 'down', view: 'none' }, {})
  await assert.rejects(
    () => execute('press_key', { key: 'shift', action: 'down', view: 'none' }, {}),
    error => error.code === 'KEY_ALREADY_HELD',
  )
  // Only the four modifiers can be held across calls, so the per-tab hold
  // limit stays a defensive bound rather than a reachable refusal.
  for (const key of ['ctrl', 'alt', 'meta']) {
    await execute('press_key', { key, action: 'down', view: 'none' }, {})
  }
  const held = await execute('press_key', { key: 'shift', action: 'up', view: 'none' }, {})
  assert.deepEqual(held.pressed.heldKeys, ['Control', 'Alt', 'Meta'])
  assert.ok(keyEvents(fake).length > 0)
})

test('a held key does not survive a navigation of its tab', async t => {
  const fake = fakeBrowser(t)
  await execute('press_key', { key: 'shift', action: 'down', view: 'none' }, {})
  fake.tab.url = 'https://example.test/other'
  const after = await execute('press_key', { key: 'ArrowDown', view: 'none' }, {})
  assert.deepEqual(after.pressed.heldKeys, [], 'the stale entry is dropped with its document')
  const arrow = keyEvents(fake).filter(event => event.params.key === 'ArrowDown')
  assert.equal(arrow[0].params.modifiers, 0, 'the new document gets no stale modifier')
})

test('a held ctrl cannot close the tab with a later plain w', async t => {
  const fake = fakeBrowser(t)
  await execute('press_key', { key: 'ctrl', action: 'down', view: 'none' }, {})
  const before = fake.commands.length
  await assert.rejects(
    () => execute('press_key', { key: 'w', view: 'none' }, {}),
    error => error.code === 'KEY_REFUSED' && /closes the user's tab/u.test(error.message),
  )
  await assert.rejects(
    () => execute('press_key', { key: 'F4', view: 'none' }, {}),
    error => error.code === 'KEY_REFUSED',
  )
  assert.equal(fake.commands.length, before, 'no key event was dispatched for a refused chord')
  await execute('press_key', { key: 'ctrl', action: 'up', view: 'none' }, {})
})

test('a held alt cannot close the window with a later plain F4', async t => {
  const fake = fakeBrowser(t)
  await execute('press_key', { key: 'alt', action: 'down', view: 'none' }, {})
  const before = fake.commands.length
  await assert.rejects(
    () => execute('press_key', { key: 'F4', view: 'none' }, {}),
    error => error.code === 'KEY_REFUSED' && /closes the browser window/u.test(error.message),
  )
  assert.equal(fake.commands.length, before)
})

test('ending the turn releases every key that is still held', async t => {
  const fake = fakeBrowser(t)
  await execute('press_key', { key: 'shift', action: 'down', view: 'none' }, {})
  const before = keyEvents(fake).length
  await endDebuggerRun()
  const events = keyEvents(fake)
  assert.equal(events.length, before + 1)
  assert.equal(events.at(-1).params.type, 'keyUp')
  assert.equal(events.at(-1).params.key, 'Shift')
  await assert.rejects(
    () => execute('press_key', { key: 'shift', action: 'up', view: 'none' }, {}),
    error => error.code === 'KEY_NOT_HELD',
  )
})

test('a hold is never delivered through the synthetic fallback', async t => {
  const fake = fakeBrowser(t)
  globalThis.chrome.debugger.attach = async () => { throw new Error('debugger unavailable') }
  await assert.rejects(
    () => execute('press_key', { key: 'Space', hold_ms: 200, view: 'none' }, {}),
    error => error.code === 'DEBUGGER_FAILED',
  )
  assert.equal(fake.scriptCalls.some(call => call.name === 'syntheticKeyPage'), false)
})

test('batch rejects unknown press_key args and forwards a bounded hold', async t => {
  const fake = fakeBrowser(t)
  await assert.rejects(
    () => execute('batch', { view: 'none', actions: [{ op: 'press_key', args: { key: 'Enter', text: 'Continue' } }] }, {}),
    error => error.code === 'BAD_BATCH' && /unknown argument "text"/u.test(error.message) && /no actions ran/u.test(error.message),
  )
  assert.equal(fake.commands.length, 0, 'nothing ran for a malformed step')

  const result = await execute('batch', {
    view: 'none',
    actions: [{ op: 'press_key', args: { key: 'Space', hold_ms: 120 } }],
  }, {})
  assert.equal(result.batch.ok, true)
  assert.ok(result.actions[0].pressed.heldMs >= 100, `held ${result.actions[0].pressed.heldMs}ms`)
  assert.equal(keyEvents(fake).at(-1).params.type, 'keyUp')
})

const eventStates = fake => keyEvents(fake).map(({ params }) => [params.type, params.key, params.modifiers])
const noSyntheticInput = fake => assert.equal(fake.scriptCalls.some(call => call.name === 'syntheticKeyPage'), false)

test('explicit shift surrounds a standalone held and repeated key with modifier events', async t => {
  const fake = fakeBrowser(t)
  const result = await execute('press_key', { key: 'a', modifiers: ['shift'], hold_ms: 80, repeat: 2, view: 'none' }, {})
  assert.deepEqual(eventStates(fake), [
    ['rawKeyDown', 'Shift', 8],
    ['keyDown', 'A', 8], ['keyDown', 'A', 8], ['keyDown', 'A', 8],
    ['keyUp', 'A', 8], ['keyUp', 'Shift', 0],
  ])
  assert.deepEqual(keyEvents(fake).filter(event => event.params.autoRepeat).map(event => event.params.key), ['A', 'A'])
  assert.deepEqual(result.pressed.heldKeys, [])
  assert.equal(result.pressed.trusted, true)
})

test('composite modifiers go down cumulatively and up in reverse order', async t => {
  const fake = fakeBrowser(t)
  await execute('press_key', { key: 'shift+meta+ctrl+alt+ArrowLeft', modifiers: ['shift', 'ctrl'], view: 'none' }, {})
  assert.deepEqual(eventStates(fake), [
    ['rawKeyDown', 'Alt', 1], ['rawKeyDown', 'Control', 3],
    ['rawKeyDown', 'Meta', 7], ['rawKeyDown', 'Shift', 15],
    ['rawKeyDown', 'ArrowLeft', 15], ['keyUp', 'ArrowLeft', 15],
    ['keyUp', 'Shift', 7], ['keyUp', 'Meta', 3],
    ['keyUp', 'Control', 1], ['keyUp', 'Alt', 0],
  ])
})

test('a bare modifier and an inferred shift each get exactly one down and up', async t => {
  const fake = fakeBrowser(t)
  await execute('press_key', { key: 'Shift', modifiers: ['shift'], view: 'none' }, {})
  await execute('press_key', { key: '!', view: 'none' }, {})
  assert.deepEqual(eventStates(fake), [
    ['rawKeyDown', 'Shift', 8], ['keyUp', 'Shift', 0],
    ['rawKeyDown', 'Shift', 8], ['keyDown', '!', 8],
    ['keyUp', '!', 8], ['keyUp', 'Shift', 0],
  ])
})

test('a nested chord never presses or releases an already-held modifier', async t => {
  const fake = fakeBrowser(t)
  await execute('press_key', { key: 'shift', action: 'down', view: 'none' }, {})
  const result = await execute('press_key', { key: 'ctrl+shift+ArrowLeft', hold_ms: 40, view: 'none' }, {})
  assert.deepEqual(result.pressed.heldKeys, ['Shift'])
  await execute('press_key', { key: 'ArrowRight', view: 'none' }, {})
  await execute('press_key', { key: 'shift', action: 'up', view: 'none' }, {})
  assert.deepEqual(eventStates(fake), [
    ['rawKeyDown', 'Shift', 8], ['rawKeyDown', 'Control', 10],
    ['rawKeyDown', 'ArrowLeft', 10], ['keyUp', 'ArrowLeft', 10], ['keyUp', 'Control', 8],
    ['rawKeyDown', 'ArrowRight', 8], ['keyUp', 'ArrowRight', 8], ['keyUp', 'Shift', 0],
  ])
})

test('a batch preserves held-modifier ownership around modifier plus hold steps', async t => {
  const fake = fakeBrowser(t)
  const result = await execute('batch', { view: 'none', actions: [
    { op: 'press_key', args: { key: 'shift', action: 'down' } },
    { op: 'press_key', args: { key: 'ArrowDown', modifiers: ['shift', 'ctrl'], hold_ms: 60, repeat: 1 } },
    { op: 'press_key', args: { key: 'shift', action: 'up' } },
  ] }, {})
  assert.equal(result.batch.ok, true)
  assert.deepEqual(result.actions[1].pressed.heldKeys, ['Shift'])
  assert.deepEqual(eventStates(fake), [
    ['rawKeyDown', 'Shift', 8], ['rawKeyDown', 'Control', 10],
    ['rawKeyDown', 'ArrowDown', 10], ['rawKeyDown', 'ArrowDown', 10],
    ['keyUp', 'ArrowDown', 10], ['keyUp', 'Control', 8], ['keyUp', 'Shift', 0],
  ])
})

test('failed modifier setup unwinds attempted modifiers without a main key or fallback', async t => {
  const fake = fakeBrowser(t, { failOn: (method, params) => method === 'Input.dispatchKeyEvent' && params.type === 'rawKeyDown' && params.key === 'Control' })
  await assert.rejects(execute('press_key', { key: 'alt+ctrl+ArrowLeft', view: 'none' }, {}), error => /cdp failure/u.test(error.message) && error.mutationPossible === true)
  assert.deepEqual(eventStates(fake), [
    ['rawKeyDown', 'Alt', 1], ['rawKeyDown', 'Control', 3],
    ['keyUp', 'Control', 1], ['keyUp', 'Alt', 0],
  ])
  noSyntheticInput(fake)
})

test('failed main-key delivery releases the possibly delivered key and its modifier', async t => {
  const fake = fakeBrowser(t, { failOn: (method, params) => method === 'Input.dispatchKeyEvent' && params.type === 'keyDown' })
  await assert.rejects(execute('press_key', { key: 'shift+a', view: 'none' }, {}), error => /cdp failure/u.test(error.message) && error.mutationPossible === true)
  assert.deepEqual(eventStates(fake), [
    ['rawKeyDown', 'Shift', 8], ['keyDown', 'A', 8], ['keyUp', 'A', 8], ['keyUp', 'Shift', 0],
  ])
  noSyntheticInput(fake)
})

test('failed repeat unwinds implicit modifiers but preserves an earlier held modifier', async t => {
  const fake = fakeBrowser(t, { failOn: (method, params) => method === 'Input.dispatchKeyEvent' && params.autoRepeat === true })
  await execute('press_key', { key: 'ctrl', action: 'down', view: 'none' }, {})
  await assert.rejects(execute('press_key', { key: 'shift+ArrowDown', repeat: 1, view: 'none' }, {}), error => /cdp failure/u.test(error.message) && error.mutationPossible === true)
  assert.deepEqual(eventStates(fake).slice(-2), [['keyUp', 'ArrowDown', 10], ['keyUp', 'Shift', 2]])
  assert.equal(keyEvents(fake).some(event => event.params.type === 'keyUp' && event.params.key === 'Control'), false)
  await execute('press_key', { key: 'ctrl', action: 'up', view: 'none' }, {})
  noSyntheticInput(fake)
})

test('an untimed failed key-up stays tracked, releases modifiers, and never falls back', async t => {
  let fail = true
  const fake = fakeBrowser(t, { failOn: (method, params) => method === 'Input.dispatchKeyEvent' && params.type === 'keyUp' && params.key === 'ArrowDown' && fail })
  await assert.rejects(execute('press_key', { key: 'shift+ArrowDown', view: 'none' }, {}), error => error.code === 'KEY_UP_FAILED' && error.mutationPossible === true)
  assert.deepEqual(eventStates(fake).slice(-2), [['keyUp', 'ArrowDown', 8], ['keyUp', 'Shift', 0]])
  fail = false
  const result = await execute('press_key', { key: 'ArrowDown', action: 'up', view: 'none' }, {})
  assert.deepEqual(result.pressed.heldKeys, [])
  assert.deepEqual(eventStates(fake).at(-1), ['keyUp', 'ArrowDown', 0])
  const before = keyEvents(fake).length
  await endDebuggerRun()
  assert.equal(keyEvents(fake).length, before, 'successful releases are not repeated by turn cleanup')
  noSyntheticInput(fake)
})

test('failed implicit modifier release stays tracked for turn cleanup', async t => {
  let fail = true
  const fake = fakeBrowser(t, { failOn: (method, params) => method === 'Input.dispatchKeyEvent' && params.type === 'keyUp' && params.key === 'Shift' && fail })
  await assert.rejects(execute('press_key', { key: 'shift+ArrowDown', view: 'none' }, {}), error => error.code === 'KEY_UP_FAILED' && /Shift/u.test(error.message))
  noSyntheticInput(fake)
  fail = false
  await endDebuggerRun()
  assert.deepEqual(eventStates(fake).slice(-2), [['keyUp', 'Shift', 0], ['keyUp', 'Shift', 0]])
  await assert.rejects(execute('press_key', { key: 'shift', action: 'up', view: 'none' }, {}), error => error.code === 'KEY_NOT_HELD')
})

test('aborting after modifier down cleans up before any main key is sent', async t => {
  const controller = new AbortController()
  const fake = fakeBrowser(t, { failOn: (method, params) => {
    if (method === 'Input.dispatchKeyEvent' && params.type === 'rawKeyDown' && params.key === 'Shift') controller.abort()
    return false
  } })
  await assert.rejects(execute('press_key', { key: 'shift+ArrowDown', view: 'none' }, {}, { signal: controller.signal }), error => error.code === 'COMMAND_ABORTED' && error.mutationPossible === true)
  assert.deepEqual(eventStates(fake), [['rawKeyDown', 'Shift', 8], ['keyUp', 'Shift', 0]])
  noSyntheticInput(fake)
})

test('aborting inside a long hold promptly releases the main key and implicit shift', async t => {
  const controller = new AbortController()
  const fake = fakeBrowser(t, { failOn: (method, params) => {
    if (method === 'Input.dispatchKeyEvent' && params.key === 'ArrowDown' && params.type === 'rawKeyDown') setTimeout(() => controller.abort(), 15)
    return false
  } })
  const started = performance.now()
  await assert.rejects(execute('press_key', { key: 'shift+ArrowDown', hold_ms: 3000, repeat: 2, view: 'none' }, {}, { signal: controller.signal }), error => error.code === 'COMMAND_ABORTED' && error.mutationPossible === true)
  assert.ok(performance.now() - started < 1000, 'abort does not wait for the hold/repeat window')
  assert.deepEqual(eventStates(fake), [
    ['rawKeyDown', 'Shift', 8], ['rawKeyDown', 'ArrowDown', 8], ['keyUp', 'ArrowDown', 8], ['keyUp', 'Shift', 0],
  ])
  noSyntheticInput(fake)
})

test('concurrent cleanup shares an in-flight release instead of sending a second key-up', async t => {
  const fake = fakeBrowser(t)
  const send = globalThis.chrome.debugger.sendCommand
  let entered
  let finish
  const releasing = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { finish = resolve })
  globalThis.chrome.debugger.sendCommand = async (...args) => {
    await send(...args)
    if (args[2]?.type === 'keyUp') { entered(); await gate }
  }
  const operation = execute('press_key', { key: 'Space', hold_ms: 10, view: 'none' }, {})
  await releasing
  const ending = endDebuggerRun()
  finish()
  await Promise.all([operation, ending])
  assert.deepEqual(eventStates(fake), [['keyDown', ' ', 0], ['keyUp', ' ', 0]])
})

test('explicit and effective closing chords refuse before any modifier event', async t => {
  const fake = fakeBrowser(t)
  for (const key of ['ctrl+w', 'meta+W', 'ctrl+F4', 'meta+F4', 'alt+F4', 'ctrl+shift+w']) {
    await assert.rejects(execute('press_key', { key, hold_ms: 20, view: 'none' }, {}), error => error.code === 'KEY_REFUSED')
  }
  assert.equal(keyEvents(fake).length, 0)
  await execute('press_key', { key: 'meta', action: 'down', view: 'none' }, {})
  for (const key of ['w', 'F4', 'shift+w']) {
    await assert.rejects(execute('press_key', { key, view: 'none' }, {}), error => error.code === 'KEY_REFUSED')
  }
  assert.equal(keyEvents(fake).length, 1, 'only the deliberate meta down was sent')
  noSyntheticInput(fake)
})

test('turn cleanup releases held modifiers in reverse order with current masks', async t => {
  const fake = fakeBrowser(t)
  await execute('press_key', { key: 'ctrl', action: 'down', view: 'none' }, {})
  await execute('press_key', { key: 'shift', action: 'down', view: 'none' }, {})
  await endDebuggerRun()
  assert.deepEqual(eventStates(fake).slice(-2), [['keyUp', 'Shift', 2], ['keyUp', 'Control', 0]])
})

test('a plain press cannot accidentally release the same modifier already held', async t => {
  const fake = fakeBrowser(t)
  await execute('press_key', { key: 'shift', action: 'down', view: 'none' }, {})
  await assert.rejects(execute('press_key', { key: 'Shift', view: 'none' }, {}), error => error.code === 'KEY_ALREADY_HELD')
  assert.deepEqual(eventStates(fake), [['rawKeyDown', 'Shift', 8]])
  noSyntheticInput(fake)
  await execute('press_key', { key: 'Shift', action: 'up', modifiers: ['ctrl'], view: 'none' }, {})
  assert.deepEqual(eventStates(fake).at(-1), ['keyUp', 'Shift', 0], 'release does not introduce requested but unheld modifiers')
})

test('only pre-input attachment failure permits an ordinary synthetic fallback', async t => {
  const fake = fakeBrowser(t)
  globalThis.chrome.debugger.attach = async () => { throw new Error('debugger unavailable') }
  const result = await execute('press_key', { key: 'ArrowDown', view: 'none' }, {})
  assert.equal(result.pressed.trusted, false)
  assert.equal(fake.scriptCalls.filter(call => call.name === 'syntheticKeyPage').length, 1)
  assert.equal(keyEvents(fake).length, 0)
})

test('attachment failure with an already-held modifier never uses synthetic input', async t => {
  const fake = fakeBrowser(t)
  await execute('press_key', { key: 'ctrl', action: 'down', view: 'none' }, {})
  globalThis.chrome.debugger.attach = async () => { throw new Error('debugger unavailable') }
  await assert.rejects(execute('press_key', { key: 'ArrowDown', view: 'none' }, {}), error => error.code === 'DEBUGGER_FAILED')
  noSyntheticInput(fake)
})

test('batch cancellation still stops later actions when modifier cleanup fails', async t => {
  const controller = new AbortController()
  let fail = true
  const fake = fakeBrowser(t, { failOn: (method, params) => {
    if (method !== 'Input.dispatchKeyEvent') return false
    if (params.type === 'rawKeyDown' && params.key === 'ArrowDown') controller.abort()
    return fail && params.type === 'keyUp' && params.key === 'Shift'
  } })
  await assert.rejects(execute('batch', { view: 'none', stop_on_error: false, actions: [
    { op: 'press_key', args: { key: 'shift+ArrowDown', hold_ms: 100 } },
    { op: 'press_key', args: { key: 'Enter' } },
  ] }, {}, { signal: controller.signal }), error => error.code === 'COMMAND_ABORTED' && error.mutationPossible === true && /Shift/u.test(error.message))
  assert.deepEqual(eventStates(fake), [
    ['rawKeyDown', 'Shift', 8], ['rawKeyDown', 'ArrowDown', 8], ['keyUp', 'ArrowDown', 8], ['keyUp', 'Shift', 0],
  ])
  noSyntheticInput(fake)
  fail = false
  await endDebuggerRun()
  assert.deepEqual(eventStates(fake).at(-1), ['keyUp', 'Shift', 0])
})

test('batch refuses a closing chord before implicitly pressing its modifiers', async t => {
  const fake = fakeBrowser(t)
  const result = await execute('batch', { view: 'none', actions: [
    { op: 'press_key', args: { key: 'ctrl+shift+w', hold_ms: 20 } },
  ] }, {})
  assert.equal(result.batch.ok, false)
  assert.equal(result.actions[0].error.code, 'KEY_REFUSED')
  assert.deepEqual(eventStates(fake), [])
  noSyntheticInput(fake)
})

test('canvas dialog batches keep press-and-release keys only', () => {
  const url = 'https://docs.google.com/document/d/abc/edit'
  const targets = new Map([
    [91, { role: 'textbox', popup: true, dialog: true, frameId: 0 }],
  ])
  const resolve = id => targets.get(id)
  const anchored = [{ op: 'click', args: { label: 91 } }]

  assert.equal(canvasBatchError(url, [...anchored, { op: 'press_key', args: { key: 'Enter' } }], resolve, { stopOnError: true }), undefined)
  assert.equal(canvasBatchError(url, [...anchored, { op: 'press_key', args: { key: 'Enter', hold_ms: 200 } }], resolve, { stopOnError: true })?.code, 'CANVAS_BATCH_UNSUPPORTED')
  assert.equal(canvasBatchError(url, [...anchored, { op: 'press_key', args: { key: 'Enter', repeat: 3 } }], resolve, { stopOnError: true })?.code, 'CANVAS_BATCH_UNSUPPORTED')
  assert.equal(canvasBatchError(url, [...anchored, { op: 'press_key', args: { key: 'shift', action: 'down' } }], resolve, { stopOnError: true })?.code, 'CANVAS_BATCH_UNSUPPORTED')
})
