import test from 'node:test'
import assert from 'node:assert/strict'
import {
  captureVisibleTab,
  classifyNavigateSnapshotError,
  clickLabelled,
  execute,
  formatLabelsHint,
  formatTabCandidates,
  isAmbiguousTabMatch,
  isRectFullyVisible,
  isRecoverableLabelCode,
  mapClickPoints,
  matchTabQuery,
  parseClickAtArgs,
  parsePressKeyArgs,
  parseWaitForArgs,
  resolveLabelSignature,
  runInAllFrames,
  sameLabelRegistryUrl,
  scrollPage,
  staleScrollInfo,
  viewportCapturePlan,
  waitForConditionsPage,
  waitForPaint,
  waitForTabConditions,
} from '../../sidepanel/browser.js'

/* ---------------------------------------------------------------- */
/* click_at: burst cap and off-screen marking                        */
/* ---------------------------------------------------------------- */

test('parseClickAtArgs accepts a 19-point burst and rejects more than 20', () => {
  const points = Array.from({ length: 19 }, (_, index) => ({ x: 10 + index, y: 20 + index }))
  const request = parseClickAtArgs({ points })
  assert.equal(request.points.length, 19)
  assert.equal(request.space, 'image')
  assert.equal(request.view, 'full')

  assert.throws(
    () => parseClickAtArgs({ points: [...points, { x: 1, y: 1 }, { x: 2, y: 2 }] }),
    error => error.code === 'BAD_POINTS' && /1 to 20/.test(error.message),
  )
  assert.throws(() => parseClickAtArgs({ points: [] }), error => error.code === 'BAD_POINTS')
  assert.throws(
    () => parseClickAtArgs({ x: 1, y: 2, points: [{ x: 1, y: 2 }] }),
    error => error.code === 'BAD_POINTS',
  )
  assert.throws(
    () => parseClickAtArgs({ points: [{ x: 1, y: Number.NaN }] }),
    error => error.code === 'BAD_POINTS' && /points\[0\]/.test(error.message),
  )
})

test('mapClickPoints clamps on-screen points and never clamps off-screen ones', () => {
  const viewport = { width: 1280, height: 720 }
  const mapped = mapClickPoints(
    [{ x: 100, y: 200 }, { x: 5000, y: 200 }, { x: 100, y: -50 }, { x: 1281, y: 719 }],
    'css',
    viewport,
  )
  assert.deepEqual(mapped[0], { space: 'css', x: 100, y: 200, cssX: 100, cssY: 200, offScreen: false })
  assert.equal(mapped[1].offScreen, true)
  assert.equal(mapped[1].cssX, 5000, 'off-screen points report their raw coordinate, not the viewport edge')
  assert.equal(mapped[2].offScreen, true)
  assert.equal(mapped[3].offScreen, false, 'a point up to 2px outside the viewport is still clickable')
  assert.equal(mapped[3].cssX, 1279, 'on-screen points keep the clamp')
})

test('mapClickPoints applies the stored image scale for image-space points', () => {
  const viewport = { width: 1280, height: 720 }
  // A 640px-wide image on a 1280px viewport: each image pixel is 2 CSS px.
  const mapped = mapClickPoints([{ x: 320, y: 180 }, { x: 700, y: 10 }], 'image', viewport, 2)
  assert.equal(mapped[0].cssX, 640)
  assert.equal(mapped[0].cssY, 360)
  assert.equal(mapped[0].offScreen, false)
  assert.equal(mapped[1].offScreen, true, 'an image point beyond the screenshot width is off-screen')
})

test('staleScrollInfo flags scroll drift above 40px only', () => {
  assert.equal(staleScrollInfo({ y: 100 }, { y: 140 }), undefined, 'exactly 40px is still current')
  assert.deepEqual(staleScrollInfo({ y: 100 }, { y: 141 }), { fromY: 100, toY: 141, dy: 41 })
  assert.deepEqual(staleScrollInfo({ y: 100 }, { y: 1411 }), { fromY: 100, toY: 1411, dy: 1311 })
  assert.deepEqual(staleScrollInfo({ y: 900 }, { y: 800 }), { fromY: 900, toY: 800, dy: -100 })
  assert.equal(staleScrollInfo(undefined, { y: 10 }), undefined)
  assert.equal(staleScrollInfo({ y: 10 }, undefined), undefined)
  assert.deepEqual(staleScrollInfo({ y: 0 }, { y: 41 }, 40), { fromY: 0, toY: 41, dy: 41 })
  assert.equal(staleScrollInfo({ y: 0, container: 'document' }, { y: 400, container: 'div.feed' }), undefined, 'mismatched scroll containers do not flag document drift')
  assert.deepEqual(staleScrollInfo({ y: 0, container: 'div.feed' }, { y: 120, container: 'div.feed' }), { fromY: 0, toY: 120, dy: 120 })
})

/* ---------------------------------------------------------------- */
/* click scroll policy                                               */
/* ---------------------------------------------------------------- */

test('isRectFullyVisible keeps the page still when the target is inside', () => {
  const viewport = { width: 1280, height: 720 }
  assert.equal(isRectFullyVisible({ top: 100, left: 200, bottom: 140, right: 320, width: 120, height: 40 }, viewport), true)
  assert.equal(
    isRectFullyVisible({ top: 700, left: 200, bottom: 760, right: 320, width: 120, height: 60 }, viewport),
    false,
    'partially below the viewport still needs a scroll',
  )
  assert.equal(
    isRectFullyVisible({ top: 1, left: 200, bottom: 40, right: 320, width: 120, height: 39 }, viewport),
    false,
    'a 4px margin keeps edge targets from touching the border',
  )
  assert.equal(
    isRectFullyVisible({ top: 100, left: 200, bottom: 140, right: 320, width: 0, height: 0 }, viewport),
    false,
    'a zero-size box is never visible',
  )
})

/* ---------------------------------------------------------------- */
/* press_key: composite strings                                      */
/* ---------------------------------------------------------------- */

test('parsePressKeyArgs accepts composite key strings', () => {
  const tab = parsePressKeyArgs({ key: 'shift+Tab' })
  assert.equal(tab.key, 'Tab')
  assert.deepEqual(tab.modifiers, ['shift'])
  assert.equal(tab.mask, 8)
  assert.equal(tab.spec.code, 'Tab')

  const arrow = parsePressKeyArgs({ key: 'ctrl+Shift+ArrowLeft' })
  assert.equal(arrow.key, 'ArrowLeft')
  assert.deepEqual(arrow.modifiers, ['ctrl', 'shift'])
  assert.equal(arrow.mask, 2 | 8)

  const alias = parsePressKeyArgs({ key: 'shift+Right' })
  assert.equal(alias.key, 'ArrowRight')
  assert.equal(alias.spec.key, 'ArrowRight')
  assert.equal(alias.mask, 8)

  const meta = parsePressKeyArgs({ key: 'meta+Enter' })
  assert.equal(meta.key, 'Enter')
  assert.deepEqual(meta.modifiers, ['meta'])
  assert.equal(meta.mask, 4)
  assert.equal(meta.spec.keyCode, 13)
})

test('parsePressKeyArgs merges composite modifiers with the legacy array and dedupes', () => {
  const merged = parsePressKeyArgs({ key: 'ctrl+Tab', modifiers: ['shift', 'CTRL'] })
  assert.deepEqual(merged.modifiers, ['ctrl', 'shift'])
  assert.equal(merged.mask, 2 | 8)

  const lower = parsePressKeyArgs({ key: 'ALT+shift+t' })
  assert.equal(lower.key, 't')
  assert.deepEqual(lower.modifiers, ['alt', 'shift'])
  assert.equal(lower.mask, 1 | 8)
})

test('parsePressKeyArgs keeps the legacy single-key and modifier-array paths', () => {
  const enter = parsePressKeyArgs({ key: 'Enter' })
  assert.equal(enter.key, 'Enter')
  assert.deepEqual(enter.modifiers, [])
  assert.equal(enter.mask, 0)

  const plain = parsePressKeyArgs({ key: 'k', modifiers: ['ctrl'] })
  assert.equal(plain.key, 'k')
  assert.deepEqual(plain.modifiers, ['ctrl'])
  assert.equal(plain.mask, 2)

  const question = parsePressKeyArgs({ key: '?' })
  assert.equal(question.spec.key, '?')
  assert.equal(question.mask, 8, 'shifted characters still imply shift without echoing it')
  assert.deepEqual(question.modifiers, [])

  const plus = parsePressKeyArgs({ key: '+' })
  assert.equal(plus.key, '+', 'a lone + is the plus character, not a composite separator')
})

