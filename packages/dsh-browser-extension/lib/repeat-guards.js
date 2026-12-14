/**
 * Repeat/loop guards and the Docs failure circuit, split out of index.js for
 * D1 (2026-11-16): a pure move with no behavior change. createCallGuard
 * fingerprints each call (canonicalJson) and refuses identical mutating
 * repeats past maxRepeatedCalls, identical observation repeats past
 * maxObservationRepeats, and unmodified navigation-key repeats past
 * maxNavigationRepeats; three consecutive failed Docs replacement attempts
 * open the DOCS_FAILURE_CIRCUIT for the rest of the turn. Fingerprints reset
 * with the session/user-message turn; internal continuation notices never
 * reset them. An effectful mutation also restarts the observation series, so a
 * long turn can keep watching a page that keeps changing. Browser accounting
 * uses bounded executor evidence, never model-facing prose. toolResultText and
 * noProgressResultText remain for existing consumers without that evidence.
 */

import { isRecord, normalizeKeyChord } from './validate.js'

const EVIDENCE_STATES = new Set(['changed', 'unchanged', 'unknown'])
const ACTION_STATUSES = new Set([
  'changed', 'unchanged', 'unknown', 'completed', 'already_applied', 'applied',
  'verified', 'unverified', 'unattempted', 'partial', 'failed', 'font_missing',
  'replaced_text', 'removed_text', 'renamed', 'selected', 'not_found',
])
const FAILED_STATUSES = new Set(['partial', 'failed', 'font_missing'])
const OK_STATUSES = new Set(['completed', 'already_applied', 'applied', 'verified', 'replaced_text', 'removed_text', 'renamed', 'selected', 'not_found'])
const FACT_KEYS = new Set(['attempted', 'ok', 'mutationPossible', 'observed', 'status', 'code', 'moved'])
const EVIDENCE_MAX_STEPS = 200

/** Validate a closed, text-free evidence shape. Missing is not malformed/unknown. */
export function normalizeBrowserEvidence(value) {
  if (value === undefined) return { state: 'absent' }
  const malformed = { state: 'malformed' }
  if (!isRecord(value) || value.version !== 1
    || Object.keys(value).some(key => !['version', 'action', 'steps'].includes(key))) return malformed
  const facts = input => {
    if (!isRecord(input) || Object.keys(input).some(key => !FACT_KEYS.has(key))
      || !EVIDENCE_STATES.has(input.observed)) return undefined
    const out = { observed: input.observed }
    for (const key of ['attempted', 'ok', 'mutationPossible', 'moved']) {
      if (!Object.hasOwn(input, key)) continue
      if (typeof input[key] !== 'boolean' && input[key] !== null) return undefined
      out[key] = input[key]
    }
    if (Object.hasOwn(input, 'status')) {
      if (!ACTION_STATUSES.has(input.status)) return undefined
      out.status = input.status
    }
    if (Object.hasOwn(input, 'code')) {
      if (typeof input.code !== 'string' || !/^[A-Z][A-Z0-9_]{1,79}$/u.test(input.code)) return undefined
      out.code = input.code
    }
    return out
  }
  const action = facts(value.action)
  if (!action) return malformed
  const evidence = { version: 1, action }
  if (Object.hasOwn(value, 'steps')) {
    if (!Array.isArray(value.steps) || value.steps.length === 0 || value.steps.length > EVIDENCE_MAX_STEPS) return malformed
    const steps = value.steps.map(facts)
    if (steps.some(step => !step)) return malformed
    evidence.steps = steps
  }
  return { state: 'valid', evidence }
}

