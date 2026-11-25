/**
 * Pure normalization and rendering for watcher status and watch notices.
 *
 * Dependency-free like plan-panel.js: no chrome/DOM globals beyond the owner
 * document passed in. Pinned `#watch-card` holds the compact live control bar,
 * countdowns, and hover/pin detail tray; transcript `.watch-row` entries stay
 * quiet 1-line timestamped rows with expandable details.
 */

export const WATCH_KIND_LABELS = Object.freeze({
  SILENT_STALL: 'Gone quiet',
  TOOL_HANG: 'Call not returning',
  EXECUTOR_DOWN: 'Executor disconnected',
  'ended-incomplete': 'Ended incomplete',
  // M4 judge verdicts (source 'watcher'/'both'); rendered with the same actions.
  stuck: 'May be stuck',
  blocked: 'Blocked',
  recovered: 'Recovered',
  info: 'Watch',
})

const OPEN_STATES = new Set(['open'])
const ACTIONABLE_KINDS = new Set(['SILENT_STALL', 'TOOL_HANG', 'EXECUTOR_DOWN', 'ended-incomplete', 'stuck', 'blocked'])
const WATCH_PHASES = new Set(['waiting', 'cooldown', 'alert', 'manual'])

/**
 * Normalize a companion chat.watch frame, or null when malformed.
 * @param {unknown} frame
 * @returns {null | {id: string, turnId: string | null, kind: string, state: string, blocker: string | null, reason: string, signals: Array<{kind: string, level: string, detail: string}>, source: string, steer: null | {id: string | null, text: string}, at: string | null}}
 */
export function watchNotice(frame) {
  if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) return null
  if (frame.type !== 'chat.watch') return null
  if (typeof frame.id !== 'string' || frame.id.length === 0) return null
  const kind = typeof frame.kind === 'string' ? frame.kind : 'info'
  const state = typeof frame.state === 'string' ? frame.state : 'open'
  const signals = normalizeSignals(frame.signals, 12)
  const steer = frame.steer !== null && typeof frame.steer === 'object' && !Array.isArray(frame.steer)
    && typeof frame.steer.text === 'string' && frame.steer.text.trim().length > 0
    ? {
        id: typeof frame.steer.id === 'string' ? frame.steer.id : null,
        text: frame.steer.text.trim().slice(0, 300),
      }
    : null
  return {
    id: frame.id,
    turnId: typeof frame.turnId === 'string' ? frame.turnId : null,
    kind,
    state,
    blocker: typeof frame.blocker === 'string' ? frame.blocker : null,
    reason: typeof frame.reason === 'string' ? frame.reason.slice(0, 500) : '',
    signals,
    source: frame.source === 'watcher' || frame.source === 'both' ? frame.source : 'heuristic',
    steer,
    at: typeof frame.at === 'string' ? frame.at : null,
  }
}

function normalizeSignals(rawSignals, max = 6) {
  if (!Array.isArray(rawSignals)) return []
  return rawSignals
    .filter(signal => signal && typeof signal === 'object' && typeof signal.kind === 'string')
    .slice(0, max)
    .map(signal => ({
      kind: signal.kind,
      level: typeof signal.level === 'string' ? signal.level : '',
      detail: typeof signal.detail === 'string' ? signal.detail.slice(0, 200) : '',
    }))
}

/**
 * Normalize a `watch.status` frame or raw `chat.hello.watchStatus` payload.
 * Returns null when absent or malformed.
 * @param {unknown} frameOrRaw
 */
