import test from 'node:test'
import assert from 'node:assert/strict'
import { execute as executeBrowser } from '../../sidepanel/browser.js'
import {
  DragError,
  dispatchTrustedDrag,
  docsDragError,
  dragProbe,
  evaluateDragDestinationOutcome,
  applySurfaceUncertainty,
  evaluateDragOutcome,
  executeDrag,
  parseDragArgs,
} from '../../sidepanel/drag.js'

const box = (left = 20, top = 30, width = 60, height = 24) => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
  width,
  height,
})

function measuredSnapshot(overrides = {}) {
  return {
    connected: true,
    parent: 41,
    index: 0,
    bounds: box(),
    value: { measured: false },
    ariaValueNow: { measured: true, value: null },
    selection: { measured: true, collapsed: true, signature: 'empty', truncated: false },
    ...overrides,
  }
}

function destinationSnapshot(overrides = {}) {
  return {
    connected: true,
    children: { measured: true, signature: '[]', truncated: false },
    text: { measured: true, signature: 'destination', truncated: false },
    ...overrides,
  }
}

test('drag parsing normalizes labels, refs, positions, deltas, and timing', () => {
  assert.deepEqual(parseDragArgs({ label: 4, to_label: 9, to_position: 'bottom' }), {
    source: { label: 4 },
    destination: { label: 9, position: 'bottom' },
    holdMs: 60,
    settleMs: 150,
  })
  assert.deepEqual(parseDragArgs({ ref: 'e12', to_ref: '15', hold: 350, settle_ms: 0 }), {
    source: { label: 12 },
    destination: { label: 15, position: 'center' },
    holdMs: 350,
    settleMs: 0,
  })
  assert.deepEqual(parseDragArgs({ x: 10.5, y: 20, to_x: 100, to_y: 200 }), {
    source: { x: 10.5, y: 20 },
    destination: { x: 100, y: 200 },
    holdMs: 60,
    settleMs: 150,
  })
  assert.deepEqual(parseDragArgs({ label: 2, dy: -8 }).destination, { dx: 0, dy: -8 })
  assert.equal(parseDragArgs({ label: 2, dx: 0 }).destination.dx, 0, 'a zero-distance delta remains an intentional no-op request')
})

test('drag parsing rejects malformed and ambiguous requests with no mutation', () => {
  const rejected = [
    undefined, null, [], {}, { label: 1 },
    { label: 1, ref: 1, dx: 2 },
    { label: 1, x: 2, y: 3, dx: 2 },
    { x: 1, dx: 2 },
    { label: 0, dx: 2 },
    { label: 1.5, dx: 2 },
    { ref: 'e01', dx: 2 },
    { ref: '12x', dx: 2 },
    { label: 1, to_label: 2, to_ref: 2 },
    { label: 1, to_label: 2, dx: 2 },
    { label: 1, to_x: 2 },
    { label: 1, to_x: Number.NaN, to_y: 2 },
    { label: 1, dx: '2' },
    { label: 1, dx: 2, to_position: 'top' },
    { label: 1, to_label: 2, to_position: 'middle' },
    { label: 1, dx: 2, hold: -1 },
    { label: 1, dx: 2, hold_ms: 3_001 },
    { label: 1, dx: 2, hold: 2, hold_ms: 2 },
    { label: 1, dx: 2, settle_ms: 2.5 },
    { label: 1, dx: 2, target: 'surprise' },
  ]
  for (const args of rejected) {
    assert.throws(() => parseDragArgs(args), error => {
      assert.ok(error instanceof DragError)
      assert.equal(error.mutationPossible, false)
      return true
    }, JSON.stringify(args))
  }
})

test('executeDrag completes validation before touching its driver', async () => {
  let touched = false
  const io = new Proxy({}, { get: () => { touched = true; throw new Error('driver touched') } })
  await assert.rejects(executeDrag({ label: 1, to_label: 2, dx: 1 }, io), error => error.code === 'DRAG_DESTINATION_AMBIGUOUS')
  assert.equal(touched, false)
})

test('Docs drag guard preserves the existing selection prohibition without matching lookalikes', () => {
  const guarded = docsDragError('https://docs.google.com/document/d/abc/edit')
  assert.equal(guarded.code, 'DOCS_CANVAS_SELECT_UNSUPPORTED')
  assert.equal(guarded.mutationPossible, false)
  assert.match(guarded.message, /browser_docs_select_text/)
  for (const url of [
    'https://docs.google.com/spreadsheets/d/abc/edit',
    'https://docs.google.com/documentary',
    'https://docs.google.com.evil.test/document/d/abc',
    'http://docs.google.com/document/d/abc',
    'https://example.test/',
    undefined,
  ]) assert.equal(docsDragError(url), undefined)
})

test('outcome evaluation returns unchanged only when every applicable check is quiet', () => {
  const before = measuredSnapshot()
  const outcome = evaluateDragOutcome(before, measuredSnapshot())
  assert.equal(outcome.changed, false)
  assert.equal(outcome.complete, true)
  assert.deepEqual(outcome.unknownChecks, [])
  assert.deepEqual(outcome.signals, [])
})

test('outcome evaluation independently detects parent, index, bounds, value, ARIA, and selection', () => {
  const before = measuredSnapshot({ value: { measured: true, value: '20' } })
  const cases = [
    ['parent', measuredSnapshot({ parent: 99, value: { measured: true, value: '20' } })],
    ['index', measuredSnapshot({ index: 2, value: { measured: true, value: '20' } })],
    ['bounds', measuredSnapshot({ bounds: box(24), value: { measured: true, value: '20' } })],
    ['value', measuredSnapshot({ value: { measured: true, value: '75' } })],
    ['ariaValueNow', measuredSnapshot({ value: { measured: true, value: '20' }, ariaValueNow: { measured: true, value: '75' } })],
    ['selection', measuredSnapshot({ value: { measured: true, value: '20' }, selection: { measured: true, collapsed: false, signature: 'text', truncated: false } })],
  ]
  for (const [name, after] of cases) {
    const outcome = evaluateDragOutcome(before, after)
    assert.equal(outcome.changed, true, name)
    assert.equal(outcome.checks[name], 'changed', name)
    assert.equal(outcome.complete, true, name)
  }
  assert.equal(evaluateDragOutcome(before, measuredSnapshot({ bounds: box(21), value: { measured: true, value: '20' } })).changed, true, 'an exact 1px move is measured, not DRAG_NO_EFFECT')
  assert.equal(evaluateDragOutcome(before, measuredSnapshot({ bounds: box(23), value: { measured: true, value: '20' } })).changed, true, 'a 3px move is also measured')
  assert.equal(evaluateDragOutcome(before, measuredSnapshot({ bounds: box(20), value: { measured: true, value: '20' } })).changed, false, 'only identical bounds are unchanged')
})

test('an unmeasurable rerender is unknown, never unchanged', () => {
  const outcome = evaluateDragOutcome(measuredSnapshot(), measuredSnapshot({ connected: false, bounds: null }))
  assert.equal(outcome.changed, null)
  assert.equal(outcome.complete, false)
  assert.ok(outcome.unknownChecks.includes('bounds'))
  assert.ok(outcome.unknownChecks.includes('parent'))
  assert.ok(outcome.unknownChecks.includes('index'))
})

test('a measured selection change remains visible even when source checks become unknown', () => {
  const outcome = evaluateDragOutcome(measuredSnapshot(), measuredSnapshot({
    connected: false,
    bounds: null,
    selection: { measured: true, collapsed: false, signature: 'selected', truncated: false },
  }))
  assert.equal(outcome.changed, true)
  assert.equal(outcome.complete, false)
  assert.deepEqual(outcome.signals, ['selection-changed'])
})

test('collapsed caret movement is not selected-text evidence', () => {
  const outcome = evaluateDragOutcome(
    measuredSnapshot({ selection: { measured: true, collapsed: true, signature: 'range-0', truncated: false } }),
    measuredSnapshot({ selection: { measured: true, collapsed: true, signature: 'range-1', truncated: false } }),
  )
  assert.equal(outcome.changed, false)
  assert.equal(outcome.checks.selection, 'unchanged')
})

test('missing measurements and truncated identical selections cannot prove a no-op', () => {
  const missing = evaluateDragOutcome(measuredSnapshot(), measuredSnapshot({ bounds: null }))
  assert.equal(missing.changed, null)
  const truncated = evaluateDragOutcome(
    measuredSnapshot({ selection: { measured: true, collapsed: false, signature: 'same', truncated: true } }),
    measuredSnapshot({ selection: { measured: true, collapsed: false, signature: 'same', truncated: true } }),
  )
  assert.equal(truncated.changed, null)
  assert.equal(truncated.checks.selection, 'unknown')
})

