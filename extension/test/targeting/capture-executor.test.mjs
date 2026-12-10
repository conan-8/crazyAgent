import test from 'node:test'
import assert from 'node:assert/strict'
import { cleanImageFor, EQUATION_KEYS_MAX_CHARS, equationToolbarActivePage, execute, planEquationKeys } from '../../sidepanel/browser.js'

let nextTabId = 4_000

function chromeEvent() {
  return { addListener: () => {}, removeListener: () => {} }
}

function fakeCaptureBrowser(t, {
  pageWidth = 800,
  pageHeight = 1_200,
  scrollY = 0,
  focused = true,
  windowState = 'normal',
  captureFailure,
  debuggerFailure,
  dpr = 1,
  unclippedBitmap,
  geometry,
} = {}) {
  const previous = {
    chrome: globalThis.chrome,
    createImageBitmap: globalThis.createImageBitmap,
    OffscreenCanvas: globalThis.OffscreenCanvas,
  }
  const tab = { id: nextTabId++, windowId: 1, active: true, title: 'Capture fixture', url: 'https://example.test/capture', status: 'complete' }
  const commands = []
  const scripts = []
  const stored = new Map()
  const state = { visibleCaptureCalls: 0, focusCalls: 0, geometryProbes: 0, pageCaptures: 0 }
  const draws = []
  let bitmap = { width: 800, height: 600 }
  const metrics = () => ({
    title: tab.title,
    url: tab.url,
    readyState: 'complete',
    viewport: { width: 800, height: 600, dpr },
    scroll: { x: 0, y: scrollY, maxX: 0, maxY: Math.max(0, pageHeight - 600), container: 'document', pageHeight, pageWidth, atTop: scrollY === 0, atBottom: false },
    fingerprint: { url: tab.url, title: tab.title, scrollX: 0, scrollY, textLen: 0, active: '', layout: [] },
    labels: [],
    knownLabels: [],
    surfaces: [],
  })
  // A PNG the executor encodes from its own canvas carries its pixel size in
  // the blob so the next decode reports the cropped dimensions.
  globalThis.createImageBitmap = async blob => {
    const encoded = /^fake-png:(\d+)x(\d+)$/u.exec(blob && typeof blob.text === 'function' ? await blob.text() : '')
    return encoded
      ? { width: Number(encoded[1]), height: Number(encoded[2]), close: () => {} }
      : { ...bitmap, close: () => {} }
  }
  globalThis.OffscreenCanvas = class {
    constructor(width, height) { this.width = width; this.height = height }
    getContext() {
      const canvas = this
      return {
        drawImage: (source, ...rect) => draws.push({ canvas: { width: canvas.width, height: canvas.height }, source: { width: source.width, height: source.height }, rect }),
        imageSmoothingEnabled: true,
        imageSmoothingQuality: 'medium',
        save() {},
        restore() {},
        scale() {},
        strokeRect() {},
        fillRect() {},
        fillText() {},
        measureText: () => ({ width: 8 }),
      }
    }
    async convertToBlob({ type }) {
      return new Blob([type === 'image/png' ? `fake-png:${this.width}x${this.height}` : 'display-image'], { type })
    }
  }
  globalThis.chrome = {
    windows: {
      getCurrent: async () => ({ id: 1, focused, state: windowState }),
      get: async id => ({ id, focused, state: windowState }),
      update: async () => { state.focusCalls += 1 },
    },
    tabs: {
      query: async () => [{ ...tab }],
      get: async () => ({ ...tab }),
      captureVisibleTab: async () => {
        state.visibleCaptureCalls += 1
        if (captureFailure) throw captureFailure
        bitmap = { width: 800, height: 600 }
        return 'data:image/jpeg;base64,dW51c2Vk'
      },
      onUpdated: chromeEvent(),
      onRemoved: chromeEvent(),
    },
    webNavigation: { getAllFrames: async () => [{ frameId: 0 }] },
    scripting: {
      executeScript: async request => {
        const name = request.func?.name
        scripts.push(name)
        if (name === 'labelPage') return [{ result: metrics() }]
        if (name === 'clearLabelsPage') return [{ result: { cleared: true } }]
        if (name === 'pageMetrics') return [{ result: metrics() }]
        if (name === 'waitInPage') return [{ result: {} }]
        if (name === 'restorePageScroll') return [{ result: { x: 0, y: scrollY } }]
        if (name === 'captureGeometryPage') {
          // The live viewport, as read inside the capture's debugger session;
          // `geometry` lets a test shrink it after labelling or mid-capture.
          const probe = state.geometryProbes++
          const live = { width: 800, height: 600, dpr, visualScale: 1, visualOffsetX: 0, visualOffsetY: 0, scrollX: 0, scrollY }
          const override = geometry ? geometry({ probe, captures: state.pageCaptures, live }) : live
          return [{ result: override }]
        }
        throw new Error(`unexpected page function ${name}`)
      },
    },
    debugger: {
      attach: async () => {
        if (debuggerFailure) throw debuggerFailure
      },
      detach: async () => {},
      onEvent: chromeEvent(),
      onDetach: chromeEvent(),
      sendCommand: async (_target, method, params) => {
        commands.push({ method, params })
        if (method === 'Page.getLayoutMetrics') return { cssContentSize: { width: pageWidth, height: pageHeight } }
        if (method === 'Page.captureScreenshot') {
          state.pageCaptures += 1
          bitmap = params.clip
            ? { width: params.clip.width, height: params.clip.height }
            : (unclippedBitmap ?? { width: 800 * dpr, height: 600 * dpr })
          return { data: 'iVBORw==' }
        }
        return {}
      },
    },
    storage: {
      session: {
        get: async key => ({ [key]: stored.get(key) }),
        set: async values => { for (const [key, value] of Object.entries(values)) stored.set(key, value) },
        remove: async key => { stored.delete(key) },
      },
    },
  }
  t.after(() => {
    globalThis.chrome = previous.chrome
    globalThis.createImageBitmap = previous.createImageBitmap
    globalThis.OffscreenCanvas = previous.OffscreenCanvas
  })
  return { commands, scripts, stored, state, draws }
}

