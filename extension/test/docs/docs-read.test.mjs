import test from 'node:test'
import assert from 'node:assert/strict'
import { docsRead, stripHtmlImageDataUris } from '../../sidepanel/browser.js'

const URL = 'https://docs.google.com/document/d/abc/edit'
const HTML = '<html><head><style>.title{font-size:28pt}</style></head><body><p class="title"><span>Heading</span></p><ul><li><span>one</span></li><li><span>two</span></li></ul><p></p></body></html>'

function fakeRead(options = {}) {
  const tab = { id: 7, url: URL }
  const calls = []
  let tabChecks = 0
  let snapshots = 0
  const io = {
    now: () => 1000,
    getWindowId: async () => 1,
    getActiveTab: async () => ({ ...tab }),
    getTab: async () => {
      tabChecks += 1
      return options.staleAfter === tabChecks ? { ...tab, url: 'https://example.com/stale' } : { ...tab }
    },
    fetchExport: async (url, format) => {
      calls.push({ url, format })
      if (format === 'md') {
        if (options.markdownError) throw Object.assign(new Error('export failed'), { code: 'DOCS_EXPORT_FAILED' })
        return { body: options.markdown ?? '' }
      }
      return { body: format === 'txt' ? (options.text ?? 'Heading\none\ntwo\n') : (options.html ?? HTML) }
    },
    snapshot: async () => { snapshots += 1 },
  }
  return { io, calls, snapshots: () => snapshots }
}

test('Docs read returns an outline from export without a screenshot', async () => {
  const fake = fakeRead()
  const result = await docsRead({}, { action: 'read', format: 'outline' }, fake.io)
  assert.equal(result.docs.action, 'read')
  assert.equal(result.docs.status, 'completed')
  assert.equal(result.docs.verifiedBy, 'export')
  assert.match(result.docs.content, /TITLE: Heading/)
  assert.match(result.docs.content, /• one/)
  assert.match(result.docs.content, /\(empty line\)/)
  // Lists are present, so the read also asks the Markdown export for checklist state.
  assert.deepEqual(fake.calls, [{ url: URL, format: 'html' }, { url: URL, format: 'md' }])
  assert.deepEqual(result.docs.notes, ['this document has lists and the Markdown export shows no checkbox items, so list items stay plain bullets'])
  assert.equal(fake.snapshots(), 0)
})

test('Docs read supports raw html and plain text exports', async () => {
  const html = fakeRead()
  const raw = await docsRead({}, { action: 'read', format: 'html' }, html.io)
  assert.equal(raw.docs.content, HTML)
  const text = fakeRead()
  const plain = await docsRead({}, { action: 'read', format: 'text' }, text.io)
  assert.equal(plain.docs.content, 'Heading\none\ntwo\n')
  assert.deepEqual(text.calls, [{ url: URL, format: 'txt' }])
})

test('Docs read bounds content and reports truncation', async () => {
  const fake = fakeRead()
  const result = await docsRead({}, { action: 'read', format: 'html', max_chars: 100 }, fake.io)
  assert.equal(result.docs.truncated, true)
  assert.equal(result.docs.chars, HTML.length)
  assert.ok(result.docs.content.startsWith(HTML.slice(0, 100)))
  assert.match(result.docs.content, /truncated \d+ characters/)
})

test('Docs read paginates distinct slices and reaches the exact tail', async () => {
  const text = `${'a'.repeat(100)}MIDDLE-MARKER${'z'.repeat(100)}`
  const fake = fakeRead({ text })
  const first = await docsRead({}, { action: 'read', format: 'text', max_chars: 100 }, fake.io)
  assert.equal(first.docs.offset, 0)
  assert.equal(first.docs.nextOffset, 100)
  assert.equal(first.docs.truncated, true)
  assert.doesNotMatch(first.docs.content, /MIDDLE-MARKER/)

  const second = await docsRead({}, { action: 'read', format: 'text', max_chars: 100, offset: first.docs.nextOffset }, fake.io)
  assert.equal(second.docs.offset, 100)
  assert.equal(second.docs.nextOffset, 200)
  assert.match(second.docs.content, /MIDDLE-MARKER/)
  assert.notEqual(second.docs.content, first.docs.content)

  const third = await docsRead({}, { action: 'read', format: 'text', max_chars: 100, offset: second.docs.nextOffset }, fake.io)
  assert.equal(third.docs.content, 'z'.repeat(13))
  assert.equal(third.docs.nextOffset, null)
  assert.equal(third.docs.truncated, false)

  const beyond = await docsRead({}, { action: 'read', format: 'text', offset: 999 }, fake.io)
  assert.equal(beyond.docs.content, '')
  assert.equal(beyond.docs.returned, 0)
  assert.equal(beyond.docs.nextOffset, null)
})

test('Docs read rejects a stale document after export', async () => {
  const fake = fakeRead({ staleAfter: 2 })
  await assert.rejects(docsRead({}, { action: 'read' }, fake.io), error => error.code === 'DOCS_STALE_TAB')
  assert.equal(fake.snapshots(), 0)
})

test('Docs read validates inputs before using the tab', async () => {
  const fake = fakeRead()
  await assert.rejects(docsRead({}, { action: 'read', format: 'pdf' }, fake.io), error => error.code === 'DOCS_BAD_DOCS_READ_FORMAT')
  await assert.rejects(docsRead({}, { action: 'read', max_chars: 99 }, fake.io), error => error.code === 'DOCS_BAD_DOCS_READ_CHARS')
  await assert.rejects(docsRead({}, { action: 'read', offset: -1 }, fake.io), error => error.code === 'DOCS_BAD_DOCS_READ_OFFSET')
  await assert.rejects(docsRead({}, { action: 'read', unexpected: true }, fake.io), error => error.code === 'DOCS_BAD_DOCS_READ_ARGUMENT')
  assert.equal(fake.calls.length, 0)
  assert.equal(fake.snapshots(), 0)
})

