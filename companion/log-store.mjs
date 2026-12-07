/**
 * Unified debug log for one companion run.
 *
 * Writes a full JSONL event stream (bridge frames, extension logs, plugin
 * timings, DSH notifications, tool calls, turns), saves screenshots separately,
 * and builds a summary plus a ZIP bundle for sharing during development.
 *
 * Redaction is applied to every event before it is written: pairing tokens,
 * API-key-shaped strings, authorization headers, secret-named fields, and
 * inline image/base64 payloads never enter events.jsonl. The same redaction
 * covers exported turn text and signals, so a key masked in events.jsonl cannot
 * reappear in summary.json or summary.md. Screenshots are stored as separate
 * files and are included only when the exporter chooses to.
 */

import { appendFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { normalizeBrowserEvidence } from '../packages/dsh-browser-extension/lib/repeat-guards.js'

/**
 * D4 part 2: a busy run logged each browser result several times (ui capture,
 * tools forward, …) with the full label list, and `frame.in` (mostly the
 * provider's live activity stream) was ~86% of all lines. The metrics scripts
 * (`analyze-failures.mjs`, `model-eval.mjs`) read `tool.call`/`tool.result`/
 * `turn.end`/signals/`bridge.command.error`/the leaked-step events — never
 * `frame.in`/`frame.out` or `browser.result` — so those copies can be deduped
 * without losing any metric. Keep ONE full browser result per commandId and
 * reference the rest; summarize `frame.in` into periodic count/byte summaries.
 * Set `CRAZYAGENT_LOG_FULL_FRAMES=1` to restore full per-frame logging for
 * debugging. Old logs are unaffected; the readers parse them unchanged.
 */
const FULL_FRAMES_ENV = 'CRAZYAGENT_LOG_FULL_FRAMES'
const FRAME_IN_SUMMARY_EVERY = 200

const SENSITIVE_KEY = /(?:^|_)(?:token|api[-_]?key|secret|password|passwd|authorization|cookie|credential|private[-_]?key|access[-_]?token|refresh[-_]?token)(?:$|_)/iu
const SENSITIVE_QUERY = /([?&](?:token|key|api_key|apikey|secret|password|passwd|auth|authorization|code|session|sig|signature)=)[^&#\s]+/giu
const API_KEY_SHAPE = /(sk-[A-Za-z0-9_-]{16,})/gu
const BEARER_SHAPE = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/giu

/*
 * A page wraps a key across lines and the model re-quotes it in pieces, so
 * `API_KEY_SHAPE` alone stops at the first gap and writes the rest of the
 * credential to events.jsonl. These bounds keep the wrapped-key scan cheap and
 * keep ordinary prose readable.
 */
const KEY_PREFIX_SHAPE = /sk-[A-Za-z0-9_-]*/gu
const KEY_TOKEN_SHAPE = /[A-Za-z0-9_-]+/yu
const KEY_ALPHABET = /^[A-Za-z0-9_-]+$/u
/** `sk-` plus the 16 characters `API_KEY_SHAPE` already requires. */
const KEY_MIN_LENGTH = 19
/** A whitespace-split continuation must be at least this long to be swallowed. */
const KEY_CONTINUATION_MIN = 12
const KEY_MAX_CONTINUATIONS = 8
const KEY_MAX_LENGTH = 512
/** Shortest fragment of a tracked key that is redacted on sight. */
const KEY_FRAGMENT_MIN = 6
/** …and a short fragment must mix this many character classes (keeps `sk-api` readable). */
const KEY_FRAGMENT_CLASSES = 3
/** Shared substring that marks a token as a mangled copy of a tracked key. */
const KEY_FUZZY_MIN = 12
const KEY_TRACK_LIMIT = 512
const JOIN_SCAN_LIMIT = 1_000_000

/** @param {string} token */
function keyClassCount(token) {
  let classes = 0
  if (/[0-9]/u.test(token)) classes += 1
  if (/[A-Z]/u.test(token)) classes += 1
  if (/[a-z]/u.test(token)) classes += 1
  if (/[-_]/u.test(token)) classes += 1
  return classes
}

/**
 * A wrapped continuation is only swallowed while it still looks like key
 * material: long, restricted to the key alphabet, and mixing character
 * classes. Prose words and short tokens fail this and stay in the log.
 * @param {string} token
 */
function looksLikeKeyMaterial(token) {
  return token.length >= KEY_CONTINUATION_MIN
    && token.length <= KEY_MAX_LENGTH
    && KEY_ALPHABET.test(token)
    && keyClassCount(token) >= KEY_FRAGMENT_CLASSES
}

/**
 * Locate every API key in `text`, extending each `sk-…` prefix across the
 * whitespace/newline gaps a page or a model introduces.
 * @param {string} text
 * @returns {Array<{start: number, end: number, value: string}>}
 */
function findWrappedKeys(text) {
  /** @type {Array<{start: number, end: number, value: string}>} */
  const found = []
  KEY_PREFIX_SHAPE.lastIndex = 0
  let match
  while ((match = KEY_PREFIX_SHAPE.exec(text)) !== null) {
    const start = match.index
    let end = start + match[0].length
    let value = match[0]
    for (let i = 0; i < KEY_MAX_CONTINUATIONS; i += 1) {
      let cursor = end
      while (cursor < text.length && /\s/u.test(text[cursor])) cursor += 1
      if (cursor === end || cursor >= text.length) break
      KEY_TOKEN_SHAPE.lastIndex = cursor
      const next = KEY_TOKEN_SHAPE.exec(text)
      if (!next || !looksLikeKeyMaterial(next[0])) break
      if (value.length + next[0].length > KEY_MAX_LENGTH) break
      value += next[0]
      end = cursor + next[0].length
    }
    const wholeKey = match[0].length >= KEY_MIN_LENGTH
    const wrappedKey = value !== match[0] && value.length >= KEY_MIN_LENGTH && looksLikeKeyMaterial(value)
    if (!wholeKey && !wrappedKey) continue
    found.push({ start, end, value })
    KEY_PREFIX_SHAPE.lastIndex = end
  }
  return found
}

/**
 * Keys observed anywhere in this run. Once a key is seen, later events may
 * quote it split, wrapped, or retyped; those fragments are masked too.
 */
class KeyTracker {
  constructor() {
    /** @type {string[]} */
    this.values = []
    /** Every {@link KEY_FUZZY_MIN}-character window of every tracked key. */
    this.grams = new Set()
  }

  /** @param {string} value */
  remember(value) {
    if (value.length < KEY_MIN_LENGTH || value.length > KEY_MAX_LENGTH) return
    if (this.values.includes(value)) return
    this.values.push(value)
    for (let i = 0; i + KEY_FUZZY_MIN <= value.length; i += 1) {
      this.grams.add(value.slice(i, i + KEY_FUZZY_MIN))
    }
    if (this.values.length > KEY_TRACK_LIMIT) {
      this.values.splice(0, this.values.length - KEY_TRACK_LIMIT)
      this.grams = new Set()
      for (const kept of this.values) {
        for (let i = 0; i + KEY_FUZZY_MIN <= kept.length; i += 1) {
          this.grams.add(kept.slice(i, i + KEY_FUZZY_MIN))
        }
      }
    }
  }

  /** @param {string} token */
  matches(token) {
    for (const value of this.values) {
      if (value.includes(token)) {
        if (token.length >= KEY_CONTINUATION_MIN || keyClassCount(token) >= KEY_FRAGMENT_CLASSES) return true
      } else if (token.includes(value)) {
        return true
      }
    }
    // A token the model retyped with look-alike glyphs still shares long runs
    // with the real key; a shared window is enough to refuse it.
    if (token.length >= KEY_FUZZY_MIN) {
      for (let i = 0; i + KEY_FUZZY_MIN <= token.length; i += 1) {
        if (this.grams.has(token.slice(i, i + KEY_FUZZY_MIN))) return true
      }
    }
    return false
  }
}

/**
 * Redact whole keys including their whitespace-split continuations, and track
 * each one so later events cannot leak a fragment of it.
 * @param {string} text
 * @param {KeyTracker} keys
 */
function redactWrappedKeys(text, keys) {
  const found = findWrappedKeys(text)
  if (found.length === 0) return text
  let out = ''
  let last = 0
  for (const key of found) {
    keys.remember(key.value)
    out += text.slice(last, key.start) + '[redacted-key]'
    last = key.end
  }
  return out + text.slice(last)
}

/**
 * Redact fragments and mangled copies of keys already seen in this run.
 * @param {string} text
 * @param {KeyTracker} keys
 */
function redactKnownKeys(text, keys) {
  if (keys.values.length === 0) return text
  const tokenShape = /[A-Za-z0-9_-]+/gu
  let out = ''
  let last = 0
  let match
  while ((match = tokenShape.exec(text)) !== null) {
    const token = match[0]
    if (token.length < KEY_FRAGMENT_MIN || !keys.matches(token)) continue
    out += text.slice(last, match.index) + '[redacted-key]'
    last = match.index + token.length
  }
  return last === 0 ? text : out + text.slice(last)
}

/**
 * A key can be split across adjacent string items (provider stream chunks, page
 * lines) where per-item redaction cannot see it. Scan the joined text and mask
 * the participating part of every item that carries a piece of a key.
 * @param {unknown[]} items
 * @param {KeyTracker} keys
 * @returns {unknown[]}
 */
function maskJoinedKeys(items, keys) {
  if (items.length < 2) return items
  let total = 0
  for (const item of items) {
    if (typeof item !== 'string') return items
    total += item.length
    if (total > JOIN_SCAN_LIMIT) return items
  }
  const joined = items.join('')
  if (!joined.includes('sk-')) return items
  const found = findWrappedKeys(joined)
  if (found.length === 0) return items

  const offsets = []
  let cursor = 0
  for (const item of items) {
    offsets.push(cursor)
    cursor += /** @type {string} */ (item).length
  }
  /** @type {Array<Array<[number, number]>>} */
  const ranges = items.map(() => [])
  for (const key of found) {
    keys.remember(key.value)
    for (let i = 0; i < items.length; i += 1) {
      const start = offsets[i]
      const end = start + /** @type {string} */ (items[i]).length
      const from = Math.max(key.start, start)
      const to = Math.min(key.end, end)
      if (from < to) ranges[i].push([from - start, to - start])
    }
  }
  return items.map((item, i) => {
    if (ranges[i].length === 0) return item
    const text = /** @type {string} */ (item)
    let out = ''
    let last = 0
    for (const [from, to] of ranges[i]) {
      if (from < last) continue
      out += text.slice(last, from) + '[redacted-key]'
      last = to
    }
    return out + text.slice(last)
  })
}

function isoNow() {
  return new Date().toISOString()
}

function truncate(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}… [truncated ${text.length - max} chars]` : text
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`
  return `${(value / (1024 * 1024)).toFixed(2)} MiB`
}

function safeName(value, fallback = 'x') {
  const text = String(value ?? '').replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 48)
  return text.length > 0 ? text : fallback
}

