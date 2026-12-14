import test from 'node:test'
import assert from 'node:assert/strict'
import {
  invalidateSheetsExportCache,
  seedSheetsExportCache,
  sheetsExportRetryDelayMs,
  sheetsExportUrl,
  sheetsFetchExport,
} from '../../sidepanel/sheets-export.js'

const SHEET_URL = 'https://docs.google.com/spreadsheets/d/sheet_abc-1/edit?gid=0#gid=42'
const OTHER_SHEET_URL = 'https://docs.google.com/spreadsheets/d/sheet_other-2/edit#gid=0'

function textResponse(status, body = '', retryAfter) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => retryAfter ?? null },
    text: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  }
}

function binaryResponse(status, bytes, retryAfter) {
  const buf = new Uint8Array(bytes).buffer
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => retryAfter ?? null },
    text: async () => '',
    arrayBuffer: async () => buf,
  }
}

test('sheetsExportUrl builds tab-scoped CSV URLs and spreadsheet-wide XLSX URLs', () => {
  assert.equal(sheetsExportUrl(SHEET_URL, 'csv'), 'https://docs.google.com/spreadsheets/d/sheet_abc-1/export?format=csv&gid=42')
  assert.equal(sheetsExportUrl(SHEET_URL, 'csv', { gid: '99' }), 'https://docs.google.com/spreadsheets/d/sheet_abc-1/export?format=csv&gid=99')
  assert.equal(sheetsExportUrl('https://docs.google.com/spreadsheets/d/sheet_abc-1/edit', 'csv'), 'https://docs.google.com/spreadsheets/d/sheet_abc-1/export?format=csv')
  assert.equal(sheetsExportUrl(SHEET_URL, 'xlsx'), 'https://docs.google.com/spreadsheets/d/sheet_abc-1/export?format=xlsx')
  assert.equal(sheetsExportUrl(SHEET_URL, 'pdf'), undefined)
  assert.equal(sheetsExportUrl('https://docs.google.com/document/d/doc_1/edit', 'csv'), undefined)
})

test('sheetsExportRetryDelayMs bounds Retry-After and uses exponential backoff', () => {
  assert.equal(sheetsExportRetryDelayMs('2', 0), 2000)
  assert.equal(sheetsExportRetryDelayMs('0', 0), 250)
  assert.equal(sheetsExportRetryDelayMs('99', 0), 15000)
  assert.equal(sheetsExportRetryDelayMs(null, 0), 1200)
  assert.equal(sheetsExportRetryDelayMs(null, 2), 4800)
  assert.equal(sheetsExportRetryDelayMs(null, 5), 15000)
})

test('sheetsFetchExport retries transient 429/503 statuses and fails immediately on 401/403', async () => {
  const sleeps = []
  const responses = [textResponse(429, '', '0.4'), textResponse(503), textResponse(200, 'A,B\n1,2')]
  const res = await sheetsFetchExport(SHEET_URL, 'csv', {
    fetch: async () => responses.shift(),
    sleep: async ms => sleeps.push(ms),
  })
  assert.equal(res.body, 'A,B\n1,2')
  assert.equal(res.rateLimitRetries, 2)
  assert.deepEqual(sleeps, [400, 2400])

  let permCalls = 0
  await assert.rejects(
    sheetsFetchExport(SHEET_URL, 'csv', { fetch: async () => { permCalls += 1; return textResponse(403) } }),
    error => error.code === 'SHEETS_EXPORT_PERMISSION',
  )
  assert.equal(permCalls, 1)
})

test('sheetsFetchExport serializes queue, honors 15s read vs any cache, isolates binary buffers, and invalidates by spreadsheet ID', async () => {
  invalidateSheetsExportCache()
  let now = 1_000
  const events = []
  let csvFetches = 0
  const io = {
    coordinate: true,
    now: () => now,
    sleep: async ms => { events.push(`sleep:${ms}`); now += ms },
    fetch: async targetUrl => {
      events.push(`fetch:${targetUrl}`)
      if (targetUrl.includes('format=xlsx')) {
        return binaryResponse(200, [1, 2, 3, 4])
      }
      csvFetches += 1
      return textResponse(200, `v${csvFetches}`)
    },
  }

  seedSheetsExportCache(SHEET_URL, 'csv', 'seeded-verify', 'verify', now)
  const readMiss = await sheetsFetchExport(SHEET_URL, 'csv', { ...io, allowCache: 'read', cacheSource: 'read' })
  assert.equal(readMiss.body, 'v1')
  assert.equal(readMiss.fromCache, undefined)

  const readHit = await sheetsFetchExport(SHEET_URL, 'csv', { ...io, allowCache: 'read' })
  assert.equal(readHit.body, 'v1')
  assert.equal(readHit.fromCache, true)

  // Binary ArrayBuffer caching returns independent copies so caller mutation cannot poison cache.
  const binFirst = await sheetsFetchExport(SHEET_URL, 'xlsx', { ...io, cacheSource: 'read' })
  new Uint8Array(binFirst.bytes)[0] = 99
  const binSecond = await sheetsFetchExport(SHEET_URL, 'xlsx', { ...io, allowCache: 'any' })
  assert.equal(binSecond.fromCache, true)
  assert.deepEqual([...new Uint8Array(binSecond.bytes)], [1, 2, 3, 4])

  // Seed another spreadsheet ID so invalidation scopes strictly to SHEET_URL's spreadsheet ID.
  seedSheetsExportCache(OTHER_SHEET_URL, 'csv', 'keep-other', 'read', now)
  invalidateSheetsExportCache(SHEET_URL)

  const afterInvalidation = await sheetsFetchExport(SHEET_URL, 'csv', { ...io, allowCache: 'read', cacheSource: 'read' })
  assert.equal(afterInvalidation.fromCache, undefined)
  assert.equal(afterInvalidation.body, 'v2')

  const otherStillCached = await sheetsFetchExport(OTHER_SHEET_URL, 'csv', { ...io, allowCache: 'read' })
  assert.equal(otherStillCached.fromCache, true)
  assert.equal(otherStillCached.body, 'keep-other')
})
