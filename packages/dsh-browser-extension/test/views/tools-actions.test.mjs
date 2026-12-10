import test from 'node:test'
import assert from 'node:assert/strict'
import Ajv from 'ajv'
import { browserResultEvidence } from '../../lib/repeat-guards.js'
import {
  apply, CLICK, CLICK_AT, CLICK_AT_OFFSCREEN, CLICK_AT_OFFSCREEN_SINGLE,
  CLICK_SCROLLED, CLICK_SCROLLED_SMALL, FIND, makeContext, PLACES,
  READ_TEXT, SCROLL, SELECT_RANGE, SNAPSHOT, startFakeBridge, TYPE,
  WAIT_FOR, WAIT_FOR_TIMEOUT, waitFor,
} from '../provider-harness.mjs'

test('scroll tool returns metadata and an image block', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  await waitFor(() => server.clients.size > 0)
  const definition = fake.tools.get('browser_scroll')
  const value = await definition.execute({ direction: 'down' }, { callId: 'call-1', signal: new AbortController().signal })
  assert.equal(value.content.length, 2)
  assert.equal(value.content[0].type, 'text')
  assert.match(value.content[0].text, /tab 7 "Fixture"/)
  assert.match(value.content[0].text, /scroll document y=612\/2400/)
  assert.equal(value.content[1].type, 'image')
  assert.equal(value.content[1].mimeType, 'image/jpeg')
  assert.equal(value.content[1].data, 'AAAA')
})

test('trusted wheel formatting is generic across view modes and preserves evidence', async t => {
  let raw
  const { server, url, commands } = await startFakeBridge({ respond: () => raw })
  t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_scroll')
  for (const view of ['full', 'compact', 'none']) {
    for (const wheel of [true, false, undefined]) {
      raw = { ...SNAPSHOT, op: 'scroll', view, wheel, moved: { dx: 0, dy: 0 }, changed: null, observed: 'unknown' }
      const args = { direction: 'down', amount_px: 100 + commands.length, view }
      const value = await tool.execute(args, { callId: `wheel-${view}-${wheel}`, signal: new AbortController().signal })
      const text = value.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      assert.doesNotMatch(text, /canvas app/)
      if (wheel === true) assert.match(text, /trusted wheel (?:fallback|event)/)
      else assert.doesNotMatch(text, /trusted wheel/)
      assert.equal(value.content.filter(block => block.type === 'image').length, view === 'full' ? 1 : 0)
      assert.deepEqual(value.structuredContent.browserEvidence, browserResultEvidence(raw))
      assert.deepEqual(tool.output.presentationMeta(args, value), { browserEvidence: browserResultEvidence(raw) })
      assert.deepEqual(commands.at(-1), { op: 'scroll', args })
    }
  }
})

test('tabs tool returns a readable list without an image', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  await waitFor(() => server.clients.size > 0)
  const definition = fake.tools.get('browser_tabs')
  const value = await definition.execute({}, { callId: 'call-2', signal: new AbortController().signal })
  assert.equal(value.content.length, 1)
  assert.match(value.content[0].text, /\[7\] "Fixture"/)
  assert.match(value.content[0].text, /\[8\] "Second Tab"/)
})

test('places returns exact personal destinations and validates filters before bridge access', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  await waitFor(() => server.clients.size > 0)
  const tool = fake.tools.get('browser_places')
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['limit', 'query', 'sources'])
  assert.equal(tool.parameters.properties.limit.maximum, 20)
  assert.equal(tool.isConcurrencySafe(), true)
  const exec = { callId: 'call-places', signal: new AbortController().signal }
  const value = await tool.execute({ query: ' project ', sources: ['shortcuts', 'bookmarks', 'history'], limit: 2 }, exec)
  assert.deepEqual(commands.at(-1), {
    op: 'places.search',
    args: { query: 'project', sources: ['shortcuts', 'bookmarks', 'history'], limit: 2 },
  })
  assert.equal(value.content.length, 1)
  assert.match(value.content[0].text, /3 personal place\(s\) matching "project"/)
  assert.match(value.content[0].text, /\[shortcuts\] "Project board" https:\/\/example\.test\/board/)
  assert.match(value.content[0].text, /\[bookmarks\] "Saved project".*added 2023-11-14T22:13:20\.000Z/)
  assert.match(value.content[0].text, /\[history\] "Recent project".*12 visits, last visited/)
  assert.match(value.content[0].text, /pass its exact URL to browser_navigate/)
  assert.doesNotMatch(value.content[0].text, /web search/)

  await tool.execute({}, exec)
  assert.deepEqual(commands.at(-1), { op: 'places.search', args: {} })
  const beforeInvalid = commands.length
  const invalid = [
    { query: 4 },
    { query: 'x'.repeat(201) },
    { sources: [] },
    { sources: ['history', 'history'] },
    { sources: ['web'] },
    { limit: 0 },
    { limit: 21 },
    { limit: 1.5 },
  ]
  for (const args of invalid) await assert.rejects(() => tool.execute(args, exec), /browser_places/)
  assert.equal(commands.length, beforeInvalid, 'invalid calls never reach the extension')
})

test('places empty results explicitly forbid URL guessing', async t => {
  const { server, url } = await startFakeBridge({
    respond: op => op === 'places.search' ? { ...PLACES, places: [], counts: { shortcuts: 0, bookmarks: 0, history: 0 } } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)
  const result = await fake.tools.get('browser_places').execute({}, { callId: 'call-places-empty', signal: new AbortController().signal })
  assert.match(result.content[0].text, /0 personal place\(s\)/)
  assert.match(result.content[0].text, /No matching destination was found/)
  assert.match(result.content[0].text, /do not guess a URL/)
  assert.match(result.content[0].text, /public destination.*web search/)
  assert.match(result.content[0].text, /[Pp]rivate.*refine.*ask the user/)
  assert.match(result.content[0].text, /do not guess a URL or a private destination/)
})

test('browser_table validates, routes semantic edits, and formats table readback without an image', async t => {
  const table = {
    index: 1,
    headers: ['Dye', 'Dye Distance'],
    rows: [{ label: '1', cells: [{ value: 'Pink', editable: true }, { value: '0.7', editable: true }] }],
  }
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'table') return undefined
      if (args.action === 'read') return { op: 'table', view: 'none', table: { action: 'read', status: 'completed', count: 1 }, tables: [table] }
      return {
        op: 'table',
        view: 'none',
        table: {
          action: 'write', status: 'completed', index: 1, editCount: 1, verifiedCount: 1, appliedCount: 1, alreadyAppliedCount: 0,
          results: [{ row: 1, column: 2, status: 'applied', after: '0.7' }],
        },
        tables: [table],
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
  const tool = fake.tools.get('browser_table')
  const exec = { callId: 'table-call', signal: new AbortController().signal }

  const read = await tool.execute({ action: 'read' }, exec)
  assert.equal(read.content.length, 1)
  assert.match(read.content[0].text, /TABLE 1: 1 rows/)
  assert.match(read.content[0].text, /Dye="Pink"/)
  assert.deepEqual(commands.at(-1), { op: 'table', args: { action: 'read' } })

  const write = await tool.execute({ action: 'write', edits: [{ row: 1, column: '  Dye   Distance  ', value: '0.7' }] }, exec)
  assert.match(write.content[0].text, /table 1 write: completed · 1\/1 verified/)
  assert.match(write.content[0].text, /row 1, column 2: applied = "0.7"/)
  assert.match(write.content[0].text, /server persistence is not implied/)
  assert.deepEqual(commands.at(-1), { op: 'table', args: { action: 'write', edits: [{ row: 1, column: 'Dye Distance', value: '0.7' }] } })

  const before = commands.length
  const invalid = [
    {},
    { action: 'read', edits: [{ row: 1, column: 1, value: 'x' }] },
    { action: 'write', edits: [] },
    { action: 'write', edits: [{ row: 0, column: 1, value: 'x' }] },
    { action: 'write', edits: [{ row: 1, column: 1, value: 'two\nlines' }] },
  ]
  for (const args of invalid) await assert.rejects(() => tool.execute(args, exec), /browser_table/)
  assert.equal(commands.length, before)
})


test('read_text returns text without an image block', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_read_text')
  const result = await definition.execute({ scope: 'page' }, { callId: 'c1', signal: new AbortController().signal })
  assert.equal(result.content.length, 1)
  assert.equal(result.content[0].type, 'text')
  assert.match(result.content[0].text, /ALPHA-MARKER/)
  assert.match(result.content[0].text, /next_offset 24/)
})

test('read_text query validation, forwarding, and empty-match output preserve read-only semantics', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => op === 'read_text' ? {
      ...READ_TEXT, text: '', totalChars: 0, nextOffset: null, truncated: false,
      query: args.query, any: args.any ?? false, matchCount: 0,
    } : undefined,
  })
  t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test' })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_read_text')
  const exec = { callId: 'read-query', signal: new AbortController().signal }
  const result = await tool.execute({ query: ' North  USD[42] ', any: true, max_chars: 500 }, exec)
  assert.deepEqual(commands.at(-1), { op: 'read_text', args: { scope: 'page', query: 'North USD[42]', any: true, max_chars: 500 } })
  assert.equal(result.content.length, 1)
  assert.match(result.content[0].text, /filtered.*query="North USD\[42\]".*any.*0 matching lines/)
  assert.match(result.content[0].text, /no matching lines/)
  assert.doesNotMatch(result.content[0].text, /no rendered text found/)
  const before = commands.length
  for (const args of [{ query: '' }, { query: ' ' }, { query: 123 }, { query: 'x'.repeat(201) }, { query: 'x', any: 'true' }, { any: false }]) {
    await assert.rejects(() => tool.execute(args, exec), /query|any/)
  }
  assert.equal(commands.length, before, 'invalid queries never reach the bridge')
})

test('read_text incomplete extraction qualifies totals and empty matches', async t => {
  const { server, url } = await startFakeBridge({
    respond: op => op === 'read_text' ? {
      ...READ_TEXT, text: '', totalChars: 0, nextOffset: null, truncated: false,
      query: 'missing', any: false, matchCount: 0, deepText: true,
      readIncomplete: true, readWarnings: ['inaccessible-frame', 'scan-limit'],
    } : undefined,
  })
  t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test' })
  t.after(() => fake.dispose())
  const result = await fake.tools.get('browser_read_text').execute({ query: 'missing' }, { callId: 'incomplete', signal: new AbortController().signal })
  assert.equal(result.content.length, 1)
  assert.match(result.content[0].text, /incomplete read: inaccessible-frame, scan-limit/)
  assert.match(result.content[0].text, /extracted text only, not the entire page/)
  assert.match(result.content[0].text, /closed shadow roots are not inspected/)
})

