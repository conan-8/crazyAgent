import test from 'node:test'
import assert from 'node:assert/strict'
import { selectListedLabels } from '../../lib/index.js'
import { browserResultEvidence } from '../../lib/repeat-guards.js'
import {
  apply, CLICK, CLICK_AT, IMAGE, makeContext, NAVIGATE, READ_TEXT,
  SNAPSHOT, startFakeBridge, waitFor,
} from '../provider-harness.mjs'

test('central image dedupe works across tools while preserving fresh metadata and session isolation', async t => {
  const images = ['AAAA', 'AAAA', 'BBBB', 'BBBB', 'BBBB', 'BBBB', 'BBBB', 'BBBB']
  let snapshot = 0
  const { server, url } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'snapshot') return undefined
      const index = snapshot++
      return { ...SNAPSHOT, viewId: index + 1, image: { ...IMAGE, data: images[index] } }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  let call = 0
  const exec = sessionId => ({
    callId: `dedupe-${call++}`,
    ...sessionId === undefined ? {} : { agent: { session: { id: sessionId } } },
    signal: new AbortController().signal,
  })
  const capture = sessionId => fake.tools.get('browser_screenshot').execute({}, exec(sessionId))
  const imageCount = result => result.content.filter(block => block.type === 'image').length

  const first = await capture('session-a')
  assert.equal(imageCount(first), 1)
  const duplicateAcrossTools = await fake.tools.get('browser_scroll').execute({ direction: 'down' }, exec('session-a'))
  assert.equal(imageCount(duplicateAcrossTools), 0)
  assert.match(duplicateAcrossTools.content[0].text, /scroll document y=612\/2400/)
  assert.match(duplicateAcrossTools.content[0].text, /exact duplicate of the previous attached image/)

  const textOnly = await fake.tools.get('browser_read_text').execute({}, exec('session-a'))
  assert.equal(imageCount(textOnly), 0)
  assert.doesNotMatch(textOnly.content[0].text, /exact duplicate/)
  const duplicateAfterText = await capture('session-a')
  assert.equal(imageCount(duplicateAfterText), 0)
  assert.match(duplicateAfterText.content[0].text, /view #2/)
  assert.match(duplicateAfterText.content[0].text, /exact duplicate/)

  const changed = await capture('session-a')
  assert.equal(imageCount(changed), 1)
  const duplicateChanged = await capture('session-a')
  assert.equal(imageCount(duplicateChanged), 0)
  const otherSession = await capture('session-b')
  assert.equal(imageCount(otherSession), 1)
  const missingSession = await capture(undefined)
  assert.equal(imageCount(missingSession), 1)
  const missingSessionAgain = await capture(undefined)
  assert.equal(imageCount(missingSessionAgain), 1)
  const sessionAUnchanged = await capture('session-a')
  assert.equal(imageCount(sessionAUnchanged), 0)
  assert.match(sessionAUnchanged.content[0].text, /view #8/)
})

test('turn/end clears only that session dedupe basis for the next turn', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const sessionA = { id: 'session-a', surface: { nodes: [] }, append: () => {} }
  const sessionB = { id: 'session-b', surface: { nodes: [] }, append: () => {} }
  let call = 0
  const capture = session => fake.tools.get('browser_screenshot').execute({}, {
    callId: `turn-dedupe-${call++}`,
    agent: { session },
    signal: new AbortController().signal,
  })
  const imageCount = result => result.content.filter(block => block.type === 'image').length

  assert.equal(imageCount(await capture(sessionA)), 1)
  assert.equal(imageCount(await capture(sessionA)), 0, 'identical images still dedupe within a turn')
  assert.equal(imageCount(await capture(sessionB)), 1, 'another session has an independent basis')

  fake.listeners.get('session/event')(sessionA, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(imageCount(await capture(sessionA)), 1, 'the next turn attaches identical bytes')
  assert.equal(imageCount(await capture(sessionA)), 0, 'the new turn starts a fresh same-turn series')
  assert.equal(imageCount(await capture(sessionB)), 0, 'ending session A does not clear session B')
})

test('screenshot content lists labels for clicking', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_screenshot')
  const value = await definition.execute({}, { callId: 'c-shot', signal: new AbortController().signal })
  assert.match(value.content[0].text, /labels \(click by number\): 2/)
  assert.match(value.content[0].text, /\[3\] button "Sign in"/)
  assert.match(value.content[0].text, /\[9\] link "Forgot password\?"/)
})

