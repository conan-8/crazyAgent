#!/usr/bin/env node
/**
 * Context-load and token-composition analyzer for crazyAgent sessions.
 *
 * Reads DSH `session.v4.jsonl` transcripts (and optional companion `events.jsonl`
 * `model.step.timings` for TTFT), reporting per-turn and aggregate prompt-token
 * load, cache-read share, screenshot-offload cache rewrites, label redundancy,
 * and end-of-turn context composition (labels, view header, action body,
 * reasoning, live screenshots, offloaded placeholders).
 *
 * Usage:
 *   node scripts/analyze-context-load.mjs [--sessions DIR] [--logs DIR] [--since DATE] [--session PREFIX] [--json]
 *
 * Privacy: never prints user prompts, page text, label text, titles, or URLs.
 */

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { pathToFileURL } from 'node:url'

export const DEFAULT_SESSIONS_DIR = path.resolve('.dsh-home/sessions')
export const DEFAULT_LOGS_DIR = path.resolve('.dsh-home/browser-agent/logs')
export const DEFAULT_SINCE = '2026-11-18'

/**
 * Empirically calibrated DeepSeek-V3 char/token densities and fixed weights
 * from the 2026-11-26 baseline (see context-load-baseline-2026-11-26.md).
 */
export const TOKEN_WEIGHTS = Object.freeze({
  charsPerToken: Object.freeze({
    labels: 3.1,
    header: 2.58,
    body: 3.56,
    reasoning: 4.15,
    assistantText: 4.0,
  }),
  liveImageTokens: 850,
  offloadedImageTokens: 137,
  stepFramingTokens: 53,
  pricePerMillion: Object.freeze({
    input: 0.15,
    cacheRead: 0.003,
    output: 0.6,
  }),
})

const FRAME_LINE = /"type":"frame\.(?:in|out)"/
const TIMINGS_LINE = /"type":"model\.step\.timings"/

/**
 * Nearest-rank percentile over a numeric array. Returns null on empty input.
 * @param {number[]} values
 * @param {number} p 0..100
 * @returns {number | null}
 */
export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

/**
 * Parse a tool result or `<current_view>` text into action body, view header,
 * and label lines. Supports both standard headers (`tab ...`) and compact
 * stateful headers (`view #N · scroll ...`), as well as full or delta labels.
 * @param {string} text
 * @returns {{
 *   hasView: boolean,
 *   bodyChars: number,
 *   headerChars: number,
 *   labelChars: number,
 *   headerLines: string[],
 *   labelLines: string[],
 *   labelEntries: Array<{id: number, descriptor: string, raw: string}>,
 * }}
 */
