/**
 * Companion-owned, session-scoped pinned constraints (`<session_rules>`).
 *
 * Keeps explicit user constraints (e.g. "do not submit", "only prompt kimi")
 * pinned right beside every turn prompt in the active chat so short follow-ups
 * like "go" or "continue" do not drift out of scope. Cleared on `/new`, real
 * chat switch, and companion restart.
 */

export const SESSION_RULES_MAX = 8
export const SESSION_RULE_MAX_CHARS = 240
export const SESSION_RULES_BLOCK_MAX_CHARS = 2_200

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/gu
const PROMPT_XML_TAGS = /<\/?\s*(?:session_rules|user_diary(?:_site)?|user_confirmation|confirm_mode|marathon_mode|docs_mode|current_view|current_time|watcher_advisory|system)\b[^>]*>/giu

/**
 * Normalize one rule string to a safe single-line constraint.
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeSessionRule(raw) {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(PROMPT_XML_TAGS, ' ')
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, SESSION_RULE_MAX_CHARS)
    .trim()
}

export class SessionRules {
  /** @type {Array<{id: string, text: string}>} */
  #rules = []
  #seq = 0

  /** @returns {Array<{id: string, text: string}>} */
  snapshot() {
    return this.#rules.map(rule => Object.freeze({ id: rule.id, text: rule.text }))
  }

  /**
   * Add a pinned rule for the current chat. Duplicate rules (case-insensitive)
   * are idempotent.
   * @param {unknown} raw
   */
  add(raw) {
    const text = sanitizeSessionRule(raw)
    if (text.length === 0) {
      return { ok: false, code: 'EMPTY_RULE', error: 'Rule text is required.', rules: this.snapshot() }
    }
    const lower = text.toLowerCase()
    const existing = this.#rules.find(rule => rule.text.toLowerCase() === lower)
    if (existing !== undefined) {
      return { ok: true, added: false, duplicate: true, rule: { ...existing }, rules: this.snapshot() }
    }
    if (this.#rules.length >= SESSION_RULES_MAX) {
      return {
        ok: false,
        code: 'SESSION_RULES_LIMIT',
        error: `At most ${SESSION_RULES_MAX} pinned rules are allowed per chat.`,
        rules: this.snapshot(),
      }
    }
    const rule = { id: `rule-${++this.#seq}`, text }
    this.#rules.push(rule)
    return { ok: true, added: true, rule: { ...rule }, rules: this.snapshot() }
  }

  /**
   * Remove a pinned rule by ID (`rule-1`) or 1-based index (`1..N`).
   * @param {unknown} target
   */
  remove(target) {
    let idx = -1
    if (typeof target === 'number' && Number.isSafeInteger(target) && target >= 1 && target <= this.#rules.length) {
      idx = target - 1
    } else if (typeof target === 'string') {
      const trimmed = target.trim()
      if (/^\d+$/u.test(trimmed)) {
        const parsed = Number(trimmed)
        if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= this.#rules.length) idx = parsed - 1
      }
      if (idx < 0 && trimmed.length > 0) {
        idx = this.#rules.findIndex(rule => rule.id === trimmed)
      }
    }
    if (idx < 0) {
      return { ok: false, code: 'NOT_FOUND', error: 'Pinned rule not found.', rules: this.snapshot() }
    }
    const [removed] = this.#rules.splice(idx, 1)
    return { ok: true, removed: { ...removed }, rules: this.snapshot() }
  }

  clear() {
    const cleared = this.#rules.length
    this.#rules = []
    return { ok: true, cleared, rules: [] }
  }

  reset() {
    const changed = this.#rules.length > 0
    this.#rules = []
    return { changed, rules: [] }
  }
}

/**
 * Parse a `/pin` or `/unpin` chat command, or return `null` for ordinary text.
 * @param {unknown} text
 * @returns {{action: 'list'} | {action: 'add', text: string} | {action: 'clear'} | {action: 'remove', index: number} | null}
 */
export function parsePinCommand(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (/^\/pin$/iu.test(trimmed)) return { action: 'list' }
  const addMatch = /^\/pin\s+([\s\S]+)$/iu.exec(trimmed)
  if (addMatch !== null) {
    const body = addMatch[1].trim()
    return body.length > 0 ? { action: 'add', text: body } : { action: 'list' }
  }
  if (/^\/unpin(?:\s+all)?$/iu.test(trimmed)) return { action: 'clear' }
  const removeMatch = /^\/unpin\s+(\d+)$/iu.exec(trimmed)
  if (removeMatch !== null) {
    const index = Number(removeMatch[1])
    if (Number.isSafeInteger(index) && index >= 1) return { action: 'remove', index }
  }
  return null
}

/**
 * Format pinned session rules for injection immediately before the user prompt.
 * @param {Array<{id?: string, text: string}> | null | undefined} rules
 * @returns {string}
 */
export function formatSessionRulesBlock(rules) {
  if (!Array.isArray(rules) || rules.length === 0) return ''
  const header = '<session_rules>\nPinned constraints for this chat — obey strictly on every turn (including short "go" / "continue" follow-ups) unless the user explicitly overrides or unpins them:'
  const footer = '</session_rules>'
  const lines = [header]
  let total = header.length + footer.length + 1
  for (let i = 0; i < rules.length; i += 1) {
    const text = sanitizeSessionRule(rules[i]?.text)
    if (text.length === 0) continue
    const line = `${i + 1}. ${text}`
    if (total + line.length + 1 > SESSION_RULES_BLOCK_MAX_CHARS) break
    lines.push(line)
    total += line.length + 1
  }
  if (lines.length === 1) return ''
  lines.push(footer)
  return lines.join('\n')
}
