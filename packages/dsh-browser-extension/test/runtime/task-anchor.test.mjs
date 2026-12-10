import test from 'node:test'
import assert from 'node:assert/strict'
import { TASK_ANCHOR_EVERY, TASK_ANCHOR_MAX_CHARS, clipAnchorPrompt, createTaskAnchor } from '../../lib/task-anchor.js'

test('task anchor counts tool calls and only speaks on anchor rounds', () => {
  const anchor = createTaskAnchor()
  anchor.claim('  Rename   every tab\nand stop  ')
  assert.equal(anchor.calls, 0)
  for (let call = 1; call < TASK_ANCHOR_EVERY; call += 1) {
    assert.equal(anchor.note('browser_click'), undefined, `call ${call} must stay silent`)
  }
  const note = anchor.note('browser_click')
  assert.match(note, /^task anchor \(tool call 20 of this turn\): the user asked — Rename every tab and stop\./u)
  assert.match(note, /Keep answering that request; do not drift into unrelated work\./u)
  assert.equal(anchor.calls, 20)
  for (let call = 21; call < TASK_ANCHOR_EVERY * 2; call += 1) {
    assert.equal(anchor.note('browser_click'), undefined, `call ${call} must stay silent`)
  }
  assert.match(anchor.note('browser_click'), /tool call 40 of this turn/u)
})

test('task anchor stays silent without a claimed prompt, on control tools, and under plan mode', () => {
  const silent = createTaskAnchor()
  for (let call = 0; call < TASK_ANCHOR_EVERY * 2; call += 1) assert.equal(silent.note('browser_click'), undefined)

  const control = createTaskAnchor()
  control.claim('Do the thing')
  for (let call = 0; call < TASK_ANCHOR_EVERY - 1; call += 1) assert.equal(control.note('browser_click'), undefined)
  assert.equal(control.note('agent_request_help'), undefined)

  let planActive = true
  const marathon = createTaskAnchor({ isPlanActive: () => planActive })
  marathon.claim('Do the thing')
  for (let call = 0; call < TASK_ANCHOR_EVERY * 3; call += 1) assert.equal(marathon.note('browser_click'), undefined)
  planActive = false
  marathon.claim('Do the thing')
  for (let call = 1; call < TASK_ANCHOR_EVERY; call += 1) marathon.note('browser_click')
  assert.match(marathon.note('browser_click'), /tool call 20 of this turn/u)
})

test('a new user message restarts the count and re-anchors the new request', () => {
  const anchor = createTaskAnchor()
  anchor.claim('First request')
  for (let call = 0; call < 15; call += 1) anchor.note('browser_click')
  anchor.claim('Second request')
  assert.equal(anchor.calls, 0)
  for (let call = 1; call < TASK_ANCHOR_EVERY; call += 1) assert.equal(anchor.note('browser_click'), undefined)
  assert.match(anchor.note('browser_click'), /the user asked — Second request\./u)
})

test('anchor prompts are clipped, single-line, and free of control characters', () => {
  assert.equal(clipAnchorPrompt('a\u0000b\n\tc'), 'a b c')
  const long = clipAnchorPrompt('x'.repeat(TASK_ANCHOR_MAX_CHARS + 50))
  assert.equal(long.length, TASK_ANCHOR_MAX_CHARS)
  assert.ok(long.endsWith('…'))
  assert.equal(clipAnchorPrompt('short', 10), 'short')

  const anchor = createTaskAnchor({ every: 1, maxChars: 12 })
  anchor.claim('a very long prompt that must be clipped')
  const note = anchor.note('browser_click')
  assert.match(note, /the user asked — a very long…/u)
})
