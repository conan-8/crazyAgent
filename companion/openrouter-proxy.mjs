/**
 * Loopback OpenRouter routing proxy.
 *
 * DSH configures OpenRouter through `llm-pi-ai`, which withholds OpenRouter's
 * `provider` routing field at the catalog layer, and OpenRouter only accepts
 * `{ provider: { sort: 'latency' } }` in the request JSON (there is no header
 * or `:latency` model suffix). Pointing DSH's generated `llm.patch.yml`
 * `baseURL` at this loopback relay injects latency-sorted routing on plain
 * OpenRouter chat/completions calls while keeping API keys, `x-session-id`,
 * cost accounting, `:floor`, and SSE streaming intact without forking DSH.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Agent as HttpAgent, createServer, request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { StringDecoder } from 'node:string_decoder'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { extractOpenRouterCostUsd, normalizeBaseUrl, splitRoutingSuffix } from './openrouter.mjs'

export const DEFAULT_OPENROUTER_ROUTING = 'latency'
const MAX_CHAT_BODY_BYTES = 64 * 1024 * 1024
const MAX_USAGE_JSON_BYTES = 2 * 1024 * 1024

const REQUEST_HOP_BY_HOP = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'proxy-connection',
  'proxy-authorization',
])

const RESPONSE_HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
])

/**
 * Normalize routing mode (`'latency'` default or `'off'`).
 * @param {unknown} value
 * @returns {'latency' | 'off'}
 */
export function normalizeOpenRouterRouting(value) {
  if (value === undefined || value === null) return DEFAULT_OPENROUTER_ROUTING
  const normalized = String(value).trim().toLowerCase()
  if (normalized === '') return DEFAULT_OPENROUTER_ROUTING
  if (normalized === 'latency' || normalized === 'off') return normalized
  throw new Error(`Invalid OpenRouter routing mode ${JSON.stringify(value)}; expected "latency" or "off"`)
}

/**
 * Whether a base URL targets OpenRouter itself (rather than a custom gateway).
 * @param {unknown} baseUrl
 * @returns {boolean}
 */
export function isOpenRouterBaseUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) return false
  try {
    const parsed = new URL(normalizeBaseUrl(baseUrl))
    const host = parsed.hostname.toLowerCase()
    return host === 'openrouter.ai' || host.endsWith('.openrouter.ai')
  } catch {
    return false
  }
}

/**
 * Effective routing strategy applied to chat/completions requests for telemetry.
 * @param {{ baseUrl?: unknown, modelId?: unknown, routing?: 'latency' | 'off', proxyActive?: boolean }} options
 * @returns {'latency' | 'floor' | 'direct'}
 */
export function effectiveOpenRouterRouting({ baseUrl, modelId, routing = DEFAULT_OPENROUTER_ROUTING, proxyActive = false } = {}) {
  if (!proxyActive || routing === 'off' || !isOpenRouterBaseUrl(baseUrl)) return 'direct'
  const { suffix } = splitRoutingSuffix(modelId)
  if (suffix === ':floor') return 'floor'
  return 'latency'
}

/**
 * Inject `{ provider: { sort: 'latency' } }` into a `/chat/completions` JSON
 * payload when routing is `'latency'`, no explicit `provider` object is set,
 * and the model id does not explicitly ask for `:floor`.
 * Never parses or logs credentials.
 * @param {Buffer} rawBuffer
 * @param {'latency' | 'off'} [routing]
 * @returns {{ body: Buffer, injected: boolean }}
 */
export function applyLatencyRoutingToBody(rawBuffer, routing = DEFAULT_OPENROUTER_ROUTING) {
  if (routing !== 'latency') return { body: rawBuffer, injected: false }
  let parsed
  try {
    parsed = JSON.parse(rawBuffer.toString('utf8'))
  } catch {
    return { body: rawBuffer, injected: false }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { body: rawBuffer, injected: false }
  }
  if (parsed.provider !== undefined) {
    return { body: rawBuffer, injected: false }
  }
  const { suffix } = splitRoutingSuffix(parsed.model)
  if (suffix === ':floor') {
    return { body: rawBuffer, injected: false }
  }
  parsed.provider = { sort: 'latency' }
  return {
    body: Buffer.from(JSON.stringify(parsed), 'utf8'),
    injected: true,
  }
}