test('parsePressKeyArgs maps all ten US-layout shifted digits accurately', () => {
  const pairs = [
    ['0', ')'],
    ['1', '!'],
    ['2', '@'],
    ['3', '#'],
    ['4', '$'],
    ['5', '%'],
    ['6', '^'],
    ['7', '&'],
    ['8', '*'],
    ['9', '('],
  ]
  for (const [digit, symbol] of pairs) {
    const code = `Digit${digit}`
    const keyCode = 48 + Number(digit)

    const combo = parsePressKeyArgs({ key: `shift+${digit}` })
    assert.equal(combo.spec.key, symbol, `shift+${digit} key`)
    assert.equal(combo.spec.text, symbol, `shift+${digit} text`)
    assert.equal(combo.spec.code, code, `shift+${digit} code`)
    assert.equal(combo.spec.keyCode, keyCode, `shift+${digit} keyCode`)
    assert.equal(combo.mask, 8, `shift+${digit} mask`)

    const directSymbol = parsePressKeyArgs({ key: symbol })
    assert.equal(directSymbol.spec.key, symbol, `${symbol} key`)
    assert.equal(directSymbol.spec.text, symbol, `${symbol} text`)
    assert.equal(directSymbol.spec.code, code, `${symbol} code`)
    assert.equal(directSymbol.spec.keyCode, keyCode, `${symbol} keyCode`)
    assert.equal(directSymbol.mask, 8, `${symbol} mask`)
    assert.deepEqual(directSymbol.modifiers, [], `${symbol} modifiers`)

    const plainDigit = parsePressKeyArgs({ key: digit })
    assert.equal(plainDigit.spec.key, digit, `${digit} key`)
    assert.equal(plainDigit.spec.text, digit, `${digit} text`)
    assert.equal(plainDigit.spec.code, code, `${digit} code`)
    assert.equal(plainDigit.spec.keyCode, keyCode, `${digit} keyCode`)
    assert.equal(plainDigit.mask, 0, `${digit} mask`)
  }
})

test('parsePressKeyArgs resolves F1-F12 with their key codes and no text', () => {
  for (let index = 1; index <= 12; index += 1) {
    const parsed = parsePressKeyArgs({ key: `F${index}` })
    assert.equal(parsed.spec.key, `F${index}`)
    assert.equal(parsed.spec.code, `F${index}`)
    assert.equal(parsed.spec.keyCode, 111 + index)
    assert.equal(parsed.spec.text, undefined, `F${index} must not type text`)
    assert.equal(parsed.mask, 0, `F${index} implies no modifier`)
  }
  // Function-key names are matched case-insensitively, like every other named key.
  const lower = parsePressKeyArgs({ key: 'f2' })
  assert.equal(lower.spec.key, 'F2')
  assert.equal(lower.spec.keyCode, 113)
})

test('parsePressKeyArgs rejects malformed composite strings with BAD_KEY', () => {
  assert.throws(
    () => parsePressKeyArgs({ key: 'hyper+Tab' }),
    error => error.code === 'BAD_KEY' && /hyper/.test(error.message),
  )
  assert.throws(
    () => parsePressKeyArgs({ key: 'ctrl+' }),
    error => error.code === 'BAD_KEY',
  )
  assert.throws(
    () => parsePressKeyArgs({ key: 'ctrl+shift' }),
    error => error.code === 'BAD_KEY' && /modifier/.test(error.message),
  )
  assert.throws(
    () => parsePressKeyArgs({ key: 'Tab', modifiers: ['hyper'] }),
    error => error.code === 'BAD_KEY' && /hyper/.test(error.message),
  )
})

/* ---------------------------------------------------------------- */
/* tab query ambiguity                                               */
/* ---------------------------------------------------------------- */

const TABS = [
  { id: 1, index: 0, title: 'Cool Document Board', url: 'https://docs.example.test/board' },
  { id: 2, index: 1, title: 'Cool Document Archive', url: 'https://archive.example.test/cool' },
  { id: 3, index: 2, title: 'Inbox (1,824) - yiconan885@gmail.com - Gmail', url: 'https://mail.google.com/mail/u/0/' },
  { id: 4, index: 3, title: 'Cool Document', url: 'https://docs.example.test/exact' },
]

test('matchTabQuery returns the best candidates for ambiguity reporting', () => {
  const ambiguous = matchTabQuery(TABS, 'Cool Document')
  assert.equal(ambiguous.matchCount, 3)
  assert.equal(ambiguous.candidates.length, 3)
  assert.equal(ambiguous.candidates[0].id, 4, 'the exact match sorts first')
  assert.equal(ambiguous.score, 100)
  assert.equal(isAmbiguousTabMatch(ambiguous), false, 'an exact title match is never ambiguous')

  const prefix = matchTabQuery(TABS.slice(0, 2), 'cool document')
  assert.equal(prefix.matchCount, 2)
  assert.equal(prefix.score, 80)
  assert.equal(isAmbiguousTabMatch(prefix), true, 'several prefix matches with no exact match are ambiguous')

  assert.equal(isAmbiguousTabMatch(matchTabQuery(TABS, 'Gmail')), false, 'a single match is not ambiguous')
  assert.equal(isAmbiguousTabMatch(undefined), false)
})

test('formatTabCandidates names ids, titles, and URLs', () => {
  const match = matchTabQuery(TABS.slice(0, 2), 'cool')
  const text = formatTabCandidates(match.candidates)
  assert.match(text, /^1 "Cool Document Board" https:\/\/docs\.example\.test\/board/)
  assert.match(text, /; 2 "Cool Document Archive" /)
  assert.equal(formatTabCandidates(match.candidates, 1).includes(';'), false, 'candidate list is capped')
})

/* ---------------------------------------------------------------- */
/* stale-label retry hint                                            */
/* ---------------------------------------------------------------- */

