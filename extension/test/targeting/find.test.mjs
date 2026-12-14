import test from 'node:test'
import assert from 'node:assert/strict'
import { executeFind, findProbe, findScrollScanProbe, parseFindArgs } from '../../sidepanel/find.js'

function match(localIndex, overrides = {}) {
  return {
    localIndex,
    snippet: `match ${localIndex + 1}`,
    source: 'text',
    tag: 'p',
    role: '',
    signature: `signature-${localIndex}`,
    inViewport: false,
    ...overrides,
  }
}

function fakeIo(overrides = {}) {
  const tab = { id: 7, title: 'Find fixture', url: 'https://example.test/find' }
  const calls = []
  return {
    calls,
    getActiveTab: async () => tab,
    assertCapturable: async () => {},
    canvasEditorForUrl: () => undefined,
    runInAllFrames: async () => [{ frameId: 0, result: { matches: [match(0)], scannedNodes: 10, truncated: false } }],
    runInFrame: async () => ({ ok: true, inViewport: true, moved: true }),
    invalidateCoordinates: async id => { calls.push(['invalidate', id]) },
    snapshot: async () => ({ op: 'snapshot', view: 'full', image: { data: 'AAAA', mimeType: 'image/jpeg' } }),
    tabSummary: value => ({ id: value.id, title: value.title, url: value.url }),
    ...overrides,
  }
}

test('find arguments normalize queries and validate the bounded contract', () => {
  assert.deepEqual(parseFindArgs({ query: '  silver\n key  ' }), { query: 'silver key', occurrence: undefined, reveal: false, scroll: false })
  assert.deepEqual(parseFindArgs({ query: 'key', occurrence: 'last', reveal: true, scroll: true }), { query: 'key', occurrence: 'last', reveal: true, scroll: true })
  const invalid = [
    {}, { query: '' }, { query: '   ' }, { query: 4 }, { query: 'x'.repeat(201) },
    { query: 'key', occurrence: 0 }, { query: 'key', occurrence: 1.5 }, { query: 'key', occurrence: 'all' },
    { query: 'key', reveal: 'yes' }, { query: 'key', scroll: 'yes' }, { query: 'key', surprise: true }, null, [],
  ]
  for (const args of invalid) assert.throws(() => parseFindArgs(args), error => error.code === 'BAD_FIND')
})

test('find search combines frames, maps existing labels, and stays text-only', async () => {
  const io = fakeIo({
    runInAllFrames: async () => [
      { frameId: 2, result: { matches: [match(0, { label: 3, source: 'accessible-name' })], scannedNodes: 5 } },
      { frameId: 0, result: { matches: [match(0, { label: 4 }), match(1)], scannedNodes: 12 } },
    ],
  })
  const result = await executeFind({ query: 'match' }, io)
  assert.equal(result.view, 'none')
  assert.equal(result.screenshotSkipped, true)
  assert.equal(result.find.matchCount, 3)
  assert.equal(result.find.countExact, true)
  assert.deepEqual(result.matches.map(item => item.occurrence), [1, 2, 3])
  assert.equal(result.matches[0].label, 4)
  assert.equal(result.matches[2].label, 200003)
  assert.equal(result.matches[2].frame, 2)
  assert.equal(result.image, undefined)
})

test('find occurrence selects one result without scrolling', async () => {
  const io = fakeIo({
    runInAllFrames: async () => [{ frameId: 0, result: { matches: [match(0), match(1), match(2)] } }],
  })
  const result = await executeFind({ query: 'match', occurrence: 2 }, io)
  assert.equal(result.find.occurrence, 2)
  assert.equal(result.matches.length, 1)
  assert.equal(result.matches[0].snippet, 'match 2')
  assert.equal(io.calls.length, 0)
  await assert.rejects(executeFind({ query: 'match', occurrence: 4 }, io), error => error.code === 'FIND_OCCURRENCE_NOT_FOUND')
})

