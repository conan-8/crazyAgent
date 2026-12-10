import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BATCH_SETTLE_MAX_MS,
  BATCH_SETTLE_QUIET_MS,
  execute,
  settleQuietWindowPage,
} from '../../sidepanel/browser.js'
import { parseDragArgs } from '../../sidepanel/drag.js'

let nextTabId = 100

function chromeEvent() {
  const listeners = new Set()
  return {
    addListener: listener => listeners.add(listener),
    removeListener: listener => listeners.delete(listener),
    emit: (...args) => { for (const listener of [...listeners]) listener(...args) },
  }
}

function fakeBrowser(t, options = {}) {
  const previousChrome = globalThis.chrome
  const previousCreateImageBitmap = globalThis.createImageBitmap
  const tab = {
    id: nextTabId++,
    windowId: 1,
    index: 0,
    active: true,
    title: options.title ?? 'Batch fixture',
    url: options.url ?? 'https://example.test/ready',
    status: 'complete',
  }
  const metrics = () => ({
    title: tab.title,
    url: tab.url,
    timeOrigin: 1_700_000_000_000,
    readyState: 'complete',
    surfaces: options.surfaces ?? [],
    viewport: { width: 800, height: 600, dpr: 1 },
    scroll: { x: 0, y: 0, maxX: 0, maxY: 0, container: 'document', pageHeight: 600, pageWidth: 800, atTop: true, atBottom: true },
    fingerprint: { url: tab.url, title: tab.title, scrollX: 0, scrollY: 0, textLen: 0, active: '', layout: [] },
  })
  const fake = {
    tab,
    mutations: 0,
    captures: 0,
    scriptCalls: [],
    conditionResults: [...(options.conditionResults ?? [])],
    conditionDefault: options.conditionDefault ?? true,
  }
  globalThis.createImageBitmap = async () => ({ width: 640, height: 360, close: () => {} })
  globalThis.chrome = {
    windows: { getCurrent: async () => ({ id: 1 }), update: async () => {} },
    tabs: {
      query: async () => [{ ...tab }],
      get: async () => ({ ...tab }),
      captureVisibleTab: async () => {
        fake.captures += 1
        return 'data:image/jpeg;base64,dW51c2Vk'
      },
      onUpdated: chromeEvent(),
      onRemoved: chromeEvent(),
    },
    webNavigation: { getAllFrames: async () => [{ frameId: 0 }] },
    scripting: {
      executeScript: async request => {
        const name = request.func?.name
        fake.scriptCalls.push({ name, args: request.args })
        if (name === 'waitForConditionsPage') {
          const found = fake.conditionResults.length > 0 ? fake.conditionResults.shift() : fake.conditionDefault
          return [{ result: typeof found === 'object' ? found : { found, elapsedMs: 1 } }]
        }
        if (name === 'settleQuietWindowPage') {
          if (options.settleUnavailable) throw new Error('page script unavailable')
          return [{ result: { settled: options.settleResult ?? true, waitedMs: 5 } }]
        }
        if (name === 'syntheticKeyPage') {
          fake.mutations += 1
          options.afterAction?.(fake)
          return [{ result: { dispatched: true } }]
        }
        if (name === 'pageMetrics') return [{ result: metrics() }]
        if (name === 'labelPage') {
          const labels = typeof options.labels === 'function' ? options.labels(fake) : options.labels ?? []
          return [{ result: { ...metrics(), labels, knownLabels: labels } }]
        }
        if (name === 'batchLabelPreflightProbe') {
          const labels = typeof options.labels === 'function' ? options.labels(fake) : options.labels ?? []
          return [{ result: request.args[0].map(localId => ({
            localId,
            status: (options.detachedLabels ?? []).includes(localId) ? 'detached' : labels.some(label => label.id === localId) ? 'attached' : 'unknown',
          })) }]
        }
        if (name === 'selectOption' && options.selectOption) {
          fake.mutations += 1
          return [{ result: options.selectOption }]
        }
        if (name === 'waitForPaint' || name === 'waitInPage') return [{ result: {} }]
        throw new Error(`unexpected page function ${name}`)
      },
    },
    debugger: {
      attach: async () => {
        if (!options.enableDebugger) throw new Error('debugger unavailable')
      },
      detach: async () => {},
      onEvent: chromeEvent(),
      onDetach: chromeEvent(),
      sendCommand: async (_target, method, params) => {
        options.onDebuggerCommand?.(method, params)
      },
    },
  }
  if (options.onDragProbe) {
    const origExec = globalThis.chrome.scripting.executeScript
    globalThis.chrome.scripting.executeScript = async request => {
      const name = request.func?.name
      if (name === 'dragProbe') {
        fake.scriptCalls.push({ name, args: request.args })
        return [{ result: options.onDragProbe(request.args[0]) }]
      }
      if (name === 'dragCursorTarget') return [{ result: null }]
      return origExec(request)
    }
  }
  fake.onUpdated = globalThis.chrome.tabs.onUpdated
  t.after(() => {
    globalThis.chrome = previousChrome
    globalThis.createImageBitmap = previousCreateImageBitmap
  })
  return fake
}

const keyAction = (args = {}) => ({ op: 'press_key', args: { key: 'Enter', ...args } })