test('formatLabelsHint caps the label list and length', () => {
  const labels = Array.from({ length: 40 }, (_, index) => ({
    id: index + 1,
    role: 'button',
    text: `Action ${index + 1} ${'x'.repeat(48)}`,
  }))
  const hint = formatLabelsHint(labels)
  assert.match(hint, /^Current labels: \[1\] button "Action 1 /)
  const listed = hint.split('; [')
  assert.ok(listed.length <= 25, `lists at most 25 labels (${listed.length})`)
  assert.ok(hint.length <= 1_300, `hint stays near 1200 chars (${hint.length})`)
  assert.match(hint, /more$/, 'truncation is reported')
})

test('formatLabelsHint puts the failed element first and handles empty lists', () => {
  const labels = [
    { id: 5, role: 'link', text: 'Home' },
    { id: 6, role: 'button', text: 'Continue' },
    { id: 7, role: 'button', text: 'Continue to checkout' },
  ]
  const hint = formatLabelsHint(labels, { preferText: 'Continue' })
  assert.match(hint, /^Current labels: \[6\] button "Continue"; \[7\] button "Continue to checkout"; \[5\] link "Home"$/)
  assert.equal(formatLabelsHint([]), 'Current labels: none visible on the page right now.')
  assert.equal(
    formatLabelsHint([{ id: 1, role: 'button', text: 'Go' }], { maxLabels: 1, maxChars: 20 }).startsWith('Current labels:'),
    true,
  )
})

/* ---------------------------------------------------------------- */
/* stale-label signature recovery                                    */
/* ---------------------------------------------------------------- */

const INBOX_SIGNATURE = { tag: 'a', role: 'link', text: 'Inbox 1,819 unread' }

test('isRecoverableLabelCode recovers only codes whose element is gone', () => {
  // DETACHED (re-rendered node) and UNKNOWN_LABEL (id pruned or context reset)
  // both mean the old element is gone; a fresh pass may hold its replacement.
  assert.equal(isRecoverableLabelCode('DETACHED'), true)
  assert.equal(isRecoverableLabelCode('UNKNOWN_LABEL'), true)
  // A box-less element still exists, so retrying there would be a lookalike.
  assert.equal(isRecoverableLabelCode('NOT_VISIBLE'), false)
  assert.equal(isRecoverableLabelCode('OBSCURED'), false, 'a covered element is still the same element')
  assert.equal(isRecoverableLabelCode('DISABLED'), false)
  assert.equal(isRecoverableLabelCode(undefined), false)
  assert.equal(isRecoverableLabelCode('CLICK_FAILED'), false)
})

test('resolveLabelSignature recovers the one exact match from a fresh label pass', () => {
  const labels = [
    { id: 1, tag: 'button', role: 'button', text: 'Main menu' },
    { id: 49, tag: 'a', role: 'link', text: 'Inbox 1,819 unread' },
    { id: 117, tag: 'a', role: 'link', text: 'Starred' },
  ]
  const resolved = resolveLabelSignature(labels, INBOX_SIGNATURE)
  assert.equal(resolved.matched, true)
  assert.equal(resolved.label.id, 49, 'the replacement element is found by its signature, not its old id')
  assert.equal(resolved.label.text, 'Inbox 1,819 unread')
  assert.equal(resolved.candidateCount, 3)
})

test('resolveLabelSignature refuses duplicate signature candidates', () => {
  const labels = [
    { id: 12, tag: 'button', role: 'button', text: 'Compose' },
    { id: 13, tag: 'button', role: 'button', text: 'Compose' },
    { id: 14, tag: 'button', role: 'button', text: 'Archive' },
  ]
  const resolved = resolveLabelSignature(labels, { tag: 'button', role: 'button', text: 'Compose' })
  assert.equal(resolved.matched, false, 'two identical controls cannot be told apart, so nothing is clicked')
  assert.equal(resolved.reason, 'AMBIGUOUS')
  assert.equal(resolved.matchCount, 2)
  assert.equal(resolved.candidateCount, 3)
})

test('resolveLabelSignature refuses when the candidate is gone', () => {
  const labels = [{ id: 3, tag: 'a', role: 'link', text: 'Starred' }]
  const resolved = resolveLabelSignature(labels, INBOX_SIGNATURE)
  assert.equal(resolved.matched, false)
  assert.equal(resolved.reason, 'NO_MATCH')
  assert.equal(resolved.matchCount, 0)

  const empty = resolveLabelSignature([], INBOX_SIGNATURE)
  assert.equal(empty.matched, false)
  assert.equal(empty.reason, 'NO_MATCH')
  assert.equal(empty.candidateCount, 0, 'a view with no labels can never recover a stale id')
})

test('resolveLabelSignature refuses a mismatched tag, role, or text', () => {
  const labels = [{ id: 7, tag: 'button', role: 'button', text: 'Continue' }]
  const mismatches = [
    { tag: 'a', role: 'button', text: 'Continue' },
    { tag: 'button', role: 'link', text: 'Continue' },
    { tag: 'button', role: 'button', text: 'Continue to checkout' },
    { tag: 'button', role: 'button', text: 'continue' },
  ]
  for (const signature of mismatches) {
    const resolved = resolveLabelSignature(labels, signature)
    assert.equal(resolved.matched, false, `${JSON.stringify(signature)} must not match`)
    assert.equal(resolved.reason, 'NO_MATCH')
  }
})

test('resolveLabelSignature matches the same text after re-reading collapsed whitespace', () => {
  // A fresh label pass reads innerText again, so line breaks and padding can
  // differ from the recorded signature without the element having changed.
  const labels = [{ id: 8, tag: 'button', role: 'button', text: 'Continue to checkout' }]
  const resolved = resolveLabelSignature(labels, { tag: 'Button', role: 'BUTTON', text: '  Continue\n to   checkout  ' })
  assert.equal(resolved.matched, true)
  assert.equal(resolved.label.id, 8)
})

test('resolveLabelSignature refuses a signature with no identifying text', () => {
  // Tag+role alone would match any icon button of the same shape: a guess.
  const labels = [{ id: 3, tag: 'button', role: 'button', text: '' }]
  const resolved = resolveLabelSignature(labels, { tag: 'button', role: 'button', text: '' })
  assert.equal(resolved.matched, false)
  assert.equal(resolved.reason, 'WEAK_SIGNATURE')
})

test('resolveLabelSignature keeps recovery inside the recorded frame', () => {
  const labels = [
    { id: 5, tag: 'a', role: 'link', text: 'Home' },
    { id: 100005, tag: 'a', role: 'link', text: 'Home', frame: 1 },
  ]
  const top = resolveLabelSignature(labels, { tag: 'a', role: 'link', text: 'Home', frame: 0 })
  assert.equal(top.label.id, 5, 'a top-frame signature only matches top-frame labels')
  const child = resolveLabelSignature(labels, { tag: 'a', role: 'link', text: 'Home', frame: 1 })
  assert.equal(child.label.id, 100005, 'an iframe signature only matches that iframe')
  const gone = resolveLabelSignature([labels[0]], { tag: 'a', role: 'link', text: 'Home', frame: 1 })
  assert.equal(gone.matched, false, 'a same-text control in another frame is a different element')
  assert.equal(gone.reason, 'NO_MATCH')
})

test('resolveLabelSignature ignores malformed candidate entries', () => {
  const labels = [null, {}, { id: 'abc', tag: 'a', role: 'link', text: 'Inbox 1,819 unread' }]
  const resolved = resolveLabelSignature(labels, INBOX_SIGNATURE)
  assert.equal(resolved.matched, false)
  assert.equal(resolved.reason, 'NO_MATCH')
  assert.equal(resolved.candidateCount, 0, 'labels without a numeric id are not candidates')
  assert.equal(resolveLabelSignature(undefined, INBOX_SIGNATURE).reason, 'NO_MATCH')
})

/* ---------------------------------------------------------------- */
/* capture watchdog and cooldown circuit                             */
/* ---------------------------------------------------------------- */

test('capture timeout opens the circuit without stealing window focus', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 })
  const previousChrome = globalThis.chrome
  let resolveHung
  let calls = 0
  let focusCalls = 0
  globalThis.chrome = {
    tabs: {
      captureVisibleTab: () => {
        calls += 1
        if (calls === 1) return new Promise(resolve => { resolveHung = resolve })
        return Promise.resolve(`data:image/jpeg;base64,capture-${calls}`)
      },
    },
    windows: { update: async () => { focusCalls += 1 } },
  }
  t.after(() => { globalThis.chrome = previousChrome })

  const result = captureVisibleTab(1, 72)
  const rejection = assert.rejects(result, error => error.code === 'CAPTURE_TIMEOUT')
  await Promise.resolve()
  await Promise.resolve()
  t.mock.timers.tick(5_000)
  await rejection
  assert.equal(focusCalls, 0, 'a timed-out capture never yanks the user focus back to Chrome')
  assert.equal(calls, 1, 'a timed-out capture does not blindly retry the same hung call')

  const paused = captureVisibleTab(1, 72)
  await assert.rejects(paused, error => error.code === 'CAPTURE_COOLDOWN')
  assert.equal(calls, 1, 'the cooldown refuses a retry instead of piling up another hung call')

  t.mock.timers.tick(30_000)
  assert.equal((await captureVisibleTab(1, 72)).dataUrl, 'data:image/jpeg;base64,capture-2')
  assert.equal(calls, 2)
  assert.equal(focusCalls, 0, 'recovery never steals focus either')
  resolveHung('data:image/jpeg;base64,late')
})

