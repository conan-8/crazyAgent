import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, CLIPBOARD_PASTE_KEYS, makeContext, startFakeBridge } from '../provider-harness.mjs'

test('clipboard copy stores the selection or a label and reports a preview', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_clipboard')
  for (const description of [tool.description, tool.parameters.properties.source.description]) {
    assert.match(description, /(?:source:"label"|label).*own text\/value/)
    assert.match(description, /does not click Copy buttons/)
    assert.match(description, /browser_click/)
  }
  const exec = { callId: 'c-copy', signal: new AbortController().signal }
  const copy = await tool.execute({ action: 'copy' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'clipboard', args: { action: 'copy', target: 'virtual', source: 'selection' } })
  assert.equal(copy.content.length, 1, 'copy is text only')
  assert.match(copy.content[0].text, /copied 1234 chars from the page selection to the virtual clipboard/)
  assert.match(copy.content[0].text, /preview: "Selected article opening sentence/)
  assert.match(copy.content[0].text, /action:"paste"/)

  const label = await tool.execute({ action: 'copy', label: 9 }, exec)
  assert.deepEqual(commands.at(-1), { op: 'clipboard', args: { action: 'copy', target: 'virtual', source: 'label', label: 9 } })
  assert.match(label.content[0].text, /copied 24 chars from label 9 to the virtual clipboard/)

  const system = await tool.execute({ action: 'copy', target: 'system' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'clipboard', args: { action: 'copy', target: 'system', source: 'selection' } })
  assert.match(system.content[0].text, /to the system clipboard/)
})

test('an unverified canvas paste never reads as a completed paste', async t => {
  const { server, url } = await startFakeBridge({
    respond: (op, args) => op === 'clipboard' && args.action === 'paste' ? {
      op: 'clipboard',
      action: 'paste',
      view: 'none',
      clipboard: { target: 'virtual', chars: 7, preview: 'X\tY' },
      pasted: { chars: 7, mode: 'replace', via: 'virtual', unverified: true },
      typed: { chars: 7, mode: 'replace', verified: false, dispatched: true, canvasEditor: true },
      unverified: true,
      changed: null,
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const result = await fake.tools.get('browser_clipboard').execute(
    { action: 'paste', rich: false },
    { callId: 'c-paste-unverified', signal: new AbortController().signal },
  )
  const text = result.content[0].text
  assert.match(text, /dispatched 7 chars/)
  assert.match(text, /UNVERIFIED/)
  assert.doesNotMatch(text, /^pasted /)
})

test('clipboard read returns virtual text and reads the system clipboard only when asked', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_clipboard')
  const exec = { callId: 'c-read', signal: new AbortController().signal }
  const virtual = await tool.execute({ action: 'read' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'clipboard', args: { action: 'read', target: 'virtual' } })
  assert.equal(virtual.content.length, 1, 'read is text only')
  assert.match(virtual.content[0].text, /read 1234 chars from the virtual clipboard/)
  assert.match(virtual.content[0].text, /returned the first 24 chars; the clipboard holds more/)
  assert.match(virtual.content[0].text, /source: the page selection/)
  assert.match(virtual.content[0].text, /ALPHA-MARKER\nBETA-MARKER/)

  const system = await tool.execute({ action: 'read', target: 'system' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'clipboard', args: { action: 'read', target: 'system' } })
  assert.match(system.content[0].text, /read 24 chars from the system clipboard/)
  assert.match(system.content[0].text, /CLIPBOARD-SYSTEM-MARKER/)
  assert.doesNotMatch(system.content[0].text, /the clipboard holds more/)
})

test('clipboard write stores text and clear empties the virtual clipboard', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_clipboard')
  const exec = { callId: 'c-write', signal: new AbortController().signal }
  const write = await tool.execute({ action: 'write', text: 'hello world' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'clipboard', args: { action: 'write', target: 'virtual', text: 'hello world' } })
  assert.match(write.content[0].text, /wrote 11 chars to the virtual clipboard/)
  assert.match(write.content[0].text, /preview: "hello world"/)

  const clear = await tool.execute({ action: 'clear' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'clipboard', args: { action: 'clear', target: 'virtual' } })
  assert.equal(clear.content[0].text, 'cleared the virtual clipboard')
})

test('clipboard paste reports text pastes and trusted system Ctrl+V pastes', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_clipboard')
  const exec = { callId: 'c-paste', signal: new AbortController().signal }
  const pasted = await tool.execute({ action: 'paste', label: 7, mode: 'append' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'clipboard', args: { action: 'paste', target: 'virtual', label: 7, mode: 'append' } })
  assert.equal(pasted.content.length, 2, 'the full paste view includes the image')
  assert.match(pasted.content[0].text, /pasted 16 chars from the virtual clipboard into \[7\] · append/)
  assert.match(pasted.content[0].text, /value now "jane@example.com"/)

  const compact = await tool.execute({ action: 'paste', view: 'compact' }, exec)
  assert.deepEqual(commands.at(-1), { op: 'clipboard', args: { action: 'paste', target: 'virtual', view: 'compact' } })
  assert.equal(compact.content.length, 1, 'compact paste is text only')
  assert.match(compact.content[0].text, /view: compact/)

  const rich = await tool.execute({ action: 'paste', target: 'system', label: 7 }, exec)
  assert.deepEqual(commands.at(-1), { op: 'clipboard', args: { action: 'paste', target: 'system', label: 7 } })
  assert.equal(rich.content.length, 2)
  assert.match(rich.content[0].text, /pasted the system clipboard into \[7\] via a trusted Ctrl\+V/)
  assert.match(rich.content[0].text, /the page inserted the rich content/)

  const systemText = await tool.execute({ action: 'paste', target: 'system', rich: false }, exec)
  assert.deepEqual(commands.at(-1), { op: 'clipboard', args: { action: 'paste', target: 'system', rich: false } })
  assert.match(systemText.content[0].text, /pasted 24 chars from the system clipboard into \[7\] · append/)
})

