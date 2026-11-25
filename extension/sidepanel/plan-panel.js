export const PLAN_PANEL_LIMITS = Object.freeze({
  items: 50,
  textChars: 240,
})

const SVG_NS = 'http://www.w3.org/2000/svg'
const STATUSES = new Set(['pending', 'in_progress', 'completed', 'blocked'])
const STATUS_LABELS = Object.freeze({
  pending: 'Pending',
  in_progress: 'In progress',
  completed: 'Completed',
  blocked: 'Blocked',
})

function boundedText(value) {
  const characters = []
  for (const character of value) {
    if (characters.length === PLAN_PANEL_LIMITS.textChars) {
      return `${characters.slice(0, -1).join('')}…`
    }
    characters.push(character)
  }
  return characters.join('')
}

function normalizeText(value) {
  if (typeof value !== 'string') return null
  const text = value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  return text ? boundedText(text) : null
}

function normalizeItems(value) {
  if (!Array.isArray(value)) return null
  const items = []
  for (const valueItem of value) {
    if (!valueItem || typeof valueItem !== 'object' || !STATUSES.has(valueItem.status)) return null
    const content = normalizeText(valueItem.content)
    if (content === null) return null
    // V8 (§3.9): keep the optional blocked-item reason for display under the item.
    const next = { content, status: valueItem.status }
    if (valueItem.status === 'blocked' && valueItem.reason !== undefined) {
      const reason = normalizeText(valueItem.reason)
      if (reason !== null) next.reason = reason
    }
    items.push(next)
  }
  return items
}

function sameItems(left, right) {
  return left.length === right.length && left.every((item, index) => (
    item.content === right[index].content && item.status === right[index].status && (item.reason ?? undefined) === (right[index].reason ?? undefined)
  ))
}

function makeState(items, expanded) {
  const frozenItems = Object.freeze(items.map(item => Object.freeze({ ...item })))
  const total = frozenItems.length
  const done = frozenItems.filter(item => item.status === 'completed').length
  const blocked = frozenItems.filter(item => item.status === 'blocked').length
  const currentIndex = frozenItems.findIndex(item => item.status === 'in_progress')
  const current = currentIndex < 0 ? null : Object.freeze({
    index: currentIndex,
    content: frozenItems[currentIndex].content,
    status: 'in_progress',
  })
  return Object.freeze({
    visible: total > 0,
    expanded: total > 0 && expanded,
    items: frozenItems,
    total,
    done,
    blocked,
    current,
    progress: total === 0 ? 0 : done / total,
  })
}

/**
 * Create the state for one plan panel. `update` accepts a complete array of
 * `{content, status}` items and returns `{accepted, changed, state}`. Invalid
 * updates leave the last valid state untouched. Starts collapsed to the active
 * step on the first non-empty update unless `defaultExpanded: true`.
 */
export function createPlanPanelModel({ defaultExpanded = false } = {}) {
  let state = makeState([], false)
  let autoOpened = false
  let manualExpanded = null

  return Object.freeze({
    update(value) {
      const items = normalizeItems(value)
      if (items === null) return Object.freeze({ accepted: false, changed: false, state })

      if (items.length > 0 && !autoOpened) {
        autoOpened = true
        if (manualExpanded === null) manualExpanded = defaultExpanded === true
      }
      const expanded = items.length === 0 ? false : (manualExpanded ?? defaultExpanded === true)
      const changed = !sameItems(state.items, items) || expanded !== state.expanded
      if (changed) state = makeState(items, expanded)
      return Object.freeze({ accepted: true, changed, state })
    },

    toggle() {
      if (!state.visible) return state
      manualExpanded = !state.expanded
      state = makeState(state.items, manualExpanded)
      return state
    },

    reset() {
      autoOpened = false
      manualExpanded = null
      state = makeState([], false)
      return state
    },

    getState() {
      return state
    },
  })
}

const detailIds = new WeakMap()
let nextDetailId = 1

function detailId(root) {
  if (!detailIds.has(root)) {
    detailIds.set(root, `plan-panel-items-${nextDetailId}`)
    nextDetailId += 1
  }
  return detailIds.get(root)
}

