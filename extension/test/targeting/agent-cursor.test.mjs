import test from 'node:test'
import assert from 'node:assert/strict'
import { agentCursorPage, createAgentCursor } from '../../sidepanel/agent-cursor.js'

const KEY = '__crazyagentCursor'

class FakeStyle {
  constructor() { this.props = new Map() }

  set cssText(value) {
    this.props.clear()
    for (const declaration of String(value).split(';')) {
      const separator = declaration.indexOf(':')
      if (separator < 1) continue
      const name = declaration.slice(0, separator).trim()
      const raw = declaration.slice(separator + 1).trim()
      const important = /!important$/u.test(raw)
      this.props.set(name, { value: important ? raw.replace(/!important$/u, '').trim() : raw, priority: important ? 'important' : '' })
    }
  }

  get cssText() {
    return [...this.props].map(([name, { value, priority }]) => `${name}:${value}${priority ? '!important' : ''}`).join(';')
  }

  setProperty(name, value, priority = '') { this.props.set(name, { value: String(value), priority }) }
  getPropertyValue(name) { return this.props.get(name)?.value ?? '' }
  has(name) { return this.props.has(name) }

  get opacity() { return this.getPropertyValue('opacity') }
  set opacity(value) { this.setProperty('opacity', value) }
  get transition() { return this.getPropertyValue('transition') }
  set transition(value) { this.setProperty('transition', value) }
  get transform() { return this.getPropertyValue('transform') }
  set transform(value) { this.setProperty('transform', value) }
}

class FakeMatrix {
  constructor(value) {
    const match = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/u.exec(String(value))
    this.m41 = match ? Number(match[1]) : 0
    this.m42 = match ? Number(match[2]) : 0
  }
}

/**
 * Minimal page for `agentCursorPage`: a real shadow-root-less element tree, a
 * computed-style reader that reflects the inline styles, and a frame queue that
 * only commits when the test says so.
 */
function fakePage(t, { reduced = false, modal = false, hidden = false } = {}) {
  const previous = {
    document: globalThis.document,
    window: globalThis.window,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    DOMMatrixReadOnly: globalThis.DOMMatrixReadOnly,
    cursor: globalThis[KEY],
  }
  const popoverCalls = []
  const frames = []

  class FakeNode {
    constructor(tag) {
      this.tagName = tag
      this.style = new FakeStyle()
      this.children = []
      this.parentNode = null
      this.attributes = new Map()
      this.animations = []
    }

    setAttribute(name, value) { this.attributes.set(name, value) }
    getAttribute(name) { return this.attributes.get(name) ?? null }
    append(...nodes) { for (const node of nodes) this.appendChild(node) }
    appendChild(node) { node.parentNode = this; this.children.push(node); return node }
    attachShadow() { const root = new FakeNode('#shadow-root'); root.host = this; this.shadowRoot = root; return root }
    animate(keyframes, options) {
      const animation = { keyframes, options, onfinish: null, cancelled: false, cancel() { this.cancelled = true } }
      this.animations.push(animation)
      return animation
    }

    remove() {
      if (!this.parentNode) return
      this.parentNode.children = this.parentNode.children.filter(child => child !== this)
      this.parentNode = null
    }

    get isConnected() {
      let node = this
      while (node.parentNode) node = node.parentNode
      return node === documentElement
    }

    hidePopover() { popoverCalls.push('hide') }
    showPopover() { popoverCalls.push('show') }
  }

  const documentElement = new FakeNode('html')
  const page = {
    popoverCalls,
    committed: 0,
    get hidden() { return hidden },
    set hidden(value) { hidden = value },
    commitFrame() {
      page.committed += 1
      for (const callback of frames.splice(0, frames.length)) callback(page.committed)
    },
  }

  globalThis.document = {
    get hidden() { return hidden },
    set hidden(value) { hidden = value },
    documentElement,
    createElement: tag => new FakeNode(tag),
    createElementNS: (_namespace, tag) => new FakeNode(tag),
    querySelector: () => (modal ? { tagName: 'DIALOG' } : null),
  }
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: reduced }),
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.getComputedStyle = node => ({
    transform: node.style.has('transform') ? node.style.getPropertyValue('transform') : 'none',
    opacity: node.style.has('opacity') ? node.style.getPropertyValue('opacity') : '1',
    visibility: node.style.has('visibility') ? node.style.getPropertyValue('visibility') : 'visible',
    display: node.style.has('display') ? node.style.getPropertyValue('display') : 'block',
  })
  globalThis.DOMMatrixReadOnly = FakeMatrix
  globalThis.requestAnimationFrame = callback => { frames.push(callback); return frames.length }
  delete globalThis[KEY]

  t.after(() => {
    globalThis[KEY]?.dispose?.()
    delete globalThis[KEY]
    for (const [name, value] of Object.entries(previous)) {
      const key = name === 'cursor' ? KEY : name
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  })

  page.visibilityOf = node => globalThis.getComputedStyle(node).visibility
  page.host = () => globalThis[KEY]?.host
  return page
}

