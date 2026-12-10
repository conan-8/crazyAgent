import test from 'node:test'
import assert from 'node:assert/strict'
import {
  computePixelDiff,
  drawAimMarkers,
  drawRegionCoordinateLoupe,
  drawViewportCoordinateGrid,
  planRegionLoupe,
  planViewportGrid,
  shouldDrawViewportGrid,
} from '../../sidepanel/coord-overlay.js'
import { cleanImageFor, execute } from '../../sidepanel/browser.js'

let nextTabId = 9_100

function chromeEvent() {
  return { addListener: () => {}, removeListener: () => {} }
}

function makeRecordingContext(drawLog, dims) {
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'low',
    save() { drawLog.push(['save']) },
    restore() { drawLog.push(['restore']) },
    scale(x, y) { drawLog.push(['scale', x, y]) },
    drawImage(bitmap, ...args) { drawLog.push(['drawImage', bitmap.width, bitmap.height, ...args]) },
    fillRect(x, y, w, h) { drawLog.push(['fillRect', x, y, w, h, this.fillStyle]) },
    strokeRect(x, y, w, h) { drawLog.push(['strokeRect', x, y, w, h, this.strokeStyle]) },
    fillText(text, x, y) { drawLog.push(['fillText', String(text), x, y, this.fillStyle]) },
    measureText(text) { return { width: String(text).length * 6 } },
    getImageData: () => ({ data: new Uint8ClampedArray(dims.width * dims.height * 4) }),
  }
}

test('shouldDrawViewportGrid covers unlabelled, surface-heavy, and post-coordinate views without touching ordinary labelled pages', () => {
  assert.equal(shouldDrawViewportGrid({ labels: [], surfaces: [], viewport: { width: 1280, height: 800 } }), true)
  assert.equal(shouldDrawViewportGrid({
    labels: [{ id: 1, text: 'Submit' }],
    surfaces: [],
    viewport: { width: 1280, height: 800 },
  }), false)
  assert.equal(shouldDrawViewportGrid({
    labels: [{ id: 1, text: 'Submit' }],
    surfaces: [],
    viewport: { width: 1280, height: 800 },
    afterCoordAction: true,
  }), true)
  assert.equal(shouldDrawViewportGrid({
    labels: [],
    surfaces: [],
    viewport: { width: 1280, height: 800 },
    isCanvasEditor: true,
  }), false)
  assert.equal(shouldDrawViewportGrid({
    labels: [],
    surfaces: [],
    viewport: { width: 1280, height: 800 },
    isCanvasEditor: true,
    afterCoordAction: true,
  }), true)
  assert.equal(shouldDrawViewportGrid({
    labels: [{ id: 1, text: 'DOM button' }],
    surfaces: [{ kind: 'canvas', x: 0, y: 0, w: 800, h: 420 }],
    viewport: { width: 1280, height: 800 },
  }), true)
  assert.equal(shouldDrawViewportGrid({
    labels: [{ id: 1, text: 'Help' }, { id: 2, text: 'Reset' }],
    surfaces: [{ kind: 'iframe', x: 0, y: 0, w: 900, h: 600 }],
    viewport: { width: 1280, height: 800 },
  }), true)
  assert.equal(shouldDrawViewportGrid({
    labels: Array.from({ length: 12 }, (_, i) => ({ id: i + 1 })),
    surfaces: [{ kind: 'iframe', x: 0, y: 0, w: 900, h: 600 }],
    viewport: { width: 1280, height: 800 },
  }), false)
})

test('planViewportGrid picks 100/50 or 50/25 steps without interior stamps', () => {
  const wide = planViewportGrid(1280, 800)
  assert.equal(wide.majorStep, 100)
  assert.equal(wide.minorStep, 50)
  assert.equal(wide.majorX[0], 100)
  assert.equal(wide.majorX.at(-1), 1200)
  assert.equal(wide.minorX[0], 50)
  assert.equal(wide.minorX.includes(100), false)
  assert.equal('stamps' in wide, false)

  const compact = planViewportGrid(640, 400)
  assert.equal(compact.majorStep, 50)
  assert.equal(compact.minorStep, 25)
  assert.equal(compact.majorY.at(-1), 350)
})