test('persistent capture timeout releases the queue, blocks retries during cooldown, and ignores late settlement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 })
  const previousChrome = globalThis.chrome
  const hung = []
  let calls = 0
  let focusCalls = 0
  globalThis.chrome = {
    tabs: {
      captureVisibleTab: () => {
        calls += 1
        if (calls <= 1) return new Promise(resolve => hung.push(resolve))
        return Promise.resolve(`data:image/jpeg;base64,capture-${calls}`)
      },
    },
    windows: { update: async () => { focusCalls += 1 } },
  }
  t.after(() => { globalThis.chrome = previousChrome })

  const first = captureVisibleTab(1, 72)
  const firstRejection = assert.rejects(first, error => error.code === 'CAPTURE_TIMEOUT')
  const queued = captureVisibleTab(1, 72)
  const queuedRejection = assert.rejects(queued, error => error.code === 'CAPTURE_COOLDOWN')
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(calls, 1, 'the first Chrome call and its watchdog have started')
  t.mock.timers.tick(5_000)
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
  await firstRejection
  await queuedRejection
  assert.equal(focusCalls, 0, 'timed-out captures never steal focus')
  assert.equal(calls, 1, 'the queued capture fails without another Chrome call')

  t.mock.timers.tick(30_000)
  const recovered = await captureVisibleTab(1, 72)
  assert.equal(recovered.dataUrl, 'data:image/jpeg;base64,capture-2')
  assert.equal(calls, 2, 'recovery proceeds while the original Chrome promise is still pending')

  for (const resolve of hung) resolve('data:image/jpeg;base64,late')
  await Promise.resolve()
  await Promise.resolve()
  const afterLateSettlement = await captureVisibleTab(1, 72)
  assert.equal(afterLateSettlement.dataUrl, 'data:image/jpeg;base64,capture-3')
  assert.equal(calls, 3, 'late settlement neither rejects nor blocks later captures')
})

test('viewport capture plan follows window focus and state', () => {
  assert.equal(viewportCapturePlan(undefined), 'visible-first')
  assert.equal(viewportCapturePlan({}), 'visible-first')
  assert.equal(viewportCapturePlan({ focused: true, state: 'normal' }), 'visible-first')
  assert.equal(viewportCapturePlan({ focused: true, state: 'maximized' }), 'visible-first')
  assert.equal(viewportCapturePlan({ focused: false, state: 'normal' }), 'page-first')
  assert.equal(viewportCapturePlan({ focused: false, state: 'maximized' }), 'page-first')
  assert.equal(viewportCapturePlan({ focused: false, state: 'fullscreen' }), 'page-first')
  assert.equal(viewportCapturePlan({ focused: false, state: 'minimized' }), 'page-only')
  assert.equal(viewportCapturePlan({ focused: true, state: 'minimized' }), 'page-only')
})

test('capture keeps transient readback retry under the watchdog', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 200_000 })
  const previousChrome = globalThis.chrome
  let calls = 0
  globalThis.chrome = {
    tabs: {
      captureVisibleTab: () => {
        calls += 1
        return calls === 1
          ? Promise.reject(new Error('image readback failed'))
          : Promise.resolve('data:image/jpeg;base64,retry-ok')
      },
    },
  }
  t.after(() => { globalThis.chrome = previousChrome })

  const result = captureVisibleTab(1, 72)
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
  assert.equal(calls, 1)
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
  t.mock.timers.tick(150)
  assert.equal((await result).dataUrl, 'data:image/jpeg;base64,retry-ok')
  assert.equal(calls, 2)
})

/* ---------------------------------------------------------------- */
/* wait_for validation                                               */
/* ---------------------------------------------------------------- */

test('parseWaitForArgs validates URL, idle, and exact safe-integer delays', () => {
  assert.deepEqual(parseWaitForArgs({ url: '/ready', idle: false, ms: 0 }), {
    conditions: { url: '/ready', ms: 0 },
    timeoutMs: 10_000,
  })
  assert.throws(() => parseWaitForArgs({ idle: false }), error => error.code === 'BAD_WAIT')
  assert.throws(() => parseWaitForArgs({ url: '' }), error => error.code === 'BAD_WAIT')
  assert.throws(() => parseWaitForArgs({ text: '' }), error => error.code === 'BAD_WAIT')
  assert.deepEqual(parseWaitForArgs({ text: '', url: '/ready' }).conditions, { url: '/ready' })
  assert.deepEqual(parseWaitForArgs({ text: '', ms: 0 }).conditions, { ms: 0 })
  assert.deepEqual(parseWaitForArgs({ text: '', idle: true }).conditions, { idle: true })
  assert.throws(() => parseWaitForArgs({ idle: 'false' }), error => error.code === 'BAD_WAIT')
  for (const ms of [1.2, '100', Number.NaN, Number.MAX_SAFE_INTEGER + 1, -1, 30_001]) {
    assert.throws(() => parseWaitForArgs({ ms }), error => error.code === 'BAD_WAIT', `ms=${String(ms)}`)
  }
  assert.equal(parseWaitForArgs({ ms: 5_000 }).conditions.ms, 5_000)
  assert.equal(parseWaitForArgs({ ms: 30_000, reason: 'countdown timer' }).conditions.ms, 30_000)
  assert.throws(() => parseWaitForArgs({ ms: 5_001 }), error => error.code === 'BAD_WAIT')
  assert.throws(() => parseWaitForArgs({ ms: 6_000, reason: '   ' }), error => error.code === 'BAD_WAIT')
  assert.throws(() => parseWaitForArgs({ ms: 6_000, reason: 'r'.repeat(201) }), error => error.code === 'BAD_WAIT')
})

test('parseWaitForArgs expands only omitted timeouts and rejects explicit timeout before ms', () => {
  assert.equal(parseWaitForArgs({ ms: 20_000, reason: 'timer' }).timeoutMs, 20_000)
  assert.equal(parseWaitForArgs({ ms: 20_000, timeout_ms: 20_000, reason: 'timer' }).timeoutMs, 20_000)
  assert.throws(
    () => parseWaitForArgs({ ms: 20_000, timeout_ms: 19_999 }),
    error => error.code === 'BAD_WAIT',
  )
})

/* ---------------------------------------------------------------- */
/* scrollPage: default overflow:visible & atCssX/atCssY targeting    */
/* ---------------------------------------------------------------- */

function setupScrollDom(t, { docOverflowY = 'visible', docScrollHeight = 2000, docScrollTop = 0, bodyOverflowY = 'visible' } = {}) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  })
  const makeEl = (tag, opts = {}) => {
    const el = {
      nodeType: 1,
      tagName: tag,
      id: opts.id ?? '',
      className: opts.className ?? '',
      clientHeight: opts.clientHeight ?? 600,
      scrollHeight: opts.scrollHeight ?? 600,
      clientWidth: opts.clientWidth ?? 1000,
      scrollWidth: opts.scrollWidth ?? 1000,
      scrollTop: opts.scrollTop ?? 0,
      scrollLeft: opts.scrollLeft ?? 0,
      overflowY: opts.overflowY ?? 'visible',
      overflowX: opts.overflowX ?? 'visible',
      rect: opts.rect ?? { left: 0, top: 0, right: 1000, bottom: 600 },
      parentElement: null,
      getAttribute: () => opts.role ?? null,
      getBoundingClientRect: () => ({ ...el.rect }),
      scrollTo({ top, left }) {
        if (typeof top === 'number') el.scrollTop = Math.max(0, Math.min(Math.max(0, el.scrollHeight - el.clientHeight), top))
        if (typeof left === 'number') el.scrollLeft = Math.max(0, Math.min(Math.max(0, el.scrollWidth - el.clientWidth), left))
      },
    }
    return el
  }
  const html = makeEl('HTML', { clientHeight: 600, scrollHeight: docScrollHeight, scrollTop: docScrollTop, overflowY: docOverflowY })
  const body = makeEl('BODY', { overflowY: bodyOverflowY })
  body.parentElement = html
  const leftPane = makeEl('DIV', { id: 'left', overflowY: 'auto', clientHeight: 400, scrollHeight: 1600, rect: { left: 0, top: 100, right: 300, bottom: 500 } })
  const rightPane = makeEl('DIV', { id: 'right', overflowY: 'auto', clientHeight: 400, scrollHeight: 2400, rect: { left: 320, top: 100, right: 980, bottom: 500 } })
  leftPane.parentElement = body
  rightPane.parentElement = body
  const leafLeft = makeEl('SPAN', { rect: { left: 20, top: 150, right: 200, bottom: 200 } })
  leafLeft.parentElement = leftPane
  const leafRight = makeEl('SPAN', { rect: { left: 400, top: 150, right: 800, bottom: 200 } })
  leafRight.parentElement = rightPane

  globalThis.window = { innerWidth: 1000, innerHeight: 600 }
  globalThis.requestAnimationFrame = cb => setTimeout(cb, 0)
  globalThis.getComputedStyle = el => ({ overflowY: el.overflowY ?? 'visible', overflowX: el.overflowX ?? 'visible' })
  globalThis.document = {
    scrollingElement: html,
    documentElement: html,
    body,
    elementFromPoint: (x, y) => {
      if (x < 300 && y >= 100) return leafLeft
      if (x >= 320 && y >= 100) return leafRight
      return body
    },
  }
  return { html, body, leftPane, rightPane }
}