export function parseViewSections(text) {
  const source = typeof text === 'string' ? text : ''
  if (source.length === 0) {
    return { hasView: false, bodyChars: 0, headerChars: 0, labelChars: 0, headerLines: [], labelLines: [], labelEntries: [] }
  }
  const lines = source.split('\n')
  const viewStart = lines.findIndex(line => /^tab \S+ "/u.test(line) || /^view #\d+ · scroll /u.test(line))
  if (viewStart === -1) {
    return {
      hasView: false,
      bodyChars: source.length,
      headerChars: 0,
      labelChars: 0,
      headerLines: [],
      labelLines: [],
      labelEntries: [],
    }
  }
  const labelStart = lines.findIndex(
    (line, idx) => idx > viewStart && (
      /^labels \(click by number\): \d+/u.test(line)
      || /^labels delta /u.test(line)
      || /^labels: /u.test(line)
      || /^labels unchanged/u.test(line)
      || /^labels \+/u.test(line)
    ),
  )
  const bodyLines = viewStart > 0 ? lines.slice(0, viewStart) : []
  const headerLines = lines.slice(viewStart, labelStart === -1 ? lines.length : labelStart)
  const labelLines = labelStart === -1 ? [] : lines.slice(labelStart)
  const labelEntries = []
  for (const line of labelLines.slice(1)) {
    const match = line.match(/^\[(\d+)\] (.+)$/u)
    if (match) labelEntries.push({ id: Number(match[1]), descriptor: match[2], raw: line })
  }
  return {
    hasView: true,
    bodyChars: bodyLines.join('\n').length,
    headerChars: headerLines.join('\n').length,
    labelChars: labelLines.join('\n').length,
    headerLines,
    labelLines,
    labelEntries,
  }
}

/**
 * Estimate OpenRouter DeepSeek route USD cost from disjoint token totals.
 * @param {{inputTokens?: number, cacheReadTokens?: number, outputTokens?: number}} usage
 * @returns {{totalUsd: number, inputUsd: number, cacheReadUsd: number, outputUsd: number}}
 */
export function estimateUsageCost(usage) {
  const prices = TOKEN_WEIGHTS.pricePerMillion
  const inputUsd = ((Number(usage?.inputTokens) || 0) / 1e6) * prices.input
  const cacheReadUsd = ((Number(usage?.cacheReadTokens) || 0) / 1e6) * prices.cacheRead
  const outputUsd = ((Number(usage?.outputTokens) || 0) / 1e6) * prices.output
  return { totalUsd: inputUsd + cacheReadUsd + outputUsd, inputUsd, cacheReadUsd, outputUsd }
}

/**
 * Count text chars and images inside a message's content block array.
 * @param {Array<Record<string, any>> | undefined} blocks
 */
function inspectContentBlocks(blocks) {
  let text = ''
  let reasoningChars = 0
  let assistantTextChars = 0
  let toolArgsChars = 0
  let imageCount = 0
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      text = text.length === 0 ? block.text : `${text}\n${block.text}`
      assistantTextChars += block.text.length
    } else if (block.type === 'reasoning' && typeof block.text === 'string') {
      reasoningChars += block.text.length
    } else if (block.type === 'tool-call' && typeof block.arguments === 'string') {
      toolArgsChars += block.arguments.length
    } else if (block.type === 'image') {
      imageCount += 1
    }
  }
  return { text, reasoningChars, assistantTextChars, toolArgsChars, imageCount }
}

/**
 * Analyze one parsed session event stream (in chronological order).
 * @param {Array<Record<string, any>>} events
 * @param {{timingsByStep?: Map<string, number>, sessionId?: string}} [options]
 */
