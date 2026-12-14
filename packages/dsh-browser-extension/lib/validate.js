/**
 * Tool-argument validation, split out of index.js for D1 (2026-11-16): a pure
 * move with no behavior change. The shared unknown-argument wording (B4),
 * record/positive-integer predicates, view/modifier/key-chord/point/wait
 * checks, and the guarded Docs argument validators. The provider runs these
 * before any bridge traffic; the executor mirrors the unknown-argument
 * wording in extension/sidepanel/arg-errors.js.
 */

import {
  ACTION_EXPECT_BATCH_CHECKS,
  ACTION_EXPECT_DIRECT_CHECKS,
  ACTION_TOOLBAR_ATTRIBUTES,
  parseActionExpect,
} from './action-expect.js'

const DOCS_FONT_MAX_CHARS = 100
const DOCS_TABLE_CREATE_MAX_FONT_CHARS = 80
const DOCS_TABLE_MAX_CREATE_RULES = 50
const DOCS_PARAGRAPH_STYLES = ['Normal text', 'Title', 'Subtitle', 'Heading 1', 'Heading 2', 'Heading 3', 'Heading 4', 'Heading 5', 'Heading 6']
const DOCS_ALIGN_VALUES = ['left', 'center', 'right', 'justify']
const DOCS_FORMAT_ATTRIBUTES = ['paragraph_style', 'font_size', 'bold', 'italic', 'underline', 'font']
const DOCS_TABLE_FORMAT_ATTRIBUTES = [...DOCS_FORMAT_ATTRIBUTES, 'color', 'highlight']
const DOCS_FORMAT_MANY_ATTRIBUTES = [...DOCS_TABLE_FORMAT_ATTRIBUTES, 'strikethrough', 'superscript', 'subscript', 'align', 'link']
const DOCS_TABLE_CREATE_STYLE_ATTRIBUTES = ['font_size', 'font', 'bold', 'italic', 'underline', 'color', 'highlight', 'cell_background']

function isValidDocsLinkUrl(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 2048 || /[\s\u0000-\u001f\u007f]/u.test(trimmed)) return false
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.length > 0
    } catch {
      return false
    }
  }
  if (/^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/iu.test(trimmed)) return true
  if (/^#(?:heading|bookmark)=[A-Za-z0-9._-]+$/u.test(trimmed)) return true
  return false
}

function checkedActionExpect(value, op, path, batch = false) {
  if (value === undefined) return undefined
  const supportedChecks = (batch ? ACTION_EXPECT_BATCH_CHECKS : ACTION_EXPECT_DIRECT_CHECKS)[op] ?? []
  return parseActionExpect(value, { path, supportedChecks, supportedStyleAttributes: ACTION_TOOLBAR_ATTRIBUTES })
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const VIEW_MODES = ['auto', 'full', 'compact', 'none']
const CLICK_AT_VIEW_MODES = ['full', 'compact', 'none', 'fresh', 'auto']

/**
 * Validate a model-supplied view mode. Returns undefined when the caller did
 * not send one; the executor owns the default.
 * @param {unknown} view
 * @param {string[]} [allowed]
 * @returns {unknown}
 */
function checkedView(view, allowed = VIEW_MODES) {
  if (view === undefined) return undefined
  if (typeof view !== 'string' || !allowed.includes(view)) {
    throw new Error(`view must be one of ${allowed.join(', ')}`)
  }
  return view
}

/** Modifier names the composer maps to held keys. */
const KEY_MODIFIERS = ['ctrl', 'alt', 'shift', 'meta']

/**
 * Validate and lowercase a modifier list. Case-insensitive so a model can send
 * either `ctrl` or `Ctrl`.
 * @param {unknown} value
 * @param {string} context error prefix
 * @returns {string[]}
 */
function checkedModifiers(value, context) {
  if (!Array.isArray(value)) throw new Error(`${context}modifiers must be an array of ctrl, alt, shift, meta`)
  const modifiers = []
  for (const modifier of value) {
    const name = typeof modifier === 'string' ? modifier.trim().toLowerCase() : modifier
    if (!KEY_MODIFIERS.includes(name)) {
      throw new Error(`${context}modifier ${JSON.stringify(modifier)} is not one of ctrl, alt, shift, meta`)
    }
    if (!modifiers.includes(name)) modifiers.push(name)
  }
  return modifiers
}

/**
 * Normalize a press-key request. `key` may be a plain key name (`Tab`), a
 * composite chord (`shift+Tab`, `ctrl+Shift+ArrowLeft`) whose leading tokens
 * are modifiers and whose last token is the key, or the literal key `"+"`.
 * Explicit `modifiers` are merged in and deduped. The final key token keeps
 * its original casing.
 * @param {unknown} key
 * @param {unknown} modifiers
 * @param {string} [context] error prefix
 * @returns {{key: string, modifiers: string[] | undefined}}
 */
function normalizeKeyChord(key, modifiers, context = 'browser_press_key ') {
  if (typeof key !== 'string' || key.length === 0) throw new Error(`${context}requires a non-empty key name`)
  const explicit = modifiers === undefined ? undefined : checkedModifiers(modifiers, context)
  /** @type {string[]} */
  const chordModifiers = []
  let finalKey = key
  if (key !== '+' && key.includes('+')) {
    const parts = key.split('+')
    let head = parts.pop()
    // `ctrl++` means ctrl held while pressing the literal plus key.
    if (head === '' && parts.at(-1) === '') {
      parts.pop()
      head = '+'
    }
    if (head === undefined || head.trim().length === 0) {
      throw new Error(`${context}key ${JSON.stringify(key)} must end with exactly one key name after the modifiers (e.g. "shift+Tab")`)
    }
    for (const token of parts) {
      const name = token.trim().toLowerCase()
      if (name.length === 0) {
        throw new Error(`${context}key ${JSON.stringify(key)} must end with exactly one key name after the modifiers (e.g. "shift+Tab")`)
      }
      if (!KEY_MODIFIERS.includes(name)) {
        throw new Error(`${context}key ${JSON.stringify(key)} has unknown modifier ${JSON.stringify(token)}; modifiers are ctrl, alt, shift, meta`)
      }
      if (!chordModifiers.includes(name)) chordModifiers.push(name)
    }
    finalKey = head.trim()
  }
  const merged = [...chordModifiers]
  for (const modifier of explicit ?? []) {
    if (!merged.includes(modifier)) merged.push(modifier)
  }
  // Ctrl/Cmd+W and the F4 closers are the browser-level shortcuts that destroy
  // the user's tab or window, and the guidance forbids them twice. Prose is not
  // a guard: a model that reads "close" as the shortcut can erase an unsaved
  // page, so refuse the chord before any bridge traffic (batch normalization
  // runs through this helper too). F1-F12 are supported keys, which is what
  // makes Ctrl/Cmd+F4 (close tab) and Alt+F4 (close window) reachable at all.
  const ctrlOrMeta = merged.some(modifier => modifier === 'ctrl' || modifier === 'meta')
  const closesUserTab = ctrlOrMeta && (/^[wW]$/u.test(finalKey) || /^key[wW]$/iu.test(finalKey))
  const closesTabWithF4 = ctrlOrMeta && /^f4$/iu.test(finalKey)
  const closesWindowWithF4 = merged.includes('alt') && /^f4$/iu.test(finalKey)
  if (closesUserTab) {
    throw new Error(`${context}refuses ${[...merged, finalKey].join('+')}: ctrl/cmd+W closes the user's tab or window and must never be pressed. Do not close tabs; use browser_tabs to inspect them, and ask the user to close one.`)
  }
  if (closesTabWithF4 || closesWindowWithF4) {
    const what = closesWindowWithF4 ? 'alt+F4 closes the browser window' : 'ctrl/cmd+F4 closes the tab'
    throw new Error(`${context}refuses ${[...merged, finalKey].join('+')}: ${what} and must never be pressed. Do not close tabs or windows; use browser_tabs to inspect them, and ask the user to close one.`)
  }
  return {
    key: finalKey,
    modifiers: merged.length > 0 || explicit !== undefined ? merged : undefined,
  }
}

/**
 * @param {number} value
 * @returns {boolean}
 */
function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(Number(value)) && Number(value) > 0
}

/**
 * Validate one selection point {x, y}.
 * @param {unknown} value
 * @param {string} name
 * @returns {{x: number, y: number}}
 */
function selectPoint(value, name) {
  if (!isRecord(value)) throw new Error(`browser_select requires a ${name} point {x, y}. Example: {"from":{"x":100,"y":200},"to":{"x":300,"y":200}}`)
  const x = Number(value.x)
  const y = Number(value.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`browser_select ${name} requires finite x and y`)
  return { x, y }
}

/**
 * One wording for every unknown-argument rejection: name the offending key and
 * list what is accepted, so the next call can be corrected without guessing.
 * @param {string} context tool name or argument path
 * @param {string} key
 * @param {Iterable<string>} allowed
 */
export function unknownArgumentMessage(context, key, allowed) {
  const list = [...allowed]
  // A zero-argument tool used to render a trailing "Allowed: " with nothing
  // after it, which reads as a truncated message rather than "no arguments".
  if (list.length === 0) return `${context} received unknown argument ${JSON.stringify(key)} and takes no arguments`
  return `${context} received unknown argument ${JSON.stringify(key)}. Allowed: ${list.join(', ')}`
}

/**
 * What a rejected argument actually was, so a type mistake is diagnosable from
 * the error alone. A range-only message left the model unable to tell a wrong
 * type from a wrong value (2026-12-02: nine consecutive browser_docs_table
 * failures on the string "4").
 * @param {unknown} value
 * @returns {string}
 */
function describeReceivedValue(value) {
  if (typeof value === 'string') return `string ${JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value)}`
  if (value === null) return 'null'
  if (typeof value === 'number' || typeof value === 'boolean') return `${typeof value} ${String(value)}`
  if (Array.isArray(value)) return 'an array'
  return `a ${typeof value}`
}

/**
 * Throw the shared unknown-argument error for the first key outside `allowed`.
 * @param {string} context
 * @param {Record<string, unknown>} value
 * @param {Iterable<string>} allowed
 */
function rejectUnknownArguments(context, value, allowed) {
  const list = [...allowed]
  const unknown = Object.keys(value).find(key => !list.includes(key))
  if (unknown !== undefined) throw new Error(unknownArgumentMessage(context, unknown, list))
}

const TOOL_ARGUMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Reject parser/model corruption in argument names without inspecting string
 * values, which may legitimately contain serialized or DSML-looking content.
 * @param {unknown} value
 * @param {string} path
 */
function assertBatchArgumentNames(value, path) {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) assertBatchArgumentNames(item, `${path}[${index}]`)
    return
  }
  if (!isRecord(value)) return
  for (const [key, nested] of Object.entries(value)) {
    if (!TOOL_ARGUMENT_NAME.test(key)) {
      throw new Error(`browser_batch arguments are malformed at ${path}: invalid argument name ${JSON.stringify(key)}; no actions ran`)
    }
    assertBatchArgumentNames(nested, `${path}.${key}`)
  }
}