const tick = async (times = 4) => {
  for (let index = 0; index < times; index += 1) await new Promise(resolve => setImmediate(resolve))
}

function track(promise) {
  const state = { done: false, promise }
  promise.then(() => { state.done = true }, () => { state.done = true })
  return state
}

test('page-side hide() takes the whole host out of the paint and resolves only after a committed frame', async t => {
  const page = fakePage(t)
  const created = agentCursorPage('ensure')
  assert.equal(created.present, true)
  assert.equal(created.hostHidden, false)
  assert.equal(created.opacity, 0, 'the cursor starts invisible until its first frame')
  page.commitFrame()
  assert.equal(agentCursorPage('read').opacity, 1, 'the cursor fades in when nothing holds it hidden')
  const host = page.host()
  assert.equal(page.visibilityOf(host), 'visible')

  const hiding = track(agentCursorPage('hide'))
  // Applied before any await: no frame from here on can carry the cursor.
  assert.equal(page.visibilityOf(host), 'hidden')
  assert.equal(host.style.getPropertyValue('visibility'), 'hidden')
  assert.equal(globalThis[KEY].read().opacity, 0)
  await tick()
  assert.equal(hiding.done, false, 'hide must not resolve before a frame is committed')
  page.commitFrame()
  await tick()
  assert.equal(hiding.done, false, 'one frame only schedules the frame that follows it')
  page.commitFrame()
  const result = await hiding.promise
  assert.equal(result.hidden, 1)
  assert.equal(result.hostHidden, true)
  assert.equal(result.opacity, 0)
  assert.equal(page.visibilityOf(host), 'hidden')

  const shown = agentCursorPage('show')
  assert.equal(shown.hidden, 0)
  assert.equal(shown.hostHidden, false)
  assert.equal(page.visibilityOf(host), 'visible')
  assert.equal(shown.opacity, 1)
})

test('nothing re-shows the cursor while state.hidden is positive', async t => {
  const page = fakePage(t, { reduced: true, modal: true })
  agentCursorPage('ensure')
  page.commitFrame()
  const host = page.host()
  assert.equal(page.visibilityOf(host), 'visible')
  page.popoverCalls.length = 0

  const hiding = agentCursorPage('hide')
  page.commitFrame()
  page.commitFrame()
  await hiding
  assert.equal(page.visibilityOf(host), 'hidden')

  // A decorative glide, a top-layer raise, and an ensure all land while hidden.
  const moved = await agentCursorPage('move', { x: 400, y: 300 })
  assert.equal(moved.hostHidden, true)
  assert.equal(page.visibilityOf(host), 'hidden')
  assert.equal(moved.opacity, 0)
  const raised = agentCursorPage('ensure')
  assert.equal(raised.hostHidden, true)
  assert.equal(page.visibilityOf(host), 'hidden')
  assert.deepEqual(page.popoverCalls, ['hide'], 'hide() leaves the top layer and raise() must not re-enter it while hidden')
  page.commitFrame()
  assert.equal(globalThis[KEY].read().opacity, 0, 'no queued fade-in may run while hidden')

  assert.equal(agentCursorPage('show').hostHidden, false)
  assert.equal(page.visibilityOf(host), 'visible')
})

