#!/usr/bin/env node
/**
 * S0 OpenRouter effort & `:nitro` wire-behavior probe.
 *
 * Sends one identical short reasoning prompt across `off`, `minimal`, `low`,
 * `medium`, and `high` (plus an optional `<model>:nitro` check) using the same
 * OpenRouter wire payload as DSH (`reasoning: { effort }`, with `off` -> `none`)
 * so S2 tier mapping can rely on measured OpenRouter behavior instead of guesses.
 *
 * Privacy & security:
 * - Never prints API keys.
 * - Reads the key only from `CRAZYAGENT_API_KEY` (or `--key-env <VAR>`),
 *   never from `.dsh-home/browser-agent/api-key`.
 *
 * Usage:
 *   node scripts/probe-openrouter-effort.mjs --dry-run
 *   CRAZYAGENT_API_KEY=... node scripts/probe-openrouter-effort.mjs [--repeat 2] [--lookup-provider] [--json]
 *   CRAZYAGENT_API_KEY=... node scripts/probe-openrouter-effort.mjs --efforts off,minimal,low,medium,high --no-nitro
 */

import { pathToFileURL } from 'node:url'
import { fetchGenerationMeta } from './lookup-openrouter-provider.mjs'

export const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'
export const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash-1017'
export const DEFAULT_EFFORTS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high'])
export const DEFAULT_PROMPT = 'A document has 5 sections. Section 2 has 3 subsections, Section 4 has 4 subsections, and the others have 2 each. You delete 1 subsection from every even-numbered section and add 2 to Section 3. How many total subsections remain? Reply with just the final integer.'

/**
 * Map a crazyAgent effort label to OpenRouter's wire `reasoning.effort` value
 * (matching `companion/openrouter.mjs` `buildLlmPatch`).
 * @param {string} effort
 */
export function toWireEffort(effort) {
  const norm = String(effort ?? '').trim().toLowerCase()
  return norm === 'off' ? 'none' : norm
}

/**
 * Build the exact OpenRouter `/chat/completions` request payload for one probe.
 * @param {{model: string, effort: string, prompt?: string, maxTokens?: number}} options
 */
export function buildProbePayload(options) {
  const wireEffort = toWireEffort(options.effort)
  return {
    model: options.model,
    stream: true,
    stream_options: { include_usage: true },
    temperature: 0,
    max_tokens: Number.isInteger(options.maxTokens) && options.maxTokens > 0 ? options.maxTokens : 1024,
    reasoning: { effort: wireEffort },
    messages: [
      { role: 'user', content: options.prompt ?? DEFAULT_PROMPT },
    ],
  }
}

/**
 * Parse a streamed OpenAI/OpenRouter SSE response into timing, reasoning, and token stats.
 * @param {Response} response
 * @param {number} startedAt
 * @param {() => number} [now]
 */
export async function parseSseProbeResponse(response, startedAt, now = () => Date.now()) {
  let ttftMs = null
  let reasoningChars = 0
  let contentChars = 0
  let responseId = null
  let servedModel = null
  let finishReason = null
  let usage = null
  let buffer = ''

  const handleLine = rawLine => {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) return
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') return
    let parsed
    try { parsed = JSON.parse(payload) } catch { return }
    if (typeof parsed.id === 'string' && parsed.id.length > 0 && !responseId) responseId = parsed.id
    if (typeof parsed.model === 'string' && parsed.model.length > 0 && !servedModel) servedModel = parsed.model
    if (parsed.usage && typeof parsed.usage === 'object') usage = parsed.usage
    const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null
    if (!choice) return
    if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) finishReason = choice.finish_reason
    const delta = choice.delta ?? {}
    const rText = typeof delta.reasoning === 'string'
      ? delta.reasoning
      : typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : ''
    const cText = typeof delta.content === 'string' ? delta.content : ''
    if ((rText.length > 0 || cText.length > 0) && ttftMs === null) {
      ttftMs = Math.max(0, Math.round(now() - startedAt))
    }
    reasoningChars += rText.length
    contentChars += cText.length
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/u)
      buffer = lines.pop() ?? ''
      for (const line of lines) handleLine(line)
    }
    buffer += decoder.decode()
    if (buffer.length > 0) handleLine(buffer)
  } else {
    const text = await response.text()
    for (const line of text.split(/\r?\n/u)) handleLine(line)
  }

  const totalMs = Math.max(0, Math.round(now() - startedAt))
  const promptTokens = Number.isFinite(Number(usage?.prompt_tokens)) ? Number(usage.prompt_tokens) : null
  const completionTokens = Number.isFinite(Number(usage?.completion_tokens)) ? Number(usage.completion_tokens) : null
  const reasoningTokens = Number.isFinite(Number(usage?.completion_tokens_details?.reasoning_tokens))
    ? Number(usage.completion_tokens_details.reasoning_tokens)
    : null
  const genSeconds = ttftMs !== null ? Math.max(0.05, (totalMs - ttftMs) / 1000) : Math.max(0.05, totalMs / 1000)
  const decodeTokPerSec = completionTokens !== null && completionTokens > 0
    ? Number((completionTokens / genSeconds).toFixed(1))
    : null

  return {
    responseId,
    servedModel,
    finishReason,
    ttftMs,
    totalMs,
    decodeTokPerSec,
    reasoningChars,
    contentChars,
    promptTokens,
    completionTokens,
    reasoningTokens,
  }
}