/**
 * Validate and normalize standalone waits and batch guard conditions. The
 * executor owns all defaults, including the standalone full view.
 * @param {unknown} value
 * @param {string} context
 * @param {boolean} [allowView]
 * @returns {Record<string, unknown>}
 */
function normalizeWaitConditions(value, context, allowView = false) {
  if (!isRecord(value)) throw new Error(`${context} must be an object`)
  const allowed = ['text', 'gone', 'url', 'idle', 'ms', 'timeout_ms', 'reason', ...allowView ? ['view'] : []]
  const unknown = Object.keys(value).find(key => !allowed.includes(key))
  if (unknown !== undefined) {
    if (unknown === 'view') throw new Error(`${context} does not accept a view field`)
    throw new Error(unknownArgumentMessage(context, unknown, allowed))
  }
  /** @type {Record<string, unknown>} */
  const forward = {}
  if (value.text !== undefined) {
    if (typeof value.text !== 'string') throw new Error(`${context} text must be a string`)
    // An empty text is not a condition: models emit text:"" alongside an explicit
    // idle/ms/url wait, and rejecting the whole call wasted a step.
    if (value.text.length > 0) forward.text = value.text
  }
  if (value.gone !== undefined) {
    if (typeof value.gone !== 'boolean') throw new Error(`${context} gone must be true or false`)
    if (value.gone) {
      if (typeof forward.text !== 'string' || !forward.text.trim()) throw new Error(`${context} gone:true requires non-empty text`)
      forward.gone = true
    }
  }
  if (value.url !== undefined) {
    if (typeof value.url !== 'string' || value.url.length === 0) throw new Error(`${context} url must be a non-empty string`)
    forward.url = value.url
  }
  if (value.idle !== undefined) {
    if (typeof value.idle !== 'boolean') throw new Error(`${context} idle must be true or false`)
    if (value.idle === true) forward.idle = true
  }
  if (value.ms !== undefined) {
    const ms = Number(value.ms)
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > 30000) throw new Error(`${context} ms must be an integer between 0 and 30000`)
    forward.ms = ms
  }
  if (Object.keys(forward).length === 0) {
    const hint = value.timeout_ms !== undefined ? ' (pass ms for a fixed sleep; timeout_ms is only the overall deadline)' : ''
    throw new Error(`${context} requires at least one condition: text, url, idle, or ms${hint}`)
  }
  if (value.timeout_ms !== undefined) {
    const timeout = Number(value.timeout_ms)
    if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 30000) {
      throw new Error(`${context} timeout_ms must be an integer between 1000 and 30000`)
    }
    if (timeout < (forward.ms ?? 0)) throw new Error(`${context} timeout_ms must be greater than or equal to ms`)
    forward.timeout_ms = timeout
  }
  if (value.reason !== undefined) {
    if (typeof value.reason !== 'string' || !value.reason.trim() || value.reason.trim().length > 200) {
      throw new Error(`${context} reason must be a non-empty string up to 200 characters`)
    }
    forward.reason = value.reason.trim()
  }
  if (Number(forward.ms ?? 0) > 5000 && typeof forward.reason !== 'string') {
    throw new Error(`${context} fixed waits longer than 5000ms require a non-empty reason (e.g. timer, animation, rate-limit)`)
  }
  if (allowView) {
    const view = checkedView(value.view)
    if (view !== undefined) forward.view = view
  }
  return forward
}

function normalizeReadTextQuery(args) {
  if (args.query === undefined) {
    if (args.any !== undefined) throw new Error('browser_read_text any requires query')
    return {}
  }
  const query = typeof args.query === 'string' ? args.query.replace(/\s+/gu, ' ').trim() : ''
  if (!query || query.length > 200) throw new Error('browser_read_text query must contain 1 to 200 characters')
  if (args.any !== undefined && typeof args.any !== 'boolean') throw new Error('browser_read_text any must be a boolean')
  return { query, any: args.any === true }
}

const DOCS_TABLE_EXAMPLES = {
  read: '{"action":"read"}',
  create: '{"action":"create","rows":2,"columns":2,"values":[["H1","H2"],["A","B"]]}',
  write: '{"action":"write","table":1,"edits":[{"row":1,"column":1,"value":"cell text"}]}',
  format: '{"action":"format","table":1,"edits":[{"row":1,"bold":true,"cell_background":"#d9d9d9"}]}',
  insert_rows: '{"action":"insert_rows","table":1,"row":1,"position":"after","count":1}',
  insert_columns: '{"action":"insert_columns","table":1,"column":1,"position":"after","count":1}',
  delete_rows: '{"action":"delete_rows","table":1,"rows":[2]}',
  delete_columns: '{"action":"delete_columns","table":1,"columns":[2]}',
  merge: '{"action":"merge","table":1,"row":1,"column":1}',
  unmerge: '{"action":"unmerge","table":1,"row":1,"column":1}',
  delete_table: '{"action":"delete_table","table":1}',
}

function formatValidationErrors(toolName, errors, example) {
  const cap = 12
  const shown = errors.slice(0, cap)
  const extra = errors.length > cap ? `\n(+${errors.length - cap} more error${errors.length - cap === 1 ? '' : 's'})` : ''
  const body = errors.length === 1
    ? errors[0]
    : `${toolName} found ${errors.length} argument errors:\n- ${shown.join('\n- ')}${extra}`
  return example ? `${body}\nExample: ${example}` : body
}

function isValidDocsWriteColor(value, allowNone) {
  return (allowNone && value === 'none') || (typeof value === 'string' && /^#[0-9a-f]{6}$/iu.test(value))
}

function validateDocsWriteColor(value, allowNone, path) {
  if (!isValidDocsWriteColor(value, allowNone)) {
    throw new Error(`${path} must be ${allowNone ? '"none" or ' : ''}a six-digit hex color`)
  }
}

const DOCS_ANCHOR_MAX_CHARS = 1000

function checkedDocsOccurrence(value, path) {
  if (value === undefined) return undefined
  if (value === 'first' || value === 'last' || (Number.isInteger(value) && value > 0)) return value
  throw new Error(`${path} occurrence must be "first", "last", or a positive integer`)
}

function collectDocsAnchorArgs(args, context, errors) {
  const hasAfter = args.after_text !== undefined
  const hasBefore = args.before_text !== undefined
  const out = {}
  if (hasAfter && hasBefore) {
    errors.push(`${context} cannot specify both after_text and before_text`)
  }
  for (const field of ['after_text', 'before_text']) {
    if (args[field] === undefined) continue
    if (typeof args[field] !== 'string' || args[field].trim().length === 0 || args[field].length > DOCS_ANCHOR_MAX_CHARS || /[\r\n]/u.test(args[field])) {
      errors.push(`${context} ${field} must be a non-empty single-line string of at most ${DOCS_ANCHOR_MAX_CHARS} characters`)
    } else {
      out[field] = args[field]
    }
  }
  if (args.occurrence !== undefined) {
    if (!hasAfter && !hasBefore) {
      errors.push(`${context} occurrence requires after_text or before_text`)
    } else {
      try {
        out.occurrence = checkedDocsOccurrence(args.occurrence, context)
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error))
      }
    }
  }
  return out
}

function normalizeDocsAnchorArgs(args, context) {
  const errors = []
  const anchor = collectDocsAnchorArgs(args, context, errors)
  if (errors.length > 0) throw new Error(errors.length === 1 ? errors[0] : `${context} found ${errors.length} anchor errors:\n- ${errors.join('\n- ')}`)
  return anchor
}

function collectDocsFormatAttributes(entry, path, requested, errors, options = {}) {
  const maxFontChars = options.maxFontChars ?? DOCS_FONT_MAX_CHARS
  const allowParagraph = options.allowParagraph !== false
  const sep = options.dotSeparator === true ? '.' : ' '
  let ok = true
  if (allowParagraph && entry.paragraph_style !== undefined && !DOCS_PARAGRAPH_STYLES.includes(entry.paragraph_style)) {
    errors.push(`${path}${sep}paragraph_style must be one of: ${DOCS_PARAGRAPH_STYLES.join(', ')}`)
    ok = false
  }
  if (allowParagraph && entry.align !== undefined && !DOCS_ALIGN_VALUES.includes(entry.align)) {
    errors.push(`${path}${sep}align must be one of: ${DOCS_ALIGN_VALUES.join(', ')}`)
    ok = false
  }
  if (entry.font_size !== undefined && (!Number.isInteger(entry.font_size) || entry.font_size < 1 || entry.font_size > 400)) {
    errors.push(`${path}${sep}font_size must be an integer from 1 to 400`)
    ok = false
  }
  for (const attribute of ['bold', 'italic', 'underline', 'strikethrough', 'superscript', 'subscript']) {
    if (entry[attribute] !== undefined && typeof entry[attribute] !== 'boolean') {
      errors.push(`${path}${sep}${attribute} must be a boolean`)
      ok = false
    }
  }
  if (entry.superscript === true && entry.subscript === true) {
    errors.push(`${path} cannot set both superscript and subscript to true`)
    ok = false
  }
  if (entry.font !== undefined && (typeof entry.font !== 'string' || entry.font.trim().length === 0 || entry.font.length > maxFontChars)) {
    errors.push(`${path}${sep}font must be a non-empty string of at most ${maxFontChars} characters`)
    ok = false
  }
  if (entry.color !== undefined && !isValidDocsWriteColor(entry.color, false)) {
    errors.push(`${path}${sep}color must be a six-digit hex color`)
    ok = false
  }
  if (entry.highlight !== undefined && !isValidDocsWriteColor(entry.highlight, true)) {
    errors.push(`${path}${sep}highlight must be "none" or a six-digit hex color`)
    ok = false
  }
  if (entry.link !== undefined && !isValidDocsLinkUrl(entry.link)) {
    errors.push(`${path}${sep}link must be a valid http(s)://, mailto:, or #heading=/#bookmark= URL`)
    ok = false
  }
  if (!ok) return undefined
  const normalized = {}
  for (const attribute of requested) {
    normalized[attribute] = attribute === 'font' || attribute === 'link' ? entry[attribute].trim()
      : attribute === 'color' || attribute === 'highlight' ? entry[attribute].toLowerCase()
        : entry[attribute]
  }
  return normalized
}

function normalizeDocsFormatAttributes(entry, path, requested) {
  const errors = []
  const normalized = collectDocsFormatAttributes(entry, path, requested, errors)
  if (errors.length > 0) throw new Error(errors[0])
  return normalized
}

