/**
 * Session-scoped delta label formatting for full views.
 *
 * Label IDs in `labelPage()` are persistent per DOM element (`WeakMap`), and
 * `tabLabelsByTab` in the executor is cumulative per `(tabId, url)`. In long
 * turns (such as Google Docs with ~55 permanent chrome controls), ~85% of
 * printed label lines are byte-identical to the previous view.
 *
 * Tracking printed label state in the provider—keyed by `sessionId` and
 * `(tabId, url)`—keeps sessions isolated across `/new` and chat switches,
 * catches in-place text/disabled updates (`~[id]`), preserves toolbar IDs
 * across transient menu/dialog open-close cycles (`restored unchanged`), and
 * refreshes a full anchor every `DEFAULT_ANCHOR_INTERVAL` views so model
 * lookback distance stays bounded.
 */

import {
  formatLabelDescriptor,
  formatOmittedLabelsLine,
  formatViewLabels,
  MAX_LISTED_LABELS,
  selectListedLabels,
} from './view-labels.js'

export const DEFAULT_ANCHOR_INTERVAL = 20
const MAX_SESSIONS = 50
const MAX_PRINTED_PER_PAGE = 600
const CHURN_REPRINT_RATIO = 0.65

/**
 * Compress positive integer IDs into sorted ascending ranges (`1,3-6,9,10`).
 * @param {Iterable<number>} ids
 * @returns {string}
 */
export function formatIdRanges(ids) {
  const sorted = [...new Set(
    [...ids]
      .map(value => Number(value))
      .filter(value => Number.isSafeInteger(value) && value > 0),
  )].sort((a, b) => a - b)
  if (sorted.length === 0) return ''
  const parts = []
  let start = 0
  while (start < sorted.length) {
    let end = start
    while (end + 1 < sorted.length && sorted[end + 1] === sorted[end] + 1) end += 1
    const runLen = end - start + 1
    if (runLen >= 3) parts.push(`${sorted[start]}-${sorted[end]}`)
    else if (runLen === 2) parts.push(`${sorted[start]},${sorted[end]}`)
    else parts.push(String(sorted[start]))
    start = end + 1
  }
  return parts.join(',')
}

/**
 * Expand a compressed ID range string (`1,3-6,9`) back into ascending integers.
 * @param {string} spec
 * @returns {number[]}
 */
export function expandIdRanges(spec) {
  const out = []
  for (const token of String(spec ?? '').split(',')) {
    const trimmed = token.trim()
    if (!trimmed) continue
    const range = /^(\d+)-(\d+)$/u.exec(trimmed)
    if (range) {
      const from = Number(range[1])
      const to = Number(range[2])
      if (Number.isSafeInteger(from) && Number.isSafeInteger(to) && to >= from && to - from <= 1_000) {
        for (let id = from; id <= to; id += 1) out.push(id)
      }
      continue
    }
    if (/^\d+$/u.test(trimmed)) {
      const id = Number(trimmed)
      if (Number.isSafeInteger(id) && id > 0) out.push(id)
    }
  }
  return out
}

/**
 * Normalize a tab URL for view page-identity and static-header tracking.
 * Google Docs updates `#heading=` / `#bookmark=` fragments as the caret moves
 * within the same document tab without navigating or changing chrome; strip
 * only the fragment for `https://docs.google.com/document/...` while keeping
 * `?tab=` intact and leaving all other URLs (including hash-routed SPAs) exact.
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function normalizeViewPageUrl(rawUrl) {
  const text = String(rawUrl ?? '')
  if (!text.includes('#')) return text
  try {
    const parsed = new URL(text)
    if (parsed.protocol === 'https:' && parsed.hostname === 'docs.google.com' && /^\/document(?:\/|$)/u.test(parsed.pathname)) {
      parsed.hash = ''
      return parsed.href
    }
  } catch {}
  return text
}

/**
 * Extract `(tabId, url)` page identity from a `tab <id> "<title>" <url>` line.
 * Ignores `title` so in-place document renames do not force a full reprint.
 * @param {string} line
 * @returns {string | undefined}
 */
