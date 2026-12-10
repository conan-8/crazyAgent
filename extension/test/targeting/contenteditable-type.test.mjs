import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

import {
  endDebuggerRun,
  isMacPlatform,
  normalizeEditableText,
  splitTextForTrustedInput,
} from '../../sidepanel/browser.js'

function chromeEvent() {
  const listeners = new Set()
  return {
    addListener(fn) { listeners.add(fn) },
    removeListener(fn) { listeners.delete(fn) },
    emit(...args) { for (const fn of listeners) fn(...args) },
  }
}

function fakeContentEditableBrowser(t, options = {}) {
  const previous = {
    chrome: globalThis.chrome,
    createImageBitmap: globalThis.createImageBitmap,
    OffscreenCanvas: globalThis.OffscreenCanvas,
    fetch: globalThis.fetch,
  }
  const tab = {
    id: 42,
    url: options.url ?? 'https://chat.example/channels/123',
    title: 'Team Chat',
    status: 'complete',
    active: true,
    windowId: 1,
  }
  const state = {
    text: options.initialText ?? '',
    focused: options.initialFocused ?? false,
    allowFocus: options.allowFocus ?? true,
    contentEditable: options.contentEditable ?? true,
    notEditableLabel: options.notEditableLabel ?? false,
    debuggerBusy: options.debuggerBusy ?? false,
    point: options.point !== undefined ? options.point : { x: 180, y: 520 },
    commands: [],
    scriptCalls: [],
    selectedAll: false,
    atEnd: false,
    nativeWrites: [],
    domEvents: [],
  }
  // Run the actual field page functions for textarea regressions, including
  // the native prototype setter and its readback, not a canned verified:false.
  class Textarea {
    tagName = 'TEXTAREA'
    isConnected = true
    get value() { return state.text }
    set value(value) {
      state.nativeWrites.push(value)
      if (!options.nativeSetterNoop) state.text = value
    }
    scrollIntoView() {}
    focus() { state.focused = true; textareaPage.document.activeElement = this }
    select() { state.selectedAll = true }
    setSelectionRange() { state.atEnd = true }
    getAttribute() { return null }
    hasAttribute() { return false }
    dispatchEvent(event) { state.domEvents.push(event.type) }
  }
  const textareaPage = {
    document: { activeElement: null },
    __crazyagent: { byId: new Map([[1, new Textarea()]]) },
    HTMLTextAreaElement: Textarea,
    InputEvent: class { constructor(type) { this.type = type } },
    Event,
    setTimeout,
  }
  const metrics = () => ({
    title: tab.title,
    url: tab.url,
    timeOrigin: 1_700_000_000_000,
    readyState: 'complete',
    viewport: { width: 1200, height: 800, dpr: 1 },
    scroll: { x: 0, y: 0, maxX: 0, maxY: 0, container: 'document', pageHeight: 800, pageWidth: 1200, atTop: true, atBottom: true },
    fingerprint: { url: tab.url, title: tab.title, scrollX: 0, scrollY: 0, textLen: state.text.length, active: '', layout: [] },
  })
  const labels = () => [
    { id: 1, tag: options.tag ?? (state.contentEditable ? 'div' : 'input'), role: 'textbox', text: 'Message #team', x: 120, y: 500, w: 400, h: 48, disabled: false },
  ]
  globalThis.createImageBitmap = async () => ({ width: 1200, height: 800, close() {} })
  globalThis.OffscreenCanvas = class {
    constructor(width, height) { this.width = width; this.height = height }
    getContext() { return { drawImage() {}, fillRect() {}, strokeRect() {}, fillText() {}, scale() {}, measureText: () => ({ width: 10 }), save() {}, restore() {} } }
    async convertToBlob() { return new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }) }
  }
  globalThis.fetch = async (input, init) => {
    if (typeof input === 'string' && input.startsWith('data:')) {
      return { ok: true, blob: async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }) }
    }
    return previous.fetch(input, init)
  }

  const debuggerEvents = chromeEvent()
  const detachEvents = chromeEvent()
  globalThis.chrome = {
    windows: { getCurrent: async () => ({ id: 1, focused: true, state: 'normal' }), get: async () => ({ id: 1, focused: true, state: 'normal' }), update: async () => {} },
    tabs: {
      query: async () => [{ ...tab }],
      get: async () => ({ ...tab }),
      captureVisibleTab: async () => `data:image/jpeg;base64,${Buffer.from('img').toString('base64')}`,
      onUpdated: chromeEvent(),
      onRemoved: chromeEvent(),
    },
    webNavigation: { getAllFrames: async () => [{ frameId: 0 }] },
    scripting: {
      executeScript: async request => {
        const name = request.func?.name
        const args = request.args ?? []
        state.scriptCalls.push({ name, args })
        if (name === 'labelPage') return [{ result: { ...metrics(), labels: labels(), knownLabels: labels(), surfaces: [] } }]
        if (name === 'pageMetrics') return [{ result: metrics() }]
        if (name === 'clearLabelsPage' || name === 'waitForPaint' || name === 'waitInPage' || name === 'waitEditableFrame') return [{ result: { ok: true } }]
        if (name === 'syntheticKeyPage') return [{ result: { dispatched: true } }]
        if (options.tag === 'textarea' && ['typeLabelled', 'prepareLabelledTyping', 'readLabelledField'].includes(name)) {
          return [{ result: await runInNewContext(`(${request.func.toString()})(...args)`, { ...textareaPage, args }) }]
        }
        if (name === 'typeLabelled') {
          if (state.notEditableLabel) return [{ result: { ok: false, code: 'NOT_EDITABLE', message: 'wrapper' } }]
          if (state.contentEditable) {
            const cleaned = normalizeEditableText(state.text)
            return [{ result: {
              ok: true,
              tag: 'div',
              type: '',
              isPassword: false,
              contentEditable: true,
              beforeChars: cleaned.length,
              beforePreview: cleaned.slice(0, 120),
              afterChars: cleaned.length,
              valuePreview: cleaned.slice(0, 120),
              hasContent: cleaned.length > 0,
              point: state.point,
              verified: false,
            } }]
          }
          const before = state.text
          const next = args[2] === 'append' ? before + args[1] : args[1]
          state.text = next
          return [{ result: {
            ok: true,
            tag: 'input',
            type: 'text',
            isPassword: false,
            beforeChars: before.length,
            beforePreview: before.slice(0, 120),
            afterChars: next.length,
            valuePreview: next.slice(0, 120),
            verified: true,
          } }]
        }
        if (name === 'focusTypingTarget') {
          const cleaned = normalizeEditableText(state.text)
          return [{ result: {
            ok: true,
            tag: state.contentEditable ? 'div' : 'input',
            type: '',
            isPassword: false,
            contentEditable: state.contentEditable,
            hasContent: cleaned.length > 0,
            point: state.point,
            replaceSelected: false,
            beforeChars: cleaned.length,
            beforePreview: cleaned.slice(0, 120),
            activeTag: 'div',
            activeEditable: true,
          } }]
        }
        if (name === 'ensureEditableFocus') {
          if (state.allowFocus) state.focused = true
          const cleaned = normalizeEditableText(state.text)
          return [{ result: { ok: true, focused: state.focused, hasContent: cleaned.length > 0 } }]
        }
        if (name === 'readLabelledField') {
          const cleaned = normalizeEditableText(state.text)
          return [{ result: { ok: true, chars: cleaned.length, preview: cleaned.slice(0, 120), isPassword: false } }]
        }
        if (name === 'readFocusedField') {
          const cleaned = normalizeEditableText(state.text)
          return [{ result: { chars: cleaned.length, preview: cleaned.slice(0, 120), isPassword: false, tag: 'div' } }]
        }
        if (name === 'contentProbePage') {
          const cleaned = normalizeEditableText(state.text)
          return [{ result: {
            url: tab.url,
            title: tab.title,
            textLen: cleaned.length,
            mutations: state.commands.length,
            observing: args[0] === 'start',
            focus: options.canvasFocus
              ? { tag: 'iframe', type: '', identity: 'iframe[0]', isField: false, editable: false, readable: false, measurable: false, isCanvasProxyIframe: true, hasFocus: true, chars: 0, preview: '', isPassword: false }
              : { tag: 'div', type: '', identity: 'div#editor', isField: false, editable: true, readable: true, measurable: true, hasFocus: true, chars: cleaned.length, preview: cleaned.slice(0, 120), isPassword: false },
          } }]
        }
        throw new Error(`unexpected page function ${name}`)
      },
    },
    debugger: {
      attach: async () => {
        if (state.debuggerBusy) throw new Error('Another debugger is already attached to the tab with id: 42.')
      },
      detach: async () => {},
      onEvent: debuggerEvents,
      onDetach: detachEvents,
      sendCommand: async (_target, method, params) => {
        state.commands.push({ method, params })
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed' && state.allowFocus) {
          state.focused = true
        }
        if (method === 'Input.dispatchKeyEvent') {
          if (params.type === 'rawKeyDown' || params.type === 'keyDown') {
            if (params.commands?.includes('selectAll')) {
              state.selectedAll = true
            } else if (params.commands?.includes('moveToEndOfDocument')) {
              state.selectedAll = false
              state.atEnd = true
            } else if (params.key === 'Backspace') {
              if (state.selectedAll) {
                state.text = ''
                state.selectedAll = false
              } else {
                state.text = state.text.slice(0, -1)
              }
            } else if (params.key === 'Enter' && (params.modifiers & 8) !== 0) {
              if (state.selectedAll) { state.text = ''; state.selectedAll = false }
              state.text += '\n'
            }
          }
        }
        if (method === 'Input.insertText') {
          if (state.selectedAll || normalizeEditableText(state.text).length === 0) {
            state.text = ''
            state.selectedAll = false
          }
          state.text += String(params.text ?? '')
        }
        await options.onCommand?.(method, params)
        return {}
      },
    },
  }

  t.after(async () => {
    await endDebuggerRun()
    globalThis.chrome = previous.chrome
    globalThis.createImageBitmap = previous.createImageBitmap
    globalThis.OffscreenCanvas = previous.OffscreenCanvas
    globalThis.fetch = previous.fetch
  })

  return {
    state,
    async initialize() {
      const mod = await import('../../sidepanel/browser.js')
      await mod.execute('snapshot', { detail: 'fast' }, {})
      state.commands.length = 0
      state.scriptCalls.length = 0
      return mod
    },
  }
}

