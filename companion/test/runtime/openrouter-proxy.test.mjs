import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { gzipSync } from 'node:zlib'
import {
  applyLatencyRoutingToBody,
  createOpenRouterRoutingProxy,
  effectiveOpenRouterRouting,
  isOpenRouterBaseUrl,
  normalizeOpenRouterRouting,
  prepareOpenRouterChatBody,
} from '../../openrouter-proxy.mjs'

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function startFakeUpstream(t, handler) {
  const server = createServer(async (req, res) => {
    const rawBody = await readBody(req)
    await handler(req, res, rawBody)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const baseUrl = `http://127.0.0.1:${address.port}/api/v1`
  t.after(() => {
    server.closeAllConnections?.()
    server.close()
  })
  return { server, baseUrl }
}

test('normalizeOpenRouterRouting and isOpenRouterBaseUrl enforce allowed values and hosts', () => {
  assert.equal(normalizeOpenRouterRouting(undefined), 'latency')
  assert.equal(normalizeOpenRouterRouting(''), 'latency')
  assert.equal(normalizeOpenRouterRouting('LATENCY'), 'latency')
  assert.equal(normalizeOpenRouterRouting('off'), 'off')
  assert.throws(() => normalizeOpenRouterRouting('cheapest'), /Invalid OpenRouter routing mode/)

  assert.equal(isOpenRouterBaseUrl('https://openrouter.ai/api/v1'), true)
  assert.equal(isOpenRouterBaseUrl('https://openrouter.ai/api/v1/'), true)
  assert.equal(isOpenRouterBaseUrl('https://eu.openrouter.ai/api/v1'), true)
  assert.equal(isOpenRouterBaseUrl('https://gateway.example.test/v1'), false)
  assert.equal(isOpenRouterBaseUrl('http://127.0.0.1:8080/v1'), false)
  assert.equal(isOpenRouterBaseUrl('not a url'), false)

  assert.equal(effectiveOpenRouterRouting({
    baseUrl: 'https://openrouter.ai/api/v1',
    modelId: 'deepseek/deepseek-v4.1-flash-1017',
    routing: 'latency',
    proxyActive: true,
  }), 'latency')
  assert.equal(effectiveOpenRouterRouting({
    baseUrl: 'https://openrouter.ai/api/v1',
    modelId: 'deepseek/deepseek-v4.1-flash-1017:nitro',
    routing: 'latency',
    proxyActive: true,
  }), 'latency')
  assert.equal(effectiveOpenRouterRouting({
    baseUrl: 'https://openrouter.ai/api/v1',
    modelId: 'deepseek/deepseek-v4.1-flash-1017:floor',
    routing: 'latency',
    proxyActive: true,
  }), 'floor')
  assert.equal(effectiveOpenRouterRouting({
    baseUrl: 'https://openrouter.ai/api/v1',
    modelId: 'deepseek/deepseek-v4.1-flash-1017',
    routing: 'off',
    proxyActive: true,
  }), 'direct')
  assert.equal(effectiveOpenRouterRouting({
    baseUrl: 'https://gateway.example.test/v1',
    modelId: 'deepseek/deepseek-v4.1-flash-1017',
    routing: 'latency',
    proxyActive: false,
  }), 'direct')
})

test('applyLatencyRoutingToBody injects sort:latency only on plain OpenRouter requests', () => {
  const plain = Buffer.from(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', messages: [] }))
  const resPlain = applyLatencyRoutingToBody(plain, 'latency')
  assert.equal(resPlain.injected, true)
  assert.deepEqual(JSON.parse(resPlain.body.toString('utf8')).provider, { sort: 'latency' })

  const nitro = Buffer.from(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017:nitro', messages: [] }))
  const resNitro = applyLatencyRoutingToBody(nitro, 'latency')
  assert.equal(resNitro.injected, true, 'an unrecognised :nitro id is no longer exempted from latency routing')
  assert.deepEqual(JSON.parse(resNitro.body.toString('utf8')).provider, { sort: 'latency' })

  const floor = Buffer.from(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017:floor', messages: [] }))
  const resFloor = applyLatencyRoutingToBody(floor, 'latency')
  assert.equal(resFloor.injected, false)
  assert.equal(JSON.parse(resFloor.body.toString('utf8')).provider, undefined)

  const explicit = Buffer.from(JSON.stringify({
    model: 'deepseek/deepseek-v4.1-flash-1017',
    provider: { order: ['DeepInfra'] },
  }))
  const resExplicit = applyLatencyRoutingToBody(explicit, 'latency')
  assert.equal(resExplicit.injected, false)
  assert.deepEqual(JSON.parse(resExplicit.body.toString('utf8')).provider, { order: ['DeepInfra'] })

  const disabled = applyLatencyRoutingToBody(plain, 'off')
  assert.equal(disabled.injected, false)
  assert.equal(JSON.parse(disabled.body.toString('utf8')).provider, undefined)

  const invalid = Buffer.from('{not json')
  const resInvalid = applyLatencyRoutingToBody(invalid, 'latency')
  assert.equal(resInvalid.injected, false)
  assert.equal(resInvalid.body.toString('utf8'), '{not json')
})

test('routing proxy injects latency sort, preserves headers & SSE streaming, and honors abort/errors', async t => {
  const received = []
  let abortedUpstream = false
  let holdStreamRes

  const upstream = await startFakeUpstream(t, async (req, res, rawBody) => {
    received.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: rawBody ? JSON.parse(rawBody) : null,
    })

    if (req.url === '/api/v1/chat/completions?mode=error') {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 429, message: 'rate limited' } }))
      return
    }

    if (req.url === '/api/v1/chat/completions?mode=stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.flushHeaders?.()
      res.write('data: {"chunk":1}\n\n')
      await new Promise(resolve => setTimeout(resolve, 25))
      res.write('data: {"chunk":2}\n\n')
      res.end('data: [DONE]\n\n')
      return
    }

    if (req.url === '/api/v1/chat/completions?mode=abort') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders?.()
      res.write('data: {"started":true}\n\n')
      holdStreamRes = res
      req.on('close', () => { abortedUpstream = true })
      res.on('close', () => { abortedUpstream = true })
      return
    }

    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, echoedProvider: rawBody ? JSON.parse(rawBody).provider ?? null : null }))
  })

  const proxy = await createOpenRouterRoutingProxy({
    upstreamBaseUrl: upstream.baseUrl,
    routing: 'latency',
  })
  t.after(async () => {
    holdStreamRes?.end()
    await proxy.stop()
  })

  // 1. Plain OpenRouter model gets provider: { sort: 'latency' } + header preservation
  const r1 = await fetch(`${proxy.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer sk-or-test-secret',
      'x-session-id': 'sess-123',
      'http-referer': 'http://localhost',
      'x-title': 'crazyAgent',
    },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(r1.status, 200)
  const j1 = await r1.json()
  assert.deepEqual(j1.echoedProvider, { sort: 'latency' })
  assert.equal(received[0].url, '/api/v1/chat/completions')
  assert.equal(received[0].headers.authorization, 'Bearer sk-or-test-secret')
  assert.equal(received[0].headers['x-session-id'], 'sess-123')
  assert.equal(received[0].headers['http-referer'], 'http://localhost')
  assert.equal(received[0].headers['x-title'], 'crazyAgent')

  // 2. An unrecognised :nitro id now gets the same latency routing as any plain id
  const rNitro = await fetch(`${proxy.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017:nitro', messages: [] }),
  })
  assert.deepEqual((await rNitro.json()).echoedProvider, { sort: 'latency' })

  // 3. Explicit provider preserved
  const rExplicit = await fetch(`${proxy.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', provider: { order: ['DeepInfra'] } }),
  })
  assert.deepEqual((await rExplicit.json()).echoedProvider, { order: ['DeepInfra'] })

  // 4. SSE chunks arrive incrementally without buffering
  const rStream = await fetch(`${proxy.baseUrl}/chat/completions?mode=stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', stream: true }),
  })
  assert.equal(rStream.status, 200)
  const reader = rStream.body.getReader()
  const decoder = new TextDecoder()
  const chunks = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(decoder.decode(value, { stream: true }))
  }
  assert.ok(chunks.length >= 2, `expected unbuffered incremental SSE chunks, got ${chunks.length}`)
  assert.match(chunks.join(''), /chunk":1.*"chunk":2/s)

  // 5. Upstream error status & body pass through verbatim
  const rErr = await fetch(`${proxy.baseUrl}/chat/completions?mode=error`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017' }),
  })
  assert.equal(rErr.status, 429)
  assert.deepEqual(await rErr.json(), { error: { code: 429, message: 'rate limited' } })

  // 6. Wrong secret path rejected with 404 without hitting upstream
  const beforeCount = received.length
  const rWrong = await fetch(`http://127.0.0.1:${proxy.port}/or/wrong-secret/v1/chat/completions`, {
    method: 'POST',
    body: '{}',
  })
  assert.equal(rWrong.status, 404)
  assert.equal(received.length, beforeCount)

  // 7. Client disconnect aborts upstream request cleanly (Node 18+ res.close)
  const abortController = new AbortController()
  await new Promise((resolve, reject) => {
    const url = new URL(`${proxy.baseUrl}/chat/completions?mode=abort`)
    const clientReq = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: abortController.signal,
    }, clientRes => {
      clientRes.once('data', () => {
        abortController.abort()
        resolve()
      })
    })
    clientReq.on('error', err => {
      if (err?.name !== 'AbortError') reject(err)
    })
    clientReq.end(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', stream: true }))
  })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(abortedUpstream, true, 'aborting proxy client response must abort upstream request')
})

