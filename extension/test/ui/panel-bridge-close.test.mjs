import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyBridgeClose } from '../../sidepanel/protocol.js'

test('a panel replaced by another panel stops instead of fighting for the slot', () => {
  const closed = classifyBridgeClose({ code: 4000, reason: 'replaced by another side panel' })
  assert.equal(closed.kind, 'replaced')
  assert.equal(closed.reconnect, false)
  assert.match(closed.message, /Another crazyAgent panel took over the bridge/)
  assert.match(closed.message, /Close the other panel/)
})

test('a panel replaced by the background executor reconnects', () => {
  const closed = classifyBridgeClose({ code: 4000, reason: 'replaced by the background executor' })
  assert.equal(closed.kind, 'executor')
  assert.equal(closed.reconnect, true)
  assert.match(closed.message, /background executor/)
})

test('a rejected token is an auth failure, not an offline companion', () => {
  const closed = classifyBridgeClose({ code: 4001, reason: 'invalid pairing token or role' })
  assert.equal(closed.kind, 'auth')
  assert.equal(closed.reconnect, false)
  assert.equal(closed.actionLabel, 'Open settings')
  assert.doesNotMatch(closed.message, /npm run dev.*reconnect/)
})

test('an unreachable companion keeps the npm run dev hint and reconnects', () => {
  const closed = classifyBridgeClose({ code: 1006, reason: '' })
  assert.equal(closed.kind, 'offline')
  assert.equal(closed.reconnect, true)
  assert.match(closed.message, /npm run dev/)
})

test('a close event without a code is treated as an offline companion', () => {
  const closed = classifyBridgeClose({})
  assert.equal(closed.kind, 'offline')
  assert.equal(closed.reconnect, true)
})