test('find validates arguments, returns bounded matches, and reveals with one fresh view', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_find')
  const exec = { callId: 'find-search', signal: new AbortController().signal }
  const search = await tool.execute({ query: '  silver\n key  ' }, exec)
  assert.equal(search.content.length, 1)
  assert.match(search.content[0].text, /2 rendered match/)
  assert.match(search.content[0].text, /#2 .*accessible-name.*label 6/)
  assert.match(search.content[0].text, /view: skipped — text-only search/)
  assert.deepEqual(commands.at(-1), { op: 'find', args: { query: 'silver key' } })

  const revealed = await tool.execute({ query: 'silver key', occurrence: 2, reveal: true }, { ...exec, callId: 'find-reveal' })
  assert.ok(revealed.content.some(block => block.type === 'image'))
  assert.match(revealed.content[0].text, /showing occurrence 2/)
  assert.match(revealed.content[0].text, /no focus, selection, click, or edit/)
  assert.deepEqual(commands.at(-1), { op: 'find', args: { query: 'silver key', occurrence: 2, reveal: true } })

  // A digit string is forwarded as the number the executor requires.
  await tool.execute({ query: 'silver key', occurrence: '2', reveal: true }, { ...exec, callId: 'find-reveal-string' })
  assert.deepEqual(commands.at(-1), { op: 'find', args: { query: 'silver key', occurrence: 2, reveal: true } })
  await assert.rejects(() => tool.execute({ query: 'key', occurrence: 'all' }, exec), /got "all"\)\. Omit occurrence to list every match/)

  const before = commands.length
  const invalid = [
    {}, { query: ' ' }, { query: 'x'.repeat(201) }, { query: 'key', occurrence: 0 },
    { query: 'key', occurrence: 'all' }, { query: 'key', occurrence: '2.0' }, { query: 'key', occurrence: [2] },
    { query: 'key', reveal: 'yes' }, { query: 'key', surprise: true },
  ]
  for (const args of invalid) await assert.rejects(() => tool.execute(args, exec), /browser_find/)
  assert.equal(commands.length, before)
})

test('switch_tab accepts a query and rejects an empty target', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_switch_tab')
  const exec = { callId: 'c2', signal: new AbortController().signal }
  await assert.rejects(() => tool.execute({}, exec), /requires tab_id or query/)
  const result = await tool.execute({ query: 'fixture' }, { callId: 'c3', signal: new AbortController().signal })
  assert.ok(result.content.some(block => block.type === 'image'))
})

test('a re-resolved stale label is reported to the model', async t => {
  const reResolved = { from: 3, to: 117, tag: 'button', role: 'button', text: 'Sign in', frame: 0 }
  const { server, url } = await startFakeBridge({
    respond: (op, args) => op === 'click' && args.label === 3 ? { ...CLICK, clicked: { ...CLICK.clicked, label: 117 }, reResolved, signals: ['dom-mutations:2', 'label-re-resolved:3->117'] } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const value = await fake.tools.get('browser_click').execute({ label: 3 }, { callId: 'c-reresolve', signal: new AbortController().signal })
  const text = value.content.map(block => block.text ?? '').join('\n')
  // The model must learn that its label map moved, or it keeps re-aiming at the
  // id that no longer exists.
  assert.match(text, /note: label 3 was stale/)
  assert.match(text, /button "Sign in"/)
  assert.match(text, /re-resolved it to label 117/)
  assert.match(text, /use 117 from here/)
  // The ordinary path carries no note.
  const plain = await fake.tools.get('browser_click').execute({ label: 117 }, { callId: 'c-plain', signal: new AbortController().signal })
  assert.doesNotMatch(plain.content.map(block => block.text ?? '').join('\n'), /re-resolved/)
})

test('click tool reports the target and the resulting view', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_click')
  const value = await definition.execute({ label: 3 }, { callId: 'c-click', signal: new AbortController().signal })
  assert.equal(value.content[0].type, 'text')
  assert.match(value.content[0].text, /clicked label 3: button "Sign in"/)
  assert.match(value.content[0].text, /result: changed \(dom-mutations:2\)/)
  assert.match(value.content[0].text, /labels \(click by number\): 2/)
  assert.equal(value.content[1].type, 'image')
  await assert.rejects(
    () => definition.execute({ label: 0 }, { callId: 'c-bad', signal: new AbortController().signal }),
    /positive integer label/,
  )
})

test('click results do not describe unmeasured canvas pixels as unchanged', async t => {
  const { server, url } = await startFakeBridge({ respond: () => ({ ...CLICK, changed: null, observed: 'unknown', signals: [] }) })
  t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const value = await fake.tools.get('browser_click').execute({ label: 3 }, { callId: 'canvas-click', signal: new AbortController().signal })
  assert.match(value.content[0].text, /UNVERIFIED/)
  assert.doesNotMatch(value.content[0].text, /NO VISIBLE CHANGE/)
})

test('browser_click and batch accept bounded repeat 1..20, format completed counts, and reject invalid counts', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (_op, args) => {
      if (args.actions) {
        return {
          ...CLICK,
          op: 'batch',
          batch: {
            total: 1,
            executed: 1,
            succeeded: 1,
            stoppedEarly: false,
            elapsedMs: 40,
          },
          actions: [{
            index: 1,
            op: 'click',
            ok: true,
            changed: true,
            clicksCompleted: args.actions[0].args.repeat,
            repeatRequested: args.actions[0].args.repeat,
          }],
        }
      }
      if (args.repeat === 5 && args.label === 9) {
        return { ...CLICK, clicksCompleted: 2, repeatRequested: 5, repeatStoppedReason: 'DISABLED' }
      }
      return {
        ...CLICK,
        ...(args.repeat ? { clicksCompleted: args.repeat, repeatRequested: args.repeat } : {}),
      }
    },
  })
  t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const clickTool = fake.tools.get('browser_click')
  for (const bad of [0, 21, 1.5]) {
    await assert.rejects(
      () => clickTool.execute({ label: 3, repeat: bad }, { callId: `c-bad-${bad}`, signal: new AbortController().signal }),
      /integer from 1 to 20/,
    )
  }

  // repeat: 1 keeps the wire payload identical to omitted repeat.
  await clickTool.execute({ label: 3, repeat: 1 }, { callId: 'c-rep-1', signal: new AbortController().signal })
  assert.equal('repeat' in commands.at(-1).args, false)

  const ok5 = await clickTool.execute({ label: 3, repeat: 5 }, { callId: 'c-rep-5', signal: new AbortController().signal })
  assert.equal(commands.at(-1).args.repeat, 5)
  assert.match(ok5.content[0].text, /repeat: 5\/5 clicks/)

  const stopped = await clickTool.execute({ label: 9, repeat: 5 }, { callId: 'c-rep-stop', signal: new AbortController().signal })
  assert.match(stopped.content[0].text, /repeat: 2\/5 clicks \(stopped: DISABLED\)/)

  const batchTool = fake.tools.get('browser_batch')
  await assert.rejects(
    () => batchTool.execute({ actions: [{ op: 'click', label: 3, repeat: 21 }] }, { callId: 'b-bad', signal: new AbortController().signal }),
    /integer from 1 to 20/,
  )
  const batchOk = await batchTool.execute({ actions: [{ op: 'click', label: 3, repeat: 4 }] }, { callId: 'b-ok', signal: new AbortController().signal })
  assert.equal(commands.at(-1).args.actions[0].args.repeat, 4)
  assert.match(batchOk.content[0].text, /4\/4 clicks/)
})

