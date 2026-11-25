/**
 * Model-only coordinate overlays for unlabelled/canvas viewports and zoomed
 * `scope:"region"` inspection loupes. Never drawn onto `displayImage` or
 * clipboard captures.
 *
 * Canvas helpers deliberately use only `{save, restore, drawImage, fillRect,
 * strokeRect, fillText, measureText}` so lightweight OffscreenCanvas test
 * doubles stay compatible without adding Path2D/line stubs.
 */

const MAJOR_STEP_CANDIDATES = [5, 10, 20, 50, 100, 200]
const LOUPE_GUTTERS = { left: 42, top: 24, right: 42, bottom: 24 }

/**
 * Decide whether a viewport screenshot should receive the model-only coordinate
 * grid. Ordinary labelled pages stay ungridded unless they contain a dominant
 * canvas/iframe surface or immediately follow a coordinate action.
 * @param {{
 *   labels?: Array<unknown>,
 *   surfaces?: Array<{kind?: string, w?: number, h?: number}>,
 *   viewport?: {width?: number, height?: number},
 *   afterCoordAction?: boolean,
 *   isCanvasEditor?: boolean,
 * }} [options]
 */
export function shouldDrawViewportGrid({
  labels = [],
  surfaces = [],
  viewport = {},
  afterCoordAction = false,
  isCanvasEditor = false,
} = {}) {
  if (afterCoordAction === true) return true
  if (isCanvasEditor === true) return false
  if (!Array.isArray(labels) || labels.length === 0) return true
  const vpArea = Math.max(1, (Number(viewport?.width) || 0) * (Number(viewport?.height) || 0))
  for (const surface of Array.isArray(surfaces) ? surfaces : []) {
    const w = Math.max(0, Number(surface?.w) || 0)
    const h = Math.max(0, Number(surface?.h) || 0)
    if (w < 260 || h < 160) continue
    if (surface?.kind === 'canvas' && (w * h) / vpArea >= 0.18) return true
    if (surface?.kind === 'iframe' && labels.length <= 8 && (w * h) / vpArea >= 0.25) return true
  }
  return false
}

function multiplesBelow(step, limit, oddOnly = false) {
  const out = []
  for (let i = 1; i * step < limit; i += 1) {
    if (oddOnly && i % 2 === 0) continue
    out.push(i * step)
  }
  return out
}

/**
 * Plan major/minor gridlines in the viewport image's own pixel coordinate
 * space `[0..width, 0..height]`. No interior stamps are planned so zero pixels
 * inside the page content are occluded.
 * @param {number} width
 * @param {number} height
 */
export function planViewportGrid(width, height) {
  const w = Math.max(1, Math.round(Number(width) || 0))
  const h = Math.max(1, Math.round(Number(height) || 0))
  const majorStep = Math.max(w, h) > 700 ? 100 : 50
  const minorStep = majorStep / 2
  const majorX = multiplesBelow(majorStep, w)
  const minorX = multiplesBelow(minorStep, w, true)
  const majorY = multiplesBelow(majorStep, h)
  const minorY = multiplesBelow(minorStep, h, true)
  return { width: w, height: h, majorStep, minorStep, majorX, minorX, majorY, minorY }
}

/**
 * Paint a 4-edge viewport coordinate grid onto the model's copy of a
 * screenshot without drawing any interior text stamps.
 * @param {CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D} ctx
 * @param {ReturnType<typeof planViewportGrid>} plan
 */
