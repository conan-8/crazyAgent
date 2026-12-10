import test from 'node:test'
import assert from 'node:assert/strict'
import { networkSettle } from '../../sidepanel/browser.js'

// The executor registers one chrome.debugger.onEvent listener for the process,
// so every test shares one fake chrome instead of swapping it per test.
const listeners = new Set()
const commands = []
let enableFails = false
globalThis.chrome = {
  debugger: {
    onEvent: {
      addListener: listener => listeners.add(listener),
      removeListener: listener => listeners.delete(listener),
    },
    sendCommand: async (target, method, params) => {
      commands.push([target.tabId, method, params])
      if (method === 'Network.enable' && enableFails) throw new Error('Network domain unavailable')
    },
  },
  scripting: { executeScript: async () => [{ result: {} }] },
}

function fakeDebugger() {
  return {
    commands,
    emit: (tabId, method, params) => { for (const listener of [...listeners]) listener({ tabId }, method, params) },
  }
}

test('network settle does nothing when the tab is not tracked', async () => {
  fakeDebugger()
  const started = Date.now()
  await networkSettle.awaitQuiet(404)
  assert.ok(Date.now() - started < 200, 'an untracked tab must add no wait')
})

test('network settle waits for a request the action started and forgets it when it finishes', async () => {
  const fake = fakeDebugger()
  await networkSettle.enable(11)
  assert.deepEqual(fake.commands, [[11, 'Network.enable', {}]])
  networkSettle.markActionStart(11)
  fake.emit(11, 'Network.requestWillBeSent', { requestId: 'r1', type: 'XHR', request: { url: 'https://example.test/api/search?q=1' } })
  assert.equal(networkSettle.pending(11).length, 1)
  setTimeout(() => fake.emit(11, 'Network.loadingFinished', { requestId: 'r1' }), 150)

  const started = Date.now()
  await networkSettle.awaitQuiet(11)
  const waited = Date.now() - started
  assert.ok(waited >= 100, `a request that finishes must be waited for (waited ${waited}ms)`)
  assert.ok(waited < 2_000, `a finished request must not wait for the cap (waited ${waited}ms)`)
  assert.deepEqual(networkSettle.pending(11), [])
  assert.deepEqual(networkSettle.slowUrls(11), [])
  networkSettle.disable(11)
})

test('requests that started before the action are ignored', async () => {
  const fake = fakeDebugger()
  await networkSettle.enable(12)
  fake.emit(12, 'Network.requestWillBeSent', { requestId: 'old', type: 'Fetch', request: { url: 'https://example.test/old' } })
  await new Promise(resolve => setTimeout(resolve, 5))
  networkSettle.markActionStart(12)
  const started = Date.now()
  await networkSettle.awaitQuiet(12)
  assert.ok(Date.now() - started < 200, 'a pre-action request must not delay the settle')
  assert.equal(networkSettle.pending(12).length, 1, 'an unrelated in-flight request stays tracked')
  networkSettle.disable(12)
})

test('a request that never finishes is pruned into slowUrls and never blocks again', async () => {
  const fake = fakeDebugger()
  await networkSettle.enable(13)
  networkSettle.markActionStart(13)
  fake.emit(13, 'Network.requestWillBeSent', { requestId: 'stream', type: 'Fetch', request: { url: 'https://example.test/long-poll?x=1' } })

  const started = Date.now()
  await networkSettle.awaitQuiet(13)
  const waited = Date.now() - started
  assert.ok(waited >= 2_400, `an open request must wait to the bounded cap (waited ${waited}ms)`)
  assert.ok(waited < 4_000, `the cap must stay bounded (waited ${waited}ms)`)
  assert.deepEqual(networkSettle.slowUrls(13), ['https://example.test/long-poll'])
  assert.deepEqual(networkSettle.pending(13), [])

  fake.emit(13, 'Network.requestWillBeSent', { requestId: 'stream-2', type: 'Fetch', request: { url: 'https://example.test/long-poll?x=2' } })
  assert.deepEqual(networkSettle.pending(13), [], 'a known slow URL is not tracked again')
  networkSettle.disable(13)
})

test('a failed Network.enable leaves the tab untracked instead of breaking input', async () => {
  enableFails = true
  fakeDebugger()
  await networkSettle.enable(14)
  enableFails = false
  assert.deepEqual(networkSettle.pending(14), [])
  networkSettle.markActionStart(14)
  const started = Date.now()
  await networkSettle.awaitQuiet(14)
  assert.ok(Date.now() - started < 200)
})