test('batch settles after the last action and before the single final view', async t => {
  const fake = fakeBrowser(t)
  const result = await execute('batch', { view: 'none', actions: [keyAction()] }, {})

  assert.equal(result.batch.ok, true)
  assert.equal(result.batch.settle.settled, true)
  assert.ok(Number.isFinite(result.batch.settle.waitedMs))
  const calls = fake.scriptCalls.map(call => call.name)
  const settleAt = calls.indexOf('settleQuietWindowPage')
  const actionAt = calls.indexOf('syntheticKeyPage')
  assert.ok(actionAt >= 0 && settleAt > actionAt, `settle must run after the last action, saw ${JSON.stringify(calls)}`)
})

test('batch reports an unobserved settle instead of claiming one, and still returns its view', async t => {
  const fake = fakeBrowser(t, { settleUnavailable: true })
  const result = await execute('batch', { view: 'none', actions: [keyAction()] }, {})

  assert.equal(result.batch.ok, true)
  assert.equal(result.batch.settle.settled, false)
  assert.equal(result.batch.settle.reason, 'settle-unavailable')
  assert.equal(result.view, 'none')
  assert.equal(fake.mutations, 1, 'a settle that could not run must not undo or repeat the action')
})

test('batch waits for a navigation the last action started before capturing', async t => {
  const fake = fakeBrowser(t, {
    afterAction: current => {
      current.tab.status = 'loading'
      setTimeout(() => {
        current.tab.status = 'complete'
        current.onUpdated.emit(current.tab.id, { status: 'complete' })
      }, 20)
    },
  })
  const navigated = await execute('batch', { view: 'none', actions: [keyAction()] }, {})

  assert.equal(navigated.batch.ok, true)
  assert.ok(
    Number.isFinite(navigated.batch.settle.navigationWaitedMs),
    'a tab the last action left loading must be waited for, not captured mid-load',
  )
  assert.equal(fake.tab.status, 'complete')
})

test('batch skips the settle when no action dispatched input', async t => {
  const fake = fakeBrowser(t)
  const result = await execute('batch', { view: 'none', actions: [{ op: 'click', args: { label: 99, before: { ms: 0 } } }] }, {})

  assert.equal(result.batch.ok, false)
  assert.equal(result.actions[0].attempted, false)
  assert.equal(result.batch.settle.reason, 'no-input-dispatched')
  assert.equal(fake.scriptCalls.filter(call => call.name === 'settleQuietWindowPage').length, 0)
})

test('batch pre-flight rejects an unknown later label before step 1 dispatches', async t => {
  const fake = fakeBrowser(t)
  await assert.rejects(execute('batch', {
    view: 'none',
    actions: [keyAction(), keyAction(), { op: 'click', args: { label: 99 } }],
  }, {}), error => error.code === 'BATCH_PRECONDITION_FAILED'
    && error.attempted === false
    && error.mutationPossible === false
    && /action 3 click label 99/u.test(error.message))

  assert.equal(fake.mutations, 0)
  assert.equal(fake.captures, 0)
  assert.equal(fake.scriptCalls.some(call => call.name === 'syntheticKeyPage'), false)
})

test('batch pre-flight rejects a detached later label before step 1 dispatches', async t => {
  const fake = fakeBrowser(t, {
    labels: [{ id: 7, tag: 'button', role: 'button', text: 'Detached' }],
    detachedLabels: [7],
  })
  await execute('snapshot', { detail: 'normal' }, {})
  const captures = fake.captures
  await assert.rejects(execute('batch', {
    view: 'none',
    actions: [keyAction(), { op: 'click', args: { label: 7 } }],
  }, {}), error => error.code === 'BATCH_PRECONDITION_FAILED'
    && error.attempted === false
    && error.mutationPossible === false
    && /action 2 click label 7 is detached/u.test(error.message))

  assert.equal(fake.mutations, 0)
  assert.equal(fake.captures, captures)
})

test('batch pre-flight permits a before-guarded dynamic label to resolve at its step', async t => {
  const fake = fakeBrowser(t, {
    labels: current => current.mutations > 0 ? [{ id: 99, tag: 'select', role: 'combobox', text: 'Dynamic choices' }] : [],
    selectOption: { ok: true, previousValue: 'One', selected: { value: 'Two', text: 'Two' }, selectedIndex: 1 },
  })
  const result = await execute('batch', {
    view: 'none',
    actions: [keyAction(), { op: 'select_option', args: { label: 99, option: 'Two', before: { text: 'Dynamic choices', ms: 0 } } }],
  }, {})

  assert.equal(result.batch.ok, true, JSON.stringify({ batch: result.batch, actions: result.actions }))
  assert.equal(result.actions[1].selected.value, 'Two')
  assert.equal(fake.mutations, 2, 'the first action and newly labelled selection each ran once')
  assert.equal(fake.scriptCalls.filter(call => call.name === 'labelPage').length, 1, 'the guarded label step refreshed labels after its wait')
})

