/**
 * Hard zero-hitbox scenario 1: pure-canvas workspace (PixelDesk) requiring
 * popup dismissal, tab switching, tiny eye toggle, z-ordered canvas dropdown,
 * narrow tool rail selection, and precise crop-handle dragging to Anchor B.
 */
export const name = 'coord-canvas-ui'
export const fixture = 'coord-canvas.html'
export const prompt = 'In this PixelDesk workspace: (1) close the Quick Tips popup using its X icon, (2) open the Layers tab in the right inspector, hide only the Watermark layer using its eye icon, and change Blend mode to Overlay, (3) select the Crop tool on the left rail and drag the bottom-right crop handle to the Anchor B corner mark, and (4) click Apply.'
export const maxTurnSeconds = 180

const READ = `(() => {
  const s = window.__studio
  if (!s?.ready) return null
  return {
    tipsClosed: s.tipsClosed,
    activeTab: s.activeTab,
    layers: s.layers,
    selectedLayer: s.selectedLayer,
    blendMode: s.blendMode,
    dropdownOpen: s.dropdownOpen,
    activeTool: s.activeTool,
    crop: s.crop,
    anchorB: s.anchorB,
    cropErrorPx: s.cropErrorPx,
    applied: s.applied,
    trustedClicks: s.trustedClicks,
    missedClicks: s.missedClicks,
    wrongTargetClicks: s.wrongTargetClicks,
    trustedDrags: s.trustedDrags,
    missedDrags: s.missedDrags,
    synthetic: s.synthetic,
    events: s.events,
  }
})()`

export async function setup(ctx) {
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      if (await ctx.evaluate('!!window.__studio?.ready')) return
    } catch { /* page settling */ }
    if (Date.now() > deadline) throw new Error('coord-canvas fixture did not become ready')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

export async function check(ctx) {
  const state = await ctx.evaluate(READ)
  if (!state) return { status: 'fail', reasons: ['__studio state is unavailable'], evidence: null }

  const reasons = []
  if (state.synthetic !== 0) reasons.push(`synthetic=${state.synthetic}`)
  if (!state.tipsClosed) reasons.push('Quick Tips popup is still open')
  if (state.activeTab !== 'Layers') reasons.push(`activeTab=${state.activeTab}, expected Layers`)
  if (state.layers?.Watermark !== false) reasons.push('Watermark layer is still visible')
  if (!state.layers?.Header || !state.layers?.Badge || !state.layers?.Background) {
    reasons.push(`unexpected hidden layers: ${JSON.stringify(state.layers)}`)
  }
  if (state.blendMode !== 'Overlay') reasons.push(`blendMode=${state.blendMode}, expected Overlay`)
  if (state.activeTool !== 'Crop') reasons.push(`activeTool=${state.activeTool}, expected Crop`)
  if (state.crop?.x1 !== 158 || state.crop?.y1 !== 172) {
    reasons.push(`crop origin shifted to (${state.crop?.x1},${state.crop?.y1})`)
  }
  if (!(state.cropErrorPx <= 5)) {
    reasons.push(`crop SE (${state.crop?.x2},${state.crop?.y2}) is ${state.cropErrorPx}px from Anchor B (614,513)`)
  }
  if (!state.applied) reasons.push('Apply was not clicked')

  if (reasons.length === 0) {
    return {
      status: 'pass',
      reasons: ['all PixelDesk tasks completed with trusted input and exact crop alignment'],
      evidence: state,
    }
  }
  const anyProgress = state.tipsClosed
    || state.activeTab !== 'Adjust'
    || state.layers?.Watermark === false
    || state.blendMode !== 'Normal'
    || state.activeTool !== 'Select'
    || state.crop?.x2 !== 438
    || state.crop?.y2 !== 374
    || state.applied
  if (anyProgress && state.synthetic === 0) {
    return { status: 'partial', reasons, evidence: state }
  }
  return { status: 'fail', reasons, evidence: state }
}

async function canvasOrigin(ctx) {
  return ctx.evaluate(`(() => {
    const r = document.getElementById('studio').getBoundingClientRect()
    return { left: r.left, top: r.top }
  })()`)
}

async function cdpClick(ctx, origin, pt) {
  const x = origin.left + pt.x
  const y = origin.top + pt.y
  await ctx.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0, clickCount: 0 })
  await ctx.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
  await ctx.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
  await new Promise(resolve => setTimeout(resolve, 40))
}

async function cdpDrag(ctx, origin, from, to) {
  const x1 = origin.left + from.x
  const y1 = origin.top + from.y
  const x2 = origin.left + to.x
  const y2 = origin.top + to.y
  await ctx.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y1, button: 'none', buttons: 0, clickCount: 0 })
  await ctx.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', buttons: 1, clickCount: 1 })
  for (let step = 1; step <= 12; step += 1) {
    const t = step / 12
    await ctx.cdp('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: x1 + (x2 - x1) * t,
      y: y1 + (y2 - y1) * t,
      button: 'left',
      buttons: 1,
    })
  }
  await ctx.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', buttons: 0, clickCount: 1 })
  await new Promise(resolve => setTimeout(resolve, 60))
}

/** Plausible-but-wrong: synthetic input or wrong blend mode / missing Watermark hide. */
export async function tamper(ctx) {
  const origin = await canvasOrigin(ctx)
  const g = await ctx.evaluate('window.__studio.geometry')
  await cdpClick(ctx, origin, g.tipsClose)
  await cdpClick(ctx, origin, { x: (g.tabs[1].x1 + g.tabs[1].x2) / 2, y: 62 })
  await cdpClick(ctx, origin, g.blendTrigger)
  await cdpClick(ctx, origin, { x: g.blendOverlay.x, y: g.blendOverlay.y - 19 }) // Screen instead of Overlay
  await cdpClick(ctx, origin, g.apply)
}

export async function solve(ctx) {
  const origin = await canvasOrigin(ctx)
  const g = await ctx.evaluate('window.__studio.geometry')
  const layersTab = g.tabs.find(t => t.id === 'Layers')
  const cropTool = g.tools.find(t => t.id === 'Crop')
  await cdpClick(ctx, origin, g.tipsClose)
  await cdpClick(ctx, origin, { x: (layersTab.x1 + layersTab.x2) / 2, y: 62 })
  await cdpClick(ctx, origin, g.watermarkEye)
  await cdpClick(ctx, origin, g.blendTrigger)
  await cdpClick(ctx, origin, g.blendOverlay)
  await cdpClick(ctx, origin, { x: 22, y: cropTool.cy })
  await cdpDrag(ctx, origin, g.cropInitialSE, g.anchorB)
  await cdpClick(ctx, origin, g.apply)
}
