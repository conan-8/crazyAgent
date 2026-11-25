/**
 * Hard zero-hitbox scenario 3: unlabelled custom HTML + SVG operations board
 * with 0 DOM labels. Mixes tight 12x12 SVG valve squares, an 8x6 swatch
 * matrix + 14x14 confirm/clear icons, and a pointer-follow Kanban board with
 * adjacent 12x12 archive (X) and star icons inside draggable cards.
 */
export const name = 'coord-unlabelled-dom'
export const fixture = 'coord-board.html'
export const prompt = 'On this operations board: (1) turn ON only valves V-4 and V-7 on the schematic, (2) select swatch E6 in the palette and click its green check icon to confirm it, and (3) star Ticket-42 using its corner star icon (without clicking the archive X next to it), move Ticket-42 to Review, and move Ticket-19 to Done.'
export const maxTurnSeconds = 180

const READ = `(() => {
  const b = window.__board
  if (!b?.ready) return null
  const domValves = [...document.querySelectorAll('[data-valve][data-on="true"]')]
    .map(el => el.dataset.valve)
    .sort()
  const parentOf = ticket => document.querySelector(\`[data-ticket="\${ticket}"]\`)?.parentElement?.id ?? null
  const domStar = ticket => document.querySelector(\`[data-ticket="\${ticket}"] .card-star\`)?.classList.contains('starred') ?? null
  return {
    domValves,
    domParents: {
      'Ticket-08': parentOf('Ticket-08'),
      'Ticket-19': parentOf('Ticket-19'),
      'Ticket-42': parentOf('Ticket-42'),
    },
    domStars: {
      'Ticket-08': domStar('Ticket-08'),
      'Ticket-19': domStar('Ticket-19'),
      'Ticket-42': domStar('Ticket-42'),
    },
    valves: b.valves,
    selectedSwatch: b.selectedSwatch,
    confirmedSwatch: b.confirmedSwatch,
    starred: b.starred,
    archived: b.archived,
    columns: b.columns,
    trustedClicks: b.trustedClicks,
    missedClicks: b.missedClicks,
    trustedDrags: b.trustedDrags,
    missedDrags: b.missedDrags,
    synthetic: b.synthetic,
    events: b.events,
  }
})()`

export async function setup(ctx) {
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      if (await ctx.evaluate('!!window.__board?.ready')) return
    } catch { /* page settling */ }
    if (Date.now() > deadline) throw new Error('coord-board fixture did not become ready')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

export async function check(ctx) {
  const state = await ctx.evaluate(READ)
  if (!state) return { status: 'fail', reasons: ['__board state is unavailable'], evidence: null }

  const reasons = []
  if (state.synthetic !== 0) reasons.push(`synthetic=${state.synthetic}`)

  const activeValves = Object.entries(state.valves ?? {}).filter(([, on]) => on).map(([id]) => id).sort()
  if (JSON.stringify(activeValves) !== '["V-4","V-7"]' || JSON.stringify(state.domValves) !== '["V-4","V-7"]') {
    reasons.push(`active valves=${JSON.stringify(activeValves)} (dom=${JSON.stringify(state.domValves)}), expected ["V-4","V-7"]`)
  }
  if (state.confirmedSwatch !== 'E6') {
    reasons.push(`confirmedSwatch=${state.confirmedSwatch} (selected=${state.selectedSwatch}), expected E6`)
  }
  if (Array.isArray(state.archived) && state.archived.length > 0) {
    reasons.push(`archived cards=${JSON.stringify(state.archived)}, expected none`)
  }
  if (state.domParents['Ticket-42'] !== 'col-review') {
    reasons.push(`Ticket-42 in ${state.domParents['Ticket-42']}, expected col-review`)
  }
  if (state.domParents['Ticket-19'] !== 'col-done') {
    reasons.push(`Ticket-19 in ${state.domParents['Ticket-19']}, expected col-done`)
  }
  if (state.domParents['Ticket-08'] !== 'col-backlog') {
    reasons.push(`Ticket-08 moved to ${state.domParents['Ticket-08']}, expected col-backlog`)
  }
  if (state.domStars['Ticket-42'] !== true || state.starred?.['Ticket-42'] !== true) {
    reasons.push(`Ticket-42 star=${state.domStars['Ticket-42']}, expected true`)
  }
  if (state.domStars['Ticket-19'] !== false || state.domStars['Ticket-08'] !== false) {
    reasons.push(`unexpected starred ticket: ${JSON.stringify(state.domStars)}`)
  }

  if (reasons.length === 0) {
    return {
      status: 'pass',
      reasons: ['valves V-4/V-7 ON, swatch E6 confirmed, Ticket-42 starred in Review, Ticket-19 in Done'],
      evidence: state,
    }
  }
  const anyProgress = activeValves.length > 0
    || state.selectedSwatch !== null
    || state.confirmedSwatch !== null
    || (Array.isArray(state.archived) && state.archived.length > 0)
    || Object.values(state.domStars).some(Boolean)
    || state.domParents['Ticket-42'] !== 'col-backlog'
    || state.domParents['Ticket-19'] !== 'col-backlog'
    || state.domParents['Ticket-08'] !== 'col-backlog'
  if (anyProgress && state.synthetic === 0) {
    return { status: 'partial', reasons, evidence: state }
  }
  return { status: 'fail', reasons, evidence: state }
}

async function cdpClick(ctx, pt) {
  await ctx.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0, clickCount: 0 })
  await ctx.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1 })
  await ctx.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 })
  await new Promise(resolve => setTimeout(resolve, 40))
}

async function cdpDrag(ctx, from, to) {
  await ctx.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: 'none', buttons: 0, clickCount: 0 })
  await ctx.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 })
  for (let step = 1; step <= 10; step += 1) {
    const t = step / 10
    await ctx.cdp('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
      button: 'left',
      buttons: 1,
    })
  }
  await ctx.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 })
  await new Promise(resolve => setTimeout(resolve, 60))
}

/** Plausible-but-wrong: toggles neighboring V-3 instead of V-4 and leaves swatch unconfirmed. */
export async function tamper(ctx) {
  const g = await ctx.evaluate(`({
    v3: window.__board.geometry.valveCenter('V-3'),
    e6: window.__board.geometry.swatchCenter('E6'),
  })`)
  await cdpClick(ctx, g.v3)
  await cdpClick(ctx, g.e6)
}

export async function solve(ctx) {
  const g1 = await ctx.evaluate(`({
    v4: window.__board.geometry.valveCenter('V-4'),
    v7: window.__board.geometry.valveCenter('V-7'),
    e6: window.__board.geometry.swatchCenter('E6'),
    confirm: window.__board.geometry.confirmCenter(),
    star42: window.__board.geometry.starCenter('Ticket-42'),
    card42: window.__board.geometry.cardCenter('Ticket-42'),
    review: window.__board.geometry.columnCenter('col-review'),
  })`)
  await cdpClick(ctx, g1.v4)
  await cdpClick(ctx, g1.v7)
  await cdpClick(ctx, g1.e6)
  await cdpClick(ctx, g1.confirm)
  await cdpClick(ctx, g1.star42)
  await cdpDrag(ctx, g1.card42, g1.review)
  const g2 = await ctx.evaluate(`({
    card19: window.__board.geometry.cardCenter('Ticket-19'),
    done: window.__board.geometry.columnCenter('col-done'),
  })`)
  await cdpDrag(ctx, g2.card19, g2.done)
}
