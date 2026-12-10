/**
 * Recently used models for the composer's model menu.
 *
 * A recent entry is just `{ baseUrl, id }`: the provider endpoint plus the
 * model id. The list is most-recent first, deduplicated, and capped. Pure
 * helpers only; app.js owns storage and rendering.
 */

export const RECENT_MODELS_KEY = 'crazyagent.recentModels'
export const RECENT_MODELS_LIMIT = 5

/** @param {unknown} id */
export function baseModelId(id) {
  return typeof id === 'string' ? id : ''
}

/**
 * @param {unknown} baseUrl
 * @param {unknown} id
 */
function recentKey(baseUrl, id) {
  return `${typeof baseUrl === 'string' ? baseUrl : ''}\n${baseModelId(id)}`
}

/**
 * Validates a stored list: keeps well-formed entries in order, drops
 * duplicates, and caps the length.
 * @param {unknown} value
 * @param {number} [limit]
 * @returns {Array<{baseUrl: string, id: string}>}
 */
export function normalizeRecentModels(value, limit = RECENT_MODELS_LIMIT) {
  if (!Array.isArray(value)) return []
  const out = []
  const seen = new Set()
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const baseUrl = typeof item.baseUrl === 'string' ? item.baseUrl.trim() : ''
    const id = baseModelId(typeof item.id === 'string' ? item.id.trim() : '')
    if (!baseUrl || !id) continue
    const key = recentKey(baseUrl, id)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ baseUrl, id })
    if (out.length >= limit) break
  }
  return out
}

/**
 * Moves (or adds) a model to the front of the recent list.
 * @param {unknown} list
 * @param {{baseUrl?: unknown, id?: unknown}} model
 * @param {number} [limit]
 * @returns {Array<{baseUrl: string, id: string}>}
 */
export function recordRecentModel(list, model, limit = RECENT_MODELS_LIMIT) {
  const current = normalizeRecentModels(list, Number.POSITIVE_INFINITY)
  const baseUrl = typeof model?.baseUrl === 'string' ? model.baseUrl.trim() : ''
  const id = baseModelId(typeof model?.id === 'string' ? model.id.trim() : '')
  if (!baseUrl || !id) return current.slice(0, limit)
  const key = recentKey(baseUrl, id)
  return [{ baseUrl, id }, ...current.filter(item => recentKey(item.baseUrl, item.id) !== key)].slice(0, limit)
}

/** @param {unknown} a @param {unknown} b */
export function sameRecentModels(a, b) {
  const left = normalizeRecentModels(a, Number.POSITIVE_INFINITY)
  const right = normalizeRecentModels(b, Number.POSITIVE_INFINITY)
  return left.length === right.length && left.every((item, index) => recentKey(item.baseUrl, item.id) === recentKey(right[index].baseUrl, right[index].id))
}

/**
 * Picks the menu entries for the recent list, in recent order. Recents whose
 * provider or model is no longer available are skipped, not shown stale.
 * @template {{provider: {baseUrl: string}, model: {id: string}}} T
 * @param {T[]} entries
 * @param {unknown} recent
 * @returns {T[]}
 */
export function pickRecentEntries(entries, recent) {
  const byKey = new Map()
  for (const entry of entries) {
    const key = recentKey(entry?.provider?.baseUrl, entry?.model?.id)
    if (!byKey.has(key)) byKey.set(key, entry)
  }
  const out = []
  for (const item of normalizeRecentModels(recent)) {
    const entry = byKey.get(recentKey(item.baseUrl, item.id))
    if (entry) out.push(entry)
  }
  return out
}
