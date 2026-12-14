import test from 'node:test'
import assert from 'node:assert/strict'

test('sitePacksForUrl recognizes real Google Docs, Sheets, and Slides URLs', async () => {
  const { sitePacksForUrl } = await import('../../lib/site-packs.js')
  assert.deepEqual(sitePacksForUrl('https://docs.google.com/document/d/abc123/edit?tab=t.0'), ['google_workspace', 'docs'])
  assert.deepEqual(sitePacksForUrl('https://docs.google.com/document/u/0/d/abc123/edit'), ['google_workspace', 'docs'])
  assert.deepEqual(sitePacksForUrl('https://docs.google.com/spreadsheets/d/abc123/edit?gid=0#gid=0'), ['google_workspace', 'sheets'])
  assert.deepEqual(sitePacksForUrl('https://docs.google.com/spreadsheets/u/1/d/abc123/edit'), ['google_workspace', 'sheets'])
  assert.deepEqual(sitePacksForUrl('https://docs.google.com/presentation/d/abc123/edit'), ['google_workspace', 'slides'])
  for (const url of [
    'https://docs.google.com/document',
    'https://docs.google.com/spreadsheets/',
    'https://docs.google.com/presentation/',
    'https://evil.test/document/d/abc123/edit',
    'http://docs.google.com/document/d/abc123/edit',
    'not a url https://docs.google.com/document/d/abc123/edit',
    undefined,
  ]) assert.deepEqual(sitePacksForUrl(url), [])
})

test('Docs pack arms from turn context and trusted results, stays pinned, and resets between sessions', async () => {
  const { createSitePackRuntime } = await import('../../lib/site-packs.js')
  const tools = new Map()
  const logEvents = []
  const runtime = createSitePackRuntime({
    ctx: { tools: { register: definition => {
      tools.set(definition.name, definition)
      return () => tools.delete(definition.name)
    } } },
    logEvent: (type, data) => logEvents.push({ type, data }),
  })
  runtime.register('docs', { name: 'browser_docs_read' })
  assert.equal(tools.size, 0)

  runtime.setTurnContext({ turnId: 'turn-a', docsMode: true })
  assert.equal(tools.has('browser_docs_read'), true)
  runtime.claim({ session: { id: 'session-a' } })
  runtime.setTurnContext({ turnId: 'turn-a-2', docsMode: false })
  runtime.claim({ session: { id: 'session-a' } })
  assert.equal(tools.has('browser_docs_read'), true, 'follow-ups keep the session pin')

  runtime.claim({ session: { id: 'session-b' } })
  assert.equal(tools.size, 0, 'a new ordinary session drops the old pack')
  runtime.observeBridgeResult('session-b', { op: 'read_text' }, undefined, {
    tab: { id: 7, url: 'https://example.test' },
    text: 'https://docs.google.com/document/d/abc123/edit is only page text',
  })
  assert.equal(tools.size, 0, 'untrusted page text cannot arm the pack')
  runtime.observeBridgeResult('session-b', { op: 'navigate' }, undefined, {
    tab: { id: 7, url: 'https://docs.google.com/document/d/abc123/edit' },
  })
  assert.equal(tools.has('browser_docs_read'), true, 'a mid-session Docs navigation arms the pack')

  const armedBeforeReset = logEvents.filter(event => event.type === 'site.pack.armed').length
  runtime.resetSession('session-b')
  assert.equal(tools.has('browser_docs_read'), true, 'trusted current Docs state re-arms after compaction')
  assert.ok(logEvents.filter(event => event.type === 'site.pack.armed').length > armedBeforeReset)
  assert.ok(logEvents.some(event => event.type === 'site.pack.reset'))

  runtime.claim({ session: { id: 'session-c' } })
  assert.equal(tools.size, 0)
  runtime.observeBridgeResult('session-c', { op: 'tabs.list' }, undefined, {
    tabs: [
      { id: 7, url: 'https://example.test' },
      { id: 8, url: 'https://docs.google.com/document/u/0/d/abc123/edit' },
    ],
  })
  assert.equal(tools.has('browser_docs_read'), true, 'an open Docs tab can arm the pack')
  runtime.dispose()
  assert.equal(tools.size, 0)
})