export function watchStatus(frameOrRaw) {
  if (frameOrRaw === null || typeof frameOrRaw !== 'object' || Array.isArray(frameOrRaw)) return null
  const raw = frameOrRaw.type === 'watch.status' ? frameOrRaw.status : frameOrRaw
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (typeof raw.phase !== 'string' || !WATCH_PHASES.has(raw.phase)) return null
  return {
    turnId: typeof raw.turnId === 'string' ? raw.turnId : null,
    phase: raw.phase,
    marathon: raw.marathon === true,
    autoSteer: raw.autoSteer !== false,
    steersThisTurn: Number.isSafeInteger(raw.steersThisTurn) && raw.steersThisTurn >= 0 ? raw.steersThisTurn : 0,
    maxSteersPerTurn: Number.isSafeInteger(raw.maxSteersPerTurn) && raw.maxSteersPerTurn >= 0 ? raw.maxSteersPerTurn : 0,
    lastSteerAt: typeof raw.lastSteerAt === 'string' ? raw.lastSteerAt : null,
    nextSteerAt: typeof raw.nextSteerAt === 'string' ? raw.nextSteerAt : null,
    waitSinceAt: typeof raw.waitSinceAt === 'string' ? raw.waitSinceAt : null,
    waitTotalMs: typeof raw.waitTotalMs === 'number' && Number.isFinite(raw.waitTotalMs) && raw.waitTotalMs > 0 ? raw.waitTotalMs : null,
    signals: normalizeSignals(raw.signals, 6),
  }
}

/** True when the notice should show the action buttons (an open, actionable alert). */
export function watchIsActionable(notice) {
  return notice !== null && OPEN_STATES.has(notice.state) && ACTIONABLE_KINDS.has(notice.kind)
}

/**
 * Normalize an open watch summary from chat.hello.watch.open into a watchNotice,
 * or null when absent/malformed.
 * @param {unknown} open
 * @returns {ReturnType<typeof watchNotice>}
 */
export function watchNoticeFromOpen(open) {
  if (open === null || typeof open !== 'object' || Array.isArray(open)) return null
  if (typeof open.id !== 'string' || open.id.length === 0) return null
  const notice = watchNotice({
    type: 'chat.watch',
    id: open.id,
    turnId: typeof open.turnId === 'string' ? open.turnId : null,
    kind: typeof open.kind === 'string' ? open.kind : 'stuck',
    state: 'open',
    blocker: typeof open.blocker === 'string' ? open.blocker : (typeof open.kind === 'string' ? open.kind : null),
    reason: typeof open.reason === 'string' ? open.reason : '',
    signals: Array.isArray(open.signals) ? open.signals : [],
    source: typeof open.source === 'string' ? open.source : 'heuristic',
    steer: open.steer ?? null,
    at: typeof open.at === 'string' ? open.at : null,
  })
  return watchIsActionable(notice) ? notice : null
}