test('screenshot forwards delay_ms to the bridge', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_screenshot')
  assert.match(definition.description, /delay_ms/)
  assert.match(definition.description, /fast/)
  await definition.execute({ delay_ms: 350 }, { callId: 'c-delay', signal: new AbortController().signal })
  assert.deepEqual(commands.at(-1), { op: 'snapshot', args: { detail: 'normal', delay_ms: 350 } })
  await definition.execute({ detail: 'high' }, { callId: 'c-nodelay', signal: new AbortController().signal })
  assert.deepEqual(commands.at(-1), { op: 'snapshot', args: { detail: 'high' } })
  await definition.execute({ detail: 'fast' }, { callId: 'c-fast', signal: new AbortController().signal })
  assert.deepEqual(commands.at(-1), { op: 'snapshot', args: { detail: 'fast' } })
})

test('compact views show a small replacement screen fully and keep a bounded label list', async t => {
  const { server, url } = await startFakeBridge({ respond: (_op, args) => ({
    ...CLICK, view: 'compact', labelsDelta: {
      added: Array.from({ length: args.label === 3 ? 12 : 25 }, (_, index) => ({ id: index + 100, tag: 'button', role: 'button', text: `Action ${index + 1}` })),
      removed: [], unchanged: 0,
    },
  }) })
  t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_click')
  const small = await tool.execute({ label: 3, view: 'compact' }, { callId: 'compact-small', signal: new AbortController().signal })
  assert.match(small.content[0].text, /Action 12/)
  assert.doesNotMatch(small.content[0].text, /more added labels/)
  const large = await tool.execute({ label: 4, view: 'compact' }, { callId: 'compact-large', signal: new AbortController().signal })
  assert.match(large.content[0].text, /Action 20/)
  assert.doesNotMatch(large.content[0].text, /Action 21/)
  assert.match(large.content[0].text, /5 more added labels/)
})

test('compact views report full addedCount and prioritized overlay note when truncated past 20', async t => {
  const { server, url } = await startFakeBridge({ respond: () => ({
    ...CLICK,
    view: 'compact',
    labelsDelta: {
      addedCount: 30,
      removedCount: 0,
      unchanged: 10,
      truncated: true,
      prioritized: true,
      prioritizedCount: 5,
      added: [
        ...Array.from({ length: 15 }, (_, index) => ({ id: 100 + index, tag: 'a', role: 'link', text: `Link ${index + 1}` })),
        ...Array.from({ length: 5 }, (_, index) => ({ id: 200 + index, tag: 'div', role: 'menuitem', text: `Menu ${index + 1}`, popup: true })),
      ],
    },
  }) })
  t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const res = await fake.tools.get('browser_click').execute({ label: 3, view: 'compact' }, { callId: 'compact-prio', signal: new AbortController().signal })
  assert.match(res.content[0].text, /labels \+30\/-0, 10 unchanged/)
  assert.match(res.content[0].text, /Menu 5/)
  assert.match(res.content[0].text, /\.\.\. 10 more added labels \(5 popup\/menu\/dialog labels prioritized\)/)
})

test('screenshot content reports canvas surfaces', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_screenshot')
  const value = await definition.execute({}, { callId: 'c-surface', signal: new AbortController().signal })
  assert.match(value.content[0].text, /surfaces \(no DOM labels; use browser_click_at\): canvas 800x420 @20,100/)
})

test('view modes are forwarded only when the model provides them', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const exec = { callId: 'c-view', signal: new AbortController().signal }
  await fake.tools.get('browser_click').execute({ label: 3, view: 'full' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'click', args: { label: 3, view: 'full' } })

  await fake.tools.get('browser_type').execute({ text: 'hello', label: 7, view: 'compact' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'type', args: { text: 'hello', label: 7, view: 'compact' } })

  await fake.tools.get('browser_click').execute({ label: 3 }, exec)
  assert.deepEqual(commands.at(-1), { op: 'click', args: { label: 3 } })

  await assert.rejects(() => fake.tools.get('browser_click').execute({ label: 3, view: 'mid' }, exec), /view must be one of/)
})