/** Pick executor facts only: no labels, page text, expectation verdicts or images. */
export function browserResultEvidence(result) {
  const facts = raw => {
    if (!isRecord(raw)) return null
    const outcome = isRecord(raw.outcome) ? raw.outcome : {}
    const out = { observed: 'unknown' }
    for (const key of ['attempted', 'ok', 'mutationPossible']) {
      if (Object.hasOwn(outcome, key)) out[key] = outcome[key]
      else if (Object.hasOwn(raw, key)) out[key] = raw[key]
    }
    const status = raw.docs?.status ?? raw.sheets?.status ?? raw.google?.status ?? raw.table?.status ?? raw.drag?.status ?? raw.roleClick?.status ?? outcome.status ?? raw.status
    if (status !== undefined) out.status = status
    const code = raw.refused?.code ?? raw.error?.code ?? outcome.error?.code ?? raw.docs?.failure?.code ?? raw.sheets?.failure?.code ?? raw.google?.failure?.code ?? raw.table?.failure?.code ?? raw.roleClick?.failure?.code ?? raw.code
    if (code !== undefined) out.code = code
    if (raw.refused !== undefined) out.ok = false
    if (raw.batch?.ok !== undefined) out.ok = raw.batch.ok
    if (Object.hasOwn(raw, 'observed')) out.observed = raw.observed
    else if (raw.typed?.verified === false || raw.typed?.measured === 'none' || raw.drag?.status === 'unknown') out.observed = 'unknown'
    else if (typeof raw.changed === 'boolean') out.observed = raw.changed ? 'changed' : 'unchanged'
    // Scroll displacement is measured independently of screenshot/page text.
    if (raw.op === 'scroll' && Number.isFinite(raw.moved?.dx) && Number.isFinite(raw.moved?.dy)) {
      out.moved = Math.abs(raw.moved.dx) >= 1 || Math.abs(raw.moved.dy) >= 1
      if (!Object.hasOwn(raw, 'observed')) out.observed = out.moved ? 'changed' : 'unchanged'
    }
    return out
  }
  const evidence = { version: 1, action: facts(result) }
  const steps = result?.actions ?? result?.docs?.results ?? result?.sheets?.results ?? result?.table?.results ?? result?.points
  if (steps !== undefined) {
    // Do not truncate: dropping a failed/unknown tail could manufacture progress.
    evidence.steps = Array.isArray(steps) && steps.length <= EVIDENCE_MAX_STEPS ? steps.map(facts) : null
  }
  const normalized = normalizeBrowserEvidence(evidence)
  // A present invalid envelope must never fall back to prose or look absent.
  return normalized.state === 'valid' ? normalized.evidence : { version: 1, invalid: true }
}

/** Process evidence, not task success. Failure and measured change are independent. */
export function browserEvidenceOutcome(value) {
  const normalized = normalizeBrowserEvidence(value)
  if (normalized.state !== 'valid') return { state: normalized.state, failed: false, effectful: false, noEffect: false, observed: 'unknown' }
  const { action, steps = [] } = normalized.evidence
  const failed = [action, ...steps].some(item => item.ok === false || item.code !== undefined || FAILED_STATUSES.has(item.status))
  const observed = action.observed !== 'unknown' ? action.observed
    : steps.length > 0 && steps.some(item => item.observed === 'changed') ? 'changed'
      : steps.length > 0 && steps.every(item => item.observed === 'unchanged') ? 'unchanged' : 'unknown'
  const blocked = action.attempted === false || action.mutationPossible === false
  return {
    state: 'valid', failed, observed,
    actionOk: failed ? false : action.ok === true || OK_STATUSES.has(action.status) ? true : null,
    effectful: !failed && !blocked && observed === 'changed',
    noEffect: blocked || observed === 'unchanged',
    moved: action.moved === true,
    code: action.code ?? steps.find(item => item.code !== undefined)?.code,
  }
}

/**
 * Canonical JSON for a tool-call fingerprint. Object keys are sorted so
 * `{b:2,a:1}` and `{a:1,b:2}` fingerprint as the same call.
 * @param {unknown} value
 * @returns {string}
 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isRecord(value)) {
    const keys = Object.keys(value).filter(key => value[key] !== undefined).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  const json = JSON.stringify(value)
  return json === undefined ? 'null' : json
}

/**
 * Tools whose identical repeat is legitimate. These only observe, so repeating
 * one is how the agent watches a page change over time: a screenshot after an
 * async render, the same wait_for for text that appears late, a read_text after
 * scrolling. Counting those as loops blocked real work in the 2026-10-23 run —
 * `browser_screenshot {"detail":"fast"}` was refused at the third repeat while
 * the agent was verifying a Google Docs rename it had no other way to see.
 */
const OBSERVATION_TOOLS = new Set([
  'browser_screenshot', 'browser_read_text', 'browser_docs_read', 'browser_sheets_read',
  'browser_tabs', 'browser_places', 'browser_wait_for', 'browser_downloads',
])

/**
 * Unmodified keys that only move focus, dismiss a surface, or move a caret.
 * Keys that commit, destroy, select, or use any modifier keep the strict
 * allowance because repeating them can edit the document.
 */
const NAVIGATION_KEYS = new Set([
  'Escape', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown',
])

/**
 * @param {string} toolName
 * @param {unknown} args
 * @returns {boolean}
 */
