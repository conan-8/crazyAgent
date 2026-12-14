const FIND_MAX_QUERY_CHARS = 200
const FIND_MAX_MATCHES = 200
const FIND_MAX_RESULTS = 20
const FIND_MAX_NODES_PER_FRAME = 20_000

function findFailure(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function normalizedQuery(value) {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
}

export function parseFindArgs(args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !['query', 'occurrence', 'reveal', 'scroll'].includes(key))) {
    throw findFailure('BAD_FIND', 'find accepts only query, occurrence, reveal, and scroll')
  }
  const query = normalizedQuery(args.query)
  if (query.length < 1 || query.length > FIND_MAX_QUERY_CHARS) {
    throw findFailure('BAD_FIND', `find query must contain 1 to ${FIND_MAX_QUERY_CHARS} characters`)
  }
  const occurrence = args.occurrence
  if (occurrence !== undefined && occurrence !== 'first' && occurrence !== 'last' && (!Number.isSafeInteger(occurrence) || occurrence < 1)) {
    throw findFailure('BAD_FIND', `find occurrence must be "first", "last", or a positive one-based integer such as 2 (got ${String(JSON.stringify(occurrence)).slice(0, 40)})`)
  }
  if (args.reveal !== undefined && typeof args.reveal !== 'boolean') throw findFailure('BAD_FIND', 'find reveal must be true or false')
  if (args.scroll !== undefined && typeof args.scroll !== 'boolean') throw findFailure('BAD_FIND', 'find scroll must be true or false')
  return { query, occurrence, reveal: args.reveal === true, scroll: args.scroll === true }
}

function publicMatch(match) {
  return {
    occurrence: match.occurrence,
    snippet: match.snippet,
    source: match.source,
    tag: match.tag,
    role: match.role,
    inViewport: match.inViewport,
    ...(match.frameId === 0 ? {} : { frame: match.frameId }),
    ...(match.label === undefined ? {} : { label: match.label }),
  }
}

function occurrenceIndex(occurrence, count, truncated) {
  if (occurrence === undefined) return undefined
  if (occurrence === 'first') return count > 0 ? 0 : undefined
  if (occurrence === 'last') {
    if (truncated) throw findFailure('FIND_REFINE_QUERY', 'The last occurrence is unknown because scanning or matching was truncated; refine the query')
    return count > 0 ? count - 1 : undefined
  }
  return occurrence <= count ? occurrence - 1 : undefined
}

function collectMatches(frames) {
  const matches = []
  let truncated = false
  let scannedNodes = 0
  const ordered = [...frames].sort((left, right) => (left.frameId === 0 ? -1 : right.frameId === 0 ? 1 : left.frameId - right.frameId))
  for (const frame of ordered) {
    truncated = truncated || frame.result?.truncated === true
    scannedNodes += Math.max(0, Number(frame.result?.scannedNodes) || 0)
    if (!Array.isArray(frame.result?.matches)) continue
    for (const match of frame.result.matches) {
      if (matches.length >= FIND_MAX_MATCHES) {
        truncated = true
        break
      }
      const localLabel = Number(match.label)
      matches.push({
        ...match,
        frameId: frame.frameId,
        localIndex: match.localIndex,
        label: Number.isSafeInteger(localLabel) && localLabel > 0
          ? frame.frameId === 0 ? localLabel : frame.frameId * 100_000 + localLabel
          : undefined,
        occurrence: matches.length + 1,
      })
    }
  }
  return { matches, truncated, scannedNodes }
}