function eventMessage(data) {
  if (!data || typeof data !== 'object') return String(data ?? '').slice(0, 300)
  if (typeof data.message === 'string') return data.message.slice(0, 300)
  if (data.error && typeof data.error === 'object' && typeof data.error.message === 'string') return data.error.message.slice(0, 300)
  if (typeof data.error === 'string') return data.error.slice(0, 300)
  if (typeof data.type === 'string') return data.type
  try {
    return JSON.stringify(data).slice(0, 300)
  } catch {
    return '[unserializable]'
  }
}

/** @param {string} text @param {string} secret @param {KeyTracker} [keys] */
function redactString(text, secret, keys = new KeyTracker()) {
  let value = String(text)
  if (secret.length > 0) value = value.split(secret).join('[redacted-token]')
  // Register from the value before the shape replacements so a key that also
  // sits in a bearer header or a query string is still tracked for later events.
  if (value.includes('sk-') || keys.values.length > 0) {
    value = redactWrappedKeys(value, keys)
    value = redactKnownKeys(value, keys)
  }
  value = value.replace(API_KEY_SHAPE, '[redacted-key]')
  value = value.replace(BEARER_SHAPE, '$1[redacted]')
  value = value.replace(SENSITIVE_QUERY, '$1[redacted]')
  return value
}

/**
 * Deep-sanitize an arbitrary JSON-ish value for logging.
 * @param {unknown} value
 * @param {string} secret
 * @param {number} [depth]
 * @param {WeakSet<object>} [seen]
 * @param {KeyTracker} [keys]
 * @returns {unknown}
 */
function sanitize(value, secret, depth = 0, seen = new WeakSet(), keys = new KeyTracker()) {
  if (value === null || value === undefined) return value
  // Redact before truncating: a key that straddles the 20,000-character cut
  // would otherwise leave an unredacted tail in the log.
  if (typeof value === 'string') return truncate(redactString(value, secret, keys), 20_000)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'function') return '[function]'
  if (typeof value !== 'object') return String(value)
  if (seen.has(value)) return '[circular]'
  if (depth > 8) return '[max-depth]'
  seen.add(value)

  if (value instanceof Error) {
    return sanitize({ name: value.name, message: value.message, stack: value.stack }, secret, depth + 1, seen, keys)
  }
  if (Array.isArray(value)) {
    const cap = 100
    const items = maskJoinedKeys(value.slice(0, cap), keys)
    const out = items.map(item => sanitize(item, secret, depth + 1, seen, keys))
    if (value.length > cap) out.push(`[truncated ${value.length - cap} items]`)
    return out
  }

  const record = /** @type {Record<string, unknown>} */ (value)
  // An image/base64 payload is never written into JSONL; the caller stores it
  // as a screenshot file and keeps only metadata here.
  if (typeof record.mimeType === 'string' && typeof record.data === 'string' && record.data.length > 256) {
    return {
      mimeType: record.mimeType,
      width: record.width,
      height: record.height,
      bytes: Math.floor((record.data.length * 3) / 4),
      omitted: 'inline-image-data',
    }
  }

  const out = {}
  for (const [key, entry] of Object.entries(record)) {
    if (SENSITIVE_KEY.test(key)) {
      out[key] = '[redacted]'
      continue
    }
    if (key === 'base64' && typeof entry === 'string') {
      out[key] = `[base64 omitted: ${entry.length} chars]`
      continue
    }
    if (key === 'browserEvidence' && depth <= 6) {
      const normalized = normalizeBrowserEvidence(entry)
      if (normalized.state === 'valid') {
        const { steps, ...header } = normalized.evidence
        out[key] = sanitize(header, secret, depth + 1, seen, keys)
        if (steps) out[key].steps = steps.map(step => sanitize(step, secret, depth + 2, seen, keys))
        continue
      }
    }
    out[key] = sanitize(entry, secret, depth + 1, seen, keys)
  }
  return out
}