export function analyzeSessionEvents(events, options = {}) {
  const header = events.find(event => event?.type === 'session') ?? {}
  const sessionId = String(options.sessionId ?? header.id ?? 'unknown')
  const createdAt = Number(header.createdAt) || Number(events.find(event => Number.isFinite(event?.time))?.time) || 0
  const timingsByStep = options.timingsByStep instanceof Map ? options.timingsByStep : new Map()

  // Pre-scan image/offload events to know at which seq each image becomes offloaded.
  const offloadedAfterSeq = new Map() // `${targetSeq}:${imageIndex}` -> offloadEventSeq
  const offloadBatches = []
  for (const event of events) {
    if (event?.type !== 'image/offload') continue
    offloadBatches.push(event.seq)
    for (const target of Array.isArray(event.data?.targets) ? event.data.targets : []) {
      for (const index of Array.isArray(target?.imageIndexes) ? target.imageIndexes : []) {
        const key = `${target.seq}:${index}`
        if (!offloadedAfterSeq.has(key)) offloadedAfterSeq.set(key, event.seq)
      }
    }
  }

  const turns = []
  let activeTurn = null
  let prevLabelMap = null
  let offloadCursor = 0
  let lastCompactionSeq = -1

  const ensureTurn = (turnNumber, startTime) => {
    if (activeTurn && activeTurn.turn === turnNumber) return activeTurn
    activeTurn = {
      sessionId,
      turn: turnNumber,
      startedAt: startTime ?? createdAt,
      steps: [],
      stepMap: new Map(),
      userMessages: [],
      results: [],
      offloadSteps: 0,
      offloadUncachedTokens: 0,
      compactions: 0,
    }
    turns.push(activeTurn)
    return activeTurn
  }

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'compaction/summary') {
      lastCompactionSeq = event.seq ?? lastCompactionSeq
      if (activeTurn) activeTurn.compactions += 1
      prevLabelMap = null
      continue
    }
    if (event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) {
      ensureTurn(event.data.turn, event.time)
      continue
    }
    if (event.type === 'user/message') {
      const inspected = inspectContentBlocks(event.data?.content)
      if (activeTurn) {
        activeTurn.userMessages.push({ seq: event.seq, textChars: inspected.text.length, imageCount: inspected.imageCount })
      } else {
        const pendingTurn = ensureTurn(1, event.time)
        pendingTurn.userMessages.push({ seq: event.seq, textChars: inspected.text.length, imageCount: inspected.imageCount })
      }
      const cvMatch = inspected.text.match(/<current_view>\n([\s\S]*?)\n<\/current_view>/u)
      if (cvMatch) {
        const parsed = parseViewSections(cvMatch[1])
        if (parsed.labelEntries.length > 0) {
          prevLabelMap = new Map(parsed.labelEntries.map(entry => [entry.id, entry.descriptor]))
        }
      }
      continue
    }

    const turnNumber = event.data?.turn
    const stepNumber = event.data?.step
    if (!Number.isSafeInteger(turnNumber)) continue
    const turn = ensureTurn(turnNumber, event.time)

    if (event.type === 'turn/end') {
      turn.endedAt = event.time
      continue
    }
    if (!Number.isSafeInteger(stepNumber)) continue

    let step = turn.stepMap.get(stepNumber)
    if (!step) {
      const timing = timingsByStep.get(`${sessionId}:${turnNumber}:${stepNumber}`)
      const ttftMs = typeof timing === 'number'
        ? timing
        : (timing && Number.isFinite(timing.ttftMs) ? Number(timing.ttftMs) : null)
      const totalMs = timing && typeof timing === 'object' && Number.isFinite(timing.totalMs)
        ? Number(timing.totalMs)
        : null
      const reasoningMs = timing && typeof timing === 'object' && Number.isFinite(timing.reasoningMs)
        ? Number(timing.reasoningMs)
        : null
      const genMs = totalMs !== null && ttftMs !== null ? Math.max(0, totalMs - ttftMs) : null
      step = {
        turn: turnNumber,
        step: stepNumber,
        seq: event.seq ?? 0,
        callCount: 0,
        toolNames: [],
        inputTokens: 0,
        cacheReadTokens: 0,
        contextTokens: 0,
        outputTokens: 0,
        reasoningChars: 0,
        assistantTextChars: 0,
        toolArgsChars: 0,
        isOffloadStep: false,
        ttftMs,
        totalMs,
        genMs,
        reasoningMs,
        decodeTokPerSec: null,
        responseId: null,
        results: [],
      }
      turn.stepMap.set(stepNumber, step)
      turn.steps.push(step)
    }

    if (event.type === 'assistant/message') {
      while (offloadCursor < offloadBatches.length && offloadBatches[offloadCursor] < (event.seq ?? 0)) {
        step.isOffloadStep = true
        offloadCursor += 1
      }
      const usage = event.data?.usage ?? {}
      step.seq = event.seq ?? step.seq
      step.inputTokens = Number(usage.inputTokens) || 0
      step.cacheReadTokens = Number(usage.cacheReadTokens) || 0
      step.contextTokens = step.inputTokens + step.cacheReadTokens
      step.outputTokens = Number(usage.outputTokens) || 0
      if (step.genMs !== null && step.genMs >= 50 && step.outputTokens >= 150) {
        step.decodeTokPerSec = Number((step.outputTokens / (step.genMs / 1000)).toFixed(1))
      }
      const responseId = event.data?.message?.source?.replayState?.response?.responseId
      if (typeof responseId === 'string' && responseId.length > 0) {
        step.responseId = responseId
      }
      const inspected = inspectContentBlocks(event.data?.message?.content)
      step.reasoningChars += inspected.reasoningChars
      step.assistantTextChars += inspected.assistantTextChars
      step.toolArgsChars += inspected.toolArgsChars
      if (step.isOffloadStep) {
        turn.offloadSteps += 1
        turn.offloadUncachedTokens += step.inputTokens
      }
    } else if (event.type === 'tool/call') {
      step.callCount += 1
      if (typeof event.data?.name === 'string') step.toolNames.push(event.data.name)
    } else if (event.type === 'tool/result') {
      const inspected = inspectContentBlocks(event.data?.message?.content)
      const view = parseViewSections(inspected.text)
      let identicalLabels = 0
      if (view.labelEntries.length > 0) {
        if (prevLabelMap) {
          for (const entry of view.labelEntries) {
            if (prevLabelMap.get(entry.id) === entry.descriptor) identicalLabels += 1
          }
        }
        prevLabelMap = new Map(view.labelEntries.map(entry => [entry.id, entry.descriptor]))
      }
      const resultInfo = {
        seq: event.seq ?? 0,
        textChars: inspected.text.length,
        bodyChars: view.bodyChars,
        headerChars: view.headerChars,
        labelChars: view.labelChars,
        labelEntriesCount: view.labelEntries.length,
        identicalLabels,
        imageCount: inspected.imageCount,
      }
      step.results.push(resultInfo)
      turn.results.push(resultInfo)
    }
  }

  // Finalize per-turn composition & totals.
  const finalizedTurns = turns
    .filter(turn => turn.steps.length > 0)
    .map(turn => {
      turn.steps.sort((a, b) => a.step - b.step)
      const endSeq = turn.steps.at(-1)?.seq ?? Infinity
      const sumInput = turn.steps.reduce((sum, s) => sum + s.inputTokens, 0)
      const sumCache = turn.steps.reduce((sum, s) => sum + s.cacheReadTokens, 0)
      const sumOutput = turn.steps.reduce((sum, s) => sum + s.outputTokens, 0)
      const maxContext = turn.steps.reduce((max, s) => Math.max(max, s.contextTokens), 0)
      const singleCallSteps = turn.steps.filter(s => s.callCount === 1).length
      const totalCalls = turn.steps.reduce((sum, s) => sum + s.callCount, 0)

      let bodyChars = 0
      let headerChars = 0
      let labelChars = 0
      let labelLinesTotal = 0
      let labelLinesIdentical = 0
      let totalImages = 0
      let offloadedImages = 0
      let liveImages = 0
      const countImagesAt = (seq, count) => {
        for (let idx = 0; idx < count; idx += 1) {
          totalImages += 1
          const offSeq = offloadedAfterSeq.get(`${seq}:${idx}`)
          if (offSeq !== undefined && offSeq < endSeq) offloadedImages += 1
          else liveImages += 1
        }
      }
      for (const um of turn.userMessages) {
        if (um.seq > lastCompactionSeq) countImagesAt(um.seq, um.imageCount)
      }
      for (const r of turn.results) {
        if (r.seq <= lastCompactionSeq) continue
        bodyChars += r.bodyChars
        headerChars += r.headerChars
        labelChars += r.labelChars
        labelLinesTotal += r.labelEntriesCount
        labelLinesIdentical += r.identicalLabels
        countImagesAt(r.seq, r.imageCount)
      }
      const reasoningChars = turn.steps
        .slice(0, -1)
        .reduce((sum, s) => sum + s.reasoningChars, 0)

      const cpt = TOKEN_WEIGHTS.charsPerToken
      const estimatedComposition = {
        labelTokens: Math.round(labelChars / cpt.labels),
        headerTokens: Math.round(headerChars / cpt.header),
        bodyTokens: Math.round(bodyChars / cpt.body),
        reasoningTokens: Math.round(reasoningChars / cpt.reasoning),
        liveImageTokens: liveImages * TOKEN_WEIGHTS.liveImageTokens,
        offloadedImageTokens: offloadedImages * TOKEN_WEIGHTS.offloadedImageTokens,
        framingTokens: turn.steps.length * TOKEN_WEIGHTS.stepFramingTokens,
      }
      const wallMs = Number.isFinite(turn.startedAt) && Number.isFinite(turn.endedAt)
        ? Math.max(0, turn.endedAt - turn.startedAt)
        : null
      const stepTtfts = turn.steps.map(s => s.ttftMs).filter(v => Number.isFinite(v) && v >= 0)
      const timedGenSteps = turn.steps.filter(s => Number.isFinite(s.genMs) && s.genMs > 0)
      const genMsSum = timedGenSteps.reduce((sum, s) => sum + s.genMs, 0)
      const timedOutSum = timedGenSteps.reduce((sum, s) => sum + s.outputTokens, 0)
      const pooledDecodeTokPerSec = genMsSum >= 100 && timedOutSum > 0
        ? Number((timedOutSum / (genMsSum / 1000)).toFixed(1))
        : null
      const stepDecodes = turn.steps.map(s => s.decodeTokPerSec).filter(v => Number.isFinite(v) && v > 0)
      const medianDecodeTokPerSec = percentile(stepDecodes, 50)
      const firstResponseId = turn.steps.find(s => typeof s.responseId === 'string')?.responseId ?? null

      return {
        sessionId: turn.sessionId,
        turn: turn.turn,
        startedAt: turn.startedAt,
        wallMs,
        stepCount: turn.steps.length,
        singleCallSteps,
        totalCalls,
        maxContextTokens: maxContext,
        promptTokens: sumInput + sumCache,
        inputTokens: sumInput,
        cacheReadTokens: sumCache,
        outputTokens: sumOutput,
        cost: estimateUsageCost({ inputTokens: sumInput, cacheReadTokens: sumCache, outputTokens: sumOutput }),
        offloadSteps: turn.offloadSteps,
        offloadUncachedTokens: turn.offloadUncachedTokens,
        totalImages,
        liveImages,
        offloadedImages,
        chars: { bodyChars, headerChars, labelChars, reasoningChars },
        labelLinesTotal,
        labelLinesIdentical,
        estimatedComposition,
        serving: {
          ttftP50Ms: percentile(stepTtfts, 50),
          genMsSum: timedGenSteps.length > 0 ? Math.round(genMsSum) : null,
          pooledDecodeTokPerSec,
          medianDecodeTokPerSec,
          firstResponseId,
        },
        steps: turn.steps,
      }
    })

  return { sessionId, createdAt, turns: finalizedTurns }
}