function normalizeDocsTableArgs(args, warnings = undefined) {
  if (!isRecord(args)) {
    throw new Error(formatValidationErrors('browser_docs_table', ['browser_docs_table arguments must be an object'], DOCS_TABLE_EXAMPLES.read))
  }
  const actions = ['read', 'create', 'write', 'format', 'insert_rows', 'insert_columns', 'delete_rows', 'delete_columns', 'merge', 'unmerge', 'delete_table']
  if (!actions.includes(args.action)) {
    throw new Error(formatValidationErrors('browser_docs_table', [`browser_docs_table action must be one of ${actions.join(', ')}`], DOCS_TABLE_EXAMPLES.read))
  }
  const example = DOCS_TABLE_EXAMPLES[args.action]
  const errors = []
  const allowedTop = new Set(['action', 'table', 'rows', 'columns', 'values', 'merges', 'styles', 'edits', 'row', 'column', 'position', 'count', 'after_text', 'before_text', 'occurrence'])
  const unknownTop = new Set()
  for (const key of Object.keys(args)) {
    if (!allowedTop.has(key)) {
      unknownTop.add(key)
      errors.push(unknownArgumentMessage('browser_docs_table', key, allowedTop))
    }
  }
  const forward = { action: 'table', tableAction: args.action }
  const positive = (value, label, maximum = 1_000) => {
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
      errors.push(`${label} must be a positive one-based index no greater than ${maximum}; received ${describeReceivedValue(value)}`)
      return undefined
    }
    return value
  }
  const indexList = (list, maximum, label) => {
    if (!Array.isArray(list) || list.length === 0 || list.length > maximum) {
      errors.push(`${label} must be an array of 1 to ${maximum} unique indexes`)
      return undefined
    }
    const seen = new Set()
    const resolvedList = []
    for (const [idx, item] of list.entries()) {
      const resolved = positive(item, `${label}[${idx}]`, maximum)
      if (resolved === undefined) continue
      if (seen.has(resolved)) {
        errors.push(`${label} contains duplicate index ${resolved}`)
        continue
      }
      seen.add(resolved)
      resolvedList.push(resolved)
    }
    return errors.length === 0 ? resolvedList : undefined
  }
  const collectUnknown = (context, value, allowedKeys, skipKeys = undefined) => {
    const list = [...allowedKeys]
    for (const key of Object.keys(value)) {
      if (skipKeys?.has(key)) continue
      if (!list.includes(key)) errors.push(unknownArgumentMessage(context, key, list))
    }
  }
  if (args.table !== undefined) {
    const tableIndex = positive(args.table, 'browser_docs_table table')
    if (tableIndex !== undefined) forward.table = tableIndex
  } else if (args.action !== 'read' && args.action !== 'create') {
    errors.push(`browser_docs_table ${args.action} requires an explicit one-based table index from read or create`)
  }
  const only = (keys, skipKeys = undefined) => {
    const mergedSkip = skipKeys === undefined ? unknownTop : new Set([...unknownTop, ...skipKeys])
    collectUnknown(`browser_docs_table ${args.action}`, args, ['action', ...keys], mergedSkip)
  }
  const value = (entry, path) => {
    if (typeof entry !== 'string' || entry.length > 2_000 || /[\r\n\t]/u.test(entry)) {
      errors.push(`${path} must be a single-line string of at most 2000 characters without tabs`)
      return undefined
    }
    return entry
  }

  if (args.action === 'merge' || args.action === 'unmerge') {
    const skip = new Set()
    if (args.action === 'unmerge' && args.count !== undefined) {
      errors.push('browser_docs_table unmerge does not accept count: it splits one merged cell and verifies exactly two horizontal cells')
      skip.add('count')
    }
    only(['table', 'row', 'column', ...args.action === 'merge' ? ['count'] : []], skip)
    if (args.row === undefined || args.column === undefined) {
      errors.push(`browser_docs_table ${args.action} requires row and column: the one-based row and the left cell's one-based column of the two horizontal cells`)
    } else {
      const row = positive(args.row, 'browser_docs_table row', 100)
      const column = positive(args.column, 'browser_docs_table column', 20)
      if (row !== undefined) forward.row = row
      if (column !== undefined) forward.column = column
    }
    if (args.action === 'merge') {
      if (args.count !== undefined && args.count !== 2) errors.push('browser_docs_table merge currently requires exactly two horizontal cells')
      forward.count = 2
    }
  } else if (args.action === 'read' || args.action === 'delete_table') {
    only(['table'])
  } else if (args.action === 'create') {
    const skip = new Set()
    if (args.rows === undefined && args.row !== undefined) {
      errors.push('browser_docs_table create uses "rows" (row count), not "row". Allowed: action, rows, columns, values, merges, styles, after_text, before_text, occurrence')
      skip.add('row')
    }
    if (args.columns === undefined && args.column !== undefined) {
      errors.push('browser_docs_table create uses "columns" (column count), not "column". Allowed: action, rows, columns, values, merges, styles, after_text, before_text, occurrence')
      skip.add('column')
    }
    only(['rows', 'columns', 'values', 'merges', 'styles', 'after_text', 'before_text', 'occurrence'], skip)
    Object.assign(forward, collectDocsAnchorArgs(args, 'browser_docs_table create', errors))
    const rows = positive(args.rows, 'browser_docs_table rows', 100)
    const columns = positive(args.columns, 'browser_docs_table columns', 20)
    if (rows !== undefined) forward.rows = rows
    if (columns !== undefined) forward.columns = columns
    const maxRows = rows ?? 100
    const maxColumns = columns ?? 20
    let total = 0
    if (args.values !== undefined) {
      if (!Array.isArray(args.values)) {
        errors.push(`browser_docs_table values must be a ${rows ?? '?'} by ${columns ?? '?'} matrix`)
      } else {
        if ((rows !== undefined && args.values.length !== rows) || (columns !== undefined && args.values.some(row => !Array.isArray(row) || row.length !== columns))) {
          errors.push(`browser_docs_table values must be a ${rows ?? '?'} by ${columns ?? '?'} matrix`)
        }
        const checkedValues = []
        for (const [rowIndex, row] of args.values.entries()) {
          if (!Array.isArray(row)) continue
          const checkedRow = []
          for (const [columnIndex, entry] of row.entries()) {
            const checked = value(entry, `browser_docs_table values[${rowIndex}][${columnIndex}]`)
            if (checked !== undefined) {
              total += checked.length
              checkedRow.push(checked)
            }
          }
          checkedValues.push(checkedRow)
        }
        forward.values = checkedValues
      }
    }
    if (total > 20_000) errors.push('browser_docs_table values may contain at most 20000 characters in total')
    if (args.merges !== undefined) {
      if (!Array.isArray(args.merges) || args.merges.length === 0 || args.merges.length > DOCS_TABLE_MAX_CREATE_RULES) {
        errors.push(`browser_docs_table merges must be an array of 1 to ${DOCS_TABLE_MAX_CREATE_RULES} merge regions`)
      } else {
        const occupied = new Set()
        const normalizedMerges = []
        for (const [index, merge] of args.merges.entries()) {
          const label = `browser_docs_table merges[${index}]`
          if (!isRecord(merge)) {
            errors.push(`${label} must be an object`)
            continue
          }
          collectUnknown(label, merge, ['row', 'column', 'rowspan', 'colspan'])
          const row = positive(merge.row, `${label}.row`, maxRows)
          const column = positive(merge.column, `${label}.column`, maxColumns)
          const rowspan = merge.rowspan === undefined ? 1 : positive(merge.rowspan, `${label}.rowspan`, maxRows)
          const colspan = merge.colspan === undefined ? 1 : positive(merge.colspan, `${label}.colspan`, maxColumns)
          if (row === undefined || column === undefined || rowspan === undefined || colspan === undefined) continue
          if (rowspan === 1 && colspan === 1) errors.push(`${label} requires rowspan > 1 or colspan > 1`)
          if (row + rowspan - 1 > maxRows || column + colspan - 1 > maxColumns) {
            errors.push(`${label} extends outside the ${maxRows} by ${maxColumns} table`)
          }
          if (columns !== undefined && colspan === columns && rowspan > 1) {
            errors.push(`${label} cannot span every column across multiple rows`)
          }
          for (let r = row; r < row + rowspan; r += 1) {
            for (let c = column; c < column + colspan; c += 1) {
              const key = `${r}:${c}`
              if (occupied.has(key)) errors.push(`${label} overlaps an earlier merge region at row ${r}, column ${c}`)
              occupied.add(key)
              if ((r !== row || c !== column) && forward.values?.[r - 1]?.[c - 1]) {
                errors.push(`${label} covers non-empty cell values[${r - 1}][${c - 1}]; put merged text in the top-left cell values[${row - 1}][${column - 1}] and leave covered cells ""`)
              }
            }
          }
          normalizedMerges.push({ row, column, rowspan, colspan })
        }
        forward.merges = normalizedMerges
      }
    }
    if (args.styles !== undefined) {
      if (!Array.isArray(args.styles) || args.styles.length === 0 || args.styles.length > DOCS_TABLE_MAX_CREATE_RULES) {
        errors.push(`browser_docs_table styles must be an array of 1 to ${DOCS_TABLE_MAX_CREATE_RULES} style rules`)
      } else {
        const normalizedStyles = []
        for (const [index, rule] of args.styles.entries()) {
          const label = `browser_docs_table styles[${index}]`
          if (!isRecord(rule)) {
            errors.push(`${label} must be an object`)
            continue
          }
          collectUnknown(label, rule, ['row', 'rows', 'column', 'columns', ...DOCS_TABLE_CREATE_STYLE_ATTRIBUTES])
          if (rule.row !== undefined && rule.rows !== undefined) errors.push(`${label} cannot specify both row and rows`)
          if (rule.column !== undefined && rule.columns !== undefined) errors.push(`${label} cannot specify both column and columns`)
          const normalized = {}
          if (rule.row !== undefined) normalized.row = positive(rule.row, `${label}.row`, maxRows)
          if (rule.rows !== undefined) normalized.rows = indexList(rule.rows, maxRows, `${label}.rows`)
          if (rule.column !== undefined) normalized.column = positive(rule.column, `${label}.column`, maxColumns)
          if (rule.columns !== undefined) normalized.columns = indexList(rule.columns, maxColumns, `${label}.columns`)
          const requested = DOCS_TABLE_CREATE_STYLE_ATTRIBUTES.filter(attribute => rule[attribute] !== undefined)
          if (requested.length === 0) errors.push(`${label} requires at least one style attribute`)
          const textRequested = requested.filter(attribute => attribute !== 'cell_background')
          const textAttrs = collectDocsFormatAttributes(rule, label, textRequested, errors, { maxFontChars: DOCS_TABLE_CREATE_MAX_FONT_CHARS })
          if (textAttrs !== undefined) Object.assign(normalized, textAttrs)
          if (rule.cell_background !== undefined) {
            if (!isValidDocsWriteColor(rule.cell_background, false)) {
              errors.push(`${label} cell_background must be a six-digit hex color`)
            } else {
              normalized.cell_background = rule.cell_background.toLowerCase()
            }
          }
          normalizedStyles.push(normalized)
        }
        forward.styles = normalizedStyles
      }
    }
  } else if (args.action === 'write' || args.action === 'format') {
    const skip = new Set()
    const topHasRow = args.row !== undefined
    const topHasColumn = args.column !== undefined
    if (topHasRow || topHasColumn) {
      // Safe repair: ignore top-level row/column ONLY when every edit already carries its own.
      const allEditsCover = Array.isArray(args.edits) && args.edits.length > 0 && args.edits.every(edit => (
        isRecord(edit)
        && (!topHasRow || edit.row !== undefined)
        && (!topHasColumn || edit.column !== undefined)
      ))
      if (allEditsCover) {
        if (topHasRow) skip.add('row')
        if (topHasColumn) skip.add('column')
        if (Array.isArray(warnings)) {
          const ignored = [topHasRow ? 'row' : null, topHasColumn ? 'column' : null].filter(Boolean)
          warnings.push(`ignored redundant top-level ${ignored.join('/')} because every edit already specified its own`)
        }
      } else {
        errors.push(`browser_docs_table ${args.action} places "row"/"column" inside edits[] objects, not at the top level. Allowed: action, table, edits`)
        if (topHasRow) skip.add('row')
        if (topHasColumn) skip.add('column')
      }
    }
    only(['table', 'edits'], skip)
    const maximum = args.action === 'write' ? 100 : 50
    if (!Array.isArray(args.edits) || args.edits.length < 1 || args.edits.length > maximum) {
      errors.push(`browser_docs_table ${args.action} requires 1 to ${maximum} edits`)
    } else {
      let total = 0
      const normalizedEdits = []
      for (const [index, edit] of args.edits.entries()) {
        if (!isRecord(edit)) {
          errors.push(`browser_docs_table edits[${index}] must be an object`)
          continue
        }
        const path = `browser_docs_table edits[${index}]`
        if (args.action === 'write') {
          collectUnknown(path, edit, ['row', 'column', 'value'])
          const row = positive(edit.row, `${path}.row`, 100)
          const column = positive(edit.column, `${path}.column`, 20)
          const checked = value(edit.value, `${path}.value`)
          if (checked !== undefined) total += checked.length
          if (row !== undefined && column !== undefined && checked !== undefined) {
            normalizedEdits.push({ row, column, value: checked })
          }
          continue
        }
        const editAllowed = new Set(['row', 'column', ...DOCS_TABLE_FORMAT_ATTRIBUTES, 'cell_background'])
        collectUnknown(path, edit, editAllowed)
        const requested = DOCS_TABLE_FORMAT_ATTRIBUTES.filter(attribute => edit[attribute] !== undefined)
        const background = edit.cell_background !== undefined
        if (requested.length === 0 && !background) errors.push(`${path} requires at least one formatting attribute`)
        const row = edit.row === undefined ? undefined : positive(edit.row, `${path}.row`, 100)
        const column = edit.column === undefined ? undefined : positive(edit.column, `${path}.column`, 20)
        const textAttrs = collectDocsFormatAttributes(edit, path, requested, errors)
        if (background && !isValidDocsWriteColor(edit.cell_background, false)) {
          errors.push(`${path}.cell_background must be a six-digit hex color`)
        }
        if (errors.length === 0) {
          normalizedEdits.push({
            ...row === undefined ? {} : { row },
            ...column === undefined ? {} : { column },
            ...textAttrs,
            ...background ? { cell_background: edit.cell_background.toLowerCase() } : {},
          })
        }
      }
      if (total > 20_000) errors.push('browser_docs_table write values may contain at most 20000 characters in total')
      forward.edits = normalizedEdits
    }
  } else if (args.action === 'insert_rows' || args.action === 'insert_columns') {
    const key = args.action === 'insert_rows' ? 'row' : 'column'
    only(['table', key, 'position', 'count'])
    if (args[key] !== undefined) {
      const idx = positive(args[key], `browser_docs_table ${key}`, key === 'row' ? 100 : 20)
      if (idx !== undefined) forward[key] = idx
    }
    if (args.position !== undefined && !['before', 'after'].includes(args.position)) {
      errors.push('browser_docs_table position must be before or after')
    }
    forward.position = args.position ?? 'after'
    if (args.count === undefined) {
      forward.count = 1
    } else {
      const count = positive(args.count, 'browser_docs_table count', 20)
      if (count !== undefined) forward.count = count
    }
  } else {
    const key = args.action === 'delete_rows' ? 'rows' : 'columns'
    const skip = new Set()
    if (args.action === 'delete_rows' && args.rows === undefined && args.row !== undefined) {
      errors.push('browser_docs_table delete_rows uses "rows" (array of 1-based indexes, e.g. [12]), not "row". Allowed: action, table, rows')
      skip.add('row')
    }
    if (args.action === 'delete_columns' && args.columns === undefined && args.column !== undefined) {
      errors.push('browser_docs_table delete_columns uses "columns" (array of 1-based indexes, e.g. [2]), not "column". Allowed: action, table, columns')
      skip.add('column')
    }
    only(['table', key], skip)
    const maximum = key === 'rows' ? 100 : 20
    if (!Array.isArray(args[key]) || args[key].length < 1 || args[key].length > maximum) {
      errors.push(`browser_docs_table ${key} must be a non-empty array`)
    } else {
      const seen = new Set()
      const indexes = []
      for (const [index, entry] of args[key].entries()) {
        const idx = positive(entry, `browser_docs_table ${key}[${index}]`, maximum)
        if (idx === undefined) continue
        if (seen.has(idx)) errors.push(`browser_docs_table ${key} contains a duplicate index`)
        seen.add(idx)
        indexes.push(idx)
      }
      forward[key] = indexes
    }
  }

  if (errors.length > 0) {
    throw new Error(formatValidationErrors('browser_docs_table', errors, example))
  }
  return forward
}

