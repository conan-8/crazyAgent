#!/usr/bin/env node
/**
 * Read-only OpenRouter generation-provider lookup for recorded crazyAgent sessions.
 *
 * Extracts OpenRouter `gen-...` response IDs from DSH `session.v4.jsonl` replay
 * metadata and (when not `--dry-run`) queries `GET /api/v1/generation?id=<id>`
 * to report which backend provider served each turn/step, along with provider
 * latency and completion throughput.
 *
 * Privacy & security:
 * - Never prints prompts, page text, or API keys.
 * - Reads the API key only from `CRAZYAGENT_API_KEY` (or `--key-env <VAR>`),
 *   never from `.dsh-home/browser-agent/api-key`.
 *
 * Usage:
 *   node scripts/lookup-openrouter-provider.mjs --dry-run [--since DATE] [--session PREFIX] [--limit N]
 *   CRAZYAGENT_API_KEY=... node scripts/lookup-openrouter-provider.mjs --since 2026-11-26 [--all-steps] [--json]
 *   CRAZYAGENT_API_KEY=... node scripts/lookup-openrouter-provider.mjs --gen gen-...
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const DEFAULT_SESSIONS_DIR = path.resolve('.dsh-home/sessions')
export const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'
export const DEFAULT_SINCE = '2026-11-26'

/**
 * Extract recorded OpenRouter `responseId` entries from parsed `session.v4.jsonl`
 * events. By default keeps only the first generation ID per turn (`allSteps:false`),
 * since a turn stays sticky to one backend while warm.
 * @param {Array<Record<string, any>>} events
 * @param {{sessionId?: string, allSteps?: boolean}} [options]
 * @returns {Array<{sessionId: string, turn: number, step: number, responseId: string, model: string | null, time: number | null}>}
 */
export function extractGenerationIds(events, options = {}) {
  const header = events.find(event => event?.type === 'session') ?? {}
  const sessionId = String(options.sessionId ?? header.id ?? 'unknown')
  const allSteps = options.allSteps === true
  const seenTurns = new Set()
  const out = []
  for (const event of events) {
    if (event?.type !== 'assistant/message') continue
    const turn = event.data?.turn
    const step = event.data?.step
    if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(step)) continue
    const response = event.data?.message?.source?.replayState?.response
    const responseId = typeof response?.responseId === 'string' && response.responseId.length > 0
      ? response.responseId
      : null
    if (!responseId) continue
    if (!allSteps && seenTurns.has(turn)) continue
    seenTurns.add(turn)
    out.push({
      sessionId,
      turn,
      step,
      responseId,
      model: typeof response?.model === 'string' ? response.model : null,
      time: Number.isFinite(event.time) ? Number(event.time) : null,
    })
  }
  return out
}

function findSessionFiles(sessionsDir) {
  const files = []
  if (!sessionsDir || !fs.existsSync(sessionsDir)) return files
  const visit = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile() && entry.name === 'session.v4.jsonl') files.push(full)
    }
  }
  visit(sessionsDir)
  return files.sort()
}

/**
 * Collect generation IDs across session transcripts since `sinceMs`.
 * @param {{sessionsDir?: string, sinceMs?: number, sessionPrefix?: string, allSteps?: boolean, limit?: number}} [options]
 */
export function collectSessionGenerations(options = {}) {
  const sessionsDir = options.sessionsDir ?? DEFAULT_SESSIONS_DIR
  const sinceMs = Number.isFinite(options.sinceMs) ? options.sinceMs : Date.parse(`${DEFAULT_SINCE}T00:00:00Z`)
  const sessionPrefix = typeof options.sessionPrefix === 'string' && options.sessionPrefix.length > 0
    ? options.sessionPrefix
    : undefined
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : Infinity

  const entries = []
  for (const filePath of findSessionFiles(sessionsDir)) {
    const stat = fs.statSync(filePath)
    if (stat.mtimeMs < sinceMs) continue
    const dirName = path.basename(path.dirname(filePath))
    const shortId = dirName.replace(/^session-/u, '')
    if (sessionPrefix && !shortId.startsWith(sessionPrefix) && !dirName.startsWith(sessionPrefix)) continue
    const raw = fs.readFileSync(filePath, 'utf8').trim()
    if (!raw) continue
    const events = []
    for (const line of raw.split('\n')) {
      try { events.push(JSON.parse(line)) } catch { /* skip corrupt line */ }
    }
    const header = events.find(event => event?.type === 'session') ?? {}
    const createdAt = Number(header.createdAt) || Number(events.find(event => Number.isFinite(event?.time))?.time) || 0
    const extracted = extractGenerationIds(events, { sessionId: dirName, allSteps: options.allSteps })
    for (const item of extracted) {
      if ((item.time ?? createdAt) >= sinceMs) entries.push(item)
    }
  }
  entries.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
  return entries.slice(0, limit)
}

/**
 * Query OpenRouter's `GET /generation?id=<id>` endpoint for one generation ID.
 * @param {string} responseId
 * @param {{apiKey: string, baseUrl?: string, fetchImpl?: typeof fetch, timeoutMs?: number}} options
 */