test('planRegionLoupe zooms small crops cleanly and maps non-1:1 image and css coordinates accurately', () => {
  const tiny = planRegionLoupe({
    sourceWidth: 60,
    sourceHeight: 40,
    regionCss: { x: 100, y: 200, width: 60, height: 40 },
    space: 'image',
    cssPerImagePx: 1,
    viewId: 1,
  })
  assert.equal(tiny.zoom, 6)
  assert.equal(tiny.isIntegerZoom, true)
  assert.equal(tiny.contentW, 360)
  assert.equal(tiny.contentH, 240)
  assert.equal(tiny.cornerTag, '#1')

  const medium = planRegionLoupe({
    sourceWidth: 200,
    sourceHeight: 120,
    regionCss: { x: 10, y: 20, width: 200, height: 120 },
    space: 'css',
  })
  assert.equal(medium.zoom, 3)
  assert.equal(medium.isIntegerZoom, true)
  assert.equal(medium.contentW, 600)
  assert.equal(medium.contentH, 360)
  assert.equal(medium.coordScale, 1)
  assert.equal(medium.cornerTag, 'css')

  const oversized = planRegionLoupe({
    sourceWidth: 1200,
    sourceHeight: 800,
    regionCss: { x: 0, y: 0, width: 1200, height: 800 },
    maxCanvasDim: 920,
  })
  assert.ok(oversized.zoom < 1)
  assert.ok(oversized.canvasWidth <= 920)
  assert.ok(oversized.canvasHeight <= 920)

  const cssPerImagePx = 1680 / 1280 // 1.3125 exact
  const regionCss = { x: 13, y: 315, width: 290, height: 237 }
  const scaled = planRegionLoupe({
    sourceWidth: 435,
    sourceHeight: 356,
    regionCss,
    space: 'image',
    cssPerImagePx,
    viewId: 3,
  })
  assert.equal(scaled.cornerTag, '#3')
  assert.ok(scaled.majorXTicks.length >= 2)
  assert.ok(scaled.majorYTicks.length >= 2)
  for (const tick of scaled.majorXTicks) {
    const expectedNorm = (tick.value * cssPerImagePx - regionCss.x) / regionCss.width
    const actualNorm = (tick.pos - scaled.gutterLeft) / scaled.contentW
    assert.ok(Math.abs(actualNorm - expectedNorm) < 1e-9)
  }
  for (const tick of scaled.majorYTicks) {
    const expectedNorm = (tick.value * cssPerImagePx - regionCss.y) / regionCss.height
    const actualNorm = (tick.pos - scaled.gutterTop) / scaled.contentH
    assert.ok(Math.abs(actualNorm - expectedNorm) < 1e-9)
  }
})

test('drawViewportCoordinateGrid and drawRegionCoordinateLoupe use only stub-safe canvas ops and emit 4-edge labels + boundary ticks', () => {
  const gridLog = []
  const gridCtx = makeRecordingContext(gridLog, { width: 1280, height: 800 })
  drawViewportCoordinateGrid(gridCtx, planViewportGrid(1280, 800))
  const gridTexts = gridLog.filter(entry => entry[0] === 'fillText').map(entry => entry[1])
  assert.ok(gridTexts.includes('100'))
  assert.ok(gridTexts.includes('50'))
  assert.ok(gridTexts.includes('150'))
  assert.ok(gridTexts.includes('1000'))
  assert.ok(gridTexts.includes('1200'))
  assert.equal(gridTexts.some(text => text.includes(',')), false)

  const loupeLog = []
  const loupePlan = planRegionLoupe({
    sourceWidth: 100,
    sourceHeight: 80,
    regionCss: { x: 100, y: 50, width: 100, height: 80 },
    space: 'image',
    cssPerImagePx: 1,
    viewId: 7,
  })
  const loupeCtx = makeRecordingContext(loupeLog, { width: loupePlan.canvasWidth, height: loupePlan.canvasHeight })
  drawRegionCoordinateLoupe(loupeCtx, { width: 100, height: 80 }, loupePlan)
  const drawImageCall = loupeLog.find(entry => entry[0] === 'drawImage')
  assert.deepEqual(drawImageCall, ['drawImage', 100, 80, loupePlan.gutterLeft, loupePlan.gutterTop, loupePlan.contentW, loupePlan.contentH])
  const loupeTexts = loupeLog.filter(entry => entry[0] === 'fillText').map(entry => entry[1])
  assert.equal(loupeTexts[0], '#7')
  assert.ok(loupeTexts.includes('100'))
  assert.ok(loupeTexts.includes('105'))
  assert.ok(loupeTexts.includes('55'))
  assert.ok(loupeTexts.includes('150'))

  const boundaryLog = []
  const boundaryPlan = planRegionLoupe({
    sourceWidth: 470,
    sourceHeight: 150,
    regionCss: { x: 150, y: 115, width: 470, height: 150 },
    space: 'css',
  })
  const boundaryCtx = makeRecordingContext(boundaryLog, { width: boundaryPlan.canvasWidth, height: boundaryPlan.canvasHeight })
  drawRegionCoordinateLoupe(boundaryCtx, { width: 470, height: 150 }, boundaryPlan)
  const boundaryTexts = boundaryLog.filter(entry => entry[0] === 'fillText').map(entry => entry[1])
  assert.ok(boundaryTexts.includes('150'), 'left-edge boundary tick 150 must not be dropped')
  assert.ok(boundaryTexts.includes('175'))
  assert.ok(boundaryTexts.includes('225'))
})