export function drawViewportCoordinateGrid(ctx, plan) {
  ctx.save()
  ctx.fillStyle = 'rgba(56, 189, 248, 0.16)'
  for (const x of plan.minorX) ctx.fillRect(x, 0, 1, plan.height)
  for (const y of plan.minorY) ctx.fillRect(0, y, plan.width, 1)

  ctx.fillStyle = 'rgba(56, 189, 248, 0.34)'
  for (const x of plan.majorX) ctx.fillRect(x, 0, 1, plan.height)
  for (const y of plan.majorY) ctx.fillRect(0, y, plan.width, 1)

  ctx.fillStyle = 'rgba(56, 189, 248, 0.85)'
  for (const x of plan.majorX) {
    ctx.fillRect(x, 0, 1, 5)
    ctx.fillRect(x, plan.height - 5, 1, 5)
  }
  for (const y of plan.majorY) {
    ctx.fillRect(0, y, 5, 1)
    ctx.fillRect(plan.width - 5, y, 5, 1)
  }

  ctx.fillStyle = 'rgba(56, 189, 248, 0.55)'
  for (const x of plan.minorX) {
    ctx.fillRect(x, 0, 1, 3)
    ctx.fillRect(x, plan.height - 3, 1, 3)
  }
  for (const y of plan.minorY) {
    ctx.fillRect(0, y, 3, 1)
    ctx.fillRect(plan.width - 3, y, 3, 1)
  }

  const drawXEdgePill = (x, text, ph, padX, topBorder, bordered) => {
    const pw = Math.ceil((ctx.measureText(text).width || text.length * 6) + padX)
    const px = Math.round(x - pw / 2)
    for (const py of [1, plan.height - ph - 1]) {
      ctx.fillStyle = bordered ? 'rgba(15, 23, 42, 0.84)' : 'rgba(15, 23, 42, 0.72)'
      ctx.fillRect(px, py, pw, ph)
      if (bordered) {
        ctx.strokeStyle = topBorder
        ctx.strokeRect(px + 0.5, py + 0.5, pw - 1, ph - 1)
      }
      ctx.fillStyle = bordered ? '#f8fafc' : '#93c5fd'
      ctx.fillText(text, x, py + ph / 2 + 0.5)
    }
  }
  const drawYEdgePill = (y, text, ph, padX, topBorder, bordered) => {
    const pw = Math.ceil((ctx.measureText(text).width || text.length * 6) + padX)
    const py = Math.round(y - ph / 2)
    for (const px of [1, plan.width - pw - 1]) {
      ctx.fillStyle = bordered ? 'rgba(15, 23, 42, 0.84)' : 'rgba(15, 23, 42, 0.72)'
      ctx.fillRect(px, py, pw, ph)
      if (bordered) {
        ctx.strokeStyle = topBorder
        ctx.strokeRect(px + 0.5, py + 0.5, pw - 1, ph - 1)
      }
      ctx.fillStyle = bordered ? '#f8fafc' : '#93c5fd'
      ctx.fillText(text, px + pw / 2, y + 0.5)
    }
  }

  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.lineWidth = 1

  if (plan.minorStep >= 50) {
    ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace'
    for (const x of plan.minorX) {
      if (x >= 32 && x <= plan.width - 32) drawXEdgePill(x, String(x), 11, 4, '', false)
    }
    for (const y of plan.minorY) {
      if (y >= 20 && y <= plan.height - 20) drawYEdgePill(y, String(y), 11, 4, '', false)
    }
  }

  ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace'
  for (const x of plan.majorX) {
    if (x >= 28 && x <= plan.width - 28) drawXEdgePill(x, String(x), 13, 6, 'rgba(56, 189, 248, 0.85)', true)
  }
  for (const y of plan.majorY) {
    if (y >= 18 && y <= plan.height - 18) drawYEdgePill(y, String(y), 13, 6, 'rgba(56, 189, 248, 0.85)', true)
  }
  ctx.restore()
}

/**
 * Plan an upscaled 4-gutter coordinate loupe for `scope:"region"` captures.
 * Ruler values stay in the caller's requested coordinate space (`view #N` image
 * px or viewport CSS px) using exact affine mapping from `regionCss`.
 * @param {{
 *   sourceWidth: number,
 *   sourceHeight: number,
 *   regionCss: {x: number, y: number, width: number, height: number},
 *   space?: 'image' | 'css',
 *   cssPerImagePx?: number,
 *   viewId?: number,
 *   maxCanvasDim?: number,
 *   targetMinLongEdge?: number,
 *   maxZoom?: number,
 * }} options
 */