/**
 * Load `model.step.timings` entries keyed by `${sessionId}:${turn}:${step}`
 * from `events.jsonl` logs under `logsDir`.
 * @param {string} logsDir
 * @returns {Promise<Map<string, {ttftMs: number, totalMs: number | null, reasoningMs: number | null}>>}
 */
async function loadTimingsIndex(logsDir) {
  const index = new Map()
  if (!logsDir || !fs.existsSync(logsDir)) return index
  const runs = fs.readdirSync(logsDir).filter(name => name.startsWith('run-')).sort()
  for (const run of runs) {
    const filePath = path.join(logsDir, run, 'events.jsonl')
    if (!fs.existsSync(filePath)) continue
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' })
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
    for await (const line of rl) {
      if (FRAME_LINE.test(line) || !TIMINGS_LINE.test(line)) continue
      let parsed
      try { parsed = JSON.parse(line) } catch { continue }
      if (parsed?.type !== 'model.step.timings') continue
      const sid = parsed.sessionId
      const turn = parsed.data?.turn
      const step = parsed.data?.step
      const ttft = parsed.data?.ttftMs
      const total = parsed.data?.totalMs
      const reasoning = parsed.data?.reasoningMs
      if (typeof sid === 'string' && Number.isSafeInteger(turn) && Number.isSafeInteger(step) && Number.isFinite(ttft)) {
        index.set(`${sid}:${turn}:${step}`, {
          ttftMs: Number(ttft),
          totalMs: Number.isFinite(total) ? Number(total) : null,
          reasoningMs: Number.isFinite(reasoning) ? Number(reasoning) : null,
        })
      }
    }
  }
  return index
}

