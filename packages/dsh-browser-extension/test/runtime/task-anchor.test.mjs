import test from 'node:test'
import assert from 'node:assert/strict'
import { TASK_ANCHOR_EVERY, TASK_ANCHOR_MAX_CHARS, clipAnchorPrompt, createTaskAnchor, stripInjectedBlocks } from '../../lib/task-anchor.js'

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

test('injected view, time, mode, and diary blocks never become the anchor text', () => {
  const claimed = [
    '<current_view> tab 7 "Google Docs" https://docs.google.com/document/d/abc/edit labels (click by number): 19 [1] button "Main menu"</current_view>',
    '<current_time> local Thu Dec 10 2026 14:37:11 GMT-0500 </current_time>',
    '<docs_mode>\n- Exact Google Docs deletion is a direct tool task\n</docs_mode>',
    '<user_diary_site host="docs.google.com">\n- Use the Docs table tool for tables\n</user_diary_site>',
    '<current_view unavailable="no snapshot was captured"/>',
    'Rename every tab and stop',
  ].join('\n')
  assert.equal(stripInjectedBlocks(claimed).replace(/\s+/gu, ' ').trim(), 'Rename every tab and stop')

  const anchor = createTaskAnchor({ every: 1 })
  anchor.claim(claimed)
  assert.match(anchor.note('browser_click'), /the user asked — Rename every tab and stop\./u)

  const withDiary = [
    '(No screenshot is attached for this turn. Use browser_screenshot if you need to see the page.)',
    '<user_diary>\nUser-saved preferences, personal facts, and standing instructions from the user\'s Diary.\n</user_diary>',
    '<session_rules>\n- Never submit forms\n</session_rules>',
    'Rename every tab and stop',
  ].join('\n')
  const diaryAnchor = createTaskAnchor({ every: 1 })
  diaryAnchor.claim(withDiary)
  assert.match(diaryAnchor.note('browser_click'), /the user asked — Rename every tab and stop\./u)
  assert.doesNotMatch(diaryAnchor.note('browser_click'), /Diary|No screenshot|session_rules/u)

  const onlyInjection = createTaskAnchor({ every: 1 })
  onlyInjection.claim('<current_view> nothing else </current_view>')
  assert.equal(onlyInjection.note('browser_click'), undefined, 'a message with no user words anchors nothing')
})