const cropDraws = fake => fake.draws.filter(draw => draw.rect.length === 8)

test('full-page capture stores a clean PNG without creating a viewport coordinate basis', async t => {
  const fake = fakeCaptureBrowser(t, { scrollY: 100 })
  const result = await execute('snapshot', { scope: 'full_page', to_clipboard: true }, {})
  const capture = fake.commands.find(command => command.method === 'Page.captureScreenshot')
  assert.deepEqual(capture.params.clip, { x: 0, y: 0, width: 800, height: 1_200, scale: 1 })
  assert.equal(capture.params.captureBeyondViewport, true)
  const override = fake.commands.find(command => command.method === 'Emulation.setDeviceMetricsOverride')
  assert.deepEqual(override.params, { width: 800, height: 1_200, deviceScaleFactor: 1, mobile: false })
  assert.ok(fake.commands.some(command => command.method === 'Emulation.clearDeviceMetricsOverride'))
  assert.ok(fake.scripts.includes('restorePageScroll'))
  assert.ok(fake.scripts.indexOf('clearLabelsPage') < fake.scripts.lastIndexOf('labelPage') || fake.scripts.includes('clearLabelsPage'))
  assert.equal(result.viewId, undefined)
  assert.equal(result.labelCount, 0)
  assert.deepEqual(result.capture, { scope: 'full_page', unlabelled: true, cssWidth: 800, cssHeight: 1_200 })
  assert.equal(result.clipboard.kind, 'image')
  assert.equal(result.clipboard.width, 800)
  assert.equal(result.clipboard.height, 1_200)

  const read = await execute('clipboard', { action: 'read' }, {})
  assert.equal(read.clipboard.kind, 'image')
  assert.equal(read.image.data, 'iVBORw==')
  assert.equal(read.image.mimeType, 'image/png')
  assert.equal(read.text, undefined)
})

test('region capture crops current-view image coordinates out of an unclipped viewport capture', async t => {
  const fake = fakeCaptureBrowser(t, { scrollY: 100 })
  const initial = await execute('snapshot', {}, {})
  const result = await execute('snapshot', {
    scope: 'region', region: { x: 100, y: 50, width: 200, height: 100 }, view_id: initial.viewId, to_clipboard: true,
  }, {})
  const capture = fake.commands.find(command => command.method === 'Page.captureScreenshot')
  assert.deepEqual(capture.params, { format: 'png', fromSurface: true, captureBeyondViewport: false })
  assert.deepEqual(cropDraws(fake), [{
    canvas: { width: 200, height: 100 },
    source: { width: 800, height: 600 },
    rect: [100, 50, 200, 100, 0, 0, 200, 100],
  }], 'the requested viewport rectangle is cut out of the whole-viewport bitmap, with no document scroll added')
  assert.equal(result.capture.scope, 'region')
  assert.deepEqual(result.capture.region, { x: 100, y: 50, width: 200, height: 100 })
  assert.equal(result.capture.cssWidth, 200)
  assert.equal(result.capture.cssHeight, 100)
  assert.equal(result.basis.viewId, initial.viewId)
  assert.equal(result.viewId, undefined)
  assert.equal(result.clipboard.width, 200)
  assert.equal(result.clipboard.height, 100)
})

test('region capture crops device pixels on a high-DPI viewport and keeps CSS-pixel region metadata', async t => {
  const fake = fakeCaptureBrowser(t, { dpr: 2 })
  const result = await execute('snapshot', {
    scope: 'region', region: { x: 100, y: 50, width: 200, height: 100 }, space: 'css', to_clipboard: true,
  }, {})
  assert.deepEqual(cropDraws(fake), [{
    canvas: { width: 400, height: 200 },
    source: { width: 1_600, height: 1_200 },
    rect: [200, 100, 400, 200, 0, 0, 400, 200],
  }])
  assert.deepEqual(result.capture.region, { x: 100, y: 50, width: 200, height: 100 })
  assert.equal(result.capture.cssWidth, 200)
  assert.equal(result.capture.cssHeight, 100)
  assert.equal(result.clipboard.width, 400)
  assert.equal(result.clipboard.height, 200)
})

