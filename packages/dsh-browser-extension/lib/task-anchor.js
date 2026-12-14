/**
 * Cache-safe task anchor for long non-Marathon turns (Tuff roadmap P5.2).
 *
 * A long ordinary turn drifts from the user's original request as early
 * messages age. Every `every` tool calls the provider appends one short,
 * clipped reminder of the claimed user prompt to the END of the newest tool
 * result. Earlier messages are never touched, so every prompt-cached prefix
 * stays byte-identical and only the freshest block changes.
 *
 * Marathon / plan turns are skipped: `browser_plan` and `<marathon_mode>`
 * already carry the plan forward.
 */

export const TASK_ANCHOR_EVERY = 20
export const TASK_ANCHOR_MAX_CHARS = 800

/** Turn-ending control tools never carry the reminder. */
const CONTROL_TOOLS = new Set(['browser_plan', 'agent_request_help', 'agent_request_confirmation'])

/** Blocks the companion or provider inject into a claimed user message. */
const INJECTED_BLOCKS = [
  'current_view', 'current_time', 'docs_mode', 'marathon_mode', 'marathon_off',
  'confined_mode', 'consult_mode', 'watcher_advisory', 'user_diary', 'user_diary_site',
  'user_diary_suggestion', 'session_rules', 'confirm_mode', 'user_confirmation',
]
/** Bare sentences the companion appends outside any block. */
const INJECTED_SENTENCES = [
  /\(No screenshot is attached for this turn\.[^)]*\)/giu,
]

/**
 * Remove injected view/mode/diary blocks so an anchor quotes the user's own
 * words. A claimed message carries `<current_view>` and friends ahead of the
 * prompt, which would otherwise fill the whole clipped reminder.
 * @param {unknown} text
 * @returns {string}
 */
export function stripInjectedBlocks(text) {
  let out = String(text ?? '')
  for (const tag of INJECTED_BLOCKS) {
    out = out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'giu'), ' ')
    out = out.replace(new RegExp(`<${tag}\\b[^>]*/>`, 'giu'), ' ')
  }
  for (const sentence of INJECTED_SENTENCES) out = out.replace(sentence, ' ')
  return out
}

function sanitize(text) {
  return String(text ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

/**
 * Clip one claimed prompt to a bounded single-line reminder body.
 * @param {unknown} text
 * @param {number} [maxChars]
 * @returns {string}
 */
export function clipAnchorPrompt(text, maxChars = TASK_ANCHOR_MAX_CHARS) {
  const limit = Math.max(1, Math.floor(Number(maxChars) || TASK_ANCHOR_MAX_CHARS))
  const clean = sanitize(stripInjectedBlocks(text))
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 1)}…`
}

/**
 * @param {{isPlanActive?: () => boolean, every?: number, maxChars?: number}} [options]
 */
export function createTaskAnchor(options = {}) {
  const isPlanActive = typeof options.isPlanActive === 'function' ? options.isPlanActive : () => false
  const every = Math.max(1, Math.floor(Number(options.every) || TASK_ANCHOR_EVERY))
  const maxChars = Math.max(1, Math.floor(Number(options.maxChars) || TASK_ANCHOR_MAX_CHARS))
  let prompt = ''
  let calls = 0

  return Object.freeze({
    /** A newly claimed user message starts a fresh count and anchors the new request. */
    claim(text) {
      prompt = clipAnchorPrompt(text, maxChars)
      calls = 0
    },
    reset() {
      prompt = ''
      calls = 0
    },
    /**
     * Count one tool call and return the reminder text when this call lands on
     * an anchor round, or undefined when nothing should be appended.
     * @param {string} toolName
     * @returns {string | undefined}
     */
    note(toolName) {
      calls += 1
      if (prompt.length === 0) return undefined
      if (CONTROL_TOOLS.has(toolName)) return undefined
      if (isPlanActive()) return undefined
      if (calls % every !== 0) return undefined
      return `task anchor (tool call ${calls} of this turn): the user asked — ${prompt}. Keep answering that request; do not drift into unrelated work.`
    },
    get calls() {
      return calls
    },
  })
}