/**
 * Run one probe request against OpenRouter `/chat/completions`.
 * @param {{
 *   apiKey: string,
 *   model: string,
 *   effort: string,
 *   baseUrl?: string,
 *   prompt?: string,
 *   maxTokens?: number,
 *   timeoutMs?: number,
 *   lookupProvider?: boolean,
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 * }} options
 */
export async function probeOneEffort(options) {
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? (() => Date.now())
  const baseUrl = String(options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/u, '')
  const url = `${baseUrl}/chat/completions`
  const payload = buildProbePayload({
    model: options.model,
    effort: options.effort,
    prompt: options.prompt,
    maxTokens: options.maxTokens,
  })
  const startedAt = now()
  let res
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        accept: 'text/event-stream',
        'content-type': 'application/json',
        authorization: `Bearer ${options.apiKey}`,
        'HTTP-Referer': 'http://localhost',
        'X-Title': 'crazyAgent-effort-probe',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
    })
  } catch (error) {
    return {
      ok: false,
      status: null,
      model: options.model,
      effort: options.effort,
      wireEffort: payload.reasoning.effort,
      error: error instanceof Error ? error.message : String(error),
    }
  }

  if (!res.ok) {
    let detail = ''
    try { detail = (await res.text()).slice(0, 240).replace(/\s+/gu, ' ').trim() } catch {}
    return {
      ok: false,
      status: res.status,
      model: options.model,
      effort: options.effort,
      wireEffort: payload.reasoning.effort,
      error: detail || `HTTP ${res.status}`,
    }
  }

  const parsed = await parseSseProbeResponse(res, startedAt, now)
  let providerName = null
  if (options.lookupProvider === true && parsed.responseId) {
    const meta = await fetchGenerationMeta(parsed.responseId, {
      apiKey: options.apiKey,
      baseUrl,
      fetchImpl,
      timeoutMs: 15_000,
    }).catch(() => null)
    if (meta?.ok) providerName = meta.providerName
  }

  return {
    ok: true,
    status: res.status,
    model: options.model,
    effort: options.effort,
    wireEffort: payload.reasoning.effort,
    ...parsed,
    ...(providerName !== null ? { providerName } : {}),
  }
}

/**
 * Plan the ordered sequence of probe runs (effort sweep + optional `:nitro` check).
 * @param {{model?: string, efforts?: readonly string[], checkNitro?: boolean, nitroEffort?: string, repeat?: number}} [options]
 */
export function planProbes(options = {}) {
  const model = options.model ?? DEFAULT_MODEL
  const efforts = Array.isArray(options.efforts) && options.efforts.length > 0 ? options.efforts : DEFAULT_EFFORTS
  const repeat = Number.isInteger(options.repeat) && options.repeat > 0 ? options.repeat : 1
  const checkNitro = options.checkNitro !== false
  const nitroEffort = options.nitroEffort ?? 'low'
  const plan = []
  for (let round = 1; round <= repeat; round += 1) {
    for (const effort of efforts) {
      plan.push({ round, model, effort, wireEffort: toWireEffort(effort) })
    }
    if (checkNitro && !model.endsWith(':nitro')) {
      plan.push({ round, model: `${model}:nitro`, effort: nitroEffort, wireEffort: toWireEffort(nitroEffort) })
    }
  }
  return plan
}