/** @param {string} type @param {string} source */
function severityFor(type, source) {
  if (/error|failed|failure/iu.test(type)) return 'error'
  if (/warn|disconnect|timeout|quota|protected|paused|cancel/iu.test(type)) return 'warn'
  if (/start|end|ready|result|call|export|connected/iu.test(type)) return 'info'
  return 'debug'
}

/** Duration beyond which a tool result is a candidate for a SLOW_TOOL signal. */
const SLOW_TOOL_MS = 5_000

function declaredToolWaitMs(name, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 0
  const ms = value => Number.isSafeInteger(value) && value >= 0 ? value : 0
  const actionWait = (op, fields) => op === 'wait_for' ? ms(fields.ms)
    : op === 'press_key' ? ms(fields.hold_ms) || ms(fields.repeat) * 50 : 0
  if (name !== 'browser_batch') return actionWait(String(name).replace(/^browser_/u, ''), args)
  if (!Array.isArray(args.actions) || args.actions.length > 20) return 0
  return args.actions.reduce((sum, action) => {
    if (!action || typeof action !== 'object') return sum
    const fields = action.args && typeof action.args === 'object' ? action.args : action
    return sum + actionWait(action.op, fields) + ms((action.before ?? fields.before)?.ms) + ms((action.after ?? fields.after)?.ms)
  }, 0)
}

export function formatTerminalMessage(message, now = new Date()) {
  const prefix = `${now.toISOString()} [crazyagent] `
  return `${String(message).split(/\r?\n/u).map(line => prefix + line).join('\n')}\n`
}

export class LogStore {
  /**
   * @param {{
   *   root: string,
   *   runId: string,
   *   secret?: string,
   *   meta?: Record<string, unknown>,
   *   maxInlineBytes?: number,
   * }} options
   */
  constructor(options) {
    this.root = options.root
    this.runId = options.runId
    this.secret = options.secret ?? ''
    /** API keys observed in this run; their fragments are redacted everywhere after. */
    this.keys = new KeyTracker()
    this.meta = options.meta ?? {}
    this.maxInlineBytes = options.maxInlineBytes ?? 12 * 1024 * 1024
    this.dir = join(this.root, this.runId)
    this.eventsPath = join(this.dir, 'events.jsonl')
    this.screenshotsDir = join(this.dir, 'screenshots')
    this.exportsDir = join(this.dir, 'exports')
    this.startedAt = isoNow()
    this.lastEventAt = this.startedAt
    this.seq = 0
    this.buffer = []
    this.flushTimer = null
    this.flushChain = Promise.resolve()
    /** @type {Set<Promise<void>>} */
    this.pendingScreenshotWrites = new Set()
    this.writeScreenshotFile = options.writeScreenshotFile ?? writeFile
    this.closed = false
    this.eventBytes = 0
    this.counts = { events: 0, screenshots: 0, warnings: 0, errors: 0, signals: 0 }
    /** @type {Map<string, number>} */
    this.eventTypes = new Map()
    /** @type {Array<Record<string, unknown>>} */
    this.signals = []
    /** @type {Map<string, any>} */
    this.turns = new Map()
    /** @type {string[]} */
    this.turnOrder = []
    /** @type {Array<{name: string, bytes: number, mimeType: string}>} */
    this.screenshotFiles = []
    this.context = {}
    this.sessionId = undefined
    this.currentTurnId = undefined
    /** Full per-frame logging escape hatch (default: dedup + summarize). */
    this.fullFrames = /^(1|true|yes)$/iu.test(process.env[FULL_FRAMES_ENV] ?? '')
    /** commandIds whose full browser result has already been logged this run. */
    this.loggedResultCommands = new Set()
    /** Pending `frame.in` counts/bytes by `role:type`, flushed as a summary. */
    this.frameInStats = new Map()
    this.frameInPending = 0
    this.frameInBytes = 0
    /** Pending outbound keepalive `pong` counts/bytes by `role:type`. */
    this.frameOutStats = new Map()
    this.frameOutPending = 0
    this.frameOutBytes = 0
  }

  async init() {
    await mkdir(this.dir, { recursive: true })
    await mkdir(this.screenshotsDir, { recursive: true })
    await mkdir(this.exportsDir, { recursive: true })
    await this.record('companion', 'run.start', {
      companionVersion: this.meta.companionVersion,
      provider: this.meta.provider,
      model: this.meta.model,
      reasoningEffort: this.meta.reasoningEffort,
      maxTokens: this.meta.maxTokens,
      bridgeUrl: this.meta.bridgeUrl,
      dshHome: this.meta.dshHome,
      workspace: this.meta.workspace,
      patchFile: this.meta.patchFile,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    }, { severity: 'info' })
    await this.flush()
  }

  get path() {
    return this.dir
  }

