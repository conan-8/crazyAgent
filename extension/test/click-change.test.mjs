import test from 'node:test'
import assert from 'node:assert/strict'
import { clickLabelled, execute, hoverLabelled, reconcileClickViewChange } from '../sidepanel/browser.js'
import { deriveObservedChange } from '../sidepanel/action-evidence.js'

function setupClickEnv(t, { tag = 'button', type = 'submit', form = null, mutateOnClick = true } = {}) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    MutationObserver: globalThis.MutationObserver,
    PointerEvent: globalThis.PointerEvent,
    MouseEvent: globalThis.MouseEvent,
    ShadowRoot: globalThis.ShadowRoot,
    __crazyagent: globalThis.__crazyagent,
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  })

  const observers = []
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb; this.active = false }
    observe() { this.active = true; observers.push(this) }
    disconnect() { this.active = false }
  }
  globalThis.PointerEvent = class { constructor(name, init) { this.type = name; Object.assign(this, init) } }
  globalThis.MouseEvent = class { constructor(name, init) { this.type = name; Object.assign(this, init) } }
  globalThis.ShadowRoot = class {}

  const rect = { left: 20, top: 20, right: 120, bottom: 50, width: 100, height: 30 }
  const el = {
    tagName: tag.toUpperCase(),
    type,
    form,
    isConnected: true,
    disabled: false,
    getAttribute: () => null,
    getBoundingClientRect: () => rect,
    getRootNode: () => globalThis.document,
    contains: other => other === el,
    focus: () => {},
    dispatchEvent(event) {
      if (event.type === 'click' && mutateOnClick) {
        setTimeout(() => {
          for (const obs of observers) {
            if (obs.active) obs.cb([{ type: 'childList', target: { nodeType: 1, matches: () => false }, addedNodes: [], removedNodes: [] }])
          }
        }, 30)
      }
      return true
    },
  }

  globalThis.window = { innerWidth: 1000, innerHeight: 800 }
  globalThis.location = { href: 'https://docs.google.com/document/d/abc/edit' }
  globalThis.document = {
    title: 'Feature Test Document',
    scrollingElement: { scrollTop: 0 },
    documentElement: { scrollTop: 0 },
    body: { innerText: 'Doc' },
    querySelectorAll: () => [],
    elementFromPoint: () => el,
  }
  globalThis.__crazyagent = {
    byId: new Map([[10, el]]),
    infoById: new Map([[10, { tag, role: 'button', text: 'Image options', disabled: false }]]),
    idsByElement: new WeakMap([[el, 10]]),
  }
}

test('standalone button (default type=submit, form=null) observes DOM mutations instead of pendingNavigation', async t => {
  setupClickEnv(t, { tag: 'button', type: 'submit', form: null, mutateOnClick: true })
  const res = await clickLabelled(10)
  assert.equal(res.ok, true)
  assert.equal(res.pendingNavigation, undefined)
  assert.equal(res.changed, true)
  assert.ok(res.signals.some(s => s.startsWith('dom-mutations:')))
  assert.equal(res.signals.includes('navigation-possible'), false)
})

test('button inside a form with type=submit keeps pendingNavigation guard', async t => {
  setupClickEnv(t, { tag: 'button', type: 'submit', form: {}, mutateOnClick: false })
  const res = await clickLabelled(10)
  assert.equal(res.ok, true)
  assert.equal(res.pendingNavigation, true)
  assert.deepEqual(res.signals, ['navigation-possible'])
})

test('reconcileClickViewChange promotes full-view and iframe label deltas from NO VISIBLE CHANGE', () => {
  const before = [{ id: 1, tag: 'button', role: 'button', text: 'Restricted' }]
  const after = [
    { id: 1, tag: 'button', role: 'button', text: 'Restricted' },
    { id: 24900011, tag: 'li', role: 'menuitemradio', text: 'Anyone with the link', frame: 249 },
  ]
  const rec = reconcileClickViewChange({
    changed: false,
    signals: ['navigation-possible'],
    pendingNavigation: true,
    navigated: false,
    beforeLabels: before,
    afterLabels: after,
    layoutChanged: false,
  })
  assert.equal(rec.changed, true)
  assert.deepEqual(rec.signals, ['labels-added'])
  const evidence = deriveObservedChange({ op: 'click', changed: rec.changed, signals: rec.signals, navigated: false })
  assert.equal(evidence.observed, 'changed')
  assert.equal(evidence.diagnosticOnly, true)
})

