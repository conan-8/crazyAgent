import test from 'node:test'
import assert from 'node:assert/strict'
import {
  FULL_PAGE_MAX_DIMENSION,
  FULL_PAGE_MAX_PIXELS,
  checkedFullPageSize,
  mapScreenshotRegion,
  parseScreenshotArgs,
  captureGeometryDrift,
  planViewportCrop,
} from '../../sidepanel/capture.js'

test('screenshot args preserve the viewport default and accept capture options', () => {
  assert.deepEqual(parseScreenshotArgs({}), {
    detail: 'normal', delayMs: 0, scope: 'viewport', region: undefined, space: 'image', viewId: undefined, toClipboard: false,
  })
  assert.deepEqual(parseScreenshotArgs({
    detail: 'high', delay_ms: 250, scope: 'region', region: { x: 10, y: 20, width: 300, height: 200 }, view_id: 4, to_clipboard: true,
  }), {
    detail: 'high', delayMs: 250, scope: 'region', region: { x: 10, y: 20, width: 300, height: 200 }, space: 'image', viewId: 4, toClipboard: true,
  })
  assert.equal(parseScreenshotArgs({ scope: 'full_page' }).scope, 'full_page')
  assert.deepEqual(parseScreenshotArgs({ region: { x: 10, y: 20, width: 30, height: 40 } }), {
    detail: 'normal', delayMs: 0, scope: 'region', region: { x: 10, y: 20, width: 30, height: 40 }, space: 'image', viewId: undefined, toClipboard: false,
  })
})

test('screenshot args reject malformed and mismatched fields before capture', () => {
  const rejected = [
    [{ detail: 'ultra' }, 'BAD_SCREENSHOT'],
    [{ delay_ms: -1 }, 'BAD_SCREENSHOT'],
    [{ delay_ms: 5001 }, 'BAD_SCREENSHOT'],
    [{ scope: 'element' }, 'BAD_SCREENSHOT'],
    [{ scope: 'region' }, 'BAD_REGION'],
    [{ scope: 'region', region: { x: 0, y: 0, width: 0, height: 2 } }, 'BAD_REGION'],
    [{ scope: 'region', region: { x: 0, y: 0, width: 2, height: 2, label: 3 } }, 'BAD_REGION'],
    [{ scope: 'viewport', region: { x: 0, y: 0, width: 2, height: 2 } }, 'BAD_REGION'],
    [{ scope: 'full_page', region: { x: 0, y: 0, width: 2, height: 2 } }, 'BAD_REGION'],
    [{ scope: 'region', region: { x: 0, y: 0, width: 2, height: 2 }, view_id: 0 }, 'BAD_VIEW'],
    [{ to_clipboard: 'yes' }, 'BAD_SCREENSHOT'],
    [{ unexpected: true }, 'BAD_SCREENSHOT'],
  ]
  for (const [args, code] of rejected) {
    assert.throws(() => parseScreenshotArgs(args), error => error.code === code, JSON.stringify(args))
  }
})

test('region mapping uses the selected screenshot scale and preserves the full area', () => {
  assert.deepEqual(
    mapScreenshotRegion({ x: 100.2, y: 50.1, width: 200.3, height: 100.2 }, 'image', { width: 800, height: 600 }, 2),
    { x: 200, y: 100, width: 401, height: 201 },
  )
  assert.deepEqual(
    mapScreenshotRegion({ x: 10, y: 20, width: 30, height: 40 }, 'css', { width: 800, height: 600 }),
    { x: 10, y: 20, width: 30, height: 40 },
  )
  assert.throws(
    () => mapScreenshotRegion({ x: 700, y: 20, width: 101, height: 40 }, 'css', { width: 800, height: 600 }),
    error => error.code === 'OFF_SCREEN_REGION',
  )
  assert.throws(
    () => mapScreenshotRegion({ x: -1, y: 20, width: 10, height: 40 }, 'css', { width: 800, height: 600 }),
    error => error.code === 'OFF_SCREEN_REGION',
  )
})

test('full-page bounds fail closed instead of truncating the page', () => {
  assert.deepEqual(checkedFullPageSize(800.2, 1200.1), { width: 801, height: 1201 })
  assert.throws(() => checkedFullPageSize(0, 100), error => error.code === 'CAPTURE_EMPTY')
  assert.throws(() => checkedFullPageSize(FULL_PAGE_MAX_DIMENSION + 1, 100), error => error.code === 'CAPTURE_TOO_LARGE')
  assert.throws(() => checkedFullPageSize(FULL_PAGE_MAX_PIXELS, 2), error => error.code === 'CAPTURE_TOO_LARGE')
})

test('viewport crop maps a CSS region onto the unclipped bitmap at its device scale', () => {
  const viewport = { width: 800, height: 600 }
  assert.deepEqual(
    planViewportCrop({ width: 800, height: 600 }, viewport, { x: 40, y: 60, width: 200, height: 100 }),
    { sx: 40, sy: 60, sw: 200, sh: 100, scale: 1 },
  )
  assert.deepEqual(
    planViewportCrop({ width: 1600, height: 1200 }, { ...viewport, dpr: 2 }, { x: 40, y: 60, width: 200, height: 100 }),
    { sx: 80, sy: 120, sw: 400, sh: 200, scale: 2 },
  )
  // Fractional scale: edges are rounded, never grown past the bitmap.
  const fractional = planViewportCrop({ width: 1000, height: 750 }, viewport, { x: 701, y: 501, width: 99, height: 99 })
  assert.equal(fractional.sx + fractional.sw, 1000)
  assert.equal(fractional.sy + fractional.sh, 750)
  // Whole-CSS-px innerWidth/innerHeight at a fractional dpr: the bitmap may be
  // off by the rounding of one CSS pixel, and is still accepted.
  assert.equal(planViewportCrop({ width: 1601, height: 901 }, { width: 1281, height: 721, dpr: 1.25 }, { x: 0, y: 0, width: 10, height: 10 }).scale, 1.25)
  assert.equal(planViewportCrop({ width: 1922, height: 1081 }, { width: 1281, height: 721, dpr: 1.5 }, { x: 0, y: 0, width: 10, height: 10 }).scale, 1.5)
})