function validateDocsWriteBlocks(blocks) {
  const example = '{"text":"Section One","paragraph_style":"Heading 1"}'
  if (!Array.isArray(blocks) || blocks.length === 0 || blocks.length > 50) {
    throw new Error(formatValidationErrors('browser_docs_write', ['browser_docs_write blocks must be an array of 1 to 50 blocks'], example))
  }
  const formatFields = ['paragraph_style', 'font_size', 'font', 'bold', 'italic', 'underline', 'color', 'highlight']
  const errors = []
  const collectUnknown = (context, value, allowedKeys) => {
    const list = [...allowedKeys]
    for (const key of Object.keys(value)) {
      if (!list.includes(key)) errors.push(unknownArgumentMessage(context, key, list))
    }
  }
  const validateFormat = (entry, path, allowParagraph = true) => {
    if (entry.font !== undefined && (typeof entry.font !== 'string' || entry.font.trim().length === 0 || entry.font.length > DOCS_FONT_MAX_CHARS)) {
      errors.push(`${path}.font must be a non-empty string of at most ${DOCS_FONT_MAX_CHARS} characters`)
    }
    if (entry.font_size !== undefined && (!Number.isInteger(entry.font_size) || entry.font_size < 1 || entry.font_size > 400)) {
      errors.push(`${path}.font_size must be an integer from 1 to 400`)
    }
    for (const attribute of ['bold', 'italic', 'underline']) {
      if (entry[attribute] !== undefined && typeof entry[attribute] !== 'boolean') errors.push(`${path}.${attribute} must be a boolean`)
    }
    if (allowParagraph && entry.paragraph_style !== undefined && !DOCS_PARAGRAPH_STYLES.includes(entry.paragraph_style)) {
      errors.push(`${path}.paragraph_style is unsupported`)
    }
    if (entry.color !== undefined && !isValidDocsWriteColor(entry.color, false)) {
      errors.push(`${path}.color must be a six-digit hex color`)
    }
    if (entry.highlight !== undefined && !isValidDocsWriteColor(entry.highlight, true)) {
      errors.push(`${path}.highlight must be "none" or a six-digit hex color`)
    }
  }
  let totalChars = 0
  for (const [index, block] of blocks.entries()) {
    if (!isRecord(block)) {
      errors.push(`browser_docs_write blocks[${index}] must be an object`)
      continue
    }
    const allowed = new Set(['text', 'runs', 'items', 'list', 'blank', 'page_break', 'horizontal_line', ...formatFields])
    collectUnknown(`browser_docs_write blocks[${index}]`, block, allowed)
    if (block.blank !== undefined && block.blank !== true) errors.push(`browser_docs_write blocks[${index}].blank must be true when present`)
    if (block.page_break !== undefined && block.page_break !== true) errors.push(`browser_docs_write blocks[${index}].page_break must be true when present`)
    if (block.horizontal_line !== undefined && block.horizontal_line !== true) errors.push(`browser_docs_write blocks[${index}].horizontal_line must be true when present`)
    const presentKinds = [
      block.text !== undefined ? 'text' : undefined,
      block.runs !== undefined ? 'runs' : undefined,
      block.items !== undefined ? 'items' : undefined,
      block.blank === true ? 'blank:true' : undefined,
      block.page_break === true ? 'page_break:true' : undefined,
      block.horizontal_line === true ? 'horizontal_line:true' : undefined,
    ].filter(Boolean)
    if (presentKinds.length > 1) {
      const listed = presentKinds.length === 2
        ? `both "${presentKinds[0]}" and "${presentKinds[1]}"`
        : presentKinds.map(kind => `"${kind}"`).join(', ')
      errors.push(`browser_docs_write blocks[${index}] has ${listed}; it must contain exactly one of text, runs, items, blank:true, page_break:true, or horizontal_line:true — remove the extra key(s)`)
      continue
    }
    if (presentKinds.length === 0) {
      errors.push(`browser_docs_write blocks[${index}] must contain exactly one of text, runs, items, blank:true, page_break:true, or horizontal_line:true. Put paragraph_style and other defaults in the SAME block as runs: {"paragraph_style":"Subtitle","runs":[{"text":"date"}]}; a formatting-only block is invalid. Other examples: {"text":"Section One","paragraph_style":"Heading 1"} or {"blank":true}`)
      continue
    }
    if (block.blank === true || block.page_break === true || block.horizontal_line === true) {
      const kind = block.blank === true ? 'blank' : block.page_break === true ? 'page_break' : 'horizontal_line'
      if (Object.keys(block).some(key => key !== kind)) errors.push(`browser_docs_write blocks[${index}] ${kind} cannot have text, list, or formatting attributes`)
      continue
    }
    validateFormat(block, `browser_docs_write blocks[${index}]`)
    if (block.text !== undefined) {
      if (typeof block.text !== 'string' || block.text.trim().length === 0 || /[\r\n]/u.test(block.text)) {
        errors.push(`browser_docs_write blocks[${index}].text must be one non-empty single-line paragraph`)
      } else {
        totalChars += block.text.length
      }
      if (block.list !== undefined) errors.push(`browser_docs_write blocks[${index}] paragraph text cannot have a list type`)
    } else if (block.runs !== undefined) {
      if (block.list !== undefined) errors.push(`browser_docs_write blocks[${index}] inline runs cannot have a list type`)
      if (!Array.isArray(block.runs) || block.runs.length === 0 || block.runs.length > 100) {
        errors.push(`browser_docs_write blocks[${index}].runs must contain 1 to 100 runs`)
      } else {
        let allRunTextsValid = true
        for (const [runIndex, run] of block.runs.entries()) {
          const path = `browser_docs_write blocks[${index}].runs[${runIndex}]`
          if (!isRecord(run)) {
            errors.push(`${path} must be an object`)
            allRunTextsValid = false
            continue
          }
          const runAllowed = new Set(['text', 'font_size', 'font', 'bold', 'italic', 'underline', 'color', 'highlight'])
          collectUnknown(path, run, runAllowed)
          if (typeof run.text !== 'string' || run.text.length === 0 || /[\r\n]/u.test(run.text)) {
            errors.push(`${path}.text must be one non-empty single-line string`)
            allRunTextsValid = false
          } else {
            totalChars += run.text.length
          }
          validateFormat(run, path, false)
        }
        if (allRunTextsValid && block.runs.map(run => run.text).join('').trim().length === 0) {
          errors.push(`browser_docs_write blocks[${index}].runs must contain non-whitespace text; use {"blank":true} for an empty paragraph`)
        }
      }
    } else {
      if (!['numbered', 'bulleted', 'checklist'].includes(block.list)) errors.push(`browser_docs_write blocks[${index}].list must be numbered, bulleted, or checklist`)
      if (block.paragraph_style !== undefined) errors.push(`browser_docs_write blocks[${index}] list groups cannot set paragraph_style`)
      if (!Array.isArray(block.items) || block.items.length === 0 || block.items.length > 100) {
        errors.push(`browser_docs_write blocks[${index}].items must contain 1 to 100 items`)
      } else {
        for (const [itemIndex, item] of block.items.entries()) {
          const path = `browser_docs_write blocks[${index}].items[${itemIndex}]`
          const structured = block.list === 'checklist' && isRecord(item)
          if (structured && (Object.keys(item).some(key => !['text', 'checked'].includes(key)) || (item.checked !== undefined && typeof item.checked !== 'boolean'))) {
            errors.push(`${path} accepts only text and an optional boolean checked state`)
          }
          const text = structured ? item.text : item
          if (typeof text !== 'string' || text.trim().length === 0 || text.length > 1000 || /[\r\n]/u.test(text)) {
            errors.push(`${path} must be one non-empty single-line string of at most 1000 characters${block.list === 'checklist' ? ' or a {text,checked} object' : ''}`)
          } else {
            totalChars += text.length
          }
        }
        totalChars += block.items.length - 1
      }
    }
  }
  if (totalChars > 20_000) errors.push('browser_docs_write blocks contain more than 20000 characters')
  if (errors.length > 0) {
    throw new Error(formatValidationErrors('browser_docs_write', errors, example))
  }
}

