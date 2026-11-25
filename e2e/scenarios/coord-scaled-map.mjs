/**
 * Hard zero-hitbox scenario 4: non-1:1 scaled HiDPI wide canvas workspace
 * (1680x1050 CSS @ dpr=1.5 -> 1280x800 model screenshot, css/imagePx = 1.3125).
 * Tests scale accuracy on 12x12 rack switches, 16px floorplan drags with
 * <=6px target tolerance, and tightly spaced 16x16 layer checkboxes.
 */
export const name = 'coord-scaled-map'
export const fixture = 'coord-map.html'
export const prompt = 'In this NetGrid Planner: (1) on the left server rack, click the small RST pinhole on U09 and toggle PWR off on U13 (leave all other blades untouched), (2) on the floorplan, drag AP-2 onto the Mount C2 crosshair in Conference B, and drag the bottom-right corner handle of Zone 1 onto the Sensor K4 crosshair, and (3) in the right Layers panel, check Thermal ON using its checkbox square, then click Commit.'
export const maxTurnSeconds = 180

const READ = `(() => {
  const m = window.__map
  if (!m?.ready) return null
  return {
    viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
    blades: m.blades,
    aps: m.aps,
    zone: m.zone,
    layers: m.layers,
    committed: m.committed,
    ap2ErrorPx: m.ap2ErrorPx,
    zoneErrorPx: m.zoneErrorPx,
    trustedClicks: m.trustedClicks,
    missedClicks: m.missedClicks,
    wrongTargetClicks: m.wrongTargetClicks,
    trustedDrags: m.trustedDrags,
    missedDrags: m.missedDrags,
    synthetic: m.synthetic,
    events: m.events,
  }
})()`

export async function setup(ctx) {
  await ctx.cdp('Emulation.setDeviceMetricsOverride', {
    width: 1680,
    height: 1050,
    deviceScaleFactor: 1.5,
    mobile: false,
  })
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      if (await ctx.evaluate('!!window.__map?.ready && window.innerWidth === 1680 && window.innerHeight === 1050')) return
    } catch { /* page settling */ }
    if (Date.now() > deadline) throw new Error('coord-map fixture did not become ready at 1680x1050')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

export async function check(ctx) {
  const state = await ctx.evaluate(READ)
  if (!state) return { status: 'fail', reasons: ['__map state is unavailable'], evidence: null }

  const reasons = []
  if (state.synthetic !== 0) reasons.push(`synthetic=${state.synthetic}`)

  const resets = (state.blades ?? []).filter(b => b.reset).map(b => b.id)
  if (JSON.stringify(resets) !== '["U09"]') {
    reasons.push(`reset blades=${JSON.stringify(resets)}, expected ["U09"]`)
  }
  const pwrsOff = (state.blades ?? []).filter(b => !b.pwr).map(b => b.id)
  if (JSON.stringify(pwrsOff) !== '["U13"]') {
    reasons.push(`powered-off blades=${JSON.stringify(pwrsOff)}, expected ["U13"]`)
  }
  if (!(state.ap2ErrorPx <= 6)) {
    reasons.push(`AP-2 (${state.aps?.['AP-2']?.x},${state.aps?.['AP-2']?.y}) is ${state.ap2ErrorPx}px from Mount C2 (1063,417)`)
  }
  if (state.aps?.['AP-1']?.x !== 492 || state.aps?.['AP-1']?.y !== 188 || state.aps?.['AP-3']?.x !== 618 || state.aps?.['AP-3']?.y !== 824) {
    reasons.push(`AP-1 or AP-3 moved unexpectedly: ${JSON.stringify(state.aps)}`)
  }
  if (state.zone?.x1 !== 454 || state.zone?.y1 !== 472) {
    reasons.push(`Zone 1 origin shifted to (${state.zone?.x1},${state.zone?.y1})`)
  }
  if (!(state.zoneErrorPx <= 6)) {
    reasons.push(`Zone 1 SE (${state.zone?.x2},${state.zone?.y2}) is ${state.zoneErrorPx}px from Sensor K4 (948,761)`)
  }
  const expectedLayers = { Walls: true, Desks: true, Power: false, Thermal: true, CCTV: false, Labels: true }
  if (JSON.stringify(state.layers) !== JSON.stringify(expectedLayers)) {
    reasons.push(`layers=${JSON.stringify(state.layers)}, expected ${JSON.stringify(expectedLayers)}`)
  }
  if (!state.committed) reasons.push('Commit was not clicked')

  if (reasons.length === 0) {
    return {
      status: 'pass',
      reasons: ['U09 RST / U13 PWR toggled, AP-2 & Zone 1 aligned within 6px, Thermal ON, Committed'],
      evidence: state,
    }
  }
  const anyProgress = resets.length > 0
    || pwrsOff.length > 0
    || state.aps?.['AP-2']?.x !== 546
    || state.zone?.x2 !== 792
    || state.layers?.Thermal === true
    || state.committed
  if (anyProgress && state.synthetic === 0) {
    return { status: 'partial', reasons, evidence: state }
  }
  return { status: 'fail', reasons, evidence: state }
}

async function canvasOrigin(ctx) {
  return ctx.evaluate(`(() => {
    const r = document.getElementById('map').getBoundingClientRect()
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
  await new Promise(resolve => setTimeout(resolve, 50))
}

/** Plausible-but-wrong: toggles neighboring U08 RST and Power instead of U09 RST and Thermal. */
export async function tamper(ctx) {
  const origin = await canvasOrigin(ctx)
  const g = await ctx.evaluate(`({
    u08Rst: window.__map.geometry.rstCenter(7),
    powerLayer: window.__map.geometry.layerCenter(2),
    commit: window.__map.geometry.commit,
  })`)
  await cdpClick(ctx, origin, g.u08Rst)
  await cdpClick(ctx, origin, g.powerLayer)
  await cdpClick(ctx, origin, g.commit)
}

export async function solve(ctx) {
  const origin = await canvasOrigin(ctx)
  const g = await ctx.evaluate(`({
    u09Rst: window.__map.geometry.rstCenter(8),
    u13Pwr: window.__map.geometry.pwrCenter(12),
    ap2Start: window.__map.geometry.ap2Start,
    mountC2: window.__map.geometry.mountC2,
    zoneStartSE: window.__map.geometry.zoneStartSE,
    sensorK4: window.__map.geometry.sensorK4,
    thermalLayer: window.__map.geometry.layerCenter(3),
    commit: window.__map.geometry.commit,
  })`)
  await cdpClick(ctx, origin, g.u09Rst)
  await cdpClick(ctx, origin, g.u13Pwr)
  await cdpDrag(ctx, origin, g.ap2Start, g.mountC2)
  await cdpDrag(ctx, origin, g.zoneStartSE, g.sensorK4)
  await cdpClick(ctx, origin, g.thermalLayer)
  await cdpClick(ctx, origin, g.commit)
}