test('Docs read HTML summarizes embedded base64 image data URIs so tail content stays untruncated', async () => {
  const bigJpeg = 'A'.repeat(110_000)
  const smallEq = 'B'.repeat(850)
  const docHtml = `<html><body><p>Before</p><p><img src="data:image/png;base64,${smallEq}"></p><p><img alt="Fjord" style="width:288px;height:180px" src="data:image/jpeg;base64,${bigJpeg}"></p><p>Tail comments and footer</p></body></html>`
  const fake = fakeRead({ html: docHtml })
  const result = await docsRead({}, { action: 'read', format: 'html', max_chars: 100_000 }, fake.io)
  assert.equal(result.docs.truncated, false)
  assert.equal(result.docs.nextOffset, null)
  assert.equal(result.docs.omittedImageDataCount, 2)
  assert.equal(result.docs.omittedImageDataChars, 110_850)
  assert.match(result.docs.content, /alt="Fjord"/)
  assert.match(result.docs.content, /data:image\/jpeg;base64,\[omitted 110000 chars\]/)
  assert.match(result.docs.content, /data:image\/png;base64,\[omitted 850 chars\]/)
  assert.match(result.docs.content, /Tail comments and footer/)
  assert.ok(result.docs.chars < 500)
})

test('stripHtmlImageDataUris leaves non-attribute text and short data URIs untouched', () => {
  const prose = '<p>Literal text data:image/png;base64,' + 'A'.repeat(100) + ' in prose</p>'
  const res = stripHtmlImageDataUris(prose)
  assert.equal(res.omittedCount, 0)
  assert.equal(res.html, prose)
  const mismatched = '<img src="data:image/png;base64,' + 'A'.repeat(100) + '\'>'
  assert.equal(stripHtmlImageDataUris(mismatched).omittedCount, 0)
})

test('stripHtmlImageDataUris handles multi-megabyte embedded base64 images without stack overflow', () => {
  const hugePayload = 'ABCD'.repeat(1_750_000) // 7,000,000 chars (blew V8 regex stack previously)
  const html = `<html><body><img alt="Large" src="data:image/png;base64,${hugePayload}"><p>After image</p></body></html>`
  const res = stripHtmlImageDataUris(html)
  assert.equal(res.omittedCount, 1)
  assert.equal(res.omittedChars, 7_000_000)
  assert.equal(res.html, '<html><body><img alt="Large" src="data:image/png;base64,[omitted 7000000 chars]"><p>After image</p></body></html>')
})

test('Docs read marks checklist items only when the Markdown export proves them', async () => {
  const fake = fakeRead({ markdown: '# Heading\n\n- [x] one\n- [ ] two\n' })
  const result = await docsRead({}, { action: 'read', format: 'outline' }, fake.io)
  assert.match(result.docs.content, /☑ one/u)
  assert.match(result.docs.content, /☐ two/u)
  assert.deepEqual(result.docs.notes, ['checklist state read from the Markdown export: 2 of 2 checkbox item(s) matched this document\'s list items and are marked ☑/☐ below'])
})

test('Docs read warns instead of guessing checklist state when the Markdown export fails', async () => {
  const fake = fakeRead({ markdownError: true })
  const result = await docsRead({}, { action: 'read', format: 'outline' }, fake.io)
  assert.match(result.docs.content, /• one/u)
  assert.doesNotMatch(result.docs.content, /[☑☐]/u)
  assert.match(result.docs.notes[0], /Markdown export could not be read \(DOCS_EXPORT_FAILED\)/u)
  assert.match(result.docs.notes[0], /do not treat bullets as checklists/u)
})

test('Docs read without lists issues no Markdown export and adds no notes', async () => {
  const fake = fakeRead({ html: '<html><body><p>only a paragraph</p></body></html>' })
  const result = await docsRead({}, { action: 'read', format: 'outline' }, fake.io)
  assert.deepEqual(fake.calls, [{ url: URL, format: 'html' }])
  assert.equal(result.docs.notes, undefined)
})

test('Docs read reports stated images, page geometry, table widths, and anchors', async () => {
  const html = [
    '<html><head><style>@page{size:8.5in 11in}body{max-width:468pt;padding:72pt}</style></head><body>',
    '<h1 id="h.abc"><span>Heading</span></h1>',
    '<p><img src="https://example.test/a.png" width="320" height="200" alt="Diagram"></p>',
    '<table style="width:300pt"><tr><td>cell</td></tr></table>',
    '<a id="id.xyz"></a>',
    '</body></html>',
  ].join('')
  const fake = fakeRead({ html })
  const result = await docsRead({}, { action: 'read', format: 'outline' }, fake.io)
  const notes = result.docs.notes.join('\n')
  assert.match(notes, /images: 1: 320×200px alt "Diagram"/u)
  assert.match(notes, /page geometry stated by the export: page size 8\.5in 11in, body max-width 468pt, body padding 72pt/u)
  assert.match(notes, /table widths stated by the export: table 1 300pt/u)
  assert.match(notes, /bookmark\/heading anchors: .*h\.abc/u)
  assert.match(notes, /id\.xyz/u)
})
