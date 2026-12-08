const MAX_COUNT = Number.MAX_SAFE_INTEGER

function count(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.min(MAX_COUNT, Math.floor(number)) : 0
}

function timestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null
}

function validRate(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}

function costUsd(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.round(number * 1e8) / 1e8 : 0
}

export function normalizeLifetimeUsage(value) {
  const usage = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const totalCostUsd = costUsd(usage.totalCostUsd)
  const normalized = {
    turns: count(usage.turns),
    inputTokens: count(usage.inputTokens),
    outputTokens: count(usage.outputTokens),
    cacheReadTokens: count(usage.cacheReadTokens),
    cacheWriteTokens: count(usage.cacheWriteTokens),
    reasoningTokens: Math.min(count(usage.reasoningTokens), count(usage.outputTokens)),
    totalTokens: 0,
    totalCostUsd,
    costedTokens: 0,
    totalDurationMs: count(usage.totalDurationMs),
    longestRunMs: count(usage.longestRunMs),
    startedAt: timestamp(usage.startedAt),
    updatedAt: timestamp(usage.updatedAt),
  }
  const componentTotal = Math.min(MAX_COUNT, normalized.inputTokens + normalized.outputTokens + normalized.cacheReadTokens + normalized.cacheWriteTokens)
  normalized.totalTokens = Math.max(count(usage.totalTokens), componentTotal)
  normalized.costedTokens = usage.costedTokens !== undefined
    ? Math.min(normalized.totalTokens, count(usage.costedTokens))
    : totalCostUsd > 0 ? normalized.totalTokens : 0
  return normalized
}

export function estimateLifetimeCostUsd(value, pricing) {
  if (pricing === null || typeof pricing !== 'object' || Array.isArray(pricing)) return 0
  const usage = normalizeLifetimeUsage(value)
  const promptRate = validRate(pricing.prompt)
  const completionRate = validRate(pricing.completion)
  if (promptRate === null && completionRate === null) return 0
  const cacheReadRate = validRate(pricing.cacheRead) ?? validRate(pricing.input_cache_read) ?? (promptRate !== null ? promptRate * 0.1 : 0)
  const cacheWriteRate = validRate(pricing.cacheWrite) ?? validRate(pricing.input_cache_write) ?? promptRate ?? 0
  const total = usage.inputTokens * (promptRate ?? 0)
    + usage.outputTokens * (completionRate ?? 0)
    + usage.cacheReadTokens * cacheReadRate
    + usage.cacheWriteTokens * cacheWriteRate
  return costUsd(total)
}

export function resolveLifetimeCost(value, pricing) {
  const usage = normalizeLifetimeUsage(value)
  if (usage.totalTokens === 0) return { costUsd: 0, estimated: false, hasRates: false }
  const uncostedTokens = Math.max(0, usage.totalTokens - usage.costedTokens)
  const hasRates = Boolean(pricing && typeof pricing === 'object' && !Array.isArray(pricing)
    && (validRate(pricing.prompt) !== null || validRate(pricing.completion) !== null))
  if (uncostedTokens === 0) {
    return { costUsd: usage.totalCostUsd, estimated: false, hasRates: true }
  }
  const fullEstimate = estimateLifetimeCostUsd(usage, pricing)
  const uncostedShare = fullEstimate * (uncostedTokens / usage.totalTokens)
  return {
    costUsd: costUsd(usage.totalCostUsd + uncostedShare),
    estimated: hasRates && fullEstimate > 0,
    hasRates,
  }
}

export function formatUsdCost(value) {
  const n = costUsd(value)
  if (n <= 0) return '$0.00'
  if (n < 0.0001) return '<$0.0001'
  if (n < 0.01) return `$${n.toFixed(4)}`
  if (n < 100) return `$${n.toFixed(2)}`
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n)
}

export function formatCompactTokenCount(value) {
  const tokens = count(value)
  if (tokens < 1000) return String(tokens)
  return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(tokens)
}

export function formatLifetimeDuration(value) {
  const ms = count(value)
  if (ms === 0) return '0s'
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const totalSeconds = Math.floor(ms / 1000)
  if (totalSeconds < 3_600) {
    const minutes = Math.floor(totalSeconds / 60)
    const seconds = totalSeconds % 60
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  }
  const hours = Math.floor(totalSeconds / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  return `${hours}h ${String(minutes).padStart(2, '0')}m`
}

export function formatLifetimeDurationLong(value) {
  const ms = count(value)
  if (ms === 0) return '0 seconds'
  if (ms < 1000) return `${ms} ms`
  const totalSeconds = Math.floor(ms / 1000)
  if (totalSeconds < 60) return `${(ms / 1000).toFixed(2)} seconds`
  const hours = Math.floor(totalSeconds / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}

export function formatTokenRatio(value) {
  const usage = normalizeLifetimeUsage(value)
  const buckets = [
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadTokens + usage.cacheWriteTokens,
  ]
  const sum = buckets[0] + buckets[1] + buckets[2]
  if (sum === 0) return '—'
  const exact = buckets.map(bucket => (bucket / sum) * 100)
  const floors = exact.map(percent => Math.floor(percent))
  const remainder = 100 - (floors[0] + floors[1] + floors[2])
  const order = [0, 1, 2].sort((a, b) => (exact[b] - floors[b]) - (exact[a] - floors[a]))
  for (let i = 0; i < remainder; i += 1) {
    floors[order[i]] += 1
  }
  return `${floors[0]}% / ${floors[1]}% / ${floors[2]}%`
}

export function lifetimeUsageSegments(value) {
  const usage = normalizeLifetimeUsage(value)
  const segments = [
    { key: 'input', label: 'Uncached input', value: usage.inputTokens },
    { key: 'cache-read', label: 'Cached reads', value: usage.cacheReadTokens },
    { key: 'cache-write', label: 'Cache writes', value: usage.cacheWriteTokens },
    { key: 'output', label: 'Output', value: usage.outputTokens },
  ]
  return segments.map(segment => ({ ...segment, percent: usage.totalTokens > 0 ? Math.min(100, segment.value / usage.totalTokens * 100) : 0 }))
}