test('region loupe is built from the cropped region, not the whole viewport capture', async t => {
  const fake = fakeCaptureBrowser(t)
  const result = await execute('snapshot', { scope: 'region', region: { x: 100, y: 50, width: 200, height: 100 }, space: 'css' }, {})
  assert.equal(result.capture.scope, 'region')
  assert.equal(result.capture.coordGrid.kind, 'region')
  assert.equal(result.capture.coordGrid.space, 'css')
  assert.ok(result.capture.coordGrid.zoom > 1, 'a 200x100 crop is magnified, which a whole 800x600 source would not be')
  const loupeSources = fake.draws.filter(draw => draw.source.width === 200 && draw.source.height === 100)
  assert.ok(loupeSources.length > 0, 'the loupe draws the 200x100 crop')
  assert.equal(fake.draws.some(draw => draw.source.width === 800 && draw.source.height === 600 && draw.canvas.width > 800), false)
})

test('region capture refuses a bitmap that does not span the viewport at one scale and stores nothing', async t => {
  const fake = fakeCaptureBrowser(t, { unclippedBitmap: { width: 800, height: 300 } })
  await assert.rejects(
    execute('snapshot', { scope: 'region', region: { x: 100, y: 50, width: 200, height: 100 }, space: 'css', to_clipboard: true }, {}),
    error => error.code === 'CAPTURE_VIEWPORT_MISMATCH',
  )
  assert.equal(cropDraws(fake).length, 0, 'nothing is cropped from a mismatched capture')
  await assert.rejects(execute('clipboard', { action: 'read' }, {}), /virtual clipboard is empty/u)
})

test('region capture refuses when the viewport shrank after the region was measured (below the old 2% scale tolerance)', async t => {
  // Labelling measured 800x600; by the time the debugger session runs, the
  // viewport is 800x590 (for example the debugging infobar appeared). The old
  // per-axis crop accepted that 1.7% skew and cropped y=500 from y≈492.
  const fake = fakeCaptureBrowser(t, {
    unclippedBitmap: { width: 800, height: 590 },
    geometry: ({ live }) => ({ ...live, height: 590 }),
  })
  await assert.rejects(
    execute('snapshot', { scope: 'region', region: { x: 100, y: 500, width: 200, height: 50 }, space: 'css', to_clipboard: true }, {}),
    error => error.code === 'CAPTURE_VIEWPORT_MISMATCH' && /800x600 CSS px .* to 800x590 CSS px/u.test(error.message),
  )
  assert.equal(fake.state.pageCaptures, 0, 'the drift is caught before capturing')
  assert.equal(cropDraws(fake).length, 0)
  await assert.rejects(execute('clipboard', { action: 'read' }, {}), /virtual clipboard is empty/u)
})

test('region capture refuses when the viewport changes during the capture and crops nothing', async t => {
  const fake = fakeCaptureBrowser(t, {
    geometry: ({ captures, live }) => captures > 0 ? { ...live, height: 590 } : live,
  })
  await assert.rejects(
    execute('snapshot', { scope: 'region', region: { x: 100, y: 500, width: 200, height: 50 }, space: 'css', to_clipboard: true }, {}),
    error => error.code === 'CAPTURE_VIEWPORT_MISMATCH' && /changed around the capture/u.test(error.message),
  )
  assert.equal(fake.state.pageCaptures, 1)
  assert.equal(fake.state.geometryProbes, 2, 'geometry is measured before and after the capture')
  assert.equal(cropDraws(fake).length, 0)
  await assert.rejects(execute('clipboard', { action: 'read' }, {}), /virtual clipboard is empty/u)
})

test('region capture refuses a document scroll, pinch zoom, or unmeasurable viewport around the capture', async t => {
  const cases = [
    ['document scrolled', ({ live }) => ({ ...live, scrollY: 40 }), /scrolled from 0,0 to 0,40/u],
    ['pinch zoom', ({ live }) => ({ ...live, visualScale: 1.5 }), /pinch-zoomed/u],
    ['device scale', ({ live }) => ({ ...live, dpr: 1.25 }), /device scale 1\.25/u],
    ['probe failed', () => undefined, /Could not re-measure the viewport/u],
  ]
  for (const [name, geometry, message] of cases) {
    await t.test(name, async st => {
      const fake = fakeCaptureBrowser(st, { geometry })
      await assert.rejects(
        execute('snapshot', { scope: 'region', region: { x: 100, y: 50, width: 200, height: 100 }, space: 'css', to_clipboard: true }, {}),
        error => error.code === 'CAPTURE_VIEWPORT_MISMATCH' && message.test(error.message),
      )
      assert.equal(fake.state.pageCaptures, 0)
      assert.equal(cropDraws(fake).length, 0)
    })
  }
})

test('focused window keeps the fast visible-tab viewport capture', async t => {
  const fake = fakeCaptureBrowser(t, { focused: true })
  const result = await execute('snapshot', {}, {})
  assert.equal(result.view, 'full')
  assert.equal(result.image.width, 800)
  assert.equal(result.image.mimeType, 'image/jpeg')
  assert.equal(fake.state.visibleCaptureCalls, 1)
  assert.equal(fake.state.focusCalls, 0)
  assert.equal(fake.commands.filter(command => command.method === 'Page.captureScreenshot').length, 0)
})