function escapeTableHtml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function escapeTableCellHtml(value) {
  return escapeTableHtml(value)
    .replace(/^ +| +$/gu, match => '&nbsp;'.repeat(match.length))
    .replace(/ {2,}/gu, match => ` ${'&nbsp;'.repeat(match.length - 1)}`)
}

function tableStyleMatches(rule, row, column) {
  const rowMatch = rule.row !== undefined ? rule.row === row : rule.rows ? rule.rows.includes(row) : true
  if (!rowMatch) return false
  return rule.column !== undefined ? rule.column === column : rule.columns ? rule.columns.includes(column) : true
}

function buildDocsTableCreateHtml(request) {
  const anchorByCoord = new Map()
  const covered = new Set()
  for (const merge of request.merges ?? []) {
    anchorByCoord.set(`${merge.row}:${merge.column}`, merge)
    for (let r = merge.row; r < merge.row + merge.rowspan; r += 1) {
      for (let c = merge.column; c < merge.column + merge.colspan; c += 1) {
        if (r !== merge.row || c !== merge.column) covered.add(`${r}:${c}`)
      }
    }
  }
  const rules = request.styles ?? []
  const textRows = []
  const htmlRows = []
  for (let row = 1; row <= request.rows; row += 1) {
    const rowCells = []
    const rowTexts = []
    for (let column = 1; column <= request.columns; column += 1) {
      const key = `${row}:${column}`
      if (covered.has(key)) continue
      const merge = anchorByCoord.get(key)
      const style = {}
      for (const rule of rules) {
        if (!tableStyleMatches(rule, row, column)) continue
        for (const attribute of DOCS_TABLE_CREATE_STYLE_ATTRIBUTES) {
          if (rule[attribute] !== undefined) style[attribute] = rule[attribute]
        }
      }
      const cellText = request.values?.[row - 1]?.[column - 1] ?? ''
      rowTexts.push(cellText)
      const attrs = []
      const colspan = merge?.colspan ?? 1
      const rowspan = merge?.rowspan ?? 1
      if (colspan > 1) attrs.push(`colspan="${colspan}"`)
      if (rowspan > 1) attrs.push(`rowspan="${rowspan}"`)
      const tdStyle = `border:1px solid #000000;padding:5px;vertical-align:top${style.cell_background ? `;background-color:${style.cell_background}` : ''}`
      attrs.push(`style="${tdStyle}"`)
      const spanDecls = []
      if (cellText) {
        if (style.font !== undefined) {
          const cssFont = /^[a-zA-Z0-9_-]+$/u.test(style.font) ? style.font : `'${style.font.replaceAll("'", "\\'")}'`
          spanDecls.push(`font-family:${cssFont}`)
        }
        if (style.font_size !== undefined) spanDecls.push(`font-size:${style.font_size}pt`)
        if (style.bold === true) spanDecls.push('font-weight:700')
        else if (style.bold === false) spanDecls.push('font-weight:400')
        if (style.italic === true) spanDecls.push('font-style:italic')
        else if (style.italic === false) spanDecls.push('font-style:normal')
        if (style.underline === true) spanDecls.push('text-decoration:underline')
        else if (style.underline === false) spanDecls.push('text-decoration:none')
        if (style.color !== undefined) spanDecls.push(`color:${style.color}`)
        if (style.highlight !== undefined && style.highlight !== 'none') spanDecls.push(`background-color:${style.highlight}`)
      }
      const escaped = escapeTableCellHtml(cellText)
      const content = spanDecls.length > 0 ? `<span style="${escapeTableHtml(spanDecls.join(';'))}">${escaped}</span>` : escaped
      rowCells.push(`<td ${attrs.join(' ')}><p style="margin:0;padding:0">${content}</p></td>`)
    }
    textRows.push(rowTexts.join('\t'))
    htmlRows.push(`<tr>${rowCells.join('')}</tr>`)
  }
  return {
    html: `<table style="border-collapse:collapse;width:100%"><tbody>${htmlRows.join('')}</tbody></table>`,
    text: textRows.join('\n'),
  }
}

const SHEETS_VALUE_MAX_CHARS = 10_000
const SHEETS_NAME_MAX_CHARS = 100
const SHEETS_MAX_COL = 18_278 // ZZZ
const SHEETS_MAX_ROW = 10_000_000

function normalizeGoogleRenameArgs(args) {
  if (!isRecord(args)) throw new Error('browser_google_rename arguments must be an object')
  rejectUnknownArguments('browser_google_rename', args, ['title'])
  if (typeof args.title !== 'string' || args.title.trim().length === 0 || args.title.length > 200) {
    throw new Error('browser_google_rename title must be a non-empty string of at most 200 characters')
  }
  return { title: args.title.trim() }
}

function normalizeSheetsCellRef(raw, label = 'browser_sheets_edit_cell cell') {
  if (typeof raw !== 'string') {
    throw new Error(`${label} must be an A1 cell string (got ${describeReceivedValue(raw)})`)
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) throw new Error(`${label} must be a non-empty A1 cell address (e.g. "B5")`)
  if (trimmed.includes('!')) {
    throw new Error(`${label} must not include a sheet prefix ("!"): pass the tab name in "sheet" and the A1 address in "cell", e.g. {"sheet":"Sheet2","cell":"B5"}`)
  }
  if (trimmed.includes(':')) {
    throw new Error(`${label} targets one single cell (e.g. "B5"), not a range`)
  }
  const match = /^([A-Za-z]{1,3})([1-9][0-9]{0,7})$/u.exec(trimmed)
  if (!match) {
    throw new Error(`${label} must be a valid A1 cell address like "A1" or "AA12" (got ${JSON.stringify(raw)})`)
  }
  const colLetters = match[1].toUpperCase()
  let col = 0
  for (let i = 0; i < colLetters.length; i += 1) col = col * 26 + (colLetters.charCodeAt(i) - 64)
  const row = Number(match[2])
  if (col < 1 || col > SHEETS_MAX_COL || !Number.isSafeInteger(row) || row < 1 || row > SHEETS_MAX_ROW) {
    throw new Error(`${label} is out of Google Sheets A1 bounds (A1..ZZZ10000000)`)
  }
  return `${colLetters}${row}`
}

function normalizeSheetsEditCellArgs(args) {
  const example = '{"cell":"B5","value":"=SUM(B2:B4)"}'
  if (!isRecord(args)) {
    throw new Error(formatValidationErrors('browser_sheets_edit_cell', ['browser_sheets_edit_cell arguments must be an object'], example))
  }
  const allowed = ['cell', 'value', 'sheet']
  const errors = []
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) errors.push(unknownArgumentMessage('browser_sheets_edit_cell', key, allowed))
  }
  let cell
  try {
    cell = normalizeSheetsCellRef(args.cell, 'browser_sheets_edit_cell cell')
  } catch (error) {
    errors.push(error.message)
  }
  if (typeof args.value !== 'string') {
    errors.push(`browser_sheets_edit_cell value must be a string (got ${describeReceivedValue(args.value)}; pass numbers/booleans as strings, e.g. "42", or "" to clear)`)
  } else if (args.value.length > SHEETS_VALUE_MAX_CHARS) {
    errors.push(`browser_sheets_edit_cell value must be at most ${SHEETS_VALUE_MAX_CHARS} characters`)
  }
  let sheet
  if (args.sheet !== undefined) {
    if (typeof args.sheet !== 'string' || args.sheet.trim().length === 0 || args.sheet.length > SHEETS_NAME_MAX_CHARS || /[\u0000-\u001f\u007f]/u.test(args.sheet)) {
      errors.push(`browser_sheets_edit_cell sheet must be a non-empty single-line string of at most ${SHEETS_NAME_MAX_CHARS} characters`)
    } else {
      sheet = args.sheet.trim()
    }
  }
  if (errors.length > 0) {
    throw new Error(formatValidationErrors('browser_sheets_edit_cell', errors, example))
  }
  return {
    cell,
    value: args.value,
    ...(sheet !== undefined ? { sheet } : {}),
  }
}