export async function executeFind(args, io) {
  const request = parseFindArgs(args)
  const tab = await io.getActiveTab()
  await io.assertCapturable(tab)
  const canvasApp = io.canvasEditorForUrl(tab.url)
  if (canvasApp) {
    throw findFailure('FIND_CANVAS_UNSUPPORTED', `${canvasApp} does not expose reliable rendered document text to generic DOM find. Use its dedicated semantic tools or browser_screenshot instead.`)
  }
  if (request.scroll) {
    let scanned
    try {
      scanned = await io.runInFrame(tab.id, 0, findScrollScanProbe, [{
        query: request.query,
        ...(request.occurrence === undefined ? {} : { occurrence: request.occurrence }),
        reveal: request.reveal,
        maxMatches: FIND_MAX_MATCHES,
        maxNodes: FIND_MAX_NODES_PER_FRAME,
      }], 12_000)
    } finally {
      const mustInvalidate = scanned === undefined || scanned?.ok === true || scanned?.restored !== true
      if (request.reveal && mustInvalidate) await io.invalidateCoordinates(tab.id)
    }
    if (!scanned?.ok) throw findFailure(scanned?.code ?? 'FIND_FAILED', scanned?.message ?? 'Scroll find failed')
    const after = await io.getActiveTab()
    if (after.id !== tab.id || after.url !== tab.url) {
      throw findFailure('FIND_STALE_TAB', 'The active tab changed while scanning or revealing the match; inspect the current tab before taking further action')
    }
    const collectedMatches = (Array.isArray(scanned.matches) ? scanned.matches : []).map((m, idx) => ({
      ...m,
      frameId: 0,
      occurrence: idx + 1,
    }))
    const selectedIndex = Number.isSafeInteger(scanned.selectedIndex)
      ? scanned.selectedIndex
      : occurrenceIndex(request.occurrence, collectedMatches.length, scanned.truncated === true)
    const selected = selectedIndex === undefined ? undefined : collectedMatches[selectedIndex]
    const visibleMatches = selected ? [selected] : collectedMatches.slice(0, FIND_MAX_RESULTS)
    const summary = {
      query: request.query,
      matchCount: collectedMatches.length,
      countExact: scanned.truncated !== true,
      returnedCount: visibleMatches.length,
      truncated: scanned.truncated === true,
      scannedNodes: Math.max(0, Number(scanned.scannedNodes) || 0),
      scrolled: true,
      scrollContainer: scanned.scrollContainer,
      scrollSteps: Math.max(0, Number(scanned.scrollSteps) || 0),
      ...(selected ? { occurrence: selected.occurrence } : {}),
      revealed: request.reveal,
    }
    if (!request.reveal) {
      return {
        op: 'find',
        view: 'none',
        screenshotSkipped: true,
        capture: { status: 'skipped', reason: 'FIND_TEXT_ONLY' },
        tab: io.tabSummary(tab),
        find: summary,
        matches: visibleMatches.map(publicMatch),
      }
    }
    const view = await io.snapshot()
    return {
      ...view,
      op: 'find',
      find: summary,
      matches: [{ ...publicMatch(selected), inViewport: scanned.inViewport === true }],
      reveal: { inViewport: scanned.inViewport === true, moved: scanned.moved === true },
    }
  }
  const frames = await io.runInAllFrames(tab.id, findProbe, [{
    mode: 'search',
    query: request.query,
    maxMatches: FIND_MAX_MATCHES,
    maxNodes: FIND_MAX_NODES_PER_FRAME,
  }], 5_000)
  const collected = collectMatches(frames)
  const selectedIndex = occurrenceIndex(request.occurrence, collected.matches.length, collected.truncated)
  if (request.occurrence !== undefined && selectedIndex === undefined) {
    if (collected.truncated) {
      throw findFailure('FIND_REFINE_QUERY', `Occurrence ${String(request.occurrence)} is outside the bounded result set; refine the query`)
    }
    throw findFailure('FIND_OCCURRENCE_NOT_FOUND', `Occurrence ${String(request.occurrence)} of ${JSON.stringify(request.query)} was not found; ${collected.matches.length} match(es) are available`)
  }
  if (request.reveal && collected.matches.length === 0) throw findFailure('FIND_NOT_FOUND', `No rendered match for ${JSON.stringify(request.query)} was found; nothing was scrolled`)
  if (request.reveal && request.occurrence === undefined && collected.truncated) {
    throw findFailure('FIND_REFINE_QUERY', 'The search was truncated, so uniqueness is unknown; refine the query or pass an explicit occurrence. Nothing was scrolled.')
  }
  if (request.reveal && request.occurrence === undefined && collected.matches.length !== 1) {
    const candidates = collected.matches.slice(0, 5).map(item => `#${item.occurrence} ${String(item.role || item.tag || 'text').slice(0, 32)} frame ${item.frameId} ${JSON.stringify(String(item.snippet ?? '').slice(0, 140))}`).join('; ')
    throw findFailure('FIND_AMBIGUOUS', `Found ${collected.matches.length} matches for ${JSON.stringify(request.query)}; nothing was scrolled or changed. The user gave no ordinal: do not pick, reveal, or scroll to an occurrence, and do not claim you revealed the text. Report the ambiguity (${collected.matches.length} matches) and stop or ask which one. occurrence:"first", "last", or a one-based integer is only for an ordinal the user named. You may refine the query using these candidates without choosing an occurrence. Candidates: ${candidates}`)
  }
  const target = request.reveal ? collected.matches[request.occurrence === undefined ? 0 : selectedIndex] : undefined
  const selected = target ?? (selectedIndex === undefined ? undefined : collected.matches[selectedIndex])
  const visibleMatches = selected ? [selected] : collected.matches.slice(0, FIND_MAX_RESULTS)
  const scrollHint = frames.find(frame => frame.frameId === 0)?.result?.scrollHint
  const summary = {
    query: request.query,
    matchCount: collected.matches.length,
    countExact: !collected.truncated,
    returnedCount: visibleMatches.length,
    truncated: collected.truncated,
    scannedNodes: collected.scannedNodes,
    ...(scrollHint && !request.reveal ? { scrollHint } : {}),
    ...(selected ? { occurrence: selected.occurrence } : {}),
    revealed: request.reveal,
  }

  if (!request.reveal) {
    return {
      op: 'find',
      view: 'none',
      screenshotSkipped: true,
      capture: { status: 'skipped', reason: 'FIND_TEXT_ONLY' },
      tab: io.tabSummary(tab),
      find: summary,
      matches: visibleMatches.map(publicMatch),
    }
  }

  const before = await io.getActiveTab()
  if (before.id !== tab.id || before.url !== tab.url) {
    throw findFailure('FIND_STALE_TAB', 'The active tab changed before the match could be revealed; nothing was scrolled')
  }
  let revealed
  try {
    revealed = await io.runInFrame(tab.id, target.frameId, findProbe, [{
      mode: 'reveal',
      query: request.query,
      localIndex: target.localIndex,
      signature: target.signature,
      maxMatches: FIND_MAX_MATCHES,
      maxNodes: FIND_MAX_NODES_PER_FRAME,
    }], 5_000)
  } finally {
    await io.invalidateCoordinates(tab.id)
  }
  if (!revealed?.ok) throw findFailure(revealed?.code ?? 'FIND_STALE', revealed?.message ?? 'The match changed before it could be revealed; search again')
  const after = await io.getActiveTab()
  if (after.id !== tab.id || after.url !== tab.url) {
    throw findFailure('FIND_STALE_TAB', 'The active tab changed while revealing the match; inspect the current tab before taking further action')
  }
  const view = await io.snapshot()
  return {
    ...view,
    op: 'find',
    find: summary,
    matches: [{ ...publicMatch(target), inViewport: revealed.inViewport }],
    reveal: { inViewport: revealed.inViewport, moved: revealed.moved },
  }
}