test('compact action results are text only with a label delta', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const value = await fake.tools.get('browser_click').execute(
    { label: 3, view: 'compact' },
    { callId: 'c-compact', signal: new AbortController().signal },
  )
  assert.equal(value.content.length, 1)
  assert.equal(value.content[0].type, 'text')
  const text = value.content[0].text
  assert.match(text, /clicked label 3: button "Sign in"/)
  assert.match(text, /result: changed \(dom-mutations:2\)/)
  assert.match(text, /labels \+1\/-1, 39 unchanged/)
  assert.match(text, /\+\[57\] button "Bold"/)
  assert.match(text, /view: compact — no screenshot returned/)
  assert.doesNotMatch(text, /labels \(click by number\)/)
})

test('none action results are text only and skip the view entirely', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const value = await fake.tools.get('browser_click').execute(
    { label: 3, view: 'none' },
    { callId: 'c-none-click', signal: new AbortController().signal },
  )
  assert.equal(value.content.length, 1)
  assert.equal(value.content[0].type, 'text')
  const text = value.content[0].text
  assert.match(text, /clicked label 3: button "Sign in"/)
  assert.match(text, /view: skipped — no screenshot returned/)
  assert.doesNotMatch(text, /labels unchanged|labels \+/)
  assert.doesNotMatch(text, /labels \(click by number\)/)
})

test('click_at compact keeps the point report and label delta without an image', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const value = await fake.tools.get('browser_click_at').execute({
    points: [{ x: 100, y: 200 }, { x: 300, y: 400 }],
    view: 'compact',
  }, { callId: 'c-at-compact', signal: new AbortController().signal })
  assert.equal(value.content.length, 1)
  const text = value.content[0].text
  assert.match(text, /clicked 2 points with trusted input in 180ms/)
  assert.match(text, /  \[1\] \(100, 200\) image → css \(80, 160\) · change unknown \(no previous view\)/)
  assert.match(text, /  \[2\] \(300, 400\) image → css \(240, 320\) · change unknown \(no previous view\)/)
  assert.doesNotMatch(text, /points changed pixels/)
  assert.doesNotMatch(text, /NO VISIBLE CHANGE/)
  assert.match(text, /labels \+1\/-1, 41 unchanged/)
  assert.match(text, /\+\[57\] button "Bold"/)
  assert.match(text, /view: compact — no screenshot returned/)
  assert.deepEqual(commands.at(-1), { op: 'click_at', args: { view: 'compact', points: [{ x: 100, y: 200 }, { x: 300, y: 400 }] } })
})

