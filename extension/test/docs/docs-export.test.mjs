import test from 'node:test'
import assert from 'node:assert/strict'
import { docsDocumentId, docsExportRetryDelayMs, docsExportUrl, docsFetchExport, docsTabId, invalidateDocsExportCache, seedDocsExportCache } from '../../sidepanel/docs-export.js'

const URL = 'https://docs.google.com/document/d/abc_123-X/edit?tab=t.0#heading=h.test'

function response(status, body = '', retryAfter) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => retryAfter ?? null },
    text: async () => body,
  }
}

test('Docs export accepts only exact document URLs and html/txt formats', () => {
  assert.equal(docsDocumentId(URL), 'abc_123-X')
  assert.equal(docsDocumentId('https://docs.google.com/spreadsheets/d/abc/edit'), undefined)
  assert.equal(docsDocumentId('https://example.com/document/d/abc/edit'), undefined)
  assert.equal(docsDocumentId('not a url'), undefined)
  assert.equal(docsTabId(URL), 't.0')
  assert.equal(docsTabId('https://docs.google.com/document/d/abc_123-X/edit?tab=t.ueiagcwqzla3'), 't.ueiagcwqzla3')
  assert.equal(docsTabId('https://docs.google.com/document/d/abc_123-X/edit'), undefined)
  assert.equal(docsTabId('https://docs.google.com/document/d/abc_123-X/edit?tab=bad'), undefined)
  assert.equal(docsExportUrl(URL, 'html'), 'https://docs.google.com/document/d/abc_123-X/export?format=html&tab=t.0')
  assert.equal(docsExportUrl(URL, 'txt'), 'https://docs.google.com/document/d/abc_123-X/export?format=txt&tab=t.0')
  assert.equal(docsExportUrl('https://docs.google.com/document/d/abc_123-X/edit?tab=t.ueiagcwqzla3', 'html'), 'https://docs.google.com/document/d/abc_123-X/export?format=html&tab=t.ueiagcwqzla3')
  assert.equal(docsExportUrl('https://docs.google.com/document/d/abc_123-X/edit', 'html'), 'https://docs.google.com/document/d/abc_123-X/export?format=html')
  assert.equal(docsExportUrl('https://docs.google.com/document/d/abc_123-X/edit?tab=bad', 'html'), 'https://docs.google.com/document/d/abc_123-X/export?format=html')
  assert.equal(docsExportUrl(URL, 'pdf'), undefined)
})

test('Docs export retry delay bounds Retry-After and uses growing backoff', () => {
  assert.equal(docsExportRetryDelayMs('2', 0), 2000)
  assert.equal(docsExportRetryDelayMs('0', 0), 250)
  assert.equal(docsExportRetryDelayMs('99', 0), 15000)
  assert.equal(docsExportRetryDelayMs(null, 0), 1200)
  assert.equal(docsExportRetryDelayMs(null, 1), 2400)
  assert.equal(docsExportRetryDelayMs(null, 2), 4800)
  assert.equal(docsExportRetryDelayMs(null, 3), 9600)
  assert.equal(docsExportRetryDelayMs(null, 4), 15000)
})

test('Docs export retries only bounded transient statuses and returns the body', async () => {
  const calls = []
  const sleeps = []
  const responses = [response(429, '', '0.3'), response(503), response(200, '<html>ok</html>')]
  const result = await docsFetchExport(URL, 'html', {
    fetch: async (url, options) => {
      calls.push({ url, options })
      return responses.shift()
    },
    sleep: async ms => sleeps.push(ms),
  })
  assert.equal(result.body, '<html>ok</html>')
  assert.equal(result.rateLimitRetries, 2)
  assert.equal(result.rateLimitWaitMs, 2700)
  assert.equal(calls.length, 3)
  assert.deepEqual(sleeps, [300, 2400])
  assert.equal(calls[0].options.credentials, 'include')
  assert.equal(calls[0].options.redirect, 'follow')
})

test('Docs export does not retry permission failures', async () => {
  let calls = 0
  await assert.rejects(docsFetchExport(URL, 'html', {
    fetch: async () => { calls += 1; return response(403) },
  }), error => error.code === 'DOCS_EXPORT_PERMISSION')
  assert.equal(calls, 1)
})

test('Docs export stops after bounded transient retries', async () => {
  let calls = 0
  const sleeps = []
  await assert.rejects(docsFetchExport(URL, 'html', {
    fetch: async () => { calls += 1; return response(429) },
    sleep: async ms => { sleeps.push(ms) },
  }), error => error.code === 'DOCS_EXPORT_RATE_LIMIT')
  assert.equal(calls, 5)
  assert.deepEqual(sleeps, [1200, 2400, 4800, 9600])
})

test('Docs export has a bounded fetch and body-read timeout', async () => {
  await assert.rejects(docsFetchExport(URL, 'html', {
    timeoutMs: 5,
    fetch: async (_url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }),
  }), error => error.code === 'DOCS_EXPORT_TIMEOUT' && /5ms/.test(error.message))
})