test('batch rejects wrong or ambiguous dynamic labels instead of guessing after relabeling', async t => {
  for (const labels of [
    [{ id: 99, tag: 'select', role: 'combobox', text: 'Other control' }],
    [{ id: 99, tag: 'select', role: 'combobox', text: 'Dynamic choices' }, { id: 100, tag: 'select', role: 'combobox', text: 'Dynamic choices duplicate' }],
  ]) {
    const fake = fakeBrowser(t, {
      labels: current => current.mutations > 0 ? labels : [],
      selectOption: { ok: true, previousValue: 'One', selected: { value: 'Two', text: 'Two' }, selectedIndex: 1 },
    })
    const result = await execute('batch', {
      view: 'none', stop_on_error: false,
      actions: [keyAction(), { op: 'select_option', args: { label: 99, option: 'Two', before: { text: 'Dynamic choices', ms: 0 } } }],
    }, {})
    assert.equal(result.batch.ok, false)
    assert.equal(result.actions[1].error.code, 'BATCH_PRECONDITION_FAILED')
    assert.equal(result.actions[1].attempted, false)
    assert.equal(result.actions[1].mutationPossible, false)
    assert.match(result.actions[1].error.message, /did not resolve to one current label uniquely identified/u)
    assert.equal(fake.mutations, 1, 'the first step ran but the unresolved dynamic selection did not')
    assert.equal(fake.scriptCalls.filter(call => call.name === 'selectOption').length, 0)
  }
})

test('canvas batch key input does not turn unmeasured pixels into no visible change', async t => {
  fakeBrowser(t, { enableDebugger: true, surfaces: [{ kind: 'canvas', x: 0, y: 0, w: 800, h: 600 }] })
  const result = await execute('batch', { view: 'none', actions: [keyAction({ key: 'a' })] }, {})
  assert.equal(result.batch.ok, true)
  assert.equal(result.actions[0].changed, null)
  assert.equal(result.actions[0].observed, 'unknown')
})

test('guarded batch pre-input refusals stay attempted:false and dispatch nothing', async t => {
  const fake = fakeBrowser(t)
  const result = await execute('batch', {
    view: 'none',
    actions: [
      { op: 'click', args: { label: 99, before: { ms: 0 } } },
      keyAction({ after: { ms: 0 } }),
    ],
  }, {})

  assert.equal(result.batch.ok, false)
  assert.equal(result.batch.stoppedEarly, true)
  assert.equal(result.batch.executed, 1)
  assert.equal(result.actions[0].error.code, 'UNKNOWN_LABEL')
  assert.equal(result.actions[0].before.found, true)
  assert.equal(result.actions[0].attempted, false, 'a refusal before input must not claim an attempt')
  assert.equal(result.actions[0].mutationPossible, false, 'a refusal before input cannot have mutated the page')
  assert.equal(fake.mutations, 0)
  assert.equal(fake.captures, 0)
})

test('an aborted command stops a batch between actions', async t => {
  const fake = fakeBrowser(t)
  const controller = new AbortController()
  const originalExecuteScript = globalThis.chrome.scripting.executeScript
  globalThis.chrome.scripting.executeScript = async request => {
    const result = await originalExecuteScript(request)
    if (request.func?.name === 'waitForConditionsPage') controller.abort()
    return result
  }
  await assert.rejects(execute('batch', {
    view: 'none',
    actions: [
      { op: 'wait_for', args: { url: '/ready', ms: 0 } },
      keyAction({ before: { ms: 0 } }),
    ],
  }, {}, { signal: controller.signal }), error => error.code === 'COMMAND_ABORTED')

  assert.equal(fake.scriptCalls.filter(call => call.name === 'waitForConditionsPage').length, 1)
  assert.equal(fake.mutations, 0, 'the second action must not dispatch input after the abort')
  assert.equal(fake.captures, 0, 'an aborted batch must not capture another view')
})

test('batch guards run around dispatch with successful outcomes and one final view', async t => {
  const fake = fakeBrowser(t)
  const result = await execute('batch', {
    view: 'full',
    actions: [keyAction({
      before: { text: 'Ready', timeout_ms: 1000 },
      after: { url: '/ready', idle: false, timeout_ms: 1000 },
    })],
  }, {})

  assert.equal(result.batch.ok, true)
  assert.equal(result.view, 'full')
  assert.equal(fake.mutations, 1)
  assert.equal(fake.captures, 1)
  assert.equal(result.actions[0].attempted, true)
  assert.equal(result.actions[0].mutationPossible, true)
  assert.equal(result.actions[0].before.found, true)
  assert.equal(result.actions[0].before.timedOut, false)
  assert.deepEqual(result.actions[0].before.conditions, { text: 'Ready' })
  assert.equal(result.actions[0].after.found, true)
  assert.deepEqual(result.actions[0].after.conditions, { url: '/ready' })
  assert.equal(result.actions[0].pressed.key, 'Enter')
})

test('batch precondition timeout prevents dispatch and stops with stop_on_error false', async t => {
  const fake = fakeBrowser(t, { conditionResults: [false], conditionDefault: false })
  const result = await execute('batch', {
    view: 'none',
    stop_on_error: false,
    actions: [keyAction({ before: { text: 'Never', timeout_ms: 1000 } }), keyAction()],
  }, {})

  assert.equal(result.batch.ok, false)
  assert.equal(result.batch.stoppedEarly, true)
  assert.equal(result.batch.executed, 1)
  assert.equal(result.actions[0].error.code, 'BATCH_PRECONDITION_FAILED')
  assert.equal(result.actions[0].attempted, false)
  assert.equal(result.actions[0].mutationPossible, false)
  assert.equal(result.actions[0].before.timedOut, true)
  assert.equal(fake.mutations, 0)
  assert.equal(fake.captures, 0)
})