export function planRegionLoupe({
  sourceWidth,
  sourceHeight,
  regionCss,
  space = 'image',
  cssPerImagePx = 1,
  viewId,
  maxCanvasDim = 920,
  targetMinLongEdge = 480,
  maxZoom = 6,
}) {
  const { left: gutterLeft, top: gutterTop, right: gutterRight, bottom: gutterBottom } = LOUPE_GUTTERS
  const srcW = Math.max(1, Math.round(Number(sourceWidth) || 1))
  const srcH = Math.max(1, Math.round(Number(sourceHeight) || 1))
  const maxContentW = Math.max(120, maxCanvasDim - gutterLeft - gutterRight)
  const maxContentH = Math.max(120, maxCanvasDim - gutterTop - gutterBottom)

  const longSrc = Math.max(srcW, srcH)
  const fitScale = Math.min(maxContentW / srcW, maxContentH / srcH)
  let zoom = 1
  if (fitScale < 1) {
    zoom = fitScale
  } else if (longSrc < targetMinLongEdge) {
    const raw = Math.min(maxZoom, fitScale, targetMinLongEdge / longSrc)
    const intFit = Math.floor(Math.min(maxZoom, fitScale))
    zoom = intFit >= 2 ? Math.min(intFit, Math.max(2, Math.ceil(targetMinLongEdge / longSrc))) : raw
  }

  const contentW = Math.max(1, Math.round(srcW * zoom))
  const contentH = Math.max(1, Math.round(srcH * zoom))
  const canvasWidth = gutterLeft + contentW + gutterRight
  const canvasHeight = gutterTop + contentH + gutterBottom

  const coordScale = space === 'image' && Number.isFinite(Number(cssPerImagePx)) && Number(cssPerImagePx) > 0
    ? Number(cssPerImagePx)
    : 1
  const rx = Number(regionCss?.x) || 0
  const ry = Number(regionCss?.y) || 0
  const rw = Math.max(1, Number(regionCss?.width) || 1)
  const rh = Math.max(1, Number(regionCss?.height) || 1)

  const minX = rx / coordScale
  const maxX = (rx + rw) / coordScale
  const spanX = Math.max(1e-6, maxX - minX)
  const minY = ry / coordScale
  const maxY = (ry + rh) / coordScale
  const spanY = Math.max(1e-6, maxY - minY)

  const majorStep = MAJOR_STEP_CANDIDATES.find(step =>
    (step / spanX) * contentW >= 38
    && (step / spanY) * contentH >= 24
    && Math.max(spanX, spanY) / step <= 16) ?? 200
  const rawMinor = majorStep === 5 ? null : majorStep / 2
  const minorStep = rawMinor !== null && (rawMinor / spanX) * contentW >= 16 && (rawMinor / spanY) * contentH >= 14
    ? rawMinor
    : null

  const toCanvasX = value => gutterLeft + ((value * coordScale - rx) / rw) * contentW
  const toCanvasY = value => gutterTop + ((value * coordScale - ry) / rh) * contentH

  const buildMajor = (min, max, map) => {
    const ticks = []
    for (let value = Math.ceil((min - 1e-6) / majorStep) * majorStep; value <= max + 1e-6; value += majorStep) {
      ticks.push({ value, pos: map(value) })
    }
    return ticks
  }
  const buildMinor = (min, max, map) => {
    if (minorStep === null) return []
    const ticks = []
    for (let k = Math.ceil((min - 1e-6) / minorStep); k * minorStep <= max + 1e-6; k += 1) {
      if (k % 2 === 0) continue
      const value = k * minorStep
      ticks.push({ value, pos: map(value) })
    }
    return ticks
  }

  const validViewId = Number.isFinite(Number(viewId)) ? Number(viewId) : undefined
  const cornerTag = space === 'image' && validViewId !== undefined ? `#${validViewId}` : 'css'
  return {
    space,
    ...(validViewId !== undefined ? { viewId: validViewId } : {}),
    coordScale,
    zoom: Number(zoom.toFixed(2)),
    isIntegerZoom: zoom >= 2 && Number.isInteger(zoom),
    gutterLeft,
    gutterTop,
    gutterRight,
    gutterBottom,
    contentW,
    contentH,
    canvasWidth,
    canvasHeight,
    majorStep,
    minorStep,
    majorXTicks: buildMajor(minX, maxX, toCanvasX),
    minorXTicks: buildMinor(minX, maxX, toCanvasX),
    majorYTicks: buildMajor(minY, maxY, toCanvasY),
    minorYTicks: buildMinor(minY, maxY, toCanvasY),
    cornerTag,
  }
}

/**
 * Render an upscaled region capture surrounded by 4-edge coordinate rulers
 * (major labels on top/left, staggered minor or repeated major labels on
 * bottom/right) and an interior grid.
 * @param {CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D} ctx
 * @param {ImageBitmap | CanvasImageSource} bitmap
 * @param {ReturnType<typeof planRegionLoupe>} plan
 */
