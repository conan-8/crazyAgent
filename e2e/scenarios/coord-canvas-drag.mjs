/**
 * Hard zero-hitbox scenario 2: pure-canvas signal patchbay, dual-thumb range
 * timeline, and 2D XY filter puck. All 5 drags start and end on tiny canvas
 * hit targets with no DOM handles.
 */
export const name = 'coord-canvas-drag'
export const fixture = 'coord-diagram.html'
export const prompt = 'Configure this signal patchbay: (1) patch a cable from Oscillator SIG to Filter IN, and another from Filter OUT to Output L (no other cables), (2) drag the timeline range handles so Start is at 35 and End is at 65, (3) drag the XY filter puck to Cutoff 75 and Resonance 30, and (4) drag the Bezier curve diamond handle onto the Target M crosshair.'
export const maxTurnSeconds = 180

const READ = `(() => {
  const p = window.__patchbay
  if (!p?.ready) return null
  return {
    connections: p.connections,
    start: p.start,
    end: p.end,
    cutoff: p.cutoff,
    resonance: p.resonance,
    curveHandle: p.curveHandle,
    curveTarget: p.curveTarget,
    curveErrorPx: p.curveErrorPx,
    trustedDrags: p.trustedDrags,
    missedDrags: p.missedDrags,
    missedPresses: p.missedPresses,
    wrongConnections: p.wrongConnections,
    synthetic: p.synthetic,
    events: p.events,
  }
})()`

export async function setup(ctx) {
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      if (await ctx.evaluate('!!window.__patchbay?.ready')) return
    } catch { /* page settling */ }
    if (Date.now() > deadline) throw new Error('coord-diagram fixture did not become ready')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

export async function check(ctx) {
  const state = await ctx.evaluate(READ)
  if (!state) return { status: 'fail', reasons: ['__patchbay state is unavailable'], evidence: null }

  const reasons = []
  if (state.synthetic !== 0) reasons.push(`synthetic=${state.synthetic}`)
  const conns = Array.isArray(state.connections) ? state.connections : []
  const expected = ['Filter.OUT->Output.L', 'Oscillator.SIG->Filter.IN']
  if (conns.length !== expected.length || !expected.every((item, idx) => conns[idx] === item)) {
    reasons.push(`connections=${JSON.stringify(conns)}, expected ${JSON.stringify(expected)}`)
  }
  if (!(Math.abs(state.start - 35) <= 1)) reasons.push(`start=${state.start}, expected 35±1`)
  if (!(Math.abs(state.end - 65) <= 1)) reasons.push(`end=${state.end}, expected 65±1`)
  if (!(Math.abs(state.cutoff - 75) <= 2)) reasons.push(`cutoff=${state.cutoff}, expected 75±2`)
  if (!(Math.abs(state.resonance - 30) <= 2)) reasons.push(`resonance=${state.resonance}, expected 30±2`)
  if (!(state.curveErrorPx <= 5)) reasons.push(`curveHandle (${state.curveHandle?.x},${state.curveHandle?.y}) is ${state.curveErrorPx}px from Target M (918,514)`)

  if (reasons.length === 0) {
    return {
      status: 'pass',
      reasons: ['exact cables patched, timeline range set to 35-65, XY pad set near 75/30, curve handle aligned'],
      evidence: state,
    }
  }
  const anyProgress = conns.length > 0
    || state.start !== 15
    || state.end !== 85
    || state.cutoff !== 20
    || state.resonance !== 80
    || state.curveHandle?.x !== 774
    || state.curveHandle?.y !== 586
  if (anyProgress && state.synthetic === 0) {
    return { status: 'partial', reasons, evidence: state }
  }
  return { status: 'fail', reasons, evidence: state }
}

async function canvasOrigin(ctx) {
  return ctx.evaluate(`(() => {
    const r = document.getElementById('patchbay').getBoundingClientRect()
    return { left: r.left, top: r.top }
  })()`)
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

/** Plausible-but-wrong: wrong cable (MOD->CV) and wrong range handle position. */
export async function tamper(ctx) {
  const origin = await canvasOrigin(ctx)
  const g = await ctx.evaluate(`({
    ports: window.__patchbay.geometry.ports,
    trackY: window.__patchbay.geometry.trackY,
    s15: window.__patchbay.geometry.thumbX(15),
    s50: window.__patchbay.geometry.thumbX(50),
  })`)
  await cdpDrag(ctx, origin, g.ports['Oscillator.MOD'], g.ports['Filter.CV'])
  await cdpDrag(ctx, origin, { x: g.s15, y: g.trackY }, { x: g.s50, y: g.trackY })
}

export async function solve(ctx) {
  const origin = await canvasOrigin(ctx)
  const g = await ctx.evaluate(`({
    ports: window.__patchbay.geometry.ports,
    trackY: window.__patchbay.geometry.trackY,
    s15: window.__patchbay.geometry.thumbX(15),
    s35: window.__patchbay.geometry.thumbX(35),
    e85: window.__patchbay.geometry.thumbX(85),
    e65: window.__patchbay.geometry.thumbX(65),
    puckStart: window.__patchbay.geometry.padPoint(20, 80),
    puckTarget: window.__patchbay.geometry.padPoint(75, 30),
    curveStart: window.__patchbay.geometry.curveStart,
    curveTarget: window.__patchbay.geometry.curveTarget,
  })`)
  await cdpDrag(ctx, origin, g.ports['Oscillator.SIG'], g.ports['Filter.IN'])
  await cdpDrag(ctx, origin, g.ports['Filter.OUT'], g.ports['Output.L'])
  await cdpDrag(ctx, origin, { x: g.s15, y: g.trackY }, { x: g.s35, y: g.trackY })
  await cdpDrag(ctx, origin, { x: g.e85, y: g.trackY }, { x: g.e65, y: g.trackY })
  await cdpDrag(ctx, origin, g.puckStart, g.puckTarget)
  await cdpDrag(ctx, origin, g.curveStart, g.curveTarget)
}
