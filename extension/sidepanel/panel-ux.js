/**
 * Panel UX helpers (Tuff roadmap P5.3): terminal-style prompt recall and
 * plain-language recovery actions for provider errors. Both are DOM-free so
 * the panel can unit-test them without a browser.
 */

export const PROMPT_HISTORY_LIMIT = 50

/**
 * Last sent prompts, newest last, with an Up/Down recall cursor that keeps the
 * unsent draft so Down past the newest entry restores what the user was typing.
 * @param {number} [limit]
 */
export function createPromptHistory(limit = PROMPT_HISTORY_LIMIT) {
  const max = Math.max(1, Math.floor(Number(limit) || PROMPT_HISTORY_LIMIT))
  const entries = []
  let cursor = -1
  let draft = ''

  return Object.freeze({
    /** Record one sent prompt; consecutive duplicates are stored once. */
    push(text) {
      const value = String(text ?? '').trim()
      if (value.length === 0) return
      if (entries.at(-1) !== value) entries.push(value)
      while (entries.length > max) entries.shift()
      cursor = -1
      draft = ''
    },
    /** Older entry, or undefined when nothing was ever sent. */
    previous(current = '') {
      if (entries.length === 0) return undefined
      if (cursor === -1) {
        draft = String(current ?? '')
        cursor = entries.length
      }
      cursor = Math.max(0, cursor - 1)
      return entries[cursor]
    },
    /** Newer entry, then the saved draft, then undefined once already there. */
    next() {
      if (cursor === -1) return undefined
      cursor += 1
      if (cursor >= entries.length) {
        cursor = -1
        return draft
      }
      return entries[cursor]
    },
    reset() {
      cursor = -1
      draft = ''
    },
    get size() {
      return entries.length
    },
    get entries() {
      return [...entries]
    },
  })
}

const HELP_RULES = [
  {
    id: 'key',
    test: /(?:\b401\b|invalid[\s-]*api[\s-]*key|unauthorized|authentication failed|invalid key)/iu,
    title: 'The provider rejected the API key',
    detail: 'Update the key in Settings, then send again.',
    actions: [{ id: 'settings', label: 'Update key' }],
  },
  {
    id: 'credits',
    test: /(?:\b402\b|insufficient (?:credit|credits|funds|quota)|payment required|billing|out of credits)/iu,
    title: 'The account has no credit left',
    detail: 'Add credit with the provider, or switch to another model.',
    actions: [{ id: 'settings', label: 'Open settings' }, { id: 'model', label: 'Change model' }],
  },
  {
    id: 'model',
    test: /(?:\b404\b|model[\s_-]*not[\s_-]*found|no such model|unknown model)/iu,
    title: 'That model is not available',
    detail: 'Pick another model and send again.',
    actions: [{ id: 'model', label: 'Change model' }],
  },
  {
    id: 'rate-limit',
    test: /(?:\b429\b|rate[\s-]*limit|too many requests|quota exceeded)/iu,
    title: 'The provider is rate limiting this key',
    detail: 'Wait a moment and send again, or switch models.',
    actions: [{ id: 'model', label: 'Change model' }],
  },
]

/**
 * Plain-language recovery help for one provider error, or undefined when the
 * text matches no known failure. Actions are ids the panel already owns
 * (`settings`, `model`); nothing here sends input or changes state.
 * @param {string | {status?: unknown, code?: unknown, message?: unknown}} input
 * @returns {{id: string, title: string, detail: string, actions: Array<{id: string, label: string}>} | undefined}
 */
export function errorHelp(input) {
  const text = typeof input === 'string'
    ? input
    : [input?.status, input?.code, input?.message].filter(value => value !== undefined && value !== null).join(' ')
  if (typeof text !== 'string' || text.trim().length === 0) return undefined
  const found = HELP_RULES.find(rule => rule.test.test(text))
  return found
    ? { id: found.id, title: found.title, detail: found.detail, actions: found.actions.map(action => ({ ...action })) }
    : undefined
}