/**
 * Prepare a `/chat/completions` JSON payload for OpenRouter:
 * - Injects `{ provider: { sort: 'latency' } }` when `routing === 'latency'`
 *   and no explicit `provider` or `:floor` suffix is set.
 * - Ensures `usage: { include: true }` so OpenRouter returns exact billed cost
 *   accounting (`usage.cost` and BYOK `cost_details`) on every response.
 * @param {Buffer} rawBuffer
 * @param {'latency' | 'off'} [routing]
 * @returns {{ body: Buffer, injected: boolean }}
 */
export function prepareOpenRouterChatBody(rawBuffer, routing = DEFAULT_OPENROUTER_ROUTING) {
  let parsed
  try {
    parsed = JSON.parse(rawBuffer.toString('utf8'))
  } catch {
    return { body: rawBuffer, injected: false }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { body: rawBuffer, injected: false }
  }
  let changed = false
  let injected = false
  if (routing === 'latency' && parsed.provider === undefined) {
    const { suffix } = splitRoutingSuffix(parsed.model)
    if (suffix !== ':floor') {
      parsed.provider = { sort: 'latency' }
      changed = true
      injected = true
    }
  }
  if (parsed.usage === undefined) {
    parsed.usage = { include: true }
    changed = true
  } else if (parsed.usage && typeof parsed.usage === 'object' && !Array.isArray(parsed.usage) && parsed.usage.include === undefined) {
    parsed.usage = { ...parsed.usage, include: true }
    changed = true
  }
  if (!changed) return { body: rawBuffer, injected: false }
  return {
    body: Buffer.from(JSON.stringify(parsed), 'utf8'),
    injected,
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function createDecompressor(encodingHeader) {
  const encoding = typeof encodingHeader === 'string' ? encodingHeader.trim().toLowerCase() : ''
  if (encoding === 'gzip' || encoding === 'x-gzip') return createGunzip()
  if (encoding === 'deflate') return createInflate()
  if (encoding === 'br') return createBrotliDecompress()
  return null
}

/**
 * Non-blocking response tap that extracts OpenRouter `usage` (and `cost`) from
 * SSE or JSON `/chat/completions` responses without delaying chunk forwarding.
 * `end(done)` guarantees `onUsage` runs before `res.end()` is called.
 */
function createOpenRouterResponseTap({ statusCode, headers, sessionId, onUsage }) {
  if (typeof onUsage !== 'function' || statusCode < 200 || statusCode >= 300) return null
  const contentType = typeof headers['content-type'] === 'string' ? headers['content-type'].toLowerCase() : ''
  const isSse = contentType.includes('text/event-stream')
  const isJson = !isSse && contentType.includes('application/json')
  if (!isSse && !isJson) return null

  let responseId = null
  let lastUsage = null
  const decoder = isSse ? new StringDecoder('utf8') : null
  let lineBuf = ''
  const jsonChunks = []
  let jsonBytes = 0
  let jsonOverflow = false
  let destroyed = false

  const processSseLine = rawLine => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (!line.startsWith('data:')) return
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') return
    let parsed
    try {
      parsed = JSON.parse(payload)
    } catch {
      return
    }
    if (!isPlainObject(parsed)) return
    if (typeof parsed.id === 'string' && parsed.id.length > 0) responseId = parsed.id
    if (isPlainObject(parsed.usage)) lastUsage = parsed.usage
  }

  const onDecodedChunk = chunk => {
    if (destroyed) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (isSse) {
      lineBuf += decoder.write(buf)
      const lines = lineBuf.split('\n')
      lineBuf = lines.pop() ?? ''
      for (const line of lines) processSseLine(line)
      return
    }
    if (jsonOverflow) return
    jsonBytes += buf.length
    if (jsonBytes > MAX_USAGE_JSON_BYTES) {
      jsonOverflow = true
      jsonChunks.length = 0
      return
    }
    jsonChunks.push(buf)
  }

  const finalize = () => {
    if (destroyed) return
    if (isSse) {
      lineBuf += decoder.end()
      if (lineBuf.length > 0) {
        processSseLine(lineBuf)
        lineBuf = ''
      }
      if (lastUsage !== null) {
        try {
          onUsage({ responseId, sessionId, costUsd: extractOpenRouterCostUsd(lastUsage), rawUsage: lastUsage })
        } catch {}
      }
      return
    }
    if (jsonOverflow || jsonChunks.length === 0) return
    let parsed
    try {
      parsed = JSON.parse(Buffer.concat(jsonChunks, jsonBytes).toString('utf8'))
    } catch {
      return
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed.usage)) return
    if (typeof parsed.id === 'string' && parsed.id.length > 0) responseId = parsed.id
    try {
      onUsage({ responseId, sessionId, costUsd: extractOpenRouterCostUsd(parsed.usage), rawUsage: parsed.usage })
    } catch {}
  }

  const decompressor = createDecompressor(headers['content-encoding'])
  if (!decompressor) {
    return {
      write: onDecodedChunk,
      end: done => {
        finalize()
        done()
      },
      destroy: () => {
        destroyed = true
      },
    }
  }

  decompressor.on('data', onDecodedChunk)
  return {
    write: chunk => {
      if (!destroyed) decompressor.write(chunk)
    },
    end: done => {
      if (destroyed) {
        done()
        return
      }
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        done()
      }
      decompressor.once('end', () => {
        finalize()
        finish()
      })
      decompressor.once('error', finish)
      decompressor.end()
    },
    destroy: () => {
      destroyed = true
      decompressor.destroy()
    },
  }
}