test('batch postcondition timeout reports mutation risk and stops with stop_on_error false', async t => {
  const fake = fakeBrowser(t, { conditionResults: [false], conditionDefault: false })
  const result = await execute('batch', {
    view: 'none',
    stop_on_error: false,
    actions: [keyAction({ after: { text: 'Never', timeout_ms: 1000 } }), keyAction()],
  }, {})

  assert.equal(result.batch.ok, false)
  assert.equal(result.batch.stoppedEarly, true)
  assert.equal(result.batch.executed, 1)
  assert.equal(result.actions[0].error.code, 'BATCH_POSTCONDITION_FAILED')
  assert.match(result.actions[0].error.message, /blind retry is unsafe/u)
  assert.equal(result.actions[0].attempted, true)
  assert.equal(result.actions[0].mutationPossible, true)
  assert.equal(result.actions[0].after.timedOut, true)
  assert.equal(result.actions[0].pressed.key, 'Enter')
  assert.equal(fake.mutations, 1)
  assert.equal(fake.captures, 0)
})

test('never-observed disappearance guards stop both before and after without replay', async t => {
  for (const phase of ['before', 'after']) {
    const fake = fakeBrowser(t, { conditionResults: [{
      found: false, status: 'not-observed', goneState: { observed: false }, elapsedMs: 1_500,
    }] })
    const result = await execute('batch', {
      view: 'none', stop_on_error: false,
      actions: [keyAction({ [phase]: { text: 'Loading', gone: true } }), keyAction()],
    }, {})
    assert.equal(result.batch.ok, false)
    assert.equal(result.batch.stoppedEarly, true)
    assert.equal(result.actions[0][phase].status, 'not-observed')
    assert.equal(result.actions[0][phase].timedOut, false, 'unsatisfied is not necessarily a timeout')
    assert.equal(result.actions[0].error.code, phase === 'before' ? 'BATCH_PRECONDITION_FAILED' : 'BATCH_POSTCONDITION_FAILED')
    assert.match(result.actions[0].error.message, /never observed/)
    assert.equal(result.actions[0].attempted, phase === 'after')
    assert.equal(result.actions[0].mutationPossible, phase === 'after')
    assert.equal(fake.mutations, phase === 'after' ? 1 : 0)
  }
})

test('batch validates every guard before the first action or condition wait', async t => {
  const fake = fakeBrowser(t)
  await assert.rejects(execute('batch', {
    view: 'none',
    actions: [keyAction(), keyAction({ after: { url: '/ready', view: 'none' } })],
  }, {}), error => error.code === 'BAD_WAIT' && /action 2 after/u.test(error.message))

  assert.equal(fake.mutations, 0)
  assert.equal(fake.scriptCalls.length, 0)
  assert.equal(fake.captures, 0)
})

test('batch rejects a live-shaped malformed nested argument key before any activity', async t => {
  const fake = fakeBrowser(t)
  const malformedKey = 'value\\"},{"before":{"text":"{{DSML_PLACEHOLDER}}"}'
  await assert.rejects(execute('batch', {
    view: 'full',
    actions: [keyAction(), keyAction({ nested: [{ [malformedKey]: 'value' }] })],
  }, {}), error => error.code === 'BAD_BATCH'
    && /action 2/u.test(error.message)
    && /malformed key/u.test(error.message)
    && /no actions ran/u.test(error.message))

  assert.equal(fake.mutations, 0)
  assert.equal(fake.scriptCalls.length, 0)
  assert.equal(fake.captures, 0)
})

test('batch accepts valid nested guards and DSML-looking user text values', async t => {
  const fake = fakeBrowser(t)
  const userText = 'ordinary {{DSML_PLACEHOLDER}} text with \\ and {"before":true}'
  const result = await execute('batch', {
    view: 'none',
    actions: [{
      op: 'wait_for',
      args: {
        text: userText,
        before: { text: userText, ms: 0 },
        after: { url: '/ready', ms: 0 },
      },
    }],
  }, {})

  assert.equal(result.batch.ok, true)
  assert.equal(result.actions[0].waited.conditions.text, userText)
  assert.equal(result.actions[0].before.conditions.text, userText)
  assert.equal(result.actions[0].after.conditions.url, '/ready')
  assert.equal(fake.scriptCalls.filter(call => call.name === 'waitForConditionsPage').length, 3)
  assert.equal(fake.captures, 0)
})

