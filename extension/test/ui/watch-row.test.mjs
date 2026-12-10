import test from 'node:test'
import assert from 'node:assert/strict'
import {
  watchNotice,
  watchNoticeFromOpen,
  watchStatus,
  renderWatchRow,
  renderWatchCard,
  updateWatchCardTiming,
  watchIsActionable,
  formatWatchClock,
  formatWatchCountdown,
  formatWatchAge,
  formatWatchTiming,
  WATCH_KIND_LABELS,
} from '../../sidepanel/watch-row.js'

class FakeClassList {
  constructor() { this.names = new Set() }
  add(...names) { for (const name of names) this.names.add(name) }
  remove(...names) { for (const name of names) this.names.delete(name) }
  contains(name) { return this.names.has(name) }
  toggle(name, force) {
    const want = force === undefined ? !this.names.has(name) : force === true
    if (want) this.names.add(name); else this.names.delete(name)
    return want
  }
  set(value) { this.names = new Set(String(value).split(/\s+/).filter(Boolean)) }
  toString() { return [...this.names].join(' ') }
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase()
    this.ownerDocument = ownerDocument
    this.children = []
    this.attributes = new Map()
    this.dataset = {}
    this.classList = new FakeClassList()
    this.listeners = new Map()
    this.type = ''
    this.title = ''
    this._textContent = ''
  }
  set className(value) { this.classList.set(value) }
  get className() { return this.classList.toString() }
  set textContent(value) { this._textContent = String(value ?? ''); this.children = [] }
  get textContent() { return this._textContent + this.children.map(child => child.textContent).join('') }
  append(...nodes) { for (const node of nodes) this.children.push(node) }
  appendChild(node) { this.append(node); return node }
  replaceChildren(...nodes) { this.children = []; this._textContent = ''; this.append(...nodes) }
  setAttribute(name, value) { this.attributes.set(name, String(value)) }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null }
  addEventListener(type, listener) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(listener) }
  click() {
    let stopped = false
    const event = { type: 'click', target: this, stopPropagation() { stopped = true } }
    for (const listener of this.listeners.get('click') ?? []) listener.call(this, event)
    return stopped
  }
}

class FakeDocument { createElement(tagName) { return new FakeElement(tagName, this) } }

function byClass(root, name) {
  if (root.classList.contains(name)) return root
  for (const child of root.children) {
    const found = byClass(child, name)
    if (found) return found
  }
  return null
}

function allByClass(root, name, out = []) {
  if (root.classList.contains(name)) out.push(root)
  for (const child of root.children) allByClass(child, name, out)
  return out
}

const alertFrame = {
  type: 'chat.watch',
  id: 'watch-1',
  turnId: 'turn-1',
  kind: 'TOOL_HANG',
  state: 'open',
  blocker: 'TOOL_HANG',
  reason: 'A browser call has not returned for several minutes.',
  signals: [{ kind: 'TOOL_HANG', level: 'hard', detail: 'browser_wait_for unanswered for 240s' }],
  source: 'heuristic',
  at: '2026-11-16T19:00:00.000Z',
}

test('watchNotice normalizes a valid frame and rejects malformed ones', () => {
  const notice = watchNotice(alertFrame)
  assert.equal(notice.id, 'watch-1')
  assert.equal(notice.kind, 'TOOL_HANG')
  assert.equal(notice.state, 'open')
  assert.equal(notice.signals.length, 1)
  assert.equal(notice.source, 'heuristic')
  for (const bad of [null, {}, 'x', [], { type: 'chat.done', id: 'a' }, { type: 'chat.watch' }, { type: 'chat.watch', id: '' }]) {
    assert.equal(watchNotice(bad), null, JSON.stringify(bad))
  }
  const weird = watchNotice({ ...alertFrame, source: 'bogus', signals: Array.from({ length: 30 }, () => ({ kind: 'X', level: 'hard', detail: 'd' })) })
  assert.equal(weird.source, 'heuristic')
  assert.equal(weird.signals.length, 12)
})

