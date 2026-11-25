/**
 * Coalesce high-frequency streamed text/reasoning deltas into bounded UI flushes.
 *
 * Keeps DOM updates at most once per animation frame (with a timer fallback when
 * backgrounded) while flushing immediately on kind switches, size caps, or
 * lifecycle boundaries.
 */

export function createStreamBatcher(options = {}) {
  const {
    schedule,
    cancelSchedule,
    onFlush,
    maxChunkChars = 2_048,
  } = options

  /** @type {{kind: string, chunks: string[], chars: number} | null} */
  let pending = null
  let token = null
  let flushing = false

  const clearScheduled = () => {
    if (token === null) return
    const handle = token
    token = null
    cancelSchedule?.(handle)
  }

  const flush = () => {
    clearScheduled()
    if (pending === null || flushing) return false
    const current = pending
    pending = null
    const text = current.chunks.join('')
    if (text.length === 0) return false
    flushing = true
    try {
      onFlush?.(current.kind, text)
    } finally {
      flushing = false
    }
    return true
  }

  /**
   * @param {string} kind
   * @param {string} text
   */
  const push = (kind, text) => {
    if (typeof kind !== 'string' || kind.length === 0) return
    if (typeof text !== 'string' || text.length === 0) return
    if (pending !== null && pending.kind !== kind) flush()
    if (pending === null) {
      pending = { kind, chunks: [text], chars: text.length }
    } else {
      pending.chunks.push(text)
      pending.chars += text.length
    }
    if (pending.chars >= maxChunkChars) {
      flush()
      return
    }
    if (token === null) {
      if (typeof schedule !== 'function') {
        flush()
        return
      }
      let fired = false
      const handle = schedule(() => {
        fired = true
        token = null
        flush()
      })
      if (!fired && pending !== null) token = handle
    }
  }

  const discard = () => {
    clearScheduled()
    pending = null
  }

  const hasPending = () => pending !== null

  return { push, flush, discard, hasPending }
}
