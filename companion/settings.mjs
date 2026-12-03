/**
 * Companion-owned behavior settings, persisted next to the other browser-agent
 * state so phone-started and panel-less turns honor them too. The side panel
 * updates them through the `settings.update` control message; the remote API
 * only reads them (through `/state` health).
 *
 * B9a: `confirmIrreversible` arms the opt-in "Ask before submitting, sending,
 * paying, or deleting" confirmation flow. Off by default; with it off, behavior
 * is exactly as before.
 */

import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isRecord } from './protocol.mjs'

export const DEFAULT_SETTINGS = Object.freeze({
  confirmIrreversible: false,
  watchAutoSteer: true,
  diaryAutoSuggest: true,
  decisionModel: 'auto',
})

const DECISION_MODEL_MAX_CHARS = 120

/**
 * Normalize the companion's decision-model policy:
 * - `'auto'` (default): use `liquid/d1.3-ultra` on OpenRouter with chat fallback
 * - `'off'`: disable decision models and use the chat-completions judge
 * - explicit model ID (non-empty, no whitespace/control chars, ≤120 chars)
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeDecisionModelPolicy(value) {
  if (typeof value !== 'string') return 'auto'
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > DECISION_MODEL_MAX_CHARS) return 'auto'
  const lower = trimmed.toLowerCase()
  if (lower === 'auto' || lower === 'off') return lower
  if (/[\s\u0000-\u001f\u007f]/u.test(trimmed)) return 'auto'
  return trimmed
}

/**
 * Read the persisted settings. A missing, unreadable, or malformed file falls
 * back to the defaults; unknown keys are dropped, never forwarded.
 * @param {string} path
 * @returns {{confirmIrreversible: boolean, watchAutoSteer: boolean, diaryAutoSuggest: boolean, decisionModel: string}}
 */
export function readSettings(path) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
  if (!isRecord(parsed)) return { ...DEFAULT_SETTINGS }
  return {
    confirmIrreversible: parsed.confirmIrreversible === true,
    watchAutoSteer: parsed.watchAutoSteer !== false,
    diaryAutoSuggest: parsed.diaryAutoSuggest !== false,
    decisionModel: normalizeDecisionModelPolicy(parsed.decisionModel),
  }
}

/**
 * Persist settings atomically with owner-only permissions.
 * @param {string} path
 * @param {{confirmIrreversible?: unknown, watchAutoSteer?: unknown, diaryAutoSuggest?: unknown, decisionModel?: unknown}} settings
 * @returns {{confirmIrreversible: boolean, watchAutoSteer: boolean, diaryAutoSuggest: boolean, decisionModel: string}} the normalized stored value
 */
export function writeSettings(path, settings) {
  const normalized = {
    confirmIrreversible: isRecord(settings) && settings.confirmIrreversible === true,
    watchAutoSteer: !isRecord(settings) || settings.watchAutoSteer !== false,
    diaryAutoSuggest: !isRecord(settings) || settings.diaryAutoSuggest !== false,
    decisionModel: isRecord(settings) ? normalizeDecisionModelPolicy(settings.decisionModel) : 'auto',
  }
  const temp = `${path}.tmp`
  writeFileSync(temp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 })
  try {
    chmodSync(temp, 0o600)
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
  renameSync(temp, path)
  return normalized
}