test('reconcileClickViewChange preserves genuine no-op clicks as unchanged', () => {
  const same = [{ id: 1, tag: 'button', role: 'button', text: 'Dead button' }]
  const rec = reconcileClickViewChange({
    changed: false,
    signals: [],
    pendingNavigation: false,
    navigated: false,
    beforeLabels: same,
    afterLabels: same,
    layoutChanged: false,
  })
  assert.equal(rec.changed, false)
  assert.deepEqual(rec.signals, [])
  const evidence = deriveObservedChange({ op: 'click', changed: rec.changed, signals: rec.signals, navigated: false })
  assert.equal(evidence.observed, 'unchanged')
})

function chromeEvent() {
  const listeners = new Set()
  return {
    addListener: listener => listeners.add(listener),
    removeListener: listener => listeners.delete(listener),
    emit: (...args) => { for (const listener of [...listeners]) listener(...args) },
  }
}

function setupFullClickHoverEnv(t, options = {}) {
  const prev = {
    chrome: globalThis.chrome,
    createImageBitmap: globalThis.createImageBitmap,
    OffscreenCanvas: globalThis.OffscreenCanvas,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    MutationObserver: globalThis.MutationObserver,
    PointerEvent: globalThis.PointerEvent,
    MouseEvent: globalThis.MouseEvent,
    ShadowRoot: globalThis.ShadowRoot,
    __crazyagent: globalThis.__crazyagent,
    __crazyagentClickObs: globalThis.__crazyagentClickObs,
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  })

  const observers = []
  const cdpCalls = []
  const dispatchedDomEvents = []
  let scrollCalls = 0
  let obscured = options.obscured === true

  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb; this.active = false }
    observe() { this.active = true; observers.push(this) }
    disconnect() { this.active = false }
  }
  globalThis.PointerEvent = class { constructor(name, init) { this.type = name; Object.assign(this, init) } }
  globalThis.MouseEvent = class { constructor(name, init) { this.type = name; Object.assign(this, init) } }
  globalThis.ShadowRoot = class {}

  const rect = options.rect ?? { left: 100, top: 120, right: 200, bottom: 150, width: 100, height: 30 }
  const blocker = {
    tagName: 'DIV',
    isConnected: true,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }),
    getRootNode: () => globalThis.document,
    contains: other => other === blocker,
    innerText: 'Overlay',
    textContent: 'Overlay',
  }
  const el = {
    tagName: (options.tag ?? 'button').toUpperCase(),
    type: options.type ?? 'button',
    form: null,
    isConnected: true,
    disabled: false,
    getAttribute: () => null,
    getBoundingClientRect: () => rect,
    getRootNode: () => globalThis.document,
    contains: other => other === el,
    focus: () => {},
    scrollIntoView: () => {
      scrollCalls += 1
      globalThis.document.scrollingElement.scrollTop = 200
      rect.top = 120
      rect.bottom = 150
    },
    dispatchEvent(event) {
      dispatchedDomEvents.push({ type: event.type, bubbles: event.bubbles })
      if (event.type === 'click') {
        for (const obs of observers) {
          if (obs.active) obs.cb([{ type: 'childList', target: { nodeType: 1, matches: () => false }, addedNodes: [], removedNodes: [] }])
        }
      }
      return true
    },
  }
  const cover = { tagName: 'DIV', isConnected: true, getAttribute: () => null }
  globalThis.requestAnimationFrame = cb => setTimeout(cb, 0)
  globalThis.window = { innerWidth: 800, innerHeight: 600 }
  globalThis.location = { href: 'https://example.test/page' }
  globalThis.document = {
    title: 'Click/Hover Test',
    scrollingElement: { scrollTop: 0 },
    documentElement: { scrollTop: 0 },
    body: { innerText: 'Page' },
    querySelectorAll: () => [],
    elementFromPoint: () => (obscured ? blocker : el),
  }
  globalThis.__crazyagent = {
    byId: new Map([[1, el]]),
    infoById: new Map([[1, { tag: options.tag ?? 'button', role: 'button', text: options.text ?? 'Menu', disabled: false }]]),
    idsByElement: new WeakMap([[el, 1], [cover, 2]]),
  }

  const tab = { id: 4242, windowId: 1, index: 0, active: true, title: 'Click/Hover Test', url: 'https://example.test/page', status: 'complete' }
  const metrics = () => ({
    title: tab.title,
    url: tab.url,
    timeOrigin: 100,
    readyState: 'complete',
    viewport: { width: 800, height: 600, dpr: 1 },
    scroll: { x: 0, y: globalThis.document.scrollingElement.scrollTop, maxX: 0, maxY: 600, container: 'document', pageHeight: 1200, pageWidth: 800, atTop: globalThis.document.scrollingElement.scrollTop === 0, atBottom: false },
    fingerprint: { url: tab.url, title: tab.title, scrollX: 0, scrollY: globalThis.document.scrollingElement.scrollTop, textLen: 4, active: '', layout: [] },
  })
  const labels = () => [{ id: 1, tag: options.tag ?? 'button', role: 'button', text: options.text ?? 'Menu', disabled: false, x: rect.left, y: rect.top, w: rect.width, h: rect.height }]

  globalThis.createImageBitmap = async () => ({ width: 800, height: 600, close: () => {} })
  globalThis.OffscreenCanvas = class {
    constructor(width, height) { this.width = width; this.height = height }
    getContext() { return { drawImage() {}, save() {}, restore() {}, scale() {}, strokeRect() {}, fillRect() {}, fillText() {}, measureText: () => ({ width: 8 }) } }
    async convertToBlob({ type }) { return new Blob(['mock'], { type }) }
  }
  globalThis.chrome = {
    windows: { getCurrent: async () => ({ id: 1 }), update: async () => {} },
    tabs: {
      query: async () => [{ ...tab }],
      get: async () => ({ ...tab }),
      captureVisibleTab: async () => 'data:image/jpeg;base64,AAAA',
      onUpdated: chromeEvent(),
      onRemoved: chromeEvent(),
    },
    webNavigation: { getAllFrames: async () => [{ frameId: 0 }] },
    scripting: {
      executeScript: async request => {
        const fn = request.func
        const args = request.args ?? []
        if (args.some(arg => arg === undefined)) {
          throw new Error('Error in invocation of scripting.executeScript: Value is unserializable.')
        }
        if (fn.name === 'labelPage') return [{ result: { ...metrics(), labels: labels(), knownLabels: labels(), surfaces: [] } }]
        if (fn.name === 'pageMetrics') return [{ result: metrics() }]
        if (fn.name === 'clearLabelsPage') return [{ result: { ok: true } }]
        if (fn.name === 'waitForPaint' || fn.name === 'waitInPage') return [{ result: {} }]
        if (fn.name === 'clickLabelled' || fn.name === 'hoverLabelled') {
          return [{ result: await fn(...args) }]
        }
        return [{ result: { ok: true } }]
      },
    },
    debugger: {
      attach: async () => {
        if (options.debuggerBusy) throw new Error('Another debugger is already attached to the tab with id: 4242.')
      },
      detach: async () => {},
      onEvent: chromeEvent(),
      onDetach: chromeEvent(),
      sendCommand: async (_target, method, params) => {
        cdpCalls.push({ method, params })
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
          for (const obs of observers) {
            if (obs.active) obs.cb([{ type: 'childList', target: { nodeType: 1, matches: () => false }, addedNodes: [], removedNodes: [] }])
          }
        }
        return {}
      },
    },
  }
  return { cdpCalls, dispatchedDomEvents, getScrollCalls: () => scrollCalls, setObscured: v => { obscured = v } }
}

