import test from 'node:test'
import assert from 'node:assert/strict'
import { execute } from '../../sidepanel/browser.js'

function chromeEvent() {
  const listeners = new Set()
  return {
    addListener: listener => listeners.add(listener),
    removeListener: listener => listeners.delete(listener),
    emit: (...args) => { for (const listener of [...listeners]) listener(...args) },
  }
}

const TEXT = 'Save changes'

/**
 * Minimal browser for one labelled control. `labelPage` returns the recorded
 * signature under id 1 until `rerender` is consumed, after which the same
 * control comes back under a new id — the re-render that makes a label stale.
 */
function fakeBrowser(t, options = {}) {
  const previous = { chrome: globalThis.chrome, createImageBitmap: globalThis.createImageBitmap }
  t.after(() => {
    globalThis.chrome = previous.chrome
    globalThis.createImageBitmap = previous.createImageBitmap
  })

  const tab = {
    id: 77,
    windowId: 1,
    index: 0,
    active: true,
    title: 'Fixture',
    url: options.url ?? 'https://example.test/start',
    status: 'complete',
  }
  const state = {
    labelPasses: 0,
    scriptCalls: [],
    cdp: [],
    clicks: [],
    types: [],
    presses: 0,
  }
  const onUpdated = chromeEvent()
  const metrics = () => ({
    title: tab.title,
    url: tab.url,
    timeOrigin: 1_700_000_000_000,
    readyState: 'complete',
    surfaces: [],
    viewport: { width: 1000, height: 700, dpr: 1 },
    scroll: { x: 0, y: 0, maxX: 0, maxY: 0, container: 'document', pageHeight: 700, pageWidth: 1000, atTop: true, atBottom: true },
    fingerprint: { url: tab.url, title: tab.title, scrollX: 0, scrollY: 0, textLen: 12, active: '', layout: [] },
  })
  const label = id => ({ id, tag: 'button', role: 'button', text: TEXT, disabled: false, x: 10, y: 10, w: 80, h: 24 })
  const labelsFor = () => {
    state.labelPasses += 1
    if (options.rerender && state.labelPasses > 1) {
      return Array.isArray(options.rerender) ? options.rerender : [label(2)]
    }
    return [label(1)]
  }

  globalThis.createImageBitmap = async () => ({ width: 1000, height: 700, close: () => {} })
  globalThis.chrome = {
    windows: { getCurrent: async () => ({ id: 1 }), update: async () => {} },
    tabs: {
      query: async () => [{ ...tab }],
      get: async () => ({ ...tab }),
      captureVisibleTab: async () => 'data:image/jpeg;base64,AAAA',
      onUpdated,
      onRemoved: chromeEvent(),
    },
    webNavigation: { getAllFrames: async () => [{ frameId: 0 }] },
    scripting: {
      executeScript: async request => {
        const name = request.func?.name
        const args = request.args ?? []
        state.scriptCalls.push({ name, args })
        if (name === 'labelPage') {
          const labels = labelsFor()
          return [{ result: { ...metrics(), labels, knownLabels: labels, surfaces: [] } }]
        }
        if (name === 'pageMetrics') return [{ result: metrics() }]
        if (name === 'clearLabelsPage' || name === 'waitForPaint' || name === 'waitInPage' || name === 'settleQuietWindowPage') {
          return [{ result: { settled: true, waitedMs: 1 } }]
        }
        if (name === 'clickLabelled') {
          const [localId, , phase] = args
          state.clicks.push({ localId, phase: phase?.phase })
          if (phase?.phase === 'prepare') {
            if (options.detachFirstPrepare && state.clicks.length === 1) {
              return [{ result: { ok: false, code: 'DETACHED', message: `Label ${localId} no longer exists.` } }]
            }
            return [{ result: {
              ok: true,
              prepared: true,
              point: { x: 40, y: 20 },
              clicked: { label: localId, tag: 'button', role: 'button', text: TEXT },
              navigationProne: false,
              obsToken: 'obs-1',
              scroll: undefined,
              scrolledIntoView: false,
            } }]
          }
          if (phase?.phase === 'finish') {
            if (options.detachFinish) {
              return [{ result: { ok: false, code: 'DETACHED', message: `Label ${localId} no longer exists.` } }]
            }
            return [{ result: {
              ok: true,
              clicked: { label: localId, tag: 'button', role: 'button', text: TEXT },
              changed: true,
              signals: ['dom-mutations:1'],
              mutations: 1,
              newText: [],
              scroll: undefined,
            } }]
          }
          return [{ result: { ok: true, aborted: true } }]
        }
        if (name === 'typeLabelled') {
          const [localId, text] = args
          state.types.push({ localId, text })
          if (options.detachFirstType && state.types.length === 1) {
            return [{ result: { ok: false, code: 'DETACHED', message: `Label ${localId} no longer exists.` } }]
          }
          return [{ result: {
            ok: true,
            tag: 'input',
            type: 'text',
            isPassword: false,
            beforeChars: 0,
            beforePreview: '',
            afterChars: String(text).length,
            valuePreview: String(text),
            verified: true,
          } }]
        }
        if (name === 'syntheticKeyPage') return [{ result: { dispatched: true } }]
        throw new Error(`unexpected page function ${name}`)
      },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      onEvent: chromeEvent(),
      onDetach: chromeEvent(),
      sendCommand: async (_target, method, params) => {
        state.cdp.push({ method, params })
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') state.presses += 1
        if (method === 'Input.dispatchKeyEvent' && params.key === 'Enter') options.onEnter?.({ tab, state, onUpdated })
        return {}
      },
    },
  }
  return { tab, state, onUpdated }
}