test('Docs export serializes concurrent requests and spaces successive calls', async () => {
  let now = 0
  const events = []
  const responses = [response(429, '', '0.3'), response(200, '<html>first</html>'), response(200, '<html>second</html>')]
  const io = {
    coordinate: true,
    now: () => now,
    sleep: async ms => { events.push(`sleep:${ms}`); now += ms },
    fetch: async () => { events.push('fetch'); return responses.shift() },
  }
  const [first, second] = await Promise.all([
    docsFetchExport(URL, 'html', io),
    docsFetchExport(URL, 'html', io),
  ])
  assert.equal(first.body, '<html>first</html>')
  assert.equal(second.body, '<html>second</html>')
  assert.deepEqual(events, ['fetch', 'sleep:300', 'fetch', 'sleep:250', 'fetch'])
})

test('Docs export shares a cooldown after the final rate-limit failure', async () => {
  let now = 0
  const sleeps = []
  const responses = Array.from({ length: 5 }, () => response(429, '', '2')).concat(response(200, '<html>recovered</html>'))
  const io = {
    coordinate: true,
    now: () => now,
    sleep: async ms => { sleeps.push(ms); now += ms },
    fetch: async () => responses.shift(),
  }
  const otherUrl = URL.replace('abc_123-X', 'other_456-Y')
  await assert.rejects(docsFetchExport(otherUrl, 'html', io), error => error.code === 'DOCS_EXPORT_RATE_LIMIT')
  const recovered = await docsFetchExport(otherUrl, 'html', io)
  assert.equal(recovered.body, '<html>recovered</html>')
  assert.deepEqual(sleeps, [2000, 2000, 2000, 2000, 2000])
})

test('Docs export cache serves read/verify entries fail-closed by source, TTL, and document invalidation', async () => {
  invalidateDocsExportCache()
  try {
    let now = 10_000
    let fetches = 0
    const docA = 'https://docs.google.com/document/d/doc_cache_A/edit?tab=t.0'
    const docB = 'https://docs.google.com/document/d/doc_cache_B/edit?tab=t.0'
    const ioBase = {
      coordinate: true,
      now: () => now,
      sleep: async ms => { now += ms },
      fetch: async url => {
        fetches += 1
        return response(200, `<html>${url}#${fetches}</html>`)
      },
    }

    // 1. Seeded verify cache is NOT served to allowCache:'read' (reads after edits stay independent).
    assert.equal(seedDocsExportCache(docA, 'html', '<html>verified-v1</html>', 'verify', now), true)
    const afterVerify = await docsFetchExport(docA, 'html', { ...ioBase, allowCache: 'read', cacheSource: 'read' })
    assert.equal(afterVerify.fromCache, undefined)
    assert.equal(fetches, 1)

    // 2. Subsequent allowCache:'read' within TTL hits cache without fetching.
    now += 1_000
    const readHit = await docsFetchExport(docA, 'html', { ...ioBase, allowCache: 'read', cacheSource: 'read' })
    assert.equal(readHit.fromCache, true)
    assert.equal(readHit.body, afterVerify.body)
    assert.equal(fetches, 1)

    // 3. Re-seeding as 'verify' is served to allowCache:'any' (baselines), while omitted allowCache always fetches fresh.
    seedDocsExportCache(docA, 'html', '<html>verified-v2</html>', 'verify', now)
    const baselineHit = await docsFetchExport(docA, 'html', { ...ioBase, allowCache: 'any', cacheSource: 'read' })
    assert.equal(baselineHit.fromCache, true)
    assert.equal(baselineHit.body, '<html>verified-v2</html>')
    assert.equal(fetches, 1)

    const freshVerify = await docsFetchExport(docA, 'html', ioBase)
    assert.equal(freshVerify.fromCache, undefined)
    assert.equal(fetches, 2)

    // 4. Scoped invalidation clears only the targeted document ID.
    await docsFetchExport(docB, 'html', { ...ioBase, allowCache: 'any', cacheSource: 'read' })
    assert.equal(fetches, 3)
    invalidateDocsExportCache(docA)
    const docBHit = await docsFetchExport(docB, 'html', { ...ioBase, allowCache: 'read', cacheSource: 'read' })
    assert.equal(docBHit.fromCache, true)
    const docAMiss = await docsFetchExport(docA, 'html', { ...ioBase, allowCache: 'any', cacheSource: 'read' })
    assert.equal(docAMiss.fromCache, undefined)
    assert.equal(fetches, 4)

    // 5. Expired TTL forces a fresh fetch.
    now += 20_000
    const expired = await docsFetchExport(docA, 'html', { ...ioBase, allowCache: 'read', cacheSource: 'read' })
    assert.equal(expired.fromCache, undefined)
    assert.equal(fetches, 5)
  } finally {
    invalidateDocsExportCache()
  }
})