test('execute("click") dispatches trusted CDP mouse events and observes DOM mutations; guards block before input', async t => {
  const env = setupFullClickHoverEnv(t)
  await execute('snapshot', {}, {})
  const res = await execute('click', { label: 1, view: 'none' }, {})
  assert.equal(res.op, 'click')
  assert.equal(res.changed, true)
  assert.ok(res.signals.some(s => s.startsWith('dom-mutations:')))
  assert.deepEqual(
    env.cdpCalls.filter(c => c.method === 'Input.dispatchMouseEvent').map(c => c.params.type),
    ['mouseMoved', 'mousePressed', 'mouseReleased'],
  )
  assert.equal(env.dispatchedDomEvents.length, 0, 'trusted click must not dispatch synthetic JS events')

  env.cdpCalls.length = 0
  env.setObscured(true)
  await assert.rejects(execute('click', { label: 1, view: 'none' }, {}), error => error.code === 'OBSCURED')
  assert.equal(env.cdpCalls.filter(c => c.method === 'Input.dispatchMouseEvent').length, 0, 'guarded OBSCURED click must never dispatch CDP input')
})

test('execute("hover") uses trusted CDP mouseMoved without scrolling visible targets, scrolls off-screen targets, and falls back when debugger is busy', async t => {
  const visible = setupFullClickHoverEnv(t)
  await execute('snapshot', {}, {})
  const res = await execute('hover', { label: 1, view: 'none' }, {})
  assert.equal(res.op, 'hover')
  assert.equal(visible.getScrollCalls(), 0, 'hovering a fully visible control must not scroll')
  assert.deepEqual(
    visible.cdpCalls.filter(c => c.method === 'Input.dispatchMouseEvent').map(c => ({ type: c.params.type, x: c.params.x, y: c.params.y })),
    [{ type: 'mouseMoved', x: 150, y: 135 }],
  )
  assert.equal(visible.dispatchedDomEvents.length, 0)

  const offscreen = setupFullClickHoverEnv(t, { rect: { left: 100, top: 900, right: 200, bottom: 930, width: 100, height: 30 } })
  await execute('snapshot', {}, {})
  await execute('hover', { label: 1, view: 'none' }, {})
  assert.equal(offscreen.getScrollCalls(), 1, 'off-screen target scrolls into view before hover')
  const refusedClick = await execute('click_at', { x: 150, y: 135 }, {})
  assert.equal(refusedClick.refused?.code, 'NO_VIEW', 'scrolling during hover invalidates stale screenshot coordinates')
  assert.equal(refusedClick.attempted, false)

  const busy = setupFullClickHoverEnv(t, { debuggerBusy: true })
  await execute('snapshot', {}, {})
  const fallbackRes = await execute('hover', { label: 1, view: 'none' }, {})
  assert.equal(fallbackRes.op, 'hover')
  assert.equal(busy.cdpCalls.filter(c => c.method === 'Input.dispatchMouseEvent').length, 0)
  assert.deepEqual(
    busy.dispatchedDomEvents.map(e => e.type),
    ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove'],
  )
})

test('click falls back to synthetic dispatch when another debugger is attached', async t => {
  const busy = setupFullClickHoverEnv(t, { debuggerBusy: true })
  await execute('snapshot', {}, {})
  const res = await execute('click', { label: 1, view: 'none' }, {})
  assert.equal(res.changed, true)
  assert.equal(busy.cdpCalls.filter(c => c.method === 'Input.dispatchMouseEvent').length, 0)
  assert.ok(busy.dispatchedDomEvents.some(e => e.type === 'click'))
})

test('clickLabelled observation cleanup timer stays alive well past 5s slow CDP clicks', async t => {
  const origSetTimeout = globalThis.setTimeout
  const delays = []
  globalThis.setTimeout = (fn, ms, ...args) => {
    delays.push(ms)
    return origSetTimeout(fn, ms, ...args)
  }
  t.after(() => { globalThis.setTimeout = origSetTimeout })
  setupFullClickHoverEnv(t)
  await execute('snapshot', {}, {})
  const res = await execute('click', { label: 1, view: 'none' }, {})
  assert.equal(res.changed, true)
  assert.ok(delays.some(ms => ms >= 20_000), `expected >=20000ms observation cleanup TTL, saw ${JSON.stringify(delays)}`)
})