test('normalizeEditableText strips zero-width scaffolding, bare newlines, and inline Slate placeholders', () => {
  assert.equal(normalizeEditableText('\uFEFF\n'), '')
  assert.equal(normalizeEditableText('\u200B\r\n'), '')
  assert.equal(normalizeEditableText('\n\n'), '')
  assert.equal(normalizeEditableText('Message #chat\uFEFF\n', 'Message #chat'), '')
  assert.equal(normalizeEditableText('   '), '   ', 'meaningful spaces are preserved')
  assert.equal(normalizeEditableText('Line 1\r\nLine 2'), 'Line 1\nLine 2')
  assert.equal(normalizeEditableText('\uFEFFHello\u200B world'), 'Hello world')
})

test('splitTextForTrustedInput normalizes CRLF/CR and preserves blank lines', () => {
  assert.deepEqual(splitTextForTrustedInput(''), [])
  assert.deepEqual(splitTextForTrustedInput('single line'), ['single line'])
  assert.deepEqual(splitTextForTrustedInput('a\nb\nc'), ['a', 'b', 'c'])
  assert.deepEqual(splitTextForTrustedInput('a\r\n\r\nb\rc'), ['a', '', 'b', 'c'])
  assert.equal(isMacPlatform('MacIntel'), true)
  assert.equal(isMacPlatform('Linux x86_64'), false)
})