/** Compact local HH:MM clock label for a timestamp, or '' when invalid. */
export function formatWatchClock(iso) {
  if (typeof iso !== 'string' || iso.length === 0) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const date = new Date(ms)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** Compact countdown label for remaining milliseconds. */
export function formatWatchCountdown(remainingMs) {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return 'checking…'
  const seconds = Math.ceil(remainingMs / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rem = seconds % 60
  return rem > 0 ? `${minutes}m ${rem}s` : `${minutes}m`
}

/** Compact relative age label for a timestamp. */
export function formatWatchAge(iso, nowMs = Date.now()) {
  if (typeof iso !== 'string' || iso.length === 0) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const seconds = Math.max(0, Math.floor((nowMs - ms) / 1000))
  if (seconds < 15) return 'just now'
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  return `${Math.floor(minutes / 60)}h ago`
}

/** Format the live compact timing summary shown on `#watch-card`. */
export function formatWatchTiming(notice, status, nowMs = Date.now()) {
  if (!notice && status?.phase === 'waiting') {
    const remMs = status.nextSteerAt ? Date.parse(status.nextSteerAt) - nowMs : NaN
    if (!Number.isFinite(remMs)) return 'Waiting to nudge'
    return remMs <= 0 ? 'Waiting · checking…' : `Waiting ${formatWatchCountdown(remMs)} to nudge`
  }
  if (!notice) return ''

  const clock = formatWatchClock(notice.at)
  const prefix = clock ? `${clock} · ` : ''

  if (status?.phase === 'waiting' && status.nextSteerAt) {
    const remMs = Date.parse(status.nextSteerAt) - nowMs
    if (Number.isFinite(remMs)) {
      return remMs <= 0
        ? `${prefix}Waiting · checking…`
        : `${prefix}Waiting ${formatWatchCountdown(remMs)}`
    }
  }

  if (status?.phase === 'cooldown' && status.nextSteerAt) {
    const remMs = Date.parse(status.nextSteerAt) - nowMs
    if (Number.isFinite(remMs)) {
      return remMs <= 0
        ? `${prefix}checking…`
        : `${prefix}next ${formatWatchCountdown(remMs)}`
    }
  }

  if (status?.phase === 'manual') {
    return `${prefix}needs you`
  }

  if (notice.steer) {
    const count = Math.max(1, status?.steersThisTurn ?? 1)
    const nudgedLabel = count > 1 ? `Nudged ×${count}` : 'Nudged'
    return `${prefix}${nudgedLabel}`
  }

  const age = formatWatchAge(notice.at, nowMs)
  return [clock, age].filter(Boolean).join(' · ')
}

function element(document, tagName, className, text) {
  const node = document.createElement(tagName)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function findChildByClass(root, className) {
  if (!root || !Array.isArray(root.children) && !(root.children?.length >= 0)) return null
  for (const child of root.children) {
    if (child.classList?.contains(className)) return child
    const nested = findChildByClass(child, className)
    if (nested) return nested
  }
  return null
}

function watchBadgeText(notice) {
  if (notice.kind === 'info' && notice.state === 'dismissed') return 'Dismissed'
  if (notice.kind === 'info' && notice.state === 'closed') return 'Closed'
  return WATCH_KIND_LABELS[notice.kind] ?? 'Watch'
}

function appendWatchActions(document, root, handlers) {
  const actions = element(document, 'div', 'watch-row-actions')
  const stop = element(document, 'button', 'watch-row-stop', 'Stop')
  stop.type = 'button'
  stop.title = 'Stop the current turn'
  stop.addEventListener('click', event => {
    event?.stopPropagation?.()
    handlers.onStop?.()
  })
  const steer = element(document, 'button', 'watch-row-steer', 'Steer')
  steer.type = 'button'
  steer.title = 'Send a steering message to the running turn'
  steer.addEventListener('click', event => {
    event?.stopPropagation?.()
    handlers.onSteer?.()
  })
  const dismiss = element(document, 'button', 'watch-row-dismiss', 'Fine')
  dismiss.type = 'button'
  dismiss.title = "It's fine — dismiss this alert and snooze its kind for 15 minutes"
  dismiss.setAttribute('aria-label', "It's fine")
  dismiss.addEventListener('click', event => {
    event?.stopPropagation?.()
    handlers.onDismiss?.()
  })
  actions.append(stop, steer, dismiss)
  root.appendChild(actions)
}

/**
 * Update only the timing text inside `#watch-card` in place without rebuilding DOM.
 * @param {HTMLElement | null} root
 * @param {ReturnType<typeof watchNotice>} notice
 * @param {ReturnType<typeof watchStatus>} status
 * @param {number} [nowMs]
 */
export function updateWatchCardTiming(root, notice, status, nowMs = Date.now()) {
  if (!root) return false
  const timingEl = findChildByClass(root, 'watch-card-timing')
  if (!timingEl) return false
  const nextText = formatWatchTiming(notice, status, nowMs)
  if (timingEl.textContent !== nextText) timingEl.textContent = nextText
  return true
}

/**
 * Render a quiet 1-line transcript watch row into `root`. Full steer prompt,
 * reason, and signals stay tucked inside a hover/click expandable tray.
 * @param {HTMLElement} root
 * @param {ReturnType<typeof watchNotice>} notice
 * @param {{steerCount?: number}} [options]
 */
export function renderWatchRow(root, notice, options = {}) {
  root.classList.add('watch-row')
  root.dataset.watchId = notice.id
  root.dataset.watchKind = notice.kind
  root.dataset.watchState = notice.state
  root.setAttribute('role', 'status')
  root.replaceChildren()
  const actionable = watchIsActionable(notice)
  root.classList.toggle('collapsed', !actionable)
  root.classList.toggle('alert', actionable)

  const document = root.ownerDocument
  const badgeText = watchBadgeText(notice)
  const reasonText = notice.reason || badgeText
  const hasDetails = Boolean(notice.steer) || notice.signals.length > 0 || reasonText.length > 60
  root.classList.toggle('has-details', hasDetails)

  const head = element(document, 'div', 'watch-row-head')
  const dot = element(document, 'span', 'watch-row-dot')
  dot.setAttribute('aria-hidden', 'true')
  const badge = element(document, 'span', 'watch-row-badge', badgeText)
  head.append(dot, badge)

  if (notice.steer) {
    const steerCount = Number.isSafeInteger(options?.steerCount) && options.steerCount > 1 ? options.steerCount : 1
    const nudged = element(document, 'span', 'watch-row-nudged', steerCount > 1 ? `Nudged ×${steerCount}` : 'Nudged')
    head.appendChild(nudged)
  }

  const reason = element(document, 'span', 'watch-row-reason', reasonText)
  reason.title = reasonText
  head.appendChild(reason)

  const clock = formatWatchClock(notice.at)
  if (clock) {
    const time = element(document, 'span', 'watch-row-time', clock)
    if (notice.at) time.title = notice.at
    head.appendChild(time)
  }

  if (hasDetails) {
    head.title = 'Hover or click for details'
    head.addEventListener('click', () => {
      root.classList.toggle('pinned')
    })
  }
  root.appendChild(head)

  if (!hasDetails) return

  const wrap = element(document, 'div', 'watch-row-details-wrap')
  const details = element(document, 'div', 'watch-row-details')
  if (notice.reason) {
    details.appendChild(element(document, 'p', 'watch-row-full-reason', notice.reason))
  }
  if (notice.steer) {
    details.appendChild(element(document, 'p', 'watch-steer-note', `Nudge sent: ${notice.steer.text}`))
  }
  if (notice.signals.length > 0) {
    const signals = element(document, 'ul', 'watch-row-signals')
    for (const signal of notice.signals.slice(0, 6)) {
      signals.appendChild(element(document, 'li', 'watch-row-signal', `${signal.kind}${signal.detail ? ` — ${signal.detail}` : ''}`))
    }
    details.appendChild(signals)
  }
  wrap.appendChild(details)
  root.appendChild(wrap)
}

/**
 * Render or hide the slim pinned sidebar watch bar above the composer.
 * Shows during open alerts AND during pre-alert 60s Marathon waiting; hover or
 * click reveals the full steer prompt, signals, and chronological turn history.
 * @param {HTMLElement | null} root
 * @param {ReturnType<typeof watchNotice>} notice
 * @param {{onStop?: () => void, onSteer?: () => void, onDismiss?: () => void, onTogglePin?: () => void}} [handlers]
 * @param {{status?: ReturnType<typeof watchStatus>, history?: Array<Record<string, any>>, pinned?: boolean, nowMs?: number}} [options]
 */
export function renderWatchCard(root, notice, handlers = {}, options = {}) {
  if (!root) return
  root.replaceChildren()
  const actionable = watchIsActionable(notice)
  const status = options.status ?? null
  const waitingOnly = !actionable && status?.phase === 'waiting'
  const visible = actionable || waitingOnly
  root.classList.toggle('hidden', !visible)
  if (!visible) {
    delete root.dataset.watchId
    delete root.dataset.watchKind
    delete root.dataset.watchPhase
    root.classList.toggle('waiting', false)
    root.classList.toggle('pinned', false)
    return
  }

  const phase = status?.phase ?? (actionable ? 'alert' : 'waiting')
  if (notice) root.dataset.watchId = notice.id
  else delete root.dataset.watchId
  root.dataset.watchKind = notice ? notice.kind : 'waiting'
  root.dataset.watchPhase = phase
  root.classList.toggle('waiting', phase === 'waiting')
  root.classList.toggle('pinned', options.pinned === true)

  const document = root.ownerDocument
  const bar = element(document, 'div', 'watch-card-bar')
  const summary = element(document, 'div', 'watch-card-summary')
  summary.title = 'Hover or click to inspect watcher details'
  summary.addEventListener('click', () => {
    if (typeof handlers.onTogglePin === 'function') handlers.onTogglePin()
    else root.classList.toggle('pinned')
  })

  if (phase === 'waiting') {
    const spinner = element(document, 'span', 'watch-card-spinner')
    spinner.setAttribute('aria-hidden', 'true')
    summary.appendChild(spinner)
  } else {
    const dot = element(document, 'span', 'watch-card-dot')
    dot.setAttribute('aria-hidden', 'true')
    summary.appendChild(dot)
  }

  const badgeText = notice ? (WATCH_KIND_LABELS[notice.kind] ?? 'Watch') : 'Observing'
  summary.appendChild(element(document, 'span', 'watch-row-badge', badgeText))

  const history = Array.isArray(options.history) ? options.history : []
  const actionableHistoryCount = history.filter(item => item && item.state === 'open' && ACTIONABLE_KINDS.has(item.kind)).length
  const updateCount = Math.max(status?.steersThisTurn ?? 0, actionableHistoryCount)
  if (updateCount >= 2) {
    summary.appendChild(element(document, 'span', 'watch-card-count', `×${updateCount}`))
  }

  const timing = element(
    document,
    'span',
    'watch-card-timing',
    formatWatchTiming(notice, status, options.nowMs ?? Date.now()),
  )
  summary.appendChild(timing)
  bar.appendChild(summary)

  if (actionable) {
    appendWatchActions(document, bar, handlers)
  }
  root.appendChild(bar)

  const wrap = element(document, 'div', 'watch-card-details-wrap')
  const details = element(document, 'div', 'watch-card-details')

  const reasonText = notice?.reason
    || (notice ? (WATCH_KIND_LABELS[notice.kind] ?? 'Watch notice') : 'Watching stall signals before nudging the agent.')
  details.appendChild(element(document, 'p', 'watch-card-reason', reasonText))

  if (notice?.steer) {
    details.appendChild(element(document, 'p', 'watch-steer-note', `Nudge sent: ${notice.steer.text}`))
  }

  const signalsList = (notice?.signals?.length ? notice.signals : (status?.signals ?? [])).slice(0, 4)
  if (signalsList.length > 0) {
    const signals = element(document, 'ul', 'watch-row-signals')
    for (const signal of signalsList) {
      signals.appendChild(element(document, 'li', 'watch-row-signal', `${signal.kind}${signal.detail ? ` — ${signal.detail}` : ''}`))
    }
    details.appendChild(signals)
  }

  if (history.length > 1) {
    const historyBox = element(document, 'div', 'watch-card-history')
    historyBox.appendChild(element(document, 'div', 'watch-card-history-title', 'Watcher activity'))
    const historyList = element(document, 'ul', 'watch-card-history-list')
    for (const entry of history.slice(-6)) {
      const li = element(document, 'li', 'watch-card-history-item')
      const clock = formatWatchClock(entry.at)
      if (clock) li.appendChild(element(document, 'span', 'watch-card-history-time', clock))
      const labelText = entry.kind === 'info' && entry.state === 'dismissed'
        ? 'Dismissed'
        : entry.kind === 'info' && entry.state === 'closed'
          ? 'Closed'
          : (WATCH_KIND_LABELS[entry.kind] ?? 'Watch')
      li.appendChild(element(document, 'span', 'watch-card-history-label', labelText))
      const text = entry.steerText ? `Nudge: ${entry.steerText}` : (entry.reason || '')
      if (text) li.appendChild(element(document, 'span', 'watch-card-history-text', text))
      historyList.appendChild(li)
    }
    historyBox.appendChild(historyList)
    details.appendChild(historyBox)
  }

  wrap.appendChild(details)
  root.appendChild(wrap)
}
