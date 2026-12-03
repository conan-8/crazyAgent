/**
 * Stateless client for OpenRouter's Decisions API (`POST /api/alpha/decisions`).
 *
 * Used by decision-backed companion gates (watcher judge, optional confirmation
 * gate, optional diary pre-filter). Zero browser tools; plain HTTP to the same
 * OpenRouter host that already receives the conversation — no new recipient.
 *
 * Security & fail-closed boundaries:
 * - Only runs when `baseUrl` resolves to `openrouter.ai` (other hosts return
 *   `status: 'unsupported'` so callers fall back cleanly).
 * - API key is sent only in the `Authorization` header and NEVER logged.
 * - Untrusted state payloads are passed strictly as data; every returned answer
 *   is type- and range-checked against the requested question definitions.
 */

import { isRecord } from './protocol.mjs'

export const DEFAULT_DECISION_MODEL_ID = 'liquid/d1.3-ultra'
export const DECISION_TIMEOUT_MS = 10_000
export const DECISION_PATH = '/api/alpha/decisions'

/**
 * Resolve the Decisions endpoint URL when `baseUrl` targets OpenRouter.
 * Returns `null` for non-OpenRouter hosts or unparsable URLs.
 * @param {unknown} baseUrl
 * @returns {string | null}
 */
export function resolveDecisionsEndpoint(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) return null
  let parsed
  try {
    parsed = new URL(baseUrl)
  } catch {
    return null
  }
  const host = parsed.hostname.toLowerCase()
  if (host !== 'openrouter.ai') return null
  return `${parsed.origin}${DECISION_PATH}`
}

/**
 * Normalize OpenRouter Decisions API usage fields into the watcher usage shape.
 * Decision models bill zero output tokens; missing/invalid numbers default to 0.
 * @param {unknown} rawUsage
 * @returns {{inputTokens: number, outputTokens: number, reasoningTokens: number, cacheReadTokens: number, totalTokens: number, costUsd: number}}
 */
export function normalizeDecisionUsage(rawUsage) {
  const usage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, totalTokens: 0, costUsd: 0 }
  if (!isRecord(rawUsage)) return usage
  const int = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0)
  const num = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
  usage.inputTokens = int(rawUsage.input_tokens ?? rawUsage.prompt_tokens)
  usage.outputTokens = int(rawUsage.output_tokens ?? rawUsage.completion_tokens)
  usage.totalTokens = int(rawUsage.total_tokens) || (usage.inputTokens + usage.outputTokens)
  usage.cacheReadTokens = int(rawUsage.cached_tokens ?? rawUsage.input_tokens_details?.cached_tokens)
  usage.costUsd = num(rawUsage.cost)
  return usage
}

function isProb(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}

/**
 * Validate a parsed Decisions API response body against the requested `questions` map.
 * Returns `null` on any structural or semantic deviation (fail-closed).
 *
 * Supported question types:
 * - `choice`: requires `choice` string present in `question.criteria`, `confidence` in [0, 1]
 *   (or derived from `probabilities[choice]` if omitted), and valid `probabilities` map if present.
 * - `noul`: requires `noul` probability in [0, 1].
 *
 * @param {unknown} body
 * @param {Record<string, {type: 'choice'|'noul', criteria?: Record<string, string>}>} questions
 * @returns {{answers: Record<string, any>, usage: ReturnType<typeof normalizeDecisionUsage>, model: string | null, provider: string | null} | null}
 */