test('unfocused window captures the viewport through the page debugger without touching the window', async t => {
  const fake = fakeCaptureBrowser(t, { focused: false })
  const result = await execute('snapshot', {}, {})
  assert.equal(result.view, 'full')
  assert.equal(result.image.width, 800)
  assert.equal(result.image.height, 600)
  assert.ok(result.viewId > 0, 'the page capture still creates a viewport coordinate basis')
  const capture = fake.commands.find(command => command.method === 'Page.captureScreenshot')
  assert.deepEqual(capture.params, { format: 'jpeg', quality: 72, fromSurface: true, captureBeyondViewport: false })
  assert.equal(fake.state.visibleCaptureCalls, 0, 'an unfocused window never waits on the visible-tab API')
  assert.equal(fake.state.focusCalls, 0, 'capturing an unfocused window never steals focus')
})

test('minimized window captures through the page debugger and never calls the visible-tab API', async t => {
  const fake = fakeCaptureBrowser(t, { focused: false, windowState: 'minimized' })
  const result = await execute('snapshot', {}, {})
  assert.equal(result.view, 'full')
  assert.equal(result.image.width, 800)
  assert.ok(fake.commands.some(command => command.method === 'Page.captureScreenshot'))
  assert.equal(fake.state.visibleCaptureCalls, 0, 'a minimized window must not hang on captureVisibleTab')
  assert.equal(fake.state.focusCalls, 0)
})

test('a failed visible-tab capture on a focused window falls back to the page capture', async t => {
  const fake = fakeCaptureBrowser(t, {
    focused: true,
    captureFailure: new Error('The active tab is not currently visible'),
  })
  const result = await execute('snapshot', {}, {})
  assert.equal(result.view, 'full')
  assert.equal(fake.state.visibleCaptureCalls, 1)
  assert.deepEqual(
    fake.commands.find(command => command.method === 'Page.captureScreenshot').params,
    { format: 'jpeg', quality: 72, fromSurface: true, captureBeyondViewport: false },
  )
  assert.equal(fake.state.focusCalls, 0)
})

test('a debugger-busy page capture on an unfocused window falls back to the visible-tab API', async t => {
  const fake = fakeCaptureBrowser(t, {
    focused: false,
    debuggerFailure: new Error('Another debugger is already attached to the tab'),
  })
  const result = await execute('snapshot', {}, {})
  assert.equal(result.view, 'full')
  assert.equal(fake.state.visibleCaptureCalls, 1)
  assert.equal(fake.state.focusCalls, 0)
})

test('a minimized window reports a page-capture failure instead of hanging on the visible-tab API', async t => {
  const fake = fakeCaptureBrowser(t, {
    focused: false,
    windowState: 'minimized',
    debuggerFailure: new Error('Another debugger is already attached to the tab'),
  })
  await assert.rejects(
    execute('snapshot', {}, {}),
    error => error.code === 'DEBUGGER_BUSY',
  )
  assert.equal(fake.state.visibleCaptureCalls, 0)
  assert.equal(fake.state.focusCalls, 0)
})

test('H1-A: viewport snapshot captures pixels before labelling so mid-capture popup swaps never yield stale labels', async t => {
  const fake = fakeCaptureBrowser(t, { focused: true })
  const events = []
  let swapped = false
  const origCapture = globalThis.chrome.tabs.captureVisibleTab
  globalThis.chrome.tabs.captureVisibleTab = async (...args) => {
    events.push('captureVisibleTab')
    // Simulate Docs swapping the filtered Alt+/ listbox during capture.
    swapped = true
    return origCapture(...args)
  }
  const origExec = globalThis.chrome.scripting.executeScript
  globalThis.chrome.scripting.executeScript = async request => {
    const name = request.func?.name
    if (name === 'labelPage') {
      events.push('labelPage')
      const base = (await origExec(request))[0].result
      const labels = swapped
        ? [{ id: 170, tag: 'div', role: 'option', text: 'Insert table of contents', disabled: false, popup: true, x: 100, y: 120, w: 220, h: 28 }]
        : [{ id: 160, tag: 'div', role: 'option', text: 'Tab Shift+F11', disabled: false, popup: true, x: 100, y: 120, w: 220, h: 28 }]
      return [{ result: { ...base, labels, knownLabels: labels } }]
    }
    return origExec(request)
  }
  const result = await execute('snapshot', {}, {})
  assert.deepEqual(events.slice(0, 2), ['captureVisibleTab', 'labelPage'])
  assert.equal(result.labels.length, 1)
  assert.equal(result.labels[0].id, 170)
  assert.equal(result.labels[0].text, 'Insert table of contents')
})