test('scrollPage scrolls default overflow:visible document and targets nested container under atCssX/atCssY', async t => {
  const visibleDoc = setupScrollDom(t, { docOverflowY: 'visible', docScrollHeight: 2000 })
  const resDoc = await scrollPage('down', 0.5, 250)
  assert.equal(resDoc.container, 'document')
  assert.equal(resDoc.moved.dy, 250)
  assert.equal(visibleDoc.html.scrollTop, 250)

  // Pointing inside leftPane scrolls leftPane even though rightPane is larger and doc can scroll.
  const targeted = setupScrollDom(t, { docOverflowY: 'visible', docScrollHeight: 2000 })
  const resLeft = await scrollPage('down', 0.5, 180, 50, 160)
  assert.equal(resLeft.container, 'div#left')
  assert.equal(resLeft.moved.dy, 180)
  assert.equal(targeted.leftPane.scrollTop, 180)
  assert.equal(targeted.html.scrollTop, 0)

  // overflowY:hidden on body blocks doc scrolling and falls back to largest scrollable pane.
  const lockedDoc = setupScrollDom(t, { docOverflowY: 'visible', bodyOverflowY: 'hidden', docScrollHeight: 2000 })
  const resFallback = await scrollPage('down', 0.5, 200)
  assert.equal(resFallback.container, 'div#right')
  assert.equal(lockedDoc.rightPane.scrollTop, 200)
  assert.equal(lockedDoc.html.scrollTop, 0)
})

/* ---------------------------------------------------------------- */
/* waitForConditionsPage & waitForTabConditions                      */
/* ---------------------------------------------------------------- */

test('gone waits require text and never treat an unseen target as disappeared', async t => {
  assert.equal(parseWaitForArgs({ text: 'Loading', gone: true }).conditions.gone, true)
  for (const args of [{ gone: true }, { text: ' ', gone: true }, { text: 'Loading', gone: 'yes' }]) {
    assert.throws(() => parseWaitForArgs(args), error => error.code === 'BAD_WAIT')
  }
  assert.deepEqual(parseWaitForArgs({ text: 'Loading', gone: false }).conditions, { text: 'Loading' })
  setupIdleDom(t)
  document.body.innerText = ''
  const unseen = await waitForConditionsPage({ text: 'Loading', gone: true }, 1_600)
  assert.equal(unseen.found, false)
  assert.equal(unseen.status, 'not-observed')
  assert.equal(unseen.goneState.observed, false)
  assert.ok(unseen.elapsedMs >= 1_500 && unseen.elapsedMs < 1_800)
})

test('gone waits carry observation across slices but not replacement documents', async t => {
  setupIdleDom(t)
  document.body.innerText = 'Loading'
  const present = await waitForConditionsPage({ text: 'Loading', gone: true }, 0)
  assert.equal(present.found, false)
  assert.equal(present.goneState.observed, true)
  document.body.innerText = ''
  const gone = await waitForConditionsPage({ text: 'Loading', gone: true, goneState: present.goneState }, 0)
  assert.equal(gone.found, true)
  assert.equal(gone.status, 'gone')
  const replaced = await waitForConditionsPage({
    text: 'Loading', gone: true, goneState: { ...present.goneState, timeOrigin: -1 },
  }, 0)
  assert.equal(replaced.found, false)
  assert.equal(replaced.goneState.observed, false)
  const conjunction = await waitForConditionsPage({
    text: 'Loading', gone: true, url: '/other', goneState: present.goneState,
  }, 0)
  assert.equal(conjunction.found, false, 'disappearance does not override a URL condition')
})

test('gone waits keep multiple visible matches pending and respect a short observation deadline', async t => {
  setupIdleDom(t)
  const previousStyle = globalThis.getComputedStyle
  t.after(() => { globalThis.getComputedStyle = previousStyle })
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' })
  document.body.innerText = ''
  const control = () => ({
    parentElement: null,
    getClientRects: () => [{}],
    getAttribute: name => name === 'aria-label' ? 'Loading' : null,
  })
  const controls = [control(), control()]
  document.querySelectorAll = () => controls
  const first = await waitForConditionsPage({ text: 'Loading', gone: true }, 0)
  controls.pop()
  const second = await waitForConditionsPage({ text: 'Loading', gone: true, goneState: first.goneState }, 0)
  assert.equal(second.found, false)
  controls.pop()
  assert.equal((await waitForConditionsPage({ text: 'Loading', gone: true, goneState: second.goneState }, 0)).found, true)
  const short = await waitForConditionsPage({ text: 'Loading', gone: true }, 150)
  assert.equal(short.found, false)
  assert.equal(short.goneState.observed, false)
  assert.ok(short.elapsedMs >= 150 && short.elapsedMs < 500, 'grace cannot extend the observation deadline')
})

test('waitForConditionsPage matches bare domains on origin+pathname while query/hash substrings check full href', async t => {
  const prev = { location: globalThis.location, document: globalThis.document }
  t.after(() => {
    globalThis.location = prev.location
    globalThis.document = prev.document
  })
  globalThis.document = { body: { innerText: 'Ready' }, documentElement: {} }

  // Google search containing target domain in query param must NOT match bare-domain wait.
  globalThis.location = { href: 'https://www.google.com/search?q=example.com' }
  assert.equal((await waitForConditionsPage({ text: null, url: 'example.com', idle: false }, 0)).found, false)

  // Direct landing on the domain/path matches even with extra query params, and query waits still work.
  globalThis.location = { href: 'https://example.com/dashboard?tab=2#section' }
  assert.equal((await waitForConditionsPage({ text: null, url: 'example.com', idle: false }, 0)).found, true)
  assert.equal((await waitForConditionsPage({ text: null, url: '/dashboard', idle: false }, 0)).found, true)
  assert.equal((await waitForConditionsPage({ text: null, url: '?tab=2', idle: false }, 0)).found, true)
  assert.equal((await waitForConditionsPage({ text: null, url: '#section', idle: false }, 0)).found, true)
})

/**
 * Minimal page globals for idle waits: a MutationObserver whose callbacks the
 * test drives, a document that reports a loaded state, and an XMLHttpRequest
 * whose instances stay "in flight" until the test finishes them.
 */
function setupIdleDom(t, { readyState = 'complete' } = {}) {
  const prev = {
    MutationObserver: globalThis.MutationObserver,
    XMLHttpRequest: globalThis.XMLHttpRequest,
    document: globalThis.document,
    location: globalThis.location,
    window: globalThis.window,
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  })
  const observers = []
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.observing = false
      observers.push(this)
    }
    observe() { this.observing = true }
    disconnect() { this.observing = false }
  }
  class FakeXhr {
    constructor() {
      this.readyState = 1
      this.listeners = new Map()
    }
    addEventListener(type, listener) {
      const list = this.listeners.get(type) ?? []
      list.push(listener)
      this.listeners.set(type, list)
    }
    send() { this.sent = true }
    finish() {
      this.readyState = 4
      for (const listener of this.listeners.get('loadend') ?? []) listener()
    }
  }
  globalThis.MutationObserver = FakeMutationObserver
  globalThis.XMLHttpRequest = FakeXhr
  globalThis.window = undefined
  globalThis.location = { href: 'https://example.test/stream' }
  globalThis.document = { readyState, body: { innerText: 'partial answer' }, documentElement: {} }
  return {
    mutate: () => { for (const observer of observers) if (observer.observing) observer.callback() },
    newXhr: () => new FakeXhr(),
  }
}

test('waitForConditionsPage idle holds for the whole quiet window and never settles a mutating page', async t => {
  const dom = setupIdleDom(t)

  // The default quiet window is no longer 300ms: a still DOM only counts after ~1s.
  const settled = await waitForConditionsPage({ text: null, url: null, idle: true }, 1_500)
  assert.equal(settled.found, true)
  assert.ok(settled.elapsedMs >= 1_000, `idle resolved after ${settled.elapsedMs}ms, inside the quiet window`)

  // A budget too short for the default window is capped instead of never resolving.
  const capped = await waitForConditionsPage({ text: null, url: null, idle: true }, 700)
  assert.equal(capped.found, true)
  assert.ok(capped.elapsedMs >= 500 && capped.elapsedMs < 700, `capped idle resolved after ${capped.elapsedMs}ms`)

  // A page that keeps mutating is never idle, whatever the window.
  const timer = setInterval(() => dom.mutate(), 100)
  const busy = await waitForConditionsPage({ text: null, url: null, idle: true, idleMs: 300 }, 600)
  clearInterval(timer)
  assert.equal(busy.found, false, 'a page that keeps mutating must not be reported idle')
})