test('type submit:true waits for the navigation it started and reports it instead of capturing a stale page', async t => {
  const { state } = fakeBrowser(t, {
    onEnter: ({ tab }) => {
      tab.url = 'https://example.test/next'
      tab.status = 'complete'
    },
  })
  await execute('snapshot', { detail: 'normal' }, {})
  const result = await execute('type', { label: 1, text: 'hello', submit: true, view: 'none' }, {})

  assert.equal(result.typed.submitted, true)
  assert.equal(result.navigated, true, 'a submit that navigated must say so')
  assert.equal(result.changed, true)
  assert.deepEqual(result.signals, ['navigation'])
  assert.equal(result.navigationPending, undefined)
  assert.ok(Number.isFinite(result.typed.submitWaitedMs))
  assert.equal(result.tab.url, 'https://example.test/next', 'the view must describe the page the submit landed on')
  assert.ok(state.cdp.some(call => call.method === 'Input.dispatchKeyEvent' && call.params.key === 'Enter'))
})

test('type submit:true that stays on the page keeps the field measurement and claims no navigation', async t => {
  fakeBrowser(t)
  await execute('snapshot', { detail: 'normal' }, {})
  const result = await execute('type', { label: 1, text: 'hello', submit: true, view: 'none' }, {})

  assert.equal(result.typed.submitted, true)
  assert.equal(result.navigated, undefined)
  assert.equal(result.navigationPending, undefined)
  assert.equal(result.changed, true)
  assert.deepEqual(result.signals, ['text-changed'])
  assert.ok(Number.isFinite(result.typed.submitWaitedMs))
})

test('click recovers a detached label by its recorded signature and reports the new id', async t => {
  const { state } = fakeBrowser(t, { detachFirstPrepare: true, rerender: true })
  await execute('snapshot', { detail: 'normal' }, {})
  const result = await execute('click', { label: 1, view: 'none' }, {})

  assert.equal(result.op, 'click')
  assert.equal(result.changed, true)
  assert.deepEqual(result.reResolved, { from: 1, to: 2, tag: 'button', role: 'button', text: TEXT, frame: 0 })
  assert.equal(state.presses, 1, 'exactly one press may reach the page')
  assert.deepEqual(state.clicks.filter(call => call.phase === 'prepare').map(call => call.localId), [1, 2])
})

test('click refuses signature recovery when the fresh pass cannot name one element', async t => {
  const { state } = fakeBrowser(t, {
    detachFirstPrepare: true,
    rerender: [
      { id: 2, tag: 'button', role: 'button', text: TEXT, disabled: false },
      { id: 3, tag: 'button', role: 'button', text: TEXT, disabled: false },
    ],
  })
  await execute('snapshot', { detail: 'normal' }, {})
  await assert.rejects(
    execute('click', { label: 1, view: 'none' }, {}),
    error => error.code === 'DETACHED',
  )
  assert.equal(state.presses, 0, 'an ambiguous signature must never be clicked')
  assert.equal(state.clicks.filter(call => call.phase === 'prepare').length, 1, 'no second attempt without a unique match')
})

test('click never replays a press that already reached the page', async t => {
  const { state } = fakeBrowser(t, { detachFinish: true, rerender: true })
  await execute('snapshot', { detail: 'normal' }, {})
  await assert.rejects(
    execute('click', { label: 1, view: 'none' }, {}),
    error => error.code === 'DETACHED',
  )
  assert.equal(state.presses, 1, 'the dispatched press must not be replayed on the recovered element')
  assert.equal(state.clicks.filter(call => call.phase === 'prepare').length, 1, 'no recovery attempt after a press')
})

test('type recovers a detached label by its recorded signature before typing anything', async t => {
  const { state } = fakeBrowser(t, { detachFirstType: true, rerender: true })
  await execute('snapshot', { detail: 'normal' }, {})
  const result = await execute('type', { label: 1, text: 'hello', view: 'none' }, {})

  assert.equal(result.op, 'type')
  assert.equal(result.typed.valuePreview, 'hello')
  assert.deepEqual(result.reResolved, { from: 1, to: 2, tag: 'button', role: 'button', text: TEXT, frame: 0 })
  assert.deepEqual(state.types.map(call => call.localId), [1, 2], 'the first attempt must not have typed into anything')
})
