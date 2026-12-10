import test from 'node:test'
import assert from 'node:assert/strict'
import { planImageOffload, planMidTurnOffload } from '../../lib/image-budget.js'

test('keeps the newest images and offloads the oldest', () => {
  const entries = [
    { seq: 1, liveIndexes: [0] },
    { seq: 4, liveIndexes: [1] },
    { seq: 7, liveIndexes: [1] },
  ]
  const plan = planImageOffload(entries, 2)
  assert.equal(plan.live, 3)
  assert.equal(plan.offloaded, 1)
  assert.deepEqual(plan.targets, [{ seq: 1, imageIndexes: [0] }])
})

test('is a no-op when history fits the budget', () => {
  const plan = planImageOffload([{ seq: 2, liveIndexes: [1, 3] }], 2)
  assert.deepEqual(plan.targets, [])
  assert.equal(plan.offloaded, 0)
})

test('offloads across messages when one message is not enough', () => {
  const plan = planImageOffload([
    { seq: 3, liveIndexes: [0] },
    { seq: 6, liveIndexes: [0, 2] },
    { seq: 9, liveIndexes: [1] },
  ], 1)
  assert.equal(plan.offloaded, 3)
  assert.deepEqual(plan.targets, [
    { seq: 3, imageIndexes: [0] },
    { seq: 6, imageIndexes: [0, 2] },
  ])
})

test('ignores malformed entries and a zero budget drops everything', () => {
  const plan = planImageOffload([{ seq: 1, liveIndexes: [0] }, null, { seq: 'x', liveIndexes: [0] }, { seq: 2, liveIndexes: [] }], 0)
  assert.deepEqual(plan.targets, [{ seq: 1, imageIndexes: [0] }])
})

test('midturn pruning waits until history grows past keep + threshold', () => {
  const below = Array.from({ length: 10 }, (_, index) => ({ seq: index + 1, liveIndexes: [0] }))
  const idle = planMidTurnOffload(below, 2, 8)
  assert.equal(idle.triggered, false)
  assert.deepEqual(idle.targets, [])
  assert.equal(idle.live, 10)
  assert.equal(idle.after, 10)

  const above = [...below, { seq: 11, liveIndexes: [0] }]
  const plan = planMidTurnOffload(above, 2, 8)
  assert.equal(plan.triggered, true)
  assert.equal(plan.live, 11)
  assert.equal(plan.offloaded, 9)
  assert.equal(plan.after, 2)
  assert.deepEqual(plan.targets.map(target => target.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9])
})

test('midturn pruning keeps the newest images across messages', () => {
  const plan = planMidTurnOffload([
    { seq: 3, liveIndexes: [0] },
    { seq: 6, liveIndexes: [0, 2] },
    { seq: 9, liveIndexes: [1] },
    { seq: 12, liveIndexes: [0] },
    { seq: 15, liveIndexes: [0, 1] },
    { seq: 18, liveIndexes: [0] },
    { seq: 21, liveIndexes: [0] },
    { seq: 24, liveIndexes: [0] },
    { seq: 27, liveIndexes: [0] },
    { seq: 30, liveIndexes: [0] },
    { seq: 33, liveIndexes: [0] },
  ], 3, 8)
  assert.equal(plan.triggered, true)
  assert.equal(plan.live, 13)
  assert.equal(plan.offloaded, 10)
  assert.equal(plan.after, 3)
  assert.deepEqual(plan.targets.map(target => target.seq), [3, 6, 9, 12, 15, 18, 21, 24])
})

test('midturn pruning ignores malformed entries and never over-offloads', () => {
  const idle = planMidTurnOffload([null, { seq: 'x', liveIndexes: [0] }, { seq: 2, liveIndexes: [] }], 2)
  assert.equal(idle.triggered, false)
  assert.deepEqual(idle.targets, [])

  const all = planMidTurnOffload(Array.from({ length: 12 }, (_, index) => ({ seq: index + 1, liveIndexes: [0] })), 0)
  assert.equal(all.triggered, true)
  assert.equal(all.after, 0)
  assert.equal(all.targets.length, 12)
})


function transitionVisual(url, tabId = 7, extra = {}) {
  return { result: { tab: { id: tabId, title: 'Fixture', url }, ...extra } }
}