test('nested hide() calls stack on state.hidden and only the last show() restores the cursor', async t => {
  const page = fakePage(t)
  agentCursorPage('ensure')
  page.commitFrame()
  const host = page.host()

  const first = agentCursorPage('hide')
  const second = agentCursorPage('hide')
  page.commitFrame()
  page.commitFrame()
  const [firstResult, secondResult] = await Promise.all([first, second])
  // Both counts land before either read, so both hides report the stacked count.
  assert.equal(firstResult.hidden, 2)
  assert.equal(secondResult.hidden, 2)
  assert.equal(firstResult.hostHidden, true)
  assert.equal(agentCursorPage('read').hidden, 2)
  assert.equal(page.visibilityOf(host), 'hidden')

  const once = agentCursorPage('show')
  assert.equal(once.hidden, 1)
  assert.equal(once.hostHidden, true, 'one show of two must leave the host hidden')
  assert.equal(page.visibilityOf(host), 'hidden')
  assert.equal(once.opacity, 0)

  const twice = agentCursorPage('show')
  assert.equal(twice.hidden, 0)
  assert.equal(twice.hostHidden, false)
  assert.equal(page.visibilityOf(host), 'visible')
  assert.equal(twice.opacity, 1)

  const extra = agentCursorPage('show')
  assert.equal(extra.hidden, 0, 'an extra show never drives the counter negative')
  assert.equal(page.visibilityOf(host), 'visible')
})

test('a cursor created by a late command during a capture is born hidden', async t => {
  const page = fakePage(t)
  const hiding = agentCursorPage('hide')
  const host = page.host()
  assert.equal(page.visibilityOf(host), 'hidden')
  page.commitFrame()
  page.commitFrame()
  const result = await hiding
  assert.equal(result.hidden, 1)
  assert.equal(result.hostHidden, true)
  assert.equal(result.opacity, 0, 'the creation fade-in must not run while hidden')
  page.commitFrame()
  assert.equal(globalThis[KEY].read().opacity, 0)
})

test('a hidden document is hidden without waiting for a frame that will never come', async t => {
  const page = fakePage(t, { hidden: true })
  agentCursorPage('ensure')
  const result = await agentCursorPage('hide')
  assert.equal(result.hidden, 1)
  assert.equal(result.hostHidden, true)
  assert.equal(page.committed, 0, 'no frame is committed, so none is waited for')
  page.hidden = false
  assert.equal(agentCursorPage('show').hostHidden, false)
})

test('stop() still fades out and disposes the cursor', async t => {
  const page = fakePage(t)
  agentCursorPage('ensure')
  page.commitFrame()
  const host = page.host()
  assert.deepEqual(agentCursorPage('stop'), { ok: true, present: false })
  assert.equal(agentCursorPage('read').opacity, 0)
  await new Promise(resolve => setTimeout(resolve, 260))
  assert.equal(host.isConnected, false)
  assert.equal(globalThis[KEY], undefined)
})

test('whileHidden captures only after the host is hidden and a frame is committed', async t => {
  const page = fakePage(t)
  const commands = []
  const cursor = createAgentCursor({
    run: async (_id, func, args) => {
      commands.push(args[0])
      return func(...args)
    },
    activeTabId: async () => 7,
  })
  t.after(() => cursor.stop())
  cursor.start()
  await tick()
  commands.length = 0
  const host = page.host()
  assert.ok(host, 'the cursor exists before the capture')
  assert.equal(page.visibilityOf(host), 'visible')

  let started = false
  let duringCapture
  const pending = cursor.whileHidden(7, async () => {
    started = true
    const before = commands.length
    await cursor.follow()
    await cursor.moveTo(7, 100, 100)
    duringCapture = {
      visibility: page.visibilityOf(host),
      opacity: globalThis[KEY].read().opacity,
      frames: page.committed,
      commands: commands.slice(0, before),
      suppressed: commands.length - before,
    }
    return 'shot'
  })

  await tick()
  assert.equal(started, false, 'the capture must not start before the hidden frame is committed')
  assert.equal(page.visibilityOf(host), 'hidden', 'the host is hidden from the moment hide is sent')
  page.commitFrame()
  await tick()
  assert.equal(started, false, 'one frame is not yet a committed paint')
  page.commitFrame()
  assert.equal(await pending, 'shot')

  assert.equal(duringCapture.visibility, 'hidden')
  assert.equal(duringCapture.opacity, 0)
  assert.equal(duringCapture.frames, 2, 'the capture runs after a committed frame without the cursor')
  assert.deepEqual(duringCapture.commands, ['hide'])
  assert.equal(duringCapture.suppressed, 0, 'no cursor command may run while a capture holds it hidden')
  await tick()
  assert.deepEqual(commands.filter(command => command === 'show').length, 1, 'one show releases the one hide')
  assert.equal(page.visibilityOf(host), 'visible', 'the cursor comes back after the capture')
})

