import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_DECISION_MODEL_ID,
  resolveDecisionsEndpoint,
  normalizeDecisionUsage,
  parseDecisionsResponse,
  requestDecisions,
} from '../../decision-client.mjs'
import {
  WATCH_DECISION_QUESTIONS,
  WALL_STEER_FALLBACK,
  decisionAnswersToVerdict,
  createDecisionWatchJudge,
  createAdaptiveWatchJudge,
} from '../../watch-judge.mjs'
import { createDiarySuggester } from '../../diary-suggester.mjs'

test('resolveDecisionsEndpoint allows only openrouter.ai hosts', () => {
  assert.equal(resolveDecisionsEndpoint('https://openrouter.ai/api/v1'), 'https://openrouter.ai/api/alpha/decisions')
  assert.equal(resolveDecisionsEndpoint('https://OPENROUTER.AI/api/v1/'), 'https://openrouter.ai/api/alpha/decisions')
  assert.equal(resolveDecisionsEndpoint('https://api.openai.com/v1'), null)
  assert.equal(resolveDecisionsEndpoint('http://127.0.0.1:8080/v1'), null)
  assert.equal(resolveDecisionsEndpoint('not-a-url'), null)
  assert.equal(resolveDecisionsEndpoint(''), null)
  assert.equal(resolveDecisionsEndpoint(null), null)
})

test('normalizeDecisionUsage extracts input/cache/cost and defaults output to 0', () => {
  const u = normalizeDecisionUsage({
    input_tokens: 132,
    output_tokens: 0,
    cost: 0.000005544,
    input_tokens_details: { cached_tokens: 40 },
  })
  assert.deepEqual(u, {
    inputTokens: 132,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 40,
    totalTokens: 132,
    costUsd: 0.000005544,
  })
  assert.equal(normalizeDecisionUsage(null).inputTokens, 0)
})

test('parseDecisionsResponse validates choice and noul answers fail-closed', () => {
  const questions = {
    state: { type: 'choice', criteria: { progressing: 'ok', stuck: 'bad' } },
    needs_help: { type: 'noul' },
  }
  const parsed = parseDecisionsResponse({
    model: 'liquid/d1.3-ultra-20261130',
    provider: 'Liquid',
    answers: {
      state: { type: 'choice', choice: 'stuck', confidence: 0.95, probabilities: { progressing: 0.05, stuck: 0.95 } },
      needs_help: { type: 'noul', noul: 0.85 },
    },
    usage: { input_tokens: 100, output_tokens: 0, cost: 0.0000042 },
  }, questions)
  assert.ok(parsed)
  assert.equal(parsed.answers.state.choice, 'stuck')
  assert.equal(parsed.answers.state.confidence, 0.95)
  assert.equal(parsed.answers.needs_help.noul, 0.85)
  assert.equal(parsed.answers.needs_help.confidence, 0.85)
  assert.equal(parsed.provider, 'Liquid')

  // Unknown choice value → fail closed
  assert.equal(parseDecisionsResponse({
    answers: {
      state: { type: 'choice', choice: 'invented', confidence: 0.9 },
      needs_help: { type: 'noul', noul: 0.5 },
    },
  }, questions), null)

  // Out-of-range probability → fail closed
  assert.equal(parseDecisionsResponse({
    answers: {
      state: { type: 'choice', choice: 'stuck', confidence: 1.5 },
      needs_help: { type: 'noul', noul: 0.5 },
    },
  }, questions), null)

  // Missing question answer → fail closed
  assert.equal(parseDecisionsResponse({
    answers: { state: { type: 'choice', choice: 'stuck', confidence: 0.9 } },
  }, questions), null)
})

test('requestDecisions returns unsupported for non-OpenRouter baseUrl without fetching', async () => {
  let called = false
  const res = await requestDecisions({
    apiKey: 'secret-key',
    baseUrl: 'https://api.openai.com/v1',
    state: { a: 1 },
    questions: WATCH_DECISION_QUESTIONS,
    fetchImpl: async () => { called = true; throw new Error('should not fetch') },
  })
  assert.equal(called, false)
  assert.equal(res.status, 'unsupported')
  assert.equal(res.answers, null)
})

test('requestDecisions handles 429, 404, timeout, and malformed JSON fail-closed', async () => {
  const base = {
    apiKey: 'sk-or-test-secret',
    baseUrl: 'https://openrouter.ai/api/v1',
    state: { task: 'test' },
    questions: WATCH_DECISION_QUESTIONS,
  }
  const r429 = await requestDecisions({ ...base, fetchImpl: async () => new Response('rate limited', { status: 429 }) })
  assert.equal(r429.status, 'rate-limited')
  assert.equal(r429.httpStatus, 429)

  const r404 = await requestDecisions({ ...base, fetchImpl: async () => new Response('not found', { status: 404 }) })
  assert.equal(r404.status, 'unsupported')

  const rBad = await requestDecisions({ ...base, fetchImpl: async () => new Response('not json', { status: 200 }) })
  assert.equal(rBad.status, 'bad-response')

  let timerCb = null
  const rTimeout = await requestDecisions({
    ...base,
    setTimer: fn => { timerCb = fn; return 1 },
    clearTimer: () => {},
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      timerCb()
    }),
  })
  assert.equal(rTimeout.status, 'timeout')
})