test('ambiguous or truncated reveal never scrolls or guesses a target', async () => {
  const duplicates = fakeIo({
    runInAllFrames: async () => [{ frameId: 0, result: { matches: [match(0), match(1)] } }],
  })
  await assert.rejects(executeFind({ query: 'match', reveal: true }, duplicates), error => {
    assert.equal(error.code, 'FIND_AMBIGUOUS')
    // The result must teach the no-ordinal behavior, not just the occurrence
    // syntax: duplicate-text partials came from models that reported the
    // ambiguity and still revealed/hinted an occurrence (Q7, 2026-11-16).
    assert.match(error.message, /Found 2 matches for "match"/u)
    assert.match(error.message, /nothing was scrolled or changed/u)
    assert.match(error.message, /user gave no ordinal: do not pick, reveal, or scroll to an occurrence/u)
    assert.match(error.message, /do not claim you revealed the text/u)
    assert.match(error.message, /Report the ambiguity \(2 matches\) and stop or ask which one/u)
    assert.match(error.message, /only for an ordinal the user named/u)
    assert.match(error.message, /Candidates: #1 p frame 0 "match 1"; #2 p frame 0 "match 2"/u)
    return true
  })
  assert.equal(duplicates.calls.length, 0)
  const truncated = fakeIo({
    runInAllFrames: async () => [{ frameId: 0, result: { matches: [match(0)], truncated: true } }],
  })
  await assert.rejects(executeFind({ query: 'match', reveal: true }, truncated), error => error.code === 'FIND_REFINE_QUERY')
  await assert.rejects(executeFind({ query: 'match', occurrence: 'last' }, truncated), error => error.code === 'FIND_REFINE_QUERY')
  assert.equal(truncated.calls.length, 0)
})

test('explicit reveal revalidates, invalidates coordinates, and returns a fresh view', async () => {
  const io = fakeIo({
    runInAllFrames: async () => [{ frameId: 0, result: { matches: [match(0), match(1)] } }],
    runInFrame: async (...args) => {
      io.calls.push(['reveal', args[1], args[3][0]])
      return { ok: true, inViewport: true, moved: true }
    },
  })
  const result = await executeFind({ query: 'match', occurrence: 2, reveal: true }, io)
  assert.equal(result.op, 'find')
  assert.equal(result.view, 'full')
  assert.equal(result.find.occurrence, 2)
  assert.equal(result.find.revealed, true)
  assert.equal(result.reveal.inViewport, true)
  assert.deepEqual(io.calls[0], ['reveal', 0, {
    mode: 'reveal', query: 'match', localIndex: 1, signature: 'signature-1', maxMatches: 200, maxNodes: 20_000,
  }])
  assert.deepEqual(io.calls[1], ['invalidate', 7])
})

test('reveal invalidates old coordinates even when the target becomes stale', async () => {
  const io = fakeIo({ runInFrame: async () => ({ ok: false, code: 'FIND_STALE', message: 'changed' }) })
  await assert.rejects(executeFind({ query: 'match', reveal: true }, io), error => error.code === 'FIND_STALE')
  assert.deepEqual(io.calls, [['invalidate', 7]])
})

test('find refuses known canvas editors before page access', async () => {
  let accessed = false
  const io = fakeIo({
    canvasEditorForUrl: () => 'Google Docs',
    runInAllFrames: async () => { accessed = true; return [] },
  })
  await assert.rejects(executeFind({ query: 'match' }, io), error => error.code === 'FIND_CANVAS_UNSUPPORTED')
  assert.equal(accessed, false)
})

test('find detects active-tab changes before reveal', async () => {
  let reads = 0
  const io = fakeIo({
    getActiveTab: async () => reads++ === 0
      ? { id: 7, title: 'Original', url: 'https://example.test/find' }
      : { id: 8, title: 'Other', url: 'https://example.test/other' },
  })
  await assert.rejects(executeFind({ query: 'match', reveal: true }, io), error => error.code === 'FIND_STALE_TAB')
  assert.equal(io.calls.length, 0)
})

function setupVirtualizedFeedDom(t, totalRows = 25, targetRow = 18) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    NodeFilter: globalThis.NodeFilter,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  })
  globalThis.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 }
  globalThis.NodeFilter = { SHOW_ELEMENT: 1, SHOW_TEXT: 4 }
  globalThis.window = { innerWidth: 1000, innerHeight: 800 }
  globalThis.requestAnimationFrame = cb => setTimeout(cb, 0)

  const makeEl = (tag, opts = {}) => {
    const attrs = opts.attrs ?? {}
    const matchesSelector = (target, selector) => {
      if (!selector) return false
      if (selector.includes('[tabindex]') && attrs.tabindex !== undefined && attrs.tabindex !== '-1') return true
      if (selector.includes('[onclick]') && attrs.onclick !== undefined) return true
      if (selector.includes('a[href]') && target.tagName === 'A' && attrs.href !== undefined) return true
      if (selector.includes('button') && (target.tagName === 'BUTTON' || attrs.role === 'button')) return true
      return false
    }
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: opts.id ?? '',
      className: opts.className ?? '',
      attrs,
      hidden: false,
      isConnected: true,
      parentElement: null,
      childNodes: [],
      display: opts.display ?? 'block',
      overflowY: opts.overflowY ?? 'visible',
      scrollHeight: opts.scrollHeight ?? 0,
      clientHeight: opts.clientHeight ?? 0,
      rect: opts.rect ?? { left: 0, top: 0, right: 500, bottom: 30 },
      getRootNode: () => document,
      querySelector: selector => (opts.querySelector ? opts.querySelector(selector) : null),
      getAttribute: name => (name in attrs ? String(attrs[name]) : null),
      hasAttribute: name => name in attrs,
      matches: selector => matchesSelector(el, selector),
      closest: selector => {
        for (let cur = el; cur; cur = cur.parentElement) {
          if (cur.matches?.(selector)) return cur
        }
        return null
      },
      contains: other => {
        for (let cur = other; cur; cur = cur.parentElement) if (cur === el) return true
        return false
      },
      getBoundingClientRect: () => ({
        ...el.rect,
        width: el.rect.width ?? (el.rect.right - el.rect.left),
        height: el.rect.height ?? (el.rect.bottom - el.rect.top),
      }),
      scrollIntoView: () => {
        if (el._rowTop !== undefined) {
          feed.scrollTop = Math.max(0, Math.min(feed.scrollHeight - feed.clientHeight, el._rowTop - 150))
          const top = feed.rect.top + el._rowTop - feed.scrollTop
          el.rect = { left: 30, top, right: 600, bottom: top + 100 }
        }
      },
      append(child) {
        child.parentElement = el
        el.childNodes.push(child)
      },
    }
    return el
  }
  const makeText = value => ({ nodeType: 3, nodeValue: value, parentElement: null, childNodes: [] })

  const html = makeEl('HTML', { rect: { left: 0, top: 0, right: 1000, bottom: 800 } })
  const body = makeEl('BODY', { rect: { left: 0, top: 0, right: 1000, bottom: 800 } })
  html.append(body)
  // Distractor above the feed with the same ORD text — must NEVER pollute container scan.
  const banner = makeEl('P', { rect: { left: 20, top: 10, right: 600, bottom: 40 } })
  const bannerTxt = makeText('Find ORD-0018 in the feed below')
  bannerTxt.parentElement = banner
  banner.append(bannerTxt)
  body.append(banner)

  const rowHeight = 100
  const feed = makeEl('DIV', {
    className: 'feed',
    overflowY: 'auto',
    clientHeight: 400,
    scrollHeight: totalRows * rowHeight,
    rect: { left: 20, top: 100, right: 620, bottom: 500 },
  })
  let _scrollTop = 0
  const renderRows = () => {
    feed.childNodes = []
    const startIdx = Math.max(0, Math.floor(_scrollTop / rowHeight) - 1)
    const endIdx = Math.min(totalRows - 1, Math.ceil((_scrollTop + feed.clientHeight) / rowHeight) + 1)
    for (let i = startIdx; i <= endIdx; i += 1) {
      const yInContainer = i * rowHeight - _scrollTop
      const top = feed.rect.top + yInContainer
      const row = makeEl('DIV', { rect: { left: 30, top, right: 600, bottom: top + rowHeight } })
      row._rowTop = i * rowHeight
      const code = i === targetRow ? `ORD-${String(targetRow).padStart(4, '0')}` : (i === 5 || i === 22) ? 'DUP-ITEM' : `ITEM-${i}`
      const txt = makeText(`Row ${i}: ${code}`)
      txt.parentElement = row
      row.append(txt)
      feed.append(row)
    }
  }
  Object.defineProperty(feed, 'scrollTop', {
    get: () => _scrollTop,
    set: v => {
      _scrollTop = Math.max(0, Math.min(feed.scrollHeight - feed.clientHeight, Number(v) || 0))
      renderRows()
    },
  })
  renderRows()
  body.append(feed)

  const collectNodes = root => {
    const out = []
    const walk = node => {
      for (const c of node.childNodes ?? []) {
        out.push(c)
        walk(c)
      }
    }
    walk(root)
    return out
  }
  const allElements = () => [html, body, banner, feed, ...collectNodes(feed).filter(n => n.nodeType === 1)]
  globalThis.getComputedStyle = el => ({
    display: el.display ?? 'block',
    visibility: 'visible',
    contentVisibility: 'visible',
    opacity: '1',
    overflowY: el.overflowY ?? 'visible',
  })
  var document = {
    scrollingElement: html,
    documentElement: html,
    body,
    childNodes: [html],
    querySelectorAll: () => allElements(),
    createTreeWalker: root => {
      const list = collectNodes(root)
      let i = -1
      return {
        get currentNode() { return list[i] },
        nextNode() {
          i += 1
          return i < list.length
        },
      }
    },
  }
  globalThis.document = document
  return { feed, document }
}