test('H1-B: unlabelled type on a Google Docs URL verifies a focused DOM combobox instead of reporting canvas UNVERIFIED', async t => {
  const fake = fakeCaptureBrowser(t, { focused: true })
  const docsUrl = 'https://docs.google.com/document/d/abc123/edit'
  const docsTab = { id: nextTabId++, windowId: 1, active: true, title: 'Feature Test - Google Docs', url: docsUrl, status: 'complete' }
  let inputValue = ''
  globalThis.chrome.tabs.query = async () => [{ ...docsTab }]
  globalThis.chrome.tabs.get = async () => ({ ...docsTab })
  const origSend = globalThis.chrome.debugger.sendCommand
  globalThis.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === 'Input.insertText') {
      inputValue += String(params?.text ?? '')
      fake.commands.push({ method, params })
      return {}
    }
    return origSend(target, method, params)
  }
  const origExec = globalThis.chrome.scripting.executeScript
  globalThis.chrome.scripting.executeScript = async request => {
    const name = request.func?.name
    const args = request.args ?? []
    if (name === 'waitForPaint') return [{ result: {} }]
    if (name === 'contentProbePage') {
      return [{
        frameId: 0,
        result: {
          url: docsUrl,
          title: docsTab.title,
          textLen: 120 + inputValue.length,
          mutations: args[0] === 'end' ? 4 : 0,
          observing: args[0] === 'start',
          focus: {
            tag: 'input',
            type: 'text',
            identity: 'div#docs-omnibox/input[0]',
            isField: true,
            editable: false,
            readable: true,
            measurable: true,
            hasFocus: true,
            chars: inputValue.length,
            preview: inputValue,
            isPassword: false,
          },
        },
      }]
    }
    const out = await origExec(request)
    if (name === 'labelPage' || name === 'pageMetrics') {
      out[0].result.url = docsUrl
      out[0].result.title = docsTab.title
    }
    return out
  }
  const result = await execute('type', { text: 'table of contents', view: 'full' }, {})
  assert.equal(result.changed, true)
  assert.equal(result.typed.canvasEditor, false)
  assert.equal(result.typed.measured, 'field')
  assert.equal(result.typed.verified, true)
  assert.equal(result.typed.valuePreview, 'table of contents')
  assert.equal(result.typed.charsAdded, 17)
})

test('H1-B + H4: unlabelled type on Google Docs canvas stays UNVERIFIED and never auto-deletes; append fails honestly', async t => {
  const fake = fakeCaptureBrowser(t, { focused: true })
  const docsUrl = 'https://docs.google.com/document/d/abc456/edit'
  const docsTab = { id: nextTabId++, windowId: 1, active: true, title: 'Feature Test - Google Docs', url: docsUrl, status: 'complete' }
  const probePhases = []
  globalThis.chrome.tabs.query = async () => [{ ...docsTab }]
  globalThis.chrome.tabs.get = async () => ({ ...docsTab })
  const origExec = globalThis.chrome.scripting.executeScript
  globalThis.chrome.scripting.executeScript = async request => {
    const name = request.func?.name
    const args = request.args ?? []
    if (name === 'waitForPaint') return [{ result: {} }]
    if (name === 'contentProbePage') {
      probePhases.push(args[0])
      return [
        {
          frameId: 0,
          result: {
            url: docsUrl,
            title: docsTab.title,
            textLen: 100,
            mutations: 0,
            observing: false,
            focus: { tag: 'iframe', type: '', readable: false, measurable: false, isCanvasProxyIframe: true, hasFocus: true, chars: 0, preview: '' },
          },
        },
        {
          frameId: 7,
          result: {
            url: 'about:blank',
            title: '',
            textLen: 0,
            mutations: 0,
            observing: false,
            focus: { tag: 'div', type: '', readable: true, measurable: false, inCanvasProxyFrame: true, hasFocus: true, chars: 0, preview: '' },
          },
        },
      ]
    }
    const out = await origExec(request)
    if (name === 'labelPage' || name === 'pageMetrics') {
      out[0].result.url = docsUrl
      out[0].result.title = docsTab.title
    }
    return out
  }
  const result = await execute('type', { text: 'Hello Docs', view: 'full' }, {})
  assert.equal(result.changed, null)
  assert.equal(result.typed.canvasEditor, true)
  assert.equal(result.typed.canvasEditorName, 'Google Docs')
  assert.equal(result.typed.measured, 'none')
  assert.equal(result.typed.verified, false)
  assert.deepEqual(probePhases, ['start'], 'canvas path should not run a redundant end probe')
  assert.equal(fake.commands.filter(c => c.method === 'Input.dispatchKeyEvent').length, 0, 'never auto-sends Delete/Backspace')
  assert.equal(fake.commands.filter(c => c.method === 'Input.insertText').length, 1)

  await assert.rejects(
    execute('type', { text: 'more', mode: 'append' }, {}),
    error => error.code === 'CANVAS_TYPE_UNSUPPORTED'
      && /does NOT replace an active canvas selection/u.test(error.message)
      && !/or replaces the current selection/u.test(error.message),
  )
})