function transitionResult(seq, toolCallId) {
  return {
    seq,
    type: 'tool/result',
    data: { turn: 1, step: seq, message: { toolCallId, content: [{ type: 'text', text: 'ok' }] } },
  }
}

test('transition offload targets only known stale non-canvas tool images', async () => {
  const { planImageTransitionOffload } = await import('../../lib/image-budget.js')
  const plan = planImageTransitionOffload([
    { seq: 1, liveIndexes: [0], context: { pageKey: '7:https://a.test/old', canvas: false } },
    { seq: 2, liveIndexes: [0], context: { pageKey: '7:https://docs.google.com/document/d/d/edit', canvas: true } },
    { seq: 3, liveIndexes: [0], context: { pageKey: '7:https://a.test/other', canvas: false, preserve: true } },
    { seq: 4, liveIndexes: [0] },
    { seq: 5, liveIndexes: [0], context: { pageKey: '7:https://b.test/current', canvas: false } },
    { seq: 6, liveIndexes: [0], context: { pageKey: '7:https://a.test/newer', canvas: false } },
  ], { seq: 5, pageKey: '7:https://b.test/current', canvas: false, reason: 'navigation' }, 2)
  assert.equal(plan.triggered, true)
  assert.deepEqual(plan.targets, [{ seq: 1, imageIndexes: [0] }])
  assert.equal(plan.offloaded, 1)
  assert.equal(plan.live, 6)
  assert.equal(plan.after, 5)
})

test('navigation records one transition and same-page reads do not retrigger it', async () => {
  const { createImageTransitionTracker, planImageTransitionOffload } = await import('../../lib/image-budget.js')
  const tracker = createImageTransitionTracker()
  const session = { id: 's' }
  tracker.record('s', 'a1', 'browser_screenshot', transitionVisual('https://a.test/old'))
  assert.equal(tracker.observe(session, transitionResult(1, 'a1')), undefined)
  tracker.record('s', 'a2', 'browser_screenshot', transitionVisual('https://a.test/old'))
  assert.equal(tracker.observe(session, transitionResult(2, 'a2')), undefined)
  tracker.record('s', 'b1', 'browser_navigate', transitionVisual('https://b.test/current', 7, {
    navigated: { fromUrl: 'https://a.test/old', toUrl: 'https://b.test/current', timedOut: false },
  }))
  const transition = tracker.observe(session, transitionResult(3, 'b1'))
  assert.equal(transition.reason, 'navigation')
  assert.equal(transition.pageKey, '7:https://b.test/current')
  const entries = [1, 2, 3].map(seq => ({ seq, liveIndexes: [0], context: tracker.contextFor('s', seq) }))
  const plan = planImageTransitionOffload(entries, transition, 2)
  assert.deepEqual(plan.targets, [
    { seq: 1, imageIndexes: [0] },
    { seq: 2, imageIndexes: [0] },
  ])
  assert.deepEqual(entries[2].context, { pageKey: '7:https://b.test/current', canvas: false, preserve: false })
  tracker.record('s', 'b2', 'browser_read_text', { ...transitionVisual('https://b.test/current'), reliableText: true })
  assert.equal(tracker.observe(session, transitionResult(4, 'b2')), undefined)
})

test('query-only navigation is not a transition but a reliable cross-page read is', async () => {
  const { createImageTransitionTracker } = await import('../../lib/image-budget.js')
  const tracker = createImageTransitionTracker()
  const session = { id: 's' }
  tracker.record('s', 'a', 'browser_screenshot', transitionVisual('https://a.test/start?x=1'))
  tracker.observe(session, transitionResult(1, 'a'))
  tracker.record('s', 'query', 'browser_navigate', transitionVisual('https://a.test/start?x=2', 7, {
    navigated: { fromUrl: 'https://a.test/start?x=1', toUrl: 'https://a.test/start?x=2', timedOut: false },
  }))
  assert.equal(tracker.observe(session, transitionResult(2, 'query')), undefined)
  tracker.record('s', 'read', 'browser_read_text', { ...transitionVisual('https://b.test/text'), reliableText: true })
  assert.equal(tracker.observe(session, transitionResult(3, 'read')).reason, 'text')
})