test('labelled contenteditable uses trusted click + per-line Input.insertText + Shift+Enter without selectAll on empty editors', async t => {
  const fake = fakeContentEditableBrowser(t, { initialText: '\uFEFF\n' })
  const mod = await fake.initialize()
  const message = '**Weight Reduction**\n- Cut flex wheels\n- Switch screws'
  const result = await mod.execute('type', { label: 1, text: message, submit: true, view: 'none' }, {})

  assert.equal(result.typed.method, 'trusted')
  assert.equal(result.typed.beforeChars, 0)
  assert.equal(result.typed.afterChars, message.length)
  assert.equal(result.typed.submitted, true)
  assert.equal(result.changed, true)
  assert.equal(normalizeEditableText(fake.state.text), message)

  // Trusted click ran; no Ctrl+A or Backspace on an empty editor.
  assert.equal(fake.state.commands.some(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed'), true)
  assert.equal(fake.state.commands.some(c => c.method === 'Input.dispatchKeyEvent' && c.params.commands?.includes('selectAll')), false)
  assert.equal(fake.state.commands.some(c => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'Backspace'), false)

  // Three Input.insertText lines separated by two Shift+Enter presses, followed by one bare Enter for submit:true.
  const inserts = fake.state.commands.filter(c => c.method === 'Input.insertText').map(c => c.params.text)
  assert.deepEqual(inserts, ['**Weight Reduction**', '- Cut flex wheels', '- Switch screws'])
  const enterDowns = fake.state.commands.filter(c => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'Enter' && c.params.type === 'keyDown')
  assert.equal(enterDowns.length, 3)
  assert.equal(enterDowns[0].params.modifiers, 8, 'first line break is Shift+Enter')
  assert.equal(enterDowns[1].params.modifiers, 8, 'second line break is Shift+Enter')
  assert.equal(enterDowns[2].params.modifiers, 0, 'final submit:true is bare Enter')
})

test('labelled contenteditable replace clears non-empty content via selectAll + Backspace, and append uses moveToEndOfDocument', async t => {
  const fake = fakeContentEditableBrowser(t, { initialText: 'Old draft' })
  const mod = await fake.initialize()

  const replaced = await mod.execute('type', { label: 1, text: 'Fresh A\nFresh B', mode: 'replace', view: 'none' }, {})
  assert.equal(replaced.typed.method, 'trusted')
  assert.equal(replaced.typed.beforeChars, 'Old draft'.length)
  assert.equal(fake.state.text, 'Fresh A\nFresh B')
  assert.equal(fake.state.commands.some(c => c.method === 'Input.dispatchKeyEvent' && c.params.commands?.includes('selectAll')), true)
  assert.equal(fake.state.commands.some(c => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'Backspace'), true)

  fake.state.commands.length = 0
  const appended = await mod.execute('type', { label: 1, text: '\nFresh C', mode: 'append', view: 'none' }, {})
  assert.equal(appended.typed.method, 'trusted')
  assert.equal(fake.state.text, 'Fresh A\nFresh B\nFresh C')
  assert.equal(fake.state.commands.some(c => c.method === 'Input.dispatchKeyEvent' && c.params.commands?.includes('moveToEndOfDocument')), true)
  assert.equal(fake.state.commands.some(c => c.method === 'Input.dispatchKeyEvent' && c.params.commands?.includes('selectAll')), false)

  fake.state.commands.length = 0
  const cleared = await mod.execute('type', { label: 1, text: '', mode: 'replace', view: 'none' }, {})
  assert.equal(cleared.typed.method, 'trusted')
  assert.equal(cleared.typed.afterChars, 0)
  assert.equal(cleared.changed, true)
  assert.equal(fake.state.text, '')
  assert.equal(fake.state.commands.filter(c => c.method === 'Input.insertText').length, 0)
})

test('labelled contenteditable fails closed when focus cannot be established or debugger is busy', async t => {
  const unfocused = fakeContentEditableBrowser(t, { initialText: 'Keep me', allowFocus: false })
  const mod1 = await unfocused.initialize()
  await assert.rejects(
    mod1.execute('type', { label: 1, text: 'Should not type', view: 'none' }, {}),
    error => error.code === 'TYPE_FAILED' && /nothing was typed/iu.test(error.message),
  )
  assert.equal(unfocused.state.text, 'Keep me')
  assert.equal(unfocused.state.commands.some(c => c.method === 'Input.insertText'), false)
  assert.equal(unfocused.state.commands.some(c => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'Backspace'), false)

  const busy = fakeContentEditableBrowser(t, { initialText: 'Keep me', debuggerBusy: true })
  const mod2 = await busy.initialize()
  await assert.rejects(
    mod2.execute('type', { label: 1, text: 'Should not fall back to execCommand', view: 'none' }, {}),
    error => error.code === 'DEBUGGER_BUSY',
  )
  assert.equal(busy.state.text, 'Keep me')
})

test('fallback wrapper resolving to contenteditable uses trusted-focus pipeline and textareas stay on dom', async t => {
  const wrapper = fakeContentEditableBrowser(t, { initialText: 'Old', notEditableLabel: true })
  const mod1 = await wrapper.initialize()
  const res = await mod1.execute('type', { label: 1, text: 'One\nTwo', mode: 'replace', view: 'none' }, {})
  assert.equal(res.typed.method, 'trusted-focus')
  assert.equal(wrapper.state.text, 'One\nTwo')
  assert.equal(wrapper.state.commands.some(c => c.method === 'Input.dispatchKeyEvent' && c.params.commands?.includes('selectAll')), true)

  const input = fakeContentEditableBrowser(t, { tag: 'textarea', contentEditable: false })
  const mod2 = await input.initialize()
  const res2 = await mod2.execute('type', { label: 1, text: 'Plain input', view: 'none' }, {})
  assert.equal(res2.typed.method, 'dom')
  assert.equal(input.state.text, 'Plain input')
  assert.equal(input.state.commands.length, 0)
})

test('textarea trusted fallback verifies CRLF input against normalized field text', async t => {
  const fake = fakeContentEditableBrowser(t, { tag: 'textarea', contentEditable: false, nativeSetterNoop: true })
  const mod = await fake.initialize()
  const result = await mod.execute('type', { label: 1, text: 'First\r\nSecond', view: 'none' }, {})
  assert.equal(fake.state.text, 'First\nSecond')
  assert.equal(result.typed.afterChars, 'First\nSecond'.length)
  assert.equal(result.typed.valuePreview, 'First\nSecond')
  assert.equal(result.changed, true)
})

test('textarea trusted fallback propagates failed implicit Shift release without submitting or replaying', async t => {
  let failRelease = true
  const fake = fakeContentEditableBrowser(t, {
    tag: 'textarea', contentEditable: false, nativeSetterNoop: true, initialText: 'Old draft',
    onCommand(method, params) {
      if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp' && params.key === 'Shift' && failRelease) {
        failRelease = false
        throw new Error('Shift release failed')
      }
    },
  })
  const mod = await fake.initialize()
  await assert.rejects(
    mod.execute('type', { label: 1, text: 'First\nSecond', submit: true, view: 'none' }, {}),
    error => error.code === 'KEY_UP_FAILED' && error.mutationPossible === true && /Shift/u.test(error.message),
  )
  assert.deepEqual(fake.state.nativeWrites, ['First\nSecond'], 'the real native setter was tried exactly once')
  assert.deepEqual(fake.state.domEvents, ['input', 'change'], 'no synthetic text replay follows trusted failure')
  assert.equal(fake.state.text, 'First\n', 'only the first line and line break landed')
  assert.deepEqual(fake.state.commands.filter(c => c.method === 'Input.insertText').map(c => c.params.text), ['First'])
  assert.deepEqual(fake.state.commands.filter(c => c.method === 'Input.dispatchKeyEvent').map(c => [c.params.type, c.params.key, c.params.modifiers]), [
    ['rawKeyDown', 'Shift', 8], ['keyDown', 'Enter', 8], ['keyUp', 'Enter', 8], ['keyUp', 'Shift', 0],
  ], 'no submit key follows the failed modifier release')
  assert.equal(fake.state.scriptCalls.some(c => c.name === 'syntheticKeyPage'), false)
  const retry = await mod.execute('press_key', { key: 'shift', action: 'up', view: 'none' }, {})
  assert.deepEqual(retry.pressed.heldKeys, [], 'the failed release remains tracked for an explicit retry')
  assert.equal(fake.state.commands.at(-1).params.key, 'Shift')
  assert.equal(fake.state.commands.at(-1).params.type, 'keyUp')
})

for (const [target, options] of [
  ['textarea', { tag: 'textarea', contentEditable: false, nativeSetterNoop: true }],
  ['wrapper', { contentEditable: false, notEditableLabel: true }],
]) {
  test(`${target} trusted typing propagates possibly delivered text failure without submit or replay`, async t => {
    const failure = Object.assign(new Error('insertText response lost'), { code: 'DEBUGGER_FAILED' })
    const fake = fakeContentEditableBrowser(t, {
      ...options,
      onCommand(method) { if (method === 'Input.insertText') throw failure },
    })
    const mod = await fake.initialize()
    await assert.rejects(
      mod.execute('type', { label: 1, text: 'First\nSecond', submit: true, view: 'none' }, {}),
      error => error === failure && error.mutationPossible === true,
    )
    assert.equal(fake.state.text, 'First')
    assert.deepEqual(fake.state.commands.filter(c => c.method.startsWith('Input.')).map(c => c.method), ['Input.insertText'])
    assert.equal(fake.state.scriptCalls.some(c => c.name === 'syntheticKeyPage'), false)
  })
}

test('textarea cancellation after the first line stops the remaining text and submit', async t => {
  const controller = new AbortController()
  const fake = fakeContentEditableBrowser(t, {
    tag: 'textarea', contentEditable: false, nativeSetterNoop: true,
    onCommand(method) { if (method === 'Input.insertText') controller.abort() },
  })
  const mod = await fake.initialize()
  await assert.rejects(
    mod.execute('type', { label: 1, text: 'First\nSecond', submit: true, view: 'none' }, {}, { signal: controller.signal }),
    error => error.code === 'COMMAND_ABORTED' && error.mutationPossible === true,
  )
  assert.equal(fake.state.text, 'First')
  assert.equal(fake.state.commands.filter(c => c.method.startsWith('Input.')).length, 1)
  assert.equal(fake.state.scriptCalls.some(c => c.name === 'syntheticKeyPage'), false)
})

test('submit release failure propagates without a synthetic Enter replay and remains retryable', async t => {
  let failRelease = true
  const fake = fakeContentEditableBrowser(t, {
    tag: 'textarea', contentEditable: false,
    onCommand(method, params) {
      if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp' && params.key === 'Enter' && failRelease) {
        failRelease = false
        throw new Error('submit release failed')
      }
    },
  })
  const mod = await fake.initialize()
  await assert.rejects(
    mod.execute('type', { label: 1, text: 'Message', submit: true, view: 'none' }, {}),
    error => error.code === 'KEY_UP_FAILED' && error.mutationPossible === true,
  )
  assert.equal(fake.state.text, 'Message')
  assert.deepEqual(fake.state.commands.filter(c => c.method === 'Input.dispatchKeyEvent').map(c => c.params.type), ['keyDown', 'keyUp'])
  assert.equal(fake.state.scriptCalls.some(c => c.name === 'syntheticKeyPage'), false)
  const retry = await mod.execute('press_key', { key: 'Enter', action: 'up', view: 'none' }, {})
  assert.deepEqual(retry.pressed.heldKeys, [])
})