// A Google Docs canvas tab whose probes report focus on the hidden event
// target, so unlabelled typing takes the canvas path. `equation` controls the
// equation-toolbar probe: true/false answers it, 'throw' fails it.
function fakeDocsCanvasTyping(t, { equation }) {
  const fake = fakeCaptureBrowser(t, { focused: true })
  const docsUrl = 'https://docs.google.com/document/d/abc789/edit'
  const docsTab = { id: nextTabId++, windowId: 1, active: true, title: 'Equation - Google Docs', url: docsUrl, status: 'complete' }
  globalThis.chrome.tabs.query = async () => [{ ...docsTab }]
  globalThis.chrome.tabs.get = async () => ({ ...docsTab })
  const equationProbes = []
  const origExec = globalThis.chrome.scripting.executeScript
  globalThis.chrome.scripting.executeScript = async request => {
    const name = request.func?.name
    if (name === 'waitForPaint') return [{ result: {} }]
    if (name === 'equationToolbarActivePage') {
      equationProbes.push(name)
      if (equation === 'throw') throw new Error('probe failed')
      const controls = equation === false ? [] : equationNames.map((label, index) => equationControl(label, {
        disabled: equation === 'stale' || (equation === 'mixed' && index === 2),
        ariaDisabled: equation === 'unknown' ? null : undefined,
      }))
      return [{ result: runEquationProbe(controls, equation !== 'unfocused') }]
    }
    if (name === 'contentProbePage') {
      return [{
        frameId: 0,
        result: {
          url: docsUrl,
          title: docsTab.title,
          textLen: 100,
          mutations: 0,
          observing: false,
          focus: { tag: 'iframe', type: '', readable: false, measurable: false, isCanvasProxyIframe: true, hasFocus: true, chars: 0, preview: '' },
        },
      }]
    }
    const out = await origExec(request)
    if (name === 'labelPage' || name === 'pageMetrics') {
      out[0].result.url = docsUrl
      out[0].result.title = docsTab.title
    }
    return out
  }
  return { fake, equationProbes }
}

const keyEvents = fake => fake.commands.filter(c => c.method === 'Input.dispatchKeyEvent').map(c => c.params)

test('Docs equation toolbar: unlabelled type is sent as per-character key events so ^ can become a superscript', async t => {
  const { fake, equationProbes } = fakeDocsCanvasTyping(t, { equation: true })
  const result = await execute('type', { text: 'x^2', view: 'full' }, {})
  assert.equal(equationProbes.length, 1)
  assert.equal(fake.commands.filter(c => c.method === 'Input.insertText').length, 0, 'no insertText while the equation toolbar is active')
  const events = keyEvents(fake)
  assert.deepEqual(events.map(e => [e.type, e.key]), [
    ['keyDown', 'x'], ['keyUp', 'x'],
    ['rawKeyDown', 'Shift'], ['keyDown', '^'], ['keyUp', '^'], ['keyUp', 'Shift'],
    ['keyDown', '2'], ['keyUp', '2'],
  ])
  assert.deepEqual(events.filter(e => e.type === 'keyDown').map(e => e.text), ['x', '^', '2'])
  const caret = events.filter(e => e.key === '^')
  assert.ok(caret.every(e => e.modifiers === 8 && e.code === 'Digit6' && e.windowsVirtualKeyCode === 54), '^ is Shift+6')
  assert.ok(events.filter(e => e.key !== '^' && e.key !== 'Shift').every(e => e.modifiers === 0))
  assert.deepEqual(events.filter(e => e.key === 'Shift').map(e => e.modifiers), [8, 0])
  assert.equal(result.changed, null)
  assert.equal(result.typed.canvasEditor, true)
  assert.equal(result.typed.canvasEditorName, 'Google Docs')
  assert.equal(result.typed.equationKeys, true)
  assert.equal(result.typed.verified, false, 'equation key events are still unverified')
})

test('Docs equation toolbar: non-ASCII text and line breaks are key events, nothing is auto-deleted', async t => {
  const { fake } = fakeDocsCanvasTyping(t, { equation: true })
  await execute('type', { text: 'π\n', view: 'full' }, {})
  assert.equal(fake.commands.filter(c => c.method === 'Input.insertText').length, 0)
  const downs = keyEvents(fake).filter(e => e.type === 'keyDown')
  assert.equal(downs[0].key, 'π')
  assert.equal(downs[0].text, 'π')
  assert.equal(downs[0].windowsVirtualKeyCode, 0)
  assert.equal(downs[1].key, 'Enter')
  assert.equal(downs.length, 2)
  assert.ok(keyEvents(fake).every(e => !/^(Backspace|Delete)$/u.test(e.key)))
})

test('Docs canvas typing without confirmed equation mode stays a single Input.insertText', async t => {
  for (const equation of [false, 'throw', 'stale', 'mixed', 'unknown', 'unfocused']) {
    const { fake, equationProbes } = fakeDocsCanvasTyping(t, { equation })
    const text = 'Ordinary header or suggested sentence. '.repeat(20)
    const result = await execute('type', { text, view: 'full' }, {})
    assert.equal(equationProbes.length, 1)
    assert.deepEqual(fake.commands.filter(c => c.method === 'Input.insertText').map(c => c.params.text), [text], `equation=${equation}`)
    assert.equal(keyEvents(fake).length, 0, `equation=${equation} sends no key events`)
    assert.equal(result.typed.equationKeys, undefined)
  }
})