test('browser_click_role validates and forwards an exact role path with one final view', async t => {
  const { server, url, commands } = await startFakeBridge({
    delays: { click_role: 150 },
    respond: (op, args) => op === 'click_role' ? {
      ...CLICK,
      op: 'click_role',
      clicked: undefined,
      changed: undefined,
      roleClick: args.path.at(-1)?.name === 'Missing' ? {
        status: 'partial', completed: 1, path: args.path.slice(0, 1),
        failure: { index: 1, code: 'ROLE_CLICK_NOT_FOUND', message: 'No exact match' },
      } : { status: 'completed', completed: args.path.length, path: args.path },
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 100 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_click_role')
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual(tool.parameters.required, ['path'])
  assert.equal(tool.parameters.properties.path.minItems, 1)
  assert.equal(tool.parameters.properties.path.maxItems, 4)
  assert.equal(tool.parameters.properties.path.items.additionalProperties, false)
  assert.deepEqual(tool.parameters.properties.path.items.required, ['role', 'name'])
  assert.deepEqual(tool.parameters.properties.path.items.properties.role.enum, [
    'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'checkbox', 'radio', 'switch', 'option', 'combobox',
  ])
  assert.equal(tool.parameters.properties.view, undefined)
  const path = [{ role: 'menuitem', name: 'File' }, { role: 'menuitem', name: 'Download' }]
  const exec = { callId: 'c-click-role', signal: new AbortController().signal }
  const result = await tool.execute({ path }, exec)
  assert.deepEqual(commands.at(-1), { op: 'click_role', args: { path } })
  assert.match(result.content[0].text, /roleClick.status=completed roleClick.completed=2 roleClick.path=\[\{"role":"menuitem","name":"File"\},\{"role":"menuitem","name":"Download"\}\]/)
  assert.match(result.content[0].text, /result: exact role path completed; one final full view returned/)
  assert.equal(result.content.filter(block => block.type === 'image').length, 1)
  assert.equal(commands.length, 1, 'the executor returns the only final view')

  const partial = await tool.execute({ path: [path[0], { role: 'menuitem', name: 'Missing' }] }, exec)
  assert.match(partial.content[0].text, /roleClick.status=partial roleClick.completed=1/)
  assert.match(partial.content[0].text, /only the 1 reported step\(s\) are confirmed/)
  assert.match(partial.content[0].text, /roleClick.failure=.*"index":1.*"code":"ROLE_CLICK_NOT_FOUND"/)
  assert.doesNotMatch(partial.content[0].text, /exact role path completed/)

  const rejected = [
    [{}, /path must be an array of 1 to 4/],
    [{ path: [] }, /path must be an array of 1 to 4/],
    [{ path: Array.from({ length: 5 }, () => ({ role: 'button', name: 'Go' })) }, /path must be an array of 1 to 4/],
    [{ path: [{ role: 'textbox', name: 'File' }] }, /role is unsupported/],
    [{ path: [{ role: 'button', name: ' ' }] }, /name must be a non-empty exact accessible name/],
    [{ path: [{ role: 'button', name: 'Go', label: 3 }] }, /only role and name/],
  ]
  for (const [args, pattern] of rejected) await assert.rejects(() => tool.execute(args, exec), pattern)
  assert.equal(commands.length, 2, 'invalid paths never reach the bridge')
})

test('click_at reports trusted input and pixel change', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_click_at')
  const value = await definition.execute({ x: 100, y: 200 }, { callId: 'c-at', signal: new AbortController().signal })
  assert.match(value.content[0].text, /clicked at \(100, 200\) image px → css \(80, 160\) · trusted input/)
  assert.match(value.content[0].text, /result: changed \(pixels-changed 1\.4%\)/)
  assert.equal(value.content[1].type, 'image')
  await assert.rejects(
    () => definition.execute({ x: 'a', y: 2 }, { callId: 'c-bad-at', signal: new AbortController().signal }),
    /finite x and y/,
  )
})

test('click_at reports hit identity and focus without changing outcome evidence', async t => {
  const hit = { tag: 'button', role: 'button', name: 'Sign in', label: 3, editable: false, surface: false }
  const { server, url } = await startFakeBridge({
    respond: op => op === 'click_at' ? {
      ...CLICK_AT,
      point: { ...CLICK_AT.point, hit },
      points: CLICK_AT.points.map(point => ({ ...point, hit })),
      focus: { tag: 'body', editable: false },
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const value = await fake.tools.get('browser_click_at').execute({ x: 100, y: 200 }, { callId: 'c-hit', signal: new AbortController().signal })
  const text = value.content[0].text
  assert.match(text, /hit: \[3\] button "Sign in"/u)
  assert.match(text, /focus after click: body \(no field focused\)/u)
  assert.match(text, /result: changed \(pixels-changed 1\.4%\)/u)
})

test('click_at multi-point content lists every point and the changed count', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_click_at')
  assert.equal(definition.parameters.properties.points.maxItems, 20)
  assert.match(definition.parameters.properties.points.description, /several targets/)
  // The advertised schema must make a target non-optional at generation time:
  // x/y and points are each individually optional, so without anyOf a decoder
  // can emit {"space":"css"} alone (seen 7 times in the 2026-10-22 runs).
  assert.deepEqual(definition.parameters.anyOf, [{ required: ['x', 'y'] }, { required: ['points'] }])
  assert.equal(definition.parameters.additionalProperties, false)
  assert.match(definition.description, /up to 20/)
  const value = await definition.execute({
    points: [{ x: 100, y: 200 }, { x: 300, y: 400 }, { x: 500, y: 500 }],
  }, { callId: 'c-multi', signal: new AbortController().signal })
  const text = value.content[0].text
  assert.match(text, /clicked 3 points with trusted input in 210ms/)
  assert.match(text, /  \[1\] \(100, 200\) image → css \(80, 160\) · changed 1\.4%/)
  assert.match(text, /  \[2\] \(300, 400\) image → css \(240, 320\) · no visible change/)
  assert.match(text, /  \[3\] \(500, 500\) image → css \(400, 400\) · changed 0\.5%/)
  assert.match(text, /2\/3 points changed pixels/)
  assert.equal(value.content[1].type, 'image')
  assert.deepEqual(commands.at(-1), { op: 'click_at', args: { points: [{ x: 100, y: 200 }, { x: 300, y: 400 }, { x: 500, y: 500 }] } })
})

test('click_at with view:none returns text only and explains the skipped screenshot', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_click_at')
  const value = await definition.execute({
    points: [{ x: 100, y: 200 }, { x: 300, y: 400 }],
    view: 'none',
    settle_ms: 80,
  }, { callId: 'c-none', signal: new AbortController().signal })
  assert.equal(value.content.length, 1)
  assert.equal(value.content[0].type, 'text')
  const text = value.content[0].text
  assert.match(text, /clicked 2 points with trusted input in 180ms/)
  assert.match(text, /change unknown \(no previous view\)/)
  assert.match(text, /view: skipped — no screenshot returned/)
  assert.match(text, /image coordinates still map to the previous view/)
  assert.doesNotMatch(text, /points changed pixels/)
  assert.doesNotMatch(text, /labels \(click by number\)/)
  assert.deepEqual(commands.at(-1), {
    op: 'click_at',
    args: { points: [{ x: 100, y: 200 }, { x: 300, y: 400 }], view: 'none', settle_ms: 80 },
  })
})

test('click_at rejects ambiguous, empty, and oversized point sets', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_click_at')
  const exec = { callId: 'c-invalid', signal: new AbortController().signal }
  await assert.rejects(() => definition.execute({}, exec), /requires a target/)
  // A coordinate-free call used to pass schema validation and burn a round trip
  // on a plain error; the message now names the fix and forbids a bare retry.
  await assert.rejects(
    () => definition.execute({ space: 'css', view: 'none', settle_ms: 300 }, exec),
    error => {
      assert.match(error.message, /requires a target/)
      assert.match(error.message, /\{"x":640,"y":360,"space":"css"\}/)
      assert.match(error.message, /do not retry without coordinates/)
      return true
    },
  )
  await assert.rejects(() => definition.execute({ y: 2 }, exec), /requires both x and y/)
  await assert.rejects(
    () => definition.execute({ x: 1, y: 2, points: [{ x: 3, y: 4 }] }, exec),
    /either x\/y or points, not both/,
  )
  await assert.rejects(() => definition.execute({ points: [] }, exec), /non-empty array/)
  await assert.rejects(
    () => definition.execute({ points: Array.from({ length: 21 }, (_, index) => ({ x: index, y: index })) }, exec),
    /at most 20 points/,
  )
  // A 19-point burst fits in one call now (the extension accepts up to 20).
  const burst = await definition.execute(
    { points: Array.from({ length: 19 }, (_, index) => ({ x: index * 10, y: index * 5 })) },
    exec,
  )
  assert.ok(burst.content.length >= 1)
  assert.equal(commands.at(-1).args.points.length, 19)
  await assert.rejects(() => definition.execute({ points: [{ x: 'a', y: 1 }] }, exec), /finite x and y/)
})

test('select and hover tools report their outcome', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const selectTool = fake.tools.get('browser_select_option')
  assert.match(selectTool.description, /native <select>/)
  assert.match(selectTool.description, /browser_type.*input\/textarea/)
  assert.match(selectTool.description, /browser_click.*custom/)
  const select = await selectTool.execute(
    { label: 4, option: 'Canada' },
    { callId: 'c-select', signal: new AbortController().signal },
  )
  assert.match(select.content[0].text, /selected "Canada" \(value "ca"\)/)

  const hover = await fake.tools.get('browser_hover').execute(
    { label: 5 },
    { callId: 'c-hover', signal: new AbortController().signal },
  )
  assert.match(hover.content[0].text, /hovered label 5: button "Menu"/)
  assert.match(hover.content[0].text, /\[6\] button "Menu item"/)
})

test('type tool types into a labelled field and reports the new value', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_type')
  const value = await definition.execute(
    { text: 'jane@example.com', label: 7 },
    { callId: 'c-type', signal: new AbortController().signal },
  )
  assert.equal(value.content[0].type, 'text')
  assert.match(value.content[0].text, /typed into \[7\] textbox "Email" · replace · 12 chars · dom/)
  assert.match(value.content[0].text, /value now "jane@example\.com"/)
  assert.equal(value.content[1].type, 'image')
  assert.deepEqual(commands.at(-1), { op: 'type', args: { text: 'jane@example.com', label: 7 } })
})

test('type tool supports focused append/submit and password previews', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_type')
  const exec = { callId: 'c-type-2', signal: new AbortController().signal }
  const focused = await definition.execute({ text: 'hello', mode: 'append', submit: true }, exec)
  assert.match(focused.content[0].text, /typed 5 chars into the focused element · append · trusted · submitted/)
  assert.match(focused.content[0].text, /value now "hello"/)
  assert.deepEqual(commands.at(-1), { op: 'type', args: { text: 'hello', mode: 'append', submit: true } })

  const password = await definition.execute({ text: 'supersecret', label: 8 }, exec)
  assert.match(password.content[0].text, /typed into \[8\] textbox "Password" · replace · 12 chars · trusted/)
  assert.match(password.content[0].text, /value now "\[password 12 chars\]"/)
  assert.doesNotMatch(password.content[0].text, /supersecret/)

  const unchanged = await definition.execute({ text: 'NOCHANGE', label: 7 }, exec)
  assert.match(unchanged.content[0].text, /result: NO VISIBLE CHANGE/)

  const focusFallback = await definition.execute({ text: 'FOCUS' }, exec)
  assert.match(focusFallback.content[0].text, /typed 5 chars into the focused element · append · trusted \(focused\)/)
  assert.match(focusFallback.content[0].text, /value now "hello"/)
})

test('type validation rejects non-string text and bad options', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_type')
  const exec = { callId: 'c-type-bad', signal: new AbortController().signal }
  await assert.rejects(() => definition.execute({ text: 5 }, exec), /requires a string text/)
  await assert.rejects(() => definition.execute({ text: 'x', label: 0 }, exec), /label must be a positive integer/)
  await assert.rejects(() => definition.execute({ text: 'x', mode: 'fill' }, exec), /replace" or "append"/)
  const cleared = await definition.execute({ text: '', label: 7 }, exec)
  assert.match(cleared.content[0].text, /typed into \[7\]/)
})

test('press_key reports the chord and rejects unknown modifiers', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_press_key')
  const exec = { callId: 'c-key', signal: new AbortController().signal }
  const trusted = await definition.execute({ key: 'KeyA', modifiers: ['ctrl'] }, exec)
  assert.match(trusted.content[0].text, /pressed ctrl\+KeyA · trusted/)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: 'KeyA', modifiers: ['ctrl'] } })

  const synthetic = await definition.execute({ key: 'Enter' }, exec)
  assert.match(synthetic.content[0].text, /pressed Enter · synthetic/)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: 'Enter' } })

  await assert.rejects(
    () => definition.execute({ key: 'KeyA', modifiers: ['hyper'] }, exec),
    /not one of ctrl, alt, shift, meta/,
  )
  await assert.rejects(() => definition.execute({ key: '' }, exec), /non-empty key name/)
  await assert.rejects(() => definition.execute({ key: 'KeyA', modifiers: 'ctrl' }, exec), /modifiers must be an array/)
})

