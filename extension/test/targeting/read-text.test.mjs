import test from 'node:test'
import assert from 'node:assert/strict'
import { parseReadTextQuery, readPageText } from '../../sidepanel/browser.js'
import { normalizeReadTextQuery } from '../../../packages/dsh-browser-extension/lib/validate.js'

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
    title: 'Reading fixture', querySelectorAll: () => [], createTreeWalker: () => ({ nextNode: () => null }),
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

function composedPage(t) {
  textPage(t, '')
  const doc = document
  doc.defaultView = {
    getComputedStyle: node => ({
      display: node.tagName === 'SPAN' || node.tagName === 'SLOT' ? 'inline' : 'block',
      visibility: 'visible', opacity: '1', whiteSpace: 'normal', ...node.style,
    }),
  }
  const text = nodeValue => ({ nodeType: 3, nodeValue })
  const element = (tagName, childNodes = [], props = {}) => ({ nodeType: 1, tagName, childNodes, ownerDocument: doc, ...props })
  const shadow = childNodes => ({ nodeType: 11, childNodes })
  const body = element('BODY')
  doc.body = body
  doc.documentElement = element('HTML', [body])
  doc.createTreeWalker = () => {
    let index = 0
    return { nextNode: () => body.childNodes[index++] ?? null }
  }
  return { body, text, element, shadow }
}

test('composed reading uses assigned slots once, fallback only when empty, and excludes nonrendered text', t => {
  const { body, text, element, shadow } = composedPage(t)
  const assigned = element('SPAN', [text('slotted once')])
  body.childNodes.push(element('DIV', [assigned, text('unassigned hidden')], {
    shadowRoot: shadow([
      element('P', [text('Hello '), element('SPAN', [text('world')])]),
      element('SLOT', [text('unused fallback')], { assignedNodes: () => [assigned] }),
      element('SLOT', [text(' empty fallback')], { assignedNodes: () => [] }),
      element('DIV', [text('display hidden')], { style: { display: 'none' } }),
      element('DIV', [text('opacity hidden')], { style: { opacity: '0' } }),
      element('P', [text('first\nsecond')], { style: { whiteSpace: 'pre-line' } }),
      element('SCRIPT', [text('script hidden')]),
    ]),
  }), element('DIV', [text('mirror hidden')], { id: 'accessibility_dom_test' }))
  const result = readPageText('page', 0, 12000, [])
  assert.match(result.text, /Hello world/)
  assert.equal(result.text.split('slotted once').length - 1, 1)
  assert.match(result.text, /empty fallback/)
  assert.match(result.text, /first\nsecond/)
  assert.doesNotMatch(result.text, /hidden|unused fallback/)
  assert.equal(result.readIncomplete, undefined)
  assert.equal(result.deepText, true)
})

test('composed reads report node and text budgets instead of claiming complete empty matches', t => {
  const { body, text, element, shadow } = composedPage(t)
  const host = element('DIV', [], { shadowRoot: shadow(Array.from({ length: 20_005 }, () => text('x '))) })
  body.childNodes.push(host)
  const nodes = readPageText('page', 0, 500, [], 'absent')
  assert.equal(nodes.readIncomplete, true)
  assert.ok(nodes.readWarnings.includes('scan-limit'))
  assert.equal(nodes.matchCount, 0)
  host.shadowRoot = shadow([text('x'.repeat(1_000_001))])
  const chars = readPageText('page', 0, 500, [])
  assert.equal(chars.readIncomplete, true)
  assert.ok(chars.readWarnings.includes('text-limit'))
  assert.ok(chars.totalChars <= 1_000_000)
  assert.equal(chars.text.length, 500)
})

test('composed reads bound deeply nested elements without a recursive overflow', t => {
  const { body, text, element, shadow } = composedPage(t)
  let node = text('too deep')
  for (let i = 0; i < 100; i += 1) node = element('DIV', [node])
  body.childNodes.push(element('DIV', [], { shadowRoot: shadow([node]) }))
  const result = readPageText('page', 0, 12000, [])
  assert.equal(result.readIncomplete, true)
  assert.ok(result.readWarnings.includes('scan-limit'))
  assert.doesNotMatch(result.text, /too deep/)
})