test('decisionAnswersToVerdict maps wall blockers to WALL_STEER_FALLBACK and progressing to null blocker/steer', () => {
  const blocked = decisionAnswersToVerdict({
    state: { choice: 'blocked', confidence: 0.92 },
    blocker: { choice: 'captcha', confidence: 0.88 },
  }, { signals: ['FAIL_STREAK'] })
  assert.equal(blocked.state, 'blocked')
  assert.equal(blocked.blocker, 'captcha')
  assert.equal(blocked.confidence, 0.92)
  assert.equal(blocked.steer, WALL_STEER_FALLBACK)

  // Combined P(stuck ∪ blocked) calibration when probabilities are present
  const splitMass = decisionAnswersToVerdict({
    state: {
      choice: 'stuck',
      confidence: 0.55,
      probabilities: { progressing: 0.05, slow: 0.10, stuck: 0.65, blocked: 0.15, unknown: 0.05 },
    },
    blocker: { choice: 'stall', confidence: 0.8 },
  }, { signals: ['PLAN_STALLED'] })
  assert.equal(splitMass.state, 'stuck')
  assert.ok(Math.abs(splitMass.confidence - 0.80) < 1e-9)

  const progressing = decisionAnswersToVerdict({
    state: { choice: 'progressing', confidence: 0.97 },
    blocker: { choice: 'loop', confidence: 0.6 },
  }, {})
  assert.equal(progressing.state, 'progressing')
  assert.equal(progressing.blocker, null)
  assert.equal(progressing.steer, null)
})