test('navigate reports the destination, history moves, and timeouts', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_navigate')
  const exec = { callId: 'c-nav', signal: new AbortController().signal }
  const direct = await definition.execute({ url: 'https://example.test/docs' }, exec)
  assert.match(direct.content[0].text, /navigated to https:\/\/example\.test\/docs · loaded in 812ms/)
  assert.equal(direct.content[1].type, 'image')
  assert.deepEqual(commands.at(-1), { op: 'navigate', args: { url: 'https://example.test/docs' } })

  const newTab = await definition.execute({ url: 'https://example.test/docs', new_tab: true }, exec)
  assert.match(newTab.content[0].text, /new tab · loaded in 812ms/)
  assert.deepEqual(commands.at(-1), { op: 'navigate', args: { url: 'https://example.test/docs', new_tab: true } })

  const fromBrowserPage = await definition.execute({ url: 'https://example.test/docs?from-browser-page' }, exec)
  assert.match(fromBrowserPage.content[0].text, /new tab \(the active tab was a browser page, edge:\/\/newtab\/, which takes no trusted input; it was left open\) · loaded in 812ms/)

  const back = await definition.execute({ history: 'back' }, exec)
  assert.match(back.content[0].text, /navigated back to https:\/\/example\.test\/a · loaded in 120ms/)
  assert.deepEqual(commands.at(-1), { op: 'navigate', args: { history: 'back' } })

  const slow = await definition.execute({ url: 'https://example.test/slow' }, exec)
  assert.match(slow.content[0].text, /load timed out after 10000ms/)
  assert.match(slow.content[0].text, /use browser_wait_for/)
})

test('navigate accepts false as the history new_tab default without opening a tab', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_navigate')
  const exec = { callId: 'nav-default', signal: new AbortController().signal }
  for (const history of ['back', 'forward', 'reload']) {
    for (const extra of [{}, { new_tab: false }]) {
      await tool.execute({ history, ...extra }, exec)
      assert.deepEqual(commands.at(-1), { op: 'navigate', args: { history } })
    }
  }
  await tool.execute({ url: 'https://example.test/docs', new_tab: false }, exec)
  assert.deepEqual(commands.at(-1), { op: 'navigate', args: { url: 'https://example.test/docs', new_tab: false } })
})

test('navigate validation rejects bad targets and combinations', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_navigate')
  const exec = { callId: 'c-nav-bad', signal: new AbortController().signal }
  await assert.rejects(() => definition.execute({}, exec), /requires url or history/)
  await assert.rejects(
    () => definition.execute({ url: 'https://example.test', history: 'back' }, exec),
    /either url or history/,
  )
  await assert.rejects(() => definition.execute({ history: 'sideways' }, exec), /history must be/)
  await assert.rejects(() => definition.execute({ url: 'ftp://example.test/x' }, exec), /only http and https/)
  await assert.rejects(() => definition.execute({ url: 'not a url' }, exec), /absolute http\(s\) URL/)
  for (const history of ['back', 'forward', 'reload']) {
    await assert.rejects(() => definition.execute({ history, new_tab: true }, exec), /new_tab.*only valid with url/)
  }
  for (const new_tab of [null, '', 'false', 'true', 0, 1, [], {}]) {
    for (const target of [{ history: 'back' }, { url: 'https://example.test' }]) {
      await assert.rejects(() => definition.execute({ ...target, new_tab }, exec), /new_tab must be (?:a )?boolean/)
    }
  }
  for (const value of [null, '', 0, false, [], ['back'], {}]) {
    await assert.rejects(() => definition.execute({ history: value, new_tab: false }, exec), /history must be/)
    await assert.rejects(() => definition.execute({ url: value, new_tab: false }, exec), /non-empty http\(s\) url/)
    await assert.rejects(() => definition.execute({ url: value, history: 'back', new_tab: false }, exec), /either url or history/)
    await assert.rejects(() => definition.execute({ url: 'https://example.test', history: value, new_tab: false }, exec), /either url or history/)
  }
  await assert.rejects(() => definition.execute({ new_tab: false }, exec), /requires url or history/)
  assert.equal(commands.length, 0, 'invalid navigation never reaches the executor')
})

test('browser_dialog forwards exact choices and formats resolved and pending dialog evidence', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'dialog') return undefined
      if (args.action === 'accept') return {
        op: 'dialog',
        view: 'none',
        screenshotSkipped: true,
        capture: { status: 'skipped', reason: 'DIALOG_RESOLVED' },
        dialog: {
          id: 2,
          tabId: 7,
          type: 'prompt',
          message: 'Name the draft',
          defaultPrompt: 'Untitled',
          status: 'resolved',
          action: 'accept',
          automatic: false,
          userInput: args.prompt_text,
        },
      }
      return {
        op: 'dialog',
        view: 'none',
        screenshotSkipped: true,
        capture: { status: 'blocked', reason: 'DIALOG_PENDING' },
        dialog: { id: 3, tabId: 7, type: 'confirm', message: 'Delete the draft?', status: 'pending' },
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

  const tool = fake.tools.get('browser_dialog')
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual(tool.parameters.required, ['action'])
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['action', 'prompt_text'])
  assert.deepEqual(tool.parameters.properties.action.enum, ['accept', 'dismiss'])
  assert.equal(tool.parameters.properties.prompt_text.maxLength, 20_000)
  const exec = { callId: 'c-dialog', signal: new AbortController().signal }

  const resolved = await tool.execute({ action: 'accept', prompt_text: 'Release plan' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'dialog', args: { action: 'accept', prompt_text: 'Release plan' } })
  assert.equal(resolved.content.length, 1)
  const resolvedText = resolved.content[0].text
  assert.match(resolvedText, /dialog type=prompt status=resolved automatic=false/)
  assert.match(resolvedText, /message: "Name the draft"/)
  assert.match(resolvedText, /action: accept/)
  assert.match(resolvedText, /userInput: "Release plan"/)
  assert.match(resolvedText, /defaultPrompt: "Untitled"/)
  assert.match(resolvedText, /view: skipped — no screenshot returned; capture status=skipped; reason=DIALOG_RESOLVED/)

  const pending = await tool.execute({ action: 'dismiss' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'dialog', args: { action: 'dismiss' } })
  assert.equal(pending.content.length, 1)
  const pendingText = pending.content[0].text
  assert.match(pendingText, /dialog type=confirm status=pending automatic=false/)
  assert.match(pendingText, /message: "Delete the draft\?"/)
  assert.match(pendingText, /view: skipped — no screenshot returned; capture status=blocked; reason=DIALOG_PENDING/)
  assert.equal(commands.length, 2)
})

test('browser_dialog validation rejects malformed choices before bridge traffic', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const tool = fake.tools.get('browser_dialog')
  const exec = { callId: 'c-dialog-bad', signal: new AbortController().signal }
  const invalid = [
    [{}, /action must be/],
    [{ action: 'cancel' }, /action must be/],
    [{ action: 'accept', unexpected: true }, /unknown argument/],
    [{ action: 'dismiss', prompt_text: 'not allowed' }, /only with action "accept"/],
    [{ action: 'accept', prompt_text: 42 }, /must be a string/],
    [{ action: 'accept', prompt_text: 'x'.repeat(20_001) }, /at most 20000 characters/],
  ]
  for (const [args, error] of invalid) await assert.rejects(() => tool.execute(args, exec), error)
  assert.equal(commands.length, 0)
})

test('wait_for reports conditions and forwards optional views without setting a default', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => op === 'wait_for' ? {
      ...(args.text === 'NEVER' ? WAIT_FOR_TIMEOUT : WAIT_FOR),
      ...(args.idle === true ? { waited: { conditions: { idle: true }, found: true, timedOut: false, elapsedMs: 1400, navigatedDuringWait: { from: 'https://example.test/first', to: 'https://example.test/second' } } } : {}),
      view: args.view ?? 'full',
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_wait_for')
  assert.deepEqual(definition.parameters.properties.view.enum, ['auto', 'full', 'compact', 'none'])
  const exec = { callId: 'c-wait', signal: new AbortController().signal }
  const found = await definition.execute({ text: 'READY' }, exec)
  assert.match(found.content[0].text, /waited for text "READY" · found after 812ms/)
  assert.equal(found.content[1].type, 'image')
  assert.deepEqual(commands.at(-1), { op: 'wait_for', args: { text: 'READY' } })

  const timeout = await definition.execute({ text: 'NEVER' }, exec)
  assert.match(timeout.content[0].text, /timed out after 10000ms \(text "NEVER" not found\)/)

  await definition.execute({ text: 'READY', timeout_ms: 15000 }, exec)
  assert.deepEqual(commands.at(-1), { op: 'wait_for', args: { text: 'READY', timeout_ms: 15000 } })

  const none = await definition.execute({ text: 'READY', view: 'none' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'wait_for', args: { text: 'READY', view: 'none' } })
  assert.equal(none.content.filter(block => block.type === 'image').length, 0)
  assert.match(none.content[0].text, /view: skipped — no screenshot returned/)

  const redirected = await definition.execute({ idle: true, view: 'none' }, exec)
  assert.match(redirected.content[0].text, /navigation during wait: https:\/\/example\.test\/first → https:\/\/example\.test\/second/u)
})

test('gone waits validate, forward, and describe an unseen target without claiming success', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => op === 'wait_for' ? {
      ...WAIT_FOR, view: 'none',
      waited: { conditions: args, found: false, timedOut: false, status: 'not-observed', elapsedMs: 1500 },
    } : undefined,
  })
  t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test' })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_wait_for')
  const exec = { callId: 'gone', signal: new AbortController().signal }
  for (const args of [{ gone: true }, { text: ' ', gone: true }, { text: 'Loading', gone: 'yes' }]) {
    await assert.rejects(() => tool.execute(args, exec), /gone/)
  }
  assert.equal(commands.length, 0)
  const result = await tool.execute({ text: 'Loading', gone: true }, exec)
  assert.deepEqual(commands.at(-1), { op: 'wait_for', args: { text: 'Loading', gone: true } })
  assert.match(result.content[0].text, /condition unsatisfied.*target never observed/)
  assert.doesNotMatch(result.content[0].text, /found after/)
  await fake.tools.get('browser_batch').execute({
    actions: [{ op: 'wait_for', text: 'Loading', gone: true, before: { text: 'Loading', gone: true } }],
  }, exec)
  assert.equal(commands.at(-1).args.actions[0].args.gone, true)
  assert.equal(commands.at(-1).args.actions[0].args.before.gone, true)
})