function normalizeSheetsOptionalName(raw, toolName, errors) {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > SHEETS_NAME_MAX_CHARS || /[\u0000-\u001f\u007f]/u.test(raw)) {
    errors.push(`${toolName} sheet must be a non-empty single-line string of at most ${SHEETS_NAME_MAX_CHARS} characters`)
    return undefined
  }
  return raw.trim()
}

function normalizeSheetsRangeRef(raw, label) {
  if (typeof raw !== 'string') throw new Error(`${label} must be an A1 cell or range string (e.g. "A1:D20")`)
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.includes('!')) {
    throw new Error(`${label} must not include a sheet prefix ("!"): pass the tab name in "sheet"`)
  }
  const colon = trimmed.indexOf(':')
  if (colon < 0) return normalizeSheetsCellRef(trimmed, label)
  if (trimmed.indexOf(':', colon + 1) >= 0) {
    throw new Error(`${label} ${JSON.stringify(raw)} is not a valid A1 range (e.g. "A1:D20")`)
  }
  const start = normalizeSheetsCellRef(trimmed.slice(0, colon), label)
  const end = normalizeSheetsCellRef(trimmed.slice(colon + 1), label)
  return `${start}:${end}`
}

function normalizeSheetsReadArgs(args) {
  const example = { sheet: 'Sheet1', range: 'A1:F20', include: 'values' }
  if (!isRecord(args)) {
    throw new Error(formatValidationErrors('browser_sheets_read', ['arguments must be an object'], example))
  }
  rejectUnknownArguments('browser_sheets_read', args, ['sheet', 'range', 'include', 'max_rows', 'max_cols', 'row_offset', 'col_offset'])
  const errors = []
  const sheet = normalizeSheetsOptionalName(args.sheet, 'browser_sheets_read', errors)
  let range
  if (args.range !== undefined) {
    try {
      range = normalizeSheetsRangeRef(args.range, 'browser_sheets_read range')
    } catch (error) {
      errors.push(error.message)
    }
  }
  const include = args.include ?? 'values'
  if (!['values', 'formulas', 'both'].includes(include)) {
    errors.push('browser_sheets_read include must be values, formulas, or both')
  }
  if (args.max_rows !== undefined && (!Number.isInteger(args.max_rows) || args.max_rows < 1 || args.max_rows > 500)) {
    errors.push('browser_sheets_read max_rows must be an integer from 1 to 500')
  }
  if (args.max_cols !== undefined && (!Number.isInteger(args.max_cols) || args.max_cols < 1 || args.max_cols > 52)) {
    errors.push('browser_sheets_read max_cols must be an integer from 1 to 52')
  }
  if (args.row_offset !== undefined && (!Number.isSafeInteger(args.row_offset) || args.row_offset < 0)) {
    errors.push('browser_sheets_read row_offset must be a non-negative integer')
  }
  if (args.col_offset !== undefined && (!Number.isSafeInteger(args.col_offset) || args.col_offset < 0)) {
    errors.push('browser_sheets_read col_offset must be a non-negative integer')
  }
  if (errors.length > 0) {
    throw new Error(formatValidationErrors('browser_sheets_read', errors, example))
  }
  return {
    ...(sheet !== undefined ? { sheet } : {}),
    ...(range !== undefined ? { range } : {}),
    include,
    ...(args.max_rows !== undefined ? { max_rows: args.max_rows } : {}),
    ...(args.max_cols !== undefined ? { max_cols: args.max_cols } : {}),
    ...(args.row_offset !== undefined ? { row_offset: args.row_offset } : {}),
    ...(args.col_offset !== undefined ? { col_offset: args.col_offset } : {}),
  }
}

function parseValidatedCellCoords(cellRef) {
  const match = /^([A-Z]{1,3})([1-9][0-9]*)$/u.exec(cellRef)
  let col = 0
  for (let i = 0; i < match[1].length; i += 1) col = col * 26 + (match[1].charCodeAt(i) - 64)
  return { col, row: Number(match[2]) }
}

