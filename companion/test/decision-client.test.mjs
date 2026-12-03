import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_DECISION_MODEL_ID,
  resolveDecisionsEndpoint,
  normalizeDecisionUsage,
  parseDecisionsResponse,
  requestDecisions,
} from '../decision-client.mjs'
import {
  WATCH_DECISION_QUESTIONS,
  WALL_STEER_FALLBACK,
  decisionAnswersToVerdict,
  createDecisionWatchJudge,
} from '../watch-judge.mjs'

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