/**
 * Constant-time equality check for two ASCII secret strings.
 * @param {string} actual
 * @param {string} expected
 * @returns {boolean}
 */
function secretsMatch(actual, expected) {
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * Copy request headers excluding hop-by-hop headers (and optionally content-length).
 * @param {import('node:http').IncomingHttpHeaders} incoming
 * @param {boolean} dropContentLength
 * @returns {Record<string, string | string[]>}
 */
function forwardRequestHeaders(incoming, dropContentLength) {
  /** @type {Record<string, string | string[]>} */
  const out = {}
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (REQUEST_HOP_BY_HOP.has(lower)) continue
    if (dropContentLength && lower === 'content-length') continue
    out[key] = value
  }
  return out
}

/**
 * Copy response headers excluding hop-by-hop framing headers.
 * @param {import('node:http').IncomingHttpHeaders} incoming
 * @returns {Record<string, string | string[]>}
 */
function forwardResponseHeaders(incoming) {
  /** @type {Record<string, string | string[]>} */
  const out = {}
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue
    if (RESPONSE_HOP_BY_HOP.has(key.toLowerCase())) continue
    out[key] = value
  }
  return out
}

/**
 * Read a request stream up to `maxBytes`.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let finished = false
    const fail = err => {
      if (finished) return
      finished = true
      reject(err)
    }
    req.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        const err = new Error('Request body too large')
        err.code = 'PAYLOAD_TOO_LARGE'
        req.destroy()
        fail(err)
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (finished) return
      finished = true
      resolve(Buffer.concat(chunks, total))
    })
    req.on('error', fail)
    req.on('aborted', () => fail(Object.assign(new Error('Client aborted request body'), { code: 'CLIENT_ABORTED' })))
  })
}

/**
 * Start a loopback-only HTTP relay for DSH -> OpenRouter requests.
 *
 * Uses `node:http` / `node:https` directly rather than undici `fetch` so slow
 * reasoning streams never hit undici's 300s default headers/body timeout and
 * gzip/SSE framing passes through unchanged.
 *
 * @param {{
 *   upstreamBaseUrl: string,
 *   routing?: 'latency' | 'off',
 *   onError?: (message: string) => void,
 * }} options
 */
