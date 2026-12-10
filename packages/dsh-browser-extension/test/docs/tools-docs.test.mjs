import test from 'node:test'
import assert from 'node:assert/strict'
import Ajv from 'ajv'
import { apply as applyProvider } from '../../lib/index.js'
import { buildDocsTableCreateHtml } from '../../lib/validate.js'
import { CORE_GUIDANCE, DOCS_MODE_GUIDANCE } from '../../lib/guidance.js'
import { browserEvidenceOutcome } from '../../lib/repeat-guards.js'
import { apply, DOCS_SET_FONT, makeContext, NAVIGATE, READ_TEXT, startFakeBridge, TYPE, waitFor } from '../provider-harness.mjs'

test('browser_docs_format preserves the narrow legacy set_font route and statuses', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'docs' || args.action !== 'set_font') return undefined
      if (args.font === 'Already Sans') {
        return { ...DOCS_SET_FONT, docs: { ...DOCS_SET_FONT.docs, status: 'already_applied', fontAdded: false } }
      }
      if (args.font === 'Missing Sans') {
        return { ...DOCS_SET_FONT, docs: { ...DOCS_SET_FONT.docs, status: 'font_missing', fontAdded: false } }
      }
      if (args.font === 'Remove Sans') {
        return { ...DOCS_SET_FONT, docs: { ...DOCS_SET_FONT.docs, status: 'removed_text', fontAdded: false, removedText: args.text } }
      }
      if (args.font === 'Remove Bool') {
        return { ...DOCS_SET_FONT, docs: { ...DOCS_SET_FONT.docs, status: 'removed_text', fontAdded: false, removedText: true } }
      }
      return DOCS_SET_FONT
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_docs_format')
  assert.deepEqual(tool.parameters.required, ['edits'])
  assert.equal(tool.parameters.additionalProperties, false)
  assert.equal(tool.parameters.properties.edits.maxItems, 50)
  const editSchema = tool.parameters.properties.edits.items
  assert.equal(editSchema.properties.text.maxLength, 1000)
  assert.equal(editSchema.properties.font.maxLength, 100)
  assert.equal(editSchema.properties.remove_if_missing.type, 'boolean')
  const exec = { callId: 'c-docs', signal: new AbortController().signal }

  const applied = await tool.execute({ edits: [{ text: 'Exact heading', font: 'Syne', remove_if_missing: true }] }, exec)
  assert.deepEqual(commands.at(-1), {
    op: 'docs',
    args: { action: 'set_font', text: 'Exact heading', font: 'Syne', remove_if_missing: true },
  })
  assert.match(applied.content[0].text, /docs.status=applied docs.matchCount=1 docs.fontAdded=true docs.verifiedBy=toolbar/)
  assert.match(applied.content[0].text, /font applied to the unique matched text; toolbar verification passed/)
  assert.equal(applied.content.filter(block => block.type === 'image').length, 1)

  const already = await tool.execute({ edits: [{ text: 'Exact heading', font: 'Already Sans', remove_if_missing: false }] }, exec)
  assert.deepEqual(commands.at(-1), { op: 'docs', args: { action: 'set_font', text: 'Exact heading', font: 'Already Sans', remove_if_missing: false } })
  assert.match(already.content[0].text, /docs.status=already_applied docs.matchCount=1 docs.fontAdded=false docs.verifiedBy=toolbar/)
  assert.match(already.content[0].text, /font was already applied .* toolbar verification passed/)

  const missing = await tool.execute({ edits: [{ text: 'Exact heading', font: 'Missing Sans', remove_if_missing: false }] }, exec)
  assert.match(missing.content[0].text, /docs.status=font_missing/)
  assert.match(missing.content[0].text, /requested font is missing; the matched text was left unchanged/)
  assert.doesNotMatch(missing.content[0].text, /result: font applied/)

  const removed = await tool.execute({ edits: [{ text: 'Exact heading', font: 'Remove Sans', remove_if_missing: true }] }, exec)
  assert.match(removed.content[0].text, /docs.status=removed_text/)
  assert.match(removed.content[0].text, /removed the matched text only, not the paragraph break/)
  assert.match(removed.content[0].text, /docs.removedText="Exact heading"/)

  const removedBoolean = await tool.execute({ edits: [{ text: 'Exact heading', font: 'Remove Bool', remove_if_missing: true }] }, exec)
  assert.match(removedBoolean.content[0].text, /docs.removedText=true/)
})

test('browser_docs_rename forwards a guarded rename and validates the title', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => op === 'docs' && args.action === 'rename' ? {
      op: 'docs',
      view: 'none',
      screenshotSkipped: true,
      capture: { status: 'skipped', reason: 'DOCS_RENAME_VERIFIED' },
      tab: DOCS_SET_FONT.tab,
      docs: { action: 'rename', status: 'renamed', verifiedBy: 'document-title', title: args.title },
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_rename')
  assert.deepEqual(tool.parameters.required, ['title'])
  assert.equal(tool.parameters.additionalProperties, false)
  const exec = { callId: 'c-docs-rename', signal: new AbortController().signal }
  const result = await tool.execute({ title: ' Release notes ' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'docs', args: { action: 'rename', title: 'Release notes' } })
  assert.match(result.content[0].text, /docs.status=renamed docs.title="Release notes" docs.verifiedBy=document-title/)
  assert.match(result.content[0].text, /title-field focus was verified before Enter/)
  assert.match(result.content[0].text, /view: skipped — no screenshot returned; completed result verified by the document title\./)
  assert.equal(result.content.filter(b => b.type === 'image').length, 0)
  await assert.rejects(() => tool.execute({ title: '   ' }, exec), /title must be a non-empty string/)
  await assert.rejects(() => tool.execute({ title: 'x'.repeat(201) }, exec), /at most 200 characters/)
  assert.equal(commands.length, 1)
})

test('browser_docs_replace routes one edit to replace_text and formats both outcomes', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'docs' || args.action !== 'replace_text') return undefined
      return {
        ...DOCS_SET_FONT,
        docs: {
          action: 'replace_text',
          status: args.replacement ? 'replaced_text' : 'removed_text',
          matchCount: args.replacement ? 1 : 0,
          verifiedBy: 'find-counter',
          ...args.replacement ? {} : { removedText: args.text },
        },
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_replace')
  assert.deepEqual(tool.parameters.required, ['edits'])
  assert.equal(tool.parameters.additionalProperties, false)
  assert.equal(tool.parameters.properties.edits.minItems, 1)
  assert.equal(tool.parameters.properties.edits.maxItems, 200)
  assert.deepEqual(tool.parameters.properties.edits.items.required, ['text', 'replacement'])
  const exec = { callId: 'c-docs-replace', signal: new AbortController().signal }

  const removed = await tool.execute({ edits: [{ text: 'yea', replacement: '' }] }, exec)
  assert.deepEqual(commands.at(-1), { op: 'docs', args: { action: 'replace_text', text: 'yea', replacement: '' } })
  assert.match(removed.content[0].text, /docs.status=removed_text docs.matchCount=0 docs.verifiedBy=find-counter/)
  assert.match(removed.content[0].text, /removed the matched text only, not the paragraph break/)
  assert.doesNotMatch(removed.content[0].text, /fontAdded/)
  assert.equal(removed.content.filter(block => block.type === 'image').length, 1)

  const replaced = await tool.execute({ edits: [{ text: 'Old title', replacement: 'New title' }] }, exec)
  assert.deepEqual(commands.at(-1), { op: 'docs', args: { action: 'replace_text', text: 'Old title', replacement: 'New title' } })
  assert.match(replaced.content[0].text, /docs.status=replaced_text docs.matchCount=1 docs.verifiedBy=find-counter/)
  assert.match(replaced.content[0].text, /replaced the unique matched text; find-counter verification passed/)
})

test('browser_docs_replace routes multiple edits to replace_many with complete and partial results', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'docs' || args.action !== 'replace_many') return undefined
      const failedIndex = args.edits.findIndex(edit => edit.text === 'missing')
      const appliedCount = failedIndex < 0 ? args.edits.length : failedIndex
      return {
        ...DOCS_SET_FONT,
        docs: {
          action: 'replace_many',
          status: failedIndex < 0 ? 'completed' : appliedCount > 0 ? 'partial' : 'failed',
          editCount: args.edits.length,
          appliedCount,
          remainingCount: failedIndex < 0 ? 0 : args.edits.length - failedIndex - 1,
          verifiedBy: 'find-counter',
          ...failedIndex < 0 ? {} : {
            failure: {
              index: failedIndex,
              text: 'missing',
              code: 'DOCS_MATCH_NOT_UNIQUE',
              stage: 'replace-match',
              message: 'Expected normalized 1 of 1, found 0 of 0',
            },
          },
        },
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_replace')
  const exec = { callId: 'c-docs-replace-many', signal: new AbortController().signal }

  const edits = [{ text: 'alpha', replacement: 'A' }, { text: 'beta ', replacement: '' }]
  const completed = await tool.execute({ edits }, exec)
  assert.deepEqual(commands.at(-1), { op: 'docs', args: { action: 'replace_many', edits } })
  assert.match(completed.content[0].text, /docs.status=completed docs.appliedCount=2\/2 docs.remainingCount=0/)
  assert.match(completed.content[0].text, /applied every requested edit in order/)
  assert.equal(completed.content.filter(block => block.type === 'image').length, 1)

  const partial = await tool.execute({
    edits: [{ text: 'alpha', replacement: 'A' }, { text: 'missing', replacement: '' }, { text: 'omega', replacement: 'O' }],
  }, exec)
  assert.equal(commands.length, 2)
  assert.match(partial.content[0].text, /docs.status=partial docs.appliedCount=1\/3 docs.remainingCount=1/)
  assert.match(partial.content[0].text, /batch incomplete; do not claim failed or unattempted edits completed/)
  assert.match(partial.content[0].text, /docs.failure=.*"index":1.*"text":"missing"/)
})