test('destination evidence detects scoped child/text effects and stays unknown when unmeasurable', () => {
  const before = destinationSnapshot()
  const children = evaluateDragDestinationOutcome(before, destinationSnapshot({
    children: { measured: true, signature: '[42]', truncated: false },
  }))
  assert.equal(children.changed, true)
  assert.deepEqual(children.signals, ['destination-children-changed'])
  const text = evaluateDragDestinationOutcome(before, destinationSnapshot({
    text: { measured: true, signature: 'drop receipt', truncated: false },
  }))
  assert.equal(text.changed, true)
  assert.deepEqual(text.signals, ['destination-text-changed'])
  assert.equal(evaluateDragDestinationOutcome(before, destinationSnapshot()).changed, false)
  const rerendered = evaluateDragDestinationOutcome(before, destinationSnapshot({ connected: false }))
  assert.equal(rerendered.changed, null)
  assert.equal(rerendered.complete, false)
})

function fakeCdp(options = {}) {
  const calls = []
  const sleeps = []
  let listener
  let listening = false
  let pressedMoves = 0
  let failureCount = 0
  const data = options.data ?? { items: [{ type: 'text/plain', data: 'payload' }], dragOperationsMask: 1 }
  const io = {
    calls,
    sleeps,
    listening: () => listening,
    sendCommand: async (method, params) => {
      calls.push({ method, params })
      const shouldFail = options.failMethod === method
        && (options.failWhen === undefined || options.failWhen(params) === true)
        && failureCount++ === 0
      if (shouldFail) throw new Error(`failed ${method}`)
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' && params.buttons === 1) {
        pressedMoves += 1
        if (options.interceptAt === pressedMoves) listener?.(data)
      }
    },
    onDragIntercepted: callback => {
      listening = true
      listener = callback
      if (options.badUnsubscribe) return undefined
      return () => { listening = false }
    },
    sleep: async ms => { sleeps.push(ms) },
  }
  return { io, calls, sleeps }
}

const dispatchRequest = () => ({ from: { x: 10, y: 10 }, to: { x: 110, y: 10 }, holdMs: 60 })

test('trusted pointer drag holds, activates by 6px, interpolates, releases, and cleans interception', async () => {
  const fake = fakeCdp()
  const result = await dispatchTrustedDrag(dispatchRequest(), fake.io)
  assert.equal(result.mode, 'pointer')
  assert.equal(result.dropDispatched, false)
  assert.equal(result.mouseReleased, true)
  assert.equal(fake.io.listening(), false)
  assert.deepEqual(fake.calls[0], { method: 'Input.setInterceptDrags', params: { enabled: true } })
  assert.deepEqual(fake.calls.at(-1), { method: 'Input.setInterceptDrags', params: { enabled: false } })
  const mouse = fake.calls.filter(call => call.method === 'Input.dispatchMouseEvent')
  assert.equal(mouse[1].params.type, 'mousePressed')
  const pressedMoves = mouse.filter(call => call.params.type === 'mouseMoved' && call.params.buttons === 1)
  assert.equal(pressedMoves[0].params.x, 16)
  assert.ok(pressedMoves.length >= 8)
  assert.equal(pressedMoves.at(-1).params.x, 110)
  assert.equal(mouse.at(-1).params.type, 'mouseReleased')
  assert.ok(fake.sleeps.includes(60), 'the hold is paced')
  assert.ok(fake.sleeps.indexOf(60) < fake.sleeps.indexOf(16), 'the hold precedes step pacing')
  assert.equal(fake.calls.some(call => call.method === 'Input.dispatchDragEvent'), false)
})

test('slow move acks force one discarded frame each so a hidden-tab drag still finishes', async () => {
  const calls = []
  const resolvers = []
  const io = {
    sendCommand: async (method, params) => {
      calls.push({ method, type: params.type })
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved') {
        // A hidden tab never acks a coalesced move until a frame is forced.
        await new Promise(resolve => resolvers.push(resolve))
      }
      if (method === 'Page.captureScreenshot') {
        assert.deepEqual(params, { format: 'jpeg', quality: 1, optimizeForSpeed: true })
        for (const resolve of resolvers.splice(0)) resolve()
      }
    },
    onDragIntercepted: () => () => {},
    sleep: async () => {},
  }
  const result = await dispatchTrustedDrag({ from: { x: 10, y: 10 }, to: { x: 110, y: 10 }, holdMs: 0, intercept: false }, io)
  assert.equal(result.mouseReleased, true)
  const captures = calls.filter(call => call.method === 'Page.captureScreenshot')
  const moves = calls.filter(call => call.method === 'Input.dispatchMouseEvent' && call.type === 'mouseMoved')
  assert.ok(moves.length >= 8)
  assert.equal(captures.length, moves.length, 'every stalled move forced exactly one frame')
})

test('pointer-only dispatch can skip HTML5 interception without weakening release evidence', async () => {
  const fake = fakeCdp()
  const result = await dispatchTrustedDrag({ ...dispatchRequest(), intercept: false }, fake.io)
  assert.equal(result.mode, 'pointer')
  assert.equal(result.intercepted, false)
  assert.equal(result.mouseReleased, true)
  assert.equal(fake.calls.some(call => call.method === 'Input.setInterceptDrags'), false)
  assert.equal(fake.calls.some(call => call.params.type === 'mouseReleased'), true)
  assert.equal(fake.io.listening(), false)
})

test('dispatch validates before hover, after hover, and after the destination hold', async () => {
  const events = []
  await dispatchTrustedDrag({ ...dispatchRequest(), intercept: false, destinationHoldMs: 100 }, {
    beforeHover: async () => { events.push('beforeHover') },
    beforePress: async () => { events.push('beforePress') },
    beforeDrop: async () => { events.push('beforeDrop') },
    sendCommand: async (method, params) => { events.push(params.type ?? method) },
    onDragIntercepted: () => () => {},
    sleep: async ms => { events.push(`sleep:${ms}`) },
  })
  assert.ok(events.indexOf('beforeHover') < events.indexOf('mouseMoved'))
  assert.ok(events.indexOf('mouseMoved') < events.indexOf('beforePress'))
  assert.ok(events.indexOf('beforePress') < events.indexOf('mousePressed'))
  assert.ok(events.indexOf('sleep:100') < events.indexOf('beforeDrop'))
  assert.ok(events.indexOf('beforeDrop') < events.indexOf('mouseReleased'))
})

test('failed drop revalidation cancels outside the target and native drag replay', async () => {
  const fake = fakeCdp({ interceptAt: 1 })
  const beforeDrop = async () => {
    throw new DragError('DRAG_STALE_TARGET', 'destination moved', { mutationPossible: true })
  }
  await assert.rejects(dispatchTrustedDrag({ ...dispatchRequest(), beforeDrop }, { ...fake.io, beforeDrop }), error => {
    assert.equal(error.mutationPossible, true)
    assert.equal(error.dispatch.dropCancelled, true)
    assert.equal(error.dispatch.dropDispatched, false)
    return true
  })
  assert.equal(fake.calls.some(call => call.method === 'Input.dispatchDragEvent' && call.params.type === 'drop'), false)
  assert.equal(fake.calls.some(call => call.method === 'Input.dispatchDragEvent' && call.params.type === 'dragCancel'), true)
  const release = fake.calls.findLast(call => call.params.type === 'mouseReleased')
  assert.deepEqual({ x: release.params.x, y: release.params.y }, { x: 0, y: 0 })
})