test('routing:off leaves request payload untouched and non-chat routes pass through', async t => {
  const received = []
  const upstream = await startFakeUpstream(t, async (req, res, rawBody) => {
    received.push({ method: req.method, url: req.url, body: rawBody })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  const proxy = await createOpenRouterRoutingProxy({
    upstreamBaseUrl: upstream.baseUrl,
    routing: 'off',
  })
  t.after(() => proxy.stop())

  await fetch(`${proxy.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', messages: [] }),
  })
  assert.equal(JSON.parse(received[0].body).provider, undefined)

  const getRes = await fetch(`${proxy.baseUrl}/models`)
  assert.equal(getRes.status, 200)
  assert.equal(received[1].method, 'GET')
  assert.equal(received[1].url, '/api/v1/models')
})

test('prepareOpenRouterChatBody injects usage.include and proxy reports exact SSE, JSON, and gzip costs', async t => {
  const plain = Buffer.from(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', messages: [] }))
  const preparedOff = JSON.parse(prepareOpenRouterChatBody(plain, 'off').body.toString('utf8'))
  assert.deepEqual(preparedOff.usage, { include: true })
  assert.equal(preparedOff.provider, undefined)

  const preparedExisting = JSON.parse(prepareOpenRouterChatBody(
    Buffer.from(JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', usage: { exclude: false } })),
    'latency',
  ).body.toString('utf8'))
  assert.deepEqual(preparedExisting.usage, { exclude: false, include: true })
  assert.deepEqual(preparedExisting.provider, { sort: 'latency' })

  const seenBodies = []
  const usageEvents = []
  const upstream = await startFakeUpstream(t, async (req, res, rawBody) => {
    seenBodies.push(JSON.parse(rawBody))
    if (req.url === '/api/v1/chat/completions?case=sse-byok') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"id":"gen-sse-1","choices":[{"delta":{"content":"hi"}}]}\n\n')
      res.write('data: {"id":"gen-sse-1","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120,"cost":0.0001,"is_byok":true,"cost_details":{"upstream_inference_cost":0.0024}}}\n\n')
      res.end('data: [DONE]\n\n')
      return
    }
    if (req.url === '/api/v1/chat/completions?case=gzip-json') {
      const payload = gzipSync(Buffer.from(JSON.stringify({
        id: 'gen-gz-1',
        choices: [{ message: { content: 'ok' } }],
        usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, cost: 0.00042, is_byok: false },
      })))
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.end(payload)
      return
    }
    if (req.url === '/api/v1/chat/completions?case=error') {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'rate limit' }, usage: { cost: 999 } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'gen-json-1',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }))
  })

  const proxy = await createOpenRouterRoutingProxy({
    upstreamBaseUrl: upstream.baseUrl,
    routing: 'off',
    onUsage: event => usageEvents.push(event),
  })
  t.after(() => proxy.stop())

  // 1. SSE BYOK response: usage event is recorded before fetch resolves
  const sseRes = await fetch(`${proxy.baseUrl}/chat/completions?case=sse-byok`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': 'sess-sse' },
    body: JSON.stringify({ model: 'anthropic/claude-sonnet-4', stream: true }),
  })
  assert.equal(sseRes.status, 200)
  await sseRes.text()
  assert.equal(usageEvents.length, 1)
  assert.equal(usageEvents[0].responseId, 'gen-sse-1')
  assert.equal(usageEvents[0].sessionId, 'sess-sse')
  assert.equal(usageEvents[0].costUsd, 0.0025)
  assert.deepEqual(seenBodies[0].usage, { include: true })

  // 2. Gzipped JSON response: decompressed tap still runs before fetch resolves
  const gzRes = await fetch(`${proxy.baseUrl}/chat/completions?case=gzip-json`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017' }),
  })
  assert.equal(gzRes.status, 200)
  const gzBody = await gzRes.json()
  assert.equal(gzBody.id, 'gen-gz-1')
  assert.equal(usageEvents.length, 2)
  assert.equal(usageEvents[1].responseId, 'gen-gz-1')
  assert.equal(usageEvents[1].costUsd, 0.00042)

  // 3. Response without cost reports costUsd: null
  const noCostRes = await fetch(`${proxy.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'custom/model' }),
  })
  assert.equal(noCostRes.status, 200)
  await noCostRes.json()
  assert.equal(usageEvents.length, 3)
  assert.equal(usageEvents[2].costUsd, null)

  // 4. Error responses do not emit usage events
  const errRes = await fetch(`${proxy.baseUrl}/chat/completions?case=error`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'custom/model' }),
  })
  assert.equal(errRes.status, 429)
  await errRes.json()
  assert.equal(usageEvents.length, 3)
})