function isObservationCall(toolName, args) {
  return OBSERVATION_TOOLS.has(toolName)
    || (toolName === 'browser_table' && isRecord(args) && args.action === 'read')
    || (toolName === 'browser_docs_table' && isRecord(args) && args.action === 'read')
    || (toolName === 'browser_find' && isRecord(args) && args.reveal !== true && args.scroll !== true)
}

/**
 * Whether a call is unmodified keyboard navigation. Composite chords and
 * explicit modifier arrays use the same normalization as tool execution.
 * @param {string} toolName
 * @param {unknown} args
 * @returns {boolean}
 */
function isNavigationKeyCall(toolName, args) {
  if (toolName !== 'browser_press_key' || !isRecord(args)) return false
  // A held, repeated, or explicitly down/up key is not plain caret movement:
  // it can edit the page, so it keeps the strict repeat allowance.
  if (args.hold_ms !== undefined || args.repeat !== undefined) return false
  if (args.action !== undefined && args.action !== 'press') return false
  try {
    const normalized = normalizeKeyChord(args.key, args.modifiers)
    return NAVIGATION_KEYS.has(normalized.key)
      && (normalized.modifiers === undefined || normalized.modifiers.length === 0)
  } catch {
    return false
  }
}

/**
 * Guard against runaway repeats. There is deliberately NO per-turn call limit:
 * a real task (compiling ten university prompts, renaming ten document tabs)
 * legitimately needs dozens of round trips, and refusing call 81 threw away the
 * turn's working state — in the 2026-10-23 run the user had to say "continue"
 * five times, and every continuation restarted from a state the model could only
 * describe in words instead of verify, which is what let the document get
 * corrupted.
 *
 * What remains is a correctness guard, not a budget: an *identical* mutating
 * call repeated past `maxRepeatedCalls` is a bug (a double click, a re-typed
 * paragraph), while an identical observation call is normal and gets the much
 * larger `maxObservationRepeats`. Fingerprints reset with the session/user-message
 * turn, and a different successful mutation starts a new repeat series.
 * @param {{maxRepeatedCalls?: number, maxObservationRepeats?: number, maxNavigationRepeats?: number, logEvent: (type: string, data: unknown, severity?: string) => void}} options
 * @returns {{setTurn: (turn: unknown) => void, beginCall: (toolName: string, args: unknown) => void, endCall: (toolName: string, args: unknown, error: Error|undefined, result: Record<string, any>|undefined) => void}}
 */