test('canvas images and fresh coordinate-refusal views survive a later transition', async () => {
  const { createImageTransitionTracker, planImageTransitionOffload } = await import('../../lib/image-budget.js')
  const tracker = createImageTransitionTracker()
  const session = { id: 's' }
  tracker.record('s', 'canvas', 'browser_screenshot', transitionVisual('https://docs.google.com/document/d/d/edit'))
  tracker.observe(session, transitionResult(1, 'canvas'))
  tracker.record('s', 'refusal', 'browser_click_at', { ...transitionVisual('https://a.test/form'), preserve: true })
  tracker.observe(session, transitionResult(2, 'refusal'))
  tracker.record('s', 'nav', 'browser_navigate', transitionVisual('https://b.test/current', 7, {
    navigated: { fromUrl: 'https://a.test/form', toUrl: 'https://b.test/current', timedOut: false },
  }))
  const transition = tracker.observe(session, transitionResult(3, 'nav'))
  const plan = planImageTransitionOffload([1, 2, 3].map(seq => ({ seq, liveIndexes: [0], context: tracker.contextFor('s', seq) })), transition, 2)
  assert.equal(plan.triggered, false)
  assert.deepEqual(plan.targets, [])
  assert.deepEqual([1, 2].map(seq => tracker.contextFor('s', seq).preserve), [false, true])
})

test('Docs reads may offload older DOM pages without dropping Docs canvas history', async () => {
  const { createImageTransitionTracker, planImageTransitionOffload } = await import('../../lib/image-budget.js')
  const tracker = createImageTransitionTracker()
  const session = { id: 's' }
  tracker.record('s', 'dom', 'browser_screenshot', transitionVisual('https://a.test/old'))
  tracker.observe(session, transitionResult(1, 'dom'))
  tracker.record('s', 'docs-shot', 'browser_screenshot', transitionVisual('https://docs.google.com/document/d/d/edit'))
  tracker.observe(session, transitionResult(2, 'docs-shot'))
  tracker.record('s', 'docs-shot-2', 'browser_screenshot', transitionVisual('https://docs.google.com/document/d/d/edit'))
  tracker.observe(session, transitionResult(3, 'docs-shot-2'))
  tracker.record('s', 'docs-read', 'browser_docs_read', { ...transitionVisual('https://docs.google.com/document/d/d/edit'), reliableText: true })
  const transition = tracker.observe(session, transitionResult(4, 'docs-read'))
  assert.equal(transition.reason, 'text')
  const plan = planImageTransitionOffload([1, 2, 3].map(seq => ({ seq, liveIndexes: [0], context: tracker.contextFor('s', seq) })), transition, 2)
  assert.deepEqual(plan.targets, [{ seq: 1, imageIndexes: [0] }])
})


test('tab switches offload the old tab while retaining the destination tab history', async () => {
  const { createImageTransitionTracker, planImageTransitionOffload } = await import('../../lib/image-budget.js')
  const tracker = createImageTransitionTracker()
  const session = { id: 's' }
  tracker.record('s', 'a1', 'browser_screenshot', transitionVisual('https://a.test/old', 7))
  tracker.observe(session, transitionResult(1, 'a1'))
  tracker.record('s', 'b1', 'browser_screenshot', transitionVisual('https://b.test/current', 8))
  tracker.observe(session, transitionResult(2, 'b1'))
  tracker.record('s', 'a2', 'browser_screenshot', transitionVisual('https://a.test/old', 7))
  tracker.observe(session, transitionResult(3, 'a2'))
  tracker.record('s', 'switch', 'browser_switch_tab', transitionVisual('https://b.test/current', 8))
  const transition = tracker.observe(session, transitionResult(4, 'switch'))
  assert.equal(transition.reason, 'tab')
  const plan = planImageTransitionOffload([1, 2, 3, 4].map(seq => ({ seq, liveIndexes: [0], context: tracker.contextFor('s', seq) })), transition, 2)
  assert.deepEqual(plan.targets, [
    { seq: 1, imageIndexes: [0] },
    { seq: 3, imageIndexes: [0] },
  ])
})
