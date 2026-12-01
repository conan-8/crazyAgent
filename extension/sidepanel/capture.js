import { unknownArgumentMessage } from './arg-errors.js'
export const SCREENSHOT_SCOPES = ['viewport', 'full_page', 'region']
export const SCREENSHOT_MAX_REGIONS = 6
export const FULL_PAGE_MAX_DIMENSION = 16_384
export const FULL_PAGE_MAX_PIXELS = 32_000_000

function captureError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function parseRegionRect(value, label = 'region') {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['x', 'y', 'width', 'height'].includes(key))) {
    throw captureError('BAD_REGION', `${label} must contain only x, y, width, and height`)
  }
  const numbers = ['x', 'y', 'width', 'height'].map(key => Number(value[key]))
  if (numbers.some(number => !Number.isFinite(number)) || numbers[2] <= 0 || numbers[3] <= 0) {
    throw captureError('BAD_REGION', `${label} requires finite x/y and positive width/height`)
  }
  return { x: numbers[0], y: numbers[1], width: numbers[2], height: numbers[3] }
}

export function parseScreenshotArgs(args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw captureError('BAD_SCREENSHOT', 'screenshot arguments must be an object')
  }
  const allowed = new Set(['detail', 'delay_ms', 'scope', 'region', 'regions', 'space', 'view_id', 'to_clipboard'])
  const unknown = unknownArgumentMessage('screenshot', args, allowed)
  if (unknown) throw captureError('BAD_SCREENSHOT', unknown)
  const detail = args.detail === undefined ? 'normal' : args.detail
  if (!['normal', 'high', 'fast'].includes(detail)) {
    throw captureError('BAD_SCREENSHOT', 'detail must be normal, high, or fast')
  }
  const delayMs = args.delay_ms === undefined ? 0 : args.delay_ms
  if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 5_000) {
    throw captureError('BAD_SCREENSHOT', 'delay_ms must be an integer from 0 to 5000')
  }
  const hasRegion = args.region !== undefined
  const hasRegions = args.regions !== undefined
  if (hasRegion && hasRegions) {
    throw captureError('BAD_REGION', 'pass either region or regions, not both')
  }
  const scope = args.scope === undefined
    ? ((hasRegion || hasRegions) ? 'region' : 'viewport')
    : args.scope
  if (!SCREENSHOT_SCOPES.includes(scope)) {
    throw captureError('BAD_SCREENSHOT', 'scope must be viewport, full_page, or region')
  }
  const space = args.space === undefined ? 'image' : args.space
  if (space !== 'image' && space !== 'css') {
    throw captureError('BAD_REGION', 'space must be image or css')
  }
  if (scope !== 'region' && (hasRegion || hasRegions || args.space !== undefined || args.view_id !== undefined)) {
    throw captureError('BAD_REGION', 'region, regions, space, and view_id are valid only with scope:"region"')
  }
  let region
  let regions
  if (scope === 'region') {
    if (hasRegions) {
      if (!Array.isArray(args.regions) || args.regions.length === 0 || args.regions.length > SCREENSHOT_MAX_REGIONS) {
        throw captureError('BAD_REGION', `regions must be an array of 1 to ${SCREENSHOT_MAX_REGIONS} region rectangles`)
      }
      regions = args.regions.map((item, index) => parseRegionRect(item, `regions[${index}]`))
    } else {
      region = parseRegionRect(args.region, 'region')
    }
  }
  let viewId
  if (args.view_id !== undefined) {
    if (!Number.isSafeInteger(args.view_id) || args.view_id <= 0) {
      throw captureError('BAD_VIEW', 'view_id must be a positive integer from a previous viewport screenshot')
    }
    viewId = args.view_id
  }
  if (args.to_clipboard !== undefined && typeof args.to_clipboard !== 'boolean') {
    throw captureError('BAD_SCREENSHOT', 'to_clipboard must be true or false')
  }
  if (args.to_clipboard === true && regions !== undefined) {
    throw captureError('BAD_REGION', 'to_clipboard:true is not supported with multi-region regions[]; use a single region instead')
  }
  return {
    detail,
    delayMs,
    scope,
    region,
    ...(regions !== undefined ? { regions } : {}),
    space,
    viewId,
    toClipboard: args.to_clipboard === true,
  }
}

