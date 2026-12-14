/**
 * Durable image-history budgeting.
 *
 * DSH freezes model requests, so request-level rewriting is impossible. The
 * supported seam is the durable `image/offload` projection: it marks selected
 * input-image occurrences as omitted, and every later request sends placeholder
 * text instead of bytes. The session log and attachments stay intact.
 */

import { canvasEditorForUrl } from '../../../extension/sidepanel/canvas-editors.js'

const MAX_KEEP = 64

/**
 * @typedef {{seq: number, liveIndexes: number[]}} ImageEntry
 *   `liveIndexes` are absolute zero-based image positions in one message that
 *   are not yet offloaded, in ascending order.
 */

/**
 * Clamp a keep budget to the supported range.
 * @param {unknown} keep
 * @returns {number}
 */
function normalizeKeep(keep) {
  return Math.max(0, Math.min(MAX_KEEP, Math.floor(Number(keep) || 0)))
}

/**
 * Choose the oldest live images to omit, keeping the newest `keep`.
 * @param {ImageEntry[]} entries message-order entries (oldest first)
 * @param {number} keep newest live images to retain
 * @returns {{targets: Array<{seq: number, imageIndexes: number[]}>, offloaded: number, live: number}}
 */
export function planImageOffload(entries, keep) {
  const list = Array.isArray(entries) ? entries.filter(entry => entry && Number.isSafeInteger(entry.seq) && Array.isArray(entry.liveIndexes) && entry.liveIndexes.length > 0) : []
  const live = list.reduce((total, entry) => total + entry.liveIndexes.length, 0)
  const limit = normalizeKeep(keep)
  let need = Math.max(0, live - limit)
  if (need === 0) return { targets: [], offloaded: 0, live }
  const targets = []
  for (const entry of list) {
    if (need === 0) break
    const take = Math.min(need, entry.liveIndexes.length)
    targets.push({ seq: entry.seq, imageIndexes: entry.liveIndexes.slice(0, take) })
    need -= take
  }
  return { targets, offloaded: live - limit, live }
}

/**
 * Mid-turn pruning with hysteresis. Re-planning on every tool result would
 * invalidate the provider prompt cache on every screenshot; instead only act
 * once the live history has grown more than `threshold` images past `keep`,
 * then offload all the way back down to `keep`. That makes at most one
 * offload batch per `threshold + 1` new images.
 * @param {ImageEntry[]} entries message-order entries (oldest first)
 * @param {number} keep newest live images to retain
 * @param {number} [threshold] extra live images tolerated above `keep`; default 8
 * @returns {{triggered: boolean, targets: Array<{seq: number, imageIndexes: number[]}>, offloaded: number, live: number, after: number}}
 */
export function planMidTurnOffload(entries, keep, threshold = 8) {
  const gap = Number.isFinite(Number(threshold)) ? Math.max(0, Math.floor(Number(threshold))) : 8
  const plan = planImageOffload(entries, keep)
  if (plan.live <= normalizeKeep(keep) + gap) {
    return { triggered: false, targets: [], offloaded: 0, live: plan.live, after: plan.live }
  }
  return {
    triggered: true,
    targets: plan.targets,
    offloaded: plan.offloaded,
    live: plan.live,
    after: plan.live - plan.offloaded,
  }
}

function imagePageKey(tab) {
  if (!Number.isSafeInteger(tab?.id) || typeof tab?.url !== 'string' || tab.url.length === 0) return undefined
  try {
    const url = new URL(tab.url)
    return `${tab.id}:${url.origin}${url.pathname}`
  } catch {
    return undefined
  }
}

function transitionSessionId(value) {
  return value === undefined || value === null ? undefined : String(value)
}

/**
 * Track minimal page metadata for provider-produced images. Screenshot bytes
 * stay in DSH; unknown contexts are never eligible for transition offloading.
 */