test('standalone wait_for defaults omitted view to compact (or full after navigation) and supports explicit views', async t => {
  const fake = fakeBrowser(t)
  const omitted = await execute('wait_for', { url: '/ready' }, {})
  assert.equal(omitted.view, 'compact')
  assert.equal(omitted.screenshotSkipped, true)
  assert.equal(omitted.waited.found, true)
  assert.equal(fake.captures, 0)

  const full = await execute('wait_for', { url: '/ready', view: 'full' }, {})
  assert.equal(full.view, 'full')
  assert.equal(full.waited.found, true)
  assert.equal(fake.captures, 1)

  const compact = await execute('wait_for', { url: '/ready', view: 'compact' }, {})
  assert.equal(compact.view, 'compact')
  assert.equal(compact.screenshotSkipped, true)
  assert.equal(fake.captures, 1)

  const none = await execute('wait_for', { url: '/ready', view: 'none' }, {})
  assert.equal(none.view, 'none')
  assert.equal(none.screenshotSkipped, true)
  assert.equal(none.image, undefined)
  assert.equal(fake.captures, 1)

  const auto = await execute('wait_for', { url: '/ready', view: 'auto' }, {})
  assert.equal(auto.view, 'compact')
  assert.equal(fake.captures, 1)

  const navFake = fakeBrowser(t, { conditionResults: [false, true] })
  const origGet = globalThis.chrome.tabs.get
  globalThis.chrome.tabs.get = async id => {
    navFake.tab.url = 'https://example.test/next'
    return origGet(id)
  }
  const navigated = await execute('wait_for', { url: '/next' }, {})
  assert.equal(navigated.view, 'full')
  assert.equal(navigated.waited.navigatedDuringWait?.to, 'https://example.test/next')
  assert.equal(navFake.captures, 1)
})

test('navigate accepts history new_tab false without creating a tab', async t => {
  const fake = fakeBrowser(t, { enableDebugger: true })
  const calls = []
  for (const [method, history] of [['goBack', 'back'], ['goForward', 'forward'], ['reload', 'reload']]) {
    globalThis.chrome.tabs[method] = async id => {
      assert.equal(id, fake.tab.id)
      calls.push(history)
      fake.tab.url = `https://example.test/${history}-${calls.length}`
    }
  }
  globalThis.chrome.tabs.create = async args => { calls.push('create'); fake.tab.url = args.url; return { ...fake.tab } }
  globalThis.chrome.tabs.update = async (id, args) => { assert.equal(id, fake.tab.id); calls.push('update'); fake.tab.url = args.url; return { ...fake.tab } }
  for (const history of ['back', 'forward', 'reload']) {
    for (const extra of [{}, { new_tab: false }]) {
      const count = calls.length
      const value = await execute('navigate', { history, ...extra }, {})
      assert.deepEqual(calls.slice(count), [history])
      assert.equal(value.navigated.history, history)
      assert.equal(value.navigated.newTab, false)
    }
  }
  for (const new_tab of [false, true]) {
    const count = calls.length
    const value = await execute('navigate', { url: 'https://example.test/destination', new_tab }, {})
    assert.deepEqual(calls.slice(count), [new_tab ? 'create' : 'update'])
    assert.equal(value.navigated.newTab, new_tab)
  }
})

test('navigate refuses malformed defaults and conflicting targets before input', async t => {
  const fake = fakeBrowser(t, { enableDebugger: true })
  const mutations = []
  for (const method of ['goBack', 'goForward', 'reload', 'update', 'create']) {
    globalThis.chrome.tabs[method] = async () => { mutations.push(method); throw new Error('unexpected navigation') }
  }
  const invalid = [
    {}, { new_tab: false }, { url: 'not a url' }, { url: 'ftp://example.test' }, { history: 'sideways' },
    ...['back', 'forward', 'reload'].map(history => ({ history, new_tab: true })),
    ...[null, '', 'false', 'true', 0, 1, [], {}].flatMap(new_tab => [
      { history: 'back', new_tab }, { url: 'https://example.test', new_tab },
    ]),
    ...[null, '', 0, false, [], ['back'], {}, { toString: () => 'back' }].flatMap(value => [
      { history: value, new_tab: false }, { url: value, new_tab: false },
      { url: value, history: 'back', new_tab: false }, { url: 'https://example.test', history: value, new_tab: false },
    ]),
    { url: ['https://example.test'], new_tab: false },
    { url: { toString: () => 'https://example.test' }, new_tab: false },
    { url: 'https://example.test', history: 'back', new_tab: false },
  ]
  for (const args of invalid) {
    await assert.rejects(execute('navigate', args, {}), error => ['BAD_NAVIGATE', 'BAD_URL'].includes(error.code), JSON.stringify(args))
    assert.deepEqual(mutations, [], `invalid navigation dispatched input: ${JSON.stringify(args)}`)
  }
  assert.equal(fake.scriptCalls.length, 0)
  assert.equal(fake.captures, 0)
})

test('standalone wait_for rejects unknown fields and invalid views before page access', async t => {
  const fake = fakeBrowser(t)
  // An empty text is a no-op field, not an error: it must not reject a wait that
  // carries another condition, but it must not count as a condition either.
  await assert.rejects(execute('wait_for', { text: '' }, {}), error => error.code === 'BAD_WAIT' && /at least one of/u.test(error.message))
  await assert.rejects(execute('wait_for', { url: '' }, {}), error => error.code === 'BAD_WAIT' && /non-empty/u.test(error.message))
  await assert.rejects(execute('wait_for', { url: '/ready', surprise: true }, {}), error => error.code === 'BAD_WAIT')
  for (const view of ['fresh', null]) {
    await assert.rejects(execute('wait_for', { url: '/ready', view }, {}), error => error.code === 'BAD_VIEW')
  }
  assert.equal(fake.scriptCalls.length, 0)
  assert.equal(fake.captures, 0)
})