test('watchStatus normalizes watch.status frames and chat.hello.watchStatus payloads', () => {
  const nowMs = Date.parse('2026-11-16T19:00:00.000Z')
  const raw = {
    turnId: 'turn-1',
    phase: 'waiting',
    marathon: true,
    autoSteer: true,
    steersThisTurn: 0,
    maxSteersPerTurn: 40,
    lastSteerAt: null,
    nextSteerAt: new Date(nowMs + 42_000).toISOString(),
    waitSinceAt: new Date(nowMs - 18_000).toISOString(),
    waitTotalMs: 60_000,
    signals: [{ kind: 'REPEAT_LOOP', level: 'suspect', detail: '3 repeated clicks' }],
  }
  const fromFrame = watchStatus({ v: 1, type: 'watch.status', status: raw })
  assert.equal(fromFrame.phase, 'waiting')
  assert.equal(fromFrame.marathon, true)
  assert.equal(fromFrame.signals.length, 1)
  const fromRaw = watchStatus(raw)
  assert.equal(fromRaw.phase, 'waiting')
  for (const bad of [null, undefined, {}, { type: 'watch.status', status: null }, { phase: 'bogus' }]) {
    assert.equal(watchStatus(bad), null, JSON.stringify(bad))
  }
})

test('watchIsActionable only for open actionable alerts', () => {
  assert.equal(watchIsActionable(watchNotice(alertFrame)), true)
  assert.equal(watchIsActionable(watchNotice({ ...alertFrame, kind: 'ended-incomplete' })), true)
  assert.equal(watchIsActionable(watchNotice({ ...alertFrame, state: 'recovered', kind: 'recovered' })), false)
  assert.equal(watchIsActionable(watchNotice({ ...alertFrame, state: 'dismissed', kind: 'info' })), false)
  assert.equal(watchIsActionable(null), false)
})

test('quiet 1-line transcript watch row omits duplicate buttons, exposes expandable details, and pins on click', () => {
  const document = new FakeDocument()
  const root = document.createElement('div')
  renderWatchRow(root, watchNotice(alertFrame), {})
  assert.equal(root.dataset.watchId, 'watch-1')
  assert.equal(root.dataset.watchState, 'open')
  assert.equal(root.classList.contains('alert'), true)
  assert.equal(root.classList.contains('collapsed'), false)
  assert.equal(root.classList.contains('has-details'), true)
  assert.equal(byClass(root, 'watch-row-badge').textContent, WATCH_KIND_LABELS.TOOL_HANG)
  assert.match(byClass(root, 'watch-row-reason').textContent, /not returned/)
  assert.equal(byClass(root, 'watch-row-time').textContent, formatWatchClock(alertFrame.at))
  assert.equal(byClass(root, 'watch-row-actions'), null, 'transcript row never duplicates Stop/Steer/Fine buttons')
  assert.equal(allByClass(root, 'watch-row-signal').length, 1)
  byClass(root, 'watch-row-head').click()
  assert.equal(root.classList.contains('pinned'), true)
  byClass(root, 'watch-row-head').click()
  assert.equal(root.classList.contains('pinned'), false)
})

test('recovered, dismissed, and closed transcript rows collapse with accurate badge labels', () => {
  const document = new FakeDocument()
  const root = document.createElement('div')
  renderWatchRow(root, watchNotice({ ...alertFrame, kind: 'recovered', state: 'recovered', reason: 'The agent is making progress again.', signals: [] }))
  assert.equal(root.classList.contains('collapsed'), true)
  assert.equal(root.classList.contains('alert'), false)
  assert.equal(byClass(root, 'watch-row-badge').textContent, 'Recovered')
  assert.match(byClass(root, 'watch-row-reason').textContent, /progress again/)

  renderWatchRow(root, watchNotice({ ...alertFrame, state: 'dismissed', kind: 'info', reason: 'Dismissed.', signals: [] }))
  assert.equal(root.classList.contains('collapsed'), true)
  assert.equal(byClass(root, 'watch-row-badge').textContent, 'Dismissed')

  renderWatchRow(root, watchNotice({ ...alertFrame, state: 'closed', kind: 'info', reason: 'Turn ended.', signals: [] }))
  assert.equal(root.classList.contains('collapsed'), true)
  assert.equal(byClass(root, 'watch-row-badge').textContent, 'Closed')
  assert.equal(root.dataset.watchState, 'closed')
})