test('findScrollScanProbe discovers unmounted virtualized rows, ignores outside distractors, restores or reveals cleanly', async t => {
  const { feed } = setupVirtualizedFeedDom(t, 25)
  feed.scrollTop = 100

  // Search without reveal: finds only the feed match (ignoring banner above), and restores originalTop (100).
  const searchRes = await findScrollScanProbe({ query: 'ORD-0018', reveal: false })
  assert.equal(searchRes.ok, true)
  assert.equal(searchRes.scrollContainer, 'div.feed')
  assert.ok(searchRes.scrollSteps >= 5)
  assert.equal(searchRes.matches.length, 1)
  assert.match(searchRes.matches[0].snippet, /Row 18: ORD-0018/)
  assert.equal(feed.scrollTop, 100, 'reveal:false must restore original container scrollTop')

  // Duplicate virtualized rows at rows 5 and 22 trigger fail-closed FIND_AMBIGUOUS on reveal:true and restore scrollTop.
  const ambigRes = await findScrollScanProbe({ query: 'DUP-ITEM', reveal: true })
  assert.equal(ambigRes.ok, false)
  assert.equal(ambigRes.code, 'FIND_AMBIGUOUS')
  assert.match(ambigRes.message, /Found 2 matches/)
  assert.match(ambigRes.message, /Candidates in div.feed:/)
  assert.match(ambigRes.message, /Row 5: DUP-ITEM/)
  assert.match(ambigRes.message, /Row 22: DUP-ITEM/)
  assert.equal(feed.scrollTop, 100)

  // Missing match triggers FIND_NOT_FOUND and restores scrollTop.
  const missingRes = await findScrollScanProbe({ query: 'NON_EXISTENT', reveal: true })
  assert.equal(missingRes.ok, false)
  assert.equal(missingRes.code, 'FIND_NOT_FOUND')
  assert.equal(feed.scrollTop, 100)

  // Reveal unique off-screen virtualized row scrolls to it and verifies inViewport.
  const revealRes = await findScrollScanProbe({ query: 'ORD-0018', reveal: true })
  assert.equal(revealRes.ok, true)
  assert.equal(revealRes.inViewport, true)
  assert.equal(revealRes.moved, true)
  assert.ok(feed.scrollTop > 1000)
})