test('canvas editors retain batch restrictions before guards or dispatch', async t => {
  const fake = fakeBrowser(t, { url: 'https://docs.google.com/document/d/abc/edit' })
  await assert.rejects(execute('batch', {
    view: 'none',
    actions: [keyAction({ before: { ms: 0 } }), keyAction()],
  }, {}), error => error.code === 'CANVAS_BATCH_UNSUPPORTED')
  assert.equal(fake.mutations, 0)
  assert.equal(fake.scriptCalls.length, 0)
  assert.equal(fake.captures, 0)
})

test('standalone wait_for forces a full view on known canvas editors', async t => {
  const fake = fakeBrowser(t, { url: 'https://docs.google.com/document/d/abc/edit' })
  const result = await execute('wait_for', { url: '/edit', view: 'none' }, {})
  assert.equal(result.view, 'full')
  assert.equal(fake.captures, 1)
  assert.equal(result.waited.found, true)
})

test('read-only canvas batches allow guards but still finish with one full view', async t => {
  const fake = fakeBrowser(t, { url: 'https://docs.google.com/document/d/abc/edit' })
  const result = await execute('batch', {
    view: 'none',
    actions: [
      { op: 'wait_for', args: { url: '/edit', before: { ms: 0 }, after: { ms: 0 } } },
      { op: 'wait_for', args: { ms: 0 } },
    ],
  }, {})
  assert.equal(result.batch.ok, true)
  assert.equal(result.actions[0].before.found, true)
  assert.equal(result.actions[0].after.found, true)
  assert.equal(result.view, 'full')
  assert.equal(fake.captures, 1)
})

test('batch supports multiple op:"drag" actions with one final screenshot and fails closed on DRAG_NO_EFFECT or Docs', async t => {
  let dragNoEffectOnSecond = false
  let afterCount = 0
  const fake = fakeBrowser(t, {
    enableDebugger: true,
    onDragProbe: req => {
      if (req.phase === 'prepare') {
        const isSrc = req.side === 'source'
        return {
          ok: true,
          x: req.x,
          y: req.y,
          coordinateSpace: 'top',
          viewport: { width: 800, height: 600 },
          target: { id: `${req.side}-id`, tag: 'div', text: isSrc ? 'Port A' : 'Port B', native: false, surface: null },
          before: isSrc
            ? { connected: true, parent: 'p', index: 0, bounds: { left: 10, top: 10, right: 30, bottom: 30, width: 20, height: 20 }, value: { measured: false }, ariaValueNow: { measured: false }, selection: { measured: true, collapsed: true }, svg: { measured: true, signature: 's0' } }
            : { connected: true, children: { measured: true, signature: '[]', truncated: false }, text: { measured: true, signature: '{"length":6,"text":"Port B"}', truncated: false } },
        }
      }
      if (req.phase === 'revalidate') return { ok: true }
      if (req.phase === 'after') {
        afterCount += 1
        const unchanged = dragNoEffectOnSecond && afterCount >= 2
        return {
          ok: true,
          source: { connected: true, parent: 'p', index: 0, bounds: { left: 10, top: 10, right: 30, bottom: 30, width: 20, height: 20 }, value: { measured: false }, ariaValueNow: { measured: false }, selection: { measured: true, collapsed: true }, svg: { measured: true, signature: unchanged ? 's0' : `s${afterCount}` } },
          destination: { connected: true, children: { measured: true, signature: '[]', truncated: false }, text: { measured: true, signature: '{"length":6,"text":"Port B"}', truncated: false } },
        }
      }
      return { ok: true }
    },
  })

  await execute('snapshot', { detail: 'normal' }, {})
  const okBatch = await execute('batch', {
    view: 'full',
    actions: [
      { op: 'drag', args: { x: 100, y: 100, to_x: 200, to_y: 200, space: 'css', hold_ms: 0, settle_ms: 0 } },
      { op: 'drag', args: { x: 250, y: 100, to_x: 350, to_y: 200, space: 'css', hold_ms: 0, settle_ms: 0 } },
    ],
  }, {})
  assert.equal(okBatch.batch.ok, true)
  assert.equal(okBatch.batch.succeeded, 2)
  assert.equal(fake.captures, 2, 'initial snapshot + 1 final batch screenshot only')
  assert.equal(okBatch.actions[0].changed, true)
  assert.deepEqual(okBatch.actions[0].signals, ['svg-changed'])

  afterCount = 0
  dragNoEffectOnSecond = true
  const stopped = await execute('batch', {
    view: 'full',
    actions: [
      { op: 'drag', args: { x: 100, y: 100, to_x: 200, to_y: 200, space: 'css', hold_ms: 0, settle_ms: 0 } },
      { op: 'drag', args: { x: 250, y: 100, to_x: 350, to_y: 200, space: 'css', hold_ms: 0, settle_ms: 0 } },
      { op: 'drag', args: { x: 400, y: 100, to_x: 450, to_y: 200, space: 'css', hold_ms: 0, settle_ms: 0 } },
    ],
  }, {})
  assert.equal(stopped.batch.ok, false)
  assert.equal(stopped.batch.stoppedEarly, true)
  assert.equal(stopped.batch.failedIndex, 2)
  assert.equal(stopped.batch.executed, 2)
  assert.equal(stopped.actions[1].error.code, 'DRAG_NO_EFFECT')
  assert.equal(stopped.actions[1].attempted, true)
  assert.equal(stopped.actions[1].mutationPossible, true)
  assert.equal(stopped.actions[1].drag?.source?.text, 'Port A')
  assert.equal(stopped.actions[1].drag?.destination?.text, 'Port B')

  const docsFake = fakeBrowser(t, { url: 'https://docs.google.com/document/d/abc/edit' })
  await assert.rejects(execute('batch', {
    view: 'none',
    actions: [
      { op: 'drag', args: { x: 10, y: 10, to_x: 20, to_y: 20, space: 'css' } },
      { op: 'drag', args: { x: 30, y: 10, to_x: 40, to_y: 20, space: 'css' } },
    ],
  }, {}), error => error.code === 'CANVAS_BATCH_UNSUPPORTED')
  assert.equal(docsFake.captures, 0)
})