export function findProbe(request) {
  const normalize = value => String(value ?? '').replace(/\s+/gu, ' ').trim()
  const query = normalize(request.query)
  const foldedQuery = query.toLowerCase()
  const maxMatches = Math.max(1, Math.min(200, Math.floor(Number(request.maxMatches) || 200)))
  const maxNodes = Math.max(1, Math.min(20_000, Math.floor(Number(request.maxNodes) || 20_000)))
  const atomicControlSelector = [
    'a[href]', 'button', 'input:not([type="hidden"])', 'select', 'textarea', 'summary', 'label',
    'img[alt]', '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
    '[role="menuitemcheckbox"]', '[role="menuitemradio"]', '[role="checkbox"]', '[role="switch"]',
    '[role="radio"]', '[role="option"]', '[role="combobox"]',
  ].join(',')
  const nonAtomicInteractiveSelector = '[onclick],[tabindex]:not([tabindex="-1"])'
  const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME', 'OBJECT', 'VIDEO', 'AUDIO'])
  const hiddenCache = new WeakMap()
  const hidden = element => {
    if (!element) return true
    if (hiddenCache.has(element)) return hiddenCache.get(element)
    let current = element
    let result = false
    while (current) {
      if (current.hidden === true || current.getAttribute?.('aria-hidden') === 'true' || current.hasAttribute?.('inert')) {
        result = true
        break
      }
      const style = getComputedStyle(current)
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
        || style.contentVisibility === 'hidden' || Number(style.opacity) === 0) {
        result = true
        break
      }
      const root = current.getRootNode?.()
      current = current.parentElement ?? (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot ? root.host : null)
    }
    hiddenCache.set(element, result)
    return result
  }
  const roleFor = element => {
    const explicit = element.getAttribute('role')
    if (explicit) return explicit
    const tag = element.tagName.toLowerCase()
    if (tag === 'a') return 'link'
    if (tag === 'button' || tag === 'summary') return 'button'
    if (tag === 'select') return 'combobox'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'img') return 'img'
    if (tag === 'input') {
      const type = (element.type || 'text').toLowerCase()
      if (type === 'checkbox' || type === 'radio') return type
      if (['submit', 'button', 'reset', 'image'].includes(type)) return 'button'
      if (type === 'search') return 'searchbox'
      return 'textbox'
    }
    return ''
  }
  const items = []
  const groups = new Map()
  const seenRoots = new Set()
  let scannedNodes = 0
  let scanTruncated = false
  const docRoot = document.scrollingElement || document.documentElement
  const vw = window.innerWidth || 1280
  const vh = window.innerHeight || 720
  let bestScroller = null
  const considerScroller = element => {
    if (!element || element === docRoot || element === document.documentElement || element === document.body) return
    const overflowY = getComputedStyle(element).overflowY
    if (overflowY !== 'auto' && overflowY !== 'scroll' && overflowY !== 'overlay') return
    if (!(element.scrollHeight > element.clientHeight + 400)) return
    const rect = element.getBoundingClientRect()
    const w = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0))
    const h = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0))
    const area = w * h
    if (area < vw * vh * 0.10) return
    if (!bestScroller || area > bestScroller.area) bestScroller = { el: element, area }
  }
  const describeScroller = el => {
    const tag = el.tagName ? el.tagName.toLowerCase() : 'element'
    const id = el.id ? `#${String(el.id).replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 40)}` : ''
    let cls = ''
    if (!id && typeof el.className === 'string') {
      const first = el.className.trim().split(/\s+/u).find(token => /^[A-Za-z_-][A-Za-z0-9_-]*$/u.test(token))
      if (first) cls = `.${first.slice(0, 40)}`
    }
    const role = el.getAttribute ? el.getAttribute('role') : null
    return `${tag}${id || cls}${role ? `[role=${role}]` : ''}`
  }

  const groupFor = node => {
    const parent = node.parentElement
    if (!parent || skipTags.has(parent.tagName) || parent.closest?.(atomicControlSelector) || hidden(parent)) return undefined
    let current = parent
    let boundary = parent
    while (current) {
      const display = getComputedStyle(current).display
      if (display !== 'contents' && (!display.startsWith('inline') || display === 'inline-block')) boundary = current
      if (boundary === current && display !== 'contents' && (!display.startsWith('inline') || display === 'inline-block')) break
      const root = current.getRootNode?.()
      current = current.parentElement ?? (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot ? root.host : null)
    }
    let group = groups.get(boundary)
    if (!group) {
      group = { type: 'text', element: boundary, raw: '' }
      groups.set(boundary, group)
      items.push(group)
    }
    return group
  }

  const accessibleName = element => {
    const root = element.getRootNode()
    const labelledBy = element.getAttribute('aria-labelledby')
    const fromIds = labelledBy
      ? labelledBy.split(/\s+/u).map(id => root.getElementById?.(id)?.textContent ?? document.getElementById(id)?.textContent ?? '').join(' ')
      : ''
    const labels = element.labels ? Array.from(element.labels).map(label => label.innerText ?? label.textContent ?? '').join(' ') : ''
    const candidates = [
      element.getAttribute('aria-label'), fromIds, labels, element.getAttribute('alt'),
      element.getAttribute('title'), element.innerText, element.textContent,
    ]
    for (const candidate of candidates) {
      const text = normalize(candidate)
      if (text) return text.slice(0, 2_000)
    }
    return ''
  }

  const explicitName = element => {
    const root = element.getRootNode?.() ?? document
    const labelledBy = element.getAttribute?.('aria-labelledby')
    const fromIds = labelledBy
      ? labelledBy.split(/\s+/u).map(id => root.getElementById?.(id)?.textContent ?? document.getElementById?.(id)?.textContent ?? '').join(' ')
      : ''
    const candidates = [
      element.getAttribute?.('aria-label'), fromIds, element.getAttribute?.('title'),
    ]
    for (const candidate of candidates) {
      const text = normalize(candidate)
      if (text) return text.slice(0, 2_000)
    }
    return ''
  }

  const walk = root => {
    if (seenRoots.has(root) || scanTruncated) return
    seenRoots.add(root)
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      scannedNodes += 1
      if (scannedNodes > maxNodes) {
        scanTruncated = true
        return
      }
      const node = walker.currentNode
      if (node.nodeType === Node.TEXT_NODE) {
        const group = groupFor(node)
        if (group) group.raw += String(node.nodeValue ?? '')
        continue
      }
      const element = node
      if (hidden(element)) continue
      considerScroller(element)
      if (element.tagName === 'BR') {
        const group = groupFor(element)
        if (group) group.raw += '\n'
      }
      if (element.matches?.(atomicControlSelector)) {
        if (element.tagName === 'LABEL' && element.control) {
          // The associated control exposes this label as its accessible name.
        } else {
          items.push({ type: 'control', element, atomic: true })
        }
      } else if (element.matches?.(nonAtomicInteractiveSelector)) {
        items.push({ type: 'control', element, atomic: false })
      }
      if (element.shadowRoot) walk(element.shadowRoot)
    }
  }
  walk(document)

  const matches = []
  let matchTruncated = false
  const snippetFor = (text, index) => {
    const before = Math.max(0, index - 80)
    const after = Math.min(text.length, index + foldedQuery.length + 120)
    return `${before > 0 ? '…' : ''}${text.slice(before, after)}${after < text.length ? '…' : ''}`
  }
  const addMatch = (element, source, text, index) => {
    if (matches.length >= maxMatches) {
      matchTruncated = true
      return false
    }
    const rect = element.getBoundingClientRect()
    const state = globalThis.__crazyagent
    const existingLabel = state?.idsByElement?.get(element)
    const label = Number.isSafeInteger(existingLabel) && existingLabel > 0 && state.byId.get(existingLabel) === element ? existingLabel : undefined
    const snippet = snippetFor(text, index)
    const tag = element.tagName.toLowerCase()
    const role = roleFor(element)
    matches.push({
      element,
      localIndex: matches.length,
      snippet,
      source,
      tag,
      role,
      label,
      signature: JSON.stringify([source, tag, role, snippet]),
      inViewport: rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth,
    })
    return true
  }
  const matchText = (element, source, raw, multiple) => {
    const text = normalize(raw)
    if (!text) return true
    const folded = text.toLowerCase()
    let from = 0
    while (from <= folded.length - foldedQuery.length) {
      const index = folded.indexOf(foldedQuery, from)
      if (index < 0) return true
      if (!addMatch(element, source, text, index)) return false
      from = index + foldedQuery.length
      if (!multiple) return true
    }
    return true
  }

  for (const item of items) {
    if (matches.length >= maxMatches) {
      matchTruncated = true
      break
    }
    if (item.type === 'text') {
      if (!matchText(item.element, 'text', item.raw, true)) break
      continue
    }
    const element = item.element
    if (!element.isConnected || hidden(element)) continue
    const type = (element.type || '').toLowerCase()
    const sources = item.atomic === false
      ? [
          ['accessible-name', explicitName(element)],
          ['placeholder', normalize(element.getAttribute?.('placeholder'))],
        ]
      : [
          ['accessible-name', accessibleName(element)],
          ...type === 'password' ? [] : [['value', normalize(element.value)]],
          ['placeholder', normalize(element.getAttribute?.('placeholder'))],
        ]
    for (const [source, text] of sources) {
      if (!text.toLowerCase().includes(foldedQuery)) continue
      if (!matchText(element, source, text, false)) break
      break
    }
  }

  const serialize = match => ({
    localIndex: match.localIndex,
    snippet: match.snippet,
    source: match.source,
    tag: match.tag,
    role: match.role,
    label: match.label,
    signature: match.signature,
    inViewport: match.inViewport,
  })
  if (request.mode === 'reveal') {
    const target = matches[request.localIndex]
    if (!target || target.signature !== request.signature || !target.element.isConnected || hidden(target.element)) {
      return { ok: false, code: 'FIND_STALE', message: 'The matched content changed before reveal; nothing was scrolled. Search again.' }
    }
    const before = target.element.getBoundingClientRect()
    const root = document.scrollingElement || document.documentElement
    const beforeX = root.scrollLeft || 0
    const beforeY = root.scrollTop || 0
    target.element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    const rect = target.element.getBoundingClientRect()
    const inViewport = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth
    if (!inViewport) return { ok: false, code: 'FIND_REVEAL_FAILED', message: 'The matched element could not be brought into its frame viewport; inspect the page visually.' }
    return {
      ok: true,
      inViewport,
      moved: Math.abs(rect.left - before.left) > 1 || Math.abs(rect.top - before.top) > 1
        || Math.abs((root.scrollLeft || 0) - beforeX) > 1 || Math.abs((root.scrollTop || 0) - beforeY) > 1,
    }
  }
  const scrollHint = bestScroller && matches.every(m => !bestScroller.el.contains?.(m.element))
    ? { container: describeScroller(bestScroller.el), height: Math.round(Number(bestScroller.el.scrollHeight) || 0) }
    : undefined
  return {
    matches: matches.map(serialize),
    truncated: scanTruncated || matchTruncated,
    scannedNodes,
    ...(scrollHint === undefined ? {} : { scrollHint }),
  }
}