/**
 * Recursively collect `session.v4.jsonl` paths under `sessionsDir`.
 * @param {string} sessionsDir
 * @returns {string[]}
 */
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
 * Analyze all matching session transcripts under `sessionsDir` since `sinceMs`.
 * @param {{sessionsDir?: string, logsDir?: string, sinceMs?: number, sessionPrefix?: string}} [options]
 */
export async function analyzeSessions(options = {}) {
  const sessionsDir = options.sessionsDir ?? DEFAULT_SESSIONS_DIR
  const logsDir = options.logsDir ?? DEFAULT_LOGS_DIR
  const sinceMs = Number.isFinite(options.sinceMs) ? options.sinceMs : Date.parse(`${DEFAULT_SINCE}T00:00:00Z`)
  const sessionPrefix = typeof options.sessionPrefix === 'string' && options.sessionPrefix.length > 0
    ? options.sessionPrefix
    : undefined

  const timingsByStep = await loadTimingsIndex(logsDir)
  const files = findSessionFiles(sessionsDir)
  const sessions = []
  for (const filePath of files) {
    const stat = fs.statSync(filePath)
    if (stat.mtimeMs < sinceMs) continue
    const dirName = path.basename(path.dirname(filePath))
    const shortId = dirName.replace(/^session-/u, '')
    if (sessionPrefix && !shortId.startsWith(sessionPrefix) && !dirName.startsWith(sessionPrefix)) continue
    const raw = fs.readFileSync(filePath, 'utf8').trim()
    if (!raw) continue
    const events = []
    for (const line of raw.split('\n')) {
      try { events.push(JSON.parse(line)) } catch { /* skip corrupt trailing line */ }
    }
    const parsed = analyzeSessionEvents(events, { timingsByStep, sessionId: dirName })
    if (parsed.createdAt >= sinceMs || parsed.turns.some(t => (t.startedAt ?? 0) >= sinceMs)) {
      sessions.push(parsed)
    }
  }

  const turns = sessions.flatMap(s => s.turns)
  const steps = turns.flatMap(t => t.steps)
  const contexts = steps.map(s => s.contextTokens).filter(v => v > 0)
  const outputs = steps.map(s => s.outputTokens).filter(v => v >= 0)
  const ttfts = steps.map(s => s.ttftMs).filter(v => Number.isFinite(v) && v >= 0)
  const stepDecodes = steps.map(s => s.decodeTokPerSec).filter(v => Number.isFinite(v) && v > 0)
  const turnSteps = turns.map(t => t.stepCount)

  const totalInput = turns.reduce((sum, t) => sum + t.inputTokens, 0)
  const totalCache = turns.reduce((sum, t) => sum + t.cacheReadTokens, 0)
  const totalOutput = turns.reduce((sum, t) => sum + t.outputTokens, 0)
  const totalPrompt = totalInput + totalCache
  const singleCallSteps = steps.filter(s => s.callCount === 1).length
  const stepsIn100Plus = turns.filter(t => t.stepCount >= 100).reduce((sum, t) => sum + t.stepCount, 0)
  const totalLabelEntries = turns.reduce((sum, t) => sum + t.labelLinesTotal, 0)
  const totalIdenticalLabels = turns.reduce((sum, t) => sum + t.labelLinesIdentical, 0)
  const totalImages = turns.reduce((sum, t) => sum + t.totalImages, 0)
  const cost = estimateUsageCost({ inputTokens: totalInput, cacheReadTokens: totalCache, outputTokens: totalOutput })

  return {
    sessionsCount: sessions.length,
    turnsCount: turns.length,
    stepsCount: steps.length,
    singleCallPct: steps.length > 0 ? (singleCallSteps / steps.length) * 100 : 0,
    stepsInLongTurnsPct: steps.length > 0 ? (stepsIn100Plus / steps.length) * 100 : 0,
    turnSteps: {
      median: percentile(turnSteps, 50),
      p90: percentile(turnSteps, 90),
      max: turnSteps.length > 0 ? Math.max(...turnSteps) : null,
    },
    contextTokens: {
      median: percentile(contexts, 50),
      mean: contexts.length > 0 ? Math.round(contexts.reduce((a, b) => a + b, 0) / contexts.length) : null,
      p90: percentile(contexts, 90),
      max: contexts.length > 0 ? Math.max(...contexts) : null,
    },
    outputTokens: {
      median: percentile(outputs, 50),
      mean: outputs.length > 0 ? Math.round(outputs.reduce((a, b) => a + b, 0) / outputs.length) : null,
    },
    ttftMs: {
      count: ttfts.length,
      median: percentile(ttfts, 50),
      p90: percentile(ttfts, 90),
    },
    serving: {
      ttftMs: {
        count: ttfts.length,
        median: percentile(ttfts, 50),
        p90: percentile(ttfts, 90),
      },
      decodeTokPerSec: {
        count: stepDecodes.length,
        p25: percentile(stepDecodes, 25),
        median: percentile(stepDecodes, 50),
        p75: percentile(stepDecodes, 75),
      },
    },
    totals: {
      promptTokens: totalPrompt,
      inputTokens: totalInput,
      cacheReadTokens: totalCache,
      cacheReadPct: totalPrompt > 0 ? (totalCache / totalPrompt) * 100 : 0,
      outputTokens: totalOutput,
      totalImages,
      imagesPerStep: steps.length > 0 ? totalImages / steps.length : 0,
      labelRedundancyPct: totalLabelEntries > 0 ? (totalIdenticalLabels / totalLabelEntries) * 100 : 0,
      cost,
      uncachedCostPct: cost.totalUsd > 0 ? (cost.inputUsd / cost.totalUsd) * 100 : 0,
    },
    longTurns: turns
      .filter(t => t.stepCount >= 50)
      .sort((a, b) => b.maxContextTokens - a.maxContextTokens)
      .slice(0, 15)
      .map(t => ({
        sessionId: t.sessionId.replace(/^session-/u, '').slice(0, 8),
        turn: t.turn,
        steps: t.stepCount,
        wallS: t.wallMs !== null ? Math.round(t.wallMs / 1000) : null,
        outputTokens: t.outputTokens,
        ttftP50Ms: t.serving.ttftP50Ms,
        decodeTokPerSec: t.serving.pooledDecodeTokPerSec ?? t.serving.medianDecodeTokPerSec,
        firstResponseId: t.serving.firstResponseId,
        maxContextTokens: t.maxContextTokens,
        promptTokens: t.promptTokens,
        inputTokens: t.inputTokens,
        offloadSteps: t.offloadSteps,
        offloadUncachedTokens: t.offloadUncachedTokens,
        totalImages: t.totalImages,
        labelRedundancyPct: t.labelLinesTotal > 0 ? Number(((t.labelLinesIdentical / t.labelLinesTotal) * 100).toFixed(1)) : 0,
        estimatedComposition: t.estimatedComposition,
      })),
  }
}