function parseCliArgs(argv) {
  const options = {
    baseUrl: DEFAULT_BASE_URL,
    model: DEFAULT_MODEL,
    efforts: [...DEFAULT_EFFORTS],
    checkNitro: true,
    nitroEffort: 'low',
    repeat: 1,
    maxTokens: 1024,
    keyEnv: 'CRAZYAGENT_API_KEY',
    lookupProvider: false,
    dryRun: false,
    json: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--json') options.json = true
    else if (arg === '--lookup-provider') options.lookupProvider = true
    else if (arg === '--no-nitro') options.checkNitro = false
    else if (arg === '--model' && argv[i + 1]) options.model = argv[++i]
    else if (arg === '--base-url' && argv[i + 1]) options.baseUrl = argv[++i]
    else if (arg === '--efforts' && argv[i + 1]) {
      options.efforts = argv[++i].split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    } else if (arg === '--nitro-effort' && argv[i + 1]) options.nitroEffort = argv[++i].trim().toLowerCase()
    else if (arg === '--repeat' && argv[i + 1]) options.repeat = Math.max(1, Number.parseInt(argv[++i], 10) || 1)
    else if (arg === '--max-tokens' && argv[i + 1]) options.maxTokens = Math.max(64, Number.parseInt(argv[++i], 10) || 1024)
    else if (arg === '--key-env' && argv[i + 1]) options.keyEnv = argv[++i]
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: CRAZYAGENT_API_KEY=... node scripts/probe-openrouter-effort.mjs [--dry-run] [--model ID] [--efforts off,minimal,low,medium,high] [--no-nitro] [--repeat N] [--lookup-provider] [--json]')
      process.exit(0)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  return options
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2))
  const plan = planProbes(options)
  if (options.dryRun) {
    const payloads = plan.map(item => ({
      ...item,
      url: `${options.baseUrl.replace(/\/+$/u, '')}/chat/completions`,
      payload: buildProbePayload({ model: item.model, effort: item.effort, maxTokens: options.maxTokens }),
    }))
    if (options.json) {
      console.log(JSON.stringify({ dryRun: true, count: payloads.length, probes: payloads }, null, 2))
    } else {
      for (const p of payloads) {
        console.log(`r${p.round} ${p.model} effort=${p.effort} (wire=${p.wireEffort}) -> POST ${p.url}`)
      }
    }
    return
  }

  const apiKey = process.env[options.keyEnv]?.trim()
  if (!apiKey) {
    console.error(`Missing API key in env ${options.keyEnv}. Pass --dry-run for offline plan output.`)
    process.exit(2)
  }

  const results = []
  for (const item of plan) {
    const row = await probeOneEffort({
      apiKey,
      baseUrl: options.baseUrl,
      model: item.model,
      effort: item.effort,
      maxTokens: options.maxTokens,
      lookupProvider: options.lookupProvider,
    })
    results.push({ round: item.round, ...row })
  }

  if (options.json) {
    console.log(JSON.stringify({ model: options.model, results }, null, 2))
    return
  }
  for (const r of results) {
    if (!r.ok) {
      console.log(`r${r.round} ${r.model} effort=${r.effort}(${r.wireEffort}) FAIL status=${r.status ?? '-'} err=${r.error}`)
    } else {
      console.log(
        `r${r.round} ${r.model} effort=${r.effort}(${r.wireEffort}) ok=${r.status} ` +
        `rsnChars=${r.reasoningChars} rsnTok=${r.reasoningTokens ?? '-'} outTok=${r.completionTokens ?? '-'} ` +
        `ttft=${r.ttftMs ?? '-'}ms total=${r.totalMs}ms dec=${r.decodeTokPerSec ?? '-'}t/s ` +
        `id=${r.responseId ?? '-'}${r.providerName ? ` provider=${r.providerName}` : ''}`,
      )
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