test('viewport crop fails closed when the bitmap does not match the viewport', () => {
  const viewport = { width: 800, height: 600 }
  const region = { x: 100, y: 50, width: 200, height: 100 }
  const refused = (bitmap, vp = viewport, rect = region) =>
    assert.throws(() => planViewportCrop(bitmap, vp, rect), error => error.code === 'CAPTURE_VIEWPORT_MISMATCH')
  refused({ width: 800, height: 300 })
  refused({ width: 1600, height: 600 })
  refused({ width: 0, height: 600 })
  refused({ width: 800, height: 600 }, { width: 0, height: 600 })
  refused({ width: 800, height: 600 }, viewport, { x: 100, y: 50, width: 0, height: 100 })
  refused({ width: 800, height: 600 }, viewport, { x: 900, y: 50, width: 100, height: 100 })
  // A viewport that shrank by 10 CSS px between measuring and capturing:
  // within the old 2% x/y skew, but the crop at y=700 would land at y=691.
  refused({ width: 1200, height: 790 }, { width: 1200, height: 800, dpr: 1 }, { x: 100, y: 700, width: 200, height: 50 })
  refused({ width: 1200, height: 790 }, { width: 1200, height: 800 }, { x: 100, y: 700, width: 200, height: 50 })
  // A uniform scale that is not the measured device scale (zoom changed).
  refused({ width: 1600, height: 1200 }, { ...viewport, dpr: 1 })
  refused({ width: 880, height: 660 }, { ...viewport, dpr: 1 })
})

test('capture geometry drift names any resize, scale, pinch zoom, or document scroll and ignores none', () => {
  const expected = { width: 1200, height: 800, dpr: 2, scrollX: 0, scrollY: 300 }
  const same = { width: 1200, height: 800, dpr: 2, visualScale: 1, visualOffsetX: 0, visualOffsetY: 0, scrollX: 0, scrollY: 300.4 }
  assert.equal(captureGeometryDrift(expected, same), '')
  assert.equal(captureGeometryDrift({ width: 1200, height: 800, dpr: 2 }, { ...same, scrollY: 900 }), '', 'scroll is compared only when expected has it')
  assert.match(captureGeometryDrift(expected, { ...same, height: 790 }), /changed from 1200x800 CSS px at device scale 2 to 1200x790/u)
  assert.match(captureGeometryDrift(expected, { ...same, width: 1199 }), /changed from 1200x800/u)
  assert.match(captureGeometryDrift(expected, { ...same, dpr: 2.2 }), /device scale 2\.2/u)
  assert.match(captureGeometryDrift(expected, { ...same, visualScale: 1.2 }), /pinch-zoomed/u)
  assert.match(captureGeometryDrift(expected, { ...same, visualOffsetY: 12 }), /pinch-zoomed/u)
  assert.match(captureGeometryDrift(expected, { ...same, scrollY: 310 }), /scrolled from 0,300 to 0,310/u)
  assert.match(captureGeometryDrift(expected, { ...same, scrollY: undefined }), /scrolled/u)
  assert.equal(captureGeometryDrift(expected, undefined), 'the viewport could not be measured')
  assert.equal(captureGeometryDrift(expected, { ...same, width: 0 }), 'the viewport could not be measured')
})

test('S4a screenshot args parse multi-region regions[] and enforce limits and exclusions', () => {
  const parsed = parseScreenshotArgs({
    regions: [
      { x: 10, y: 20, width: 100, height: 80 },
      { x: 200, y: 40, width: 120, height: 60 },
    ],
    space: 'css',
  })
  assert.equal(parsed.scope, 'region')
  assert.equal(parsed.region, undefined)
  assert.deepEqual(parsed.regions, [
    { x: 10, y: 20, width: 100, height: 80 },
    { x: 200, y: 40, width: 120, height: 60 },
  ])
  assert.equal(parsed.space, 'css')

  const rejected = [
    [{ region: { x: 0, y: 0, width: 10, height: 10 }, regions: [{ x: 0, y: 0, width: 10, height: 10 }] }, 'BAD_REGION'],
    [{ regions: [] }, 'BAD_REGION'],
    [{ regions: Array.from({ length: 7 }, () => ({ x: 0, y: 0, width: 10, height: 10 })) }, 'BAD_REGION'],
    [{ regions: [{ x: 0, y: 0, width: 10, height: 10 }], to_clipboard: true }, 'BAD_REGION'],
    [{ scope: 'viewport', regions: [{ x: 0, y: 0, width: 10, height: 10 }] }, 'BAD_REGION'],
    [{ regions: [{ x: 0, y: 0, width: 0, height: 10 }] }, 'BAD_REGION'],
  ]
  for (const [args, code] of rejected) {
    assert.throws(() => parseScreenshotArgs(args), error => error.code === code, JSON.stringify(args))
  }
})