/**
 * Self-contained page probe for virtualized or long scrollable containers.
 * Steps from top to bottom of the largest visible scrollable container (else document),
 * searches strictly inside it, deduplicates overlapping views, and either restores
 * scrollTop or reveals one verified match.
 */
export async function findScrollScanProbe(request) {
  const normalize = value => String(value ?? '').replace(/\s+/gu, ' ').trim()
  const query = normalize(request?.query)
  const foldedQuery = query.toLowerCase()
  const maxMatches = Math.max(1, Math.min(200, Math.floor(Number(request?.maxMatches) || 200)))
  const maxNodes = Math.max(1, Math.min(20_000, Math.floor(Number(request?.maxNodes) || 20_000)))
  const occurrence = request?.occurrence
  const reveal = request?.reveal === true
  const doc = document.scrollingElement || document.documentElement
  const vw = window.innerWidth || 1280
  const vh = window.innerHeight || 720
  const atomicControlSelector = [
    'a[href]', 'button', 'input:not([type="hidden"])', 'select', 'textarea', 'summary', 'label',
    'img[alt]', '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
    '[role="menuitemcheckbox"]', '[role="menuitemradio"]', '[role="checkbox"]', '[role="switch"]',
    '[role="radio"]', '[role="option"]', '[role="combobox"]',
  ].join(',')
  const nonAtomicInteractiveSelector = '[onclick],[tabindex]:not([tabindex="-1"])'
  const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME', 'OBJECT', 'VIDEO', 'AUDIO'])
  const isShadow = root => typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot
  const isHidden = (element, cache) => {
    if (!element) return true
    if (cache?.has(element)) return cache.get(element)
    let current = element
    let result = false
    while (current) {
      if (current.hidden === true || current.getAttribute?.('aria-hidden') === 'true' || current.hasAttribute?.('inert')) {
        result = true
        break
      }
      const style = getComputedStyle(current)
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
        || style.contentVisibility === 'hidden' || Number(style.opacity) === 0) {
        result = true
        break
      }
      const root = current.getRootNode?.()
      current = current.parentElement ?? (isShadow(root) ? root.host : null)
    }
    cache?.set(element, result)
    return result
  }
  const roleFor = element => {
    const explicit = element.getAttribute?.('role')
    if (explicit) return explicit
    const tag = element.tagName.toLowerCase()
    if (tag === 'a') return 'link'
    if (tag === 'button' || tag === 'summary') return 'button'
    if (tag === 'select') return 'combobox'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'img') return 'img'
    if (tag === 'input') {
      const type = (element.type || 'text').toLowerCase()
      if (type === 'checkbox' || type === 'radio') return type
      if (['submit', 'button', 'reset', 'image'].includes(type)) return 'button'
      if (type === 'search') return 'searchbox'
      return 'textbox'
    }
    return ''
  }
  const visibleArea = el => {
    const rect = el.getBoundingClientRect()
    const w = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0))
    const h = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0))
    return w * h
  }
  const describe = el => {
    if (!el || el === doc) return 'document'
    const tag = el.tagName ? el.tagName.toLowerCase() : 'element'
    const id = el.id ? `#${String(el.id).replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 40)}` : ''
    let cls = ''
    if (!id && typeof el.className === 'string') {
      const first = el.className.trim().split(/\s+/u).find(token => /^[A-Za-z_-][A-Za-z0-9_-]*$/u.test(token))
      if (first) cls = `.${first.slice(0, 40)}`
    }
    const role = el.getAttribute ? el.getAttribute('role') : null
    return `${tag}${id || cls}${role ? `[role=${role}]` : ''}`
  }
  const pickContainer = () => {
    let best = null
    const minArea = vw * vh * 0.10
    const cache = new WeakMap()
    const all = Array.from(document.querySelectorAll?.('*') ?? [])
    const cap = Math.min(all.length, maxNodes)
    for (let i = 0; i < cap; i += 1) {
      const el = all[i]
      if (!el || el === doc || el === document.documentElement || el === document.body) continue
      if (isHidden(el, cache)) continue
      const style = getComputedStyle(el)
      if (!['auto', 'scroll', 'overlay'].includes(style.overflowY)) continue
      if (!(el.scrollHeight > el.clientHeight + 40)) continue
      const area = visibleArea(el)
      if (area < minArea) continue
      if (!best || area > best.area) best = { el, area }
    }
    return best?.el ?? doc
  }
  const waitFrame = () => new Promise(resolve => {
    let settled = false
    const done = () => { if (!settled) { settled = true; resolve() } }
    setTimeout(done, 50)
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(done)
    } else {
      setTimeout(done, 0)
    }
  })

  const pickContainerAt = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    const hit = document.elementFromPoint?.(x, y) ?? null
    const cache = new WeakMap()
    let el = hit
    while (el && el !== doc && el !== document.documentElement && el !== document.body) {
      const style = getComputedStyle(el)
      if (['auto', 'scroll', 'overlay'].includes(style.overflowY) && el.scrollHeight > el.clientHeight + 40 && !isHidden(el, cache)) return el
      el = el.parentElement
    }
    return null
  }
  const container = pickContainerAt(Number(request?.at?.x), Number(request?.at?.y)) ?? pickContainer()
  const hasCanvas = (() => {
    try {
      if (container && container !== doc && typeof container.querySelector === 'function') return Boolean(container.querySelector('canvas'))
      return Boolean(document.querySelector?.('canvas'))
    } catch {
      return false
    }
  })()
  const originalTop = Number(container?.scrollTop) || 0
  const maxScroll = Math.max(0, (Number(container?.scrollHeight) || 0) - (Number(container?.clientHeight) || 0))
  const stepPx = Math.max(80, Math.floor((Number(container?.clientHeight) || vh || 600) * 0.85))
  const maxSteps = 200
  const budgetMs = 8_000
  const started = performance.now()
  const scrollContainer = describe(container)

  const scanRoot = (searchContainer) => {
    const hiddenCache = new WeakMap()
    const hidden = element => isHidden(element, hiddenCache)
    const items = []
    const groups = new Map()
    const seenRoots = new Set()
    let scannedNodes = 0
    let scanTruncated = false

    const groupFor = node => {
      const parent = node.parentElement
      if (!parent || skipTags.has(parent.tagName) || parent.closest?.(atomicControlSelector) || hidden(parent)) return undefined
      let current = parent
      let boundary = parent
      while (current) {
        const display = getComputedStyle(current).display
        if (display !== 'contents' && (!display.startsWith('inline') || display === 'inline-block')) boundary = current
        if (boundary === current && display !== 'contents' && (!display.startsWith('inline') || display === 'inline-block')) break
        if (current === searchContainer) break
        const root = current.getRootNode?.()
        current = current.parentElement ?? (isShadow(root) ? root.host : null)
      }
      let group = groups.get(boundary)
      if (!group) {
        group = { type: 'text', element: boundary, raw: '' }
        groups.set(boundary, group)
        items.push(group)
      }
      return group
    }
    const accessibleName = element => {
      const root = element.getRootNode?.() ?? document
      const labelledBy = element.getAttribute?.('aria-labelledby')
      const fromIds = labelledBy
        ? labelledBy.split(/\s+/u).map(id => root.getElementById?.(id)?.textContent ?? document.getElementById?.(id)?.textContent ?? '').join(' ')
        : ''
      const labels = element.labels ? Array.from(element.labels).map(label => label.innerText ?? label.textContent ?? '').join(' ') : ''
      const candidates = [
        element.getAttribute?.('aria-label'), fromIds, labels, element.getAttribute?.('alt'),
        element.getAttribute?.('title'), element.innerText, element.textContent,
      ]
      for (const candidate of candidates) {
        const text = normalize(candidate)
        if (text) return text.slice(0, 2_000)
      }
      return ''
    }
    const explicitName = element => {
      const root = element.getRootNode?.() ?? document
      const labelledBy = element.getAttribute?.('aria-labelledby')
      const fromIds = labelledBy
        ? labelledBy.split(/\s+/u).map(id => root.getElementById?.(id)?.textContent ?? document.getElementById?.(id)?.textContent ?? '').join(' ')
        : ''
      const candidates = [
        element.getAttribute?.('aria-label'), fromIds, element.getAttribute?.('title'),
      ]
      for (const candidate of candidates) {
        const text = normalize(candidate)
        if (text) return text.slice(0, 2_000)
      }
      return ''
    }
    const walk = root => {
      if (!root || seenRoots.has(root) || scanTruncated) return
      seenRoots.add(root)
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        scannedNodes += 1
        if (scannedNodes > maxNodes) {
          scanTruncated = true
          return
        }
        const node = walker.currentNode
        if (node.nodeType === Node.TEXT_NODE) {
          const group = groupFor(node)
          if (group) group.raw += String(node.nodeValue ?? '')
          continue
        }
        const element = node
        if (hidden(element)) continue
        if (element.tagName === 'BR') {
          const group = groupFor(element)
          if (group) group.raw += '\n'
        }
        if (element.matches?.(atomicControlSelector)) {
          if (element.tagName === 'LABEL' && element.control) {
            // The associated control exposes this label as its accessible name.
          } else {
            items.push({ type: 'control', element, atomic: true })
          }
        } else if (element !== searchContainer && element.matches?.(nonAtomicInteractiveSelector)) {
          items.push({ type: 'control', element, atomic: false })
        }
        if (element.shadowRoot) walk(element.shadowRoot)
      }
    }
    walk(searchContainer)

    const found = []
    let matchTruncated = false
    const containerRect = searchContainer === doc
      ? { top: 0, bottom: vh }
      : searchContainer.getBoundingClientRect()
    const scrollTopNow = Number(searchContainer?.scrollTop) || 0
    const snippetFor = (text, index) => {
      const before = Math.max(0, index - 80)
      const after = Math.min(text.length, index + foldedQuery.length + 120)
      return `${before > 0 ? '…' : ''}${text.slice(before, after)}${after < text.length ? '…' : ''}`
    }
    const addMatch = (element, source, text, index) => {
      if (found.length >= maxMatches) {
        matchTruncated = true
        return false
      }
      const rect = element.getBoundingClientRect()
      const state = globalThis.__crazyagent
      const existingLabel = state?.idsByElement?.get(element)
      const label = Number.isSafeInteger(existingLabel) && existingLabel > 0 && state.byId.get(existingLabel) === element ? existingLabel : undefined
      const snippet = snippetFor(text, index)
      const tag = element.tagName.toLowerCase()
      const role = roleFor(element)
      const virtualY = Math.round((rect.top - containerRect.top) + scrollTopNow)
      const inContainer = rect.width > 0 && rect.height > 0 && rect.bottom > containerRect.top && rect.top < containerRect.bottom
      const inViewport = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw
      found.push({
        element,
        snippet,
        source,
        tag,
        role,
        label,
        signature: JSON.stringify([source, tag, role, snippet]),
        inViewport,
        inContainer,
        virtualY,
      })
      return true
    }
    const matchText = (element, source, raw, multiple) => {
      const text = normalize(raw)
      if (!text) return true
      const folded = text.toLowerCase()
      let from = 0
      while (from <= folded.length - foldedQuery.length) {
        const index = folded.indexOf(foldedQuery, from)
        if (index < 0) return true
        if (!addMatch(element, source, text, index)) return false
        from = index + foldedQuery.length
        if (!multiple) return true
      }
      return true
    }
    for (const item of items) {
      if (found.length >= maxMatches) {
        matchTruncated = true
        break
      }
      if (item.type === 'text') {
        if (!matchText(item.element, 'text', item.raw, true)) break
        continue
      }
      const element = item.element
      if (!element.isConnected || hidden(element)) continue
      const type = (element.type || '').toLowerCase()
      const sources = item.atomic === false
        ? [
            ['accessible-name', explicitName(element)],
            ['placeholder', normalize(element.getAttribute?.('placeholder'))],
          ]
        : [
            ['accessible-name', accessibleName(element)],
            ...type === 'password' ? [] : [['value', normalize(element.value)]],
            ['placeholder', normalize(element.getAttribute?.('placeholder'))],
          ]
      for (const [source, text] of sources) {
        if (!text.toLowerCase().includes(foldedQuery)) continue
        if (!matchText(element, source, text, false)) break
        break
      }
    }
    return { matches: found, scanTruncated, matchTruncated, scannedNodes }
  }

  const restore = () => {
    try {
      if (container) container.scrollTop = originalTop
    } catch {}
    return Math.abs((Number(container?.scrollTop) || 0) - originalTop) <= 1
  }

  const targets = []
  for (let pos = 0; pos < maxScroll; pos += stepPx) targets.push(pos)
  if (targets.length === 0 || targets[targets.length - 1] !== maxScroll) targets.push(maxScroll)

  const deduped = new Map()
  let totalScannedNodes = 0
  let truncated = false
  let scrollSteps = 0

  for (let stepIdx = 0; stepIdx < targets.length; stepIdx += 1) {
    if (stepIdx >= maxSteps || (performance.now() - started) >= budgetMs) {
      truncated = true
      break
    }
    if (container) container.scrollTop = targets[stepIdx]
    await waitFrame()
    scrollSteps += 1
    const actualTop = Number(container?.scrollTop) || 0
    const step = scanRoot(container)
    totalScannedNodes += step.scannedNodes
    if (step.scanTruncated || step.matchTruncated) truncated = true
    for (const m of step.matches) {
      const key = JSON.stringify([m.source, m.tag, m.role, m.snippet, Math.round(m.virtualY / 8)])
      if (!deduped.has(key)) {
        if (deduped.size >= maxMatches) {
          truncated = true
          break
        }
        deduped.set(key, {
          scrollTop: actualTop,
          snippet: m.snippet,
          source: m.source,
          tag: m.tag,
          role: m.role,
          label: m.label,
          signature: m.signature,
          inViewport: Math.abs(actualTop - originalTop) <= 1 && m.inViewport,
          virtualY: m.virtualY,
          inContainer: m.inContainer,
        })
      } else {
        const prev = deduped.get(key)
        if (!prev.inContainer && m.inContainer) {
          prev.scrollTop = actualTop
          prev.inContainer = true
        }
      }
    }
    if (deduped.size >= maxMatches) break
  }

  const ordered = Array.from(deduped.values())
    .map((item, idx) => ({ ...item, order: idx }))
    .sort((left, right) => (left.virtualY - right.virtualY) || (left.order - right.order))
    .map((item, idx) => ({
      localIndex: idx,
      scrollTop: item.scrollTop,
      snippet: item.snippet,
      source: item.source,
      tag: item.tag,
      role: item.role,
      label: item.label,
      signature: item.signature,
      inViewport: item.inViewport,
      virtualY: item.virtualY,
    }))

  const serialize = m => ({
    localIndex: m.localIndex,
    snippet: m.snippet,
    source: m.source,
    tag: m.tag,
    role: m.role,
    label: m.label,
    signature: m.signature,
    inViewport: m.inViewport,
  })

  if (occurrence === 'last' && truncated) {
    return { ok: false, code: 'FIND_REFINE_QUERY', restored: restore(), hasCanvas, scrollSteps, scannedNodes: totalScannedNodes, message: 'The last occurrence is unknown because scanning or matching was truncated; refine the query' }
  }
  let selectedIndex
  if (occurrence === 'first') selectedIndex = ordered.length > 0 ? 0 : undefined
  else if (occurrence === 'last') selectedIndex = ordered.length > 0 ? ordered.length - 1 : undefined
  else if (occurrence !== undefined) selectedIndex = occurrence <= ordered.length ? occurrence - 1 : undefined

  if (occurrence !== undefined && selectedIndex === undefined) {
    const restored = restore()
    if (truncated) {
      return { ok: false, code: 'FIND_REFINE_QUERY', restored, hasCanvas, scrollSteps, scannedNodes: totalScannedNodes, message: `Occurrence ${String(occurrence)} is outside the bounded result set; refine the query` }
    }
    return { ok: false, code: 'FIND_OCCURRENCE_NOT_FOUND', restored, hasCanvas, scrollSteps, scannedNodes: totalScannedNodes, message: `Occurrence ${String(occurrence)} of ${JSON.stringify(query)} was not found; ${ordered.length} match(es) are available` }
  }
  if (reveal && ordered.length === 0) {
    return { ok: false, code: 'FIND_NOT_FOUND', restored: restore(), hasCanvas, scrollSteps, scannedNodes: totalScannedNodes, message: `No rendered match for ${JSON.stringify(query)} was found; nothing was scrolled` }
  }
  if (reveal && occurrence === undefined && truncated) {
    return { ok: false, code: 'FIND_REFINE_QUERY', restored: restore(), hasCanvas, scrollSteps, scannedNodes: totalScannedNodes, message: 'The search was truncated, so uniqueness is unknown; refine the query or pass an explicit occurrence. Nothing was scrolled.' }
  }
  if (reveal && occurrence === undefined && ordered.length !== 1) {
    const candidates = ordered.slice(0, 5).map((item, index) => `#${index + 1} ${String(item.role || item.tag || 'text').slice(0, 32)} ${JSON.stringify(String(item.snippet ?? '').slice(0, 140))}`).join('; ')
    return {
      ok: false,
      code: 'FIND_AMBIGUOUS',
      restored: restore(),
      hasCanvas,
      scrollSteps,
      scannedNodes: totalScannedNodes,
      message: `Found ${ordered.length} matches for ${JSON.stringify(query)}; nothing was scrolled or changed. The user gave no ordinal: do not pick, reveal, or scroll to an occurrence, and do not claim you revealed the text. Report the ambiguity (${ordered.length} matches) and stop or ask which one. occurrence:"first", "last", or a one-based integer is only for an ordinal the user named. You may refine the query using these candidates without choosing an occurrence. Candidates in ${scrollContainer}: ${candidates}`,
    }
  }
  if (!reveal) {
    return {
      ok: true,
      restored: restore(),
      hasCanvas,
      matches: ordered.map(serialize),
      truncated,
      scannedNodes: totalScannedNodes,
      scrollContainer,
      scrollSteps,
    }
  }

  const pickLiveMatch = (scan, wanted) => {
    const candidates = scan.matches.filter(item => item.signature === wanted.signature)
    let best = null
    let bestDist = Infinity
    for (const cand of candidates) {
      const dist = Math.abs(cand.virtualY - wanted.virtualY)
      if (dist < bestDist) {
        bestDist = dist
        best = cand
      }
    }
    return best
  }
  const isRectVisible = rect => Boolean(rect && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw)
  const target = ordered[occurrence === undefined ? 0 : selectedIndex]
  if (container) container.scrollTop = target.scrollTop
  await waitFrame()
  let post = scanRoot(container)
  const picked = pickLiveMatch(post, target)
  if (!picked || !picked.element?.isConnected || isHidden(picked.element)) {
    return { ok: false, code: 'FIND_STALE', restored: restore(), hasCanvas, scrollSteps, scannedNodes: totalScannedNodes, message: 'The matched content changed before reveal; nothing was scrolled. Search again.' }
  }
  if (container && container !== doc) {
    // Center via container.scrollTop directly instead of element.scrollIntoView
    // so virtualized lists that replace DOM nodes on scroll can be re-scanned cleanly.
    const cRect = container.getBoundingClientRect()
    const eRect = picked.element.getBoundingClientRect()
    const desiredTop = Math.max(0, Math.min(maxScroll, Math.round(
      (Number(container.scrollTop) || 0) + (eRect.top - cRect.top) - (container.clientHeight - eRect.height) / 2,
    )))
    if (Math.abs(desiredTop - (Number(container.scrollTop) || 0)) > 2) {
      container.scrollTop = desiredTop
      await waitFrame()
      await waitFrame()
    }
    const cRectAfter = container.getBoundingClientRect()
    if (cRectAfter.bottom <= 0 || cRectAfter.top >= vh || cRectAfter.top < 0 || cRectAfter.bottom > vh) {
      container.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'instant' })
      await waitFrame()
    }
  } else {
    picked.element.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'instant' })
    await waitFrame()
    await waitFrame()
  }
  // Virtualized lists (e.g. windowed feeds) often unmount/replace row DOM nodes on scroll.
  // Always re-scan when the original element disconnected or fell outside the visible rect.
  let finalMatch = picked.element?.isConnected ? picked : null
  if (!finalMatch || !isRectVisible(finalMatch.element.getBoundingClientRect()) || !finalMatch.inContainer) {
    post = scanRoot(container)
    finalMatch = pickLiveMatch(post, target)
  }
  if (!finalMatch && container) {
    container.scrollTop = target.scrollTop
    await waitFrame()
    await waitFrame()
    post = scanRoot(container)
    finalMatch = pickLiveMatch(post, target)
  }
  const rect = finalMatch?.element?.isConnected ? finalMatch.element.getBoundingClientRect() : null
  const inViewport = Boolean(finalMatch && !isHidden(finalMatch.element) && isRectVisible(rect))
  if (!inViewport) {
    return { ok: false, code: 'FIND_REVEAL_FAILED', restored: restore(), hasCanvas, scrollSteps, scannedNodes: totalScannedNodes, message: 'The matched element could not be brought into its frame viewport; inspect the page visually.' }
  }
  const serialized = ordered.map((m, idx) => idx === target.localIndex ? { ...serialize(m), inViewport: true } : serialize(m))
  return {
    ok: true,
    hasCanvas,
    matches: serialized,
    truncated,
    scannedNodes: totalScannedNodes,
    scrollContainer,
    scrollSteps,
    selectedIndex: target.localIndex,
    inViewport,
    moved: Math.abs((Number(container?.scrollTop) || 0) - originalTop) > 1,
  }
}