export function parseTabHeaderPageKey(line) {
  if (typeof line !== 'string' || !line.startsWith('tab ')) return undefined
  const firstSpace = line.indexOf(' ', 4)
  if (firstSpace <= 4 || line[firstSpace + 1] !== '"') return undefined
  const tabId = line.slice(4, firstSpace)
  const splitAt = line.lastIndexOf('" ')
  if (splitAt <= firstSpace) return undefined
  const url = normalizeViewPageUrl(line.slice(splitAt + 2).trim())
  return `${tabId}\u0000${url}`
}

/**
 * Parse the companion-generated leading `<current_view>` block in a user turn
 * prompt so step 1 knows which labels are already visible in the prompt.
 * Anchored at index 0 so untrusted user text later in the prompt cannot spoof it.
 * @param {string} promptText
 * @returns {{pageKey: string, entries: Array<{id: number, descriptor: string}>} | undefined}
 */
export function parsePromptCurrentView(promptText) {
  if (typeof promptText !== 'string' || !promptText.startsWith('<current_view>\n')) return undefined
  const closeIdx = promptText.indexOf('\n</current_view>')
  if (closeIdx === -1) return undefined
  const lines = promptText.slice('<current_view>\n'.length, closeIdx).split('\n')
  const pageKey = parseTabHeaderPageKey(lines[0] ?? '')
  if (pageKey === undefined) return undefined
  const entries = []
  const labelHeaderIdx = lines.findIndex(line => /^labels \(click by number\): \d+$/u.test(line))
  if (labelHeaderIdx !== -1) {
    for (let i = labelHeaderIdx + 1; i < lines.length; i += 1) {
      const match = /^\[(\d+)\] (.+)$/u.exec(lines[i])
      if (!match) break
      const id = Number(match[1])
      if (Number.isSafeInteger(id) && id > 0) {
        entries.push({ id, descriptor: match[2] })
      }
    }
  }
  return { pageKey, entries }
}

/**
 * Render the standard 3-line full view header (`tab`, `viewport/image`, `scroll`).
 * @param {Record<string, any>} result
 * @returns {string[]}
 */
export function buildFullHeaderLines(result) {
  const tab = result?.tab ?? {}
  const viewport = result?.viewport ?? {}
  const scroll = result?.scroll ?? {}
  const image = result?.image ?? {}
  const regionGrid = result?.capture?.coordGrid
  const viewId = Number.isFinite(Number(result?.viewId)) ? Number(result.viewId) : undefined
  return [
    `tab ${tab.id ?? '?'} "${tab.title ?? ''}" ${tab.url ?? ''}`,
    regionGrid
      ? `viewport ${viewport.width ?? '?'}x${viewport.height ?? '?'} css; ${Number(result?.capture?.regionCount) > 1 ? `${result.capture.regionCount} zoomed region loupes` : `zoomed region loupe (${regionGrid.zoom ?? 1}x)`}`
        + (viewId === undefined ? '' : `; view #${viewId}`)
      : `viewport ${viewport.width ?? '?'}x${viewport.height ?? '?'} css; image ${image.width ?? '?'}x${image.height ?? '?'} px`
        + (Number.isFinite(image.cssPerImagePixel) ? `; css/imagePx ${Number(image.cssPerImagePixel).toFixed(3)}` : '')
        + (viewId === undefined ? '' : `; view #${viewId}`),
    `scroll ${scroll.container ?? 'document'} y=${Math.round(Number(scroll.y) || 0)}/${Math.round(Number(scroll.maxY) || 0)}; at_top=${Boolean(scroll.atTop)} at_bottom=${Boolean(scroll.atBottom)}`,
  ]
}

/**
 * Render the 1-line stateful compact header when static tab/viewport/image
 * geometry matches the previous full header on the same session. Keeps
 * `view #N` first so `view_id` coordinate binding stays unambiguous.
 * @param {Record<string, any>} result
 * @returns {string}
 */
export function buildCompactHeaderLine(result) {
  const scroll = result?.scroll ?? {}
  const viewId = Number.isFinite(Number(result?.viewId)) ? Number(result.viewId) : undefined
  const flags = []
  if (scroll.atTop) flags.push('at_top=true')
  if (scroll.atBottom) flags.push('at_bottom=true')
  const flagSuffix = flags.length > 0 ? `; ${flags.join(' ')}` : ''
  return `view #${viewId} · scroll ${scroll.container ?? 'document'} y=${Math.round(Number(scroll.y) || 0)}/${Math.round(Number(scroll.maxY) || 0)}${flagSuffix}`
}