/**
 * Format the context-load report as privacy-safe human-readable text.
 * @param {Awaited<ReturnType<typeof analyzeSessions>>} report
 * @returns {string}
 */
export function formatContextLoadReport(report) {
  const fmtK = n => (n === null || n === undefined ? '-' : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n))
  const dec = report.serving?.decodeTokPerSec
  const decLine = dec && dec.count > 0
    ? ` | Decode (n=${dec.count}, out>=150): p50=${dec.median} tok/s [${dec.p25}-${dec.p75}]`
    : ''
  const lines = [
    `Sessions: ${report.sessionsCount} | Turns: ${report.turnsCount} | Steps: ${report.stepsCount}`,
    `Single-call steps: ${report.singleCallPct.toFixed(1)}% | Steps in >=100-step turns: ${report.stepsInLongTurnsPct.toFixed(1)}%`,
    `Steps/turn: median=${report.turnSteps.median ?? '-'} p90=${report.turnSteps.p90 ?? '-'} max=${report.turnSteps.max ?? '-'}`,
    `Context/step: median=${fmtK(report.contextTokens.median)} mean=${fmtK(report.contextTokens.mean)} p90=${fmtK(report.contextTokens.p90)} max=${fmtK(report.contextTokens.max)}`,
    `Output/step: median=${report.outputTokens.median ?? '-'} mean=${report.outputTokens.mean ?? '-'} | TTFT (n=${report.ttftMs.count}): p50=${report.ttftMs.median ?? '-'}ms p90=${report.ttftMs.p90 ?? '-'}ms${decLine}`,
    `Tokens: prompt=${fmtK(report.totals.promptTokens)} (${report.totals.cacheReadPct.toFixed(1)}% cached) uncached=${fmtK(report.totals.inputTokens)} out=${fmtK(report.totals.outputTokens)}`,
    `Cost est: $${report.totals.cost.totalUsd.toFixed(3)} (uncached input ${report.totals.uncachedCostPct.toFixed(1)}%) | Images: ${report.totals.totalImages} (${report.totals.imagesPerStep.toFixed(2)}/step)`,
    `Label redundancy (identical to prev full view): ${report.totals.labelRedundancyPct.toFixed(1)}%`,
  ]
  if (report.longTurns.length > 0) {
    lines.push('', 'Top long turns (>=50 steps, sorted by peak context):')
    for (const t of report.longTurns) {
      const c = t.estimatedComposition
      const srv = t.ttftP50Ms != null || t.decodeTokPerSec != null
        ? ` srv=[ttft=${t.ttftP50Ms ?? '-'}ms dec=${t.decodeTokPerSec ?? '-'}t/s]`
        : ''
      lines.push(
        `  ${t.sessionId} t${t.turn} steps=${t.steps} wall=${t.wallS ?? '-'}s out=${fmtK(t.outputTokens)} peak=${fmtK(t.maxContextTokens)} `
        + `prompt=${fmtK(t.promptTokens)} uncached=${fmtK(t.inputTokens)} imgs=${t.totalImages} `
        + `offloads=${t.offloadSteps}(${fmtK(t.offloadUncachedTokens)}) red=${t.labelRedundancyPct}%${srv} `
        + `[lbl=${fmtK(c.labelTokens)} hdr=${fmtK(c.headerTokens)} body=${fmtK(c.bodyTokens)} rsn=${fmtK(c.reasoningTokens)}]`,
      )
    }
  }
  return lines.join('\n')
}

function parseCliArgs(argv) {
  const options = { since: DEFAULT_SINCE, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--help' || token === '-h') {
      options.help = true
    } else if (token === '--json') {
      options.json = true
    } else if (token === '--sessions' && argv[i + 1]) {
      options.sessionsDir = path.resolve(argv[++i])
    } else if (token === '--logs' && argv[i + 1]) {
      options.logsDir = path.resolve(argv[++i])
    } else if (token === '--since' && argv[i + 1]) {
      options.since = argv[++i]
    } else if (token === '--session' && argv[i + 1]) {
      options.sessionPrefix = argv[++i]
    } else {
      throw new Error(`unknown or incomplete option: ${token}`)
    }
  }
  options.sinceMs = Date.parse(options.since.includes('T') ? options.since : `${options.since}T00:00:00Z`)
  if (!Number.isFinite(options.sinceMs)) throw new Error(`invalid --since date: ${options.since}`)
  return options
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write('Usage: node scripts/analyze-context-load.mjs [--sessions DIR] [--logs DIR] [--since DATE] [--session PREFIX] [--json]\n')
    return
  }
  const report = await analyzeSessions(options)
  process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatContextLoadReport(report)}\n`)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