test('browser_docs_format validates its schema, forwards desired states, and formats complete and partial results', async t => {
  const { server, url, commands } = await startFakeBridge({
    delays: { docs: 150 },
    respond: (op, args) => {
      if (op !== 'docs' || args.action !== 'format') return undefined
      const attributes = ['paragraph_style', 'font_size', 'bold', 'italic', 'underline', 'font']
        .filter(attribute => args[attribute] !== undefined)
      const missing = args.font === 'Missing Sans'
      const results = attributes.map(attribute => ({
        attribute,
        value: args[attribute],
        status: missing && attribute === 'font' ? 'font_missing' : 'applied',
        verifiedBy: 'toolbar',
      }))
      const appliedCount = results.filter(result => result.status === 'applied').length
      return {
        ...DOCS_SET_FONT,
        docs: {
          action: 'format',
          status: missing ? 'partial' : 'completed',
          matchCount: 1,
          attributeCount: attributes.length,
          appliedCount,
          alreadyAppliedCount: 0,
          fontAdded: false,
          verifiedBy: 'toolbar',
          results,
          ...missing ? { failure: { attribute: 'font', code: 'DOCS_FONT_MISSING', message: 'Font is unavailable' } } : {},
        },
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 100 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_format')
  assert.deepEqual(tool.parameters.required, ['edits'])
  assert.equal(tool.parameters.additionalProperties, false)
  const editSchema = tool.parameters.properties.edits.items
  assert.equal(editSchema.properties.font_size.maximum, 400)
  assert.ok(editSchema.properties.paragraph_style.enum.includes('Title'))
  const exec = { callId: 'c-docs-format', signal: new AbortController().signal }

  const completed = await tool.execute({
    edits: [{ text: 'Exact heading', paragraph_style: 'Title', font_size: 28, bold: true, italic: false, font: ' Syne ' }],
  }, exec)
  assert.deepEqual(commands.at(-1), {
    op: 'docs',
    args: { action: 'format', text: 'Exact heading', paragraph_style: 'Title', font_size: 28, bold: true, italic: false, font: 'Syne' },
  })
  assert.match(completed.content[0].text, /docs.status=completed docs.appliedCount=5\/5 docs.alreadyAppliedCount=0/)
  assert.match(completed.content[0].text, /every requested formatting state was verified/)
  assert.match(completed.content[0].text, /docs.results=.*"attribute":"bold"/)
  assert.equal(completed.content.filter(block => block.type === 'image').length, 1)

  const partial = await tool.execute({ edits: [{ text: 'Exact heading', bold: true, font: 'Missing Sans' }] }, exec)
  assert.equal(commands.length, 2)
  assert.match(partial.content[0].text, /docs.status=partial docs.appliedCount=1\/2/)
  assert.match(partial.content[0].text, /formatting incomplete; inspect the per-attribute results/)
  assert.match(partial.content[0].text, /docs.failure=.*"attribute":"font"/)
  assert.doesNotMatch(partial.content[0].text, /batch incomplete/)
})

test('browser_docs_select_text forwards explicit ordinals and returns text-only selection evidence', async t => {
  const { server, url, commands } = await startFakeBridge({
    delays: { docs: 150 },
    respond: (op, args) => op === 'docs' && args.action === 'select_text' ? {
      ...DOCS_SET_FONT,
      docs: {
        action: 'select_text',
        status: 'selected',
        matchCount: args.occurrence === undefined ? 1 : 3,
        occurrence: args.occurrence ?? 1,
        current: args.occurrence ?? 1,
        scope: args.scope ?? 'text',
        text: args.text,
        verifiedBy: 'find-counter',
        findFocused: true,
      },
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 100 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_select_text')
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual(tool.parameters.required, ['text'])
  assert.equal(tool.parameters.properties.text.maxLength, 1000)
  assert.deepEqual(tool.parameters.properties.occurrence.anyOf, [
    { type: 'string', enum: ['first', 'last'] },
    { type: 'integer', minimum: 1 },
  ])
  assert.deepEqual(tool.parameters.properties.scope.enum, ['text', 'paragraph'])
  const exec = { callId: 'c-docs-select-text', signal: new AbortController().signal }

  const ordinal = await tool.execute({ text: 'Repeated phrase', occurrence: 2, scope: 'paragraph' }, exec)
  assert.deepEqual(commands.at(-1), {
    op: 'docs',
    args: { action: 'select_text', text: 'Repeated phrase', occurrence: 2, scope: 'paragraph' },
  })
  assert.equal(ordinal.content.length, 1)
  assert.equal(ordinal.content[0].type, 'text')
  assert.match(ordinal.content[0].text, /docs.status=selected docs.matchCount=3 docs.occurrence=2 docs.current=2 docs.scope="paragraph" docs.verifiedBy=find-counter/)
  assert.match(ordinal.content[0].text, /docs.selectedText="Repeated phrase"/)
  assert.match(ordinal.content[0].text, /docs.findFocused=true/)
  assert.match(ordinal.content[0].text, /text-only result, no screenshot returned/)
  assert.doesNotMatch(ordinal.content[0].text, /image unavailable|viewport|image 1x1/)

  const unique = await tool.execute({ text: 'Unique phrase' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'docs', args: { action: 'select_text', text: 'Unique phrase' } })
  assert.equal(unique.content.filter(block => block.type === 'image').length, 0)
  assert.match(unique.content[0].text, /docs.matchCount=1/)

  const rejected = [
    [{ text: 'x', occurrence: 'all' }, /occurrence must be "first", "last", or a positive integer/],
    [{ text: 'x', occurrence: 0 }, /occurrence must be "first", "last", or a positive integer/],
    [{ text: 'x', occurrence: '2' }, /occurrence must be "first", "last", or a positive integer/],
    [{ text: 'x', scope: 'document' }, /scope must be "text" or "paragraph"/],
  ]
  for (const [args, pattern] of rejected) await assert.rejects(() => tool.execute(args, exec), pattern)
  assert.equal(commands.length, 2, 'invalid selection requests never reach the bridge')
})

test('browser_docs_format routes ordinal, color, highlight, and multiple edits to format_many', async t => {
  const { server, url, commands } = await startFakeBridge({
    delays: { docs: 150 },
    respond: (op, args) => {
      if (op !== 'docs' || args.action !== 'format_many') return undefined
      const failedIndex = args.edits.findIndex(edit => edit.text === 'missing')
      const already = args.edits.every(edit => edit.text === 'already')
      const status = already ? 'already_applied' : failedIndex === 0 ? 'failed' : failedIndex > 0 ? 'partial' : 'completed'
      const attemptedCount = failedIndex < 0 ? args.edits.length : failedIndex + 1
      const verifiedCount = failedIndex < 0 ? args.edits.length : failedIndex
      const results = args.edits.map((edit, index) => ({
        index,
        text: edit.text,
        status: index < verifiedCount ? 'verified' : index === failedIndex ? 'failed' : 'unverified',
      }))
      return {
        ...DOCS_SET_FONT,
        docs: {
          action: 'format_many',
          status,
          editCount: args.edits.length,
          appliedCount: verifiedCount,
          attemptedCount,
          verifiedCount,
          remainingCount: args.edits.length - attemptedCount,
          verifiedBy: 'export',
          results,
          ...failedIndex < 0 ? {} : {
            failure: { index: failedIndex, text: 'missing', code: 'DOCS_FORMAT_MATCH_NOT_FOUND', message: 'No exact match' },
          },
        },
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 100 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_format')
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual(tool.parameters.required, ['edits'])
  assert.equal(tool.parameters.properties.edits.minItems, 1)
  assert.equal(tool.parameters.properties.edits.maxItems, 50)
  const editSchema = tool.parameters.properties.edits.items
  assert.equal(editSchema.additionalProperties, false)
  assert.deepEqual(editSchema.required, ['text'])
  assert.deepEqual(editSchema.anyOf, [
    { required: ['paragraph_style'] }, { required: ['font_size'] }, { required: ['bold'] }, { required: ['italic'] },
    { required: ['underline'] }, { required: ['font'] }, { required: ['color'] }, { required: ['highlight'] },
    { required: ['strikethrough'] }, { required: ['superscript'] }, { required: ['subscript'] }, { required: ['align'] }, { required: ['link'] },
  ])
  assert.equal(editSchema.properties.text.maxLength, 1000)
  assert.equal(editSchema.properties.font.maxLength, 100)
  assert.equal(editSchema.properties.font_size.minimum, 1)
  assert.equal(editSchema.properties.font_size.maximum, 400)
  assert.equal(editSchema.properties.color.pattern, '^#[0-9a-fA-F]{6}$')
  assert.deepEqual(editSchema.properties.occurrence.anyOf, [
    { type: 'string', enum: ['first', 'last'] },
    { type: 'integer', minimum: 1 },
  ])
  const exec = { callId: 'c-docs-format-many', signal: new AbortController().signal }

  const edits = [
    { text: 'First range', occurrence: 'first', paragraph_style: 'Heading 2', font: ' Syne ', color: '#A1B2C3' },
    { text: 'Second range', occurrence: 3, font_size: 14, bold: false, italic: true, underline: false, highlight: '#FFFF00' },
    { text: 'Third range', highlight: 'none' },
  ]
  const completed = await tool.execute({ edits }, exec)
  assert.deepEqual(commands.at(-1), {
    op: 'docs',
    args: {
      action: 'format_many',
      edits: [
        { text: 'First range', occurrence: 'first', paragraph_style: 'Heading 2', font: 'Syne', color: '#a1b2c3' },
        { text: 'Second range', occurrence: 3, font_size: 14, bold: false, italic: true, underline: false, highlight: '#ffff00' },
        { text: 'Third range', highlight: 'none' },
      ],
    },
  })
  assert.match(completed.content[0].text, /docs.status=completed docs.appliedCount=3\/3 docs.attemptedCount=3 docs.verifiedCount=3 docs.remainingCount=0 docs.verifiedBy=export/)
  assert.match(completed.content[0].text, /every requested formatting edit reached its requested state and passed final per-edit verification/)
  assert.match(completed.content[0].text, /docs.results=.*"index":2.*"text":"Third range"/)
  assert.equal(completed.content.filter(block => block.type === 'image').length, 1)

  await tool.execute({ edits: [{ text: 'Color only', color: '#A1B2C3' }] }, exec)
  assert.deepEqual(commands.at(-1), {
    op: 'docs',
    args: { action: 'format_many', edits: [{ text: 'Color only', color: '#a1b2c3' }] },
  })
  await tool.execute({ edits: [{ text: 'Highlight only', highlight: '#FFFF00' }] }, exec)
  assert.deepEqual(commands.at(-1), {
    op: 'docs',
    args: { action: 'format_many', edits: [{ text: 'Highlight only', highlight: '#ffff00' }] },
  })

  const already = await tool.execute({ edits: [{ text: 'already', occurrence: 'first', bold: true }] }, exec)
  assert.match(already.content[0].text, /docs.status=already_applied docs.appliedCount=1\/1 docs.attemptedCount=1 docs.verifiedCount=1 docs.remainingCount=0 docs.verifiedBy=export/)
  assert.match(already.content[0].text, /every requested formatting state was already present; final per-edit verification passed/)
  assert.match(already.content[0].text, /docs.results=\[\{"index":0,"text":"already","status":"verified"\}\]/)

  const partial = await tool.execute({ edits: [
    { text: 'alpha', italic: true },
    { text: 'missing', color: '#FFFFFF' },
    { text: 'omega', underline: true },
  ] }, exec)
  assert.match(partial.content[0].text, /docs.status=partial docs.appliedCount=1\/3 docs.attemptedCount=2 docs.verifiedCount=1 docs.remainingCount=1 docs.verifiedBy=export/)
  assert.match(partial.content[0].text, /formatting batch incomplete; only per-edit results marked verified are confirmed/)
  assert.match(partial.content[0].text, /docs.results=.*"status":"unverified"/)
  assert.match(partial.content[0].text, /docs.failure=.*"index":1.*"text":"missing"/)

  const failed = await tool.execute({ edits: [{ text: 'missing', bold: true }, { text: 'later', underline: true }] }, exec)
  assert.match(failed.content[0].text, /docs.status=failed docs.appliedCount=0\/2 docs.attemptedCount=1 docs.verifiedCount=0 docs.remainingCount=1 docs.verifiedBy=export/)
  assert.match(failed.content[0].text, /Do not repeat verified edits or claim failed or unverified edits completed/)
  assert.equal(commands.length, 6)
})

test('browser_docs_read forwards export options and returns document content without an image', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => op === 'docs' && args.action === 'read' ? {
      op: 'docs',
      docs: {
        action: 'read', status: 'completed', format: args.format, chars: 24, returned: 24,
        offset: args.offset ?? 0, nextOffset: args.offset === 0 ? 24 : null,
        truncated: args.offset === 0, content: 'TITLE: Heading\n1. first', verifiedBy: 'export',
      },
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_read')
  assert.equal(tool.parameters.additionalProperties, false)
  assert.equal(tool.parameters.properties.max_chars.maximum, 100000)
  assert.equal(tool.parameters.properties.offset.minimum, 0)
  const exec = { callId: 'c-docs-read', signal: new AbortController().signal }
  const result = await tool.execute({ format: 'outline', max_chars: 500, offset: 0 }, exec)
  assert.deepEqual(commands.at(-1), { op: 'docs', args: { action: 'read', format: 'outline', max_chars: 500, offset: 0 } })
  assert.match(result.content[0].text, /docs.status=completed docs.format=outline docs.chars=24 docs.truncated=true docs.verifiedBy=export docs.offset=0 docs.next_offset=24/)
  assert.match(result.content[0].text, /TITLE: Heading\n1\. first/)
  assert.equal(result.content.filter(block => block.type === 'image').length, 0)
  await tool.execute({}, exec)
  assert.deepEqual(commands.at(-1), { op: 'docs', args: { action: 'read', format: 'outline' } })
  const commandCount = commands.length
  await assert.rejects(tool.execute({ offset: -1 }, exec), /offset must be a non-negative safe integer/)
  await assert.rejects(tool.execute({ unexpected: true }, exec), /unknown argument/)
  assert.equal(commands.length, commandCount)
})

test('D2 fail-safe: a mid-turn switch to Docs gets the rules on the first Docs call, once per turn', async t => {
  const { server, url } = await startFakeBridge({
    respond: (op, args) => op === 'docs' && args.action === 'read' ? {
      op: 'docs',
      docs: { action: 'read', status: 'completed', format: 'outline', chars: 10, returned: 10, offset: 0, nextOffset: null, truncated: false, content: '1. first', verifiedBy: 'export' },
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const session = { id: 'docs-failsafe-session', surface: { nodes: [] } }
  const agent = { session, steer: () => {} }
  const claimed = fake.listeners.get('agent/inbox/claimed')
  const exec = { callId: 'd2-0', agent, signal: new AbortController().signal }
  const read = fake.tools.get('browser_docs_read')
  const textOf = result => result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')

  // The turn starts on a non-Docs page and navigates to Docs mid-turn.
  claimed({ agent, message: { id: 'u1', content: [{ type: 'text', text: 'organize my files' }] }, turn: 1 })
  await fake.tools.get('browser_navigate').execute({ url: 'https://docs.google.com/document/d/abc123/edit' }, { ...exec, callId: 'd2-nav' })
  const first = await read.execute({}, { ...exec, callId: 'd2-read1' })
  assert.ok(textOf(first).startsWith(DOCS_MODE_GUIDANCE), 'the first Docs result carries the full rules')
  assert.match(textOf(first), /make browser_docs_replace your FIRST tool call/u)
  assert.match(textOf(first), /docs.status=completed/u, 'the actual result follows the rules')

  // Once per turn, across Docs tools: a second read and a failed replace get nothing.
  const second = await read.execute({}, { ...exec, callId: 'd2-read2' })
  assert.doesNotMatch(textOf(second), /<docs_mode>/u)
  await assert.rejects(() => fake.tools.get('browser_docs_replace').execute({}, { ...exec, callId: 'd2-replace' }), error => {
    assert.doesNotMatch(error.message, /<docs_mode>/u)
    return true
  })

  // An internal continuation notice does not reset the delivery flag.
  claimed({ agent, message: { id: 'n1', source: { kind: 'token-limit-continuation', form: 'notice', summary: 'Output-token continuation' }, content: [{ type: 'text', text: 'continue' }] }, turn: 1 })
  const third = await read.execute({}, { ...exec, callId: 'd2-read3' })
  assert.doesNotMatch(textOf(third), /<docs_mode>/u)

  // A follow-up user turn in the same uncompacted session keeps <docs_mode>
  // delivered without re-injecting the 5.7K block, while compaction/summary
  // re-arms delivery so summarized history still has the rules.
  claimed({ agent, message: { id: 'u2', content: [{ type: 'text', text: 'another task' }] }, turn: 2 })
  const fourth = await read.execute({}, { ...exec, callId: 'd2-read4' })
  assert.doesNotMatch(textOf(fourth), /<docs_mode>/u)
  fake.listeners.get('session/event')(session, { type: 'compaction/summary', data: {} })
  const afterCompaction = await read.execute({}, { ...exec, callId: 'd2-read-compact' })
  assert.ok(textOf(afterCompaction).startsWith(DOCS_MODE_GUIDANCE))

  // A fresh session whose prompt already carried <docs_mode> never injects.
  const sessionWithPromptDocs = { id: 'docs-prompt-session', surface: { nodes: [] } }
  const agentWithPromptDocs = { session: sessionWithPromptDocs, steer: () => {} }
  claimed({ agent: agentWithPromptDocs, message: { id: 'u3', content: [{ type: 'text', text: `edit the doc\n\n${DOCS_MODE_GUIDANCE}` }] }, turn: 1 })
  const fifth = await read.execute({}, { ...exec, agent: agentWithPromptDocs, callId: 'd2-read5' })
  assert.doesNotMatch(textOf(fifth), /<docs_mode>/u)

  // Non-Docs tools never carry the block.
  const shot = await fake.tools.get('browser_screenshot').execute({}, { ...exec, callId: 'd2-shot' })
  assert.doesNotMatch(textOf(shot), /<docs_mode>/u)
})

test('D2 fail-safe: a malformed first Docs call teaches the rules with its error', async t => {
  const { server, url } = await startFakeBridge({
    respond: (op, args) => op === 'docs' && args.action === 'read' ? {
      op: 'docs',
      docs: { action: 'read', status: 'completed', format: 'outline', chars: 10, returned: 10, offset: 0, nextOffset: null, truncated: false, content: '1. first', verifiedBy: 'export' },
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)
  const session = { id: 'docs-error-session', surface: { nodes: [] } }
  const agent = { session, steer: () => {} }
  fake.listeners.get('agent/inbox/claimed')({ agent, message: { id: 'u1', content: [{ type: 'text', text: 'fix the document' }] }, turn: 1 })
  const exec = { callId: 'd2-err', agent, signal: new AbortController().signal }
  const read = fake.tools.get('browser_docs_read')
  await assert.rejects(() => read.execute({ offset: -1 }, exec), error => {
    assert.match(error.message, /offset must be a non-negative safe integer/u)
    assert.match(error.message, /<docs_mode>/u, 'the rules ride the first error too')
    return true
  })
  const result = await read.execute({}, { ...exec, callId: 'd2-err-ok' })
  assert.doesNotMatch(result.content.filter(block => block.type === 'text').map(block => block.text).join('\n'), /<docs_mode>/u, 'delivered once, even across error and success')
})

test('browser_docs_page_setup validates and forwards exact page settings', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => op === 'docs' && args.action === 'page_setup' ? {
      op: 'docs',
      view: 'none',
      screenshotSkipped: true,
      capture: { status: 'skipped', reason: 'DOCS_PAGE_SETUP_VERIFIED' },
      tab: DOCS_SET_FONT.tab,
      docs: {
        action: 'page_setup', status: 'completed', paperSize: 'Letter', orientation: 'portrait',
        margins: { Top: 1, Bottom: 1, Left: 1, Right: 1 }, verifiedBy: 'page-setup-dialog',
      },
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_page_setup')
  assert.equal(tool.isConcurrencySafe, undefined)
  assert.equal(tool.parameters.properties.margins.minProperties, 1)
  const result = await tool.execute({
    paper_size: 'Letter', orientation: 'portrait', margins: { top: 1, bottom: 1, left: 1, right: 1 },
  }, { callId: 'c-page-setup', signal: new AbortController().signal })
  assert.deepEqual(commands.at(-1), {
    op: 'docs',
    args: {
      action: 'page_setup', paper_size: 'Letter', orientation: 'portrait',
      margins: { Top: 1, Bottom: 1, Left: 1, Right: 1 },
    },
  })
  assert.match(result.content[0].text, /docs.status=completed docs.paperSize="Letter" docs.orientation="portrait" docs.verifiedBy=page-setup-dialog/)
  assert.match(result.content[0].text, /every requested paper-size, orientation, and margin value was verified/)
  assert.match(result.content[0].text, /view: skipped — no screenshot returned; completed result verified by the Page setup dialog\./)
  assert.equal(result.content.filter(b => b.type === 'image').length, 0)
})

test('browser_docs_write forwards validated blocks and formats complete and partial results', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'docs' || args.action !== 'write') return undefined
      const failed = args.blocks.some(block => block.text === 'fail')
      return {
        ...DOCS_SET_FONT,
        docs: {
          action: 'write',
          status: failed ? 'partial' : 'completed',
          blockCount: args.blocks.length,
          attemptedCount: args.blocks.length,
          verifiedCount: failed ? 0 : args.blocks.length,
          verifiedBy: 'export',
          results: args.blocks.map((_, index) => ({ index, status: failed && index === 0 ? 'failed' : 'verified' })),
          ...failed ? { failure: { index: 0, code: 'DOCS_WRITE_VERIFY_FAILED', message: 'missing text' } } : {},
          outline: 'TITLE: Heading\n1. first\n• alpha',
        },
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_write')
  assert.match(tool.description, /Completed export-verified results are text-only with explicit skipped-capture evidence/)
  assert.match(tool.description, /other outcomes retain their views/)
  assert.doesNotMatch(tool.description, /one final view/)
  assert.deepEqual(tool.parameters.required, ['blocks'])
  assert.equal(tool.parameters.properties.blocks.maxItems, 50)
  assert.deepEqual(tool.parameters.properties.blocks.items.properties.list.enum, ['numbered', 'bulleted', 'checklist'])
  assert.ok(tool.parameters.properties.blocks.items.properties.paragraph_style.enum.includes('Title'))
  assert.equal(tool.parameters.properties.blocks.items.properties.runs.maxItems, 100)
  assert.equal(tool.parameters.properties.blocks.items.properties.blank.const, true)
  assert.equal(tool.parameters.properties.blocks.items.properties.page_break.const, true)
  const exec = { callId: 'c-docs-write', signal: new AbortController().signal }
  const blocks = [
    { text: 'Heading', paragraph_style: 'Title', font: ' Playfair Display ' },
    { blank: true },
    { items: ['first'], list: 'numbered' },
    { items: ['alpha'], list: 'bulleted' },
    { runs: [
      { text: 'Blue ', font: ' Merriweather ', bold: true, color: '#0000FF', highlight: 'none' },
      { text: 'mark', highlight: '#FFFF00' },
    ] },
  ]
  const completed = await tool.execute({ blocks }, exec)
  assert.deepEqual(commands.at(-1), {
    op: 'docs',
    args: {
      action: 'write',
      blocks: [
        { text: 'Heading', paragraph_style: 'Title', font: 'Playfair Display' },
        { blank: true },
        { items: ['first'], list: 'numbered' },
        { items: ['alpha'], list: 'bulleted' },
        { runs: [
          { text: 'Blue ', font: 'Merriweather', bold: true, color: '#0000ff', highlight: 'none' },
          { text: 'mark', highlight: '#ffff00' },
        ] },
      ],
    },
  })
  assert.match(completed.content[0].text, /docs.status=completed docs.verifiedCount=5\/5 docs.attemptedCount=5 docs.verifiedBy=export/)
  assert.match(completed.content[0].text, /preserved prefix were verified by document export/)
  assert.match(completed.content[0].text, /docs.outline=\nTITLE: Heading\n1\. first\n• alpha/)
  assert.equal(completed.content.filter(block => block.type === 'image').length, 1)

  await tool.execute({ blocks: [
    { page_break: true },
    { items: [{ text: 'done', checked: true }, 'pending'], list: 'checklist' },
  ] }, exec)
  assert.deepEqual(commands.at(-1), {
    op: 'docs',
    args: {
      action: 'write',
      blocks: [
        { page_break: true },
        { items: [{ text: 'done', checked: true }, { text: 'pending', checked: false }], list: 'checklist' },
      ],
    },
  })

  const partial = await tool.execute({ blocks: [{ text: 'fail' }] }, exec)
  assert.match(partial.content[0].text, /docs.status=partial docs.verifiedCount=0\/1/)
  assert.match(partial.content[0].text, /write incomplete; only blocks marked verified are confirmed/)

  // Single-line whitespace runs like {"text":" "} between styled runs are forwarded.
  await tool.execute({
    blocks: [{ runs: [{ text: 'quick', bold: true }, { text: ' ' }, { text: 'brown', italic: true }] }],
  }, exec)
  assert.deepEqual(commands.at(-1), {
    op: 'docs',
    args: {
      action: 'write',
      blocks: [{ runs: [{ text: 'quick', bold: true }, { text: ' ' }, { text: 'brown', italic: true }] }],
    },
  })
  assert.match(partial.content[0].text, /never retype the request blindly/)
})

test('browser_docs_table validates, routes every action family, and formats export readback', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'docs' || args.action !== 'table') return undefined
      return {
        op: 'docs',
        view: 'none',
        screenshotSkipped: true,
        docs: {
          action: 'table',
          tableAction: args.tableAction,
          status: 'completed',
          verifiedBy: 'export',
          editCount: args.edits?.length,
          verifiedCount: args.edits?.length ?? 2,
          cellCount: 2,
          operationCount: 1,
          completedCount: 1,
        },
        tables: [{ index: 1, rows: 1, columns: 2, cells: [[
          { value: 'H1', rowspan: 1, colspan: 1 },
          { value: 'H2', rowspan: 1, colspan: 1 },
        ]] }],
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_table')
  const exec = { callId: 'c-docs-table', signal: new AbortController().signal }
  const validate = new Ajv({ allErrors: true }).compile(tool.parameters)
  const valid = [
    { action: 'read' },
    { action: 'read', table: 6 },
    { action: 'create', rows: 1, columns: 1, values: [['']] },
    { action: 'create', rows: 2, columns: 2, merges: [{ row: 1, column: 1, colspan: 2 }], styles: [{ rows: [1], bold: true, cell_background: '#cccccc' }] },
    { action: 'write', table: 6, edits: [{ row: 5, column: 3, value: '' }] },
    { action: 'format', table: 6, edits: [{ font_size: 12, cell_background: '#cccccc' }] },
    { action: 'format', table: 6, edits: [{ row: 1, paragraph_style: 'Heading 1' }, { row: 2, highlight: 'none' }] },
    { action: 'insert_rows', table: 6 },
    { action: 'insert_columns', table: 6, column: 2, position: 'before', count: 2 },
    { action: 'delete_rows', table: 6, rows: [1] },
    { action: 'delete_columns', table: 6, columns: [2] },
    { action: 'merge', table: 6, row: 1, column: 1, count: 2 },
    { action: 'unmerge', table: 6, row: 1, column: 1 },
    { action: 'delete_table', table: 6 },
  ]
  for (const args of valid) {
    assert.equal(validate(args), true, `${JSON.stringify(args)}: ${JSON.stringify(validate.errors)}`)
    if (args.action !== 'read' && args.action !== 'create') {
      const { table, ...withoutTable } = args
      assert.equal(validate(withoutTable), false, `schema must require table for ${args.action}`)
      await assert.rejects(() => tool.execute(withoutTable, exec), /requires an explicit one-based table index.*rejected before browser dispatch/s)
    }
  }
  assert.equal(commands.length, 0)
  for (const args of [
    { action: 'write', table: 6 },
    { action: 'write', table: 6, edits: [{ row: 1, value: 'x' }] },
    { action: 'write', table: 6, edits: [{ row: 1, column: 1, bold: true }] },
    { action: 'format', table: 6 },
    { action: 'format', table: 6, edits: [{ row: 1 }] },
    { action: 'format', table: 6, edits: [{ value: 'x', bold: true }] },
    { action: 'format', table: 6, edits: Array.from({ length: 51 }, () => ({ bold: true })) },
    { action: 'read', rows: 1 },
    { action: 'create', table: 6, rows: 1, columns: 1 },
    { action: 'create', rows: [1], columns: 1 },
    { action: 'delete_rows', table: 6, rows: 1 },
    { action: 'delete_rows', table: 6, rows: [1, 1] },
    { action: 'merge', table: 6, row: 1 },
    { action: 'merge', table: 6, row: 1, column: 1, count: 3 },
    { action: 'unmerge', table: 6, row: 1, column: 1, count: 2 },
  ]) assert.equal(validate(args), false, `schema must reject ${JSON.stringify(args)}`)

  const created = await tool.execute({ action: 'create', rows: 1, columns: 2, values: [['H1', 'H2']] }, exec)
  assert.deepEqual(commands.at(-1), {
    op: 'docs',
    args: { action: 'table', tableAction: 'create', rows: 1, columns: 2, values: [['H1', 'H2']] },
  })
  assert.match(created.content[0].text, /TABLE 1: 1 rows × 2 columns/)
  assert.match(created.content[0].text, /r1: "H1" \| "H2"/)
  assert.equal(created.content.some(block => block.type === 'image'), false)

  await tool.execute({ action: 'write', table: 1, edits: [{ row: 1, column: 2, value: 'changed' }] }, exec)
  assert.deepEqual(commands.at(-1).args, {
    action: 'table', tableAction: 'write', table: 1, edits: [{ row: 1, column: 2, value: 'changed' }],
  })
  await tool.execute({ action: 'format', table: 1, edits: [{ row: 1, bold: true, font: ' Syne ', highlight: '#FFFF00' }] }, exec)
  assert.deepEqual(commands.at(-1).args, {
    action: 'table', tableAction: 'format', table: 1, edits: [{ row: 1, bold: true, font: 'Syne', highlight: '#ffff00' }],
  })
  await tool.execute({ action: 'format', table: 1, edits: [{ row: 1, cell_background: '#CCCCCC' }] }, exec)
  assert.deepEqual(commands.at(-1).args, {
    action: 'table', tableAction: 'format', table: 1, edits: [{ row: 1, cell_background: '#cccccc' }],
  })
  await tool.execute({ action: 'format', table: 1, edits: [{ row: 1, bold: true, cell_background: '#CCCCCC' }] }, exec)
  assert.deepEqual(commands.at(-1).args, {
    action: 'table', tableAction: 'format', table: 1, edits: [{ row: 1, bold: true, cell_background: '#cccccc' }],
  })
  await tool.execute({ action: 'format', table: 1, edits: [{ row: 1, cell_background: '#CCCCCC' }, { row: 2, bold: true }] }, exec)
  assert.deepEqual(commands.at(-1).args, {
    action: 'table', tableAction: 'format', table: 1, edits: [{ row: 1, cell_background: '#cccccc' }, { row: 2, bold: true }],
  })
  await tool.execute({ action: 'insert_rows', table: 1, row: 1, count: 2 }, exec)
  assert.deepEqual(commands.at(-1).args, { action: 'table', tableAction: 'insert_rows', table: 1, row: 1, position: 'after', count: 2 })
  await tool.execute({ action: 'insert_columns', table: 1, column: 2, position: 'before' }, exec)
  assert.deepEqual(commands.at(-1).args, { action: 'table', tableAction: 'insert_columns', table: 1, column: 2, position: 'before', count: 1 })
  await tool.execute({ action: 'delete_rows', table: 1, rows: [3, 1] }, exec)
  assert.deepEqual(commands.at(-1).args, { action: 'table', tableAction: 'delete_rows', table: 1, rows: [3, 1] })
  await tool.execute({ action: 'delete_columns', table: 1, columns: [2] }, exec)
  assert.deepEqual(commands.at(-1).args, { action: 'table', tableAction: 'delete_columns', table: 1, columns: [2] })
  await tool.execute({ action: 'merge', table: 1, row: 4, column: 2 }, exec)
  assert.deepEqual(commands.at(-1).args, { action: 'table', tableAction: 'merge', table: 1, row: 4, column: 2, count: 2 })
  await tool.execute({ action: 'unmerge', table: 1, row: 4, column: 2 }, exec)
  assert.deepEqual(commands.at(-1).args, { action: 'table', tableAction: 'unmerge', table: 1, row: 4, column: 2 })
  await tool.execute({ action: 'delete_table', table: 1 }, exec)
  assert.deepEqual(commands.at(-1).args, { action: 'table', tableAction: 'delete_table', table: 1 })
  await tool.execute({ action: 'read' }, exec)
  assert.deepEqual(commands.at(-1).args, { action: 'table', tableAction: 'read' })

  const beforeInvalid = commands.length
  const invalid = [
    {},
    { action: 'other' },
    { action: 'create', rows: 2, columns: 2, values: [['bad']] },
    { action: 'write', table: 1, edits: [{ row: 1, column: 1, value: 'two\nlines' }] },
    { action: 'format', table: 1, edits: [{ row: 1 }] },
    { action: 'format', table: 1, edits: [{ row: 1, cell_background: '#fff' }] },
    { action: 'insert_rows', table: 1, position: 'middle' },
    { action: 'delete_rows', table: 1, rows: [1, 1] },
    { action: 'merge', table: 1, row: 1, column: 1, count: 1 },
    { action: 'merge', table: 1 },
    { action: 'unmerge', table: 1, row: 1, column: 1, count: 2 },
    { action: 'read', edits: [] },
  ]
  for (const args of invalid) await assert.rejects(() => tool.execute(args, exec))
  await assert.rejects(() => tool.execute({ action: 'merge', table: 1, row: 1 }, exec), /merge requires row and column/)
  await assert.rejects(() => tool.execute({ action: 'unmerge', table: 1, column: 2 }, exec), /unmerge requires row and column/)
  await assert.rejects(() => tool.execute({ action: 'unmerge', table: 1, row: 1, column: 1, count: 2 }, exec), /unmerge does not accept count/)
  assert.equal(commands.length, beforeInvalid)

  // A type mistake must be diagnosable from the message alone: a range-only
  // error left the model retrying the string "4" nine times (2026-12-02).
  await assert.rejects(
    () => tool.execute({ action: 'create', rows: '4', columns: '3' }, exec),
    error => /rows must be a positive one-based index no greater than 100; received string "4"/.test(error.message)
      && /columns must be a positive one-based index no greater than 20; received string "3"/.test(error.message),
  )

  // All-errors-at-once + concrete Example on browser_docs_table and browser_docs_write
  await assert.rejects(
    () => tool.execute({ action: 'write', table: 1, edits: [{ row: 0, column: 1, value: 'a\nb' }, { row: 1, column: 21, value: 'ok' }] }, exec),
    error => /3 argument errors/.test(error.message)
      && /edits\[0\]\.row/.test(error.message)
      && /edits\[0\]\.value/.test(error.message)
      && /edits\[1\]\.column/.test(error.message)
      && /Example:/.test(error.message),
  )
  await assert.rejects(
    () => fake.tools.get('browser_docs_write').execute({ blocks: [{ text: 'two\nlines', font_size: 0 }, { blank: false }] }, exec),
    error => /4 argument errors/.test(error.message)
      && /blocks\[0\]\.font_size/.test(error.message)
      && /blocks\[0\]\.text/.test(error.message)
      && /blocks\[1\]\.blank/.test(error.message)
      && /Example:/.test(error.message),
  )

  // Safe repair of redundant top-level row/column vs fail-closed when any edit omits it
  const repaired = await tool.execute({ action: 'format', table: 1, row: 1, edits: [{ row: 1, bold: true }] }, exec)
  assert.deepEqual(commands.at(-1).args, { action: 'table', tableAction: 'format', table: 1, edits: [{ row: 1, bold: true }] })
  assert.match(repaired.content[0].text, /note: ignored redundant top-level row/)
  await assert.rejects(
    () => tool.execute({ action: 'format', table: 1, row: 1, edits: [{ bold: true }] }, exec),
    /places "row"\/"column" inside edits\[\]/,
  )

  // Single-edit chain hint on the 3rd consecutive single-edit call, reset by a batched call
  const sessionExec = { callId: 'c-chain', signal: new AbortController().signal, agent: { session: { id: 'table-hint-session' } } }
  const r1 = await tool.execute({ action: 'format', table: 1, edits: [{ row: 1, column: 1, bold: true }] }, sessionExec)
  const r2 = await tool.execute({ action: 'format', table: 1, edits: [{ row: 1, column: 2, italic: true }] }, sessionExec)
  const r3 = await tool.execute({ action: 'format', table: 1, edits: [{ row: 1, column: 3, underline: true }] }, sessionExec)
  assert.doesNotMatch(r1.content[0].text, /^hint:/m)
  assert.doesNotMatch(r2.content[0].text, /^hint:/m)
  assert.match(r3.content[0].text, /^hint: browser_docs_table batches up to 50 format edits/m)
  const rBatched = await tool.execute({ action: 'format', table: 1, edits: [{ row: 2, column: 1, bold: true }, { row: 2, column: 2, bold: true }] }, sessionExec)
  assert.doesNotMatch(rBatched.content[0].text, /^hint:/m)
  const rAfter = await tool.execute({ action: 'format', table: 1, edits: [{ row: 3, column: 1, bold: true }] }, sessionExec)
  assert.doesNotMatch(rAfter.content[0].text, /^hint:/m)
})

test('Docs tools reject invalid actions and unbounded inputs before the bridge', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const exec = { callId: 'c-docs-bad', signal: new AbortController().signal }
  const rejected = [
    ['browser_docs_format', {}, /edits must be an array/],
    ['browser_docs_format', { edits: [] }, /edits must be an array/],
    ['browser_docs_format', { edits: Array.from({ length: 51 }, () => ({ text: 'x', bold: true })) }, /edits must be an array of 1 to 50/],
    ['browser_docs_format', { edits: [null] }, /edits\[0\] must be an object/],
    ['browser_docs_format', { edits: [{ text: '', bold: true }] }, /edits\[0\]\.text must be a non-empty string/],
    ['browser_docs_format', { edits: [{ text: '   ', bold: true }] }, /text must be a non-empty string/],
    ['browser_docs_format', { edits: [{ text: 'x'.repeat(1001), bold: true }] }, /at most 1000 characters/],
    ['browser_docs_format', { edits: [{ text: 'x' }] }, /requires at least one formatting attribute/],
    ['browser_docs_format', { edits: [{ text: 'x', occurrence: 'all', bold: true }] }, /occurrence must be "first", "last", or a positive integer/],
    ['browser_docs_format', { edits: [{ text: 'x', font_size: 0 }] }, /font_size must be an integer from 1 to 400/],
    ['browser_docs_format', { edits: [{ text: 'x', font_size: 401 }] }, /font_size must be an integer from 1 to 400/],
    ['browser_docs_format', { edits: [{ text: 'x', font_size: 1.5 }] }, /font_size must be an integer from 1 to 400/],
    ['browser_docs_format', { edits: [{ text: 'x', paragraph_style: 'Huge' }] }, /paragraph_style must be one of/],
    ['browser_docs_format', { edits: [{ text: 'x', bold: 'yes' }] }, /bold must be a boolean/],
    ['browser_docs_format', { edits: [{ text: 'x', font: ' ' }] }, /font must be a non-empty string/],
    ['browser_docs_format', { edits: [{ text: 'x', font: 'F'.repeat(101) }] }, /at most 100 characters/],
    ['browser_docs_format', { edits: [{ text: 'x', color: 'blue' }] }, /six-digit hex color/],
    ['browser_docs_format', { edits: [{ text: 'x', highlight: '#fff' }] }, /six-digit hex color/],
    ['browser_docs_format', { edits: [{ text: 'x', bold: true, surprise: true }] }, /unknown argument/],
    ['browser_docs_format', { edits: [{ text: 'x', bold: true }], surprise: true }, /unknown argument/],
    ['browser_docs_format', { edits: [{ text: 'x', font: 'Syne', remove_if_missing: 'yes' }] }, /remove_if_missing must be true or false/],
    ['browser_docs_format', { edits: [{ text: 'x', font: 'Syne', bold: true, remove_if_missing: true }] }, /only on one unique font-only edit/],
    ['browser_docs_format', { edits: [{ text: 'x', font: 'Syne', occurrence: 'first', remove_if_missing: true }] }, /only on one unique font-only edit/],
    ['browser_docs_format', { edits: [{ text: 'x', font: 'Syne', remove_if_missing: true }, { text: 'y', bold: true }] }, /only on one unique font-only edit/],
    ['browser_docs_format', { edits: [{ text: 'x', remove_if_missing: true }] }, /at least one formatting attribute/],
    ['browser_docs_select_text', { text: ' ' }, /text must be a non-empty string/],
    ['browser_docs_select_text', { text: 'x'.repeat(1001) }, /at most 1000 characters/],
    ['browser_docs_read', { format: 'pdf' }, /format must be outline, text, or html/],
    ['browser_docs_read', { max_chars: 99 }, /max_chars must be an integer from 100 to 100000/],
    ['browser_docs_page_setup', {}, /requires paper_size, orientation, or margins/],
    ['browser_docs_page_setup', { paper_size: 'A4' }, /paper_size must be Letter/],
    ['browser_docs_page_setup', { orientation: 'sideways' }, /orientation must be portrait or landscape/],
    ['browser_docs_page_setup', { margins: {} }, /at least one of top, bottom, left, right/],
    ['browser_docs_page_setup', { margins: { top: -1 } }, /numbers from 0 to 10 inches/],
    ['browser_docs_write', {}, /blocks must be an array/],
    ['browser_docs_write', { blocks: [] }, /blocks must be an array/],
    ['browser_docs_write', { blocks: [{ text: 'x', items: ['y'], list: 'bulleted' }] }, /blocks\[0\] has both "text" and "items"; it must contain exactly one of text, runs, items, blank:true, page_break:true, or horizontal_line:true/],
    ['browser_docs_write', { blocks: [{ text: 'x', runs: [{ text: 'y' }], items: ['z'], list: 'bulleted' }] }, /blocks\[0\] has "text", "runs", "items"; it must contain exactly one/],
    ['browser_docs_write', { blocks: [{ paragraph_style: 'Subtitle' }] }, /Put paragraph_style and other defaults in the SAME block as runs/],
    ['browser_docs_write', { blocks: [{ text: 'two\nlines' }] }, /one non-empty single-line paragraph/],
    ['browser_docs_write', { blocks: [{ blank: true, bold: true }] }, /blank cannot have text, list, or formatting attributes/],
    ['browser_docs_write', { blocks: [{ page_break: true, text: 'x' }] }, /blocks\[0\] has both "text" and "page_break:true"; it must contain exactly one/],
    ['browser_docs_write', { blocks: [{ page_break: false }] }, /page_break must be true/],
    ['browser_docs_write', { blocks: [{ items: [{ text: 'x', checked: 'yes' }], list: 'checklist' }] }, /optional boolean checked state/],
    ['browser_docs_write', { blocks: [{ items: [{ text: 'x', checked: true }], list: 'numbered' }] }, /single-line string/],
    ['browser_docs_write', { blocks: [{ items: [], list: 'numbered' }] }, /items must contain 1 to 100 items/],
    ['browser_docs_write', { blocks: [{ items: ['x'], list: 'numbered', paragraph_style: 'Title' }] }, /list groups cannot set paragraph_style/],
    ['browser_docs_write', { blocks: [{ text: 'x', font_size: 0 }] }, /font_size must be an integer from 1 to 400/],
    ['browser_docs_write', { blocks: [{ runs: [] }] }, /runs must contain 1 to 100 runs/],
    ['browser_docs_write', { blocks: [{ runs: [{ text: '' }] }] }, /non-empty single-line string/],
    ['browser_docs_write', { blocks: [{ runs: [{ text: ' ' }, { text: '  ' }] }] }, /runs must contain non-whitespace text/],
    ['browser_docs_write', { blocks: [{ runs: [{ text: 'x', paragraph_style: 'Title' }] }] }, /unknown argument/],
    ['browser_docs_write', { blocks: [{ runs: [{ text: 'x', color: 'blue' }] }] }, /six-digit hex color/],
    ['browser_docs_write', { blocks: [{ runs: [{ text: 'x', highlight: '#fff' }] }] }, /six-digit hex color/],
    ['browser_docs_write', { blocks: [{ runs: [{ text: 'x\ny' }] }] }, /single-line/],
    ['browser_docs_write', { blocks: [{ runs: [{ text: 'x' }], items: ['y'], list: 'bulleted' }] }, /blocks\[0\] has both "runs" and "items"; it must contain exactly one/],
    ['browser_docs_write', { blocks: [{ text: 'x' }], surprise: true }, /unknown argument/],
    ['browser_docs_replace', {}, /edits must be an array/],
    ['browser_docs_replace', { edits: [] }, /edits must be an array/],
    ['browser_docs_replace', { edits: Array.from({ length: 201 }, () => ({ text: 'x', replacement: 'y' })) }, /edits must be an array of 1 to 200/],
    ['browser_docs_replace', { edits: [null] }, /edits\[0\] must be an object/],
    ['browser_docs_replace', { edits: [{ text: '', replacement: '' }] }, /edits\[0\]\.text must be a non-empty string/],
    ['browser_docs_replace', { edits: [{ text: 'x' }] }, /edits\[0\]\.replacement must be a string/],
    ['browser_docs_replace', { edits: [{ text: 'x', replacement: 4 }] }, /replacement must be a string/],
    ['browser_docs_replace', { edits: [{ text: 'x', replacement: 'y'.repeat(1001) }] }, /at most 1000 characters/],
    ['browser_docs_replace', { edits: [{ text: 'same', replacement: 'same' }] }, /edits\[0\] replacement must differ from text/],
    ['browser_docs_replace', { edits: [{ text: 'x', replacement: 'y', surprise: true }] }, /unknown argument/],
    ['browser_docs_replace', { edits: [{ text: 'x', replacement: 'y' }], surprise: true }, /unknown argument/],
  ]
  let turn = 0
  for (const [toolName, args, pattern] of rejected) {
    fake.listeners.get('agent/inbox/claimed')({ message: { content: [{ type: 'text', text: `validation ${turn}` }] }, turn: ++turn })
    await assert.rejects(() => fake.tools.get(toolName).execute(args, exec), pattern)
  }
  fake.listeners.get('agent/inbox/claimed')({ message: { content: [{ type: 'text', text: `validation ${turn}` }] }, turn: ++turn })
  await assert.rejects(
    () => fake.tools.get('browser_docs_write').execute({ blocks: [{ text: 'x', items: ['y'], list: 'bulleted' }] }, exec),
    err => {
      assert.match(err.message, /blocks\[0\] has both "text" and "items"/)
      assert.doesNotMatch(err.message, /formatting-only block/)
      return true
    },
  )
  assert.equal(commands.length, 0)
})

test('legacy set_font routing uses a 60-second request budget instead of the configured default', async t => {
  const { server, url } = await startFakeBridge({ delays: { docs: 250 } })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 100 })
  t.after(() => fake.dispose())

  await waitFor(() => server.clients.size > 0)
  const result = await fake.tools.get('browser_docs_format').execute(
    { edits: [{ text: 'Exact heading', font: 'Syne', remove_if_missing: false }] },
    { callId: 'c-docs-timeout', signal: new AbortController().signal },
  )
  assert.match(result.content[0].text, /docs.status=applied/)
  assert.equal(result.content.length, 2)
})

test('browser_docs_format allows 60 seconds beyond the format_many executor deadline', async t => {
  const { server, url, commands } = await startFakeBridge({ delays: { docs: 660_001 } })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 100 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  t.mock.timers.enable({ apis: ['setTimeout'] })
  let settled = false
  const pending = fake.tools.get('browser_docs_format').execute(
    { edits: [{ text: 'Exact heading', occurrence: 'first', bold: true }] },
    { callId: 'c-docs-format-many-timeout', signal: new AbortController().signal },
  )
  pending.then(() => { settled = true }, () => { settled = true })
  const rejection = assert.rejects(pending, /docs timed out after 660000ms/)
  for (let index = 0; index < 100 && commands.length === 0; index += 1) {
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(commands.length, 1)

  t.mock.timers.tick(600_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false, 'the provider must remain pending after the executor deadline')
  t.mock.timers.tick(59_999)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false)
  t.mock.timers.tick(1)
  await rejection
  assert.equal(settled, true)
  t.mock.timers.tick(1)
  t.mock.timers.reset()
})

test('Docs semantic loop guard covers singleton replacement validation failures', async t => {
  const { server, url, commands, logEvents } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_docs_replace')
  const exec = { callId: 'c-docs-loop', signal: new AbortController().signal }
  const args = { edits: [{ replacement: '' }] }
  for (let index = 0; index < 3; index += 1) {
    await assert.rejects(() => tool.execute(args, exec), /text must be a non-empty string/)
  }
  await assert.rejects(
    () => tool.execute(args, exec),
    /LOOP_DETECTED.*Do not switch replacement tools, batching modes, or targets.*Stop and report/,
  )
  assert.equal(commands.length, 0)
  await waitFor(() => logEvents.some(event => event.type === 'tool.loop.detected' && event.data.semanticTool === 'browser_docs_replace_text'))
})

test('singleton browser_docs_format edits keep one semantic repeat fingerprint', async t => {
  const { server, url, commands, logEvents } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000, maxRepeatedCalls: 2 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_format')
  const exec = { callId: 'c-docs-format-loop', signal: new AbortController().signal }
  const args = { edits: [{ text: 'x' }] }

  await assert.rejects(() => tool.execute(args, exec), /at least one formatting attribute/)
  await assert.rejects(() => tool.execute(args, exec), /at least one formatting attribute/)
  await assert.rejects(() => tool.execute(args, exec), /LOOP_DETECTED/)
  assert.equal(commands.length, 0)
  await waitFor(() => logEvents.some(event => event.type === 'tool.loop.detected' && event.data.semanticTool === 'browser_docs_format'))
})

test('partial and failed format_many results do not count as successful repeat progress', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'docs' || args.action !== 'format_many') return undefined
      const status = args.edits[0].text.startsWith('failed') ? 'failed' : 'partial'
      const verifiedCount = status === 'partial' ? 1 : 0
      return {
        ...DOCS_SET_FONT,
        docs: {
          action: 'format_many',
          status,
          editCount: args.edits.length,
          appliedCount: verifiedCount,
          attemptedCount: args.edits.length,
          verifiedCount,
          remainingCount: 0,
          verifiedBy: 'export',
          results: args.edits.map((_, index) => ({
            index,
            status: index < verifiedCount ? 'verified' : index === verifiedCount ? 'failed' : 'unverified',
          })),
          failure: { index: verifiedCount, code: 'DOCS_FORMAT_FAILED', message: 'not applied' },
        },
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000, maxRepeatedCalls: 1 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_format')
  const exec = { callId: 'c-docs-format-incomplete', signal: new AbortController().signal }

  for (const [index, status] of ['partial', 'failed'].entries()) {
    fake.listeners.get('agent/inbox/claimed')({ message: { id: `format-many-${status}`, content: [{ type: 'text', text: status }] }, turn: index + 1 })
    const args = status === 'partial'
      ? { edits: [{ text: 'partial-target', bold: true }, { text: 'missing', italic: true }] }
      : { edits: [{ text: 'failed-target', occurrence: 'first', bold: true }] }
    const incomplete = await tool.execute(args, exec)
    assert.match(incomplete.content[0].text, new RegExp(`docs.status=${status}`))
    await assert.rejects(() => tool.execute({ edits: [{ text: `${status}-other` }] }, exec), /at least one formatting attribute/)
    await assert.rejects(() => tool.execute(args, exec), /LOOP_DETECTED/)
  }
  assert.equal(commands.length, 2, 'the incomplete result is retried only once before the repeat guard stops it')
})

test('completed and already_applied Docs statuses alone do not prove measured repeat progress', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'docs' || args.action !== 'format_many') return undefined
      const status = args.edits[0].text.startsWith('already') ? 'already_applied' : 'completed'
      return {
        ...DOCS_SET_FONT,
        docs: {
          action: 'format_many',
          status,
          editCount: args.edits.length,
          appliedCount: args.edits.length,
          attemptedCount: args.edits.length,
          verifiedCount: args.edits.length,
          remainingCount: 0,
          verifiedBy: 'export',
          results: args.edits.map((_, index) => ({ index, status: 'verified' })),
        },
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000, maxRepeatedCalls: 1 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_format')
  const exec = { callId: 'c-docs-format-complete', signal: new AbortController().signal }

  for (const [index, status] of ['completed', 'already_applied'].entries()) {
    fake.listeners.get('agent/inbox/claimed')({ message: { id: `format-many-${status}`, content: [{ type: 'text', text: status }] }, turn: index + 1 })
    const args = { edits: [{ text: `${status}-target`, occurrence: 'first', bold: true }] }
    const first = await tool.execute(args, exec)
    assert.match(first.content[0].text, new RegExp(`docs.status=${status}`))
    assert.equal(browserEvidenceOutcome(first.structuredContent.browserEvidence).actionOk, true)
    assert.equal(browserEvidenceOutcome(first.structuredContent.browserEvidence).effectful, false)
    await assert.rejects(() => tool.execute({ edits: [{ text: `${status}-other` }] }, exec), /at least one formatting attribute/)
    await assert.rejects(() => tool.execute(args, exec), /LOOP_DETECTED/)
  }
  assert.equal(commands.length, 2, 'completed operations remain successful, but unknown change does not reset repeat fingerprints')
})

test('Docs failure circuit stops cascades and resets on a new turn or success', async t => {
  const failures = { docs: { code: 'DOCS_MATCH_NOT_UNIQUE', message: 'missing target' } }
  const { server, url, commands, logEvents } = await startFakeBridge({
    failures,
    respond: (op, args) => op === 'docs' ? {
      ...DOCS_SET_FONT,
      docs: {
        action: args.action,
        status: args.action === 'replace_many' ? 'completed' : 'removed_text',
        matchCount: 0,
        appliedCount: args.action === 'replace_many' ? args.edits.length : undefined,
        editCount: args.action === 'replace_many' ? args.edits.length : undefined,
        remainingCount: 0,
        verifiedBy: 'find-counter',
      },
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_replace')
  const exec = { callId: 'c-docs-circuit', signal: new AbortController().signal }
  let index = 0
  const attempt = () => tool.execute({ edits: [{ text: `target-${index++}`, replacement: '' }] }, exec)

  for (let i = 0; i < 3; i += 1) await assert.rejects(attempt, /missing target/)
  await assert.rejects(attempt, /DOCS_FAILURE_CIRCUIT.*Stop and report/)
  assert.equal(commands.length, 3)

  fake.listeners.get('agent/inbox/claimed')({ message: { content: [{ type: 'text', text: 'new turn' }] }, turn: 2 })
  for (let i = 0; i < 2; i += 1) await assert.rejects(attempt, /missing target/)
  failures.docs = undefined
  await attempt()
  failures.docs = { code: 'DOCS_MATCH_NOT_UNIQUE', message: 'missing target' }
  for (let i = 0; i < 3; i += 1) await assert.rejects(attempt, /missing target/)
  await assert.rejects(attempt, /DOCS_FAILURE_CIRCUIT/)
  assert.equal(commands.length, 9)
  await waitFor(() => logEvents.filter(event => event.type === 'docs.failure.circuit').length === 2)
})

test('H4: Google Docs canvas type result and tool description accurately state insertText does not replace selections', async t => {
  const { server, url } = await startFakeBridge({
    respond: op => op === 'type' ? {
      ...TYPE,
      changed: null,
      signals: [],
      typed: {
        chars: 25,
        mode: 'replace',
        submitted: false,
        method: 'trusted',
        canvasEditor: true,
        canvasEditorName: 'Google Docs',
        measured: 'none',
        pageChanged: null,
      },
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const typeTool = fake.tools.get('browser_type')
  assert.match(typeTool.description, /does not replace an active selection/u)
  assert.match(typeTool.description, /press Delete\/Backspace first/u)

  const value = await typeTool.execute(
    { text: 'replacement text in Docs' },
    { callId: 'c-h4-docs-type', signal: new AbortController().signal },
  )
  const text = value.content.map(block => block.text ?? '').join('\n')
  assert.match(text, /result: input dispatched to the canvas editor; document change is UNVERIFIED/)
  assert.match(text, /sent with Input\.insertText at the caret, not equation key events; it does not replace an active Docs canvas selection/u)
  assert.match(text, /press Delete\/Backspace first/u)
  assert.doesNotMatch(text, /delivered|applied|value now/)
})

test('Google Docs equation-toolbar type result says key events were sent and stays UNVERIFIED', async t => {
  const { server, url } = await startFakeBridge({
    respond: op => op === 'type' ? {
      ...TYPE,
      changed: null,
      signals: [],
      typed: {
        chars: 3,
        mode: 'replace',
        submitted: false,
        method: 'trusted',
        canvasEditor: true,
        canvasEditorName: 'Google Docs',
        equationKeys: true,
        measured: 'none',
        pageChanged: null,
      },
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const typeTool = fake.tools.get('browser_type')
  assert.match(typeTool.description, /confirmed equation input focus with enabled symbol controls uses individual key events/u)
  const value = await typeTool.execute(
    { text: 'x^2' },
    { callId: 'c-docs-equation-type', signal: new AbortController().signal },
  )
  const text = value.content.map(block => block.text ?? '').join('\n')
  assert.match(text, /document change is UNVERIFIED/)
  assert.match(text, /input focus and enabled equation controls indicated equation mode; text was sent as individual trusted key events, not Input\.insertText/u)
  assert.doesNotMatch(text, /insertText inserts at the caret/u)
})

test('browser_docs_table validates create merges/styles, builds styled HTML for OS staging, and keeps guidance/tool budgets', async t => {
  const { CORE_GUIDANCE, DOCS_MODE_GUIDANCE } = await import('../../lib/guidance.js')
  assert.ok(CORE_GUIDANCE.length + DOCS_MODE_GUIDANCE.length < 17_100, `combined guidance ${CORE_GUIDANCE.length + DOCS_MODE_GUIDANCE.length} >= 17100`)

  const staged = []
  const { server, url, commands } = await startFakeBridge({
    respond: (_op, reqArgs) => {
      if (reqArgs?.tableAction === 'create' && !reqArgs.osStaged) {
        return {
          op: 'docs',
          osTableStageNeeded: true,
          tableHtml: staged.at(-1)?.html ?? '<table style="border-collapse:collapse;width:100%"><tbody><tr><td colspan="2" style="border:1px solid #000000;padding:5px;vertical-align:top;background-color:#3f3f3f"><p style="margin:0;padding:0"><span style="font-weight:700;color:#ffffff">Header</span></p></td></tr></tbody></table>',
          tableText: 'Header',
        }
      }
      if (reqArgs?.tableAction === 'create' && reqArgs.osStaged) {
        return {
          op: 'docs',
          docs: { action: 'table', tableAction: 'create', status: 'completed', tableIndex: 1, verifiedCount: 3, cellCount: 3, verifiedBy: 'export' },
          tables: [],
          view: 'none',
        }
      }
      if (reqArgs?.tableAction === 'write') {
        return {
          op: 'docs',
          docs: { action: 'table', tableAction: 'write', status: 'completed', tableIndex: 1, verifiedCount: reqArgs.edits?.length ?? 1, cellCount: reqArgs.edits?.length ?? 1, verifiedBy: 'export' },
          tables: [],
          view: 'none',
        }
      }
      return undefined
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, {
    bridgeUrl: url,
    bridgeToken: 'test',
    requestTimeoutMs: 2_000,
    osClipboard: {
      isAvailable: () => true,
      preserve: async () => ({ preserved: true }),
      stageHtml: async (html, text) => { staged.push({ html, text }); return { staged: true } },
      restore: async () => true,
    },
  })
  t.after(() => fake.dispose())

  assert.equal(fake.tools.size, 35, 'armed Docs pack must retain all 35 available tools')
  const tool = fake.tools.get('browser_docs_table')
  const exec = { callId: 'c-table-styled', signal: new AbortController().signal }

  const res = await tool.execute({
    action: 'create',
    rows: 2,
    columns: 2,
    values: [['Header', ''], ['A', 'B']],
    merges: [{ row: 1, column: 1, colspan: 2 }],
    styles: [{ row: 1, cell_background: '#3F3F3F', bold: true, color: '#FFFFFF' }],
  }, exec)
  assert.match(res.content[0].text, /docs\.table\.create: completed/)
  assert.deepEqual(commands[0].args.merges, [{ row: 1, column: 1, rowspan: 1, colspan: 2 }])
  assert.deepEqual(commands[0].args.styles, [{ row: 1, bold: true, color: '#ffffff', cell_background: '#3f3f3f' }])

  // Unfocused side-panel fallback builds styled/merged HTML identically via buildDocsTableCreateHtml.
  let failPreserveOnce = true
  const { server: s2, url: u2 } = await startFakeBridge({
    failures: {
      get docs() {
        if (!failPreserveOnce) return undefined
        failPreserveOnce = false
        return { code: 'DOCS_CLIPBOARD_PRESERVE_FAILED', message: '[table-create-preserve] Document is not focused' }
      },
    },
    respond: (_op, reqArgs) => {
      if (reqArgs?.osStaged) {
        return { op: 'docs', docs: { action: 'table', tableAction: 'create', status: 'completed', tableIndex: 1, verifiedCount: 3, cellCount: 3, verifiedBy: 'export' }, tables: [], view: 'none' }
      }
      return undefined
    },
  })
  t.after(() => { for (const c of s2.clients) c.terminate(); s2.close() })
  const stagedUnfocused = []
  const fakeUnfocused = makeContext()
  apply(fakeUnfocused.ctx, {
    bridgeUrl: u2,
    bridgeToken: 'test',
    requestTimeoutMs: 2_000,
    osClipboard: {
      isAvailable: () => true,
      preserve: async () => ({ preserved: true }),
      stageHtml: async (html, text) => { stagedUnfocused.push({ html, text }); return { ok: true } },
      restore: async () => true,
    },
  })
  t.after(() => fakeUnfocused.dispose())
  await fakeUnfocused.tools.get('browser_docs_table').execute({
    action: 'create',
    rows: 2,
    columns: 2,
    values: [['Banner', ''], ['X', 'Y']],
    merges: [{ row: 1, column: 1, colspan: 2 }],
    styles: [{ row: 1, cell_background: '#3F3F3F', bold: true, color: '#FFFFFF', font: 'Arial', font_size: 12 }],
  }, exec)
  assert.match(stagedUnfocused[0].html, /colspan="2"/)
  assert.match(stagedUnfocused[0].html, /background-color:#3f3f3f/)
  assert.match(stagedUnfocused[0].html, /font-size:12pt/)

  const invalid = [
    { action: 'create', rows: 2, columns: 2, merges: [{ row: 1, column: 1 }] },
    { action: 'create', rows: 2, columns: 2, merges: [{ row: 1, column: 1, colspan: 2 }, { row: 1, column: 2, rowspan: 2 }] },
    { action: 'create', rows: 2, columns: 2, values: [['A', 'NonEmpty'], ['B', 'C']], merges: [{ row: 1, column: 1, colspan: 2 }] },
    { action: 'create', rows: 2, columns: 2, styles: [{ row: 1, rows: [1], bold: true }] },
    { action: 'create', rows: 2, columns: 2, styles: [{ row: 1 }] },
    { action: 'create', rows: 2, columns: 2, styles: [{ row: 1, font: 'x'.repeat(81) }] },
  ]
  for (const args of invalid) await assert.rejects(() => tool.execute(args, exec))
  await assert.rejects(
    () => tool.execute({
      action: 'create',
      rows: 3,
      columns: 4,
      values: [['Name', 'Value', 'Notes', 'Status'], ['Alpha', '10', 'First', 'Open'], ['Beta', '20', '', 'Closed']],
      merges: [{ row: 3, column: 3, colspan: 2 }],
    }, exec),
    /covers non-empty cell values\[2\]\[3\]; put merged text in the top-left cell values\[2\]\[2\] and leave covered cells ""/,
  )

  // buildDocsTableCreateHtml preserves double & leading/trailing spaces without altering single internal spaces.
  const spaced = buildDocsTableCreateHtml({
    rows: 1,
    columns: 2,
    values: [['RULE OF THUMB  ·  Change', '  lead single space  ']],
  })
  assert.match(spaced.html, /RULE OF THUMB &nbsp;· &nbsp;Change/)
  assert.match(spaced.html, /&nbsp;&nbsp;lead single space&nbsp;&nbsp;/)
  assert.equal(spaced.html.includes('single&nbsp;space'), false)

  // Sharper actionable validation messages for common call_ schema mistakes.
  await assert.rejects(() => tool.execute({ action: 'create', row: 3, columns: 2 }, exec), /create uses "rows" \(row count\), not "row"/)
  await assert.rejects(() => tool.execute({ action: 'delete_rows', table: 1, row: 2 }, exec), /delete_rows uses "rows"/)
  await assert.rejects(() => tool.execute({ action: 'delete_columns', table: 1, column: 2 }, exec), /delete_columns uses "columns"/)
  await assert.rejects(() => tool.execute({ action: 'write', table: 1, row: 1, edits: [{ column: 1, value: 'x' }] }, exec), /write places "row"\/"column" inside edits\[\] objects/)
  const repairedWrite = await tool.execute({ action: 'write', table: 1, row: 1, edits: [{ row: 1, column: 1, value: 'x' }] }, exec)
  assert.match(repairedWrite.content[0].text, /note: ignored redundant top-level row/)
  await assert.rejects(() => tool.execute({ action: 'format', table: 1, column: 1, edits: [{ row: 1, bold: true }] }, exec), /format places "row"\/"column" inside edits\[\] objects/)
})

test('docsTableContent compacts completed results and unchanged format grids while preserving partial failure details', async t => {
  let mode = 'completed_format'
  const { server, url } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'docs' || args.action !== 'table') return undefined
      const sampleTable = [{
        index: 1,
        rows: 2,
        columns: 2,
        cells: [
          [{ value: 'H1', rowspan: 1, colspan: 1, background: '#1f3d33' }, { value: 'H2', rowspan: 1, colspan: 1, background: '#1f3d33' }],
          [{ value: 'D1', rowspan: 1, colspan: 1 }, { value: 'D2', rowspan: 1, colspan: 1 }],
        ],
      }]
      if (mode === 'completed_format') {
        return {
          op: 'docs',
          view: 'none',
          docs: {
            action: 'table',
            tableAction: 'format',
            status: 'completed',
            verifiedBy: 'export',
            editCount: 2,
            attemptedCount: 2,
            verifiedCount: 2,
            results: [
              { index: 0, row: 1, column: 1, status: 'applied', verifiedBy: 'export' },
              { index: 1, row: 1, column: 2, status: 'applied', verifiedBy: 'export' },
            ],
          },
          tables: sampleTable,
        }
      }
      if (mode === 'partial_format') {
        return {
          op: 'docs',
          view: 'none',
          docs: {
            action: 'table',
            tableAction: 'format',
            status: 'partial',
            verifiedBy: 'export',
            editCount: 5,
            attemptedCount: 3,
            verifiedCount: 2,
            results: [
              { index: 0, row: 1, column: 1, status: 'applied', verifiedBy: 'export' },
              { index: 1, row: 1, column: 2, status: 'completed', verifiedBy: 'export' },
              { index: 2, row: 2, column: 1, status: 'failed', error: { code: 'DOCS_TABLE_VERIFY_FAILED', message: 'mismatch' } },
              { index: 3, row: 2, column: 2, status: 'unattempted' },
              { index: 4, row: 2, column: 3, status: 'unattempted' },
            ],
            failure: { index: 2, row: 2, column: 1, code: 'DOCS_TABLE_VERIFY_FAILED', message: 'mismatch', mutationPossible: true },
          },
          tables: sampleTable,
        }
      }
      if (mode === 'expanded_format') {
        return {
          op: 'docs', view: 'none',
          docs: {
            action: 'table', tableAction: 'format', tableIndex: 6, status: 'partial',
            editCount: 16, attemptedCount: 14, verifiedCount: 13,
            targets: [
              ...Array.from({ length: 13 }, () => ({ row: 1, column: 1, paragraph: 1 })),
              { row: 5, column: 3, paragraph: 2 },
              { row: 5, column: 3 },
              { row: 5, column: 4 },
            ],
            results: [
              ...Array.from({ length: 13 }, (_, index) => ({ index, status: 'completed', phase: 'text' })),
              { index: 13, status: 'failed', phase: 'text', error: { code: 'DOCS_WAIT_TIMEOUT', message: 'focus lost' } },
              { index: 0, status: 'unattempted', phase: 'cell_background', results: [{ attribute: 'cell_background', value: '#cccccc' }] },
              { index: 1, status: 'unattempted', phase: 'cell_background' },
            ],
          },
        }
      }
      return {
        op: 'docs',
        view: 'none',
        docs: {
          action: 'table',
          tableAction: 'write',
          status: 'completed',
          verifiedBy: 'export',
          editCount: 1,
          appliedCount: 1,
          alreadyAppliedCount: 0,
          verifiedCount: 1,
          results: [{ index: 0, row: 2, column: 1, status: 'applied', verifiedBy: 'export' }],
        },
        tables: sampleTable,
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_table')
  const exec = { callId: 'c-table-compact', signal: new AbortController().signal }

  // 1) Completed format: no docs.results= dump and no repeated full cell grid.
  mode = 'completed_format'
  const fmtDone = await tool.execute({ action: 'format', table: 1, edits: [{ row: 1, cell_background: '#1f3d33' }] }, exec)
  const fmtText = fmtDone.content[0].text
  assert.doesNotMatch(fmtText, /docs\.results=/)
  assert.match(fmtText, /TABLE 1: 2 rows × 2 columns \(text\/structure unchanged; use action:"read" to inspect cells\)/)
  assert.doesNotMatch(fmtText, /r1: "H1"/)

  // 2) Partial format keeps failed/unattempted addresses and the full grid.
  mode = 'partial_format'
  const fmtPartial = await tool.execute({ action: 'format', table: 1, edits: [{ row: 1, cell_background: '#1f3d33' }] }, exec)
  const partialText = fmtPartial.content[0].text
  assert.match(partialText, /verified edits omitted: 2 of 5/)
  assert.doesNotMatch(partialText, /unattempted edits omitted/)
  const resultsMatch = partialText.match(/^docs\.results=(.+)$/m)
  assert.ok(resultsMatch, 'partial format must include failed docs.results')
  const parsedRemaining = JSON.parse(resultsMatch[1])
  assert.equal(parsedRemaining.length, 3)
  assert.equal(parsedRemaining[0].status, 'failed')
  assert.equal(parsedRemaining[0].table, 1)
  assert.deepEqual(parsedRemaining.slice(1), [
    { index: 3, table: 1, row: 2, column: 2, status: 'unattempted' },
    { index: 4, table: 1, row: 2, column: 3, status: 'unattempted' },
  ])
  assert.match(partialText, /r1: "H1" \[background #1f3d33\]/)

  mode = 'expanded_format'
  const expanded = await tool.execute({ action: 'format', table: 6, edits: [{ font_size: 12, cell_background: '#cccccc' }] }, exec)
  const remaining = JSON.parse(expanded.content[0].text.match(/^docs\.results=(.+)$/m)[1])
  assert.deepEqual(remaining, [
    { index: 13, table: 6, row: 5, column: 3, paragraph: 2, phase: 'text', status: 'failed', error: { code: 'DOCS_WAIT_TIMEOUT', message: 'focus lost' } },
    { index: 0, table: 6, row: 5, column: 3, phase: 'cell_background', status: 'unattempted' },
    { index: 1, table: 6, row: 5, column: 4, phase: 'cell_background', status: 'unattempted' },
  ])

  // 3) Completed write: omits docs.results= but keeps updated TABLE grid.
  mode = 'completed_write'
  const writeDone = await tool.execute({ action: 'write', table: 1, edits: [{ row: 2, column: 1, value: 'D1' }] }, exec)
  const writeText = writeDone.content[0].text
  assert.doesNotMatch(writeText, /docs\.results=/)
  assert.match(writeText, /r2: "D1" \| "D2"/)
})

test('S3a provider validates and forwards anchored insert args on browser_docs_write and browser_docs_table create', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: command => {
      if (command.args?.action === 'write') {
        return {
          op: 'docs',
          view: 'none',
          screenshotSkipped: true,
          docs: { action: 'write', status: 'completed', blockCount: 1, attemptedCount: 1, verifiedCount: 1, verifiedBy: 'export', outline: 'P: Added' },
        }
      }
      return {
        op: 'docs',
        view: 'none',
        screenshotSkipped: true,
        docs: { action: 'table', tableAction: 'create', status: 'completed', cellCount: 4, verifiedCount: 4, tableIndex: 1, verifiedBy: 'export' },
        tables: [{ index: 1, rows: 2, columns: 2, cells: [[{ value: 'A', rowspan: 1, colspan: 1 }, { value: 'B', rowspan: 1, colspan: 1 }], [{ value: 'C', rowspan: 1, colspan: 1 }, { value: 'D', rowspan: 1, colspan: 1 }]] }],
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const exec = { callId: 'c-s3a', signal: new AbortController().signal }
  const writeTool = fake.tools.get('browser_docs_write')
  const tableTool = fake.tools.get('browser_docs_table')
  const validateWrite = new Ajv({ allErrors: true }).compile(writeTool.parameters)
  const validateTable = new Ajv({ allErrors: true }).compile(tableTool.parameters)

  assert.equal(validateWrite({ after_text: 'Intro', occurrence: 2, blocks: [{ text: 'Added' }] }), true)
  assert.equal(validateWrite({ after_text: 'A', before_text: 'B', blocks: [{ text: 'Added' }] }), false)
  assert.equal(validateTable({ action: 'create', before_text: 'Summary', occurrence: 'last', rows: 2, columns: 2 }), true)
  assert.equal(validateTable({ action: 'create', after_text: 'A', before_text: 'B', rows: 2, columns: 2 }), false)

  await writeTool.execute({ after_text: 'Intro', occurrence: 2, blocks: [{ text: 'Added' }] }, exec)
  assert.deepEqual(commands.at(-1).args, { action: 'write', blocks: [{ text: 'Added' }], after_text: 'Intro', occurrence: 2 })

  await tableTool.execute({ action: 'create', before_text: 'Summary', occurrence: 'last', rows: 2, columns: 2 }, exec)
  assert.equal(commands.at(-1).args.before_text, 'Summary')
  assert.equal(commands.at(-1).args.occurrence, 'last')

  // Rejections before bridge traffic
  const beforeCount = commands.length
  await assert.rejects(() => writeTool.execute({ after_text: 'A', before_text: 'B', blocks: [{ text: 'X' }] }, exec), /both after_text and before_text/)
  await assert.rejects(() => writeTool.execute({ occurrence: 1, blocks: [{ text: 'X' }] }, exec), /occurrence requires after_text or before_text/)
  await assert.rejects(() => writeTool.execute({ after_text: 'a\nb', blocks: [{ text: 'X' }] }, exec), /single-line/)
  await assert.rejects(() => tableTool.execute({ action: 'create', after_text: 'A', before_text: 'B', rows: 2, columns: 2 }, exec), /both after_text and before_text/)
  await assert.rejects(() => tableTool.execute({ action: 'create', occurrence: 'first', rows: 2, columns: 2 }, exec), /occurrence requires after_text or before_text/)
  assert.equal(commands.length, beforeCount, 'invalid anchor args never hit bridge')
})

test('S3b browser_docs_format routes strikethrough, superscript, subscript, align, and link to format_many and rejects unsafe links', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: () => ({
      op: 'docs',
      view: 'none',
      screenshotSkipped: true,
      docs: { action: 'format_many', status: 'completed', editCount: 1, attemptedCount: 1, appliedCount: 1, verifiedCount: 1, remainingCount: 0, verifiedBy: 'export', results: [{ index: 0, status: 'verified' }] },
    }),
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const tool = fake.tools.get('browser_docs_format')
  const exec = { callId: 'c-s3b', signal: new AbortController().signal }

  // Even a single edit with link / strikethrough / align routes to format_many (export-verified)
  await tool.execute({ edits: [{ text: 'OpenAI', link: ' https://example.com/docs ' }] }, exec)
  assert.equal(commands.at(-1).args.action, 'format_many')
  assert.deepEqual(commands.at(-1).args.edits, [{ text: 'OpenAI', link: 'https://example.com/docs' }])

  await tool.execute({ edits: [{ text: 'x', strikethrough: true, superscript: true, align: 'center' }] }, exec)
  assert.equal(commands.at(-1).args.action, 'format_many')
  assert.deepEqual(commands.at(-1).args.edits, [{ text: 'x', strikethrough: true, superscript: true, align: 'center' }])

  await tool.execute({ edits: [{ text: 'bookmark', link: '#bookmark=id.abc123' }] }, exec)
  assert.equal(commands.at(-1).args.edits[0].link, '#bookmark=id.abc123')

  const beforeReject = commands.length
  await assert.rejects(() => tool.execute({ edits: [{ text: 'bad', link: 'javascript:alert(1)' }] }, exec), /valid http\(s\)/)
  await assert.rejects(() => tool.execute({ edits: [{ text: 'bad', superscript: true, subscript: true }] }, exec), /both superscript and subscript/)
  await assert.rejects(() => tool.execute({ edits: [{ text: 'bad', align: 'middle' }] }, exec), /align must be one of/)
  assert.equal(commands.length, beforeReject, 'invalid S3b format args never hit bridge')
})

test('S3c browser_docs_write validates and forwards horizontal_line blocks', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: () => ({
      op: 'docs',
      view: 'none',
      screenshotSkipped: true,
      docs: { action: 'write', status: 'completed', blockCount: 3, attemptedCount: 3, verifiedCount: 3, verifiedBy: 'export', outline: 'P: Above\n— horizontal line —\nP: Below' },
    }),
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const tool = fake.tools.get('browser_docs_write')
  const exec = { callId: 'c-s3c', signal: new AbortController().signal }
  await tool.execute({ blocks: [{ text: 'Above' }, { horizontal_line: true }, { text: 'Below' }] }, exec)
  assert.deepEqual(commands.at(-1).args, { action: 'write', blocks: [{ text: 'Above' }, { horizontal_line: true }, { text: 'Below' }] })

  const beforeReject = commands.length
  await assert.rejects(() => tool.execute({ blocks: [{ horizontal_line: false }] }, exec), /horizontal_line must be true/)
  await assert.rejects(() => tool.execute({ blocks: [{ horizontal_line: true, bold: true }] }, exec), /horizontal_line cannot have text, list, or formatting attributes/)
  await assert.rejects(() => tool.execute({ blocks: [{ horizontal_line: true, text: 'x' }] }, exec), /both "text" and "horizontal_line:true"/)
  assert.equal(commands.length, beforeReject)
})

function toolSchemaPayload(tools) {
  return [...tools.values()].map(tool => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    output: tool.output,
  }))
}

test('ordinary provider startup omits all eight Docs schemas without changing the Docs pack', async t => {
  const ordinaryBridge = await startFakeBridge({ docsMode: false })
  t.after(() => {
    for (const client of ordinaryBridge.server.clients) client.terminate()
    ordinaryBridge.server.close()
  })
  const ordinary = makeContext()
  applyProvider(ordinary.ctx, { bridgeUrl: ordinaryBridge.url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => ordinary.dispose())
  await waitFor(() => ordinaryBridge.server.clients.size > 0)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(ordinary.tools.size, 27)
  assert.ok([...ordinary.tools.keys()].every(name => !name.startsWith('browser_docs_')))

  const docsBridge = await startFakeBridge()
  t.after(() => {
    for (const client of docsBridge.server.clients) client.terminate()
    docsBridge.server.close()
  })
  const docs = makeContext()
  apply(docs.ctx, { bridgeUrl: docsBridge.url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => docs.dispose())
  await waitFor(() => docs.tools.has('browser_docs_read'))
  assert.equal(docs.tools.size, 35)
  assert.equal(docs.tools.get('browser_docs_read').isConcurrencySafe(), true)

  const ordinaryChars = JSON.stringify(toolSchemaPayload(ordinary.tools)).length
  const allChars = JSON.stringify(toolSchemaPayload(docs.tools)).length
  const docsChars = JSON.stringify(toolSchemaPayload(new Map([...docs.tools].filter(([name]) => name.startsWith('browser_docs_'))))).length
  assert.equal(allChars - ordinaryChars, docsChars - 1)
  assert.ok(1 - ordinaryChars / allChars > 0.25, `expected >25% schema reduction, got ${ordinaryChars}/${allChars}`)
})

test('Docs tools arm from trusted mid-session results and survive retries and compaction but not a new ordinary session', async t => {
  const docTab = { id: 7, title: 'Doc', url: 'https://docs.google.com/document/d/abc123/edit' }
  const { server, url } = await startFakeBridge({
    docsMode: false,
    respond: op => {
      if (op === 'navigate') return { ...NAVIGATE, tab: docTab, navigated: { fromUrl: 'https://example.test', toUrl: docTab.url, timedOut: false } }
      if (op === 'read_text') return { ...READ_TEXT, text: 'https://docs.google.com/document/d/abc123/edit is only page text' }
      return undefined
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  applyProvider(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const session = { id: 'lazy-docs-session', surface: { nodes: [] }, append: () => {} }
  const agent = { session, steer: () => {} }
  const claimed = fake.listeners.get('agent/inbox/claimed')
  const request = fake.listeners.get('agent/request')
  claimed({ agent, message: { id: 'u1', content: [{ type: 'text', text: 'read the page' }] }, turn: 1 })
  await request({ agent, turn: 1 }, async () => ({}))
  assert.equal(fake.tools.size, 27)
  const exec = { agent, callId: 'plain-read', signal: new AbortController().signal }
  await fake.tools.get('browser_read_text').execute({}, exec)
  assert.equal(fake.tools.size, 27, 'a Docs URL in page text is not an arming signal')

  await fake.tools.get('browser_navigate').execute({ url: docTab.url }, { ...exec, callId: 'docs-nav' })
  await waitFor(() => fake.tools.has('browser_docs_read'))
  assert.equal(fake.tools.size, 35)
  claimed({ agent, message: { id: 'retry', source: { kind: 'agent-notice' }, content: [{ type: 'text', text: 'continue' }] }, turn: 1 })
  await request({ agent, turn: 1 }, async () => ({}))
  assert.equal(fake.tools.size, 35, 'same-turn retry keeps the pack armed')

  fake.listeners.get('session/event')(session, { type: 'compaction/summary', data: {} })
  assert.equal(fake.tools.size, 35, 'compaction synchronously re-arms from the trusted Docs URL')

  const nextSession = { id: 'ordinary-new-chat', surface: { nodes: [] }, append: () => {} }
  const nextAgent = { session: nextSession, steer: () => {} }
  claimed({ agent: nextAgent, message: { id: 'u2', content: [{ type: 'text', text: 'hello' }] }, turn: 2 })
  await request({ agent: nextAgent, turn: 2 }, async () => ({}))
  assert.equal(nextSession.id, 'ordinary-new-chat')
  assert.equal(fake.tools.size, 27)
})

test('browser_docs_read renders executor notes before the document content', async t => {
  const { server, url } = await startFakeBridge({
    respond: (op, args) => op === 'docs' && args.action === 'read' ? {
      op: 'docs',
      docs: {
        action: 'read', status: 'completed', format: args.format, chars: 12, returned: 12,
        offset: 0, nextOffset: null, truncated: false,
        notes: [
          'checklist state read from the Markdown export: 1 of 1 checkbox item(s) matched this document\'s list items and are marked ☑/☐ below',
          '   ',
          42,
        ],
        content: '☑ one', verifiedBy: 'export',
      },
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_docs_read')
  const result = await tool.execute({ format: 'outline' }, { callId: 'c-docs-notes', signal: new AbortController().signal })
  const text = result.content[0].text
  assert.match(text, /note: checklist state read from the Markdown export/u)
  assert.equal(text.match(/^note: /gmu).length, 1, 'blank and non-string notes must be dropped')
  assert.ok(text.indexOf('note: checklist') < text.indexOf('--- document content ---'))
})