function element(document, tagName, className, text) {
  const node = document.createElement(tagName)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function createSvgElement(document, tagName, attrs = {}) {
  const node = typeof document.createElementNS === 'function'
    ? document.createElementNS(SVG_NS, tagName)
    : document.createElement(tagName)
  for (const [key, value] of Object.entries(attrs)) {
    node.setAttribute(key, String(value))
  }
  return node
}

function createStatusIcon(document, status, { decorative = false } = {}) {
  const wrap = element(document, 'span', `plan-panel-item-status plan-status--${status}`)
  const label = STATUS_LABELS[status] ?? 'Pending'
  if (decorative) {
    wrap.setAttribute('aria-hidden', 'true')
  } else {
    wrap.setAttribute('role', 'img')
    wrap.setAttribute('aria-label', label)
    wrap.title = label
  }

  if (status === 'in_progress') {
    const spinner = element(document, 'span', 'plan-status-spinner')
    spinner.setAttribute('aria-hidden', 'true')
    wrap.appendChild(spinner)
    return wrap
  }

  const svg = createSvgElement(document, 'svg', {
    class: 'plan-status-svg',
    viewBox: '0 0 16 16',
    'aria-hidden': 'true',
  })

  if (status === 'completed') {
    svg.appendChild(createSvgElement(document, 'circle', { cx: 8, cy: 8, r: 6.25, class: 'plan-status-ring' }))
    svg.appendChild(createSvgElement(document, 'path', { d: 'M5.2 8.2 7.1 10.1 11 6.1', class: 'plan-status-mark' }))
  } else if (status === 'blocked') {
    svg.appendChild(createSvgElement(document, 'circle', { cx: 8, cy: 8, r: 6.25, class: 'plan-status-ring' }))
    svg.appendChild(createSvgElement(document, 'path', { d: 'M8 4.8v3.8', class: 'plan-status-mark' }))
    svg.appendChild(createSvgElement(document, 'circle', { cx: 8, cy: 11.1, r: 0.85, class: 'plan-status-dot' }))
  } else {
    svg.appendChild(createSvgElement(document, 'circle', {
      cx: 8,
      cy: 8,
      r: 6,
      class: 'plan-status-dotted',
      'stroke-dasharray': '2.1 2.2',
    }))
  }

  wrap.appendChild(svg)
  return wrap
}

/**
 * Render a model state into `root` using its owner document. `onToggle` should
 * call the model's `toggle` method and render the returned state. Rendering is
 * capped at PLAN_PANEL_LIMITS.items rows; counts still describe the full plan.
 */
export function renderPlanPanel(root, state, { onToggle } = {}) {
  root.classList.add('plan-panel')
  root.setAttribute('role', 'region')
  root.setAttribute('aria-label', 'Agent plan')
  root.replaceChildren()
  root.hidden = !state.visible
  if (!state.visible) return

  const document = root.ownerDocument
  const detailsId = detailId(root)
  const toggle = element(document, 'button', 'plan-panel-toggle')
  toggle.type = 'button'
  toggle.title = state.expanded ? 'Collapse plan' : 'Expand plan'
  toggle.setAttribute('aria-expanded', String(state.expanded))
  toggle.setAttribute('aria-controls', detailsId)

  const activeStatus = state.current
    ? 'in_progress'
    : state.done === state.total
      ? 'completed'
      : state.blocked > 0
        ? 'blocked'
        : 'pending'
  const activeIcon = createStatusIcon(document, activeStatus, { decorative: true })
  activeIcon.classList.add('plan-panel-active-icon')

  const heading = element(document, 'span', 'plan-panel-heading', 'Plan')
  const currentText = state.current
    ? state.current.content
    : state.done === state.total ? 'All done' : 'No active step'
  const current = element(document, 'span', 'plan-panel-current', currentText)
  current.title = currentText

  const blocked = element(document, 'span', 'plan-panel-blocked', `${state.blocked} blocked`)
  blocked.hidden = state.blocked === 0
  const count = element(document, 'span', 'plan-panel-count', `${state.done}/${state.total}`)
  const chevron = element(document, 'span', 'plan-panel-chevron', '▾')
  chevron.setAttribute('aria-hidden', 'true')

  const progress = element(document, 'progress', 'plan-panel-progress', `${state.done}/${state.total}`)
  progress.max = state.total
  progress.value = state.done
  progress.setAttribute('aria-label', `${state.done} of ${state.total} plan items completed`)

  toggle.append(activeIcon, heading, current, blocked, count, chevron, progress)
  if (typeof onToggle === 'function') toggle.addEventListener('click', onToggle)

  const details = element(document, 'div', 'plan-panel-details')
  details.id = detailsId
  details.hidden = !state.expanded
  const list = element(document, 'ol', 'plan-panel-list')
  list.setAttribute('aria-label', 'Plan items')

  const renderedItems = state.items.slice(0, PLAN_PANEL_LIMITS.items)
  for (const item of renderedItems) {
    const row = element(document, 'li', `plan-panel-item plan-panel-item--${item.status}`)
    row.dataset.status = item.status
    if (item.status === 'in_progress') row.setAttribute('aria-current', 'step')
    const status = createStatusIcon(document, item.status)
    const content = element(document, 'span', 'plan-panel-item-content', item.content)
    row.append(status, content)
    // V8 (§3.9): show the reason under a blocked item.
    if (item.status === 'blocked' && item.reason) {
      row.appendChild(element(document, 'span', 'plan-panel-item-reason', item.reason))
    }
    list.appendChild(row)
  }

  const omitted = state.total - renderedItems.length
  if (omitted > 0) {
    list.appendChild(element(
      document,
      'li',
      'plan-panel-overflow',
      `${omitted} more plan ${omitted === 1 ? 'item' : 'items'} not shown`,
    ))
  }
  details.appendChild(list)
  root.append(toggle, details)
}