test('waitForConditionsPage idle stays false while a request started during the wait is in flight', async t => {
  const dom = setupIdleDom(t)

  // The wrappers are installed synchronously, so a request opened right after
  // the call is tracked for the whole wait.
  const open = waitForConditionsPage({ text: null, url: null, idle: true, idleMs: 300 }, 600)
  dom.newXhr().send()
  const busy = await open
  assert.equal(busy.found, false, 'an in-flight XHR keeps a quiet DOM non-idle')

  const closing = waitForConditionsPage({ text: null, url: null, idle: true, idleMs: 300 }, 900)
  const xhr = dom.newXhr()
  xhr.send()
  setTimeout(() => xhr.finish(), 120)
  const settled = await closing
  assert.equal(settled.found, true, 'idle resolves once the request ends and the window elapses')
  assert.ok(settled.elapsedMs >= 400, `idle resolved after ${settled.elapsedMs}ms, before the window restarted`)

  // A document that has not finished loading is not idle either.
  setupIdleDom(t, { readyState: 'interactive' })
  const loading = await waitForConditionsPage({ text: null, url: null, idle: true, idleMs: 300 }, 600)
  assert.equal(loading.found, false, 'a document still loading is not idle')
})

test('waitForTabConditions sizes one slice for the whole idle quiet window and keeps text polls at 500ms', async t => {
  const prev = globalThis.chrome
  t.after(() => { globalThis.chrome = prev })
  const calls = []
  const evt = () => ({ addListener() {}, removeListener() {} })
  globalThis.chrome = {
    windows: { getCurrent: async () => ({ id: 1 }) },
    tabs: {
      onUpdated: evt(),
      onRemoved: evt(),
      get: async id => ({ id, windowId: 1, url: 'https://example.test/ready', status: 'complete' }),
    },
    scripting: {
      executeScript: async request => {
        calls.push(request.args)
        return [{ result: { found: true, elapsedMs: 5 } }]
      },
    },
  }
  const tab = { id: 7, windowId: 1, url: 'https://example.test/ready', status: 'complete' }

  const idle = await waitForTabConditions(tab, { conditions: { idle: true, ms: 0 }, timeoutMs: 10_000 })
  assert.equal(idle.found, true)
  assert.deepEqual(calls.at(-1)[0], { text: null, url: null, idle: true, idleMs: 1_000 })
  assert.equal(calls.at(-1)[1], 1_250, 'one observation must cover the whole quiet window')

  const text = await waitForTabConditions(tab, { conditions: { text: 'Ready', ms: 0 }, timeoutMs: 10_000 })
  assert.equal(text.found, true)
  assert.deepEqual(calls.at(-1)[0], { text: 'Ready', url: null, idle: false })
  assert.equal(calls.at(-1)[1], 500)
})

test('waitForTabConditions recovers across multiple redirect hops within timeout', async t => {
  const prev = globalThis.chrome
  t.after(() => { globalThis.chrome = prev })
  const urls = ['https://start.test/', 'https://hop1.test/', 'https://hop2.test/', 'https://final.test/done']
  let step = 0
  const evt = () => ({ addListener() {}, removeListener() {} })
  globalThis.chrome = {
    windows: { getCurrent: async () => ({ id: 1 }) },
    tabs: {
      onUpdated: evt(),
      onRemoved: evt(),
      get: async id => ({ id, windowId: 1, url: urls[Math.min(step, urls.length - 1)], status: 'complete' }),
    },
    scripting: {
      executeScript: async () => {
        if (step < urls.length - 1) {
          step += 1
          const err = new Error('Frame was removed.')
          err.code = 'SCRIPT_FAILED'
          throw err
        }
        return [{ result: { found: true, elapsedMs: 10 } }]
      },
    },
  }
  const res = await waitForTabConditions(
    { id: 9, windowId: 1, url: urls[0], status: 'complete' },
    { conditions: { url: 'final.test', ms: 0 }, timeoutMs: 5_000 },
  )
  assert.equal(res.found, true)
  assert.equal(res.timedOut, false)
  assert.deepEqual(res.navigatedDuringWait, { from: 'https://start.test/', to: 'https://final.test/done' })
})

test('a pure ms wait succeeds on a non-capturable tab, while page conditions still fail closed', async t => {
  const prev = globalThis.chrome
  t.after(() => { globalThis.chrome = prev })
  const evt = () => ({ addListener() {}, removeListener() {} })
  globalThis.chrome = {
    windows: { getCurrent: async () => ({ id: 1 }) },
    tabs: {
      onUpdated: evt(),
      onRemoved: evt(),
      get: async id => ({ id, windowId: 1, url: 'https://after.test/landing', status: 'complete' }),
    },
    scripting: {
      executeScript: async () => { throw new Error('no page script on about:blank') },
    },
  }
  const blank = { id: 4, windowId: 1, url: 'about:blank', status: 'complete' }

  // A fixed sleep needs no capture and no page script (2026-12-02: a pure
  // ms wait on a transient download tab failed with PROTECTED_PAGE).
  const slept = await waitForTabConditions(blank, { conditions: { ms: 5 }, timeoutMs: 1_000 })
  assert.equal(slept.found, true)
  assert.equal(slept.timedOut, false)
  assert.deepEqual(slept.navigatedDuringWait, { from: 'about:blank', to: 'https://after.test/landing' })

  // A page condition still requires a capturable tab, and a missing tab still fails.
  await assert.rejects(
    () => waitForTabConditions(blank, { conditions: { text: 'Ready', ms: 0 }, timeoutMs: 200 }),
    error => error.code === 'PROTECTED_PAGE',
  )
  await assert.rejects(
    () => waitForTabConditions({ url: 'about:blank' }, { conditions: { ms: 5 }, timeoutMs: 200 }),
    error => error.code === 'NO_TAB',
  )
})

test('tabs.activate returns tab facts for a non-capturable tab and settles a stolen activation', async t => {
  const prev = globalThis.chrome
  t.after(() => { globalThis.chrome = prev })
  const evt = () => ({ addListener() {}, removeListener() {} })
  const updates = []
  let activeId = 9
  globalThis.chrome = {
    windows: { getCurrent: async () => ({ id: 1 }) },
    tabs: {
      onActivated: evt(),
      onRemoved: evt(),
      onUpdated: evt(),
      get: async id => ({ id, windowId: 1, title: 'Download', url: 'about:blank', status: 'complete' }),
      update: async (id, props) => { updates.push([id, props]); activeId = id },
      query: async () => [{ id: activeId, windowId: 1, active: true, title: 'Download', url: 'about:blank', status: 'complete' }],
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => ({}),
      onDetach: evt(),
      onEvent: evt(),
    },
  }

  // A transient download tab steals the activation for the first reads.
  const originalQuery = globalThis.chrome.tabs.query
  let reads = 0
  globalThis.chrome.tabs.query = async (...args) => {
    reads += 1
    if (reads <= 2) return [{ id: 9, windowId: 1, active: true, title: 'Other download', url: 'about:blank', status: 'complete' }]
    return originalQuery(...args)
  }

  const result = await execute('tabs.activate', { tab_id: 5 }, {})
  assert.equal(result.op, 'tabs.activate')
  assert.equal(result.requestedTabId, 5)
  assert.equal(result.protectedPage, true, 'about:blank cannot be captured but must not fail the switch')
  assert.equal(result.view, 'none')
  assert.match(result.note, /blocks screenshots and scripts/)
  assert.equal(result.tab.url, 'about:blank')
  assert.ok(updates.length >= 2, 'the activation is retried instead of failing with ACTIVATE_FAILED')
})