function buildStaticHeaderKey(result) {
  const tab = result?.tab ?? {}
  const viewport = result?.viewport ?? {}
  const image = result?.image ?? {}
  return JSON.stringify([
    tab.id ?? '?',
    tab.title ?? '',
    normalizeViewPageUrl(tab.url ?? ''),
    viewport.width ?? '?',
    viewport.height ?? '?',
    image.width ?? '?',
    image.height ?? '?',
    Number.isFinite(image.cssPerImagePixel) ? Number(image.cssPerImagePixel).toFixed(3) : '',
  ])
}

export class ViewDeltaTracker {
  #bySession = new Map()
  #anchorInterval
  #maxSessions
  #maxCount

  /**
   * @param {{anchorInterval?: number, maxSessions?: number, maxCount?: number}} [options]
   */
  constructor(options = {}) {
    this.#anchorInterval = Number.isFinite(Number(options.anchorInterval))
      ? Math.max(1, Math.floor(Number(options.anchorInterval)))
      : DEFAULT_ANCHOR_INTERVAL
    this.#maxSessions = Number.isFinite(Number(options.maxSessions))
      ? Math.max(1, Math.floor(Number(options.maxSessions)))
      : MAX_SESSIONS
    this.#maxCount = Number.isFinite(Number(options.maxCount))
      ? Math.max(1, Math.floor(Number(options.maxCount)))
      : MAX_LISTED_LABELS
  }

  /**
   * Clear tracked view state for one session (e.g. after context compaction).
   * @param {unknown} sessionId
   */
  clear(sessionId) {
    if (sessionId === undefined || sessionId === null || sessionId === '') return
    this.#bySession.delete(String(sessionId))
  }

