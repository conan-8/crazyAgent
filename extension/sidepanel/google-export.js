const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_RETRIES = 4
const MIN_EXPORT_INTERVAL_MS = 250
const DEFAULT_EXPORT_CACHE_TTL_MS = 15_000

/**
 * Compute bounded exponential backoff delay for Google Drive export retries,
 * honoring numeric Retry-After headers within [250ms, 15s].
 */
export function googleExportRetryDelayMs(retryAfter, attempt) {
  const seconds = retryAfter !== null && /^\s*\d+(?:\.\d+)?\s*$/u.test(retryAfter ?? '') ? Number(retryAfter) : Number.NaN
  if (Number.isFinite(seconds)) return Math.min(15_000, Math.max(250, Math.round(seconds * 1_000)))
  return Math.min(15_000, 1_200 * (2 ** attempt))
}

function exportFailure(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Shared authenticated Google Workspace Drive export client (text + binary),
 * providing per-target request serialization, 250ms pacing, 429/503 cooldowns,
 * and fail-closed 15s read/verify caching.
 *
 * @param {{
 *   urlFor: (tabUrl: unknown, format?: string, io?: Record<string, any>) => string | undefined,
 *   idFor: (tabUrl: unknown) => string | undefined,
 *   errorPrefix: string,
 *   appName: string,
 *   unsupportedMessage: string,
 *   mutationSubject?: string,
 * }} config
 */
export function createGoogleExportClient({
  urlFor,
  idFor,
  errorPrefix,
  appName,
  unsupportedMessage,
  mutationSubject = 'document',
}) {
  const exportQueues = new Map()
  const exportCooldowns = new Map()
  const exportAttempts = new Map()
  const exportCache = new Map()

  async function performExport(tabUrl, format, io, target, coordinated) {
    const fetcher = io.fetch ?? fetch
    const sleep = io.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    const now = io.now ?? (() => Date.now())
    const timeoutMs = io.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const retries = io.retries ?? DEFAULT_RETRIES
    const responseType = io.responseType === 'arrayBuffer' ? 'arrayBuffer' : 'text'
    let rateLimitRetries = 0
    let rateLimitWaitMs = 0
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (coordinated) exportAttempts.set(target, now())
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetcher(target, { credentials: 'include', redirect: 'follow', signal: controller.signal })
        if ([429, 503].includes(response.status)) {
          const delay = googleExportRetryDelayMs(response.headers?.get?.('retry-after') ?? null, attempt)
          if (coordinated) exportCooldowns.set(target, now() + delay)
          if (attempt < retries) {
            rateLimitRetries += 1
            rateLimitWaitMs += delay
            await sleep(delay)
            continue
          }
        }
        if (!response.ok) {
          const code = [401, 403].includes(response.status) ? `${errorPrefix}_EXPORT_PERMISSION`
            : response.status === 404 ? `${errorPrefix}_EXPORT_NOT_FOUND`
              : [429, 503].includes(response.status) ? `${errorPrefix}_EXPORT_RATE_LIMIT` : `${errorPrefix}_EXPORT_HTTP`
          throw exportFailure(code, `${appName} export returned ${response.status}; no ${mutationSubject} mutation was attempted by this read`)
        }
        if (coordinated) exportCooldowns.delete(target)
        const id = idFor(tabUrl)
        if (responseType === 'arrayBuffer') {
          const raw = await response.arrayBuffer()
          const bytes = new Uint8Array(raw).slice().buffer
          return { bytes, id, url: target, rateLimitRetries, rateLimitWaitMs }
        }
        return { body: await response.text(), id, url: target, rateLimitRetries, rateLimitWaitMs }
      } catch (error) {
        if (error?.code?.startsWith(`${errorPrefix}_`)) throw error
        const timedOut = controller.signal.aborted
        throw exportFailure(
          timedOut ? `${errorPrefix}_EXPORT_TIMEOUT` : `${errorPrefix}_EXPORT_FAILED`,
          `${appName} export ${timedOut ? `timed out after ${timeoutMs}ms` : 'failed'}: ${error instanceof Error ? error.message : String(error)}`,
        )
      } finally {
        clearTimeout(timer)
      }
    }
    throw exportFailure(`${errorPrefix}_EXPORT_FAILED`, `${appName} export exhausted its bounded attempts`)
  }

  function invalidate(tabUrl) {
    if (tabUrl === undefined) {
      exportCache.clear()
      return
    }
    const id = idFor(tabUrl)
    if (!id) return
    for (const [target, entry] of exportCache.entries()) {
      if (entry.id === id) exportCache.delete(target)
    }
  }

  function seed(tabUrl, format, payload, source = 'verify', nowMs = Date.now(), io = {}) {
    const target = urlFor(tabUrl, format, io)
    const id = idFor(tabUrl)
    if (!target || !id) return false
    if (typeof payload === 'string') {
      exportCache.set(target, { responseType: 'text', body: payload, id, url: target, source, fetchedAt: nowMs })
      return true
    }
    if (payload instanceof ArrayBuffer || ArrayBuffer.isView(payload)) {
      const view = payload instanceof ArrayBuffer
        ? new Uint8Array(payload)
        : new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
      exportCache.set(target, { responseType: 'arrayBuffer', bytes: view.slice().buffer, id, url: target, source, fetchedAt: nowMs })
      return true
    }
    return false
  }

  async function fetchExport(tabUrl, format, io = {}) {
    const target = urlFor(tabUrl, format, io)
    if (!target) throw exportFailure(`${errorPrefix}_EXPORT_URL_UNSUPPORTED`, unsupportedMessage)
    const responseType = io.responseType === 'arrayBuffer' ? 'arrayBuffer' : 'text'
    const coordinated = io.coordinate ?? !io.fetch
    if (!coordinated) return performExport(tabUrl, format, io, target, false)
    const now = io.now ?? (() => Date.now())
    const sleep = io.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    const previous = exportQueues.get(target) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(async () => {
      const allowCache = io.allowCache === 'read' || io.allowCache === 'any' ? io.allowCache : undefined
      const cacheTtlMs = Number.isFinite(io.cacheTtlMs) && io.cacheTtlMs >= 0 ? io.cacheTtlMs : DEFAULT_EXPORT_CACHE_TTL_MS
      if (allowCache) {
        const cached = exportCache.get(target)
        if (cached && cached.responseType === responseType) {
          if (now() - cached.fetchedAt <= cacheTtlMs) {
            if (allowCache === 'any' || cached.source === 'read') {
              return responseType === 'arrayBuffer'
                ? { bytes: new Uint8Array(cached.bytes).slice().buffer, id: cached.id, url: cached.url, rateLimitRetries: 0, rateLimitWaitMs: 0, fromCache: true }
                : { body: cached.body, id: cached.id, url: cached.url, rateLimitRetries: 0, rateLimitWaitMs: 0, fromCache: true }
            }
          } else {
            exportCache.delete(target)
          }
        }
      }
      const lastAttempt = exportAttempts.get(target)
      const nextAttempt = lastAttempt === undefined ? 0 : lastAttempt + MIN_EXPORT_INTERVAL_MS
      const wait = Math.max(exportCooldowns.get(target) ?? 0, nextAttempt) - now()
      if (wait > 0) await sleep(wait)
      const result = await performExport(tabUrl, format, io, target, true)
      if (io.cacheSource === 'read' || io.cacheSource === 'verify') {
        if (responseType === 'arrayBuffer' && result.bytes instanceof ArrayBuffer) {
          exportCache.set(target, { responseType: 'arrayBuffer', bytes: new Uint8Array(result.bytes).slice().buffer, id: result.id, url: result.url, source: io.cacheSource, fetchedAt: now() })
        } else if (typeof result.body === 'string') {
          exportCache.set(target, { responseType: 'text', body: result.body, id: result.id, url: result.url, source: io.cacheSource, fetchedAt: now() })
        }
      }
      return result
    })
    const gate = run.catch(() => {})
    exportQueues.set(target, gate)
    try {
      return await run
    } finally {
      if (exportQueues.get(target) === gate) exportQueues.delete(target)
    }
  }

  return { invalidate, seed, fetchExport }
}