test('executor attaches clean displayImage on unlabelled viewports and renders zoomed region loupes unless to_clipboard is set', async t => {
  const prev = {
    chrome: globalThis.chrome,
    createImageBitmap: globalThis.createImageBitmap,
    OffscreenCanvas: globalThis.OffscreenCanvas,
  }
  const tab = { id: nextTabId++, windowId: 1, index: 0, active: true, title: 'Coord Board', url: 'https://example.test/board', status: 'complete' }
  let bitmapSize = { width: 800, height: 600 }
  const canvasesCreated = []
  const regionCaptureParams = []
  const stored = new Map()
  const metrics = () => ({
    title: tab.title,
    url: tab.url,
    timeOrigin: 1_234_567,
    readyState: 'complete',
    viewport: { width: 800, height: 600, dpr: 1 },
    scroll: { x: 0, y: 0, maxX: 0, maxY: 0, container: 'document', pageHeight: 600, pageWidth: 800, atTop: true, atBottom: true },
    fingerprint: { url: tab.url, title: tab.title, scrollX: 0, scrollY: 0, textLen: 0, active: '', layout: [] },
    labels: [],
    knownLabels: [],
    surfaces: [{ kind: 'canvas', x: 0, y: 0, w: 800, h: 600 }],
  })
  // The executor encodes its own crop through the canvas; its blob carries the
  // cropped pixel size so the following decode reports it.
  globalThis.createImageBitmap = async blob => {
    const encoded = /^(?:clean|annotated):(\d+)x(\d+)$/u.exec(blob && typeof blob.text === 'function' ? await blob.text() : '')
    return encoded
      ? { width: Number(encoded[1]), height: Number(encoded[2]), close: () => {} }
      : { ...bitmapSize, close: () => {} }
  }
  globalThis.OffscreenCanvas = class {
    constructor(width, height) {
      this.width = width
      this.height = height
      this.drawLog = []
      canvasesCreated.push(this)
    }
    getContext() { return makeRecordingContext(this.drawLog, { width: this.width, height: this.height }) }
    async convertToBlob({ type }) {
      const tag = this.drawLog.some(entry => entry[0] === 'fillText') ? `annotated:${this.width}x${this.height}` : `clean:${this.width}x${this.height}`
      return new Blob([tag], { type })
    }
  }
  globalThis.chrome = {
    windows: { getCurrent: async () => ({ id: 1, focused: true, state: 'normal' }), get: async id => ({ id, focused: true, state: 'normal' }), update: async () => {} },
    tabs: {
      query: async () => [{ ...tab }],
      get: async () => ({ ...tab }),
      captureVisibleTab: async () => {
        bitmapSize = { width: 800, height: 600 }
        return 'data:image/jpeg;base64,Y2xlYW4tdmlld3BvcnQ='
      },
      onUpdated: chromeEvent(),
      onRemoved: chromeEvent(),
    },
    webNavigation: { getAllFrames: async () => [{ frameId: 0 }] },
    scripting: {
      executeScript: async request => {
        const name = request.func?.name
        if (name === 'labelPage' || name === 'pageMetrics') return [{ result: metrics() }]
        if (name === 'waitInPage') return [{ result: {} }]
        if (name === 'captureGeometryPage') return [{ result: { width: 800, height: 600, dpr: 1, visualScale: 1, visualOffsetX: 0, visualOffsetY: 0, scrollX: 0, scrollY: 0 } }]
        throw new Error(`unexpected script ${name}`)
      },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      onEvent: chromeEvent(),
      onDetach: chromeEvent(),
      sendCommand: async (_target, method, params) => {
        if (method === 'Page.captureScreenshot') {
          regionCaptureParams.push(params)
          bitmapSize = { width: 800, height: 600 }
          return { data: Buffer.from('raw-png-viewport').toString('base64') }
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
    globalThis.chrome = prev.chrome
    globalThis.createImageBitmap = prev.createImageBitmap
    globalThis.OffscreenCanvas = prev.OffscreenCanvas
  })

  const viewportShot = await execute('snapshot', {}, {})
  assert.equal(viewportShot.image.width, 800)
  assert.equal(viewportShot.image.height, 600)
  assert.deepEqual(viewportShot.coordGrid, { kind: 'viewport', space: 'image', majorStep: 100, minorStep: 50 })
  const cleanViewport = cleanImageFor(viewportShot.image)
  assert.equal(cleanViewport?.data, 'Y2xlYW4tdmlld3BvcnQ=')
  assert.equal(cleanViewport?.width, 800)

  const regionShot = await execute('snapshot', {
    scope: 'region',
    region: { x: 100, y: 50, width: 100, height: 80 },
    view_id: viewportShot.viewId,
  }, {})
  assert.equal(regionShot.capture.coordGrid.kind, 'region')
  assert.equal(regionShot.capture.coordGrid.space, 'image')
  assert.equal(regionShot.capture.coordGrid.viewId, viewportShot.viewId)
  assert.equal(regionShot.capture.coordGrid.zoom, 5)
  assert.equal(regionShot.image.width, 584)
  assert.equal(regionShot.image.height, 448)
  const cleanRegion = cleanImageFor(regionShot.image)
  assert.equal(cleanRegion?.width, 100)
  assert.equal(cleanRegion?.height, 80)
  assert.equal(Buffer.from(cleanRegion.data, 'base64').toString(), 'clean:100x80')

  const clipShot = await execute('snapshot', {
    scope: 'region',
    region: { x: 100, y: 50, width: 100, height: 80 },
    view_id: viewportShot.viewId,
    to_clipboard: true,
  }, {})
  assert.equal(clipShot.capture.coordGrid, undefined)
  assert.equal(clipShot.image.width, 100)
  assert.equal(clipShot.image.height, 80)
  const clipRead = await execute('clipboard', { action: 'read' }, {})
  assert.equal(Buffer.from(clipRead.image.data, 'base64').toString(), 'clean:100x80', 'the clipboard holds the cropped region, not the whole viewport capture')
  assert.equal(regionCaptureParams.length, 2)
  assert.ok(regionCaptureParams.every(params => params.clip === undefined && params.captureBeyondViewport === false))
  assert.ok(canvasesCreated.length >= 2)
})

test('computePixelDiff catches small 12x12 toggles in tight window without false-positiving on static jitter', () => {
  const makeBuffer = (count, changedPixels, deltaPerChannel) => {
    const buf = new Uint8ClampedArray(count * 4)
    for (let i = 0; i < changedPixels && i < count; i += 1) {
      buf[i * 4] = deltaPerChannel
      buf[i * 4 + 1] = deltaPerChannel
      buf[i * 4 + 2] = deltaPerChannel
    }
    return buf
  }
  // 12x12 toggle (~0.25% of 240x240) at 64x64: ~10 of 4096 pixels => 0.2% (< 0.4%)
  const wideBefore = new Uint8ClampedArray(64 * 64 * 4)
  const wideAfter = makeBuffer(64 * 64, 10, 60)
  const wide = computePixelDiff(wideBefore, wideAfter, { pixelThreshold: 18, percentThreshold: 0.4 })
  assert.equal(wide.changed, false)

  // Same 12x12 toggle inside 56x56 (~4.6%) at 32x32: ~47 of 1024 pixels => 4.6% (>= 1.5%)
  const localBefore = new Uint8ClampedArray(32 * 32 * 4)
  const localAfter = makeBuffer(32 * 32, 47, 60)
  const local = computePixelDiff(localBefore, localAfter, { pixelThreshold: 24, percentThreshold: 1.5 })
  assert.equal(local.changed, true)
  assert.ok(local.percent >= 4.0)

  // Static frame with minor compression jitter (delta = 21 <= 24) stays unchanged.
  const jitterAfter = makeBuffer(32 * 32, 32 * 32, 7)
  const jitter = computePixelDiff(localBefore, jitterAfter, { pixelThreshold: 24, percentThreshold: 1.5 })
  assert.equal(jitter.changed, false)
  assert.equal(jitter.percent, 0)
})

test('drawAimMarkers paints hollow click reticles without occluding ±5px centers', () => {
  const clickLog = []
  const clickCtx = makeRecordingContext(clickLog, { width: 1200, height: 800 })
  drawAimMarkers(clickCtx, [{ kind: 'click', cssX: 250, cssY: 160 }], 1.5, 1200, 800)
  const ix = Math.round(250 * 1.5)
  const iy = Math.round(160 * 1.5)
  const fillRects = clickLog.filter(e => e[0] === 'fillRect').map(([, x, y, w, h, color]) => ({ x, y, w, h, color }))
  assert.ok(fillRects.some(r => r.color === '#ff2e93'))
  for (const r of fillRects) {
    const overlapsCenter = r.x <= ix + 5 && r.x + r.w > ix - 5 && r.y <= iy + 5 && r.y + r.h > iy - 5
    assert.equal(overlapsCenter, false, `click reticle rect ${JSON.stringify(r)} must keep ±5px center open`)
  }
})

test('executor click_at paints aimMarker only on missed NO VISIBLE CHANGE clicks while keeping displayImage clean', async t => {
  const prev = {
    chrome: globalThis.chrome,
    createImageBitmap: globalThis.createImageBitmap,
    OffscreenCanvas: globalThis.OffscreenCanvas,
  }
  const tab = { id: nextTabId++, windowId: 1, index: 0, active: true, title: 'Board', url: 'https://example.test/icons', status: 'complete' }
  let mode = 'before'
  const metrics = () => ({
    title: tab.title,
    url: tab.url,
    timeOrigin: 2_345_678,
    readyState: 'complete',
    viewport: { width: 800, height: 600, dpr: 1 },
    scroll: { x: 0, y: 0, maxX: 0, maxY: 0, container: 'document', pageHeight: 600, pageWidth: 800, atTop: true, atBottom: true },
    fingerprint: { url: tab.url, title: tab.title, scrollX: 0, scrollY: 0, textLen: 0, active: '', layout: [] },
    labels: [],
    knownLabels: [],
    surfaces: [{ kind: 'canvas', x: 0, y: 0, w: 800, h: 600 }],
  })
  globalThis.createImageBitmap = async blob => {
    const txt = await blob.text()
    return { width: 800, height: 600, toggled: txt.includes('toggled'), close: () => {} }
  }
  globalThis.OffscreenCanvas = class {
    constructor(width, height) {
      this.width = width
      this.height = height
      this.drawLog = []
      this.sourceState = { toggled: false, sw: width, sh: height }
    }
    getContext() {
      const self = this
      return {
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        imageSmoothingEnabled: true,
        imageSmoothingQuality: 'low',
        save() { self.drawLog.push(['save']) },
        restore() { self.drawLog.push(['restore']) },
        scale() {},
        drawImage(bitmap, _sx, _sy, sw, sh) {
          self.sourceState.toggled = Boolean(bitmap.toggled)
          self.sourceState.sw = sw || bitmap.width
          self.sourceState.sh = sh || bitmap.height
          self.drawLog.push(['drawImage'])
        },
        fillRect(...args) { self.drawLog.push(['fillRect', ...args, this.fillStyle]) },
        strokeRect(...args) { self.drawLog.push(['strokeRect', ...args, this.strokeStyle]) },
        fillText(text, x, y) { self.drawLog.push(['fillText', String(text), x, y, this.fillStyle]) },
        measureText: text => ({ width: String(text).length * 6 }),
        getImageData: () => {
          const total = self.width * self.height
          const buf = new Uint8ClampedArray(total * 4)
          if (self.sourceState.toggled) {
            // Simulate a small 12x12 CSS icon change inside the sampled rect:
            // ~10 pixels at 240x240 (0.24% < 0.4%) vs ~47 pixels at 56x56 (4.6% >= 1.5%).
            const area = Math.max(1, self.sourceState.sw * self.sourceState.sh)
            const changed = Math.round((144 / area) * total)
            for (let i = 0; i < changed && i < total; i += 1) {
              buf[i * 4] = 80
              buf[i * 4 + 1] = 80
              buf[i * 4 + 2] = 80
            }
          }
          return { data: buf }
        },
      }
    }
    async convertToBlob({ type }) {
      const hasAim = this.drawLog.some(e => e[0] === 'fillRect' && e[5] === '#ff2e93')
      const base = selfOrTag(this.sourceState.toggled, hasAim, this.width, this.height)
      return new Blob([base], { type })
    }
  }
  function selfOrTag(toggled, hasAim, w, h) {
    return `${toggled ? 'toggled' : 'base'}:${hasAim ? 'aim' : 'clean'}:${w}x${h}`
  }
  globalThis.chrome = {
    windows: { getCurrent: async () => ({ id: 1, focused: true, state: 'normal' }), get: async id => ({ id, focused: true, state: 'normal' }), update: async () => {} },
    tabs: {
      query: async () => [{ ...tab }],
      get: async () => ({ ...tab }),
      captureVisibleTab: async () => `data:image/jpeg;base64,${Buffer.from(mode === 'toggled' || mode === 'static-after' ? 'toggled:raw' : 'base:raw').toString('base64')}`,
      onUpdated: chromeEvent(),
      onRemoved: chromeEvent(),
    },
    webNavigation: { getAllFrames: async () => [{ frameId: 0 }] },
    scripting: {
      executeScript: async request => {
        const name = request.func?.name
        if (name === 'labelPage' || name === 'pageMetrics') return [{ result: metrics() }]
        if (name === 'waitInPage' || name === 'waitForPaint') return [{ result: {} }]
        if (name === 'clickEvidencePage') return [{ result: request.args[0] === 'focus' ? { tag: 'body', editable: false, surface: false } : [{ tag: 'canvas', editable: false, surface: true }] }]
        throw new Error(`unexpected script ${name}`)
      },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      onEvent: chromeEvent(),
      onDetach: chromeEvent(),
      sendCommand: async (_target, method) => {
        if (method === 'Input.dispatchMouseEvent' && mode === 'arm-toggle') mode = 'toggled'
        return {}
      },
    },
  }
  t.after(() => {
    globalThis.chrome = prev.chrome
    globalThis.createImageBitmap = prev.createImageBitmap
    globalThis.OffscreenCanvas = prev.OffscreenCanvas
  })

  await execute('snapshot', {}, {})
  mode = 'arm-toggle'
  const toggled = await execute('click_at', { x: 200, y: 200 }, {})
  assert.equal(toggled.changed, true, 'tight local window must detect 12x12 icon change')
  assert.equal(toggled.aimMarker, undefined, 'successful clicks omit aimMarker clutter')
  const cleanAfter = cleanImageFor(toggled.image)
  assert.equal(Buffer.from(cleanAfter.data, 'base64').toString(), 'toggled:raw')
  assert.equal(Buffer.from(toggled.image.data, 'base64').toString().includes('aim'), false)

  // Static no-op click must report changed: false, attach aimMarker, and keep displayImage clean.
  mode = 'static-after'
  const noop = await execute('click_at', { x: 400, y: 400 }, {})
  assert.equal(noop.changed, false)
  assert.deepEqual(noop.aimMarker, { kind: 'click', count: 1 })
  assert.equal(Buffer.from(noop.image.data, 'base64').toString().includes('aim'), true)
  const cleanNoop = cleanImageFor(noop.image)
  assert.equal(Buffer.from(cleanNoop.data, 'base64').toString(), 'toggled:raw')
})