test('executeFind routes scroll:true through findScrollScanProbe and returns scrolled summary', async () => {
  const calls = []
  const io = fakeIo({
    runInFrame: async (_tabId, frameId, fn, args) => {
      calls.push(['frame', frameId, fn.name, args[0]])
      return {
        ok: true,
        matches: [match(0, { inViewport: false })],
        truncated: false,
        scannedNodes: 120,
        scrollContainer: 'div.feed',
        scrollSteps: 6,
      }
    },
  })
  const search = await executeFind({ query: 'match', scroll: true }, io)
  assert.equal(search.view, 'none')
  assert.equal(search.find.scrolled, true)
  assert.equal(search.find.scrollContainer, 'div.feed')
  assert.equal(search.find.scrollSteps, 6)
  assert.equal(calls[0][2], 'findScrollScanProbe')
  assert.equal('occurrence' in calls[0][3], false, 'undefined occurrence must be omitted for MV3 scripting serialization')
  assert.equal(io.calls.length, 0, 'reveal:false does not invalidate coordinates')

  const revealIo = fakeIo({
    runInFrame: async () => ({
      ok: true,
      matches: [match(0, { inViewport: true })],
      truncated: false,
      scannedNodes: 120,
      scrollContainer: 'div.feed',
      scrollSteps: 6,
      selectedIndex: 0,
      inViewport: true,
      moved: true,
    }),
  })
  const revealed = await executeFind({ query: 'match', reveal: true, scroll: true }, revealIo)
  assert.equal(revealed.view, 'full')
  assert.equal(revealed.find.scrolled, true)
  assert.equal(revealed.reveal.inViewport, true)
  assert.deepEqual(revealIo.calls, [['invalidate', 7]])
})