test('renderWatchCard shows slim alert bar, compact Stop/Steer/Fine buttons, timing, count pill, and history', () => {
  const document = new FakeDocument()
  const card = document.createElement('div')
  card.classList.add('watch-card', 'hidden')
  const calls = { stop: 0, steer: 0, dismiss: 0, pin: 0 }
  const nowMs = Date.parse('2026-11-16T19:01:30.000Z')
  const steered = watchNotice({
    ...alertFrame,
    kind: 'stuck',
    blocker: 'loop',
    reason: 'Clicking the same submit button with no visible change.',
    steer: { id: 'steer-2', text: 'Inspect validation errors instead of clicking Submit.' },
  })
  const status = watchStatus({
    turnId: 'turn-1',
    phase: 'cooldown',
    marathon: true,
    autoSteer: true,
    steersThisTurn: 2,
    maxSteersPerTurn: 40,
    lastSteerAt: '2026-11-16T19:01:18.000Z',
    nextSteerAt: '2026-11-16T19:02:18.000Z',
    waitSinceAt: '2026-11-16T19:01:18.000Z',
    waitTotalMs: 60_000,
    signals: [{ kind: 'REPEAT_LOOP', level: 'suspect', detail: '3 repeated clicks' }],
  })
  const history = [
    { id: 'watch-1', kind: 'stuck', state: 'open', at: '2026-11-16T19:00:00.000Z', reason: 'Looping.', steerId: 'steer-1', steerText: 'Try tabbing.' },
    { id: 'watch-1', kind: 'stuck', state: 'open', at: '2026-11-16T19:01:18.000Z', reason: 'Still looping.', steerId: 'steer-2', steerText: 'Inspect validation errors instead of clicking Submit.' },
  ]

  renderWatchCard(card, steered, {
    onStop: () => { calls.stop += 1 },
    onSteer: () => { calls.steer += 1 },
    onDismiss: () => { calls.dismiss += 1 },
    onTogglePin: () => { calls.pin += 1 },
  }, { status, history, nowMs })

  assert.equal(card.classList.contains('hidden'), false)
  assert.equal(card.dataset.watchId, 'watch-1')
  assert.equal(card.dataset.watchPhase, 'cooldown')
  assert.equal(byClass(card, 'watch-row-badge').textContent, WATCH_KIND_LABELS.stuck)
  assert.equal(byClass(card, 'watch-card-count').textContent, '×2')
  assert.match(byClass(card, 'watch-card-timing').textContent, /next 48s$/)
  assert.equal(byClass(card, 'watch-steer-note').textContent, 'Nudge sent: Inspect validation errors instead of clicking Submit.')
  assert.equal(allByClass(card, 'watch-card-history-item').length, 2)

  // Compact buttons stop propagation so clicking them doesn't toggle pin.
  const stop = byClass(card, 'watch-row-stop')
  const steer = byClass(card, 'watch-row-steer')
  const fine = byClass(card, 'watch-row-dismiss')
  assert.equal(stop.textContent, 'Stop')
  assert.equal(steer.textContent, 'Steer')
  assert.equal(fine.textContent, 'Fine')
  assert.equal(fine.getAttribute('aria-label'), "It's fine")
  assert.equal(stop.click(), true)
  assert.equal(steer.click(), true)
  assert.equal(fine.click(), true)
  assert.deepEqual(calls, { stop: 1, steer: 1, dismiss: 1, pin: 0 })

  // In-place timing tick updates only the timing span.
  assert.equal(updateWatchCardTiming(card, steered, status, nowMs + 10_000), true)
  assert.match(byClass(card, 'watch-card-timing').textContent, /next 38s$/)

  // Clearing hides card and removes datasets.
  renderWatchCard(card, null, {}, {})
  assert.equal(card.classList.contains('hidden'), true)
  assert.equal(card.dataset.watchId, undefined)
  assert.equal(card.dataset.watchPhase, undefined)
  assert.equal(card.children.length, 0)
})