test('textarea pre-input attachment failure cannot claim an unchanged value as verified typing', async t => {
  const fake = fakeContentEditableBrowser(t, { tag: 'textarea', contentEditable: false, nativeSetterNoop: true, initialText: 'Keep me' })
  const mod = await fake.initialize()
  chrome.debugger.attach = async () => { throw new Error('debugger unavailable') }
  await assert.rejects(
    mod.execute('type', { label: 1, text: 'First\nSecond', submit: true, view: 'none' }, {}),
    error => error.code === 'VERIFY_FAILED' && /Enter was not pressed/u.test(error.message),
  )
  assert.equal(fake.state.text, 'Keep me')
  assert.equal(fake.state.commands.length, 0)
  assert.deepEqual(fake.state.nativeWrites, ['First\nSecond'])
})

test('submit keeps synthetic Enter fallback only for a clean pre-input attachment failure', async t => {
  const fake = fakeContentEditableBrowser(t, { tag: 'textarea', contentEditable: false })
  const mod = await fake.initialize()
  chrome.debugger.attach = async () => { throw new Error('debugger unavailable') }
  const result = await mod.execute('type', { label: 1, text: 'Message', submit: true, view: 'none' }, {})
  assert.equal(result.typed.submitted, true)
  assert.equal(fake.state.text, 'Message')
  assert.equal(fake.state.commands.length, 0)
  assert.equal(fake.state.scriptCalls.filter(c => c.name === 'syntheticKeyPage').length, 1)
})

test('unlabelled typing splits multiline text with Shift+Enter on DOM contenteditable but keeps raw insertText on canvas editors', async t => {
  const domFocused = fakeContentEditableBrowser(t, { initialFocused: true })
  const mod1 = await domFocused.initialize()
  await mod1.execute('type', { text: 'First\nSecond', view: 'none' }, {})
  assert.deepEqual(
    domFocused.state.commands.filter(c => c.method === 'Input.insertText').map(c => c.params.text),
    ['First', 'Second'],
  )
  assert.equal(
    domFocused.state.commands.filter(c => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'Enter' && c.params.type === 'keyDown' && c.params.modifiers === 8).length,
    1,
  )

  const canvasFocused = fakeContentEditableBrowser(t, {
    url: 'https://docs.google.com/document/d/abc123/edit',
    canvasFocus: true,
  })
  const mod2 = await canvasFocused.initialize()
  await mod2.execute('type', { text: 'Line 1\nLine 2', view: 'full' }, {})
  assert.deepEqual(
    canvasFocused.state.commands.filter(c => c.method === 'Input.insertText').map(c => c.params.text),
    ['Line 1\nLine 2'],
  )
})