test('a zero-distance long press sends hold and release without inventing movement', async () => {
  const fake = fakeCdp()
  const result = await dispatchTrustedDrag({ from: { x: 10, y: 10 }, to: { x: 10, y: 10 }, holdMs: 350 }, fake.io)
  assert.equal(result.movementCount, 0)
  assert.ok(fake.sleeps.includes(350), 'the hold is paced')
  const moves = fake.calls.filter(call => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseMoved' && call.params.buttons === 1)
  assert.equal(moves.length, 0)
  assert.equal(fake.calls.some(call => call.params.type === 'mouseReleased'), true)
})

test('native HTML5 interception switches to drag events at the current step and never replays backwards', async () => {
  const fake = fakeCdp({ interceptAt: 3 })
  const result = await dispatchTrustedDrag(dispatchRequest(), fake.io)
  assert.equal(result.mode, 'html5')
  assert.equal(result.intercepted, true)
  assert.equal(result.dropDispatched, true)
  assert.equal(Object.hasOwn(result, 'changed'), false, 'drop dispatch is not an outcome verdict')
  const dragEvents = fake.calls.filter(call => call.method === 'Input.dispatchDragEvent')
  assert.equal(dragEvents[0].params.type, 'dragEnter')
  assert.equal(dragEvents.at(-1).params.type, 'drop')
  assert.equal(dragEvents.at(-1).params.x, 110)
  assert.ok(dragEvents.some(call => call.params.type === 'dragOver'))
  const enterX = dragEvents[0].params.x
  assert.ok(dragEvents.slice(1).every(call => call.params.x >= enterX), 'native path stays monotonic after interception')
  const interceptionIndex = fake.calls.findIndex(call => call.method === 'Input.dispatchDragEvent')
  assert.equal(fake.calls.slice(interceptionIndex).some(call => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseMoved'), false)
  assert.equal(fake.calls.at(-2).params.type, 'mouseReleased')
  assert.equal(fake.io.listening(), false)
})

test('malformed native drag data fails honestly and still releases and disables interception', async () => {
  const fake = fakeCdp({ interceptAt: 1, data: {} })
  await assert.rejects(dispatchTrustedDrag(dispatchRequest(), fake.io), error => {
    assert.equal(error.code, 'DRAG_INTERCEPT_DATA')
    assert.equal(error.mutationPossible, true)
    return true
  })
  assert.equal(fake.calls.some(call => call.params.type === 'mouseReleased'), true)
  assert.deepEqual(fake.calls.at(-1), { method: 'Input.setInterceptDrags', params: { enabled: false } })
})

test('interception setup failure happens before input and cannot claim mutation', async () => {
  const fake = fakeCdp({ failMethod: 'Input.setInterceptDrags', failWhen: params => params.enabled })
  await assert.rejects(dispatchTrustedDrag(dispatchRequest(), fake.io), error => {
    assert.equal(error.code, 'DRAG_INPUT_FAILED')
    assert.equal(error.mutationPossible, false)
    return true
  })
  assert.equal(fake.calls.some(call => call.method === 'Input.dispatchMouseEvent'), false)
  assert.equal(fake.calls.at(-1).params.enabled, false)
})

test('press failure marks mutation possible and attempts release and cleanup', async () => {
  const fake = fakeCdp({ failMethod: 'Input.dispatchMouseEvent', failWhen: params => params.type === 'mousePressed' })
  await assert.rejects(dispatchTrustedDrag(dispatchRequest(), fake.io), error => {
    assert.equal(error.code, 'DRAG_INPUT_FAILED')
    assert.equal(error.mutationPossible, true)
    assert.equal(error.cleanupErrors, undefined, 'the compensating release and interception cleanup both succeed')
    return true
  })
  const mouse = fake.calls.filter(call => call.method === 'Input.dispatchMouseEvent')
  assert.equal(mouse.at(-1).params.type, 'mouseReleased')
  assert.equal(fake.calls.at(-1).params.enabled, false)
})

test('cleanup failure after a completed drag is not reported as clean success', async () => {
  const fake = fakeCdp({ failMethod: 'Input.setInterceptDrags', failWhen: params => !params.enabled })
  await assert.rejects(dispatchTrustedDrag(dispatchRequest(), fake.io), error => {
    assert.equal(error.code, 'DRAG_CLEANUP_FAILED')
    assert.equal(error.mutationPossible, true)
    assert.equal(error.dispatch.mode, 'pointer')
    return true
  })
})

function fakeExecution(options = {}) {
  const tab = { id: 7, title: 'Drag fixture', url: 'https://example.test/drag' }
  const before = options.before ?? measuredSnapshot()
  const after = options.after ?? measuredSnapshot({ index: 1 })
  const destinationBefore = options.destinationBefore ?? destinationSnapshot()
  const afterDestination = options.afterDestination ?? destinationSnapshot()
  const probes = []
  const commands = []
  const events = []
  let listener
  let debuggerRuns = 0
  let tabReads = 0
  let pressedMoves = 0
  const labels = options.labels ?? {
    1: { frameId: 0, localId: 11 },
    2: { frameId: 0, localId: 22 },
  }
  const io = {
    probes,
    commands,
    events,
    debuggerRuns: () => debuggerRuns,
    getActiveTab: async () => {
      tabReads += 1
      if (options.changeTabBeforeInput && tabReads > 1) return { ...tab, id: 8 }
      if (options.changeTabAfterInput && tabReads > 2) return { ...tab, id: 8 }
      return tab
    },
    assertCapturable: async () => {},
    resolveLabelTarget: (_tab, label) => labels[label],
    runInFrame: async (_tabId, frameId, func, [request]) => {
      assert.equal(func, dragProbe)
      probes.push({ frameId, ...request })
      if (request.phase === 'cleanup') return { ok: true }
      if (request.phase === 'prepare' && request.side === 'source' && options.sourceProbeError) throw new Error('source probe lost')
      if (request.phase === 'prepare' && request.side === 'destination' && options.destinationProbeError) throw new Error('destination probe lost')
      if (request.phase === 'revalidate') {
        const pressed = commands.some(call => call.params.type === 'mousePressed')
        const hovered = commands.some(call => call.params.type === 'mouseMoved')
        const stale = !hovered ? options.staleBeforeHover : pressed ? options.staleBeforeDrop : options.staleBeforePress
        if (stale === request.side) return { ok: false, code: 'DRAG_STALE_TARGET', message: `${request.side} changed` }
        return { ok: true }
      }
      if (request.phase === 'after') {
        if (options.measureError) return { ok: false, code: 'DRAG_MEASURE_FAILED', message: 'measurement unavailable' }
        return { ok: true, snapshot: after, source: after, destination: afterDestination, ...(options.listOrder ? { listOrder: options.listOrder } : {}) }
      }
      if (request.side === 'source') {
        return {
          ok: true,
          x: 20,
          y: 30,
          viewport: { width: 800, height: 600 },
          target: { tag: 'div', text: 'Source', native: options.native === true, surface: options.sourceSurface ?? null },
          before,
        }
      }
      const x = request.localId === undefined ? request.x : 180
      const y = request.localId === undefined ? request.y : 30
      if (x < 0 || y < 0 || x >= 800 || y >= 600) return { ok: false, code: 'DRAG_OFF_SCREEN', message: 'destination outside viewport' }
      return {
        ok: true,
        x,
        y,
        viewport: { width: 800, height: 600 },
        target: { tag: 'div', text: 'Destination', surface: options.destinationSurface ?? null },
        before: destinationBefore,
      }
    },
    withDebugger: async (_tabId, operation) => {
      debuggerRuns += 1
      events.push('debugger')
      if (options.debuggerAttachError) throw new Error('attach failed')
      const result = await operation()
      if (options.debuggerDetachError) throw new Error('detach failed')
      return result
    },
    sendCommand: async (_tabId, method, params) => {
      commands.push({ method, params })
      if (options.failEnable && method === 'Input.setInterceptDrags' && params.enabled) throw new Error('no interception')
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' && params.buttons === 1) {
        pressedMoves += 1
        if (options.native && pressedMoves === 1) listener?.({ items: [{ type: 'text/plain', data: 'payload' }] })
      }
    },
    onDragIntercepted: (_tabId, callback) => {
      listener = callback
      return () => {}
    },
    sleep: async ms => { events.push(`sleep:${ms}`) },
    framePointToTop: async (frameId, point) => ({ x: point.x + frameId * 50, y: point.y + frameId * 10 }),
  }
  return { io, tab, before, after, probes, commands, events }
}

test('executeDrag resolves label/ref aliases, destination position, and measured reorder', async () => {
  const fake = fakeExecution()
  const result = await executeDrag({ ref: 'e1', to_ref: 'e2', to_position: 'bottom' }, fake.io)
  assert.equal(result.changed, true)
  assert.equal(result.mutationPossible, true)
  assert.equal(result.drag.status, 'changed')
  assert.deepEqual(result.signals, ['index-changed'])
  assert.deepEqual(result.drag.from, { x: 20, y: 30 })
  assert.deepEqual(result.drag.to, { x: 180, y: 30 })
  const source = fake.probes.find(probe => probe.side === 'source')
  const destination = fake.probes.find(probe => probe.side === 'destination')
  assert.equal(source.localId, 11)
  assert.equal(destination.localId, 22)
  assert.equal(destination.position, 'bottom')
  assert.equal(fake.probes.at(-1).phase, 'cleanup')
  assert.equal(fake.io.debuggerRuns(), 1)
})

test('executeDrag returns the bounded visible sibling order after a measured reorder', async () => {
  const fake = fakeExecution({
    listOrder: {
      containerId: 41,
      container: 'ul "Alpha Beta"',
      items: [
        { index: 1, localId: 22, tag: 'li', text: 'Beta' },
        { index: 2, localId: 11, tag: 'li', text: 'Alpha' },
      ],
    },
  })
  const result = await executeDrag({ label: 1, to_label: 2 }, fake.io)
  assert.deepEqual(result.drag.listOrder, {
    containerId: 41,
    container: 'ul "Alpha Beta"',
    frameId: 0,
    items: [
      { index: 1, label: 22, tag: 'li', text: 'Beta' },
      { index: 2, label: 11, tag: 'li', text: 'Alpha' },
    ],
  })
})

test('executeDrag resolves coordinate and delta destinations for evidence and revalidation', async () => {
  const coordinate = fakeExecution()
  await executeDrag({ x: 20, y: 30, to_x: 200, to_y: 90 }, coordinate.io)
  assert.equal(coordinate.probes.filter(probe => probe.phase === 'prepare').length, 2)
  assert.equal(coordinate.probes[0].x, 20)
  assert.equal(coordinate.probes[0].localId, undefined)
  assert.equal(coordinate.probes[1].x, 200)

  const delta = fakeExecution()
  const result = await executeDrag({ label: 1, dx: 40, dy: -10 }, delta.io)
  assert.deepEqual(result.drag.to, { x: 60, y: 20 })
  const destination = delta.probes.find(probe => probe.side === 'destination' && probe.phase === 'prepare')
  assert.equal(destination.localId, undefined)
  assert.equal(destination.x, 60)
  assert.equal(destination.y, 20)
})

test('executeDrag maps source, destination, and delta points from child frames before CDP', async () => {
  const labelled = fakeExecution({ labels: {
    1: { frameId: 2, localId: 11 },
    2: { frameId: 3, localId: 22 },
  } })
  const result = await executeDrag({ label: 1, to_label: 2 }, labelled.io)
  assert.deepEqual(result.drag.from, { x: 120, y: 50 })
  assert.deepEqual(result.drag.to, { x: 330, y: 60 })

  const delta = fakeExecution({ labels: { 1: { frameId: 2, localId: 11 } } })
  const moved = await executeDrag({ label: 1, dx: 40, dy: -10 }, delta.io)
  assert.deepEqual(moved.drag.from, { x: 120, y: 50 })
  assert.deepEqual(moved.drag.to, { x: 160, y: 40 })
})

test('child-frame labels fail before input when no coordinate mapper is installed', async () => {
  const fake = fakeExecution({ labels: { 1: { frameId: 2, localId: 11 } } })
  delete fake.io.framePointToTop
  await assert.rejects(executeDrag({ label: 1, dx: 10 }, fake.io), error => {
    assert.equal(error.code, 'DRAG_FRAME_UNSUPPORTED')
    assert.equal(error.mutationPossible, false)
    return true
  })
  assert.equal(fake.io.debuggerRuns(), 0)
  assert.equal(fake.probes.at(-1).phase, 'cleanup')
})

test('a fully measured no-op fails even when native drop dispatch completed', async () => {
  const fake = fakeExecution({ native: true, after: measuredSnapshot() })
  await assert.rejects(executeDrag({ label: 1, to_label: 2 }, fake.io), error => {
    assert.equal(error.code, 'DRAG_NO_EFFECT')
    assert.equal(error.mutationPossible, true)
    assert.equal(error.dispatch.mode, 'html5')
    assert.equal(error.dispatch.dropDispatched, true)
    assert.equal(error.outcome.changed, false)
    assert.equal(error.outcome.complete, true)
    assert.equal(error.source?.tag, 'div')
    assert.equal(error.destination?.tag, 'div')
    return true
  })
  assert.equal(fake.probes.some(probe => probe.phase === 'after'), true)
  assert.equal(fake.probes.at(-1).phase, 'cleanup')
})

test('a quiet drag over an iframe, canvas, or video surface is unknown, never DRAG_NO_EFFECT', async () => {
  for (const options of [
    { sourceSurface: 'iframe', destinationSurface: 'iframe' },
    { sourceSurface: 'canvas' },
    { destinationSurface: 'video' },
  ]) {
    const fake = fakeExecution({ ...options, after: measuredSnapshot() })
    const result = await executeDrag({ x: 20, y: 30, to_x: 180, to_y: 30 }, fake.io)
    assert.equal(result.changed, null, JSON.stringify(options))
    assert.equal(result.ok, null)
    assert.equal(result.drag.status, 'unknown')
    assert.equal(result.drag.outcome.complete, false)
    assert.equal(result.mutationPossible, true)
    assert.deepEqual(result.drag.surface, Object.fromEntries([
      ...(options.sourceSurface ? [['source', options.sourceSurface]] : []),
      ...(options.destinationSurface ? [['destination', options.destinationSurface]] : []),
    ]))
    assert.equal(result.drag.distancePx, 160)
    // The DOM checks themselves are still reported honestly as unchanged.
    assert.equal(result.drag.sourceOutcome.changed, false)
  }
})

test('surface uncertainty keeps measured changes and leaves DOM-only outcomes alone', () => {
  const quiet = { changed: false, complete: true, signals: [], checks: {}, unknownChecks: {} }
  assert.equal(applySurfaceUncertainty(quiet, {}), quiet)
  assert.equal(applySurfaceUncertainty(quiet, { source: null, destination: undefined }), quiet)
  const moved = { ...quiet, changed: true, signals: ['bounds-changed'] }
  const kept = applySurfaceUncertainty(moved, { source: 'canvas' })
  assert.equal(kept.changed, true)
  assert.deepEqual(kept.signals, ['bounds-changed'])
  assert.deepEqual(kept.surface, { source: 'canvas' })
})

test('a measured DOM no-op still reports its distance for the short-drag hint', async () => {
  const fake = fakeExecution({ after: measuredSnapshot() })
  await assert.rejects(executeDrag({ label: 1, dx: 3 }, fake.io), error => {
    assert.equal(error.code, 'DRAG_NO_EFFECT')
    assert.equal(error.distancePx, 3)
    return true
  })
})

test('an unmeasurable rerender returns unknown instead of throwing no-op or claiming movement', async () => {
  const fake = fakeExecution({ after: measuredSnapshot({ connected: false, bounds: null }) })
  const result = await executeDrag({ label: 1, dx: 30 }, fake.io)
  assert.equal(result.changed, null)
  assert.equal(result.drag.status, 'unknown')
  assert.equal(result.drag.outcome.complete, false)
  assert.equal(result.mutationPossible, true)
  assert.equal(result.drag.dispatch.mode, 'pointer')
  assert.equal(result.ok, null)
})

test('a static source with a destination clone effect is changed, not a no-op', async () => {
  const fake = fakeExecution({
    native: true,
    after: measuredSnapshot(),
    afterDestination: destinationSnapshot({ children: { measured: true, signature: '[99]', truncated: false } }),
  })
  const result = await executeDrag({ label: 1, to_label: 2 }, fake.io)
  assert.equal(result.changed, true)
  assert.equal(result.ok, true)
  assert.equal(result.drag.sourceOutcome.changed, false)
  assert.equal(result.drag.destinationOutcome.changed, true)
  assert.deepEqual(result.signals, ['destination-children-changed'])
})

test('missing destination evidence stays unknown rather than proving a no-op or move', async () => {
  const fake = fakeExecution({ after: measuredSnapshot(), afterDestination: destinationSnapshot({ connected: false }) })
  const result = await executeDrag({ label: 1, to_label: 2 }, fake.io)
  assert.equal(result.changed, null)
  assert.equal(result.ok, null)
  assert.equal(result.drag.sourceOutcome.changed, false)
  assert.equal(result.drag.destinationOutcome.changed, null)
})

test('stale targets stop before hover, after hover, and before drop with distinct mutation contracts', async () => {
  const beforeHover = fakeExecution({ staleBeforeHover: 'source' })
  await assert.rejects(executeDrag({ label: 1, to_label: 2 }, beforeHover.io), error => {
    assert.equal(error.code, 'DRAG_STALE_TARGET')
    assert.equal(error.mutationPossible, false)
    return true
  })
  assert.equal(beforeHover.commands.some(call => call.params.type === 'mouseMoved'), false)

  const beforePress = fakeExecution({ staleBeforePress: 'source' })
  await assert.rejects(executeDrag({ label: 1, to_label: 2 }, beforePress.io), error => {
    assert.equal(error.code, 'DRAG_STALE_TARGET')
    assert.equal(error.mutationPossible, true, 'hover-capable input already ran')
    return true
  })
  assert.equal(beforePress.commands.some(call => call.params.type === 'mouseMoved'), true)
  assert.equal(beforePress.commands.some(call => call.params.type === 'mousePressed'), false)
  assert.equal(beforePress.probes.some(probe => probe.phase === 'after'), false)

  const beforeDrop = fakeExecution({ staleBeforeDrop: 'destination' })
  await assert.rejects(executeDrag({ label: 1, to_label: 2 }, beforeDrop.io), error => {
    assert.equal(error.code, 'DRAG_STALE_TARGET')
    assert.equal(error.mutationPossible, true)
    return true
  })
  assert.equal(beforeDrop.commands.some(call => call.params.type === 'mousePressed'), true)
  assert.equal(beforeDrop.commands.some(call => call.params.type === 'mouseReleased'), true)
  assert.equal(beforeDrop.commands.some(call => call.method === 'Input.dispatchDragEvent' && call.params.type === 'drop'), false)
  assert.equal(beforeDrop.probes.some(probe => probe.phase === 'after'), false)
})

test('lost source and destination probe responses still clean every registered frame', async () => {
  const sourceLost = fakeExecution({ sourceProbeError: true })
  await assert.rejects(executeDrag({ label: 1, to_label: 2 }, sourceLost.io), /source probe lost/)
  assert.equal(sourceLost.probes[0].phase, 'prepare')
  assert.equal(sourceLost.probes.at(-1).phase, 'cleanup')
  assert.equal(sourceLost.commands.length, 0)

  const destinationLost = fakeExecution({ destinationProbeError: true })
  await assert.rejects(executeDrag({ label: 1, to_label: 2 }, destinationLost.io), /destination probe lost/)
  assert.equal(destinationLost.probes.at(-1).phase, 'cleanup')
  assert.ok(destinationLost.probes.some(probe => probe.phase === 'prepare' && probe.side === 'source'))
  assert.equal(destinationLost.commands.length, 0)
})

test('ambiguous resolved targets fail closed before debugger input', async () => {
  const fake = fakeExecution({ labels: {
    1: [{ frameId: 0, localId: 11 }, { frameId: 2, localId: 12 }],
  } })
  await assert.rejects(executeDrag({ label: 1, dx: 10 }, fake.io), error => {
    assert.equal(error.code, 'DRAG_TARGET_AMBIGUOUS')
    assert.equal(error.mutationPossible, false)
    return true
  })
  assert.equal(fake.io.debuggerRuns(), 0)
  assert.equal(fake.probes.length, 0)
})

test('Docs guard and stale tab reject before probes or trusted input', async () => {
  const docs = fakeExecution()
  docs.tab.url = 'https://docs.google.com/document/d/abc/edit'
  await assert.rejects(executeDrag({ label: 1, dx: 10 }, docs.io), error => error.code === 'DOCS_CANVAS_SELECT_UNSUPPORTED' && error.mutationPossible === false)
  assert.equal(docs.probes.length, 0)
  assert.equal(docs.io.debuggerRuns(), 0)

  const stale = fakeExecution({ changeTabBeforeInput: true })
  await assert.rejects(executeDrag({ label: 1, dx: 10 }, stale.io), error => error.code === 'DRAG_STALE_TAB' && error.mutationPossible === false)
  assert.equal(stale.io.debuggerRuns(), 0)
  assert.equal(stale.commands.length, 0)
})

test('a tab switch during dispatch keeps the input but refuses the stale outcome', async () => {
  const fake = fakeExecution({ changeTabAfterInput: true })
  await assert.rejects(executeDrag({ label: 1, to_label: 2 }, fake.io), error => {
    assert.equal(error.code, 'DRAG_STALE_TAB')
    assert.equal(error.mutationPossible, true)
    assert.equal(error.dispatch.mode, 'pointer')
    assert.equal(error.dispatch.mouseReleased, true)
    return true
  })
  assert.ok(fake.commands.some(call => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseReleased'), 'the gesture finished on the original tab')
  assert.equal(fake.probes.some(probe => probe.phase === 'after'), false, 'no stale measurement was taken')
  assert.equal(fake.probes.at(-1).phase, 'cleanup')
})

test('measurement failure after input preserves mutationPossible and never becomes unchanged', async () => {
  const fake = fakeExecution({ measureError: true })
  await assert.rejects(executeDrag({ label: 1, dx: 10 }, fake.io), error => {
    assert.equal(error.code, 'DRAG_MEASURE_FAILED')
    assert.equal(error.mutationPossible, true)
    assert.ok(error.dispatch)
    return true
  })
  assert.equal(fake.probes.at(-1).phase, 'cleanup')
})

test('driver failure before mouse input stays mutation-free through executeDrag', async () => {
  const fake = fakeExecution({ failEnable: true, native: true })
  await assert.rejects(executeDrag({ label: 1, dx: 10 }, fake.io), error => {
    assert.equal(error.code, 'DRAG_INPUT_FAILED')
    assert.equal(error.mutationPossible, false)
    return true
  })
  assert.equal(fake.probes.some(probe => probe.phase === 'after'), false)
  assert.equal(fake.probes.at(-1).phase, 'cleanup')
})

test('off-screen destinations fail before debugger input', async () => {
  const fake = fakeExecution()
  await assert.rejects(executeDrag({ label: 1, to_x: 900, to_y: 30 }, fake.io), error => {
    assert.equal(error.code, 'DRAG_OFF_SCREEN')
    assert.equal(error.mutationPossible, false)
    return true
  })
  assert.equal(fake.io.debuggerRuns(), 0)
  assert.equal(fake.commands.length, 0)
  assert.equal(fake.probes.at(-1).phase, 'cleanup')
})

test('debugger attach and detach failures retain their distinct mutation contracts', async () => {
  const attach = fakeExecution({ debuggerAttachError: true })
  await assert.rejects(executeDrag({ label: 1, dx: 10 }, attach.io), error => {
    assert.match(error.message, /attach failed/)
    assert.equal(error.mutationPossible, false)
    return true
  })
  assert.equal(attach.commands.length, 0)

  const detach = fakeExecution({ debuggerDetachError: true })
  await assert.rejects(executeDrag({ label: 1, dx: 10 }, detach.io), error => {
    assert.match(error.message, /detach failed/)
    assert.equal(error.mutationPossible, true)
    return true
  })
  assert.equal(detach.commands.some(call => call.params.type === 'mouseReleased'), true)
  assert.equal(detach.probes.some(probe => probe.phase === 'after'), false)
  assert.equal(detach.probes.at(-1).phase, 'cleanup')
})

function installProbeDom(t, options = {}) {
  const previous = new Map()
  for (const key of ['document', 'window', 'getComputedStyle', '__crazyagent', '__crazyagentDragSessions', '__crazyagentDragIdentities']) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  }
  const parent = { children: [] }
  const attributes = new Map(Object.entries(options.attributes ?? {}))
  const rect = options.rect ?? box(20, 30, 60, 24)
  const source = {
    tagName: 'DIV',
    textContent: 'Probe item',
    isConnected: true,
    parentElement: parent,
    children: [],
    disabled: options.disabled === true,
    type: '',
    value: options.value,
    getBoundingClientRect: () => rect,
    getAttribute: name => attributes.has(name) ? attributes.get(name) : null,
    matches: selector => selector === ':disabled' && options.disabled === true,
    contains: candidate => candidate === source,
    getRootNode: () => ({}),
  }
  parent.children.push(source)
  const selection = {
    text: '',
    isCollapsed: true,
    rangeCount: 0,
    toString() { return this.text },
  }
  const document = {
    elementFromPoint: () => options.covered ? { contains: () => false, getRootNode: () => ({}) } : source,
    getSelection: () => selection,
  }
  source.ownerDocument = document
  const window = { innerWidth: 800, innerHeight: 600 }
  window.top = window
  Object.assign(globalThis, {
    document,
    window,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    __crazyagent: {
      byId: new Map([[11, source]]),
      idsByElement: new WeakMap([[source, 11]]),
      infoById: new Map([[11, { tag: 'div', text: 'Probe item' }]]),
    },
  })
  t.after(() => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
  return { source, parent, attributes, rect, selection }
}

test('self-contained probe prepares labels, measures real state, and evaluates after mutations', t => {
  const dom = installProbeDom(t, { value: '20', attributes: { 'aria-valuenow': '20', 'aria-label': 'Probe slider' } })
  const prepared = dragProbe({ phase: 'prepare', side: 'source', token: 'probe-one', localId: 11 })
  assert.equal(prepared.ok, true)
  assert.equal(prepared.x, 50)
  assert.equal(prepared.y, 42)
  assert.equal(prepared.coordinateSpace, 'top')
  assert.equal(prepared.before.parent !== null, true)
  assert.equal(prepared.before.value.value, '20')
  assert.equal(prepared.before.ariaValueNow.value, '20')

  dom.parent.children.unshift({})
  dom.rect.left = 28
  dom.rect.right = 88
  dom.source.value = '75'
  dom.attributes.set('aria-valuenow', '75')
  dom.selection.text = 'selected text'
  dom.selection.isCollapsed = false
  dom.selection.rangeCount = 1
  const measured = dragProbe({ phase: 'after', token: 'probe-one' })
  const outcome = evaluateDragOutcome(prepared.before, measured.snapshot)
  assert.equal(outcome.changed, true)
  assert.ok(outcome.signals.includes('index-changed'))
  assert.ok(outcome.signals.includes('bounds-changed'))
  assert.ok(outcome.signals.includes('value-changed'))
  assert.ok(outcome.signals.includes('aria-valuenow-changed'))
  assert.ok(outcome.signals.includes('selection-changed'))
  assert.deepEqual(dragProbe({ phase: 'cleanup', token: 'probe-one' }), { ok: true })
})

test('probe reports only 2–50 visible siblings with their existing label ids', t => {
  const dom = installProbeDom(t)
  const sibling = {
    ...dom.source,
    textContent: 'Visible sibling',
    getBoundingClientRect: () => box(20, 60, 60, 24),
  }
  dom.parent.tagName = 'UL'
  dom.parent.textContent = 'Probe item Visible sibling'
  dom.parent.children = [dom.source, sibling]
  globalThis.__crazyagent.idsByElement.set(sibling, 22)
  assert.equal(dragProbe({ phase: 'prepare', side: 'source', token: 'list-order', localId: 11 }).ok, true)

  const measured = dragProbe({ phase: 'after', token: 'list-order' })
  assert.deepEqual(measured.listOrder.items, [
    { index: 1, localId: 11, tag: 'div', text: 'Probe item' },
    { index: 2, localId: 22, tag: 'div', text: 'Visible sibling' },
  ])
  sibling.getBoundingClientRect = () => box(20, 60, 0, 0)
  assert.equal(dragProbe({ phase: 'after', token: 'list-order' }).listOrder, null)
  sibling.getBoundingClientRect = () => box(20, 60, 60, 24)
  dom.parent.children = Array.from({ length: 51 }, () => sibling)
  assert.equal(dragProbe({ phase: 'after', token: 'list-order' }).listOrder, null)
  assert.deepEqual(dragProbe({ phase: 'cleanup', token: 'list-order' }), { ok: true })
})

test('probe resolves coordinate sources and all labelled destination positions', t => {
  installProbeDom(t)
  for (const [position, expected] of Object.entries({
    center: { x: 50, y: 42 },
    left: { x: 28, y: 42 },
    right: { x: 72, y: 42 },
    top: { x: 50, y: 36 },
    bottom: { x: 50, y: 48 },
  })) {
    const result = dragProbe({ phase: 'prepare', side: 'destination', token: `position-${position}`, localId: 11, position })
    assert.equal(result.ok, true, position)
    assert.deepEqual({ x: result.x, y: result.y }, expected, position)
  }
  const coordinate = dragProbe({ phase: 'prepare', side: 'source', token: 'coordinate', x: 50, y: 42 })
  assert.equal(coordinate.ok, true)
  assert.equal(coordinate.before.connected, true)
})

test('probe reports detached rerenders as unknown and refuses stale, disabled, or covered starts', t => {
  const dom = installProbeDom(t)
  const prepared = dragProbe({ phase: 'prepare', side: 'source', token: 'rerender', localId: 11 })
  dom.source.isConnected = false
  const after = dragProbe({ phase: 'after', token: 'rerender' })
  assert.equal(evaluateDragOutcome(prepared.before, after.snapshot).changed, null)
  assert.equal(dragProbe({ phase: 'prepare', side: 'source', token: 'stale', localId: 11 }).code, 'DETACHED')
  assert.equal(dragProbe({ phase: 'prepare', side: 'source', token: 'missing', localId: 99 }).code, 'UNKNOWN_LABEL')
  dragProbe({ phase: 'cleanup', token: 'rerender' })
})

test('probe refuses disabled, covered, and off-screen targets before a session starts', async t => {
  const disabled = installProbeDom(t, { disabled: true })
  assert.equal(dragProbe({ phase: 'prepare', side: 'source', token: 'disabled', localId: 11 }).code, 'DISABLED')
  assert.equal(globalThis.__crazyagentDragSessions.has('disabled'), false)
  void disabled
})

test('probe covered target is obscured', t => {
  installProbeDom(t, { covered: true })
  assert.equal(dragProbe({ phase: 'prepare', side: 'source', token: 'covered', localId: 11 }).code, 'OBSCURED')
})

test('probe off-screen target is rejected', t => {
  installProbeDom(t, { rect: box(-100, 30, 60, 24) })
  assert.equal(dragProbe({ phase: 'prepare', side: 'source', token: 'offscreen', localId: 11 }).code, 'DRAG_OFF_SCREEN')
})

/**
 * A small hit-testable tree shaped like the Browser Gauntlet mail sorter:
 * stage > [tray > card > b "Attn: Finance", bin]. `paint` is top-first z-order.
 */
function installTreeDom(t) {
  const previous = new Map()
  for (const key of ['document', 'window', '__crazyagent', '__crazyagentDragSessions', '__crazyagentDragIdentities']) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  }
  let html
  let document
  const make = (tagName, ownText, rect) => {
    const node = {
      tagName,
      ownText,
      rect,
      children: [],
      parentElement: null,
      attributes: new Map(),
      get ownerDocument() { return document },
      get isConnected() {
        let root = this
        while (root.parentElement) root = root.parentElement
        return root === html
      },
      get textContent() { return [this.ownText, ...this.children.map(child => child.textContent)].filter(Boolean).join(' ') },
      getBoundingClientRect() { return { ...this.rect } },
      getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null },
      contains(other) {
        for (let current = other; current; current = current.parentElement) if (current === this) return true
        return false
      },
      getRootNode: () => ({}),
      append(...children) {
        for (const child of children) {
          child.remove()
          child.parentElement = this
          this.children.push(child)
        }
      },
      remove() {
        if (!this.parentElement) return
        this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1)
        this.parentElement = null
      },
    }
    return node
  }
  html = make('HTML', '', box(0, 0, 1200, 800))
  const body = make('BODY', '', box(0, 0, 1200, 800))
  html.append(body)
  const stage = make('DIV', '', box(300, 200, 720, 400))
  const tray = make('DIV', '', box(330, 210, 690, 180))
  const card = make('DIV', 'From Yusuf Tanaka', box(338, 218, 170, 76))
  const label = make('B', 'Attn: Finance', box(350, 245, 80, 16))
  const bin = make('DIV', 'FINANCE', box(773, 409, 212, 170))
  body.append(stage)
  stage.append(tray, bin)
  tray.append(card)
  card.append(label)
  const dom = { html, body, stage, tray, card, label, bin, make, paint: [label, card, bin, tray, stage, body, html] }
  const inside = (rect, x, y) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
  const stackAt = (x, y) => dom.paint.filter(node => node.isConnected && inside(node.rect, x, y))
  const selection = { isCollapsed: true, rangeCount: 0, toString: () => '' }
  document = {
    body,
    documentElement: html,
    elementsFromPoint: stackAt,
    elementFromPoint: (x, y) => stackAt(x, y)[0] ?? null,
    getSelection: () => selection,
  }
  const window = { innerWidth: 1200, innerHeight: 800 }
  window.top = window
  delete globalThis.__crazyagentDragSessions
  delete globalThis.__crazyagentDragIdentities
  Object.assign(globalThis, { document, window, __crazyagent: { byId: new Map(), infoById: new Map() } })
  /** Like a CSS transform: the node and everything inside it move together. */
  dom.translate = (node, dx, dy) => {
    node.rect = box(node.rect.left + dx, node.rect.top + dy, node.rect.width, node.rect.height)
    for (const child of node.children) dom.translate(child, dx, dy)
  }
  /** Press the card's text by coordinates and measure the bin point, as the gauntlet run did. */
  dom.prepare = token => {
    const source = dragProbe({ phase: 'prepare', side: 'source', token, x: 360, y: 250 })
    const destination = dragProbe({ phase: 'prepare', side: 'destination', token, x: 880, y: 494 })
    assert.equal(source.ok, true, JSON.stringify(source))
    assert.equal(destination.ok, true, JSON.stringify(destination))
    return { source, destination }
  }
  dom.check = (token, side, check, stage) => dragProbe({ phase: 'revalidate', side, token, check, stage })
  t.after(() => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
  return dom
}

test('a held item that follows the cursor onto the destination passes the drop checks', t => {
  const dom = installTreeDom(t)
  const { source } = dom.prepare('follow')
  assert.equal(source.target.text, 'Attn: Finance', 'a coordinate press holds the deepest element, not the card')
  for (const side of ['source', 'destination']) {
    assert.deepEqual(dom.check('follow', side, 'exact', 'press'), { ok: true }, side)
  }
  // The widget translates the whole card (not just the pressed text) with the cursor, onto the bin.
  dom.translate(dom.card, 456, 238)
  assert.deepEqual(dom.check('follow', 'source', 'held', 'drop'), { ok: true })
  assert.deepEqual(dom.check('follow', 'destination', 'drop', 'drop'), { ok: true })
  // The exact checks that used to run here are what refused the gauntlet drag.
  const sourceExact = dom.check('follow', 'source', 'exact', 'drop')
  assert.equal(sourceExact.code, 'DRAG_STALE_TARGET')
  assert.match(sourceExact.message, /^The source element moved before the drop, so the drag was released at the viewport's top-left corner instead/)
  const destinationExact = dom.check('follow', 'destination', 'exact', 'drop')
  assert.equal(destinationExact.code, 'DRAG_STALE_TARGET')
  assert.match(destinationExact.message, /^The destination point is covered by b "Attn: Finance" before the drop/)
})

test('a same-text clone of the held item drawn over the destination is drag feedback', t => {
  const dom = installTreeDom(t)
  dom.prepare('clone')
  const clone = dom.make('DIV', 'From Yusuf Tanaka', box(794, 456, 170, 76))
  const cloneLabel = dom.make('B', 'Attn: Finance', box(806, 483, 80, 16))
  clone.append(cloneLabel)
  dom.body.append(clone)
  dom.paint.unshift(cloneLabel, clone)
  assert.deepEqual(dom.check('clone', 'destination', 'drop', 'drop'), { ok: true })
})

test('drop checks still refuse an unrelated cover, an unmoved source container, and a moved destination', t => {
  const dom = installTreeDom(t)
  // The tray already spans the bin point but is painted under the bin until the drag raises it.
  dom.tray.rect = box(330, 210, 690, 380)
  dom.prepare('covers')
  dom.translate(dom.card, 456, 238)
  assert.deepEqual(dom.check('covers', 'destination', 'drop', 'drop'), { ok: true })

  const banner = dom.make('DIV', 'Session expired', box(700, 400, 400, 200))
  dom.body.append(banner)
  dom.paint.unshift(banner)
  const covered = dom.check('covers', 'destination', 'drop', 'drop')
  assert.equal(covered.code, 'DRAG_STALE_TARGET')
  assert.match(covered.message, /^The destination point is covered by div "Session expired" before the drop/)
  banner.remove()

  dom.paint = [dom.label, dom.card, dom.tray, dom.bin, dom.stage, dom.body, dom.html]
  const container = dom.check('covers', 'destination', 'drop', 'drop')
  assert.equal(container.code, 'DRAG_STALE_TARGET', 'an unmoved ancestor of the pressed element is a cover, not feedback')
  assert.match(container.message, /covered by div "From Yusuf Tanaka Attn: Finance"/)

  dom.paint = [dom.label, dom.card, dom.bin, dom.tray, dom.stage, dom.body, dom.html]
  dom.translate(dom.bin, 0, 40)
  const moved = dom.check('covers', 'destination', 'drop', 'drop')
  assert.equal(moved.code, 'DRAG_STALE_TARGET')
  assert.match(moved.message, /^The destination element moved before the drop/)
})

test('drop checks refuse oversized modals sharing text and deep unmoved container text', t => {
  const dom = installTreeDom(t)
  // Static-source drag (clone mode): an oversized modal sharing the card's text is a cover, not a clone.
  dom.prepare('oversized')
  const modal = dom.make('DIV', 'From Yusuf Tanaka Attn: Finance', box(400, 100, 700, 500))
  dom.body.append(modal)
  dom.paint.unshift(modal)
  const bigCover = dom.check('oversized', 'destination', 'drop', 'drop')
  assert.equal(bigCover.code, 'DRAG_STALE_TARGET')
  assert.match(bigCover.message, /covered by div "From Yusuf Tanaka Attn: Finance"/)
  modal.remove()

  // Unrelated sibling container copying an unmoved deep container (depth 3+) is refused.
  const panel = dom.make('DIV', 'Inbox panel', box(320, 205, 700, 190))
  const section = dom.make('SECTION', 'Mail section', box(310, 200, 710, 200))
  dom.stage.append(section)
  section.append(panel)
  panel.append(dom.tray)
  dom.paint = [dom.label, dom.card, dom.bin, dom.tray, panel, section, dom.stage, dom.body, dom.html]
  dom.prepare('deep-ancestor')
  const spoof = dom.make('DIV', 'Mail section Inbox panel From Yusuf Tanaka Attn: Finance', box(780, 420, 200, 120))
  dom.body.append(spoof)
  dom.paint.unshift(spoof)
  const deepCover = dom.check('deep-ancestor', 'destination', 'drop', 'drop')
  assert.equal(deepCover.code, 'DRAG_STALE_TARGET')
})

test('drop checks treat an unmoved Shadow DOM host of the held source as a cover', t => {
  const dom = installTreeDom(t)
  // Simulate held label living inside a shadow root hosted by card (parentElement is null across boundary).
  const shadowRoot = { host: dom.card }
  dom.card.children.splice(dom.card.children.indexOf(dom.label), 1)
  dom.label.parentElement = null
  dom.label.getRootNode = () => shadowRoot
  Object.defineProperty(dom.label, 'isConnected', { get: () => dom.card.isConnected })
  dom.card.rect = box(338, 218, 660, 380)
  dom.paint = [dom.label, dom.bin, dom.card, dom.tray, dom.stage, dom.body, dom.html]
  dom.prepare('shadow-host')
  // Move only the inner label inside the shadow root; leave the shadow host unmoved and raise it above the bin.
  dom.translate(dom.label, 456, 238)
  dom.paint = [dom.label, dom.card, dom.bin, dom.tray, dom.stage, dom.body, dom.html]
  const covered = dom.check('shadow-host', 'destination', 'drop', 'drop')
  assert.equal(covered.code, 'DRAG_STALE_TARGET', 'unmoved shadow host raised over destination must not be treated as clone feedback')
  assert.match(covered.message, /covered by div "From Yusuf Tanaka"/)
})

test('a detached held source fails the drop check, and a destination without a held source stays exact', t => {
  const dom = installTreeDom(t)
  dom.prepare('detached')
  dom.translate(dom.card, 456, 238)
  dom.card.remove()
  const detached = dom.check('detached', 'source', 'held', 'drop')
  assert.equal(detached.code, 'DRAG_STALE_TARGET')
  assert.match(detached.message, /^The source element was replaced or removed before the drop/)

  dom.tray.append(dom.card)
  dom.translate(dom.card, -456, -238)
  // A destination prepared in another frame's session has no held source to excuse.
  assert.equal(dragProbe({ phase: 'prepare', side: 'destination', token: 'frame', x: 880, y: 494 }).ok, true)
  dom.translate(dom.card, 456, 238)
  const exact = dom.check('frame', 'destination', 'drop', 'drop')
  assert.equal(exact.code, 'DRAG_STALE_TARGET')
  assert.match(exact.message, /covered by b "Attn: Finance"/)
})

test('pre-input checks stay exact for both sides and say nothing was pressed', t => {
  const dom = installTreeDom(t)
  dom.prepare('pre-input')
  dom.translate(dom.card, 0, 3)
  const hover = dom.check('pre-input', 'source', 'exact', 'hover')
  assert.match(hover.message, /^The source element moved before input; nothing was dispatched\.$/)
  const press = dom.check('pre-input', 'source', 'exact', 'press')
  assert.match(press.message, /^The source element moved before the press; nothing was pressed\.$/)
})

test('executeDrag keeps both sides exact before input and checks the held source and drop point before release', async () => {
  const fake = fakeExecution()
  await executeDrag({ label: 1, to_label: 2 }, fake.io)
  assert.deepEqual(
    fake.probes.filter(probe => probe.phase === 'revalidate').map(probe => `${probe.side}:${probe.check}:${probe.stage}`),
    [
      'source:exact:hover', 'destination:exact:hover',
      'source:exact:press', 'destination:exact:press',
      'source:held:drop', 'destination:drop:drop',
    ],
  )
})

test('probe allows symmetric hover scaling on source before press while still rejecting translation and cover', t => {
  const dom = installTreeDom(t)
  // Centered dot centered at (100, 100), initial radius 6 -> 12x12 box [94..106]
  const svg = dom.make('SVG', '', box(0, 0, 600, 400))
  const port = dom.make('CIRCLE', '', box(94, 94, 12, 12))
  const destPort = dom.make('CIRCLE', '', box(294, 94, 12, 12))
  svg.append(port, destPort)
  dom.body.append(svg)
  dom.paint = [port, destPort, svg, dom.body, dom.html]

  assert.equal(dragProbe({ phase: 'prepare', side: 'source', token: 'hover-scale', x: 100, y: 100 }).ok, true)
  assert.equal(dragProbe({ phase: 'prepare', side: 'destination', token: 'hover-scale', x: 300, y: 100 }).ok, true)

  // Symmetric hover scale to radius 9 -> 18x18 box [91..109], same center (100, 100).
  port.rect = box(91, 91, 18, 18)
  assert.deepEqual(dragProbe({ phase: 'revalidate', side: 'source', token: 'hover-scale', check: 'exact', stage: 'press' }), { ok: true })
  // Hover stage or destination still rejects any movement, and translated source fails even in press.
  assert.equal(dragProbe({ phase: 'revalidate', side: 'source', token: 'hover-scale', check: 'exact', stage: 'hover' }).code, 'DRAG_STALE_TARGET')
  port.rect = box(91, 94, 18, 18)
  assert.equal(dragProbe({ phase: 'revalidate', side: 'source', token: 'hover-scale', check: 'exact', stage: 'press' }).code, 'DRAG_STALE_TARGET')
  port.rect = box(91, 91, 18, 18)
  destPort.rect = box(291, 91, 18, 18)
  assert.equal(dragProbe({ phase: 'revalidate', side: 'destination', token: 'hover-scale', check: 'exact', stage: 'press' }).code, 'DRAG_STALE_TARGET')
})

test('probe allows live-reordering sortable siblings before drop while refusing container shift or cover', t => {
  const dom = installTreeDom(t)
  const list = dom.make('UL', '', box(100, 100, 300, 200))
  const itemA = dom.make('LI', '', box(110, 110, 280, 40))
  const labelA = dom.make('SPAN', 'Row A', box(120, 118, 100, 24))
  const itemB = dom.make('LI', '', box(110, 160, 280, 40))
  const labelB = dom.make('SPAN', 'Row B', box(120, 168, 100, 24))
  itemA.append(labelA)
  itemB.append(labelB)
  list.append(itemA, itemB)
  dom.body.append(list)
  dom.paint = [labelA, itemA, labelB, itemB, list, dom.body, dom.html]

  assert.equal(dragProbe({ phase: 'prepare', side: 'source', token: 'sortable', x: 150, y: 130 }).ok, true)
  assert.equal(dragProbe({ phase: 'prepare', side: 'destination', token: 'sortable', x: 150, y: 180 }).ok, true)

  // Live hover reorder swaps itemA and itemB inside unmoved list.
  list.append(itemB, itemA)
  dom.translate(itemB, 0, -50)
  dom.translate(itemA, 0, 50)
  assert.deepEqual(dragProbe({ phase: 'revalidate', side: 'destination', token: 'sortable', check: 'drop', stage: 'drop' }), { ok: true })

  // Unrelated modal over the drop point still fails closed.
  const modal = dom.make('DIV', 'Alert', box(80, 80, 400, 300))
  dom.body.append(modal)
  dom.paint.unshift(modal)
  const covered = dragProbe({ phase: 'revalidate', side: 'destination', token: 'sortable', check: 'drop', stage: 'drop' })
  assert.equal(covered.code, 'DRAG_STALE_TARGET')
  assert.match(covered.message, /covered by div "Alert"/)
  modal.remove()

  // Moving the list container itself fails closed.
  dom.translate(list, 0, 20)
  const containerMoved = dragProbe({ phase: 'revalidate', side: 'destination', token: 'sortable', check: 'drop', stage: 'drop' })
  assert.equal(containerMoved.code, 'DRAG_STALE_TARGET')
})

test('probe measures SVG geometry additions as svg-changed even when source bounds stay fixed', t => {
  const dom = installTreeDom(t)
  const svg = dom.make('SVG', '', box(0, 0, 600, 400))
  const shapes = []
  svg.querySelectorAll = () => shapes
  const port = dom.make('CIRCLE', '', box(94, 94, 12, 12))
  port.ownerSVGElement = svg
  shapes.push(port)
  svg.append(port)
  dom.body.append(svg)
  dom.paint = [port, svg, dom.body, dom.html]

  const prep = dragProbe({ phase: 'prepare', side: 'source', token: 'svg-wire', x: 100, y: 100 })
  assert.equal(prep.before.svg.measured, true)

  // Unchanged SVG reports no change.
  const afterSame = dragProbe({ phase: 'after', token: 'svg-wire' })
  assert.equal(evaluateDragOutcome(prep.before, afterSame.source).changed, false)

  // Appending a new wire <path> reports svg-changed while circle bounds stayed identical.
  const path = dom.make('PATH', '', box(100, 100, 200, 0))
  path.attributes.set('d', 'M 100 100 L 300 100')
  shapes.push(path)
  svg.append(path)
  const afterWired = dragProbe({ phase: 'after', token: 'svg-wire' })
  const outcome = evaluateDragOutcome(prep.before, afterWired.source)
  assert.equal(outcome.changed, true)
  assert.deepEqual(outcome.signals, ['svg-changed'])
})

test('execute("drag") returns a fresh full view on post-dispatch DRAG_STALE_TARGET while throwing pre-input', async t => {
  const prev = {
    chrome: globalThis.chrome,
    OffscreenCanvas: globalThis.OffscreenCanvas,
    createImageBitmap: globalThis.createImageBitmap,
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  })
  globalThis.createImageBitmap = async () => ({ width: 800, height: 600, close: () => {} })
  globalThis.OffscreenCanvas = class {
    constructor(width, height) { this.width = width; this.height = height }
    getContext() { return { drawImage() {}, save() {}, restore() {}, scale() {}, strokeRect() {}, fillRect() {}, fillText() {}, measureText: () => ({ width: 8 }) } }
    async convertToBlob({ type }) { return new Blob(['mock'], { type }) }
  }
  const tab = { id: 55, title: 'Drag', url: 'https://example.test/drag', status: 'complete', active: true, windowId: 1 }
  let revalidateCount = 0
  let failStage = 'drop'
  const cdpCalls = []
  const labels = () => ([
    { id: 1, tag: 'div', role: 'button', text: 'Source', x: 20, y: 20, w: 60, h: 30 },
    { id: 2, tag: 'div', role: 'region', text: 'Dest', x: 200, y: 200, w: 80, h: 40 },
  ])
  const metrics = () => ({
    url: tab.url,
    title: tab.title,
    timeOrigin: 100,
    readyState: 'complete',
    viewport: { width: 800, height: 600, dpr: 1 },
    scroll: { x: 0, y: 0, maxX: 0, maxY: 0, container: 'document', atTop: true, atBottom: true },
    fingerprint: { url: tab.url, title: tab.title, scrollX: 0, scrollY: 0, textLen: 4, active: '', layout: [] },
  })
  const evt = () => ({ addListener() {}, removeListener() {} })
  globalThis.chrome = {
    windows: { getCurrent: async () => ({ id: 1 }), update: async () => {} },
    tabs: { query: async () => [{ ...tab }], get: async () => ({ ...tab }), captureVisibleTab: async () => 'data:image/jpeg;base64,AAAA', onUpdated: evt(), onRemoved: evt() },
    webNavigation: { getAllFrames: async () => [{ frameId: 0 }] },
    scripting: {
      executeScript: async req => {
        const fn = req.func
        const [arg] = req.args ?? []
        if (fn.name === 'labelPage') return [{ result: { ...metrics(), labels: labels(), knownLabels: labels(), surfaces: [] } }]
        if (fn.name === 'pageMetrics') return [{ result: metrics() }]
        if (fn.name === 'clearLabelsPage' || fn.name === 'waitForPaint' || fn.name === 'waitInPage') return [{ result: {} }]
        if (fn.name === 'dragProbe') {
          if (arg.phase === 'prepare') {
            return [{ result: { ok: true, x: arg.localId === 1 ? 50 : 240, y: arg.localId === 1 ? 35 : 220, coordinateSpace: 'top', viewport: { width: 800, height: 600 }, target: { id: arg.localId, tag: 'div', text: 'T', native: false, surface: null }, before: {} } }]
          }
          if (arg.phase === 'revalidate') {
            revalidateCount += 1
            if (arg.stage === failStage && arg.side === 'destination') {
              return [{ result: { ok: false, code: 'DRAG_STALE_TARGET', message: `The destination element moved before ${failStage}.` } }]
            }
            return [{ result: { ok: true } }]
          }
          return [{ result: { ok: true } }]
        }
        return [{ result: { ok: true } }]
      },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      onEvent: evt(),
      onDetach: evt(),
      sendCommand: async (_t, method, params) => { cdpCalls.push({ method, params }); return {} },
    },
  }

  await executeBrowser('snapshot', {}, {})
  // Post-dispatch drop failure attaches a fresh full view and structured error.
  const staleDrop = await executeBrowser('drag', { label: 1, to_label: 2, view: 'compact' }, {})
  assert.equal(staleDrop.op, 'drag')
  assert.equal(staleDrop.ok, false)
  assert.equal(staleDrop.attempted, true)
  assert.equal(staleDrop.mutationPossible, true)
  assert.equal(staleDrop.error?.code, 'DRAG_STALE_TARGET')
  assert.equal(staleDrop.view, 'full')
  assert.ok(staleDrop.image?.data, 'post-dispatch DRAG_STALE_TARGET attaches a full screenshot')
  assert.ok(revalidateCount > 0)

  // Pre-input hover failure still throws instead of masking pre-dispatch errors.
  failStage = 'hover'
  await assert.rejects(executeBrowser('drag', { label: 1, to_label: 2 }, {}), err => err.code === 'DRAG_STALE_TARGET' && err.mutationPossible === false)
})