test('a wait_for timeout does not list an already-elapsed ms among the missing conditions', async t => {
  const { server, url } = await startFakeBridge({
    respond: (op, args) => op === 'wait_for' ? {
      ...WAIT_FOR_TIMEOUT,
      waited: { conditions: { text: 'results', ms: 1500 }, found: false, timedOut: true, elapsedMs: 6075 },
      view: 'none',
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const result = await fake.tools.get('browser_wait_for').execute(
    { ms: 1500, text: 'results', timeout_ms: 6000 },
    { callId: 'c-wait-mixed', signal: new AbortController().signal },
  )
  assert.match(result.content[0].text, /timed out after 6075ms \(text "results" not found\)/)
  assert.doesNotMatch(result.content[0].text, /ms 1500/)
})

test('wait_for validation requires a condition, bounded values, and timeout_ms at least ms', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_wait_for')
  assert.match(definition.description, /must be at least ms/)
  assert.match(definition.description, /When omitted, a fixed ms wait still receives its full wait budget/)
  const exec = { callId: 'c-wait-bad', signal: new AbortController().signal }
  await assert.rejects(() => definition.execute({}, exec), /at least one condition/)
  await assert.rejects(() => definition.execute({ text: '' }, exec), /at least one condition/)
  await assert.rejects(
    () => definition.execute({ timeout_ms: 25_000 }, exec),
    /pass ms for a fixed sleep; timeout_ms is only the overall deadline/,
  )
  await assert.rejects(() => definition.execute({ idle: false }, exec), /at least one condition/)
  await assert.rejects(() => definition.execute({ idle: 'yes' }, exec), /idle must be true or false/)
  await assert.rejects(() => definition.execute({ ms: -1 }, exec), /between 0 and 30000/)
  await assert.rejects(() => definition.execute({ ms: 40000 }, exec), /between 0 and 30000/)
  await assert.rejects(
    () => definition.execute({ text: 'x', timeout_ms: 500 }, exec),
    /timeout_ms must be an integer between 1000 and 30000/,
  )
  await assert.rejects(
    () => definition.execute({ ms: 15_000, timeout_ms: 10_000 }, exec),
    /timeout_ms must be greater than or equal to ms/,
  )
  await assert.rejects(() => definition.execute({ text: 'x', view: 'mid' }, exec), /view must be one of/)
  await assert.rejects(() => definition.execute({ text: 'x', surprise: true }, exec), /unknown argument/)
  await assert.rejects(() => definition.execute({ ms: 5_001 }, exec), /require a non-empty reason/)
  await assert.rejects(() => definition.execute({ ms: 6_000, reason: '   ' }, exec), /reason must be a non-empty string/)
  await assert.rejects(() => definition.execute({ ms: 6_000, reason: 'r'.repeat(201) }, exec), /reason must be a non-empty string/)
  assert.equal(commands.length, 0, 'all invalid waits, including timeout_ms < ms, fail before bridge traffic')
  // An empty text is a no-op field, not an error: the observed failure was
  // browser_wait_for({idle:true, text:"", timeout_ms:15000}) rejecting outright.
  await definition.execute({ text: '', idle: true }, exec)
  await definition.execute({ text: '', ms: 0 }, exec)
  await definition.execute({ text: '', url: '/ready' }, exec)
  assert.deepEqual(commands.at(-3), { op: 'wait_for', args: { idle: true } })
  assert.deepEqual(commands.at(-2), { op: 'wait_for', args: { ms: 0 } })
  assert.deepEqual(commands.at(-1), { op: 'wait_for', args: { url: '/ready' } })
  await definition.execute({ ms: 5_000 }, exec)
  await definition.execute({ ms: 15_000, reason: 'countdown timer' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'wait_for', args: { ms: 15_000, reason: 'countdown timer' } })
})

test('a canvas-editor type result reports dispatched input as UNVERIFIED', async t => {
  const { server, url } = await startFakeBridge({
    respond: op => op === 'type' ? {
      ...TYPE,
      changed: null,
      signals: [],
      typed: {
        dispatched: true,
        chars: 749,
        mode: 'replace',
        submitted: false,
        method: 'trusted',
        canvasEditor: true,
        measured: 'none',
        pageChanged: true,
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

  const value = await fake.tools.get('browser_type').execute(
    { text: 'COLLEGE APPLICATION ESSAY PROMPTS' },
    { callId: 'c-canvas-type', signal: new AbortController().signal },
  )
  const text = value.content.map(block => block.text ?? '').join('\n')
  assert.match(text, /result: input dispatched to the canvas editor; document change is UNVERIFIED/)
  assert.match(text, /pageChanged=true is only a hint, not confirmation/)
  assert.match(text, /Use the returned fresh view for visual confirmation/)
  assert.match(text, /never retry unverified input blindly/)
  assert.doesNotMatch(text, /the field value did not change/)
  assert.doesNotMatch(text, /delivered|applied|value now|measured \+749 chars at page level/)
})

test('type reports known non-editable focus instead of claiming a canvas editor', async t => {
  const { server, url } = await startFakeBridge({
    respond: op => op === 'type' ? {
      ...TYPE,
      changed: null,
      signals: [],
      typed: {
        chars: 20,
        mode: 'replace',
        submitted: false,
        method: 'trusted',
        canvasEditor: false,
        focusEditable: false,
        targetKind: 'div',
        measured: 'none',
        pageChanged: true,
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

  const value = await fake.tools.get('browser_type').execute(
    { text: 'not into an editor' },
    { callId: 'c-noneditable-type', signal: new AbortController().signal },
  )
  const text = value.content.map(block => block.text ?? '').join('\n')
  assert.match(text, /focused element is div, not a text field — text was not typed into an editor \(UNVERIFIED\)/u)
  assert.match(text, /click or label the field first/u)
  assert.doesNotMatch(text, /input dispatched to the canvas editor/u)
})

test('read_text on a canvas app explains itself instead of printing chrome text', async t => {
  const { server, url } = await startFakeBridge({
    respond: op => op === 'read_text' ? {
      ...READ_TEXT,
      text: '',
      totalChars: 0,
      textUnreliable: true,
      canvasApp: 'Google Docs',
      note: 'Google Docs renders its content to a canvas, so DOM text is unreliable here. Use browser_screenshot and the tab sidebar labels instead.',
      domText: 'Skip to content Inbox 1 visible tab named Tab 1',
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const value = await fake.tools.get('browser_read_text').execute({}, { callId: 'c-canvas-text', signal: new AbortController().signal })
  const text = value.content.map(block => block.text ?? '').join('\n')
  assert.match(text, /text unavailable — Google Docs renders its content to a canvas/)
  assert.match(text, /DOM text \(unreliable/)
  assert.doesNotMatch(text, /\[no rendered text found\]/)
  assert.doesNotMatch(text, /next_offset/)
})

test('browser_drag routes refs and formats scoped clone evidence without claiming drop success', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: op => op === 'drag' ? {
      ...SNAPSHOT,
      op: 'drag',
      view: 'none',
      image: undefined,
      attempted: true,
      ok: true,
      changed: true,
      observed: 'changed',
      mutationPossible: true,
      outcome: { op: 'drag', attempted: true, ok: true, mutationPossible: true },
      drag: {
        status: 'changed',
        sourceOutcome: { changed: false, complete: true, signals: [] },
        destinationOutcome: { changed: true, complete: true, signals: ['destination-children-changed'] },
        dispatch: { mode: 'html5', dropDispatched: true, mouseReleased: true },
        listOrder: {
          containerId: 41,
          container: 'ul "Alpha Beta"',
          frameId: 0,
          items: [
            { index: 1, label: 22, tag: 'li', text: 'Beta' },
            { index: 2, label: 11, tag: 'li', text: 'Alpha' },
          ],
        },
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

  const definition = fake.tools.get('browser_drag')
  const value = await definition.execute({ ref: 'e3', to_ref: '4', to_position: 'bottom', hold_ms: 350, view: 'none' }, {
    callId: 'c-drag-clone', signal: new AbortController().signal,
  })
  assert.deepEqual(commands.at(-1), {
    op: 'drag',
    args: { label: 3, to_label: 4, to_position: 'bottom', hold_ms: 350, view: 'none' },
  })
  const text = value.content.map(block => block.text ?? '').join('\n')
  assert.match(text, /source: changed=false/)
  assert.match(text, /destination: changed=true · complete=true · signals=destination-children-changed/)
  assert.match(text, /dropDispatched=true · mouseReleased=true · diagnostic only, not application acceptance/)
  assert.match(text, /action: attempted=true · ok=true · mutationPossible=true/)
  assert.match(text, /listOrder \(visible DOM siblings\):/)
  assert.match(text, /1\. \[22\] li "Beta"/)
  assert.match(text, /2\. \[11\] li "Alpha"/)
  assert.equal(definition.parameters.properties.expect, undefined)
  assert.ok(Array.isArray(definition.parameters.allOf))
  const validate = new Ajv().compile(definition.parameters)
  assert.equal(validate({ label: 3, to_label: 4 }), true)
  assert.equal(validate({ ref: 'e3', to_ref: 'e4' }), true)
  assert.equal(validate({ x: 1, y: 2, to_x: 3, to_y: 4 }), true)
  assert.equal(validate({ label: 3, dx: 1, dy: 2 }), true, 'one delta branch permits dx and dy together')
  assert.equal(validate({ label: 3, dx: 1 }), true)
  assert.equal(validate({ label: 3, dy: 1 }), true)
  assert.equal(validate({ from: { x: 1, y: 2 }, to: { x: 3, y: 4 } }), true, 'from/to point aliases are a valid source/destination shape')
  assert.equal(validate({ from: { x: 1, y: 2 }, to_label: 4 }), true)
  assert.equal(validate({ label: 3, to: { x: 3, y: 4 } }), true)
  assert.equal(validate({ to_label: 4 }), false)
  assert.equal(validate({ label: 3 }), false)
  for (const args of [
    { label: 3, ref: 'e3', to_label: 4 },
    { label: 3, x: 1, y: 2, to_label: 4 },
    { ref: 'e3', x: 1, y: 2, to_label: 4 },
    { label: 3, to_label: 4, to_ref: 'e4' },
    { label: 3, to_label: 4, to_x: 5, to_y: 6 },
    { label: 3, to_ref: 'e4', to_x: 5, to_y: 6 },
    { label: 3, to_label: 4, dx: 1 },
    { label: 3, to_label: 4, dy: 1 },
    { label: 3, to_x: 5, to_y: 6, dx: 1, dy: 2 },
    { from: { x: 1, y: 2 }, x: 3, y: 4, to_label: 4 },
    { from: { x: 1, y: 2 }, label: 3, to_label: 4 },
    { from: { x: 1, y: 2 }, ref: 'e3', to_label: 4 },
    { label: 3, to: { x: 3, y: 4 }, to_x: 5, to_y: 6 },
    { label: 3, to: { x: 3, y: 4 }, dx: 1 },
    { label: 3, to: { x: 3, y: 4 }, to_label: 4 },
    { from: { x: 1 }, to_label: 4 },
    { from: { x: 1, y: 2, z: 3 }, to_label: 4 },
  ]) assert.equal(validate(args), false, JSON.stringify(args))
})

test('browser_drag formats unknown and measured no-op outcomes honestly', async t => {
  const { server, url } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'drag') return undefined
      const unknown = args.label === 5
      return {
        ...SNAPSHOT,
        op: 'drag',
        attempted: true,
        ok: unknown ? null : false,
        changed: unknown ? null : false,
        observed: unknown ? 'unknown' : 'unchanged',
        mutationPossible: true,
        outcome: { op: 'drag', attempted: true, ok: unknown ? null : false, mutationPossible: true },
        ...unknown ? {} : { error: { code: 'DRAG_NO_EFFECT', message: 'all checks unchanged' } },
        drag: {
          status: unknown ? 'unknown' : 'unchanged',
          ...unknown ? {} : {
            source: { tag: 'div', text: 'Inkwell 2.7 Hearth 3.2' },
            destination: { tag: 'div', text: 'Inkwell 2.7' },
          },
          sourceOutcome: { changed: false, complete: !unknown, signals: [] },
          destinationOutcome: { changed: unknown ? null : false, complete: !unknown, signals: [] },
          dispatch: { mode: 'pointer', dropDispatched: false, mouseReleased: true },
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

  const tool = fake.tools.get('browser_drag')
  const exec = { callId: 'c-drag-outcomes', signal: new AbortController().signal }
  const unknown = await tool.execute({ label: 5, dx: 20 }, exec)
  const unknownText = unknown.content.map(block => block.text ?? '').join('\n')
  assert.match(unknownText, /ok=unknown/)
  assert.match(unknownText, /outcome UNVERIFIED/)
  assert.match(unknownText, /do not retry blindly/)
  const noop = await tool.execute({ label: 6, to_label: 7 }, exec)
  const noopText = noop.content.map(block => block.text ?? '').join('\n')
  assert.match(noopText, /error DRAG_NO_EFFECT/)
  assert.match(noopText, /no measured drag effect/)
  assert.match(noopText, /unrelated page mutations are not proof/)
  assert.match(noopText, /hit: source div "Inkwell 2\.7 Hearth 3\.2" → destination div "Inkwell 2\.7"/)
})

test('browser_drag rejects ambiguous and malformed calls before bridge traffic', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_drag')
  const exec = { callId: 'c-drag-invalid', signal: new AbortController().signal }
  const invalid = [
    {}, { label: 1 }, { to_label: 2 },
    { label: 1, ref: 1, dx: 1 },
    { label: 1, x: 1, y: 2, dx: 1 },
    { x: 1, dx: 1 },
    { label: 1, to_label: 2, to_ref: 2 },
    { label: 1, to_label: 2, dx: 1 },
    { label: 1, to_x: 2 },
    { ref: 'e01', dx: 1 },
    { label: 1, to_label: 2, to_position: 'middle' },
    { label: 1, dx: 1, to_position: 'top' },
    { label: 1, dx: '1' },
    { label: 1, dx: 1, hold_ms: 3001 },
    { label: 1, dx: 1, settle_ms: 2001 },
    { x: 1, y: 2, to_x: 3, to_y: 4, space: 'viewport' },
    { x: 1, y: 2, to_x: 3, to_y: 4, view_id: 0 },
    { label: 1, dx: 1, expect: { pixel_changed: true } },
  ]
  for (const args of invalid) await assert.rejects(() => tool.execute(args, exec), JSON.stringify(args))
  assert.equal(commands.length, 0)
})

test('select tool reports the range and its preview', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_select')
  assert.equal(definition.name, 'browser_select')
  const value = await definition.execute({
    from: { x: 100, y: 100 },
    to: { x: 500, y: 200 },
  }, { callId: 'c-sel', signal: new AbortController().signal })
  assert.equal(value.content[0].type, 'text')
  assert.match(value.content[0].text, /selected 128 chars from \(100, 100\) to \(500, 200\) · "Bold heading text and more content"/)
  assert.equal(value.content[1].type, 'image')
  assert.deepEqual(commands.at(-1), { op: 'select', args: { from: { x: 100, y: 100 }, to: { x: 500, y: 200 } } })
})

test('canvas selection reports drag dispatch as UNVERIFIED', async t => {
  const { server, url } = await startFakeBridge({
    respond: op => op === 'select' ? {
      ...SELECT_RANGE,
      changed: null,
      signals: [],
      selected: {
        from: SELECT_RANGE.selected.from,
        to: SELECT_RANGE.selected.to,
        verified: false,
        collapsed: null,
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

  const value = await fake.tools.get('browser_select').execute({
    from: { x: 100, y: 100 },
    to: { x: 500, y: 200 },
  }, { callId: 'c-sel-canvas', signal: new AbortController().signal })
  const text = value.content.map(block => block.text ?? '').join('\n')
  assert.match(text, /selection drag dispatched from \(100, 100\) to \(500, 200\); selection UNVERIFIED/)
  assert.match(text, /Before formatting or deleting, use the returned full fresh view to visually confirm the intended range/)
  assert.match(text, /Do not retry the drag blindly/)
  assert.doesNotMatch(text, /selection changed|selection collapsed|selected \d+ chars|NO VISIBLE CHANGE/)
  assert.equal(value.content[1].type, 'image')
})

test('select tool reports a collapsed selection', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const value = await fake.tools.get('browser_select').execute({
    from: { x: 10, y: 10 },
    to: { x: 10, y: 10 },
  }, { callId: 'c-sel-collapse', signal: new AbortController().signal })
  assert.match(value.content[0].text, /selection collapsed \(nothing selected\)/)
  assert.equal(value.content[1].type, 'image')
})

test('select compact and none views stay text only', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const exec = { callId: 'c-sel-view', signal: new AbortController().signal }
  const compact = await fake.tools.get('browser_select').execute({
    from: { x: 100, y: 100 },
    to: { x: 500, y: 200 },
    view: 'compact',
  }, exec)
  assert.equal(compact.content.length, 1)
  assert.match(compact.content[0].text, /selected 128 chars from \(100, 100\) to \(500, 200\)/)
  assert.match(compact.content[0].text, /labels unchanged \(42\)/)
  assert.match(compact.content[0].text, /view: compact — no screenshot returned/)
  assert.deepEqual(commands.at(-1), {
    op: 'select',
    args: { from: { x: 100, y: 100 }, to: { x: 500, y: 200 }, view: 'compact' },
  })

  const none = await fake.tools.get('browser_select').execute({
    from: { x: 100, y: 100 },
    to: { x: 500, y: 200 },
    view: 'none',
  }, exec)
  assert.equal(none.content.length, 1)
  assert.match(none.content[0].text, /selected 128 chars from \(100, 100\) to \(500, 200\)/)
  assert.match(none.content[0].text, /view: skipped — no screenshot returned/)
  assert.doesNotMatch(none.content[0].text, /labels unchanged/)
})

test('select validation rejects bad points, space, and view', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_select')
  const exec = { callId: 'c-sel-bad', signal: new AbortController().signal }
  await assert.rejects(() => definition.execute({}, exec), /requires a from point/)
  await assert.rejects(() => definition.execute({ from: 5, to: { x: 1, y: 2 } }, exec), /requires a from point/)
  await assert.rejects(() => definition.execute({ from: { x: 1, y: 2 } }, exec), /requires a to point/)
  await assert.rejects(
    () => definition.execute({ from: { x: 'a', y: 2 }, to: { x: 1, y: 2 } }, exec),
    /from requires finite x and y/,
  )
  await assert.rejects(
    () => definition.execute({ from: { x: 1, y: 2 }, to: { x: 1, y: 2 }, space: 'viewport' }, exec),
    /space must be "image" or "css"/,
  )
  await assert.rejects(
    () => definition.execute({ from: { x: 1, y: 2 }, to: { x: 1, y: 2 }, view: 'mid' }, exec),
    /view must be one of auto, full, compact, none/,
  )
})

test('press_key accepts composite chords and merges explicit modifiers', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_press_key')
  assert.match(definition.description, /shift\+Tab/)
  assert.match(definition.parameters.properties.key.description, /composite chord/)
  const exec = { callId: 'c-chord', signal: new AbortController().signal }

  const shifted = await definition.execute({ key: 'shift+Tab' }, exec)
  assert.match(shifted.content[0].text, /pressed ctrl\+KeyA · trusted/)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: 'Tab', modifiers: ['shift'] } })

  await definition.execute({ key: 'ctrl+Shift+ArrowLeft' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: 'ArrowLeft', modifiers: ['ctrl', 'shift'] } })

  await definition.execute({ key: 'meta+Enter', modifiers: ['ctrl'] }, exec)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: 'Enter', modifiers: ['meta', 'ctrl'] } })

  // Explicit modifiers merge with chord modifiers without duplicates.
  await definition.execute({ key: 'shift+Tab', modifiers: ['shift', 'alt'] }, exec)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: 'Tab', modifiers: ['shift', 'alt'] } })

  // The literal plus key is not a chord.
  await definition.execute({ key: '+' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: '+' } })

  await assert.rejects(() => definition.execute({ key: 'hyper+Tab' }, exec), /unknown modifier "hyper"/)
  await assert.rejects(() => definition.execute({ key: 'ctrl+' }, exec), /must end with exactly one key name/)
  await assert.rejects(() => definition.execute({ key: 'ctrl+Alt+Tab+Enter' }, exec), /unknown modifier "Tab"/)
  await assert.rejects(() => definition.execute({ key: 'ctrl+Tab', modifiers: ['hyper'] }, exec), /not one of ctrl, alt, shift, meta/)

  // Ctrl/Cmd+W closes the user's tab; it must fail before bridge traffic in
  // every spelling, while plain w and non-ctrl/meta chords still work.
  const beforeRefusals = commands.length
  for (const args of [
    { key: 'ctrl+w' },
    { key: 'w', modifiers: ['ctrl'] },
    { key: 'ctrl+shift+w' },
    { key: 'KeyW', modifiers: ['meta'] },
    { key: 'META+W' },
  ]) {
    await assert.rejects(() => definition.execute(args, exec), /closes the user's tab.*must never be pressed.*browser_tabs/s, JSON.stringify(args))
  }
  // F1-F12 are supported keys, which is what makes the F4 closers reachable:
  // they are refused in the same place, while a plain function key still works.
  for (const args of [{ key: 'ctrl+F4' }, { key: 'F4', modifiers: ['meta'] }, { key: 'alt+F4' }, { key: 'ctrl+shift+F4' }]) {
    await assert.rejects(() => definition.execute(args, exec), /must never be pressed/, JSON.stringify(args))
  }
  assert.equal(commands.length, beforeRefusals, 'refused chords must not reach the bridge')
  await definition.execute({ key: 'w' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: 'w' } })
  await definition.execute({ key: 'shift+w' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: 'w', modifiers: ['shift'] } })
  await definition.execute({ key: 'shift+W' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: 'W', modifiers: ['shift'] } })
  await definition.execute({ key: 'F2' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: 'F2' } })
})

