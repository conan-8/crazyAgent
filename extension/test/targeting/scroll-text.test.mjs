import test from 'node:test'
import assert from 'node:assert/strict'
import { execute } from '../../sidepanel/browser.js'

function chromeEvent() {
  const listeners = new Set()
  return {
    addListener: listener => listeners.add(listener),
    removeListener: listener => listeners.delete(listener),
    emit: (...args) => { for (const listener of [...listeners]) listener(...args) },
  }
}

function fakeBrowser(t, options = {}) {
  const previousChrome = globalThis.chrome
  const tab = {
    id: 4242,
    windowId: 1,
    index: 0,
    active: true,
    title: 'Scroll fixture',
    url: options.url ?? 'https://example.test/feed',
    status: 'complete',
  }
  const fake = { tab, scriptCalls: [], scrollY: 0 }
  const metrics = () => ({
    title: tab.title,
    url: tab.url,
    timeOrigin: 1_700_000_000_000,
    readyState: 'complete',
    surfaces: [],
    viewport: { width: 1000, height: 800, dpr: 1 },
    scroll: {
      x: 0,
      y: fake.scrollY,
      maxX: 0,
      maxY: 2400,
      container: 'div.feed',
      pageHeight: 3200,
      pageWidth: 1000,
      atTop: fake.scrollY <= 1,
      atBottom: false,
    },
    fingerprint: { url: tab.url, title: tab.title, scrollX: 0, scrollY: fake.scrollY, textLen: 0, active: '', layout: [] },
  })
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
        if (name === 'findScrollScanProbe') {
          const scanned = options.scan?.(request.args[0], fake)
          if (scanned?.ok === true) fake.scrollY = 900
          return [{ result: scanned }]
        }
        if (name === 'waitForPaint' || name === 'waitInPage') return [{ result: {} }]
        throw new Error(`unexpected page function ${name}`)
      },
    },
    debugger: {
      attach: async () => { throw new Error('debugger unavailable') },
      detach: async () => {},
      onEvent: chromeEvent(),
      onDetach: chromeEvent(),
      sendCommand: async () => {},
    },
  }
  t.after(() => { globalThis.chrome = previousChrome })
  return fake
}

test('browser_scroll text scrolls to the first match and reports the scan', async t => {
  const fake = fakeBrowser(t, {
    scan: request => {
      assert.deepEqual(request, {
        query: 'ORD-0018',
        occurrence: 'first',
        reveal: true,
        maxMatches: 1,
        maxNodes: 20_000,
      })
      return {
        ok: true,
        hasCanvas: false,
        scrollContainer: 'div.feed',
        scrollSteps: 6,
        inViewport: true,
        selectedIndex: 0,
        matches: [{ localIndex: 0, snippet: 'Row 18: ORD-0018', inViewport: true }],
      }
    },
  })

  const result = await execute('scroll', { text: '  ORD-0018  ', view: 'none' }, {})
  assert.equal(result.op, 'scroll')
  assert.equal(result.view, 'none')
  assert.deepEqual(result.scrollFind, {
    query: 'ORD-0018',
    found: true,
    container: 'div.feed',
    steps: 6,
    restored: false,
    inViewport: true,
    snippet: 'Row 18: ORD-0018',
  })
  assert.deepEqual(result.moved, { dx: 0, dy: 900 })
  assert.equal(fake.scriptCalls.filter(call => call.name === 'findScrollScanProbe').length, 1)
})

test('a text scan miss restores the container and reports it instead of claiming absence', async t => {
  const fake = fakeBrowser(t, {
    scan: () => ({
      ok: false,
      code: 'FIND_OCCURRENCE_NOT_FOUND',
      restored: true,
      hasCanvas: true,
      scrollContainer: 'div.feed',
      scrollSteps: 12,
      message: 'Occurrence first of "MISSING" was not found; 0 match(es) are available',
    }),
  })

  const result = await execute('scroll', { text: 'MISSING', view: 'none' }, {})
  assert.equal(result.scrollFind.found, false)
  assert.equal(result.scrollFind.restored, true)
  assert.equal(result.scrollFind.canvasInContainer, true)
  assert.equal(result.scrollFind.code, 'FIND_OCCURRENCE_NOT_FOUND')
  assert.deepEqual(result.moved, { dx: 0, dy: 0 })
})

test('a scan that cannot reveal its match fails closed instead of reporting a scroll', async t => {
  fakeBrowser(t, {
    scan: () => ({
      ok: false,
      code: 'FIND_REVEAL_FAILED',
      restored: true,
      hasCanvas: false,
      scrollContainer: 'div.feed',
      scrollSteps: 4,
      message: 'The matched element could not be brought into its frame viewport; inspect the page visually.',
    }),
  })

  await assert.rejects(execute('scroll', { text: 'ORD-0018', view: 'none' }, {}), error => {
    assert.equal(error.code, 'FIND_REVEAL_FAILED')
    assert.match(error.message, /restored to its original position/u)
    return true
  })
})

test('text scans refuse known canvas editors and malformed text before touching the page', async t => {
  const canvas = fakeBrowser(t, { url: 'https://docs.google.com/document/d/abc/edit', scan: () => ({ ok: true }) })
  await assert.rejects(execute('scroll', { text: 'anything', view: 'none' }, {}), error => error.code === 'SCROLL_TEXT_CANVAS_UNSUPPORTED')
  assert.equal(canvas.scriptCalls.filter(call => call.name === 'findScrollScanProbe').length, 0)

  const plain = fakeBrowser(t, { scan: () => ({ ok: true }) })
  await assert.rejects(execute('scroll', { text: '   ', view: 'none' }, {}), error => error.code === 'BAD_SCROLL_TEXT')
  await assert.rejects(execute('scroll', { text: 'x'.repeat(201), view: 'none' }, {}), error => error.code === 'BAD_SCROLL_TEXT')
  await assert.rejects(execute('scroll', { text: 42, view: 'none' }, {}), error => error.code === 'BAD_SCROLL_TEXT')
  assert.equal(plain.scriptCalls.length, 0)
})