export async function createOpenRouterRoutingProxy(options) {
  let upstream = new URL(normalizeBaseUrl(options.upstreamBaseUrl))
  const routing = normalizeOpenRouterRouting(options.routing)
  const secret = randomBytes(24).toString('hex')
  const prefix = `/or/${secret}/v1`
  const httpAgent = new HttpAgent({ keepAlive: true })
  const httpsAgent = new HttpsAgent({ keepAlive: true })

  /** @param {string} rawUrl */
  const matchPrefixPath = rawUrl => {
    const qIndex = rawUrl.indexOf('?')
    const pathname = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex)
    const search = qIndex === -1 ? '' : rawUrl.slice(qIndex)
    // Expect `/or/<secret>/v1` optionally followed by `/...`
    if (!pathname.startsWith('/or/')) return null
    const afterOr = pathname.slice(4)
    const slashAfterSecret = afterOr.indexOf('/')
    if (slashAfterSecret === -1) return null
    const candidateSecret = afterOr.slice(0, slashAfterSecret)
    if (!secretsMatch(candidateSecret, secret)) return null
    const afterSecret = afterOr.slice(slashAfterSecret)
    if (afterSecret !== '/v1' && !afterSecret.startsWith('/v1/')) return null
    const remainder = afterSecret.slice(3) // '' or '/chat/completions' etc.
    return { remainder, search }
  }

  const server = createServer(async (req, res) => {
    const matched = matchPrefixPath(req.url ?? '/')
    if (!matched) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Not found' } }))
      return
    }

    const basePath = upstream.pathname.replace(/\/+$/, '')
    const targetPath = `${basePath}${matched.remainder}${matched.search}` || '/'
    const isHttps = upstream.protocol === 'https:'
    const requestFn = isHttps ? httpsRequest : httpRequest
    const agent = isHttps ? httpsAgent : httpAgent
    const isChatCompletions = req.method === 'POST' && matched.remainder === '/chat/completions'

    /** @type {Buffer | undefined} */
    let outgoingBody
    if (isChatCompletions) {
      try {
        const rawBody = await readRequestBody(req, MAX_CHAT_BODY_BYTES)
        outgoingBody = prepareOpenRouterChatBody(rawBody, routing).body
      } catch (error) {
        if (error?.code === 'PAYLOAD_TOO_LARGE') {
          if (!res.headersSent) {
            res.writeHead(413, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'Request body exceeds proxy limit' } }))
          }
          return
        }
        return
      }
    }

    const headers = forwardRequestHeaders(req.headers, isChatCompletions)
    if (outgoingBody !== undefined) {
      headers['content-length'] = String(outgoingBody.length)
    }

    const reqPort = upstream.port
      ? Number(upstream.port)
      : (isHttps ? 443 : 80)
    const sessionHeader = typeof req.headers['x-session-id'] === 'string' ? req.headers['x-session-id'] : null
    const upstreamReq = requestFn({
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: reqPort,
      path: targetPath,
      method: req.method,
      headers,
      agent,
      timeout: 0,
    }, upstreamRes => {
      res.socket?.setNoDelay?.(true)
      const statusCode = upstreamRes.statusCode ?? 502
      const responseHeaders = forwardResponseHeaders(upstreamRes.headers)
      res.writeHead(statusCode, responseHeaders)
      res.flushHeaders?.()
      const tap = isChatCompletions
        ? createOpenRouterResponseTap({
            statusCode,
            headers: upstreamRes.headers,
            sessionId: sessionHeader,
            onUsage: options.onUsage,
          })
        : null
      if (!tap) {
        upstreamRes.pipe(res)
        return
      }
      upstreamRes.on('data', chunk => {
        tap.write(chunk)
        if (!res.write(chunk)) upstreamRes.pause()
      })
      res.on('drain', () => {
        upstreamRes.resume()
      })
      upstreamRes.on('end', () => {
        tap.end(() => {
          if (!res.writableEnded) res.end()
        })
      })
      upstreamRes.on('error', () => {
        tap.destroy()
        if (!res.writableEnded) res.destroy()
      })
    })

    upstreamReq.setNoDelay?.(true)

    // In Node 18+, `req` emits `'close'` as soon as the request body is read,
    // before the response completes; client aborts surface on `res` `'close'`.
    res.on('close', () => {
      if (!res.writableEnded) {
        upstreamReq.destroy()
      }
    })

    upstreamReq.on('error', error => {
      const message = error instanceof Error ? error.message : String(error)
      try {
        options.onError?.(message)
      } catch {}
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: `Upstream OpenRouter request failed: ${message}` } }))
      } else {
        res.destroy()
      }
    })

    if (outgoingBody !== undefined) {
      upstreamReq.end(outgoingBody)
    } else {
      req.pipe(upstreamReq)
    }
  })

  // Match DSH's own unlimited inference window: no request/headers timeout.
  server.requestTimeout = 0
  server.headersTimeout = 0
  server.keepAliveTimeout = 60_000

  await new Promise((resolve, reject) => {
    const onError = error => {
      server.off('error', onError)
      reject(error)
    }
    server.once('error', onError)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError)
      resolve()
    })
  })

  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const baseUrl = `http://127.0.0.1:${port}${prefix}`

  return {
    baseUrl,
    port,
    routing,
    setUpstreamBaseUrl(nextUrl) {
      upstream = new URL(normalizeBaseUrl(nextUrl))
    },
    async stop() {
      httpAgent.destroy()
      httpsAgent.destroy()
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(() => resolve()))
    },
  }
}