export async function fetchGenerationMeta(responseId, options) {
  const fetchImpl = options.fetchImpl ?? fetch
  const baseUrl = String(options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/u, '')
  const url = `${baseUrl}/generation?id=${encodeURIComponent(responseId)}`
  const res = await fetchImpl(url, {
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${options.apiKey}`,
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  })
  if (!res.ok) {
    return { ok: false, status: res.status, responseId }
  }
  const body = await res.json()
  const d = body?.data ?? body ?? {}
  const genTimeMs = Number.isFinite(Number(d.generation_time)) ? Number(d.generation_time) : null
  const tokensCompletion = Number.isFinite(Number(d.native_tokens_completion ?? d.tokens_completion))
    ? Number(d.native_tokens_completion ?? d.tokens_completion)
    : null
  const tokPerSec = genTimeMs && genTimeMs > 0 && tokensCompletion && tokensCompletion > 0
    ? Number((tokensCompletion / (genTimeMs / 1000)).toFixed(1))
    : null
  return {
    ok: true,
    responseId,
    providerName: typeof d.provider_name === 'string' ? d.provider_name : null,
    model: typeof d.model === 'string' ? d.model : null,
    latencyMs: Number.isFinite(Number(d.latency)) ? Math.round(Number(d.latency)) : null,
    generationTimeMs: genTimeMs !== null ? Math.round(genTimeMs) : null,
    tokensCompletion,
    tokPerSec,
    totalCost: Number.isFinite(Number(d.total_cost)) ? Number(d.total_cost) : null,
  }
}

function parseCliArgs(argv) {
  const options = {
    since: DEFAULT_SINCE,
    dryRun: false,
    allSteps: false,
    json: false,
    keyEnv: 'CRAZYAGENT_API_KEY',
    baseUrl: DEFAULT_BASE_URL,
    gens: [],
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--help' || token === '-h') options.help = true
    else if (token === '--dry-run') options.dryRun = true
    else if (token === '--all-steps') options.allSteps = true
    else if (token === '--json') options.json = true
    else if (token === '--sessions' && argv[i + 1]) options.sessionsDir = path.resolve(argv[++i])
    else if (token === '--since' && argv[i + 1]) options.since = argv[++i]
    else if (token === '--session' && argv[i + 1]) options.sessionPrefix = argv[++i]
    else if (token === '--limit' && argv[i + 1]) options.limit = Number(argv[++i])
    else if (token === '--key-env' && argv[i + 1]) options.keyEnv = argv[++i]
    else if (token === '--base-url' && argv[i + 1]) options.baseUrl = argv[++i]
    else if (token === '--gen' && argv[i + 1]) options.gens.push(argv[++i])
    else throw new Error(`unknown or incomplete option: ${token}`)
  }
  options.sinceMs = Date.parse(options.since.includes('T') ? options.since : `${options.since}T00:00:00Z`)
  if (!Number.isFinite(options.sinceMs)) throw new Error(`invalid --since date: ${options.since}`)
  return options
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write('Usage: node scripts/lookup-openrouter-provider.mjs [--dry-run] [--since DATE] [--session PREFIX] [--all-steps] [--limit N] [--gen ID] [--json]\n')
    return
  }
  const targets = options.gens.length > 0
    ? options.gens.map((responseId, index) => ({ sessionId: '-', turn: index + 1, step: 1, responseId, model: null, time: null }))
    : collectSessionGenerations(options)

  if (options.dryRun) {
    if (options.json) {
      process.stdout.write(`${JSON.stringify(targets, null, 2)}\n`)
      return
    }
    for (const item of targets) {
      const sid = item.sessionId.replace(/^session-/u, '').slice(0, 8)
      const ts = item.time ? new Date(item.time).toISOString().slice(0, 16) : '-'
      process.stdout.write(`${ts} ${sid} t${item.turn} s${item.step} ${item.responseId} ${item.model ?? '-'}\n`)
    }
    return
  }

  const apiKey = String(process.env[options.keyEnv] ?? '').trim()
  if (!apiKey) {
    throw new Error(`Set ${options.keyEnv} in the environment for live lookup, or pass --dry-run to list recorded responseIds.`)
  }
  const results = []
  for (const item of targets) {
    const meta = await fetchGenerationMeta(item.responseId, { apiKey, baseUrl: options.baseUrl })
    results.push({ ...item, ...meta })
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`)
    return
  }
  for (const row of results) {
    const sid = row.sessionId.replace(/^session-/u, '').slice(0, 8)
    const ts = row.time ? new Date(row.time).toISOString().slice(0, 16) : '-'
    if (!row.ok) {
      process.stdout.write(`${ts} ${sid} t${row.turn} s${row.step} ${row.responseId} HTTP_${row.status}\n`)
      continue
    }
    process.stdout.write(
      `${ts} ${sid} t${row.turn} s${row.step} provider=${row.providerName ?? '-'} latency=${row.latencyMs ?? '-'}ms gen=${row.generationTimeMs ?? '-'}ms out=${row.tokensCompletion ?? '-'} dec=${row.tokPerSec ?? '-'}t/s ${row.responseId}\n`,
    )
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