test('batch keeps only the final listOrder for repeated drags in one container', async t => {
  let afterCount = 0
  fakeBrowser(t, {
    enableDebugger: true,
    onDragProbe: req => {
      if (req.phase === 'prepare') {
        return {
          ok: true,
          x: req.x,
          y: req.y,
          viewport: { width: 800, height: 600 },
          target: { tag: 'li', text: req.side, native: false, surface: null },
          before: req.side === 'source'
            ? { connected: true, parent: 'list', index: 0, bounds: { left: 10, top: 10, right: 30, bottom: 30, width: 20, height: 20 }, value: { measured: false }, ariaValueNow: { measured: false }, selection: { measured: true, collapsed: true } }
            : { connected: true, children: { measured: true, signature: '[]', truncated: false }, text: { measured: true, signature: 'destination', truncated: false } },
        }
      }
      if (req.phase === 'after') {
        afterCount += 1
        return {
          ok: true,
          source: { connected: true, parent: 'list', index: 1, bounds: { left: 10, top: 10, right: 30, bottom: 30, width: 20, height: 20 }, value: { measured: false }, ariaValueNow: { measured: false }, selection: { measured: true, collapsed: true } },
          destination: { connected: true, children: { measured: true, signature: '[]', truncated: false }, text: { measured: true, signature: 'destination', truncated: false } },
          listOrder: {
            containerId: 'list',
            container: 'ul',
            items: [
              { index: 1, localId: 11, tag: 'li', text: `Order ${afterCount} A` },
              { index: 2, localId: 22, tag: 'li', text: `Order ${afterCount} B` },
            ],
          },
        }
      }
      return { ok: true }
    },
  })

  await execute('snapshot', { detail: 'normal' }, {})
  const result = await execute('batch', {
    view: 'none',
    actions: [
      { op: 'drag', args: { x: 100, y: 100, to_x: 200, to_y: 200, space: 'css', hold_ms: 0, settle_ms: 0 } },
      { op: 'drag', args: { x: 250, y: 100, to_x: 350, to_y: 200, space: 'css', hold_ms: 0, settle_ms: 0 } },
    ],
  }, {})
  assert.equal(result.batch.ok, true, JSON.stringify({ batch: result.batch, actions: result.actions }))
  assert.equal(result.actions[0].drag.listOrder, undefined)
  assert.equal(result.actions[1].drag.listOrder.items[0].text, 'Order 2 A')
  assert.equal(result.actions[1].drag.listOrder.items[1].label, 22)
})

test('batch refuses an argument the op does not accept before any action runs', async t => {
  const fake = fakeBrowser(t)
  const stray = [
    [{ op: 'click', args: { label: 2, text: 'Continue' } }, /action 1 click received unknown argument "text"/u],
    [{ op: 'type', args: { label: 7, text: 'x', key: 'Enter' } }, /action 1 type received unknown argument "key"/u],
    [{ op: 'hover', args: { label: 4, option: 'Two' } }, /action 1 hover received unknown argument "option"/u],
    [{ op: 'select_option', args: { label: 4, text: 'Two' } }, /action 1 select_option received unknown argument "text"/u],
    [{ op: 'select', args: { from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, label: 4 } }, /action 1 select received unknown argument "label"/u],
    [{ op: 'scroll', args: { direction: 'down', label: 4 } }, /action 1 scroll received unknown argument "label"/u],
    [{ op: 'navigate', args: { url: 'https://example.test', view: 'none' } }, /action 1 navigate received unknown argument "view"/u],
    [{ op: 'wait_for', args: { ms: 0, label: 3 } }, /action 1 wait_for received unknown argument "label"/u],
    [{ op: 'drag', args: { x: 1, y: 2, to_x: 3, to_y: 4, text: 'x' } }, /action 1 drag received unknown argument "text"/u],
  ]
  for (const [action, pattern] of stray) {
    await assert.rejects(
      execute('batch', { view: 'none', actions: [action] }, {}),
      error => error.code === 'BAD_BATCH' && pattern.test(error.message) && /no actions ran/u.test(error.message),
      JSON.stringify(action),
    )
  }
  // A stray key on a later action stops the earlier ones from running too.
  await assert.rejects(
    execute('batch', { view: 'none', actions: [keyAction(), { op: 'click', args: { label: 2, text: 'Continue' } }] }, {}),
    error => error.code === 'BAD_BATCH' && /action 2 click received unknown argument "text"/u.test(error.message),
  )
  assert.equal(fake.mutations, 0)
  assert.equal(fake.scriptCalls.length, 0)
  assert.equal(fake.captures, 0)
})