export function createImageTransitionTracker() {
  const sessions = new Map()

  const stateFor = (sessionId, create = false) => {
    const key = transitionSessionId(sessionId)
    if (key === undefined) return undefined
    let state = sessions.get(key)
    if (!state && create) {
      state = { byCall: new Map(), bySeq: new Map(), current: undefined, pendingPageKey: undefined }
      sessions.set(key, state)
      if (sessions.size > 50) sessions.delete(sessions.keys().next().value)
    }
    return state
  }

  return {
    record(sessionId, callId, toolName, visual) {
      const state = stateFor(sessionId, true)
      if (!state || typeof callId !== 'string' || callId.length === 0) return
      const result = visual?.result
      const pageKey = imagePageKey(result?.tab)
      if (pageKey === undefined) return
      const navigated = result?.navigated
      const navigation = toolName === 'browser_navigate'
        ? navigated && typeof navigated === 'object' && navigated.timedOut !== true
        : navigated === true && result?.navigationPending !== true
      state.byCall.set(callId, {
        toolName,
        pageKey,
        fromPageKey: navigation && typeof navigated?.fromUrl === 'string'
          ? imagePageKey({ id: result.tab.id, url: navigated.fromUrl })
          : undefined,
        navigation: navigation === true,
        canvas: canvasEditorForUrl(result.tab.url) !== undefined,
        preserve: visual?.preserve === true,
        reliableText: visual?.reliableText === true,
      })
      if (state.byCall.size > 200) state.byCall.delete(state.byCall.keys().next().value)
    },

    observe(session, event) {
      const state = stateFor(session?.id)
      const seq = event?.seq
      const callId = event?.data?.message?.toolCallId
      if (!state || !Number.isSafeInteger(seq) || typeof callId !== 'string') return undefined
      const current = state.byCall.get(callId)
      if (!current) return undefined
      state.byCall.delete(callId)
      const context = { pageKey: current.pageKey, canvas: current.canvas, preserve: current.preserve }
      state.bySeq.set(seq, context)
      if (state.bySeq.size > 1000) state.bySeq.delete(state.bySeq.keys().next().value)

      const previousPageKey = state.current?.pageKey ?? current.fromPageKey
      const pageChanged = previousPageKey !== undefined && previousPageKey !== current.pageKey
      const continuedPageChange = state.pendingPageKey === current.pageKey
      let reason
      if (pageChanged && current.navigation && !current.canvas) reason = 'navigation'
      else if (pageChanged && current.toolName === 'browser_switch_tab' && !current.canvas) reason = 'tab'
      else if ((pageChanged || continuedPageChange) && current.reliableText && (!current.canvas || current.toolName === 'browser_docs_read' || current.toolName === 'browser_sheets_read')) reason = 'text'
      if (reason !== undefined) state.pendingPageKey = undefined
      else if (pageChanged) state.pendingPageKey = current.pageKey
      state.current = current
      if (reason === undefined) return undefined
      return { sessionId: String(session.id), seq, pageKey: current.pageKey, canvas: current.canvas, reason }
    },

    contextFor(sessionId, seq) {
      return stateFor(sessionId)?.bySeq.get(seq)
    },

    clear(sessionId) {
      const key = transitionSessionId(sessionId)
      if (key !== undefined) sessions.delete(key)
    },
  }
}

/**
 * Offload only known, older, non-canvas tool images from other pages. Current
 * page images, user attachments, unknown contexts, canvas workflows, and fresh
 * coordinate-refusal views stay live.
 */
export function planImageTransitionOffload(entries, transition) {
  const list = Array.isArray(entries) ? entries.filter(entry => entry && Number.isSafeInteger(entry.seq) && Array.isArray(entry.liveIndexes) && entry.liveIndexes.length > 0) : []
  const live = list.reduce((total, entry) => total + entry.liveIndexes.length, 0)
  const idle = { triggered: false, targets: [], offloaded: 0, live, after: live }
  if (!transition || !Number.isSafeInteger(transition.seq) || typeof transition.pageKey !== 'string'
    || !['navigation', 'tab', 'text'].includes(transition.reason)) return idle
  const targets = []
  let offloaded = 0
  for (const entry of list) {
    const context = entry.context
    if (entry.seq >= transition.seq || context?.pageKey === undefined || context.pageKey === transition.pageKey
      || context.canvas !== false || context.preserve === true) continue
    targets.push({ seq: entry.seq, imageIndexes: [...entry.liveIndexes] })
    offloaded += entry.liveIndexes.length
  }
  return targets.length === 0 ? idle : {
    triggered: true,
    targets,
    offloaded,
    live,
    after: live - offloaded,
  }
}