test('waitForPaint popup branch and scrollPage resolve promptly when requestAnimationFrame stalls on an unfocused/occluded window', async t => {
  const dom = setupScrollDom(t, { docOverflowY: 'visible', docScrollHeight: 2000 })
  // Simulate a background/occluded browser window where rAF callbacks never fire.
  globalThis.requestAnimationFrame = () => 1
  const popupEl = {
    getBoundingClientRect: () => ({ width: 120, height: 240 }),
  }
  globalThis.document.querySelectorAll = () => [popupEl]
  globalThis.getComputedStyle = el => ({
    display: 'block',
    visibility: 'visible',
    opacity: '1',
    overflowY: el.overflowY ?? 'visible',
    overflowX: el.overflowX ?? 'visible',
  })

  const paintStart = Date.now()
  await waitForPaint(120)
  assert.ok(Date.now() - paintStart < 1_000, 'waitForPaint must not hang when rAF is throttled')

  const scrollStart = Date.now()
  const scrolled = await scrollPage('down', 0.5, 200)
  assert.ok(Date.now() - scrollStart < 1_000, 'scrollPage must not hang when rAF is throttled')
  assert.equal(scrolled.moved.dy, 200)
  assert.equal(dom.html.scrollTop, 200)
})

test('sameLabelRegistryUrl tolerates Google Docs heading/bookmark hash updates while staying strict on tabs, docs, and SPA hashes', () => {
  const base = 'https://docs.google.com/document/d/1NjhSTTQJpJ1ozQSIESbXQVkI61fH_QPl7iW83jYtXbY/edit?tab=t.0'
  assert.equal(sameLabelRegistryUrl(base, `${base}#heading=h.zege9a6cp2ld`), true)
  assert.equal(sameLabelRegistryUrl(`${base}#heading=h.zege9a6cp2ld`, base), true)
  assert.equal(sameLabelRegistryUrl(`${base}#heading=h.one`, `${base}#bookmark=id.two`), true)

  // Different Docs document tab or different document ID must fail closed.
  assert.equal(sameLabelRegistryUrl(base, 'https://docs.google.com/document/d/1NjhSTTQJpJ1ozQSIESbXQVkI61fH_QPl7iW83jYtXbY/edit?tab=t.2'), false)
  assert.equal(sameLabelRegistryUrl(base, 'https://docs.google.com/document/d/OTHER_DOC/edit?tab=t.0'), false)

  // Ordinary hash-routed SPAs stay strictly exact.
  assert.equal(sameLabelRegistryUrl('https://app.example.com/#/inbox', 'https://app.example.com/#/sent'), false)
  assert.equal(sameLabelRegistryUrl('https://app.example.com/#/inbox', 'https://app.example.com/#/inbox'), true)
})

test('waitForPaint settles a newly mounted modal iframe on load once and skips already-settled or tiny iframes', async t => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    modalIframes: globalThis.__crazyagentModalIframes,
  }
  t.after(() => {
    globalThis.window = prev.window
    globalThis.document = prev.document
    globalThis.getComputedStyle = prev.getComputedStyle
    globalThis.requestAnimationFrame = prev.requestAnimationFrame
    globalThis.__crazyagentModalIframes = prev.modalIframes
  })
  globalThis.__crazyagentModalIframes = undefined
  globalThis.window = { innerWidth: 1280, innerHeight: 800 }
  globalThis.requestAnimationFrame = cb => setTimeout(cb, 0)

  const listeners = new Set()
  let src = 'https://modal.example.test/share'
  let visible = true
  const modalIframe = {
    tagName: 'IFRAME',
    getAttribute: name => (name === 'src' ? src : null),
    closest: sel => (sel.includes('dialog') ? {} : null),
    getBoundingClientRect: () => (visible ? { left: 300, top: 150, right: 900, bottom: 600, width: 600, height: 450 } : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    addEventListener: (type, fn) => { if (type === 'load') listeners.add(fn) },
    removeEventListener: (type, fn) => { if (type === 'load') listeners.delete(fn) },
  }
  const tinyIframe = {
    tagName: 'IFRAME',
    getAttribute: () => 'https://tracker.example.test/pixel',
    closest: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 1, bottom: 1, width: 1, height: 1 }),
    addEventListener: () => { throw new Error('tiny iframe must not be awaited') },
  }
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1', position: 'static', zIndex: 'auto' })
  globalThis.document = {
    activeElement: null,
    documentElement: {},
    querySelectorAll: sel => (sel === 'iframe' ? [tinyIframe, modalIframe] : []),
  }

  // First call waits for the newly mounted modal iframe's load event (+ short paint grace).
  let resolved = false
  const firstWait = waitForPaint(120).then(() => { resolved = true })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(resolved, false, 'must wait for newly mounted modal iframe load')
  assert.equal(listeners.size, 1)
  for (const fn of [...listeners]) fn()
  await firstWait
  assert.equal(listeners.size, 0, 'load listener is cleaned up on settle')

  // Second call on the same already-settled modal iframe skips the modal wait immediately.
  const secondStart = Date.now()
  await waitForPaint(120)
  assert.ok(Date.now() - secondStart < 80, 'already-settled modal iframe adds no wait')
  assert.equal(listeners.size, 0)

  // Re-opening after hiding or changing src settles again.
  visible = false
  await waitForPaint(120)
  visible = true
  src = 'https://modal.example.test/share?v=2'
  let thirdResolved = false
  const thirdWait = waitForPaint(120).then(() => { thirdResolved = true })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(thirdResolved, false, 'reopened modal iframe with new src waits for load again')
  for (const fn of [...listeners]) fn()
  await thirdWait
})

test('waitForPaint late-mount poll finds an iframe that mounts after the call, stays bounded, and is inert when unused', async t => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    modalIframes: globalThis.__crazyagentModalIframes,
  }
  t.after(() => {
    globalThis.window = prev.window
    globalThis.document = prev.document
    globalThis.getComputedStyle = prev.getComputedStyle
    globalThis.requestAnimationFrame = prev.requestAnimationFrame
    globalThis.__crazyagentModalIframes = prev.modalIframes
  })
  globalThis.__crazyagentModalIframes = undefined
  globalThis.window = { innerWidth: 1280, innerHeight: 800 }
  globalThis.requestAnimationFrame = cb => setTimeout(cb, 0)
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1', position: 'static', zIndex: 'auto' })

  const listeners = new Set()
  let mounted = false
  const modalIframe = {
    tagName: 'IFRAME',
    getAttribute: name => (name === 'src' ? 'https://modal.example.test/share' : null),
    closest: sel => (sel.includes('dialog') ? {} : null),
    getBoundingClientRect: () => ({ left: 300, top: 150, right: 900, bottom: 600, width: 600, height: 450 }),
    addEventListener: (type, fn) => { if (type === 'load') listeners.add(fn) },
    removeEventListener: (type, fn) => { if (type === 'load') listeners.delete(fn) },
  }
  globalThis.document = {
    activeElement: null,
    documentElement: {},
    querySelectorAll: sel => (sel === 'iframe' && mounted ? [modalIframe] : []),
  }

  // No late budget: nothing is polled, so an iframe mounting later is not waited for.
  const plainStart = Date.now()
  assert.equal(await waitForPaint(120), undefined)
  assert.ok(Date.now() - plainStart < 200, 'without a late budget the call stays on the fast path')

  // The iframe mounts 200 ms after the call: it is found, then settled on load.
  setTimeout(() => { mounted = true }, 200)
  const lateStart = Date.now()
  const late = waitForPaint(120, 600)
  await new Promise(resolve => setTimeout(resolve, 450))
  assert.equal(listeners.size, 1, 'the late iframe is settled on load like an already-visible one')
  for (const fn of [...listeners]) fn()
  const outcome = await late
  assert.equal(outcome.lateModal, 'found')
  assert.ok(outcome.waitedMs >= 150 && outcome.waitedMs < 450, `found soon after mounting, not at the ceiling (${outcome.waitedMs} ms)`)
  assert.ok(Date.now() - lateStart < 1_500)
  assert.equal(listeners.size, 0)

  // Already visible and settled: nothing is late, so no poll.
  const settledStart = Date.now()
  assert.equal(await waitForPaint(120, 600), undefined)
  assert.ok(Date.now() - settledStart < 200, 'a visible settled modal iframe skips the late poll')

  // Never mounts: the poll ends at its ceiling and falls to the fast path.
  mounted = false
  const neverStart = Date.now()
  const never = await waitForPaint(120, 300)
  const neverMs = Date.now() - neverStart
  assert.equal(never.lateModal, 'none')
  assert.ok(neverMs >= 250 && neverMs < 700, `bounded by the late budget (${neverMs} ms)`)

  // The budget is clamped to 1000 ms.
  const clampStart = Date.now()
  const clamped = await waitForPaint(120, 60_000)
  assert.equal(clamped.lateModal, 'none')
  assert.ok(Date.now() - clampStart < 1_600, 'late budget is capped')
})