test('click_at surfaces off-screen points without counting them as misses', async t => {
  const { server, url } = await startFakeBridge({
    respond: (op, args) => op !== 'click_at' ? undefined
      : !Array.isArray(args.points) || args.points.length === 1 ? CLICK_AT_OFFSCREEN_SINGLE
        : CLICK_AT_OFFSCREEN,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_click_at')
  const exec = { callId: 'c-offscreen', signal: new AbortController().signal }
  const multi = await definition.execute({ points: [{ x: 100, y: 200 }, { x: 300, y: 400 }, { x: 900, y: 700 }] }, exec)
  const text = multi.content[0].text
  assert.match(text, /clicked 3 points with trusted input in 210ms/)
  assert.match(text, /  \[1\] \(100, 200\) image → css \(80, 160\) · changed 1\.4%/)
  assert.match(text, /  \[3\] \(900, 700\) image → css \(720, 560\) · off-screen \(not clicked\)/)
  assert.match(text, /2\/2 points changed pixels/)
  assert.match(text, /1 point\(s\) were outside the visible viewport \(page scrolled\/clipped\) — scroll and take a fresh view/)
  assert.match(text, /warning: the page scrolled 60px since the last view — image coordinates are stale; take a fresh view before clicking again/)
  assert.doesNotMatch(text, /2\/3 points changed/)
  assert.doesNotMatch(text, /NO VISIBLE CHANGE/)

  const single = await definition.execute({ x: 900, y: 700 }, exec)
  const singleText = single.content[0].text
  assert.match(singleText, /result: the point was outside the visible viewport and was not clicked/)
  assert.match(singleText, /1 point\(s\) were outside the visible viewport \(page scrolled\/clipped\)/)
  assert.doesNotMatch(singleText, /NO VISIBLE CHANGE/)
})

test('click reports when it scrolled the page and asks for a fresh view', async t => {
  let clickCalls = 0
  const { server, url } = await startFakeBridge({
    respond: op => op !== 'click' ? undefined : clickCalls++ === 0 ? CLICK_SCROLLED : CLICK_SCROLLED_SMALL,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_click')
  const exec = { callId: 'c-scrolled', signal: new AbortController().signal }
  const scrolled = await definition.execute({ label: 3 }, exec)
  assert.match(scrolled.content[0].text, /page scrolled 120px to reach the element; re-take a view before coordinate clicks/)
  const small = await definition.execute({ label: 9 }, exec)
  assert.doesNotMatch(small.content[0].text, /page scrolled/)
})

test('a repeated malformed drag call says it was just rejected, with a literal example', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  fake.listeners.get('agent/inbox/claimed')({ message: { id: 'reject-1', content: [{ type: 'text', text: 'drag it' }] }, turn: 1 })
  const drag = (args, id) => fake.tools.get('browser_drag').execute(args, { callId: id, signal: new AbortController().signal })
  const malformed = { x: 1, to_x: 5, to_y: 6 }
  await assert.rejects(() => drag(malformed, 'r1'), error => {
    assert.match(error.message, /source requires both x and y.*Example: \{"x":120/u)
    assert.doesNotMatch(error.message, /just rejected/u)
    return true
  })
  await assert.rejects(() => drag(malformed, 'r2'), /source requires both x and y.*This exact call was just rejected for the same reason/u)
  // A different problem is reported plainly, with a literal example.
  await assert.rejects(() => drag({ to_x: 5, to_y: 6 }, 'r3'), error => {
    assert.match(error.message, /requires exactly one source.*Example: \{"x":120/u)
    assert.doesNotMatch(error.message, /just rejected/u)
    return true
  })
  // A new turn forgets the previous rejection.
  await assert.rejects(() => drag(malformed, 'r4'), /source requires both x and y/u)
  fake.listeners.get('agent/inbox/claimed')({ message: { id: 'reject-2', content: [{ type: 'text', text: 'again' }] }, turn: 2 })
  await assert.rejects(() => drag(malformed, 'r5'), error => {
    assert.doesNotMatch(error.message, /just rejected/u)
    return true
  })
  assert.equal(commands.length, 0)
})

test('browser_drag accepts from/to point aliases, normalizes them, and says so', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)
  const drag = (args, id) => fake.tools.get('browser_drag').execute(args, { callId: id, signal: new AbortController().signal })
  const textOf = result => result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')

  // Both aliases (the browser_select point shape) normalize to canonical keys.
  const both = await drag({ from: { x: 10, y: 20 }, to: { x: 40, y: 20 }, view_id: 3, hold_ms: 300 }, 'alias-both')
  assert.deepEqual(commands.at(-1), { op: 'drag', args: { x: 10, y: 20, to_x: 40, to_y: 20, view_id: 3, hold_ms: 300 } })
  assert.match(textOf(both), /from:\{x,y\} was normalized to x\/y and to:\{x,y\} was normalized to to_x\/to_y/u)
  assert.match(textOf(both), /canonical browser_drag schema is x\/y and to_x\/to_y/u)

  // One alias mixes with canonical keys on the other side.
  await drag({ from: { x: 1, y: 2 }, to_label: 7, to_position: 'left' }, 'alias-mixed')
  assert.deepEqual(commands.at(-1).args, { x: 1, y: 2, to_label: 7, to_position: 'left' })
  await drag({ label: 4, to: { x: 9, y: 9 }, space: 'css' }, 'alias-dest-only')
  assert.deepEqual(commands.at(-1).args, { label: 4, to_x: 9, to_y: 9, space: 'css' })

  // Canonical calls are untouched: no note, no extra keys.
  const canonical = await drag({ x: 10, y: 20, to_x: 40, to_y: 20 }, 'alias-canonical')
  assert.doesNotMatch(textOf(canonical), /normalized/u)
  assert.deepEqual(commands.at(-1).args, { x: 10, y: 20, to_x: 40, to_y: 20 })

  // Conflicts and malformed points fail before any bridge traffic.
  const sent = commands.length
  const bad = [
    [{ from: { x: 1, y: 2 }, x: 3, y: 4, to_x: 5, to_y: 6 }, /one source shape, not both/u],
    [{ from: { x: 1, y: 2 }, label: 3, to_x: 5, to_y: 6 }, /one source shape, not both/u],
    [{ x: 1, y: 2, to: { x: 3, y: 4 }, dx: 5 }, /one destination shape, not both/u],
    [{ x: 1, y: 2, to: { x: 3, y: 4 }, to_label: 7 }, /one destination shape, not both/u],
    [{ from: { x: 1 }, to_x: 5, to_y: 6 }, /from must be exactly \{x,y\} with finite numbers/u],
    [{ from: { x: 1, y: '2' }, to_x: 5, to_y: 6 }, /from must be exactly \{x,y\} with finite numbers/u],
    [{ from: { x: 1, y: 2, z: 3 }, to_x: 5, to_y: 6 }, /from must be exactly \{x,y\} with finite numbers/u],
    [{ x: 1, y: 2, to: { x: Number.NaN, y: 4 } }, /to must be exactly \{x,y\} with finite numbers/u],
    [{ x: 1, y: 2, to: 'right' }, /to must be exactly \{x,y\} with finite numbers/u],
  ]
  for (const [args, pattern] of bad) {
    await assert.rejects(() => drag(args, `alias-bad-${sent}`), pattern, JSON.stringify(args))
  }
  assert.equal(commands.length, sent, 'no conflicted or malformed alias reached the bridge')
  // A truly unknown key is still named with the allowed list (now incl. aliases).
  await assert.rejects(() => drag({ x: 1, y: 2, to_x: 3, to_y: 4, bogus: 1 }, 'alias-stray'), /received unknown argument "bogus"\. Allowed: .*from, to/u)
})

test('browser_scroll supports view:"compact"/"none" and allows progressing scrolls while trapping stuck repeats', async t => {
  let y = 0
  let stuck = false
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'scroll') return undefined
      const dy = stuck ? 0 : 400
      y += dy
      return {
        ...SCROLL,
        ...(args.view === 'compact' || args.view === 'none'
          ? { view: args.view, image: undefined, screenshotSkipped: args.view === 'none', changed: dy !== 0, signals: [], labelsDelta: { addedCount: 0, removedCount: 0, unchangedCount: 2 } }
          : {}),
        scroll: { ...SCROLL.scroll, y },
        moved: { dx: 0, dy },
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000, maxRepeatedCalls: 3 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_scroll')
  const exec = { callId: 'c-scroll-view', signal: new AbortController().signal }

  // Progressing identical scrolls pass well past maxRepeatedCalls (3).
  for (let i = 0; i < 5; i += 1) {
    const res = await tool.execute({ direction: 'down', view: 'compact' }, exec)
    assert.equal(res.content.some(b => b.type === 'image'), false)
    assert.match(res.content[0].text, /moved dx=0 dy=400/)
    assert.match(res.content[0].text, /view: compact — no screenshot returned/)
  }
  const noneRes = await tool.execute({ direction: 'down', view: 'none' }, exec)
  assert.equal(noneRes.content.some(b => b.type === 'image'), false)
  assert.match(noneRes.content[0].text, /view: skipped — no screenshot returned/)

  // Once scroll makes no progress (dx=0 dy=0), 3 calls trip LOOP_DETECTED on the 4th.
  stuck = true
  await tool.execute({ direction: 'down', amount_px: 100 }, exec)
  await tool.execute({ direction: 'down', amount_px: 100 }, exec)
  await tool.execute({ direction: 'down', amount_px: 100 }, exec)
  await assert.rejects(() => tool.execute({ direction: 'down', amount_px: 100 }, exec), /LOOP_DETECTED/)
  assert.equal(commands.at(-1).args.view, undefined)
})

test('browser_find forwards scroll:true and formats scrolled scan metadata', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => op === 'find'
      ? {
          ...FIND,
          find: { ...FIND.find, scrolled: args.scroll === true, scrollContainer: 'div.feed', scrollSteps: 6 },
        }
      : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_find')
  const exec = { callId: 'c-find-scroll', signal: new AbortController().signal }
  const res = await tool.execute({ query: 'silver key', scroll: true }, exec)
  assert.deepEqual(commands.at(-1), { op: 'find', args: { query: 'silver key', scroll: true } })
  assert.match(res.content[0].text, /scrolled div\.feed \(6 steps\); results are scoped to that container only, not the whole document or other frames/)
  await assert.rejects(() => tool.execute({ query: 'silver key', scroll: 'yes' }, exec), /scroll must be true or false/)
})

test('browser_find surfaces a scroll:true note when scrollHint reports a tall empty container', async t => {
  const { server, url } = await startFakeBridge({
    respond: op => op === 'find'
      ? {
          ...FIND,
          find: { ...FIND.find, scrollHint: { container: 'div.feed', height: 18102 } },
        }
      : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const res = await fake.tools.get('browser_find').execute({ query: 'ORD-1112-B' }, { callId: 'c-find-hint', signal: new AbortController().signal })
  assert.match(res.content[0].text, /scrollable container div\.feed \(18102px\) has 0 matches in the current DOM; if it is virtualized, retry browser_find with scroll:true/)
})

test('browser_places supports recently_closed source and formats closed timestamp', async t => {
  const closedAt = 1700000010_000
  const { server, url, commands } = await startFakeBridge({
    respond: op => op === 'places.search'
      ? {
          op: 'places.search',
          query: 'closed',
          sources: ['recently_closed'],
          limit: 8,
          places: [{ source: 'recently_closed', title: 'Closed tab', url: 'https://example.test/closed', lastClosedTime: closedAt }],
          counts: { recently_closed: 1 },
        }
      : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_places')
  assert.deepEqual(tool.parameters.properties.sources.items.enum, ['shortcuts', 'bookmarks', 'history', 'recently_closed'])
  assert.equal(tool.parameters.properties.sources.maxItems, 4)
  const res = await tool.execute({ query: 'closed', sources: ['recently_closed'] }, { callId: 'c-places-closed', signal: new AbortController().signal })
  assert.deepEqual(commands.at(-1), { op: 'places.search', args: { query: 'closed', sources: ['recently_closed'] } })
  assert.match(res.content[0].text, /\[recently_closed\] "Closed tab" https:\/\/example\.test\/closed \(closed 2023-11-14T22:13:30\.000Z\)/)
})

test('press_key forwards bounded holds, repeats, and held-modifier actions', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (_op, args) => ({
      op: 'press_key',
      view: 'none',
      screenshotSkipped: true,
      pressed: {
        key: args.key,
        modifiers: args.modifiers ?? [],
        trusted: true,
        action: args.action ?? 'press',
        holdMs: args.hold_ms ?? 0,
        heldMs: args.hold_ms ?? 0,
        hold_ms: args.hold_ms ?? 0,
        repeat: args.repeat ?? 0,
        repeats: args.repeat ?? 0,
        held: args.action === 'down',
        heldKeys: args.action === 'down' ? ['Shift'] : [],
      },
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

  const definition = fake.tools.get('browser_press_key')
  assert.match(definition.description, /hold_ms/)
  assert.match(definition.description, /action:"down"\/"up"/)
  const exec = { callId: 'c-hold', signal: new AbortController().signal }

  // A plain press still forwards nothing extra.
  await definition.execute({ key: 'Enter' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: 'Enter' } })

  const held = await definition.execute({ key: 'Space', hold_ms: 300, repeat: 2 }, exec)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: 'Space', hold_ms: 300, repeat: 2 } })
  assert.match(held.content[0].text, /held 300ms · 2 auto-repeat keydown\(s\) · released/u)

  const down = await definition.execute({ key: 'shift', action: 'down' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: 'shift', action: 'down' } })
  assert.match(down.content[0].text, /holding shift/u)
  assert.match(down.content[0].text, /still held on this tab: Shift/u)
  assert.match(down.content[0].text, /Turn end or interruption triggers automatic release/u)
  assert.match(definition.description, /do not assume.*new turn/u)

  const up = await definition.execute({ key: 'shift', action: 'up' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'press_key', args: { key: 'shift', action: 'up' } })
  assert.match(up.content[0].text, /released shift/u)

  // Bounds, unknown args, and the closer refusals all fail before bridge traffic.
  const before = commands.length
  await assert.rejects(() => definition.execute({ key: 'Space', hold_ms: 3_001 }, exec), /hold_ms must be an integer from 0 to 3000/u)
  await assert.rejects(() => definition.execute({ key: 'Space', repeat: 51 }, exec), /repeat must be an integer from 0 to 50/u)
  await assert.rejects(() => definition.execute({ key: 'Space', text: 'x' }, exec), /unknown argument "text"/u)
  await assert.rejects(() => definition.execute({ key: 'Space', action: 'sideways' }, exec), /action must be "press", "down", or "up"/u)
  await assert.rejects(() => definition.execute({ key: 'Space', action: 'down' }, exec), /action "down" holds one modifier key/u)
  await assert.rejects(() => definition.execute({ key: 'shift', action: 'down', hold_ms: 100 }, exec), /not valid with action "down"/u)
  await assert.rejects(() => definition.execute({ key: 'ctrl+w', hold_ms: 100 }, exec), /closes the user's tab/u)
  assert.equal(commands.length, before, 'refused holds must not reach the bridge')

  const batch = fake.tools.get('browser_batch')
  await assert.rejects(
    () => batch.execute({ actions: [{ op: 'press_key', key: 'Enter', text: 'Continue' }] }, exec),
    /unknown argument "text"/u,
  )
  await batch.execute({ actions: [{ op: 'press_key', key: 'Space', hold_ms: 500 }] }, exec)
  assert.equal(commands.at(-1).args.actions[0].args.hold_ms, 500)
})

test('browser_click reports NAVIGATION IN PROGRESS instead of NO VISIBLE CHANGE while a slow-TTFB tab is loading', async t => {
  const { server, url } = await startFakeBridge({
    respond: () => ({
      op: 'click',
      clicked: { label: 34, role: 'link', tag: 'a', text: 'FAQs' },
      changed: null,
      navigationPending: true,
      pendingUrl: 'https://admissions.dartmouth.edu/admissions-faqs',
      navigated: false,
      signals: [],
      view: 'compact',
      tab: { id: 1, title: 'Dartmouth', url: 'https://admissions.dartmouth.edu/' },
      labels: [],
    }),
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const result = await fake.tools.get('browser_click').execute(
    { label: 34 },
    { callId: 'c-slow-ttfb', signal: new AbortController().signal },
  )
  assert.match(result.content[0].text, /NAVIGATION IN PROGRESS/u)
  assert.match(result.content[0].text, /admissions-faqs/u)
  assert.doesNotMatch(result.content[0].text, /NO VISIBLE CHANGE/u)
})

test('browser_scroll text scans a container, reports hits and misses, and refuses mixed arguments', async t => {
  let found = true
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'scroll' || args.text === undefined) return undefined
      const view = args.view === 'compact' || args.view === 'none' ? args.view : 'full'
      return {
        ...SCROLL,
        view,
        ...(view === 'full' ? {} : { image: undefined, screenshotSkipped: view === 'none' }),
        moved: { dx: 0, dy: found ? 900 : 0 },
        scrollFind: {
          query: args.text,
          found,
          container: 'div.feed',
          steps: 6,
          restored: !found,
          ...(found ? { inViewport: true, snippet: 'Row 18: ORD-0018' } : { code: 'FIND_OCCURRENCE_NOT_FOUND' }),
        },
      }
    },
  })
  t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const tool = fake.tools.get('browser_scroll')
  const exec = { callId: 'c-scroll-text', signal: new AbortController().signal }

  const hit = await tool.execute({ text: 'ORD-0018' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'scroll', args: { text: 'ORD-0018' } })
  const hitText = hit.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  assert.match(hitText, /scroll text scan "ORD-0018": found in div\.feed after 6 step\(s\); scrolled to the first match \(now visible\)/u)
  assert.match(hitText, /moved dx=0 dy=900/u)
  assert.match(hitText, /match "Row 18: ORD-0018"/u)
  assert.equal(hit.content.filter(block => block.type === 'image').length, 1)

  found = false
  const miss = await tool.execute({ text: 'NOT-IN-FEED', view: 'compact' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'scroll', args: { text: 'NOT-IN-FEED', view: 'compact' } })
  const missText = miss.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  assert.match(missText, /scroll text scan "NOT-IN-FEED": NOT FOUND in div\.feed after 6 step\(s\); the container was restored to its original position/u)
  assert.match(missText, /not a claim that the text is absent from the whole page/u)
  assert.equal(miss.content.filter(block => block.type === 'image').length, 0)

  const sent = commands.length
  await assert.rejects(() => tool.execute({ text: 'ORD-0018', direction: 'down' }, exec), /cannot be combined with direction/u)
  await assert.rejects(() => tool.execute({ text: 'ORD-0018', pages: 2 }, exec), /cannot be combined with pages/u)
  await assert.rejects(() => tool.execute({ text: '   ' }, exec), /1 to 200 characters/u)
  await assert.rejects(() => tool.execute({ text: 'x'.repeat(201) }, exec), /1 to 200 characters/u)
  await assert.rejects(() => tool.execute({}, exec), /requires direction \(up, down, left, right\) or text/u)
  assert.equal(commands.length, sent, 'malformed text scans must not reach the bridge')
})