  /**
   * Seed the session's anchor from a turn-start `<current_view>` prompt block.
   * Deduplicates by optional `messageId` so claiming + committing the same user
   * message does not reset intermediate state if invoked out of order.
   * @param {unknown} sessionId
   * @param {string} promptText
   * @param {string} [messageId]
   * @returns {boolean}
   */
  seedFromPrompt(sessionId, promptText, messageId = undefined) {
    if (sessionId === undefined || sessionId === null || sessionId === '') return false
    const key = String(sessionId)
    const existing = this.#bySession.get(key)
    if (messageId !== undefined && existing?.lastSeedMessageId === messageId) return false
    const parsed = parsePromptCurrentView(promptText)
    if (parsed === undefined) return false
    const printedById = new Map()
    const prevListedIds = new Set()
    for (const entry of parsed.entries) {
      printedById.set(entry.id, entry.descriptor)
      prevListedIds.add(entry.id)
    }
    this.#setSessionState(key, {
      pageKey: parsed.pageKey,
      printedById,
      prevListedIds,
      viewsSinceAnchor: 1,
      hasAnchor: parsed.entries.length > 0,
      basisLabel: 'initial view',
      lastSeedMessageId: messageId,
      lastHeaderKey: undefined,
      headerViewsSinceFull: 0,
    })
    return true
  }

  /**
   * Format both header lines and label lines for a full view, collapsing
   * repeated static `tab`/`viewport`/`image` headers into a 1-line
   * `view #N · scroll ...` status while refreshing full headers on static
   * changes, special captures, refusals, or periodic anchors.
   * @param {unknown} sessionId
   * @param {Record<string, any>} result
   * @param {{forceAnchor?: boolean}} [options]
   * @returns {{headerLines: string[], labelLines: string[]}}
   */
  formatViewParts(sessionId, result, options = {}) {
    if (sessionId === undefined || sessionId === null || sessionId === '') {
      return {
        headerLines: buildFullHeaderLines(result),
        labelLines: this.formatLabels(undefined, result, options),
      }
    }
    const key = String(sessionId)
    const previous = this.#bySession.get(key)
    const prevHeaderKey = previous?.lastHeaderKey
    const prevHeaderViews = previous?.headerViewsSinceFull ?? 0
    const { lines: labelLines, emittedAnchor } = this.#formatLabelsInternal(key, result, options)
    const state = this.#bySession.get(key)
    const viewId = Number.isFinite(Number(result?.viewId)) ? Number(result.viewId) : undefined
    const forceFullHeader = options.forceAnchor === true
      || Boolean(result?.refused)
      || Boolean(result?.capture?.coordGrid)
      || typeof result?.capture?.scope === 'string'
      || viewId === undefined
    const specialCapture = Boolean(result?.capture?.coordGrid) || typeof result?.capture?.scope === 'string'
    if (specialCapture) {
      if (state !== undefined) {
        state.lastHeaderKey = undefined
        state.headerViewsSinceFull = 0
      }
      return { headerLines: buildFullHeaderLines(result), labelLines }
    }
    const headerKey = buildStaticHeaderKey(result)
    const canCompactHeader = !forceFullHeader
      && !emittedAnchor
      && prevHeaderKey === headerKey
      && prevHeaderViews > 0
      && prevHeaderViews < this.#anchorInterval
    if (!canCompactHeader) {
      if (state !== undefined) {
        state.lastHeaderKey = headerKey
        state.headerViewsSinceFull = 1
      }
      return { headerLines: buildFullHeaderLines(result), labelLines }
    }
    if (state !== undefined) {
      state.lastHeaderKey = headerKey
      state.headerViewsSinceFull = prevHeaderViews + 1
    }
    return { headerLines: [buildCompactHeaderLine(result)], labelLines }
  }

  /**
   * Format model-facing label lines for a full view, emitting either a full
   * anchor list or a compact delta against previously printed labels on the
   * same `(tabId, url)`.
   * @param {unknown} sessionId
   * @param {Record<string, any>} result
   * @param {{forceAnchor?: boolean}} [options]
   * @returns {string[]}
   */
  formatLabels(sessionId, result, options = {}) {
    const labels = Array.isArray(result?.labels) ? result.labels : []
    const unlabelledCapture = result?.capture?.unlabelled === true
      || result?.capture?.scope === 'region'
      || result?.capture?.scope === 'full_page'
    if (unlabelledCapture) return []

    if (sessionId === undefined || sessionId === null || sessionId === '') {
      return formatViewLabels(labels, this.#maxCount)
    }

    return this.#formatLabelsInternal(String(sessionId), result, options).lines
  }

  /**
   * @param {string} key
   * @param {Record<string, any>} result
   * @param {{forceAnchor?: boolean}} [options]
   * @returns {{lines: string[], emittedAnchor: boolean}}
   */
  #formatLabelsInternal(key, result, options = {}) {
    const labels = Array.isArray(result?.labels) ? result.labels : []
    const unlabelledCapture = result?.capture?.unlabelled === true
      || result?.capture?.scope === 'region'
      || result?.capture?.scope === 'full_page'
    if (unlabelledCapture) return { lines: [], emittedAnchor: false }

    const tab = result?.tab ?? {}
    const pageKey = `${tab.id ?? '?'}\u0000${normalizeViewPageUrl(tab.url ?? '')}`
    const viewId = Number.isFinite(Number(result?.viewId)) ? Number(result.viewId) : undefined
    const viewTag = viewId !== undefined ? `view #${viewId}` : undefined
    const existing = this.#bySession.get(key)

    if (labels.length === 0) {
      this.#setSessionState(key, {
        pageKey,
        printedById: new Map(),
        prevListedIds: new Set(),
        viewsSinceAnchor: 0,
        hasAnchor: false,
        basisLabel: viewTag ?? 'previous view',
        lastSeedMessageId: existing?.lastSeedMessageId,
        lastHeaderKey: existing?.lastHeaderKey,
        headerViewsSinceFull: existing?.headerViewsSinceFull ?? 0,
      })
      return { lines: [], emittedAnchor: false }
    }

    const selection = selectListedLabels(labels, this.#maxCount)
    const entries = selection.listed.map(label => ({
      id: Number(label?.id),
      descriptor: formatLabelDescriptor(label),
    })).filter(entry => Number.isSafeInteger(entry.id) && entry.id > 0)
    const curListedMap = new Map(entries.map(entry => [entry.id, entry.descriptor]))
    const curListedIds = new Set(curListedMap.keys())
    const allLiveIds = new Set(
      labels
        .map(label => Number(label?.id))
        .filter(id => Number.isSafeInteger(id) && id > 0),
    )

    const forceAnchor = options.forceAnchor === true || Boolean(result?.refused)
    const canDelta = !forceAnchor
      && existing !== undefined
      && existing.pageKey === pageKey
      && existing.hasAnchor === true
      && existing.viewsSinceAnchor < this.#anchorInterval

    if (!canDelta) {
      this.#setSessionState(key, {
        pageKey,
        printedById: curListedMap,
        prevListedIds: curListedIds,
        viewsSinceAnchor: 1,
        hasAnchor: true,
        basisLabel: viewTag ?? 'previous view',
        lastSeedMessageId: existing?.lastSeedMessageId,
        lastHeaderKey: existing?.lastHeaderKey,
        headerViewsSinceFull: existing?.headerViewsSinceFull ?? 0,
      })
      return { lines: formatViewLabels(labels, this.#maxCount), emittedAnchor: true }
    }

    const added = []
    const changed = []
    const restored = []
    for (const entry of entries) {
      if (!existing.printedById.has(entry.id)) {
        added.push(entry)
      } else if (existing.printedById.get(entry.id) !== entry.descriptor) {
        changed.push(entry)
      } else if (!existing.prevListedIds.has(entry.id)) {
        restored.push(entry.id)
      }
    }
    const removed = []
    const shiftedOut = []
    for (const prevId of existing.prevListedIds) {
      if (curListedIds.has(prevId)) continue
      if (allLiveIds.has(prevId)) shiftedOut.push(prevId)
      else removed.push(prevId)
    }

    if (entries.length >= 15 && (added.length + changed.length) > Math.max(20, Math.floor(entries.length * CHURN_REPRINT_RATIO))) {
      this.#setSessionState(key, {
        pageKey,
        printedById: curListedMap,
        prevListedIds: curListedIds,
        viewsSinceAnchor: 1,
        hasAnchor: true,
        basisLabel: viewTag ?? 'previous view',
        lastSeedMessageId: existing.lastSeedMessageId,
        lastHeaderKey: existing.lastHeaderKey,
        headerViewsSinceFull: existing.headerViewsSinceFull ?? 0,
      })
      return { lines: formatViewLabels(labels, this.#maxCount), emittedAnchor: true }
    }

    existing.viewsSinceAnchor += 1
    existing.prevListedIds = curListedIds
    for (const entry of [...added, ...changed]) {
      existing.printedById.delete(entry.id)
      existing.printedById.set(entry.id, entry.descriptor)
    }
    while (existing.printedById.size > MAX_PRINTED_PER_PAGE) {
      const oldestId = existing.printedById.keys().next().value
      if (oldestId === undefined) break
      existing.printedById.delete(oldestId)
    }
    const basis = existing.basisLabel
    if (viewTag !== undefined) existing.basisLabel = viewTag
    this.#setSessionState(key, existing)

    if (added.length === 0 && changed.length === 0 && restored.length === 0 && removed.length === 0 && shiftedOut.length === 0) {
      const omittedPart = selection.omitted > 0 ? `; ${selection.omitted} more not listed` : ''
      return { lines: [`labels: all ${entries.length} listed unchanged${omittedPart} (same as ${basis})`], emittedAnchor: false }
    }

    const lines = [
      `labels delta (${labels.length} total${selection.omitted > 0 ? `, ${entries.length} listed` : ''}): +${added.length} new, ~${changed.length} updated, -${removed.length} gone`,
    ]
    for (const entry of added) lines.push(`+[${entry.id}] ${entry.descriptor}`)
    for (const entry of changed) lines.push(`~[${entry.id}] ${entry.descriptor}`)
    if (restored.length > 0) lines.push(`restored unchanged: [${formatIdRanges(restored)}]`)
    if (removed.length > 0) lines.push(`removed: [${formatIdRanges(removed)}]`)
    if (shiftedOut.length > 0 && added.length === 0) lines.push(`unlisted: [${formatIdRanges(shiftedOut)}]`)
    const omittedLine = formatOmittedLabelsLine(selection)
    if (omittedLine !== undefined) lines.push(omittedLine)
    return { lines, emittedAnchor: false }
  }

  #setSessionState(key, state) {
    this.#bySession.delete(key)
    this.#bySession.set(key, state)
    while (this.#bySession.size > this.#maxSessions) {
      const oldest = this.#bySession.keys().next().value
      if (oldest === undefined) break
      this.#bySession.delete(oldest)
    }
  }
}
