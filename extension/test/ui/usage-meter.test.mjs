import test from 'node:test'
import assert from 'node:assert/strict'
import {
  estimateLifetimeCostUsd,
  formatCompactTokenCount,
  formatLifetimeDuration,
  formatLifetimeDurationLong,
  formatTokenRatio,
  formatUsdCost,
  lifetimeUsageSegments,
  normalizeLifetimeUsage,
  resolveLifetimeCost,
} from '../../sidepanel/usage-meter.js'

test('sidebar lifetime usage is normalized and reasoning stays inside output', () => {
  assert.deepEqual(normalizeLifetimeUsage({
    turns: 4,
    inputTokens: 100,
    outputTokens: 30,
    cacheReadTokens: 40,
    cacheWriteTokens: 5,
    reasoningTokens: 99,
    totalTokens: 175,
    totalCostUsd: 1.255,
    startedAt: '2026-11-18T10:00:00.000Z',
    updatedAt: 'invalid',
  }), {
    turns: 4,
    inputTokens: 100,
    outputTokens: 30,
    cacheReadTokens: 40,
    cacheWriteTokens: 5,
    reasoningTokens: 30,
    totalTokens: 175,
    totalCostUsd: 1.255,
    costedTokens: 175,
    totalDurationMs: 0,
    longestRunMs: 0,
    startedAt: '2026-11-18T10:00:00.000Z',
    updatedAt: null,
  })
  assert.equal(normalizeLifetimeUsage(null).totalTokens, 0)
  assert.equal(normalizeLifetimeUsage(null).totalCostUsd, 0)
  assert.equal(normalizeLifetimeUsage(null).costedTokens, 0)
  assert.equal(normalizeLifetimeUsage({ totalCostUsd: -3 }).totalCostUsd, 0)
  assert.equal(normalizeLifetimeUsage({ inputTokens: 1000, totalCostUsd: 0 }).costedTokens, 0)
  assert.equal(normalizeLifetimeUsage([]).turns, 0)
  assert.equal(normalizeLifetimeUsage({ totalTokens: -5 }).totalTokens, 0)
  assert.equal(normalizeLifetimeUsage({ inputTokens: 10, outputTokens: 5 }).totalTokens, 15)
  assert.equal(normalizeLifetimeUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 2 }).totalTokens, 15)
})

test('estimateLifetimeCostUsd and resolveLifetimeCost compute token-based estimates for legacy and hybrid histories', () => {
  const deepseekPricing = { prompt: 0.00000015, completion: 0.0000006, cacheRead: 0.000000003 }
  const legacyUsage = {
    turns: 116,
    inputTokens: 9_026_930,
    outputTokens: 532_817,
    cacheReadTokens: 173_489_424,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 183_049_171,
  }
  const est = estimateLifetimeCostUsd(legacyUsage, deepseekPricing)
  assert.equal(formatUsdCost(est), '$2.19')
  assert.deepEqual(resolveLifetimeCost(legacyUsage, deepseekPricing), {
    costUsd: est,
    estimated: true,
    hasRates: true,
  })

  // Missing cacheRead falls back to 10% of prompt rate.
  assert.equal(
    estimateLifetimeCostUsd({ inputTokens: 1_000_000, cacheReadTokens: 1_000_000 }, { prompt: 0.000001, completion: 0.000002 }),
    1.1,
  )

  // Hybrid history (historical uncosted tokens + 1 newly recorded priced turn) retains uncosted estimate.
  const hybrid = resolveLifetimeCost({
    turns: 10,
    inputTokens: 1_000_000,
    outputTokens: 500_000,
    totalTokens: 1_500_000,
    totalCostUsd: 0.25,
    costedTokens: 500_000,
  }, { prompt: 0.000001, completion: 0.000002 })
  assert.equal(hybrid.estimated, true)
  assert.ok(Math.abs(hybrid.costUsd - (0.25 + 2 * (1_000_000 / 1_500_000))) < 1e-6)

  // Fully costed snapshot reports exact recorded USD without estimated flag.
  assert.deepEqual(resolveLifetimeCost({ totalTokens: 35_900_800, totalCostUsd: 18.42 }, deepseekPricing), {
    costUsd: 18.42,
    estimated: false,
    hasRates: true,
  })
})

test('formatUsdCost renders readable lifetime totals across scales', () => {
  assert.equal(formatUsdCost(0), '$0.00')
  assert.equal(formatUsdCost(-2), '$0.00')
  assert.equal(formatUsdCost('invalid'), '$0.00')
  assert.equal(formatUsdCost(0.00004), '<$0.0001')
  assert.equal(formatUsdCost(0.0042), '$0.0042')
  assert.equal(formatUsdCost(18.42), '$18.42')
  assert.equal(formatUsdCost(1234.5), '$1,234.50')
})

test('compact token labels remain readable at every magnitude', () => {
  assert.equal(formatCompactTokenCount(0), '0')
  assert.equal(formatCompactTokenCount(999), '999')
  assert.equal(formatCompactTokenCount(1200), '1.2K')
  assert.equal(formatCompactTokenCount(1_250_000), '1.3M')
  assert.equal(formatCompactTokenCount(35_900_800), '35.9M')
  assert.equal(formatCompactTokenCount(-100), '0')
})

test('stacked segments cover each disjoint category without counting reasoning twice', () => {
  const segments = lifetimeUsageSegments({
    inputTokens: 400,
    cacheReadTokens: 250,
    cacheWriteTokens: 50,
    outputTokens: 300,
    reasoningTokens: 125,
    totalTokens: 1000,
  })
  assert.deepEqual(segments.map(({ key, value, percent }) => ({ key, value, percent })), [
    { key: 'input', value: 400, percent: 40 },
    { key: 'cache-read', value: 250, percent: 25 },
    { key: 'cache-write', value: 50, percent: 5 },
    { key: 'output', value: 300, percent: 30 },
  ])
  assert.equal(segments.reduce((sum, segment) => sum + segment.percent, 0), 100)
  assert.ok(lifetimeUsageSegments(null).every(segment => segment.percent === 0))
})

test('formatLifetimeDuration and formatTokenRatio format Stats cells cleanly', () => {
  assert.equal(formatLifetimeDuration(0), '0s')
  assert.equal(formatLifetimeDuration(-50), '0s')
  assert.equal(formatLifetimeDuration(450), '450ms')
  assert.equal(formatLifetimeDuration(12_400), '12.4s')
  assert.equal(formatLifetimeDuration(125_000), '2m 05s')
  assert.equal(formatLifetimeDuration(7_500_000), '2h 05m')
  assert.equal(formatLifetimeDurationLong(0), '0 seconds')
  assert.equal(formatLifetimeDurationLong(7_505_000), '2h 05m 05s')

  assert.equal(formatTokenRatio(null), '—')
  assert.equal(formatTokenRatio({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 1 }), '34% / 33% / 33%')
  assert.equal(
    formatTokenRatio({ inputTokens: 8_420_300, outputTokens: 3_400_000, cacheReadTokens: 22_840_500, cacheWriteTokens: 1_240_000 }),
    '23% / 10% / 67%',
  )
})