test('batch keeps every documented per-op argument and stays aligned with drag.js', async t => {
  fakeBrowser(t)
  // The prepare loop validates every action before running any, so a stray second
  // action proves the first action's keys passed without dispatching anything.
  const straySecond = { op: 'click', args: { label: 1, text: 'stray' } }
  const documented = [
    { op: 'click', args: { label: 1, wait_enabled_ms: 0, repeat: 2, view: 'none', before: { ms: 0 }, after: { idle: true } } },
    { op: 'click_at', args: { x: 1, y: 2, space: 'css', view_id: 1, settle_ms: 0, view: 'none' } },
    { op: 'type', args: { label: 1, text: 'x', mode: 'replace', submit: false, view: 'none' } },
    { op: 'hover', args: { label: 1, view: 'none' } },
    { op: 'select_option', args: { label: 1, option: 'Two', view: 'none' } },
    { op: 'select', args: { from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, space: 'css', view_id: 1, view: 'none' } },
    { op: 'scroll', args: { direction: 'down', pages: 1, amount_px: 10, at_x: 1, at_y: 2, view: 'none' } },
    { op: 'navigate', args: { url: 'https://example.test' } },
    { op: 'wait_for', args: { text: 'Ready', idle: false, ms: 0, timeout_ms: 1000, reason: 'fixture', view: 'none' } },
    { op: 'press_key', args: { key: 'Enter', modifiers: [], action: 'press', hold_ms: 0, repeat: 0, view: 'none' } },
  ]
  for (const action of documented) {
    await assert.rejects(
      execute('batch', { view: 'none', actions: [action, straySecond] }, {}),
      error => error.code === 'BAD_BATCH' && /action 2 click received unknown argument "text"/u.test(error.message),
      `${action.op}: documented arguments must pass the per-op key guard`,
    )
  }

  // drag.js owns the drag key set; the batch table must accept exactly what it does.
  const dragKeys = ['label', 'ref', 'x', 'y', 'to_label', 'to_ref', 'to_x', 'to_y', 'dx', 'dy', 'to_position', 'hold', 'hold_ms', 'settle_ms']
  for (const key of dragKeys) {
    const args = { x: 1, y: 2, to_x: 3, to_y: 4, [key]: key === 'to_position' ? 'center' : 1 }
    let parserMessage = ''
    try {
      parseDragArgs({ ...args })
    } catch (error) {
      parserMessage = error.message
    }
    assert.doesNotMatch(parserMessage, /unknown argument/u, `drag.js must accept ${key}`)
    await assert.rejects(
      execute('batch', { view: 'none', actions: [{ op: 'drag', args }, straySecond] }, {}),
      error => error.code === 'BAD_BATCH' && /action 2 click received unknown argument "text"/u.test(error.message),
      `batch must accept drag ${key}`,
    )
  }
  assert.throws(() => parseDragArgs({ x: 1, y: 2, to_x: 3, to_y: 4, text: 'x' }), /unknown argument "text"/u)
})

test('settleQuietWindowPage tightens post-batch timing, ignores caret/spinner noise, and resets on real DOM activity', async t => {
  assert.equal(BATCH_SETTLE_QUIET_MS, 90)
  assert.equal(BATCH_SETTLE_MAX_MS, 350)

  const prev = {
    document: globalThis.document,
    MutationObserver: globalThis.MutationObserver,
  }
  t.after(() => {
    globalThis.document = prev.document
    globalThis.MutationObserver = prev.MutationObserver
  })

  const observers = []
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb; this.active = false }
    observe() { this.active = true; observers.push(this) }
    disconnect() { this.active = false }
  }
  globalThis.document = { documentElement: {} }

  // Blinking caret & progressbar ticks do not extend the 90ms quiet window.
  const caretNode = { nodeType: 1, className: 'kix-cursor-caret', getAttribute: () => null, parentElement: null }
  const spinnerNode = { nodeType: 1, className: '', getAttribute: name => (name === 'role' ? 'progressbar' : null), parentElement: null }
  const noiseInterval = setInterval(() => {
    for (const obs of observers) {
      if (obs.active) {
        obs.cb([
          { type: 'attributes', attributeName: 'style', target: caretNode },
          { type: 'attributes', attributeName: 'class', target: spinnerNode },
        ])
      }
    }
  }, 20)
  t.after(() => clearInterval(noiseInterval))

  const quietRes = await settleQuietWindowPage(BATCH_SETTLE_QUIET_MS, BATCH_SETTLE_MAX_MS)
  assert.equal(quietRes.settled, true)
  assert.ok(quietRes.waitedMs >= 80 && quietRes.waitedMs < 200, `expected ~90ms settle ignoring noise, got ${quietRes.waitedMs}ms`)
  clearInterval(noiseInterval)

  // Genuine childList DOM activity extends the quiet window until mutations stop.
  setTimeout(() => {
    for (const obs of observers) {
      if (obs.active) obs.cb([{ type: 'childList', target: { nodeType: 1 }, addedNodes: [], removedNodes: [] }])
    }
  }, 55)
  const realRes = await settleQuietWindowPage(BATCH_SETTLE_QUIET_MS, BATCH_SETTLE_MAX_MS)
  assert.equal(realRes.settled, true)
  assert.ok(realRes.waitedMs >= 135, `genuine DOM mutation at 55ms must extend settle past 135ms (got ${realRes.waitedMs}ms)`)
})
