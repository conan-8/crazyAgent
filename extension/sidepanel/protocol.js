/** Wire constants shared by the side panel and the companion. */

export const PROTOCOL_VERSION = 1
export const DEFAULT_BRIDGE_URL = 'ws://127.0.0.1:17871/bridge'

/**
 * @typedef {Object} Settings
 * @property {string} bridgeUrl
 * @property {string} token
 * @property {number} captureWidth
 * @property {number} quality
 * @property {boolean} autoCapture
 * @property {boolean} paused
 * @property {string} [reasoningEffort]
 */

/** @param {string} value @param {number} max */
export function truncate(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** @param {unknown} error */
export function errorMessage(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return String(error)
}

/** @param {number} ms */
export function shortDuration(ms) {
  if (!Number.isFinite(ms)) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

/** @param {number} bytes */
export function formatBytes(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`
  return `${(value / (1024 * 1024)).toFixed(2)} MiB`
}

/**
 * @typedef {Object} BridgeClose
 * @property {'auth' | 'executor' | 'replaced' | 'offline'} kind
 * @property {string} message
 * @property {string} actionLabel
 * @property {boolean} reconnect
 * @property {string} phase
 */

/**
 * Decide what the panel does when the bridge socket closes.
 *
 * The bridge keeps one UI slot. A second side panel (or the background
 * executor) takes that slot by evicting the current one with code 4000.
 * Reconnecting after that eviction would evict the new owner in turn, so the
 * panel only reconnects when the companion itself is unreachable.
 *
 * @param {{code?: number, reason?: string}} event
 * @returns {BridgeClose}
 */
export function classifyBridgeClose(event) {
  const code = Number(event?.code ?? 0)
  const reason = String(event?.reason ?? '')
  if (code === 4001) {
    return {
      kind: 'auth',
      message: 'Invalid pairing token. Copy the token printed by npm run dev into Settings.',
      actionLabel: 'Open settings',
      reconnect: false,
      phase: 'Companion offline',
    }
  }
  if (code === 4000) {
    if (reason.includes('background executor')) {
      return {
        kind: 'executor',
        message: 'The background executor took over the bridge. Reconnecting…',
        actionLabel: 'Reconnect',
        reconnect: true,
        phase: 'Companion offline',
      }
    }
    return {
      kind: 'replaced',
      message: 'Another crazyAgent panel took over the bridge. Close the other panel, then reconnect.',
      actionLabel: 'Reconnect',
      reconnect: false,
      phase: 'Replaced by another panel',
    }
  }
  return {
    kind: 'offline',
    message: 'Companion offline. Start it with npm run dev, then reconnect.',
    actionLabel: 'Reconnect',
    reconnect: true,
    phase: 'Companion offline',
  }
}
