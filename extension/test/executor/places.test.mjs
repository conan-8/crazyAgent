import test from 'node:test'
import assert from 'node:assert/strict'
import { isSearchEngineResultUrl, parsePlacesArgs, searchPlaces } from '../../sidepanel/browser.js'

function fakeApi(overrides = {}) {
  const calls = []
  return {
    calls,
    topSites: {
      get: async () => {
        calls.push(['shortcuts'])
        return [
          { title: 'Project board', url: 'https://example.test/board' },
          { title: 'Browser settings', url: 'chrome://settings' },
          { title: 'Second', url: 'https://example.test/second' },
        ]
      },
    },
    bookmarks: {
      getTree: async () => {
        calls.push(['bookmarks.tree'])
        return [{ children: [
          { title: 'Folder', children: [{ title: 'Saved project', url: 'https://example.test/saved', dateAdded: 1700000000000 }] },
          { title: 'Unsafe', url: 'javascript:alert(1)' },
        ] }]
      },
      search: async query => {
        calls.push(['bookmarks.search', query])
        return [{ title: 'Saved project', url: 'https://example.test/saved', dateAdded: 1700000000000 }]
      },
    },
    history: {
      search: async request => {
        calls.push(['history.search', request])
        return [{ title: 'Recent project', url: 'https://example.test/recent', visitCount: 12, typedCount: 3, lastVisitTime: 1700000001000 }]
      },
    },
    sessions: {
      getRecentlyClosed: async request => {
        calls.push(['sessions.getRecentlyClosed', request])
        return [
          { lastModified: 1700000010, tab: { title: 'Closed project', url: 'https://example.test/closed' } },
          {
            lastModified: 1700000005,
            window: {
              tabs: [
                { title: 'Window tab project', url: 'https://example.test/window-tab' },
                { title: 'Internal', url: 'chrome://extensions' },
              ],
            },
          },
        ]
      },
    },
    ...overrides,
  }
}

test('parsePlacesArgs defaults to all sources and validates the bounded contract', () => {
  assert.deepEqual(parsePlacesArgs(), { query: '', sources: ['shortcuts', 'bookmarks', 'history', 'recently_closed'], limit: 8 })
  assert.deepEqual(parsePlacesArgs({ query: '  Mail  ', sources: ['history', 'recently_closed'], limit: 2 }), { query: 'Mail', sources: ['history', 'recently_closed'], limit: 2 })
  const invalid = [
    { query: 4 },
    { query: 'x'.repeat(201) },
    { sources: [] },
    { sources: ['history', 'history'] },
    { sources: ['other'] },
    { limit: 0 },
    { limit: 21 },
    { limit: 1.5 },
    { unknown: true },
  ]
  for (const args of invalid) assert.throws(() => parsePlacesArgs(args), error => error.code === 'BAD_PLACES')
})

test('searchPlaces reads all default sources, preserves order, caps per source, and filters unsafe URLs', async () => {
  const api = fakeApi()
  const result = await searchPlaces({ limit: 1 }, api)
  assert.equal(result.op, 'places.search')
  assert.deepEqual(result.sources, ['shortcuts', 'bookmarks', 'history', 'recently_closed'])
  assert.deepEqual(result.counts, { shortcuts: 1, bookmarks: 1, history: 1, recently_closed: 1 })
  assert.deepEqual(result.places.map(place => place.url), [
    'https://example.test/board',
    'https://example.test/saved',
    'https://example.test/recent',
    'https://example.test/closed',
  ])
  assert.deepEqual(api.calls, [
    ['shortcuts'],
    ['bookmarks.tree'],
    ['history.search', { text: '', maxResults: 20, startTime: 0 }],
    ['sessions.getRecentlyClosed', { maxResults: 25 }],
  ])
  assert.equal(result.places[1].dateAdded, 1700000000000)
  assert.equal(result.places[2].visitCount, 12)
  assert.equal(result.places[2].typedCount, 3)
  assert.equal(result.places[2].lastVisitTime, 1700000001000)
  assert.equal(result.places[3].lastClosedTime, 1700000010_000)
  assert.ok(result.places.every(place => !place.url.startsWith('javascript:') && !place.url.startsWith('chrome:')))
})

