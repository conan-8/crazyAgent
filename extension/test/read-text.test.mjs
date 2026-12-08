import test from 'node:test'
import assert from 'node:assert/strict'
import { parseReadTextQuery, readPageText } from '../sidepanel/browser.js'
import { normalizeReadTextQuery } from '../../packages/dsh-browser-extension/lib/validate.js'

function textPage(t, text) {
  const previous = { document: globalThis.document, window: globalThis.window, location: globalThis.location }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  })
  const root = { scrollHeight: 2000, clientHeight: 600, scrollWidth: 800, clientWidth: 800, scrollTop: 0, scrollLeft: 0 }
  globalThis.window = { innerWidth: 800, innerHeight: 600, devicePixelRatio: 1 }
  globalThis.location = { href: 'https://fixture.test/read' }
  globalThis.document = {
    body: { innerText: text }, documentElement: root, scrollingElement: root,
    title: 'Reading fixture', querySelectorAll: () => [],
  }
}

test('read query validation has provider/executor parity without changing no-query defaults', () => {
  for (const parse of [parseReadTextQuery, normalizeReadTextQuery]) {
    assert.deepEqual(parse({}), {})
    assert.deepEqual(parse({ query: '  One\n Two  ' }), { query: 'One Two', any: false })
    assert.deepEqual(parse({ query: '[.*]', any: true }), { query: '[.*]', any: true })
    for (const args of [{ query: '' }, { query: ' ' }, { query: null }, { query: 2 }, { query: 'x'.repeat(201) }, { any: false }, { query: 'x', any: 1 }]) {
      assert.throws(() => parse(args), /query|any/)
    }
  }
})

test('read queries match literal words within one line and merge overlapping context', t => {
  const source = 'head\nNorth alpha USD[42]\nNorth beta\nmiddle\nSouth alpha USD[42]\ntail'
  textPage(t, source)
  const all = readPageText('page', 0, 12000, [], 'north USD[42]')
  assert.equal(all.text, 'head\nNorth alpha USD[42]\nNorth beta')
  assert.equal(all.matchCount, 1)
  const any = readPageText('page', 0, 12000, [], 'north USD[42]', true)
  assert.equal(any.text, source)
  assert.equal(any.matchCount, 3)
  assert.equal(readPageText('page', 0, 12000, [], '.*').matchCount, 0, 'query is never a regex')
  assert.equal(readPageText('page', 0, 12000, [], 'head tail').matchCount, 0, 'terms on different lines do not satisfy all')
})

test('read query pagination addresses filtered text and preserves the no-query payload', t => {
  const source = Array.from({ length: 80 }, (_, i) => `Ledger item ${i} = fixed fixture amount`).join('\n')
  textPage(t, source)
  const whole = readPageText('page', 0, 30000, [], 'ledger')
  const first = readPageText('page', 0, 500, [], 'ledger')
  const second = readPageText('page', first.nextOffset, 500, [], 'ledger')
  assert.equal(first.totalChars, source.length)
  assert.equal(first.nextOffset, 500)
  assert.equal(first.text + second.text, whole.text.slice(0, 1000))
  const miss = readPageText('page', 0, 500, [], 'absent')
  assert.equal(miss.text, '')
  assert.equal(miss.totalChars, 0)
  assert.equal(miss.nextOffset, null)
  const plain = readPageText('page', 0, 500, [], null)
  assert.equal(plain.text, source.slice(0, 500))
  assert.equal(plain.query, undefined)
  assert.equal(plain.matchCount, undefined)
})

test('read queries cannot turn canvas chrome into document content or a no-match claim', t => {
  textPage(t, 'Toolbar Loading '.repeat(40))
  const result = readPageText('page', 0, 12000, [{ name: 'Canvas', pattern: 'fixture\\.test' }], 'Loading')
  assert.equal(result.textUnreliable, true)
  assert.equal(result.text, '')
  assert.equal(result.query, undefined)
  assert.equal(result.matchCount, undefined)
  assert.match(result.note, /not a reliable copy/)
})