test('whileHidden re-hides when the hide response is lost and balances the shows', async t => {
  const commands = []
  let hides = 0
  const cursor = createAgentCursor({
    run: async (_id, _func, args) => {
      const [command] = args
      commands.push(command)
      if (command === 'hide') {
        hides += 1
        // The first hide is lost the way a SCRIPT_TIMEOUT loses it, after the
        // page had already shown the cursor again.
        if (hides === 1) throw new Error('SCRIPT_TIMEOUT')
        return { ok: true, present: true, hidden: 1, hostHidden: true, x: 10, y: 20 }
      }
      return { ok: true, present: true, hidden: 0, hostHidden: false, x: 10, y: 20 }
    },
    activeTabId: async () => 7,
  })
  cursor.start()
  await tick()
  commands.length = 0

  let captured = false
  const result = await cursor.whileHidden(7, async () => { captured = true; return 'shot' })
  assert.equal(result, 'shot')
  assert.equal(captured, true, 'a lost response is re-hidden, not captured over')
  assert.deepEqual(commands.slice(0, 3), ['hide', 'read', 'hide'])
  await tick()
  assert.equal(commands.filter(command => command === 'show').length, 2, 'one show per hide sent')
})

test('whileHidden refuses the capture when the page proves the cursor is still painted', async t => {
  const commands = []
  const cursor = createAgentCursor({
    run: async (_id, _func, args) => {
      const [command] = args
      commands.push(command)
      if (command === 'hide') throw new Error('SCRIPT_TIMEOUT')
      return { ok: true, present: true, hidden: 0, hostHidden: false, x: 10, y: 20 }
    },
    activeTabId: async () => 7,
  })
  cursor.start()
  await tick()
  commands.length = 0

  let captured = false
  await assert.rejects(
    cursor.whileHidden(7, async () => { captured = true; return 'shot' }),
    error => error.code === 'CURSOR_VISIBLE',
  )
  assert.equal(captured, false, 'a capture must never run over a painted cursor')
  await tick()
  assert.equal(commands.filter(command => command === 'hide').length, 3, 'the hide is retried before refusing')
  assert.equal(commands.filter(command => command === 'show').length, 3, 'every hide is still released')
})

test('whileHidden captures a page that has no cursor at all without retrying', async t => {
  const commands = []
  const cursor = createAgentCursor({
    run: async (_id, _func, args) => {
      const [command] = args
      commands.push(command)
      if (command === 'hide') throw new Error('SCRIPT_FAILED')
      return { ok: true, present: false }
    },
    activeTabId: async () => 7,
  })
  cursor.start()
  await tick()
  commands.length = 0

  assert.equal(await cursor.whileHidden(7, async () => 'shot'), 'shot')
  assert.deepEqual(commands.slice(0, 2), ['hide', 'read'], 'no cursor on the page proves nothing is painted')
  assert.equal(commands.filter(command => command === 'hide').length, 1)
})

test('whileHidden leaves an inactive cursor alone', async t => {
  const commands = []
  const cursor = createAgentCursor({
    run: async (_id, _func, args) => { commands.push(args[0]); return { ok: true, present: false } },
    activeTabId: async () => 7,
  })
  assert.equal(await cursor.whileHidden(7, async () => 'shot'), 'shot')
  assert.deepEqual(commands, [])
})

test('whileHidden accepts a page cursor from an older build that reports no hostHidden field', async t => {
  const commands = []
  const cursor = createAgentCursor({
    run: async (_id, _func, args) => {
      commands.push(args[0])
      return { ok: true, present: true, hidden: 1, x: 10, y: 20 }
    },
    activeTabId: async () => 7,
  })
  cursor.start()
  await tick()
  commands.length = 0

  assert.equal(await cursor.whileHidden(7, async () => 'shot'), 'shot')
  assert.deepEqual(commands.slice(0, 1), ['hide'], 'its own hide is proof enough to capture')
})