test('searchPlaces applies queries locally to shortcuts/recently_closed and through bookmark/history search', async () => {
  const api = fakeApi()
  const result = await searchPlaces({ query: ' PrOjEcT ', sources: ['shortcuts', 'bookmarks', 'history', 'recently_closed'], limit: 2 }, api)
  assert.equal(result.query, 'PrOjEcT')
  assert.deepEqual(result.places.map(place => place.source), ['shortcuts', 'bookmarks', 'history', 'recently_closed', 'recently_closed'])
  assert.deepEqual(api.calls, [
    ['shortcuts'],
    ['bookmarks.search', 'PrOjEcT'],
    ['history.search', { text: 'PrOjEcT', maxResults: 20, startTime: 0 }],
    ['sessions.getRecentlyClosed', { maxResults: 25 }],
  ])
  assert.equal(result.places[0].title, 'Project board')
  assert.equal(result.places[4].url, 'https://example.test/window-tab')
  assert.equal(result.places[4].lastClosedTime, 1700000005_000)
})

test('searchPlaces includes history older than the browser default one-day window', async () => {
  const oldVisit = { title: 'Earlier project', url: 'https://example.test/earlier', lastVisitTime: Date.now() - 172_800_000 }
  const api = fakeApi({ history: { search: async request => {
    const startTime = request.startTime ?? Date.now() - 86_400_000
    return oldVisit.lastVisitTime >= startTime ? [oldVisit] : []
  } } })
  const result = await searchPlaces({ query: 'project', sources: ['history'] }, api)
  assert.deepEqual(result.places.map(place => place.url), [oldVisit.url])
})

test('searchPlaces can return an empty result without inventing a destination', async () => {
  const api = fakeApi({
    topSites: { get: async () => [{ title: 'Other', url: 'https://other.test' }] },
  })
  const result = await searchPlaces({ query: 'missing', sources: ['shortcuts'] }, api)
  assert.deepEqual(result.places, [])
  assert.deepEqual(result.counts, { shortcuts: 0 })
})

test('searchPlaces deprioritizes search-engine result URLs in history and degrades gracefully without sessions unless explicit', async () => {
  assert.equal(isSearchEngineResultUrl('https://www.google.com/search?q=weather'), true)
  assert.equal(isSearchEngineResultUrl('https://www.google.com/'), false)
  assert.equal(isSearchEngineResultUrl('https://bing.com/search?q=docs'), true)
  assert.equal(isSearchEngineResultUrl('https://duckduckgo.com/?q=docs'), true)
  assert.equal(isSearchEngineResultUrl('https://mail.google.com/mail/u/0/'), false)

  const api = fakeApi({
    history: {
      search: async () => [
        { title: 'Google Search', url: 'https://www.google.com/search?q=forecast' },
        { title: 'Bing Search', url: 'https://www.bing.com/search?q=forecast' },
        { title: 'Direct Destination', url: 'https://weather.example.test/kc' },
        { title: 'Other Direct', url: 'https://forecast.example.test/' },
      ],
    },
    sessions: undefined,
  })
  const ranked = await searchPlaces({ query: 'forecast', sources: ['history'], limit: 2 }, api)
  assert.deepEqual(ranked.places.map(p => p.url), ['https://weather.example.test/kc', 'https://forecast.example.test/'])

  // Default sources succeed when api.sessions is unavailable in mock/legacy APIs.
  const defaulted = await searchPlaces({ limit: 1 }, api)
  assert.equal(defaulted.counts.recently_closed, 0)

  // Explicit request for recently_closed fails closed when sessions API is missing.
  await assert.rejects(
    searchPlaces({ sources: ['recently_closed'] }, api),
    error => error.code === 'PLACES_UNAVAILABLE' && /recently_closed/.test(error.message),
  )
})

test('searchPlaces rejects bad input before browser access and names unavailable sources', async () => {
  const api = fakeApi()
  await assert.rejects(searchPlaces({ sources: [] }, api), error => error.code === 'BAD_PLACES')
  assert.deepEqual(api.calls, [])
  const failing = fakeApi({
    history: { search: async () => { throw new Error('permission denied') } },
  })
  await assert.rejects(
    searchPlaces({ sources: ['history'] }, failing),
    error => error.code === 'PLACES_UNAVAILABLE' && /history: permission denied/.test(error.message),
  )
})