export function parseDecisionsResponse(body, questions) {
  if (!isRecord(body) || !isRecord(body.answers) || !isRecord(questions)) return null
  const validated = {}
  for (const [key, spec] of Object.entries(questions)) {
    const raw = body.answers[key]
    if (!isRecord(raw)) return null
    if (spec.type === 'choice') {
      if (raw.type !== undefined && raw.type !== 'choice') return null
      const allowed = isRecord(spec.criteria) ? Object.keys(spec.criteria) : []
      if (typeof raw.choice !== 'string' || !allowed.includes(raw.choice)) return null
      /** @type {Record<string, number>} */
      const probabilities = {}
      if (raw.probabilities !== undefined) {
        if (!isRecord(raw.probabilities)) return null
        for (const [k, v] of Object.entries(raw.probabilities)) {
          if (!isProb(v)) return null
          probabilities[k] = v
        }
      }
      const confidence = isProb(raw.confidence)
        ? raw.confidence
        : (isProb(probabilities[raw.choice]) ? probabilities[raw.choice] : null)
      if (confidence === null) return null
      validated[key] = { type: 'choice', choice: raw.choice, confidence, probabilities }
    } else if (spec.type === 'noul') {
      if (raw.type !== undefined && raw.type !== 'noul') return null
      if (!isProb(raw.noul)) return null
      const confidence = isProb(raw.confidence) ? raw.confidence : Math.max(raw.noul, 1 - raw.noul)
      validated[key] = { type: 'noul', noul: raw.noul, confidence }
    } else {
      return null
    }
  }
  return {
    answers: validated,
    usage: normalizeDecisionUsage(body.usage),
    model: typeof body.model === 'string' ? body.model : null,
    provider: typeof body.provider === 'string' ? body.provider : null,
  }
}

/**
 * Execute one stateless Decisions API request. Never throws; always resolves to
 * a structured result object.
 *
 * @param {{
 *   apiKey: string | undefined | null,
 *   baseUrl: string | undefined | null,
 *   model?: string,
 *   state: unknown,
 *   questions: Record<string, {type: 'choice'|'noul', instructions: string, criteria?: Record<string, string>}>,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   setTimer?: (fn: () => void, ms: number) => any,
 *   clearTimer?: (handle: any) => void,
 * }} options
 */
export async function requestDecisions(options) {
  const now = options.now ?? (() => performance.now())
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? DECISION_TIMEOUT_MS
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = options.clearTimer ?? (handle => clearTimeout(handle))
  const startedAt = now()

  const emptyUsage = () => ({ inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, totalTokens: 0, costUsd: 0 })
  const fail = (status, httpStatus = null, errorName = undefined) => ({
    status,
    answers: null,
    usage: emptyUsage(),
    model: null,
    provider: null,
    durationMs: Math.max(0, Math.round(now() - startedAt)),
    httpStatus,
    ...(errorName !== undefined ? { errorName } : {}),
  })

  const apiKey = options.apiKey
  const model = typeof options.model === 'string' && options.model.trim().length > 0
    ? options.model.trim()
    : DEFAULT_DECISION_MODEL_ID
  if (typeof apiKey !== 'string' || apiKey.length === 0) return fail('no-config')
  const endpoint = resolveDecisionsEndpoint(options.baseUrl)
  if (endpoint === null) return fail('unsupported')

  const controller = new AbortController()
  const onExternalAbort = () => controller.abort()
  if (options.signal) {
    if (options.signal.aborted) controller.abort()
    else options.signal.addEventListener('abort', onExternalAbort, { once: true })
  }
  let timedOut = false
  const timer = setTimer(() => { timedOut = true; controller.abort() }, timeoutMs)

  let response
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': 'http://localhost',
        'X-Title': 'crazyAgent',
      },
      body: JSON.stringify({
        model,
        state: options.state,
        questions: options.questions,
      }),
      signal: controller.signal,
    })
  } catch (error) {
    clearTimer(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
    const aborted = controller.signal.aborted
    return fail(aborted ? (timedOut ? 'timeout' : 'aborted') : 'error', null, aborted ? undefined : String(error?.name ?? 'Error'))
  }
  clearTimer(timer)
  options.signal?.removeEventListener('abort', onExternalAbort)

  if (controller.signal.aborted) {
    return fail(timedOut ? 'timeout' : 'aborted', response.status)
  }
  if (!response.ok) {
    const status = response.status === 429 ? 'rate-limited'
      : (response.status === 404 || response.status === 501 ? 'unsupported' : 'http-error')
    return fail(status, response.status)
  }

  let parsedBody
  try {
    parsedBody = await response.json()
  } catch {
    return fail('bad-response', response.status)
  }

  const validated = parseDecisionsResponse(parsedBody, options.questions)
  if (validated === null) {
    return fail('bad-response', response.status)
  }
  return {
    status: 'ok',
    answers: validated.answers,
    usage: validated.usage,
    model: validated.model,
    provider: validated.provider,
    durationMs: Math.max(0, Math.round(now() - startedAt)),
    httpStatus: response.status,
  }
}