  #sanitize(value) {
    return sanitize(value, this.secret, 0, new WeakSet(), this.keys)
  }

  /** @param {string} text */
  #redactText(text) {
    return redactString(text ?? '', this.secret, this.keys)
  }

  /**
   * Deep-copy an export value with the same string redaction used for events.
   * Arrays are joined first so a key split across sibling items is masked in
   * every item that carries a piece of it. Nothing is truncated here, so the
   * redactor always sees the whole key before a caller cuts the text.
   * @param {unknown} value
   * @param {WeakSet<object>} [seen]
   * @returns {unknown}
   */
  #redactExport(value, seen = new WeakSet()) {
    if (typeof value === 'string') return this.#redactText(value)
    if (value === null || typeof value !== 'object') return value
    if (seen.has(value)) return '[circular]'
    seen.add(value)
    if (Array.isArray(value)) {
      return maskJoinedKeys(value, this.keys).map(item => this.#redactExport(item, seen))
    }
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      out[key] = this.#redactExport(entry, seen)
    }
    return out
  }

  /**
   * Append one structured event.
   * @param {string} source
   * @param {string} type
   * @param {unknown} data
   * @param {{turnId?: string, sessionId?: string, callId?: string, commandId?: string, role?: string, severity?: 'debug'|'info'|'warn'|'error', clientTime?: number, signalCode?: string, noSignal?: boolean}} [meta]
   */
  record(source, type, data, meta = {}) {
    if (this.closed) return
    const severity = meta.severity ?? severityFor(type, source)
    const event = {
      v: 1,
      seq: this.seq + 1,
      time: isoNow(),
      runId: this.runId,
      ...(meta.turnId ? { turnId: meta.turnId } : {}),
      ...(meta.sessionId ? { sessionId: meta.sessionId } : this.sessionId ? { sessionId: this.sessionId } : {}),
      ...(meta.callId ? { callId: meta.callId } : {}),
      ...(meta.commandId ? { commandId: meta.commandId } : {}),
      ...(meta.role ? { role: meta.role } : {}),
      source,
      type,
      severity,
      ...(meta.clientTime !== undefined ? { clientTime: meta.clientTime } : {}),
      data: this.#sanitize(data ?? null),
    }
    this.seq += 1
    let line
    try {
      line = JSON.stringify(event)
    } catch {
      line = JSON.stringify({ ...event, data: '[unserializable]' })
    }
    this.buffer.push(line)
    this.counts.events += 1
    this.eventBytes += Buffer.byteLength(line) + 1
    this.lastEventAt = event.time
    const typeKey = `${source}:${type}`
    this.eventTypes.set(typeKey, (this.eventTypes.get(typeKey) ?? 0) + 1)

    if (severity === 'warn' || severity === 'error') {
      if (severity === 'warn') this.counts.warnings += 1
      else this.counts.errors += 1
      if (!meta.noSignal) {
        this.#pushSignal(meta.signalCode ?? type, eventMessage(event.data), severity, {
          turnId: meta.turnId ?? this.currentTurnId,
          callId: meta.callId,
        })
      }
    }
    this.#scheduleFlush()
  }

  /**
   * Add a signal without necessarily recording a duplicate event.
   * @param {string} code
   * @param {string} message
   * @param {'info'|'warn'|'error'} severity
   * @param {{turnId?: string, callId?: string}} [meta]
   */
  signal(code, message, severity = 'warn', meta = {}) {
    this.#pushSignal(code, message, severity, meta)
    this.record('companion', 'signal', { code, message, severity }, {
      severity: 'debug',
      noSignal: true,
      turnId: meta.turnId,
      callId: meta.callId,
    })
  }

  #pushSignal(code, message, severity, meta = {}) {
    this.counts.signals += 1
    this.signals.push({
      time: isoNow(),
      severity,
      code: truncate(this.#redactText(code), 120),
      message: truncate(this.#redactText(message), 500),
      turnId: meta.turnId ?? this.currentTurnId,
      callId: meta.callId,
    })
    if (this.signals.length > 200) this.signals.splice(0, this.signals.length - 200)
  }

  /**
   * Record a bridge/log event. This is the intake for frames, client events,
   * screenshots, and plugin timings.
   * @param {{direction: 'in'|'out'|'event', role?: string, frame: Record<string, any>}} entry
   */
  recordBridge(entry) {
    const frame = entry.frame
    if (!frame || typeof frame !== 'object') return

    if (frame.type === 'log.event' && frame.event && typeof frame.event === 'object') {
      const event = frame.event
      if (event.type === 'app.context') {
        this.updateContext(event.data)
        return
      }
      this.record(
        typeof event.source === 'string' ? event.source : entry.role ?? 'client',
        String(event.type ?? 'client.event'),
        event.data ?? null,
        {
          severity: event.severity === 'warn' || event.severity === 'error'
            ? event.severity
            : event.severity === 'info' ? 'info' : 'debug',
          turnId: typeof event.turnId === 'string' ? event.turnId : this.currentTurnId,
          callId: typeof event.callId === 'string' ? event.callId : undefined,
          commandId: typeof event.commandId === 'string' ? event.commandId : undefined,
          role: entry.role,
          clientTime: typeof event.time === 'number' ? event.time : undefined,
        },
      )
      return
    }

    if (frame.type === 'browser.result') {
      const turnId = typeof frame.turnId === 'string' ? frame.turnId : this.currentTurnId
      const callId = typeof frame.callId === 'string' ? frame.callId : undefined
      const result = frame.result && typeof frame.result === 'object' ? frame.result : undefined
      // Save bytes only from the side panel's actual capture. The same result is
      // also forwarded to the provider; logging that outbound frame must not
      // create a second copy of the screenshot.
      const isCapture = entry.direction === 'in' && entry.role === 'ui'
      let screenshot
      let loggedResult = result
      if (result?.image?.data) {
        if (isCapture) {
          screenshot = this.#saveScreenshot(result.image, { turnId, callId, op: result.op })
          const image = { ...result.image, data: undefined, screenshot: screenshot?.path }
          delete image.data
          loggedResult = { ...result, image }
        } else {
          const image = { ...result.image, data: undefined, omitted: 'forwarded-image-data' }
          delete image.data
          loggedResult = { ...result, image }
        }
      }
      const ok = frame.ok !== false
      const commandId = typeof frame.id === 'string' ? frame.id : undefined
      // Keep ONE full result per commandId (the ui capture, or the first copy
      // seen for an error sent straight to the provider). Later copies — the
      // tools forward of the same result — reference it by commandId instead of
      // repeating the full label list. The wire frames are unchanged.
      const firstCopy = commandId === undefined || !this.loggedResultCommands.has(commandId)
      if (firstCopy && commandId !== undefined) this.loggedResultCommands.add(commandId)
      const data = firstCopy
        ? { ok, callId, commandId: frame.id, command: frame.command, result: loggedResult, error: frame.error, turnId }
        : { ok, callId, commandId: frame.id, error: frame.error, turnId, resultRef: commandId }
      this.record('bridge', 'browser.result', data, {
        turnId,
        callId,
        commandId,
        role: entry.role,
        severity: firstCopy && !ok ? 'warn' : 'debug',
        signalCode: firstCopy && !ok ? (frame.error?.code ?? 'BROWSER_ERROR') : undefined,
        noSignal: !firstCopy,
      })
      if (isCapture) this.#addBrowserResult(turnId, frame, loggedResult, screenshot)
      if (firstCopy && ok && Number(result?.captureMs) > 500) {
        this.signal('SLOW_CAPTURE', `screenshot capture took ${Math.round(result.captureMs)}ms`, 'info', { turnId, callId })
      }
      if (firstCopy && ok && Number(result?.image?.bytes ?? screenshot?.bytes) > 500_000) {
        this.signal('LARGE_SCREENSHOT', `screenshot ${formatBytes(result.image?.bytes ?? screenshot?.bytes)}`, 'info', { turnId, callId })
      }
      return
    }

    if (frame.type === 'browser.command') {
      const turnId = typeof frame.turnId === 'string' ? frame.turnId : this.currentTurnId
      this.#addBrowserCommand(turnId, frame)
      this.record('bridge', `browser.command.${entry.direction}`, {
        commandId: frame.id,
        callId: frame.callId,
        command: frame.command,
      }, {
        turnId,
        callId: typeof frame.callId === 'string' ? frame.callId : undefined,
        commandId: typeof frame.id === 'string' ? frame.id : undefined,
        role: entry.role,
        severity: 'debug',
      })
      return
    }

    // `frame.in` is mostly the provider's live activity stream (~86% of a busy
    // log) and is not read by the metrics scripts. Summarize it into periodic
    // count/byte summaries unless full per-frame logging is requested.
    if (entry.direction === 'in' && !this.fullFrames) {
      this.#accumulateFrameIn(entry)
      return
    }
    // Outbound `pong` keepalives otherwise append thousands of idle lines to
    // events.jsonl; summarize them the same way while logging all real frames.
    if (entry.direction === 'out' && frame.type === 'pong' && !this.fullFrames) {
      this.#accumulateFrameOut(entry)
      return
    }
    this.record('bridge', `frame.${entry.direction}`, {
      role: entry.role,
      frame,
    }, {
      turnId: frame.turnId ?? this.currentTurnId,
      callId: frame.callId,
      severity: frame.type === 'chat.error' ? 'error' : 'debug',
    })
  }

  /**
   * Accumulate one outbound keepalive frame into the pending summary instead of
   * writing a full line. Flushes every {@link FRAME_IN_SUMMARY_EVERY} frames.
   * @param {{direction: string, role?: string, frame: Record<string, any>}} entry
   */
  #accumulateFrameOut(entry) {
    const frame = entry.frame
    const key = `${entry.role ?? '?'}:${typeof frame.type === 'string' ? frame.type : '?'}`
    let bytes = 0
    try {
      bytes = Buffer.byteLength(JSON.stringify(frame))
    } catch {
      bytes = 0
    }
    const stat = this.frameOutStats.get(key) ?? { count: 0, bytes: 0 }
    stat.count += 1
    stat.bytes += bytes
    this.frameOutStats.set(key, stat)
    this.frameOutPending += 1
    this.frameOutBytes += bytes
    if (this.frameOutPending >= FRAME_IN_SUMMARY_EVERY) this.#flushFrameOutSummary()
  }

  /**
   * Write pending outbound keepalive counts/bytes as one summary event and reset.
   */
  #flushFrameOutSummary() {
    if (this.frameOutPending === 0) return
    const byType = [...this.frameOutStats.entries()]
      .map(([key, stat]) => {
        const sep = key.indexOf(':')
        return { role: key.slice(0, sep), type: key.slice(sep + 1), count: stat.count, bytes: stat.bytes }
      })
      .sort((a, b) => b.count - a.count)
    this.record('bridge', 'frame.out.summary', {
      frames: this.frameOutPending,
      bytes: this.frameOutBytes,
      byType,
    }, { turnId: this.currentTurnId, severity: 'debug', noSignal: true })
    this.frameOutStats.clear()
    this.frameOutPending = 0
    this.frameOutBytes = 0
  }

  /**
   * Accumulate one inbound frame into the pending summary instead of writing a
   * full line. Flushes a summary every {@link FRAME_IN_SUMMARY_EVERY} frames.
   * @param {{direction: string, role?: string, frame: Record<string, any>}} entry
   */
  #accumulateFrameIn(entry) {
    const frame = entry.frame
    const key = `${entry.role ?? '?'}:${typeof frame.type === 'string' ? frame.type : '?'}`
    let bytes = 0
    try {
      bytes = Buffer.byteLength(JSON.stringify(frame))
    } catch {
      bytes = 0
    }
    const stat = this.frameInStats.get(key) ?? { count: 0, bytes: 0 }
    stat.count += 1
    stat.bytes += bytes
    this.frameInStats.set(key, stat)
    this.frameInPending += 1
    this.frameInBytes += bytes
    if (this.frameInPending >= FRAME_IN_SUMMARY_EVERY) this.#flushFrameInSummary()
  }

  /**
   * Write the pending `frame.in` counts/bytes as one summary event and reset.
   * Called periodically, at each turn end, and at close so nothing is lost.
   */
  #flushFrameInSummary() {
    if (this.frameInPending === 0) return
    const byType = [...this.frameInStats.entries()]
      .map(([key, stat]) => {
        const sep = key.indexOf(':')
        return { role: key.slice(0, sep), type: key.slice(sep + 1), count: stat.count, bytes: stat.bytes }
      })
      .sort((a, b) => b.count - a.count)
    this.record('bridge', 'frame.in.summary', {
      frames: this.frameInPending,
      bytes: this.frameInBytes,
      byType,
    }, { turnId: this.currentTurnId, severity: 'debug', noSignal: true })
    this.frameInStats.clear()
    this.frameInPending = 0
    this.frameInBytes = 0
  }

  /** @param {Record<string, any>} context */
  updateContext(context) {
    if (!context || typeof context !== 'object') return
    this.context = { ...this.context, ...this.#sanitize(context) }
    this.record('extension', 'app.context', context, { severity: 'debug', noSignal: true })
  }

  /**
   * @param {string} turnId
   * @param {string} userText
   * @param {Record<string, unknown>} [meta]
   */
  turnStart(turnId, userText, meta = {}) {
    const turn = this.#ensureTurn(turnId)
    turn.userText = userText
    turn.meta = meta
    turn.startedAt = isoNow()
    this.currentTurnId = turnId
    this.record('companion', 'turn.start', {
      userText,
      ...meta,
    }, { turnId, severity: 'info' })
  }

  /**
   * @param {string} turnId
   * @param {string} text
   */
  assistant(turnId, text) {
    const turn = this.#ensureTurn(turnId)
    turn.assistant.push({ time: isoNow(), text })
    this.record('dsh', 'assistant.text', { text }, { turnId, severity: 'debug' })
  }

  /**
   * @param {string} turnId
   * @param {{callId?: string, name?: string, args?: unknown}} call
   */
  toolCall(turnId, call) {
    const turn = this.#ensureTurn(turnId)
    turn.tools.push({
      callId: call.callId,
      name: call.name,
      args: call.args,
      startedAt: isoNow(),
      durationMs: undefined,
      ok: undefined,
      result: undefined,
    })
    this.record('companion', 'tool.call', call, { turnId, callId: call.callId, severity: 'debug' })
  }

  /**
   * @param {string} turnId
   * @param {{callId?: string, ok?: boolean, text?: string, durationMs?: number, browserEvidence?: unknown}} result
   */
  toolResult(turnId, result) {
    const normalized = normalizeBrowserEvidence(Object.hasOwn(result, 'browserEvidence') ? result.browserEvidence ?? null : undefined)
    // Persist only the closed evidence schema, preserving malformed presence so
    // log replay cannot silently revive legacy text-based progress accounting.
    const { browserEvidence: _untrusted, ...fields } = result
    result = normalized.state === 'absent' ? fields : {
      ...fields,
      browserEvidence: normalized.state === 'valid' ? normalized.evidence : { version: 1, invalid: true },
    }
    const turn = this.#ensureTurn(turnId)
    let tool = result.callId ? turn.tools.find(item => item.callId === result.callId) : undefined
    if (!tool) {
      tool = { callId: result.callId, name: 'tool', startedAt: isoNow() }
      turn.tools.push(tool)
    }
    tool.ok = result.ok !== false
    tool.result = result.text
    tool.durationMs = result.durationMs
    if (normalized.state !== 'absent') tool.browserEvidence = result.browserEvidence
    else delete tool.browserEvidence
    this.record('companion', 'tool.result', result, {
      turnId,
      callId: result.callId,
      severity: tool.ok ? 'debug' : 'warn',
      noSignal: true,
    })
    if (!tool.ok) {
      this.signal('TOOL_FAILED', `${tool.name ?? 'tool'} failed: ${truncate(result.text ?? '', 200)}`, 'warn', { turnId, callId: result.callId })
    }
    const durationMs = Number(result.durationMs)
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      // A declared wait or key hold is the tool doing what it was asked; only
      // the unexplained remainder is a diagnostic signal.
      const intentionalWaitMs = declaredToolWaitMs(tool.name, tool.args)
      const overheadMs = Math.max(0, Math.round(durationMs) - intentionalWaitMs)
      tool.intentionalWaitMs = intentionalWaitMs
      tool.overheadMs = overheadMs
      if (durationMs > SLOW_TOOL_MS && (!tool.ok || overheadMs > SLOW_TOOL_MS)) {
        const detail = intentionalWaitMs > 0
          ? ` (${intentionalWaitMs}ms declared wait, ${overheadMs}ms overhead)`
          : ''
        this.signal('SLOW_TOOL', `${tool.name ?? 'tool'} took ${Math.round(durationMs)}ms${detail}`, 'info', { turnId, callId: result.callId })
      }
    }
  }

  /**
   * @param {string} turnId
   * @param {{ok?: boolean, aborted?: boolean, reason?: string, finalText?: string, timings?: Record<string, unknown>, usage?: Record<string, unknown>, error?: string}} end
   */
  turnEnd(turnId, end = {}) {
    this.#flushFrameInSummary()
    this.#flushFrameOutSummary()
    const turn = this.#ensureTurn(turnId)
    const aborted = end.aborted === true
    turn.endedAt = isoNow()
    turn.ok = end.ok !== false && !aborted
    turn.aborted = aborted
    turn.timings = end.timings ?? turn.timings
    turn.usage = end.usage ?? turn.usage
    turn.label = end.label ?? null
    turn.finalText = end.finalText
    turn.error = end.error
    this.record('companion', 'turn.end', end, {
      turnId,
      severity: turn.ok || aborted ? 'info' : 'error',
      noSignal: true,
    })
    if (aborted) {
      // A user stop is a normal terminal state, not a failure: record it as an
      // informational signal so summaries and triage do not flag it as an error.
      this.signal('TURN_STOPPED', end.reason === 'user' ? 'turn stopped by user' : 'turn stopped', 'info', { turnId })
    } else if (!turn.ok) {
      this.signal('TURN_FAILED', end.error ?? 'turn failed', 'error', { turnId })
    }
    if (Number(end.timings?.totalMs) > 15_000) {
      this.signal('SLOW_TURN', `turn took ${Math.round(end.timings.totalMs)}ms`, 'info', { turnId })
    }
    if (Number(end.timings?.firstEventMs) > 5_000) {
      this.signal('SLOW_FIRST_EVENT', `first DSH event after ${Math.round(end.timings.firstEventMs)}ms`, 'info', { turnId })
    }
    this.currentTurnId = undefined
  }

  /** @param {string} sessionId */
  sessionStart(sessionId) {
    this.sessionId = sessionId
    this.record('companion', 'dsh.session', { sessionId }, { sessionId, severity: 'info' })
  }

  /** @param {string} message @param {Record<string, unknown>} [meta] */
  error(message, meta = {}) {
    this.record('companion', 'error', { message }, {
      severity: 'error',
      signalCode: meta.code ?? 'ERROR',
      turnId: meta.turnId,
      callId: meta.callId,
    })
  }

  /**
   * @param {{method: string, params: Record<string, any>}} notification
   * @param {string} [turnId]
   */
  recordDshNotification(notification, turnId) {
    this.record('dsh', 'notification', {
      method: notification.method,
      params: notification.params,
    }, {
      turnId,
      sessionId: typeof notification.params?.sessionId === 'string' ? notification.params.sessionId : undefined,
      severity: 'debug',
    })
  }

  /** @param {string} turnId */
  #ensureTurn(turnId) {
    let turn = this.turns.get(turnId)
    if (!turn) {
      turn = {
        turnId,
        index: this.turnOrder.length + 1,
        startedAt: isoNow(),
        endedAt: undefined,
        userText: '',
        meta: {},
        assistant: [],
        tools: [],
        browser: [],
        images: [],
        errors: [],
        timings: undefined,
        usage: undefined,
        ok: undefined,
        finalText: undefined,
      }
      this.turns.set(turnId, turn)
      this.turnOrder.push(turnId)
    }
    return turn
  }

  /**
   * @param {string | undefined} turnId
   * @param {Record<string, any>} frame
   */
  #addBrowserCommand(turnId, frame) {
    if (!turnId) return
    const turn = this.#ensureTurn(turnId)
    if (turn.browser.length >= 100) return
    if (turn.browser.some(item => item.commandId === frame.id)) return
    turn.browser.push({
      commandId: frame.id,
      callId: frame.callId,
      op: frame.command?.op,
      args: frame.command?.args,
      startedAt: isoNow(),
    })
  }

  /**
   * @param {string | undefined} turnId
   * @param {Record<string, any>} frame
   * @param {Record<string, any> | undefined} result
   * @param {Record<string, any> | undefined} screenshot
   */
  #addBrowserResult(turnId, frame, result, screenshot) {
    if (!turnId) return
    const turn = this.#ensureTurn(turnId)
    let action = turn.browser.find(item => item.commandId === frame.id)
      ?? turn.browser.find(item => item.callId === frame.callId && item.op === result?.op)
    if (!action) {
      action = { commandId: frame.id, callId: frame.callId, op: result?.op, args: {}, startedAt: isoNow() }
      turn.browser.push(action)
    }
    action.ok = frame.ok !== false
    action.captureMs = result?.captureMs
    action.encodeMs = result?.encodeMs
    action.totalMs = result?.totalMs
    action.tab = result?.tab
    action.viewport = result?.viewport
    action.scroll = result?.scroll
    action.moved = result?.moved
    action.tabsCount = Array.isArray(result?.tabs) ? result.tabs.length : undefined
    action.error = frame.error
    if (screenshot) {
      action.screenshot = screenshot.path
    }
  }

  /**
   * @param {Record<string, any>} image
   * @param {{turnId?: string, callId?: string, op?: string}} meta
   */
  #saveScreenshot(image, meta) {
    if (typeof image?.data !== 'string' || image.data.length === 0) return undefined
    let bytes
    try {
      bytes = Buffer.from(image.data, 'base64')
    } catch {
      return undefined
    }
    if (bytes.length === 0 || bytes.length > 10 * 1024 * 1024) return undefined
    const mimeType = typeof image.mimeType === 'string' ? image.mimeType : 'image/jpeg'
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : mimeType === 'image/gif' ? 'gif' : 'jpg'
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 8)
    const name = `${safeName(meta.turnId ?? 'run')}-${this.seq + 1}-${safeName(meta.op ?? 'snapshot')}-${hash}.${ext}`
    const filePath = join(this.screenshotsDir, name)
    const fileEntry = { name, bytes: bytes.length, mimeType }
    this.screenshotFiles.push(fileEntry)
    this.counts.screenshots += 1
    const ref = {
      path: `screenshots/${name}`,
      bytes: bytes.length,
      mimeType,
      width: image.width,
      height: image.height,
      cssPerImagePixel: image.cssPerImagePixel,
      sha256: hash,
    }
    if (meta.turnId) this.#ensureTurn(meta.turnId).images.push(ref)
    const writeTask = Promise.resolve()
      .then(() => this.writeScreenshotFile(filePath, bytes))
      .catch(error => {
        const idx = this.screenshotFiles.indexOf(fileEntry)
        if (idx >= 0) this.screenshotFiles.splice(idx, 1)
        this.counts.screenshots = Math.max(0, this.counts.screenshots - 1)
        this.signal('SCREENSHOT_SAVE_FAILED', error instanceof Error ? error.message : String(error), 'warn', { turnId: meta.turnId })
      })
      .finally(() => {
        this.pendingScreenshotWrites.delete(writeTask)
      })
    this.pendingScreenshotWrites.add(writeTask)
    return ref
  }

  #scheduleFlush() {
    if (this.flushTimer !== null || this.closed) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.flush()
    }, 60)
    this.flushTimer.unref?.()
  }

  async flush() {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    while (this.buffer.length > 0 || this.pendingScreenshotWrites.size > 0) {
      if (this.buffer.length > 0) {
        const chunk = this.buffer.join('\n') + '\n'
        this.buffer = []
        this.flushChain = this.flushChain.then(() => appendFile(this.eventsPath, chunk)).catch(() => {})
      }
      const pending = [...this.pendingScreenshotWrites]
      await Promise.all([this.flushChain, ...pending])
    }
    return this.flushChain
  }

  stats() {
    return {
      runId: this.runId,
      startedAt: this.startedAt,
      lastEventAt: this.lastEventAt,
      events: this.counts.events,
      screenshots: this.counts.screenshots,
      warnings: this.counts.warnings,
      errors: this.counts.errors,
      signals: this.counts.signals,
      turns: this.turnOrder.length,
      bytes: this.eventBytes,
      path: this.dir,
      sessionId: this.sessionId,
      context: this.context,
      meta: this.meta,
      recentSignals: this.signals.slice(-12),
      eventTypes: [...this.eventTypes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15),
    }
  }

  serializeTurns() {
    return this.turnOrder.map(id => this.turns.get(id)).filter(Boolean).map(turn => this.#redactExport({
      turnId: turn.turnId,
      index: turn.index,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      ok: turn.ok,
      userText: turn.userText,
      meta: turn.meta,
      timings: turn.timings,
      usage: turn.usage,
      finalText: turn.finalText,
      error: turn.error,
      images: turn.images,
      tools: turn.tools,
      browser: turn.browser,
      assistant: turn.assistant,
    }))
  }

  summary() {
    const stats = this.stats()
    const lines = []
    lines.push(`# crazyAgent debug log — ${stats.runId}`)
    lines.push('')
    lines.push(`Generated: ${isoNow()}`)
    lines.push(`Started: ${stats.startedAt}`)
    lines.push(`Events: ${stats.events} · Screenshots: ${stats.screenshots} · Turns: ${stats.turns} · Warnings: ${stats.warnings} · Errors: ${stats.errors}`)
    lines.push('')
    lines.push('## Environment')
    lines.push('')
    lines.push('```json')
    lines.push(JSON.stringify(this.#redactExport({
      provider: this.meta.provider,
      model: this.meta.model,
      reasoningEffort: this.meta.reasoningEffort,
      maxTokens: this.meta.maxTokens,
      bridgeUrl: this.meta.bridgeUrl,
      dshVersion: this.meta.dshVersion,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      sessionId: this.sessionId,
      extension: this.context,
    }), null, 2))
    lines.push('```')
    lines.push('')
    lines.push('## Signals')
    lines.push('')
    if (this.signals.length === 0) {
      lines.push('No warnings or errors detected.')
    } else {
      for (const signal of this.signals.slice(-60)) {
        lines.push(`- **${signal.severity.toUpperCase()}** \`${this.#redactText(signal.code)}\`${signal.turnId ? ` (${signal.turnId})` : ''}: ${this.#redactText(signal.message)}`)
      }
    }
    lines.push('')
    lines.push('## Turns')
    if (this.turnOrder.length === 0) {
      lines.push('')
      lines.push('No turns were recorded in this run.')
    }
    for (const turnId of this.turnOrder) {
      const turn = this.turns.get(turnId)
      if (!turn) continue
      // Redact the whole value before any split/truncate so a key that straddles
      // a cut below cannot leave an unredacted tail in the markdown.
      const userText = this.#redactText(turn.userText)
      lines.push('')
      lines.push(`### Turn ${turn.index} — ${truncate(userText.split('\n')[0] || '(no text)', 120)}`)
      lines.push('')
      lines.push(`- turn: \`${turn.turnId}\``)
      lines.push(`- started: ${turn.startedAt}`)
      if (turn.endedAt) lines.push(`- ended: ${turn.endedAt}`)
      if (turn.timings) lines.push(`- timings: \`${JSON.stringify(turn.timings)}\``)
      if (turn.usage) lines.push(`- usage: \`${JSON.stringify(turn.usage)}\``)
      if (turn.ok === false) lines.push(`- **FAILED**: ${this.#redactText(turn.error ?? 'unknown error')}`)
      lines.push('')
      lines.push('**User**')
      lines.push('')
      lines.push('```text')
      lines.push(truncate(userText, 2_000))
      lines.push('```')
      if (turn.browser.length > 0) {
        lines.push('')
        lines.push('**Browser actions**')
        lines.push('')
        for (const action of turn.browser) {
          const bits = [
            `\`${action.op ?? 'op'}\``,
            action.callId ? `call ${action.callId}` : '',
            action.ok === false ? 'FAILED' : action.ok === true ? 'ok' : '',
            Number.isFinite(action.captureMs) ? `capture ${action.captureMs}ms` : '',
            Number.isFinite(action.encodeMs) ? `encode ${action.encodeMs}ms` : '',
            action.scroll ? `scroll ${action.scroll.container ?? 'document'} y=${Math.round(action.scroll.y ?? 0)}/${Math.round(action.scroll.maxY ?? 0)}` : '',
            action.moved ? `moved ${Math.round(action.moved.dx ?? 0)},${Math.round(action.moved.dy ?? 0)}` : '',
            Number.isFinite(action.tabsCount) ? `${action.tabsCount} tabs` : '',
            action.error?.message ? `error: ${this.#redactText(action.error.message)}` : '',
          ].filter(Boolean)
          lines.push(`- ${bits.join(' · ')}`)
          if (action.screenshot) lines.push(`  - screenshot: [${action.screenshot}](${action.screenshot})`)
        }
      }
      if (turn.tools.length > 0) {
        lines.push('')
        lines.push('**Model tool calls**')
        lines.push('')
        for (const tool of turn.tools) {
          lines.push(`- \`${tool.name ?? 'tool'}\`${tool.callId ? ` (${tool.callId})` : ''}${tool.ok === false ? ' — FAILED' : tool.ok === true ? ' — ok' : ''}${Number.isFinite(tool.durationMs) ? ` · ${Math.round(tool.durationMs)}ms` : ''}`)
          if (tool.args !== undefined) lines.push(`  - args: \`${truncate(JSON.stringify(this.#redactExport(tool.args)), 500)}\``)
          if (tool.result) lines.push(`  - result: ${truncate(this.#redactText(tool.result), 800).replace(/\n/gu, ' ⏎ ')}`)
        }
      }
      if (turn.assistant.length > 0) {
        lines.push('')
        lines.push('**Assistant**')
        for (const message of turn.assistant) {
          lines.push('')
          lines.push('```text')
          lines.push(truncate(this.#redactText(message.text), 4_000))
          lines.push('```')
        }
      }
      if (turn.images.length > 0) {
        lines.push('')
        lines.push('**Screenshots**')
        lines.push('')
        for (const image of turn.images) {
          lines.push(`- [${image.path}](${image.path}) — ${image.width ?? '?'}×${image.height ?? '?'}, ${formatBytes(image.bytes)}`)
        }
      }
      if (turn.ok === false) {
        lines.push('')
        lines.push(`**Error:** ${this.#redactText(turn.error ?? 'unknown')}`)
      }
    }
    lines.push('')
    lines.push('## Event counts')
    lines.push('')
    for (const [type, count] of [...this.eventTypes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40)) {
      lines.push(`- \`${type}\`: ${count}`)
    }
    lines.push('')
    lines.push('## Raw files')
    lines.push('')
    lines.push('- `events.jsonl` — every bridge/extension/plugin/DSH event with redaction')
    lines.push('- `summary.json` — machine-readable turn model')
    lines.push('- `environment.json` / `manifest.json` — run metadata')
    lines.push('- `screenshots/` — included screenshots (if enabled)')
    lines.push('- `dsh-session.*` — raw DSH session log (if enabled)')
    lines.push('')
    lines.push('Inline image bytes, pairing tokens, API keys, authorization headers, and secret-named fields are redacted. Full page content remains in the screenshots and in assistant/user text.')
    return lines.join('\n')
  }

  async exportBundle(options = {}) {
    const includeScreenshots = options.includeScreenshots !== false
    const includeSession = options.includeSession !== false
    await this.flush()
    this.record('companion', 'log.export', {
      includeScreenshots,
      includeSession,
      screenshots: this.screenshotFiles.length,
      events: this.counts.events,
    }, { severity: 'info' })
    await this.flush()

    const stats = this.#redactExport(this.stats())
    const summary = this.summary()
    const turns = this.serializeTurns()
    const events = await readFile(this.eventsPath, 'utf8').catch(() => '')
    const environment = this.#redactExport({
      ...this.meta,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      sessionId: this.sessionId,
      extension: this.context,
      generatedAt: isoNow(),
      redaction: 'tokens, API keys, authorization headers, secret fields, inline base64',
    })
    const manifest = {
      format: 'crazyagent-debug-bundle',
      version: 1,
      runId: this.runId,
      generatedAt: isoNow(),
      includeScreenshots,
      includeSession,
      stats,
      files: {},
      environment,
    }
    /** @type {Record<string, Uint8Array>} */
    const files = {
      'summary.md': strToU8(summary),
      'summary.json': strToU8(JSON.stringify(turns, null, 2)),
      'events.jsonl': strToU8(events),
      'environment.json': strToU8(JSON.stringify(environment, null, 2)),
    }
    if (includeScreenshots) {
      for (const screenshot of this.screenshotFiles) {
        try {
          const data = await readFile(join(this.screenshotsDir, screenshot.name))
          files[`screenshots/${screenshot.name}`] = new Uint8Array(data)
        } catch {
          // A missing screenshot is noted in the manifest rather than failing the export.
          this.signal('SCREENSHOT_MISSING', screenshot.name, 'warn')
        }
      }
    }
    let sessionNote = 'DSH session log was not requested or was not found.'
    if (includeSession) {
      const session = await this.#findSessionFile()
      if (session) {
        try {
          const info = await stat(session)
          const max = 50 * 1024 * 1024
          let data = await readFile(session)
          if (info.size > max) {
            data = data.subarray(data.length - max)
            sessionNote = `DSH session log was truncated to the last ${formatBytes(max)}.`
          }
          const name = session.endsWith('.zst') ? 'dsh-session.jsonl.zst' : 'dsh-session.jsonl'
          files[name] = new Uint8Array(data)
          sessionNote = `Included ${name} (${formatBytes(info.size)}).`
        } catch (error) {
          sessionNote = `Could not read DSH session log: ${error instanceof Error ? error.message : String(error)}`
        }
      }
    }
    files['README.txt'] = strToU8(`crazyAgent debug bundle
========================

This bundle was generated for development debugging. It contains:

- summary.md        Human-readable turn timeline, signals, screenshots, timings
- summary.json      Machine-readable turn model
- events.jsonl      Every recorded bridge/extension/plugin/DSH event
- environment.json  Runtime, model, and extension context
- screenshots/      Captured screenshots (if included)
- dsh-session.*     Raw DSH session log (if included)

Redactions: pairing tokens, API keys, authorization headers, secret-named
fields, and inline base64 image data are removed from JSONL events. Screenshots
are separate files and may contain page content.

${sessionNote}
`)
    manifest.files = Object.fromEntries(Object.entries(files).map(([name, data]) => [name, data.length]))
    files['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2))

    // Also keep the readable artifacts beside events.jsonl so the run folder
    // is useful without unzipping the bundle.
    await Promise.all([
      writeFile(join(this.dir, 'summary.md'), summary).catch(() => {}),
      writeFile(join(this.dir, 'summary.json'), JSON.stringify(turns, null, 2)).catch(() => {}),
      writeFile(join(this.dir, 'environment.json'), JSON.stringify(environment, null, 2)).catch(() => {}),
      writeFile(join(this.dir, 'manifest.json'), JSON.stringify(manifest, null, 2)).catch(() => {}),
    ])

    const zipped = zipSync(files, { level: 1 })
    const buffer = Buffer.from(zipped)
    const filename = `crazyagent-log-${this.runId}.zip`
    const path = join(this.exportsDir, filename)
    await writeFile(path, buffer)
    const inline = buffer.length <= this.maxInlineBytes
    const result = {
      ok: true,
      runId: this.runId,
      filename,
      sizeBytes: buffer.length,
      inline,
      path,
      note: inline ? 'Bundle downloaded in the side panel and written locally.' : 'Bundle is too large to send inline; use the local path.',
      stats: this.stats(),
      contents: Object.keys(files).sort(),
      sessionNote,
    }
    if (inline) result.base64 = buffer.toString('base64')
    return result
  }

  async #findSessionFile() {
    if (!this.sessionId) return undefined
    const sessionsRoot = join(String(this.meta.dshHome ?? ''), 'sessions')
    const stack = [{ dir: sessionsRoot, depth: 0 }]
    while (stack.length > 0) {
      const current = stack.pop()
      if (!current || current.depth > 4) continue
      let entries
      try {
        entries = await readdir(current.dir, { withFileTypes: true })
      } catch {
        continue
      }
      const dirEntry = entries.find(entry => entry.isDirectory() && entry.name === this.sessionId)
      if (dirEntry) {
        const sessionDir = join(current.dir, dirEntry.name)
        const files = await readdir(sessionDir).catch(() => [])
        const file = files.find(name => name === 'session.v4.jsonl')
          ?? files.find(name => name === 'session.jsonl')
          ?? files.find(name => name.startsWith('session.') && (name.endsWith('.jsonl') || name.endsWith('.zst')))
        if (file) return join(sessionDir, file)
      }
      for (const entry of entries) {
        if (entry.isDirectory()) stack.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 })
      }
    }
    return undefined
  }

  async close() {
    if (this.closed) return
    this.#flushFrameInSummary()
    this.#flushFrameOutSummary()
    await this.flush()
    this.record('companion', 'run.stop', { at: isoNow() }, { severity: 'info' })
    await this.flush()
    this.closed = true
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    await this.flushChain
  }
}