test('clipboard reads captured images and reports image paste restoration', async t => {
  const image = { data: 'iVBORw==', mimeType: 'image/png', width: 2, height: 3, bytes: 4 }
  const { server, url } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'clipboard') return undefined
      if (args.action === 'read') {
        return { op: 'clipboard', action: 'read', clipboard: { target: 'virtual', kind: 'image', source: 'screenshot', ...image }, image }
      }
      if (args.action === 'paste') {
        return {
          ...CLIPBOARD_PASTE_KEYS,
          clipboard: { target: 'virtual', kind: 'image', source: 'screenshot', rich: true, ...image },
          pasted: { ...CLIPBOARD_PASTE_KEYS.pasted, width: 2, height: 3, systemRestored: true },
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
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_clipboard')
  const exec = { callId: 'c-image-clipboard', signal: new AbortController().signal }

  const read = await tool.execute({ action: 'read' }, exec)
  assert.equal(read.content.length, 2)
  assert.match(read.content[0].text, /read a 2x3 image\/png from the virtual clipboard/)
  assert.match(read.content[0].text, /source: a screenshot capture/)
  assert.deepEqual(read.content[1], { type: 'image', data: 'iVBORw==', mimeType: 'image/png' })

  const paste = await tool.execute({ action: 'paste', label: 7 }, exec)
  const text = paste.content.map(block => block.text ?? '').join('\n')
  assert.match(text, /pasted the 2x3 image from the virtual clipboard into \[7\] via one trusted Ctrl\+V/)
  assert.match(text, /previous system clipboard was restored/)
  assert.match(text, /do not repeat it blindly/)
})

test('clipboard reports synthetic image delivery and unhandled events honestly', async t => {
  const image = { data: 'iVBORw==', mimeType: 'image/png', width: 2, height: 3, bytes: 4 }
  const { server, url } = await startFakeBridge({
    respond: (op, args) => op === 'clipboard' && args.action === 'paste' ? {
      ...CLIPBOARD_PASTE_KEYS,
      clipboard: { target: 'virtual', kind: 'image', source: 'screenshot', rich: true, ...image },
      pasted: {
        chars: null,
        mode: 'synthetic',
        label: args.label,
        via: 'synthetic',
        trusted: false,
        handled: args.label !== 8,
        pasteHandled: args.label !== 8,
        dropHandled: false,
        width: 2,
        height: 3,
        systemPreserved: false,
        systemRestored: false,
        systemStaged: false,
        systemRestoreError: 'Document is not focused',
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
  const tool = fake.tools.get('browser_clipboard')
  const exec = { callId: 'c-synthetic-image', signal: new AbortController().signal }

  const handled = await tool.execute({ action: 'paste', label: 7 }, exec)
  const handledText = handled.content.map(block => block.text ?? '').join('\n')
  assert.match(handledText, /delivered the 2x3 image from the virtual clipboard to \[7\] via a synthetic paste event/)
  assert.match(handledText, /a page handler consumed the event/)
  assert.match(handledText, /previous system clipboard was not read and was left unchanged/)

  const unhandled = await tool.execute({ action: 'paste', label: 8 }, exec)
  const unhandledText = unhandled.content.map(block => block.text ?? '').join('\n')
  assert.match(unhandledText, /no page handler consumed the event/)
  assert.match(unhandledText, /do not retry blindly/i)
})

test('clipboard reports observed image insertion and warns about body placement', async t => {
  const { server, url } = await startFakeBridge({
    respond: (op, args) => op === 'clipboard' && args.action === 'paste' ? {
      ...CLIPBOARD_PASTE_KEYS,
      clipboard: { target: 'virtual', kind: 'image', source: 'screenshot', rich: true, width: 2, height: 3 },
      pasted: {
        via: 'synthetic',
        handled: true,
        handledBy: 'page-mutation',
        pasteHandled: false,
        dropHandled: false,
        dropDispatched: false,
        target: { tag: 'body', editable: false, body: true },
        width: 2,
        height: 3,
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

  const value = await fake.tools.get('browser_clipboard').execute(
    { action: 'paste' },
    { callId: 'c-paste-mutation', signal: new AbortController().signal },
  )
  const text = value.content.map(block => block.text ?? '').join('\n')
  assert.match(text, /image content appeared after the paste; the drop fallback was skipped/u)
  assert.match(text, /target was body; attachment placement is UNVERIFIED/u)
  assert.doesNotMatch(text, /a page handler consumed the event/u)
})

test('clipboard validation rejects bad calls before the bridge', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const tool = fake.tools.get('browser_clipboard')
  const exec = { callId: 'c-bad', signal: new AbortController().signal }
  const rejected = [
    [{}, /action must be one of/],
    [{ action: 'cut' }, /action must be one of/],
    [{ action: 'copy', target: 'disk' }, /target must be/],
    [{ action: 'copy', source: 'clipboard' }, /source must be/],
    [{ action: 'copy', source: 'label' }, /requires a label/],
    [{ action: 'copy', source: 'selection', label: 3 }, /only valid with copy source/],
    [{ action: 'read', source: 'label' }, /only valid with action "copy"/],
    [{ action: 'read', label: 3 }, /label is only valid/],
    [{ action: 'read', text: 'x' }, /text is only valid with action "write"/],
    [{ action: 'write' }, /requires a string text/],
    [{ action: 'write', text: 42 }, /requires a string text/],
    [{ action: 'write', text: '' }, /non-empty text/],
    [{ action: 'write', text: 'x'.repeat(100_001) }, /at most 100000/],
    [{ action: 'paste', mode: 'overwrite' }, /mode must be/],
    [{ action: 'read', mode: 'append' }, /mode is only valid/],
    [{ action: 'paste', rich: 'yes' }, /rich must be true or false/],
    [{ action: 'read', submit: true }, /submit is only valid/],
    [{ action: 'clear', target: 'system' }, /only empties the virtual clipboard/],
  ]
  for (const [args, pattern] of rejected) {
    await assert.rejects(() => tool.execute(args, exec), pattern, `expected ${JSON.stringify(args)} to be rejected`)
  }
  assert.equal(commands.length, 0, 'validation never reaches the bridge')
})