test('createDecisionWatchJudge sends Authorization header, uses liquid/d1.3-ultra, and never logs the API key', async () => {
  const logs = []
  let seenUrl = null
  let seenHeaders = null
  let seenBody = null
  const secretKey = 'sk-or-v1-super-secret-do-not-log'
  const judge = createDecisionWatchJudge({
    getApiKey: () => secretKey,
    getBaseUrl: () => 'https://openrouter.ai/api/v1',
    log: (type, data, severity) => logs.push({ type, data, severity }),
    fetchImpl: async (url, init) => {
      seenUrl = url
      seenHeaders = init.headers
      seenBody = JSON.parse(init.body)
      return new Response(JSON.stringify({
        model: 'liquid/d1.3-ultra-20261130',
        provider: 'Liquid',
        answers: {
          state: { type: 'choice', choice: 'stuck', confidence: 0.91, probabilities: { stuck: 0.91, progressing: 0.09 } },
          blocker: { type: 'choice', choice: 'loop', confidence: 0.87, probabilities: { loop: 0.87, none: 0.13 } },
        },
        usage: { input_tokens: 450, output_tokens: 0, cost: 0.0000189 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })

  const res = await judge.check({ turnId: 't-1', digest: { task: 'test', signals: ['REPEAT_LOOP'] } })
  assert.equal(seenUrl, 'https://openrouter.ai/api/alpha/decisions')
  assert.equal(seenHeaders.authorization, `Bearer ${secretKey}`)
  assert.equal(seenBody.model, DEFAULT_DECISION_MODEL_ID)
  assert.equal(res.status, 'ok')
  assert.equal(res.verdict.state, 'stuck')
  assert.equal(res.verdict.blocker, 'loop')
  assert.equal(res.verdict.confidence, 0.91)
  assert.ok(res.verdict.steer && res.verdict.steer.length > 0)
  assert.equal(res.usage.inputTokens, 450)
  assert.equal(res.usage.outputTokens, 0)
  assert.equal(JSON.stringify(logs).includes(secretKey), false)
})

test('createAdaptiveWatchJudge uses decision model on OpenRouter, respects off/non-OpenRouter, and falls back on 404', async () => {
  const seenUrls = []
  const chatResponse = () => new Response(JSON.stringify({
    choices: [{
      finish_reason: 'stop',
      message: { content: JSON.stringify({ state: 'progressing', confidence: 0.9, blocker: null, reason: 'chat ok', evidence: [], steer: null }) },
    }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })

  const decisionResponse = () => new Response(JSON.stringify({
    model: 'liquid/d1.3-ultra-20261130',
    provider: 'Liquid',
    answers: {
      state: { type: 'choice', choice: 'progressing', confidence: 0.96, probabilities: { progressing: 0.96, slow: 0.02, stuck: 0.01, blocked: 0.0, unknown: 0.01 } },
      blocker: { type: 'choice', choice: 'none', confidence: 0.98 },
    },
    usage: { input_tokens: 200, output_tokens: 0, cost: 0.0000084 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })

  let policy = 'auto'
  let baseUrl = 'https://openrouter.ai/api/v1'
  let return404ForDecisions = false
  const logs = []
  const judge = createAdaptiveWatchJudge({
    getApiKey: () => 'sk-test',
    getBaseUrl: () => baseUrl,
    getModel: () => ({ id: 'deepseek/deepseek-v4.1-flash-1017', reasoning: true }),
    getDecisionModelPolicy: () => policy,
    log: (type, data) => logs.push({ type, data }),
    fetchImpl: async url => {
      seenUrls.push(url)
      if (url.endsWith('/api/alpha/decisions')) {
        return return404ForDecisions ? new Response('not found', { status: 404 }) : decisionResponse()
      }
      return chatResponse()
    },
  })

  // 1. Default auto on OpenRouter → Decisions API
  const r1 = await judge.check({ turnId: 't1', digest: { task: 'x' } })
  assert.equal(r1.status, 'ok')
  assert.equal(r1.finishReason, 'decisions')
  assert.equal(seenUrls.at(-1), 'https://openrouter.ai/api/alpha/decisions')

  // 2. Policy off → Chat Completions directly
  policy = 'off'
  const r2 = await judge.check({ turnId: 't2', digest: { task: 'x' } })
  assert.equal(r2.status, 'ok')
  assert.equal(r2.verdict.reason, 'chat ok')
  assert.equal(seenUrls.at(-1), 'https://openrouter.ai/api/v1/chat/completions')

  // 3. Non-OpenRouter baseUrl → Chat Completions directly
  policy = 'auto'
  baseUrl = 'https://api.openai.com/v1'
  const r3 = await judge.check({ turnId: 't3', digest: { task: 'x' } })
  assert.equal(r3.status, 'ok')
  assert.equal(seenUrls.at(-1), 'https://api.openai.com/v1/chat/completions')

  // 4. OpenRouter Decisions returns 404 → automatic fallback to Chat Completions
  baseUrl = 'https://openrouter.ai/api/v1'
  return404ForDecisions = true
  const r4 = await judge.check({ turnId: 't4', digest: { task: 'x' } })
  assert.equal(r4.status, 'ok')
  assert.equal(r4.verdict.reason, 'chat ok')
  assert.ok(logs.some(entry => entry.type === 'watch.judge.fallback'))
})

test('DM3: createDiarySuggester skips generative extraction when decision gate probability is low and passes through when high or failing', async () => {
  const seenUrls = []
  let gateProb = 0.08
  let gateFail = false
  const logs = []
  const suggester = createDiarySuggester({
    getApiKey: () => 'sk-test',
    getBaseUrl: () => 'https://openrouter.ai/api/v1',
    getModel: () => ({ id: 'deepseek/deepseek-v4.1-flash-1017', reasoning: true }),
    getDecisionModelPolicy: () => 'auto',
    log: (type, data) => logs.push({ type, data }),
    fetchImpl: async url => {
      seenUrls.push(url)
      if (url.endsWith('/api/alpha/decisions')) {
        if (gateFail) return new Response('err', { status: 500 })
        return new Response(JSON.stringify({
          model: 'liquid/d1.3-ultra-20261130',
          provider: 'Liquid',
          answers: { has_durable_preference: { type: 'noul', noul: gateProb } },
          usage: { input_tokens: 150, output_tokens: 0, cost: 0.0000063 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({
        choices: [{
          finish_reason: 'stop',
          message: { content: JSON.stringify({ suggestions: [] }) },
        }],
        usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 210 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })

  // 1. Low probability → skips chat completions entirely
  const rSkip = await suggester.suggest({ turnDigest: { turnId: 'd1', prompt: 'scroll down' } })
  assert.equal(rSkip.status, 'ok')
  assert.equal(rSkip.finishReason, 'decision-gate-skip')
  assert.deepEqual(rSkip.suggestions, [])
  assert.equal(seenUrls.length, 1)
  assert.equal(seenUrls[0], 'https://openrouter.ai/api/alpha/decisions')
  assert.ok(logs.some(l => l.type === 'diary.suggest.skipped_by_gate'))

  // 2. High probability → runs generative extractor
  gateProb = 0.82
  const rPass = await suggester.suggest({ turnDigest: { turnId: 'd2', prompt: 'Always use my work email on kimi.ai' } })
  assert.equal(rPass.status, 'ok')
  assert.equal(seenUrls.at(-1), 'https://openrouter.ai/api/v1/chat/completions')

  // 3. Gate error → fail-safe pass-through to generative extractor
  gateFail = true
  const rErr = await suggester.suggest({ turnDigest: { turnId: 'd3', prompt: 'Always use dark mode' } })
  assert.equal(rErr.status, 'ok')
  assert.equal(seenUrls.at(-1), 'https://openrouter.ai/api/v1/chat/completions')
})