export function mapScreenshotRegion(region, space, viewport, imageScale = 1) {
  const scale = space === 'image' ? Number(imageScale) : 1
  if (!Number.isFinite(scale) || scale <= 0) throw captureError('NO_VIEW', 'A valid screenshot scale is required for image coordinates')
  const rawLeft = Number(region.x) * scale
  const rawTop = Number(region.y) * scale
  const rawRight = rawLeft + Number(region.width) * scale
  const rawBottom = rawTop + Number(region.height) * scale
  const left = Math.floor(rawLeft)
  const top = Math.floor(rawTop)
  const right = Math.ceil(rawRight)
  const bottom = Math.ceil(rawBottom)
  const viewportWidth = Math.max(0, Math.floor(Number(viewport?.width) || 0))
  const viewportHeight = Math.max(0, Math.floor(Number(viewport?.height) || 0))
  if (left < 0 || top < 0 || right > viewportWidth || bottom > viewportHeight || right <= left || bottom <= top) {
    throw captureError('OFF_SCREEN_REGION', `The region must be fully inside the current ${viewportWidth}x${viewportHeight} CSS-pixel viewport; scroll or take a fresh view and measure it again`)
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/**
 * Plan the pixel crop that cuts a viewport-CSS-px region out of an unclipped
 * viewport capture. The bitmap must be the measured viewport at its device
 * scale (`viewport.dpr`; the bitmap's own width ratio only when no dpr is
 * known): each side may differ from viewport × scale by at most one CSS pixel,
 * the rounding of whole-pixel innerWidth/innerHeight at a fractional scale.
 * Anything else — a shorter or narrower surface, or a uniform but different
 * scale — is refused rather than cropped into a plausible-looking but misplaced
 * rectangle, so a region edge never drifts by a resize the crop cannot see.
 * @param {{width: number, height: number}} bitmap decoded capture size in device pixels
 * @param {{width: number, height: number, dpr?: number}} viewport layout viewport in CSS pixels
 * @param {{x: number, y: number, width: number, height: number}} region viewport CSS pixels
 */
export function planViewportCrop(bitmap, viewport, region) {
  const bitmapWidth = Number(bitmap?.width)
  const bitmapHeight = Number(bitmap?.height)
  const viewportWidth = Number(viewport?.width)
  const viewportHeight = Number(viewport?.height)
  if (![bitmapWidth, bitmapHeight, viewportWidth, viewportHeight].every(value => Number.isFinite(value) && value > 0)) {
    throw captureError('CAPTURE_VIEWPORT_MISMATCH', 'The viewport capture or the page viewport has no size; no region was cropped')
  }
  const dpr = Number(viewport?.dpr)
  const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : bitmapWidth / viewportWidth
  const tolerance = Math.max(1, scale) + 1e-6
  if (Math.abs(bitmapWidth - viewportWidth * scale) > tolerance || Math.abs(bitmapHeight - viewportHeight * scale) > tolerance) {
    throw captureError('CAPTURE_VIEWPORT_MISMATCH', `The ${bitmapWidth}x${bitmapHeight} capture is not the ${viewportWidth}x${viewportHeight} CSS-pixel viewport at device scale ${Number(scale.toFixed(3))}; no region was cropped. Take a fresh view and try again.`)
  }
  const left = Math.max(0, Math.round(Number(region?.x) * scale))
  const top = Math.max(0, Math.round(Number(region?.y) * scale))
  const right = Math.min(bitmapWidth, Math.round((Number(region?.x) + Number(region?.width)) * scale))
  const bottom = Math.min(bitmapHeight, Math.round((Number(region?.y) + Number(region?.height)) * scale))
  if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) {
    throw captureError('CAPTURE_VIEWPORT_MISMATCH', 'The requested region lies outside the viewport capture; no region was cropped')
  }
  return { sx: left, sy: top, sw: right - left, sh: bottom - top, scale }
}

/**
 * Compare the viewport geometry a region was resolved against with a fresh
 * measurement taken in the capture's debugger session. Region coordinates are
 * viewport CSS pixels of the measured layout; a resize (for example a debugger
 * infobar appearing), a device-scale or zoom change, a pinch zoom, or a
 * document scroll in between means the capture no longer shows that layout.
 * Pure; returns a short description of the first difference, or '' when none.
 * @param {{width: number, height: number, dpr?: number, scrollX?: number, scrollY?: number}} expected
 * @param {{width: number, height: number, dpr: number, visualScale?: number, visualOffsetX?: number, visualOffsetY?: number, scrollX?: number, scrollY?: number}|undefined} measured
 */
export function captureGeometryDrift(expected, measured) {
  const size = geometry => `${geometry.width}x${geometry.height} CSS px at device scale ${Number((Number(geometry.dpr) || 1).toFixed(3))}`
  if (!measured || ![measured.width, measured.height, measured.dpr].every(value => Number.isFinite(Number(value)) && Number(value) > 0)) {
    return 'the viewport could not be measured'
  }
  if (Number(measured.width) !== Number(expected?.width)
    || Number(measured.height) !== Number(expected?.height)
    || Math.abs(Number(measured.dpr) - (Number(expected?.dpr) || 1)) > 0.001) {
    return `the viewport changed from ${size(expected ?? {})} to ${size(measured)}`
  }
  const visualScale = Number(measured.visualScale ?? 1)
  if (!Number.isFinite(visualScale) || Math.abs(visualScale - 1) > 0.001
    || Math.abs(Number(measured.visualOffsetX ?? 0)) > 0.5 || Math.abs(Number(measured.visualOffsetY ?? 0)) > 0.5) {
    return `the page is pinch-zoomed (visual viewport scale ${Number.isFinite(visualScale) ? Number(visualScale.toFixed(3)) : 'unknown'})`
  }
  if (expected?.scrollX !== undefined || expected?.scrollY !== undefined) {
    const fromX = Number(expected.scrollX ?? 0)
    const fromY = Number(expected.scrollY ?? 0)
    const toX = Number(measured.scrollX)
    const toY = Number(measured.scrollY)
    if (!Number.isFinite(toX) || !Number.isFinite(toY) || Math.abs(toX - fromX) > 1 || Math.abs(toY - fromY) > 1) {
      return `the page scrolled from ${Math.round(fromX)},${Math.round(fromY)} to ${Number.isFinite(toX) ? Math.round(toX) : '?'},${Number.isFinite(toY) ? Math.round(toY) : '?'}`
    }
  }
  return ''
}

export function checkedFullPageSize(width, height) {
  const cssWidth = Math.ceil(Number(width) || 0)
  const cssHeight = Math.ceil(Number(height) || 0)
  if (cssWidth <= 0 || cssHeight <= 0) throw captureError('CAPTURE_EMPTY', 'Chrome reported an empty page size')
  if (cssWidth > FULL_PAGE_MAX_DIMENSION || cssHeight > FULL_PAGE_MAX_DIMENSION
    || cssWidth * cssHeight > FULL_PAGE_MAX_PIXELS) {
    throw captureError(
      'CAPTURE_TOO_LARGE',
      `The full page is ${cssWidth}x${cssHeight} CSS px; captures are limited to ${FULL_PAGE_MAX_DIMENSION}px per side and ${FULL_PAGE_MAX_PIXELS} total pixels. Capture a smaller region instead.`,
    )
  }
  return { width: cssWidth, height: cssHeight }
}