test('renderWatchCard surfaces quiet 60s pre-alert waiting state with spinner and no action buttons', () => {
  const document = new FakeDocument()
  const card = document.createElement('div')
  card.classList.add('watch-card', 'hidden')
  const nowMs = Date.parse('2026-11-16T19:00:18.000Z')
  const status = watchStatus({
    turnId: 'turn-1',
    phase: 'waiting',
    marathon: true,
    autoSteer: true,
    steersThisTurn: 0,
    maxSteersPerTurn: 40,
    lastSteerAt: null,
    nextSteerAt: '2026-11-16T19:01:00.000Z',
    waitSinceAt: '2026-11-16T19:00:00.000Z',
    waitTotalMs: 60_000,
    signals: [{ kind: 'REPEAT_LOOP', level: 'suspect', detail: '3 repeated clicks' }],
  })
  renderWatchCard(card, null, {}, { status, nowMs })
  assert.equal(card.classList.contains('hidden'), false)
  assert.equal(card.classList.contains('waiting'), true)
  assert.equal(card.dataset.watchKind, 'waiting')
  assert.equal(card.dataset.watchPhase, 'waiting')
  assert.ok(byClass(card, 'watch-card-spinner'))
  assert.equal(byClass(card, 'watch-row-badge').textContent, 'Observing')
  assert.equal(byClass(card, 'watch-card-timing').textContent, 'Waiting 42s to nudge')
  assert.equal(byClass(card, 'watch-row-actions'), null)
  assert.equal(allByClass(card, 'watch-row-signal').length, 1)
})

test('timing formatters handle countdown, age, and manual needs-you phrasing cleanly', () => {
  assert.equal(formatWatchCountdown(42_000), '42s')
  assert.equal(formatWatchCountdown(75_000), '1m 15s')
  assert.equal(formatWatchCountdown(0), 'checking…')
  const baseMs = Date.parse('2026-11-16T19:00:00.000Z')
  assert.equal(formatWatchAge('2026-11-16T19:00:00.000Z', baseMs + 5_000), 'just now')
  assert.equal(formatWatchAge('2026-11-16T19:00:00.000Z', baseMs + 90_000), '1m ago')
  const manual = watchStatus({ turnId: 't1', phase: 'manual', marathon: true, steersThisTurn: 0, maxSteersPerTurn: 40 })
  assert.match(formatWatchTiming(watchNotice(alertFrame), manual, baseMs + 65_000), /needs you$/)
})

test('W1/W3: watchNoticeFromOpen preserves steer note and rejects malformed/non-actionable values', () => {
  const open = watchNoticeFromOpen({
    id: 'watch-reconnect-1',
    kind: 'stuck',
    at: '2026-11-19T22:00:00.000Z',
    reason: 'Spending 3 minutes retrying the same form submit.',
    steer: { id: 'steer-1', text: 'Inspect validation errors instead of retrying Submit.' },
  })
  assert.equal(open.id, 'watch-reconnect-1')
  assert.equal(open.kind, 'stuck')
  assert.equal(open.state, 'open')
  assert.equal(watchIsActionable(open), true)
  assert.deepEqual(open.steer, { id: 'steer-1', text: 'Inspect validation errors instead of retrying Submit.' })
  assert.equal(watchNoticeFromOpen(null), null)
  assert.equal(watchNoticeFromOpen({}), null)
  assert.equal(watchNoticeFromOpen({ id: 'x', kind: 'info', reason: 'info only' }), null)
})