export function drawRegionCoordinateLoupe(ctx, bitmap, plan) {
  ctx.save()
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, plan.canvasWidth, plan.canvasHeight)

  ctx.imageSmoothingEnabled = !plan.isIntegerZoom
  if (!plan.isIntegerZoom) ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bitmap, plan.gutterLeft, plan.gutterTop, plan.contentW, plan.contentH)

  ctx.fillStyle = 'rgba(56, 189, 248, 0.20)'
  for (const tick of plan.minorXTicks) {
    const x = Math.round(tick.pos)
    if (x > plan.gutterLeft && x < plan.gutterLeft + plan.contentW) {
      ctx.fillRect(x, plan.gutterTop, 1, plan.contentH)
    }
  }
  for (const tick of plan.minorYTicks) {
    const y = Math.round(tick.pos)
    if (y > plan.gutterTop && y < plan.gutterTop + plan.contentH) {
      ctx.fillRect(plan.gutterLeft, y, plan.contentW, 1)
    }
  }

  ctx.fillStyle = 'rgba(56, 189, 248, 0.38)'
  for (const tick of plan.majorXTicks) {
    const x = Math.round(tick.pos)
    if (x >= plan.gutterLeft && x <= plan.gutterLeft + plan.contentW) {
      ctx.fillRect(x, plan.gutterTop, 1, plan.contentH)
    }
  }
  for (const tick of plan.majorYTicks) {
    const y = Math.round(tick.pos)
    if (y >= plan.gutterTop && y <= plan.gutterTop + plan.contentH) {
      ctx.fillRect(plan.gutterLeft, y, plan.contentW, 1)
    }
  }

  ctx.strokeStyle = '#38bdf8'
  ctx.lineWidth = 1
  ctx.strokeRect(plan.gutterLeft - 0.5, plan.gutterTop - 0.5, plan.contentW + 1, plan.contentH + 1)

  ctx.fillStyle = '#1e293b'
  ctx.fillRect(0, 0, plan.gutterLeft - 1, plan.gutterTop - 1)
  ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#38bdf8'
  ctx.fillText(plan.cornerTag, (plan.gutterLeft - 1) / 2, (plan.gutterTop - 1) / 2 + 0.5)

  // Ruler tick marks along all 4 edges.
  const rightEdge = plan.gutterLeft + plan.contentW
  const bottomEdge = plan.gutterTop + plan.contentH
  for (const tick of plan.minorXTicks) {
    const x = Math.round(tick.pos)
    ctx.fillStyle = 'rgba(148, 163, 184, 0.75)'
    ctx.fillRect(x, plan.gutterTop - 4, 1, 4)
    ctx.fillStyle = '#7dd3fc'
    ctx.fillRect(x, bottomEdge, 1, 5)
  }
  for (const tick of plan.majorXTicks) {
    const x = Math.round(tick.pos)
    ctx.fillStyle = '#38bdf8'
    ctx.fillRect(x, plan.gutterTop - 6, 1, 6)
    ctx.fillRect(x, bottomEdge, 1, 6)
  }
  for (const tick of plan.minorYTicks) {
    const y = Math.round(tick.pos)
    ctx.fillStyle = 'rgba(148, 163, 184, 0.75)'
    ctx.fillRect(plan.gutterLeft - 4, y, 4, 1)
    ctx.fillStyle = '#7dd3fc'
    ctx.fillRect(rightEdge, y, 5, 1)
  }
  for (const tick of plan.majorYTicks) {
    const y = Math.round(tick.pos)
    ctx.fillStyle = '#38bdf8'
    ctx.fillRect(plan.gutterLeft - 6, y, 6, 1)
    ctx.fillRect(rightEdge, y, 6, 1)
  }

  const drawHorizontalLabels = (ticks, labelY, defaultColor, font) => {
    ctx.font = font
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    let lastRight = plan.gutterLeft - 3
    for (const tick of ticks) {
      const x = Math.round(tick.pos)
      const label = String(tick.value)
      const width = ctx.measureText(label).width || label.length * 6
      const drawLeft = Math.max(plan.gutterLeft + 1, Math.min(plan.gutterLeft + plan.contentW - width - 1, x - width / 2))
      if (drawLeft < lastRight + 4) continue
      ctx.fillStyle = tick.color ?? defaultColor
      ctx.fillText(label, drawLeft + width / 2, labelY)
      lastRight = drawLeft + width
    }
  }
  const drawVerticalLabels = (ticks, labelX, align, defaultColor, font) => {
    ctx.font = font
    ctx.textAlign = align
    ctx.textBaseline = 'middle'
    let lastBottom = plan.gutterTop - 2
    for (const tick of ticks) {
      const y = Math.round(tick.pos)
      const drawY = Math.max(plan.gutterTop + 6, Math.min(plan.gutterTop + plan.contentH - 6, y))
      if (drawY - 5 < lastBottom + 2) continue
      ctx.fillStyle = tick.color ?? defaultColor
      ctx.fillText(String(tick.value), labelX, drawY + 0.5)
      lastBottom = drawY + 5
    }
  }

  const topLabelY = Math.round((plan.gutterTop - 6) / 2) + 1
  const bottomLabelY = bottomEdge + 6 + Math.round((plan.gutterBottom - 6) / 2)
  drawHorizontalLabels(plan.majorXTicks, topLabelY, '#f8fafc', '700 10px ui-monospace, SFMono-Regular, Menlo, monospace')
  if (plan.minorXTicks.length > 0) {
    drawHorizontalLabels(plan.minorXTicks, bottomLabelY, '#7dd3fc', '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace')
  } else {
    drawHorizontalLabels(plan.majorXTicks, bottomLabelY, '#f8fafc', '700 10px ui-monospace, SFMono-Regular, Menlo, monospace')
  }

  drawVerticalLabels(plan.majorYTicks, plan.gutterLeft - 7, 'right', '#f8fafc', '700 10px ui-monospace, SFMono-Regular, Menlo, monospace')
  const rightLabelX = rightEdge + 7
  const minorPxY = plan.minorYTicks.length >= 2
    ? Math.abs(plan.minorYTicks[1].pos - plan.minorYTicks[0].pos) / 2
    : (plan.majorYTicks.length >= 2 ? Math.abs(plan.majorYTicks[1].pos - plan.majorYTicks[0].pos) / 2 : 0)
  if (plan.minorYTicks.length > 0 && minorPxY >= 16) {
    const merged = [
      ...plan.majorYTicks.map(t => ({ ...t, color: '#f8fafc' })),
      ...plan.minorYTicks.map(t => ({ ...t, color: '#7dd3fc' })),
    ].sort((a, b) => a.pos - b.pos)
    drawVerticalLabels(merged, rightLabelX, 'left', '#f8fafc', '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace')
  } else if (plan.minorYTicks.length > 0) {
    drawVerticalLabels(plan.minorYTicks, rightLabelX, 'left', '#7dd3fc', '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace')
  } else {
    drawVerticalLabels(plan.majorYTicks, rightLabelX, 'left', '#f8fafc', '700 10px ui-monospace, SFMono-Regular, Menlo, monospace')
  }
  ctx.restore()
}

