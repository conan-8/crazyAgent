const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_RETRIES = 4
const MIN_EXPORT_INTERVAL_MS = 250
const DEFAULT_EXPORT_CACHE_TTL_MS = 15_000
const exportQueues = new Map()
const exportCooldowns = new Map()
const exportAttempts = new Map()
const exportCache = new Map()

function exportFailure(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function docsDocumentId(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.hostname !== 'docs.google.com') return undefined
    const match = /^\/document\/d\/([a-zA-Z0-9_-]+)(?:\/|$)/u.exec(url.pathname)
    return match?.[1]
  } catch {
    return undefined
  }
}

export function docsTabId(value) {
  if (!docsDocumentId(value)) return undefined
  try {
    const tab = new URL(value).searchParams.get('tab')
    return tab && /^t\.[a-zA-Z0-9_-]+$/u.test(tab) ? tab : undefined
  } catch {
    return undefined
  }
}

export function docsExportUrl(value, format = 'html') {
  const id = docsDocumentId(value)
  if (!id || !['html', 'txt', 'md'].includes(format)) return undefined
  const tab = docsTabId(value)
  return `https://docs.google.com/document/d/${id}/export?format=${format}${tab ? `&tab=${encodeURIComponent(tab)}` : ''}`
}

export function docsExportRetryDelayMs(retryAfter, attempt) {
  const seconds = retryAfter !== null && /^\s*\d+(?:\.\d+)?\s*$/u.test(retryAfter ?? '') ? Number(retryAfter) : Number.NaN
  if (Number.isFinite(seconds)) return Math.min(15_000, Math.max(250, Math.round(seconds * 1_000)))
  return Math.min(15_000, 1_200 * (2 ** attempt))
}

async function performExport(tabUrl, format, io, target, coordinated) {
  const fetcher = io.fetch ?? fetch
  const sleep = io.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const now = io.now ?? (() => Date.now())
  const timeoutMs = io.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retries = io.retries ?? DEFAULT_RETRIES
  let rateLimitRetries = 0
  let rateLimitWaitMs = 0
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (coordinated) exportAttempts.set(target, now())
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetcher(target, { credentials: 'include', redirect: 'follow', signal: controller.signal })
      if ([429, 503].includes(response.status)) {
        const delay = docsExportRetryDelayMs(response.headers?.get?.('retry-after') ?? null, attempt)
        if (coordinated) exportCooldowns.set(target, now() + delay)
        if (attempt < retries) {
          rateLimitRetries += 1
          rateLimitWaitMs += delay
          await sleep(delay)
          continue
        }
      }
      if (!response.ok) {
        const code = [401, 403].includes(response.status) ? 'DOCS_EXPORT_PERMISSION'
          : response.status === 404 ? 'DOCS_EXPORT_NOT_FOUND'
            : [429, 503].includes(response.status) ? 'DOCS_EXPORT_RATE_LIMIT' : 'DOCS_EXPORT_HTTP'
        throw exportFailure(code, `Docs export returned ${response.status}; no document mutation was attempted by this read`)
      }
      if (coordinated) exportCooldowns.delete(target)
      return { body: await response.text(), id: docsDocumentId(tabUrl), url: target, rateLimitRetries, rateLimitWaitMs }
    } catch (error) {
      if (error?.code?.startsWith('DOCS_')) throw error
      const timedOut = controller.signal.aborted
      throw exportFailure(timedOut ? 'DOCS_EXPORT_TIMEOUT' : 'DOCS_EXPORT_FAILED', `Docs export ${timedOut ? `timed out after ${timeoutMs}ms` : 'failed'}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      clearTimeout(timer)
    }
  }
  throw exportFailure('DOCS_EXPORT_FAILED', 'Docs export exhausted its bounded attempts')
}

export function invalidateDocsExportCache(tabUrl) {
  if (tabUrl === undefined) {
    exportCache.clear()
    return
  }
  const id = docsDocumentId(tabUrl)
  if (!id) return
  for (const [target, entry] of exportCache.entries()) {
    if (entry.id === id) exportCache.delete(target)
  }
}

export function seedDocsExportCache(tabUrl, format = 'html', body, source = 'verify', nowMs = Date.now()) {
  const target = docsExportUrl(tabUrl, format)
  const id = docsDocumentId(tabUrl)
  if (!target || !id || typeof body !== 'string') return false
  exportCache.set(target, { body, id, url: target, source, fetchedAt: nowMs })
  return true
}

export async function docsFetchExport(tabUrl, format = 'html', io = {}) {
  const target = docsExportUrl(tabUrl, format)
  if (!target) throw exportFailure('DOCS_EXPORT_URL_UNSUPPORTED', 'A supported https://docs.google.com/document/d/ URL is required')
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
      if (cached) {
        if (now() - cached.fetchedAt <= cacheTtlMs) {
          if (allowCache === 'any' || cached.source === 'read') {
            return { body: cached.body, id: cached.id, url: cached.url, rateLimitRetries: 0, rateLimitWaitMs: 0, fromCache: true }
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
      exportCache.set(target, { body: result.body, id: result.id, url: result.url, source: io.cacheSource, fetchedAt: now() })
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