test('findScrollScanProbe handles tall 30000px feeds without truncation and findProbe suggests scroll:true when matches sit outside a tall scroller', async t => {
  const { feed } = setupVirtualizedFeedDom(t, 300, 295)
  const tall = await findScrollScanProbe({ query: 'ORD-0295', reveal: false })
  assert.equal(tall.ok, true)
  assert.equal(tall.truncated, false)
  assert.ok(tall.scrollSteps > 80 && tall.scrollSteps <= 200)
  assert.equal(tall.matches.length, 1)
  assert.match(tall.matches[0].snippet, /Row 295: ORD-0295/)
  assert.equal(feed.scrollTop, 0)

  // findProbe on initial frame 0 matches only banner above div.feed, emitting scrollHint.
  const domBannerOnly = setupVirtualizedFeedDom(t, 300, 295)
  void domBannerOnly
  const probe = findProbe({ mode: 'search', query: 'ORD-0018', maxMatches: 200, maxNodes: 20_000 })
  assert.deepEqual(probe.scrollHint, { container: 'div.feed', height: 30_000 })

  const hintIo = fakeIo({
    runInAllFrames: async () => [{ frameId: 0, result: { matches: [match(0)], scannedNodes: 20, truncated: false, scrollHint: { container: 'div.feed', height: 30_000 } } }],
  })
  const hinted = await executeFind({ query: 'ORD-0018' }, hintIo)
  assert.deepEqual(hinted.find.scrollHint, { container: 'div.feed', height: 30_000 })
})

test('findProbe and findScrollScanProbe read text inside tabindex=0 and onclick containers without skipping or duplicating', async t => {
  const { feed } = setupVirtualizedFeedDom(t, 25, 18)
  // Simulate keyboard-focusable feed container (<div class="feed" tabindex="0" aria-label="Orders">).
  feed.attrs.tabindex = '0'
  feed.attrs['aria-label'] = 'Orders'
  // Wrap one rendered child text inside an onclick wrapper and verify button text stays atomic.
  const firstRow = feed.childNodes[0]
  const card = {
    ...firstRow,
    attrs: { onclick: 'openRow()' },
    parentElement: feed,
    childNodes: [],
    rect: { left: 30, top: 100, right: 600, bottom: 130 },
  }
  card.matches = selector => Boolean(selector?.includes('[onclick]'))
  card.closest = selector => (card.matches(selector) ? card : feed.closest(selector))
  card.getAttribute = name => card.attrs[name] ?? null
  card.hasAttribute = name => name in card.attrs
  const txt = { nodeType: 3, nodeValue: 'ORD-CLICK-99', parentElement: card, childNodes: [] }
  card.childNodes.push(txt)
  feed.childNodes.unshift(card)

  const probeOrders = findProbe({ mode: 'search', query: 'Orders', maxMatches: 200, maxNodes: 20_000 })
  assert.equal(probeOrders.matches.length, 1)
  assert.equal(probeOrders.matches[0].source, 'accessible-name')

  const probeInsideTabindex = findProbe({ mode: 'search', query: 'ORD-CLICK-99', maxMatches: 200, maxNodes: 20_000 })
  assert.equal(probeInsideTabindex.matches.length, 1)
  assert.equal(probeInsideTabindex.matches[0].source, 'text')

  // Scrolled virtualized scan inside div.feed[tabindex="0"] must still find off-screen ORD-0018.
  const scanRes = await findScrollScanProbe({ query: 'ORD-0018', reveal: false })
  assert.equal(scanRes.ok, true)
  assert.equal(scanRes.restored, true)
  assert.equal(scanRes.matches.length, 1)
  assert.match(scanRes.matches[0].snippet, /Row 18: ORD-0018/)
})