test('views are numbered and skipped views name their coordinate basis', async t => {
  const { server, url } = await startFakeBridge({
    respond: (op, args) => op === 'snapshot' ? { ...SNAPSHOT, viewId: 7 }
      : op === 'click' ? { ...CLICK, view: 'none', changed: null, basisViewId: 7 }
        : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const exec = { callId: 'c-view-id', signal: new AbortController().signal }
  const shot = await fake.tools.get('browser_screenshot').execute({}, exec)
  // The view number is the argument `view_id` takes, so it must be visible.
  assert.match(shot.content[0].text, /; view #7/)

  const skipped = await fake.tools.get('browser_click').execute({ label: 3, view: 'none' }, exec)
  assert.match(skipped.content[0].text, /image coordinates map to view #7/)
})

test('a skipped-view action with a moved layout warns that coordinates are stale', async t => {
  const { server, url } = await startFakeBridge({
    respond: op => op === 'click' ? {
      ...CLICK,
      view: 'none',
      changed: null,
      layoutChanged: true,
      layoutShift: { maxDx: 0, maxDy: 75, movedCount: 7, structural: false },
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const value = await fake.tools.get('browser_click').execute({ label: 3, view: 'none' }, { callId: 'c-layout', signal: new AbortController().signal })
  const text = value.content.map(block => block.text ?? '').join('\n')
  assert.match(text, /layout moved since your last view \(7 elements\)/)
  assert.match(text, /up to 75px vertically/)
  assert.match(text, /coordinates you have are stale/)
})

test('click_at forwards view_id and reports the basis it mapped through', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: op => op === 'click_at' ? {
      ...CLICK_AT,
      basis: { viewId: 18, imageWidth: 640, imageHeight: 453, cssPerImagePx: 2.042 },
      basisAmbiguousWith: [{ viewId: 12, imageWidth: 1280, imageHeight: 906, cssX: 504, cssY: 1048, dx: 302, dy: 0 }],
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const exec = { callId: 'c-basis', signal: new AbortController().signal }
  const value = await fake.tools.get('browser_click_at').execute({ x: 100, y: 200, view_id: 18 }, exec)
  const forwarded = commands.find(command => command.op === 'click_at')
  assert.equal(forwarded.args.view_id, 18)
  const text = value.content.map(block => block.text ?? '').join('\n')
  assert.match(text, /mapped through view #18 \(640x453 image, css\/imagePx 2.042\)/)
  assert.match(text, /if you measured on view #12 \(1280x906 image\), this point lands about 302px away/)

  await assert.rejects(
    () => fake.tools.get('browser_click_at').execute({ x: 100, y: 200, view_id: 0 }, exec),
    /view_id must be a positive integer/,
  )
})

test('screenshot forwards full-page and region capture options and reports clipboard storage', async t => {
  const captured = {
    ...SNAPSHOT,
    viewId: undefined,
    labels: [],
    labelCount: 0,
    capture: { scope: 'full_page', unlabelled: true, cssWidth: 800, cssHeight: 2400 },
    clipboard: { target: 'virtual', kind: 'image', width: 800, height: 2400, bytes: 4 },
  }
  const { server, url, commands } = await startFakeBridge({ respond: op => op === 'snapshot' ? captured : undefined })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_screenshot')
  const exec = { callId: 'c-capture-options', signal: new AbortController().signal }
  const full = await tool.execute({ scope: 'full_page', to_clipboard: true }, exec)
  assert.deepEqual(commands.at(-1), { op: 'snapshot', args: { detail: 'normal', scope: 'full_page', to_clipboard: true } })
  assert.match(full.content[0].text, /capture: full_page; 800x2400 CSS px; unlabelled=true; not a viewport coordinate basis/)
  assert.match(full.content[0].text, /clipboard: virtual 800x2400 PNG stored/)

  await tool.execute({ scope: 'region', region: { x: 10, y: 20, width: 300, height: 200 }, view_id: 4 }, exec)
  assert.deepEqual(commands.at(-1), {
    op: 'snapshot',
    args: { detail: 'normal', scope: 'region', region: { x: 10, y: 20, width: 300, height: 200 }, space: 'image', view_id: 4 },
  })
  // Omitting scope when region is provided infers scope:"region".
  await tool.execute({ region: { x: 5, y: 15, width: 100, height: 80 }, space: 'css' }, exec)
  assert.deepEqual(commands.at(-1), {
    op: 'snapshot',
    args: { detail: 'normal', scope: 'region', region: { x: 5, y: 15, width: 100, height: 80 }, space: 'css' },
  })
  const beforeInvalid = commands.length
  const rejected = [
    { scope: 'region' },
    { scope: 'viewport', region: { x: 0, y: 0, width: 2, height: 2 } },
    { scope: 'full_page', region: { x: 0, y: 0, width: 2, height: 2 } },
    { scope: 'region', region: { x: 0, y: 0, width: -2, height: 2 } },
    { scope: 'region', region: { x: 0, y: 0, width: 2, height: 2 }, view_id: 0 },
    { to_clipboard: 'yes' },
  ]
  for (const args of rejected) await assert.rejects(() => tool.execute(args, exec), /browser_screenshot/)
  assert.equal(commands.length, beforeInvalid)
})

test('screenshot formatView describes viewport and region coordinate grids cleanly', async t => {
  const responses = [
    {
      ...SNAPSHOT,
      viewId: 3,
      labels: [],
      labelCount: 0,
      coordGrid: { kind: 'viewport', space: 'image', majorStep: 100, minorStep: 50 },
    },
    {
      ...SNAPSHOT,
      viewId: undefined,
      labels: [],
      labelCount: 0,
      image: { data: SNAPSHOT.image.data, mimeType: 'image/jpeg', width: 554, height: 436, cssPerImagePixel: 0.18 },
      capture: {
        scope: 'region',
        unlabelled: true,
        cssWidth: 100,
        cssHeight: 80,
        region: { x: 100, y: 50, width: 100, height: 80 },
        coordGrid: { kind: 'region', space: 'image', viewId: 4, majorStep: 10, minorStep: 5, zoom: 5 },
      },
    },
    {
      ...SNAPSHOT,
      viewId: undefined,
      labels: [],
      labelCount: 0,
      image: { data: SNAPSHOT.image.data, mimeType: 'image/jpeg', width: 554, height: 436, cssPerImagePixel: 0.18 },
      capture: {
        scope: 'region',
        unlabelled: true,
        cssWidth: 100,
        cssHeight: 80,
        region: { x: 100, y: 50, width: 100, height: 80 },
        coordGrid: { kind: 'region', space: 'css', majorStep: 10, minorStep: 5, zoom: 5 },
      },
    },
  ]
  const { server, url } = await startFakeBridge({ respond: op => op === 'snapshot' ? responses.shift() : undefined })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_screenshot')
  const exec = { callId: 'c-coord-grid', signal: new AbortController().signal }

  const viewport = await tool.execute({}, exec)
  assert.match(viewport.content[0].text, /grid: image px on all 4 edges \(major 100px, minor 50px; use directly with view_id:3\)/)

  const imgRegion = await tool.execute({ scope: 'region', region: { x: 100, y: 50, width: 100, height: 80 }, view_id: 4 }, exec)
  assert.match(imgRegion.content[0].text, /viewport 1280x720 css; zoomed region loupe \(5x\)/)
  assert.match(imgRegion.content[0].text, /capture: region; 100x80 CSS px; unlabelled=true; not a viewport coordinate basis/)
  assert.match(imgRegion.content[0].text, /region grid: 4-edge rulers are view #4 image px \(major 10, minor 5\) — read \(x,y\) directly off the gridlines\/rulers and pass with view_id:4 \(space:"image"\); never derive coords from crop dimensions/)
  assert.doesNotMatch(imgRegion.content[0].text, /css\/imagePx/)
  assert.doesNotMatch(imgRegion.content[0].text, /image 554x436 px/)

  const cssRegion = await tool.execute({ scope: 'region', region: { x: 100, y: 50, width: 100, height: 80 }, space: 'css' }, exec)
  assert.match(cssRegion.content[0].text, /region grid: 4-edge rulers are viewport CSS px \(major 10, minor 5\) — read \(x,y\) directly off the gridlines\/rulers and pass with space:"css" \(omit view_id\); never derive coords from crop dimensions/)
  assert.doesNotMatch(cssRegion.content[0].text, /aim marker:/)
})

test('region loupes report actual zoom boundaries and retain all images and evidence', async t => {
  let raw
  const { server, url } = await startFakeBridge({ respond: () => raw })
  t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_screenshot')
  assert.match(tool.description, /[Ll]arge regions may be downscaled, not magnified; request a tighter region/)
  const region = { x: 0, y: 0, width: 100, height: 80 }
  const cases = [[0.5], [1], [2], [undefined], [2, 0.5, 1], [0.5, 2]]
  for (const [caseIndex, zooms] of cases.entries()) {
    const regions = zooms.map((zoom, index) => ({
      index: index + 1, region,
      image: { ...SNAPSHOT.image, data: Buffer.from(`region-${caseIndex}-${index}`).toString('base64') },
      coordGrid: { kind: 'region', space: 'image', viewId: 4, majorStep: 10, minorStep: 5, ...(zoom === undefined ? {} : { zoom }) },
    }))
    raw = {
      ...SNAPSHOT, viewId: undefined, image: regions[0].image, labels: [],
      ...(regions.length > 1 ? { regions } : {}),
      capture: { scope: 'region', unlabelled: true, cssWidth: 100, cssHeight: 80, regionCount: regions.length, coordGrid: regions[0].coordGrid },
    }
    const args = regions.length > 1 ? { regions: regions.map(entry => entry.region), view_id: 4 } : { region, view_id: 4 }
    const exec = { callId: `loupe-${caseIndex}`, signal: new AbortController().signal, agent: { session: { id: `loupe-${caseIndex}`, surface: { nodes: [] } } } }
    const value = await tool.execute(args, exec)
    assert.deepEqual(value.content.filter(block => block.type === 'image').map(block => block.data), regions.map(entry => entry.image.data))
    assert.deepEqual(value.structuredContent.browserEvidence, browserResultEvidence(raw))
    assert.deepEqual(tool.output.presentationMeta(args, value), { browserEvidence: browserResultEvidence(raw) })
    const text = value.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    assert.match(text, /view #4 image px/)
    assert.match(text, /never derive coords from crop dimensions/)
    assert.doesNotMatch(text, /css\/imagePx/)
    for (const [index, zoom] of zooms.entries()) {
      const line = regions.length === 1 ? value.content[0].text : value.content.find(block => block.type === 'text' && block.text.startsWith(`region ${index + 1}/`)).text
      if (zoom < 1) {
        assert.match(line, /downscaled region loupe \(0\.5x; not magnified\)/)
        assert.match(line, /tighter region/)
        assert.doesNotMatch(line, /zoomed/)
      } else if (zoom === 1) {
        assert.match(line, /region loupe \(1x; not magnified\)/)
        assert.doesNotMatch(line, /zoomed|downscaled/)
      } else if (zoom > 1) {
        assert.match(line, /zoomed region loupe \(2x\)/)
        assert.doesNotMatch(line, /not magnified|tighter region/)
      } else {
        assert.match(line, /scale unavailable/)
        assert.doesNotMatch(line, /zoomed|\(1x/)
      }
    }
    if (regions.length > 1) assert.doesNotMatch(value.content[0].text, /\d+ zoomed region loupes/)
  }
})

test('screenshot formatView emits click aim marker description only for missed click markers', async t => {
  const responses = [
    { ...SNAPSHOT, aimMarker: { kind: 'click', count: 1 } },
    { ...SNAPSHOT, aimMarker: { kind: 'drag' } },
    { ...SNAPSHOT },
  ]
  const { server, url } = await startFakeBridge({ respond: op => op === 'snapshot' ? responses.shift() : undefined })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_screenshot')
  const exec = { callId: 'c-aim-markers', signal: new AbortController().signal }

  const clickShot = await tool.execute({}, exec)
  assert.match(clickShot.content[0].text, /aim marker: hollow magenta crosshair marks where the missed click landed \(use it to adjust onto the target\)/)

  const dragShot = await tool.execute({}, exec)
  assert.doesNotMatch(dragShot.content[0].text, /aim marker:/)

  const plainShot = await tool.execute({}, exec)
  assert.doesNotMatch(plainShot.content[0].text, /aim marker:/)
})

test('a coordinate refusal that carries a fresh view reads as a refusal with its image and view id', async t => {
  const refusal = {
    ...SNAPSHOT,
    viewId: 12,
    attempted: false,
    ok: false,
    changed: false,
    signals: [],
    mutationPossible: false,
    refused: { code: 'STALE_VIEW', message: 'The page controls or layout changed since the canvas view was captured. Take a full fresh view and measure the coordinates again.' },
  }
  const { server, url } = await startFakeBridge({
    respond: op => ['click_at', 'drag', 'select'].includes(op) ? { ...refusal, op } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const calls = [
    ['browser_click_at', { x: 10, y: 20, view_id: 11 }],
    ['browser_drag', { x: 10, y: 20, to_x: 40, to_y: 20, view_id: 11 }],
    ['browser_select', { from: { x: 1, y: 2 }, to: { x: 30, y: 2 }, view_id: 11 }],
  ]
  for (const [name, args] of calls) {
    const result = await fake.tools.get(name).execute(args, { callId: `refused-${name}`, signal: new AbortController().signal })
    const text = result.content.find(block => block.type === 'text').text
    assert.match(text, /^refused STALE_VIEW: The page controls or layout changed/u, name)
    assert.match(text, /no input was dispatched \(attempted=false, mutationPossible=false\)/u)
    assert.match(text, /Fresh view #12 is attached.*pass view_id:12\. No separate screenshot call is needed/u)
    assert.doesNotMatch(text, /clicked|selected \d+ chars|drag: status/u, 'a refusal is never worded as an action')
    assert.equal(result.content.filter(block => block.type === 'image').length, 1, 'the fresh view image is attached')
  }
})

test('H3: selectListedLabels and browser_screenshot prioritize popup/menu/dialog/listbox labels above the 60-label cutoff', async t => {
  // Explicit popup:true (Docs Insert menu past 52 permanent chrome labels).
  const chrome = Array.from({ length: 52 }, (_, i) => ({
    id: i + 1,
    tag: 'div',
    role: i >= 12 && i <= 21 ? 'menuitem' : 'button',
    text: `Chrome ${i + 1}`,
    disabled: false,
  }))
  const insertMenu = Array.from({ length: 17 }, (_, i) => ({
    id: 119 + i,
    tag: 'div',
    role: 'menuitem',
    text: i === 15 ? 'Page elements Updated ►' : `Menu ${i + 1}`,
    disabled: false,
    popup: true,
  }))
  const picked = selectListedLabels([...chrome, ...insertMenu], 60)
  assert.equal(picked.listed.length, 60)
  assert.equal(picked.omitted, 9)
  assert.equal(picked.prioritized, true)
  assert.equal(picked.prioritizedCount, 17)
  assert.ok(picked.listed.some(l => l.id === 134 && l.text === 'Page elements Updated ►'))
  assert.ok(picked.listed.some(l => l.id === 135))

  // Role fallback when popup flag is absent (e.g. older executor or synthetic list).
  const buttons = Array.from({ length: 55 }, (_, i) => ({ id: i + 1, tag: 'button', role: 'button', text: `Btn ${i + 1}` }))
  const options = Array.from({ length: 12 }, (_, i) => ({ id: 200 + i, tag: 'div', role: 'option', text: `Opt ${i + 1}` }))
  const fallback = selectListedLabels([...buttons, ...options], 60)
  assert.equal(fallback.listed.length, 60)
  assert.equal(fallback.prioritized, true)
  assert.equal(fallback.prioritizedCount, 12)
  assert.ok(fallback.listed.some(l => l.id === 211 && l.text === 'Opt 12'))

  // Huge menu (>60 popup labels) remains strictly capped at 60.
  const huge = Array.from({ length: 75 }, (_, i) => ({ id: i + 1, tag: 'div', role: 'menuitem', text: `Item ${i + 1}`, popup: true }))
  const capped = selectListedLabels(huge, 60)
  assert.equal(capped.listed.length, 60)
  assert.equal(capped.omitted, 15)

  // End-to-end provider formatView through browser_screenshot.
  const { server, url } = await startFakeBridge({
    respond: op => op === 'snapshot' ? {
      ...SNAPSHOT,
      labels: [...chrome, ...insertMenu],
      labelCount: 69,
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const shot = await fake.tools.get('browser_screenshot').execute({}, { callId: 'c-h3-shot', signal: new AbortController().signal })
  const text = shot.content.map(block => block.text ?? '').join('\n')
  assert.match(text, /labels \(click by number\): 69/)
  assert.match(text, /\[134\] menuitem "Page elements Updated ►"/)
  assert.match(text, /\[135\] menuitem "Menu 17"/)
  assert.match(text, /9 more labels not listed \(17 popup\/menu\/dialog labels prioritized\)/)
})

test('S4a browser_screenshot validates and forwards multi-region regions[] and attaches all region loupes', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: () => ({
      op: 'snapshot',
      view: 'full',
      tab: { id: 1, title: 'Board', url: 'https://example.test/board' },
      viewport: { width: 1000, height: 800, dpr: 1 },
      scroll: { container: 'document', x: 0, y: 0, maxY: 0, atTop: true, atBottom: true },
      labels: [],
      image: { data: 'cmVnMQ==', mimeType: 'image/jpeg', width: 480, height: 320, cssPerImagePixel: 0.25 },
      regions: [
        { index: 1, region: { x: 10, y: 20, width: 100, height: 80 }, image: { data: 'cmVnMQ==', mimeType: 'image/jpeg', width: 480, height: 320 }, coordGrid: { kind: 'region', space: 'image', viewId: 2, zoom: 4, majorStep: 25, minorStep: 5 } },
        { index: 2, region: { x: 400, y: 50, width: 120, height: 90 }, image: { data: 'cmVnMg==', mimeType: 'image/jpeg', width: 480, height: 360 }, coordGrid: { kind: 'region', space: 'image', viewId: 2, zoom: 3.5, majorStep: 25, minorStep: 5 } },
      ],
      capture: {
        scope: 'region',
        unlabelled: true,
        regionCount: 2,
        regions: [{ x: 10, y: 20, width: 100, height: 80 }, { x: 400, y: 50, width: 120, height: 90 }],
        cssWidth: 1000,
        cssHeight: 800,
        coordGrid: { kind: 'region', space: 'image', viewId: 2, zoom: 4, majorStep: 25, minorStep: 5 },
      },
    }),
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const tool = fake.tools.get('browser_screenshot')
  const exec = { callId: 'c-s4a', signal: new AbortController().signal }
  const out = await tool.execute({
    regions: [{ x: 10, y: 20, width: 100, height: 80 }, { x: 400, y: 50, width: 120, height: 90 }],
    view_id: 2,
  }, exec)
  assert.equal(commands.at(-1).args.scope, 'region')
  assert.equal(commands.at(-1).args.regions.length, 2)
  assert.equal(commands.at(-1).args.view_id, 2)
  const images = out.content.filter(b => b.type === 'image')
  assert.equal(images.length, 2)
  assert.equal(images[0].data, 'cmVnMQ==')
  assert.equal(images[1].data, 'cmVnMg==')
  const texts = out.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
  assert.match(texts, /2 zoomed region loupes/)
  assert.match(texts, /region 1\/2/)
  assert.match(texts, /region 2\/2/)

  const beforeReject = commands.length
  await assert.rejects(() => tool.execute({ region: { x: 0, y: 0, width: 10, height: 10 }, regions: [{ x: 0, y: 0, width: 10, height: 10 }] }, exec), /not both/)
  await assert.rejects(() => tool.execute({ regions: [] }, exec), /1 to 6/)
  await assert.rejects(() => tool.execute({ regions: [{ x: 0, y: 0, width: 10, height: 10 }], to_clipboard: true }, exec), /to_clipboard:true is not supported/)
  assert.equal(commands.length, beforeReject)
})

test('navigation offloads prior-page tool images immediately and same-page reads stay cache-stable', async t => {
  const oldTab = { id: 7, title: 'Old', url: 'https://a.test/old' }
  const newTab = { id: 7, title: 'New', url: 'https://b.test/current' }
  const imageData = ['AAAA', 'AAAB', 'AAAC']
  let captures = 0
  const { server, url, logEvents } = await startFakeBridge({
    respond: (op, args) => {
      if (op === 'snapshot') {
        const data = imageData[captures++]
        return { ...SNAPSHOT, tab: oldTab, image: { ...IMAGE, data } }
      }
      if (op === 'navigate') {
        return {
          ...NAVIGATE,
          tab: newTab,
          navigated: { fromUrl: oldTab.url, toUrl: args.url, timedOut: false, waitMs: 10 },
          image: { ...IMAGE, data: imageData[captures++] },
        }
      }
      if (op === 'read_text') return { ...READ_TEXT, tab: newTab, text: 'Current page text', totalChars: 17 }
      return undefined
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const messages = new Map()
  const appended = []
  const session = {
    id: 'image-transition-session',
    surface: { nodes: [] },
    eventAt: seq => ({ type: 'tool/result', seq }),
    deriveEventMessage: node => messages.get(node.seq),
    append: (type, data) => {
      appended.push({ type, data })
      if (type === 'image/offload') {
        for (const target of data.targets) {
          const message = messages.get(target.seq)
          let index = 0
          for (const block of message.content) {
            if (block.type !== 'image') continue
            if (target.imageIndexes.includes(index)) block.offloaded = true
            index += 1
          }
        }
      }
      return { seq: 1000 + appended.length }
    },
  }
  const handler = fake.listeners.get('session/event')
  const execute = async (name, args, callId, seq) => {
    const result = await fake.tools.get(name).execute(args, {
      agent: { session }, callId, signal: new AbortController().signal,
    })
    messages.set(seq, { role: 'tool', toolCallId: callId, isError: false, content: result.content })
    session.surface.nodes.push(seq)
    handler(session, { type: 'tool/result', seq, data: { turn: 1, step: seq, message: messages.get(seq) } })
  }

  await execute('browser_screenshot', {}, 'old-1', 1)
  await execute('browser_screenshot', {}, 'old-2', 2)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(appended.length, 0)

  await execute('browser_navigate', { url: newTab.url }, 'new-1', 3)
  await waitFor(() => appended.length === 1)
  assert.equal(appended[0].type, 'image/offload')
  assert.deepEqual(appended[0].data.targets, [
    { seq: 1, imageIndexes: [0] },
    { seq: 2, imageIndexes: [0] },
  ])
  assert.equal(messages.get(3).content.find(block => block.type === 'image').offloaded, undefined)
  await waitFor(() => logEvents.some(event => event.type === 'image.budget.transition'))
  assert.deepEqual(logEvents.find(event => event.type === 'image.budget.transition').data, {
    reason: 'navigation',
    before: 3,
    after: 1,
    offloaded: 2,
    keep: 2,
    targets: 2,
  })

  await execute('browser_read_text', {}, 'new-read', 4)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(appended.length, 1)
})