test('Docs equation toolbar: over-long or control-character text is refused before any input', async t => {
  const { fake } = fakeDocsCanvasTyping(t, { equation: true })
  await assert.rejects(
    execute('type', { text: 'x'.repeat(EQUATION_KEYS_MAX_CHARS + 1) }, {}),
    error => error.code === 'EQUATION_TYPE_TOO_LONG',
  )
  await assert.rejects(
    execute('type', { text: 'a\u0007b' }, {}),
    error => error.code === 'EQUATION_TYPE_UNSUPPORTED_CHAR',
  )
  assert.equal(fake.commands.filter(c => c.method === 'Input.insertText' || c.method === 'Input.dispatchKeyEvent').length, 0)
})

test('planEquationKeys maps text to key events without sending anything', () => {
  const steps = planEquationKeys('A^2\r\nb\tc')
  assert.deepEqual(steps.map(step => [step.spec.key, step.mask]), [
    ['A', 8], ['^', 8], ['2', 0], ['Enter', 0], ['b', 0], ['Tab', 0], ['c', 0],
  ])
  assert.deepEqual(planEquationKeys(''), [])
  assert.equal(planEquationKeys('😀').length, 1, 'iterates by code point')
})

const equationNames = ['Greek letters', 'Miscellaneous operations', 'Relations', 'Math operations', 'Arrows']
function equationControl(label, { width = 24, height = 24, display = 'block', attr = 'aria-label', disabled = false, ariaDisabled = undefined, nativeDisabled = undefined } = {}) {
  return {
    getAttribute: name => name === 'aria-disabled' ? (ariaDisabled === undefined ? String(disabled) : ariaDisabled) : name === attr ? label : null,
    matches: selector => selector === ':disabled' && nativeDisabled === true,
    disabled: nativeDisabled,
    getBoundingClientRect: () => ({ width, height }),
    style: { display, visibility: 'visible', opacity: '1' },
  }
}

function runEquationProbe(elements, focused = true) {
  const previous = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle }
  globalThis.getComputedStyle = node => node.style
  globalThis.document = {
    activeElement: { matches: selector => focused && selector === 'iframe.docs-texteventtarget-iframe' },
    querySelectorAll: () => elements,
  }
  try {
    return equationToolbarActivePage()
  } finally {
    globalThis.document = previous.document
    globalThis.getComputedStyle = previous.getComputedStyle
  }
}

test('equation mode requires focused Docs input and all five visible enabled symbol controls', () => {
  const controls = equationNames.map(label => equationControl(label))
  assert.equal(runEquationProbe(controls).active, true)
  assert.equal(runEquationProbe(controls, false).active, false, 'stale enabled toolbar with focus elsewhere is insufficient')
  assert.equal(runEquationProbe(controls.slice(0, 3)).active, false, 'missing controls are unknown')
  assert.equal(runEquationProbe([...controls, equationControl('Greek letters')]).active, false, 'duplicate visible controls are ambiguous')
  for (const options of [
    { disabled: true }, { nativeDisabled: true }, { ariaDisabled: null },
    { ariaDisabled: 'unknown' }, { display: 'none' }, { width: 0 },
  ]) {
    assert.equal(runEquationProbe([...controls.slice(0, 4), equationControl('Arrows', options)]).active, false, JSON.stringify(options))
  }
  assert.equal(runEquationProbe(equationNames.map(label => equationControl(label, { disabled: true }))).active, false, 'recorded ordinary-text state: visible but disabled')
  assert.equal(runEquationProbe([...controls.slice(0, 4), equationControl('Arrows (Ctrl+/)', { attr: 'title' })]).active, true)
})

test('H2: region and full-page captures on an inner-scrolling app use document scroll (0,0) for clip and restore', async t => {
  const fake = fakeCaptureBrowser(t, { focused: true, pageHeight: 600 })
  const restoredArgs = []
  const origExec = globalThis.chrome.scripting.executeScript
  globalThis.chrome.scripting.executeScript = async request => {
    const name = request.func?.name
    if (name === 'restorePageScroll') {
      restoredArgs.push(request.args)
      return [{ result: { x: 0, y: 0 } }]
    }
    const out = await origExec(request)
    if (name === 'labelPage' || name === 'pageMetrics') {
      out[0].result.scroll = {
        x: 0,
        y: 950,
        maxX: 0,
        maxY: 2400,
        container: 'div.kix-appview-editor',
        pageHeight: 3000,
        pageWidth: 800,
        atTop: false,
        atBottom: false,
      }
      out[0].result.fingerprint.scrollY = 950
    }
    return out
  }
  const initial = await execute('snapshot', {}, {})
  assert.equal(initial.scroll.container, 'div.kix-appview-editor')
  assert.equal(initial.scroll.y, 950)

  await execute('snapshot', {
    scope: 'region', region: { x: 40, y: 60, width: 200, height: 100 }, view_id: initial.viewId, to_clipboard: true,
  }, {})
  const regionCapture = fake.commands.find(c => c.method === 'Page.captureScreenshot')
  assert.equal(regionCapture.params.clip, undefined, 'region capture takes the unclipped viewport; scroll offsets never enter a crop')
  assert.deepEqual(cropDraws(fake).at(-1).rect, [40, 60, 200, 100, 0, 0, 200, 100])

  await execute('snapshot', { scope: 'full_page', to_clipboard: true }, {})
  assert.deepEqual(restoredArgs, [[0, 0]])
})