test('executeFind(scroll:true, reveal:true) preserves coordinates when scrollTop was cleanly restored on FIND_NOT_FOUND', async () => {
  const restoredNotFoundIo = fakeIo({
    runInFrame: async () => ({ ok: false, code: 'FIND_NOT_FOUND', restored: true, message: 'No rendered match' }),
  })
  await assert.rejects(executeFind({ query: 'ORD-9999', scroll: true, reveal: true }, restoredNotFoundIo), error => error.code === 'FIND_NOT_FOUND')
  assert.deepEqual(restoredNotFoundIo.calls, [], 'cleanly restored FIND_NOT_FOUND must not wipe image coordinates')

  const unverifiedRestoreIo = fakeIo({
    runInFrame: async () => ({ ok: false, code: 'FIND_NOT_FOUND', restored: false, message: 'No rendered match' }),
  })
  await assert.rejects(executeFind({ query: 'ORD-9999', scroll: true, reveal: true }, unverifiedRestoreIo), error => error.code === 'FIND_NOT_FOUND')
  assert.deepEqual(unverifiedRestoreIo.calls, [['invalidate', 7]], 'unrestored scroll must fail closed and invalidate coordinates')

  const threwIo = fakeIo({
    runInFrame: async () => { throw Object.assign(new Error('timeout'), { code: 'SCRIPT_TIMEOUT' }) },
  })
  await assert.rejects(executeFind({ query: 'ORD-9999', scroll: true, reveal: true }, threwIo), error => error.code === 'SCRIPT_TIMEOUT')
  assert.deepEqual(threwIo.calls, [['invalidate', 7]])
})

test('findScrollScanProbe honors an explicit container point and reports canvas containers', async t => {
  const { feed, document } = setupVirtualizedFeedDom(t, 25)
  feed.scrollTop = 100
  feed.querySelector = selector => (selector === 'canvas' ? { tagName: 'CANVAS' } : null)
  document.elementFromPoint = () => feed

  const scan = await findScrollScanProbe({
    query: 'ORD-0018',
    occurrence: 'first',
    reveal: true,
    maxMatches: 1,
    at: { x: 300, y: 300 },
  })
  assert.equal(scan.ok, true)
  assert.equal(scan.scrollContainer, 'div.feed')
  assert.equal(scan.hasCanvas, true)
  assert.equal(scan.inViewport, true)
  assert.equal(scan.matches.length, 1)
  assert.ok(feed.scrollTop > 1000, 'an explicit container point must still scroll to the match')

  const beforeMiss = feed.scrollTop
  const miss = await findScrollScanProbe({ query: 'NOT-IN-FEED', occurrence: 'first', reveal: true, maxMatches: 1, at: { x: 300, y: 300 } })
  assert.equal(miss.ok, false)
  // An explicit occurrence reports the ordinal miss; both codes mean "restored".
  assert.ok(['FIND_NOT_FOUND', 'FIND_OCCURRENCE_NOT_FOUND'].includes(miss.code))
  assert.equal(miss.hasCanvas, true)
  assert.equal(miss.restored, true)
  assert.equal(feed.scrollTop, beforeMiss, 'a miss must restore the position the scan started from')
})

test('findScrollScanProbe reports the steps and nodes it scanned on every failure', async t => {
  const { feed } = setupVirtualizedFeedDom(t, 25)
  feed.scrollTop = 100

  const miss = await findScrollScanProbe({ query: 'NON_EXISTENT', reveal: true })
  assert.equal(miss.ok, false)
  assert.equal(miss.code, 'FIND_NOT_FOUND')
  assert.ok(miss.scrollSteps >= 5, `a full scan must report its steps (got ${miss.scrollSteps})`)
  assert.ok(miss.scannedNodes > 0, 'a full scan must report the nodes it read')

  const ordinalMiss = await findScrollScanProbe({ query: 'NON_EXISTENT', occurrence: 'first', reveal: true, maxMatches: 1 })
  assert.equal(ordinalMiss.ok, false)
  assert.equal(ordinalMiss.code, 'FIND_OCCURRENCE_NOT_FOUND')
  assert.ok(ordinalMiss.scrollSteps >= 5)
})