function createCallGuard(options) {
  const maxRepeats = Number.isFinite(Number(options.maxRepeatedCalls))
    ? Math.max(1, Math.floor(Number(options.maxRepeatedCalls)))
    : 3
  const maxObservationRepeats = Number.isFinite(Number(options.maxObservationRepeats))
    ? Math.max(maxRepeats, Math.floor(Number(options.maxObservationRepeats)))
    : 30
  const maxNavigationRepeats = Number.isFinite(Number(options.maxNavigationRepeats))
    ? Math.max(maxRepeats, Math.floor(Number(options.maxNavigationRepeats)))
    : 10
  let turn = null
  /** call count for logs only — nothing is refused on it */
  let calls = 0
  let docsFailures = 0
  /** @type {Map<string, number>} */
  let observationFingerprints = new Map()
  /** @type {Map<string, number>} */
  let mutationFingerprints = new Map()
  let lastMutationFingerprint
  let lastMutationSucceeded = false

  /**
   * Start counting a new session/user-message turn, resetting repeat state.
   * @param {unknown} nextTurn
   */
  const setTurn = nextTurn => {
    if (nextTurn === undefined || nextTurn === null) return
    const key = String(nextTurn)
    if (key === turn) return
    turn = key
    calls = 0
    docsFailures = 0
    observationFingerprints = new Map()
    mutationFingerprints = new Map()
    lastMutationFingerprint = undefined
    lastMutationSucceeded = false
  }

  const docsReplacementCall = toolName => toolName === 'browser_docs_replace'

  const semanticCall = (toolName, args) => {
    const record = isRecord(args) ? args : {}
    const singleton = Array.isArray(record.edits) && record.edits.length === 1 && isRecord(record.edits[0])
      ? record.edits[0] : undefined
    if (toolName === 'browser_docs_replace' && singleton !== undefined) {
      return { toolName: 'browser_docs_replace_text', args: { text: singleton.text, replacement: singleton.replacement } }
    }
    if (toolName === 'browser_docs_format' && singleton !== undefined) {
      return { toolName: 'browser_docs_format', args: singleton }
    }
    return { toolName, args }
  }

  /**
   * Count one tool invocation and fail an identical mutating repeat.
   * @param {string} toolName
   * @param {unknown} args
   */
  const beginCall = (toolName, args) => {
    calls += 1
    const observation = isObservationCall(toolName, args)
    const navigation = !observation && isNavigationKeyCall(toolName, args)
    const limit = observation ? maxObservationRepeats : navigation ? maxNavigationRepeats : maxRepeats
    const semantic = semanticCall(toolName, args)
    const fingerprint = `${semantic.toolName}\u0000${canonicalJson(semantic.args)}`
    if (!observation && lastMutationSucceeded && fingerprint !== lastMutationFingerprint) mutationFingerprints.clear()
    const fingerprints = observation ? observationFingerprints : mutationFingerprints
    const repeats = (fingerprints.get(fingerprint) ?? 0) + 1
    fingerprints.set(fingerprint, repeats)
    if (!observation) {
      lastMutationFingerprint = fingerprint
      lastMutationSucceeded = false
    }
    if (repeats > limit) {
      options.logEvent('tool.loop.detected', { turn, tool: toolName, semanticTool: semantic.toolName, repeats: repeats - 1, max: limit, observation, navigation, args: canonicalJson(args).slice(0, 400) }, 'warn')
      if (semantic.toolName === 'browser_docs_replace_text') {
        throw new Error(`LOOP_DETECTED — the same Google Docs replacement was already attempted ${limit} times this turn without progress. Do not switch replacement tools, batching modes, or targets. Stop and report the requested edit as blocked.`)
      }
      throw new Error(observation
        ? `LOOP_DETECTED — ${toolName} was already called ${limit} times this turn with identical arguments. Repeating the same observation cannot produce new information: pass different arguments (a different detail, offset, or wait condition), scroll or switch to the right tab first, or act on the page instead of observing it again.`
        : `LOOP_DETECTED — ${toolName} was already called ${limit} times this turn with identical arguments, and repeating it did not help. Change the arguments or approach (different label/point/strategy), read the page, or answer with what you have.`)
    }
    if (docsReplacementCall(toolName, args) && docsFailures >= 3) {
      options.logEvent('docs.failure.circuit', { turn, tool: toolName, failures: docsFailures, max: 3 }, 'warn')
      throw new Error('DOCS_FAILURE_CIRCUIT — three consecutive Docs replacement attempts failed. Do not try another target, tool, or canvas workaround. Stop and report the requested edit as blocked.')
    }
  }

  const endCall = (toolName, args, error, result) => {
    const evidence = browserEvidenceOutcome(result?.structuredContent?.browserEvidence)
    const browser = toolName.startsWith('browser_')
    // No metadata on an older/fake browser result is not evidence of progress.
    // Nonbrowser controls retain their existing success handling.
    const effectful = !error && (browser ? evidence.effectful : true)
    if (!isObservationCall(toolName, args)) lastMutationSucceeded = effectful
    if (!isObservationCall(toolName, args) && effectful) observationFingerprints = new Map()
    if (toolName === 'browser_scroll' && effectful && evidence.moved) {
      const semantic = semanticCall(toolName, args)
      mutationFingerprints.delete(`${semantic.toolName}\u0000${canonicalJson(semantic.args)}`)
    }
    if (!docsReplacementCall(toolName, args)) return
    if (error || evidence.failed) docsFailures += 1
    else if (evidence.actionOk === true) docsFailures = 0
    // Unknown/malformed evidence neither increments nor clears the circuit.
  }

  return { setTurn, beginCall, endCall }
}

/**
 * Plain text of one durable tool-result message, flattening nested blocks.
 * @param {unknown} message
 * @returns {string}
 */
function toolResultText(message) {
  if (!isRecord(message) || !Array.isArray(message.content)) return ''
  const parts = []
  const visit = blocks => {
    for (const block of blocks) {
      if (!isRecord(block)) continue
      if (typeof block.text === 'string') parts.push(block.text)
      else if (Array.isArray(block.content)) visit(block.content)
    }
  }
  visit(message.content)
  return parts.join('\n')
}

/**
 * Legacy watch-ledger no-progress marker. This is not executor evidence: page
 * text and mixed batches can contain the marker. Keep existing consumers until
 * DSH exposes canonical MCP evidence durably; repeat guards never use it.
 * @param {unknown} text
 * @returns {boolean}
 */
function noProgressResultText(text) {
  return /NO VISIBLE CHANGE/iu.test(String(text ?? ''))
}

export { NAVIGATION_KEYS, createCallGuard, toolResultText, noProgressResultText }
