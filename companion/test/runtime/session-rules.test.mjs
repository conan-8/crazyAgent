import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SESSION_RULES_BLOCK_MAX_CHARS,
  SESSION_RULES_MAX,
  SESSION_RULE_MAX_CHARS,
  SessionRules,
  formatSessionRulesBlock,
  parsePinCommand,
  sanitizeSessionRule,
} from '../../session-rules.mjs'

test('sanitizeSessionRule strips control characters, reserved prompt XML tags, collapses whitespace, and bounds length', () => {
  assert.equal(sanitizeSessionRule('  do   not\nsubmit\t<session_rules>please</system>  '), 'do not submit please')
  assert.equal(sanitizeSessionRule('   '), '')
  assert.equal(sanitizeSessionRule(null), '')

  const longRule = 'a'.repeat(SESSION_RULE_MAX_CHARS + 50)
  assert.equal(sanitizeSessionRule(longRule).length, SESSION_RULE_MAX_CHARS)
})

test('SessionRules enforces dedup, max count, remove by id or 1-based index, clear, and reset', () => {
  const store = new SessionRules()
  assert.deepEqual(store.snapshot(), [])

  const empty = store.add('   ')
  assert.equal(empty.ok, false)
  assert.equal(empty.code, 'EMPTY_RULE')

  const first = store.add('do not click submit')
  assert.equal(first.ok, true)
  assert.equal(first.added, true)
  assert.equal(first.rule.id, 'rule-1')
  assert.equal(store.snapshot().length, 1)

  const dup = store.add('  DO NOT CLICK SUBMIT ')
  assert.equal(dup.ok, true)
  assert.equal(dup.added, false)
  assert.equal(dup.duplicate, true)
  assert.equal(store.snapshot().length, 1)

  for (let i = 2; i <= SESSION_RULES_MAX; i += 1) {
    assert.equal(store.add(`rule ${i}`).ok, true)
  }
  const overLimit = store.add('one too many')
  assert.equal(overLimit.ok, false)
  assert.equal(overLimit.code, 'SESSION_RULES_LIMIT')
  assert.equal(store.snapshot().length, SESSION_RULES_MAX)

  // Remove by 1-based index and by id.
  const rmIdx = store.remove(2)
  assert.equal(rmIdx.ok, true)
  assert.equal(rmIdx.removed.text, 'rule 2')
  const rmId = store.remove('rule-1')
  assert.equal(rmId.ok, true)
  assert.equal(rmId.removed.text, 'do not click submit')
  assert.equal(store.remove('missing').ok, false)
  assert.equal(store.remove(99).ok, false)

  const cleared = store.clear()
  assert.equal(cleared.ok, true)
  assert.equal(cleared.cleared, SESSION_RULES_MAX - 2)
  assert.deepEqual(store.snapshot(), [])

  assert.equal(store.reset().changed, false)
  store.add('only prompt kimi')
  assert.deepEqual(store.reset(), { changed: true, rules: [] })
  assert.deepEqual(store.snapshot(), [])
})

test('parsePinCommand parses /pin, /pin <rule>, /unpin, /unpin all, and /unpin <index>', () => {
  assert.deepEqual(parsePinCommand('/pin'), { action: 'list' })
  assert.deepEqual(parsePinCommand('/PIN   '), { action: 'list' })
  assert.deepEqual(parsePinCommand('/pin do not submit'), { action: 'add', text: 'do not submit' })
  assert.deepEqual(parsePinCommand('/pin   only kimi  '), { action: 'add', text: 'only kimi' })
  assert.deepEqual(parsePinCommand('/unpin'), { action: 'clear' })
  assert.deepEqual(parsePinCommand('/unpin all'), { action: 'clear' })
  assert.deepEqual(parsePinCommand('/unpin 2'), { action: 'remove', index: 2 })

  for (const text of ['', 'pin do not submit', '/pinned foo', '/unpin abc', '/unpin 0', 'please /pin foo']) {
    assert.equal(parsePinCommand(text), null, JSON.stringify(text))
  }
})

test('formatSessionRulesBlock produces bounded XML block and ignores empty input', () => {
  assert.equal(formatSessionRulesBlock([]), '')
  assert.equal(formatSessionRulesBlock(null), '')
  assert.equal(formatSessionRulesBlock([{ text: '   ' }]), '')

  const block = formatSessionRulesBlock([
    { id: 'rule-1', text: 'do not click submit' },
    { id: 'rule-2', text: 'only prompt kimi' },
  ])
  assert.match(block, /^<session_rules>\n/)
  assert.match(block, /\n1\. do not click submit\n2\. only prompt kimi\n<\/session_rules>$/)

  const manyRules = Array.from({ length: 20 }, (_, idx) => ({ text: `${idx + 1}: ${'x'.repeat(200)}` }))
  const bounded = formatSessionRulesBlock(manyRules)
  assert.ok(bounded.length <= SESSION_RULES_BLOCK_MAX_CHARS)
  assert.ok(bounded.endsWith('</session_rules>'))
})