test('hide sets display:none + hidePopover and whileHidden fails closed on hide+read timeouts when a cursor is attached', async t => {
  // 1. Page-level hide removes host from layout and top-layer popover; show restores both.
  const page = fakePage(t)
  agentCursorPage('ensure')
  const host = page.host()
  const hiding = agentCursorPage('hide')
  assert.equal(host.style.getPropertyValue('display'), 'none')
  assert.equal(host.style.getPropertyValue('visibility'), 'hidden')
  assert.equal(page.popoverCalls.at(-1), 'hide')
  page.commitFrame()
  page.commitFrame()
  const hiddenState = await hiding
  assert.equal(hiddenState.hostHidden, true)
  agentCursorPage('show')
  assert.equal(host.style.getPropertyValue('display'), 'block')
  assert.equal(page.popoverCalls.at(-1), 'show')

  // 2. When a cursor is known attached on tab 7 and both hide + read time out, fail closed with CURSOR_VISIBLE.
  const commands = []
  const cursor = createAgentCursor({
    run: async (_id, _func, args) => {
      const [command] = args
      commands.push(command)
      if (command === 'ensure') return { ok: true, present: true, hidden: 0, hostHidden: false, x: 10, y: 20 }
      if (command === 'hide' || command === 'read') throw new Error('SCRIPT_TIMEOUT')
      return { ok: true, present: true, hidden: 0, hostHidden: false, x: 10, y: 20 }
    },
    activeTabId: async () => 7,
  })
  t.after(() => cursor.stop())
  cursor.start()
  await tick()
  commands.length = 0

  let captured = false
  await assert.rejects(
    cursor.whileHidden(7, async () => { captured = true; return 'shot' }),
    error => error.code === 'CURSOR_VISIBLE',
  )
  assert.equal(captured, false, 'must not capture over an attached cursor when hide+read time out')

  // 3. Per-tab serialization: an unawaited show from capture #1 finishes BEFORE capture #2's hide runs.
  const order = []
  let releaseFirstShow
  const serialized = createAgentCursor({
    run: async (_id, _func, args) => {
      const [command] = args
      order.push(`start:${command}`)
      if (command === 'show' && !releaseFirstShow) {
        await new Promise(resolve => { releaseFirstShow = resolve })
      }
      order.push(`end:${command}`)
      return { ok: true, present: true, hidden: command === 'hide' ? 1 : 0, hostHidden: command === 'hide', x: 10, y: 20 }
    },
    activeTabId: async () => 9,
  })
  t.after(() => serialized.stop())
  serialized.start()
  await tick()
  order.length = 0

  await serialized.whileHidden(9, async () => 'shot1')
  const secondCapture = serialized.whileHidden(9, async () => 'shot2')
  await tick()
  assert.equal(order.filter(e => e === 'start:hide').length, 1, 'second hide waits for first show to finish')
  releaseFirstShow()
  assert.equal(await secondCapture, 'shot2')
  assert.ok(order.indexOf('end:show') < order.lastIndexOf('start:hide'), 'show completed strictly before next hide started')
})

test('a burst of unawaited glides retargets the waiting glide instead of replaying each one', async t => {
  const sent = []
  const releases = []
  const cursor = createAgentCursor({
    run: async (_id, _func, args) => {
      const [command, options] = args
      if (command !== 'move') return { ok: true, present: true }
      sent.push({ x: options.x, y: options.y, press: options.press })
      await new Promise(resolve => releases.push(resolve))
      return { ok: true, present: true, x: options.x, y: options.y }
    },
    activeTabId: async () => 7,
  })
  t.after(() => cursor.stop())
  cursor.start()
  await tick()

  const first = cursor.moveTo(7, 10, 10)
  await tick()
  assert.deepEqual(sent, [{ x: 10, y: 10, press: false }], 'the first glide is in flight')
  const burst = [
    cursor.moveTo(7, 20, 20, { press: true }),
    cursor.moveTo(7, 30, 30),
    cursor.moveTo(7, 40, 40),
  ]
  await tick()
  assert.equal(sent.length, 1, 'nothing else is sent while a glide is in flight')
  releases.shift()()
  await first
  await tick()
  assert.deepEqual(sent.slice(1), [{ x: 40, y: 40, press: true }], 'the waiting glide jumps to the newest point and keeps a requested press')
  releases.shift()()
  await Promise.all(burst)
  assert.equal(sent.length, 2, 'four rapid clicks cost two glides, not four')

  const later = cursor.moveTo(7, 50, 50)
  await tick()
  assert.deepEqual(sent.at(-1), { x: 50, y: 50, press: false }, 'a glide after the burst queues normally')
  releases.shift()()
  await later
})