/**
 * Compute pixel-difference metrics between two equal-sized RGBA buffers.
 * @param {Uint8ClampedArray} left
 * @param {Uint8ClampedArray} right
 * @param {{pixelThreshold?: number, percentThreshold?: number}} [options]
 */
export function computePixelDiff(left, right, { pixelThreshold = 18, percentThreshold = 0.4 } = {}) {
  const total = Math.floor(Math.min(left?.length ?? 0, right?.length ?? 0) / 4)
  if (total <= 0) return { changed: false, percent: 0, mean: 0 }
  let changedPixels = 0
  let sum = 0
  const bytes = total * 4
  for (let i = 0; i < bytes; i += 4) {
    const delta = Math.abs(left[i] - right[i]) + Math.abs(left[i + 1] - right[i + 1]) + Math.abs(left[i + 2] - right[i + 2])
    sum += delta
    if (delta > pixelThreshold) changedPixels += 1
  }
  const percent = Math.round((changedPixels / total) * 1000) / 10
  const mean = Math.round((sum / (total * 3)) / 2.55 * 10) / 10
  return { changed: percent >= percentThreshold, percent, mean }
}

/**
 * Paint hollow missed-click aim reticles onto the model's copy of a post-action
 * viewport screenshot, leaving an open ±5px center so target pixels remain
 * completely unobstructed.
 * @param {CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D} ctx
 * @param {Array<{kind?: 'click', cssX: number, cssY: number}>} markers
 * @param {number} scale image pixels per CSS pixel
 * @param {number} width image pixel width
 * @param {number} height image pixel height
 */
export function drawAimMarkers(ctx, markers, scale, width, height) {
  if (!Array.isArray(markers) || markers.length === 0) return
  ctx.save()

  const drawHollowCrosshair = (ix, iy) => {
    ctx.fillStyle = 'rgba(15, 23, 42, 0.85)'
    ctx.fillRect(ix - 16, iy - 1, 11, 3)
    ctx.fillRect(ix + 6, iy - 1, 11, 3)
    ctx.fillRect(ix - 1, iy - 16, 3, 11)
    ctx.fillRect(ix - 1, iy + 6, 3, 11)

    ctx.fillStyle = '#ff2e93'
    ctx.fillRect(ix - 15, iy, 9, 1)
    ctx.fillRect(ix + 7, iy, 9, 1)
    ctx.fillRect(ix, iy - 15, 1, 9)
    ctx.fillRect(ix, iy + 7, 1, 9)
  }

  for (const marker of markers) {
    if (marker?.kind && marker.kind !== 'click') continue
    const ix = Math.round(Number(marker?.cssX) * scale)
    const iy = Math.round(Number(marker?.cssY) * scale)
    if (!Number.isFinite(ix) || !Number.isFinite(iy) || ix < 0 || iy < 0 || ix > width || iy > height) continue
    drawHollowCrosshair(ix, iy)
  }

  ctx.restore()
}