test('M4: snapshot uses fast HTMLCanvasElement.toDataURL when DOM canvas is available without fetch', async t => {
  const fake = fakeCaptureBrowser(t, { focused: true })
  const prevDoc = globalThis.document
  const prevFetch = globalThis.fetch
  const prevOffscreen = globalThis.OffscreenCanvas
  t.after(() => {
    globalThis.document = prevDoc
    globalThis.fetch = prevFetch
    globalThis.OffscreenCanvas = prevOffscreen
  })

  let fetchCalls = 0
  let offscreenCalls = 0
  let domToDataUrlCalls = 0
  globalThis.fetch = async () => {
    fetchCalls += 1
    throw new Error('fetch should not be called for base64 data URLs')
  }
  globalThis.OffscreenCanvas = class {
    constructor() { offscreenCalls += 1 }
  }
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas')
      let paintedGrid = false
      const ctx = {
        imageSmoothingEnabled: true,
        imageSmoothingQuality: 'medium',
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        save() {},
        restore() {},
        scale() {},
        drawImage() {},
        fillRect() {},
        strokeRect() {},
        fillText() { paintedGrid = true },
        measureText: () => ({ width: 8 }),
      }
      return {
        width: 0,
        height: 0,
        getContext: () => ctx,
        toDataURL(mime, quality) {
          domToDataUrlCalls += 1
          assert.equal(mime, 'image/jpeg')
          assert.ok(quality > 0 && quality <= 1)
          const raw = paintedGrid ? 'fast-annotated' : 'fast-clean'
          return `data:image/jpeg;base64,${Buffer.from(raw).toString('base64')}`
        },
      }
    },
  }

  // Trigger resize/overlay path (bitmap 1600x1200 > maxWidth) with viewport grid overlay on canvas-only page.
  const captureTab = globalThis.chrome.tabs.captureVisibleTab
  globalThis.chrome.tabs.captureVisibleTab = async () => {
    const out = await captureTab()
    return `data:image/png;base64,${Buffer.from('png-source').toString('base64')}`
  }
  const origScript = globalThis.chrome.scripting.executeScript
  globalThis.chrome.scripting.executeScript = async req => {
    const res = await origScript(req)
    if (req.func?.name === 'labelPage') res[0].result.surfaces = [{ kind: 'canvas', x: 0, y: 0, w: 800, h: 600 }]
    return res
  }

  const shot = await execute('snapshot', {}, {})
  assert.equal(fetchCalls, 0)
  assert.equal(offscreenCalls, 0)
  assert.equal(domToDataUrlCalls, 2)
  assert.equal(Buffer.from(shot.image.data, 'base64').toString('utf8'), 'fast-annotated')
  assert.equal(Buffer.from(cleanImageFor(shot.image).data, 'base64').toString('utf8'), 'fast-clean')
  assert.equal(fake.state.visibleCaptureCalls, 1)
})

test('S4a multi-region capture takes ONE unclipped CDP screenshot and crops all regions locally with clean baselines', async t => {
  const fake = fakeCaptureBrowser(t, { dpr: 2 })
  const initial = await execute('snapshot', {}, {})
  const result = await execute('snapshot', {
    scope: 'region',
    regions: [
      { x: 20, y: 30, width: 100, height: 60 },
      { x: 300, y: 100, width: 150, height: 80 },
      { x: 500, y: 400, width: 200, height: 120 },
    ],
    view_id: initial.viewId,
  }, {})
  const captures = fake.commands.filter(command => command.method === 'Page.captureScreenshot')
  assert.equal(captures.length, 1, 'exactly one CDP screenshot for all 3 regions')
  assert.deepEqual(captures[0].params, { format: 'png', fromSurface: true, captureBeyondViewport: false })
  assert.equal(fake.state.geometryProbes, 2, 'one pre-capture and one post-capture geometry check')
  assert.equal(result.capture.scope, 'region')
  assert.equal(result.capture.regionCount, 3)
  assert.equal(result.regions.length, 3)
  assert.deepEqual(result.regions.map(r => r.index), [1, 2, 3])
  assert.deepEqual(result.regions.map(r => r.region), [
    { x: 20, y: 30, width: 100, height: 60 },
    { x: 300, y: 100, width: 150, height: 80 },
    { x: 500, y: 400, width: 200, height: 120 },
  ])
  for (const item of result.regions) {
    assert.ok(item.image.data && item.image.mimeType)
    assert.equal(item.coordGrid.kind, 'region')
    assert.ok(cleanImageFor(item.image), `region ${item.index} preserves clean pixel-diff baseline`)
  }
  assert.equal(result.viewId, undefined)
  assert.equal(result.basis.viewId, initial.viewId)

  // Off-screen second region fails closed BEFORE any CDP capture
  const capturesBefore = fake.state.pageCaptures
  await assert.rejects(
    () => execute('snapshot', {
      scope: 'region',
      regions: [
        { x: 10, y: 10, width: 50, height: 50 },
        { x: 780, y: 10, width: 50, height: 50 },
      ],
      space: 'css',
    }, {}),
    error => error.code === 'OFF_SCREEN_REGION' && /regions\[1\]/.test(error.message),
  )
  assert.equal(fake.state.pageCaptures, capturesBefore, 'invalid region fails before CDP capture')
})