function normalizeSheetsWriteRangeArgs(args) {
  const example = { start_cell: 'A1', values: [['Item', 'Qty'], ['Apples', '4']] }
  if (!isRecord(args)) {
    throw new Error(formatValidationErrors('browser_sheets_write_range', ['arguments must be an object'], example))
  }
  rejectUnknownArguments('browser_sheets_write_range', args, ['sheet', 'start_cell', 'values', 'edits'])
  const errors = []
  const sheet = normalizeSheetsOptionalName(args.sheet, 'browser_sheets_write_range', errors)
  const hasStart = args.start_cell !== undefined
  const hasValues = args.values !== undefined
  const hasEdits = args.edits !== undefined
  if ((hasStart || hasValues) && hasEdits) {
    errors.push('Provide either {start_cell, values} OR {edits}, never both')
  } else if (!hasStart && !hasValues && !hasEdits) {
    errors.push('Provide either {start_cell, values} OR {edits}')
  } else if (hasStart !== hasValues) {
    errors.push('Matrix writes require both start_cell and values')
  }

  let startCell
  let normalizedValues
  let normalizedEdits

  if (hasStart && hasValues && !hasEdits) {
    try {
      startCell = normalizeSheetsCellRef(args.start_cell, 'browser_sheets_write_range start_cell')
    } catch (error) {
      errors.push(error.message)
    }
    if (!Array.isArray(args.values) || args.values.length === 0 || args.values.length > 200) {
      errors.push('browser_sheets_write_range values must be a non-empty array of 1..200 rows')
    } else {
      const width = Array.isArray(args.values[0]) ? args.values[0].length : 0
      if (width < 1 || width > 50) {
        errors.push('Each row in values must be an array of 1..50 string cells')
      } else {
        if (args.values.length * width > 2000) {
          errors.push(`values matrix has ${args.values.length * width} cells (maximum 2000)`)
        }
        if (startCell) {
          const origin = parseValidatedCellCoords(startCell)
          if (origin.col + width - 1 > SHEETS_MAX_COL || origin.row + args.values.length - 1 > SHEETS_MAX_ROW) {
            errors.push('write_range matrix extends past maximum spreadsheet bounds (ZZZ10000000)')
          }
        }
        normalizedValues = []
        for (let r = 0; r < args.values.length; r += 1) {
          const row = args.values[r]
          if (!Array.isArray(row) || row.length !== width) {
            errors.push(`values row ${r} must have length ${width} to keep a rectangular range`)
            break
          }
          const outRow = []
          for (let c = 0; c < width; c += 1) {
            if (typeof row[c] !== 'string') {
              errors.push(`values[${r}][${c}] must be a string (got ${describeReceivedValue(row[c])})`)
              break
            }
            if (row[c].length > SHEETS_VALUE_MAX_CHARS) {
              errors.push(`values[${r}][${c}] exceeds ${SHEETS_VALUE_MAX_CHARS} characters`)
              break
            }
            outRow.push(row[c].replace(/\r\n?/gu, '\n'))
          }
          if (outRow.length !== width) break
          normalizedValues.push(outRow)
        }
      }
    }
  } else if (hasEdits && !hasStart && !hasValues) {
    if (!Array.isArray(args.edits) || args.edits.length === 0 || args.edits.length > 200) {
      errors.push('browser_sheets_write_range edits must be a non-empty array of 1..200 {cell, value} objects')
    } else {
      const seen = new Set()
      normalizedEdits = []
      for (let i = 0; i < args.edits.length; i += 1) {
        const entry = args.edits[i]
        if (!isRecord(entry)) {
          errors.push(`edits[${i}] must be a {cell, value} object`)
          break
        }
        rejectUnknownArguments(`browser_sheets_write_range edits[${i}]`, entry, ['cell', 'value'])
        let cell
        try {
          cell = normalizeSheetsCellRef(entry.cell, `browser_sheets_write_range edits[${i}].cell`)
        } catch (error) {
          errors.push(error.message)
          continue
        }
        if (seen.has(cell)) {
          errors.push(`Duplicate cell target ${cell} in edits`)
          continue
        }
        seen.add(cell)
        if (typeof entry.value !== 'string') {
          errors.push(`edits[${i}].value must be a string (got ${describeReceivedValue(entry.value)})`)
          continue
        }
        if (entry.value.length > SHEETS_VALUE_MAX_CHARS) {
          errors.push(`edits[${i}].value exceeds ${SHEETS_VALUE_MAX_CHARS} characters`)
          continue
        }
        normalizedEdits.push({ cell, value: entry.value.replace(/\r\n?/gu, '\n') })
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(formatValidationErrors('browser_sheets_write_range', errors, example))
  }
  return {
    ...(sheet !== undefined ? { sheet } : {}),
    ...(startCell !== undefined ? { start_cell: startCell, values: normalizedValues } : { edits: normalizedEdits }),
  }
}

const SHEETS_FORMAT_BORDER_STYLES = ['solid', 'solid_medium', 'solid_thick', 'dashed', 'dotted', 'double', 'none']
const SHEETS_FORMAT_BORDER_SIDES = ['all', 'outer', 'inner', 'top', 'bottom', 'left', 'right']
const SHEETS_FORMAT_MERGE_MODES = ['merge_all', 'merge_horizontal', 'merge_vertical', 'unmerge']
const SHEETS_FORMAT_EDIT_KEYS = [
  'range', 'bold', 'italic', 'strikethrough', 'underline', 'font', 'font_size',
  'color', 'fill', 'align', 'valign', 'wrap', 'number_format', 'borders', 'merge',
]

function colLettersToNumValidated(letters) {
  let col = 0
  for (let i = 0; i < letters.length; i += 1) col = col * 26 + (letters.charCodeAt(i) - 64)
  return col
}

function normalizeSheetsTargetRef(raw, label = 'browser_sheets_format range') {
  if (typeof raw !== 'string') throw new Error(`${label} must be an A1 cell, range, row range (e.g. "1:1"), or column range (e.g. "A:D")`)
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.includes('!')) {
    throw new Error(`${label} must not include a sheet prefix ("!"): pass the tab name in "sheet"`)
  }
  const rowRange = /^([1-9][0-9]{0,7}):([1-9][0-9]{0,7})$/u.exec(trimmed)
  if (rowRange) {
    const r1 = Number(rowRange[1])
    const r2 = Number(rowRange[2])
    if (!Number.isSafeInteger(r1) || !Number.isSafeInteger(r2) || r1 < 1 || r2 < 1 || r1 > SHEETS_MAX_ROW || r2 > SHEETS_MAX_ROW) {
      throw new Error(`${label} row range ${JSON.stringify(raw)} is out of spreadsheet bounds (1..${SHEETS_MAX_ROW})`)
    }
    return { canonical: `${Math.min(r1, r2)}:${Math.max(r1, r2)}`, kind: 'row_range' }
  }
  const colRange = /^([A-Za-z]{1,3}):([A-Za-z]{1,3})$/u.exec(trimmed)
  if (colRange) {
    const c1s = colRange[1].toUpperCase()
    const c2s = colRange[2].toUpperCase()
    const c1 = colLettersToNumValidated(c1s)
    const c2 = colLettersToNumValidated(c2s)
    if (c1 < 1 || c2 < 1 || c1 > SHEETS_MAX_COL || c2 > SHEETS_MAX_COL) {
      throw new Error(`${label} column range ${JSON.stringify(raw)} is out of spreadsheet bounds (A..ZZZ)`)
    }
    return { canonical: c1 <= c2 ? `${c1s}:${c2s}` : `${c2s}:${c1s}`, kind: 'col_range' }
  }
  const colon = trimmed.indexOf(':')
  if (colon < 0) {
    return { canonical: normalizeSheetsCellRef(trimmed, label), kind: 'cell' }
  }
  if (trimmed.indexOf(':', colon + 1) >= 0) {
    throw new Error(`${label} ${JSON.stringify(raw)} is not a valid A1 range`)
  }
  const start = normalizeSheetsCellRef(trimmed.slice(0, colon), label)
  const end = normalizeSheetsCellRef(trimmed.slice(colon + 1), label)
  return { canonical: `${start}:${end}`, kind: 'range' }
}

function normalizeSheetsFormatArgs(args) {
  const example = { edits: [{ range: 'A1:D1', bold: true, fill: '#1f4e79', color: '#ffffff' }] }
  if (!isRecord(args)) {
    throw new Error(formatValidationErrors('browser_sheets_format', ['arguments must be an object'], example))
  }
  rejectUnknownArguments('browser_sheets_format', args, ['sheet', 'edits'])
  const errors = []
  const sheet = normalizeSheetsOptionalName(args.sheet, 'browser_sheets_format', errors)
  if (!Array.isArray(args.edits) || args.edits.length === 0 || args.edits.length > 50) {
    errors.push('browser_sheets_format edits must be a non-empty array of 1..50 format edit objects')
  }
  const normalizedEdits = []
  if (Array.isArray(args.edits) && args.edits.length > 0 && args.edits.length <= 50) {
    for (let i = 0; i < args.edits.length; i += 1) {
      const edit = args.edits[i]
      if (!isRecord(edit)) {
        errors.push(`edits[${i}] must be an object`)
        continue
      }
      rejectUnknownArguments(`browser_sheets_format edits[${i}]`, edit, SHEETS_FORMAT_EDIT_KEYS)
      let target
      try {
        target = normalizeSheetsTargetRef(edit.range, `browser_sheets_format edits[${i}].range`)
      } catch (error) {
        errors.push(error.message)
        continue
      }
      const attrKeys = Object.keys(edit).filter(k => k !== 'range' && edit[k] !== undefined)
      if (attrKeys.length === 0) {
        errors.push(`edits[${i}] must specify at least one formatting attribute alongside range`)
        continue
      }
      const normalized = { range: target.canonical }
      for (const boolAttr of ['bold', 'italic', 'strikethrough', 'underline']) {
        if (edit[boolAttr] !== undefined) {
          if (typeof edit[boolAttr] !== 'boolean') errors.push(`edits[${i}].${boolAttr} must be a boolean`)
          else normalized[boolAttr] = edit[boolAttr]
        }
      }
      if (edit.font !== undefined) {
        if (typeof edit.font !== 'string' || edit.font.trim().length === 0 || edit.font.length > SHEETS_NAME_MAX_CHARS) {
          errors.push(`edits[${i}].font must be a non-empty string of at most ${SHEETS_NAME_MAX_CHARS} characters`)
        } else {
          normalized.font = edit.font.trim()
        }
      }
      if (edit.font_size !== undefined) {
        if (!Number.isInteger(edit.font_size) || edit.font_size < 1 || edit.font_size > 400) {
          errors.push(`edits[${i}].font_size must be an integer from 1 to 400`)
        } else {
          normalized.font_size = edit.font_size
        }
      }
      if (edit.color !== undefined) {
        if (typeof edit.color !== 'string' || !/^#[0-9a-fA-F]{6}$/u.test(edit.color.trim())) {
          errors.push(`edits[${i}].color must be a 6-digit hex color like "#112233"`)
        } else {
          normalized.color = edit.color.trim().toLowerCase()
        }
      }
      if (edit.fill !== undefined) {
        if (typeof edit.fill !== 'string' || (!/^#[0-9a-fA-F]{6}$/u.test(edit.fill.trim()) && edit.fill.trim().toLowerCase() !== 'none')) {
          errors.push(`edits[${i}].fill must be a 6-digit hex color like "#e8f0fe" or "none"`)
        } else {
          normalized.fill = edit.fill.trim().toLowerCase()
        }
      }
      if (edit.align !== undefined) {
        if (!['left', 'center', 'right'].includes(edit.align)) errors.push(`edits[${i}].align must be left, center, or right`)
        else normalized.align = edit.align
      }
      if (edit.valign !== undefined) {
        if (!['top', 'middle', 'bottom'].includes(edit.valign)) errors.push(`edits[${i}].valign must be top, middle, or bottom`)
        else normalized.valign = edit.valign
      }
      if (edit.wrap !== undefined) {
        if (!['overflow', 'wrap', 'clip'].includes(edit.wrap)) errors.push(`edits[${i}].wrap must be overflow, wrap, or clip`)
        else normalized.wrap = edit.wrap
      }
      if (edit.number_format !== undefined) {
        if (typeof edit.number_format !== 'string' || edit.number_format.trim().length === 0 || edit.number_format.length > 100 || /[\u0000-\u001f\u007f]/u.test(edit.number_format)) {
          errors.push(`edits[${i}].number_format must be a non-empty single-line string (preset or custom format) of at most 100 chars`)
        } else {
          normalized.number_format = edit.number_format.trim()
        }
      }
      if (edit.borders !== undefined) {
        if (!isRecord(edit.borders)) {
          errors.push(`edits[${i}].borders must be an object`)
        } else {
          rejectUnknownArguments(`browser_sheets_format edits[${i}].borders`, edit.borders, ['style', 'color', 'sides'])
          const bOut = {}
          if (edit.borders.style !== undefined) {
            if (!SHEETS_FORMAT_BORDER_STYLES.includes(edit.borders.style)) errors.push(`edits[${i}].borders.style must be one of ${SHEETS_FORMAT_BORDER_STYLES.join(', ')}`)
            else bOut.style = edit.borders.style
          }
          if (edit.borders.color !== undefined) {
            if (typeof edit.borders.color !== 'string' || !/^#[0-9a-fA-F]{6}$/u.test(edit.borders.color.trim())) errors.push(`edits[${i}].borders.color must be a 6-digit hex color`)
            else bOut.color = edit.borders.color.trim().toLowerCase()
          }
          if (edit.borders.sides !== undefined) {
            if (!Array.isArray(edit.borders.sides) || edit.borders.sides.length === 0 || edit.borders.sides.some(s => !SHEETS_FORMAT_BORDER_SIDES.includes(s))) {
              errors.push(`edits[${i}].borders.sides must be a non-empty subset of ${SHEETS_FORMAT_BORDER_SIDES.join(', ')}`)
            } else {
              bOut.sides = [...new Set(edit.borders.sides)]
            }
          }
          if (Object.keys(bOut).length === 0) bOut.style = 'solid'
          normalized.borders = bOut
        }
      }
      if (edit.merge !== undefined) {
        if (!SHEETS_FORMAT_MERGE_MODES.includes(edit.merge)) {
          errors.push(`edits[${i}].merge must be one of ${SHEETS_FORMAT_MERGE_MODES.join(', ')}`)
        } else if (target.kind === 'row_range' || target.kind === 'col_range') {
          errors.push(`edits[${i}].merge requires an A1 range (e.g. "A1:C1"), not a full row/column range`)
        } else {
          normalized.merge = edit.merge
        }
      }
      normalizedEdits.push(normalized)
    }
  }

  if (errors.length > 0) {
    throw new Error(formatValidationErrors('browser_sheets_format', errors, example))
  }
  return {
    ...(sheet !== undefined ? { sheet } : {}),
    edits: normalizedEdits,
  }
}

const SHEETS_STRUCTURE_OPERATIONS = [
  'insert_rows',
  'delete_rows',
  'resize_rows',
  'insert_columns',
  'delete_columns',
  'resize_columns',
  'switch_sheet',
  'add_sheet',
  'rename_sheet',
  'duplicate_sheet',
  'delete_sheet',
  'freeze',
]

function parseColumnIndexOrLetters(raw, label, errors) {
  if (Number.isInteger(raw)) {
    if (raw < 1 || raw > SHEETS_MAX_COL) errors.push(`${label} must be an integer 1..${SHEETS_MAX_COL} or column letters "A".."ZZZ"`)
    return raw
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (/^[A-Za-z]{1,3}$/u.test(trimmed)) {
      const col = colLettersToNumValidated(trimmed.toUpperCase())
      if (col >= 1 && col <= SHEETS_MAX_COL) return col
    }
    if (/^[1-9][0-9]*$/u.test(trimmed)) {
      const n = Number(trimmed)
      if (n >= 1 && n <= SHEETS_MAX_COL) return n
    }
  }
  errors.push(`${label} must be a positive column index or A..ZZZ column letters (got ${describeReceivedValue(raw)})`)
  return undefined
}

function normalizeRequiredTabName(raw, fieldName, toolName, errors) {
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > SHEETS_NAME_MAX_CHARS || /[\u0000-\u001f\u007f]/u.test(raw)) {
    errors.push(`${toolName} ${fieldName} must be a non-empty single-line string of at most ${SHEETS_NAME_MAX_CHARS} characters`)
    return undefined
  }
  return raw.trim()
}

function normalizeOptionalTabField(raw, fieldName, toolName, errors) {
  if (raw === undefined) return undefined
  return normalizeRequiredTabName(raw, fieldName, toolName, errors)
}

function normalizeSheetsStructureArgs(args) {
  const example = { operation: 'freeze', rows: 1 }
  if (!isRecord(args)) {
    throw new Error(formatValidationErrors('browser_sheets_structure', ['arguments must be an object'], example))
  }
  rejectUnknownArguments('browser_sheets_structure', args, [
    'operation', 'sheet', 'index', 'count', 'position', 'start', 'end', 'pixels', 'target_sheet', 'new_name', 'rows', 'columns',
  ])
  const errors = []
  const op = args.operation
  if (!SHEETS_STRUCTURE_OPERATIONS.includes(op)) {
    errors.push(`browser_sheets_structure operation must be one of: ${SHEETS_STRUCTURE_OPERATIONS.join(', ')}`)
    throw new Error(formatValidationErrors('browser_sheets_structure', errors, example))
  }

  const perOpAllowed = {
    insert_rows: ['operation', 'sheet', 'index', 'count', 'position'],
    delete_rows: ['operation', 'sheet', 'start', 'end'],
    resize_rows: ['operation', 'sheet', 'start', 'end', 'pixels'],
    insert_columns: ['operation', 'sheet', 'index', 'count', 'position'],
    delete_columns: ['operation', 'sheet', 'start', 'end'],
    resize_columns: ['operation', 'sheet', 'start', 'end', 'pixels'],
    switch_sheet: ['operation', 'target_sheet'],
    add_sheet: ['operation', 'new_name'],
    rename_sheet: ['operation', 'target_sheet', 'new_name'],
    duplicate_sheet: ['operation', 'target_sheet', 'new_name'],
    delete_sheet: ['operation', 'target_sheet'],
    freeze: ['operation', 'sheet', 'rows', 'columns'],
  }
  rejectUnknownArguments(`browser_sheets_structure (${op})`, args, perOpAllowed[op])

  const sheet = normalizeSheetsOptionalName(args.sheet, 'browser_sheets_structure', errors)
  const out = { operation: op, ...(sheet !== undefined ? { sheet } : {}) }

  if (op === 'insert_rows') {
    if (!Number.isInteger(args.index) || args.index < 1 || args.index > SHEETS_MAX_ROW) errors.push(`insert_rows index must be an integer 1..${SHEETS_MAX_ROW}`)
    const count = args.count ?? 1
    if (!Number.isInteger(count) || count < 1 || count > 50) errors.push('insert_rows count must be an integer from 1 to 50')
    const position = args.position ?? 'above'
    if (!['above', 'below'].includes(position)) errors.push('insert_rows position must be above or below')
    out.index = args.index
    out.count = count
    out.position = position
  } else if (op === 'delete_rows' || op === 'resize_rows') {
    if (!Number.isInteger(args.start) || args.start < 1 || args.start > SHEETS_MAX_ROW) errors.push(`${op} start must be an integer >= 1`)
    const end = args.end ?? args.start
    if (!Number.isInteger(end) || end < 1 || end > SHEETS_MAX_ROW) errors.push(`${op} end must be an integer >= start`)
    if (Number.isInteger(args.start) && Number.isInteger(end) && end < args.start) errors.push(`${op} end must be >= start`)
    if (op === 'delete_rows' && Number.isInteger(args.start) && Number.isInteger(end) && end - args.start + 1 > 500) {
      errors.push('delete_rows may delete at most 500 rows at once')
    }
    out.start = args.start
    out.end = end
    if (op === 'resize_rows') {
      if (!Number.isInteger(args.pixels) || args.pixels < 2 || args.pixels > 1000) errors.push('resize_rows pixels must be an integer from 2 to 1000')
      out.pixels = args.pixels
    }
  } else if (op === 'insert_columns') {
    const col = parseColumnIndexOrLetters(args.index, 'insert_columns index', errors)
    const count = args.count ?? 1
    if (!Number.isInteger(count) || count < 1 || count > 50) errors.push('insert_columns count must be an integer from 1 to 50')
    const position = args.position ?? 'left'
    if (!['left', 'right'].includes(position)) errors.push('insert_columns position must be left or right')
    out.index = col
    out.count = count
    out.position = position
  } else if (op === 'delete_columns' || op === 'resize_columns') {
    const startCol = parseColumnIndexOrLetters(args.start, `${op} start`, errors)
    const endCol = args.end === undefined ? startCol : parseColumnIndexOrLetters(args.end, `${op} end`, errors)
    if (startCol !== undefined && endCol !== undefined && endCol < startCol) errors.push(`${op} end must be >= start`)
    if (op === 'delete_columns' && startCol !== undefined && endCol !== undefined && endCol - startCol + 1 > 100) {
      errors.push('delete_columns may delete at most 100 columns at once')
    }
    out.start = startCol
    out.end = endCol
    if (op === 'resize_columns') {
      if (!Number.isInteger(args.pixels) || args.pixels < 2 || args.pixels > 1000) errors.push('resize_columns pixels must be an integer from 2 to 1000')
      out.pixels = args.pixels
    }
  } else if (op === 'switch_sheet') {
    const targetSheet = normalizeRequiredTabName(args.target_sheet, 'target_sheet', 'browser_sheets_structure', errors)
    if (targetSheet !== undefined) out.target_sheet = targetSheet
  } else if (op === 'add_sheet') {
    const newName = normalizeOptionalTabField(args.new_name, 'new_name', 'browser_sheets_structure', errors)
    if (newName !== undefined) out.new_name = newName
  } else if (op === 'rename_sheet') {
    const targetSheet = normalizeOptionalTabField(args.target_sheet, 'target_sheet', 'browser_sheets_structure', errors)
    const newName = normalizeRequiredTabName(args.new_name, 'new_name', 'browser_sheets_structure', errors)
    if (targetSheet !== undefined) out.target_sheet = targetSheet
    if (newName !== undefined) out.new_name = newName
  } else if (op === 'duplicate_sheet') {
    const targetSheet = normalizeOptionalTabField(args.target_sheet, 'target_sheet', 'browser_sheets_structure', errors)
    const newName = normalizeOptionalTabField(args.new_name, 'new_name', 'browser_sheets_structure', errors)
    if (targetSheet !== undefined) out.target_sheet = targetSheet
    if (newName !== undefined) out.new_name = newName
  } else if (op === 'delete_sheet') {
    const targetSheet = normalizeOptionalTabField(args.target_sheet, 'target_sheet', 'browser_sheets_structure', errors)
    if (targetSheet !== undefined) out.target_sheet = targetSheet
  } else if (op === 'freeze') {
    if (args.rows === undefined && args.columns === undefined) {
      errors.push('freeze requires rows (0..50) and/or columns (0..20)')
    }
    if (args.rows !== undefined) {
      if (!Number.isInteger(args.rows) || args.rows < 0 || args.rows > 50) errors.push('freeze rows must be an integer from 0 to 50')
      else out.rows = args.rows
    }
    if (args.columns !== undefined) {
      if (!Number.isInteger(args.columns) || args.columns < 0 || args.columns > 20) errors.push('freeze columns must be an integer from 0 to 20')
      else out.columns = args.columns
    }
  }

  if (errors.length > 0) {
    throw new Error(formatValidationErrors('browser_sheets_structure', errors, example))
  }
  return out
}

function normalizeSheetsFindReplaceArgs(args) {
  const example = { find: 'TBD', replace: 'Confirmed', replace_all: true, scope: 'active_sheet' }
  if (!isRecord(args)) {
    throw new Error(formatValidationErrors('browser_sheets_find_replace', ['arguments must be an object'], example))
  }
  rejectUnknownArguments('browser_sheets_find_replace', args, [
    'find', 'replace', 'replace_all', 'sheet', 'scope', 'range', 'match_case', 'entire_cell', 'search_formulas',
  ])
  const errors = []
  if (typeof args.find !== 'string' || args.find.length === 0 || args.find.length > SHEETS_VALUE_MAX_CHARS) {
    errors.push(`browser_sheets_find_replace find must be a non-empty string of at most ${SHEETS_VALUE_MAX_CHARS} characters`)
  }
  if (typeof args.replace !== 'string' || args.replace.length > SHEETS_VALUE_MAX_CHARS) {
    errors.push(`browser_sheets_find_replace replace must be a string (got ${describeReceivedValue(args.replace)})`)
  }
  const replaceAll = args.replace_all ?? false
  if (typeof replaceAll !== 'boolean') errors.push('browser_sheets_find_replace replace_all must be a boolean')
  const sheet = normalizeSheetsOptionalName(args.sheet, 'browser_sheets_find_replace', errors)
  const scope = args.scope ?? 'active_sheet'
  if (!['active_sheet', 'all_sheets', 'specific_range'].includes(scope)) {
    errors.push('browser_sheets_find_replace scope must be active_sheet, all_sheets, or specific_range')
  }
  let range
  if (scope === 'specific_range') {
    if (args.range === undefined) {
      errors.push('browser_sheets_find_replace requires range when scope is "specific_range"')
    } else {
      try {
        range = normalizeSheetsTargetRef(args.range, 'browser_sheets_find_replace range').canonical
      } catch (error) {
        errors.push(error.message)
      }
    }
  } else if (args.range !== undefined) {
    errors.push('browser_sheets_find_replace range is only valid when scope is "specific_range"')
  }
  for (const flag of ['match_case', 'entire_cell', 'search_formulas']) {
    if (args[flag] !== undefined && typeof args[flag] !== 'boolean') {
      errors.push(`browser_sheets_find_replace ${flag} must be a boolean`)
    }
  }

  if (errors.length > 0) {
    throw new Error(formatValidationErrors('browser_sheets_find_replace', errors, example))
  }
  return {
    find: args.find,
    replace: args.replace,
    replace_all: replaceAll,
    ...(sheet !== undefined ? { sheet } : {}),
    scope,
    ...(range !== undefined ? { range } : {}),
    match_case: args.match_case === true,
    entire_cell: args.entire_cell === true,
    search_formulas: args.search_formulas === true,
  }
}

export {
  CLICK_AT_VIEW_MODES,
  DOCS_ALIGN_VALUES,
  DOCS_FONT_MAX_CHARS,
  DOCS_FORMAT_MANY_ATTRIBUTES,
  DOCS_PARAGRAPH_STYLES,
  DOCS_TABLE_FORMAT_ATTRIBUTES,
  VIEW_MODES,
  assertBatchArgumentNames,
  buildDocsTableCreateHtml,
  checkedActionExpect,
  checkedDocsOccurrence,
  checkedView,
  isPositiveSafeInteger,
  isRecord,
  normalizeDocsAnchorArgs,
  normalizeDocsFormatAttributes,
  normalizeDocsTableArgs,
  normalizeGoogleRenameArgs,
  normalizeKeyChord,
  normalizeReadTextQuery,
  normalizeSheetsCellRef,
  normalizeSheetsEditCellArgs,
  normalizeSheetsFindReplaceArgs,
  normalizeSheetsFormatArgs,
  normalizeSheetsOptionalName,
  normalizeSheetsRangeRef,
  normalizeSheetsReadArgs,
  normalizeSheetsStructureArgs,
  normalizeSheetsTargetRef,
  normalizeSheetsWriteRangeArgs,
  normalizeWaitConditions,
  rejectUnknownArguments,
  selectPoint,
  validateDocsWriteBlocks,
}