test('clickLabelled OBSCURED gives a loading-iframe hint instead of advising Escape when covered by an unlabelled iframe', async t => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    ShadowRoot: globalThis.ShadowRoot,
    crazyagent: globalThis.__crazyagent,
  }
  t.after(() => {
    globalThis.window = prev.window
    globalThis.document = prev.document
    globalThis.location = prev.location
    globalThis.getComputedStyle = prev.getComputedStyle
    globalThis.requestAnimationFrame = prev.requestAnimationFrame
    globalThis.ShadowRoot = prev.ShadowRoot
    globalThis.__crazyagent = prev.crazyagent
  })
  globalThis.ShadowRoot = class {}
  globalThis.window = { innerWidth: 1280, innerHeight: 800 }
  globalThis.location = { href: 'https://app.example.test/doc' }
  globalThis.requestAnimationFrame = cb => setTimeout(cb, 0)
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' })

  const button = {
    tagName: 'BUTTON',
    isConnected: true,
    disabled: false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 100, top: 100, right: 200, bottom: 140, width: 100, height: 40 }),
    contains: () => false,
    closest: () => null,
    getRootNode: () => globalThis.document,
  }
  let coverEl = {
    tagName: 'IFRAME',
    getAttribute: () => null,
    contains: () => false,
    parentElement: null,
    getRootNode: () => globalThis.document,
  }
  globalThis.document = {
    title: 'Doc',
    body: { innerText: 'Doc' },
    documentElement: { scrollTop: 0 },
    scrollingElement: { scrollTop: 0 },
    querySelectorAll: () => [],
    elementFromPoint: () => coverEl,
  }
  globalThis.__crazyagent = {
    byId: new Map([[5, button]]),
    infoById: new Map([[5, { tag: 'button', role: 'button', text: 'Share' }]]),
    idsByElement: new Map([[button, 5]]),
  }

  const iframeRes = await clickLabelled(5, null, { phase: 'prepare' })
  assert.equal(iframeRes.ok, false)
  assert.equal(iframeRes.code, 'OBSCURED')
  assert.match(iframeRes.message, /covering <iframe> may be a dialog or overlay that is still loading/iu)
  assert.match(iframeRes.message, /before pressing Escape/iu)

  coverEl = {
    tagName: 'DIV',
    getAttribute: () => null,
    contains: () => false,
    parentElement: null,
    getRootNode: () => globalThis.document,
  }
  const divRes = await clickLabelled(5, null, { phase: 'prepare' })
  assert.equal(divRes.ok, false)
  assert.equal(divRes.code, 'OBSCURED')
  assert.match(divRes.message, /Dismiss the overlay \(Escape or its close control\)/iu)
})

test('runInAllFrames falls back to frame 0 when allFrames times out on a hung subframe, and still throws if frame 0 hangs', async t => {
  const prev = globalThis.chrome
  t.after(() => { globalThis.chrome = prev })
  const calls = []
  globalThis.chrome = {
    scripting: {
      executeScript: async req => {
        calls.push(req.target)
        if (req.target.allFrames) {
          // Simulate a hung third-party iframe that never resolves within timeoutMs.
          return new Promise(() => {})
        }
        return [{ result: { found: true, matches: 1 } }]
      },
    },
  }
  const res = await runInAllFrames(42, () => {}, [], 40)
  assert.deepEqual(res, [{ frameId: 0, result: { found: true, matches: 1 } }])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].allFrames, true)
  assert.equal(calls[1].allFrames, undefined)

  // If frame 0 also hangs, SCRIPT_TIMEOUT is still raised cleanly.
  globalThis.chrome.scripting.executeScript = async () => new Promise(() => {})
  await assert.rejects(() => runInAllFrames(42, () => {}, [], 30), error => error.code === 'SCRIPT_TIMEOUT')
})

test('classifyNavigateSnapshotError reports NAVIGATION_FAILED for Chrome error pages instead of LABEL_FAILED', () => {
  const labelErr = Object.assign(
    new Error('Could not label the page: Chrome could not run in this frame: Frame with ID 0 is showing error page'),
    { code: 'LABEL_FAILED' },
  )
  const navErr = classifyNavigateSnapshotError(labelErr, { requestedUrl: 'https://theperceptile.com', toUrl: 'https://theperceptile.com/' })
  assert.equal(navErr.code, 'NAVIGATION_FAILED')
  assert.match(navErr.message, /failed to load/iu)
  assert.match(navErr.message, /theperceptile\.com/u)

  const chromeErrUrl = classifyNavigateSnapshotError(
    Object.assign(new Error('Could not label the page: refused'), { code: 'LABEL_FAILED' }),
    { requestedUrl: 'https://bad.invalid', toUrl: 'chrome-error://chromewebdata/' },
  )
  assert.equal(chromeErrUrl.code, 'NAVIGATION_FAILED')

  // Unrelated label failures stay untouched.
  const ordinary = Object.assign(new Error('Could not label the page: transient script error'), { code: 'LABEL_FAILED' })
  assert.equal(classifyNavigateSnapshotError(ordinary, { requestedUrl: 'https://example.com', toUrl: 'https://example.com' }), ordinary)
})

test('waitForPaint decouples non-iframe popup caps from 750ms iframe budget and ignores caret/spinner noise', async t => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    MutationObserver: globalThis.MutationObserver,
    modalIframes: globalThis.__crazyagentModalIframes,
  }
  t.after(() => {
    globalThis.window = prev.window
    globalThis.document = prev.document
    globalThis.getComputedStyle = prev.getComputedStyle
    globalThis.requestAnimationFrame = prev.requestAnimationFrame
    globalThis.MutationObserver = prev.MutationObserver
    globalThis.__crazyagentModalIframes = prev.modalIframes
  })
  globalThis.__crazyagentModalIframes = undefined
  globalThis.window = { innerWidth: 1280, innerHeight: 800 }
  globalThis.requestAnimationFrame = cb => setTimeout(cb, 0)
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1', position: 'static', zIndex: 'auto' })

  const observers = []
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb; this.active = false }
    observe() { this.active = true; observers.push(this) }
    disconnect() { this.active = false }
  }

  const menuEl = {
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 100, top: 60, right: 260, bottom: 260, width: 160, height: 200 }),
  }
  let activeElement = null
  globalThis.document = {
    get activeElement() { return activeElement },
    documentElement: {},
    querySelectorAll: sel => (sel.includes('[role="menu"]') ? [menuEl] : []),
  }

  // 1. Quiet open [role="menu"] passed waitForPaint(750, 600) must finish around ~90ms, NOT 750ms.
  //    Blinking caret style mutations must NOT push it out to hardCapMs.
  const caretTarget = { nodeType: 1, className: 'kix-cursor-caret', getAttribute: () => null, parentElement: null }
  const blinkTimer = setInterval(() => {
    for (const obs of observers) {
      if (obs.active) obs.cb([{ type: 'attributes', attributeName: 'style', target: caretTarget }])
    }
  }, 25)
  t.after(() => clearInterval(blinkTimer))

  const menuStart = Date.now()
  await waitForPaint(750, 600)
  const menuElapsed = Date.now() - menuStart
  assert.ok(menuElapsed < 240, `quiet popup menu with 750ms iframe budget must resolve near 90ms (took ${menuElapsed}ms)`)

  // 2. Active combobox keeps the longer ~260ms debounce window when caller passes 750ms.
  activeElement = { getAttribute: name => (name === 'role' ? 'combobox' : null) }
  const comboStart = Date.now()
  await waitForPaint(750)
  const comboElapsed = Date.now() - comboStart
  assert.ok(comboElapsed >= 210 && comboElapsed < 480, `active combobox keeps ~260ms settle (took ${comboElapsed}ms)`)
})